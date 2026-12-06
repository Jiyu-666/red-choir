'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { deflateSync } = require('node:zlib');
const { serialize, deserialize } = require('node:v8');
// CloudBase Node 16.13 lacks structuredClone. Projection clones plain ScoreDoc data.
if (!globalThis.structuredClone) globalThis.structuredClone = (value) => deserialize(serialize(value));

const {
  assertNoAudioPayload, fields, localIdOf, revisionOf, validateBackup, validateRightsMetadata,
  assertRightsForBackup, mappingToWire, readLibraryXml, validateCuratedReview, audioForbidden,
} = require('./lib/library-payload.js');
const {
  EXPECTED_ENV, assertAppAndEnv, assertActiveContent, evaluateExit1aShare, evaluateExit3VectorPdfExport,
} = require('./lib/auth-guard.js');
const {
  resolveTierMode, assertTierFeature, checkTextModeration, extractScoreModerationText,
} = require('./lib/moderation.js');
const scoreParser = require('./lib/score.cjs');
const { projectChoir } = require('./lib/performance.cjs');
const BUILTIN_CURATED_SEED = require('./curated-seed.js');
const demoScores = require('./lib/demo-scores.json');

const ENV_ID = EXPECTED_ENV;
const INLINE_LIMIT = 450 * 1024;
const FILE_LIMIT = 2 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 650 * 1024;
const TRANSPORT_COMPRESS_THRESHOLD = 64 * 1024;
const METADATA_LIMIT = 64 * 1024;
const CHOIR_SCORE_CACHE_MAX = 16;
const BINARY_XML_RE = /[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/;
const CURATED_COLLECTION = 'curated_scores';
const USER_COLLECTION = 'user_scores';
const RESERVATIONS = 'user_score_uploads';
const CHOIRS = 'choirs';
const CHOIR_MEMBERS = 'choir_members';
const CHOIR_SCORES = 'choir_scores';
const CHOIR_ASSIGNMENTS = 'choir_assignments';
const CHOIR_HOMEWORK = 'choir_homework';
const CHOIR_CHECKINS = 'choir_checkins';
const CHOIR_CHECKIN_RECORDS = 'choir_checkin_records';
const SHARE_TOKENS = 'share_tokens';
const SHARE_SNAPSHOTS = 'share_snapshots';
const ERRATA_INBOX = 'errata_inbox';
const ABUSE_REPORTS = 'abuse_reports';
const ANNOUNCEMENTS = 'announcements';
const RESERVATION_TTL = 15 * 60 * 1000;
const HOMEWORK_MAX_BYTES = 3 * 1024 * 1024;
const HOMEWORK_MAX_DURATION_SEC = 240;
const HOMEWORK_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const HOMEWORK_EXTS = new Set(['mp3', 'm4a', 'aac']);
const HOMEWORK_AUDIO_ACTIONS = new Set(['reserveHomeworkUpload', 'submitHomework']);
const MAX_CHOIR_MEMBERS = 200;
const MAX_CHOIR_SCORES = 100;
const INVITE_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SHARE_TOKEN_MAX_TTL_HOURS = 168;
const SHARE_SNAPSHOT_TTL_HOURS = 24;
const DEFAULT_AUTO_QUARANTINE_THRESHOLD = 3;
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const storagePath = /^cloud:\/\/([a-zA-Z0-9._-]+)\/(.+)$/;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const ANON_ACTIONS = new Set(['ping', 'listCurated', 'getCurated', 'getAnnouncement']);
const PART_ROLES = new Set(['S', 'A', 'T', 'B']);
const ERRATA_ISSUE_KINDS = new Set([
  'wrong-pitch', 'wrong-rhythm', 'missing-note', 'lyrics-typo',
  'repeat-order', 'tempo-mark', 'other',
]);
const ABUSE_TARGET_TYPES = new Set([
  'choir', 'choir_score', 'share_token', 'share_snapshot',
  'user_score', 'curated_score', 'errata', 'choir_homework', 'choir_assignment',
]);
const ALLOWED_SCORE_SOURCES = new Set(['omr', 'musicxml', 'dolcechoir', 'curated']);
const ABUSE_REASON_CODES = new Set([
  'copyright', 'pornography', 'violence', 'harassment', 'illegal', 'spam', 'other',
]);

const SCORE_FIELDS = ['title', 'source', 'revision', 'mapping', 'pianoPartIds', 'reviewStatus', 'lowConfidenceCount', 'hasAmbiguity', 'reviewItems'];
const RIGHTS_FIELD_NAMES = ['licenseSource', 'visibility', 'allowForwardAndBackup', 'allowVectorPdfExport', 'choirId', 'ownerOpenId', 'contentStatus'];
const USER_FIELDS = ['localId', 'updatedAt', ...SCORE_FIELDS, ...RIGHTS_FIELD_NAMES];
const USER_LIST_FIELDS = ['localId', 'title', 'revision', 'reviewStatus', 'lowConfidenceCount', 'updatedAt', ...RIGHTS_FIELD_NAMES];
const CHOIR_SCORE_LIST_FIELDS = [
  'scoreId', 'choirId', 'title', 'source', 'revision', 'version',
  'reviewStatus', 'lowConfidenceCount', 'updatedAt', ...RIGHTS_FIELD_NAMES,
];
const CURATED_LIST_PROJECTION = {
  _id: true, id: true, slug: true, title: true, titleEn: true, composer: true,
  voicing: true, license: true, demoSongId: true, updatedAt: true,
  licenseSource: true, visibility: true, allowForwardAndBackup: true,
  allowVectorPdfExport: true, contentStatus: true,
};
const USER_LIST_PROJECTION = Object.fromEntries(USER_LIST_FIELDS.map((k) => [k, true]));
const CHOIR_SCORE_LIST_PROJECTION = Object.fromEntries(CHOIR_SCORE_LIST_FIELDS.map((k) => [k, true]));

function withProjection(query, projection) {
  return typeof query.field === 'function' ? query.field(projection) : query;
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function collectionMissing(error) {
  return Number(error?.errCode ?? error?.code) === -502005 ||
    /collection.{0,100}(?:not exist|not found|does not exist)|DATABASE_COLLECTION_NOT_EXIST/i.test(error?.errMsg || error?.message || '');
}

function pick(record, keys) {
  return Object.fromEntries(keys.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]));
}

function isPositiveInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isChoirCto(role) {
  return role === 'cto';
}

function isChoirAdmin(role) {
  return role === 'cto' || role === 'leader';
}

function randomInviteCode(length = 8) {
  const bytes = randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i++) code += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length];
  return code;
}

function memberDocId(choirId, openid) {
  return sha256(choirId + '\0' + openid).slice(0, 32);
}

function choirScoreDocId(choirId, scoreId) {
  return sha256(choirId + '\0' + scoreId).slice(0, 32);
}

function homeworkDocId(assignmentId, openid) {
  return 'hw_' + assignmentId + '_' + sha256(openid).slice(0, 16);
}

function checkinRecordDocId(checkinId, openid) {
  return 'chkrec_' + sha256(checkinId + '\0' + openid).slice(0, 24);
}

function assertValidCoordinate(latitude, longitude, label = 'coordinates') {
  if (
    typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
    typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
  ) {
    fail('LIBRARY_INVALID_SCORE', `Invalid ${label} latitude/longitude.`);
  }
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  assertValidCoordinate(lat1, lng1, 'origin');
  assertValidCoordinate(lat2, lng2, 'target');
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return Math.max(0, Math.round(R * c));
}

function normalizeCheckinLocation(loc) {
  if (!loc || typeof loc !== 'object' || Array.isArray(loc)) {
    fail('LIBRARY_INVALID_SCORE', 'Check-in location is required.');
  }
  assertValidCoordinate(loc.latitude, loc.longitude, 'check-in location');
  if (loc.name !== undefined && loc.name !== null && typeof loc.name !== 'string') {
    fail('LIBRARY_INVALID_SCORE', 'Location name must be a string.');
  }
  if (loc.address !== undefined && loc.address !== null && typeof loc.address !== 'string') {
    fail('LIBRARY_INVALID_SCORE', 'Location address must be a string.');
  }
  const rawName = typeof loc.name === 'string' ? loc.name.trim() : '';
  const rawAddress = typeof loc.address === 'string' ? loc.address.trim() : '';
  if (rawName.length > 80) fail('LIBRARY_INVALID_SCORE', 'Location name must be <= 80 characters.');
  if (rawAddress.length > 160) fail('LIBRARY_INVALID_SCORE', 'Location address must be <= 160 characters.');
  return {
    name: rawName || '排练签到点',
    address: rawAddress,
    latitude: loc.latitude,
    longitude: loc.longitude,
  };
}

function parseTimestampMs(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) fail('LIBRARY_INVALID_SCORE', `Invalid ${label} timestamp.`);
    return Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) fail('LIBRARY_INVALID_SCORE', `Invalid ${label} date string.`);
    return ms;
  }
  fail('LIBRARY_INVALID_SCORE', `Invalid ${label}.`);
}

function computeCheckinPhase(checkin, nowMs = Date.now()) {
  if (!checkin || checkin.status === 'closed') return 'closed';
  const startsAtMs = Date.parse(checkin.startsAt);
  const endsAtMs = Date.parse(checkin.endsAt);
  if (Number.isFinite(startsAtMs) && nowMs < startsAtMs) return 'upcoming';
  if (Number.isFinite(endsAtMs) && nowMs > endsAtMs) return 'ended';
  return 'open';
}

function sanitizeCheckin(doc, nowMs = Date.now()) {
  if (!doc) return null;
  return {
    checkinId: doc.checkinId,
    choirId: doc.choirId,
    title: doc.title,
    startsAt: doc.startsAt,
    endsAt: doc.endsAt,
    location: doc.location,
    radiusMeters: doc.radiusMeters,
    status: doc.status || 'active',
    phase: computeCheckinPhase(doc, nowMs),
    createdByAlias: doc.createdByAlias || '',
    closedAt: doc.closedAt || null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function sanitizeCheckinRecord(rec) {
  if (!rec) return null;
  return {
    recordId: rec.recordId,
    checkinId: rec.checkinId,
    status: rec.status,
    source: rec.source,
    distanceMeters: rec.distanceMeters ?? null,
    note: rec.note || '',
    checkedInAt: rec.checkedInAt || null,
    updatedAt: rec.updatedAt || null,
  };
}

function computeCheckinStats(scopedMembers, recordsByOpenId) {
  let presentCount = 0;
  let leaveCount = 0;
  let absentCount = 0;
  for (const m of scopedMembers) {
    const rec = recordsByOpenId.get(m._openid);
    if (rec && rec.status === 'present') presentCount++;
    else if (rec && rec.status === 'leave') leaveCount++;
    else absentCount++;
  }
  return {
    totalMembers: scopedMembers.length,
    presentCount,
    leaveCount,
    absentCount,
  };
}

function sanitizeAssignment(doc, member, openid) {
  return {
    assignmentId: doc.assignmentId,
    choirId: doc.choirId,
    title: doc.title,
    measureRange: doc.measureRange || '',
    note: doc.note || '',
    dueText: doc.dueText || '',
    scoreId: doc.scoreId ?? null,
    scoreTitle: doc.scoreTitle || '',
    targetParts: Array.isArray(doc.targetParts) ? doc.targetParts : [],
    createdByAlias: doc.createdByAlias || '',
    createdByRole: doc.createdByRole || 'leader',
    status: doc.status || 'active',
    contentStatus: doc.contentStatus || 'active',
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    ...(member ? {
      canClose: isChoirAdmin(member.role) || (member.role === 'section_leader' && doc.createdByOpenId === openid),
    } : {}),
  };
}

function sanitizeHomeworkItem(row) {
  return {
    homeworkId: row.homeworkId,
    memberId: row.memberId,
    memberAlias: row.memberAlias,
    partRole: row.partRole,
    durationSec: row.durationSec,
    byteSize: row.byteSize,
    note: row.note || '',
    feedback: row.feedback || null,
    status: row.status,
    submittedAt: row.submittedAt,
    expiresAt: row.expiresAt,
    hasAudio: Boolean(row.audioFileID),
  };
}

function curatedMetadata(record) {
  const isJasmine = record.slug === 'jasmine-flower' || record.demoSongId === 'demo-jasmine-flower';
  return {
    ...pick(record, ['slug', 'title', 'titleEn', 'composer', 'voicing', 'license', 'demoSongId', 'updatedAt']),
    id: record.id || record._id || record.slug,
    licenseSource: record.licenseSource || (isJasmine ? 'public_domain' : 'original_cc0'),
    visibility: record.visibility || 'public_curated',
    allowForwardAndBackup: record.allowForwardAndBackup ?? true,
    allowVectorPdfExport: record.allowVectorPdfExport ?? true,
    choirId: null,
    ownerOpenId: null,
    contentStatus: record.contentStatus || 'active',
  };
}

function filePath(fileID) {
  const match = typeof fileID === 'string' && storagePath.exec(fileID);
  if (match && (match[1] === ENV_ID || match[1].startsWith(ENV_ID + '.'))) return match[2];
  return '';
}

function validateXml(xml, limit, revision, revisionError = 'LIBRARY_INVALID_XML') {
  if (typeof xml !== 'string') fail('LIBRARY_INVALID_XML', 'MusicXML is required.');
  if (Buffer.byteLength(xml, 'utf8') > limit) fail('LIBRARY_SCORE_TOO_LARGE', 'The score exceeds the MusicXML size limit.');
  const doc = readLibraryXml(xml, scoreParser);
  if (!revisionOf(revision) || sha256(xml) !== revision) fail(revisionError, 'MusicXML does not match the score revision.');
  return doc;
}

async function downloadScoreFile(cloud, fileID) {
  const { fileContent } = await cloud.downloadFile({ fileID });
  if (!Buffer.isBuffer(fileContent)) fail('LIBRARY_INVALID_XML', 'The MusicXML file could not be read.');
  if (fileContent.length > FILE_LIMIT) fail('LIBRARY_SCORE_TOO_LARGE', 'The score exceeds the MusicXML size limit.');
  const xml = fileContent.toString('utf8');
  if (!Buffer.from(xml, 'utf8').equals(fileContent)) audioForbidden();
  return { xml, fileContent };
}

function compressScoreForTransport(xml) {
  const utf8Bytes = Buffer.byteLength(xml, 'utf8');
  if (utf8Bytes <= TRANSPORT_COMPRESS_THRESHOLD) return null;
  const compressed = deflateSync(xml, { level: 1 });
  if (compressed.length > MAX_COMPRESSED_BYTES) {
    fail('LIBRARY_SCORE_TOO_LARGE', 'The compressed score exceeds the 650 KiB transport limit.');
  }
  return compressed.length < utf8Bytes ? compressed : null;
}

function xmlResponse(xml) {
  const compressed = compressScoreForTransport(xml);
  return compressed ? { xmlZlibBase64: compressed.toString('base64') } : { xmlInline: xml };
}

function createHandler({
  cloud,
  db = cloud.database(),
  tierMode: configuredTierMode,
  expectedEnv = EXPECTED_ENV,
  hasInjectedCloud = true,
  autoQuarantineThreshold = DEFAULT_AUTO_QUARANTINE_THRESHOLD,
  operatorOpenIds = [],
} = {}) {
  const tierMode = resolveTierMode(configuredTierMode);
  const operatorSet = new Set(Array.isArray(operatorOpenIds) ? operatorOpenIds : []);
  const choirScoreResponseCache = new Map();

  async function ensureCollectionSet(name, id, data) {
    try {
      await db.collection(name).doc(id).set({ data });
    } catch (error) {
      if (!collectionMissing(error)) throw error;
      if (typeof db.createCollection === 'function') {
        try { await db.createCollection(name); } catch (_) { /* Concurrent creation. */ }
        try {
          await db.collection(name).doc(id).set({ data });
          return;
        } catch (retryError) {
          if (!collectionMissing(retryError)) throw retryError;
        }
      }
      fail('LIBRARY_COLLECTION_MISSING', `Create the ${name} collection in the CloudBase console and retry.`);
    }
  }

  async function querySafe(name, fn, fallback = { data: [] }) {
    try {
      return await fn(db.collection(name));
    } catch (error) {
      if (collectionMissing(error)) return fallback;
      throw error;
    }
  }

  async function conditionalUpdate(name, filter, patch) {
    const query = db.collection(name).where(filter);
    if (typeof query.update === 'function') {
      const res = await query.update({ data: patch });
      return Number(res?.stats?.updated || 0);
    }
    const { data } = await query.limit(1).get();
    const row = data?.[0];
    if (!row) return 0;
    const id = row._id;
    await db.collection(name).doc(id).set({ data: { ...row, ...patch } });
    return 1;
  }

  async function deleteFile(fileID) {
    try {
      const result = await cloud.deleteFile({ fileList: [fileID] });
      const status = result?.fileList?.find((file) => file.fileID === fileID)?.status;
      if (status === 0 || status === -503003) return;
    } catch (error) {
      if (Number(error.errCode ?? error.code) === -503003) return;
      fail('LIBRARY_UNAVAILABLE', 'Cloud Storage could not remove the score file.');
    }
    fail('LIBRARY_UNAVAILABLE', 'Cloud Storage could not remove the score file.');
  }

  function ownedPath(fileID, openid) {
    return filePath(fileID).startsWith('user-scores-verified/' + openid + '/');
  }

  async function pruneFile(openid, xmlFileID) {
    if (!ownedPath(xmlFileID, openid)) return;
    const { data } = await db.collection('user_scores').where({ _openid: openid, xmlFileID }).limit(1).get();
    if (!data?.length) await deleteFile(xmlFileID);
  }

  async function reserveUpload(openid, event) {
    fields(event, { localId: localIdOf, revision: revisionOf });
    const { localId, revision } = event;
    const token = randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + RESERVATION_TTL);
    const data = { _openid: openid, localId, revision, expiresAt };
    await ensureCollectionSet(RESERVATIONS, token, data);
    return { ok: true, uploadPath: 'user-scores/' + openid + '/' + localId + '/' + revision + '-' + token + '.xml' };
  }

  async function findReservation(fileID, openid, localId, revision) {
    const path = filePath(fileID);
    if (!localIdOf(localId) || !revisionOf(revision)) fail('LIBRARY_STORAGE_FORBIDDEN', 'Invalid reservation scope.');
    const prefix = 'user-scores/' + openid + '/' + localId + '/' + revision + '-';
    const token = path.startsWith(prefix) && /^([a-f0-9]{32})\.xml$/.exec(path.slice(prefix.length))?.[1];
    if (token) {
      const query = db.collection(RESERVATIONS).where({ _id: token, _openid: openid, localId, revision });
      try {
        const { data } = await query.limit(1).get();
        if (data?.length) {
          if (new Date(data[0].expiresAt).getTime() > Date.now()) return query;
          await deleteFile(fileID);
          await query.remove();
        }
      } catch (error) {
        if (!collectionMissing(error)) throw error;
      }
    }
    fail('LIBRARY_STORAGE_FORBIDDEN', 'A current upload reservation is required for this score revision.');
  }

  async function curatedBy(field, value) {
    const result = await db.collection('curated_scores').where({ status: 'published', [field]: value }).limit(1).get();
    return result.data?.[0];
  }

  async function upsertUserScore(data, openid) {
    const collection = db.collection('user_scores');
    const existing = await collection.where({ _openid: openid, localId: data.localId }).limit(1).get();
    const prev = existing.data?.[0];
    if (prev?.contentStatus && prev.contentStatus !== 'active') {
      fail('LIBRARY_RIGHTS_REVOKED', `Backup is locked due to content status: ${prev.contentStatus}.`);
    }
    // A deterministic ID makes concurrent first writes use the same document.
    const id = prev?._id ||
      createHash('sha256').update(openid + '\0' + data.localId).digest('hex').slice(0, 32);
    await collection.doc(id).set({ data });
    return prev?.xmlFileID;
  }

  async function saveUserScore(data, openid) {
    try { return await upsertUserScore(data, openid); } catch (error) {
      if (!collectionMissing(error)) throw error;
      if (typeof db.createCollection === 'function') {
        try { await db.createCollection('user_scores'); } catch (_) { /* Concurrent creation. */ }
        try {
          return await upsertUserScore(data, openid);
        } catch (retryError) {
          if (!collectionMissing(retryError)) throw retryError;
        }
      }
      fail('LIBRARY_COLLECTION_MISSING', 'Create the user_scores collection in the CloudBase console and retry.');
    }
  }

  async function getChoirAndMembership(choirId, openid) {
    if (!localIdOf(choirId)) fail('LIBRARY_INVALID_SCORE', 'Invalid choir ID.');
    const [choirRes, memRes] = await Promise.all([
      querySafe(CHOIRS, (col) => col.where({ choirId }).limit(1).get()),
      querySafe(CHOIR_MEMBERS, (col) => col.where({ choirId, _openid: openid }).limit(1).get()),
    ]);
    const choir = choirRes.data?.[0];
    assertActiveContent(choir, 'choir workspace');
    const member = memRes.data?.[0];
    if (!member || member.status !== 'active') {
      fail('LIBRARY_RIGHTS_REVOKED', 'Active choir membership is required.');
    }
    return { choir, member };
  }

  async function isActiveChoirCto(choirId, openid) {
    if (!choirId || !openid) return false;
    const memRes = await querySafe(CHOIR_MEMBERS, (col) => col.where({ choirId, _openid: openid }).limit(1).get());
    const member = memRes.data?.[0];
    return Boolean(member && member.status === 'active' && isChoirCto(member.role));
  }

  async function isActiveChoirAdmin(choirId, openid) {
    if (!choirId || !openid) return false;
    const memRes = await querySafe(CHOIR_MEMBERS, (col) => col.where({ choirId, _openid: openid }).limit(1).get());
    const member = memRes.data?.[0];
    return Boolean(member && member.status === 'active' && isChoirAdmin(member.role));
  }

  async function syncChoirMemberCount(choirId, nowIso = new Date().toISOString()) {
    const activeMembers = await querySafe(CHOIR_MEMBERS, (col) =>
      col.where({ choirId, status: 'active' }).limit(MAX_CHOIR_MEMBERS + 1).get());
    const count = activeMembers.data?.length || 0;
    await conditionalUpdate(CHOIRS, { choirId }, { memberCount: count, updatedAt: nowIso });
    return count;
  }

  async function resolveVerifiedScoreXml(openid, request, scopeId) {
    const { revision, xmlInline, xmlFileID } = request;
    if ((xmlInline !== undefined) === (xmlFileID !== undefined)) {
      fail('LIBRARY_INVALID_SCORE', 'Provide exactly one of xmlInline or xmlFileID.');
    }
    const isStaged = xmlFileID !== undefined && filePath(xmlFileID).startsWith('user-scores/' + openid + '/');
    const reservation = isStaged ? await findReservation(xmlFileID, openid, scopeId, revision) : null;
    try {
      let xml;
      let fileContent;
      if (reservation) {
        ({ xml, fileContent } = await downloadScoreFile(cloud, xmlFileID));
      } else if (xmlFileID !== undefined) {
        if (!ownedPath(xmlFileID, openid)) fail('LIBRARY_STORAGE_FORBIDDEN', 'Score file is not owned by caller.');
        ({ xml, fileContent } = await downloadScoreFile(cloud, xmlFileID));
      } else {
        xml = xmlInline;
      }
      const doc = validateXml(xml, reservation || xmlFileID ? FILE_LIMIT : INLINE_LIMIT, revision, 'LIBRARY_INVALID_SCORE');
      compressScoreForTransport(xml);
      return { xml, fileContent, doc };
    } finally {
      if (reservation) {
        await deleteFile(xmlFileID);
        if ((await reservation.remove()).stats?.removed !== 1) {
          fail('LIBRARY_STORAGE_FORBIDDEN', 'A current upload reservation is required for this score revision.');
        }
      }
    }
  }

  function validateConfirmedScoreReview(request, doc) {
    const candidate = {
      revision: request.revision,
      mapping: request.mapping,
      pianoPartIds: request.pianoPartIds ?? [],
      reviewStatus: request.reviewStatus,
      lowConfidenceCount: request.lowConfidenceCount ?? 0,
      hasAmbiguity: request.hasAmbiguity ?? false,
      reviewItems: request.reviewItems ?? [],
    };
    validateCuratedReview(candidate, doc, projectChoir);
  }

  async function moderateScoreTexts(openid, title, xml, extraNotes = [], reviewItems = []) {
    await checkTextModeration({ cloud, openid, scene: 2, text: title, label: 'score title' });
    for (const [idx, note] of extraNotes.entries()) {
      if (note && String(note).trim()) {
        await checkTextModeration({ cloud, openid, scene: 2, text: note, label: `note-${idx}` });
      }
    }
    for (const [idx, item] of (Array.isArray(reviewItems) ? reviewItems : []).entries()) {
      if (typeof item?.message === 'string' && item.message.trim()) {
        await checkTextModeration({ cloud, openid, scene: 2, text: item.message, label: `review-item-${idx}` });
      }
    }
    const xmlText = extractScoreModerationText(xml, scoreParser.parseXml);
    if (xmlText) {
      await checkTextModeration({ cloud, openid, scene: 2, text: xmlText, label: 'score lyrics and annotations' });
    }
  }

  async function findShareRecord(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(token)) {
      fail('LIBRARY_INVALID_SCORE', 'Invalid share token.');
    }
    const tokenRes = await querySafe(SHARE_TOKENS, (col) => col.where({ token }).limit(1).get());
    if (tokenRes.data?.[0]) return { collection: SHARE_TOKENS, record: tokenRes.data[0] };
    const snapRes = await querySafe(SHARE_SNAPSHOTS, (col) => col.where({ token }).limit(1).get());
    if (snapRes.data?.[0]) return { collection: SHARE_SNAPSHOTS, record: snapRes.data[0] };
    return null;
  }

  async function applyTargetTakedown(targetType, targetId, choirId, reason, targetOwnerOpenId) {
    const nowIso = new Date().toISOString();
    const patch = { contentStatus: 'takedown', takedownReason: reason || 'takedown', updatedAt: nowIso };
    if (targetType === 'choir') {
      const res = await querySafe(CHOIRS, (col) => col.where({ choirId: targetId }).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Choir not found.');
      await conditionalUpdate(CHOIRS, { choirId: targetId }, { ...patch, status: 'takedown' });
      return res.data[0];
    }
    if (targetType === 'choir_score') {
      const filter = choirId ? { choirId, scoreId: targetId } : { scoreId: targetId };
      const res = await querySafe(CHOIR_SCORES, (col) => col.where(filter).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Choir score not found.');
      await conditionalUpdate(CHOIR_SCORES, { _id: res.data[0]._id }, patch);
      return res.data[0];
    }
    if (targetType === 'share_token') {
      const res = await querySafe(SHARE_TOKENS, (col) => col.where({ token: targetId }).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Share token not found.');
      await conditionalUpdate(SHARE_TOKENS, { _id: res.data[0]._id }, patch);
      return res.data[0];
    }
    if (targetType === 'share_snapshot') {
      const res = await querySafe(SHARE_SNAPSHOTS, (col) => col.where({ token: targetId }).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Share snapshot not found.');
      await conditionalUpdate(SHARE_SNAPSHOTS, { _id: res.data[0]._id }, patch);
      return res.data[0];
    }
    if (targetType === 'user_score') {
      if (!localIdOf(targetOwnerOpenId)) {
        fail('LIBRARY_INVALID_SCORE', 'targetOwnerOpenId is required for user_score takedown.');
      }
      const res = await querySafe(USER_COLLECTION, (col) =>
        col.where({ _openid: targetOwnerOpenId, localId: targetId }).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'User score not found.');
      await conditionalUpdate(USER_COLLECTION, { _id: res.data[0]._id }, patch);
      return res.data[0];
    }
    if (targetType === 'curated_score') {
      const res = await querySafe(CURATED_COLLECTION, (col) => col.where({ slug: targetId }).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Curated score not found.');
      await conditionalUpdate(CURATED_COLLECTION, { _id: res.data[0]._id }, patch);
      return res.data[0];
    }
    if (targetType === 'errata') {
      const res = await querySafe(ERRATA_INBOX, (col) => col.where({ errataId: targetId }).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Errata report not found.');
      await conditionalUpdate(ERRATA_INBOX, { _id: res.data[0]._id }, { ...patch, status: 'dismissed' });
      return res.data[0];
    }
    if (targetType === 'choir_assignment') {
      const filter = choirId ? { choirId, assignmentId: targetId } : { assignmentId: targetId };
      const res = await querySafe(CHOIR_ASSIGNMENTS, (col) => col.where(filter).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Homework assignment not found.');
      await conditionalUpdate(CHOIR_ASSIGNMENTS, { _id: res.data[0]._id }, { ...patch, status: 'takedown' });
      return res.data[0];
    }
    if (targetType === 'choir_homework') {
      const filter = choirId ? { choirId, homeworkId: targetId } : { homeworkId: targetId };
      const res = await querySafe(CHOIR_HOMEWORK, (col) => col.where(filter).limit(1).get());
      if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Homework submission not found.');
      const existing = res.data[0];
      if (existing.audioFileID) {
        try { await cloud.deleteFile({ fileList: [existing.audioFileID] }); } catch (_) { /* Best-effort cleanup. */ }
      }
      await conditionalUpdate(CHOIR_HOMEWORK, { _id: existing._id }, { ...patch, status: 'takedown', audioFileID: null });
      return existing;
    }
    fail('LIBRARY_INVALID_SCORE', 'Unsupported target type.');
  }

  return async function handler(event = {}) {
    try {
      const { action, userInfo: _userInfo, tcbContext: _tcbContext, ...request } = event || {};
      if (action !== 'syncUpsertUserScore' && action !== 'reportAbuse' && !HOMEWORK_AUDIO_ACTIONS.has(action)) {
        assertNoAudioPayload(event);
      }
      if (action === 'reportAbuse') {
        if (request.detail !== undefined && typeof request.detail !== 'string') fail('LIBRARY_INVALID_SCORE', 'Invalid abuse report detail.');
        assertNoAudioPayload({ ...request, detail: undefined });
      } else if (action === 'reserveHomeworkUpload') {
        const { ext: _ext, ...rest } = request;
        assertNoAudioPayload(rest);
      } else if (action === 'submitHomework') {
        const { audioFileID: _audioFileID, ...rest } = request;
        assertNoAudioPayload(rest);
      }

      const auth = assertAppAndEnv(cloud, {
        allowAnonymous: ANON_ACTIONS.has(action),
        expectedEnv,
        hasInjectedCloud,
      });
      const openid = auth.openid;

      switch (action) {
        case 'ping':
          return { ok: true, service: 'score-library', node: process.version };

        case 'getAnnouncement': {
          const res = await querySafe(ANNOUNCEMENTS, (col) =>
            col.where({ status: 'active' }).orderBy('updatedAt', 'desc').limit(10).get());
          const nowMs = Date.now();
          const active = (res.data || []).find((doc) => {
            if (!doc || doc.status !== 'active') return false;
            if (doc.expiresAt != null) {
              const exp = new Date(doc.expiresAt).getTime();
              if (!Number.isFinite(exp) || exp <= nowMs) return false;
            }
            return typeof (doc.message ?? doc.banner) === 'string' && String(doc.message ?? doc.banner).trim().length > 0;
          });
          if (!active) return { ok: true, banner: '' };
          const banner = String(active.message ?? active.banner ?? '').trim();
          assertNoAudioPayload({ banner });
          return { ok: true, banner };
        }

        case 'listCurated': {
          try {
            const { data } = await withProjection(
              db.collection(CURATED_COLLECTION).where({ status: 'published' }).orderBy('updatedAt', 'desc').limit(50),
              CURATED_LIST_PROJECTION
            ).get();
            const active = (data || []).filter((record) => !record.contentStatus || record.contentStatus === 'active');
            if (active.length) return { ok: true, items: active.map(curatedMetadata), source: 'db' };
            if (data?.length) return { ok: true, items: [], source: 'db' };
          } catch (error) {
            if (!collectionMissing(error)) throw error;
          }
          return { ok: true, items: BUILTIN_CURATED_SEED.map(curatedMetadata), source: 'seed' };
        }

        case 'getCurated': {
          const { slug, id } = event;
          const key = slug || id;
          if (typeof key !== 'string' || !/^[\w-]{1,128}$/.test(key)) fail('LIBRARY_INVALID_SCORE', 'Invalid curated score ID.');
          let record;
          try {
            record = slug ? await curatedBy('slug', slug) : await curatedBy('_id', id) || await curatedBy('slug', id) || await curatedBy('id', id);
          } catch (error) {
            if (!collectionMissing(error)) throw error;
          }
          record ||= BUILTIN_CURATED_SEED.find((item) => item.slug === key || item.id === key);
          if (!record) fail('LIBRARY_NOT_FOUND', 'Published score not found.');
          if (record.contentStatus && record.contentStatus !== 'active') {
            fail('LIBRARY_RIGHTS_REVOKED', 'This curated score is currently unavailable.');
          }
          const builtin = BUILTIN_CURATED_SEED.includes(record);
          const xml = record.xmlInline != null ? record.xmlInline
            : ((builtin && record.demoSongId ? demoScores[record.demoSongId] : undefined) ??
              (record.xmlFileID ? (await downloadScoreFile(cloud, record.xmlFileID)).xml : undefined));
          const doc = validateXml(xml, FILE_LIMIT, record.revision);
          const metadata = { ...curatedMetadata(record), ...pick(record, SCORE_FIELDS) };
          if (builtin) metadata.mapping = mappingToWire(record.mapping);
          else delete metadata.demoSongId;
          assertNoAudioPayload(metadata);
          validateCuratedReview(metadata, doc, projectChoir);
          return { ok: true, ...metadata, ...(record.xmlFileID ? { xmlFileID: record.xmlFileID } : {}),
            ...(metadata.demoSongId ? {} : xmlResponse(xml)) };
        }

        case 'listUserScores':
        case 'getUserScore': {
          const list = action === 'listUserScores';
          if (!list && !localIdOf(event.localId)) fail('LIBRARY_INVALID_SCORE', 'Invalid local score ID.');
          const filter = list ? { _openid: openid } : { _openid: openid, localId: event.localId };
          try {
            const query = db.collection(USER_COLLECTION).where(filter);
            const { data } = list
              ? await withProjection(query.orderBy('updatedAt', 'desc').limit(50), USER_LIST_PROJECTION).get()
              : await query.limit(1).get();
            if (list) {
              const items = (data || [])
                .filter((record) => !record.contentStatus || record.contentStatus === 'active')
                .map((record) => pick(record, USER_LIST_FIELDS));
              return { ok: true, items };
            }
            const record = data?.[0];
            if (record?._openid === openid) {
              if (record.contentStatus && record.contentStatus !== 'active') {
                fail('LIBRARY_RIGHTS_REVOKED', 'This score backup has been revoked or taken down.');
              }
              if (record.xmlInline == null && !ownedPath(record.xmlFileID, openid)) {
                fail('LIBRARY_STORAGE_FORBIDDEN', 'This backup does not own the score file.');
              }
              const xml = record.xmlInline != null ? record.xmlInline
                : (await downloadScoreFile(cloud, record.xmlFileID)).xml;
              validateXml(xml, FILE_LIMIT, record.revision);
              const metadata = pick(record, USER_FIELDS);
              const { updatedAt, ...backup } = metadata;
              validateBackup({ ...backup, xmlInline: xml });
              return { ok: true, ...metadata, ...xmlResponse(xml) };
            }
          } catch (error) {
            if (!collectionMissing(error)) throw error;
            if (list) return { ok: true, items: [], collectionMissing: true };
          }
          fail('LIBRARY_NOT_FOUND', 'Cloud backup not found.');
          break;
        }

        case 'reserveUpload':
          return await reserveUpload(openid, request);

        case 'syncUpsertUserScore': {
          const { localId, revision, xmlInline, xmlFileID } = request;
          const reservation = xmlFileID === undefined ? null : await findReservation(xmlFileID, openid, localId, revision);
          const metadata = pick(request, SCORE_FIELDS);
          let bytes;
          try {
            validateBackup(request);
            if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > METADATA_LIMIT) {
              fail('LIBRARY_SCORE_TOO_LARGE', 'The score review metadata is too large.');
            }
            if (reservation) {
              const { xml, fileContent } = await downloadScoreFile(cloud, xmlFileID);
              validateXml(xml, FILE_LIMIT, revision);
              compressScoreForTransport(xml);
              bytes = fileContent;
            } else validateXml(xmlInline, INLINE_LIMIT, revision, 'LIBRARY_INVALID_SCORE');
            assertRightsForBackup(request);
          } finally {
            if (reservation) {
              await deleteFile(xmlFileID);
              if ((await reservation.remove()).stats?.removed !== 1) {
                fail('LIBRARY_STORAGE_FORBIDDEN', 'A current upload reservation is required for this score revision.');
              }
            }
          }
          const data = {
            ...metadata,
            localId,
            title: metadata.title.trim(),
            licenseSource: request.licenseSource,
            visibility: request.visibility,
            allowForwardAndBackup: true,
            allowVectorPdfExport: request.allowVectorPdfExport === true,
            choirId: null,
            ownerOpenId: openid,
            contentStatus: 'active',
            _openid: openid,
            updatedAt: new Date().toISOString(),
          };
          if (bytes) {
            const cloudPath = `user-scores-verified/${openid}/${localId}/${revision}.xml`;
            const uploaded = await cloud.uploadFile({ cloudPath, fileContent: bytes });
            data.xmlFileID = uploaded.fileID;
          } else data.xmlInline = xmlInline;
          let previousFile;
          try { previousFile = await saveUserScore(data, openid); } catch (error) {
            if (data.xmlFileID) await pruneFile(openid, data.xmlFileID).catch(() => {});
            throw error;
          }
          if (previousFile && previousFile !== data.xmlFileID) await pruneFile(openid, previousFile);
          return {
            ok: true,
            localId: data.localId,
            updatedAt: data.updatedAt,
            ownerOpenId: openid,
            contentStatus: 'active',
          };
        }

        case 'deleteUserScore': {
          if (!localIdOf(event.localId)) fail('LIBRARY_INVALID_SCORE', 'Invalid local score ID.');
          const query = db.collection(USER_COLLECTION).where({ _openid: openid, localId: event.localId });
          try {
            const { data } = await query.limit(1).get();
            const existing = data?.[0];
            if (existing?.contentStatus && existing.contentStatus !== 'active') {
              fail('LIBRARY_RIGHTS_REVOKED', 'Cannot delete a score locked by takedown or revocation.');
            }
            const { stats } = await query.remove();
            if (stats?.removed) await pruneFile(openid, existing?.xmlFileID);
            return { ok: true, deleted: stats?.removed || 0 };
          } catch (error) {
            if (!collectionMissing(error)) throw error;
            return { ok: true, deleted: 0 };
          }
        }

        // --- Tier 1: Private Rehearsal Choir Workspace ---
        case 'createChoir': {
          assertTierFeature(tierMode, 'choir');
          const name = typeof request.name === 'string' ? request.name.trim() : '';
          const description = typeof request.description === 'string' ? request.description.trim() : '';
          const alias = typeof request.alias === 'string' ? request.alias.trim() : '';
          const partRole = request.partRole ?? null;
          if (!name || name.length > 64) fail('LIBRARY_INVALID_SCORE', 'Choir name must be 1-64 characters.');
          if (description.length > 200) fail('LIBRARY_INVALID_SCORE', 'Choir description must be <= 200 characters.');
          if (alias.length > 16) fail('LIBRARY_INVALID_SCORE', 'Member alias must be <= 16 characters.');
          if (partRole !== null && !PART_ROLES.has(partRole)) fail('LIBRARY_INVALID_SCORE', 'Invalid part role.');

          await checkTextModeration({ cloud, openid, scene: 2, text: name, label: 'choir name' });
          if (description) await checkTextModeration({ cloud, openid, scene: 2, text: description, label: 'choir description' });
          if (alias) await checkTextModeration({ cloud, openid, scene: 2, text: alias, label: 'member alias' });

          const choirId = 'choir-' + randomBytes(8).toString('hex');
          const inviteCode = randomInviteCode(8);
          const nowIso = new Date().toISOString();
          const inviteCodeExpiresAt = new Date(Date.now() + INVITE_CODE_TTL_MS).toISOString();
          const choirDoc = {
            choirId,
            name,
            description,
            leaderOpenId: openid,
            inviteCode,
            inviteCodeExpiresAt,
            memberCount: 1,
            status: 'active',
            contentStatus: 'active',
            reportCount: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          const memberDoc = {
            memberId: memberDocId(choirId, openid),
            choirId,
            _openid: openid,
            role: 'leader',
            partRole,
            alias: alias || '团长',
            status: 'active',
            joinedAt: nowIso,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(CHOIRS, choirId, choirDoc);
          await ensureCollectionSet(CHOIR_MEMBERS, memberDoc.memberId, memberDoc);
          return {
            ok: true,
            choir: {
              choirId,
              name,
              description,
              inviteCode,
              inviteCodeExpiresAt,
              role: 'leader',
              partRole,
              alias: memberDoc.alias,
              memberCount: 1,
              contentStatus: 'active',
            },
          };
        }

        case 'joinChoir': {
          assertTierFeature(tierMode, 'choir');
          const inviteCode = typeof request.inviteCode === 'string' ? request.inviteCode.trim().toUpperCase() : '';
          const alias = typeof request.alias === 'string' ? request.alias.trim() : '';
          const partRole = request.partRole ?? null;
          if (!/^[A-Z0-9]{6,12}$/.test(inviteCode)) fail('LIBRARY_INVALID_SCORE', 'Invalid invite code format.');
          if (alias.length > 16) fail('LIBRARY_INVALID_SCORE', 'Member alias must be <= 16 characters.');
          if (partRole !== null && !PART_ROLES.has(partRole)) fail('LIBRARY_INVALID_SCORE', 'Invalid part role.');

          const choirRes = await querySafe(CHOIRS, (col) => col.where({ inviteCode }).limit(1).get());
          const choir = choirRes.data?.[0];
          if (!choir) fail('LIBRARY_NOT_FOUND', 'Invite code not found.');
          assertActiveContent(choir, 'choir workspace');
          if (new Date(choir.inviteCodeExpiresAt).getTime() <= Date.now()) {
            fail('LIBRARY_SHARE_EXPIRED', 'This invite code has expired.');
          }
          if (alias) await checkTextModeration({ cloud, openid, scene: 2, text: alias, label: 'member alias' });

          const mId = memberDocId(choir.choirId, openid);
          const existingRes = await querySafe(CHOIR_MEMBERS, (col) => col.where({ choirId: choir.choirId, _openid: openid }).limit(1).get());
          const existing = existingRes.data?.[0];
          if (existing?.status === 'revoked') {
            fail('LIBRARY_RIGHTS_REVOKED', 'You have been removed from this rehearsal workspace.');
          }
          const nowIso = new Date().toISOString();
          if (existing?.status === 'active') {
            const updatedMember = {
              ...existing,
              partRole: partRole ?? existing.partRole ?? null,
              alias: alias || existing.alias,
              updatedAt: nowIso,
            };
            await ensureCollectionSet(CHOIR_MEMBERS, mId, updatedMember);
            return {
              ok: true,
              alreadyMember: true,
              choir: {
                choirId: choir.choirId,
                name: choir.name,
                description: choir.description,
                role: existing.role,
                partRole: updatedMember.partRole,
                alias: updatedMember.alias,
                contentStatus: 'active',
              },
            };
          }

          const activeMembers = await querySafe(CHOIR_MEMBERS, (col) =>
            col.where({ choirId: choir.choirId, status: 'active' }).limit(MAX_CHOIR_MEMBERS + 1).get());
          const activeCount = activeMembers.data?.length || 0;
          if (activeCount >= MAX_CHOIR_MEMBERS) {
            fail('LIBRARY_CHOIR_FULL', 'This rehearsal workspace has reached its member limit.');
          }
          const finalAlias = alias || `成员 #${activeCount + 1}`;
          const memberDoc = {
            memberId: mId,
            choirId: choir.choirId,
            _openid: openid,
            role: 'member',
            partRole,
            alias: finalAlias,
            status: 'active',
            joinedAt: existing?.joinedAt || nowIso,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(CHOIR_MEMBERS, mId, memberDoc);
          await syncChoirMemberCount(choir.choirId, nowIso);
          return {
            ok: true,
            choir: {
              choirId: choir.choirId,
              name: choir.name,
              description: choir.description,
              role: 'member',
              partRole,
              alias: finalAlias,
              contentStatus: 'active',
            },
          };
        }

        case 'listMyChoirs': {
          assertTierFeature(tierMode, 'choir');
          const memRes = await querySafe(CHOIR_MEMBERS, (col) => col.where({ _openid: openid, status: 'active' }).limit(50).get());
          const memberships = memRes.data || [];
          const choirResults = await Promise.all(
            memberships.map((member) =>
              querySafe(CHOIRS, (col) => col.where({ choirId: member.choirId }).limit(1).get()))
          );
          const items = [];
          for (let i = 0; i < memberships.length; i++) {
            const member = memberships[i];
            const choir = choirResults[i]?.data?.[0];
            if (!choir || choir.contentStatus !== 'active') continue;
            items.push({
              choirId: choir.choirId,
              name: choir.name,
              description: choir.description,
              role: member.role,
              partRole: member.partRole ?? null,
              alias: member.alias,
              memberCount: choir.memberCount || 1,
              updatedAt: choir.updatedAt,
              ...(isChoirAdmin(member.role) ? {
                inviteCode: choir.inviteCode,
                inviteCodeExpiresAt: choir.inviteCodeExpiresAt,
              } : {}),
            });
          }
          return { ok: true, items };
        }

        case 'leaveChoir': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (isChoirCto(member.role)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Choir CTO cannot leave without disbanding or takedown.');
          }
          if (member.role === 'leader') {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Choir leader cannot leave without disbanding or takedown.');
          }
          const nowIso = new Date().toISOString();
          await conditionalUpdate(CHOIR_MEMBERS, { choirId: choir.choirId, _openid: openid }, { status: 'left', updatedAt: nowIso });
          const memberCount = await syncChoirMemberCount(choir.choirId, nowIso);
          return { ok: true, choirId: choir.choirId, status: 'left', memberCount };
        }

        case 'listChoirMembers': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (isChoirAdmin(member.role)) {
            const res = await querySafe(CHOIR_MEMBERS, (col) => col.where({ choirId: choir.choirId }).limit(MAX_CHOIR_MEMBERS).get());
            return {
              ok: true,
              items: (res.data || []).map((row) => ({
                memberId: row.memberId || row._id,
                role: row.role,
                partRole: row.partRole ?? null,
                alias: row.alias,
                status: row.status,
                joinedAt: row.joinedAt,
              })),
            };
          }
          if (member.role === 'section_leader') {
            if (!PART_ROLES.has(member.partRole)) return { ok: true, items: [] };
            const res = await querySafe(CHOIR_MEMBERS, (col) =>
              col.where({ choirId: choir.choirId, status: 'active', partRole: member.partRole }).limit(MAX_CHOIR_MEMBERS).get());
            return {
              ok: true,
              items: (res.data || []).map((row) => ({
                memberId: row.memberId || row._id,
                role: row.role,
                partRole: row.partRole ?? null,
                alias: row.alias,
                status: row.status,
                joinedAt: row.joinedAt,
              })),
            };
          }
          fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader or section leader can inspect member roster.');
          break;
        }

        case 'setChoirMemberRole': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir CTO or leader can change member roles.');
          }
          if (!localIdOf(request.memberId)) {
            fail('LIBRARY_INVALID_SCORE', 'A valid memberId is required.');
          }
          const callerIsCto = isChoirCto(member.role);
          const allowedRoles = callerIsCto ? ['leader', 'section_leader', 'member'] : ['section_leader', 'member'];
          if (!allowedRoles.includes(request.role)) {
            if (request.role === 'leader' && !callerIsCto) {
              fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir CTO can appoint or change choir leaders.');
            }
            fail('LIBRARY_INVALID_SCORE', callerIsCto ? 'Role must be leader, section_leader, or member.' : 'Role must be section_leader or member.');
          }
          if (request.partRole !== undefined && request.partRole !== null && !PART_ROLES.has(request.partRole)) {
            fail('LIBRARY_INVALID_SCORE', 'Invalid partRole.');
          }
          if (request.memberId === (member.memberId || member._id)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Cannot change own choir role.');
          }
          const targetRes = await querySafe(CHOIR_MEMBERS, (col) =>
            col.where({ _id: request.memberId, choirId: choir.choirId }).limit(1).get());
          const target = targetRes.data?.[0];
          if (!target) fail('LIBRARY_NOT_FOUND', 'Choir member not found.');
          if (isChoirCto(target.role)) fail('LIBRARY_RIGHTS_FORBIDDEN', 'Cannot change choir CTO role.');
          if (!callerIsCto && target.role === 'leader') fail('LIBRARY_RIGHTS_FORBIDDEN', 'Cannot change choir leader role.');
          if (target.status !== 'active') fail('LIBRARY_RIGHTS_REVOKED', 'Cannot change role of inactive member.');

          const nextPartRole = request.partRole !== undefined && request.partRole !== null
            ? request.partRole
            : (target.partRole ?? null);
          if (request.role === 'section_leader' && !PART_ROLES.has(nextPartRole)) {
            fail('LIBRARY_INVALID_SCORE', 'Promoting to section_leader requires a valid voice part (S/A/T/B).');
          }
          const nowIso = new Date().toISOString();
          await conditionalUpdate(CHOIR_MEMBERS, { _id: target._id, choirId: choir.choirId }, {
            role: request.role,
            partRole: nextPartRole,
            updatedAt: nowIso,
          });
          return {
            ok: true,
            member: {
              memberId: target.memberId || target._id,
              choirId: choir.choirId,
              role: request.role,
              partRole: nextPartRole,
              alias: target.alias,
              status: target.status,
              joinedAt: target.joinedAt,
              updatedAt: nowIso,
            },
          };
        }

        case 'revokeChoirMember': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role)) fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader can revoke members.');
          const targetId = request.memberId || (localIdOf(request.memberOpenId) ? memberDocId(choir.choirId, request.memberOpenId) : null);
          if (!targetId) fail('LIBRARY_INVALID_SCORE', 'A valid memberId or memberOpenId is required.');
          if (targetId === (member.memberId || member._id) || request.memberOpenId === openid) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Leader cannot self-revoke.');
          }
          const targetRes = await querySafe(CHOIR_MEMBERS, (col) => col.where({ _id: targetId, choirId: choir.choirId }).limit(1).get());
          const target = targetRes.data?.[0];
          if (!target) fail('LIBRARY_NOT_FOUND', 'Choir member not found.');
          if (isChoirCto(target.role)) fail('LIBRARY_RIGHTS_FORBIDDEN', 'Cannot revoke choir CTO.');
          if (!isChoirCto(member.role) && target.role === 'leader') {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir CTO can revoke a choir leader.');
          }
          const nowIso = new Date().toISOString();
          await conditionalUpdate(CHOIR_MEMBERS, { _id: target._id, choirId: choir.choirId }, { status: 'revoked', updatedAt: nowIso });
          const memberCount = await syncChoirMemberCount(choir.choirId, nowIso);
          return { ok: true, choirId: choir.choirId, memberId: target._id, status: 'revoked', memberCount };
        }

        case 'rotateInviteCode': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role)) fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader can rotate invite code.');
          const inviteCode = randomInviteCode(8);
          const nowIso = new Date().toISOString();
          const inviteCodeExpiresAt = new Date(Date.now() + INVITE_CODE_TTL_MS).toISOString();
          await conditionalUpdate(CHOIRS, { choirId: choir.choirId }, { inviteCode, inviteCodeExpiresAt, updatedAt: nowIso });
          return { ok: true, choirId: choir.choirId, inviteCode, inviteCodeExpiresAt };
        }

        case 'publishChoirScore':
        case 'updateChoirScore': {
          assertTierFeature(tierMode, 'choir');
          const isUpdate = action === 'updateChoirScore';
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role) && member.role !== 'section_leader') {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader or section leader can publish or update choir scores.');
          }

          const scoreId = request.scoreId || (!isUpdate ? 'cs-' + randomBytes(8).toString('hex') : null);
          if (!localIdOf(scoreId)) fail('LIBRARY_INVALID_SCORE', 'Invalid choir score ID.');
          const title = typeof request.title === 'string' ? request.title.trim() : '';
          if (!title || title.length > 256) fail('LIBRARY_INVALID_SCORE', 'Score title must be 1-256 characters.');
          const source = request.source === undefined ? 'musicxml' : request.source;
          if (!ALLOWED_SCORE_SOURCES.has(source)) fail('LIBRARY_INVALID_SCORE', 'Invalid score source.');
          if (!revisionOf(request.revision)) fail('LIBRARY_INVALID_SCORE', 'Invalid score revision.');

          if (isUpdate) {
            if (!isPositiveInt(request.expectedVersion) && !revisionOf(request.expectedRevision)) {
              fail('LIBRARY_INVALID_SCORE', 'expectedVersion or expectedRevision is required to update a choir score.');
            }
          } else {
            const existing = await querySafe(CHOIR_SCORES, (col) => col.where({ choirId: choir.choirId, scoreId }).limit(1).get());
            if (existing.data?.[0]) {
              fail('LIBRARY_VERSION_CONFLICT', 'Choir score already exists; use updateChoirScore with expectedVersion.');
            }
            const scoreCount = await querySafe(CHOIR_SCORES, (col) =>
              col.where({ choirId: choir.choirId, contentStatus: 'active' }).limit(MAX_CHOIR_SCORES + 1).get());
            if ((scoreCount.data?.length || 0) >= MAX_CHOIR_SCORES) {
              fail('LIBRARY_SCORE_TOO_LARGE', 'Choir score capacity limit reached.');
            }
          }

          const { xml, fileContent, doc } = await resolveVerifiedScoreXml(openid, request, scoreId);
          validateConfirmedScoreReview(request, doc);
          await moderateScoreTexts(openid, title, xml, [], request.reviewItems);

          const nowIso = new Date().toISOString();
          let xmlFileID;
          if (fileContent || Buffer.byteLength(xml, 'utf8') > INLINE_LIMIT) {
            const cloudPath = `choir-scores/${choir.choirId}/${scoreId}/${request.revision}.xml`;
            const uploaded = await cloud.uploadFile({ cloudPath, fileContent: fileContent || Buffer.from(xml, 'utf8') });
            xmlFileID = uploaded.fileID;
          }

          const docId = choirScoreDocId(choir.choirId, scoreId);
          const baseRecord = {
            scoreId,
            choirId: choir.choirId,
            title,
            source,
            revision: request.revision,
            mapping: request.mapping,
            pianoPartIds: request.pianoPartIds ?? [],
            reviewStatus: 'confirmed',
            lowConfidenceCount: 0,
            hasAmbiguity: false,
            reviewItems: request.reviewItems ?? [],
            licenseSource: 'choir_authorized',
            visibility: 'choir_only',
            allowForwardAndBackup: false,
            allowVectorPdfExport: request.allowVectorPdfExport === true,
            ownerOpenId: openid,
            contentStatus: 'active',
            xmlFileID: xmlFileID ?? null,
            xmlInline: xmlFileID ? null : xml,
            updatedAt: nowIso,
          };

          if (!isUpdate) {
            const created = { ...baseRecord, version: 1, reportCount: 0, createdAt: nowIso };
            await ensureCollectionSet(CHOIR_SCORES, docId, created);
            return {
              ok: true,
              choirId: choir.choirId,
              scoreId,
              version: 1,
              revision: created.revision,
              licenseSource: 'choir_authorized',
              visibility: 'choir_only',
              allowForwardAndBackup: false,
              allowVectorPdfExport: created.allowVectorPdfExport,
              contentStatus: 'active',
              updatedAt: nowIso,
            };
          }

          const currentRes = await querySafe(CHOIR_SCORES, (col) => col.where({ choirId: choir.choirId, scoreId }).limit(1).get());
          const current = currentRes.data?.[0];
          if (!current) fail('LIBRARY_NOT_FOUND', 'Choir score not found.');
          assertActiveContent(current, 'choir score');

          if (isPositiveInt(request.expectedVersion) && current.version !== request.expectedVersion) {
            fail('LIBRARY_VERSION_CONFLICT', 'Choir score version conflict; refresh before editing.');
          }
          if (revisionOf(request.expectedRevision) && current.revision !== request.expectedRevision) {
            fail('LIBRARY_VERSION_CONFLICT', 'Choir score revision conflict; refresh before editing.');
          }

          const nextVersion = (current.version || 1) + 1;
          const updateFilter = {
            _id: current._id,
            contentStatus: 'active',
            ...(isPositiveInt(request.expectedVersion) ? { version: request.expectedVersion } : {}),
            ...(revisionOf(request.expectedRevision) ? { revision: request.expectedRevision } : {}),
          };
          const cleanPatch = { ...baseRecord, version: nextVersion };
          const updatedCount = await conditionalUpdate(CHOIR_SCORES, updateFilter, cleanPatch);
          if (updatedCount !== 1) {
            if (xmlFileID && xmlFileID !== current.xmlFileID && filePath(xmlFileID).startsWith(`choir-scores/${choir.choirId}/`)) {
              try { await deleteFile(xmlFileID); } catch (_) { /* Best-effort orphan cleanup. */ }
            }
            fail('LIBRARY_VERSION_CONFLICT', 'Concurrent update conflict on choir score.');
          }
          if (current.xmlFileID && current.xmlFileID !== cleanPatch.xmlFileID &&
              filePath(current.xmlFileID).startsWith(`choir-scores/${choir.choirId}/`)) {
            try {
              const refs = await querySafe(CHOIR_SCORES, (col) =>
                col.where({ choirId: choir.choirId, xmlFileID: current.xmlFileID }).limit(1).get());
              if (!refs.data?.length) await deleteFile(current.xmlFileID);
            } catch (_) { /* Best-effort cleanup must not fail committed update. */ }
          }
          return {
            ok: true,
            choirId: choir.choirId,
            scoreId,
            version: nextVersion,
            revision: cleanPatch.revision,
            licenseSource: 'choir_authorized',
            visibility: 'choir_only',
            allowForwardAndBackup: false,
            allowVectorPdfExport: cleanPatch.allowVectorPdfExport,
            contentStatus: 'active',
            updatedAt: nowIso,
          };
        }

        case 'listChoirScores': {
          assertTierFeature(tierMode, 'choir');
          const { choir } = await getChoirAndMembership(request.choirId, openid);
          const res = await querySafe(CHOIR_SCORES, (col) =>
            withProjection(
              col.where({ choirId: choir.choirId, contentStatus: 'active' }).orderBy('updatedAt', 'desc').limit(100),
              CHOIR_SCORE_LIST_PROJECTION
            ).get());
          const items = (res.data || []).map((row) => pick(row, CHOIR_SCORE_LIST_FIELDS));
          return { ok: true, choirId: choir.choirId, items };
        }

        case 'getChoirScore': {
          assertTierFeature(tierMode, 'choir');
          if (!localIdOf(request.choirId)) fail('LIBRARY_INVALID_SCORE', 'Invalid choir ID.');
          if (!localIdOf(request.scoreId)) fail('LIBRARY_INVALID_SCORE', 'Invalid choir score ID.');
          const [choirRes, memRes, scoreRes] = await Promise.all([
            querySafe(CHOIRS, (col) => col.where({ choirId: request.choirId }).limit(1).get()),
            querySafe(CHOIR_MEMBERS, (col) => col.where({ choirId: request.choirId, _openid: openid }).limit(1).get()),
            querySafe(CHOIR_SCORES, (col) => col.where({ choirId: request.choirId, scoreId: request.scoreId }).limit(1).get()),
          ]);
          const choir = choirRes.data?.[0];
          assertActiveContent(choir, 'choir workspace');
          const member = memRes.data?.[0];
          if (!member || member.status !== 'active') {
            fail('LIBRARY_RIGHTS_REVOKED', 'Active choir membership is required.');
          }
          const record = scoreRes.data?.[0];
          assertActiveContent(record, 'choir score');

          const hasValidConfirmedReview =
            record.reviewStatus === 'confirmed' &&
            !record.hasAmbiguity &&
            (record.lowConfidenceCount ?? 0) === 0 &&
            revisionOf(record.revision) &&
            Array.isArray(record.mapping?.bindings) &&
            record.mapping.bindings.length === 4 &&
            record.mapping.revision === record.revision &&
            record.mapping.bindings.every((b) => b && b.confirmed === true);
          if (!hasValidConfirmedReview) {
            fail('LIBRARY_INVALID_SCORE', 'Invalid choir score review state.');
          }

          const cacheKey = `${record.choirId}:${record.scoreId}:${record.revision}:${record.xmlFileID || 'inline'}`;
          let cached = choirScoreResponseCache.get(cacheKey);
          if (cached) {
            choirScoreResponseCache.delete(cacheKey);
            choirScoreResponseCache.set(cacheKey, cached);
          } else {
            const xml = record.xmlInline != null ? record.xmlInline
              : (record.xmlFileID ? (await downloadScoreFile(cloud, record.xmlFileID)).xml : undefined);
            if (typeof xml !== 'string') fail('LIBRARY_INVALID_XML', 'MusicXML is required.');
            if (Buffer.byteLength(xml, 'utf8') > FILE_LIMIT) {
              fail('LIBRARY_SCORE_TOO_LARGE', 'The score exceeds the MusicXML size limit.');
            }
            if (sha256(xml) !== record.revision) {
              fail('LIBRARY_INVALID_XML', 'MusicXML does not match the score revision.');
            }
            if (BINARY_XML_RE.test(xml)) audioForbidden();
            assertNoAudioPayload(xml);
            cached = { xmlPayload: xmlResponse(xml) };
            if (choirScoreResponseCache.size >= CHOIR_SCORE_CACHE_MAX) {
              choirScoreResponseCache.delete(choirScoreResponseCache.keys().next().value);
            }
            choirScoreResponseCache.set(cacheKey, cached);
          }

          return {
            ok: true,
            ...pick(record, ['scoreId', 'choirId', 'version', 'updatedAt', ...SCORE_FIELDS, ...RIGHTS_FIELD_NAMES]),
            ...cached.xmlPayload,
          };
        }

        // --- Choir Section-Leader & Voice Homework Workflow ---
        case 'createHomeworkAssignment': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role) && member.role !== 'section_leader') {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader or section leader can create homework assignments.');
          }
          let targetParts;
          if (isChoirAdmin(member.role)) {
            if (request.targetParts === undefined) {
              targetParts = ['S', 'A', 'T', 'B'];
            } else {
              if (!Array.isArray(request.targetParts) || !request.targetParts.length) {
                fail('LIBRARY_INVALID_SCORE', 'targetParts must be a non-empty subset of S/A/T/B.');
              }
              const deduped = [];
              for (const p of request.targetParts) {
                if (!PART_ROLES.has(p)) fail('LIBRARY_INVALID_SCORE', 'Invalid part in targetParts.');
                if (!deduped.includes(p)) deduped.push(p);
              }
              targetParts = deduped;
            }
          } else {
            if (!PART_ROLES.has(member.partRole)) {
              fail('LIBRARY_RIGHTS_FORBIDDEN', 'Section leader requires an assigned voice part.');
            }
            if (request.targetParts !== undefined) {
              if (!Array.isArray(request.targetParts) || !request.targetParts.length) {
                fail('LIBRARY_INVALID_SCORE', 'targetParts must be a non-empty array.');
              }
              for (const p of request.targetParts) {
                if (!PART_ROLES.has(p)) fail('LIBRARY_INVALID_SCORE', 'Invalid part in targetParts.');
                if (p !== member.partRole) {
                  fail('LIBRARY_RIGHTS_FORBIDDEN', 'Section leader can only create assignments for their own voice part.');
                }
              }
            }
            targetParts = [member.partRole];
          }

          const title = typeof request.title === 'string' ? request.title.trim() : '';
          const measureRange = typeof request.measureRange === 'string' ? request.measureRange.trim() : '';
          const note = typeof request.note === 'string' ? request.note.trim() : '';
          const dueText = typeof request.dueText === 'string' ? request.dueText.trim() : '';
          const scoreTitle = typeof request.scoreTitle === 'string' ? request.scoreTitle.trim() : '';
          const scoreId = request.scoreId === undefined || request.scoreId === null || request.scoreId === '' ? null : request.scoreId;

          if (!title || title.length > 60) fail('LIBRARY_INVALID_SCORE', 'Assignment title must be 1-60 characters.');
          if (measureRange.length > 32) fail('LIBRARY_INVALID_SCORE', 'measureRange must be <= 32 characters.');
          if (note.length > 200) fail('LIBRARY_INVALID_SCORE', 'Assignment note must be <= 200 characters.');
          if (dueText.length > 32) fail('LIBRARY_INVALID_SCORE', 'dueText must be <= 32 characters.');
          if (scoreTitle.length > 128) fail('LIBRARY_INVALID_SCORE', 'scoreTitle must be <= 128 characters.');
          if (scoreId !== null && !localIdOf(scoreId)) fail('LIBRARY_INVALID_SCORE', 'Invalid scoreId.');

          const combinedText = [title, measureRange, note, dueText, scoreTitle].filter(Boolean).join('\n');
          await checkTextModeration({ cloud, openid, scene: 2, text: combinedText, label: 'homework assignment' });

          const assignmentId = 'hw-' + randomBytes(8).toString('hex');
          const nowIso = new Date().toISOString();
          const doc = {
            assignmentId,
            choirId: choir.choirId,
            title,
            measureRange,
            note,
            dueText,
            scoreId,
            scoreTitle,
            targetParts,
            createdByOpenId: openid,
            createdByAlias: member.alias || (isChoirCto(member.role) ? 'CTO' : (member.role === 'leader' ? '团长' : '声部长')),
            createdByRole: member.role,
            status: 'active',
            contentStatus: 'active',
            reportCount: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(CHOIR_ASSIGNMENTS, assignmentId, doc);
          return { ok: true, assignment: sanitizeAssignment(doc, member, openid) };
        }

        case 'listHomeworkAssignments': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          const assignRes = await querySafe(CHOIR_ASSIGNMENTS, (col) =>
            col.where({ choirId: choir.choirId }).orderBy('createdAt', 'desc').limit(100).get());
          const visible = (assignRes.data || []).filter((a) => {
            if (!a || (a.contentStatus && a.contentStatus !== 'active')) return false;
            if (a.status !== 'active' && a.status !== 'closed') return false;
            if (isChoirAdmin(member.role)) return true;
            if (!PART_ROLES.has(member.partRole)) return true;
            return Array.isArray(a.targetParts) && a.targetParts.includes(member.partRole);
          });

          const hwRes = visible.length
            ? await querySafe(CHOIR_HOMEWORK, (col) => col.where({ choirId: choir.choirId }).limit(1000).get())
            : { data: [] };
          const activeSubs = (hwRes.data || []).filter((row) =>
            row && row.status !== 'withdrawn' && (!row.contentStatus || row.contentStatus === 'active'));

          const items = visible.map((a) => {
            const forAssignment = activeSubs.filter((s) => s.assignmentId === a.assignmentId);
            const mine = forAssignment.find((s) => s._openid === openid) || null;
            const item = {
              ...sanitizeAssignment(a, member, openid),
              mySubmission: mine ? sanitizeHomeworkItem(mine) : null,
            };
            if (isChoirAdmin(member.role)) {
              item.submittedCount = forAssignment.length;
            } else if (member.role === 'section_leader') {
              item.submittedCount = PART_ROLES.has(member.partRole)
                ? forAssignment.filter((s) => s.partRole === member.partRole).length
                : 0;
            }
            return item;
          });
          return { ok: true, choirId: choir.choirId, items };
        }

        case 'closeHomeworkAssignment': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!localIdOf(request.assignmentId)) fail('LIBRARY_INVALID_SCORE', 'Invalid assignmentId.');
          const res = await querySafe(CHOIR_ASSIGNMENTS, (col) =>
            col.where({ choirId: choir.choirId, assignmentId: request.assignmentId }).limit(1).get());
          const assignment = res.data?.[0];
          assertActiveContent(assignment, 'homework assignment');
          if (isChoirAdmin(member.role)) {
            // Leader or CTO can close any assignment in choir.
          } else if (member.role === 'section_leader' && assignment.createdByOpenId === openid) {
            // Section leader can close assignments they created.
          } else {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader or creator section leader can close this assignment.');
          }
          const nowIso = new Date().toISOString();
          await conditionalUpdate(CHOIR_ASSIGNMENTS, { _id: assignment._id, choirId: choir.choirId }, {
            status: 'closed',
            updatedAt: nowIso,
          });
          return { ok: true, assignmentId: assignment.assignmentId, status: 'closed', updatedAt: nowIso };
        }

        case 'reserveHomeworkUpload': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!localIdOf(request.assignmentId)) fail('LIBRARY_INVALID_SCORE', 'Invalid assignmentId.');
          const res = await querySafe(CHOIR_ASSIGNMENTS, (col) =>
            col.where({ choirId: choir.choirId, assignmentId: request.assignmentId }).limit(1).get());
          const assignment = res.data?.[0];
          assertActiveContent(assignment, 'homework assignment');
          if (assignment.status !== 'active') {
            fail('LIBRARY_RIGHTS_REVOKED', 'This homework assignment is closed.');
          }
          const partRole = member.partRole || request.partRole || null;
          if (!PART_ROLES.has(partRole)) fail('LIBRARY_INVALID_SCORE', 'A valid voice part (S/A/T/B) is required.');
          if (!Array.isArray(assignment.targetParts) || !assignment.targetParts.includes(partRole)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'This assignment is not open to your voice part.');
          }
          const byteSize = request.byteSize;
          if (!Number.isSafeInteger(byteSize) || byteSize < 1) {
            fail('LIBRARY_INVALID_SCORE', 'Audio byteSize must be a positive integer.');
          }
          if (byteSize > HOMEWORK_MAX_BYTES) {
            fail('LIBRARY_SCORE_TOO_LARGE', 'Homework audio exceeds 3 MiB limit.');
          }
          const durationSec = request.durationSec;
          if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec < 1 || durationSec > HOMEWORK_MAX_DURATION_SEC) {
            fail('LIBRARY_INVALID_SCORE', 'Audio durationSec must be between 1 and 240.');
          }
          const ext = request.ext === undefined ? 'mp3' : String(request.ext).toLowerCase();
          if (!HOMEWORK_EXTS.has(ext)) {
            fail('LIBRARY_INVALID_SCORE', 'Audio format must be mp3, m4a, or aac.');
          }

          const uploadToken = randomBytes(16).toString('hex');
          const cloudPath = `choir-homework/${choir.choirId}/${assignment.assignmentId}/${openid}/${uploadToken}.${ext}`;
          const expiresAt = new Date(Date.now() + RESERVATION_TTL).toISOString();
          await ensureCollectionSet(RESERVATIONS, uploadToken, {
            kind: 'homework_audio',
            _openid: openid,
            choirId: choir.choirId,
            assignmentId: assignment.assignmentId,
            cloudPath,
            partRole,
            byteSize,
            durationSec,
            ext,
            expiresAt,
          });
          return {
            ok: true,
            uploadToken,
            cloudPath,
            maxBytes: HOMEWORK_MAX_BYTES,
            expiresAt,
          };
        }

        case 'submitHomework': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!localIdOf(request.assignmentId)) fail('LIBRARY_INVALID_SCORE', 'Invalid assignmentId.');
          const uploadToken = typeof request.uploadToken === 'string' ? request.uploadToken : '';
          if (!/^[a-f0-9]{32}$/.test(uploadToken)) fail('LIBRARY_STORAGE_FORBIDDEN', 'Invalid homework uploadToken.');
          const audioFileID = typeof request.audioFileID === 'string' ? request.audioFileID : '';
          if (!audioFileID || audioFileID.length > 512) fail('LIBRARY_STORAGE_FORBIDDEN', 'Invalid audioFileID.');

          const byteSize = request.byteSize;
          if (!Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > HOMEWORK_MAX_BYTES) {
            fail('LIBRARY_INVALID_SCORE', 'Invalid homework audio byteSize.');
          }
          const durationSec = request.durationSec;
          if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec < 1 || durationSec > HOMEWORK_MAX_DURATION_SEC) {
            fail('LIBRARY_INVALID_SCORE', 'Invalid homework audio durationSec.');
          }

          const assignRes = await querySafe(CHOIR_ASSIGNMENTS, (col) =>
            col.where({ choirId: choir.choirId, assignmentId: request.assignmentId }).limit(1).get());
          const assignment = assignRes.data?.[0];
          assertActiveContent(assignment, 'homework assignment');
          if (assignment.status !== 'active') {
            fail('LIBRARY_RIGHTS_REVOKED', 'This homework assignment is closed.');
          }

          const resvQuery = db.collection(RESERVATIONS).where({
            _id: uploadToken,
            kind: 'homework_audio',
            _openid: openid,
            choirId: choir.choirId,
            assignmentId: assignment.assignmentId,
          });
          let reservation = null;
          try {
            const r = await resvQuery.limit(1).get();
            reservation = r.data?.[0] || null;
          } catch (error) {
            if (!collectionMissing(error)) throw error;
          }
          if (!reservation) {
            fail('LIBRARY_STORAGE_FORBIDDEN', 'A valid homework upload reservation is required.');
          }
          if (new Date(reservation.expiresAt).getTime() <= Date.now()) {
            try { await resvQuery.remove(); } catch (_) {}
            fail('LIBRARY_STORAGE_FORBIDDEN', 'Homework upload reservation has expired.');
          }
          const resolvedPath = filePath(audioFileID);
          if (!resolvedPath || resolvedPath !== reservation.cloudPath || !audioFileID.endsWith('/' + reservation.cloudPath)) {
            fail('LIBRARY_STORAGE_FORBIDDEN', 'Uploaded audio file path does not match reserved path.');
          }

          const partRole = member.partRole || request.partRole || reservation.partRole;
          if (!PART_ROLES.has(partRole) || !Array.isArray(assignment.targetParts) || !assignment.targetParts.includes(partRole)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'This assignment is not open to your voice part.');
          }

          const note = typeof request.note === 'string' ? request.note.trim() : '';
          if (note.length > 160) fail('LIBRARY_INVALID_SCORE', 'Homework note must be <= 160 characters.');
          if (note) {
            await checkTextModeration({ cloud, openid, scene: 2, text: note, label: 'homework note' });
          }

          const homeworkId = homeworkDocId(assignment.assignmentId, openid);
          const existingRes = await querySafe(CHOIR_HOMEWORK, (col) =>
            col.where({ _id: homeworkId, choirId: choir.choirId }).limit(1).get());
          const existing = existingRes.data?.[0];
          if (existing?.contentStatus && existing.contentStatus !== 'active') {
            fail('LIBRARY_RIGHTS_REVOKED', 'This homework submission has been taken down.');
          }
          if (existing?.audioFileID && existing.audioFileID !== audioFileID) {
            try { await cloud.deleteFile({ fileList: [existing.audioFileID] }); } catch (_) { /* Best-effort cleanup. */ }
          }

          let audioAuditStatus = 'skipped';
          try {
            const mediaCheckAsync = cloud && cloud.openapi && cloud.openapi.security && cloud.openapi.security.mediaCheckAsync;
            if (typeof cloud.getTempFileURL === 'function' && typeof mediaCheckAsync === 'function') {
              const tempRes = await cloud.getTempFileURL({ fileList: [audioFileID] });
              const first = Array.isArray(tempRes?.fileList) ? tempRes.fileList[0] : tempRes;
              const mediaUrl = first?.tempFileURL || tempRes?.tempFileURL;
              if (mediaUrl) {
                await mediaCheckAsync({ mediaUrl, mediaType: 1, version: 2, scene: 2, openid });
                audioAuditStatus = 'pending';
              }
            }
          } catch (_) {
            audioAuditStatus = 'skipped';
          }

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const expiresAt = new Date(nowMs + HOMEWORK_TTL_MS).toISOString();
          const hwDoc = {
            homeworkId,
            choirId: choir.choirId,
            assignmentId: assignment.assignmentId,
            _openid: openid,
            memberId: member.memberId || member._id,
            memberAlias: member.alias || '成员',
            partRole,
            audioFileID,
            durationSec,
            byteSize,
            note,
            feedback: null,
            audioAuditStatus,
            status: 'submitted',
            contentStatus: 'active',
            reportCount: existing?.reportCount || 0,
            submittedAt: nowIso,
            expiresAt,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(CHOIR_HOMEWORK, homeworkId, hwDoc);
          try { await resvQuery.remove(); } catch (_) {}
          return { ok: true, homework: sanitizeHomeworkItem(hwDoc) };
        }

        case 'withdrawHomework': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          let targetHwId = null;
          if (request.homeworkId !== undefined) {
            if (!localIdOf(request.homeworkId)) fail('LIBRARY_INVALID_SCORE', 'Invalid homeworkId.');
            targetHwId = request.homeworkId;
          } else if (request.assignmentId !== undefined) {
            if (!localIdOf(request.assignmentId)) fail('LIBRARY_INVALID_SCORE', 'Invalid assignmentId.');
            targetHwId = homeworkDocId(request.assignmentId, openid);
          } else {
            fail('LIBRARY_INVALID_SCORE', 'homeworkId or assignmentId is required.');
          }

          const res = await querySafe(CHOIR_HOMEWORK, (col) =>
            col.where({ _id: targetHwId, choirId: choir.choirId }).limit(1).get());
          const submission = res.data?.[0];
          if (!submission) fail('LIBRARY_NOT_FOUND', 'Homework submission not found.');
          if (submission._openid !== openid && !isChoirAdmin(member.role)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only the submitter or choir leader can withdraw homework.');
          }
          if (submission.audioFileID) {
            try { await cloud.deleteFile({ fileList: [submission.audioFileID] }); } catch (_) { /* Best-effort cleanup. */ }
          }
          const nowIso = new Date().toISOString();
          await conditionalUpdate(CHOIR_HOMEWORK, { _id: submission._id, choirId: choir.choirId }, {
            status: 'withdrawn',
            audioFileID: null,
            updatedAt: nowIso,
          });
          return { ok: true, homeworkId: submission.homeworkId, status: 'withdrawn', updatedAt: nowIso };
        }

        case 'listHomeworkSubmissions': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!localIdOf(request.assignmentId)) fail('LIBRARY_INVALID_SCORE', 'Invalid assignmentId.');
          const assignRes = await querySafe(CHOIR_ASSIGNMENTS, (col) =>
            col.where({ choirId: choir.choirId, assignmentId: request.assignmentId }).limit(1).get());
          const assignment = assignRes.data?.[0];
          assertActiveContent(assignment, 'homework assignment');

          const hwRes = await querySafe(CHOIR_HOMEWORK, (col) =>
            col.where({ choirId: choir.choirId, assignmentId: assignment.assignmentId }).limit(MAX_CHOIR_MEMBERS).get());
          const activeSubs = (hwRes.data || []).filter((row) =>
            row && row.status !== 'withdrawn' && (!row.contentStatus || row.contentStatus === 'active'));

          if (member.role === 'member') {
            const own = activeSubs.filter((row) => row._openid === openid).map(sanitizeHomeworkItem);
            return { ok: true, assignmentId: assignment.assignmentId, items: own, unsubmittedMembers: [] };
          }

          const targetParts = Array.isArray(assignment.targetParts) ? assignment.targetParts : [];
          const memRes = await querySafe(CHOIR_MEMBERS, (col) =>
            col.where({ choirId: choir.choirId, status: 'active' }).limit(MAX_CHOIR_MEMBERS).get());
          const activeMembers = memRes.data || [];

          if (member.role === 'section_leader') {
            if (!PART_ROLES.has(member.partRole) || !targetParts.includes(member.partRole)) {
              return { ok: true, assignmentId: assignment.assignmentId, items: [], unsubmittedMembers: [] };
            }
            const scopedSubs = activeSubs.filter((row) => row.partRole === member.partRole);
            const submittedOpenIds = new Set(scopedSubs.map((s) => s._openid));
            const unsubmittedMembers = activeMembers
              .filter((m) => m.partRole === member.partRole && !submittedOpenIds.has(m._openid))
              .map((m) => ({
                memberId: m.memberId || m._id,
                alias: m.alias,
                partRole: m.partRole,
                role: m.role,
              }));
            return {
              ok: true,
              assignmentId: assignment.assignmentId,
              items: scopedSubs.map(sanitizeHomeworkItem),
              unsubmittedMembers,
            };
          }

          const submittedOpenIds = new Set(activeSubs.map((s) => s._openid));
          const unsubmittedMembers = activeMembers
            .filter((m) => PART_ROLES.has(m.partRole) && targetParts.includes(m.partRole) && !submittedOpenIds.has(m._openid))
            .map((m) => ({
              memberId: m.memberId || m._id,
              alias: m.alias,
              partRole: m.partRole,
              role: m.role,
            }));
          return {
            ok: true,
            assignmentId: assignment.assignmentId,
            items: activeSubs.map(sanitizeHomeworkItem),
            unsubmittedMembers,
          };
        }

        case 'getHomeworkAudioUrl': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!localIdOf(request.homeworkId)) fail('LIBRARY_INVALID_SCORE', 'Invalid homeworkId.');
          const res = await querySafe(CHOIR_HOMEWORK, (col) =>
            col.where({ _id: request.homeworkId, choirId: choir.choirId }).limit(1).get());
          const submission = res.data?.[0];
          if (!submission) fail('LIBRARY_NOT_FOUND', 'Homework submission not found.');

          if (isChoirAdmin(member.role)) {
            // Leader or CTO can access any active non-expired submission in their choir.
          } else if (member.role === 'section_leader') {
            if (submission.partRole !== member.partRole) {
              fail('LIBRARY_RIGHTS_FORBIDDEN', 'Section leader can only listen to submissions from their own voice part.');
            }
          } else if (submission._openid !== openid) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Members can only listen to their own homework.');
          }

          if (submission.contentStatus && submission.contentStatus !== 'active') {
            fail('LIBRARY_RIGHTS_REVOKED', 'This homework submission has been taken down.');
          }
          if (submission.status === 'withdrawn') {
            fail('LIBRARY_RIGHTS_REVOKED', 'This homework submission has been withdrawn.');
          }
          if (submission.expiresAt && new Date(submission.expiresAt).getTime() <= Date.now()) {
            if (submission.audioFileID) {
              try { await cloud.deleteFile({ fileList: [submission.audioFileID] }); } catch (_) {}
              await conditionalUpdate(CHOIR_HOMEWORK, { _id: submission._id, choirId: choir.choirId }, {
                audioFileID: null,
                status: 'expired',
                updatedAt: new Date().toISOString(),
              });
            }
            fail('LIBRARY_SHARE_EXPIRED', 'This homework audio has expired.');
          }
          if (!submission.audioFileID) {
            fail('LIBRARY_NOT_FOUND', 'Homework audio file is unavailable.');
          }
          if (typeof cloud.getTempFileURL !== 'function') {
            fail('LIBRARY_UNAVAILABLE', 'Temporary file URL service is unavailable.');
          }
          const urlRes = await cloud.getTempFileURL({ fileList: [submission.audioFileID] });
          const first = Array.isArray(urlRes?.fileList) ? urlRes.fileList[0]
            : (Array.isArray(urlRes) ? urlRes[0] : urlRes);
          const tempFileURL = first?.tempFileURL || urlRes?.tempFileURL || '';
          if (!tempFileURL) fail('LIBRARY_UNAVAILABLE', 'Unable to obtain temporary audio URL.');
          return {
            ok: true,
            tempFileURL,
            durationSec: submission.durationSec,
            homeworkId: submission.homeworkId,
          };
        }

        case 'reviewHomework': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role) && member.role !== 'section_leader') {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader or section leader can review homework.');
          }
          if (!localIdOf(request.homeworkId)) fail('LIBRARY_INVALID_SCORE', 'Invalid homeworkId.');
          const res = await querySafe(CHOIR_HOMEWORK, (col) =>
            col.where({ _id: request.homeworkId, choirId: choir.choirId }).limit(1).get());
          const submission = res.data?.[0];
          if (!submission) fail('LIBRARY_NOT_FOUND', 'Homework submission not found.');
          if (submission.contentStatus && submission.contentStatus !== 'active') {
            fail('LIBRARY_RIGHTS_REVOKED', 'This homework submission is unavailable.');
          }
          if (submission.status === 'withdrawn') {
            fail('LIBRARY_RIGHTS_REVOKED', 'Cannot review a withdrawn homework submission.');
          }
          if (member.role === 'section_leader' && submission.partRole !== member.partRole) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Section leader can only review submissions from their own voice part.');
          }
          const feedbackText = typeof request.feedbackText === 'string' ? request.feedbackText.trim() : '';
          if (!feedbackText || feedbackText.length > 200) {
            fail('LIBRARY_INVALID_SCORE', 'Feedback text must be 1-200 characters.');
          }
          await checkTextModeration({ cloud, openid, scene: 2, text: feedbackText, label: 'homework feedback' });

          const nowIso = new Date().toISOString();
          const feedback = {
            text: feedbackText,
            byAlias: member.alias || (isChoirCto(member.role) ? 'CTO' : (member.role === 'leader' ? '团长' : '声部长')),
            byRole: member.role,
            updatedAt: nowIso,
          };
          await conditionalUpdate(CHOIR_HOMEWORK, { _id: submission._id, choirId: choir.choirId }, {
            feedback,
            status: 'reviewed',
            updatedAt: nowIso,
          });
          return { ok: true, homeworkId: submission.homeworkId, status: 'reviewed', feedback };
        }

        // --- Choir GPS Rehearsal Check-In System ---
        case 'createCheckin': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader can create rehearsal check-ins.');
          }
          const title = typeof request.title === 'string' ? request.title.trim() : '';
          if (!title || title.length > 60) {
            fail('LIBRARY_INVALID_SCORE', 'Check-in title must be 1-60 characters.');
          }
          const nowMs = Date.now();
          const startsAtMs = request.startsAt === undefined || request.startsAt === null
            ? nowMs
            : parseTimestampMs(request.startsAt, 'startsAt');
          if (request.endsAt === undefined || request.endsAt === null) {
            fail('LIBRARY_INVALID_SCORE', 'Check-in endsAt is required.');
          }
          const endsAtMs = parseTimestampMs(request.endsAt, 'endsAt');
          if (endsAtMs <= startsAtMs) {
            fail('LIBRARY_INVALID_SCORE', 'Check-in endsAt must be strictly after startsAt.');
          }
          if (endsAtMs - startsAtMs > 24 * 60 * 60 * 1000) {
            fail('LIBRARY_INVALID_SCORE', 'Check-in duration cannot exceed 24 hours.');
          }
          const location = normalizeCheckinLocation(request.location);
          const radiusMeters = request.radiusMeters === undefined || request.radiusMeters === null
            ? 200
            : request.radiusMeters;
          if (!Number.isSafeInteger(radiusMeters) || radiusMeters < 30 || radiusMeters > 5000) {
            fail('LIBRARY_INVALID_SCORE', 'radiusMeters must be an integer between 30 and 5000.');
          }

          const modText = [title, location.name, location.address].filter(Boolean).join('\n');
          await checkTextModeration({ cloud, openid, scene: 2, text: modText, label: 'check-in details' });

          const checkinId = 'chk-' + randomBytes(6).toString('hex');
          const nowIso = new Date(nowMs).toISOString();
          const doc = {
            checkinId,
            choirId: choir.choirId,
            title,
            startsAt: new Date(startsAtMs).toISOString(),
            endsAt: new Date(endsAtMs).toISOString(),
            location,
            radiusMeters,
            status: 'active',
            contentStatus: 'active',
            createdByOpenId: openid,
            createdByAlias: member.alias || (isChoirCto(member.role) ? 'CTO' : '团长'),
            closedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(CHOIR_CHECKINS, checkinId, doc);
          return { ok: true, checkin: sanitizeCheckin(doc, nowMs) };
        }

        case 'closeCheckin': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader can close rehearsal check-ins.');
          }
          if (!localIdOf(request.checkinId)) fail('LIBRARY_INVALID_SCORE', 'Invalid checkinId.');
          const res = await querySafe(CHOIR_CHECKINS, (col) =>
            col.where({ choirId: choir.choirId, checkinId: request.checkinId }).limit(1).get());
          const checkin = res.data?.[0];
          if (!checkin || (checkin.contentStatus && checkin.contentStatus !== 'active')) {
            fail('LIBRARY_NOT_FOUND', 'Check-in session not found.');
          }
          const nowIso = new Date().toISOString();
          await conditionalUpdate(CHOIR_CHECKINS, { _id: checkin._id, choirId: choir.choirId }, {
            status: 'closed',
            closedAt: nowIso,
            updatedAt: nowIso,
          });
          return { ok: true, checkinId: checkin.checkinId, status: 'closed', closedAt: nowIso, updatedAt: nowIso };
        }

        case 'listCheckins': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          let limit = 20;
          if (request.limit !== undefined) {
            if (!Number.isSafeInteger(request.limit) || request.limit < 1) {
              fail('LIBRARY_INVALID_SCORE', 'limit must be a positive integer.');
            }
            limit = Math.min(50, request.limit);
          }
          const chkRes = await querySafe(CHOIR_CHECKINS, (col) =>
            col.where({ choirId: choir.choirId }).orderBy('createdAt', 'desc').limit(limit).get());
          const checkins = (chkRes.data || []).filter((c) => c && (!c.contentStatus || c.contentStatus === 'active'));
          const nowMs = Date.now();

          const activeChkRes = await querySafe(CHOIR_CHECKINS, (col) =>
            col.where({ choirId: choir.choirId, status: 'active' }).limit(100).get());
          const activeOpenCount = (activeChkRes.data || [])
            .filter((c) => c && (!c.contentStatus || c.contentStatus === 'active') && computeCheckinPhase(c, nowMs) === 'open')
            .length;

          let scopedMembers = null;
          if (isChoirAdmin(member.role)) {
            const memRes = await querySafe(CHOIR_MEMBERS, (col) =>
              col.where({ choirId: choir.choirId, status: 'active' }).limit(MAX_CHOIR_MEMBERS).get());
            scopedMembers = memRes.data || [];
          } else if (member.role === 'section_leader') {
            if (PART_ROLES.has(member.partRole)) {
              const memRes = await querySafe(CHOIR_MEMBERS, (col) =>
                col.where({ choirId: choir.choirId, status: 'active', partRole: member.partRole }).limit(MAX_CHOIR_MEMBERS).get());
              scopedMembers = memRes.data || [];
            } else {
              scopedMembers = [];
            }
          }

          const recordResults = await Promise.all(checkins.map((chk) =>
            querySafe(CHOIR_CHECKIN_RECORDS, (col) =>
              member.role === 'member'
                ? col.where({ choirId: choir.choirId, checkinId: chk.checkinId, memberOpenId: openid }).limit(1).get()
                : col.where({ choirId: choir.choirId, checkinId: chk.checkinId }).limit(MAX_CHOIR_MEMBERS + 10).get())));

          const items = checkins.map((chk, idx) => {
            const rows = recordResults[idx]?.data || [];
            const recordsByOpenId = new Map(rows.map((r) => [r.memberOpenId, r]));
            const myRec = recordsByOpenId.get(openid) || null;
            let stats = null;
            if (isChoirAdmin(member.role)) {
              stats = { ...computeCheckinStats(scopedMembers, recordsByOpenId), scope: 'choir' };
            } else if (member.role === 'section_leader') {
              stats = {
                ...computeCheckinStats(scopedMembers, recordsByOpenId),
                scope: 'part',
                partRole: member.partRole ?? null,
              };
            }
            return {
              ...sanitizeCheckin(chk, nowMs),
              myRecord: sanitizeCheckinRecord(myRec),
              stats,
            };
          });

          return { ok: true, choirId: choir.choirId, activeOpenCount, items };
        }

        case 'submitCheckin': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!localIdOf(request.checkinId)) fail('LIBRARY_INVALID_SCORE', 'Invalid checkinId.');
          assertValidCoordinate(request.latitude, request.longitude, 'member location');
          if (request.accuracy !== undefined && request.accuracy !== null) {
            if (typeof request.accuracy !== 'number' || !Number.isFinite(request.accuracy) || request.accuracy < 0) {
              fail('LIBRARY_INVALID_SCORE', 'Invalid GPS accuracy.');
            }
          }

          const chkRes = await querySafe(CHOIR_CHECKINS, (col) =>
            col.where({ choirId: choir.choirId, checkinId: request.checkinId }).limit(1).get());
          const checkin = chkRes.data?.[0];
          if (!checkin || (checkin.contentStatus && checkin.contentStatus !== 'active')) {
            fail('LIBRARY_NOT_FOUND', 'Check-in session not found.');
          }
          if (checkin.status !== 'active') {
            fail('CHECKIN_CLOSED', 'This check-in session has been closed.');
          }
          const nowMs = Date.now();
          const startsAtMs = Date.parse(checkin.startsAt);
          const endsAtMs = Date.parse(checkin.endsAt);
          if (Number.isFinite(startsAtMs) && nowMs < startsAtMs) {
            fail('CHECKIN_NOT_STARTED', 'Check-in has not started yet.');
          }
          if (Number.isFinite(endsAtMs) && nowMs > endsAtMs) {
            fail('CHECKIN_EXPIRED', 'Check-in window has expired.');
          }

          const distanceMeters = haversineMeters(
            request.latitude,
            request.longitude,
            checkin.location.latitude,
            checkin.location.longitude,
          );
          if (distanceMeters > checkin.radiusMeters) {
            return {
              ok: false,
              code: 'OUT_OF_RANGE',
              message: `Current distance ${distanceMeters}m exceeds allowed radius of ${checkin.radiusMeters}m.`,
              distanceMeters,
              radiusMeters: checkin.radiusMeters,
            };
          }

          const nowIso = new Date(nowMs).toISOString();
          const recordId = checkinRecordDocId(checkin.checkinId, openid);
          const recordDoc = {
            recordId,
            checkinId: checkin.checkinId,
            choirId: choir.choirId,
            memberOpenId: openid,
            memberAlias: member.alias || '成员',
            partRole: member.partRole || '',
            status: 'present',
            source: 'gps',
            distanceMeters,
            note: '',
            checkedInAt: nowIso,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(CHOIR_CHECKIN_RECORDS, recordId, recordDoc);
          return {
            ok: true,
            record: sanitizeCheckinRecord(recordDoc),
            distanceMeters,
            radiusMeters: checkin.radiusMeters,
          };
        }

        case 'markCheckinMember': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader can manually mark attendance.');
          }
          if (!localIdOf(request.checkinId)) fail('LIBRARY_INVALID_SCORE', 'Invalid checkinId.');
          if (!localIdOf(request.targetOpenId)) fail('LIBRARY_INVALID_SCORE', 'Invalid targetOpenId.');
          if (request.status !== 'present' && request.status !== 'leave' && request.status !== 'absent') {
            fail('LIBRARY_INVALID_SCORE', 'Attendance status must be present, leave, or absent.');
          }
          if (request.note !== undefined && request.note !== null && typeof request.note !== 'string') {
            fail('LIBRARY_INVALID_SCORE', 'Attendance note must be a string.');
          }
          const note = typeof request.note === 'string' ? request.note.trim() : '';
          if (note.length > 120) {
            fail('LIBRARY_INVALID_SCORE', 'Attendance note must be <= 120 characters.');
          }

          const chkRes = await querySafe(CHOIR_CHECKINS, (col) =>
            col.where({ choirId: choir.choirId, checkinId: request.checkinId }).limit(1).get());
          const checkin = chkRes.data?.[0];
          if (!checkin || (checkin.contentStatus && checkin.contentStatus !== 'active')) {
            fail('LIBRARY_NOT_FOUND', 'Check-in session not found.');
          }

          const targetRes = await querySafe(CHOIR_MEMBERS, (col) =>
            col.where({ choirId: choir.choirId, _openid: request.targetOpenId, status: 'active' }).limit(1).get());
          const targetMember = targetRes.data?.[0];
          if (!targetMember) {
            fail('LIBRARY_NOT_FOUND', 'Active choir member not found.');
          }

          if (request.status === 'absent') {
            try {
              await db.collection(CHOIR_CHECKIN_RECORDS)
                .where({ choirId: choir.choirId, checkinId: checkin.checkinId, memberOpenId: request.targetOpenId })
                .remove();
            } catch (error) {
              if (!collectionMissing(error)) throw error;
            }
            return { ok: true, targetOpenId: request.targetOpenId, status: 'absent', record: null };
          }

          if (note) {
            await checkTextModeration({ cloud, openid, scene: 2, text: note, label: 'check-in note' });
          }
          const nowIso = new Date().toISOString();
          const recordId = checkinRecordDocId(checkin.checkinId, request.targetOpenId);
          const recordDoc = {
            recordId,
            checkinId: checkin.checkinId,
            choirId: choir.choirId,
            memberOpenId: request.targetOpenId,
            memberAlias: targetMember.alias || '成员',
            partRole: targetMember.partRole || '',
            status: request.status,
            source: 'leader_manual',
            distanceMeters: null,
            note,
            markedByOpenId: openid,
            checkedInAt: nowIso,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(CHOIR_CHECKIN_RECORDS, recordId, recordDoc);
          return {
            ok: true,
            targetOpenId: request.targetOpenId,
            status: request.status,
            record: sanitizeCheckinRecord(recordDoc),
          };
        }

        case 'getCheckinDetail': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role) && member.role !== 'section_leader') {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader or section leader can inspect check-in details.');
          }
          if (!localIdOf(request.checkinId)) fail('LIBRARY_INVALID_SCORE', 'Invalid checkinId.');
          const chkRes = await querySafe(CHOIR_CHECKINS, (col) =>
            col.where({ choirId: choir.choirId, checkinId: request.checkinId }).limit(1).get());
          const checkin = chkRes.data?.[0];
          if (!checkin || (checkin.contentStatus && checkin.contentStatus !== 'active')) {
            fail('LIBRARY_NOT_FOUND', 'Check-in session not found.');
          }

          const isLeader = isChoirAdmin(member.role);
          const memRes = isLeader
            ? await querySafe(CHOIR_MEMBERS, (col) =>
                col.where({ choirId: choir.choirId, status: 'active' }).limit(MAX_CHOIR_MEMBERS).get())
            : (PART_ROLES.has(member.partRole)
              ? await querySafe(CHOIR_MEMBERS, (col) =>
                  col.where({ choirId: choir.choirId, status: 'active', partRole: member.partRole }).limit(MAX_CHOIR_MEMBERS).get())
              : { data: [] });
          const scopedMembers = memRes.data || [];

          const recRes = await querySafe(CHOIR_CHECKIN_RECORDS, (col) =>
            col.where({ choirId: choir.choirId, checkinId: checkin.checkinId }).limit(MAX_CHOIR_MEMBERS + 10).get());
          const scopedOpenIds = new Set(scopedMembers.map((m) => m._openid));
          const recordsByOpenId = new Map();
          for (const r of recRes.data || []) {
            if (scopedOpenIds.has(r.memberOpenId)) {
              recordsByOpenId.set(r.memberOpenId, r);
            }
          }

          const summary = computeCheckinStats(scopedMembers, recordsByOpenId);
          const partKeys = isLeader
            ? ['S', 'A', 'T', 'B', 'unassigned']
            : (PART_ROLES.has(member.partRole) ? [member.partRole] : []);
          const byPart = {};
          for (const key of partKeys) {
            const partMembers = scopedMembers.filter((m) =>
              (PART_ROLES.has(m.partRole) ? m.partRole : 'unassigned') === key);
            const partStats = computeCheckinStats(partMembers, recordsByOpenId);
            byPart[key] = {
              ...partStats,
              attendanceRate: partStats.totalMembers > 0
                ? Math.round((partStats.presentCount / partStats.totalMembers) * 100)
                : 0,
            };
          }

          const members = scopedMembers.map((m) => {
            const rec = recordsByOpenId.get(m._openid);
            const status = rec && (rec.status === 'present' || rec.status === 'leave') ? rec.status : 'absent';
            return {
              openId: m._openid,
              alias: m.alias,
              role: m.role,
              partRole: m.partRole ?? null,
              status,
              source: status === 'absent' ? null : (rec.source || null),
              distanceMeters: status === 'absent' ? null : (rec.distanceMeters ?? null),
              note: status === 'absent' ? '' : (rec.note || ''),
              checkedInAt: status === 'absent' ? null : (rec.checkedInAt || null),
            };
          });

          return {
            ok: true,
            checkin: sanitizeCheckin(checkin),
            scope: isLeader ? 'choir' : 'part',
            partRole: isLeader ? null : (member.partRole ?? null),
            summary,
            byPart,
            members,
          };
        }

        case 'getAttendanceSummary': {
          assertTierFeature(tierMode, 'choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role) && member.role !== 'section_leader') {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader or section leader can inspect attendance summary.');
          }
          let limit = 30;
          if (request.limit !== undefined) {
            if (!Number.isSafeInteger(request.limit) || request.limit < 1) {
              fail('LIBRARY_INVALID_SCORE', 'limit must be a positive integer.');
            }
            limit = Math.min(100, request.limit);
          }

          const chkRes = await querySafe(CHOIR_CHECKINS, (col) =>
            col.where({ choirId: choir.choirId }).orderBy('createdAt', 'desc').limit(limit).get());
          const sessions = (chkRes.data || []).filter((c) => c && (!c.contentStatus || c.contentStatus === 'active'));
          const totalSessions = sessions.length;

          const isLeader = isChoirAdmin(member.role);
          const memRes = isLeader
            ? await querySafe(CHOIR_MEMBERS, (col) =>
                col.where({ choirId: choir.choirId, status: 'active' }).limit(MAX_CHOIR_MEMBERS).get())
            : (PART_ROLES.has(member.partRole)
              ? await querySafe(CHOIR_MEMBERS, (col) =>
                  col.where({ choirId: choir.choirId, status: 'active', partRole: member.partRole }).limit(MAX_CHOIR_MEMBERS).get())
              : { data: [] });
          const scopedMembers = memRes.data || [];

          const sessionRecords = await Promise.all(sessions.map((s) =>
            querySafe(CHOIR_CHECKIN_RECORDS, (col) =>
              col.where({ choirId: choir.choirId, checkinId: s.checkinId }).limit(MAX_CHOIR_MEMBERS + 10).get())));
          const sessionMaps = sessionRecords.map((r) => new Map((r.data || []).map((row) => [row.memberOpenId, row])));

          let totalPresentAll = 0;
          const members = scopedMembers.map((m) => {
            let presentCount = 0;
            let leaveCount = 0;
            let absentCount = 0;
            for (const recMap of sessionMaps) {
              const rec = recMap.get(m._openid);
              if (rec && rec.status === 'present') presentCount++;
              else if (rec && rec.status === 'leave') leaveCount++;
              else absentCount++;
            }
            totalPresentAll += presentCount;
            return {
              openId: m._openid,
              alias: m.alias,
              partRole: m.partRole ?? null,
              presentCount,
              leaveCount,
              absentCount,
              attendanceRate: totalSessions > 0 ? Math.round((presentCount / totalSessions) * 100) : 0,
            };
          });

          const partKeys = isLeader
            ? ['S', 'A', 'T', 'B', 'unassigned']
            : (PART_ROLES.has(member.partRole) ? [member.partRole] : []);
          const byPart = {};
          for (const key of partKeys) {
            const partMembers = members.filter((m) =>
              (PART_ROLES.has(m.partRole) ? m.partRole : 'unassigned') === key);
            const presentCount = partMembers.reduce((sum, m) => sum + m.presentCount, 0);
            const leaveCount = partMembers.reduce((sum, m) => sum + m.leaveCount, 0);
            const absentCount = partMembers.reduce((sum, m) => sum + m.absentCount, 0);
            const denom = partMembers.length * totalSessions;
            byPart[key] = {
              memberCount: partMembers.length,
              presentCount,
              leaveCount,
              absentCount,
              attendanceRate: denom > 0 ? Math.round((presentCount / denom) * 100) : 0,
            };
          }

          const totalDenom = members.length * totalSessions;
          const overallAttendanceRate = totalDenom > 0 ? Math.round((totalPresentAll / totalDenom) * 100) : 0;

          return {
            ok: true,
            scope: isLeader ? 'choir' : 'part',
            partRole: isLeader ? null : (member.partRole ?? null),
            totalSessions,
            overallAttendanceRate,
            byPart,
            members,
          };
        }

        // --- Share Tokens (Tier 1) & 24h Single-Claim Snapshots (Tier 1/2) ---
        case 'createShareToken': {
          assertTierFeature(tierMode, 'share_any');
          const mode = request.mode || (tierMode === 'tier2' ? 'snapshot' : 'token');
          if (mode !== 'token' && mode !== 'snapshot') fail('LIBRARY_INVALID_SCORE', 'Invalid share mode.');
          if (mode === 'token') assertTierFeature(tierMode, 'share_token');
          else assertTierFeature(tierMode, 'share_snapshot');

          const title = typeof request.title === 'string' ? request.title.trim() : '';
          const note = typeof request.note === 'string' ? request.note.trim() : '';
          if (!title || title.length > 256) fail('LIBRARY_INVALID_SCORE', 'Shared score title must be 1-256 characters.');
          const source = request.source === undefined ? 'musicxml' : request.source;
          if (!ALLOWED_SCORE_SOURCES.has(source)) fail('LIBRARY_INVALID_SCORE', 'Invalid score source.');
          if (note.length > 300) fail('LIBRARY_INVALID_SCORE', 'Share note must be <= 300 characters.');
          if (!revisionOf(request.revision)) fail('LIBRARY_INVALID_SCORE', 'Invalid score revision.');

          validateRightsMetadata({
            licenseSource: request.licenseSource,
            visibility: request.visibility,
            allowForwardAndBackup: request.allowForwardAndBackup,
            allowVectorPdfExport: request.allowVectorPdfExport,
            choirId: request.choirId ?? null,
            ownerOpenId: null,
            contentStatus: request.contentStatus ?? 'active',
          });
          evaluateExit1aShare(
            {
              licenseSource: request.licenseSource,
              visibility: request.visibility,
              allowForwardAndBackup: request.allowForwardAndBackup,
              allowVectorPdfExport: request.allowVectorPdfExport,
              contentStatus: request.contentStatus ?? 'active',
            },
            {
              reviewStatus: request.reviewStatus,
              lowConfidenceCount: request.lowConfidenceCount ?? 0,
              hasAmbiguity: request.hasAmbiguity ?? false,
            }
          );

          if (request.localId !== undefined) {
            if (!localIdOf(request.localId)) fail('LIBRARY_INVALID_SCORE', 'Invalid local score ID.');
            const userRes = await querySafe(USER_COLLECTION, (col) =>
              col.where({ _openid: openid, localId: request.localId }).limit(1).get());
            const backed = userRes.data?.[0];
            if (backed?.contentStatus && backed.contentStatus !== 'active') {
              fail('LIBRARY_RIGHTS_REVOKED', 'Cannot share a score that has been revoked or taken down.');
            }
            if (backed?.licenseSource === 'private_rehearsal') {
              fail('LIBRARY_RIGHTS_FORBIDDEN', 'Private rehearsal scores cannot be shared.');
            }
          }

          const scopeId = request.localId || ('share-' + randomBytes(6).toString('hex'));
          const { xml, fileContent, doc } = await resolveVerifiedScoreXml(openid, request, scopeId);
          validateConfirmedScoreReview(request, doc);
          await moderateScoreTexts(openid, title, xml, note ? [note] : [], request.reviewItems);

          const token = (mode === 'snapshot' ? 'snap-' : 'shr-') + randomBytes(12).toString('hex');
          const maxHours = mode === 'snapshot' ? SHARE_SNAPSHOT_TTL_HOURS : SHARE_TOKEN_MAX_TTL_HOURS;
          const requestedHours = Number(request.ttlHours);
          const ttlHours = Number.isFinite(requestedHours) && requestedHours > 0
            ? Math.min(maxHours, requestedHours)
            : maxHours;
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const expiresAtDate = new Date(nowMs + ttlHours * 3600 * 1000);
          const expiresAt = expiresAtDate.toISOString();

          let xmlFileID;
          if (fileContent || Buffer.byteLength(xml, 'utf8') > INLINE_LIMIT) {
            const cloudPath = `share-scores/${token}/${request.revision}.xml`;
            const uploaded = await cloud.uploadFile({ cloudPath, fileContent: fileContent || Buffer.from(xml, 'utf8') });
            xmlFileID = uploaded.fileID;
          }

          const record = {
            token,
            mode,
            ownerOpenId: openid,
            localId: request.localId ?? null,
            title,
            note,
            source,
            revision: request.revision,
            mapping: request.mapping,
            pianoPartIds: request.pianoPartIds ?? [],
            reviewStatus: 'confirmed',
            lowConfidenceCount: 0,
            hasAmbiguity: false,
            reviewItems: request.reviewItems ?? [],
            licenseSource: request.licenseSource,
            visibility: 'share_readonly',
            allowForwardAndBackup: false,
            allowVectorPdfExport: request.allowVectorPdfExport === true,
            contentStatus: 'active',
            claimedBy: null,
            claimedAt: null,
            claimCount: 0,
            reportCount: 0,
            expiresAt,
            expireAt: new Date(expiresAtDate.getTime() + 24 * 3600 * 1000),
            createdAt: nowIso,
            updatedAt: nowIso,
            ...(xmlFileID ? { xmlFileID } : { xmlInline: xml }),
          };

          const colName = mode === 'snapshot' ? SHARE_SNAPSHOTS : SHARE_TOKENS;
          await ensureCollectionSet(colName, token, record);
          return {
            ok: true,
            shareToken: token,
            mode,
            expiresAt,
            contentStatus: 'active',
            allowVectorPdfExport: record.allowVectorPdfExport,
          };
        }

        case 'claimShareToken': {
          assertTierFeature(tierMode, 'share_any');
          const found = await findShareRecord(request.shareToken);
          if (!found) fail('LIBRARY_NOT_FOUND', 'Share token not found.');
          const { collection, record } = found;
          if (collection === SHARE_TOKENS) assertTierFeature(tierMode, 'share_token');

          if (record.contentStatus === 'claimed') {
            fail('LIBRARY_SHARE_CLAIMED', 'This single-claim snapshot has already been claimed.');
          }
          if (record.contentStatus !== 'active') {
            fail('LIBRARY_RIGHTS_REVOKED', 'This share link has been revoked or taken down.');
          }
          if (new Date(record.expiresAt).getTime() <= Date.now()) {
            fail('LIBRARY_SHARE_EXPIRED', 'This share link has expired.');
          }
          if (record.localId && record.ownerOpenId) {
            const ownerBackup = await querySafe(USER_COLLECTION, (col) =>
              col.where({ _openid: record.ownerOpenId, localId: record.localId }).limit(1).get());
            const backed = ownerBackup.data?.[0];
            if (backed?.contentStatus && backed.contentStatus !== 'active') {
              fail('LIBRARY_RIGHTS_REVOKED', 'Source score is no longer active.');
            }
          }

          const nowIso = new Date().toISOString();
          if (collection === SHARE_SNAPSHOTS) {
            const claimedCount = await conditionalUpdate(
              SHARE_SNAPSHOTS,
              { _id: record._id, contentStatus: 'active' },
              { contentStatus: 'claimed', claimedBy: openid, claimedAt: nowIso, updatedAt: nowIso }
            );
            if (claimedCount !== 1) {
              const refreshed = await querySafe(SHARE_SNAPSHOTS, (col) => col.where({ token: record.token }).limit(1).get());
              const latest = refreshed.data?.[0];
              if (latest?.contentStatus === 'claimed') {
                fail('LIBRARY_SHARE_CLAIMED', 'This single-claim snapshot has already been claimed.');
              }
              fail('LIBRARY_RIGHTS_REVOKED', 'This snapshot is no longer active.');
            }
          } else {
            await conditionalUpdate(SHARE_TOKENS, { _id: record._id }, {
              claimCount: (record.claimCount || 0) + 1,
              updatedAt: nowIso,
            });
          }

          const xml = record.xmlInline != null ? record.xmlInline
            : (record.xmlFileID ? (await downloadScoreFile(cloud, record.xmlFileID)).xml : undefined);
          const doc = validateXml(xml, FILE_LIMIT, record.revision);
          validateConfirmedScoreReview(record, doc);

          return {
            ok: true,
            shareToken: record.token,
            mode: record.mode,
            note: record.note || '',
            expiresAt: record.expiresAt,
            ...pick(record, SCORE_FIELDS),
            licenseSource: 'share_readonly',
            visibility: 'share_readonly',
            allowForwardAndBackup: false,
            allowVectorPdfExport: record.allowVectorPdfExport === true,
            choirId: null,
            ownerOpenId: null,
            contentStatus: 'active',
            ...xmlResponse(xml),
          };
        }

        case 'revokeShareToken': {
          assertTierFeature(tierMode, 'share_any');
          const found = await findShareRecord(request.shareToken);
          if (!found) fail('LIBRARY_NOT_FOUND', 'Share token not found.');
          const { collection, record } = found;
          if (collection === SHARE_TOKENS) assertTierFeature(tierMode, 'share_token');
          if (record.ownerOpenId !== openid && !operatorSet.has(openid)) {
            fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only the share creator can revoke this token.');
          }
          const nowIso = new Date().toISOString();
          await conditionalUpdate(collection, { _id: record._id }, { contentStatus: 'revoked', updatedAt: nowIso });
          return { ok: true, shareToken: record.token, contentStatus: 'revoked' };
        }

        // --- Live Online Exit 3 Verification ---
        case 'verifyExportRights': {
          const origin = request.origin;
          if (origin === 'choir_authorized') {
            assertTierFeature(tierMode, 'choir');
            const { choir } = await getChoirAndMembership(request.choirId, openid);
            if (!localIdOf(request.scoreId)) fail('LIBRARY_INVALID_SCORE', 'Invalid choir score ID.');
            const res = await querySafe(CHOIR_SCORES, (col) =>
              col.where({ choirId: choir.choirId, scoreId: request.scoreId }).limit(1).get());
            const record = res.data?.[0];
            assertActiveContent(record, 'choir score');
            if (request.revision && record.revision !== request.revision) {
              fail('LIBRARY_VERSION_CONFLICT', 'Choir score revision has changed; refresh before exporting.');
            }
            evaluateExit3VectorPdfExport(record, { openid, isChoirMember: true, isConfirmed: record.reviewStatus === 'confirmed' });
            return { ok: true, allowed: true, origin, contentStatus: 'active', allowVectorPdfExport: true };
          }

          if (origin === 'share_readonly') {
            assertTierFeature(tierMode, 'share_any');
            const found = await findShareRecord(request.shareToken);
            if (!found) fail('LIBRARY_NOT_FOUND', 'Share token not found.');
            const { collection, record } = found;
            if (collection === SHARE_TOKENS) assertTierFeature(tierMode, 'share_token');
            if (new Date(record.expiresAt).getTime() <= Date.now()) {
              fail('LIBRARY_SHARE_EXPIRED', 'This share link has expired.');
            }
            const validClaimedSnapshot = collection === SHARE_SNAPSHOTS &&
              record.contentStatus === 'claimed' && record.claimedBy === openid;
            const effectiveStatus = (record.contentStatus === 'active' || validClaimedSnapshot) ? 'active' : record.contentStatus;
            if (record.localId && record.ownerOpenId) {
              const ownerBackup = await querySafe(USER_COLLECTION, (col) =>
                col.where({ _openid: record.ownerOpenId, localId: record.localId }).limit(1).get());
              const backed = ownerBackup.data?.[0];
              if (backed?.contentStatus && backed.contentStatus !== 'active') {
                fail('LIBRARY_RIGHTS_REVOKED', 'Source score is no longer active.');
              }
            }
            evaluateExit3VectorPdfExport(
              {
                licenseSource: 'share_readonly',
                visibility: 'share_readonly',
                allowVectorPdfExport: record.allowVectorPdfExport === true,
                contentStatus: effectiveStatus,
                choirId: null,
                ownerOpenId: null,
              },
              { openid, shareValid: effectiveStatus === 'active', isConfirmed: record.reviewStatus === 'confirmed' }
            );
            return { ok: true, allowed: true, origin, contentStatus: 'active', allowVectorPdfExport: true };
          }

          if (origin === 'user_scores') {
            if (!localIdOf(request.localId)) fail('LIBRARY_INVALID_SCORE', 'Invalid local score ID.');
            const res = await querySafe(USER_COLLECTION, (col) =>
              col.where({ _openid: openid, localId: request.localId }).limit(1).get());
            const record = res.data?.[0];
            assertActiveContent(record, 'user backup');
            evaluateExit3VectorPdfExport(
              {
                licenseSource: record.licenseSource || 'user_imported',
                visibility: record.visibility || 'private_local',
                allowVectorPdfExport: record.allowVectorPdfExport === true,
                ownerOpenId: record._openid,
                choirId: null,
                contentStatus: record.contentStatus || 'active',
              },
              { openid, isConfirmed: record.reviewStatus === 'confirmed' }
            );
            return { ok: true, allowed: true, origin, contentStatus: 'active', allowVectorPdfExport: true };
          }

          if (origin === 'curated_scores') {
            const key = request.slug || request.id;
            if (typeof key !== 'string' || !/^[\w-]{1,128}$/.test(key)) fail('LIBRARY_INVALID_SCORE', 'Invalid curated score ID.');
            let record;
            try {
              record = await curatedBy('slug', key) || await curatedBy('_id', key) || await curatedBy('id', key);
            } catch (error) {
              if (!collectionMissing(error)) throw error;
            }
            record ||= BUILTIN_CURATED_SEED.find((item) => item.slug === key || item.id === key);
            assertActiveContent(record, 'curated score');
            const meta = curatedMetadata(record);
            evaluateExit3VectorPdfExport(meta, { openid, isConfirmed: record.reviewStatus !== 'draft' });
            return { ok: true, allowed: true, origin, contentStatus: 'active', allowVectorPdfExport: true };
          }

          if (origin === 'private_local') {
            const rights = request.rights || {};
            validateRightsMetadata(rights);
            if (
              rights.licenseSource === 'choir_authorized' ||
              rights.choirId != null ||
              rights.visibility === 'choir_only' ||
              rights.visibility === 'share_readonly' ||
              rights.visibility === 'public_curated'
            ) {
              fail('LIBRARY_RIGHTS_FORBIDDEN', 'Non-local rights cannot use private_local export verification.');
            }
            evaluateExit3VectorPdfExport(rights, { openid, isConfirmed: request.reviewStatus !== 'draft' });
            return { ok: true, allowed: true, origin, contentStatus: rights.contentStatus, allowVectorPdfExport: true };
          }

          fail('LIBRARY_INVALID_SCORE', 'Unsupported export rights origin.');
          break;
        }

        // --- Musical Errata Inbox (Tier 1 Choir) ---
        case 'submitErrata': {
          assertTierFeature(tierMode, 'errata_choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!localIdOf(request.scoreId)) fail('LIBRARY_INVALID_SCORE', 'Invalid choir score ID.');
          const scoreRes = await querySafe(CHOIR_SCORES, (col) =>
            col.where({ choirId: choir.choirId, scoreId: request.scoreId }).limit(1).get());
          const score = scoreRes.data?.[0];
          assertActiveContent(score, 'choir score');

          const measureNumber = typeof request.measureNumber === 'number'
            ? String(request.measureNumber)
            : (typeof request.measureNumber === 'string' ? request.measureNumber.trim() : '');
          if (!/^[A-Za-z0-9.-]{1,16}$/.test(measureNumber)) fail('LIBRARY_INVALID_SCORE', 'Invalid measureNumber.');
          if (!ERRATA_ISSUE_KINDS.has(request.issueKind)) fail('LIBRARY_INVALID_SCORE', 'Invalid errata issueKind.');
          const partRole = request.partRole ?? null;
          if (partRole !== null && !PART_ROLES.has(partRole)) fail('LIBRARY_INVALID_SCORE', 'Invalid partRole.');
          const occurrenceIndex = request.occurrenceIndex ?? 0;
          if (!Number.isSafeInteger(occurrenceIndex) || occurrenceIndex < 0) fail('LIBRARY_INVALID_SCORE', 'Invalid occurrenceIndex.');
          const note = typeof request.note === 'string' ? request.note.trim() : '';
          if (note.length > 200) fail('LIBRARY_INVALID_SCORE', 'Errata note must be <= 200 characters.');

          if (note) await checkTextModeration({ cloud, openid, scene: 2, text: note, label: 'errata note' });

          const errataId = 'err-' + randomBytes(8).toString('hex');
          const nowIso = new Date().toISOString();
          const doc = {
            errataId,
            choirId: choir.choirId,
            scoreId: score.scoreId,
            scoreRevision: request.scoreRevision || score.revision,
            reporterOpenId: openid,
            reporterLabel: member.alias || '成员',
            partRole,
            measureNumber,
            occurrenceIndex,
            issueKind: request.issueKind,
            note,
            status: 'open',
            resolutionNote: '',
            resolvedBy: null,
            resolvedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(ERRATA_INBOX, errataId, doc);
          return { ok: true, errataId, choirId: choir.choirId, scoreId: score.scoreId, status: 'open' };
        }

        case 'listErrata': {
          assertTierFeature(tierMode, 'errata_choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          const filter = {
            choirId: choir.choirId,
            ...(request.scoreId ? { scoreId: request.scoreId } : {}),
            ...(isChoirAdmin(member.role) ? {} : { reporterOpenId: openid }),
          };
          const res = await querySafe(ERRATA_INBOX, (col) => col.where(filter).orderBy('createdAt', 'desc').limit(100).get());
          const items = (res.data || []).map((row) => pick(row, [
            'errataId', 'choirId', 'scoreId', 'scoreRevision', 'reporterLabel',
            'partRole', 'measureNumber', 'occurrenceIndex', 'issueKind', 'note',
            'status', 'resolutionNote', 'resolvedAt', 'createdAt', 'updatedAt',
          ]));
          return { ok: true, items };
        }

        case 'resolveErrata': {
          assertTierFeature(tierMode, 'errata_choir');
          const { choir, member } = await getChoirAndMembership(request.choirId, openid);
          if (!isChoirAdmin(member.role)) fail('LIBRARY_RIGHTS_FORBIDDEN', 'Only choir leader can resolve errata.');
          if (!localIdOf(request.errataId)) fail('LIBRARY_INVALID_SCORE', 'Invalid errataId.');
          if (request.status !== 'resolved' && request.status !== 'dismissed') {
            fail('LIBRARY_INVALID_SCORE', 'Errata status must be resolved or dismissed.');
          }
          const resolutionNote = typeof request.resolutionNote === 'string' ? request.resolutionNote.trim() : '';
          if (resolutionNote.length > 200) fail('LIBRARY_INVALID_SCORE', 'Resolution note must be <= 200 characters.');
          if (resolutionNote) {
            await checkTextModeration({ cloud, openid, scene: 2, text: resolutionNote, label: 'errata resolution note' });
          }

          const res = await querySafe(ERRATA_INBOX, (col) =>
            col.where({ choirId: choir.choirId, errataId: request.errataId }).limit(1).get());
          const existing = res.data?.[0];
          if (!existing) fail('LIBRARY_NOT_FOUND', 'Errata report not found.');
          const nowIso = new Date().toISOString();
          await conditionalUpdate(ERRATA_INBOX, { _id: existing._id }, {
            status: request.status,
            resolutionNote,
            resolvedBy: openid,
            resolvedAt: nowIso,
            updatedAt: nowIso,
          });
          return { ok: true, errataId: existing.errataId, status: request.status, resolutionNote };
        }

        // --- Abuse Reporting & Takedown (All Tiers; NEVER blocks on msgSecCheck) ---
        case 'reportAbuse': {
          const { targetType, targetId, choirId, reasonCode } = request;
          const targetOwnerOpenId = request.targetOwnerOpenId ?? request.ownerOpenId;
          const detail = typeof request.detail === 'string' ? request.detail.trim() : '';
          if (!ABUSE_TARGET_TYPES.has(targetType)) fail('LIBRARY_INVALID_SCORE', 'Invalid abuse targetType.');
          if (!localIdOf(targetId)) fail('LIBRARY_INVALID_SCORE', 'Invalid abuse targetId.');
          if (targetOwnerOpenId !== undefined && !localIdOf(targetOwnerOpenId)) {
            fail('LIBRARY_INVALID_SCORE', 'Invalid targetOwnerOpenId.');
          }
          if (!ABUSE_REASON_CODES.has(reasonCode)) fail('LIBRARY_INVALID_SCORE', 'Invalid abuse reasonCode.');
          if (detail.length > 500) fail('LIBRARY_INVALID_SCORE', 'Abuse report detail must be <= 500 characters.');

          const ownerScope = targetType === 'user_score' ? (targetOwnerOpenId || '') : '';
          const reportId = 'rpt-' + sha256(openid + '\0' + targetType + '\0' + targetId + '\0' + ownerScope).slice(0, 24);
          const nowIso = new Date().toISOString();
          const reportDoc = {
            reportId,
            reporterOpenId: openid,
            targetType,
            targetId,
            targetOwnerOpenId: targetType === 'user_score' ? (targetOwnerOpenId ?? null) : null,
            choirId: choirId ?? null,
            reasonCode,
            detail,
            status: 'open',
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await ensureCollectionSet(ABUSE_REPORTS, reportId, reportDoc);

          const countFilter = targetType === 'user_score' && targetOwnerOpenId
            ? { targetType, targetId, targetOwnerOpenId }
            : { targetType, targetId };
          const allReports = await querySafe(ABUSE_REPORTS, (col) => col.where(countFilter).limit(50).get());
          const uniqueReporters = new Set((allReports.data || []).map((r) => r.reporterOpenId).filter(Boolean));
          let targetStatus = 'active';
          const canAutoQuarantine = targetType !== 'user_score' || !!targetOwnerOpenId;
          if (canAutoQuarantine && uniqueReporters.size >= autoQuarantineThreshold) {
            try {
              await applyTargetTakedown(targetType, targetId, choirId, 'auto_quarantine', targetOwnerOpenId);
              targetStatus = 'takedown';
            } catch (err) {
              if (err?.code !== 'LIBRARY_NOT_FOUND') throw err;
              targetStatus = 'not_found';
            }
          }
          return {
            ok: true,
            reportId,
            targetType,
            targetId,
            reportCount: uniqueReporters.size,
            targetStatus,
          };
        }

        case 'takedownContent': {
          const { targetType, targetId, choirId, reason } = request;
          const requestedOwnerOpenId = request.targetOwnerOpenId ?? request.ownerOpenId;
          if (!ABUSE_TARGET_TYPES.has(targetType)) fail('LIBRARY_INVALID_SCORE', 'Invalid takedown targetType.');
          if (!localIdOf(targetId)) fail('LIBRARY_INVALID_SCORE', 'Invalid takedown targetId.');
          if (requestedOwnerOpenId !== undefined && !localIdOf(requestedOwnerOpenId)) {
            fail('LIBRARY_INVALID_SCORE', 'Invalid targetOwnerOpenId.');
          }

          const isOperator = operatorSet.has(openid);
          let authorized = isOperator;
          let targetOwnerOpenId = isOperator ? requestedOwnerOpenId : openid;
          if (!authorized) {
            if (targetType === 'choir') {
              const res = await querySafe(CHOIRS, (col) => col.where({ choirId: targetId }).limit(1).get());
              if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Choir not found.');
              authorized = res.data[0].leaderOpenId === openid || await isActiveChoirCto(targetId, openid);
            } else if (targetType === 'choir_score') {
              const filter = choirId ? { choirId, scoreId: targetId } : { scoreId: targetId };
              const res = await querySafe(CHOIR_SCORES, (col) => col.where(filter).limit(1).get());
              if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Choir score not found.');
              const cId = res.data[0].choirId;
              const choirRes = await querySafe(CHOIRS, (col) => col.where({ choirId: cId }).limit(1).get());
              authorized = res.data[0].ownerOpenId === openid
                || choirRes.data?.[0]?.leaderOpenId === openid
                || await isActiveChoirAdmin(cId, openid);
            } else if (targetType === 'share_token' || targetType === 'share_snapshot') {
              const col = targetType === 'share_token' ? SHARE_TOKENS : SHARE_SNAPSHOTS;
              const res = await querySafe(col, (c) => c.where({ token: targetId }).limit(1).get());
              if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Share record not found.');
              authorized = res.data[0].ownerOpenId === openid;
            } else if (targetType === 'user_score') {
              const res = await querySafe(USER_COLLECTION, (col) => col.where({ _openid: openid, localId: targetId }).limit(1).get());
              if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'User score not found.');
              authorized = res.data[0]._openid === openid;
            } else if (targetType === 'errata') {
              const res = await querySafe(ERRATA_INBOX, (col) => col.where({ errataId: targetId }).limit(1).get());
              if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Errata not found.');
              const cId = res.data[0].choirId;
              const choirRes = await querySafe(CHOIRS, (col) => col.where({ choirId: cId }).limit(1).get());
              authorized = res.data[0].reporterOpenId === openid
                || choirRes.data?.[0]?.leaderOpenId === openid
                || await isActiveChoirAdmin(cId, openid);
            } else if (targetType === 'choir_assignment') {
              const filter = choirId ? { choirId, assignmentId: targetId } : { assignmentId: targetId };
              const res = await querySafe(CHOIR_ASSIGNMENTS, (col) => col.where(filter).limit(1).get());
              if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Homework assignment not found.');
              const cId = res.data[0].choirId;
              const choirRes = await querySafe(CHOIRS, (col) => col.where({ choirId: cId }).limit(1).get());
              authorized = res.data[0].createdByOpenId === openid
                || choirRes.data?.[0]?.leaderOpenId === openid
                || await isActiveChoirAdmin(cId, openid);
            } else if (targetType === 'choir_homework') {
              const filter = choirId ? { choirId, homeworkId: targetId } : { homeworkId: targetId };
              const res = await querySafe(CHOIR_HOMEWORK, (col) => col.where(filter).limit(1).get());
              if (!res.data?.[0]) fail('LIBRARY_NOT_FOUND', 'Homework submission not found.');
              const cId = res.data[0].choirId;
              const choirRes = await querySafe(CHOIRS, (col) => col.where({ choirId: cId }).limit(1).get());
              authorized = res.data[0]._openid === openid
                || choirRes.data?.[0]?.leaderOpenId === openid
                || await isActiveChoirAdmin(cId, openid);
            }
          }
          if (!authorized) fail('LIBRARY_RIGHTS_FORBIDDEN', 'Caller is not authorized to take down this content.');
          await applyTargetTakedown(
            targetType,
            targetId,
            choirId,
            typeof reason === 'string' ? reason.slice(0, 128) : 'manual_takedown',
            targetOwnerOpenId
          );
          return { ok: true, targetType, targetId, contentStatus: 'takedown' };
        }

        default:
          fail('LIBRARY_INVALID_ACTION', 'Unknown score library action.');
      }
    } catch (error) {
      if (typeof error?.code === 'string' && (error.code.startsWith('LIBRARY_') || error.code.startsWith('CHECKIN_') || error.code === 'OUT_OF_RANGE')) {
        return {
          ok: false,
          code: error.code,
          message: error.message,
          ...(error.distanceMeters !== undefined ? { distanceMeters: error.distanceMeters } : {}),
          ...(error.radiusMeters !== undefined ? { radiusMeters: error.radiusMeters } : {}),
        };
      }
      return { ok: false, code: 'LIBRARY_UNAVAILABLE', message: 'The score library is temporarily unavailable.' };
    }
  };
}

let deployedHandler;
async function main(event) {
  if (!deployedHandler) {
    const cloud = require('wx-server-sdk');
    cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
    deployedHandler = createHandler({ cloud, hasInjectedCloud: false });
  }
  return deployedHandler(event);
}

module.exports = { main, createHandler, BUILTIN_CURATED_SEED, assertNoAudioPayload };
