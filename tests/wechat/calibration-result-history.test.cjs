'use strict';

const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');

const historyMod = require('../../miniprogram/subpackages/practice/utils/practice-history.js');
const audioSession = require('../../miniprogram/subpackages/practice/utils/audio-session.js');
const calibrationMod = require('../../miniprogram/subpackages/practice/calibration/calibration.js');

function makeLoopbackPcmFloat(sampleRate, durationSec, pulseOffsets, latencySec, pulseAmp = 0.45, noiseAmp = 0.002) {
  const total = Math.round(sampleRate * durationSec);
  const out = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    out[i] = Math.sin(i * 0.37) * noiseAmp;
  }
  const pulseSamples = Math.round(0.05 * sampleRate);
  for (const offset of pulseOffsets) {
    const start = Math.round((offset + latencySec) * sampleRate);
    for (let k = 0; k < pulseSamples; k++) {
      const idx = start + k;
      if (idx >= 0 && idx < total) {
        out[idx] += pulseAmp * Math.sin((2 * Math.PI * 1320 * k) / sampleRate);
      }
    }
  }
  return out;
}

function floatToInt16Buffer(floatSamples) {
  const buf = new ArrayBuffer(floatSamples.length * 2);
  const view = new Int16Array(buf);
  for (let i = 0; i < floatSamples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, floatSamples[i]));
    view[i] = Math.round(clamped * 32767);
  }
  return buf;
}

test('calibration DSP: detects round-trip pulse latency [0..0.6s] with SNR verification and rejects silence', () => {
  const sr = 16000;
  const pulses = calibrationMod.PULSE_OFFSETS_SECONDS;
  for (const expectedSec of [0.008, 0.085, 0.24]) {
    const buf = makeLoopbackPcmFloat(sr, 2.45, pulses, expectedSec);
    const res = calibrationMod.measureLoopbackLatency(buf, sr, pulses);
    assert.equal(res.calibrated, true, `expected calibrated=true for ${expectedSec}s`);
    assert.ok(Math.abs(res.seconds - expectedSec) <= 0.004, `got ${res.seconds}s vs ${expectedSec}s`);
    assert.ok(res.snrDb >= calibrationMod.MIN_SNR_DB);
  }

  const silentBuf = new Float32Array(Math.round(sr * 2.45));
  for (let i = 0; i < silentBuf.length; i++) silentBuf[i] = Math.sin(i * 0.13) * 0.001;
  const noEcho = calibrationMod.measureLoopbackLatency(silentBuf, sr, pulses);
  assert.equal(noEcho.calibrated, false);
  assert.equal(noEcho.seconds, null);
});

test('calibration page: acoustic loopback measurement saves locally, invalidates on interruption, and supports manual slider', async () => {
  const host = createWxHost();
  let interruptBeginCb = null;
  host.stub.onAudioInterruptionBegin = (cb) => { interruptBeginCb = cb; };
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/practice/calibration/calibration.js');
    page.onLoad({});
    assert.equal(page.data.calibrated, false);
    assert.ok(page.data.text.instruction.includes('绝不上传任何声音'));

    await page.handleStartCalibration();
    assert.equal(page.data.phase, 'calibrating');

    const sr = 16000;
    const pcmFloat = makeLoopbackPcmFloat(sr, 2.4, calibrationMod.PULSE_OFFSETS_SECONDS, 0.092);
    const int16Buf = floatToInt16Buffer(pcmFloat);
    for (let byteOff = 0; byteOff < int16Buf.byteLength; byteOff += 2048) {
      const slice = int16Buf.slice(byteOff, Math.min(int16Buf.byteLength, byteOff + 2048));
      host.recorder.emitFrame(slice, false);
    }

    const res = page.finishCalibrationMeasurement();
    assert.equal(res.calibrated, true);
    assert.equal(page.data.calibrated, true);
    assert.ok(Math.abs(page.data.calibratedMs - 92) <= 4);

    const stored = host.storage.get(calibrationMod.CAL_STORAGE_KEY);
    assert.equal(stored.calibrated, true);
    assert.equal(stored.method, 'loopback');
    assert.equal(audioSession.isCalibrated(), true);
    assert.equal(host.networkCalls.length, 0, 'Calibration must NEVER make network calls');

    // AudioSession interruption invalidates stored calibration and triggers notice
    assert.equal(typeof interruptBeginCb, 'function');
    // Re-open calibration page after interruption
    page.onSessionInvalidate({ reason: 'interruption_begin' });
    assert.equal(page.data.calibrated, false);
    assert.ok(page.data.recalibrationNotice.length > 0);
    assert.equal(host.storage.get(calibrationMod.CAL_STORAGE_KEY).calibrated, false);

    // Manual fallback slider (0..300 ms)
    page.handleManualSliderChange({ detail: { value: 145 } });
    assert.equal(page.data.manualMs, 145);
    page.handleSaveManual();
    assert.equal(page.data.calibrated, true);
    assert.equal(page.data.calibratedMs, 145);
    assert.equal(host.storage.get(calibrationMod.CAL_STORAGE_KEY).method, 'manual');
    assert.equal(host.storage.get(calibrationMod.CAL_STORAGE_KEY).seconds, 0.145);

    page.onUnload();
  } finally {
    host.cleanup();
  }
});

test('calibration page: gracefully falls back to manual slider when mic permission denied', async () => {
  const host = createWxHost();
  host.stub.authorize = ({ fail }) => fail && fail({ errMsg: 'authorize:fail auth deny' });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/practice/calibration/calibration.js');
    page.onLoad({});
    await page.handleStartCalibration();
    assert.equal(page.data.phase, 'manual_fallback');
    assert.equal(page.data.showManualFallback, true);
    page.handleManualSliderChange({ detail: { value: 500 } });
    assert.equal(page.data.manualMs, 300, 'Manual slider must clamp to 300 ms');
  } finally {
    host.cleanup();
  }
});

test('practice-history: enforces headphone_calibrated + pitchConclusion + eligibleSeconds gate and caps at 50', () => {
  const storeMap = new Map();
  const mockStorage = {
    getStorageSync: (k) => storeMap.get(k),
    setStorageSync: (k, v) => storeMap.set(k, v),
  };

  // Rejected: speaker follow-along
  const r1 = historyMod.recordPracticeSession({
    songId: 'demo-jasmine-flower',
    mode: 'speaker_follow',
    pitchConclusion: 0.92,
    eligibleSeconds: 18,
  }, mockStorage);
  assert.equal(r1.recorded, false);
  assert.equal(historyMod.listPracticeHistory('demo-jasmine-flower', mockStorage).length, 0);

  // Rejected: pitchConclusion === null
  const r2 = historyMod.recordPracticeSession({
    songId: 'demo-jasmine-flower',
    mode: 'headphone_calibrated',
    pitchConclusion: null,
    eligibleSeconds: 10,
  }, mockStorage);
  assert.equal(r2.recorded, false);
  assert.equal(historyMod.listPracticeHistory('demo-jasmine-flower', mockStorage).length, 0);

  // Rejected: eligibleSeconds === 0
  const r3 = historyMod.recordPracticeSession({
    songId: 'demo-jasmine-flower',
    mode: 'headphone_calibrated',
    pitchConclusion: 0.8,
    eligibleSeconds: 0,
  }, mockStorage);
  assert.equal(r3.recorded, false);

  // Accepted: 60 sessions -> capped cleanly at 50
  for (let i = 1; i <= 60; i++) {
    const ok = historyMod.recordPracticeSession({
      id: `sess-${i}`,
      songId: 'demo-jasmine-flower',
      revision: 'rev-1',
      partRole: 'S',
      mode: 'headphone_calibrated',
      pitchConclusion: 0.5 + (i % 40) / 100,
      coverage: 0.85,
      meanCents: -5,
      eligibleSeconds: 12,
      createdAt: 1700000000000 + i * 1000,
    }, mockStorage);
    assert.equal(ok.recorded, true);
  }
  const listed = historyMod.listPracticeHistory('demo-jasmine-flower', mockStorage);
  assert.equal(listed.length, 50);
  assert.equal(listed[0].id, 'sess-11');
  assert.equal(listed[49].id, 'sess-60');
  assert.deepEqual(Object.keys(listed[0]).sort(), [
    'coveragePercent', 'createdAt', 'id', 'meanCents', 'mode', 'partRole', 'revision', 'scorePercent', 'songId',
  ]);

  // Idempotent deduplication by explicit id / sessionId
  const dupById = historyMod.recordPracticeSession({
    id: 'sess-60',
    songId: 'demo-jasmine-flower',
    mode: 'headphone_calibrated',
    pitchConclusion: 0.99,
    eligibleSeconds: 12,
  }, mockStorage);
  assert.equal(dupById.recorded, false);
  assert.equal(dupById.duplicate, true);
  assert.equal(historyMod.listPracticeHistory('demo-jasmine-flower', mockStorage).length, 50);

  const bySessionId = historyMod.recordPracticeSession({
    sessionId: 'sess-60',
    songId: 'demo-jasmine-flower',
    mode: 'headphone_calibrated',
    pitchConclusion: 0.99,
    eligibleSeconds: 12,
  }, mockStorage);
  assert.equal(bySessionId.recorded, false);
  assert.equal(bySessionId.duplicate, true);
});

test('result page: score display gates, diagnostics, occurrence jump-back, history curve, and switchTab navigation', () => {
  const host = createWxHost();
  try {
    const app = host.bootApp();

    // 1. Speaker follow-along: no percentage score, no history write
    app.globalData.lastPracticeResult = {
      songTitle: '茉莉花',
      roleName: '女高音 S',
      songId: 'demo-jasmine-flower',
      revision: 'rev-jasmine',
      role: 'S',
      bpm: 84,
      mode: 'speaker_follow',
      calibratedHeadphone: false,
      result: {
        coverage: 0.85,
        pitchAccuracy: 0.9,
        pitchConclusion: 0.9,
        eligibleSeconds: 15,
        judgedSeconds: 12.75,
        meanCents: -24,
        problemMeasures: [1],
        problemOccurrences: [
          {
            occurrenceIndex: 11,
            fromOccurrence: 11,
            toOccurrence: 11,
            measureIndex0: 11,
            measureNumber: '12',
            pass: 2,
            label: '第 12 小节 · 第 2 遍',
            reason: 'pitch',
          },
        ],
        rhythm: { estimated: true },
      },
    };

    const resSpeaker = host.loadPage('subpackages/practice/result/result.js');
    resSpeaker.onLoad();
    assert.equal(app.globalData.lastPracticeResult, null);
    assert.equal(resSpeaker.data.showScore, false);
    assert.equal(resSpeaker.data.scoreStatusText, '外放跟练模式（不计百分制）');
    assert.equal(historyMod.listPracticeHistory('demo-jasmine-flower').length, 0);
    assert.ok(resSpeaker.data.centsDiagnostic.includes('偏低'));

    // Tapping occurrence item jumps back to workbench AB loop
    resSpeaker.handleJumpOccurrence({ currentTarget: { dataset: { from: 11, to: 11 } } });
    assert.equal(
      host.lastNav().url,
      '/subpackages/score/workbench/workbench?songId=demo-jasmine-flower&mode=practice&role=S&fromOccurrence=11&toOccurrence=11&autoLoop=1&bpm=84',
    );

    // 2. Calibrated headphone with null pitchConclusion: unratable notice, no history write
    app.globalData.lastPracticeResult = {
      songTitle: '茉莉花',
      roleName: '女高音 S',
      songId: 'demo-jasmine-flower',
      revision: 'rev-jasmine',
      role: 'S',
      mode: 'headphone_calibrated',
      calibratedHeadphone: true,
      result: {
        coverage: 0.25,
        pitchAccuracy: 0.6,
        pitchConclusion: null,
        eligibleSeconds: 15,
        judgedSeconds: 3.75,
        octaveHint: 'octave-low',
        problemMeasures: [],
        problemOccurrences: [],
      },
    };
    const resUnratable = host.loadPage('subpackages/practice/result/result.js');
    resUnratable.onLoad();
    assert.equal(resUnratable.data.showScore, false);
    assert.equal(resUnratable.data.scoreStatusText, '本段有效演唱不足，无法评分');
    assert.ok(resUnratable.data.octaveDiagnostic.includes('八度'));
    assert.equal(historyMod.listPracticeHistory('demo-jasmine-flower').length, 0);

    // 3. Calibrated headphone with valid conclusion: displays XX 分 + writes local history curve
    app.globalData.lastPracticeResult = {
      songTitle: '茉莉花',
      roleName: '女高音 S',
      songId: 'demo-jasmine-flower',
      revision: 'rev-jasmine',
      role: 'S',
      mode: 'headphone_calibrated',
      calibratedHeadphone: true,
      result: {
        coverage: 0.9,
        pitchAccuracy: 0.88,
        pitchConclusion: 0.88,
        eligibleSeconds: 15,
        judgedSeconds: 13.5,
        meanCents: 22,
        problemOccurrences: [
          {
            occurrenceIndex: 7,
            fromOccurrence: 7,
            toOccurrence: 8,
            measureIndex0: 2,
            measureNumber: '3',
            endMeasureNumber: '4',
            pass: 2,
            label: '第 3–4 小节 · 第 2 遍',
            reason: 'pitch',
          },
        ],
      },
    };
    const resValid = host.loadPage('subpackages/practice/result/result.js');
    resValid.onLoad();
    assert.equal(resValid.data.showScore, true);
    assert.equal(resValid.data.scorePercent, 88);
    assert.ok(resValid.data.centsDiagnostic.includes('偏高'));
    assert.equal(resValid.data.problemOccurrences.length, 1);
    assert.equal(resValid.data.problemOccurrences[0].label, '第 3–4 小节 · 第 2 遍');
    assert.equal(resValid.data.historyBars.length, 1);
    assert.equal(resValid.data.historyBars[0].scorePercent, 88);

    resValid.handleJumpOccurrence({ currentTarget: { dataset: { from: 7, to: 8 } } });
    assert.equal(
      host.lastNav().url,
      '/subpackages/score/workbench/workbench?songId=demo-jasmine-flower&mode=practice&role=S&fromOccurrence=7&toOccurrence=8&autoLoop=1',
    );

    // Tab navigation uses switchTab
    resValid.handleBack();
    assert.equal(host.lastNav().type, 'switchTab');
    assert.equal(host.lastNav().url, '/pages/select/select');

    resValid.handleGoAbout();
    assert.equal(host.lastNav().type, 'switchTab');
    assert.equal(host.lastNav().url, '/pages/about/about');

    // Local fallback works when globalData is empty
    const resFallback = host.loadPage('subpackages/practice/result/result.js');
    resFallback.onLoad();
    assert.equal(resFallback.data.hasResult, true);
    assert.equal(resFallback.data.scorePercent, 88);
    // Does not duplicate history record on fallback re-read
    assert.equal(resFallback.data.historyBars.length, 1);
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

test('calibration.wxml quotes string literals in WXML expressions', () => {
  const wxml = fs.readFileSync(
    path.join(__dirname, '../../miniprogram/subpackages/practice/calibration/calibration.wxml'),
    'utf8',
  );
  assert.ok(wxml.includes("{{calibrated ? 'badge-ok' : 'badge-idle'}}"), 'badge classes must be quoted');
  assert.ok(wxml.includes("wx:if=\"{{phase !== 'calibrating'}}\""), 'phase comparison literal must be quoted');
});
