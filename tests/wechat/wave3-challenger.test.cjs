'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash } = require('node:crypto');

const ROOT = path.resolve(__dirname, '../..');
const MP = path.join(ROOT, 'miniprogram');

require(path.join(ROOT, 'cloudfunctions/omr-pdf/lib/node16-shim.js'));
const { createHandler } = require(path.join(ROOT, 'cloudfunctions/score-library'));
const { getDemoSongById } = require(path.join(MP, 'data/songs.js'));
const { mappingToWire } = require(path.join(MP, 'utils/library-payload.js'));
const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils/songmodel.js'));
const { putSong, confirmSongRights } = require(path.join(MP, 'utils/songstore.js'));
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');

const CLOUD_LIBRARY_PATH = path.join(MP, 'utils/cloud-library.js');

function freshRequire(modPath) {
  delete require.cache[require.resolve(modPath)];
  return require(modPath);
}

const demo = getDemoSongById('demo-satb-warmup');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function makeConfirmedScore(extraMeasureText = '') {
  const xml = extraMeasureText
    ? demo.xml.replace('</measure>', `<direction><direction-type><words>${extraMeasureText}</words></direction-type></direction></measure>`)
    : demo.xml;
  const revision = sha256(xml);
  const draft = songFromMusicXml(xml, { fallbackTitle: 'Wave 3 Test Score' });
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = draft.lanes.find((l) => l.partId === role);
    return { ...lane, role, name: role, confirmed: true };
  });
  const model = confirmMapping(draft, bindings);
  return { ...model, xml, revision, wireMapping: mappingToWire({ ...model.mapping, revision }) };
}

function createScoreLibraryHost({ tierMode = 'tier1', operatorOpenIds = ['op1'] } = {}) {
  const tables = new Map();
  const files = new Map();
  const moderationCalls = [];
  let callerOpenId = 'alice';
  let msgSecMode = 'normal';

  function table(name) {
    if (!tables.has(name)) throw Object.assign(new Error('collection does not exist'), { errCode: -502005 });
    return tables.get(name);
  }

  const db = {
    async createCollection(name) {
      if (!tables.has(name)) tables.set(name, new Map());
    },
    collection(name) {
      return {
        where(filter) {
          const matches = (row) => Object.entries(filter).every(([k, v]) => row[k] === v);
          let max = Infinity;
          let order;
          return {
            orderBy(key, dir) { assert.equal(dir, 'desc'); order = key; return this; },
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
              for (const [id, row] of table(name)) {
                if (matches(row)) { table(name).delete(id); removed++; }
              }
              return { stats: { removed } };
            },
          };
        },
        doc(id) {
          return {
            async set({ data }) { table(name).set(id, { ...data, _id: id }); },
          };
        },
      };
    },
  };

  const cloud = {
    database: () => db,
    getWXContext: () => ({
      OPENID: callerOpenId,
      APPID: 'wx9142fc0ff112bdba',
      ENV: 'dolce-d0g4g643258589ae3',
    }),
    openapi: {
      security: {
        async msgSecCheck(args) {
          moderationCalls.push(args);
          if (msgSecMode === 'error') throw Object.assign(new Error('api timeout'), { errCode: -1 });
          if (String(args.content).includes('[RISKY]')) {
            return { errCode: 0, result: { suggest: 'risky', label: 20001 } };
          }
          if (String(args.content).includes('[REVIEW]')) {
            return { errCode: 0, result: { suggest: 'review', label: 20002 } };
          }
          return { errCode: 0, result: { suggest: 'pass', label: 100 } };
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
      return { fileList: fileList.map((fileID) => ({ fileID, status: files.delete(fileID) ? 0 : -503003 })) };
    },
  };

  const handler = createHandler({ cloud, tierMode, operatorOpenIds });
  return {
    tables,
    files,
    moderationCalls,
    setOpenId(id) { callerOpenId = id; },
    setMsgSecMode(mode) { msgSecMode = mode; },
    call(action, payload = {}) {
      return handler({ action, ...payload });
    },
  };
}

// ---------------------------------------------------------------------------
// Probe 1: Cross-User & Revocation Auth Bypass
// ---------------------------------------------------------------------------
test('Probe 1: choir_authorized & share_readonly revocation, single-claim snapshots, and Tier 3 legacy token rejection', async () => {
  const host = createScoreLibraryHost({ tierMode: 'tier1' });
  const score = makeConfirmedScore();

  // Alice creates choir and publishes choir_authorized score
  host.setOpenId('alice');
  const choirRes = await host.call('createChoir', { name: 'Test Choir', alias: 'Leader', partRole: 'S' });
  assert.equal(choirRes.ok, true);
  const choir = choirRes.choir;
  const pub = await host.call('publishChoirScore', {
    choirId: choir.choirId,
    scoreId: 'cs-1',
    title: 'Choir Piece',
    source: 'musicxml',
    revision: score.revision,
    xmlInline: score.xml,
    mapping: score.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    allowVectorPdfExport: true,
  });
  assert.equal(pub.ok, true);

  // Bob & Carol join choir
  host.setOpenId('bob');
  assert.equal((await host.call('joinChoir', { inviteCode: choir.inviteCode, alias: 'Bob', partRole: 'T' })).ok, true);
  assert.equal((await host.call('getChoirScore', { choirId: choir.choirId, scoreId: 'cs-1' })).ok, true);
  assert.equal((await host.call('verifyExportRights', { origin: 'choir_authorized', choirId: choir.choirId, scoreId: 'cs-1' })).allowed, true);

  host.setOpenId('carol');
  assert.equal((await host.call('joinChoir', { inviteCode: choir.inviteCode, alias: 'Carol', partRole: 'A' })).ok, true);

  // Alice revokes Bob => Bob rejected on read & PDF export
  host.setOpenId('alice');
  assert.equal((await host.call('revokeChoirMember', { choirId: choir.choirId, memberOpenId: 'bob' })).ok, true);
  host.setOpenId('bob');
  assert.equal((await host.call('getChoirScore', { choirId: choir.choirId, scoreId: 'cs-1' })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await host.call('verifyExportRights', { origin: 'choir_authorized', choirId: choir.choirId, scoreId: 'cs-1' })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Carol leaves choir => Carol rejected on read & PDF export
  host.setOpenId('carol');
  assert.equal((await host.call('leaveChoir', { choirId: choir.choirId })).ok, true);
  assert.equal((await host.call('getChoirScore', { choirId: choir.choirId, scoreId: 'cs-1' })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await host.call('verifyExportRights', { origin: 'choir_authorized', choirId: choir.choirId, scoreId: 'cs-1' })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Share token revocation
  host.setOpenId('alice');
  const tokenRes = await host.call('createShareToken', {
    mode: 'token',
    title: 'Shared Piece',
    source: 'musicxml',
    revision: score.revision,
    xmlInline: score.xml,
    mapping: score.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    allowVectorPdfExport: true,
  });
  assert.equal(tokenRes.ok, true);
  assert.equal((await host.call('revokeShareToken', { shareToken: tokenRes.shareToken })).ok, true);
  host.setOpenId('bob');
  assert.equal((await host.call('claimShareToken', { shareToken: tokenRes.shareToken })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await host.call('verifyExportRights', { origin: 'share_readonly', shareToken: tokenRes.shareToken })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Single-claim snapshot: 1st claim succeeds for Bob, 2nd claim fails for Carol
  host.setOpenId('alice');
  const snapRes = await host.call('createShareToken', {
    mode: 'snapshot',
    title: 'Snapshot Piece',
    source: 'musicxml',
    revision: score.revision,
    xmlInline: score.xml,
    mapping: score.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    allowVectorPdfExport: true,
  });
  assert.equal(snapRes.ok, true);
  host.setOpenId('bob');
  assert.equal((await host.call('claimShareToken', { shareToken: snapRes.shareToken })).ok, true);
  assert.equal((await host.call('verifyExportRights', { origin: 'share_readonly', shareToken: snapRes.shareToken })).allowed, true);
  host.setOpenId('carol');
  assert.equal((await host.call('claimShareToken', { shareToken: snapRes.shareToken })).code, 'LIBRARY_SHARE_CLAIMED');
  assert.equal((await host.call('verifyExportRights', { origin: 'share_readonly', shareToken: snapRes.shareToken })).code, 'LIBRARY_RIGHTS_REVOKED');

  // Tier 3 rejects legacy share tokens & snapshots with LIBRARY_TIER_DISABLED
  const tier3Handler = createHandler({
    cloud: {
      database: host.tables ? () => ({
        async createCollection() {},
        collection: (n) => ({
          where: (f) => ({
            limit: () => ({
              async get() {
                const t = host.tables.get(n);
                return { data: t ? [...t.values()].filter((r) => Object.entries(f).every(([k, v]) => r[k] === v)).slice(0, 1) : [] };
              },
            }),
          }),
        }),
      }) : undefined,
      getWXContext: () => ({ OPENID: 'bob', APPID: 'wx9142fc0ff112bdba', ENV: 'dolce-d0g4g643258589ae3' }),
    },
    tierMode: 'tier3',
  });
  const t3Claim = await tier3Handler({ action: 'claimShareToken', shareToken: snapRes.shareToken });
  assert.equal(t3Claim.ok, false);
  assert.equal(t3Claim.code, 'LIBRARY_TIER_DISABLED');
  const t3Verify = await tier3Handler({ action: 'verifyExportRights', origin: 'share_readonly', shareToken: snapRes.shareToken });
  assert.equal(t3Verify.ok, false);
  assert.equal(t3Verify.code, 'LIBRARY_TIER_DISABLED');
});

// ---------------------------------------------------------------------------
// Probe 2: Optimistic Concurrency & Backup Exit 2
// ---------------------------------------------------------------------------
test('Probe 2: updateChoirScore rejects stale expectedVersion/expectedRevision; syncUpsertUserScore & cloud-library enforce Exit 2', async (t) => {
  const host = createScoreLibraryHost({ tierMode: 'tier1' });
  const score1 = makeConfirmedScore();
  const score2 = makeConfirmedScore('la');

  host.setOpenId('alice');
  const choirRes = await host.call('createChoir', { name: 'Harmony', alias: 'Leader' });
  const choir = choirRes.choir;
  const pub = await host.call('publishChoirScore', {
    choirId: choir.choirId,
    scoreId: 'cs-occ',
    title: 'Piece v1',
    source: 'musicxml',
    revision: score1.revision,
    xmlInline: score1.xml,
    mapping: score1.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
  });
  assert.equal(pub.version, 1);

  // Valid update advances version 1 -> 2
  const upd1 = await host.call('updateChoirScore', {
    choirId: choir.choirId,
    scoreId: 'cs-occ',
    title: 'Piece v2',
    source: 'musicxml',
    revision: score2.revision,
    xmlInline: score2.xml,
    mapping: score2.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    expectedVersion: 1,
    expectedRevision: score1.revision,
  });
  assert.equal(upd1.ok, true);
  assert.equal(upd1.version, 2);

  // Stale expectedVersion rejected
  const staleVer = await host.call('updateChoirScore', {
    choirId: choir.choirId,
    scoreId: 'cs-occ',
    title: 'Piece stale ver',
    source: 'musicxml',
    revision: score2.revision,
    xmlInline: score2.xml,
    mapping: score2.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    expectedVersion: 1,
  });
  assert.equal(staleVer.code, 'LIBRARY_VERSION_CONFLICT');

  // Stale expectedRevision rejected even with current version=2
  const staleRev = await host.call('updateChoirScore', {
    choirId: choir.choirId,
    scoreId: 'cs-occ',
    title: 'Piece stale rev',
    source: 'musicxml',
    revision: score2.revision,
    xmlInline: score2.xml,
    mapping: score2.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    expectedVersion: 2,
    expectedRevision: score1.revision,
  });
  assert.equal(staleRev.code, 'LIBRARY_VERSION_CONFLICT');

  // Server-side Exit 2 rejection on forbidden rights
  const baseBackup = {
    localId: 'imp-exit2',
    title: 'Backup Test',
    source: 'musicxml',
    revision: score1.revision,
    xmlInline: score1.xml,
    mapping: score1.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
  };
  for (const badRights of [
    { licenseSource: 'choir_authorized', visibility: 'choir_only', allowForwardAndBackup: true, allowVectorPdfExport: true },
    { licenseSource: 'user_imported', visibility: 'share_readonly', allowForwardAndBackup: true, allowVectorPdfExport: true },
    { licenseSource: 'private_rehearsal', visibility: 'private_local', allowForwardAndBackup: true, allowVectorPdfExport: false },
    { licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: false, allowVectorPdfExport: true },
  ]) {
    const res = await host.call('syncUpsertUserScore', { ...baseBackup, ...badRights });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'LIBRARY_RIGHTS_FORBIDDEN');
  }

  // Client-side cloud-library.js syncLocalScoreToCloud enforces Exit 2 before calling cloud
  const wxHost = createWxHost();
  t.after(() => wxHost.cleanup());
  wxHost.bootApp();
  const cloudLib = freshRequire(CLOUD_LIBRARY_PATH);
  for (const badRights of [
    { licenseSource: 'choir_authorized', visibility: 'choir_only', allowForwardAndBackup: true, allowVectorPdfExport: true, contentStatus: 'active' },
    { licenseSource: 'user_imported', visibility: 'share_readonly', allowForwardAndBackup: true, allowVectorPdfExport: true, contentStatus: 'active' },
    { licenseSource: 'private_rehearsal', visibility: 'private_local', allowForwardAndBackup: true, allowVectorPdfExport: false, contentStatus: 'active' },
    { licenseSource: 'user_imported', visibility: 'private_local', allowForwardAndBackup: false, allowVectorPdfExport: true, contentStatus: 'active' },
  ]) {
    await assert.rejects(
      () => cloudLib.syncLocalScoreToCloud({ ...score1, id: 'imp-client-exit2', rights: badRights }),
      { code: 'LIBRARY_RIGHTS_FORBIDDEN' },
    );
  }
});

// ---------------------------------------------------------------------------
// Probe 3: msgSecCheck v2 Fail-Closed + Unblocked reportAbuse + Takedown
// ---------------------------------------------------------------------------
test('Probe 3: msgSecCheck v2 fails closed on createChoir/publishChoirScore/submitErrata; reportAbuse unblocked; takedown fails closed', async () => {
  const host = createScoreLibraryHost({ tierMode: 'tier1', operatorOpenIds: ['op1'] });
  const cleanScore = makeConfirmedScore();
  const riskyLyricScore = makeConfirmedScore('[RISKY]');

  host.setOpenId('alice');
  // 1. Risky choir name rejected
  const riskyChoir = await host.call('createChoir', { name: '[RISKY] Choir', alias: 'Leader' });
  assert.equal(riskyChoir.code, 'LIBRARY_MODERATION_REJECTED');

  // 2. msgSecCheck API failure/timeout fails closed
  host.setMsgSecMode('error');
  const errChoir = await host.call('createChoir', { name: 'Normal Choir', alias: 'Leader' });
  assert.equal(errChoir.code, 'LIBRARY_MODERATION_UNAVAILABLE');
  host.setMsgSecMode('normal');

  const choirRes = await host.call('createChoir', { name: 'Safe Choir', alias: 'Leader' });
  assert.equal(choirRes.ok, true);
  const choir = choirRes.choir;

  // 3. Risky lyrics inside published XML rejected
  const riskyPub = await host.call('publishChoirScore', {
    choirId: choir.choirId,
    scoreId: 'cs-risky',
    title: 'Clean Title',
    source: 'musicxml',
    revision: riskyLyricScore.revision,
    xmlInline: riskyLyricScore.xml,
    mapping: riskyLyricScore.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
  });
  assert.equal(riskyPub.code, 'LIBRARY_MODERATION_REJECTED');

  // Clean publish succeeds
  const cleanPub = await host.call('publishChoirScore', {
    choirId: choir.choirId,
    scoreId: 'cs-clean',
    title: 'Clean Piece',
    source: 'musicxml',
    revision: cleanScore.revision,
    xmlInline: cleanScore.xml,
    mapping: cleanScore.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    allowVectorPdfExport: true,
  });
  assert.equal(cleanPub.ok, true);

  // 4. Risky errata note rejected
  host.setOpenId('bob');
  await host.call('joinChoir', { inviteCode: choir.inviteCode, alias: 'Bob' });
  const riskyErrata = await host.call('submitErrata', {
    choirId: choir.choirId,
    scoreId: 'cs-clean',
    measureNumber: '1',
    issueKind: 'lyrics-typo',
    note: '[REVIEW] questionable text',
  });
  assert.equal(riskyErrata.code, 'LIBRARY_MODERATION_REJECTED');

  // 5. reportAbuse succeeds even with [RISKY] quoted detail and NEVER triggers msgSecCheck
  const modCallsBefore = host.moderationCalls.length;
  const rep = await host.call('reportAbuse', {
    targetType: 'choir_score',
    targetId: 'cs-clean',
    choirId: choir.choirId,
    reasonCode: 'harassment',
    detail: 'Quoted offensive text: [RISKY] [REVIEW]',
  });
  assert.equal(rep.ok, true);
  assert.equal(rep.reportCount, 1);
  assert.equal(host.moderationCalls.length, modCallsBefore, 'reportAbuse must NOT invoke msgSecCheck');

  // 5b. Auto-quarantine triggers at 3 distinct reporters
  host.setOpenId('carol');
  await host.call('reportAbuse', { targetType: 'choir_score', targetId: 'cs-clean', choirId: choir.choirId, reasonCode: 'spam' });
  host.setOpenId('dave');
  const rep3 = await host.call('reportAbuse', { targetType: 'choir_score', targetId: 'cs-clean', choirId: choir.choirId, reasonCode: 'copyright' });
  assert.equal(rep3.ok, true);
  assert.equal(rep3.reportCount, 3);
  assert.equal(rep3.targetStatus, 'takedown');
  host.setOpenId('bob');
  assert.equal((await host.call('getChoirScore', { choirId: choir.choirId, scoreId: 'cs-clean' })).code, 'LIBRARY_RIGHTS_REVOKED');

  // 6. Also create a share token so we test takedown across choir_score and share_token
  host.setOpenId('alice');
  const shareRes = await host.call('createShareToken', {
    mode: 'token',
    title: 'Shared Clean',
    source: 'musicxml',
    revision: cleanScore.revision,
    xmlInline: cleanScore.xml,
    mapping: cleanScore.wireMapping,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    allowVectorPdfExport: true,
  });
  assert.equal(shareRes.ok, true);

  // Operator takedown on choir_score & share_token
  host.setOpenId('op1');
  const tdChoir = await host.call('takedownContent', { targetType: 'choir_score', targetId: 'cs-clean', choirId: choir.choirId, reason: 'abuse' });
  assert.equal(tdChoir.contentStatus, 'takedown');
  const tdShare = await host.call('takedownContent', { targetType: 'share_token', targetId: shareRes.shareToken, reason: 'abuse' });
  assert.equal(tdShare.contentStatus, 'takedown');

  // After takedown, reads, share claims, and verifyExportRights fail closed with LIBRARY_RIGHTS_REVOKED
  host.setOpenId('bob');
  assert.equal((await host.call('getChoirScore', { choirId: choir.choirId, scoreId: 'cs-clean' })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await host.call('verifyExportRights', { origin: 'choir_authorized', choirId: choir.choirId, scoreId: 'cs-clean' })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await host.call('claimShareToken', { shareToken: shareRes.shareToken })).code, 'LIBRARY_RIGHTS_REVOKED');
  assert.equal((await host.call('verifyExportRights', { origin: 'share_readonly', shareToken: shareRes.shareToken })).code, 'LIBRARY_RIGHTS_REVOKED');
});

// ---------------------------------------------------------------------------
// Probe 4: Exit-3 Offline Fail-Closed in workbench handleExportPdf
// ---------------------------------------------------------------------------
test('Probe 4: workbench handleExportPdf fails closed offline on choir_authorized & share_readonly, blocks private_rehearsal & unconfirmed, succeeds offline on confirmed private_local', async (t) => {
  const host = createWxHost({ pixelRatio: 2, throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();
  // Simulate true offline: no wx.cloud available
  delete host.stub.cloud;

  const base = makeConfirmedScore();

  // 4a. choir_authorized offline => blocked
  const choirModel = {
    ...base,
    id: 'imp-w3-choir',
    rights: {
      licenseSource: 'choir_authorized',
      visibility: 'choir_only',
      allowForwardAndBackup: false,
      allowVectorPdfExport: true,
      choirId: 'choir-1',
      ownerOpenId: null,
      contentStatus: 'active',
      rightsConfirmedByUser: true,
    },
    meta: { ...base.meta, reviewStatus: 'confirmed', choirId: 'choir-1', cloudScoreId: 'cs-1' },
  };
  putSong(choirModel);
  const pChoir = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'view', songId: choirModel.id } });
  pChoir.ready();
  assert.equal(await pChoir.handleExportPdf(), null);
  assert.equal(pChoir.data.exportedPdfPath, '');
  assert.ok(pChoir.data.exportNotice.length > 0);
  pChoir.clearTimers?.();

  // 4b. share_readonly offline => blocked
  const shareModel = {
    ...base,
    id: 'imp-w3-share',
    rights: {
      licenseSource: 'user_imported',
      visibility: 'share_readonly',
      allowForwardAndBackup: false,
      allowVectorPdfExport: true,
      choirId: null,
      ownerOpenId: null,
      contentStatus: 'active',
      rightsConfirmedByUser: true,
    },
    meta: { ...base.meta, reviewStatus: 'confirmed', shareToken: 'shr-token1234' },
  };
  putSong(shareModel);
  const pShare = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'view', songId: shareModel.id } });
  pShare.ready();
  assert.equal(await pShare.handleExportPdf(), null);
  assert.equal(pShare.data.exportedPdfPath, '');
  pShare.clearTimers?.();

  // 4c. private_rehearsal => blocked
  const rehModel = {
    ...base,
    id: 'imp-w3-reh',
    rights: {
      licenseSource: 'private_rehearsal',
      visibility: 'private_local',
      allowForwardAndBackup: false,
      allowVectorPdfExport: false,
      choirId: null,
      ownerOpenId: null,
      contentStatus: 'active',
      rightsConfirmedByUser: true,
    },
    meta: { ...base.meta, reviewStatus: 'confirmed' },
  };
  putSong(rehModel);
  const pReh = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'view', songId: rehModel.id } });
  pReh.ready();
  assert.equal(await pReh.handleExportPdf(), null);
  pReh.clearTimers?.();

  // 4d. unconfirmed user_imported => blocked
  const unconfModel = {
    ...base,
    id: 'imp-w3-unconf',
    rights: {
      licenseSource: 'user_imported',
      visibility: 'private_local',
      allowForwardAndBackup: false,
      allowVectorPdfExport: false,
      choirId: null,
      ownerOpenId: null,
      contentStatus: 'active',
      rightsConfirmedByUser: false,
    },
    meta: { ...base.meta, reviewStatus: 'confirmed' },
  };
  putSong(unconfModel);
  const pUnconf = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'view', songId: unconfModel.id } });
  pUnconf.ready();
  assert.equal(await pUnconf.handleExportPdf(), null);
  pUnconf.clearTimers?.();

  // 4e. confirmed pure-local private_local => succeeds offline!
  putSong(unconfModel);
  confirmSongRights(unconfModel.id, { licenseSource: 'user_imported', allowForwardAndBackup: false, allowVectorPdfExport: true });
  const pLocal = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'view', songId: unconfModel.id } });
  pLocal.ready();
  const pdfRes = await pLocal.handleExportPdf();
  assert.ok(pdfRes && pdfRes.filePath, 'confirmed pure-local private_local must export offline');
  assert.ok(pdfRes.pageCount >= 1);
  pLocal.clearTimers?.();
});
