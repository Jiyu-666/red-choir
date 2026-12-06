const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const PRIVACY_PATH = path.resolve(__dirname, '../../miniprogram/utils/privacy.js');
const RECORDER_PATH = path.resolve(__dirname, '../../miniprogram/subpackages/practice/utils/recorder.js');

function freshPrivacy() {
  delete require.cache[require.resolve(PRIVACY_PATH)];
  return require(PRIVACY_PATH);
}

function freshRecorder() {
  delete require.cache[require.resolve(PRIVACY_PATH)];
  delete require.cache[require.resolve(RECORDER_PATH)];
  return require(RECORDER_PATH);
}

function makeInt16Chunk(samples = 1024, val = 1000) {
  const buf = new ArrayBuffer(samples * 2);
  const view = new Int16Array(buf);
  view.fill(val);
  return buf;
}

function createMockRecorderWx(clockRef) {
  const cbs = { frame: [], error: [], interruption: [], stop: [] };
  const starts = [];
  let stops = 0;
  let authorizeCalls = 0;
  const manager = {
    onFrameRecorded(fn) { cbs.frame.push(fn); },
    onError(fn) { cbs.error.push(fn); },
    onInterruptionBegin(fn) { cbs.interruption.push(fn); },
    onStop(fn) { cbs.stop.push(fn); },
    start(opts) { starts.push(opts); },
    stop() {
      stops += 1;
      for (const fn of cbs.stop) fn({});
    },
  };
  return {
    wx: {
      getRecorderManager: () => manager,
      authorize: ({ success }) => {
        authorizeCalls += 1;
        success && success();
      },
    },
    manager,
    cbs,
    starts,
    get stops() { return stops; },
    get authorizeCalls() { return authorizeCalls; },
    emitFrame(buf) {
      for (const fn of cbs.frame) fn({ frameBuffer: buf });
    },
    emitStop(res) {
      for (const fn of cbs.stop) fn(res);
    },
    advance(sec) {
      clockRef.now += sec;
    },
  };
}

test('privacy.js: 老版本宿主/无 wx.getPrivacySetting 时安全降级放行', async () => {
  const prevWx = global.wx;
  try {
    global.wx = {};
    const { ensurePrivacyConsent } = freshPrivacy();
    const res = await ensurePrivacyConsent();
    assert.deepEqual(res, { agreed: true, mode: 'full', reason: 'privacy_api_unavailable' });

    delete global.wx;
    const resNoWx = await ensurePrivacyConsent();
    assert.deepEqual(resNoWx, { agreed: true, mode: 'full', reason: 'privacy_api_unavailable' });
  } finally {
    global.wx = prevWx;
  }
});

test('privacy.js: needAuthorization=false 直接返回 agreed=true', async () => {
  const prevWx = global.wx;
  try {
    let requireCalled = false;
    global.wx = {
      getPrivacySetting: ({ success }) => success({ needAuthorization: false, privacyContractName: '《隐私指引》' }),
      requirePrivacyAuthorize: () => { requireCalled = true; },
    };
    const { ensurePrivacyConsent } = freshPrivacy();
    const res = await ensurePrivacyConsent();
    assert.equal(res.agreed, true);
    assert.equal(res.mode, 'full');
    assert.equal(res.reason, 'already_authorized');
    assert.equal(requireCalled, false);
  } finally {
    global.wx = prevWx;
  }
});

test('privacy.js: needAuthorization=true 触发 onNeedPrivacyAuthorization 同意与拒绝均不崩溃', async () => {
  const prevWx = global.wx;
  try {
    let modalConfirm = true;
    let onNeedCb = null;
    global.wx = {
      getPrivacySetting: ({ success }) => success({ needAuthorization: true, privacyContractName: '《红歌会隐私保护指引》' }),
      onNeedPrivacyAuthorization: (cb) => { onNeedCb = cb; },
      showModal: ({ success }) => success({ confirm: modalConfirm }),
      requirePrivacyAuthorize: ({ success, fail }) => {
        assert.equal(typeof onNeedCb, 'function');
        onNeedCb((decision) => {
          if (decision && decision.event === 'agree') success();
          else fail({ errMsg: 'requirePrivacyAuthorize:fail user disagree' });
        });
      },
    };

    const { ensurePrivacyConsent } = freshPrivacy();
    const agreedRes = await ensurePrivacyConsent();
    assert.equal(agreedRes.agreed, true);
    assert.equal(agreedRes.mode, 'full');
    assert.equal(agreedRes.reason, 'privacy_agreed');

    modalConfirm = false;
    const declinedRes = await ensurePrivacyConsent();
    assert.equal(declinedRes.agreed, false);
    assert.equal(declinedRes.mode, 'listen_only');
    assert.equal(declinedRes.reason, 'privacy_declined');
  } finally {
    global.wx = prevWx;
  }
});

test('privacy.js: getPrivacySetting 报错时安全降级为 listen_only 而不抛异常', async () => {
  const prevWx = global.wx;
  try {
    global.wx = {
      getPrivacySetting: ({ fail }) => fail({ errMsg: 'getPrivacySetting:fail' }),
    };
    const { ensurePrivacyConsent } = freshPrivacy();
    const res = await ensurePrivacyConsent();
    assert.equal(res.agreed, false);
    assert.equal(res.mode, 'listen_only');
    assert.equal(res.reason, 'privacy_setting_failed');
  } finally {
    global.wx = prevWx;
  }
});

test('recorder.js: 拒绝隐私授权时拦截麦克风申请且不调用 wx.authorize', async () => {
  const prevWx = global.wx;
  try {
    let authorizeCalled = false;
    global.wx = {
      getRecorderManager: () => ({ onFrameRecorded() {}, onError() {}, onInterruptionBegin() {}, onStop() {} }),
      authorize: () => { authorizeCalled = true; },
      getPrivacySetting: ({ success }) => success({ needAuthorization: true }),
      requirePrivacyAuthorize: ({ fail }) => fail({ errMsg: 'requirePrivacyAuthorize:fail cancel' }),
    };
    const { ensureRecordPermission } = freshRecorder();
    await assert.rejects(
      () => ensureRecordPermission(),
      (err) => err && err.code === 'PRIVACY_CONSENT_DECLINED' && err.mode === 'listen_only',
    );
    assert.equal(authorizeCalled, false);
  } finally {
    global.wx = prevWx;
  }
});

test('recorder.js P0 时钟防漂移: iPhone 0/0/165ms 突发送达 30 帧零跳帧零伪缺口', () => {
  const prevWx = global.wx;
  const clock = { now: 0 };
  const mock = createMockRecorderWx(clock);
  global.wx = mock.wx;
  try {
    const { createPcmRecorder } = freshRecorder();
    const blocks = [];
    const gaps = [];
    const rec = createPcmRecorder({
      now: () => clock.now,
      onBlock: (block, firstFrame) => blocks.push({ len: block.length, firstFrame }),
      onGap: (gap) => gaps.push(gap),
    });
    rec.start();

    // 模拟真实 iPhone 16 Pro CoreAudio 突发送达模式:
    // 每 3 帧在同一次 165ms（≈2.58 帧，10 组即 30 帧 = 1.92s）或 0/0/192ms 批处理到达
    // 其中 0 / 0 / 165ms 在单次间隔 >96ms 时曾导致旧代码每次 skip +101ms (+44% 时钟前移)
    const burstSchedule = [
      0.064, 0.229, 0.229, 0.229, // 第1次165ms突发后连发3帧
      0.394, 0.394, 0.394,        // 165ms 突发
      0.559, 0.559, 0.559,
      0.724, 0.724, 0.724,
      0.889, 0.889, 0.889,
      1.054, 1.054, 1.054,
      1.219, 1.219, 1.219,
      1.384, 1.384, 1.384,
      1.549, 1.549, 1.549,
      1.714, 1.714,
    ];
    for (const t of burstSchedule) {
      clock.now = t;
      mock.emitFrame(makeInt16Chunk(1024));
    }

    assert.equal(gaps.length, 0, '0/0/165ms 突发送达不应产生任何伪缺口');
    assert.equal(blocks.length, burstSchedule.length);
    for (let i = 0; i < blocks.length; i++) {
      assert.equal(blocks[i].firstFrame, i * 1024, `第 ${i} 块帧号应严格连续`);
    }
    rec.stop();
  } finally {
    global.wx = prevWx;
  }
});

test('recorder.js: 累计时钟漂移超过 350ms 真缺口时精准推进样本并触发 onGap', () => {
  const prevWx = global.wx;
  const clock = { now: 0 };
  const mock = createMockRecorderWx(clock);
  global.wx = mock.wx;
  try {
    const { createPcmRecorder } = freshRecorder();
    const blocks = [];
    const gaps = [];
    const rec = createPcmRecorder({
      now: () => clock.now,
      onBlock: (block, firstFrame) => blocks.push(firstFrame),
      onGap: (gap) => gaps.push(gap),
    });
    rec.start();

    // 先正常送达 10 帧 (0.640s, 10240 样本)
    for (let i = 1; i <= 10; i++) {
      clock.now = i * 0.064;
      mock.emitFrame(makeInt16Chunk(1024));
    }
    // 250ms 抖动不跨 350ms 门限 -> 不跳过
    clock.now = 10 * 0.064 + 0.250 + 0.064;
    mock.emitFrame(makeInt16Chunk(1024));
    assert.equal(gaps.length, 0);
    assert.equal(blocks.at(-1), 10 * 1024);

    // 真实中断 500ms（累计偏移从 11 帧 0.704s 跳到 0.704 + 0.500 = 1.204s，下一帧在 1.268s 到达）
    clock.now = 11 * 0.064 + 0.500 + 0.064; // 1.268s? Wait: 第11帧在 0.954s 到达，累计样本 11264 (0.704s)
    // 让时钟跳到 0.704 + 0.500 + 0.064 = 1.268s (累计漂移 0.500s > 0.35s)
    clock.now = 1.268;
    mock.emitFrame(makeInt16Chunk(1024));
    assert.equal(gaps.length, 1);
    assert.ok(Math.abs(gaps[0].from - 11 * 0.064) < 1e-6);
    assert.ok(Math.abs(gaps[0].to - (11 * 0.064 + 0.5)) < 1e-6);
    assert.equal(blocks.at(-1), 11 * 1024 + 8000);

    // 后续恢复连续，不再重复跳帧
    clock.now = 1.332;
    mock.emitFrame(makeInt16Chunk(1024));
    assert.equal(gaps.length, 1);
    assert.equal(blocks.at(-1), 11 * 1024 + 8000 + 1024);
    rec.stop();
  } finally {
    global.wx = prevWx;
  }
});

test('recorder.js: 接近 10 分钟上限主动无感分段重启并记录重启缺口，不触发 onUnexpectedStop', () => {
  const prevWx = global.wx;
  const clock = { now: 0 };
  const mock = createMockRecorderWx(clock);
  global.wx = mock.wx;
  try {
    const { createPcmRecorder, MAX_SEGMENT_SECONDS } = freshRecorder();
    assert.equal(MAX_SEGMENT_SECONDS, 585);
    const blocks = [];
    const gaps = [];
    let unexpectedStops = 0;
    const rec = createPcmRecorder({
      now: () => clock.now,
      onBlock: (_b, firstFrame) => blocks.push(firstFrame),
      onGap: (gap) => gaps.push(gap),
      onUnexpectedStop: () => { unexpectedStops += 1; },
    });
    rec.start();
    assert.equal(mock.starts.length, 1);

    // 首帧在 0.064s 到达
    clock.now = 0.064;
    mock.emitFrame(makeInt16Chunk(1024));

    // 默认 585s 门限：时钟跨过 585s 时主动分段重启而非触发 onUnexpectedStop
    clock.now = 585.064;
    mock.emitFrame(makeInt16Chunk(1024));
    assert.equal(mock.stops, 1);
    assert.equal(mock.starts.length, 2);
    assert.equal(rec.running, true);
    assert.equal(unexpectedStops, 0);
    rec.stop();
  } finally {
    global.wx = prevWx;
  }
});

test('recorder.js: 585s 分段重启与宿主接近 600000ms onStop 均无缝续录，真意外停止仍触发回调', () => {
  const prevWx = global.wx;
  const clock = { now: 0 };
  const mock = createMockRecorderWx(clock);
  global.wx = mock.wx;
  try {
    const { createPcmRecorder } = freshRecorder();
    const blocks = [];
    const gaps = [];
    let unexpectedStops = 0;
    // 用 0.32s（5帧）作为测试分段门限，验证主动分段 + 重启缺口 + 保持 running
    const rec = createPcmRecorder({
      now: () => clock.now,
      segmentLimitSeconds: 0.32,
      onBlock: (_b, firstFrame) => blocks.push(firstFrame),
      onGap: (gap) => gaps.push(gap),
      onUnexpectedStop: () => { unexpectedStops += 1; },
    });
    rec.start();
    assert.equal(mock.starts.length, 1);

    for (let i = 1; i <= 5; i++) {
      clock.now = i * 0.064; // 0.320s 触发主动分段旋转
      mock.emitFrame(makeInt16Chunk(1024));
    }

    assert.equal(mock.stops, 1, '到达分段上限应主动停止当前段');
    assert.equal(mock.starts.length, 2, '应在 onStop 后自动开启下一段');
    assert.equal(rec.running, true, '分段重启期间 running 必须保持 true');
    assert.equal(unexpectedStops, 0, '分段重启不得触发 onUnexpectedStop');

    // 新一段在 120ms 重启耗时后送达首帧（即便 <350ms 也应记录分段重启缺口）
    clock.now = 0.320 + 0.120 + 0.064; // 0.504s
    mock.emitFrame(makeInt16Chunk(1024));
    assert.equal(gaps.length, 1);
    assert.ok(Math.abs(gaps[0].from - 0.320) < 1e-6);
    assert.ok(Math.abs(gaps[0].to - 0.440) < 1e-6);
    assert.equal(blocks.at(-1), 5 * 1024 + Math.round(0.12 * 16000));

    // 宿主自身在接近限制（duration >= segmentLimit * 1000）先一步触发 onStop，也应无缝重启
    mock.emitStop({ duration: 599000 });
    assert.equal(mock.starts.length, 3);
    assert.equal(rec.running, true);
    assert.equal(unexpectedStops, 0);

    // 若未达分段上限且非用户调用 stop()，意外 onStop 必须正常上报 onUnexpectedStop
    const clock2 = { now: 0 };
    const mock2 = createMockRecorderWx(clock2);
    global.wx = mock2.wx;
    const rec2 = createPcmRecorder({
      now: () => clock2.now,
      onBlock: () => {},
      onUnexpectedStop: () => { unexpectedStops += 1; },
    });
    rec2.start();
    clock2.now = 5.0;
    mock2.emitStop({ duration: 5000 });
    assert.equal(rec2.running, false);
    assert.equal(unexpectedStops, 1);

    rec.stop();
  } finally {
    global.wx = prevWx;
  }
});
