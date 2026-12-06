const { applyInnerAudioOption, getAudioRoute } = require('../../../utils/audio-option.js');

let activeOwner = null;
let activeContext = null;
let stateChange = null;
let calibrated = false;
let interrupted = false;
let registeredWx;
let interruptionHandlers;

function callSafely(target, method, ...args) {
  try { target?.[method]?.(...args)?.catch?.(() => {}); }
  catch (_) { /* Host audio cleanup is best effort. */ }
}

function invalidateCalibration(reason) {
  calibrated = false;
  callSafely(activeOwner, 'onInvalidate', { reason, calibrated });
}

function interrupt(owner, reason) {
  calibrated = false;
  const event = { reason, calibrated };
  callSafely(owner, 'stopRecording');
  callSafely(owner, 'onPause', event);
  callSafely(owner, 'onInvalidate', event);
}

function registerInterruptionListeners() {
  const host = typeof wx === 'undefined' ? null : wx;
  if (host === registeredWx) return;
  const previous = registeredWx;
  const previousHandlers = interruptionHandlers;
  registeredWx = host;
  interrupted = false;
  if (previousHandlers) {
    callSafely(previous, 'offAudioInterruptionBegin', previousHandlers.begin);
    callSafely(previous, 'offAudioInterruptionEnd', previousHandlers.end);
  }
  const handlers = {
    begin() {
      if (handlers !== interruptionHandlers || host !== (typeof wx === 'undefined' ? null : wx)) return;
      interrupted = true;
      interrupt(activeOwner, 'interruption_begin');
    },
    end() {
      if (handlers !== interruptionHandlers || host !== (typeof wx === 'undefined' ? null : wx)) return;
      interrupted = false;
      calibrated = false;
      callSafely(activeOwner, 'onInterruptionEnd', { calibrated });
    },
  };
  interruptionHandlers = handlers;
  callSafely(host, 'onAudioInterruptionBegin', handlers.begin);
  callSafely(host, 'onAudioInterruptionEnd', handlers.end);
}

function detachContext() {
  if (stateChange && activeContext?.onstatechange === stateChange) activeContext.onstatechange = null;
  stateChange = null;
  activeContext = null;
}

function release(owner) {
  if (activeOwner !== owner) return;
  detachContext();
  activeOwner = null;
}

function acquire(owner) {
  registerInterruptionListeners();
  if (owner === activeOwner) return;
  const previous = activeOwner;
  calibrated = false;
  callSafely(previous, 'stopRecording');
  callSafely(previous, 'onPause', { reason: 'owner_changed', calibrated });
  callSafely(previous, 'close');
  const staleContext = activeContext;
  detachContext();
  if (staleContext?.state !== 'closed') callSafely(staleContext, 'close');
  activeOwner = owner;
}

function attachContext(owner, ctx) {
  if (activeOwner !== owner) return;
  if (activeContext === ctx) return;
  const staleContext = activeContext;
  detachContext();
  if (staleContext?.state !== 'closed') callSafely(staleContext, 'close');
  activeContext = ctx;
  if (!ctx || typeof ctx !== 'object') return;
  stateChange = () => {
    if (activeOwner !== owner || activeContext !== ctx) return;
    const state = ctx.state;
    if (state === 'interrupted' || (state === 'suspended' && !owner.intentionalSuspend)) {
      interrupt(owner, 'statechange:' + state);
    }
  };
  ctx.onstatechange = stateChange;
}

function notifyPageHide(owner) {
  if (activeOwner !== owner) return false;
  interrupt(owner, 'pagehide');
  return true;
}

function reapplyRouteOption(route = getAudioRoute()) {
  registerInterruptionListeners();
  return applyInnerAudioOption(route);
}

module.exports = {
  acquire, attachContext, release, notifyPageHide, reapplyRouteOption, invalidateCalibration,
  setCalibrated(value) { calibrated = Boolean(value) && !interrupted; },
  isCalibrated() { return calibrated; },
  getState() {
    return { hasActiveContext: !!activeContext, ownerId: activeOwner?.id ?? null, route: getAudioRoute(),
      calibrated, interrupted, contextState: activeContext?.state ?? null };
  },
};
