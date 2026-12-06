const { CLOUD_ENV_ID } = require('./cloud-config.js');
const { getSync, loadAsync } = require('./subpkg.js');
const { getDemoSongById } = require('../data/songs.js');
const { songFromMusicXml } = require('./songmodel.js');
const { getSong, putSong } = require('./songstore.js');
const { getOmr, utf8ByteLength, invalidateIfRevisionChanged } = require('./omrstore.js');
const { sourceDocOf } = require('./songplan.js');
const { projectChoir } = require('../vendor/performance.js');
const scoreParser = require('../vendor/score.js');
const { unzlibSync } = require('../vendor/inflate.js');
const { sha256Text } = require('./sha256.js');
const { assertNoAudioPayload, fields, validateBackup, reviewFields, mappingToWire, mappingFromWire,
  reviewItemToWire, readLibraryXml, validateCuratedReview } = require('./library-payload.js');

const MICROEDIT_MODULE = ['subpackages/omr/utils/omr-microedit.js'];
const FUNCTION_NAME = 'score-library';
const INLINE_LIMIT = 450 * 1024;
const FILE_LIMIT = 2 * 1024 * 1024;
const config = { env: CLOUD_ENV_ID };
const initialized = new WeakMap();

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

async function cloudForTap() {
  const cloud = typeof wx !== 'undefined' && wx.cloud;
  if (!cloud || typeof cloud.callFunction !== 'function') throw failure('LIBRARY_UNAVAILABLE', 'Cloud library unavailable.');
  if (!initialized.has(cloud)) {
    const init = Promise.resolve().then(() => cloud.init?.({ ...config, traceUser: true })).catch((error) => {
      initialized.delete(cloud);
      throw error;
    });
    initialized.set(cloud, init);
  }
  await initialized.get(cloud);
  return cloud;
}

async function call(cloud, action, fields = {}) {
  const data = { ...fields, action };
  assertNoAudioPayload(data);
  const { result } = await cloud.callFunction({ name: FUNCTION_NAME, data, config });
  if (!result?.ok) throw failure(result?.code || 'LIBRARY_UNAVAILABLE', result?.message || 'Cloud library unavailable.');
  return result;
}

function buildSafeUserScorePayload(model) {
  assertNoAudioPayload(model);
  if (!model?.id || typeof model.title !== 'string' || typeof model.xml !== 'string' || sha256Text(model.xml) !== model.revision) {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid score revision.');
  }
  const knownLocal = () => true;
  fields(model, { id: knownLocal, title: knownLocal, xml: knownLocal, revision: knownLocal },
    { source: knownLocal, createdAt: knownLocal, lanes: knownLocal, mapping: knownLocal, meta: knownLocal, hasAmbiguity: knownLocal, rights: knownLocal });
  if (utf8ByteLength(model.xml) > FILE_LIMIT) throw failure('LIBRARY_SCORE_TOO_LARGE', 'MusicXML exceeds 2 MiB.');
  const doc = readLibraryXml(model.xml, scoreParser);
  const meta = model.meta || {};
  const sidecar = getOmr(model.id, model.revision).data;
  const { reviewItemsOf, measureIndexOf } = getSync('omr-microedit', MICROEDIT_MODULE);
  for (const key of ['reviewItems', 'reviewStatus', 'lowConfidenceCount', 'hasAmbiguity', 'pianoPartIds']) {
    if (key in meta && !(key === 'reviewItems' ? Array.isArray(meta[key]) : reviewFields[key](meta[key]))) {
      throw failure('LIBRARY_INVALID_SCORE', 'Invalid local review metadata.');
    }
  }
  for (const items of [sidecar?.ambiguities, meta.reviewItems]) {
    assertNoAudioPayload(items);
    for (const item of items || []) reviewItemToWire(item);
  }
  const reviewItems = reviewItemsOf(model, sidecar).map((item) => {
    const part = doc.songs[0].parts.find(({ id }) => id === item.partId) || doc.songs[0].parts[0];
    return reviewItemToWire(item, measureIndexOf(item, part));
  });
  const lowConfidenceCount = Math.max(meta.lowConfidenceCount || 0, reviewItems.filter((item) => !item.resolved).length,
    model.hasAmbiguity || meta.hasAmbiguity || sidecar?.hasAmbiguity ? 1 : 0);
  const reviewStatus = meta.reviewStatus === 'draft' || lowConfidenceCount || !confirmedProjection(model) ? 'draft' : 'confirmed';
  const safe = {
    localId: model.id, title: model.title, source: model.source || 'musicxml', revision: model.revision,
    xmlInline: model.xml, mapping: mappingToWire(model.mapping), pianoPartIds: meta.pianoPartIds || [],
    reviewStatus, lowConfidenceCount, reviewItems,
  };
  validateBackup(safe);
  return safe;
}

function confirmedProjection(model) {
  const mapping = model.mapping;
  if (mapping?.revision !== model.revision || mapping.bindings?.length !== 4 ||
      !mapping.bindings.every((binding) => binding?.confirmed === true)) return false;
  try {
    const projection = projectChoir(sourceDocOf(model), mapping, model.revision, { draftPreview: false });
    return !!projection.doc && projection.issues.length === 0;
  } catch (_) { return false; }
}

function mappingIdentity(mapping) {
  if (!mapping) return null;
  const bindings = mapping.bindings || [];
  const allowUnison = mapping.allowUnison === true || bindings.some((binding) => binding?.allowUnison === true);
  return JSON.stringify([mapping.revision, allowUnison, [...(mapping.pianoPartIds || [])].sort(),
    bindings.map((binding) => {
      if (!binding) return '';
      const choices = binding.resolvedChoices ?? binding.notes ?? [];
      return JSON.stringify([binding.role, binding.partId, binding.staff, binding.voice, binding.confirmed,
        choices.map(({ measure, entry, noteIndex, signature }) => JSON.stringify([measure, entry, noteIndex, signature])).sort()]);
    }).sort()]);
}

async function listCuratedScores() {
  const { items } = await call(await cloudForTap(), 'listCurated');
  return items || [];
}

async function listCloudUserScores() {
  const { items } = await call(await cloudForTap(), 'listUserScores');
  return items || [];
}

function unpackXml(record) {
  if (typeof record.xmlInline === 'string') return record;
  const { xmlZlibBase64, ...metadata } = record;
  if (typeof xmlZlibBase64 !== 'string' || xmlZlibBase64.length > Math.ceil((FILE_LIMIT + 2048) / 3) * 4) {
    throw failure('LIBRARY_INVALID_XML', 'MusicXML is missing.');
  }
  const compressed = wx.base64ToArrayBuffer ? new Uint8Array(wx.base64ToArrayBuffer(xmlZlibBase64))
    : new Uint8Array(Buffer.from(xmlZlibBase64, 'base64'));
  const bytes = unzlibSync(compressed, { out: new Uint8Array(FILE_LIMIT + 1) });
  if (bytes.length > FILE_LIMIT) throw failure('LIBRARY_SCORE_TOO_LARGE', 'MusicXML exceeds 2 MiB.');
  return { ...metadata, xmlInline: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
}

function importDownloadedScore(record, options = {}) {
  assertNoAudioPayload(record);
  if (typeof record.xmlInline !== 'string' || utf8ByteLength(record.xmlInline) > FILE_LIMIT) {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid MusicXML backup.');
  }
  if (sha256Text(record.xmlInline) !== record.revision) {
    throw failure('LIBRARY_REVISION_MISMATCH', 'Downloaded score does not match its revision.');
  }
  const doc = readLibraryXml(record.xmlInline, scoreParser);
  if (!record.localId) validateCuratedReview(record, doc, projectChoir);
  const model = songFromMusicXml(record.xmlInline, {
    fallbackTitle: record.title, source: ['omr', 'musicxml', 'dolcechoir'].includes(record.source) ? record.source : 'musicxml',
    allowTempoReview: !!record.localId && record.reviewStatus !== 'confirmed',
  });
  if (record.localId && !/^imp-[A-Za-z0-9_-]{1,124}$/.test(record.localId)) {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid local score ID.');
  }
  model.id = record.localId || model.id;
  model.title = record.title || model.title;
  for (const [key, valid] of Object.entries(reviewFields)) {
    if (key in record && !valid(record[key])) throw failure('LIBRARY_INVALID_SCORE', 'Invalid downloaded review metadata.');
  }
  model.mapping = mappingFromWire(record.mapping);
  const reviewItems = Array.isArray(record.reviewItems) ? record.reviewItems : [];
  const lowConfidenceCount = Math.max(record.lowConfidenceCount || 0, reviewItems.filter((item) => item?.resolved !== true).length,
    record.hasAmbiguity ? 1 : 0);
  model.hasAmbiguity = lowConfidenceCount > 0;
  model.meta = { ...model.meta,
    pianoPartIds: record.pianoPartIds ?? model.mapping?.pianoPartIds ?? [],
    reviewStatus: (record.localId && record.reviewStatus !== 'confirmed') || model.hasAmbiguity || !confirmedProjection(model) ? 'draft' : 'confirmed',
    lowConfidenceCount, reviewItems, hasAmbiguity: model.hasAmbiguity,
  };
  const existing = getSong(model.id);
  if (!record.localId && existing) return existing;
  const localBindings = existing?.mapping?.bindings;
  const localConfirmed = existing?.meta?.reviewStatus === 'confirmed' ||
    (localBindings?.length === 4 && localBindings.every((binding) => binding?.confirmed === true));
  const conflictDetected = !!existing && (existing.revision !== model.revision || (localConfirmed &&
    (model.meta.reviewStatus !== 'confirmed' || mappingIdentity(existing.mapping) !== mappingIdentity(model.mapping))));
  const restoredAsCopy = conflictDetected && options.conflictPolicy !== 'overwrite';
  if (restoredAsCopy) {
    const prefix = 'imp-cloud-' + sha256Text(record.localId + '\0' + record.revision).slice(0, 16);
    model.id = prefix;
    for (let suffix = 2; getSong(model.id); suffix++) model.id = prefix + '-' + suffix;
  }
  putSong(model);
  invalidateIfRevisionChanged(model.id, model.revision);
  if (record.localId) return { restoredAsCopy, conflictDetected, model };
  return model;
}

async function downloadCuratedScore(entry) {
  const cloud = await cloudForTap();
  const record = await call(cloud, 'getCurated', typeof entry === 'string' ? { slug: entry }
    : entry.slug ? { slug: entry.slug } : { id: entry.id });
  if (record.demoSongId) {
    const demo = getDemoSongById(record.demoSongId);
    if (!demo) throw failure('LIBRARY_NOT_FOUND', 'Bundled score unavailable.');
    return importDownloadedScore({ ...record, xmlInline: demo.xml });
  }
  return importDownloadedScore(unpackXml(record));
}

async function syncLocalScoreToCloud(model) {
  await loadAsync('omr-microedit', () => require.async('../subpackages/omr/utils/omr-microedit.js'), MICROEDIT_MODULE);
  const payload = buildSafeUserScorePayload(model);
  const cloud = await cloudForTap();
  if (utf8ByteLength(payload.xmlInline) <= INLINE_LIMIT) return call(cloud, 'syncUpsertUserScore', payload);
  const { uploadPath } = await call(cloud, 'reserveUpload', { localId: payload.localId, revision: payload.revision });
  const match = /^user-scores\/[\w-]+\/([\w-]+)\/([a-f0-9]{64})-[a-f0-9]{32}\.xml$/.exec(uploadPath || '');
  if (!match || match[1] !== payload.localId || match[2] !== payload.revision) {
    throw failure('LIBRARY_STORAGE_FORBIDDEN', 'Cloud upload path could not be verified.');
  }
  const fs = wx.getFileSystemManager();
  const nonce = uploadPath.split('/').pop();
  const filePath = wx.env.USER_DATA_PATH + '/library-' + nonce;
  const { xmlInline, ...metadata } = payload;
  try {
    fs.writeFileSync(filePath, xmlInline, 'utf8');
    const { fileID } = await cloud.uploadFile({ cloudPath: uploadPath, filePath, config });
    if (typeof fileID !== 'string' || !fileID.endsWith('/' + uploadPath)) {
      throw failure('LIBRARY_STORAGE_FORBIDDEN', 'Cloud file ID could not be verified.');
    }
    return await call(cloud, 'syncUpsertUserScore', { ...metadata, xmlFileID: fileID });
  } finally {
    try { fs.unlinkSync(filePath); } catch (_) { /* Already removed by the host. */ }
  }
}

async function restoreCloudUserScore(entry, options) {
  const cloud = await cloudForTap();
  const localId = typeof entry === 'string' ? entry : entry.localId;
  const record = await call(cloud, 'getUserScore', { localId });
  if (record.localId !== localId) throw failure('LIBRARY_INVALID_SCORE', 'Cloud backup ID does not match.');
  return importDownloadedScore(unpackXml(record), options);
}

async function deleteCloudUserScore(entry) {
  const localId = typeof entry === 'string' ? entry : entry.localId;
  return call(await cloudForTap(), 'deleteUserScore', { localId, deleteFile: true });
}

module.exports = {
  CLOUD_ENV_ID, FUNCTION_NAME, buildSafeUserScorePayload, importDownloadedScore,
  listCuratedScores, downloadCuratedScore, listCloudUserScores, syncLocalScoreToCloud,
  restoreCloudUserScore, deleteCloudUserScore,
};
