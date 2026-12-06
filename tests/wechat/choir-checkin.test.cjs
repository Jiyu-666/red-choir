'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { createLibraryHost } = require('../cloud/score-library.node16.test.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');

function attachCloud(host, server) {
  host.stub.cloud = {
    init() {},
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  };
}

test('app.json declares scope.userLocation permission and getLocation/chooseLocation private infos, and branding has zh/en checkin parity', () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(MP, 'app.json'), 'utf8'));
  assert.ok(appJson.permission && appJson.permission['scope.userLocation']);
  assert.equal(typeof appJson.permission['scope.userLocation'].desc, 'string');
  assert.ok(appJson.permission['scope.userLocation'].desc.length > 0);
  assert.ok(Array.isArray(appJson.requiredPrivateInfos));
  assert.equal(appJson.requiredPrivateInfos.includes('getLocation'), true);
  assert.equal(appJson.requiredPrivateInfos.includes('chooseLocation'), true);

  const branding = require(path.join(MP, 'config', 'branding.js'));
  assert.equal(branding.select.checkinActiveBadge, '正在签到');
  assert.equal(branding.en.select.checkinActiveBadge, 'Check-in');
  assert.ok(branding.choir.checkin && branding.en.choir.checkin);
  for (const key of Object.keys(branding.choir.checkin)) {
    assert.ok(
      branding.en.choir.checkin[key] !== undefined && branding.en.choir.checkin[key] !== '',
      `Missing branding.en.choir.checkin.${key}`,
    );
  }
});

test('GPS check-in full lifecycle: leader creates/marks/closes, member checks in / out-of-range / permission denied, section_leader & member RBAC', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  const server = createLibraryHost({ openid: 'leader-1' });
  attachCloud(host, server);
  host.bootApp();

  // 1. Setup choir with leader, S section_leader, S member, A member
  const leaderWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  leaderWs.handleCreateNameInput({ detail: { value: '晨星合唱团' } });
  leaderWs.handleCreateAliasInput({ detail: { value: '王团长' } });
  leaderWs.handleCreateRoleTap({ currentTarget: { dataset: { role: 'T' } } });
  const choir = await leaderWs.handleCreateChoir();
  assert.ok(choir && choir.choirId);

  server.user('sec-s-1');
  const secSWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  secSWs.handleJoinCodeInput({ detail: { value: choir.inviteCode } });
  secSWs.handleJoinAliasInput({ detail: { value: '女高组长' } });
  secSWs.handleJoinRoleTap({ currentTarget: { dataset: { role: 'S' } } });
  await secSWs.handleJoinChoir();

  server.user('mem-s-1');
  const memSWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  memSWs.handleJoinCodeInput({ detail: { value: choir.inviteCode } });
  memSWs.handleJoinAliasInput({ detail: { value: '女高小李' } });
  memSWs.handleJoinRoleTap({ currentTarget: { dataset: { role: 'S' } } });
  await memSWs.handleJoinChoir();

  server.user('mem-a-1');
  const memAWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  memAWs.handleJoinCodeInput({ detail: { value: choir.inviteCode } });
  memAWs.handleJoinAliasInput({ detail: { value: '女低小陈' } });
  memAWs.handleJoinRoleTap({ currentTarget: { dataset: { role: 'A' } } });
  await memAWs.handleJoinChoir();

  // Promote S section leader
  server.user('leader-1');
  await leaderWs.refreshWorkspaces();
  const secSMember = leaderWs.data.members.find((m) => m.alias === '女高组长');
  await leaderWs.handleToggleSectionLeader({ currentTarget: { dataset: { id: secSMember.memberId } } });

  // 2. Leader opens ?tab=checkin, picks location via wx.chooseLocation, creates check-in
  const leaderChkWs = host.loadPage('subpackages/choir/workspace/workspace', {
    query: { choirId: choir.choirId, tab: 'checkin' },
  });
  await leaderChkWs.pendingLoad;
  assert.equal(leaderChkWs.data.activeTab, 'checkin');

  host.stub.chooseLocation = (o) => {
    o.success({
      name: '音乐厅排练室',
      address: '洪山区珞喻路 1037 号',
      latitude: 30.5137,
      longitude: 114.4135,
    });
  };
  leaderChkWs.handleToggleCreateCheckin();
  assert.equal(leaderChkWs.data.showCreateCheckin, true);
  leaderChkWs.handleCheckinTitleInput({ detail: { value: '周三晚排练签到' } });
  leaderChkWs.handleCheckinDurationTap({ currentTarget: { dataset: { min: 60 } } });
  leaderChkWs.handleCheckinRadiusTap({ currentTarget: { dataset: { radius: 200 } } });
  await leaderChkWs.handlePickCheckinLocation();
  assert.equal(leaderChkWs.data.checkinLocation.name, '音乐厅排练室');

  const createdChk = await leaderChkWs.handleCreateCheckin();
  assert.ok(createdChk && createdChk.checkinId);
  assert.equal(leaderChkWs.data.showCreateCheckin, false);
  assert.equal(leaderChkWs.data.checkinSessions.length, 1);
  assert.equal(leaderChkWs.data.checkinSessions[0].phase, 'open');

  // 3. Member mem-s-1 taps 定位签到:
  // 3a. Location permission denied -> triggers modal with 去设置 & wx.openSetting
  server.user('mem-s-1');
  await memSWs.refreshWorkspaces();
  memSWs.handleSwitchTab({ currentTarget: { dataset: { tab: 'checkin' } } });
  let openSettingCalls = 0;
  host.stub.openSetting = () => { openSettingCalls += 1; };
  host.stub.getLocation = (o) => {
    o.fail({ errMsg: 'getLocation:fail auth deny' });
  };
  host.setModalConfirm(true);
  const deniedRes = await memSWs.handleSubmitGpsCheckin({
    currentTarget: { dataset: { id: createdChk.checkinId } },
  });
  assert.equal(deniedRes, null);
  assert.match(memSWs.data.notice, /定位权限/);
  assert.equal(host.modals[host.modals.length - 1].confirmText, '去设置');
  assert.equal(openSettingCalls, 1);

  // 3b. Out of range (~478m away) -> clear distance message
  host.stub.getLocation = (o) => {
    o.success({ latitude: 30.5180, longitude: 114.4135, accuracy: 10 });
  };
  const outRes = await memSWs.handleSubmitGpsCheckin({
    currentTarget: { dataset: { id: createdChk.checkinId } },
  });
  assert.equal(outRes, null);
  assert.match(memSWs.data.notice, /不在签到范围内，当前距离 \d+ 米，要求 200 米内/);

  // 3c. Inside radius (~46m away) -> succeeds & displays present status
  host.stub.getLocation = (o) => {
    o.success({ latitude: 30.5141, longitude: 114.4136, accuracy: 8 });
  };
  const okRes = await memSWs.handleSubmitGpsCheckin({
    currentTarget: { dataset: { id: createdChk.checkinId } },
  });
  assert.equal(okRes.ok, true);
  assert.equal(memSWs.data.checkinSessions[0].myStatus, 'present');
  assert.equal(memSWs.data.checkinSessions[0].canGpsCheckin, false);
  assert.match(host.toasts[host.toasts.length - 1].title, /签到成功 · 距离 \d+ 米/);

  // 4. Regular member does NOT see 出勤统计 or 查看名单 or 发起签到 (WXML & JS guards)
  assert.equal(
    memSWs.handleSwitchCheckinSubView({ currentTarget: { dataset: { view: 'summary' } } }),
    null,
  );
  assert.equal(memSWs.data.checkinSubView, 'sessions');
  assert.equal(
    await memSWs.handleToggleCheckinDetail({ currentTarget: { dataset: { id: createdChk.checkinId } } }),
    null,
  );
  memSWs.handleToggleCreateCheckin();
  assert.equal(memSWs.data.showCreateCheckin, false);

  // 5. Leader inspects full roster, manually marks A member 请假 and S section leader 补签, then closes check-in
  server.user('leader-1');
  const detail = await leaderChkWs.handleToggleCheckinDetail({
    currentTarget: { dataset: { id: createdChk.checkinId } },
  });
  assert.equal(detail.scope, 'choir');
  assert.equal(detail.members.length, 4);

  const memAEntry = detail.members.find((m) => m.alias === '女低小陈');
  const secSEntry = detail.members.find((m) => m.alias === '女高组长');
  await leaderChkWs.handleMarkCheckinMember({
    currentTarget: { dataset: { id: createdChk.checkinId, openId: memAEntry.openId, status: 'leave' } },
  });
  await leaderChkWs.handleMarkCheckinMember({
    currentTarget: { dataset: { id: createdChk.checkinId, openId: secSEntry.openId, status: 'present' } },
  });

  const updatedDetail = leaderChkWs.data.checkinDetailsById[createdChk.checkinId];
  assert.equal(updatedDetail.members.find((m) => m.alias === '女低小陈').status, 'leave');
  assert.equal(updatedDetail.members.find((m) => m.alias === '女高组长').status, 'present');
  assert.equal(updatedDetail.members.find((m) => m.alias === '女高组长').sourceNote, '团长补签');

  const closedRes = await leaderChkWs.handleCloseCheckin({
    currentTarget: { dataset: { id: createdChk.checkinId } },
  });
  assert.equal(closedRes.status, 'closed');
  assert.equal(leaderChkWs.data.checkinSessions[0].phase, 'closed');
  assert.equal(leaderChkWs.data.checkinSessions[0].canClose, false);

  // 6. Section leader sees ONLY own-part roster & historical attendance stats, and cannot access leader-only actions
  server.user('sec-s-1');
  await secSWs.refreshWorkspaces();
  const secDetail = await secSWs.handleToggleCheckinDetail({
    currentTarget: { dataset: { id: createdChk.checkinId } },
  });
  assert.equal(secDetail.scope, 'part');
  assert.deepEqual(secDetail.members.map((m) => m.alias).sort(), ['女高小李', '女高组长']);
  assert.equal(secDetail.members.some((m) => m.alias === '女低小陈'), false);

  const summary = await secSWs.handleSwitchCheckinSubView({
    currentTarget: { dataset: { view: 'summary' } },
  });
  assert.equal(summary.scope, 'part');
  assert.equal(summary.totalSessions, 1);
  assert.equal(summary.overallAttendanceRate, 100);
  assert.deepEqual(summary.members.map((m) => m.alias).sort(), ['女高小李', '女高组长']);

  secSWs.handleToggleCreateCheckin();
  assert.equal(secSWs.data.showCreateCheckin, false);
  assert.equal(
    await secSWs.handleMarkCheckinMember({
      currentTarget: { dataset: { id: createdChk.checkinId, openId: memAEntry.openId, status: 'present' } },
    }),
    null,
  );
  assert.equal(
    await secSWs.handleCloseCheckin({ currentTarget: { dataset: { id: createdChk.checkinId } } }),
    null,
  );

  // Verify WXML template role gating for admin-only (cto/leader) vs section_leader/member controls
  const wsWxml = fs.readFileSync(path.join(MP, 'subpackages/choir/workspace/workspace.wxml'), 'utf8');
  assert.match(wsWxml, /\(activeChoir\.role === 'cto' \|\| activeChoir\.role === 'leader'\) && checkinSubView === 'sessions'/);
  assert.match(wsWxml, /\(activeChoir\.role === 'cto' \|\| activeChoir\.role === 'leader'\) && showCreateCheckin/);
  assert.match(wsWxml, /wx:if="\{\{activeChoir\.role === 'cto' \|\| activeChoir\.role === 'leader'\}\}" class="btn-row"/);
  assert.match(wsWxml, /wx:if="\{\{item\.canClose\}\}"/);
  assert.match(wsWxml, /checkinSubView === 'summary' && \(activeChoir\.role === 'cto' \|\| activeChoir\.role === 'leader' \|\| activeChoir\.role === 'section_leader'\)/);
  assert.match(wsWxml, /bindtap="handleToggleLeader"/);
});

test('workspace supports injected _choirApi for all 7 check-in endpoints and useCurrentLocation', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  host.bootApp();

  const calls = [];
  const choirApi = {
    async listMyChoirs() {
      return [{ choirId: 'c-mock', name: '注入合唱团', role: 'leader', partRole: 'S' }];
    },
    async listChoirScores() { return []; },
    async listChoirMembers() { return []; },
    async listHomeworkAssignments() { return []; },
    async listChoirCheckins(choirId) {
      calls.push(['listChoirCheckins', choirId]);
      return {
        ok: true,
        items: [{
          checkinId: 'chk-1',
          choirId,
          title: '临时合排',
          startsAt: new Date(Date.now() - 60000).toISOString(),
          endsAt: new Date(Date.now() + 600000).toISOString(),
          location: { name: 'A101', latitude: 30.5, longitude: 114.4 },
          radiusMeters: 100,
          status: 'active',
          phase: 'open',
          myRecord: null,
          stats: { totalMembers: 2, presentCount: 0, leaveCount: 0, absentCount: 2 },
        }],
      };
    },
    async createChoirCheckin(p) { calls.push(['createChoirCheckin', p]); return { ok: true, checkin: { checkinId: 'chk-2' } }; },
    async closeChoirCheckin(c, id) { calls.push(['closeChoirCheckin', c, id]); return { ok: true, status: 'closed' }; },
    async submitChoirCheckin(p) { calls.push(['submitChoirCheckin', p]); return { ok: true, distanceMeters: 15 }; },
    async markChoirCheckinMember(p) { calls.push(['markChoirCheckinMember', p]); return { ok: true }; },
    async getChoirCheckinDetail(c, id) {
      calls.push(['getChoirCheckinDetail', c, id]);
      return { ok: true, scope: 'choir', members: [{ openId: 'u1', alias: '张三', partRole: 'S', status: 'absent' }] };
    },
    async getChoirAttendanceSummary(c) {
      calls.push(['getChoirAttendanceSummary', c]);
      return { ok: true, scope: 'choir', totalSessions: 1, overallAttendanceRate: 50, byPart: {}, members: [] };
    },
  };

  const ws = host.loadPage('subpackages/choir/workspace/workspace', {
    query: { tab: 'checkin', choirApi },
  });
  await ws.pendingLoad;
  assert.equal(ws.data.activeTab, 'checkin');

  host.stub.getLocation = (o) => o.success({ latitude: 30.5, longitude: 114.4, accuracy: 5 });
  await ws.handleUseCurrentLocation();
  assert.equal(ws.data.checkinLocation.latitude, 30.5);
  await ws.handleCreateCheckin();
  await ws.handleSubmitGpsCheckin({ currentTarget: { dataset: { id: 'chk-1' } } });
  await ws.handleToggleCheckinDetail({ currentTarget: { dataset: { id: 'chk-1' } } });
  await ws.handleMarkCheckinMember({ currentTarget: { dataset: { id: 'chk-1', openId: 'u1', status: 'present' } } });
  await ws.handleCloseCheckin({ currentTarget: { dataset: { id: 'chk-1' } } });
  await ws.handleSwitchCheckinSubView({ currentTarget: { dataset: { view: 'summary' } } });

  const calledNames = new Set(calls.map((c) => c[0]));
  for (const name of [
    'listChoirCheckins',
    'createChoirCheckin',
    'submitChoirCheckin',
    'getChoirCheckinDetail',
    'markChoirCheckinMember',
    'closeChoirCheckin',
    'getChoirAttendanceSummary',
  ]) {
    assert.equal(calledNames.has(name), true, `Expected injected _choirApi.${name} to be called`);
  }
});

test('pages/select shows activeCheckinCount badge when open uncompleted check-in exists, hides after check-in, skips solo users, and navigates to ?tab=checkin', async (t) => {
  // 1. Solo user (0 choirs) makes zero listChoirCheckins calls
  const soloHost = createWxHost();
  t.after(soloHost.cleanup);
  soloHost.bootApp();
  let soloCheckinCalls = 0;
  const soloPage = soloHost.loadPage('select', {
    autoLoad: true,
    query: {
      choirApi: {
        async listMyChoirs() { return []; },
        async listChoirScores() { throw new Error('should not be called'); },
        async listChoirCheckins() { soloCheckinCalls += 1; return { items: [] }; },
      },
    },
  });
  soloPage.show();
  await soloPage.pendingChoirRefresh;
  assert.equal(soloCheckinCalls, 0);
  assert.equal(soloPage.data.activeCheckinCount, 0);

  // 2. Choir user with open uncompleted check-in sees badge, clears after checked in, and degrades silently on error
  const host = createWxHost();
  t.after(host.cleanup);
  host.bootApp();

  let mockCheckins = [
    { checkinId: 'chk-open-1', phase: 'open', myRecord: null },
    { checkinId: 'chk-closed-1', phase: 'closed', myRecord: null },
  ];
  let shouldThrow = false;

  const page = host.loadPage('select', {
    autoLoad: true,
    query: {
      choirApi: {
        async listMyChoirs() {
          return [{ choirId: 'c1', name: '青青合唱团', role: 'member', partRole: 'T' }];
        },
        async listChoirScores() { return []; },
        async listChoirCheckins() {
          if (shouldThrow) throw new Error('network error');
          return { ok: true, items: mockCheckins };
        },
      },
    },
  });
  page.show();
  await page.pendingChoirRefresh;
  assert.equal(page.data.activeCheckinCount, 1);

  page.handleOpenChoirCheckin();
  assert.deepEqual(host.lastNav(), {
    type: 'navigate',
    url: '/subpackages/choir/workspace/workspace?tab=checkin',
  });

  // Once checked in, badge count drops to 0
  mockCheckins = [{ checkinId: 'chk-open-1', phase: 'open', myRecord: { status: 'present' } }];
  await page.refreshHomeChoir();
  assert.equal(page.data.activeCheckinCount, 0);

  // Error degrades silently to 0 without notice
  shouldThrow = true;
  await page.refreshHomeChoir();
  assert.equal(page.data.activeCheckinCount, 0);
  assert.equal(page.data.notice, '');
});

test('CTO role displays CTO label on select & workspace and toggles leader role on classmates', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  const server = createLibraryHost({ openid: 'cto-1' });
  attachCloud(host, server);
  host.bootApp();

  const wsCreator = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  wsCreator.handleCreateNameInput({ detail: { value: '红声首席团' } });
  wsCreator.handleCreateAliasInput({ detail: { value: '技术总监' } });
  wsCreator.handleCreateRoleTap({ currentTarget: { dataset: { role: 'T' } } });
  const choir = await wsCreator.handleCreateChoir();
  assert.ok(choir && choir.choirId);

  // Elevate cto-1 to 'cto' in DB
  for (const [docId, row] of server.tables.get('choir_members')) {
    if (row.choirId === choir.choirId && row._openid === 'cto-1') {
      server.tables.get('choir_members').set(docId, { ...row, role: 'cto' });
    }
  }

  server.user('mate-1');
  const mateWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  mateWs.handleJoinCodeInput({ detail: { value: choir.inviteCode } });
  mateWs.handleJoinAliasInput({ detail: { value: '女高同学' } });
  mateWs.handleJoinRoleTap({ currentTarget: { dataset: { role: 'S' } } });
  await mateWs.handleJoinChoir();

  // Select page shows CTO label
  server.user('cto-1');
  const selectPage = host.loadPage('select', { autoLoad: true, query: {} });
  selectPage.show();
  await selectPage.pendingChoirRefresh;
  assert.equal(selectPage.data.activeChoir.role, 'cto');
  assert.equal(selectPage.data.activeChoir.roleLabel, 'CTO');

  // Workspace shows CTO badge, sets isCto/isLeader, and renders canToggleLeader on non-CTO members
  const ctoWs = host.loadPage('subpackages/choir/workspace/workspace', {
    query: { choirId: choir.choirId, tab: 'members' },
  });
  await ctoWs.pendingLoad;
  assert.equal(ctoWs.data.activeChoir.role, 'cto');
  assert.equal(ctoWs.data.isCto, true);
  assert.equal(ctoWs.data.isLeader, true);
  assert.equal(ctoWs.data.canManageChoir, true);

  const selfEntry = ctoWs.data.members.find((m) => m.role === 'cto');
  const mateEntry = ctoWs.data.members.find((m) => m.alias === '女高同学');
  assert.equal(selfEntry.roleBadge, 'CTO');
  assert.equal(selfEntry.canToggleLeader, false);
  assert.equal(mateEntry.canToggleLeader, true);
  assert.equal(mateEntry.roleBadge, '团员');

  // Promote mate-1 to leader, preserving partRole 'S'
  await ctoWs.handleToggleLeader({ currentTarget: { dataset: { id: mateEntry.memberId } } });
  const afterPromote = ctoWs.data.members.find((m) => m.memberId === mateEntry.memberId);
  assert.equal(afterPromote.role, 'leader');
  assert.equal(afterPromote.partRole, 'S');
  assert.equal(afterPromote.roleBadge, '团长');
  assert.equal(afterPromote.canToggleLeader, true);

  // Demote mate-1 back to member
  await ctoWs.handleToggleLeader({ currentTarget: { dataset: { id: mateEntry.memberId } } });
  const afterDemote = ctoWs.data.members.find((m) => m.memberId === mateEntry.memberId);
  assert.equal(afterDemote.role, 'member');
  assert.equal(afterDemote.partRole, 'S');
  assert.equal(afterDemote.roleBadge, '团员');
});
