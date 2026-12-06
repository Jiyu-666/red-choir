'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { deflateSync, inflateSync } = require('node:zlib');
const { mappingFromWire, mappingToWire } = require('../../miniprogram/utils/library-payload.js');
const { createHandler, BUILTIN_CURATED_SEED, assertNoAudioPayload } = require('../../cloudfunctions/score-library');
require('../../cloudfunctions/omr-pdf/lib/node16-shim.js');
const { loadScoreDoc } = require('../../miniprogram/vendor/score.js');
const { projectChoir, compilePerformance } = require('../../miniprogram/vendor/performance.js');

function createLibraryHost() {
  const tables = new Map();
  const files = new Map();
  const deletes = [];
  let openid = 'alice';
  let failCreate = false;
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
    getWXContext: () => ({ OPENID: openid }),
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
  const handler = createHandler({ cloud });
  return {
    handler, cloud, files, deletes, tables, db,
    user: (value) => { openid = value; },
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
  const host = createLibraryHost();
  assert.deepEqual(await call(host, 'ping'), { ok: true, service: 'score-library', node: process.version });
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
  assert.ok(empty.items.every((item) => !('xmlInline' in item) && !('xmlFileID' in item)));
  const download = await call(host, 'getCurated', { slug: seed.slug });
  assert.equal(download.ok, true);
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
    const revision = hash(xmlInline);
    curated.set('live-1', { ...live, xmlInline, revision, mapping: { ...live.mapping, revision } });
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
  for (const replacement of ['', '<part id="other"/>', '<part id="S"/>']) {
    const sparseXml = timewiseXml.replace(/<part id="A">.*?<[/]part>/s, replacement);
    const revision = hash(sparseXml);
    curated.set('live-1', { ...live, xmlInline: sparseXml, revision, mapping: { ...live.mapping, revision } });
    const response = await call(host, 'getCurated', { id: 'live-1' });
    assert.equal(response.code, 'LIBRARY_INVALID_XML');
    assert.match(response.message, /timewise.*measure.*declared part/i);
    assert.equal((await call(host, 'syncUpsertUserScore', {
      localId: 'imp-sparse', title: 'Sparse Timewise', revision, xmlInline: sparseXml,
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

  const payload = { localId: 'imp-test', title: 'Local score', revision, xmlInline: download.xmlInline, reviewStatus: 'draft' };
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
  assert.equal((await call(host, 'syncUpsertUserScore', payload)).ok, true);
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
  const largeXml = payload.xmlInline + ' '.repeat(460 * 1024);
  const largeRevision = hash(largeXml);
  const { xmlInline, ...metadata } = payload;
  async function stage(bytes, revision = largeRevision) {
    const { uploadPath } = await call(host, 'reserveUpload', { localId: payload.localId, revision });
    assert.match(uploadPath, new RegExp('^user-scores/alice/imp-test/' + revision + '-[a-f0-9]{32}\\.xml$'));
    const { fileID } = await host.cloud.uploadFile({ cloudPath: uploadPath, fileContent: bytes });
    return { ...metadata, revision, xmlFileID: fileID };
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
  const rules = require('../../docs/wechat/cloudbase-security-rules.json');
  assert.equal(rules.database.user_scores.read, 'doc._openid == auth.openid');
  assert.equal(rules.database.user_scores.write, false);
  assert.equal(rules.database.omr_jobs.read, false);
  assert.equal(rules.database.omr_jobs.write, false);
  assert.match(rules.storage.write, /resource\.openid == auth\.openid/);
  assert.match(rules.storage.write, /user-scores/);
  assert.doesNotMatch(rules.storage.write, /user-scores-verified/);
  const canRead = new Function('auth', 'resource', 'return ' + rules.storage.read);
  const alice = { openid: 'alice' };
  assert.equal(canRead(alice, { path: 'omr-results/alice/job/result.json', openid: 'alice' }), false);
  assert.equal(canRead(alice, { path: 'omr-results/alice/job/result.json' }), false);
  assert.equal(canRead(null, { path: 'omr-results/alice/job/result.json' }), false);
  for (const prefix of ['omr-tmp', 'user-scores']) {
    const path = prefix + '/alice/job/input';
    assert.equal(canRead(alice, { path }), false);
    assert.equal(canRead(alice, { path, openid: 'bob' }), false);
    assert.equal(canRead(alice, { path, openid: 'alice' }), true);
  }
  const manifest = require('../../cloudfunctions/score-library/package.json');
  const lock = require('../../cloudfunctions/score-library/package-lock.json');
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.match(lock.packages['node_modules/wx-server-sdk'].version, /^2\.6\./);
  assert.ok(Object.entries(lock.packages).every(([name, entry]) => !name || entry.integrity?.startsWith('sha512-')));
  console.log('privacy: strict schema, verified upload cleanup, owner-bound reads and reference-aware deletion passed');
  console.log('deployment: owner-only rules and locked wx-server-sdk dependency verified');
  console.log('score-library Node 16 verification passed');
}

module.exports = { createLibraryHost };
if (require.main === module) run().catch((error) => { console.error(error); process.exitCode = 1; });
