'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { createLibraryHost } = require('../cloud/score-library.node16.test.cjs');
const { BUILTIN_CURATED_SEED } = require('../../cloudfunctions/score-library');
const { songFromMusicXml, confirmMapping } = require('../../miniprogram/utils/songmodel.js');
const { putSong, getSong, canForwardAndBackup } = require('../../miniprogram/utils/songstore.js');
const cloudConfig = require('../../miniprogram/utils/cloud-config.js');
const cloudLibrary = require('../../miniprogram/utils/cloud-library.js');

const seed = BUILTIN_CURATED_SEED.find((item) => item.slug === 'ode-to-joy');

function makeConfirmedCc0Model(suffix = '', title = '合唱团练唱曲') {
  const xml = seed.xmlInline + suffix;
  const base = songFromMusicXml(xml, { source: 'musicxml', fallbackTitle: title });
  const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
    role,
    partId: role,
    staff: 1,
    voice: 1,
    name: role,
    confirmed: true,
  }));
  const confirmed = confirmMapping({ ...base, title }, bindings);
  return {
    ...confirmed,
    meta: { ...confirmed.meta, reviewStatus: 'confirmed', lowConfidenceCount: 0, hasAmbiguity: false, pianoPartIds: ['Pno'] },
    hasAmbiguity: false,
    rights: {
      licenseSource: 'original_cc0',
      visibility: 'private_local',
      allowForwardAndBackup: true,
      allowVectorPdfExport: true,
      choirId: null,
      ownerOpenId: null,
      contentStatus: 'active',
      rightsConfirmedByUser: true,
    },
  };
}

test('subpackages/choir pages tolerate empty onLoad({}) and populate branding without social feeds', (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  host.bootApp();
  const ws = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  const errata = host.loadPage('subpackages/choir/errata/errata', { query: {} });
  assert.ok(ws.data.branding && ws.data.branding.choir);
  assert.ok(errata.data.branding && errata.data.branding.choir.errata);
  assert.equal(ws.data.tierEnabled, true);
  assert.equal(errata.data.tierEnabled, true);
});

test('choir workspace full Tier 1 lifecycle: create, publish, optimistic concurrency, member join, open, errata & moderation', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  const server = createLibraryHost({ openid: 'leader-1' });
  host.stub.cloud = {
    init() {},
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  };
  host.bootApp();

  const songV1 = makeConfirmedCc0Model('', '第一版合唱谱');
  const songV2 = makeConfirmedCc0Model('\n<!-- v2 -->', '第二版合唱谱');
  putSong(songV1);
  putSong(songV2);

  // Leader creates choir and publishes songV1
  const leaderWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  leaderWs.handleCreateNameInput({ detail: { value: '[RISKY] 违规团名' } });
  assert.equal(await leaderWs.handleCreateChoir(), null);
  assert.match(leaderWs.data.notice, /安全校验/);

  leaderWs.handleCreateNameInput({ detail: { value: '星海排练组' } });
  leaderWs.handleCreateDescInput({ detail: { value: '周六排练同步' } });
  leaderWs.handleCreateAliasInput({ detail: { value: '张团长' } });
  const created = await leaderWs.handleCreateChoir();
  assert.ok(created && created.choirId);
  assert.equal(leaderWs.data.activeChoir.role, 'leader');
  assert.ok(leaderWs.data.activeChoir.inviteCode);

  leaderWs.handleSelectPublishSong({ currentTarget: { dataset: { id: songV1.id } } });
  leaderWs.handleToggleAllowPdf({ detail: { value: true } });
  const pubRes = await leaderWs.handlePublishScore();
  assert.equal(pubRes.version, 1);
  assert.equal(leaderWs.data.choirScores.length, 1);

  // Optimistic concurrency update succeeds with matching version, conflicts with stale version
  const scoreId = pubRes.scoreId;
  leaderWs.handleSelectPublishSong({ currentTarget: { dataset: { id: songV2.id } } });
  const updRes = await leaderWs.handleUpdateScore({ currentTarget: { dataset: { scoreId, songId: songV2.id } } });
  assert.equal(updRes.version, 2);

  await assert.rejects(
    cloudLibrary.updateChoirScore(created.choirId, scoreId, songV1, { expectedVersion: 1 }),
    { code: 'LIBRARY_VERSION_CONFLICT' },
  );

  // Member joins by invite code, opens score (saved as choir_only, allowForwardAndBackup=false), submits errata
  server.user('member-1');
  const memberWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  memberWs.handleJoinCodeInput({ detail: { value: created.inviteCode } });
  memberWs.handleJoinAliasInput({ detail: { value: '女高 1' } });
  memberWs.handleJoinRoleTap({ currentTarget: { dataset: { role: 'S' } } });
  const joined = await memberWs.handleJoinChoir();
  assert.equal(joined.choirId, created.choirId);
  assert.equal(memberWs.data.choirScores.length, 1);

  const openedModel = await memberWs.handleOpenChoirScore({ currentTarget: { dataset: { scoreId } } });
  assert.ok(openedModel && openedModel.id);
  const localChoirCopy = getSong(openedModel.id);
  assert.equal(localChoirCopy.rights.licenseSource, 'choir_authorized');
  assert.equal(localChoirCopy.rights.visibility, 'choir_only');
  assert.equal(localChoirCopy.rights.allowForwardAndBackup, false);
  assert.equal(canForwardAndBackup(localChoirCopy), false);
  assert.equal(localChoirCopy.meta.cloudScoreId, scoreId);
  assert.equal(host.lastNav().type, 'navigate');
  assert.match(host.lastNav().url, /^\/subpackages\/score\/workbench\/workbench\?mode=view&songId=/);

  // Member opens errata page
  memberWs.handleOpenErrata({ currentTarget: { dataset: { scoreId } } });
  assert.match(host.lastNav().url, /^\/subpackages\/choir\/errata\/errata\?/);

  const errataPage = host.loadPage('subpackages/choir/errata/errata', {
    query: { choirId: created.choirId, scoreId, role: 'member', measureNumber: '3', partRole: 'S' },
  });
  await errataPage.pendingLoad;
  errataPage.handleNoteInput({ detail: { value: '[RISKY] 违规内容' } });
  assert.equal(await errataPage.handleSubmitErrata(), null);
  assert.equal(errataPage.data.notice, errataPage.data.branding.choir.errata.moderationBlocked);

  errataPage.handleIssueKindTap({ currentTarget: { dataset: { code: 'wrong-pitch' } } });
  errataPage.handleNoteInput({ detail: { value: '第 2 遍此处应为升 F' } });
  const submitted = await errataPage.handleSubmitErrata();
  assert.ok(submitted && submitted.errataId);
  assert.equal(errataPage.data.items.length, 1);

  // Leader resolves errata, rotates invite code, and revokes member
  server.user('leader-1');
  const leaderErrata = host.loadPage('subpackages/choir/errata/errata', {
    query: { choirId: created.choirId, scoreId, role: 'leader' },
  });
  await leaderErrata.pendingLoad;
  assert.equal(leaderErrata.data.items.length, 1);
  leaderErrata.handleResolutionNoteInput({ currentTarget: { dataset: { id: submitted.errataId } }, detail: { value: '已在 v3 修正' } });
  const resolved = await leaderErrata.handleResolveErrata({ currentTarget: { dataset: { id: submitted.errataId, status: 'resolved' } } });
  assert.equal(resolved.status, 'resolved');

  await leaderWs.refreshWorkspaces();
  assert.equal(leaderWs.data.members.length, 2);
  const rotated = await leaderWs.handleRotateInviteCode();
  assert.notEqual(rotated.inviteCode, created.inviteCode);
  const memberEntry = leaderWs.data.members.find((m) => m.role === 'member');
  await leaderWs.handleRevokeMember({ currentTarget: { dataset: { id: memberEntry.memberId } } });

  // Revoked member is blocked from fetching scores or verifying PDF export rights
  server.user('member-1');
  await assert.rejects(cloudLibrary.getChoirScore(created.choirId, scoreId), { code: 'LIBRARY_RIGHTS_REVOKED' });
  await assert.rejects(cloudLibrary.verifyModelExportRights(localChoirCopy), { code: 'LIBRARY_RIGHTS_REVOKED' });
});

test('choir workspace supports independent abuse reporting and respects Tier 2/3 feature flag disable', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  const server = createLibraryHost({ openid: 'leader-1', autoQuarantineThreshold: 2 });
  host.stub.cloud = {
    init() {},
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  };
  host.bootApp();

  const leaderWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  leaderWs.handleCreateNameInput({ detail: { value: '待核查工作区' } });
  const choir = await leaderWs.handleCreateChoir();

  // Report 1 & Report 2 from different reporters trigger auto-takedown without msgSecCheck blocking
  server.user('reporter-1');
  const rWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  rWs.handleOpenReport({ currentTarget: { dataset: { targetType: 'choir', targetId: choir.choirId } } });
  rWs.handleReportDetailInput({ detail: { value: '[RISKY] quoted offending text' } });
  const r1 = await rWs.handleSubmitReport();
  assert.equal(r1.targetStatus, 'active');

  server.user('reporter-2');
  const r2 = await cloudLibrary.reportAbuse({
    targetType: 'choir',
    targetId: choir.choirId,
    reasonCode: 'copyright',
    detail: 'second report',
  });
  assert.equal(r2.targetStatus, 'takedown');

  // Tier 2/3 flag disables choir workspace cleanly
  const prevTier = cloudConfig.TIER_MODE;
  const prevFlag = cloudConfig.ENABLE_CHOIR_WORKSPACE;
  cloudConfig.TIER_MODE = 'tier2';
  cloudConfig.ENABLE_CHOIR_WORKSPACE = false;
  try {
    const disabledWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
    assert.equal(disabledWs.data.tierEnabled, false);
    assert.equal(disabledWs.data.notice, disabledWs.data.branding.choir.tierDisabled);
    await assert.rejects(cloudLibrary.listMyChoirs(), { code: 'LIBRARY_TIER_DISABLED' });
  } finally {
    cloudConfig.TIER_MODE = prevTier;
    cloudConfig.ENABLE_CHOIR_WORKSPACE = prevFlag;
  }
});
