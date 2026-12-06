const { createAudioEngine } = require('../utils/audio.js');
const audioSession = require('../utils/audio-session.js');
const { createPcmRecorder, ensureRecordPermission, REQUEST_SAMPLE_RATE } = require('../utils/recorder.js');

const CAL_STORAGE_KEY = 'dolce_latency_cal_v1';
const PULSE_OFFSETS_SECONDS = [0.25, 0.95, 1.65];
const CAPTURE_DURATION_SECONDS = 2.45;
const MAX_LOOPBACK_SECONDS = 0.6;
const MANUAL_MAX_MS = 300;
const MIN_SNR_DB = 10;
const MIN_PEAK_RMS = 0.008;

const DEFAULT_CAL_TEXT = {
  title: '耳机延迟校准',
  instruction: '请戴好耳机并在安静环境下点击开始校准，仅使用本机测出耳机延迟，绝不上传任何声音',
  privacyHint: '校准过程仅在本地分析脉冲回声，音频片段测量完成后立即丢弃。',
  statusCalibrated: '当前状态：已校准',
  statusUncalibrated: '当前状态：未校准',
  recalibrationNotice: '检测到音频通道切换或系统中断，原校准已失效，请重新校准耳机延迟。',
  startButton: '开始自动校准',
  runningButton: '正在发送并聆听校准音…',
  cancelButton: '取消校准',
  manualTitle: '手动延迟设置（0–300 毫秒）',
  manualHint: '如果耳机隔音很好、麦克风听不到耳机回声，可拖动下方滑块手动估算并保存延迟。',
  manualNoLoopback: '未检测到清晰的耳机回环脉冲声，请调大耳机音量靠近麦克风重试，或直接用下方滑块手动设置（0–300 ms）。',
  saveManualButton: '保存手动延迟',
  resetButton: '清除校准',
  backButton: '返回',
  successLoopback: '校准完成，当前耳机延迟约为',
  successManual: '已保存手动延迟设置：',
  micDenied: '未获得麦克风权限或未同意隐私指引，可使用下方手动延迟设置。',
  micUnsupported: '当前环境不支持自动录音校准，请使用下方手动延迟设置。',
  audioUnavailable: '当前环境音频播放不可用，请使用下方手动延迟设置。',
};

function setUpdaterBusy(task, active) {
  const updater = typeof getApp === 'function' ? getApp()?.updater : null;
  if (active) updater?.setBusyTask?.(task);
  else updater?.clearBusyTask?.(task);
}

function resolveCalibrationBranding() {
  const app = typeof getApp === 'function' ? getApp() : null;
  const raw = (app && app.globalData && app.globalData.branding) || {};
  const calibration = { ...DEFAULT_CAL_TEXT, ...(raw.calibration || {}) };
  return { ...raw, calibration };
}

function resolveStorage(storage) {
  if (storage && typeof storage.getStorageSync === 'function' && typeof storage.setStorageSync === 'function') {
    return storage;
  }
  if (typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function' && typeof wx.setStorageSync === 'function') {
    return wx;
  }
  return null;
}

function readCalibration(storage) {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getStorageSync(CAL_STORAGE_KEY);
    if (!raw || typeof raw !== 'object') return null;
    const seconds = Number(raw.seconds);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_LOOPBACK_SECONDS) return null;
    const ms = Number.isFinite(Number(raw.ms)) ? Math.round(Number(raw.ms)) : Math.round(seconds * 1000);
    return {
      version: 1,
      seconds,
      ms,
      calibrated: Boolean(raw.calibrated),
      method: raw.method === 'manual' ? 'manual' : 'loopback',
      snrDb: Number.isFinite(Number(raw.snrDb)) ? Math.round(Number(raw.snrDb) * 10) / 10 : null,
      invalidatedReason: typeof raw.invalidatedReason === 'string' ? raw.invalidatedReason : '',
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    };
  } catch (_) {
    return null;
  }
}

function saveCalibration(entry, storage) {
  const seconds = Math.max(0, Math.min(MAX_LOOPBACK_SECONDS, Number(entry && entry.seconds) || 0));
  const ms = Math.round(seconds * 1000);
  const record = {
    version: 1,
    seconds: Math.round(seconds * 10000) / 10000,
    ms,
    calibrated: Boolean(entry && entry.calibrated),
    method: entry && entry.method === 'manual' ? 'manual' : 'loopback',
    snrDb: entry && Number.isFinite(Number(entry.snrDb)) ? Math.round(Number(entry.snrDb) * 10) / 10 : null,
    invalidatedReason: entry && typeof entry.invalidatedReason === 'string' ? entry.invalidatedReason : '',
    updatedAt: entry && Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : Date.now(),
  };
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setStorageSync(CAL_STORAGE_KEY, record);
    } catch (_) { /* 仅本地缓存失败 */ }
  }
  return record;
}

function invalidateStoredCalibration(reason = 'route_changed', storage) {
  const existing = readCalibration(storage);
  const seconds = existing ? existing.seconds : 0;
  return saveCalibration({
    version: 1,
    seconds,
    calibrated: false,
    method: existing ? existing.method : 'loopback',
    snrDb: existing ? existing.snrDb : null,
    invalidatedReason: String(reason || 'route_changed'),
    updatedAt: Date.now(),
  }, storage);
}

/**
 * 测量回环脉冲往返延迟 [0 .. 0.6s] 并校验信噪比。
 * 使用去直流 RMS 包络与模板互相关（1 ms 步进），对相位反转与硬件滤波具备鲁棒性。
 */
function measureLoopbackLatency(samples, sampleRate = REQUEST_SAMPLE_RATE, pulseOffsetsSeconds = PULSE_OFFSETS_SECONDS) {
  if (!samples || !samples.length || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return { calibrated: false, seconds: null, ms: null, snrDb: 0, peakRms: 0, reason: 'empty_buffer' };
  }
  const offsets = Array.isArray(pulseOffsetsSeconds) && pulseOffsetsSeconds.length
    ? pulseOffsetsSeconds
    : PULSE_OFFSETS_SECONDS;
  const hopSamples = Math.max(1, Math.round(sampleRate * 0.001));
  const winSamples = Math.max(hopSamples, Math.round(sampleRate * 0.01));
  const frameCount = Math.max(0, Math.floor((samples.length - winSamples) / hopSamples) + 1);
  if (frameCount < 10) {
    return { calibrated: false, seconds: null, ms: null, snrDb: 0, peakRms: 0, reason: 'buffer_too_short' };
  }

  const halfWin = Math.floor(winSamples / 2);
  const env = new Float32Array(frameCount);
  for (let m = 0; m < frameCount; m++) {
    const center = m * hopSamples;
    const start = Math.max(0, center - halfWin);
    const end = Math.min(samples.length, center + halfWin);
    const count = Math.max(1, end - start);
    let sum = 0;
    for (let i = start; i < end; i++) sum += samples[i];
    const mean = sum / count;
    let sq = 0;
    for (let i = start; i < end; i++) {
      const d = samples[i] - mean;
      sq += d * d;
    }
    env[m] = Math.sqrt(sq / count);
  }

  const sorted = Array.from(env).sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.3)] || 0;
  const templateFrames = Math.max(10, Math.round((0.05 * sampleRate) / hopSamples));
  const maxLagFrames = Math.min(frameCount - 1, Math.round((MAX_LOOPBACK_SECONDS * sampleRate) / hopSamples));

  let bestLagFrames = 0;
  let bestScore = -1;
  for (let lag = 0; lag <= maxLagFrames; lag++) {
    let score = 0;
    let pulsesCovered = 0;
    for (const offsetSec of offsets) {
      const baseFrame = Math.round((offsetSec * sampleRate) / hopSamples) + lag;
      if (baseFrame < 0 || baseFrame + templateFrames > frameCount) continue;
      pulsesCovered++;
      for (let k = 0; k < templateFrames; k++) {
        const val = Math.max(0, env[baseFrame + k] - noiseFloor);
        score += val;
      }
    }
    if (pulsesCovered > 0) {
      const avgScore = score / (pulsesCovered * templateFrames);
      if (avgScore > bestScore) {
        bestScore = avgScore;
        bestLagFrames = lag;
      }
    }
  }

  let peakRms = 0;
  const pulseMask = new Uint8Array(frameCount);
  for (const offsetSec of offsets) {
    const startF = Math.round((offsetSec * sampleRate) / hopSamples) + bestLagFrames;
    const endF = Math.min(frameCount, startF + templateFrames + Math.round(0.04 * sampleRate / hopSamples));
    const maskStart = Math.max(0, startF - Math.round(0.01 * sampleRate / hopSamples));
    for (let k = maskStart; k < endF; k++) pulseMask[k] = 1;
    let localPeak = 0;
    for (let k = Math.max(0, startF); k < Math.min(frameCount, startF + templateFrames); k++) {
      if (env[k] > localPeak) localPeak = env[k];
    }
    peakRms += localPeak;
  }
  peakRms /= offsets.length;

  let noiseSq = 0;
  let noiseN = 0;
  for (let m = 0; m < frameCount; m++) {
    if (pulseMask[m]) continue;
    noiseSq += env[m] * env[m];
    noiseN++;
  }
  const noiseRms = noiseN > 0 ? Math.sqrt(noiseSq / noiseN) : noiseFloor;
  const snrDb = 20 * Math.log10(Math.max(peakRms, 1e-7) / Math.max(noiseRms, 1e-6));
  const seconds = Math.round(((bestLagFrames * hopSamples) / sampleRate) * 10000) / 10000;
  const ms = Math.round(seconds * 1000);
  const calibrated = peakRms >= MIN_PEAK_RMS && snrDb >= MIN_SNR_DB && seconds >= 0 && seconds <= MAX_LOOPBACK_SECONDS;

  return {
    calibrated,
    seconds: calibrated ? seconds : null,
    ms: calibrated ? ms : null,
    snrDb: Math.round(snrDb * 10) / 10,
    peakRms: Math.round(peakRms * 10000) / 10000,
    reason: calibrated ? 'ok' : (peakRms < MIN_PEAK_RMS ? 'no_loopback' : 'low_snr'),
  };
}

function concatBlocks(blocks, maxSamples) {
  let total = 0;
  for (const b of blocks) total += b.length;
  const size = Math.min(total, maxSamples);
  const out = new Float32Array(size);
  let pos = 0;
  for (const b of blocks) {
    if (pos >= size) break;
    const take = Math.min(b.length, size - pos);
    out.set(take === b.length ? b : b.subarray(0, take), pos);
    pos += take;
  }
  return out;
}

const pageConfig = {
  data: {
    branding: null,
    text: DEFAULT_CAL_TEXT,
    phase: 'idle',
    calibrated: false,
    calibratedMs: 0,
    method: 'loopback',
    manualMs: 60,
    manualMaxMs: MANUAL_MAX_MS,
    recalibrationNotice: '',
    statusNotice: '',
    showManualFallback: true,
  },

  onLoad(options) {
    const branding = resolveCalibrationBranding();
    this.setData({ branding, text: branding.calibration });
    this._calTimer = null;
    this._blocks = [];
    this._samplesCount = 0;
    this.engine = null;
    this.recorder = null;
    this._externalInvalidated = Boolean(options && options.invalidated === '1');
    this.syncStateFromStorage();
  },

  onShow() {
    this.syncStateFromStorage();
  },

  onHide() {
    this.teardownActiveRun();
  },

  onUnload() {
    this.teardownActiveRun();
  },

  syncStateFromStorage() {
    const stored = readCalibration();
    const sessionState = audioSession.getState();
    let calibrated = Boolean(stored && stored.calibrated);
    let recalibrationNotice = '';
    if (this._externalInvalidated || sessionState.interrupted || (stored && !stored.calibrated && stored.invalidatedReason)) {
      calibrated = false;
      recalibrationNotice = DEFAULT_CAL_TEXT.recalibrationNotice;
    }
    const ms = stored && Number.isFinite(stored.ms) ? stored.ms : 0;
    const manualMs = Math.max(0, Math.min(MANUAL_MAX_MS, ms || 60));
    if (calibrated && !sessionState.interrupted) {
      audioSession.setCalibrated(true);
    }
    this.setData({
      calibrated,
      calibratedMs: calibrated ? ms : 0,
      method: stored ? stored.method : 'loopback',
      manualMs,
      recalibrationNotice,
    });
  },

  teardownActiveRun() {
    setUpdaterBusy('calibrating', false);
    if (this._calTimer) {
      clearTimeout(this._calTimer);
      this._calTimer = null;
    }
    if (this.recorder) {
      try { this.recorder.stop(); } catch (_) { /* ignore */ }
      this.recorder = null;
    }
    if (this.engine) {
      try { this.engine.close(); } catch (_) { /* ignore */ }
      this.engine = null;
    }
    this._blocks = [];
    this._samplesCount = 0;
    if (this.data.phase === 'calibrating') {
      this.setData({ phase: 'idle' });
    }
  },

  onSessionInvalidate(event) {
    const reason = (event && event.reason) || 'audio_interrupted';
    invalidateStoredCalibration(reason);
    this.teardownActiveRun();
    this.setData({
      calibrated: false,
      calibratedMs: 0,
      phase: 'idle',
      recalibrationNotice: DEFAULT_CAL_TEXT.recalibrationNotice,
      statusNotice: '',
    });
  },

  async handleStartCalibration() {
    if (this.data.phase === 'calibrating') return;
    let started = false;
    setUpdaterBusy('calibrating', true);
    try {
    this.setData({
      phase: 'calibrating',
      recalibrationNotice: '',
      statusNotice: DEFAULT_CAL_TEXT.runningButton,
    });
    this._blocks = [];
    this._samplesCount = 0;

    try {
      await ensureRecordPermission();
    } catch (err) {
      const code = err && err.code;
      this.setData({
        phase: 'manual_fallback',
        showManualFallback: true,
        statusNotice: code === 'RECORDER_UNAVAILABLE'
          ? DEFAULT_CAL_TEXT.micUnsupported
          : DEFAULT_CAL_TEXT.micDenied,
      });
      return;
    }

    const engine = createAudioEngine({
      id: 'calibration',
      onInvalidate: (ev) => this.onSessionInvalidate(ev),
      onPause: () => {},
      onInterruptionEnd: () => {},
    });
    this.engine = engine;
    audioSession.reapplyRouteOption('headphone');
    let ready = false;
    try {
      ready = await engine.ensureReady();
    } catch (_) {
      ready = false;
    }
    if (!engine.available && ready === false) {
      this.teardownActiveRun();
      this.setData({
        phase: 'manual_fallback',
        showManualFallback: true,
        statusNotice: DEFAULT_CAL_TEXT.audioUnavailable,
      });
      return;
    }

    const maxSamples = Math.round(CAPTURE_DURATION_SECONDS * REQUEST_SAMPLE_RATE);
    let recorder;
    try {
      recorder = createPcmRecorder({
        now: () => engine.now(),
        onBlock: (block) => {
          if (this.data.phase !== 'calibrating') return;
          if (this._samplesCount >= maxSamples) return;
          const copy = new Float32Array(block);
          this._blocks.push(copy);
          this._samplesCount += copy.length;
        },
        onError: () => {
          this.teardownActiveRun();
          this.setData({
            phase: 'manual_fallback',
            showManualFallback: true,
            statusNotice: DEFAULT_CAL_TEXT.manualNoLoopback,
          });
        },
        onInterruption: () => this.onSessionInvalidate({ reason: 'recorder_interruption' }),
        onUnexpectedStop: () => {
          if (this.data.phase === 'calibrating') this.finishCalibrationMeasurement();
        },
      });
      this.recorder = recorder;
      recorder.start();
    } catch (_) {
      this.teardownActiveRun();
      this.setData({
        phase: 'manual_fallback',
        showManualFallback: true,
        statusNotice: DEFAULT_CAL_TEXT.micUnsupported,
      });
      return;
    }

    const startAt = engine.now();
    for (const offset of PULSE_OFFSETS_SECONDS) {
      engine.playClick(startAt + offset, true);
    }

    this._calTimer = setTimeout(() => {
      this._calTimer = null;
      this.finishCalibrationMeasurement();
    }, Math.round(CAPTURE_DURATION_SECONDS * 1000) + 120);
    this._calTimer?.unref?.();
    started = true;
    } finally {
      if (!started) setUpdaterBusy('calibrating', false);
    }
  },

  finishCalibrationMeasurement() {
    if (this.data.phase !== 'calibrating') return;
    const maxSamples = Math.round(CAPTURE_DURATION_SECONDS * REQUEST_SAMPLE_RATE);
    const buffer = concatBlocks(this._blocks, maxSamples);
    this.teardownActiveRun();

    const measured = measureLoopbackLatency(buffer, REQUEST_SAMPLE_RATE, PULSE_OFFSETS_SECONDS);
    if (measured.calibrated) {
      const saved = saveCalibration({
        version: 1,
        seconds: measured.seconds,
        calibrated: true,
        method: 'loopback',
        snrDb: measured.snrDb,
        invalidatedReason: '',
      });
      audioSession.setCalibrated(true);
      this._externalInvalidated = false;
      this.setData({
        phase: 'done',
        calibrated: true,
        calibratedMs: saved.ms,
        method: 'loopback',
        manualMs: Math.min(MANUAL_MAX_MS, saved.ms),
        recalibrationNotice: '',
        statusNotice: `${DEFAULT_CAL_TEXT.successLoopback} ${saved.ms} ms`,
      });
      return measured;
    }

    this.setData({
      phase: 'manual_fallback',
      showManualFallback: true,
      statusNotice: DEFAULT_CAL_TEXT.manualNoLoopback,
    });
    return measured;
  },

  handleCancelCalibration() {
    this.teardownActiveRun();
    this.setData({
      phase: 'idle',
      statusNotice: '',
    });
  },

  handleManualSliderChange(e) {
    const raw = e && e.detail ? Number(e.detail.value) : this.data.manualMs;
    const manualMs = Math.max(0, Math.min(MANUAL_MAX_MS, Math.round(Number.isFinite(raw) ? raw : 0)));
    this.setData({ manualMs });
  },

  handleSaveManual() {
    const manualMs = Math.max(0, Math.min(MANUAL_MAX_MS, Math.round(Number(this.data.manualMs) || 0)));
    const saved = saveCalibration({
      version: 1,
      seconds: manualMs / 1000,
      calibrated: true,
      method: 'manual',
      snrDb: null,
      invalidatedReason: '',
    });
    audioSession.setCalibrated(true);
    this._externalInvalidated = false;
    this.setData({
      phase: 'done',
      calibrated: true,
      calibratedMs: saved.ms,
      method: 'manual',
      manualMs,
      recalibrationNotice: '',
      statusNotice: `${DEFAULT_CAL_TEXT.successManual} ${saved.ms} ms`,
    });
  },

  handleResetCalibration() {
    this.teardownActiveRun();
    invalidateStoredCalibration('manual_reset');
    audioSession.invalidateCalibration('manual_reset');
    this.setData({
      phase: 'idle',
      calibrated: false,
      calibratedMs: 0,
      recalibrationNotice: '',
      statusNotice: '已清除本机耳机延迟校准',
    });
  },

  handleBack() {
    if (typeof wx !== 'undefined' && typeof wx.navigateBack === 'function') {
      wx.navigateBack({
        fail: () => {
          if (typeof wx.switchTab === 'function') {
            wx.switchTab({ url: '/pages/about/about' });
          }
        },
      });
    }
  },
};

if (typeof Page === 'function') {
  Page(pageConfig);
}

module.exports = {
  CAL_STORAGE_KEY,
  PULSE_OFFSETS_SECONDS,
  CAPTURE_DURATION_SECONDS,
  MAX_LOOPBACK_SECONDS,
  MANUAL_MAX_MS,
  MIN_SNR_DB,
  MIN_PEAK_RMS,
  readCalibration,
  saveCalibration,
  invalidateStoredCalibration,
  measureLoopbackLatency,
};
