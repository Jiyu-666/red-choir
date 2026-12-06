/**
 * 练唱页生命周期回归：宿主缺少 wx.getRecorderManager / wx.createWebAudioContext 时
 * 页面必须仍然渲染（branding 落地、简谱可见），并把能力缺失如实降级为提示，
 * 而不是在 onLoad 抛异常导致整页白屏。
 *
 * 该用例来自实际缺陷：预览环境无 getRecorderManager，onLoad 内联创建录音器抛错，
 * setData 未执行 → 页面空白。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');

const MINIPROGRAM = path.join(__dirname, '..', '..', 'miniprogram');
const PRACTICE_PAGE = path.join(MINIPROGRAM, 'subpackages', 'score', 'workbench', 'workbench.js');
const branding = require(path.join(MINIPROGRAM, 'config', 'branding.js'));

/** 构造一个最小宿主：只提供页面渲染必需的接口，故意不提供录音与音频接口。 */
function loadPracticePage(wxStub) {
  let captured = null;
  const calls = [];

  global.wx = new Proxy(wxStub, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return undefined;
    },
  });
  global.getApp = () => ({
    globalData: { branding, lastPractice: null },
  });
  global.Page = (config) => { captured = config; };

  delete require.cache[require.resolve(PRACTICE_PAGE)];
  require(PRACTICE_PAGE);

  // 模拟小程序页面实例：setData 合并到 data
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch, callback) {
    Object.assign(this.data, patch);
    callback?.();
    calls.push(patch);
  };
  return { page, calls };
}

test('缺少录音接口时 onLoad 不抛异常，且页面数据完整', () => {
  const { page } = loadPracticePage({});
  assert.doesNotThrow(() => page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' }));

  assert.ok(page.data.branding, 'branding 必须落地，否则整页 wx:if 渲染为空');
  assert.equal(page.data.songTitle.length > 0, true);
  assert.ok(page.data.scoreRows.length > 0, '简谱行必须生成');
  assert.equal(page.data.roleName, '女高音 S');
  assert.equal(page.data.micSupported, false);
  assert.equal(page.data.hasPiano, false);
  assert.equal(page.data.mixMode, 'solo');
  assert.ok(page.data.notice.length > 0, '能力缺失必须给出可见提示');
});

test('缺少录音接口时页面不创建录音器，也不阻塞看谱', () => {
  const { page } = loadPracticePage({});
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'B' });
  assert.equal(page.recorder, null, '录音器必须懒创建');
  assert.equal(page.role, 'B');
  // 低音声部首音低于 C4，应带下点
  const first = page.data.scoreRows[0].notes[0];
  assert.equal(first.dotsBelow >= 1, true);
});

test('无录音接口时点击开始进入跟谱演示：走时间线但不采集、不评分', async () => {
  const redirects = [];
  const { page } = loadPracticePage({ redirectTo: ({ url }) => redirects.push(url) });
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  await page.handleStart();

  assert.equal(page.data.phase, 'leadin');
  assert.equal(page.data.demoMode, true);
  assert.equal(page.recorder, null, '演示模式不得尝试创建录音器');
  assert.equal(page.comparison, null, '演示模式不得生成评分对象');

  page.handleStop();
  assert.equal(redirects.length, 0, '演示结束不得跳转到总结页（无成绩可信）');
  assert.equal(page.data.phase, 'ready');
  assert.ok(page.data.notice.length > 0);
});

test('宿主提供录音接口时进入预备态并调度起音', async () => {
  const started = [];
  const stops = [];
  const redirects = [];
  const handlers = {};
  const manager = {
    onFrameRecorded(fn) { handlers.frame = fn; },
    onError(fn) { handlers.error = fn; },
    onInterruptionBegin(fn) { handlers.interrupt = fn; },
    onStop(fn) { handlers.stop = fn; },
    start(options) { started.push(options); },
    stop() { stops.push(1); },
  };
  const wxStub = {
    getRecorderManager: () => manager,
    authorize: ({ success }) => success && success(),
    setNavigationBarTitle: () => {},
    openSetting: () => {},
    redirectTo: ({ url }) => redirects.push(url),
  };
  const { page } = loadPracticePage(wxStub);
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  assert.equal(page.data.micSupported, true);

  await page.handleStart();
  assert.equal(page.data.phase, 'leadin');
  assert.equal(started.length, 1);
  // 请求参数必须是未压缩 PCM 单声道，且 frameSize 对应 1024 样本
  assert.equal(started[0].format, 'PCM');
  assert.equal(started[0].sampleRate, 16000);
  assert.equal(started[0].numberOfChannels, 1);
  assert.equal(started[0].frameSize, 2);

  // 结束练习：无分析数据时覆盖率 0，进入总结页且不产生音准结论
  page.handleStop();
  assert.equal(stops.length, 1);
  assert.equal(redirects.length, 1);
  assert.equal(redirects[0], '/subpackages/practice/result/result');
});

test('关闭音准反馈后保持跟谱练唱，且不请求麦克风', async () => {
  const { page } = loadPracticePage({
    getRecorderManager: () => assert.fail('关闭反馈时不得创建录音器'),
    authorize: () => assert.fail('关闭反馈时不得请求录音权限'),
  });
  page.onLoad({ mode: 'practice', role: 'A' });
  page.toggleFeedback({ detail: { value: false } });
  await page.handleStart();
  assert.equal(page.data.phase, 'leadin');
  assert.equal(page.recorder, null);
  assert.equal(page.comparison, null);
  page.handleStop();
  page.toggleFeedback({ detail: { value: true } });
  assert.equal(page.data.demoMode, false);
});

test('导入曲走 vendor 计划：起音、预备拍、结束均不依赖内置 this.song', async () => {
  const fs = require('node:fs');
  const { songFromMusicXml, confirmMapping } = require(path.join(MINIPROGRAM, 'utils', 'songmodel.js'));
  const xml = fs.readFileSync(
    path.join(__dirname, '..', '..', 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8',
  );
  const model0 = songFromMusicXml(xml, {});
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = model0.lanes.find((l) => l.partId === role)
      || model0.lanes[['S', 'A', 'T', 'B'].indexOf(role)];
    return Object.assign({}, lane, { role, name: role, confirmed: true });
  });
  const model = confirmMapping(model0, bindings);

  const redirects = [];
  const { page } = loadPracticePage({
    getStorageSync: (key) => (key === 'song:' + model.id ? { fileBacked: false, model } : null),
    setNavigationBarTitle: () => {},
    redirectTo: ({ url }) => redirects.push(url),
    openSetting: () => {},
  });

  assert.doesNotThrow(() => page.onLoad({ mode: 'practice', songId: model.id, role: 'S' }));
  assert.equal(page.model.xml, model.xml);
  assert.equal(page.songId, model.id);
  assert.equal(page.data.songTitle, model.title);
  assert.ok(page.data.scoreRows.length > 0, '导入曲必须生成简谱行');
  assert.equal(typeof page.firstPitch, 'number');

  // 注入可用的假音频引擎，直接捕获起音与预备拍，覆盖原先 this.song 崩溃点
  const tones = [];
  const clicks = [];
  page.engine = {
    available: true,
    now: () => 0,
    playTone: (midi) => tones.push(midi),
    playClick: () => clicks.push(1),
    close: () => {},
  };
  assert.doesNotThrow(() => page.handleCue());
  assert.deepEqual(tones, [page.firstPitch]);

  await page.handleStart(); // 无录音接口 → 演示态，仍走起音/预备拍调度
  assert.equal(page.data.phase, 'leadin');
  assert.equal(tones[1], page.firstPitch, '预备起音必须取导入曲首音');
  assert.equal(clicks.length, page.beatsPerMeasure, '预备拍数 = 每小节拍数');

  assert.doesNotThrow(() => page.handleStop());
  assert.equal(redirects.length, 0, '演示态不得产出成绩');
  assert.equal(page.data.phase, 'ready');
});

test('BPM 联动重建计划、两个开关独立、开始后设置冻结', async () => {
  const { page } = loadPracticePage({
    setNavigationBarTitle: () => {},
    redirectTo: () => {},
    openSetting: () => {},
  });
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  const baseDuration = page.plan.durationSeconds;
  const baseClicks = page.clicks.length;

  // 速度翻倍 → 秒线减半，谱面与节拍点仍存在
  page.handleBpmInput({ detail: { value: 180 } });
  assert.equal(page.data.bpm, 180);
  assert.ok(Math.abs(page.plan.durationSeconds - baseDuration / 2) < 1e-6);
  assert.ok(page.data.scoreRows.length > 0);
  assert.equal(page.clicks.length, baseClicks, '节拍点数由拍数决定，不随速度改变');
  // 示例曲首段 90 BPM ×2 = 180 BPM，第二拍应落在 1/3 秒
  assert.ok(Math.abs(page.clicks[1].seconds - 1 / 3) < 1e-6, '拍点秒线必须随速度缩放');

  page.toggleMetronome();
  assert.equal(page.data.metronomeOn, true);
  assert.equal(page.data.pianoOn, false, '节拍器与钢琴跟唱相互独立');
  page.togglePiano();
  assert.equal(page.data.pianoOn, false, '采样不可用时不得静默开启');
  assert.ok(page.data.notice.length > 0);

  await page.handleStart();
  assert.equal(page.data.settingsLocked, true);
  const lockedBpm = page.data.bpm;
  page.handleBpmInput({ detail: { value: 90 } });
  assert.equal(page.data.bpm, lockedBpm, '本次尝试期间计划必须冻结');

  page.handleStop();
  assert.equal(page.data.settingsLocked, false);
});

test('练唱页「四声部总谱」入口带上当前曲目与声部', () => {
  const urls = [];
  const { page } = loadPracticePage({ navigateTo: ({ url }) => urls.push(url) });
  page.onLoad({ mode: 'practice', songId: 'demo', role: 'T' });
  page.handleScore();
  assert.deepEqual(urls, []);
  assert.equal(page.data.mode, 'view');
  assert.equal(page.data.songId, 'demo-jasmine-flower');
  assert.equal(page.highlightRole, 'T', '应高亮当前声部');
});

test('录音器 onError 回调降级为权限提示', () => {
  const handlers = {};
  const manager = {
    onFrameRecorded(fn) { handlers.frame = fn; },
    onError(fn) { handlers.error = fn; },
    onInterruptionBegin(fn) { handlers.interrupt = fn; },
    onStop(fn) { handlers.stop = fn; },
    start() {},
    stop() {},
  };
  const { page } = loadPracticePage({
    getRecorderManager: () => manager,
    authorize: ({ success }) => success && success(),
    setNavigationBarTitle: () => {},
    openSetting: () => {},
  });
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  page.ensureRecorder();
  handlers.error({ errMsg: 'operateRecorder:fail auth denied' });
  assert.equal(page.data.phase, 'denied');
  assert.ok(page.data.phaseText.length > 0);
});

test('导入曲谱首 tempo=60：界面 BPM、调度倍率与总谱用同一份校正计划（WX-01 缺陷 2）', () => {
  const fs = require('node:fs');
  const { songFromMusicXml, confirmMapping } = require(path.join(MINIPROGRAM, 'utils', 'songmodel.js'));
  const xml = fs.readFileSync(
    path.join(__dirname, '..', '..', 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8',
  ).replace('</attributes>', '</attributes><sound tempo="60"/>');
  const model0 = songFromMusicXml(xml, {});
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = model0.lanes.find((l) => l.partId === role);
    return Object.assign({}, lane, { role, name: role, confirmed: true });
  });
  const confirmed = confirmMapping(model0, bindings);
  // 模拟旧版缺陷写入的错误 meta（90 且假定）已保存在库里
  const stale = Object.assign({}, confirmed, {
    meta: Object.assign({}, confirmed.meta, { bpmDefault: 90, bpmAssumed: true }),
  });
  const storage = new Map([['song:' + stale.id, { fileBacked: false, model: stale }]]);

  const { page } = loadPracticePage({
    getStorageSync: (key) => (storage.has(key) ? storage.get(key) : null),
    setStorageSync: (key, value) => storage.set(key, value),
    setNavigationBarTitle: () => {},
    redirectTo: () => {},
    openSetting: () => {},
  });
  page.onLoad({ mode: 'practice', songId: stale.id, role: 'S' });

  assert.equal(page.plan.bpmDefault, 60, '计划基准 BPM 为谱面 60');
  assert.equal(page.data.bpm, 60, '界面 BPM 控件必须来自同一份计划，而不是过期 meta');
  assert.equal(page.data.bpmAssumed, false, '谱面写了速度，界面不得再标假定');
  assert.ok(Math.abs(page.plan.durationSeconds - 4) < 1e-9, '调度时间线 4 拍 4 秒');

  // 调度倍率同源：把 BPM 设为 120（= 60×2）重建计划，时长应折半
  page.bpm = 120;
  page.rebuildPlan();
  assert.ok(Math.abs(page.plan.durationSeconds - 2) < 1e-9, '120 BPM 后 4 拍 2 秒');

  // 重开后过期的 meta 应回写为校正读数（选曲页副标题随之自愈）
  const healed = storage.get('song:' + stale.id).model;
  assert.equal(healed.meta.bpmDefault, 60, '过期 meta 应被校正并持久化');
  assert.equal(healed.meta.bpmAssumed, false);
});

function loadPageModule(relPath, wxStub, appState) {
  let captured = null;
  const appObj = appState || { globalData: { branding, lastPractice: null } };
  global.wx = new Proxy(wxStub || {}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return undefined;
    },
  });
  global.getApp = () => appObj;
  global.Page = (config) => { captured = config; };
  const abs = path.join(MINIPROGRAM, relPath);
  delete require.cache[require.resolve(abs)];
  require(abs);
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch, callback) {
    Object.assign(this.data, patch);
    callback?.();
  };
  return { page, appObj };
}

function buildMultiTempoIntroXml() {
  const partList = [
    '<score-part id="P_PIANO"><part-name>Piano</part-name></score-part>',
    '<score-part id="P_S"><part-name>S</part-name></score-part>',
    '<score-part id="P_A"><part-name>A</part-name></score-part>',
    '<score-part id="P_T"><part-name>T</part-name></score-part>',
    '<score-part id="P_B"><part-name>B</part-name></score-part>',
  ];
  const parts = [
    { id: 'P_PIANO', isPiano: true, step: 'C', oct: 4 },
    { id: 'P_S', isPiano: false, step: 'C', oct: 5 },
    { id: 'P_A', isPiano: false, step: 'G', oct: 4 },
    { id: 'P_T', isPiano: false, step: 'E', oct: 4 },
    { id: 'P_B', isPiano: false, step: 'C', oct: 3 },
  ];
  const partsXml = parts.map((p) => {
    const measures = [];
    for (let m = 1; m <= 10; m++) {
      const attrs = m === 1
        ? '<attributes><divisions>2</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'
        : (m === 5 ? '<attributes><time><beats>2</beats><beat-type>4</beat-type></time></attributes>' : '');
      const beats = m >= 5 ? 2 : 4;
      const dur = beats * 2;
      const dir = p.isPiano
        ? (m === 1 ? '<sound tempo="90"/>'
          : m === 5 ? '<sound tempo="69"/>'
            : m === 9 ? '<sound tempo="108"/>' : '')
        : '';
      if (!p.isPiano && m <= 4) {
        measures.push(`<measure number="${m}">${attrs}${dir}<note><rest/><duration>${dur}</duration></note></measure>`);
      } else {
        const alter = (!p.isPiano && p.id === 'P_S' && m === 5) ? '<alter>1</alter>' : '';
        measures.push(
          `<measure number="${m}">${attrs}${dir}<note><pitch><step>${p.step}</step>${alter}<octave>${p.oct}</octave></pitch><duration>${dur}</duration></note></measure>`,
        );
      }
    }
    return `<part id="${p.id}">${measures.join('')}</part>`;
  });
  return `<score-partwise version="3.1"><work><work-title>Piano Intro Multi Tempo</work-title></work><part-list>${partList.join('')}</part-list>${partsXml.join('')}</score-partwise>`;
}

test('RELEASE 修复回归：planStartClock 有限、预备拍正数 1..count、节拍器精确对齐', async () => {
  let clockNow = 10;
  const tones = [];
  const clicks = [];
  const { page } = loadPracticePage({
    setNavigationBarTitle: () => {},
    redirectTo: () => {},
    openSetting: () => {},
  });
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  page.engine = {
    available: true,
    canDecodeSamples: false,
    now: () => clockNow,
    playTone: (midi, dur, at) => tones.push({ midi, dur, at }),
    playClick: (at, down) => clicks.push({ at, down }),
    close: () => {},
  };
  page.toggleMetronome();
  await page.handleStart();

  // t0 = 10.05; countStart = 10.05 + 0.6 + 0.18 + 0.3 = 11.13; step = 2/3; planStartClock = 11.13 + 4 * 2/3
  const expectedCountStart = 10.05 + 0.6 + 0.18 + 0.3;
  const expectedPlanStart = expectedCountStart + 4 * (2 / 3);
  assert.ok(Number.isFinite(page.planStartClock), 'planStartClock 必须为有限数值');
  assert.ok(Math.abs(page.planStartClock - expectedPlanStart) < 1e-9);
  assert.equal(page.clickFeed.base, page.planStartClock);
  assert.equal(tones.length, 1);
  assert.equal(clicks.length, 4, '仅预备拍 4 拍立即排程（horizon=10.2 < planStartClock）');
  assert.ok(Math.abs(clicks[0].at - expectedCountStart) < 1e-9);
  assert.ok(Math.abs(clicks[3].at - (expectedCountStart + 3 * 2 / 3)) < 1e-9);

  // tick()：起音期 leadinBeat=0 → 预备拍 1..4 递增 → 进入 practicing
  clockNow = 10.2;
  page.tick();
  assert.equal(page.data.phase, 'leadin');
  assert.equal(page.data.leadinBeat, 0, '起音期间预备拍号必须为 0');

  for (let b = 1; b <= 4; b++) {
    clockNow = expectedCountStart + (b - 0.5) * (2 / 3);
    page.tick();
    assert.equal(page.data.phase, 'leadin');
    assert.equal(page.data.leadinBeat, b, `第 ${b} 拍必须正数显示 ${b}`);
  }

  clockNow = expectedPlanStart + 0.1;
  page.feedAudio();
  page.tick();
  assert.equal(page.data.phase, 'practicing');
  assert.ok(page.data.progress > 0 && page.data.progress < 100);
  assert.equal(page.data.currentMeasure, 1);
  assert.equal(page.data.currentBpm, 90);
  assert.equal(page.data.currentNoteKey, page.plan.notes[0].key);
  assert.ok(clicks.length >= 5, '进入练唱窗口后 ClickFeed 触发第 1 拍持续节拍');
  assert.ok(Math.abs(clicks[4].at - expectedPlanStart) < 1e-9);

  clockNow = expectedPlanStart + page.plan.durationSeconds + 0.01;
  page.tick();
  assert.equal(page.data.phase, 'ready', '演示模式结束后回到 ready');
  page.clearTimers();
});

test('钢琴跟唱 + 节拍器 + 光标在「钢琴引子休止 + 曲中变速」上按 0.5x 与 1.5x 对齐', async () => {
  const { songFromMusicXml, confirmMapping } = require(path.join(MINIPROGRAM, 'utils', 'songmodel.js'));
  const { createPianoPlayer } = require(path.join(MINIPROGRAM, 'subpackages', 'practice', 'utils', 'piano.js'));
  const xml = buildMultiTempoIntroXml();
  const m0 = songFromMusicXml(xml, {});
  const mapRole = { P_S: 'S', P_A: 'A', P_T: 'T', P_B: 'B' };
  const bindings = ['P_S', 'P_A', 'P_T', 'P_B'].map((partId) => {
    const lane = m0.lanes.find((l) => l.partId === partId);
    return { ...lane, role: mapRole[partId], name: partId, confirmed: true };
  });
  const model = confirmMapping(m0, bindings);
  const storage = new Map([['song:' + model.id, { fileBacked: false, model }]]);

  for (const [reqBpm, speed] of [[45, 0.5], [135, 1.5]]) {
    let clockNow = 2;
    const scheduledBuffers = [];
    const emittedClicks = [];
    const { page } = loadPracticePage({
      getStorageSync: (k) => (storage.has(k) ? storage.get(k) : null),
      setStorageSync: (k, v) => storage.set(k, v),
      setNavigationBarTitle: () => {},
      redirectTo: () => {},
      openSetting: () => {},
    });
    page.onLoad({ mode: 'practice', songId: model.id, role: 'S', bpm: String(reqBpm), mixMode: 'solo' });
    assert.equal(page.data.bpm, reqBpm);
    assert.equal(page.data.scoreRows.length, 10, '包含前 4 小节钢琴引子休止行');
    assert.equal(page.data.scoreRows[0].isRestMeasure, true);
    assert.equal(page.data.scoreRows[0].notes[0].digit, '0');
    assert.equal(page.data.scoreRows[4].showTimeSig, true);
    assert.equal(page.data.scoreRows[4].timeSig, '2/4');
    assert.equal(page.data.scoreRows[4].showTempo, true);
    assert.equal(page.data.scoreRows[4].tempoBpm, Math.round(69 * speed));
    assert.equal(page.data.scoreRows[4].notes[0].accidental, '#');

    page.engine = {
      available: true,
      canDecodeSamples: true,
      now: () => clockNow,
      decodeMp3Base64: async () => ({ duration: 4 }),
      scheduleBuffer: (buf, opts) => {
        scheduledBuffers.push(opts);
        return { id: scheduledBuffers.length };
      },
      stopSource: () => {},
      playTone: () => {},
      playClick: (at, down) => emittedClicks.push({ at, down }),
      close: () => {},
    };
    page.piano = createPianoPlayer(page.engine);
    page.setData({ pianoAvailable: true });
    page.toggleMetronome();
    page.togglePiano();

    try {
      await page.handleStart();
      // 跳过预备拍并步进到第 5 小节中段与第 9 小节
      const m5Start = page.plan.measures[4].startSeconds;
      const m9Start = page.plan.measures[8].startSeconds;

      clockNow = page.planStartClock + 0.5;
      page.feedAudio();
      page.tick();
      assert.equal(page.data.inRest, true, '第 1 小节钢琴引子期处于休止状态');
      assert.equal(page.data.currentNoteKey, '');
      assert.equal(page.data.currentMeasure, 1);

      // 推到全曲结束，检查所有钢琴音符与节拍点完全同源缩放
      while (clockNow <= page.planStartClock + page.plan.durationSeconds + 0.25) {
        page.feedAudio();
        clockNow += 0.1;
      }
      clockNow = page.planStartClock + m5Start + 0.05;
      page.tick();
      assert.equal(page.data.inRest, false);
      assert.equal(page.data.currentMeasure, 5);
      assert.equal(page.data.currentBpm, Math.round(69 * speed));
      assert.equal(page.data.activeMeasureId, 'm-4');
      assert.equal(page.data.currentNoteKey, page.plan.notes[0].key);

      clockNow = page.planStartClock + m9Start + 0.05;
      page.tick();
      assert.equal(page.data.currentMeasure, 9);
      assert.equal(page.data.currentBpm, Math.round(108 * speed));

      // scheduledBuffers[0] 是起音，[1] 是第 5 小节人声入口音符，[5] 是第 9 小节音符
      assert.ok(Math.abs(scheduledBuffers[1].at - (page.planStartClock + m5Start)) < 1e-6);
      assert.ok(Math.abs(scheduledBuffers[5].at - (page.planStartClock + m9Start)) < 1e-6);
      // 对应的节拍器强拍也落在同一时刻
      assert.ok(emittedClicks.some((c) => c.down && Math.abs(c.at - (page.planStartClock + m5Start)) < 1e-6));
      assert.ok(emittedClicks.some((c) => c.down && Math.abs(c.at - (page.planStartClock + m9Start)) < 1e-6));
    } finally {
      page.handleStop();
      page.clearTimers();
    }
  }
});

test('从第 5 小节起唱（跨过变速与拍号边界）：预备拍与 ClickFeed 从第 5 小节精确起算', async () => {
  const { songFromMusicXml, confirmMapping } = require(path.join(MINIPROGRAM, 'utils', 'songmodel.js'));
  const xml = buildMultiTempoIntroXml();
  const m0 = songFromMusicXml(xml, {});
  const mapRole = { P_S: 'S', P_A: 'A', P_T: 'T', P_B: 'B' };
  const bindings = ['P_S', 'P_A', 'P_T', 'P_B'].map((partId) => {
    const lane = m0.lanes.find((l) => l.partId === partId);
    return { ...lane, role: mapRole[partId], name: partId, confirmed: true };
  });
  const model = confirmMapping(m0, bindings);
  const storage = new Map([['song:' + model.id, { fileBacked: false, model }]]);

  let clockNow = 1;
  const clicks = [];
  const { page } = loadPracticePage({
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : null),
    setStorageSync: (k, v) => storage.set(k, v),
    setNavigationBarTitle: () => {},
  });
  page.onLoad({ mode: 'practice', songId: model.id, role: 'S', bpm: '135', startMeasureIndex: '4' });
  assert.equal(page.data.startMeasureIndex, 4);
  assert.equal(page.data.startMeasureNumber, 5);
  assert.deepEqual(page.data.countinBeats, [1, 2], '第 5 小节为 2/4 拍，预备拍 2 拍');

  page.engine = {
    available: true,
    canDecodeSamples: false,
    now: () => clockNow,
    playTone: () => {},
    playClick: (at, down) => clicks.push({ at, down }),
    close: () => {},
  };
  page.toggleMetronome();
  await page.handleStart();

  const m5Start = page.plan.measures[4].startSeconds;
  const countEnd = page.planStartClock + m5Start;
  // 2 拍 2/4 预备拍按 69 * 1.5 = 103.5 BPM
  assert.equal(clicks.length, 2);
  assert.ok(Math.abs((clicks[1].at - clicks[0].at) - 60 / (69 * 1.5)) < 1e-7);

  clockNow = countEnd + 0.05;
  page.feedAudio();
  page.tick();
  assert.equal(page.data.phase, 'practicing');
  assert.equal(page.data.currentMeasure, 5);
  assert.ok(clicks.some((c) => c.down && Math.abs(c.at - countEnd) < 1e-7), '第 5 小节强拍紧接预备拍结尾');
  page.handleStop();
});

test('BPM 跨页回环与结果页 1 起小节号映射：practice ↔ scoreview 与 practice → result → practice', async () => {
  const navUrls = [];
  const redirectUrls = [];
  const handlers = {};
  const manager = {
    onFrameRecorded(fn) { handlers.frame = fn; },
    onError(fn) { handlers.error = fn; },
    onInterruptionBegin(fn) { handlers.interrupt = fn; },
    onStop(fn) { handlers.stop = fn; },
    start() {},
    stop() {},
  };
  const sharedApp = { globalData: { branding, lastPractice: null } };
  const wxBase = {
    getRecorderManager: () => manager,
    authorize: ({ success }) => success && success(),
    setNavigationBarTitle: () => {},
    openSetting: () => {},
    navigateTo: ({ url }) => navUrls.push(url),
    redirectTo: ({ url }) => redirectUrls.push(url),
  };

  const { page: practice } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxBase, sharedApp);
  practice.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'T', bpm: '135' });
  assert.equal(practice.data.bpm, 135);
  assert.ok(Math.abs(practice.plan.durationSeconds - 12 / 1.5) < 1e-6);

  practice.handleScore();
  assert.equal(practice.data.mode, 'view');
  assert.equal(practice.bpm, 135, '进入总谱保留当前速度');
  practice.handlePractice();
  assert.deepEqual(navUrls, []);
  assert.equal(practice.data.mode, 'practice');
  assert.equal(practice.data.bpm, 135);

  await practice.handleStart();
  practice.comparison = {
    result: () => ({
      coverage: 0.75,
      pitchAccuracy: 0.6,
      pitchConclusion: 0.6,
      problemMeasures: [0, 2],
      rhythm: { estimated: true },
    }),
  };
  practice.handleStop();
  assert.equal(redirectUrls[0], '/subpackages/practice/result/result');
  assert.equal(sharedApp.globalData.lastPractice.bpm, 135);
  assert.deepEqual(sharedApp.globalData.lastPractice.measureNumbers, [1, 2, 3, 4]);
  const summary = sharedApp.globalData.lastPractice;
  practice.onUnload();
  assert.strictEqual(sharedApp.globalData.lastPractice, summary);

  const { page: resultPage } = loadPageModule(path.join('subpackages', 'practice', 'result', 'result.js'), wxBase, sharedApp);
  resultPage.onLoad();
  assert.equal(resultPage.data.hasResult, true);
  assert.deepEqual(resultPage.data.problemMeasures, [1, 3], '0 起索引必须映射为 1 起小节号，严禁第 0 小节');
  assert.equal(resultPage.data.bpm, 135);
  assert.equal(sharedApp.globalData.lastPractice, null, '结果页读取后立即清除全局暂存');

  resultPage.handleRetry();
  assert.ok(redirectUrls[1].includes('songId=demo-satb-warmup'));
  assert.ok(redirectUrls[1].includes('role=T'));
  assert.ok(redirectUrls[1].includes('bpm=135'), '重练必须带回 BPM');
});

test('unloading practice without a result handoff clears the shared summary', () => {
  const { page, appObj } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), {});
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  appObj.globalData.lastPractice = { stale: true };
  page.onUnload();
  assert.equal(appObj.globalData.lastPractice, null);
});

test('cue unlocks interrupted audio synchronously and replaces active preview and cue tones', async () => {
  const { page } = loadPracticePage({});
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  const calls = [];
  let finishResume;
  page.engine = {
    available: true,
    context: { state: 'interrupted' },
    ensureReady() {
      calls.push('unlock');
      return new Promise((resolve) => { finishResume = resolve; });
    },
    stopTones: () => calls.push('stop tones'),
    playTone: (midi) => calls.push(midi),
    close() {},
  };
  page.piano.stopSingleNote = () => calls.push('stop single note');
  page.previewFeed = { stop: () => calls.push('stop preview') };
  page.setData({ previewing: true });
  try {
    const cue = page.handleCue();
    assert.deepEqual(calls, ['unlock']);
    finishResume(true);
    await cue;
    assert.equal(page.data.previewing, false);
    assert.equal(calls[1], 'stop preview');
    assert.ok(calls.slice(2, -1).includes('stop tones'));
    assert.ok(calls.slice(2, -1).includes('stop single note'));
    assert.equal(calls.at(-1), page.firstPitch);
  } finally {
    page.onUnload();
  }
});

test('finishing a non-looping attempt cancels the queued cue and count-in', async () => {
  const host = createWxHost({ hasRecorder: false });
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench', { query: { mode: 'practice', songId: 'demo-satb-warmup', role: 'S' } });
  try {
    await page.handleStart();
    assert.equal(page.loopEndSeconds, null);
    assert.equal(page.data.phase, 'leadin');
    const { tones, clicks } = host.audio;
    assert.ok(tones.length > 0);
    assert.ok(clicks.length > 0);
    assert.ok(tones.every(({ stopTime }) => stopTime > 0));
    assert.ok(clicks.every(({ _oscRecord }) => _oscRecord.stopTime > 0));

    page.finishAttempt();
    assert.ok(tones.every(({ stopTime }) => stopTime === 0));
    assert.ok(clicks.every(({ _oscRecord }) => _oscRecord.stopTime === 0));
    assert.equal(host.audio.closeCount, 0);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('playClick drops overdue clicks and clamps a late click to the remaining window', () => {
  const host = createWxHost();
  const { createAudioEngine } = require('../../miniprogram/subpackages/practice/utils/audio.js');
  const engine = createAudioEngine();
  try {
    host.audio.currentTime = 10;
    assert.equal(engine.playClick(9.94, true), false);
    assert.equal(engine.playClick(9.98, true, 10.001), false);
    assert.equal(host.audio.clicks.length, 0);

    assert.equal(engine.playClick(9.98, true, 10.004), true);
    const [click] = host.audio.clicks;
    const [start, attack, end] = click._oscRecord.gainEvents;
    assert.equal(click.at, 10);
    assert.equal(start.time, click.at);
    assert.ok(start.time < attack.time && attack.time < end.time);
    assert.equal(end.time, 10.004);
    assert.equal(click._oscRecord.stopTime, end.time);
  } finally {
    engine.close();
    host.cleanup();
  }
});

test('onHide during pending microphone permission resets start token so onShow allows immediate re-entry', async () => {
  let resolveAuth;
  const manager = {
    onFrameRecorded() {}, onError() {}, onInterruptionBegin() {}, onStop() {},
    start() {}, stop() {},
  };
  const { page } = loadPracticePage({
    getRecorderManager: () => manager,
    authorize({ success }) { resolveAuth = success; },
  });
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  try {
    const first = page.handleStart();
    assert.ok(page._startToken > 0);
    page.onHide();
    assert.equal(page._startToken, 0);
    assert.equal(page._starting, false);
    resolveAuth();
    await first;
    assert.equal(page.data.phase, 'ready');
  } finally {
    page.onUnload();
  }
});

test('result returns to the song library using a query-free tab switch', () => {
  const calls = [];
  const { page } = loadPageModule(path.join('subpackages', 'practice', 'result', 'result.js'), {
    switchTab: ({ url }) => calls.push(url),
  });
  page.handleBack();
  assert.deepEqual(calls, ['/pages/select/select']);
});

test('歧义/过期/未确认映射/无效声部/缺失曲目在 select 与 practice 严格拦截', () => {
  const { songFromMusicXml, confirmMapping } = require(path.join(MINIPROGRAM, 'utils', 'songmodel.js'));
  const xml = fs.readFileSync(
    path.join(__dirname, '..', '..', 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8',
  );
  const m0 = songFromMusicXml(xml, {});
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = m0.lanes.find((l) => l.partId === role);
    return { ...lane, role, name: role, confirmed: true };
  });
  const confirmed = confirmMapping(m0, bindings);
  const ambiguousModel = { ...confirmed, id: 'imp-ambig01', hasAmbiguity: true };
  const staleModel = { ...confirmed, id: 'imp-stale01', mapping: { ...confirmed.mapping, revision: '0'.repeat(64) } };
  const unconfirmedModel = {
    ...confirmed,
    id: 'imp-unconf01',
    mapping: {
      ...confirmed.mapping,
      bindings: confirmed.mapping.bindings.map((b, i) => (i === 0 ? { ...b, confirmed: false } : b)),
    },
  };
  const storage = new Map([
    ['songs:index', [ambiguousModel.id, staleModel.id, unconfirmedModel.id]],
    ['song:' + ambiguousModel.id, { fileBacked: false, model: ambiguousModel }],
    ['song:' + staleModel.id, { fileBacked: false, model: staleModel }],
    ['song:' + unconfirmedModel.id, { fileBacked: false, model: unconfirmedModel }],
  ]);

  const navUrls = [];
  const redirectUrls = [];
  const wxStub = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : null),
    navigateTo: ({ url }) => navUrls.push(url),
    redirectTo: ({ url }) => redirectUrls.push(url),
    setNavigationBarTitle: () => {},
  };

  // select 拦截歧义与未确认/过期映射
  const { page: sel } = loadPageModule(path.join('pages', 'select', 'select.js'), wxStub);
  sel.onLoad();
  sel.onShow();
  assert.equal(sel.data.importedSongs.find((s) => s.id === ambiguousModel.id).ambiguous, true);
  assert.equal(sel.data.importedSongs.find((s) => s.id === staleModel.id).pending, true);
  assert.equal(sel.data.importedSongs.find((s) => s.id === unconfirmedModel.id).pending, true);

  sel.handleSongTap({ currentTarget: { dataset: { id: ambiguousModel.id } } });
  sel.handleScore();
  sel.handleStart();
  assert.equal(navUrls.length, 0, '歧义曲目禁止进入总谱或练唱');
  assert.ok(sel.data.notice.length > 0);

  sel.handleSongTap({ currentTarget: { dataset: { id: unconfirmedModel.id } } });
  sel.handleStart();
  assert.equal(navUrls[0], '/subpackages/omr/mapping/mapping?id=' + unconfirmedModel.id);

  // practice 拦截歧义、过期映射、无效声部与缺失曲目
  const { page: pAmbig } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxStub);
  pAmbig.onLoad({ mode: 'practice', songId: ambiguousModel.id, role: 'S' });
  assert.equal(pAmbig.data.phase, 'unsupported');
  assert.ok(pAmbig.data.notice.length > 0);
  assert.equal(redirectUrls.length, 0);

  const { page: pStale } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxStub);
  pStale.onLoad({ mode: 'practice', songId: staleModel.id, role: 'S' });
  assert.ok(redirectUrls[0].startsWith('/subpackages/omr/mapping/mapping?id=' + staleModel.id));

  const { page: pBadRole } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxStub);
  assert.doesNotThrow(() => pBadRole.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'X' }));
  assert.equal(pBadRole.data.phase, 'unsupported');
  assert.ok(pBadRole.data.notice.length > 0);

  const { page: pMissing } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxStub);
  pMissing.onLoad({ mode: 'practice', songId: 'imp-not-exist', role: 'S' });
  assert.equal(pMissing.data.phase, 'unsupported');
  assert.ok(pMissing.data.notice.length > 0);
  assert.equal(redirectUrls.length, 1, '缺失的 imp-* 不得误跳映射页');
});

test('纯休止声部（firstPitch === null）：跳过起音不发 8Hz，preview 安全拦截', async () => {
  const { songFromMusicXml, confirmMapping } = require(path.join(MINIPROGRAM, 'utils', 'songmodel.js'));
  const xml = `
    <score-partwise version="3.1">
      <part-list>
        <score-part id="S"><part-name>S</part-name></score-part>
        <score-part id="A"><part-name>A</part-name></score-part>
        <score-part id="T"><part-name>T</part-name></score-part>
        <score-part id="B"><part-name>B</part-name></score-part>
      </part-list>
      <part id="S"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><rest/><duration>4</duration></note></measure></part>
      <part id="A"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>
      <part id="T"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>
      <part id="B"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration></note></measure></part>
    </score-partwise>`;
  const m0 = songFromMusicXml(xml, {});
  const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
    ...m0.lanes.find((l) => l.partId === role), role, name: role, confirmed: true,
  }));
  const model = confirmMapping(m0, bindings);
  const storage = new Map([['song:' + model.id, { fileBacked: false, model }]]);

  const tones = [];
  const clicks = [];
  const { page } = loadPracticePage({
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : null),
    setNavigationBarTitle: () => {},
  });
  page.onLoad({ mode: 'practice', songId: model.id, role: 'S' });
  assert.equal(page.firstPitch, null);
  assert.equal(page.data.scoreRows.length, 0);

  page.engine = {
    available: true,
    canDecodeSamples: false,
    now: () => 0,
    playTone: (midi) => tones.push(midi),
    playClick: (at) => clicks.push(at),
    close: () => {},
  };
  page.handleCue();
  assert.equal(tones.length, 0, '纯休止声部不得对 null 音高发声');
  await page.handlePreview();
  assert.equal(page.data.previewing, false);
  await page.handleStart();
  assert.equal(tones.length, 0, '开始练习时跳过起音，直接预备拍');
  assert.equal(clicks.length, 4);
  page.handleStop();
});

test('离线隐私与异常清理：零网络调用，handleMicFailure 停止录音，onHide/onShow 正确复位', () => {
  let stopped = 0;
  const networkCalls = [];
  const sharedApp = { globalData: { branding, lastPractice: { stale: true } } };
  const { page } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), {
    request: () => networkCalls.push('request'),
    uploadFile: () => networkCalls.push('uploadFile'),
    setNavigationBarTitle: () => {},
  }, sharedApp);
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  page.recorder = { stop: () => { stopped += 1; } };
  page.comparison = { dummy: true };
  page.setData({ pianoOn: true });

  page.handleMicFailure();
  assert.equal(stopped, 1);
  assert.equal(page.comparison, null);
  assert.equal(page.data.phase, 'denied');

  page.onHide();
  assert.equal(sharedApp.globalData.lastPractice, null);
  page.onShow();
  assert.equal(page.data.pianoOn, false, '音频/采样不可用时 onShow 关闭 pianoOn');
  assert.equal(networkCalls.length, 0);
});

test('英文 locale（en）：select / practice / result 渲染英文文案且无中文硬编码残留', () => {
  const hasCjk = (str) => /[\u4e00-\u9fff]/.test(String(str || ''));
  const sharedApp = {
    globalData: {
      branding,
      lastPractice: {
        result: { coverage: 0.9, pitchAccuracy: 0.85, pitchConclusion: 0.85, problemMeasures: [0], rhythm: { estimated: true } },
        songTitle: 'Demo Song',
        roleName: 'Soprano S',
        songId: 'demo-satb-warmup',
        role: 'S',
        bpm: 90,
        measureNumbers: [1, 2, 3, 4],
      },
    },
  };
  const titles = [];
  const wxEn = {
    getAppBaseInfo: () => ({ language: 'en' }),
    setNavigationBarTitle: ({ title }) => titles.push(title),
    getStorageSync: () => null,
    redirectTo: () => {},
  };

  const { page: sel } = loadPageModule(path.join('pages', 'select', 'select.js'), wxEn, sharedApp);
  sel.onLoad();
  sel.onShow();
  for (const k of ['title', 'songSection', 'partSection', 'startPractice', 'scoreEntry']) {
    assert.equal(hasCjk(sel.data.branding.select[k]), false, `select.${k} 不得含中文`);
  }
  assert.equal(hasCjk(sel.data.parts[0].name), false);

  const { page: prac } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxEn, sharedApp);
  prac.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  for (const k of ['title', 'cueButton', 'startButton', 'settingsTitle', 'bpmLabel', 'measureLabel', 'restIndicator']) {
    assert.equal(hasCjk(prac.data.branding.practice[k]), false, `practice.${k} 不得含中文`);
  }
  assert.equal(hasCjk(prac.data.roleName), false);
  assert.equal(hasCjk(prac.data.notice), false);

  const { page: res } = loadPageModule(path.join('subpackages', 'practice', 'result', 'result.js'), wxEn, sharedApp);
  res.onLoad();
  for (const k of ['title', 'coverage', 'accuracy', 'problemMeasures', 'retryButton', 'measurePrefix']) {
    assert.equal(hasCjk(res.data.branding.result[k]), false, `result.${k} 不得含中文`);
  }
  assert.equal(res.data.branding.result.measurePrefix, 'Measure ');
  assert.deepEqual(res.data.problemMeasures, [1]);
  assert.equal(hasCjk(titles[0]), false, 'select 导航栏标题不得含中文');
  assert.equal(titles[1], branding.en.workbench.title);
  assert.equal(hasCjk(titles[2]), false, 'result 导航栏标题不得含中文');
});

test('多休止小节高亮：第 2 个休止块激活 rest-<idx>-1 而非 -0', async () => {
  const { songFromMusicXml, confirmMapping } = require(path.join(MINIPROGRAM, 'utils', 'songmodel.js'));
  const xml = `
    <score-partwise version="3.1">
      <part-list>
        <score-part id="S"><part-name>S</part-name></score-part>
        <score-part id="A"><part-name>A</part-name></score-part>
        <score-part id="T"><part-name>T</part-name></score-part>
        <score-part id="B"><part-name>B</part-name></score-part>
      </part-list>
      <part id="S">
        <measure number="1">
          <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
          <sound tempo="60"/>
          <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration></note>
          <note><rest/><duration>1</duration></note>
          <note><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration></note>
          <note><rest/><duration>1</duration></note>
        </measure>
      </part>
      <part id="A"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>
      <part id="T"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>
      <part id="B"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration></note></measure></part>
    </score-partwise>`;
  const m0 = songFromMusicXml(xml, {});
  const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
    ...m0.lanes.find((l) => l.partId === role),
    role,
    name: role,
    confirmed: true,
  }));
  const model = confirmMapping(m0, bindings);
  const storage = new Map([['song:' + model.id, { fileBacked: false, model }]]);

  let clockNow = 0;
  const { page } = loadPracticePage({
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : null),
    setStorageSync: (k, v) => storage.set(k, v),
    setNavigationBarTitle: () => {},
  });
  page.onLoad({ mode: 'practice', songId: model.id, role: 'S' });
  const tokens = page.data.scoreRows[0].notes;
  assert.equal(tokens.filter((t) => t.isRest).length, 2, '第 1 小节应有 2 个休止 token');
  assert.equal(tokens.filter((t) => t.isRest)[0].key, 'rest-0-0');
  assert.equal(tokens.filter((t) => t.isRest)[1].key, 'rest-0-1');

  page.engine = { available: true, now: () => clockNow, playTone: () => {}, playClick: () => {}, close: () => {} };
  await page.handleStart();

  // 60 BPM 下：0..1s C5、1..2s rest-0-0、2..3s D5、3..4s rest-0-1
  clockNow = page.planStartClock + 1.5;
  page.tick();
  assert.equal(page.data.phase, 'practicing');
  assert.equal(page.data.inRest, true);
  assert.equal(page.data.activeRestKey, 'rest-0-0');

  clockNow = page.planStartClock + 2.5;
  page.tick();
  assert.equal(page.data.inRest, false);
  assert.equal(page.data.activeRestKey, '');

  clockNow = page.planStartClock + 3.5;
  page.tick();
  assert.equal(page.data.inRest, true);
  assert.equal(page.data.activeRestKey, 'rest-0-1', '第 2 个休止块必须高亮 rest-0-1');

  page.handleStop();
  page.clearTimers();
});

test('微信 en_US / en_GB locale 在 select / practice / result 均命中英文文案', () => {
  for (const lang of ['en_US', 'en_GB']) {
    const sharedApp = {
      globalData: {
        branding,
        lastPractice: {
          result: { coverage: 0.8, pitchAccuracy: 0.9, pitchConclusion: 0.9, problemMeasures: [], rhythm: { estimated: false } },
          songTitle: 'Demo Song',
          roleName: 'Soprano S',
          songId: 'demo-satb-warmup',
          role: 'S',
          bpm: 90,
          measureNumbers: [1, 2, 3, 4],
        },
      },
    };
    const wxLocale = {
      getAppBaseInfo: () => ({ language: lang }),
      setNavigationBarTitle: () => {},
      getStorageSync: () => null,
      redirectTo: () => {},
    };

    const { page: sel } = loadPageModule(path.join('pages', 'select', 'select.js'), wxLocale, sharedApp);
    sel.onLoad();
    sel.onShow();
    assert.equal(sel.data.branding.select.title, 'Select Song & Part', `${lang} select 应为英文`);

    const { page: prac } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxLocale, sharedApp);
    prac.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    assert.equal(prac.data.branding.practice.title, 'Practice', `${lang} practice 应为英文`);
    assert.equal(prac.data.roleName, 'Soprano S');

    const { page: res } = loadPageModule(path.join('subpackages', 'practice', 'result', 'result.js'), wxLocale, sharedApp);
    res.onLoad();
    assert.equal(res.data.branding.result.title, 'Practice Summary', `${lang} result 应为英文`);
  }
});

test('BPM 清空或非正数输入与非法 options.bpm 不得静默夹紧到 40', () => {
  for (const badOpt of ['0', '-10', '', 'abc']) {
    const { page } = loadPracticePage({ setNavigationBarTitle: () => {} });
    page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S', bpm: badOpt });
    assert.equal(page.bpm, 90, `options.bpm=${JSON.stringify(badOpt)} 应回退到 bpmDefault=90`);
    assert.equal(page.data.bpm, 90);
  }

  const { page, calls } = loadPracticePage({ setNavigationBarTitle: () => {} });
  page.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
  page.handleBpmInput({ detail: { value: '120' } });
  assert.equal(page.bpm, 120);
  assert.equal(page.data.bpm, 120);
  const planBefore = page.plan;
  const callsBefore = calls.length;

  for (const invalidVal of ['', '   ', '0', 0, '-10', 'abc', null, undefined]) {
    page.handleBpmInput({ detail: { value: invalidVal } });
    assert.equal(page.bpm, 120, `输入 ${JSON.stringify(invalidVal)} 不得改动 this.bpm`);
    assert.equal(page.data.bpm, 120, `输入 ${JSON.stringify(invalidVal)} 必须恢复界面显示为 120`);
    assert.equal(page.plan, planBefore, `无效输入 ${JSON.stringify(invalidVal)} 不得重建计划`);
  }
  assert.ok(calls.length > callsBefore, '无效输入应通过 setData 恢复输入框展示');
});

test('bindings 缺失 confirmed 字段（undefined）或缺失四声部时 select 与 practice 拦截', () => {
  const { songFromMusicXml, confirmMapping } = require(path.join(MINIPROGRAM, 'utils', 'songmodel.js'));
  const xml = fs.readFileSync(
    path.join(__dirname, '..', '..', 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8',
  );
  const m0 = songFromMusicXml(xml, {});
  const bindingsNoConfirmed = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = m0.lanes.find((l) => l.partId === role);
    return { partId: lane.partId, staff: lane.staff, voice: lane.voice, role, name: role };
  });
  const confirmed = confirmMapping(m0, bindingsNoConfirmed);
  const undefinedConfirmedModel = { ...confirmed, id: 'imp-undefconf' };
  const emptyBindingsWithRev = {
    ...confirmed,
    id: 'imp-emptybind',
    mapping: { version: 1, revision: confirmed.revision, bindings: [] },
  };
  // 保留 select-page.test.cjs 的旧格式兼容样本（无 model.revision 且 bindings: []）
  const legacyNoRevEmpty = {
    id: 'imp-legacyok',
    title: '兼容样本',
    mapping: { version: 1, revision: 'r', bindings: [] },
    meta: { measureCount: 2, bpmDefault: 80, bpmAssumed: true },
  };

  const storage = new Map([
    ['songs:index', [undefinedConfirmedModel.id, emptyBindingsWithRev.id, legacyNoRevEmpty.id]],
    ['song:' + undefinedConfirmedModel.id, { fileBacked: false, model: undefinedConfirmedModel }],
    ['song:' + emptyBindingsWithRev.id, { fileBacked: false, model: emptyBindingsWithRev }],
    ['song:' + legacyNoRevEmpty.id, { fileBacked: false, model: legacyNoRevEmpty }],
  ]);

  const redirects = [];
  const wxStub = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : null),
    redirectTo: ({ url }) => redirects.push(url),
    setNavigationBarTitle: () => {},
  };

  const { page: sel } = loadPageModule(path.join('pages', 'select', 'select.js'), wxStub);
  sel.onLoad();
  sel.onShow();
  assert.equal(sel.data.importedSongs.find((s) => s.id === undefinedConfirmedModel.id).pending, true);
  assert.equal(sel.data.importedSongs.find((s) => s.id === emptyBindingsWithRev.id).pending, true);
  assert.equal(sel.data.importedSongs.find((s) => s.id === legacyNoRevEmpty.id).pending, false);

  const { page: pUndef } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxStub);
  pUndef.onLoad({ mode: 'practice', songId: undefinedConfirmedModel.id, role: 'S' });
  assert.equal(redirects[0], '/subpackages/omr/mapping/mapping?id=' + undefinedConfirmedModel.id);

  const { page: pEmptyRev } = loadPageModule(path.join('subpackages', 'score', 'workbench', 'workbench.js'), wxStub);
  pEmptyRev.onLoad({ mode: 'practice', songId: emptyBindingsWithRev.id, role: 'S' });
  assert.equal(redirects[1], '/subpackages/omr/mapping/mapping?id=' + emptyBindingsWithRev.id);
});
