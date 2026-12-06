'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createLibraryHost } = require('./score-library.node16.test.cjs');
const { BUILTIN_CURATED_SEED } = require('../../cloudfunctions/score-library');

const hash = (text) => createHash('sha256').update(text).digest('hex');
const call = (host, action, fields = {}) => host.handler({ action, ...fields });

function createHomeworkHost(options = {}) {
  const host = createLibraryHost(options);
  const mediaChecks = [];
  host.cloud.getTempFileURL = async ({ fileList }) => ({
    fileList: (fileList || []).map((fileID) => ({
      fileID,
      tempFileURL: host.files.has(fileID)
        ? 'https://temp.dolce.local/' + encodeURIComponent(fileID)
        : '',
      status: host.files.has(fileID) ? 0 : -503003,
    })),
  });
  if (!options.disableMediaCheck && host.cloud.openapi && host.cloud.openapi.security) {
    host.cloud.openapi.security.mediaCheckAsync = async (args) => {
      mediaChecks.push(args);
      return { errCode: 0, traceId: 'trace-' + mediaChecks.length };
    };
  }
  host.mediaChecks = mediaChecks;
  return host;
}

async function run() {
  const host = createHomeworkHost({ openid: 'leader_alice', autoQuarantineThreshold: 2 });

  // 1. Create choir (leader has no partRole so leader isn't counted in S/A/T/B section lists) & join members
  const created = await call(host, 'createChoir', { name: '红声排练团', alias: '张团长', partRole: null });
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
  await joinUser('mem_null_eve', '待定Eve', null);
  await joinUser('mem_a_frank', '女低Frank', 'A');

  // 2. Leader promotes section leaders (requires valid partRole)
  host.user('leader_alice');
  const allMembers = (await call(host, 'listChoirMembers', { choirId })).items;
  assert.equal(allMembers.length, 6);
  const byAlias = Object.fromEntries(allMembers.map((m) => [m.alias, m]));

  // Non-leader cannot set member roles
  host.user('mem_s_dave');
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId, memberId: byAlias['女高组长Bob'].memberId, role: 'section_leader' })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );

  // Leader cannot change own role
  host.user('leader_alice');
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId, memberId: byAlias['张团长'].memberId, role: 'member' })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );

  // Promoting Eve (partRole: null) without partRole fails LIBRARY_INVALID_SCORE
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId, memberId: byAlias['待定Eve'].memberId, role: 'section_leader' })).code,
    'LIBRARY_INVALID_SCORE',
  );

  // Promoting Eve with explicit partRole 'T' succeeds, then demoting back to member succeeds
  const evePromoted = await call(host, 'setChoirMemberRole', {
    choirId,
    memberId: byAlias['待定Eve'].memberId,
    role: 'section_leader',
    partRole: 'T',
  });
  assert.equal(evePromoted.ok, true);
  assert.equal(evePromoted.member.role, 'section_leader');
  assert.equal(evePromoted.member.partRole, 'T');

  const eveDemoted = await call(host, 'setChoirMemberRole', {
    choirId,
    memberId: byAlias['待定Eve'].memberId,
    role: 'member',
  });
  assert.equal(eveDemoted.ok, true);
  assert.equal(eveDemoted.member.role, 'member');
  assert.equal(eveDemoted.member.partRole, 'T');

  // Promote Bob (S) and Carol (A) to section_leader
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId, memberId: byAlias['女高组长Bob'].memberId, role: 'section_leader' })).ok,
    true,
  );
  assert.equal(
    (await call(host, 'setChoirMemberRole', { choirId, memberId: byAlias['女低组长Carol'].memberId, role: 'section_leader' })).ok,
    true,
  );

  // 3. listChoirMembers RBAC scoping
  host.user('sec_s_bob');
  const bobRoster = await call(host, 'listChoirMembers', { choirId });
  assert.equal(bobRoster.ok, true);
  assert.deepEqual(bobRoster.items.map((m) => m.alias).sort(), ['女高Dave', '女高组长Bob']);
  assert.ok(bobRoster.items.every((m) => m.partRole === 'S' && !('_openid' in m)));

  host.user('mem_s_dave');
  assert.equal((await call(host, 'listChoirMembers', { choirId })).code, 'LIBRARY_RIGHTS_FORBIDDEN');

  // 4. createHomeworkAssignment RBAC, moderation & closeHomeworkAssignment
  assert.equal(
    (await call(host, 'createHomeworkAssignment', { choirId, title: '越权作业' })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );

  host.user('sec_s_bob');
  assert.equal(
    (await call(host, 'createHomeworkAssignment', { choirId, title: '跨声部作业', targetParts: ['A'] })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );
  assert.equal(
    (await call(host, 'createHomeworkAssignment', { choirId, title: '混合声部作业', targetParts: ['S', 'A'] })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );
  assert.equal(
    (await call(host, 'createHomeworkAssignment', { choirId, title: '[RISKY] 违规标题' })).code,
    'LIBRARY_MODERATION_REJECTED',
  );
  assert.equal(
    (await call(host, 'createHomeworkAssignment', { choirId, title: '正常标题', note: '[RISKY] 违规说明' })).code,
    'LIBRARY_MODERATION_REJECTED',
  );

  const hwSRes = await call(host, 'createHomeworkAssignment', {
    choirId,
    title: '身骑白马女高专项',
    measureRange: '1-16 小节',
    note: '注意弱起与连音线',
    dueText: '本周五晚',
    targetParts: ['S'],
  });
  assert.equal(hwSRes.ok, true);
  const hwSId = hwSRes.assignment.assignmentId;
  assert.deepEqual(hwSRes.assignment.targetParts, ['S']);

  host.user('leader_alice');
  const hwSATRes = await call(host, 'createHomeworkAssignment', {
    choirId,
    title: '欢乐颂三声部抽查',
    measureRange: '1-8 小节',
    targetParts: ['S', 'A', 'T'],
  });
  assert.equal(hwSATRes.ok, true);
  const hwSATId = hwSATRes.assignment.assignmentId;

  // Carol (A) sees hwSAT, NOT hwS; Carol cannot close leader's hwSAT
  host.user('sec_a_carol');
  const carolAssignments = await call(host, 'listHomeworkAssignments', { choirId });
  assert.deepEqual(carolAssignments.items.map((a) => a.assignmentId), [hwSATId]);
  assert.equal((await call(host, 'closeHomeworkAssignment', { choirId, assignmentId: hwSATId })).code, 'LIBRARY_RIGHTS_FORBIDDEN');

  // 5. reserveHomeworkUpload + tampering rejection + submitHomework + re-submit old file deletion
  // Carol (A) cannot reserve on S-only assignment hwSId
  assert.equal(
    (await call(host, 'reserveHomeworkUpload', { choirId, assignmentId: hwSId, byteSize: 4096, durationSec: 12, ext: 'mp3' })).code,
    'LIBRARY_RIGHTS_FORBIDDEN',
  );

  host.user('mem_s_dave');
  assert.equal(
    (await call(host, 'reserveHomeworkUpload', { choirId, assignmentId: hwSATId, byteSize: 0, durationSec: 12, ext: 'mp3' })).code,
    'LIBRARY_INVALID_SCORE',
  );
  assert.equal(
    (await call(host, 'reserveHomeworkUpload', { choirId, assignmentId: hwSATId, byteSize: 3 * 1024 * 1024 + 1, durationSec: 12, ext: 'mp3' })).code,
    'LIBRARY_SCORE_TOO_LARGE',
  );
  assert.equal(
    (await call(host, 'reserveHomeworkUpload', { choirId, assignmentId: hwSATId, byteSize: 2048, durationSec: 241, ext: 'mp3' })).code,
    'LIBRARY_INVALID_SCORE',
  );
  assert.equal(
    (await call(host, 'reserveHomeworkUpload', { choirId, assignmentId: hwSATId, byteSize: 2048, durationSec: 12, ext: 'wav' })).code,
    'LIBRARY_INVALID_SCORE',
  );

  const resv1 = await call(host, 'reserveHomeworkUpload', {
    choirId, assignmentId: hwSATId, byteSize: 4096, durationSec: 18, ext: 'mp3',
  });
  assert.equal(resv1.ok, true);
  assert.match(resv1.cloudPath, new RegExp(`^choir-homework/${choirId}/${hwSATId}/mem_s_dave/[a-f0-9]{32}\\.mp3$`));

  const fakeUpload = await host.cloud.uploadFile({
    cloudPath: `choir-homework/${choirId}/${hwSATId}/mem_s_dave/deadbeefdeadbeefdeadbeefdeadbeef.mp3`,
    fileContent: Buffer.from('ID3-fake-tamper'),
  });
  assert.equal(
    (await call(host, 'submitHomework', {
      choirId,
      assignmentId: hwSATId,
      uploadToken: resv1.uploadToken,
      audioFileID: fakeUpload.fileID,
      durationSec: 18,
      byteSize: 4096,
    })).code,
    'LIBRARY_STORAGE_FORBIDDEN',
  );

  const realUpload1 = await host.cloud.uploadFile({
    cloudPath: resv1.cloudPath,
    fileContent: Buffer.from('ID3-dave-audio-v1'),
  });

  // Moderation blocks risky note
  assert.equal(
    (await call(host, 'submitHomework', {
      choirId,
      assignmentId: hwSATId,
      uploadToken: resv1.uploadToken,
      audioFileID: realUpload1.fileID,
      durationSec: 18,
      byteSize: 4096,
      note: '[RISKY] 违规备注',
    })).code,
    'LIBRARY_MODERATION_REJECTED',
  );

  const sub1 = await call(host, 'submitHomework', {
    choirId,
    assignmentId: hwSATId,
    uploadToken: resv1.uploadToken,
    audioFileID: realUpload1.fileID,
    durationSec: 18,
    byteSize: 4096,
    note: '第一遍提交',
  });
  assert.equal(sub1.ok, true);
  const daveHwId = sub1.homework.homeworkId;
  assert.equal(host.mediaChecks.length, 1);
  assert.equal(host.tables.get('choir_homework').get(daveHwId).audioAuditStatus, 'pending');

  // Re-using same reservation token fails
  assert.equal(
    (await call(host, 'submitHomework', {
      choirId,
      assignmentId: hwSATId,
      uploadToken: resv1.uploadToken,
      audioFileID: realUpload1.fileID,
      durationSec: 18,
      byteSize: 4096,
    })).code,
    'LIBRARY_STORAGE_FORBIDDEN',
  );

  // Re-submitting deletes old audioFileID from storage
  const resv2 = await call(host, 'reserveHomeworkUpload', {
    choirId, assignmentId: hwSATId, byteSize: 5120, durationSec: 22, ext: 'm4a',
  });
  const realUpload2 = await host.cloud.uploadFile({
    cloudPath: resv2.cloudPath,
    fileContent: Buffer.from('m4a-dave-audio-v2'),
  });
  const sub2 = await call(host, 'submitHomework', {
    choirId,
    assignmentId: hwSATId,
    uploadToken: resv2.uploadToken,
    audioFileID: realUpload2.fileID,
    durationSec: 22,
    byteSize: 5120,
    note: '重录第二遍',
  });
  assert.equal(sub2.ok, true);
  assert.equal(sub2.homework.homeworkId, daveHwId);
  assert.equal(host.files.has(realUpload1.fileID), false);
  assert.ok(host.deletes.includes(realUpload1.fileID));
  assert.equal(host.files.has(realUpload2.fileID), true);

  // Also have Frank (A) submit on hwSATId so cross-part isolation is tested
  host.user('mem_a_frank');
  const frankResv = await call(host, 'reserveHomeworkUpload', {
    choirId, assignmentId: hwSATId, byteSize: 3072, durationSec: 10, ext: 'aac',
  });
  const frankFile = await host.cloud.uploadFile({
    cloudPath: frankResv.cloudPath,
    fileContent: Buffer.from('aac-frank-audio'),
  });
  const frankSub = await call(host, 'submitHomework', {
    choirId,
    assignmentId: hwSATId,
    uploadToken: frankResv.uploadToken,
    audioFileID: frankFile.fileID,
    durationSec: 10,
    byteSize: 3072,
  });
  assert.equal(frankSub.ok, true);
  const frankHwId = frankSub.homework.homeworkId;

  // 6. listHomeworkSubmissions, getHomeworkAudioUrl, reviewHomework RBAC & privacy
  host.user('mem_s_dave');
  const daveList = await call(host, 'listHomeworkSubmissions', { choirId, assignmentId: hwSATId });
  assert.equal(daveList.ok, true);
  assert.equal(daveList.items.length, 1);
  assert.equal(daveList.items[0].homeworkId, daveHwId);
  assert.deepEqual(daveList.unsubmittedMembers, []);
  assert.equal('_openid' in daveList.items[0], false);
  assert.equal('audioFileID' in daveList.items[0], false);
  assert.equal((await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: frankHwId })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: daveHwId })).ok, true);
  assert.equal((await call(host, 'reviewHomework', { choirId, homeworkId: daveHwId, feedbackText: '自评' })).code, 'LIBRARY_RIGHTS_FORBIDDEN');

  // Carol (A section_leader) sees ONLY A submissions & A unsubmitted, blocked from S audio & review
  host.user('sec_a_carol');
  const carolSubs = await call(host, 'listHomeworkSubmissions', { choirId, assignmentId: hwSATId });
  assert.deepEqual(carolSubs.items.map((i) => i.homeworkId), [frankHwId]);
  assert.deepEqual(carolSubs.unsubmittedMembers.map((m) => m.alias), ['女低组长Carol']);
  assert.equal((await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: daveHwId })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'reviewHomework', { choirId, homeworkId: daveHwId, feedbackText: '越权点评' })).code, 'LIBRARY_RIGHTS_FORBIDDEN');
  assert.equal((await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: frankHwId })).ok, true);

  // Bob (S section_leader) sees ONLY S submissions, listens & reviews Dave's homework
  host.user('sec_s_bob');
  const bobSubs = await call(host, 'listHomeworkSubmissions', { choirId, assignmentId: hwSATId });
  assert.deepEqual(bobSubs.items.map((i) => i.homeworkId), [daveHwId]);
  assert.deepEqual(bobSubs.unsubmittedMembers.map((m) => m.alias), ['女高组长Bob']);
  const bobAudio = await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: daveHwId });
  assert.equal(bobAudio.ok, true);
  assert.match(bobAudio.tempFileURL, /^https:\/\/temp\.dolce\.local\//);

  assert.equal(
    (await call(host, 'reviewHomework', { choirId, homeworkId: daveHwId, feedbackText: '[RISKY] 违规点评' })).code,
    'LIBRARY_MODERATION_REJECTED',
  );
  const reviewed = await call(host, 'reviewHomework', {
    choirId,
    homeworkId: daveHwId,
    feedbackText: '第 5 小节气口再稳一点',
  });
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.status, 'reviewed');
  assert.equal(reviewed.feedback.byRole, 'section_leader');

  // Leader sees all submissions & all unsubmitted members + scoped submittedCount
  host.user('leader_alice');
  const leaderSubs = await call(host, 'listHomeworkSubmissions', { choirId, assignmentId: hwSATId });
  assert.equal(leaderSubs.items.length, 2);
  assert.equal((await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: daveHwId })).ok, true);
  assert.equal((await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: frankHwId })).ok, true);
  const leaderAssignments = await call(host, 'listHomeworkAssignments', { choirId });
  const leaderSatSummary = leaderAssignments.items.find((a) => a.assignmentId === hwSATId);
  assert.equal(leaderSatSummary.submittedCount, 2);

  host.user('sec_s_bob');
  const bobAssignments = await call(host, 'listHomeworkAssignments', { choirId });
  assert.equal(bobAssignments.items.find((a) => a.assignmentId === hwSATId).submittedCount, 1);

  // Section leader Bob closes hwSId (created by Bob)
  assert.equal((await call(host, 'closeHomeworkAssignment', { choirId, assignmentId: hwSId })).ok, true);
  host.user('mem_s_dave');
  assert.equal(
    (await call(host, 'reserveHomeworkUpload', { choirId, assignmentId: hwSId, byteSize: 2048, durationSec: 10 })).code,
    'LIBRARY_RIGHTS_REVOKED',
  );

  // 7. Expiry check cleans up audio file and rejects with LIBRARY_SHARE_EXPIRED
  const hwTable = host.tables.get('choir_homework');
  const frankRow = hwTable.get(frankHwId);
  hwTable.set(frankHwId, { ...frankRow, expiresAt: new Date(Date.now() - 1000).toISOString() });
  host.user('mem_a_frank');
  assert.equal((await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: frankHwId })).code, 'LIBRARY_SHARE_EXPIRED');
  assert.equal(host.files.has(frankFile.fileID), false);

  // 8. Withdraw homework deletes cloud file & blocks subsequent audio URL
  host.user('mem_s_dave');
  const withdrawn = await call(host, 'withdrawHomework', { choirId, homeworkId: daveHwId });
  assert.equal(withdrawn.ok, true);
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(host.files.has(realUpload2.fileID), false);
  host.user('sec_s_bob');
  assert.equal((await call(host, 'getHomeworkAudioUrl', { choirId, homeworkId: daveHwId })).code, 'LIBRARY_RIGHTS_REVOKED');

  // 9. Graceful fallback when mediaCheckAsync is unavailable
  const noModHost = createHomeworkHost({ openid: 'l2', disableMediaCheck: true });
  const c2 = await call(noModHost, 'createChoir', { name: '无异步审音团', partRole: 'S' });
  const a2 = await call(noModHost, 'createHomeworkAssignment', { choirId: c2.choir.choirId, title: '测试曲目' });
  const r2 = await call(noModHost, 'reserveHomeworkUpload', {
    choirId: c2.choir.choirId, assignmentId: a2.assignment.assignmentId, byteSize: 1024, durationSec: 5,
  });
  const f2 = await noModHost.cloud.uploadFile({ cloudPath: r2.cloudPath, fileContent: Buffer.from('ID3-no-media-check') });
  const s2 = await call(noModHost, 'submitHomework', {
    choirId: c2.choir.choirId, assignmentId: a2.assignment.assignmentId,
    uploadToken: r2.uploadToken, audioFileID: f2.fileID, durationSec: 5, byteSize: 1024,
  });
  assert.equal(s2.ok, true);
  assert.equal(noModHost.tables.get('choir_homework').get(s2.homework.homeworkId).audioAuditStatus, 'skipped');

  // 10. reportAbuse on choir_homework never calls msgSecCheck and auto-quarantine deletes audio file
  const modBefore = noModHost.moderationCalls.length;
  noModHost.user('rep1');
  const rpt1 = await call(noModHost, 'reportAbuse', {
    targetType: 'choir_homework', targetId: s2.homework.homeworkId, choirId: c2.choir.choirId,
    reasonCode: 'harassment', detail: '[RISKY] quoted abuse',
  });
  assert.equal(rpt1.ok, true);
  assert.equal(noModHost.moderationCalls.length, modBefore);
  noModHost.user('rep2');
  const rpt2 = await call(noModHost, 'reportAbuse', {
    targetType: 'choir_homework', targetId: s2.homework.homeworkId, choirId: c2.choir.choirId,
    reasonCode: 'harassment',
  });
  assert.equal(rpt2.targetStatus, 'active');
  noModHost.user('rep3');
  const rpt3 = await call(noModHost, 'reportAbuse', {
    targetType: 'choir_homework', targetId: s2.homework.homeworkId, choirId: c2.choir.choirId,
    reasonCode: 'harassment',
  });
  assert.equal(rpt3.targetStatus, 'takedown');
  assert.equal(noModHost.files.has(f2.fileID), false);

  // 11. syncUpsertUserScore still strictly rejects audio payloads
  const seed = BUILTIN_CURATED_SEED.find((item) => item.slug === 'ode-to-joy');
  const rev = hash(seed.xmlInline);
  assert.equal(
    (await call(host, 'syncUpsertUserScore', {
      localId: 'imp-audio-leak',
      title: 'Leak Test',
      revision: rev,
      xmlInline: seed.xmlInline,
      audioFileID: 'cloud://test/foo.mp3',
      licenseSource: 'original_cc0',
      visibility: 'private_local',
      allowForwardAndBackup: true,
      allowVectorPdfExport: true,
      contentStatus: 'active',
    })).code,
    'LIBRARY_AUDIO_FORBIDDEN',
  );

  // 12. Security rules cover announcements, choir_assignments, choir_homework & storage isolation
  const rules = require('../../docs/wechat/cloudbase-security-rules.json');
  for (const col of ['announcements', 'choir_assignments', 'choir_homework']) {
    assert.deepEqual(rules.database[col], { read: false, write: false }, col);
  }
  const canRead = new Function('auth', 'resource', 'return ' + rules.storage.read);
  const canWrite = new Function('auth', 'resource', 'return ' + rules.storage.write);
  const validHwPath = 'choir-homework/choir-1/hw-1/alice/' + 'a'.repeat(32) + '.mp3';
  assert.equal(canRead({ openid: 'alice' }, { path: validHwPath, openid: 'alice' }), false);
  assert.equal(canWrite({ openid: 'alice' }, { path: validHwPath, openid: 'alice' }), true);
  assert.equal(canWrite({ openid: 'bob' }, { path: validHwPath, openid: 'alice' }), false);
  assert.equal(canRead({ openid: 'bob' }, { path: validHwPath, openid: 'alice' }), false);
  assert.equal(canWrite({ openid: 'alice' }, { path: 'choir-scores/choir-1/s1/rev.xml', openid: 'alice' }), false);
  assert.equal(canWrite(null, { path: validHwPath, openid: 'alice' }), false);
  assert.doesNotMatch(rules.storage.write, /\(\?:/, 'CloudBase rule parser rejects non-capturing groups');

  console.log('score-library-homework Node 16 verification passed');
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
