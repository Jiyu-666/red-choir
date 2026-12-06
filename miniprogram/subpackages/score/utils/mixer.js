/** Mix and slice existing PerformancePlans on their shared clock. */
const { RELEASE, ACCOMPANIMENT_GAIN } = require('../../../utils/piano-schedule.js');

const MIX_MODES = Object.freeze(['solo', 'lead', 'full', 'piano']);
const MIX_CHANNELS = Object.freeze(['S', 'A', 'T', 'B', 'piano']);
const MAX_CHANNEL_GAIN = 1.5;
const MIX_GAINS = Object.freeze({
  solo: Object.freeze({ lead: 1, voice: 0, piano: 0 }),
  lead: Object.freeze({ lead: 1, voice: 0.28, piano: 0.32 }),
  full: Object.freeze({ lead: 0.62, voice: 0.62, piano: 0.42 }),
  piano: Object.freeze({ lead: 0, voice: 0, piano: 0.85 }),
});
const CHANNEL_ORDER = { lead: 0, voice: 1, piano: 2 };
const EPSILON = 1e-6;

function normalizeMixMode(mode, hasPiano, fallback = 'lead') {
  const available = (value) => MIX_MODES.includes(value) && (value !== 'piano' || hasPiano);
  if (available(mode)) return mode;
  return available(fallback) ? fallback : 'lead';
}

function createChannelMixState({ mixMode = 'lead', activeRole = 'S', hasPiano = true, soloAccompaniment = false } = {}) {
  const preset = MIX_GAINS[normalizeMixMode(mixMode, true)];
  const pianoGain = mixMode === 'solo' && soloAccompaniment ? ACCOMPANIMENT_GAIN : preset.piano;
  return Object.fromEntries(MIX_CHANNELS.map((channel) => [channel, {
    gain: channel === 'piano' ? (hasPiano ? pianoGain : 0) : preset[channel === activeRole ? 'lead' : 'voice'],
    mute: false, solo: false,
  }]));
}

function resolveChannelGains({ mixMode = 'lead', activeRole = 'S', hasPiano = true, soloAccompaniment = false, channels = null } = {}) {
  const state = channels ?? createChannelMixState({ mixMode, activeRole, hasPiano, soloAccompaniment });
  const available = (channel) => channel !== 'piano' || hasPiano;
  const soloed = MIX_CHANNELS.some((channel) => state[channel]?.solo === true && !state[channel].mute);
  return Object.fromEntries(MIX_CHANNELS.map((channel) => {
    const { gain, mute, solo } = state[channel] || {};
    const level = Math.max(0, Math.min(MAX_CHANNEL_GAIN, Number(gain) || 0));
    return [channel, available(channel) && !mute && (!soloed || solo === true) ? level : 0];
  }));
}

function clampIndex(value, count) {
  return Math.max(0, Math.min(count - 1, Number.isNaN(Number(value)) ? 0 : Math.trunc(Number(value))));
}

function normalizeLoopRange(measureCount, startIndex, endIndex, enabled) {
  const start = clampIndex(startIndex, measureCount);
  const end = clampIndex(endIndex ?? start, measureCount);
  return {
    enabled: Boolean(enabled && measureCount > 0),
    startIndex: Math.min(start, end),
    endIndex: Math.max(start, end),
    startMeasure: measureCount > 0 ? Math.min(start, end) + 1 : null,
    endMeasure: measureCount > 0 ? Math.max(start, end) + 1 : null,
  };
}

function resolveOccurrenceIndex(measures, occurrence) {
  if (occurrence == null) return -1;
  const match = measures.findIndex((measure) => measure.occurrenceIndex === occurrence);
  return match >= 0 ? match : clampIndex(occurrence, measures.length);
}

function resolvePlaybackWindow(measures, options = {}) {
  const from = options.loop?.fromOccurrence ?? options.fromOccurrence;
  const to = options.loop?.toOccurrence ?? options.toOccurrence;
  const loop = normalizeLoopRange(measures.length,
    from == null ? options.loop?.startIndex : resolveOccurrenceIndex(measures, from),
    to == null ? options.loop?.endIndex : resolveOccurrenceIndex(measures, to), options.loop?.enabled);
  const startIndex = loop.enabled ? loop.startIndex : options.fromOccurrence != null
    ? resolveOccurrenceIndex(measures, options.fromOccurrence) : clampIndex(options.startMeasureIndex, measures.length);
  const bounded = options.toOccurrence != null && measures.length > 0;
  const endIndex = loop.enabled ? loop.endIndex : bounded
    ? Math.max(startIndex, resolveOccurrenceIndex(measures, options.toOccurrence)) : measures.length - 1;
  const start = measures[startIndex];
  const end = measures[endIndex];
  const duration = options.durationSeconds ?? options.totalDurationSeconds;
  const windowStartSeconds = start?.startSeconds ?? 0;
  const windowEndSeconds = loop.enabled || bounded ? end.endSeconds
    : Math.max(end?.endSeconds ?? 0, Number.isFinite(duration) ? duration : 0);
  return {
    startIndex, endIndex,
    startMeasure: start?.measure ?? null, endMeasure: end?.measure ?? null,
    fromOccurrence: start ? start.occurrenceIndex ?? startIndex : null,
    toOccurrence: end ? end.occurrenceIndex ?? endIndex : null,
    startMeasureNumber: start?.measureNumber ?? start?.measure ?? null,
    endMeasureNumber: end?.measureNumber ?? end?.measure ?? null,
    windowStartSeconds, windowEndSeconds,
    windowDurationSeconds: Math.max(0, windowEndSeconds - windowStartSeconds),
    looping: loop.enabled,
  };
}

function buildMixSchedule({
  rolePlans, accompanimentPlan, activeRole = 'S', mixMode, soloAccompaniment = false, channels,
  measures = [], startMeasureIndex, loop, fromOccurrence, toOccurrence, totalDurationSeconds,
}) {
  const accompaniment = accompanimentPlan?.notes || [];
  const hasPiano = accompaniment.length > 0;
  // Keep an explicit piano-only request visible when there is no piano to play.
  const mode = mixMode === 'piano' ? mixMode : normalizeMixMode(mixMode, hasPiano);
  const gains = resolveChannelGains({ mixMode: mode, activeRole, hasPiano, soloAccompaniment, channels });
  const window = resolvePlaybackWindow(measures, { startMeasureIndex, loop, fromOccurrence, toOccurrence, durationSeconds: totalDurationSeconds });
  const { windowStartSeconds, windowEndSeconds, looping } = window;
  const events = [];
  function addNotes(notes, channel, role, gain) {
    if (!(gain > 0) || window.windowDurationSeconds <= 0) return;
    for (const note of notes) {
      if (!note || note.rest || !Number.isFinite(note.pitch) ||
          !(note.endSeconds > windowStartSeconds + EPSILON) ||
          !(note.startSeconds < windowEndSeconds - EPSILON)) continue;
      events.push({
        note, gain, channel, role,
        fromSeconds: Math.max(windowStartSeconds, note.startSeconds),
        maxEndSeconds: looping || toOccurrence != null ? windowEndSeconds : note.endSeconds + RELEASE,
      });
    }
  }
  const plans = Array.isArray(rolePlans) ? rolePlans.map((plan) => [plan.role, plan]) : Object.entries(rolePlans || {});
  for (const [role, plan] of plans) {
    const channel = role === activeRole ? 'lead' : 'voice';
    const gain = MIX_CHANNELS.includes(role) ? gains[role] : channels ? 0 : MIX_GAINS[mode][channel];
    addNotes(plan?.notes || [], channel, role, gain);
  }
  addNotes(accompaniment, 'piano', null, gains.piano);
  events.sort((a, b) => a.fromSeconds - b.fromSeconds ||
    CHANNEL_ORDER[a.channel] - CHANNEL_ORDER[b.channel] || a.note.pitch - b.note.pitch);
  return { mixMode: mode, activeRole, window, events, hasPlayableNotes: events.length > 0, hasPiano,
    pianoUnavailable: !channels && mode === 'piano' && !hasPiano };
}

function findMeasureIndexAtSeconds(measures, seconds) {
  let first = 0;
  let last = measures.length - 1;
  if (last < 0) return -1;
  while (first < last) {
    const middle = Math.floor((first + last + 1) / 2);
    if (measures[middle].startSeconds <= seconds + 1e-9) first = middle;
    else last = middle - 1;
  }
  return first;
}

module.exports = { MIX_MODES, MIX_GAINS, MIX_CHANNELS, MAX_CHANNEL_GAIN, createChannelMixState, resolveChannelGains,
  normalizeMixMode, normalizeLoopRange, resolveOccurrenceIndex, resolvePlaybackWindow, buildMixSchedule, findMeasureIndexAtSeconds };
