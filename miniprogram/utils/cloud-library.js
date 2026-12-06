const cloudConfig = require('./cloud-config.js');
const { getSync, loadAsync } = require('./subpkg.js');
const { getDemoSongById } = require('../data/songs.js');
const { songFromMusicXml } = require('./songmodel.js');
const {
  getSong, putSong, normalizeSongRights, checkSongExportRights, canForwardAndBackup,
} = require('./songstore.js');
const { getOmr, utf8ByteLength, invalidateIfRevisionChanged } = require('./omrstore.js');
const songplan = require('./songplan.js');
const { projectChoir } = require('../vendor/performance.js');
const scoreParser = require('../vendor/score.js');
const { unzlibSync } = require('../vendor/inflate.js');
const { sha256Text } = require('./sha256.js');
const {
  assertNoAudioPayload, fields, validateBackup, reviewFields, assertRightsForBackup,
  mappingToWire, mappingFromWire, reviewItemToWire, readLibraryXml, validateCuratedReview,
} = require('./library-payload.js');

const MICROEDIT_MODULE = ['subpackages/omr/utils/omr-microedit.js'];
const FUNCTION_NAME = 'score-library';
const INLINE_LIMIT = 450 * 1024;
const FILE_LIMIT = 2 * 1024 * 1024;
const CLOUD_ENV_ID = cloudConfig.CLOUD_ENV_ID;
const config = { env: CLOUD_ENV_ID };
const initialized = new WeakMap();

const DEFINITIVE_SERVER_ERROR_CODES = new Set([
  'LIBRARY_RIGHTS_REVOKED',
  'LIBRARY_RIGHTS_FORBIDDEN',
  'LIBRARY_SHARE_EXPIRED',
  'LIBRARY_SHARE_CLAIMED',
  'LIBRARY_VERSION_CONFLICT',
  'LIBRARY_TIER_DISABLED',
  'LIBRARY_NOT_FOUND',
  'LIBRARY_INVALID_SCORE',
  'LIBRARY_MODERATION_REJECTED',
  'LIBRARY_STORAGE_FORBIDDEN',
  'LIBRARY_AUTH_REQUIRED',
  'LIBRARY_FORBIDDEN_APP',
  'LIBRARY_FORBIDDEN_ENV',
  'CHECKIN_CLOSED',
  'CHECKIN_NOT_STARTED',
  'CHECKIN_EXPIRED',
  'OUT_OF_RANGE',
]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertChoirEnabled() {
  if (cloudConfig.TIER_MODE !== 'tier1' || !cloudConfig.ENABLE_CHOIR_WORKSPACE) {
    throw failure('LIBRARY_TIER_DISABLED', 'Choir rehearsal workspace is disabled in the current tier.');
  }
}

function assertShareEnabled(mode) {
  if (cloudConfig.TIER_MODE === 'tier3' || !cloudConfig.ENABLE_CLOUD_SHARE) {
    throw failure('LIBRARY_TIER_DISABLED', 'Cross-user cloud sharing is disabled in the current tier.');
  }
  if (mode === 'token' && cloudConfig.TIER_MODE === 'tier2') {
    throw failure('LIBRARY_TIER_DISABLED', 'Multi-claim share tokens are disabled in Tier 2.');
  }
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

async function call(cloud, action, payloadFields = {}) {
  const data = { ...payloadFields, action };
  if (action === 'reportAbuse') {
    if (payloadFields.detail !== undefined && typeof payloadFields.detail !== 'string') {
      throw failure('LIBRARY_INVALID_SCORE', 'Invalid abuse report detail.');
    }
    assertNoAudioPayload({ ...data, detail: undefined });
  } else if (action === 'reserveHomeworkUpload') {
    const { ext: _ext, ...rest } = data;
    assertNoAudioPayload(rest);
  } else if (action === 'submitHomework') {
    const { audioFileID: _audioFileID, ...rest } = data;
    assertNoAudioPayload(rest);
  } else {
    assertNoAudioPayload(data);
  }
  const { result } = await cloud.callFunction({ name: FUNCTION_NAME, data, config });
  if (!result?.ok) {
    const err = failure(result?.code || 'LIBRARY_UNAVAILABLE', result?.message || 'Cloud library unavailable.');
    if (result && typeof result === 'object') {
      if (result.distanceMeters !== undefined) err.distanceMeters = result.distanceMeters;
      if (result.radiusMeters !== undefined) err.radiusMeters = result.radiusMeters;
    }
    throw err;
  }
  return result;
}

function extractWireRights(model) {
  const rights = normalizeSongRights(model);
  return {
    licenseSource: rights.licenseSource,
    visibility: rights.visibility,
    allowForwardAndBackup: rights.allowForwardAndBackup,
    allowVectorPdfExport: rights.allowVectorPdfExport,
    choirId: rights.choirId,
    ownerOpenId: rights.ownerOpenId,
    contentStatus: rights.contentStatus,
  };
}

function buildSafeScoreCore(model, options = {}) {
  assertNoAudioPayload(model);
  if (!model?.id || typeof model.title !== 'string' || !model.title.trim() || typeof model.xml !== 'string' || sha256Text(model.xml) !== model.revision) {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid score revision.');
  }
  const knownLocal = () => true;
  fields(model, { id: knownLocal, title: knownLocal, xml: knownLocal, revision: knownLocal }, {
    source: knownLocal,
    createdAt: knownLocal,
    updatedAt: knownLocal,
    pinnedAt: knownLocal,
    lanes: knownLocal,
    mapping: knownLocal,
    meta: knownLocal,
    hasAmbiguity: knownLocal,
    rights: knownLocal,
  });
  if (utf8ByteLength(model.xml) > FILE_LIMIT) throw failure('LIBRARY_SCORE_TOO_LARGE', 'MusicXML exceeds 2 MiB.');
  const doc = readLibraryXml(model.xml, scoreParser);
  const meta = model.meta || {};
  const sidecar = getOmr(model.id, model.revision).data;
  let omrMicroedit = getSync('omr-microedit', MICROEDIT_MODULE);
  if (!omrMicroedit && options.allowOmrFallback) {
    omrMicroedit = {
      reviewItemsOf: (m, s) => (Array.isArray(m?.meta?.reviewItems) ? m.meta.reviewItems : (Array.isArray(s?.ambiguities) ? s.ambiguities : [])),
      measureIndexOf: (item) => (Number.isSafeInteger(item?.measureIndex) ? item.measureIndex : (Number.isSafeInteger(item?.measure) ? item.measure : 0)),
    };
  }
  const { reviewItemsOf, measureIndexOf } = omrMicroedit;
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
  const lowConfidenceCount = Math.max(
    meta.lowConfidenceCount || 0,
    reviewItems.filter((item) => !item.resolved).length,
    model.hasAmbiguity || meta.hasAmbiguity || sidecar?.hasAmbiguity ? 1 : 0,
  );
  const reviewStatus = meta.reviewStatus === 'draft' || lowConfidenceCount || !confirmedProjection(model) ? 'draft' : 'confirmed';
  return {
    title: model.title.trim(),
    source: model.source || 'musicxml',
    revision: model.revision,
    xmlInline: model.xml,
    mapping: mappingToWire(model.mapping),
    pianoPartIds: meta.pianoPartIds || [],
    reviewStatus,
    lowConfidenceCount,
    reviewItems,
    wireRights: extractWireRights(model),
  };
}

function buildSafeUserScorePayload(model, options = {}) {
  const core = buildSafeScoreCore(model, options);
  const { wireRights, ...rest } = core;
  const safe = {
    localId: model.id,
    ...rest,
    ...wireRights,
  };
  validateBackup(safe);
  const mustEnforceRights = options.enforceRights === true
    || wireRights.licenseSource === 'private_rehearsal'
    || wireRights.visibility === 'choir_only'
    || wireRights.visibility === 'share_readonly'
    || wireRights.contentStatus !== 'active';
  if (mustEnforceRights) {
    assertRightsForBackup(safe);
  }
  return safe;
}

function confirmedProjection(model, precomputedDoc) {
  const mapping = model.mapping;
  if (mapping?.revision !== model.revision || mapping.bindings?.length !== 4 ||
      !mapping.bindings.every((binding) => binding?.confirmed === true)) return false;
  try {
    const projection = projectChoir(precomputedDoc || songplan.sourceDocOf(model), mapping, model.revision, { draftPreview: false });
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

function resolveDownloadedRights(record, kind) {
  if (kind === 'choir') {
    return normalizeSongRights({
      rights: {
        licenseSource: 'choir_authorized',
        visibility: 'choir_only',
        allowForwardAndBackup: false,
        allowVectorPdfExport: record.allowVectorPdfExport === true,
        choirId: record.choirId || null,
        ownerOpenId: record.ownerOpenId || null,
        contentStatus: record.contentStatus || 'active',
        rightsConfirmedByUser: true,
      },
    });
  }
  if (kind === 'share') {
    return normalizeSongRights({
      rights: {
        licenseSource: record.licenseSource || 'user_imported',
        visibility: 'share_readonly',
        allowForwardAndBackup: false,
        allowVectorPdfExport: record.allowVectorPdfExport === true,
        choirId: null,
        ownerOpenId: null,
        contentStatus: record.contentStatus || 'active',
        rightsConfirmedByUser: true,
      },
    });
  }
  if (kind === 'user') {
    return normalizeSongRights({
      rights: {
        licenseSource: record.licenseSource || 'user_imported',
        visibility: record.visibility || 'private_local',
        allowForwardAndBackup: record.allowForwardAndBackup ?? true,
        allowVectorPdfExport: record.allowVectorPdfExport === true,
        choirId: null,
        ownerOpenId: record.ownerOpenId || null,
        contentStatus: record.contentStatus || 'active',
        rightsConfirmedByUser: true,
      },
    });
  }
  return normalizeSongRights({
    rights: {
      licenseSource: record.licenseSource || (record.slug === 'jasmine-flower' || record.demoSongId === 'demo-jasmine-flower' ? 'public_domain' : 'original_cc0'),
      visibility: record.visibility || 'public_curated',
      allowForwardAndBackup: record.allowForwardAndBackup ?? true,
      allowVectorPdfExport: record.allowVectorPdfExport ?? true,
      choirId: null,
      ownerOpenId: null,
      contentStatus: record.contentStatus || 'active',
      rightsConfirmedByUser: true,
    },
  });
}

function choirScoreLocalId(choirId, scoreId) {
  return 'imp-choir-' + sha256Text(String(choirId || '') + '\0' + String(scoreId || '')).slice(0, 16);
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

  const isChoirScore = !!(record.scoreId && (record.choirId || record.licenseSource === 'choir_authorized'));
  const isSharedReadonly = !!(record.shareToken || record.visibility === 'share_readonly' || record.licenseSource === 'share_readonly');
  const isUserBackup = !isChoirScore && !isSharedReadonly && !!record.localId;
  const kind = isChoirScore ? 'choir' : (isSharedReadonly ? 'share' : (isUserBackup ? 'user' : 'curated'));

  if (kind === 'curated' || kind === 'choir' || kind === 'share') {
    validateCuratedReview(record, doc, projectChoir);
  }

  const model = songFromMusicXml(record.xmlInline, {
    fallbackTitle: record.title,
    source: ['omr', 'musicxml', 'dolcechoir'].includes(record.source) ? record.source : 'musicxml',
    allowTempoReview: kind === 'user' && record.reviewStatus !== 'confirmed',
    precomputedDoc: doc,
    precomputedRevision: record.revision,
  });

  if (typeof songplan.seedSourceDocCache === 'function') {
    songplan.seedSourceDocCache(model.revision, doc);
  }

  if (isUserBackup && !/^imp-[A-Za-z0-9_-]{1,124}$/.test(record.localId)) {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid local score ID.');
  }

  if (kind === 'choir') {
    model.id = choirScoreLocalId(record.choirId, record.scoreId);
  } else if (kind === 'share') {
    model.id = 'imp-share-' + sha256Text(String(record.shareToken || record.revision)).slice(0, 16);
  } else if (kind === 'user') {
    model.id = record.localId;
  }

  model.title = record.title || model.title;
  for (const [key, valid] of Object.entries(reviewFields)) {
    if (key in record && !valid(record[key])) throw failure('LIBRARY_INVALID_SCORE', 'Invalid downloaded review metadata.');
  }
  model.mapping = mappingFromWire(record.mapping);
  const reviewItems = Array.isArray(record.reviewItems) ? record.reviewItems : [];
  const lowConfidenceCount = Math.max(
    record.lowConfidenceCount || 0,
    reviewItems.filter((item) => item?.resolved !== true).length,
    record.hasAmbiguity ? 1 : 0,
  );
  model.hasAmbiguity = lowConfidenceCount > 0;
  model.rights = resolveDownloadedRights(record, kind);
  const projectionConfirmed = (kind === 'curated' || kind === 'choir' || kind === 'share')
    ? true
    : confirmedProjection(model, doc);
  model.meta = {
    ...model.meta,
    pianoPartIds: record.pianoPartIds ?? model.mapping?.pianoPartIds ?? [],
    reviewStatus: (kind === 'user' && record.reviewStatus !== 'confirmed') || model.hasAmbiguity || !projectionConfirmed ? 'draft' : 'confirmed',
    lowConfidenceCount,
    reviewItems,
    hasAmbiguity: model.hasAmbiguity,
    ...(kind === 'user' ? {
      cloudBacked: true,
      cloudLocalId: record.localId,
    } : {}),
    ...(kind === 'choir' ? {
      cloudBacked: true,
      cloudScoreId: record.scoreId,
      choirId: record.choirId,
      cloudVersion: record.version || 1,
    } : {}),
    ...(kind === 'share' ? {
      cloudBacked: true,
      shareToken: record.shareToken,
      shareMode: record.mode || 'token',
    } : {}),
    ...(kind === 'curated' ? {
      cloudCuratedSlug: record.slug || record.id || null,
    } : {}),
  };

  const existing = getSong(model.id);
  if (kind === 'curated' && existing) return existing;

  let conflictDetected = false;
  let restoredAsCopy = false;
  if (kind === 'user') {
    const localBindings = existing?.mapping?.bindings;
    const localConfirmed = existing?.meta?.reviewStatus === 'confirmed' ||
      (localBindings?.length === 4 && localBindings.every((binding) => binding?.confirmed === true));
    conflictDetected = !!existing && (existing.revision !== model.revision || (localConfirmed &&
      (model.meta.reviewStatus !== 'confirmed' || mappingIdentity(existing.mapping) !== mappingIdentity(model.mapping))));
    restoredAsCopy = conflictDetected && options.conflictPolicy !== 'overwrite';
    if (restoredAsCopy) {
      const prefix = 'imp-cloud-' + sha256Text(record.localId + '\0' + record.revision).slice(0, 16);
      model.id = prefix;
      for (let suffix = 2; getSong(model.id); suffix++) model.id = prefix + '-' + suffix;
    }
  } else if (existing?.pinnedAt) {
    model.pinnedAt = existing.pinnedAt;
  }

  putSong(model);
  invalidateIfRevisionChanged(model.id, model.revision);
  if (kind === 'user') return { restoredAsCopy, conflictDetected, model };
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

async function uploadLargeScoreIfNeeded(cloud, scopeId, payload) {
  const { xmlInline, ...metadata } = payload;
  if (utf8ByteLength(xmlInline) <= INLINE_LIMIT) {
    return { inline: true, payload };
  }
  const { uploadPath } = await call(cloud, 'reserveUpload', { localId: scopeId, revision: payload.revision });
  const match = /^user-scores\/[\w-]+\/([\w-]+)\/([a-f0-9]{64})-[a-f0-9]{32}\.xml$/.exec(uploadPath || '');
  if (!match || match[1] !== scopeId || match[2] !== payload.revision) {
    throw failure('LIBRARY_STORAGE_FORBIDDEN', 'Cloud upload path could not be verified.');
  }
  const fs = wx.getFileSystemManager();
  const nonce = uploadPath.split('/').pop();
  const filePath = wx.env.USER_DATA_PATH + '/library-' + nonce;
  try {
    fs.writeFileSync(filePath, xmlInline, 'utf8');
    const { fileID } = await cloud.uploadFile({ cloudPath: uploadPath, filePath, config });
    if (typeof fileID !== 'string' || !fileID.endsWith('/' + uploadPath)) {
      throw failure('LIBRARY_STORAGE_FORBIDDEN', 'Cloud file ID could not be verified.');
    }
    return { inline: false, payload: { ...metadata, xmlFileID: fileID } };
  } finally {
    try { fs.unlinkSync(filePath); } catch (_) { /* Already removed by the host. */ }
  }
}

async function syncLocalScoreToCloud(model) {
  assertNoAudioPayload(model);
  if (!canForwardAndBackup(model)) {
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Cloud backup is blocked by the score rights settings.');
  }
  await loadAsync('omr-microedit', () => require.async('../subpackages/omr/utils/omr-microedit.js'), MICROEDIT_MODULE);
  const payload = buildSafeUserScorePayload(model, { enforceRights: true });
  const cloud = await cloudForTap();
  const prepared = await uploadLargeScoreIfNeeded(cloud, payload.localId, payload);
  return call(cloud, 'syncUpsertUserScore', prepared.payload);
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

async function invokeVerifyExportRights(payload, cloudApi) {
  if (cloudApi) {
    let result;
    if (typeof cloudApi.verifyExportRights === 'function') {
      result = await cloudApi.verifyExportRights(payload);
    } else if (typeof cloudApi.call === 'function') {
      result = await cloudApi.call('verifyExportRights', payload);
    } else if (typeof cloudApi.callFunction === 'function') {
      const res = await cloudApi.callFunction({ name: FUNCTION_NAME, data: { ...payload, action: 'verifyExportRights' }, config });
      result = res?.result ?? res;
    } else {
      throw failure('LIBRARY_UNAVAILABLE', 'Cloud API adapter unavailable.');
    }
    if (result && result.ok === false) {
      throw failure(result.code || 'LIBRARY_UNAVAILABLE', result.message || 'Export verification failed.');
    }
    return result || { ok: true };
  }
  const cloud = await cloudForTap();
  return call(cloud, 'verifyExportRights', payload);
}

async function verifyOnlineOrFailClosed(origin, payload, cloudApi) {
  try {
    await invokeVerifyExportRights({ origin, ...payload }, cloudApi);
    return { ok: true, origin };
  } catch (err) {
    if (err && DEFINITIVE_SERVER_ERROR_CODES.has(err.code)) {
      throw err;
    }
    throw failure('LIBRARY_EXPORT_OFFLINE_DENIED', 'Cloud verification unavailable; export requires an online connection.');
  }
}

async function verifyModelExportRights(model, { cloudApi } = {}) {
  if (!model || typeof model !== 'object') {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid score model.');
  }
  const check = checkSongExportRights(model);
  if (!check.allowed) {
    if (check.reason === 'RIGHTS_REVOKED') {
      throw failure('LIBRARY_RIGHTS_REVOKED', 'Score rights have been revoked or taken down.');
    }
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Vector PDF export is not permitted for this score.');
  }
  if (model.meta?.reviewStatus === 'draft' || model.hasAmbiguity === true || model.meta?.hasAmbiguity === true) {
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Complete score review confirmation before exporting PDF.');
  }

  const rights = check.rights;
  if (rights.licenseSource === 'choir_authorized' || rights.choirId) {
    const choirId = rights.choirId || model.meta?.choirId;
    const scoreId = model.meta?.cloudScoreId || model.id;
    return verifyOnlineOrFailClosed('choir_authorized', { choirId, scoreId, revision: model.revision }, cloudApi);
  }
  if (rights.visibility === 'share_readonly' || model.meta?.shareToken) {
    return verifyOnlineOrFailClosed('share_readonly', { shareToken: model.meta?.shareToken }, cloudApi);
  }
  if (model.meta?.cloudBacked || rights.ownerOpenId) {
    return verifyOnlineOrFailClosed('user_scores', { localId: model.meta?.cloudLocalId || model.id }, cloudApi);
  }
  if (rights.visibility === 'public_curated' || /^demo-/.test(String(model.id || ''))) {
    if (cloudApi) {
      try {
        await invokeVerifyExportRights({
          origin: 'curated_scores',
          slug: model.meta?.cloudCuratedSlug || model.id,
          id: model.id,
        }, cloudApi);
      } catch (err) {
        if (err && DEFINITIVE_SERVER_ERROR_CODES.has(err.code) && err.code !== 'LIBRARY_NOT_FOUND') throw err;
      }
    }
    return { ok: true, origin: 'public_curated' };
  }
  if (rights.allowVectorPdfExport === true && rights.licenseSource !== 'private_rehearsal' && rights.contentStatus === 'active') {
    return { ok: true, origin: 'private_local' };
  }
  throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Vector PDF export is not permitted for this score.');
}

// --- Tier 1: Private Rehearsal Choir Workspace Endpoints ---

async function createChoir(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'createChoir', params);
}

async function joinChoir(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'joinChoir', params);
}

async function listMyChoirs() {
  assertChoirEnabled();
  const res = await call(await cloudForTap(), 'listMyChoirs');
  return res.items || [];
}

async function leaveChoir(choirIdOrParams) {
  assertChoirEnabled();
  const payload = typeof choirIdOrParams === 'string' ? { choirId: choirIdOrParams } : (choirIdOrParams || {});
  assertNoAudioPayload(payload);
  return call(await cloudForTap(), 'leaveChoir', payload);
}

async function listChoirMembers(choirIdOrParams) {
  assertChoirEnabled();
  const payload = typeof choirIdOrParams === 'string' ? { choirId: choirIdOrParams } : (choirIdOrParams || {});
  assertNoAudioPayload(payload);
  const res = await call(await cloudForTap(), 'listChoirMembers', payload);
  return res.items || [];
}

async function revokeChoirMember(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'revokeChoirMember', params);
}

async function setChoirMemberRole(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'setChoirMemberRole', params);
}

async function rotateInviteCode(choirIdOrParams) {
  assertChoirEnabled();
  const payload = typeof choirIdOrParams === 'string' ? { choirId: choirIdOrParams } : (choirIdOrParams || {});
  assertNoAudioPayload(payload);
  return call(await cloudForTap(), 'rotateInviteCode', payload);
}

function assertConfirmedLocalScoreForCloud(model, core) {
  if (core.reviewStatus !== 'confirmed' || core.lowConfidenceCount > 0 || model.hasAmbiguity || model.meta?.hasAmbiguity) {
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Only fully confirmed scores with zero ambiguity can be published or shared.');
  }
  if (core.wireRights.licenseSource === 'private_rehearsal') {
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Private rehearsal scores cannot be published or shared.');
  }
  if (core.wireRights.contentStatus !== 'active') {
    throw failure('LIBRARY_RIGHTS_REVOKED', 'Score rights are not active.');
  }
}

async function publishChoirScore(choirIdOrParams, modelArg, options = {}) {
  assertChoirEnabled();
  const params = typeof choirIdOrParams === 'string'
    ? { choirId: choirIdOrParams, model: modelArg, ...options }
    : (choirIdOrParams || {});
  const { choirId, model, scoreId, allowVectorPdfExport } = params;
  const targetModel = model || (params.xml ? params : null);
  assertNoAudioPayload(params);
  if (!choirId) throw failure('LIBRARY_INVALID_SCORE', 'Choir ID is required.');
  await loadAsync('omr-microedit', () => require.async('../subpackages/omr/utils/omr-microedit.js'), MICROEDIT_MODULE).catch(() => null);
  const core = buildSafeScoreCore(targetModel, { allowOmrFallback: true });
  assertConfirmedLocalScoreForCloud(targetModel, core);
  const { wireRights, ...scoreData } = core;
  if (wireRights.visibility === 'choir_only' || wireRights.visibility === 'share_readonly') {
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Read-only or external choir scores cannot be re-published.');
  }
  const effectiveScoreId = scoreId || 'cs-' + sha256Text(choirId + '\0' + targetModel.id + '\0' + Date.now()).slice(0, 12);
  const cloud = await cloudForTap();
  const prepared = await uploadLargeScoreIfNeeded(cloud, effectiveScoreId, scoreData);
  return call(cloud, 'publishChoirScore', {
    choirId,
    scoreId: effectiveScoreId,
    allowVectorPdfExport: allowVectorPdfExport === true || wireRights.allowVectorPdfExport === true,
    ...prepared.payload,
  });
}

async function updateChoirScore(choirIdOrParams, scoreIdArg, modelArg, options = {}) {
  assertChoirEnabled();
  const params = typeof choirIdOrParams === 'string'
    ? { choirId: choirIdOrParams, scoreId: scoreIdArg, model: modelArg, ...options }
    : (choirIdOrParams || {});
  const { choirId, scoreId, model, expectedVersion, expectedRevision, allowVectorPdfExport } = params;
  assertNoAudioPayload(params);
  if (!choirId || !scoreId) throw failure('LIBRARY_INVALID_SCORE', 'Choir ID and score ID are required.');
  await loadAsync('omr-microedit', () => require.async('../subpackages/omr/utils/omr-microedit.js'), MICROEDIT_MODULE).catch(() => null);
  const core = buildSafeScoreCore(model, { allowOmrFallback: true });
  assertConfirmedLocalScoreForCloud(model, core);
  const { wireRights, ...scoreData } = core;
  const cloud = await cloudForTap();
  const prepared = await uploadLargeScoreIfNeeded(cloud, scoreId, scoreData);
  return call(cloud, 'updateChoirScore', {
    choirId,
    scoreId,
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    allowVectorPdfExport: allowVectorPdfExport === true || wireRights.allowVectorPdfExport === true,
    ...prepared.payload,
  });
}

async function listChoirScores(choirIdOrParams) {
  assertChoirEnabled();
  const payload = typeof choirIdOrParams === 'string' ? { choirId: choirIdOrParams } : (choirIdOrParams || {});
  assertNoAudioPayload(payload);
  const res = await call(await cloudForTap(), 'listChoirScores', payload);
  return res.items || [];
}

async function getChoirScore(choirIdOrParams, scoreIdArg, options = {}) {
  assertChoirEnabled();
  const params = typeof choirIdOrParams === 'string'
    ? { choirId: choirIdOrParams, scoreId: scoreIdArg, ...options }
    : (choirIdOrParams || {});
  const { choirId, scoreId, importLocal = true } = params;
  assertNoAudioPayload({ choirId, scoreId });
  const record = await call(await cloudForTap(), 'getChoirScore', { choirId, scoreId });
  const unpacked = unpackXml(record);
  if (!importLocal) return unpacked;
  return importDownloadedScore(unpacked);
}

// --- Share Tokens (Tier 1) & Single-Claim Snapshots (Tier 1/2) ---

async function createShareToken(modelOrParams, options = {}) {
  const params = modelOrParams && modelOrParams.xml
    ? { model: modelOrParams, ...options }
    : (modelOrParams || {});
  const mode = params.mode || (cloudConfig.TIER_MODE === 'tier2' ? 'snapshot' : 'token');
  assertShareEnabled(mode);
  assertNoAudioPayload(params);
  const targetModel = params.model;
  await loadAsync('omr-microedit', () => require.async('../subpackages/omr/utils/omr-microedit.js'), MICROEDIT_MODULE).catch(() => null);
  const core = buildSafeScoreCore(targetModel, { allowOmrFallback: true });
  assertConfirmedLocalScoreForCloud(targetModel, core);
  const rights = core.wireRights;
  if (rights.visibility === 'choir_only' || rights.licenseSource === 'choir_authorized') {
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Choir-only scores cannot be shared externally.');
  }
  if (rights.visibility === 'share_readonly') {
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Read-only shared scores cannot be re-forwarded.');
  }
  if (rights.allowForwardAndBackup !== true) {
    throw failure('LIBRARY_RIGHTS_FORBIDDEN', 'Sharing requires explicit forward/backup authorization.');
  }
  const { wireRights, ...scoreData } = core;
  const cloud = await cloudForTap();
  const scopeId = targetModel.id;
  const prepared = await uploadLargeScoreIfNeeded(cloud, scopeId, scoreData);
  return call(cloud, 'createShareToken', {
    mode,
    localId: targetModel.id,
    ...(params.note ? { note: params.note } : {}),
    ...(params.ttlHours !== undefined ? { ttlHours: params.ttlHours } : {}),
    ...wireRights,
    ...prepared.payload,
  });
}

async function claimShareToken(shareTokenOrParams, options = {}) {
  assertShareEnabled();
  const params = typeof shareTokenOrParams === 'string'
    ? { shareToken: shareTokenOrParams, ...options }
    : (shareTokenOrParams || {});
  const { shareToken, importLocal = true } = params;
  assertNoAudioPayload({ shareToken });
  const record = await call(await cloudForTap(), 'claimShareToken', { shareToken });
  const unpacked = unpackXml(record);
  if (!importLocal) return unpacked;
  return {
    record: unpacked,
    model: importDownloadedScore(unpacked),
  };
}

async function revokeShareToken(shareTokenOrParams) {
  assertShareEnabled();
  const payload = typeof shareTokenOrParams === 'string' ? { shareToken: shareTokenOrParams } : (shareTokenOrParams || {});
  assertNoAudioPayload(payload);
  return call(await cloudForTap(), 'revokeShareToken', payload);
}

// --- Musical Errata Inbox (Tier 1) & Independent Abuse Reporting (All Cloud Tiers) ---

async function submitErrata(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'submitErrata', params);
}

async function listErrata(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  const res = await call(await cloudForTap(), 'listErrata', params);
  return res.items || [];
}

async function resolveErrata(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'resolveErrata', params);
}

async function reportAbuse(params = {}) {
  return call(await cloudForTap(), 'reportAbuse', params);
}

// --- Choir Section-Leader & Voice Homework Workflow (Tier 1) ---

async function createHomeworkAssignment(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'createHomeworkAssignment', params);
}

async function listHomeworkAssignments(choirIdOrParams) {
  assertChoirEnabled();
  const payload = typeof choirIdOrParams === 'string' ? { choirId: choirIdOrParams } : (choirIdOrParams || {});
  assertNoAudioPayload(payload);
  const res = await call(await cloudForTap(), 'listHomeworkAssignments', payload);
  return res.items || [];
}

async function closeHomeworkAssignment(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'closeHomeworkAssignment', params);
}

async function submitHomeworkAudio({ choirId, assignmentId, tempFilePath, durationSec, byteSize, note, partRole } = {}) {
  assertChoirEnabled();
  if (!choirId || !assignmentId) {
    throw failure('LIBRARY_INVALID_SCORE', 'Choir ID and assignment ID are required.');
  }
  if (typeof tempFilePath !== 'string' || !tempFilePath.trim()) {
    throw failure('LIBRARY_INVALID_SCORE', 'Audio file path is required.');
  }
  const dur = Number(durationSec);
  if (!Number.isFinite(dur) || dur < 1 || dur > 240) {
    throw failure('LIBRARY_INVALID_SCORE', 'Audio duration must be between 1 and 240 seconds.');
  }
  let size = Number(byteSize);
  if (!Number.isSafeInteger(size) || size < 1) {
    try {
      const fsm = typeof wx !== 'undefined' && typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
      const stat = fsm && typeof fsm.statSync === 'function' ? fsm.statSync(tempFilePath) : null;
      if (stat && Number.isSafeInteger(stat.size)) size = stat.size;
    } catch (_) { /* Keep validation below. */ }
  }
  if (!Number.isSafeInteger(size) || size < 1 || size > 3 * 1024 * 1024) {
    throw failure('LIBRARY_INVALID_SCORE', 'Audio file size must be between 1 byte and 3 MiB.');
  }
  const extMatch = /\.(mp3|m4a|aac)(?:$|\?)/i.exec(tempFilePath.trim());
  const ext = extMatch ? extMatch[1].toLowerCase() : 'mp3';
  if (note !== undefined && typeof note !== 'string') {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid homework note.');
  }
  assertNoAudioPayload({ choirId, assignmentId, durationSec: dur, byteSize: size, note, partRole });

  const cloud = await cloudForTap();
  if (typeof cloud.uploadFile !== 'function') {
    throw failure('LIBRARY_UNAVAILABLE', 'Cloud file upload is unavailable.');
  }
  const reserved = await call(cloud, 'reserveHomeworkUpload', {
    choirId,
    assignmentId,
    byteSize: size,
    durationSec: dur,
    ext,
    ...(partRole ? { partRole } : {}),
  });
  if (!reserved.uploadToken || !reserved.cloudPath) {
    throw failure('LIBRARY_STORAGE_FORBIDDEN', 'Failed to reserve homework audio upload.');
  }
  const uploaded = await cloud.uploadFile({
    cloudPath: reserved.cloudPath,
    filePath: tempFilePath,
    config,
  });
  const audioFileID = uploaded?.fileID;
  if (typeof audioFileID !== 'string' || !audioFileID.endsWith('/' + reserved.cloudPath)) {
    throw failure('LIBRARY_STORAGE_FORBIDDEN', 'Uploaded audio file ID could not be verified.');
  }
  return call(cloud, 'submitHomework', {
    choirId,
    assignmentId,
    uploadToken: reserved.uploadToken,
    audioFileID,
    durationSec: dur,
    byteSize: size,
    ...(note !== undefined ? { note } : {}),
    ...(partRole ? { partRole } : {}),
  });
}

async function withdrawHomework(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'withdrawHomework', params);
}

async function listHomeworkSubmissions(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'listHomeworkSubmissions', params);
}

async function getHomeworkAudioUrl(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'getHomeworkAudioUrl', params);
}

async function reviewHomework(params = {}) {
  assertChoirEnabled();
  assertNoAudioPayload(params);
  return call(await cloudForTap(), 'reviewHomework', params);
}

// --- Choir GPS Rehearsal Check-In Workflow (Tier 1) ---

function requireStringId(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw failure('LIBRARY_INVALID_SCORE', `${label} is required.`);
  }
  return value.trim();
}

async function createChoirCheckin(params = {}) {
  assertChoirEnabled();
  if (!params || typeof params !== 'object') {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid check-in parameters.');
  }
  assertNoAudioPayload(params);
  const choirId = requireStringId(params.choirId, 'Choir ID');
  const title = requireStringId(params.title, 'Check-in title');
  if (title.length > 60) {
    throw failure('LIBRARY_INVALID_SCORE', 'Check-in title must be 1-60 characters.');
  }
  if (params.endsAt === undefined || params.endsAt === null || params.endsAt === '') {
    throw failure('LIBRARY_INVALID_SCORE', 'Check-in end time is required.');
  }
  const loc = params.location;
  if (
    !loc || typeof loc !== 'object' || Array.isArray(loc) ||
    typeof loc.latitude !== 'number' || !Number.isFinite(loc.latitude) ||
    typeof loc.longitude !== 'number' || !Number.isFinite(loc.longitude)
  ) {
    throw failure('LIBRARY_INVALID_SCORE', 'Valid check-in location coordinates are required.');
  }
  const payload = {
    choirId,
    title,
    endsAt: params.endsAt,
    location: {
      latitude: loc.latitude,
      longitude: loc.longitude,
      ...(typeof loc.name === 'string' ? { name: loc.name.trim() } : {}),
      ...(typeof loc.address === 'string' ? { address: loc.address.trim() } : {}),
    },
    ...(params.startsAt !== undefined && params.startsAt !== null ? { startsAt: params.startsAt } : {}),
    ...(params.radiusMeters !== undefined && params.radiusMeters !== null ? { radiusMeters: params.radiusMeters } : {}),
  };
  return call(await cloudForTap(), 'createCheckin', payload);
}

async function closeChoirCheckin(choirIdOrParams, checkinIdArg) {
  assertChoirEnabled();
  const raw = typeof choirIdOrParams === 'string'
    ? { choirId: choirIdOrParams, checkinId: checkinIdArg }
    : (choirIdOrParams || {});
  assertNoAudioPayload(raw);
  const payload = {
    choirId: requireStringId(raw.choirId, 'Choir ID'),
    checkinId: requireStringId(raw.checkinId, 'Check-in ID'),
  };
  return call(await cloudForTap(), 'closeCheckin', payload);
}

async function listChoirCheckins(choirIdOrParams, options = {}) {
  assertChoirEnabled();
  const raw = typeof choirIdOrParams === 'string'
    ? { choirId: choirIdOrParams, ...options }
    : (choirIdOrParams || {});
  assertNoAudioPayload(raw);
  const payload = {
    choirId: requireStringId(raw.choirId, 'Choir ID'),
    ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
  };
  return call(await cloudForTap(), 'listCheckins', payload);
}

async function submitChoirCheckin(params = {}) {
  assertChoirEnabled();
  if (!params || typeof params !== 'object') {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid check-in submission.');
  }
  assertNoAudioPayload(params);
  const choirId = requireStringId(params.choirId, 'Choir ID');
  const checkinId = requireStringId(params.checkinId, 'Check-in ID');
  if (
    typeof params.latitude !== 'number' || !Number.isFinite(params.latitude) ||
    params.latitude < -90 || params.latitude > 90 ||
    typeof params.longitude !== 'number' || !Number.isFinite(params.longitude) ||
    params.longitude < -180 || params.longitude > 180
  ) {
    throw failure('LIBRARY_INVALID_SCORE', 'Valid GPS latitude and longitude are required.');
  }
  const payload = {
    choirId,
    checkinId,
    latitude: params.latitude,
    longitude: params.longitude,
    ...(params.accuracy !== undefined && params.accuracy !== null ? { accuracy: params.accuracy } : {}),
  };
  return call(await cloudForTap(), 'submitCheckin', payload);
}

async function markChoirCheckinMember(params = {}) {
  assertChoirEnabled();
  if (!params || typeof params !== 'object') {
    throw failure('LIBRARY_INVALID_SCORE', 'Invalid attendance update parameters.');
  }
  assertNoAudioPayload(params);
  const choirId = requireStringId(params.choirId, 'Choir ID');
  const checkinId = requireStringId(params.checkinId, 'Check-in ID');
  const targetOpenId = requireStringId(params.targetOpenId, 'Target member openId');
  if (params.status !== 'present' && params.status !== 'leave' && params.status !== 'absent') {
    throw failure('LIBRARY_INVALID_SCORE', 'Attendance status must be present, leave, or absent.');
  }
  if (params.note !== undefined && params.note !== null && typeof params.note !== 'string') {
    throw failure('LIBRARY_INVALID_SCORE', 'Attendance note must be a string.');
  }
  const payload = {
    choirId,
    checkinId,
    targetOpenId,
    status: params.status,
    ...(typeof params.note === 'string' ? { note: params.note.trim() } : {}),
  };
  return call(await cloudForTap(), 'markCheckinMember', payload);
}

async function getChoirCheckinDetail(choirIdOrParams, checkinIdArg) {
  assertChoirEnabled();
  const raw = typeof choirIdOrParams === 'string'
    ? { choirId: choirIdOrParams, checkinId: checkinIdArg }
    : (choirIdOrParams || {});
  assertNoAudioPayload(raw);
  const payload = {
    choirId: requireStringId(raw.choirId, 'Choir ID'),
    checkinId: requireStringId(raw.checkinId, 'Check-in ID'),
  };
  return call(await cloudForTap(), 'getCheckinDetail', payload);
}

async function getChoirAttendanceSummary(choirIdOrParams, options = {}) {
  assertChoirEnabled();
  const raw = typeof choirIdOrParams === 'string'
    ? { choirId: choirIdOrParams, ...options }
    : (choirIdOrParams || {});
  assertNoAudioPayload(raw);
  const payload = {
    choirId: requireStringId(raw.choirId, 'Choir ID'),
    ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
  };
  return call(await cloudForTap(), 'getAttendanceSummary', payload);
}

module.exports = {
  CLOUD_ENV_ID,
  FUNCTION_NAME,
  buildSafeUserScorePayload,
  choirScoreLocalId,
  importDownloadedScore,
  listCuratedScores,
  downloadCuratedScore,
  listCloudUserScores,
  syncLocalScoreToCloud,
  restoreCloudUserScore,
  deleteCloudUserScore,
  verifyModelExportRights,
  createChoir,
  joinChoir,
  listMyChoirs,
  leaveChoir,
  listChoirMembers,
  revokeChoirMember,
  setChoirMemberRole,
  rotateInviteCode,
  publishChoirScore,
  updateChoirScore,
  listChoirScores,
  getChoirScore,
  createShareToken,
  claimShareToken,
  revokeShareToken,
  submitErrata,
  listErrata,
  resolveErrata,
  reportAbuse,
  createHomeworkAssignment,
  listHomeworkAssignments,
  closeHomeworkAssignment,
  submitHomeworkAudio,
  withdrawHomework,
  listHomeworkSubmissions,
  getHomeworkAudioUrl,
  reviewHomework,
  createChoirCheckin,
  closeChoirCheckin,
  listChoirCheckins,
  submitChoirCheckin,
  markChoirCheckinMember,
  getChoirCheckinDetail,
  getChoirAttendanceSummary,
};
