/**
 * 钢琴采样调度数学回归：与网页端 src/choir/piano.ts 的
 * envelope / schedulePianoNote 数值一致，覆盖跨块长音的 age 续接。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const MP = path.join(__dirname, '..', '..', 'miniprogram');
const {
  ATTACK, RELEASE, LEVEL, envelope, noteWindow, gainPoints,
  chooseSampleKey, playbackRateFor, requiredSampleKeys, pianoDuration,
} = require(path.join(MP, 'utils', 'piano-schedule.js'));
const { SAMPLE_KEYS, BASE64_OF, midiOf } = require(path.join(MP, 'subpackages', 'practice', 'utils', 'piano.js'));

test('包络：5ms 起音、180ms 释音、最大不超 1', () => {
  assert.equal(ATTACK, 0.005);
  assert.equal(RELEASE, 0.18);
  assert.equal(envelope(0, 1), 0);
  assert.ok(Math.abs(envelope(ATTACK, 1) - 1) < 1e-9);
  assert.ok(Math.abs(envelope(0.5, 1) - 1) < 1e-9);
  assert.ok(Math.abs(envelope(1 + RELEASE, 1)) < 1e-9);
  assert.ok(envelope(1.2, 1) < 1);
});

test('单音符窗口：age=0、播放长度含释音尾、增益按 velocity/127', () => {
  const note = { startSeconds: 2, endSeconds: 3, pitch: 60, velocity: 100 };
  const win = noteWindow(note, 2, 3 + RELEASE, 5);
  assert.equal(win.start, 2);
  assert.equal(win.age, 0);
  assert.equal(win.duration, 1);
  assert.ok(Math.abs(win.playDuration - (1 + RELEASE)) < 1e-9);
  assert.ok(Math.abs(win.gain - LEVEL * 100 / 127) < 1e-12);
  const pts = gainPoints(win);
  assert.equal(pts[0].at, 0);
  assert.ok(pts.every((p, i) => i === 0 || p.at >= pts[i - 1].at), '增益点时刻单调不减');
});

test('跨 20s 分块：长音在第二块保持原采样位置与包络，不重新起音', () => {
  const note = { startSeconds: 0, endSeconds: 25, pitch: 48, velocity: 100 };
  const first = noteWindow(note, 0, 20, 30);
  const second = noteWindow(note, 20, 25 + RELEASE, 30);
  assert.ok(first && second);
  assert.equal(first.start, 0);
  assert.equal(second.start, 20);
  assert.equal(second.age, 20, 'age 必须是相对音符起点的偏移');
  assert.ok(Math.abs(first.playDuration - 20) < 1e-9);
  // 最后一块延伸 to = endSeconds + RELEASE，故播放长度含 180ms 释音尾
  assert.ok(Math.abs(second.playDuration - (5 + RELEASE)) < 1e-9);
  assert.equal(second.startGain, second.gain, '跨块时包络已满，不再线性起音');
  assert.equal(gainPoints(second)[0].ramp, 'set');
});

test('音符超出采样长度时按采样长度截断，不产生负长度', () => {
  const note = { startSeconds: 0, endSeconds: 10, pitch: 60, velocity: 100 };
  assert.equal(noteWindow(note, 5, 10 + RELEASE, 3), null, 'age 已超过采样长度时该块无内容');
  const win = noteWindow(note, 0, 10 + RELEASE, 3);
  assert.ok(Math.abs(win.playDuration - 3) < 1e-9);
});

test('裁剪采样表：23 键覆盖 E2~C6，最近键与 playbackRate 正确', () => {
  assert.equal(SAMPLE_KEYS.length, 23);
  assert.equal(SAMPLE_KEYS[0], 40);   // E2
  assert.equal(SAMPLE_KEYS[SAMPLE_KEYS.length - 1], 84); // C6
  assert.equal(midiOf('C4'), 60);
  assert.equal(chooseSampleKey(61, SAMPLE_KEYS), 60, '等距时取较低键，行为确定');
  assert.equal(chooseSampleKey(63, SAMPLE_KEYS), 62, '等距时取较低键，行为确定');
  assert.ok(Math.abs(playbackRateFor(61, 60) - Math.pow(2, 1 / 12)) < 1e-12);
  assert.ok(BASE64_OF.get(60) && BASE64_OF.get(60).length > 1000, 'base64 采样内容必须实际存在');
});

test('requiredSampleKeys 去重、pianoDuration 含释音尾', () => {
  const keys = [48, 50, 52];
  const notes = [{ pitch: 48 }, { pitch: 49 }, { pitch: 52 }, { pitch: 48 }];
  assert.deepEqual(requiredSampleKeys(notes, keys), [48, 52]);
  const plan = {
    durationSeconds: 10,
    notes: [{ startSeconds: 9.5, endSeconds: 11, pitch: 60 }],
  };
  assert.ok(Math.abs(pianoDuration(plan) - (11 + RELEASE)) < 1e-9);
});
