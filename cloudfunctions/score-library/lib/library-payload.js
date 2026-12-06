/** Score library privacy and Contract A validation shared with the independently deployed function. */
const AUDIO_WORD = /(?:^|[^a-z0-9])(?:audio|pcm|recording|recordings|microphone|mic|samples|wav|mp3|m4a|ogg|aac|flac|opus|webm|voicebuffer)(?=$|[^a-z0-9])/i;
const MEDIA_VALUE = /data\s*:|audio\/|\.(?:wav|mp3|pcm|m4a|silk|ogg|aac|flac|opus|webm)|[A-Za-z0-9+/_-]{192}/i;
const CLOUD_SCORE_XML_FILE_ID = /^cloud:\/\/[A-Za-z0-9._-]{1,128}\/(?:user-scores\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,128}\/[a-f0-9]{64}-[a-f0-9]{32}|(?:user-scores-verified|choir-scores)\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,128}\/[a-f0-9]{64})\.xml$/;
const AUDIO_TAG = /^(?:[\w-]+:)?(?:audio|recording|pcm|microphone|mic|samples|audioBuffer|voiceBuffer|play|listen)$/i;
const BINARY_XML = /[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/;

const LICENSE_SOURCES = ['public_domain', 'original_cc0', 'user_imported', 'choir_authorized', 'private_rehearsal'];
const VISIBILITY_SCOPES = ['public_curated', 'private_local', 'choir_only', 'share_readonly'];
const CONTENT_STATUSES = ['active', 'pending_review', 'rejected', 'revoked', 'takedown'];
const BACKUP_ALLOWED_LICENSES = new Set(['public_domain', 'original_cc0', 'user_imported']);
const BACKUP_ALLOWED_VISIBILITIES = new Set(['public_curated', 'private_local']);

function audioForbidden() {
  throw Object.assign(new Error('Score backups cannot contain microphone recordings or audio data.'),
    { code: 'LIBRARY_AUDIO_FORBIDDEN' });
}

function rightsForbidden(message = 'This score cannot be exported or backed up under its authorization settings.') {
  throw Object.assign(new Error(message), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });
}

function assertNoAudioPayload(value) {
  const seen = new Set();
  const reject = audioForbidden;
  function scan(entry, depth) {
    if (typeof entry === 'string') {
      if (CLOUD_SCORE_XML_FILE_ID.test(entry)) return;
      if (MEDIA_VALUE.test(entry) || /^(?:audio|pcm|recording|mic|samples|voiceBuffer|audioBuffer|wav|mp3|m4a|ogg|aac)$/i.test(entry)) reject();
      return;
    }
    if (entry === null || typeof entry !== 'object' || seen.has(entry)) return;
    if (depth > 20 || ArrayBuffer.isView(entry) || entry instanceof ArrayBuffer) reject();
    if (Array.isArray(entry) && entry.some((element) => typeof element === 'number')) reject();
    seen.add(entry);
    for (const [key, child] of Object.entries(entry)) {
      const words = key.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
      const compact = key.replace(/[^a-z0-9]/gi, '');
      if (AUDIO_WORD.test(words) || /^(?:audio|pcm|recording|microphone|micaudio|micbuffer|micsamples|voicebuffer)/i.test(compact)) reject();
      scan(child, depth + 1);
    }
  }
  scan(value, 0);
}

function invalid(field) {
  throw Object.assign(new Error('Invalid score library field: ' + field), { code: 'LIBRARY_INVALID_SCORE' });
}

const whole = (value) => Number.isSafeInteger(value) && value >= 0;
const positiveInt = (value) => whole(value) && value > 0;
const boolean = (value) => typeof value === 'boolean';
const string = (limit) => (value) => typeof value === 'string' && value.length <= limit;
const name = (value) => string(128)(value) && value.trim().length > 0;
const revisionOf = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const localIdOf = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const oneOf = (...values) => (value) => values.includes(value);
const kind = oneOf('bar-duration', 'unknown-symbol', 'unassigned-staff', 'chord-polyphony',
  'tempo-review', 'tempo-conflict', 'mark-conflict', 'edit-dropped');

function fields(value, required, optional = {}) {
  const proto = value && Object.getPrototypeOf(value);
  if (!value || typeof value !== 'object' || (proto !== Object.prototype && proto !== null)) invalid('object');
  for (const key of Reflect.ownKeys(value)) {
    if (!Object.hasOwnProperty.call(required, key) && !Object.hasOwnProperty.call(optional, key)) invalid(String(key));
  }
  for (const [key, check] of Object.entries(required)) if (!check(value[key])) invalid(key);
  for (const [key, check] of Object.entries(optional)) {
    if (Object.prototype.hasOwnProperty.call(value, key) && !check(value[key])) invalid(key);
  }
  return true;
}

function arrayOf(check, max = 2048) {
  return (value) => {
    if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) return false;
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwnProperty.call(value, i) || !check(value[i])) return false;
    }
    return true;
  };
}

const partIds = arrayOf(name, 128);
const roles = ['S', 'A', 'T', 'B'];
const bindingRequired = { role: oneOf(...roles), partId: name, staff: positiveInt, voice: positiveInt, confirmed: boolean };
const choices = arrayOf((choice) => fields(choice, { measure: whole, entry: whole, noteIndex: whole, signature: string(8192) }));
const reviewRequired = { id: string(256), kind, resolved: boolean };
const reviewOptional = { page: whole, partId: name, measure: whole, measureIndex: whole, beat: Number.isFinite,
  entry: whole, markIndex: whole, message: string(300), severity: oneOf('review', 'soft'), dismissed: boolean };

const rightsFields = {
  licenseSource: oneOf(...LICENSE_SOURCES),
  visibility: oneOf(...VISIBILITY_SCOPES),
  allowForwardAndBackup: boolean,
  allowVectorPdfExport: boolean,
  choirId: (value) => value === null || localIdOf(value),
  ownerOpenId: (value) => value === null || localIdOf(value),
  contentStatus: oneOf(...CONTENT_STATUSES),
};

function validateRightsMetadata(rights, { requireCore = true } = {}) {
  if (requireCore) {
    const { choirId, ownerOpenId, ...required } = rightsFields;
    return fields(rights, required, { choirId, ownerOpenId });
  }
  return fields(rights, {}, rightsFields);
}

function assertRightsForBackup(value) {
  if (!value || typeof value !== 'object') rightsForbidden('Missing score rights metadata.');
  for (const [key, check] of Object.entries(rightsFields)) {
    if (Object.prototype.hasOwnProperty.call(value, key) && !check(value[key])) invalid(key);
  }
  if (value.contentStatus !== 'active') {
    rightsForbidden('Score rights are not active for cloud backup.');
  }
  if (!BACKUP_ALLOWED_LICENSES.has(value.licenseSource)) {
    rightsForbidden('This license source does not permit personal cloud backup.');
  }
  if (!BACKUP_ALLOWED_VISIBILITIES.has(value.visibility)) {
    rightsForbidden('This visibility scope does not permit personal cloud backup.');
  }
  if (value.allowForwardAndBackup !== true) {
    rightsForbidden('Cloud backup requires explicit owner forward/backup authorization.');
  }
  if (value.choirId !== undefined && value.choirId !== null) {
    rightsForbidden('Choir-scoped scores cannot be backed up into personal storage.');
  }
  return true;
}

function validateMapping(mapping) {
  return fields(mapping, { revision: revisionOf, bindings: arrayOf((binding) => fields(binding, bindingRequired,
    { resolvedChoices: choices }), 4) }, { allowUnison: boolean, pianoPartIds: partIds });
}

const reviewFields = { mapping: (value) => value === null || validateMapping(value), pianoPartIds: partIds,
  reviewStatus: oneOf('draft', 'confirmed'), lowConfidenceCount: whole, hasAmbiguity: boolean,
  reviewItems: arrayOf((item) => fields(item, reviewRequired, reviewOptional)) };

function validateBackup(value) {
  assertNoAudioPayload(value);
  fields(value, { localId: localIdOf, title: (title) => string(256)(title) && !!title.trim(), revision: revisionOf }, {
    ...reviewFields, ...rightsFields, source: oneOf('omr', 'musicxml', 'dolcechoir'), xmlInline: (xml) => typeof xml === 'string',
    xmlFileID: string(512),
  });
  if (('xmlInline' in value) === ('xmlFileID' in value)) invalid('xmlInline/xmlFileID');
  if (value.mapping && value.mapping.revision !== value.revision) invalid('mapping.revision');
}

function mappingToWire(mapping) {
  if (mapping === null || mapping === undefined) return null;
  const localBinding = { name, allowUnison: boolean, notes: choices, resolvedChoices: choices };
  fields(mapping, { revision: revisionOf, bindings: arrayOf((binding) => fields(binding, bindingRequired, localBinding), 4) },
    { version: oneOf(1), allowUnison: boolean, pianoPartIds: partIds });
  const { version, bindings, ...metadata } = mapping;
  if (bindings.some((binding) => binding.allowUnison)) metadata.allowUnison = true;
  return { ...metadata, bindings: bindings.map(({ name, allowUnison, notes, resolvedChoices = notes, ...binding }) =>
    resolvedChoices ? { ...binding, resolvedChoices } : binding) };
}

function mappingFromWire(mapping) {
  if (mapping === null || mapping === undefined) return null;
  validateMapping(mapping);
  return { version: 1, ...mapping, bindings: mapping.bindings.map(({ resolvedChoices, ...binding }) => ({
    ...binding, name: binding.role, ...(mapping.allowUnison && binding.confirmed ? { allowUnison: true } : {}),
    ...(resolvedChoices ? { notes: resolvedChoices } : {}),
  })) };
}

function reviewItemToWire(item, measureIndex) {
  // Recognizer diagnostics and geometry stay local. Validate their known keys before omitting them.
  const local = { system: whole, row: whole, count: whole, sum: Number.isFinite, expect: Number.isFinite,
    pitches: arrayOf(name), noteId: name, noteIds: arrayOf(name), markIds: arrayOf(name), noteIndex: whole,
    pitched: boolean, bpm: Number.isFinite, measureNumber: name };
  const normalized = Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined));
  fields(normalized, { id: reviewRequired.id, kind }, { ...reviewOptional, ...local,
    measure: (value) => whole(value) || name(value), resolved: boolean,
    entry: (value) => whole(value) || name(value) });
  const result = { id: item.id, kind: item.kind, resolved: item.resolved === true };
  for (const [key, check] of Object.entries(reviewOptional)) if (check(item[key])) result[key] = item[key];
  if (whole(measureIndex)) result.measureIndex = measureIndex;
  return result;
}

function readLibraryXml(xml, { parseXml, loadScoreDoc }) {
  if (typeof xml === 'string') {
    assertNoAudioPayload(xml);
    if (BINARY_XML.test(xml)) audioForbidden();
  }
  try {
    if (typeof xml !== 'string' || /<!ENTITY\b/i.test(xml)) throw new Error('Invalid XML source');
    const root = parseXml(xml).documentElement;
    if (!['score-partwise', 'score-timewise'].includes(root.tagName)) throw new Error('Invalid MusicXML root');
    if (root.tagName === 'score-timewise') {
      const partList = root.children.find((node) => node.tagName === 'part-list');
      const declared = (partList?.children || []).filter((node) => node.tagName === 'score-part')
        .map((node) => node.getAttribute('id'));
      const ids = new Set(declared);
      for (const measure of root.children.filter((node) => node.tagName === 'measure')) {
        const parts = measure.children.filter((node) => node.tagName === 'part').map((node) => node.getAttribute('id'));
        if (!ids.size || ids.has(null) || ids.has('') || ids.size !== declared.length ||
            parts.length !== ids.size || new Set(parts).size !== ids.size || parts.some((id) => !ids.has(id))) {
          throw Object.assign(new Error(`Invalid timewise measure ${measure.getAttribute('number') ?? ''}: expected one entry for every declared part.`),
            { code: 'LIBRARY_INVALID_XML' });
        }
      }
    }
    const pending = [root];
    while (pending.length) {
      const el = pending.pop();
      if (AUDIO_TAG.test(el.tagName) || AUDIO_WORD.test(el.tagName)) audioForbidden();
      for (const attr of el.attributes) {
        assertNoAudioPayload(attr.value);
        if (BINARY_XML.test(attr.value) || AUDIO_WORD.test(attr.name)) audioForbidden();
      }
      for (const child of el.childNodes) {
        if (child.type) {
          assertNoAudioPayload(child.data);
          if (BINARY_XML.test(child.data)) audioForbidden();
        } else pending.push(child);
      }
    }
    const doc = loadScoreDoc(xml);
    if (doc.songs[0]?.parts.some((part) => part.measures.length)) return doc;
  } catch (error) {
    if (error.code === 'LIBRARY_AUDIO_FORBIDDEN' || error.code === 'LIBRARY_INVALID_XML') throw error;
  }
  throw Object.assign(new Error('The score must be readable MusicXML.'), { code: 'LIBRARY_INVALID_XML' });
}

function validateCuratedReview(record, doc, projectChoir) {
  for (const [key, check] of Object.entries(reviewFields)) if (key in record && !check(record[key])) invalid(key);
  const mapping = record.mapping;
  if (!mapping || mapping.revision !== record.revision || mapping.bindings.length !== roles.length ||
      !roles.every((role) => mapping.bindings.some((binding) => binding.role === role && binding.confirmed)) ||
      record.reviewStatus === 'draft' || record.lowConfidenceCount > 0 || record.hasAmbiguity === true ||
      record.reviewItems?.some((item) => !item.resolved)) invalid('curated review state');
  const projection = projectChoir(doc, mappingFromWire(mapping), record.revision, { draftPreview: false });
  if (!projection.doc || projection.issues.length) invalid('curated projection');
}

module.exports = {
  LICENSE_SOURCES, VISIBILITY_SCOPES, CONTENT_STATUSES,
  assertNoAudioPayload, fields, revisionOf, localIdOf, validateBackup, reviewFields,
  rightsFields, validateRightsMetadata, assertRightsForBackup, rightsForbidden,
  mappingToWire, mappingFromWire, reviewItemToWire, readLibraryXml, validateCuratedReview, audioForbidden,
};
