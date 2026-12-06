/**
 * 基频检测（MPM, McLeod Pitch Method）。
 *
 * 算法忠实移植自 pitchy 4.1.0（Ian Cleary, 0BSD, https://github.com/ianprime0509/pitchy），
 * 算法本身出自 Philip McLeod 与 Geoff Wyvill 的论文
 * 《A Smarter Way to Find Pitch》(http://miracle.otago.ac.nz/tartini/papers/A_Smarter_Way_to_Find_Pitch.pdf)。
 * 原库依赖 fft.js（MIT）做自相关；小程序端不引入 npm 依赖，
 * 此处用等价的内置紧凑基-2 FFT 完成同一「补零→DFT→共轭相乘→逆变换」自相关流程，
 * NSDF、关键极大值选取、抛物线插值与清晰度语义与 pitchy 完全一致。
 *
 * 窗口/门限常数与网页版 src/choir/pitch.ts 保持一致：
 * 窗长 4096、步长 1024、清晰度门槛 0.85、频率范围 60–1500 Hz。
 */

const PITCH_WINDOW = 4096;
const PITCH_HOP = 1024;

/* ---------------- 紧凑基-2 FFT（复数，交错 re/im 存储） ---------------- */

function ceilPow2(v) {
  v--;
  v |= v >> 1; v |= v >> 2; v |= v >> 4; v |= v >> 8; v |= v >> 16;
  v++;
  return v;
}

/** 就地迭代基-2 FFT。data 为交错 [re0,im0,re1,im1,...]，inverse 时共轭对称缩放。 */
function fftInPlace(data, inverse) {
  const n = data.length / 2;
  // 位反转重排
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = data[2 * i], ti = data[2 * i + 1];
      data[2 * i] = data[2 * j]; data[2 * i + 1] = data[2 * j + 1];
      data[2 * j] = tr; data[2 * j + 1] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angle = (2 * Math.PI / size) * (inverse ? 1 : -1);
    const wr = Math.cos(angle), wi = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let cwr = 1, cwi = 0;
      for (let k = 0; k < half; k++) {
        const a = 2 * (start + k), b = 2 * (start + k + half);
        const br = data[b] * cwr - data[b + 1] * cwi;
        const bi = data[b] * cwi + data[b + 1] * cwr;
        data[b] = data[a] - br; data[b + 1] = data[a + 1] - bi;
        data[a] += br; data[a + 1] += bi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr; cwr = nwr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < data.length; i++) data[i] /= n;
  }
}

/** 自相关：与 pitchy Autocorrelator 相同流程（补零到 2N 的 2 次幂 → DFT → 模平方 → IDFT 取实部）。 */
class Autocorrelator {
  constructor(inputLength) {
    if (inputLength < 1) throw new Error('Input length must be at least one');
    this._inputLength = inputLength;
    this._size = ceilPow2(2 * inputLength);
    this._padded = new Float64Array(this._size);
    this._spectrum = new Float64Array(2 * this._size);
  }
  get inputLength() { return this._inputLength; }
  autocorrelate(input, output) {
    if (input.length !== this._inputLength) {
      throw new Error('Input must have length ' + this._inputLength + ' but had length ' + input.length);
    }
    const out = output || new Float64Array(input.length);
    const padded = this._padded, spectrum = this._spectrum;
    for (let i = 0; i < input.length; i++) padded[i] = input[i];
    for (let i = input.length; i < this._size; i++) padded[i] = 0;
    for (let i = 0; i < this._size; i++) { spectrum[2 * i] = padded[i]; spectrum[2 * i + 1] = 0; }
    fftInPlace(spectrum, false);
    for (let i = 0; i < spectrum.length; i += 2) {
      spectrum[i] = spectrum[i] * spectrum[i] + spectrum[i + 1] * spectrum[i + 1];
      spectrum[i + 1] = 0;
    }
    fftInPlace(spectrum, true);
    for (let i = 0; i < input.length; i++) out[i] = spectrum[2 * i];
    return out;
  }
}

/* ---------------- MPM 关键极大值与抛物线插值（逐行对应 pitchy） ---------------- */

function getKeyMaximumIndices(input) {
  const keyIndices = [];
  let lookingForMaximum = false;
  let max = -Infinity;
  let maxIndex = -1;
  for (let i = 1; i < input.length - 1; i++) {
    if (input[i - 1] <= 0 && input[i] > 0) {
      lookingForMaximum = true; maxIndex = i; max = input[i];
    } else if (input[i - 1] > 0 && input[i] <= 0) {
      lookingForMaximum = false;
      if (maxIndex !== -1) keyIndices.push(maxIndex);
    } else if (lookingForMaximum && input[i] > max) {
      max = input[i]; maxIndex = i;
    }
  }
  return keyIndices;
}

function refineResultIndex(index, data) {
  const x0 = index - 1, x1 = index, x2 = index + 1;
  const y0 = data[x0], y1 = data[x1], y2 = data[x2];
  const a = y0 / 2 - y1 + y2 / 2;
  const b = -(y0 / 2) * (x1 + x2) + y1 * (x0 + x2) - (y2 / 2) * (x0 + x1);
  const c = (y0 * x1 * x2) / 2 - y1 * x0 * x2 + (y2 * x0 * x1) / 2;
  const xMax = -b / (2 * a);
  const yMax = a * xMax * xMax + b * xMax + c;
  return [xMax, yMax];
}

class PitchDetector {
  static forFloat32Array(inputLength) { return new PitchDetector(inputLength); }
  constructor(inputLength) {
    this._autocorrelator = new Autocorrelator(inputLength);
    this._nsdfBuffer = new Float64Array(inputLength);
    this._clarityThreshold = 0.9;
    this._minVolumeAbsolute = 0.0;
  }
  get inputLength() { return this._autocorrelator.inputLength; }
  set clarityThreshold(threshold) {
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      throw new Error('clarityThreshold must be a number in the range (0, 1]');
    }
    this._clarityThreshold = threshold;
  }
  set minVolumeAbsolute(volume) {
    if (!Number.isFinite(volume) || volume < 0 || volume > 1.0) {
      throw new Error('minVolumeAbsolute must be a number in the range [0, 1.0]');
    }
    this._minVolumeAbsolute = volume;
  }
  /** @returns {[number, number]} [频率 Hz, 清晰度 0..1]；无法判定时 [0, 0] */
  findPitch(input, sampleRate) {
    if (this._belowMinimumVolume(input)) return [0, 0];
    this._nsdf(input);
    const keyMaximumIndices = getKeyMaximumIndices(this._nsdfBuffer);
    if (keyMaximumIndices.length === 0) return [0, 0];
    let nMax = -Infinity;
    for (const i of keyMaximumIndices) if (this._nsdfBuffer[i] > nMax) nMax = this._nsdfBuffer[i];
    const resultIndex = keyMaximumIndices.find((i) => this._nsdfBuffer[i] >= this._clarityThreshold * nMax);
    const refined = refineResultIndex(resultIndex, this._nsdfBuffer);
    return [sampleRate / refined[0], Math.min(refined[1], 1.0)];
  }
  _belowMinimumVolume(input) {
    if (this._minVolumeAbsolute === 0) return false;
    let squareSum = 0;
    for (let i = 0; i < input.length; i++) squareSum += input[i] * input[i];
    return Math.sqrt(squareSum / input.length) < this._minVolumeAbsolute;
  }
  _nsdf(input) {
    this._autocorrelator.autocorrelate(input, this._nsdfBuffer);
    let m = 2 * this._nsdfBuffer[0];
    let i;
    for (i = 0; i < this._nsdfBuffer.length && m > 0; i++) {
      this._nsdfBuffer[i] = (2 * this._nsdfBuffer[i]) / m;
      m -= input[i] * input[i] + input[input.length - i - 1] * input[input.length - i - 1];
    }
    for (; i < this._nsdfBuffer.length; i++) this._nsdfBuffer[i] = 0;
  }
}

/* ---------------- 帧分析（移植自 src/choir/pitch.ts，常数与状态语义一致） ---------------- */

class PitchAnalyzer {
  constructor(sampleRate) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000) throw new Error('Invalid audio sample rate');
    this.sampleRate = sampleRate;
    this._detector = PitchDetector.forFloat32Array(PITCH_WINDOW);
    this._recent = [];
    this.noiseRms = 0;
    this.resetStats();
  }
  resetStats() {
    this._stats = {
      totalCount: 0,
      pitchedCount: 0,
      uncertainCount: 0,
      silentCount: 0,
      midiSum: 0,
      minMidi: Infinity,
      maxMidi: -Infinity,
      midiBins: new Int32Array(128),
    };
  }
  analyze(samples, firstFrame) {
    if (samples.length !== PITCH_WINDOW) throw new Error('Pitch window size mismatch');
    let squares = 0;
    for (const x of samples) squares += x * x;
    const rms = Math.sqrt(squares / samples.length);
    const found = this._detector.findPitch(samples, this.sampleRate);
    const rawFrequency = found[0], clarity = found[1];
    const gate = Math.max(0.0015, this.noiseRms * 3);
    const state = rms < gate ? 'silent'
      : clarity < 0.85 || rawFrequency < 60 || rawFrequency > 1500 || !Number.isFinite(rawFrequency) ? 'uncertain'
      : 'pitched';
    let frequency = null;
    this._stats.totalCount += 1;
    if (state === 'pitched') {
      this._recent.push(rawFrequency);
      if (this._recent.length > 3) this._recent.shift();
      const sorted = this._recent.slice().sort((a, b) => a - b);
      frequency = sorted[Math.floor(sorted.length / 2)];
      const midi = 69 + 12 * Math.log2(frequency / 440);
      this._stats.pitchedCount += 1;
      this._stats.midiSum += midi;
      if (midi < this._stats.minMidi) this._stats.minMidi = midi;
      if (midi > this._stats.maxMidi) this._stats.maxMidi = midi;
      const bin = Math.max(0, Math.min(127, Math.round(midi)));
      this._stats.midiBins[bin] += 1;
    } else {
      this._recent = []; // 无效输入不得沿用上一次有效音高
      if (state === 'silent') this._stats.silentCount += 1;
      else this._stats.uncertainCount += 1;
    }
    return {
      audioTime: (firstFrame + PITCH_WINDOW / 2) / this.sampleRate,
      duration: PITCH_HOP / this.sampleRate,
      frequency,
      rawFrequency,
      clarity,
      rms,
      state,
    };
  }
  detectedMidiSummary() {
    const s = this._stats;
    let medianMidi = null;
    if (s.pitchedCount > 0) {
      const targetRank = Math.floor((s.pitchedCount - 1) / 2);
      let seen = 0;
      for (let m = 0; m < s.midiBins.length; m++) {
        seen += s.midiBins[m];
        if (seen > targetRank) { medianMidi = m; break; }
      }
    }
    return {
      totalCount: s.totalCount,
      pitchedCount: s.pitchedCount,
      uncertainCount: s.uncertainCount,
      silentCount: s.silentCount,
      meanMidi: s.pitchedCount > 0 ? s.midiSum / s.pitchedCount : null,
      medianMidi,
      minMidi: s.pitchedCount > 0 ? s.minMidi : null,
      maxMidi: s.pitchedCount > 0 ? s.maxMidi : null,
    };
  }
  reset() { this._recent = []; }
}

/** 以采样帧序号确立连续性，与消息到达时间无关；积压/丢帧记为分析缺口。 */
class WindowedPitchAnalyzer {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.pitch = new PitchAnalyzer(sampleRate);
    this._window = new Float32Array(PITCH_WINDOW);
    this._filled = 0;
    this._first = 0;
    this._expected = null;
  }
  get windowSeconds() { return PITCH_WINDOW / this.sampleRate; }

  push(block, firstFrame, acceptsWindow) {
    if (block.length !== PITCH_HOP || !Number.isInteger(firstFrame) || firstFrame < 0) {
      throw new Error('Invalid capture block');
    }
    let gap;
    if (this._expected !== null && firstFrame !== this._expected) {
      gap = { from: this._expected / this.sampleRate, to: firstFrame / this.sampleRate };
      this._filled = 0;
      this.pitch.reset();
    }
    if (!this._filled) this._first = firstFrame;
    this._expected = firstFrame + block.length;
    this._window.set(block, this._filled);
    this._filled += block.length;
    const frames = [];
    if (this._filled === PITCH_WINDOW) {
      const audioTime = this._first / this.sampleRate + this.windowSeconds / 2;
      if (!acceptsWindow || acceptsWindow(audioTime)) {
        frames.push(this.pitch.analyze(this._window, this._first));
      } else {
        this.pitch.reset();
      }
      this._window.copyWithin(0, PITCH_HOP);
      this._filled -= PITCH_HOP;
      this._first += PITCH_HOP;
    }
    return { frames, gap };
  }
  detectedMidiSummary() { return this.pitch.detectedMidiSummary(); }
  resetStats() { this.pitch.resetStats(); }
}

module.exports = {
  PITCH_WINDOW,
  PITCH_HOP,
  PitchDetector,
  PitchAnalyzer,
  WindowedPitchAnalyzer,
};
