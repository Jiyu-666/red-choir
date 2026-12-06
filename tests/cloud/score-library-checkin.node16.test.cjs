'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createLibraryHost } = require('./score-library.node16.test.cjs');
const { BUILTIN_CURATED_SEED } = require('../../cloudfunctions/score-library');
const { mappingToWire } = require('../../cloudfunctions/score-library/lib/library-payload.js');

const hash = (text) => createHash('sha256').update(text).digest('hex');
const call = (host, action, fields = {}) => host.handler({ action, ...fields });

async function run() {
  const host = createLibraryHost({ openid: 'leader_alice', autoQuarantineThreshold: 2 });

  // 1. Setup choir with leader (partRole: null), section leaders (S, A), and members (S, A, T, null)
  const created = await call(host, 'createChoir', {
    name: '红声 GPS 考勤合唱团',
    alias: '张团长',
    partRole: null,
  });
  assert.equal(created.ok, true);
  const choirId = created.choir.choirId;
  const inviteCode = created.choir.inviteCode;

  const joinUser = async (openid, alias, partRole) => {
    host.user(openid);
    const res = await call(host, 'joinChoir', { inviteCode, alias, partRole });
    assert.equal(res.ok, true);
    return res;
  };
  await joinUser('sec_s_bob', '女高组长Bob', 'S');
  await joinUser('sec_a_carol', '女低组长Carol', 'A');
  await joinUser('mem_s_dave', '女高Dave', 'S');
  await joinUser('mem_a_frank', '女低Frank', 'A');
  await joinUser('mem_t_grace', '男高Grace', 'T');
  await joinUser('mem_null_eve', '待定Eve', null);

  host.user('leader_alice');
  const allMembers = (await call(host, 'listChoirMembers', { choirId })).items;
  assert.equal(allMembers.length, 7);
  const byAlias = Object.fromEntries(allMembers.map((m) => [m.alias, m]));
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId, memberId: byAlias['女高组长Bob'].memberId, role: 'section_leader' })).ok,
    true,
  );
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId, memberId: byAlias['女低组长Carol'].memberId, role: 'section_leader' })).ok,
    true,
  );

  // 2. Task 1: section_leader CAN publish & update choir scores; regular member is still rejected
  const seed = BUILTIN_CURATED_SEED.find((item) => item.slug === 'ode-to-joy');
  const v1Rev = hash(seed.xmlInline);
  const baseScorePayload = {
    choirId,
    title: '欢乐颂声部长发布版',
    source: 'musicxml',
    revision: v1Rev,
    xmlInline: seed.xmlInline,
    mapping: mappingToWire({ ...seed.mapping, revision: v1Rev }),
    pianoPartIds: ['Pno'],
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    reviewItems: [],
    allowVectorPdfExport: true,
  };

  // Regular member must remain forbidden
  host.user('mem_s_dave');
  assert.equal((await call(host, 'publishChoirScore', baseScorePayload)).code, 'LIBRARY_RIGHTS_FORBIDDEN');

  // Section leader Bob can publish
  host.user('sec_s_bob');
  const secPub = await call(host, 'publishChoirScore', baseScorePayload);
  assert.equal(secPub.ok, true);
  assert.equal(secPub.version, 1);
  const choirScoreId = secPub.scoreId;

  // Regular member cannot update
  const v2Xml = seed.xmlInline.replace('Ode to Joy', 'Ode to Joy Section Update');
  const v2Rev = hash(v2Xml);
  const updatePayload = {
    ...baseScorePayload,
    scoreId: choirScoreId,
    expectedVersion: 1,
    title: '欢乐颂声部长修订 v2',
    xmlInline: v2Xml,
    revision: v2Rev,
    mapping: mappingToWire({ ...seed.mapping, revision: v2Rev }),
  };
  host.user('mem_s_dave');
  assert.equal((await call(host, 'updateChoirScore', updatePayload)).code, 'LIBRARY_RIGHTS_FORBIDDEN');

  // Section leader Carol can update
  host.user('sec_a_carol');
  const secUpd = await call(host, 'updateChoirScore', updatePayload);
  assert.equal(secUpd.ok, true);
  assert.equal(secUpd.version, 2);

  // Leader can also still update
  const v3Xml = seed.xmlInline.replace('Ode to Joy', 'Ode to Joy Leader Update');
  const v3Rev = hash(v3Xml);
  host.user('leader_alice');
  const leaderUpd = await call(host, 'updateChoirScore', {
    ...baseScorePayload,
    scoreId: choirScoreId,
    expectedVersion: 2,
    title: '欢乐颂团长终审 v3',
    xmlInline: v3Xml,
    revision: v3Rev,
    mapping: mappingToWire({ ...seed.mapping, revision: v3Rev }),
  });
  assert.equal(leaderUpd.ok, true);
  assert.equal(leaderUpd.version, 3);

  // 3. Task 2: createCheckin & closeCheckin RBAC + validation
  const nowMs = Date.now();
  const venue = {
    name: '大学生活动中心排练厅',
    address: '珞喻路1037号',
    latitude: 30.5137,
    longitude: 114.4135,
  };

  // Non-leader cannot create check-in
  host.user('sec_s_bob');
  assert.equal(
    (await call(host, 'createCheckin', {
      choirId,
      title: '越权签到',
      endsAt: new Date(nowMs + 3600000).toISOString(),
      location: venue,
    })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );
  host.user('mem_s_dave');
  assert.equal(
    (await call(host, 'createCheckin', {
      choirId,
      title: '团员越权签到',
      endsAt: new Date(nowMs + 3600000).toISOString(),
      location: venue,
    })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );

  // Validation checks
  host.user('leader_alice');
  assert.equal(
    (await call(host, 'createCheckin', {
      choirId,
      title: '无效坐标',
      endsAt: new Date(nowMs + 3600000).toISOString(),
      location: { latitude: 95, longitude: 114.4 },
    })).code,
    'LIBRARY_INVALID_SCORE',
  );
  assert.equal(
    (await call(host, 'createCheckin', {
      choirId,
      title: '时间倒挂',
      startsAt: nowMs + 3600000,
      endsAt: nowMs + 1000,
      location: venue,
    })).code,
    'LIBRARY_INVALID_SCORE',
  );
  assert.equal(
    (await call(host, 'createCheckin', {
      choirId,
      title: '超时窗',
      startsAt: nowMs,
      endsAt: nowMs + 25 * 3600 * 1000,
      location: venue,
    })).code,
    'LIBRARY_INVALID_SCORE',
  );
  assert.equal(
    (await call(host, 'createCheckin', {
      choirId,
      title: '半径过小',
      endsAt: nowMs + 3600000,
      location: venue,
      radiusMeters: 20,
    })).code,
    'LIBRARY_INVALID_SCORE',
  );
  assert.equal(
    (await call(host, 'createCheckin', {
      choirId,
      title: '[RISKY] 违规签到标题',
      endsAt: nowMs + 3600000,
      location: venue,
    })).code,
    'LIBRARY_MODERATION_REJECTED',
  );

  // Leader creates an open GPS check-in (with userInfo/tcbContext stripped cleanly)
  const chk1Res = await call(host, 'createCheckin', {
    choirId,
    title: '周五常规合排签到',
    startsAt: new Date(nowMs - 10 * 60 * 1000).toISOString(),
    endsAt: new Date(nowMs + 60 * 60 * 1000).toISOString(),
    location: { latitude: venue.latitude, longitude: venue.longitude },
    userInfo: { openId: 'spoofed' },
    tcbContext: { env: 'spoofed' },
  });
  assert.equal(chk1Res.ok, true);
  const chk1 = chk1Res.checkin;
  assert.match(chk1.checkinId, /^chk-[a-f0-9]{12}$/);
  assert.equal(chk1.radiusMeters, 200);
  assert.equal(chk1.location.name, '排练签到点');
  assert.equal(chk1.phase, 'open');

  // 4. submitCheckin: GPS distance, OUT_OF_RANGE, privacy, time window, closed
  // Dave (~46m away) succeeds
  host.user('mem_s_dave');
  const daveSub = await call(host, 'submitCheckin', {
    choirId,
    checkinId: chk1.checkinId,
    latitude: 30.5141,
    longitude: 114.4136,
    accuracy: 12,
  });
  assert.equal(daveSub.ok, true);
  assert.equal(daveSub.record.status, 'present');
  assert.equal(daveSub.record.source, 'gps');
  assert.ok(daveSub.distanceMeters >= 30 && daveSub.distanceMeters <= 70);
  assert.equal(daveSub.radiusMeters, 200);
  assert.equal('latitude' in daveSub.record, false);
  assert.equal('longitude' in daveSub.record, false);

  // Bob (section_leader S, ~0m away) succeeds
  host.user('sec_s_bob');
  const bobSub = await call(host, 'submitCheckin', {
    choirId,
    checkinId: chk1.checkinId,
    latitude: venue.latitude,
    longitude: venue.longitude,
  });
  assert.equal(bobSub.ok, true);
  assert.equal(bobSub.distanceMeters, 0);

  // Frank (A, ~478m away) fails with OUT_OF_RANGE and does NOT create a record
  host.user('mem_a_frank');
  const frankFail = await call(host, 'submitCheckin', {
    choirId,
    checkinId: chk1.checkinId,
    latitude: 30.5180,
    longitude: 114.4135,
  });
  assert.equal(frankFail.ok, false);
  assert.equal(frankFail.code, 'OUT_OF_RANGE');
  assert.ok(frankFail.distanceMeters > 400 && frankFail.distanceMeters < 600);
  assert.equal(frankFail.radiusMeters, 200);

  // Confirm Frank has no record stored yet
  const frankListBefore = await call(host, 'listCheckins', { choirId });
  assert.equal(frankListBefore.items[0].myRecord, null);
  assert.equal(frankListBefore.items[0].stats, null);

  // Verify raw member coordinates are NOT stored in choir_checkin_records table
  const recordRows = [...host.tables.get('choir_checkin_records').values()];
  for (const row of recordRows) {
    assert.equal('latitude' in row, false);
    assert.equal('longitude' in row, false);
    assert.equal('accuracy' in row, false);
  }

  // Upcoming check-in -> CHECKIN_NOT_STARTED
  host.user('leader_alice');
  const chkUpcomingRes = await call(host, 'createCheckin', {
    choirId,
    title: '下周预演签到',
    startsAt: nowMs + 30 * 60 * 1000,
    endsAt: nowMs + 120 * 60 * 1000,
    location: venue,
    radiusMeters: 300,
  });
  assert.equal(chkUpcomingRes.ok, true);
  assert.equal(chkUpcomingRes.checkin.phase, 'upcoming');

  host.user('mem_s_dave');
  assert.equal(
    (await call(host, 'submitCheckin', {
      choirId,
      checkinId: chkUpcomingRes.checkin.checkinId,
      latitude: venue.latitude,
      longitude: venue.longitude,
    })).code,
    'CHECKIN_NOT_STARTED',
  );

  // Expired check-in -> CHECKIN_EXPIRED
  host.user('leader_alice');
  const chkExpiredRes = await call(host, 'createCheckin', {
    choirId,
    title: '已过期测试签到',
    startsAt: nowMs - 120 * 60 * 1000,
    endsAt: nowMs - 60 * 60 * 1000,
    location: venue,
  });
  assert.equal(chkExpiredRes.ok, true);
  assert.equal(chkExpiredRes.checkin.phase, 'ended');

  host.user('mem_s_dave');
  assert.equal(
    (await call(host, 'submitCheckin', {
      choirId,
      checkinId: chkExpiredRes.checkin.checkinId,
      latitude: venue.latitude,
      longitude: venue.longitude,
    })).code,
    'CHECKIN_EXPIRED',
  );

  // Closed check-in -> CHECKIN_CLOSED (non-leader cannot close)
  host.user('sec_s_bob');
  assert.equal(
    (await call(host, 'closeCheckin', { choirId, checkinId: chkUpcomingRes.checkin.checkinId })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );
  host.user('leader_alice');
  const closedRes = await call(host, 'closeCheckin', { choirId, checkinId: chkUpcomingRes.checkin.checkinId });
  assert.equal(closedRes.ok, true);
  assert.equal(closedRes.status, 'closed');

  host.user('mem_s_dave');
  assert.equal(
    (await call(host, 'submitCheckin', {
      choirId,
      checkinId: chkUpcomingRes.checkin.checkinId,
      latitude: venue.latitude,
      longitude: venue.longitude,
    })).code,
    'CHECKIN_CLOSED',
  );

  // 5. markCheckinMember: leader manual present / leave / reset to absent
  host.user('sec_s_bob');
  assert.equal(
    (await call(host, 'markCheckinMember', {
      choirId,
      checkinId: chk1.checkinId,
      targetOpenId: 'mem_a_frank',
      status: 'present',
    })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );

  host.user('leader_alice');
  assert.equal(
    (await call(host, 'markCheckinMember', {
      choirId,
      checkinId: chk1.checkinId,
      targetOpenId: 'mem_a_frank',
      status: 'present',
      note: '[RISKY] 违规备注',
    })).code,
    'LIBRARY_MODERATION_REJECTED',
  );

  // Leader marks Frank as present (补签), Carol as leave (请假), Grace as present then resets Grace to absent
  const markFrank = await call(host, 'markCheckinMember', {
    choirId,
    checkinId: chk1.checkinId,
    targetOpenId: 'mem_a_frank',
    status: 'present',
    note: '手机没电现场补签',
  });
  assert.equal(markFrank.ok, true);
  assert.equal(markFrank.record.source, 'leader_manual');
  assert.equal(markFrank.record.distanceMeters, null);
  assert.equal(markFrank.record.note, '手机没电现场补签');

  const markCarol = await call(host, 'markCheckinMember', {
    choirId,
    checkinId: chk1.checkinId,
    targetOpenId: 'sec_a_carol',
    status: 'leave',
    note: '学校实验课请假',
  });
  assert.equal(markCarol.ok, true);
  assert.equal(markCarol.record.status, 'leave');

  const markGrace = await call(host, 'markCheckinMember', {
    choirId,
    checkinId: chk1.checkinId,
    targetOpenId: 'mem_t_grace',
    status: 'present',
    note: '误签测试',
  });
  assert.equal(markGrace.ok, true);

  const resetGrace = await call(host, 'markCheckinMember', {
    choirId,
    checkinId: chk1.checkinId,
    targetOpenId: 'mem_t_grace',
    status: 'absent',
  });
  assert.equal(resetGrace.ok, true);
  assert.equal(resetGrace.status, 'absent');
  assert.equal(resetGrace.record, null);

  // Also have Carol present in chkExpiredRes (by leader manual mark) for multi-session summary testing
  const markCarolChk3 = await call(host, 'markCheckinMember', {
    choirId,
    checkinId: chkExpiredRes.checkin.checkinId,
    targetOpenId: 'sec_a_carol',
    status: 'present',
    note: '补录历史出勤',
  });
  assert.equal(markCarolChk3.ok, true);

  // 6. Role-scoped visibility: listCheckins, getCheckinDetail, getAttendanceSummary
  // Regular member: FORBIDDEN on detail & summary; stats: null on listCheckins
  host.user('mem_s_dave');
  assert.equal((await call(host, 'getCheckinDetail', { choirId, checkinId: chk1.checkinId })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'getAttendanceSummary', { choirId })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  const daveList = await call(host, 'listCheckins', { choirId });
  assert.equal(daveList.ok, true);
  assert.equal(daveList.activeOpenCount, 1);
  assert.equal(daveList.items.length, 3);
  const daveChk1 = daveList.items.find((i) => i.checkinId === chk1.checkinId);
  assert.equal(daveChk1.stats, null);
  assert.equal(daveChk1.myRecord.status, 'present');
  assert.equal(daveChk1.myRecord.source, 'gps');

  // Section leader Bob (S): strictly scoped to part 'S' ONLY (Bob + Dave = 2 members, both present in chk1)
  host.user('sec_s_bob');
  const bobList = await call(host, 'listCheckins', { choirId });
  const bobChk1 = bobList.items.find((i) => i.checkinId === chk1.checkinId);
  assert.deepEqual(bobChk1.stats, {
    totalMembers: 2,
    presentCount: 2,
    leaveCount: 0,
    absentCount: 0,
    scope: 'part',
    partRole: 'S',
  });

  const bobDetail = await call(host, 'getCheckinDetail', { choirId, checkinId: chk1.checkinId });
  assert.equal(bobDetail.ok, true);
  assert.equal(bobDetail.scope, 'part');
  assert.equal(bobDetail.partRole, 'S');
  assert.deepEqual(bobDetail.summary, { totalMembers: 2, presentCount: 2, leaveCount: 0, absentCount: 0 });
  assert.deepEqual(Object.keys(bobDetail.byPart), ['S']);
  assert.equal(bobDetail.members.length, 2);
  assert.ok(bobDetail.members.every((m) => m.partRole === 'S'));
  assert.deepEqual(bobDetail.members.map((m) => m.openId).sort(), ['mem_s_dave', 'sec_s_bob']);

  const bobSummary = await call(host, 'getAttendanceSummary', { choirId });
  assert.equal(bobSummary.ok, true);
  assert.equal(bobSummary.scope, 'part');
  assert.equal(bobSummary.partRole, 'S');
  assert.equal(bobSummary.totalSessions, 3);
  assert.deepEqual(Object.keys(bobSummary.byPart), ['S']);
  assert.equal(bobSummary.members.length, 2);
  assert.ok(bobSummary.members.every((m) => m.partRole === 'S'));
  // Each S member was present in 1 of 3 sessions -> 33%
  assert.equal(bobSummary.overallAttendanceRate, 33);
  assert.equal(bobSummary.byPart.S.attendanceRate, 33);

  // Section leader Carol (A): strictly scoped to part 'A' ONLY (Carol + Frank = 2 members; chk1: Frank present, Carol leave)
  host.user('sec_a_carol');
  const carolDetail = await call(host, 'getCheckinDetail', { choirId, checkinId: chk1.checkinId });
  assert.equal(carolDetail.ok, true);
  assert.equal(carolDetail.scope, 'part');
  assert.equal(carolDetail.partRole, 'A');
  assert.deepEqual(carolDetail.summary, { totalMembers: 2, presentCount: 1, leaveCount: 1, absentCount: 0 });
  assert.deepEqual(Object.keys(carolDetail.byPart), ['A']);
  assert.equal(carolDetail.members.length, 2);
  assert.ok(carolDetail.members.every((m) => m.partRole === 'A'));
  const carolInDetail = carolDetail.members.find((m) => m.openId === 'sec_a_carol');
  assert.equal(carolInDetail.status, 'leave');
  assert.equal(carolInDetail.note, '学校实验课请假');

  const carolSummary = await call(host, 'getAttendanceSummary', { choirId });
  assert.equal(carolSummary.scope, 'part');
  assert.deepEqual(Object.keys(carolSummary.byPart), ['A']);
  assert.equal(carolSummary.members.length, 2);
  // Across 3 sessions: Frank 1/3, Carol 1/3 (plus 1 leave, 1 absent) -> 2 / 6 = 33%
  assert.equal(carolSummary.overallAttendanceRate, 33);

  // Leader Alice: sees all 7 members, all parts (S, A, T, B, unassigned)
  host.user('leader_alice');
  const aliceList = await call(host, 'listCheckins', { choirId });
  const aliceChk1 = aliceList.items.find((i) => i.checkinId === chk1.checkinId);
  assert.deepEqual(aliceChk1.stats, {
    totalMembers: 7,
    presentCount: 3, // Bob, Dave, Frank
    leaveCount: 1,   // Carol
    absentCount: 3,  // Alice, Grace, Eve
    scope: 'choir',
  });

  const aliceDetail = await call(host, 'getCheckinDetail', { choirId, checkinId: chk1.checkinId });
  assert.equal(aliceDetail.ok, true);
  assert.equal(aliceDetail.scope, 'choir');
  assert.equal(aliceDetail.partRole, null);
  assert.deepEqual(aliceDetail.summary, { totalMembers: 7, presentCount: 3, leaveCount: 1, absentCount: 3 });
  assert.deepEqual(Object.keys(aliceDetail.byPart), ['S', 'A', 'T', 'B', 'unassigned']);
  assert.deepEqual(aliceDetail.byPart.S, { totalMembers: 2, presentCount: 2, leaveCount: 0, absentCount: 0, attendanceRate: 100 });
  assert.deepEqual(aliceDetail.byPart.A, { totalMembers: 2, presentCount: 1, leaveCount: 1, absentCount: 0, attendanceRate: 50 });
  assert.deepEqual(aliceDetail.byPart.T, { totalMembers: 1, presentCount: 0, leaveCount: 0, absentCount: 1, attendanceRate: 0 });
  assert.deepEqual(aliceDetail.byPart.B, { totalMembers: 0, presentCount: 0, leaveCount: 0, absentCount: 0, attendanceRate: 0 });
  assert.deepEqual(aliceDetail.byPart.unassigned, { totalMembers: 2, presentCount: 0, leaveCount: 0, absentCount: 2, attendanceRate: 0 });
  assert.equal(aliceDetail.members.length, 7);

  const aliceSummary = await call(host, 'getAttendanceSummary', { choirId, limit: 10 });
  assert.equal(aliceSummary.ok, true);
  assert.equal(aliceSummary.scope, 'choir');
  assert.equal(aliceSummary.partRole, null);
  assert.equal(aliceSummary.totalSessions, 3);
  assert.equal(aliceSummary.members.length, 7);
  // 4 total present records across 7 * 3 = 21 member-sessions -> Math.round(4/21 * 100) = 19
  assert.equal(aliceSummary.overallAttendanceRate, 19);
  assert.deepEqual(Object.keys(aliceSummary.byPart), ['S', 'A', 'T', 'B', 'unassigned']);

  // 7. Security rules cover choir_checkins & choir_checkin_records
  const rules = require('../../docs/wechat/cloudbase-security-rules.json');
  for (const col of ['choir_checkins', 'choir_checkin_records']) {
    assert.deepEqual(rules.database[col], { read: false, write: false }, col);
  }

  // 8. CTO role & multi-leader appointment RBAC
  host.user('cto_owner');
  const ctoChoirRes = await call(host, 'createChoir', {
    name: '红声 CTO 权限测试团',
    alias: '技术总监',
    partRole: 'T',
  });
  assert.equal(ctoChoirRes.ok, true);
  const ctoChoirId = ctoChoirRes.choir.choirId;
  const ctoInvite = ctoChoirRes.choir.inviteCode;

  // Elevate cto_owner membership to 'cto' in DB
  for (const [docId, row] of host.tables.get('choir_members')) {
    if (row.choirId === ctoChoirId && row._openid === 'cto_owner') {
      host.tables.get('choir_members').set(docId, { ...row, role: 'cto' });
    }
  }

  const joinMate = async (openid, alias, partRole) => {
    host.user(openid);
    const res = await call(host, 'joinChoir', { inviteCode: ctoInvite, alias, partRole });
    assert.equal(res.ok, true);
    return res;
  };
  await joinMate('mate_a', '同学A', 'S');
  await joinMate('mate_b', '同学B', 'A');
  await joinMate('mate_c', '同学C', 'T');

  host.user('cto_owner');
  const myCtoChoirs = await call(host, 'listMyChoirs');
  const ctoEntry = myCtoChoirs.items.find((c) => c.choirId === ctoChoirId);
  assert.equal(ctoEntry.role, 'cto');
  assert.equal(ctoEntry.inviteCode, ctoInvite);
  assert.equal((await call(host, 'leaveChoir', { choirId: ctoChoirId })).code, 'LIBRARY_RIGHTS_FORBIDDEN');

  const ctoMembers = (await call(host, 'listChoirMembers', { choirId: ctoChoirId })).items;
  const ctoByAlias = Object.fromEntries(ctoMembers.map((m) => [m.alias, m]));
  assert.equal(ctoByAlias['技术总监'].role, 'cto');

  // CTO promotes two classmates to leader and one to section_leader
  const promA = await call(host, 'setChoirMemberRole', {
    choirId: ctoChoirId,
    memberId: ctoByAlias['同学A'].memberId,
    role: 'leader',
  });
  assert.equal(promA.ok, true);
  assert.equal(promA.member.role, 'leader');

  const promB = await call(host, 'setChoirMemberRole', {
    choirId: ctoChoirId,
    memberId: ctoByAlias['同学B'].memberId,
    role: 'leader',
  });
  assert.equal(promB.ok, true);
  assert.equal(promB.member.role, 'leader');

  const promC = await call(host, 'setChoirMemberRole', {
    choirId: ctoChoirId,
    memberId: ctoByAlias['同学C'].memberId,
    role: 'section_leader',
  });
  assert.equal(promC.ok, true);
  assert.equal(promC.member.role, 'section_leader');

  // CTO has full choir admin privileges: publishChoirScore, createCheckin, getCheckinDetail, markCheckinMember, getAttendanceSummary
  const ctoPub = await call(host, 'publishChoirScore', {
    ...baseScorePayload,
    choirId: ctoChoirId,
    title: 'CTO 发布曲目',
  });
  assert.equal(ctoPub.ok, true);

  const ctoChk = await call(host, 'createCheckin', {
    choirId: ctoChoirId,
    title: 'CTO 发起签到',
    startsAt: new Date(nowMs - 60000).toISOString(),
    endsAt: new Date(nowMs + 3600000).toISOString(),
    location: venue,
  });
  assert.equal(ctoChk.ok, true);

  const ctoMark = await call(host, 'markCheckinMember', {
    choirId: ctoChoirId,
    checkinId: ctoChk.checkin.checkinId,
    targetOpenId: 'mate_a',
    status: 'present',
    note: 'CTO 补签',
  });
  assert.equal(ctoMark.ok, true);

  const ctoDetail = await call(host, 'getCheckinDetail', {
    choirId: ctoChoirId,
    checkinId: ctoChk.checkin.checkinId,
  });
  assert.equal(ctoDetail.ok, true);
  assert.equal(ctoDetail.scope, 'choir');
  assert.equal(ctoDetail.members.length, 4);

  const ctoSummary = await call(host, 'getAttendanceSummary', { choirId: ctoChoirId });
  assert.equal(ctoSummary.ok, true);
  assert.equal(ctoSummary.scope, 'choir');
  assert.equal(ctoSummary.totalSessions, 1);

  // CTO demotes leader B back to member, then re-promotes B to leader for cross-leader RBAC test
  const demoteB = await call(host, 'setChoirMemberRole', {
    choirId: ctoChoirId,
    memberId: ctoByAlias['同学B'].memberId,
    role: 'member',
  });
  assert.equal(demoteB.ok, true);
  assert.equal(demoteB.member.role, 'member');

  // Leader A cannot promote B to leader, cannot demote/revoke CTO or another leader
  host.user('mate_a');
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId: ctoChoirId, memberId: ctoByAlias['同学B'].memberId, role: 'leader' })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId: ctoChoirId, memberId: ctoByAlias['技术总监'].memberId, role: 'member' })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );
  assert.equal(
    (await call(host, 'revokeChoirMember', { choirId: ctoChoirId, memberId: ctoByAlias['技术总监'].memberId })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );

  host.user('cto_owner');
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId: ctoChoirId, memberId: ctoByAlias['同学B'].memberId, role: 'leader' })).ok,
    true,
  );

  host.user('mate_a');
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId: ctoChoirId, memberId: ctoByAlias['同学B'].memberId, role: 'member' })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );
  assert.equal(
    (await call(host, 'revokeChoirMember', { choirId: ctoChoirId, memberId: ctoByAlias['同学B'].memberId })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );

  // CTO can revoke a leader
  host.user('cto_owner');
  assert.equal(
    (await call(host, 'revokeChoirMember', { choirId: ctoChoirId, memberId: ctoByAlias['同学B'].memberId })).ok,
    true,
  );

  console.log('score-library-checkin Node 16 verification passed');
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
