/**
 * 录音采集封装：RecorderManager → PCM 帧 → 1024 样本块。
 * 请求参数：PCM 格式、单声道、16000 Hz（微信支持的离散采样率之一）。
 *
 * Wave 1 P0 修复：
 * - 以累计时钟漂移 `clockElapsed - cumulativeSamples / SR > 0.35s` 判定真缺口，
 *   消除 iOS CoreAudio `0/0/165ms` 突发送达导致的伪缺口时钟前移。
 * - 接近微信 600000ms 录音上限（约 585s）时无感分段重启，记录真实 onGap({ from, to })，
 *   不触发意外中断中止。
 *
 * 隐私：音频仅经 onBlock 流入本机实时分析，不落盘、不上传；
 * stop() 返回后不再处理任何帧。
 */

const { createPcmBlocker } = require('./pcm.js');
const { ensurePrivacyConsent } = require('../../../utils/privacy.js');

const REQUEST_SAMPLE_RATE = 16000;
const DRIFT_GAP_THRESHOLD_SECONDS = 0.35;
const MAX_SEGMENT_SECONDS = 585;
const RECORD_START_OPTIONS = {
  format: 'PCM',
  sampleRate: REQUEST_SAMPLE_RATE,
  numberOfChannels: 1,
  frameSize: 2, // KB：16bit 单声道下 2KB = 1024 样本，恰为一个分析步长
  duration: 600000,
};
const managerStates = new WeakMap();

function getManagerState(manager) {
  const existing = managerStates.get(manager);
  if (existing) return existing;
  const state = {
    owner: null,
    preparedOwner: null,
    flushingStop: null,
    pendingIntentionalStops: 0,
    pendingSegmentStops: 0,
  };
  managerStates.set(manager, state);
  manager.onFrameRecorded((res) => {
    const owner = state.owner ?? state.flushingStop;
    if (owner?.running && res?.frameBuffer) owner.pushFrame(res.frameBuffer);
  });
  manager.onError((res) => {
    // RecorderManager can report an error before the prepared wrapper starts.
    const owner = state.owner ?? state.preparedOwner;
    if (!owner) return;
    state.owner = null;
    state.preparedOwner = null;
    owner.detach();
    owner.handlers.onError?.(res);
  });
  manager.onInterruptionBegin(() => {
    // 系统音频中断（来电等）：通知当前练唱页停止采集。
    state.owner?.handlers.onInterruption?.();
  });
  manager.onStop((res) => {
    if (state.pendingIntentionalStops > 0) {
      state.pendingIntentionalStops -= 1;
      return;
    }
    const owner = state.owner;
    const proactiveSegment = state.pendingSegmentStops > 0;
    if (proactiveSegment) state.pendingSegmentStops -= 1;
    if (!owner?.running) return;
    if (proactiveSegment || owner.isNearSegmentLimit(res)) {
      owner.handleSegmentStop(res);
      return;
    }
    state.owner = null;
    owner.detach();
    owner.handlers.onUnexpectedStop?.();
  });
  return state;
}

/** 当前宿主是否提供录音接口（真机/开发者工具为 true，部分预览环境为 false）。 */
function hasRecorder() {
  return typeof wx !== 'undefined'
    && typeof wx.getRecorderManager === 'function'
    && typeof wx.authorize === 'function';
}

/**
 * createPcmRecorder({ onBlock, onGap, onError, onInterruption, onUnexpectedStop, now, segmentLimitSeconds })
 * now（可选）返回音频时钟秒数，用于累计时钟与样本偏移对比检测真缺口。
 * 返回 { start, stop, running, sampleRate }
 * 缺少录音接口时抛出 Error('RECORDER_UNAVAILABLE')。
 */
function createPcmRecorder(handlers) {
  if (!hasRecorder()) {
    const err = new Error('RECORDER_UNAVAILABLE');
    err.code = 'RECORDER_UNAVAILABLE';
    throw err;
  }
  const manager = wx.getRecorderManager();
  const state = getManagerState(manager);
  const segmentLimitSec = Number.isFinite(handlers?.segmentLimitSeconds) && handlers.segmentLimitSeconds > 0
    ? handlers.segmentLimitSeconds
    : MAX_SEGMENT_SECONDS;

  let captureStartTime;
  let cumulativeSamples = 0;
  let segmentStartClock;
  let segmentWallStartMs = 0;
  let segmentStoppedWallMs = 0;
  let segmentTimer = null;
  let pendingRestartGap = false;

  const blocker = createPcmBlocker((block, firstFrame) => {
    if (wrapper.running) handlers.onBlock(block, firstFrame);
  });

  function clearSegmentTimer() {
    if (segmentTimer !== null) {
      clearTimeout(segmentTimer);
      segmentTimer = null;
    }
  }

  function armSegmentTimer() {
    clearSegmentTimer();
    segmentTimer = setTimeout(() => {
      segmentTimer = null;
      wrapper.rotateSegment();
    }, segmentLimitSec * 1000);
    segmentTimer?.unref?.();
  }

  function emitGap(missingSamples) {
    if (missingSamples <= 0) return;
    const from = cumulativeSamples / REQUEST_SAMPLE_RATE;
    const to = (cumulativeSamples + missingSamples) / REQUEST_SAMPLE_RATE;
    blocker.skip(missingSamples);
    cumulativeSamples += missingSamples;
    handlers.onGap?.({ from, to });
  }

  const wrapper = {
    handlers,
    running: false,
    rotatingSegment: false,
    detach() {
      this.running = false;
      this.rotatingSegment = false;
      clearSegmentTimer();
      blocker.reset();
    },
    isNearSegmentLimit(res) {
      if (res && Number.isFinite(res.duration) && res.duration >= segmentLimitSec * 1000) return true;
      const time = handlers.now?.();
      if (Number.isFinite(time) && segmentStartClock !== undefined && (time - segmentStartClock) >= segmentLimitSec) {
        return true;
      }
      if (segmentWallStartMs > 0 && (Date.now() - segmentWallStartMs) >= segmentLimitSec * 1000) {
        return true;
      }
      return false;
    },
    rotateSegment() {
      if (!this.running || state.owner !== this || this.rotatingSegment) return;
      this.rotatingSegment = true;
      clearSegmentTimer();
      segmentStoppedWallMs = Date.now();
      state.pendingSegmentStops += 1;
      try {
        manager.stop();
      } catch (err) {
        if (state.pendingSegmentStops > 0) state.pendingSegmentStops -= 1;
        this.rotatingSegment = false;
        if (state.owner === this) state.owner = null;
        this.detach();
        handlers.onError?.(err);
      }
    },
    handleSegmentStop() {
      this.rotatingSegment = false;
      clearSegmentTimer();
      if (!this.running || state.owner !== this) return;
      pendingRestartGap = true;
      if (!segmentStoppedWallMs) segmentStoppedWallMs = Date.now();
      segmentStartClock = undefined;
      segmentWallStartMs = Date.now();
      armSegmentTimer();
      try {
        manager.start({ ...RECORD_START_OPTIONS });
      } catch (err) {
        if (state.owner === this) state.owner = null;
        this.detach();
        handlers.onError?.(err);
      }
    },
    pushFrame(buffer) {
      const chunkSamples = buffer.byteLength / Int16Array.BYTES_PER_ELEMENT;
      const time = handlers.now?.();
      if (Number.isFinite(time)) {
        if (captureStartTime === undefined) {
          captureStartTime = time - (cumulativeSamples + chunkSamples) / REQUEST_SAMPLE_RATE;
        }
        if (segmentStartClock === undefined) {
          segmentStartClock = time - chunkSamples / REQUEST_SAMPLE_RATE;
        }
        const clockElapsed = time - captureStartTime;
        const expectedSamplesAtEnd = Math.round(clockElapsed * REQUEST_SAMPLE_RATE);
        const expectedAudioEnd = (cumulativeSamples + chunkSamples) / REQUEST_SAMPLE_RATE;
        const drift = clockElapsed - expectedAudioEnd;
        if (pendingRestartGap) {
          pendingRestartGap = false;
          segmentStoppedWallMs = 0;
          emitGap(expectedSamplesAtEnd - (cumulativeSamples + chunkSamples));
        } else if (drift > DRIFT_GAP_THRESHOLD_SECONDS) {
          emitGap(expectedSamplesAtEnd - (cumulativeSamples + chunkSamples));
        }
      } else if (pendingRestartGap) {
        pendingRestartGap = false;
        const gapSec = segmentStoppedWallMs > 0 ? Math.max(0, (Date.now() - segmentStoppedWallMs) / 1000) : 0;
        segmentStoppedWallMs = 0;
        emitGap(Math.round(gapSec * REQUEST_SAMPLE_RATE));
      }

      blocker.push(buffer);
      cumulativeSamples += chunkSamples;

      if (Number.isFinite(time) && segmentStartClock !== undefined
          && (time - segmentStartClock) >= segmentLimitSec
          && this.running && !this.rotatingSegment) {
        this.rotateSegment();
      }
    },
  };
  state.preparedOwner = wrapper;

  return {
    get running() { return wrapper.running; },
    get sampleRate() { return REQUEST_SAMPLE_RATE; },
    start() {
      state.owner?.detach();
      blocker.reset();
      captureStartTime = undefined;
      cumulativeSamples = 0;
      segmentStartClock = undefined;
      segmentWallStartMs = Date.now();
      segmentStoppedWallMs = 0;
      pendingRestartGap = false;
      wrapper.rotatingSegment = false;
      state.preparedOwner = null;
      state.owner = wrapper;
      wrapper.running = true;
      armSegmentTimer();
      try {
        manager.start({ ...RECORD_START_OPTIONS });
      } catch (err) {
        if (state.owner === wrapper) state.owner = null;
        wrapper.detach();
        throw err;
      }
    },
    stop() {
      if (state.preparedOwner === wrapper) state.preparedOwner = null;
      if (!wrapper.running || state.flushingStop === wrapper) return;
      clearSegmentTimer();
      const wasRotating = wrapper.rotatingSegment;
      const pendingBefore = state.pendingIntentionalStops;
      if (!wasRotating) state.pendingIntentionalStops += 1;
      if (state.owner === wrapper) state.owner = null;
      state.flushingStop = wrapper;
      try {
        if (!wasRotating) manager.stop();
      } catch (err) {
        if (!wasRotating && state.pendingIntentionalStops > pendingBefore) {
          state.pendingIntentionalStops -= 1;
        }
        throw err;
      } finally {
        state.flushingStop = null;
        // 同步末帧可补齐分析块，剩余不足一步的样本不参与评分。
        wrapper.detach();
      }
    },
  };
}

/** 用户点击「开始练唱」后才核验隐私授权并申请麦克风权限。 */
function ensureRecordPermission(options) {
  if (!hasRecorder()) {
    const err = new Error('RECORDER_UNAVAILABLE');
    err.code = 'RECORDER_UNAVAILABLE';
    return Promise.reject(err);
  }
  const runAuthorize = () => new Promise((resolve, reject) => {
    wx.authorize({
      scope: 'scope.record',
      success: () => resolve(),
      fail: () => {
        const err = new Error('RECORD_PERMISSION_DENIED');
        err.code = 'RECORD_PERMISSION_DENIED';
        err.mode = 'listen_only';
        reject(err);
      },
    });
  });

  if (typeof wx === 'undefined' || typeof wx.getPrivacySetting !== 'function') {
    return runAuthorize();
  }

  return ensurePrivacyConsent(options).then((consent) => {
    if (!consent.agreed) {
      const err = new Error('PRIVACY_CONSENT_DECLINED');
      err.code = 'PRIVACY_CONSENT_DECLINED';
      err.mode = consent.mode || 'listen_only';
      err.reason = consent.reason;
      throw err;
    }
    return runAuthorize();
  });
}

module.exports = {
  createPcmRecorder,
  ensureRecordPermission,
  hasRecorder,
  REQUEST_SAMPLE_RATE,
  DRIFT_GAP_THRESHOLD_SECONDS,
  MAX_SEGMENT_SECONDS,
};
