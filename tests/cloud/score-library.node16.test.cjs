'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { deflateSync, inflateSync } = require('node:zlib');
const {
  mappingFromWire, mappingToWire, reviewItemToWire, validateRightsMetadata, assertRightsForBackup,
} = require('../../miniprogram/utils/library-payload.js');
const cloudConfig = require('../../miniprogram/utils/cloud-config.js');
const { createHandler, BUILTIN_CURATED_SEED, assertNoAudioPayload } = require('../../cloudfunctions/score-library');
require('../../cloudfunctions/omr-pdf/lib/node16-shim.js');
const { loadScoreDoc } = require('../../miniprogram/vendor/score.js');
const { projectChoir, compilePerformance } = require('../../miniprogram/vendor/performance.js');

function createLibraryHost(options = {}) {
  const tables = options.tables || new Map();
  const files = options.files || new Map();
  const deletes = [];
  const moderationCalls = [];
  let openid = options.openid ?? 'alice';
  let appid = options.appid;
  let env = options.env;
  let failCreate = false;
  let msgSecHandler = options.msgSecCheck || (async ({ content }) => {
    if (String(content).includes('[RISKY]')) return { errCode: 0, result: { suggest: 'risky', label: 20001 } };
    if (String(content).includes('[REVIEW]')) return { errCode: 0, result: { suggest: 'review', label: 20002 } };
    return { errCode: 0, result: { suggest: 'pass', label: 100 } };
  });

  function table(name) {
    if (!tables.has(name)) throw Object.assign(new Error('collection does not exist'), { errCode: -502005 });
    return tables.get(name);
  }
  const db = {
    async createCollection(name) {
      if (failCreate) throw new Error('permission denied');
      if (!tables.has(name)) tables.set(name, new Map());
    },
    collection(name) {
      return {
        where(filter) {
          const matches = (row) => Object.entries(filter).every(([key, value]) => row[key] === value);
          let max = Infinity;
          let order;
          return {
            orderBy(key, direction) { assert.equal(direction, 'desc'); order = key; return this; },
            limit(n) { max = n; return this; },
            async get() {
              const rows = [...table(name).values()].filter(matches);
              if (order) rows.sort((a, b) => String(b[order]).localeCompare(String(a[order])));
              return { data: rows.slice(0, max) };
            },
            async update({ data }) {
              let updated = 0;
              for (const [id, row] of table(name)) {
                if (matches(row)) {
                  table(name).set(id, { ...row, ...data, _id: id });
                  updated++;
                }
              }
              return { stats: { updated } };
            },
            async remove() {
              let removed = 0;
              for (const [id, row] of table(name)) if (matches(row)) { table(name).delete(id); removed++; }
              return { stats: { removed } };
            },
          };
        },
        doc(id) {
          return { async set({ data }) { table(name).set(id, { ...data, _id: id }); } };
        },
      };
    },
  };
  const cloud = {
    database: () => db,
    getWXContext: () => ({
      OPENID: openid,
      ...(appid !== undefined ? { APPID: appid } : {}),
      ...(env !== undefined ? { ENV: env } : {}),
    }),
    openapi: {
      security: {
        async msgSecCheck(args) {
          moderationCalls.push(args);
          return msgSecHandler(args);
        },
      },
    },
    async downloadFile({ fileID }) { return { fileContent: files.get(fileID) }; },
    async uploadFile({ cloudPath, fileContent }) {
      const fileID = 'cloud://dolce-d0g4g643258589ae3.bucket/' + cloudPath;
      files.set(fileID, Buffer.from(fileContent));
      return { fileID };
    },
    async deleteFile({ fileList }) {
      deletes.push(...fileList);
      return { fileList: fileList.map((fileID) => ({ fileID, status: files.delete(fileID) ? 0 : -503003 })) };
    },
  };
  if (options.disableOpenapi) delete cloud.openapi;
  const handler = createHandler({
    cloud,
    tierMode: options.tierMode,
    expectedEnv: options.expectedEnv,
    autoQuarantineThreshold: options.autoQuarantineThreshold,
    operatorOpenIds: options.operatorOpenIds,
  });
  return {
    handler, cloud, files, deletes, tables, db, moderationCalls,
    user: (value) => { openid = value; },
    setContext: (patch = {}) => {
      if ('openid' in patch) openid = patch.openid;
      if ('appid' in patch) appid = patch.appid;
      if ('env' in patch) env = patch.env;
    },
    setModeration: (fn) => { msgSecHandler = fn; },
    denyCreate: (value) => { failCreate = value; },
  };
}

const hash = (xml) => createHash('sha256').update(xml).digest('hex');
const call = (host, action, fields = {}) => host.handler({ action, ...fields });
const seed = BUILTIN_CURATED_SEED.find((item) => item.slug === 'ode-to-joy');

async function run() {
  if (process.argv.includes('--require-node16') || process.versions.node.startsWith('16.')) {
    assert.equal(process.version, 'v16.13.2');
  }
  const config = require('../../cloudfunctions/score-library/config.json');
  assert.equal(config.runtime, 'Nodejs16.13');
  assert.equal(config.timeout, 15);
  assert.ok(config.permissions.openapi.includes('security.msgSecCheck'));
  assert.equal(cloudConfig.TIER_MODE, 'tier1');
  assert.equal(cloudConfig.ENABLE_CHOIR_WORKSPACE, true);
  assert.equal(cloudConfig.ENABLE_CLOUD_SHARE, true);

  const host = createLibraryHost();
  assert.deepEqual(await call(host, 'ping'), { ok: true, service: 'score-library', node: process.version });
  assert.deepEqual(await call(host, 'getAnnouncement'), { ok: true, banner: '' });
  await host.db.createCollection('announcements');
  assert.deepEqual(await call(host, 'getAnnouncement'), { ok: true, banner: '' });
  const announcements = host.tables.get('announcements');
  announcements.set('expired-1', {
    _id: 'expired-1', status: 'active', message: 'Expired notice',
    expiresAt: new Date(Date.now() - 60000).toISOString(), updatedAt: '2026-12-06T10:00:00Z',
  });
  announcements.set('inactive-1', {
    _id: 'inactive-1', status: 'archived', message: 'Archived notice', updatedAt: '2026-12-06T12:00:00Z',
  });
  assert.deepEqual(await call(host, 'getAnnouncement'), { ok: true, banner: '' });
  announcements.set('live-banner', {
    _id: 'live-banner', status: 'active', message: '今晚 22:00 例行维护',
    expiresAt: new Date(Date.now() + 3600000).toISOString(), updatedAt: '2026-12-06T11:00:00Z',
  });
  assert.deepEqual(await call(host, 'getAnnouncement'), { ok: true, banner: '今晚 22:00 例行维护' });
  announcements.clear();
  console.log('ping ' + process.version + ': score-library ready');

  assert.equal((await call(host, 'listCurated')).source, 'seed');
  await host.db.createCollection('curated_scores');
  const empty = await call(host, 'listCurated');
  assert.equal(empty.source, 'seed');
  assert.deepEqual(empty.items.map(({ slug }) => slug), ['jasmine-flower', 'ode-to-joy']);
  assert.equal((await call(host, 'getCurated', { slug: 'ave-verum-corpus' })).ok, false);
  const jasmine = await call(host, 'getCurated', { slug: 'jasmine-flower' });
  assert.equal(jasmine.ok, true);
  assert.equal(jasmine.demoSongId, 'demo-jasmine-flower');
  assert.equal(jasmine.licenseSource, 'public_domain');
  assert.equal(jasmine.contentStatus, 'active');
  assert.ok(empty.items.every((item) => !('xmlInline' in item) && !('xmlFileID' in item)));
  const download = await call(host, 'getCurated', { slug: seed.slug });
  assert.equal(download.ok, true);
  assert.equal(download.licenseSource, 'original_cc0');
  const doc = loadScoreDoc(download.xmlInline);
  assert.deepEqual(doc.songs[0].parts.map(({ id, measures }) => [id, measures.length]),
    ['S', 'A', 'T', 'B', 'Pno'].map((id) => [id, 8]));
  const revision = hash(download.xmlInline);
  const projection = projectChoir(doc, mappingFromWire(download.mapping), revision);
  assert.ok(projection.doc);
  assert.deepEqual(projection.issues, []);
  for (const role of ['S', 'A', 'T', 'B']) assert.ok(compilePerformance(projection.doc, revision, { role }).notes.length);

  const curated = host.tables.get('curated_scores');
  curated.set('live-1', { _id: 'live-1', slug: 'published-score', title: 'Live score', status: 'published',
    updatedAt: '2026-11-01', xmlFileID: 'cloud://catalog/curated/live.musicxml', revision,
    mapping: mappingToWire(seed.mapping), reviewStatus: 'confirmed', lowConfidenceCount: 0 });
  host.files.set(curated.get('live-1').xmlFileID, Buffer.from(seed.xmlInline));
  curated.set('private', { _id: 'private', slug: 'private', title: 'Private', status: 'draft', updatedAt: '2026-12-01' });
  const list = await call(host, 'listCurated');
  assert.equal(list.source, 'db');
  assert.deepEqual(list.items.map(({ id }) => id), ['live-1']);
  assert.equal((await call(host, 'getCurated', { id: 'live-1' })).xmlFileID, curated.get('live-1').xmlFileID);
  assert.equal((await call(host, 'getCurated', { id: 'private' })).code, 'LIBRARY_NOT_FOUND');
  assert.equal((await call(host, 'getCurated', { id: seed.slug })).xmlInline, seed.xmlInline);
  const live = curated.get('live-1');
  for (const patch of [{ revision: undefined }, { revision: '0'.repeat(64) }, { mapping: undefined },
    { mapping: { ...live.mapping, revision: undefined } },
    { mapping: { ...live.mapping, bindings: live.mapping.bindings.map((binding) => ({ ...binding, confirmed: false })) } },
    { reviewStatus: 'draft' }, { lowConfidenceCount: 1 }, { hasAmbiguity: true },
    { reviewItems: [{ id: 'check', kind: 'tempo-review', resolved: false }] }]) {
    curated.set('live-1', { ...live, ...patch });
    assert.equal((await call(host, 'getCurated', { id: 'live-1' })).ok, false, JSON.stringify(patch));
  }
  for (const xmlInline of ['<arbitrary-root>' + seed.xmlInline.replace(/^<\?xml[^?]+\?>/, '') + '</arbitrary-root>',
    seed.xmlInline.replaceAll('score-partwise', 'arbitrary-root'), '<score-partwise/>', '<score-partwise><part>']) {
    const rev = hash(xmlInline);
    curated.set('live-1', { ...live, xmlInline, revision: rev, mapping: { ...live.mapping, revision: rev } });
    assert.equal((await call(host, 'getCurated', { id: 'live-1' })).code, 'LIBRARY_INVALID_XML');
  }
  const { h, parseXml, serializeXml } = require('../../miniprogram/vendor/score.js');
  const source = parseXml(seed.xmlInline).documentElement;
  const scoreParts = source.children.filter((node) => node.tagName === 'part');
  const timewise = h('score-timewise', { version: '4.0' }, ...source.children.filter((node) => node.tagName !== 'part'));
  for (let i = 0; i < scoreParts[0].children.length; i++) {
    timewise.appendChild(h('measure', { number: i + 1 }, ...scoreParts.map((part) =>
      h('part', { id: part.getAttribute('id') }, ...part.children[i].children))));
  }
  const timewiseXml = serializeXml(timewise);
  const timewiseRevision = hash(timewiseXml);
  curated.set('live-1', { ...live, xmlInline: timewiseXml, revision: timewiseRevision,
    mapping: { ...live.mapping, revision: timewiseRevision } });
  assert.equal((await call(host, 'getCurated', { id: 'live-1' })).xmlInline, timewiseXml);
  const validRights = {
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    allowVectorPdfExport: true,
    choirId: null,
    contentStatus: 'active',
  };
  for (const replacement of ['', '<part id="other"/>', '<part id="S"/>']) {
    const sparseXml = timewiseXml.replace(/<part id="A">.*?<[/]part>/s, replacement);
    const rev = hash(sparseXml);
    curated.set('live-1', { ...live, xmlInline: sparseXml, revision: rev, mapping: { ...live.mapping, revision: rev } });
    const response = await call(host, 'getCurated', { id: 'live-1' });
    assert.equal(response.code, 'LIBRARY_INVALID_XML');
    assert.match(response.message, /timewise.*measure.*declared part/i);
    assert.equal((await call(host, 'syncUpsertUserScore', {
      localId: 'imp-sparse', title: 'Sparse Timewise', revision: rev, xmlInline: sparseXml, ...validRights,
    })).code, 'LIBRARY_INVALID_XML');
  }
  curated.set('live-1', live);
  const demos = require('../../cloudfunctions/score-library/lib/demo-scores.json');
  for (const builtin of BUILTIN_CURATED_SEED) {
    assert.equal(builtin.revision, hash(builtin.xmlInline || demos[builtin.demoSongId]));
    assert.equal(builtin.mapping.revision, builtin.revision);
    assert.equal(builtin.reviewStatus, 'confirmed');
    assert.equal(builtin.lowConfidenceCount, 0);
    assert.equal((await call(host, 'getCurated', { slug: builtin.slug })).ok, true);
  }
  console.log('curated: live, missing and empty collection fallback, published-only lookup, 5 parts × 8 measures');

  const payload = {
    localId: 'imp-test',
    title: 'Local score',
    revision,
    xmlInline: download.xmlInline,
    reviewStatus: 'draft',
    ...validRights,
  };
  assert.deepEqual(await call(host, 'listUserScores', { openid: 'bob' }), { ok: true, items: [], collectionMissing: true });
  host.user('');
  assert.equal((await call(host, 'listUserScores', { openid: 'alice' })).code, 'LIBRARY_AUTH_REQUIRED');
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, openid: 'alice' })).code, 'LIBRARY_AUTH_REQUIRED');
  assert.equal((await call(host, 'deleteUserScore', { localId: payload.localId, openid: 'alice' })).code, 'LIBRARY_AUTH_REQUIRED');
  host.user('alice');
  host.denyCreate(true);
  assert.equal((await call(host, 'syncUpsertUserScore', payload)).code, 'LIBRARY_COLLECTION_MISSING');
  host.denyCreate(false);
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, openid: 'bob', _openid: 'bob' })).code, 'LIBRARY_INVALID_SCORE');
  // WeChat CloudBase runtime injects userInfo & tcbContext on live wx.cloud.callFunction calls
  const tcbMeta = { userInfo: { appId: 'wx-test-app', openId: 'alice' }, tcbContext: { callId: 'c-1' } };
  assert.equal((await call(host, 'reserveUpload', { localId: payload.localId, revision, ...tcbMeta })).ok, true);
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, ...tcbMeta })).ok, true);
  assert.equal((await call(host, 'deleteUserScore', { localId: payload.localId, ...tcbMeta })).ok, true);
  // Production-length CloudBase XML fileIDs (>192 chars) must not false-positive as base64 audio
  const { assertNoAudioPayload: checkNoAudio } = require('../../cloudfunctions/score-library/lib/library-payload.js');
  const longRealFileID = 'cloud://dolce-d0g4g643258589ae3.646f-dolce-d0g4g643258589ae3-1529064662/user-scores/ohprtxcFeFqE4S7-6TTvL-Yidsd4/rehearsal-jinzhao/' + 'a'.repeat(64) + '-' + 'b'.repeat(32) + '.xml';
  checkNoAudio({ xmlFileID: longRealFileID });
  assert.throws(() => checkNoAudio({ xmlFileID: 'cloud://b/user-scores/' + 'A'.repeat(200) + '.xml' }), { code: 'LIBRARY_AUDIO_FORBIDDEN' });

  // Contract A Exit 2 strict enforcement on syncUpsertUserScore
  const { licenseSource: _ls, visibility: _vis, allowForwardAndBackup: _afb, allowVectorPdfExport: _avp, contentStatus: _cs, ...noRightsPayload } = payload;
  assert.equal((await call(host, 'syncUpsertUserScore', noRightsPayload)).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  for (const badRights of [
    
    { allowForwardAndBackup: false },
    { licenseSource: 'choir_authorized', visibility: 'choir_only' },
    { licenseSource: 'private_rehearsal' },
    { visibility: 'choir_only' },
    { visibility: 'share_readonly' },
    { contentStatus: 'revoked' },
    { contentStatus: 'takedown' },
    { choirId: 'choir-1' },
  ]) {
    assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, ...badRights })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  }
  // Spoofing ownerOpenId must never bind another user
  const savedAlice = await call(host, 'syncUpsertUserScore', { ...payload, ownerOpenId: 'bob' });
  assert.equal(savedAlice.ok, true);
  assert.equal(savedAlice.ownerOpenId, 'alice');
  assert.equal([...host.tables.get('user_scores').values()][0].ownerOpenId, 'alice');

  await Promise.all(['Rename in tab 1', 'Rename in tab 2'].map((title) => call(host, 'syncUpsertUserScore', { ...payload, title })));
  assert.equal(host.tables.get('user_scores').size, 1);
  assert.equal((await call(host, 'getUserScore', { localId: payload.localId })).reviewStatus, 'draft');
  assert.equal((await call(host, 'listUserScores', { openid: 'bob' })).items.length, 1);

  host.user('bob');
  assert.deepEqual((await call(host, 'listUserScores', { openid: 'alice' })).items, []);
  assert.equal((await call(host, 'getUserScore', { openid: 'alice', localId: payload.localId })).code, 'LIBRARY_NOT_FOUND');
  assert.equal((await call(host, 'deleteUserScore', { openid: 'alice', localId: payload.localId })).deleted, 0);
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, title: 'Bob’s score' })).ok, true);
  host.user('alice');
  assert.notEqual((await call(host, 'getUserScore', { localId: payload.localId })).title, 'Bob’s score');
  const tooLarge = '谱'.repeat(200000);
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, xmlInline: tooLarge })).code, 'LIBRARY_SCORE_TOO_LARGE');
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, xmlInline: payload.xmlInline + '\n' })).code, 'LIBRARY_INVALID_SCORE');
  console.log('personal: missing collection recovery, concurrent upsert, UTF-8 size cap and OPENID isolation');

  for (const key of ['audio', 'pcm', 'recording', 'voiceBuffer', 'audioBuffer', 'mic', 'samples', 'wav', 'mp3', 'm4a', 'ogg', 'aac', 'rawPCM', 'micRecording']) {
    const embedded = { ...payload, reviewItems: [{ detail: { [key]: '' } }] };
    assert.equal((await call(host, 'syncUpsertUserScore', embedded)).code, 'LIBRARY_AUDIO_FORBIDDEN', key);
    assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, [key]: null })).code, 'LIBRARY_AUDIO_FORBIDDEN', key);
  }
  const cycle = { title: 'Local score' };
  cycle.self = cycle;
  assert.doesNotThrow(() => assertNoAudioPayload(cycle));
  assert.throws(() => assertNoAudioPayload({ markers: ['data:audio/mpeg;base64,X'] }), { code: 'LIBRARY_AUDIO_FORBIDDEN' });
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, xmlInline: undefined,
    xmlFileID: 'user-scores/bob/score.musicxml' })).code, 'LIBRARY_STORAGE_FORBIDDEN');
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, xmlInline: undefined,
    xmlFileID: 'cloud://other-environment/user-scores/alice/score.musicxml' })).code, 'LIBRARY_STORAGE_FORBIDDEN');
  const review = { id: 'review', kind: 'tempo-review', resolved: false, beat: 0.5 };
  const mapping = mappingToWire(seed.mapping);
  for (const extra of [{ extra: true }, { mapping: { ...mapping, extra: true } },
    { mapping: { ...mapping, bindings: [{ ...mapping.bindings[0], extra: true }] } },
    { reviewItems: [{ ...review, extra: true }] }, { reviewItems: [{ ...review, kind: 'bogus' }] },
    { reviewItems: [{ ...review, page: 0.5 }] }, { reviewItems: [{ ...review, resolved: 'false' }] },
    { reviewItems: [{ ...review, message: '句 '.repeat(151) }] },
    { mapping: { ...mapping, bindings: [{ ...mapping.bindings[0], resolvedChoices: [
      { measure: 0, entry: 0, noteIndex: 0, signature: 'sig', extra: false }] }] } }]) {
    assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, ...extra })).code, 'LIBRARY_INVALID_SCORE');
  }
  for (const message of ['data:application/octet-stream;base64,QQ==', 'data:audio/wav,1', 'A'.repeat(192),
    ...['mp3', 'wav', 'pcm', 'm4a', 'silk', 'ogg', 'aac', 'flac', 'webm'].map((ext) => 'path.' + ext + ', tail'),
    Buffer.from([1]), new Uint8Array([0]), ['marker', 1], [1, 2]]) {
    assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, reviewItems: [{ ...review, message }] })).code,
      'LIBRARY_AUDIO_FORBIDDEN');
  }

  // Wave 2 reviewItems compatibility (severity, dismissed, noteId, noteIds, markIds)
  const wave2Wire = reviewItemToWire({
    id: 'bar:0:1:0',
    kind: 'bar-duration',
    partId: 'S',
    measure: 1,
    resolved: false,
    severity: 'soft',
    dismissed: true,
    noteId: 'n1',
    noteIds: ['n1', 'n2'],
    markIds: ['m1'],
  }, 0);
  assert.deepEqual(wave2Wire, {
    id: 'bar:0:1:0',
    kind: 'bar-duration',
    resolved: false,
    partId: 'S',
    measure: 1,
    measureIndex: 0,
    severity: 'soft',
    dismissed: true,
  });
  assert.ok(validateRightsMetadata({
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    allowVectorPdfExport: false,
    choirId: null,
    ownerOpenId: null,
    contentStatus: 'active',
  }));
  assert.throws(() => assertRightsForBackup({ ...validRights, allowForwardAndBackup: false }), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });

  const largeXml = payload.xmlInline + ' '.repeat(460 * 1024);
  const largeRevision = hash(largeXml);
  const { xmlInline, ...metadata } = payload;
  async function stage(bytes, rev = largeRevision) {
    const { uploadPath } = await call(host, 'reserveUpload', { localId: payload.localId, revision: rev });
    assert.match(uploadPath, new RegExp('^user-scores/alice/imp-test/' + rev + '-[a-f0-9]{32}\.xml$'));
    const { fileID } = await host.cloud.uploadFile({ cloudPath: uploadPath, fileContent: bytes });
    return { ...metadata, revision: rev, xmlFileID: fileID };
  }
  const malformed = '<arbitrary-root/>';
  for (const [bytes, reserved, code] of [
    [Buffer.from([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]), largeRevision, 'LIBRARY_AUDIO_FORBIDDEN'],
    [Buffer.alloc(2 * 1024 * 1024 + 1, 'x'), largeRevision, 'LIBRARY_SCORE_TOO_LARGE'],
    [malformed, hash(malformed), 'LIBRARY_INVALID_XML'],
    [xmlInline, largeRevision, 'LIBRARY_INVALID_XML'],
    [xmlInline.replace('</work-title>', '&#100;ata:application/octet-stream,AA</work-title>'), largeRevision, 'LIBRARY_AUDIO_FORBIDDEN'],
  ]) {
    const request = await stage(bytes, reserved);
    assert.equal((await call(host, 'syncUpsertUserScore', request)).code, code);
    assert.equal(host.files.has(request.xmlFileID), false);
    assert.equal((await call(host, 'getUserScore', { localId: payload.localId })).revision, revision);
  }
  const unknown = await stage(largeXml);
  assert.equal((await call(host, 'syncUpsertUserScore', { ...unknown, extra: true })).code, 'LIBRARY_INVALID_SCORE');
  assert.equal(host.files.has(unknown.xmlFileID), false);
  const originalDelete = host.cloud.deleteFile;
  for (const [bytes, expectedCode] of [[largeXml, undefined], [malformed, 'LIBRARY_INVALID_XML']]) {
    const staged = await stage(bytes, hash(bytes));
    host.cloud.deleteFile = async ({ fileList }) => ({ fileList: fileList.map((fileID) => ({ fileID, status: -1 })) });
    assert.equal((await call(host, 'syncUpsertUserScore', staged)).code, 'LIBRARY_UNAVAILABLE');
    assert.equal(host.files.has(staged.xmlFileID), true);
    const token = staged.xmlFileID.slice(-36, -4);
    assert.equal(host.tables.get('user_score_uploads').has(token), true);
    host.cloud.deleteFile = originalDelete;
    const retried = await call(host, 'syncUpsertUserScore', staged);
    assert.equal(retried.code, expectedCode);
    assert.equal(retried.ok, !expectedCode);
    assert.equal(host.files.has(staged.xmlFileID), false);
    assert.equal(host.tables.get('user_score_uploads').has(token), false);
  }
  assert.equal((await call(host, 'syncUpsertUserScore', payload)).ok, true);
  const concurrent = [await stage(largeXml), await stage(largeXml)];
  const saved = await Promise.all(concurrent.map((request) => call(host, 'syncUpsertUserScore', request)));
  assert.ok(saved.every(({ ok }) => ok));
  assert.ok(concurrent.every(({ xmlFileID }) => !host.files.has(xmlFileID)));
  const verifiedPath = 'cloud://dolce-d0g4g643258589ae3.bucket/user-scores-verified/alice/imp-test/' + largeRevision + '.xml';
  assert.deepEqual([...host.files.keys()].filter((id) => id.includes('/user-scores-verified/')), [verifiedPath]);

  const compressedLimit = 650 * 1024;
  const padding = Array.from({ length: 22000 }, (_, i) => hash(String(i))).join('\n');
  const oversizeXml = xmlInline + '<!--' + padding + '-->';
  const oversizeRevision = hash(oversizeXml);
  assert.ok(Buffer.byteLength(oversizeXml) <= 2 * 1024 * 1024);
  assert.ok(deflateSync(oversizeXml).length > compressedLimit);
  const oversize = await stage(oversizeXml, oversizeRevision);
  assert.equal((await call(host, 'syncUpsertUserScore', oversize)).code, 'LIBRARY_SCORE_TOO_LARGE');
  assert.equal(host.files.has(oversize.xmlFileID), false);
  const restored = await call(host, 'getUserScore', { localId: payload.localId });
  assert.equal(restored.revision, largeRevision);
  assert.ok(Buffer.from(restored.xmlZlibBase64, 'base64').length <= compressedLimit);
  const backupTable = host.tables.get('user_scores');
  const current = [...backupTable.values()].find((row) => row._openid === 'alice');
  host.files.set(verifiedPath, Buffer.from(oversizeXml));
  backupTable.set(current._id, { ...current, revision: oversizeRevision });
  curated.set('live-1', { ...live, xmlInline: oversizeXml, revision: oversizeRevision,
    mapping: { ...live.mapping, revision: oversizeRevision } });
  assert.equal((await call(host, 'getUserScore', { localId: payload.localId })).code, 'LIBRARY_SCORE_TOO_LARGE');
  assert.equal((await call(host, 'getCurated', { id: 'live-1' })).code, 'LIBRARY_SCORE_TOO_LARGE');
  curated.set('live-1', live);
  host.files.set(verifiedPath, Buffer.from(largeXml));
  backupTable.set(current._id, current);
  console.log('Round 2: staging retry, deterministic concurrent saves and compressed transport cap passed');
  const filePayload = await stage(largeXml);
  assert.equal((await call(host, 'syncUpsertUserScore', { ...filePayload, localId: 'imp-other' })).code, 'LIBRARY_STORAGE_FORBIDDEN');
  assert.equal((await call(host, 'syncUpsertUserScore', { ...filePayload, revision })).code, 'LIBRARY_STORAGE_FORBIDDEN');
  host.user('bob');
  assert.equal((await call(host, 'syncUpsertUserScore', filePayload)).code, 'LIBRARY_STORAGE_FORBIDDEN');
  host.user('alice');
  assert.equal((await call(host, 'syncUpsertUserScore', filePayload)).ok, true);
  assert.equal(host.files.has(filePayload.xmlFileID), false);
  assert.equal((await call(host, 'syncUpsertUserScore', filePayload)).code, 'LIBRARY_STORAGE_FORBIDDEN');
  const privateBackup = await call(host, 'getUserScore', { localId: payload.localId });
  assert.equal(privateBackup.xmlFileID, undefined);
  assert.equal(inflateSync(Buffer.from(privateBackup.xmlZlibBase64, 'base64')).toString(), largeXml);
  const users = host.tables.get('user_scores');
  const stored = [...users.values()].find((row) => row._openid === 'alice');
  const fileID = stored.xmlFileID;
  assert.match(fileID, /\/user-scores-verified\/alice\/imp-test\//);
  users.set('legacy-shared-ref', { ...stored, _id: 'legacy-shared-ref', localId: 'imp-shared' });
  assert.equal((await call(host, 'deleteUserScore', { localId: payload.localId, deleteFile: true })).deleted, 1);
  assert.equal(host.files.has(fileID), true);
  assert.equal((await call(host, 'syncUpsertUserScore', { ...payload, localId: 'imp-shared' })).ok, true);
  assert.equal(host.files.has(fileID), false);
  assert.equal(host.deletes.at(-1), fileID);
  host.user('bob');
  assert.equal((await call(host, 'listUserScores')).items.length, 1);

  // --- Wave 3 M1: AppID/Env Guard, msgSecCheck v2, Choir, Share, Errata, Takedown & Tier 2/3 ---
  host.setContext({ openid: 'alice', appid: 'wx_wrong_app' });
  assert.equal((await call(host, 'listUserScores')).code, 'LIBRARY_FORBIDDEN_APP');
  host.setContext({ appid: 'wx9142fc0ff112bdba', env: 'wrong-env' });
  assert.equal((await call(host, 'listUserScores')).code, 'LIBRARY_FORBIDDEN_ENV');
  host.setContext({ appid: 'wx9142fc0ff112bdba', env: 'dolce-d0g4g643258589ae3' });

  // msgSecCheck v2 fail-closed tests on createChoir
  assert.equal((await call(host, 'createChoir', { name: '不良[RISKY]合唱团' })).code, 'LIBRARY_MODERATION_REJECTED');
  assert.equal((await call(host, 'createChoir', { name: '待复核[REVIEW]合唱团' })).code, 'LIBRARY_MODERATION_REJECTED');
  const prevMod = host.moderationCalls.length;
  host.setModeration(async () => { throw new Error('openapi timeout'); });
  assert.equal((await call(host, 'createChoir', { name: '晴空合唱团' })).code, 'LIBRARY_MODERATION_UNAVAILABLE');
  host.setModeration(async () => ({ errCode: 0, result: {} }));
  assert.equal((await call(host, 'createChoir', { name: '晴空合唱团' })).code, 'LIBRARY_MODERATION_UNAVAILABLE');
  assert.equal(host.tables.has('choirs'), false);
  const noOpenapiHost = createLibraryHost({ disableOpenapi: true });
  assert.equal((await call(noOpenapiHost, 'createChoir', { name: '晴空合唱团' })).code, 'LIBRARY_MODERATION_UNAVAILABLE');

  // Restore healthy pass moderation
  host.setModeration(async ({ content }) => {
    if (String(content).includes('[RISKY]')) return { errCode: 0, result: { suggest: 'risky', label: 20001 } };
    if (String(content).includes('[REVIEW]')) return { errCode: 0, result: { suggest: 'review', label: 20002 } };
    return { errCode: 0, result: { suggest: 'pass', label: 100 } };
  });

  const createdChoir = await call(host, 'createChoir', { name: '周末排练团', description: '周日排练曲单', partRole: 'S' });
  assert.equal(createdChoir.ok, true);
  assert.ok(host.moderationCalls.length > prevMod);
  assert.equal(host.moderationCalls[host.moderationCalls.length - 1].version, 2);
  const choirId = createdChoir.choir.choirId;
  const firstInvite = createdChoir.choir.inviteCode;

  // Member join, non-social listing & invite rotation
  host.user('bob');
  assert.equal((await call(host, 'joinChoir', { inviteCode: firstInvite, alias: '男低[RISKY]' })).code, 'LIBRARY_MODERATION_REJECTED');
  const joinedBob = await call(host, 'joinChoir', { inviteCode: firstInvite.toLowerCase(), alias: 'Bob', partRole: 'B' });
  assert.equal(joinedBob.ok, true);
  assert.equal(joinedBob.choir.choirId, choirId);
  assert.equal('leaderOpenId' in joinedBob.choir, false);
  const bobChoirs = await call(host, 'listMyChoirs');
  assert.equal(bobChoirs.items.length, 1);
  assert.equal('inviteCode' in bobChoirs.items[0], false);

  host.user('alice');
  const rotated = await call(host, 'rotateInviteCode', { choirId });
  assert.equal(rotated.ok, true);
  assert.notEqual(rotated.inviteCode, firstInvite);
  host.user('carol');
  assert.equal((await call(host, 'joinChoir', { inviteCode: firstInvite })).code, 'LIBRARY_NOT_FOUND');
  assert.equal((await call(host, 'joinChoir', { inviteCode: rotated.inviteCode, partRole: 'A' })).ok, true);

  // Choir score publish: XML lyric moderation, audio/XXE blocking, Contract A enforcement, optimistic concurrency
  const confirmedPayload = {
    title: '欢乐颂团排练版',
    source: 'musicxml',
    revision,
    xmlInline: download.xmlInline,
    mapping,
    pianoPartIds: ['Pno'],
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    reviewItems: [],
    allowVectorPdfExport: true,
  };
  // Non-leader cannot publish
  assert.equal((await call(host, 'publishChoirScore', { choirId, ...confirmedPayload })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  host.user('alice');
  // Risky lyrics inside XML must be rejected by msgSecCheck v2 even if title is clean
  const riskyLyricXml = download.xmlInline.replace('</measure>', '<direction><direction-type><words>bad [RISKY] lyric</words></direction-type></direction></measure>');
  const riskyRev = hash(riskyLyricXml);
  assert.equal((await call(host, 'publishChoirScore', {
    choirId,
    ...confirmedPayload,
    xmlInline: riskyLyricXml,
    revision: riskyRev,
    mapping: { ...mapping, revision: riskyRev },
  })).code, 'LIBRARY_MODERATION_REJECTED');
  // XXE blocked
  const xxeXml = '<?xml version="1.0"?><!DOCTYPE score-partwise [<!ENTITY a "x">]>' + download.xmlInline.replace(/^<\?xml[^?]+\?>/, '');
  const xxeRev = hash(xxeXml);
  assert.equal((await call(host, 'publishChoirScore', {
    choirId, ...confirmedPayload, xmlInline: xxeXml, revision: xxeRev, mapping: { ...mapping, revision: xxeRev },
  })).code, 'LIBRARY_INVALID_XML');

  const published = await call(host, 'publishChoirScore', { choirId, ...confirmedPayload });
  assert.equal(published.ok, true);
  assert.equal(published.version, 1);
  assert.equal(published.licenseSource, 'choir_authorized');
  assert.equal(published.visibility, 'choir_only');
  assert.equal(published.allowForwardAndBackup, false);
  assert.equal(published.allowVectorPdfExport, true);
  const scoreId = published.scoreId;

  // Optimistic concurrency update & conflict
  const v2Xml = download.xmlInline.replace('Ode to Joy', 'Ode to Joy v2');
  const v2Rev = hash(v2Xml);
  const updatedScore = await call(host, 'updateChoirScore', {
    choirId,
    scoreId,
    expectedVersion: 1,
    ...confirmedPayload,
    title: '欢乐颂 v2',
    xmlInline: v2Xml,
    revision: v2Rev,
    mapping: { ...mapping, revision: v2Rev },
  });
  assert.equal(updatedScore.ok, true);
  assert.equal(updatedScore.version, 2);
  // Stale expectedVersion or expectedRevision must fail with LIBRARY_VERSION_CONFLICT
  assert.equal((await call(host, 'updateChoirScore', {
    choirId,
    scoreId,
    expectedVersion: 1,
    ...confirmedPayload,
    title: 'Stale edit',
    xmlInline: v2Xml,
    revision: v2Rev,
    mapping: { ...mapping, revision: v2Rev },
  })).code, 'LIBRARY_VERSION_CONFLICT');
  assert.equal((await call(host, 'updateChoirScore', {
    choirId,
    scoreId,
    expectedRevision: revision,
    ...confirmedPayload,
    title: 'Stale revision',
    xmlInline: v2Xml,
    revision: v2Rev,
    mapping: { ...mapping, revision: v2Rev },
  })).code, 'LIBRARY_VERSION_CONFLICT');

  // Member read, live Exit 3 check, and member revocation
  host.user('bob');
  assert.equal((await call(host, 'listChoirScores', { choirId })).items.length, 1);
  const fetchedChoirScore = await call(host, 'getChoirScore', { choirId, scoreId });
  assert.equal(fetchedChoirScore.ok, true);
  assert.equal(fetchedChoirScore.xmlInline, v2Xml);
  assert.equal((await call(host, 'verifyExportRights', { origin: 'choir_authorized', choirId, scoreId, revision: v2Rev })).allowed, true);
  assert.equal((await call(host, 'verifyExportRights', { origin: 'choir_authorized', choirId, scoreId, revision })).code, 'LIBRARY_VERSION_CONFLICT');

  // Non-member dave blocked
  host.user('dave');
  assert.equal((await call(host, 'getChoirScore', { choirId, scoreId })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Leader revokes bob -> immediate block on read, export, and re-join
  host.user('alice');
  const members = await call(host, 'listChoirMembers', { choirId });
  assert.equal(members.items.length, 3);
  const bobEntry = members.items.find((m) => m.alias === 'Bob');
  assert.equal((await call(host, 'revokeChoirMember', { choirId, memberId: bobEntry.memberId })).status, 'revoked');
  host.user('bob');
  assert.equal((await call(host, 'getChoirScore', { choirId, scoreId })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await call(host, 'verifyExportRights', { origin: 'choir_authorized', choirId, scoreId })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await call(host, 'joinChoir', { inviteCode: rotated.inviteCode })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Errata Inbox: carol submits, alice lists & resolves (both moderated by msgSecCheck v2)
  host.user('carol');
  assert.equal((await call(host, 'submitErrata', {
    choirId, scoreId, measureNumber: '3', partRole: 'A', issueKind: 'wrong-pitch', note: '[RISKY]',
  })).code, 'LIBRARY_MODERATION_REJECTED');
  const errata = await call(host, 'submitErrata', {
    choirId, scoreId, measureNumber: '3', occurrenceIndex: 1, partRole: 'A', issueKind: 'wrong-pitch', note: '第3小节女低音偏高半音',
  });
  assert.equal(errata.ok, true);
  host.user('alice');
  const inbox = await call(host, 'listErrata', { choirId });
  assert.equal(inbox.items.length, 1);
  assert.equal('reporterOpenId' in inbox.items[0], false);
  assert.equal((await call(host, 'resolveErrata', {
    choirId, errataId: errata.errataId, status: 'resolved', resolutionNote: '[REVIEW]',
  })).code, 'LIBRARY_MODERATION_REJECTED');
  assert.equal((await call(host, 'resolveErrata', {
    choirId, errataId: errata.errataId, status: 'resolved', resolutionNote: '已修正为还原F',
  })).status, 'resolved');

  // Share tokens (Tier 1) & Share snapshots (Tier 2 single-claim) + Revocation + Tier 3 rejection
  assert.equal((await call(host, 'createShareToken', {
    ...confirmedPayload, licenseSource: 'private_rehearsal', visibility: 'private_local', allowForwardAndBackup: true,
  })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'createShareToken', {
    ...confirmedPayload, licenseSource: 'choir_authorized', visibility: 'choir_only', allowForwardAndBackup: true,
  })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'createShareToken', {
    ...confirmedPayload, licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: false,
  })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'createShareToken', {
    ...confirmedPayload, reviewStatus: 'draft', licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: true,
  })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'createShareToken', {
    ...confirmedPayload, title: 'Bad [RISKY]', licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: true,
  })).code, 'LIBRARY_MODERATION_REJECTED');

  const createdShare = await call(host, 'createShareToken', {
    ...confirmedPayload,
    mode: 'token',
    note: '周末练唱用',
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    allowVectorPdfExport: true,
  });
  assert.equal(createdShare.ok, true);
  host.user('bob');
  const claimed = await call(host, 'claimShareToken', { shareToken: createdShare.shareToken });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.licenseSource, 'share_readonly');
  assert.equal(claimed.visibility, 'share_readonly');
  assert.equal(claimed.allowForwardAndBackup, false);
  assert.equal((await call(host, 'verifyExportRights', { origin: 'share_readonly', shareToken: createdShare.shareToken })).allowed, true);
  host.user('alice');
  assert.equal((await call(host, 'revokeShareToken', { shareToken: createdShare.shareToken })).contentStatus, 'revoked');
  host.user('bob');
  assert.equal((await call(host, 'claimShareToken', { shareToken: createdShare.shareToken })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await call(host, 'verifyExportRights', { origin: 'share_readonly', shareToken: createdShare.shareToken })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Tier 2 single-claim snapshot
  const tier2Host = createLibraryHost({ tables: host.tables, files: host.files, tierMode: 'tier2', openid: 'alice' });
  assert.equal((await call(tier2Host, 'createChoir', { name: 'Disabled in Tier 2' })).code, 'LIBRARY_TIER_DISABLED');
  assert.equal((await call(tier2Host, 'createShareToken', {
    ...confirmedPayload, mode: 'token', licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: true,
  })).code, 'LIBRARY_TIER_DISABLED');
  const snap = await call(tier2Host, 'createShareToken', {
    ...confirmedPayload, mode: 'snapshot', licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: true,
  });
  assert.equal(snap.ok, true);
  assert.equal(snap.mode, 'snapshot');
  tier2Host.user('bob');
  const snapClaim = await call(tier2Host, 'claimShareToken', { shareToken: snap.shareToken });
  assert.equal(snapClaim.ok, true);
  assert.equal((await call(tier2Host, 'verifyExportRights', { origin: 'share_readonly', shareToken: snap.shareToken })).allowed, true);
  tier2Host.user('carol');
  assert.equal((await call(tier2Host, 'claimShareToken', { shareToken: snap.shareToken })).code, 'LIBRARY_SHARE_CLAIMED');
  assert.equal((await call(tier2Host, 'verifyExportRights', { origin: 'share_readonly', shareToken: snap.shareToken })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Tier 3 single-user end-state rejects all legacy & new tokens and choir endpoints
  const tier1TokenForTier3Test = await call(host, 'createShareToken', {
    ...confirmedPayload, mode: 'token', licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: true,
  });
  assert.equal(tier1TokenForTier3Test.ok, true);
  const tier3Host = createLibraryHost({ tables: host.tables, files: host.files, tierMode: 'tier3', openid: 'bob' });
  assert.equal((await call(tier3Host, 'createChoir', { name: 'Blocked' })).code, 'LIBRARY_TIER_DISABLED');
  assert.equal((await call(tier3Host, 'claimShareToken', { shareToken: tier1TokenForTier3Test.shareToken })).code, 'LIBRARY_TIER_DISABLED');
  assert.equal((await call(tier3Host, 'createShareToken', {
    ...confirmedPayload, licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: true,
  })).code, 'LIBRARY_TIER_DISABLED');
  assert.equal((await call(tier3Host, 'verifyExportRights', { origin: 'share_readonly', shareToken: tier1TokenForTier3Test.shareToken })).code, 'LIBRARY_TIER_DISABLED');
  // Personal backup still works in Tier 3
  assert.equal((await call(tier3Host, 'listUserScores')).ok, true);

  // Abuse Reporting (MUST NOT block on msgSecCheck) & Auto-Quarantine Takedown
  host.user('bob');
  const modCallsBeforeAbuse = host.moderationCalls.length;
  const rpt1 = await call(host, 'reportAbuse', {
    targetType: 'choir_score', targetId: scoreId, choirId, reasonCode: 'copyright', detail: 'Quoting offending [RISKY] [REVIEW] text',
  });
  assert.equal(rpt1.ok, true);
  assert.equal(rpt1.targetStatus, 'active');
  assert.equal(host.moderationCalls.length, modCallsBeforeAbuse);
  host.user('carol');
  assert.equal((await call(host, 'reportAbuse', { targetType: 'choir_score', targetId: scoreId, choirId, reasonCode: 'copyright' })).targetStatus, 'active');
  host.user('dave');
  const rpt3 = await call(host, 'reportAbuse', { targetType: 'choir_score', targetId: scoreId, choirId, reasonCode: 'copyright' });
  assert.equal(rpt3.targetStatus, 'takedown');

  // Auto-quarantine immediately blocks subsequent reads and exports
  host.user('carol');
  assert.equal((await call(host, 'getChoirScore', { choirId, scoreId })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await call(host, 'verifyExportRights', { origin: 'choir_authorized', choirId, scoreId })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Exit 3 rejects draft user_score, allows confirmed user_score, and manual takedown blocks all access
  host.user('bob');
  assert.equal((await call(host, 'verifyExportRights', { origin: 'user_scores', localId: payload.localId })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  const bobConfirmed = {
    ...payload,
    localId: 'imp-bob-confirmed',
    mapping,
    pianoPartIds: ['Pno'],
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    reviewItems: [],
  };
  assert.equal((await call(host, 'syncUpsertUserScore', bobConfirmed)).ok, true);
  assert.equal((await call(host, 'verifyExportRights', { origin: 'user_scores', localId: bobConfirmed.localId })).allowed, true);
  assert.equal((await call(host, 'takedownContent', { targetType: 'user_score', targetId: bobConfirmed.localId })).contentStatus, 'takedown');
  assert.equal((await call(host, 'getUserScore', { localId: bobConfirmed.localId })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await call(host, 'syncUpsertUserScore', bobConfirmed)).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await call(host, 'deleteUserScore', { localId: bobConfirmed.localId })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await call(host, 'verifyExportRights', { origin: 'user_scores', localId: bobConfirmed.localId })).code, 'LIBRARY_RIGHTS_REVOKED');

  // --- Wave 3 Gate 2 Red-Team & Security Audit Regressions ---
  // (a) updateChoirScore inline <-> >450 KiB file-backed transitions, superseded blob cleanup & memberCount sync
  host.user('alice');
  const transitionChoir = await call(host, 'createChoir', { name: '大小切换团' });
  assert.equal(transitionChoir.ok, true);
  const tcId = transitionChoir.choir.choirId;
  host.user('bob');
  assert.equal((await call(host, 'joinChoir', { inviteCode: transitionChoir.choir.inviteCode })).ok, true);
  host.user('carol');
  assert.equal((await call(host, 'joinChoir', { inviteCode: transitionChoir.choir.inviteCode })).ok, true);
  host.user('alice');
  assert.equal((await call(host, 'listMyChoirs')).items.find((c) => c.choirId === tcId).memberCount, 3);
  host.user('carol');
  const leftRes = await call(host, 'leaveChoir', { choirId: tcId });
  assert.equal(leftRes.memberCount, 2);
  host.user('alice');
  assert.equal((await call(host, 'listMyChoirs')).items.find((c) => c.choirId === tcId).memberCount, 2);

  const pubV1 = await call(host, 'publishChoirScore', { choirId: tcId, ...confirmedPayload });
  assert.equal(pubV1.ok, true);
  const tcScoreId = pubV1.scoreId;

  async function stageChoirXml(xmlBytes, rev) {
    const { uploadPath } = await call(host, 'reserveUpload', { localId: tcScoreId, revision: rev });
    const { fileID } = await host.cloud.uploadFile({ cloudPath: uploadPath, fileContent: xmlBytes });
    return fileID;
  }
  const largeChoirXml2 = download.xmlInline + ' '.repeat(460 * 1024);
  const largeChoirRev2 = hash(largeChoirXml2);
  const stagedFile2 = await stageChoirXml(largeChoirXml2, largeChoirRev2);
  const { xmlInline: _dropInline2, ...confirmedNoXml } = confirmedPayload;
  const upV2 = await call(host, 'updateChoirScore', {
    choirId: tcId,
    scoreId: tcScoreId,
    expectedVersion: 1,
    ...confirmedNoXml,
    xmlFileID: stagedFile2,
    revision: largeChoirRev2,
    mapping: { ...mapping, revision: largeChoirRev2 },
  });
  assert.equal(upV2.ok, true);
  assert.equal(upV2.version, 2);
  const rowV2 = [...host.tables.get('choir_scores').values()].find((r) => r.choirId === tcId && r.scoreId === tcScoreId);
  assert.equal(rowV2.xmlInline, null);
  assert.match(rowV2.xmlFileID, new RegExp('/choir-scores/' + tcId + '/' + tcScoreId + '/'));
  const blobV2 = rowV2.xmlFileID;
  host.user('bob');
  const gotV2 = await call(host, 'getChoirScore', { choirId: tcId, scoreId: tcScoreId });
  assert.equal(gotV2.ok, true);
  assert.equal(inflateSync(Buffer.from(gotV2.xmlZlibBase64, 'base64')).toString(), largeChoirXml2);

  host.user('alice');
  const largeChoirXml3 = download.xmlInline + ' '.repeat(462 * 1024);
  const largeChoirRev3 = hash(largeChoirXml3);
  const stagedFile3 = await stageChoirXml(largeChoirXml3, largeChoirRev3);
  const upV3 = await call(host, 'updateChoirScore', {
    choirId: tcId,
    scoreId: tcScoreId,
    expectedVersion: 2,
    ...confirmedNoXml,
    xmlFileID: stagedFile3,
    revision: largeChoirRev3,
    mapping: { ...mapping, revision: largeChoirRev3 },
  });
  assert.equal(upV3.ok, true);
  assert.equal(host.files.has(blobV2), false);
  const blobV3 = [...host.tables.get('choir_scores').values()].find((r) => r.choirId === tcId && r.scoreId === tcScoreId).xmlFileID;
  assert.equal(host.files.has(blobV3), true);

  // Switch back from >450 KiB file-backed to inline <=450 KiB
  const upV4 = await call(host, 'updateChoirScore', {
    choirId: tcId,
    scoreId: tcScoreId,
    expectedVersion: 3,
    ...confirmedPayload,
  });
  assert.equal(upV4.ok, true);
  assert.equal(upV4.version, 4);
  assert.equal(host.files.has(blobV3), false);
  const rowV4 = [...host.tables.get('choir_scores').values()].find((r) => r.choirId === tcId && r.scoreId === tcScoreId);
  assert.equal(rowV4.xmlFileID, null);
  assert.equal(rowV4.xmlInline, download.xmlInline);
  host.user('bob');
  const gotV4 = await call(host, 'getChoirScore', { choirId: tcId, scoreId: tcScoreId });
  assert.equal(gotV4.xmlInline, download.xmlInline);

  // (b) reportAbuse on user_score is strictly scoped by targetOwnerOpenId and never collides across users
  host.user('alice');
  assert.equal((await call(host, 'syncUpsertUserScore', { ...bobConfirmed, localId: 'imp-collide' })).ok, true);
  host.user('bob');
  assert.equal((await call(host, 'syncUpsertUserScore', { ...bobConfirmed, localId: 'imp-collide' })).ok, true);
  for (const r of ['bob', 'carol', 'dave']) {
    host.user(r);
    const blindRpt = await call(host, 'reportAbuse', {
      targetType: 'user_score', targetId: 'imp-collide', reasonCode: 'copyright',
    });
    assert.equal(blindRpt.targetStatus, 'active');
  }
  host.user('alice');
  assert.equal((await call(host, 'getUserScore', { localId: 'imp-collide' })).ok, true);
  for (const r of ['bob', 'carol', 'dave']) {
    host.user(r);
    await call(host, 'reportAbuse', {
      targetType: 'user_score', targetId: 'imp-collide', targetOwnerOpenId: 'alice', reasonCode: 'copyright',
    });
  }
  host.user('alice');
  assert.equal((await call(host, 'getUserScore', { localId: 'imp-collide' })).code, 'LIBRARY_RIGHTS_REVOKED');
  host.user('bob');
  assert.equal((await call(host, 'getUserScore', { localId: 'imp-collide' })).ok, true);

  // (c) reviewItems[].message moderation, source enum validation & errata measureNumber validation
  host.user('alice');
  assert.equal((await call(host, 'publishChoirScore', {
    choirId: tcId,
    ...confirmedPayload,
    reviewItems: [{ id: 'ri-1', kind: 'tempo-review', resolved: true, message: 'hidden [RISKY] note' }],
  })).code, 'LIBRARY_MODERATION_REJECTED');
  assert.equal((await call(host, 'publishChoirScore', {
    choirId: tcId,
    ...confirmedPayload,
    source: 'arbitrary-untrusted-source',
  })).code, 'LIBRARY_INVALID_SCORE');
  assert.equal((await call(host, 'createShareToken', {
    ...confirmedPayload,
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    reviewItems: [{ id: 'ri-2', kind: 'tempo-review', resolved: true, message: 'bad [REVIEW] msg' }],
  })).code, 'LIBRARY_MODERATION_REJECTED');
  assert.equal((await call(host, 'createShareToken', {
    ...confirmedPayload,
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    source: 'bogus-source',
  })).code, 'LIBRARY_INVALID_SCORE');
  assert.equal((await call(host, 'submitErrata', {
    choirId: tcId, scoreId: tcScoreId, measureNumber: '第3小节 [RISKY]', issueKind: 'wrong-pitch',
  })).code, 'LIBRARY_INVALID_SCORE');

  // (d) verifyExportRights private_local & curated_scores tightening
  assert.equal((await call(host, 'verifyExportRights', {
    origin: 'private_local',
    rights: {
      licenseSource: 'choir_authorized', visibility: 'choir_only',
      allowForwardAndBackup: false, allowVectorPdfExport: true, choirId: null, ownerOpenId: null, contentStatus: 'active',
    },
  })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'verifyExportRights', {
    origin: 'private_local',
    rights: {
      licenseSource: 'user_imported', visibility: 'public_curated',
      allowForwardAndBackup: true, allowVectorPdfExport: true, choirId: null, ownerOpenId: null, contentStatus: 'active',
    },
  })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'verifyExportRights', {
    origin: 'private_local',
    rights: {
      licenseSource: 'user_imported', visibility: 'private_local',
      allowForwardAndBackup: true, allowVectorPdfExport: true, choirId: null, ownerOpenId: 'bob', contentStatus: 'active',
    },
  })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  curated.set('live-1', { ...live, allowVectorPdfExport: false });
  assert.equal((await call(host, 'verifyExportRights', { origin: 'curated_scores', id: 'live-1' })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  curated.set('live-1', live);

  // Security rules verification for all Wave 3 collections & storage
  const rules = require('../../docs/wechat/cloudbase-security-rules.json');
  assert.equal(rules.database.user_scores.read, 'doc._openid == auth.openid');
  assert.equal(rules.database.user_scores.write, false);
  for (const col of ['curated_scores', 'user_score_uploads', 'omr_jobs', 'choirs', 'choir_members', 'choir_scores', 'share_tokens', 'share_snapshots', 'errata_inbox', 'abuse_reports']) {
    assert.deepEqual(rules.database[col], { read: false, write: false }, col);
  }
  assert.match(rules.storage.write, /resource\.openid == auth\.openid/);
  assert.match(rules.storage.write, /user-scores/);
  assert.doesNotMatch(rules.storage.write, /user-scores-verified/);
  assert.doesNotMatch(rules.storage.write, /choir-scores/);
  const canRead = new Function('auth', 'resource', 'return ' + rules.storage.read);
  const canWrite = new Function('auth', 'resource', 'return ' + rules.storage.write);
  const alice = { openid: 'alice' };
  assert.equal(canRead(alice, { path: 'omr-results/alice/job/result.json', openid: 'alice' }), false);
  assert.equal(canRead(alice, { path: 'omr-results/alice/job/result.json' }), false);
  assert.equal(canRead(null, { path: 'omr-results/alice/job/result.json' }), false);
  assert.equal(canRead(alice, { path: 'choir-scores/c1/s1/rev.xml', openid: 'alice' }), false);
  assert.equal(canWrite(alice, { path: 'choir-scores/c1/s1/rev.xml', openid: 'alice' }), false);
  for (const prefix of ['omr-tmp', 'user-scores']) {
    const p = prefix + '/alice/job/input';
    assert.equal(canRead(alice, { path: p }), false);
    assert.equal(canRead(alice, { path: p, openid: 'bob' }), false);
    assert.equal(canRead(alice, { path: p, openid: 'alice' }), true);
  }
  const manifest = require('../../cloudfunctions/score-library/package.json');
  const lock = require('../../cloudfunctions/score-library/package-lock.json');
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.match(lock.packages['node_modules/wx-server-sdk'].version, /^2\.6\./);
  assert.ok(Object.entries(lock.packages).every(([name, entry]) => !name || entry.integrity?.startsWith('sha512-')));
  console.log('privacy: strict schema, verified upload cleanup, owner-bound reads and reference-aware deletion passed');
  console.log('wave3: Contract A, msgSecCheck v2, choir concurrency, revocation, snapshots, tier2/3 and takedown passed');
  console.log('deployment: owner-only rules and locked wx-server-sdk dependency verified');
  console.log('score-library Node 16 verification passed');
}

module.exports = { createLibraryHost };
if (require.main === module) run().catch((error) => { console.error(error); process.exitCode = 1; });
