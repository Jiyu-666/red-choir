'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { createLibraryHost } = require('../cloud/score-library.node16.test.cjs');

function attachHomeworkMocks(host, server) {
  const audioPlayers = [];
  const recordedStopPayloads = [];

  server.cloud.getTempFileURL = async ({ fileList }) => ({
    fileList: (fileList || []).map((fileID) => ({
      fileID,
      tempFileURL: server.files.has(fileID)
        ? 'https://temp.dolce.local/' + encodeURIComponent(fileID)
        : '',
      status: server.files.has(fileID) ? 0 : -503003,
    })),
  });

  host.stub.cloud = {
    init() {},
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
    async uploadFile({ cloudPath, filePath }) {
      const buf = host.files.get(String(filePath).replace(/\\/g, '/')) || Buffer.from('ID3-mock-mp3');
      const fileID = 'cloud://dolce-d0g4g643258589ae3.bucket/' + cloudPath;
      server.files.set(fileID, Buffer.from(buf));
      return { fileID };
    },
  };

  let stopCallbacks = [];
  let errorCallbacks = [];
  let startCalls = [];
  host.stub.getRecorderManager = () => ({
    onStop(fn) { if (typeof fn === 'function') stopCallbacks.push(fn); },
    onError(fn) { if (typeof fn === 'function') errorCallbacks.push(fn); },
    start(opts) { startCalls.push(opts); },
    stop() {
      const next = recordedStopPayloads.shift() || {
        tempFilePath: '/wx-user/mock-hw.mp3',
        duration: 14000,
        fileSize: 2048,
      };
      host.files.set(next.tempFilePath, Buffer.from('ID3-mock-recorded-mp3'));
      for (const fn of stopCallbacks) fn(next);
    },
  });

  host.stub.createInnerAudioContext = () => {
    const ctx = {
      src: '',
      played: [],
      stopped: 0,
      destroyed: false,
      _onEnded: [],
      _onStop: [],
      _onError: [],
      onEnded(fn) { this._onEnded.push(fn); },
      onStop(fn) { this._onStop.push(fn); },
      onError(fn) { this._onError.push(fn); },
      play() { this.played.push(this.src); },
      stop() {
        this.stopped += 1;
        for (const fn of this._onStop) fn();
      },
      destroy() { this.destroyed = true; },
    };
    audioPlayers.push(ctx);
    return ctx;
  };

  return {
    audioPlayers,
    startCalls,
    queueRecordedStop(payload) { recordedStopPayloads.push(payload); },
  };
}

test('choir workspace section-leader & audio homework E2E: role assignment, S homework, recording, listening, feedback, A isolation & withdrawal', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  const server = createLibraryHost({ openid: 'leader-1' });
  const media = attachHomeworkMocks(host, server);
  host.bootApp();

  // Optional local profile pre-fills join/create inputs safely
  host.stub.setStorageSync('dolce_user_profile_v1', { nickname: '预设昵称', defaultPart: 'A' });
  const prefillWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  assert.equal(prefillWs.data.joinAlias, '预设昵称');
  assert.equal(prefillWs.data.joinRole, 'A');
  assert.equal(prefillWs.data.createAlias, '预设昵称');

  // 1. Leader creates choir
  const leaderWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  leaderWs.handleCreateNameInput({ detail: { value: '晨光合唱团' } });
  leaderWs.handleCreateAliasInput({ detail: { value: '李团长' } });
  const choir = await leaderWs.handleCreateChoir();
  assert.ok(choir && choir.choirId);
  assert.equal(leaderWs.data.activeTab, 'scores');

  // 2. Members join: S section leader candidate, A section leader candidate, and S singer
  server.user('sec-s-1');
  const sSecWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  sSecWs.handleJoinCodeInput({ detail: { value: choir.inviteCode } });
  sSecWs.handleJoinAliasInput({ detail: { value: '女高声部长' } });
  sSecWs.handleJoinRoleTap({ currentTarget: { dataset: { role: 'S' } } });
  await sSecWs.handleJoinChoir();

  server.user('sec-a-1');
  const aSecWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  aSecWs.handleJoinCodeInput({ detail: { value: choir.inviteCode } });
  aSecWs.handleJoinAliasInput({ detail: { value: '女低声部长' } });
  aSecWs.handleJoinRoleTap({ currentTarget: { dataset: { role: 'A' } } });
  await aSecWs.handleJoinChoir();

  server.user('singer-s-1');
  const sMemberWs = host.loadPage('subpackages/choir/workspace/workspace', { query: {} });
  sMemberWs.handleJoinCodeInput({ detail: { value: choir.inviteCode } });
  sMemberWs.handleJoinAliasInput({ detail: { value: '女高小王' } });
  sMemberWs.handleJoinRoleTap({ currentTarget: { dataset: { role: 'S' } } });
  await sMemberWs.handleJoinChoir();

  // 3. Leader promotes S and A section leaders via workspace members tab
  server.user('leader-1');
  await leaderWs.refreshWorkspaces();
  const sSecMember = leaderWs.data.members.find((m) => m.alias === '女高声部长');
  const aSecMember = leaderWs.data.members.find((m) => m.alias === '女低声部长');
  assert.ok(sSecMember && aSecMember);

  await leaderWs.handleToggleSectionLeader({ currentTarget: { dataset: { id: sSecMember.memberId } } });
  await leaderWs.handleToggleSectionLeader({ currentTarget: { dataset: { id: aSecMember.memberId } } });
  const updatedSSec = leaderWs.data.members.find((m) => m.memberId === sSecMember.memberId);
  assert.equal(updatedSSec.role, 'section_leader');
  assert.equal(updatedSSec.roleBadge, '女高声部长');

  // 4. S section leader loads workspace via ?choirId=..., posts S-only homework
  server.user('sec-s-1');
  const sSecAutoWs = host.loadPage('subpackages/choir/workspace/workspace', { query: { choirId: choir.choirId } });
  await sSecAutoWs.pendingLoad;
  assert.equal(sSecAutoWs.data.activeChoir.role, 'section_leader');
  assert.deepEqual(sSecAutoWs.data.hwTargetParts, ['S']);
  assert.deepEqual(sSecAutoWs.data.members.map((m) => m.alias).sort(), ['女高声部长', '女高小王']);

  sSecAutoWs.handleSwitchTab({ currentTarget: { dataset: { tab: 'homework' } } });
  assert.equal(sSecAutoWs.data.activeTab, 'homework');
  sSecAutoWs.handleHwTitleInput({ detail: { value: '茉莉花 1-16 小节' } });
  sSecAutoWs.handleHwMeasureInput({ detail: { value: '第 1-16 小节' } });
  sSecAutoWs.handleHwDueInput({ detail: { value: '周六排练前' } });
  sSecAutoWs.handleHwNoteInput({ detail: { value: '保持轻声高位' } });
  const assignment = await sSecAutoWs.handleCreateHomework();
  assert.ok(assignment && assignment.assignmentId);
  assert.deepEqual(assignment.targetParts, ['S']);

  // 5. S member sees S homework, records MP3, previews locally, adds note, submits
  server.user('singer-s-1');
  await sMemberWs.refreshWorkspaces();
  assert.equal(sMemberWs.data.assignments.length, 1);
  const hwId = sMemberWs.data.assignments[0].assignmentId;

  media.queueRecordedStop({
    tempFilePath: '/wx-user/singer-s-take1.mp3',
    duration: 15000,
    fileSize: 4096,
  });
  sMemberWs.handleStartRecordHomework({ currentTarget: { dataset: { id: hwId } } });
  assert.equal(sMemberWs.data.recordingAssignmentId, hwId);
  assert.equal(media.startCalls[media.startCalls.length - 1].format, 'mp3');
  sMemberWs.handleStopRecordHomework();
  assert.equal(sMemberWs.data.recordingAssignmentId, '');
  assert.equal(sMemberWs.data.recordedClips[hwId].durationSec, 15);

  sMemberWs.handleTogglePreviewHomework({ currentTarget: { dataset: { id: hwId } } });
  assert.equal(sMemberWs.data.previewPlayingId, hwId);
  assert.equal(media.audioPlayers[0].src, '/wx-user/singer-s-take1.mp3');

  sMemberWs.handleHwSubmitNoteInput({ currentTarget: { dataset: { id: hwId } }, detail: { value: '第 8 小节换气已调整' } });
  const submitRes = await sMemberWs.handleSubmitHomework({ currentTarget: { dataset: { id: hwId } } });
  assert.equal(submitRes.ok, true);
  assert.equal(sMemberWs.data.assignments[0].mySubmission.homeworkId, submitRes.homework.homeworkId);

  // 6. S section leader opens submissions, plays audio via temp URL, leaves feedback
  server.user('sec-s-1');
  await sSecAutoWs.refreshWorkspaces();
  const subs = await sSecAutoWs.handleToggleSubmissions({ currentTarget: { dataset: { id: hwId } } });
  assert.equal(subs.items.length, 1);
  assert.equal(subs.unsubmittedMembers.length, 1);
  assert.equal(subs.unsubmittedMembers[0].alias, '女高声部长');

  const submittedHomeworkId = subs.items[0].homeworkId;
  const playRes = await sSecAutoWs.handlePlaySubmission({ currentTarget: { dataset: { homeworkId: submittedHomeworkId } } });
  assert.equal(playRes.ok, true);
  assert.match(playRes.tempFileURL, /^https:\/\/temp\.dolce\.local\//);
  assert.equal(sSecAutoWs.data.playingHomeworkId, submittedHomeworkId);

  sSecAutoWs.handleFeedbackInput({
    currentTarget: { dataset: { homeworkId: submittedHomeworkId } },
    detail: { value: '音准稳，尾音再收一点' },
  });
  const fbRes = await sSecAutoWs.handleSaveFeedback({
    currentTarget: { dataset: { homeworkId: submittedHomeworkId, assignmentId: hwId } },
  });
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.feedback.text, '音准稳，尾音再收一点');

  // 7. A section leader is blocked from S audio
  server.user('sec-a-1');
  await aSecWs.refreshWorkspaces();
  assert.equal(aSecWs.data.assignments.length, 0);
  const aPlayBlocked = await aSecWs.handlePlaySubmission({ currentTarget: { dataset: { homeworkId: submittedHomeworkId } } });
  assert.equal(aPlayBlocked, null);
  assert.match(aSecWs.data.notice, /无权/);

  // 8. S member sees feedback and can withdraw
  server.user('singer-s-1');
  await sMemberWs.refreshWorkspaces();
  assert.equal(sMemberWs.data.assignments[0].mySubmission.feedback.text, '音准稳，尾音再收一点');
  assert.equal(sMemberWs.data.assignments[0].mySubmission.status, 'reviewed');

  const withdrawRes = await sMemberWs.handleWithdrawHomework({
    currentTarget: { dataset: { id: hwId, homeworkId: submittedHomeworkId } },
  });
  assert.equal(withdrawRes.ok, true);
  assert.equal(sMemberWs.data.assignments[0].mySubmission, null);

  // 9. Unload cleans up InnerAudioContext
  sSecAutoWs.unload();
  sMemberWs.unload();
  assert.ok(media.audioPlayers.every((ctx) => ctx.destroyed === true));
});
