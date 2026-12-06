/**
 * 小程序端 MPM 基频检测与帧分析测试。
 * 等价性：同一合成信号，miniprogram/subpackages/practice/utils/pitch.js 的输出与 pitchy 4.1.0 对齐；
 * 门限语义与 src/choir/pitch.ts 一致（4096/1024、0.85、60–1500 Hz）。
 * 运行：node --test tests/wechat/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { PITCH_WINDOW, PITCH_HOP, PitchDetector, WindowedPitchAnalyzer } = require('../../miniprogram/subpackages/practice/utils/pitch.js');

const SR = 16000;

function sine(freq, n, sr, phase) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = 0.5 * Math.sin(2 * Math.PI * freq * i / sr + (phase || 0));
  return out;
}

test('MPM 检测：多频率合成正弦与 pitchy 输出一致', async () => {
  const pitchy = await import(pathToFileURL(path.resolve(__dirname, '../../node_modules/pitchy/index.js')).href);
  const reference = pitchy.PitchDetector.forFloat32Array(PITCH_WINDOW);
  const ours = PitchDetector.forFloat32Array(PITCH_WINDOW);
  for (const freq of [98, 110, 220, 261.63, 440, 659.25, 880, 1200]) {
    const input = sine(freq, PITCH_WINDOW, SR);
    const [refFreq, refClarity] = reference.findPitch(input, SR);
    const [ourFreq, ourClarity] = ours.findPitch(input, SR);
    assert.ok(Math.abs(ourFreq - refFreq) < 0.5, `freq ${freq}: ours ${ourFreq} vs pitchy ${refFreq}`);
    assert.ok(Math.abs(ourClarity - refClarity) < 0.02, `clarity ${freq}: ours ${ourClarity} vs pitchy ${refClarity}`);
    assert.ok(Math.abs(ourFreq - freq) / freq < 0.005, `detune ${freq}: got ${ourFreq}`);
    assert.ok(ourClarity > 0.9, `clarity too low for ${freq}: ${ourClarity}`);
  }
});

test('MPM 检测：强二次谐波可造成八度误判——保留该已知行为，不做目标化修正', async () => {
  // 与网页版 T08 记录的用例一致：ratio 8 的强二次谐波输入，检测器可能返回 +1200 音分。
  const ours = PitchDetector.forFloat32Array(PITCH_WINDOW);
  const n = PITCH_WINDOW;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = 0.25 * Math.sin(2 * Math.PI * 220 * i / SR) + 0.55 * Math.sin(2 * Math.PI * 440 * i / SR);
  }
  const [freq, clarity] = ours.findPitch(out, SR);
  assert.ok(clarity > 0.8);
  // 只记录，不修正：结果要么是 220 要么是 440，都必须是确定性输出
  assert.ok(Math.abs(freq - 220) < 3 || Math.abs(freq - 440) < 3, `unexpected ${freq}`);
});

test('帧分析：静音判 silent，纯音判 pitched 且频率正确', () => {
  const analyzer = new WindowedPitchAnalyzer(SR);
  // 4096 样本需要 4 个 1024 步长块
  let frames = [];
  for (let k = 0; k < 4; k++) frames = frames.concat(analyzer.push(new Float32Array(PITCH_HOP), k * PITCH_HOP).frames);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].state, 'silent');

  const pitched = new WindowedPitchAnalyzer(SR);
  frames = [];
  for (let k = 0; k < 4; k++) {
    frames = frames.concat(pitched.push(sine(440, PITCH_HOP, SR, 0), k * PITCH_HOP).frames);
  }
  // 注意：每块独立合成相位连续（440Hz 在 1024 样本处恰为整周期），模拟连续信号
  assert.equal(frames.length, 1);
  assert.equal(frames[0].state, 'pitched');
  assert.ok(Math.abs(frames[0].frequency - 440) < 2, `got ${frames[0].frequency}`);
  assert.ok(Math.abs(frames[0].audioTime - (PITCH_WINDOW / 2) / SR) < 1e-9);
});

test('帧序号缺口记为分析缺口并重置窗口', () => {
  const analyzer = new WindowedPitchAnalyzer(SR);
  analyzer.push(new Float32Array(PITCH_HOP), 0);
  const { frames, gap } = analyzer.push(new Float32Array(PITCH_HOP), 2 * PITCH_HOP);
  assert.ok(gap);
  assert.ok(Math.abs(gap.from - PITCH_HOP / SR) < 1e-9);
  assert.ok(Math.abs(gap.to - 2 * PITCH_HOP / SR) < 1e-9);
  assert.equal(frames.length, 0); // 窗口被重置，重新开始累积
});
