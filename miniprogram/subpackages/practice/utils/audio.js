/**
 * 音频引擎：起音（cue）、节拍器、钢琴采样播放，以及统一时钟。
 * 优先使用 wx.createWebAudioContext（基础库 2.19.0+）；
 * 不可用时退化为 Date.now() 时钟 + 无声视觉预备（起音按钮提示不可用）。
 *
 * 起音/预备拍为合成短音；「钢琴旋律跟唱 / 试听」使用随包分发的裁剪版
 * FluidR3 采样（CC BY 3.0，署名见 piano/LICENSE.txt），经 decodeAudioData
 * 解码为 AudioBuffer 后用 AudioBufferSourceNode 精确调度。
 * 采样不可用时不假装成功：由上层给出明确的能力提示（utils/piano.js）。
 */

const { applyInnerAudioOption } = require('../../../utils/audio-option.js');
const { ACCOMPANIMENT_GAIN } = require('../../../utils/piano-schedule.js');
const audioSession = require('./audio-session.js');

function frequencyOfMidi(midi) { return 440 * Math.pow(2, (midi - 69) / 12); }

const SILENT_WAV_BASE64 =
  'UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
let silentWavPath = '';

function primeIosAudioSession() {
  if (typeof wx === 'undefined' || typeof wx.createInnerAudioContext !== 'function') return;
  try {
    const userDir = wx.env && wx.env.USER_DATA_PATH;
    const fs = typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
    if (!userDir || !fs || typeof fs.writeFileSync !== 'function') return;
    const filePath = `${userDir}/_dolce_audio_unlock.wav`;
    if (silentWavPath !== filePath) {
      fs.writeFileSync(filePath, SILENT_WAV_BASE64, 'base64');
      silentWavPath = filePath;
    }
    const inner = wx.createInnerAudioContext();
    let destroyed = false;
    const cleanup = () => {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(guard);
      try { inner.destroy?.(); } catch (_) { /* ignore */ }
    };
    const guard = setTimeout(cleanup, 1500);
    guard?.unref?.();
    if ('obeyMuteSwitch' in inner) inner.obeyMuteSwitch = false;
    inner.volume = 0.01;
    inner.onEnded?.(cleanup);
    inner.onError?.(cleanup);
    inner.src = filePath;
    inner.play?.();
  } catch (_) { /* Best-effort iOS AVAudioSession unlock when mute switch is on. */ }
}

let nextEngineId = 0;

function createAudioEngine(sessionOpts = {}) {
  let ctx = null;
  let available = false;
  let lifecycleGen = 0;
  let resuming;
  let suspending;
  let intentionalSuspend = false;
  let masterOutput;
  let accompanimentBus;
  let sessionPrimed = false;
  let handlers = sessionOpts;
  const tones = new Set();
  const clicks = new Set();
  const buffers = new Set();
  const fadeGains = new WeakMap();
  const owner = {
    id: sessionOpts.id ?? 'audio-' + ++nextEngineId,
    get intentionalSuspend() { return intentionalSuspend; },
    stopRecording: () => handlers.stopRecording?.(),
    onPause(event) {
      try { return handlers.onPause?.(event); }
      finally { pause(); }
    },
    onInvalidate: (event) => handlers.onInvalidate?.(event),
    onInterruptionEnd: (event) => handlers.onInterruptionEnd?.(event),
    close,
  };

  function openContext() {
    resuming = null;
    intentionalSuspend = false;
    audioSession.acquire(owner);
    try {
      ctx = typeof wx !== 'undefined' && typeof wx.createWebAudioContext === 'function'
        ? wx.createWebAudioContext() : null;
    } catch (_) {
      ctx = null;
    }
    available = !!ctx;
    audioSession.attachContext(owner, ctx);
  }
  audioSession.reapplyRouteOption();
  openContext();
  const startWallClock = Date.now();

  function ensureReady() {
    audioSession.reapplyRouteOption();
    if (audioSession.getState().interrupted) return false;
    if (!sessionPrimed) {
      sessionPrimed = true;
      primeIosAudioSession();
    }
    const gen = lifecycleGen;
    if (suspending) return suspending.then(() => gen === lifecycleGen ? ensureReady() : false);
    if (!ctx || ctx.state === 'closed') {
      if (ctx) closeContext();
      openContext();
    }
    intentionalSuspend = false;
    if (!resuming && ctx?.state && ctx.state !== 'running' && ctx.state !== 'closed'
      && typeof ctx.resume === 'function') {
      const context = ctx;
      let pending;
      try { pending = Promise.resolve(context.resume()).then(() => true); }
      catch (error) { closeContext(); throw error; }
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
        timer?.unref?.();
      });
      const resume = Promise.race([pending, timeout]).then((resumed) => {
        if (gen !== lifecycleGen || ctx !== context) return false;
        if (resumed) return true;
        closeContext();
        openContext();
        return !!ctx && (!ctx.state || ctx.state === 'running');
      }).finally(() => {
        clearTimeout(timer);
        if (resuming === resume) resuming = null;
      });
      resuming = resume;
    }
    if (!resuming) return;
    return resuming.then((ready) => ready && gen === lifecycleGen, (error) => {
      if (gen !== lifecycleGen) return false;
      closeContext();
      throw error;
    });
  }

  function trackTone(node, cleanup, nodes = tones) {
    nodes.add(node);
    node.onended = () => {
      nodes.delete(node);
      node.disconnect?.();
      cleanup?.();
    };
  }

  function stopNodes(nodes) {
    for (const node of nodes) stopSource(node);
    nodes.clear();
  }

  function stopClicks() {
    stopNodes(clicks);
  }

  function stopTones() {
    stopNodes(tones);
    stopClicks();
  }

  function pause() {
    lifecycleGen++;
    sessionPrimed = false;
    stopTones();
    stopNodes(buffers);
    if (suspending) return suspending;
    if (ctx && typeof ctx.suspend === 'function' && typeof ctx.resume === 'function') {
      intentionalSuspend = true;
      if (!resuming && (ctx.state === 'suspended' || ctx.state === 'interrupted')) return;
      const context = ctx;
      const pending = (async () => {
        if (resuming) await resuming.catch(() => {});
        if (ctx === context) await context.suspend();
      })().catch(() => { if (ctx === context) closeContext(); }).finally(() => {
        if (suspending === pending) suspending = null;
      });
      suspending = pending;
      return suspending;
    }
    closeContext();
  }

  /** 统一时钟（秒）。WebAudio 用 currentTime，否则用墙钟。 */
  function now() {
    if (ctx) return Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
    return (Date.now() - startWallClock) / 1000;
  }

  function ensureMasterOutput() {
    if (masterOutput) return masterOutput;
    if (!ctx.destination || typeof ctx.createGain !== 'function') return ctx.destination;
    const masterBus = ctx.createGain();
    masterBus.gain.value = 1.35;
    if (typeof ctx.createDynamicsCompressor === 'function') {
      const compressor = ctx.createDynamicsCompressor();
      const settings = { threshold: -8, knee: 12, ratio: 6, attack: 0.003, release: 0.15 };
      for (const [key, value] of Object.entries(settings)) {
        const param = compressor[key];
        if (param && typeof param === 'object') param.value = value;
      }
      masterBus.connect(compressor);
      compressor.connect(ctx.destination);
    } else {
      masterBus.connect(ctx.destination);
    }
    masterOutput = masterBus;
    return masterOutput;
  }

  /**
   * 播放一个钢琴式衰减音。
   * @param midi 音高；durationSeconds 名义时长；at 起始时钟（缺省立即）
   */
  function playTone(midi, durationSeconds, at, gainScale = 1, maxEndAt, elapsed = 0) {
    if (typeof ctx?.createOscillator !== 'function' || typeof ctx.createGain !== 'function') return false;
    const t = at === undefined ? ctx.currentTime : Math.max(ctx.currentTime, at);
    const endAt = Math.min(t + durationSeconds + 0.1, Number.isFinite(maxEndAt) ? maxEndAt : Infinity);
    if (!(endAt > t)) return false;
    const attackAt = Math.min(t + 0.02, t + (endAt - t) / 2);
    const decayAt = Math.min(t + Math.max(0.2, durationSeconds), endAt);
    const peak = Math.max(0.01, Math.min(0.85, 0.85 * gainScale));
    const osc = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();
    const freq = frequencyOfMidi(midi);
    osc.type = 'triangle';
    osc.frequency.value = freq;
    osc2.type = 'sine';
    osc2.frequency.value = freq * 2;
    const g2 = ctx.createGain();
    g2.gain.value = 0.25;
    gain.gain.setValueAtTime(elapsed >= 0.02 ? peak : Math.max(0.0001, peak * elapsed / 0.02), t);
    if (elapsed < 0.02) gain.gain.exponentialRampToValueAtTime(peak, Math.max(t, attackAt - elapsed));
    gain.gain.exponentialRampToValueAtTime(0.0001, decayAt);
    osc.connect(gain);
    osc2.connect(g2);
    g2.connect(gain);
    gain.connect(ensureMasterOutput());
    trackTone(osc, () => gain.disconnect?.());
    trackTone(osc2, () => g2.disconnect?.());
    osc.start(t);
    osc2.start(t);
    osc.stop(endAt);
    osc2.stop(endAt);
    return true;
  }

  /** 节拍器咔哒声：短促高频脉冲。accent 为强拍。 */
  function playClick(at, accent, maxEndAt) {
    if (typeof ctx?.createOscillator !== 'function' || typeof ctx.createGain !== 'function' || !Number.isFinite(at)) return false;
    const now = ctx.currentTime;
    if (at < now - 0.05) return false;
    const startAt = Math.max(now, at);
    const limit = Number.isFinite(maxEndAt) ? maxEndAt : Infinity;
    const endAt = Math.min(startAt + 0.06, limit);
    if (endAt <= startAt + 0.002) return false;
    const attackAt = Math.min(startAt + 0.005, startAt + (endAt - startAt) / 2);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = accent ? 1320 : 880; // 与网页端 transport.ts::click 一致
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.70 : 0.45, attackAt);
    gain.gain.exponentialRampToValueAtTime(0.0001, endAt);
    osc.connect(gain);
    gain.connect(ensureMasterOutput());
    trackTone(osc, () => gain.disconnect?.(), clicks);
    osc.start(startAt);
    osc.stop(Math.min(startAt + 0.1, limit));
    return true;
  }

  /**
   * 把纯 base64 的 MP3 采样解码为 AudioBuffer。
   * 兼容 decodeAudioData 的「回调式」与「Promise 式」两种宿主实现。
   */
  function decodeMp3Base64(base64) {
    return new Promise((resolve, reject) => {
      if (!ctx) { reject(new Error('WebAudio 不可用')); return; }
      let buffer;
      try {
        buffer = wx.base64ToArrayBuffer(base64);
      } catch (err) {
        reject(new Error('MP3 base64 解码失败: ' + (err && err.message)));
        return;
      }
      let settled = false;
      function settle(callback, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        callback(value);
      }
      const fail = (error) => settle(reject, error);
      const done = (decoded) => settle(resolve, decoded);
      const timeout = setTimeout(() => fail(new Error('MP3 sample decode timed out')), 8000);
      timeout?.unref?.();
      try {
        const ret = ctx.decodeAudioData(buffer, done, fail);
        if (ret && typeof ret.then === 'function') ret.then(done, fail);
      } catch (err) {
        fail(err);
      }
    });
  }

  /**
   * 精确调度一个采样片段。
   * spec: { at, offset, duration, rate, points:[{at,value,ramp}] }
   * 返回 AudioBufferSourceNode（可供取消）；ctx 不可用时返回 null。
   */
  function scheduleBuffer(buffer, spec, output) {
    if (!buffer || typeof ctx?.createBufferSource !== 'function' || typeof ctx.createGain !== 'function') return null;
    const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
    const startAt = Number.isFinite(spec.at) ? Math.max(now, spec.at) : now;
    const bufferDuration = Number.isFinite(buffer.duration) && buffer.duration > 0 ? buffer.duration : Infinity;
    const safeOffset = Math.max(0, Math.min(bufferDuration, Number(spec.offset) || 0));
    const maxDur = Math.max(0, bufferDuration - safeOffset);
    const safeDuration = Number.isFinite(spec.duration) ? Math.min(spec.duration, maxDur) : undefined;
    if (!Number.isFinite(safeOffset) || maxDur <= 0 || (safeDuration !== undefined && safeDuration <= 0)) return null;
    const src = ctx.createBufferSource();
    const amp = ctx.createGain();
    src.buffer = buffer;
    const rate = Math.max(0.5, Math.min(4.0, spec.rate));
    if (spec.rate != null && Number.isFinite(rate) && src.playbackRate) src.playbackRate.value = rate;
    src.connect(amp);
    const destination = output || ensureMasterOutput();
    const fade = spec.fadeOnStop ? ctx.createGain() : null;
    amp.connect(fade || destination);
    if (fade) {
      fade.connect(destination);
      fadeGains.set(src, fade);
    }
    const points = spec.points && spec.points.length
      ? spec.points
      : [{ at: 0, value: 1, ramp: 'set' }];
    amp.gain.value = points[0].value;
    let prevT = startAt;
    for (const p of points) {
      const t = Number.isFinite(p.at) ? Math.max(prevT, startAt + p.at) : prevT;
      prevT = t;
      if (p.ramp === 'linear') amp.gain.linearRampToValueAtTime(p.value, t);
      else amp.gain.setValueAtTime(p.value, t);
    }
    src.onended = () => {
      buffers.delete(src);
      if (typeof src.disconnect === 'function') src.disconnect();
      if (typeof amp.disconnect === 'function') amp.disconnect();
      fade?.disconnect?.();
      fadeGains.delete(src);
    };
    buffers.add(src);
    try {
      src.start(startAt, safeOffset, safeDuration);
    } catch (error) {
      buffers.delete(src);
      src.onended = null;
      fadeGains.delete(src);
      for (const node of [src, amp, fade]) {
        try { node?.disconnect?.(); } catch (_) { /* 保留 start 的原始错误并清理其余节点 */ }
      }
      throw error;
    }
    return src;
  }

  function scheduleAccompanimentBuffer(buffer, spec) {
    if (typeof ctx?.createGain !== 'function') return null;
    if (!accompanimentBus) {
      accompanimentBus = ctx.createGain();
      accompanimentBus.gain.value = ACCOMPANIMENT_GAIN;
      accompanimentBus.connect(ensureMasterOutput());
    }
    return scheduleBuffer(buffer, spec, accompanimentBus);
  }

  function stopSource(node, fadeSeconds) {
    if (!node || typeof node.stop !== 'function') return;
    const fade = fadeSeconds > 0 && fadeGains.get(node);
    try {
      if (fade && ctx) {
        const at = ctx.currentTime;
        fade.gain.setValueAtTime(1, at);
        fade.gain.linearRampToValueAtTime(0, at + fadeSeconds);
        node.stop(at + fadeSeconds);
        return;
      }
    } catch (err) { /* 宿主不支持淡出时直接停止。 */ }
    buffers.delete(node);
    try { node.stop(); } catch (err) { /* 已结束 */ }
  }

  function closeContext() {
    intentionalSuspend = true;
    stopTones();
    stopNodes(buffers);
    audioSession.attachContext(owner, null);
    ctx = null;
    masterOutput = null;
    accompanimentBus = null;
    available = false;
  }

  function close() {
    lifecycleGen++;
    sessionPrimed = false;
    resuming = null;
    suspending = null;
    closeContext();
    audioSession.release(owner);
  }

  /** 支持解码 MP3 采样需要 decodeAudioData + base64ToArrayBuffer 两个接口。 */
  function canDecodeSamples() {
    return !!(ctx && typeof ctx.decodeAudioData === 'function'
      && typeof wx !== 'undefined' && typeof wx.base64ToArrayBuffer === 'function');
  }

  return {
    get available() { return available; },
    get canDecodeSamples() { return canDecodeSamples(); },
    get context() { return ctx; },
    onSessionEvent(nextHandlers) { handlers = nextHandlers || {}; },
    notifyPageHide: () => audioSession.notifyPageHide(owner),
    ensureReady,
    pause,
    now,
    playTone,
    stopTones,
    stopClicks,
    playClick,
    decodeMp3Base64,
    scheduleBuffer,
    scheduleAccompanimentBuffer,
    stopSource,
    close,
  };
}

module.exports = { applyInnerAudioOption, createAudioEngine, frequencyOfMidi };
