'use strict';

const { ACCOMPANIMENT_GAIN } = require('../../miniprogram/utils/piano-schedule.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { makeMultiTempoXml } = require('./e2e/helpers/fixtures.cjs');
const { getDemoSongById } = require('../../miniprogram/data/songs.js');
const { songFromMusicXml, confirmMapping } = require('../../miniprogram/utils/songmodel.js');
const { putSong } = require('../../miniprogram/utils/songstore.js');
const { buildImportedPlan, buildAccompanimentPlan } = require('../../miniprogram/utils/songplan.js');
const {
  MIX_MODES, MIX_GAINS, buildMixSchedule, normalizeMixMode, normalizeLoopRange,
  resolvePlaybackWindow, findMeasureIndexAtSeconds,
} = require('../../miniprogram/subpackages/score/utils/mixer.js');
const { RELEASE, LEVEL, gainPoints, noteWindow } = require('../../miniprogram/utils/piano-schedule.js');
const { createPianoPlayer, createPreviewFeed } = require('../../miniprogram/subpackages/practice/utils/piano.js');
const { buildFullScoreSource, buildSourcePlayback } = require('../../miniprogram/subpackages/score/utils/scoredata.js');
const { layoutFullScore } = require('../../miniprogram/subpackages/score/utils/scorelayout.js');
const { findHitMeasureTarget, findHitNoteTarget, renderVisibleFull } = require('../../miniprogram/subpackages/score/utils/scorerender.js');

const roles = ['S', 'A', 'T', 'B'];
const jasmine = 'demo-jasmine-flower';
const warmup = 'demo-satb-warmup';
const expectedGains = {
  solo: { lead: 1, voice: 0, piano: 0 },
  lead: { lead: 1, voice: 0.28, piano: 0.32 },
  full: { lead: 0.62, voice: 0.62, piano: 0.42 },
  piano: { lead: 0, voice: 0, piano: 0.85 },
};
const modeEvent = (mode) => ({ currentTarget: { dataset: { mode } } });
const measureEvent = (index) => ({ currentTarget: { dataset: { index } } });
const center = ({ xPt, yPt, wPt, hPt }, top = 0) => ({ xPx: xPt + wPt / 2, yPx: yPt + hPt / 2 - top });
const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} ≠ ${expected}`);

function feedThrough(host, feed, end) {
  while (host.audio.currentTime < end) {
    host.audio.currentTime = Math.min(end, host.audio.currentTime + 0.25);
    feed.feed();
  }
}

function assertPreviewBuffers(buffers, mix, at) {
  assert.equal(buffers.length, mix.events.length);
  for (const [index, event] of mix.events.entries()) {
    closeTo(buffers[index].at, at + event.fromSeconds - mix.window.windowStartSeconds);
    const attack = buffers[index].gainEvents.find((gain) => gain.op === 'linearRampToValueAtTime');
    closeTo(attack.value, LEVEL * event.note.velocity / 127 * event.gain);
  }
}

function mixInputs(model, speed = 1, activeRole = 'A') {
  const rolePlans = roles.map((role) => buildImportedPlan(model, role, speed));
  const accompanimentPlan = buildAccompanimentPlan(model, speed);
  return { rolePlans, accompanimentPlan, activeRole, measures: rolePlans[0].measures,
    totalDurationSeconds: Math.max(rolePlans[0].durationSeconds, accompanimentPlan?.durationSeconds ?? 0) };
}

test('preview feed schedules a bounded initial batch and streams all 600 notes in order', () => {
  let now = 0;
  const engine = { now: () => now };
  const calls = [];
  const piano = { scheduleNote: (...args) => calls.push(args) };
  const events = Array.from({ length: 600 }, (_, i) => {
    const fromSeconds = i / 8;
    const note = { pitch: 60 + i % 12, startSeconds: fromSeconds, endSeconds: fromSeconds + 0.1 };
    return { note, fromSeconds, gain: i % 2 ? 0.32 : 1, maxEndSeconds: note.endSeconds + RELEASE };
  });
  const window = { windowStartSeconds: 0, windowEndSeconds: 75, windowDurationSeconds: 75, looping: false };
  const feed = createPreviewFeed(engine, piano, { events, window }, 0.1);
  try {
    feed.start();
    assert.ok(calls.length > 0 && calls.length < 15);
    for (now = 0.25; now <= 75; now += 0.25) feed.feed();
    assert.deepEqual(calls, events.map(({ note, gain, fromSeconds, maxEndSeconds }) =>
      [note, 0.1, gain, fromSeconds, false, false, maxEndSeconds]));
  } finally {
    feed.stop();
  }
});

test('sampled and synthesized feeds start mid-AB, wrap on time, and skip expired notes after a late poll', () => {
  const events = [4, 5, 7].map((fromSeconds, i) => ({
    note: { pitch: 60 + i, startSeconds: fromSeconds, endSeconds: fromSeconds + 0.6 },
    fromSeconds, gain: 0.32, maxEndSeconds: 8,
  }));
  const window = { windowStartSeconds: 4, windowEndSeconds: 8, windowDurationSeconds: 4, looping: true };
  const firstWindow = { ...window, windowStartSeconds: 7, windowDurationSeconds: 1 };
  for (const useSynth of [false, true]) {
    let now = 9.9;
    const calls = [];
    const engine = { now: () => now, playTone: (pitch, duration, at) => calls.push({ pitch, at, duration }) };
    const piano = { scheduleNote: (note, base, gain, from) => calls.push({ pitch: note.pitch, at: base + from, gain }) };
    const feed = createPreviewFeed(engine, piano, { events, window }, 10, {
      firstEvents: events.slice(-1), firstWindow, lookaheadSeconds: 0.4, useSynth,
    });
    try {
      feed.start();
      assert.deepEqual(calls.map(({ pitch, at }) => [pitch, at]), [[62, 10]]);
      now = 10.75;
      feed.feed();
      assert.deepEqual(calls.map(({ pitch, at }) => [pitch, at]), [[62, 10], [60, 11]]);
      now = 18.15;
      feed.feed();
      assert.equal(calls.length, 3);
      assert.equal(calls[2].pitch, 62);
      closeTo(calls[2].at, 18.15);
      if (useSynth) closeTo(calls[2].duration, 0.45);
      else closeTo(calls[2].gain, 0.32);
      feed.stop();
      now = 30;
      feed.feed();
      feed.start();
      assert.equal(calls.length, 3);
    } finally {
      feed.stop();
    }
  }
});

test('Jasmine Flower mixes exactly the canonical SATB and piano notes at each requested gain', () => {
  const inputs = mixInputs(getDemoSongById(jasmine));
  assert.deepEqual(MIX_MODES, ['solo', 'lead', 'full', 'piano']);
  assert.deepEqual(MIX_GAINS, expectedGains);
  for (const mode of MIX_MODES) {
    const result = buildMixSchedule({ ...inputs, mixMode: mode });
    assert.equal(result.mixMode, mode);
    assert.equal(result.hasPiano, true);
    assert.equal(result.pianoUnavailable, false);
    assert.equal(result.hasPlayableNotes, true);
    for (const plan of [...inputs.rolePlans, inputs.accompanimentPlan]) {
      const role = plan.role || null;
      const channel = role === 'A' ? 'lead' : role ? 'voice' : 'piano';
      const gain = expectedGains[mode][channel];
      const events = result.events.filter((event) => event.role === role);
      assert.deepEqual(new Set(events.map((event) => event.note)), new Set(gain ? plan.notes : []), mode);
      assert.equal(events.length, gain ? plan.notes.length : 0);
      for (const event of events) {
        assert.equal(event.channel, channel);
        assert.equal(event.gain, gain);
        assert.equal(event.fromSeconds, event.note.startSeconds);
        assert.equal(event.maxEndSeconds, event.note.endSeconds + RELEASE);
      }
    }
    const channels = ['lead', 'voice', 'piano'];
    const sorted = result.events.slice().sort((a, b) => a.fromSeconds - b.fromSeconds ||
      channels.indexOf(a.channel) - channels.indexOf(b.channel) || a.note.pitch - b.note.pitch);
    assert.deepEqual(result.events, sorted);
  }
});

test('unavailable piano, invalid modes, reversed ranges and empty scores have explicit results', () => {
  const inputs = mixInputs(getDemoSongById(warmup));
  const piano = buildMixSchedule({ ...inputs, mixMode: 'piano' });
  assert.equal(piano.mixMode, 'piano');
  assert.equal(piano.hasPiano, false);
  assert.equal(piano.pianoUnavailable, true);
  assert.equal(piano.hasPlayableNotes, false);
  assert.deepEqual(piano.events, []);
  assert.equal(buildMixSchedule({ ...inputs, mixMode: 'full' }).pianoUnavailable, false);
  assert.equal(normalizeMixMode('bogus', true), 'lead');
  assert.equal(normalizeMixMode('bogus', true, 'solo'), 'solo');
  assert.equal(normalizeMixMode('piano', false, 'solo'), 'solo');
  assert.deepEqual(normalizeLoopRange(8, 9, -3, 1), {
    enabled: true, startIndex: 0, endIndex: 7, startMeasure: 1, endMeasure: 8,
  });
  assert.deepEqual(normalizeLoopRange(0, 1, 3, true), {
    enabled: false, startIndex: 0, endIndex: 0, startMeasure: null, endMeasure: null,
  });
  assert.equal(findMeasureIndexAtSeconds([], 0), -1);
  assert.equal(resolvePlaybackWindow([], { loop: { enabled: true } }).looping, false);
});

test('held notes are offset at A and end exactly at B across a tempo change', async () => {
  // Tie each beat of the written S line into one held note spanning the tempo change.
  const xml = makeMultiTempoXml({ tempos: [{ measure: 0, bpm: 120 }, { measure: 2, bpm: 60 }] })
    .replace(/(<part id="S">)([\s\S]*?)(<\/part>)/, (_, opening, part, closing) => {
      let index = 0;
      return opening + part.replace(/<note>[\s\S]*?<\/note>/g, (note) => {
        const stop = index > 0 ? '<tie type="stop"/>' : '';
        const start = index < 15 ? '<tie type="start"/>' : '';
        index += 1;
        return note.replace(/<step>[^<]+<\/step>/, '<step>C</step>')
          .replace('</duration>', '</duration>' + stop + start);
      }) + closing;
    });
  const draft = songFromMusicXml(xml);
  const model = confirmMapping(draft, roles.map((role) => ({
    ...draft.lanes.find((lane) => lane.partId === role), role, name: role, confirmed: true,
  })));
  const inputs = mixInputs(model, 1, 'S');
  const { measures } = inputs;
  assert.deepEqual(measures.map((m) => [m.startSeconds, m.endSeconds]), [[0, 2], [2, 4], [4, 8], [8, 12]]);
  const held = inputs.rolePlans[0].notes[0];
  assert.equal(inputs.rolePlans[0].notes.length, 1);
  assert.deepEqual([held.startSeconds, held.endSeconds], [0, 12]);
  const rolePlans = { S: inputs.rolePlans[0] };
  const slice = buildMixSchedule({ ...inputs, rolePlans, mixMode: 'solo', startMeasureIndex: 1, totalDurationSeconds: 15 });
  assert.equal(slice.window.windowStartSeconds, 2);
  assert.equal(slice.window.windowEndSeconds, 15);
  assert.equal(slice.events[0].fromSeconds, 2);
  assert.equal(slice.events[0].maxEndSeconds, 12 + RELEASE);

  const mix = buildMixSchedule({ ...inputs, rolePlans, mixMode: 'solo', loop: { enabled: true, startIndex: 1, endIndex: 2 } });
  assert.deepEqual(mix.window, {
    startIndex: 1, endIndex: 2, startMeasure: 2, endMeasure: 3,
    fromOccurrence: 1, toOccurrence: 2, startMeasureNumber: '2', endMeasureNumber: '3',
    windowStartSeconds: 2, windowEndSeconds: 8, windowDurationSeconds: 6, looping: true,
  });
  assert.equal(mix.events.length, 1);
  const [{ note, fromSeconds, maxEndSeconds }] = mix.events;
  const win = noteWindow(note, fromSeconds, maxEndSeconds, 30);
  assert.deepEqual([win.start, win.age, win.end, win.playDuration], [2, 2, 8, 6]);
  const nodes = [];
  const player = createPianoPlayer({
    available: true,
    canDecodeSamples: true,
    decodeMp3Base64: async () => ({ duration: 30 }),
    scheduleBuffer: (_, spec) => { nodes.push(spec); return {}; },
    scheduleAccompanimentBuffer: () => assert.fail('Mix gains must bypass the accompaniment bus'),
  });
  await player.prepare([note]);
  assert.equal(player.scheduleMixEvents(mix.events, 10), 1);
  closeTo(nodes[0].at, 12);
  closeTo(nodes[0].offset / nodes[0].rate, 2);
  closeTo(nodes[0].duration / nodes[0].rate, 6);
  assert.deepEqual(nodes[0].points.at(-1), { at: 6, value: 0, ramp: 'linear' });
  assert.equal(findMeasureIndexAtSeconds(measures, 3.99999), 1);
  assert.equal(findMeasureIndexAtSeconds(measures, 4), 2);
  assert.equal(findMeasureIndexAtSeconds(measures, 100), 3);
  const boundary = buildMixSchedule({ ...inputs, rolePlans: { S: { notes: [
    { pitch: 60, startSeconds: 0, endSeconds: 2 },
    { pitch: 62, startSeconds: 8, endSeconds: 9 },
  ] } }, mixMode: 'solo', loop: { enabled: true, startIndex: 1, endIndex: 2 } });
  assert.deepEqual(boundary.events, []);
});

test('full layout hit targets cover every printed measure, including Jasmine’s rest introduction', () => {
  const source = buildFullScoreSource(jasmine);
  for (const view of ['staff', 'mixed']) {
    const layout = layoutFullScore(source, { view, viewportWidth: 375, pageMode: 'paged', pageHeightPt: 680 });
    const measures = source.doc.songs[0].parts[0].measures;
    assert.equal(layout.measureHitTargets.length, layout.pages.length);
    assert.deepEqual(layout.measureHitTargets.flat().map((target) => target.measureIndex), measures.map((_, i) => i));
    for (const [pageIndex, page] of layout.pages.entries()) {
      for (const target of layout.measureHitTargets[pageIndex]) {
        assert.equal(target.pageNo, page.pageNo);
        assert.equal(target.measureNumber, measures[target.measureIndex].number);
        assert.ok(target.wPt > 0 && target.hPt > 0);
        assert.ok(target.xPt >= 0 && target.xPt + target.wPt <= page.widthPt + 1e-6);
        assert.ok(target.yPt >= 0 && target.yPt + target.hPt <= page.heightPt + 1e-6);
        assert.equal(findHitMeasureTarget(layout, center(target), { pageIndex }), target);
      }
      for (const target of layout.noteHitTargets[pageIndex]) {
        assert.ok(layout.measureHitTargets[pageIndex].some((m) => m.measureIndex === target.measureIndex));
        assert.equal(target.measureNumber, source.doc.songs[0].parts[target.partIndex].measures[target.measureIndex].number);
      }
    }
  }

  const layout = layoutFullScore(buildFullScoreSource(jasmine), { viewportWidth: 375 });
  const first = layout.measureHitTargets[0][0];
  const scrollTop = first.yPt;
  assert.equal(layout.noteHitTargets[0].filter((note) => note.measureIndex === 0 && !note.isPiano).length, 0);
  assert.equal(findHitMeasureTarget(layout, center(first, scrollTop), { scrollTop }), first);
  const fills = [];
  const ctx = new Proxy({
    fillRect(...rect) { fills.push([this.fillStyle, ...rect]); },
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  renderVisibleFull(ctx, layout, scrollTop, first.hPt, {
    playingMeasureIndex: 0, loopRange: { enabled: true, startIndex: 0, endIndex: 0 },
  });
  for (const [color, width] of [['rgba(217, 119, 6, 0.08)', first.wPt], ['rgba(217, 119, 6, 0.55)', 2],
    ['rgba(192, 57, 43, 0.10)', first.wPt], ['rgba(192, 57, 43, 0.45)', 3]]) {
    assert.ok(fills.some(([style, x, y, w, h]) => style === color && x === first.xPt && y === first.yPt &&
      w === width && h === first.hPt), color);
  }
});

test('scoreview rest and note popups control playback, loop across a page break and hand off the range', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: jasmine, role: 'A', pageMode: 'paged' } });
  try {
    assert.equal(page.data.mixMode, 'lead');
    const first = page.fullLayout.measureHitTargets[0][0];
    assert.equal(findHitNoteTarget(page.fullLayout, center(first), { exactOnly: true }), null);
    await page.handleScoreTap({ detail: center(first) });
    assert.equal(page.data.selectedNote, null);
    assert.equal(page.data.selectedMeasure.measureIndex, 0);
    page.handleSetLoopA();
    assert.equal(page.data.loopStartIndex, 0);
    assert.equal(page.data.loopEnabled, false);
    await page.handlePlayFromSelectedMeasure();
    assert.equal(page.data.playingMeasureIndex, 0);
    page.stopReference();

    const note = page.fullLayout.noteHitTargets[1].find((target) => !target.isPiano);
    page.setData({ pageIndex: 1 });
    await page.handleScoreTap({ detail: center(note) });
    assert.equal(page.data.selectedNote.measureIndex, note.measureIndex);
    await page.handleSetLoopB();
    assert.equal(page.data.loopEndIndex, note.measureIndex);
    assert.equal(page.data.loopEnabled, true);

    await page.handlePlayFromSelectedMeasure();
    assert.equal(page.data.startMeasureIndex, note.measureIndex);
    assert.equal(page.data.playingMeasureIndex, note.measureIndex);
    assert.equal(page.data.pageIndex, 1);
    const measures = page.scoreData.measures;
    const firstEnd = 0.1 + measures[note.measureIndex].endSeconds - measures[note.measureIndex].startSeconds;
    feedThrough(host, page.referenceFeed, firstEnd - 0.05);
    const nextDownbeat = host.audio.buffers.find((node) => Math.abs(node.at - firstEnd) < 1e-7);
    assert.ok(nextDownbeat, 'next iteration queued ahead of the boundary');
    host.advanceAudioClock(0.16);
    t.mock.timers.tick(160);
    assert.equal(page.data.playingMeasureIndex, 0);
    assert.equal(page.data.pageIndex, 0);
    assert.equal(page.data.playingMeasureNumber, first.measureNumber);

    page.handlePractice();
    const practice = page;
    assert.equal(practice.data.mode, 'practice');
    assert.equal(practice.data.loopStartIndex, 0);
    assert.equal(practice.data.loopEndIndex, note.measureIndex);
    try {
      assert.equal(practice.data.mixMode, 'lead');
      assert.equal(practice.data.pianoOn, false);
      assert.equal(practice.data.startMeasureIndex, 0);
      assert.equal(practice.data.loopEndIndex, note.measureIndex);
    } finally { practice.unload(); }

    page.onHide();
    assert.equal(page.referenceTimer, null);
    assert.equal(page.referenceTickTimer, null);
    assert.equal(page.data.playingMeasureIndex, null);
    assert.equal(page.data.previewing, false);
    assert.ok(host.audio.buffers.every((buffer) => buffer.stopped));
    const count = host.audio.buffers.length;
    t.mock.timers.tick(50000);
    assert.equal(host.audio.buffers.length, count);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('scoreview switches all four mixes and active roles without leaving old nodes scheduled', async () => {
  const host = createWxHost({ language: 'en_US' });
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: jasmine, role: 'A' } });
  try {
    const inputs = mixInputs(getDemoSongById(jasmine));
    assert.equal(page.data.ui.playFromMeasure, 'Play from here');
    for (const mode of MIX_MODES) {
      const before = host.audio.buffers.length;
      const at = host.audio.currentTime + 0.1;
      await page.handleMixChange(modeEvent(mode));
      if (!page.data.previewing) await page.handlePreviewToggle();
      assert.equal(page.data.mixMode, mode);
      const planned = buildMixSchedule({ ...inputs, mixMode: mode });
      assert.ok(host.audio.buffers.length - before < planned.events.length);
      feedThrough(host, page.referenceFeed, at + planned.window.windowDurationSeconds);
      assertPreviewBuffers(host.audio.buffers.slice(before), planned, at);
      assert.ok(host.audio.buffers.slice(0, before).every((node) => node.stopped));
      assert.equal(page.data.playingMeasureIndex, 0);
    }
    await page.handleMixChange(modeEvent('solo'));
    const beforeRoleChange = host.audio.buffers.length;
    const at = host.audio.currentTime + 0.1;
    await page.handleRoleChange({ detail: { value: 3 } });
    const bass = buildMixSchedule({ ...inputs, activeRole: 'B', mixMode: 'solo' });
    feedThrough(host, page.referenceFeed, at + bass.window.windowDurationSeconds);
    assertPreviewBuffers(host.audio.buffers.slice(beforeRoleChange), bass, at);
    assert.ok(host.audio.buffers.slice(0, beforeRoleChange).every((node) => node.stopped));
    page.stopReference();
    assert.equal(page.referenceTimer, null);
    assert.equal(page.referenceTickTimer, null);
    assert.ok(host.audio.buffers.every((node) => node.stopped));
    await page.handlePreviewToggle();
  } finally {
    page.unload();
    assert.equal(page.referenceTimer, null);
    assert.equal(page.referenceTickTimer, null);
    assert.ok(host.audio.buffers.every((node) => node.stopped));
    assert.equal(host.audio.closed, true);
    host.cleanup();
  }
});

test('scoreview measure actions use source indices on a pickup with duplicated printed labels', async () => {
  const host = createWxHost();
  host.bootApp();
  const xml = makeMultiTempoXml({ repeats: { forwardMeasure: 0, backwardMeasure: 1 } })
    .replaceAll('<measure number="1">', '<measure number="0" implicit="yes">')
    .replaceAll('<measure number="3">', '<measure number="2">');
  const draft = songFromMusicXml(xml);
  const model = confirmMapping(draft, roles.map((role) => ({
    ...draft.lanes.find((lane) => lane.partId === role), role, name: role, confirmed: true,
  })));
  putSong(model);
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: model.id } });
  try {
    assert.deepEqual(page.scoreData.measureNumbers.slice(0, 3), ['0', '2', '2']);
    await page.handleMixChange(modeEvent('piano'));
    assert.equal(page.data.audioNotice, page.data.ui.pianoUnavailable);
    assert.equal(page.data.mixMode, 'lead');
    const target = page.fullLayout.noteHitTargets[0].find((note) => note.measureIndex === 2);
    page.handleScroll({ detail: { scrollTop: Math.max(0, target.yPt - 100) } });
    await page.handleScoreTap({ detail: center(target, page.scrollTop) });
    assert.equal(page.data.selectedNote.measureIndex, 2);
    await page.handlePlayFromSelectedMeasure();
    assert.equal(page.data.playingMeasureIndex, 2);
    assert.equal(page.data.playingMeasureNumber, '2');
    assert.equal(page.referenceRange(page.scoreData.measures).startMeasureIndex, 4);
    page.handlePractice();
    assert.equal(page.data.mode, 'practice');
    assert.equal(page.data.startMeasureIndex, 4);
    assert.equal(page.data.mixMode, 'lead');
    page.handleScore();
    page.handleResetStartMeasure();
    page.handleMixChange(modeEvent('lead'));
    page.handlePractice();
    assert.equal(page.data.mixMode, 'lead', 'explicit default mode is still a mixer choice');
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('source-only draft previews the written polyphony without projecting four copies', async () => {
  const host = createWxHost();
  host.bootApp();
  const draft = songFromMusicXml(makeMultiTempoXml({ parts: ['S'] }));
  const model = { ...draft, meta: { ...draft.meta, reviewStatus: 'draft' }, mapping: {
    version: 1, revision: draft.revision,
    bindings: roles.map((role) => ({ role, ...draft.lanes[0], name: role, confirmed: false, allowUnison: true })),
  } };
  putSong(model);
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: model.id } });
  try {
    assert.equal(page.data.choirReady, false);
    assert.equal(page.data.mixMode, 'full');
    assert.equal(page.data.partScope, 'source');
    await page.handlePreviewToggle();
    assert.equal(page.data.previewing, true);
    feedThrough(host, page.referenceFeed, 0.1 + buildSourcePlayback(model, 1).durationSeconds);
    assert.equal(host.audio.buffers.length, 16);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('practice previews and rehearses each mixer mode with its own gains and legacy solo routing', async () => {
  const host = createWxHost({ hasRecorder: false });
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'practice', songId: jasmine, role: 'A' } });
  try {
    assert.equal(page.data.pianoOn, false);
    assert.equal(page.data.metronomeOn, false);
    assert.equal(page.data.mixMode, 'lead');
    const inputs = mixInputs(getDemoSongById(jasmine));
    for (const mode of MIX_MODES) {
      page.handleMixChange(modeEvent(mode));
      const planned = buildMixSchedule({ ...inputs, mixMode: mode });
      const before = host.audio.buffers.length;
      const at = host.audio.currentTime + 0.1;
      await page.handlePreview();
      assert.equal(page.data.previewing, true);
      assert.ok(host.audio.buffers.length - before < planned.events.length);
      feedThrough(host, page.previewFeed, at + planned.window.windowDurationSeconds);
      const previews = host.audio.buffers.slice(before);
      assertPreviewBuffers(previews, planned, at);
      page.stopPreview();
      assert.equal(page.previewTimer, null);
      assert.ok(previews.every((node) => node.stopped));

      if (!page.data.pianoOn) page.togglePiano();
      const scheduled = [];
      const schedule = page.piano.scheduleNote;
      page.piano.scheduleNote = (...args) => {
        scheduled.push(args);
        return schedule(...args);
      };
      await page.handleStart();
      const horizon = page.planStartClock + page.plan.durationSeconds;
      host.audio.currentTime = horizon;
      page.feedAudio();
      if (mode === 'solo') {
        assert.equal(scheduled.length, inputs.rolePlans[1].notes.length);
        assert.ok(scheduled.every((args) => args.length === 2));
        assert.equal(page.accompanimentNotes.length, inputs.accompanimentPlan.notes.length);
        assert.equal(page.accompanimentIndex, page.accompanimentNotes.length);
      } else {
        assert.deepEqual(scheduled.map(([note, base, gain, from, accompaniment, fade, end]) =>
          [note.pitch, base, gain, from, accompaniment, fade, end]),
        planned.events.map((event) => [event.note.pitch, page.planStartClock, event.gain, event.fromSeconds, false, false, event.maxEndSeconds]));
      }
      page.piano.scheduleNote = schedule;
      page.handleStop();
      if (page.data.pianoOn) page.togglePiano();
      assert.equal(page.data.phase, 'ready');
      assert.equal(page.timer, null);
      assert.equal(page.feedTimer, null);
    }
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('practice query loop wraps the running attempt, requeues audio and clicks, and cancels on stop or hide', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: jasmine, role: 'S', mixMode: 'lead', loopA: '6', loopB: '7', startMeasure: '3' },
  });
  try {
    assert.equal(page.data.startMeasureIndex, 5);
    assert.equal(page.data.loopStartIndex, 5);
    assert.equal(page.data.loopEndIndex, 6);
    assert.equal(page.data.loopEnabled, true);
    assert.equal(page.data.mixMode, 'lead');
    page.togglePiano();
    page.toggleMetronome();
    const startP = page.handleStart();
    while (!host.recorder.startOptions.length) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(800);
    await startP;
    assert.equal(host.recorder.startOptions.length, 1);
    assert.equal(page.data.settingsLocked, true);
    const finish = page.finishAttempt;
    page.finishAttempt = () => assert.fail('AB boundary finished the attempt');
    const { startSeconds: a } = page.plan.measures[5];
    const { endSeconds: b } = page.plan.measures[6];
    assert.equal(page.startFromSeconds, a);
    assert.equal(page.loopEndSeconds, b);
    const firstBase = page.planStartClock;
    host.audio.currentTime = firstBase + a;
    page.tick();
    page.feedAudio();
    page.handleMeasureTap(measureEvent(8));
    page.handleClearLoop();
    assert.equal(page.data.startMeasureIndex, 5);
    assert.equal(page.data.loopEnabled, true);
    const countinAndFirstClick = host.audio.clicks.length;
    host.audio.currentTime = firstBase + b - 0.08;
    page.feedAudio();
    const firstBuffers = host.audio.buffers.filter((node) => node.at < firstBase + b - 1e-7);
    const incoming = host.audio.buffers.filter((node) => node.at >= firstBase + b - 1e-7);
    assert.ok(incoming.length > 0, 'next pass is queued before B');
    host.audio.currentTime = firstBase + b;
    page.tick();

    assert.equal(page.planStartClock, host.audio.currentTime - a);
    assert.equal(page.clickFeed.base, page.planStartClock);
    assert.equal(page.data.phase, 'practicing');
    assert.equal(page.data.activeMeasureIndex, 5);
    assert.equal(page.data.loopCount, 1);
    assert.equal(host.recorder.startOptions.length, 1);
    assert.equal(host.recorder.stopped, 0);
    assert.ok(firstBuffers.every((node) => node.at + node.duration / node.rate <= firstBase + b + 1e-7));
    assert.ok(incoming.every((node) => !node.stopped));
    assert.ok(host.audio.buffers.length > firstBuffers.length);
    const resumed = host.audio.buffers[firstBuffers.length];
    closeTo(resumed.at, host.audio.currentTime);
    for (const node of host.audio.buffers.slice(firstBuffers.length)) {
      assert.ok(node.at + node.duration / node.rate <= page.planStartClock + b + 1e-7);
    }
    assert.ok(host.audio.clicks.length > countinAndFirstClick);
    closeTo(host.audio.clicks.at(-1).at, host.audio.currentTime);
    assert.ok(page.mixEventIndex > 0);
    assert.equal(page.accompanimentIndex, 0);
    page.finishAttempt = finish;

    page.handleStop();
    assert.ok(host.recorder.stopped >= 1);
    assert.ok(host.audio.buffers.every((node) => node.stopped));
    assert.equal(page.loopTimer, null);
    assert.equal(page.feedTimer, null);
    assert.equal(page.timer, null);
    assert.equal(page.data.settingsLocked, false);

    page.onShow();
    page.setData({ phase: 'ready' });
    const before = host.audio.buffers.length;
    await page.handlePreview();
    assert.ok(host.audio.buffers.length > before);
    const duration = b - a;
    const nextAt = host.audio.currentTime + 0.1 + duration;
    feedThrough(host, page.previewFeed, nextAt - 0.03);
    assert.ok(host.audio.buffers.slice(before).some(({ at }) => Math.abs(at - nextAt) < 1e-7));
    page.onHide();
    assert.equal(page.previewTimer, null);
    assert.equal(page.data.previewing, false);
    assert.ok(host.audio.buffers.every((node) => node.stopped));
    const stoppedAt = host.audio.buffers.length;
    t.mock.timers.tick(50000);
    await page.handlePreview();
    assert.equal(host.audio.buffers.length, stoppedAt);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('practice supports one-bar solo loops and cancels an active attempt on hide', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'practice', songId: jasmine, role: 'S', mixMode: 'solo' } });
  try {
    page.handleMeasureTap(measureEvent(3));
    page.handleSetLoopA();
    page.handleMeasureTap(measureEvent(2));
    page.handleSetLoopB();
    assert.deepEqual([page.data.loopStartIndex, page.data.loopEndIndex], [2, 3]);
    page.handleSetLoopA();
    page.handleSetLoopB();
    assert.deepEqual([page.data.loopStartIndex, page.data.loopEndIndex], [2, 2]);
    page.handleToggleLoop();
    assert.equal(page.data.loopEnabled, false);
    page.handleToggleLoop();
    page.togglePiano();
    await page.handleStart();
    assert.equal(page.mixEvents, null, 'solo uses the legacy vocal guide and accompaniment path');
    const base = page.planStartClock;
    const { startSeconds, endSeconds } = page.plan.measures[2];
    const start = base + startSeconds;
    for (let now = start; now < base + endSeconds; now += 0.1) {
      host.audio.currentTime = now;
      page.feedAudio();
    }
    const seam = base + endSeconds;
    const pass = host.audio.buffers.filter((node) => node.at >= start - 1e-7 && node.at < seam - 1e-7);
    assert.ok(pass.length > 0);
    assert.ok(pass.every((node) => node.at + node.duration / node.rate <= seam + 1e-7));
    const next = host.audio.buffers.filter((node) => node.at >= seam - 1e-7);
    assert.ok(next.length > 0);
    assert.ok(next.every((node) => node.at + node.duration / node.rate <= seam + endSeconds - startSeconds + 1e-7));
    host.audio.currentTime = base + endSeconds;
    page.tick();
    assert.equal(page.data.loopCount, 1);
    assert.equal(page.data.currentMeasure, page.plan.measures[2].measure);
    page.onHide();
    assert.equal(host.recorder.stopped, 1);
    assert.equal(page.loopTimer, null);
    assert.equal(page.timer, null);
    assert.equal(page.feedTimer, null);
    assert.ok(host.audio.buffers.every((node) => node.stopped));
    assert.equal(page.data.phase, 'ready');
    page.onShow();
    page.handleClearLoop();
    assert.equal(page.data.loopStartIndex, null);
    assert.equal(page.data.loopEndIndex, null);
  } finally {
    page.unload();
    host.cleanup();
  }
});

function saveMappedFixture(xml) {
  const draft = songFromMusicXml(xml);
  const model = confirmMapping(draft, roles.map((role) => ({
    ...draft.lanes.find((lane) => lane.partId === role), role, name: role, confirmed: true,
  })));
  putSong(model);
  return model.id;
}

function saveHeldNoteFixture() {
  const xml = makeMultiTempoXml({ tempos: [{ measure: 0, bpm: 120 }] })
    .replace(/(<part id="S">)([\s\S]*?)(<\/part>)/, (_, opening, part, closing) => {
      let index = 0;
      return opening + part.replace(/<note>[\s\S]*?<\/note>/g, (note) => {
        const stop = index > 0 ? '<tie type="stop"/>' : '';
        const start = index < 15 ? '<tie type="start"/>' : '';
        index += 1;
        return note.replace(/<step>[^<]+<\/step>/, '<step>C</step>')
          .replace('</duration>', '</duration>' + stop + start);
      }) + closing;
    });
  return saveMappedFixture(xml);
}

function singBlock(page, firstFrame, frequency) {
  const block = Float32Array.from({ length: 1024 }, (_, i) =>
    0.2 * Math.sin(2 * Math.PI * frequency * (firstFrame + i) / 16000));
  page.handleBlock(block, firstFrame);
}

test('practice queues both audio channels before three seams and stays on the original clock after late ticks and jumps', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: jasmine, role: 'S', mixMode: 'full', loopA: '3', loopB: '3' },
  });
  try {
    page.togglePiano();
    page.toggleMetronome();
    await page.handleStart();
    const initial = page.planStartClock;
    const a = page.startFromSeconds;
    const b = page.loopEndSeconds;
    const span = b - a;
    for (let k = 1; k <= 3; k++) {
      const seam = initial + k * span + a;
      host.audio.currentTime = seam - 0.08;
      page.feedAudio();
      const incoming = host.audio.buffers.filter((node) => Math.abs(node.at - seam) < 1e-7);
      assert.ok(incoming.length > 1, 'incoming vocals and piano are queued before the seam');
      assert.equal(host.audio.clicks.filter((click) => Math.abs(click.at - seam) < 1e-7).length, 1);
      host.audio.currentTime = seam + 0.04;
      page.tick();
      assert.equal(page.data.loopCount, k);
      assert.ok(Math.abs(page.planStartClock - (initial + k * span)) < 1e-9, '0 ms accumulated drift');
      assert.ok(incoming.every((node) => !node.stopped));
    }
    const afterJump = initial + 8 * span + a + 0.27;
    host.audio.currentTime = afterJump;
    const before = host.audio.buffers.length;
    page.tick();
    assert.equal(page.data.loopCount, 8);
    closeTo(page.planStartClock, initial + 8 * span);
    assert.ok(host.audio.buffers.slice(before).every((node) => node.at >= afterJump - 1e-9));
    assert.ok(host.audio.buffers.every((node) => {
      const pass = Math.floor((node.at - (initial + a) + 1e-8) / span);
      return pass < 0 || node.at + node.duration / node.rate <= initial + pass * span + b + 1e-8;
    }));
  } finally { page.unload(); host.cleanup(); }
});

test('Stop 12 ms after B reports the completed pass with over 95% coverage', async () => {
  const host = createWxHost();
  const app = host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'practice', songId: saveHeldNoteFixture(), role: 'S', loopA: '1', loopB: '4' } });
  try {
    await page.handleStart();
    const start = page.planStartClock;
    host.audio.currentTime = start;
    page.tick();
    const first = Math.ceil((start - page.recordAnchor) * 16000);
    const frequency = 440 * 2 ** ((page.plan.notes[0].pitch - 69) / 12);
    const end = start + page.loopEndSeconds;
    for (let sample = first; sample + 1024 <= (end - page.recordAnchor) * 16000; sample += 1024) {
      singBlock(page, sample, frequency);
    }
    host.audio.currentTime = end + 0.012;
    page.tick();
    assert.equal(page.data.loopCount, 1);
    page.handleStop();
    assert.equal(host.lastNav().url, '/subpackages/practice/result/result');
    const { coverage, pitchAccuracy } = app.globalData.lastPractice.result;
    assert.ok(coverage >= 0.95, String(coverage));
    closeTo(pitchAccuracy, 1);
  } finally { page.unload(); host.cleanup(); }
});

test('delayed PCM uses its original pass, rejects full-window seam crossings and clears the median', async () => {
  const host = createWxHost();
  const app = host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'practice', songId: saveHeldNoteFixture(), role: 'S', loopA: '1', loopB: '1' } });
  try {
    await page.handleStart();
    const seam = page.planStartClock + page.loopEndSeconds;
    const seamFrame = Math.round((seam - page.recordAnchor) * 16000);
    host.audio.currentTime = seam + 0.012;
    page.tick();
    assert.equal(page.data.loopCount, 1);
    closeTo(page.analyzer.windowSeconds, 0.256);
    const output = [];
    const push = page.analyzer.push.bind(page.analyzer);
    page.analyzer.push = (...args) => {
      const data = push(...args);
      output.push(...data.frames);
      return data;
    };
    for (let offset = -7168; offset < 4096; offset += 1024) {
      singBlock(page, seamFrame + offset, offset < 0 ? 523.251 : 261.626);
    }
    assert.deepEqual(output.map((frame) => Math.round((page.recordAnchor + frame.audioTime - seam) * 1000)),
      [-320, -256, -192, -128, 128]);
    assert.ok(Math.abs(output.at(-1).frequency - 261.626) < 1);
    const previous = page.loopPasses.get(0).comparison.result();
    const current = page.loopPasses.get(1).comparison.result();
    assert.ok(previous.judgedSeconds > 0.24);
    closeTo(previous.pitchAccuracy, 1);
    closeTo(current.judgedSeconds, 0.064);
    closeTo(current.pitchAccuracy, 0);

    const gapStartSample = seamFrame + 4096;
    const nextSeam = seam + page.loopSpan;
    const gapEndSample = Math.round((nextSeam - page.recordAnchor) * 16000) + 4096;
    singBlock(page, gapEndSample, 261.626);
    const gapEnd = page.recordAnchor + gapEndSample / 16000 - nextSeam;
    closeTo(page.loopPasses.get(1).comparison.result().gaps[0].from, (gapStartSample - seamFrame) / 16000);
    closeTo(page.loopPasses.get(1).comparison.result().gaps[0].to, page.loopEndSeconds);
    closeTo(page.loopPasses.get(2).comparison.result().gaps[0].from, 0);
    closeTo(page.loopPasses.get(2).comparison.result().gaps[0].to, gapEnd);
    page.handleStop();
    closeTo(app.globalData.lastPractice.result.pitchAccuracy, 0);
  } finally { page.unload(); host.cleanup(); }
});

test('source-only draft rejects a three-pass repeat and keeps the written score visible', async () => {
  const host = createWxHost({ language: 'en_US' });
  host.bootApp();
  const xml = makeMultiTempoXml({ parts: ['S'], repeats: { forwardMeasure: 0, backwardMeasure: 1 } })
    .replace('direction="backward"', 'direction="backward" times="3"');
  const draft = songFromMusicXml(xml);
  const model = { ...draft, meta: { ...draft.meta, reviewStatus: 'draft' }, mapping: {
    version: 1, revision: draft.revision,
    bindings: roles.map((role) => ({ role, ...draft.lanes[0], name: role, confirmed: false, allowUnison: true })),
  } };
  putSong(model);
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: model.id } });
  try {
    assert.equal(page.data.choirReady, false);
    assert.ok(page.fullLayout);
    await page.handlePreviewToggle();
    assert.equal(page.data.previewing, false);
    assert.match(page.data.audioNotice, /unsupported.*repeat/i);
    assert.equal(host.audio.buffers.length, 0);
  } finally { page.unload(); host.cleanup(); }
});

test('non-looping Solo starts a tied note from bar 2 at its elapsed sample offset', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'practice', songId: saveHeldNoteFixture(), role: 'S', startMeasure: '2' } });
  try {
    assert.equal(page.data.mixMode, 'solo');
    assert.equal(page.data.loopEnabled, false);
    assert.deepEqual(page.plan.notes.map((note) => [note.startSeconds, note.endSeconds]), [[0, 8]]);
    page.engine.decodeMp3Base64 = async () => ({ duration: 4 });
    page.togglePiano();
    const schedule = page.piano.scheduleNote;
    const calls = [];
    page.piano.scheduleNote = (...args) => { calls.push(args); return schedule(...args); };
    await page.handleStart();
    const from = page.plan.measures[1].startSeconds;
    const start = page.planStartClock + from;
    host.audio.currentTime = start - 0.08;
    page.feedAudio();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][3], from);
    const node = host.audio.buffers.find((buffer) => Math.abs(buffer.at - start) < 1e-7);
    assert.ok(node);
    closeTo(node.offset / node.rate, from);
  } finally { page.unload(); host.cleanup(); }
});

test('repeat AB shading follows 2–1–2–3 and keeps its markers on printed bars 2 and 3', async () => {
  const host = createWxHost();
  host.bootApp();
  const songId = saveMappedFixture(makeMultiTempoXml({ repeats: { forwardMeasure: 0, backwardMeasure: 1 } }));
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId } });
  try {
    const fills = [];
    page.ctx = new Proxy({ fillRect(...rect) { fills.push([this.fillStyle, ...rect]); } },
      { get: (target, key) => key in target ? target[key] : () => {} });
    await page.updateLoop(1, 2, true);
    await page.handlePreviewToggle();
    fills.length = 0;
    page.data.viewportHeight = page.fullLayout.contentHeight;
    page.draw();
    assert.deepEqual(page.scoreData.measures.map((m) => m.measure), [1, 2, 1, 2, 3, 4]);
    const targets = page.fullLayout.measureHitTargets.flat();
    assert.deepEqual(fills.filter(([style]) => style === 'rgba(217, 119, 6, 0.08)').map(([, x, y]) =>
      targets.find((target) => target.xPt === x && target.yPt === y).measureIndex), [0, 1, 2]);
    const [, a, b] = targets;
    assert.deepEqual(fills.filter(([style]) => style === 'rgba(217, 119, 6, 0.55)').map(([, x, y]) => [x, y]),
      [[a.xPt, a.yPt], [b.xPt + b.wPt - 2, b.yPt]]);
  } finally { page.unload(); host.cleanup(); }
});

test('Jasmine Flower measure hitboxes contain lower ink in scroll, paged, single-part and piano-hidden layouts', () => {
  const { getScoreCoreSync } = require('../../miniprogram/subpackages/score/utils/scorelayout.js');
  const { inkBounds } = getScoreCoreSync();
  const source = buildFullScoreSource(jasmine);
  for (const [name, options] of Object.entries({
    scroll: {}, paged: { pageMode: 'paged', pageHeightPt: 680 },
    single: { focusPartIndices: [3], showPiano: false }, noPiano: { showPiano: false },
  })) {
    const layout = layoutFullScore(source, { view: 'mixed', viewportWidth: 375, ...options });
    for (const [pageIndex, page] of layout.pages.entries()) {
      const systems = page.root.children.filter((item) => item.classes.has('staff-system'));
      const placed = layout.placed.filter((record) => record.page === pageIndex);
      let lastBottom = 0;
      assert.equal(systems.length, placed.length);
      for (const [index, { sys }] of placed.entries()) {
        const bounds = inkBounds(systems[index]);
        const pt = page.geometry.ptPerUnit;
        for (const measure of sys.measures) {
          const hit = layout.measureHitTargets[pageIndex].find((target) => target.measureIndex === measure.index);
          assert.ok(hit.yPt >= lastBottom - 1e-7, name);
          assert.ok(hit.yPt < bounds.top * pt && hit.yPt + hit.hPt > bounds.bottom * pt,
            name + ' measure ' + hit.measureNumber + ' misses rendered ink');
        }
        const hit = layout.measureHitTargets[pageIndex].find((target) => target.measureIndex === sys.measures[0].index);
        lastBottom = hit.yPt + hit.hPt;
        assert.ok(lastBottom <= page.heightPt + 1e-7);
      }
      for (const note of layout.noteHitTargets[pageIndex]) {
        const hit = layout.measureHitTargets[pageIndex].find((target) => target.measureIndex === note.measureIndex);
        assert.ok(note.yPt > hit.yPt && note.yPt + note.hPt < hit.yPt + hit.hPt, name);
        assert.equal(findHitMeasureTarget(layout, center(note), { pageIndex }), hit);
      }
    }
  }
});

test('piano-only practice skips the cue in an all-rest bar and prepares and falls back for an in-window vocal cue', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: jasmine, role: 'S', mixMode: 'piano', loopA: '1', loopB: '1' },
  });
  try {
    page.togglePiano();
    const cues = [];
    let prepared;
    const tones = [];
    const basePrepare = page.piano.prepare;
    const baseScheduleCue = page.piano.scheduleCue;
    function watchCue(fallback) {
      page.piano.prepare = (notes) => { prepared = notes; return basePrepare(notes); };
      page.piano.scheduleCue = (...args) => {
        cues.push(args);
        return fallback ? null : baseScheduleCue(...args);
      };
      page.engine.playTone = (...args) => { tones.push(args); return true; };
    }
    watchCue(false);
    await page.handleStart();
    assert.equal(cues.length, 0);
    assert.equal(tones.length, 0);
    closeTo(page.countStartClock, 0.12);
    page.handleStop();
    const vocal = page.plan.notes[0];
    page.updateLoop(vocal.measureIndex, vocal.measureIndex, true);
    watchCue(false);
    const before = host.audio.buffers.length;
    const cueAt = page.engine.now() + 0.12;
    await page.handleStart();
    assert.deepEqual(prepared.at(-1), { pitch: vocal.pitch });
    assert.deepEqual(cues, [[vocal.pitch, cueAt]]);
    assert.equal(tones.length, 0);
    const cue = host.audio.buffers.slice(before)[0];
    assert.ok(cue);
    closeTo(cue.at, cueAt);

    page.handleStop();
    watchCue(true);
    const now = page.engine.now();
    await page.handleStart();
    assert.deepEqual(cues[1], [vocal.pitch, now + 0.12]);
    assert.deepEqual(tones, [[vocal.pitch, 0.6, now + 0.12]]);
    closeTo(page.countStartClock - now, 1.2);
  } finally { page.unload(); host.cleanup(); }
});

test('Solo preview includes enabled accompaniment from bar 3 and in AB windows', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: jasmine, role: 'S', startMeasure: '3', mixMode: 'solo' },
  });
  try {
    assert.equal(page.data.mixMode, 'solo');
    const accompaniment = buildAccompanimentPlan(page.model, page.plan.speed);
    const { scheduleNote } = page.piano;
    const scheduled = [];
    page.piano.scheduleNote = (...args) => {
      scheduled.push(args);
      return scheduleNote(...args);
    };
    page.togglePiano();
    for (const looping of [false, true]) {
      if (looping) page.updateLoop(2, 2, true);
      const start = page.plan.measures[2].startSeconds;
      const end = looping ? page.plan.measures[2].endSeconds : Infinity;
      const vocalCount = page.plan.notes.filter((note) => note.endSeconds > start && note.startSeconds < end).length;
      const pianoNotes = accompaniment.notes.filter((note) => note.endSeconds > start && note.startSeconds < end);
      assert.ok(pianoNotes.length > 0);
      const before = host.audio.buffers.length;
      const at = host.audio.currentTime + 0.1;
      const seam = at + end - start;
      const planned = page.mixSchedule(page.plan, accompaniment, page.playbackRange());
      await page.handlePreview();
      feedThrough(host, page.previewFeed, at + planned.window.windowDurationSeconds);
      const preview = host.audio.buffers.slice(before).filter((node) => node.at < seam - 1e-7);
      assert.equal(preview.length, vocalCount + pianoNotes.length);
      const pianoPitches = scheduled.filter(([, baseAt, gain]) => baseAt === at - start && gain === ACCOMPANIMENT_GAIN)
        .map(([note]) => note.pitch);
      assert.deepEqual(pianoPitches.sort(), pianoNotes.map((note) => note.pitch).sort());
      if (looping) assert.ok(preview.every((node) => node.at + node.duration / node.rate <= seam + 1e-7));
      page.stopPreview();
      scheduled.length = 0;
    }
    page.togglePiano();
    const before = host.audio.buffers.length;
    const at = host.audio.currentTime + 0.1;
    await page.handlePreview();
    const measure = page.plan.measures[2];
    const seam = at + measure.endSeconds - measure.startSeconds;
    feedThrough(host, page.previewFeed, seam);
    assert.equal(host.audio.buffers.slice(before).filter((node) => node.at < seam - 1e-7).length,
      page.plan.notes.filter((note) => note.endSeconds > measure.startSeconds && note.startSeconds < measure.endSeconds).length);
  } finally { page.unload(); host.cleanup(); }
});

test('host recorder stop finalizes AB evidence and announces the end of recording', async () => {
  const host = createWxHost({ language: 'en_US' });
  const app = host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'practice', songId: saveHeldNoteFixture(), role: 'S', loopA: '1', loopB: '4' } });
  try {
    await page.handleStart();
    const start = page.planStartClock;
    const first = Math.ceil((start - page.recordAnchor) * 16000);
    host.audio.currentTime = start + 1;
    page.tick();
    for (let sample = first; sample < first + 16000; sample += 1024) singBlock(page, sample, 523.251);
    for (const stop of host.recorder.callbacks.stop) stop({});
    assert.equal(page.recorder.running, false);
    assert.equal(host.recorder.stopped, 0);
    assert.equal(page.data.phase, 'ready');
    assert.equal(page.data.settingsLocked, false);
    assert.deepEqual([page.timer, page.feedTimer, page.loopTimer], [null, null, null]);
    assert.equal(host.lastNav().url, '/subpackages/practice/result/result');
    assert.ok(app.globalData.lastPractice.result.judgedSeconds > 0.5);
    assert.match(host.toasts.at(-1).title, /recording ended/i);
    assert.equal(host.toasts.length, 1);
  } finally { page.unload(); host.cleanup(); }
});

test('switching to paged mode mid-playback immediately displays the active measure before drawing', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: jasmine } });
  try {
    assert.equal(page.data.pageMode, 'scroll');
    await page.handlePreviewToggle();
    page.showPlayingMeasure(12);
    page.handlePageModeToggle();
    const expected = page.fullLayout.measureHitTargets.findIndex((targets) => targets.some((target) => target.measureIndex === 12));
    assert.ok(expected > 0);
    assert.equal(page.data.pageIndex, expected);
    assert.equal(page.data.playingMeasureIndex, 12);
    page.handleSolfegeChange({ currentTarget: { dataset: { mode: 'fixed' } } });
    assert.ok(page.fullLayout.measureHitTargets[page.data.pageIndex].some((target) => target.measureIndex === 12));
  } finally { page.unload(); host.cleanup(); }
});

test('an 8 ms hard clip ramps continuously to the attack level at fade start and then to zero', async () => {
  const specs = [];
  const player = createPianoPlayer({
    available: true, canDecodeSamples: true, decodeMp3Base64: async () => ({ duration: 2 }),
    scheduleBuffer: (_, spec) => { specs.push(spec); return {}; },
  });
  const note = { pitch: 60, velocity: 127, startSeconds: 0, endSeconds: 0.25 };
  await player.prepare([note]);
  player.scheduleNote(note, 1, 1, 0, false, false, 0.008);
  const [start, peak, end] = specs[0].points;
  assert.deepEqual(specs[0].points.map((point) => point.ramp), ['set', 'linear', 'linear']);
  closeTo(start.value, 0);
  closeTo(peak.at, 0.003);
  closeTo(peak.value, LEVEL * 0.003 / 0.005);
  closeTo(end.at, 0.008);
  closeTo(end.value, 0);
});

test('B1: clicks within 60 ms of B decay and stop at B without truncating the next downbeat', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: jasmine, role: 'S', loopA: '3', loopB: '3' },
  });
  try {
    const bar = page.plan.measures[2];
    page.clicks = [
      { seconds: bar.startSeconds, down: true },
      { seconds: bar.endSeconds - 0.036, down: false },
      { seconds: bar.endSeconds - 0.003, down: false },
    ];
    page.toggleMetronome();
    await page.handleStart();
    const seam = page.planStartClock + bar.endSeconds;
    host.audio.currentTime = seam - 0.08;
    page.feedAudio();
    const [early, late, incoming] = host.audio.clicks.slice(-3);
    closeTo(early.at, seam - 0.036);
    closeTo(late.at, seam - 0.003);
    for (const click of [early, late]) {
      const { gainEvents, stopTime } = click._oscRecord;
      closeTo(stopTime, seam);
      assert.equal(gainEvents[1].op, 'exponentialRampToValueAtTime');
      assert.ok(gainEvents[1].time > click.at && gainEvents[1].time < seam);
      assert.equal(gainEvents[2].op, 'exponentialRampToValueAtTime');
      closeTo(gainEvents[2].value, 0.0001);
      closeTo(gainEvents[2].time, seam);
    }
    closeTo(incoming.at, seam);
    closeTo(incoming._oscRecord.stopTime, seam + 0.1);
    const count = host.audio.clicks.length;
    assert.equal(page.engine.playClick(seam, false, seam), false);
    assert.equal(host.audio.clicks.length, count);
  } finally { page.unload(); host.cleanup(); }
});

test('B2: Stop scores the final PCM hop completed inside manager.stop before the synchronous ack', async () => {
  const host = createWxHost();
  const manager = wx.getRecorderManager();
  wx.getRecorderManager = () => manager;
  const app = host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: saveHeldNoteFixture(), role: 'S', loopA: '1', loopB: '4' },
  });
  try {
    await page.handleStart();
    const seam = page.planStartClock + page.loopEndSeconds;
    const lastSample = Math.floor((seam - page.recordAnchor) * 16000 / 1024) * 1024;
    const pcm = Int16Array.from({ length: lastSample }, (_, sample) =>
      Math.round(6554 * Math.sin(2 * Math.PI * 523.251 * sample / 16000)));
    host.audio.currentTime = seam + 0.012;
    page.tick();
    assert.equal(page.data.loopCount, 1);
    for (let sample = 0; sample < lastSample - 1024; sample += 1024) {
      host.recorder.emitFrame(pcm.slice(sample, sample + 1024).buffer);
    }
    host.recorder.emitFrame(pcm.slice(lastSample - 1024, lastSample - 512).buffer);
    const pass = page.loopPasses.get(0);
    const before = pass.comparison.result().judgedSeconds;
    assert.ok(before > 7);
    const stop = manager.stop;
    manager.stop = () => {
      host.recorder.emitFrame(pcm.slice(lastSample - 512).buffer, true);
      stop();
    };
    page.handleStop();
    assert.equal(host.recorder.stopped, 1);
    assert.equal(page.recorder.running, false);
    assert.equal(host.lastNav().url, '/subpackages/practice/result/result');
    closeTo(app.globalData.lastPractice.result.judgedSeconds, before + 0.064);
    closeTo(app.globalData.lastPractice.result.pitchAccuracy, 1);
    assert.equal(host.toasts.length, 0);
  } finally { page.unload(); host.cleanup(); }
});

test('B3: a genuine (>350 ms) recorder gap advances sample 27648 to 33792 and records a 384 ms AB gap', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: jasmine, role: 'S', bpm: '208', loopA: '1', loopB: '1' },
  });
  try {
    await page.handleStart();
    const pushed = [];
    const push = page.analyzer.push.bind(page.analyzer);
    page.analyzer.push = (block, firstFrame, acceptsWindow) => {
      const result = push(block, firstFrame, acceptsWindow);
      pushed.push({ firstFrame, gap: result.gap });
      return result;
    };
    const pcm = new Int16Array(1024).buffer;
    for (let frame = 0; frame < 27; frame++) {
      host.audio.currentTime = (frame + 1) * 0.064;
      host.recorder.emitFrame(pcm);
    }
    // 0.448 s = 0.064 s frame + 0.384 s genuine gap (> 350 ms DRIFT_GAP_THRESHOLD_SECONDS)
    host.advanceAudioClock(0.448);
    host.recorder.emitFrame(pcm);
    assert.deepEqual(pushed.at(-1), { firstFrame: 33792, gap: { from: 27648 / 16000, to: 33792 / 16000 } });
    const gaps = page.loopPasses.get(0).comparison.result().gaps;
    assert.equal(gaps.length, 1);
    const [gap] = gaps;
    closeTo(gap.from, page.recordAnchor + 27648 / 16000 - page.planStartClock);
    closeTo(gap.to, gap.from + 0.384);
    host.audio.currentTime += 0.064;
    host.recorder.emitFrame(pcm);
    host.audio.currentTime += 0.064;
    host.recorder.emitFrame(pcm);
    assert.deepEqual(pushed.slice(-2), [
      { firstFrame: 34816, gap: undefined }, { firstFrame: 35840, gap: undefined },
    ]);
  } finally { page.unload(); host.cleanup(); }
});

test('M3: manual Cue skips Jasmine Flower’s rest-only first bar and falls back within the selected window', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: jasmine, role: 'S', loopA: '1', loopB: '1' },
  });
  try {
    const vocal = page.plan.notes[0];
    closeTo(vocal.startSeconds, 480 / 84);
    assert.equal(vocal.measureIndex, 2);
    await page.piano.prepare([vocal]);
    const cues = [];
    const tones = [];
    page.piano.scheduleCue = (...args) => { cues.push(args); return null; };
    page.engine.playTone = (...args) => { tones.push(args); return true; };
    await page.handleCue();
    assert.deepEqual(cues, []);
    assert.deepEqual(tones, []);
    assert.equal(page.data.notice, page.data.branding.practice.noPlayableNotes);

    page.updateLoop(2, 2, true);
    await page.handleCue();
    assert.deepEqual(cues, [[vocal.pitch, page.engine.now() + 0.05]]);
    assert.deepEqual(tones, [[vocal.pitch, 0.6]]);
    page.handleClearLoop();
    page.handleMeasureTap(measureEvent(3));
    const later = page.plan.notes.find((note) => note.measureIndex === 3);
    assert.notEqual(later.pitch, vocal.pitch);
    await page.handleCue();
    assert.deepEqual(tones.at(-1), [later.pitch, 0.6]);
  } finally { page.unload(); host.cleanup(); }
});

test('M4: Solo preview from bar 1 plays enabled accompaniment for an entirely resting vocal lane', async () => {
  const host = createWxHost();
  host.bootApp();
  const xml = makeMultiTempoXml({ parts: [...roles, 'Piano'] }).replace(
    /(<part id="S">)([\s\S]*?)(<\/part>)/,
    (_, start, part, end) => start + part.replace(/<pitch>[\s\S]*?<\/pitch>/g, '<rest/>') + end,
  );
  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: saveMappedFixture(xml), role: 'S', mixMode: 'solo' },
  });
  try {
    assert.equal(page.data.mixMode, 'solo');
    assert.equal(page.data.startMeasureIndex, 0);
    assert.equal(page.plan.notes.length, 0);
    const accompaniment = buildAccompanimentPlan(page.model, page.plan.speed);
    assert.ok(accompaniment?.notes.length > 0);
    await page.handlePreview();
    assert.equal(page.data.notice, page.data.branding.practice.noPlayableNotes);
    assert.equal(host.audio.buffers.length, 0);
    page.togglePiano();
    await page.handlePreview();
    assert.equal(page.data.previewing, true);
    assert.equal(page.data.notice, '');
    const planned = page.mixSchedule(page.plan, accompaniment, page.playbackRange());
    assert.equal(planned.events.length, accompaniment.notes.length);
    assert.ok(planned.events.every((event) => event.gain === ACCOMPANIMENT_GAIN));
    feedThrough(host, page.previewFeed, 0.1 + planned.window.windowDurationSeconds);
    assertPreviewBuffers(host.audio.buffers, planned, 0.1);
  } finally { page.unload(); host.cleanup(); }
});

test('M5: a delayed Stop ack from a hidden page leaves the next AB attempt on the singleton running', async () => {
  const host = createWxHost();
  host.bootApp();
  const manager = wx.getRecorderManager();
  wx.getRecorderManager = () => manager;
  const stop = manager.stop;
  manager.stop = () => { host.recorder.stopped += 1; };
  const pagePath = 'subpackages/score/workbench/workbench.js';
  const query = { mode: 'practice', songId: jasmine, role: 'S', loopA: '3', loopB: '3' };
  const first = host.loadPage(pagePath, { query });
  let second;
  try {
    await first.handleStart();
    first.onHide();
    assert.equal(first.recorder.running, false);
    assert.equal(host.recorder.stopped, 1);

    second = host.loadPage(pagePath, { query });
    await second.handleStart();
    assert.equal(second.data.phase, 'leadin');
    for (const ack of host.recorder.callbacks.stop) ack({});
    assert.equal(second.recorder.running, true);
    assert.equal(second.data.settingsLocked, true);
    assert.equal(second.data.phase, 'leadin');
    assert.equal(host.toasts.length, 0);

    for (const ack of host.recorder.callbacks.stop) ack({});
    assert.equal(second.recorder.running, false);
    assert.equal(second.data.phase, 'ready');
    assert.equal(host.toasts.length, 1);
  } finally { manager.stop = stop; second?.unload(); first.unload(); host.cleanup(); }
});

test('M6: switching from paged playback to scroll positions both viewport and canvas on the active bar', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: jasmine, pageMode: 'paged' } });
  try {
    await page.handlePreviewToggle();
    page.showPlayingMeasure(12);
    assert.ok(page.data.pageIndex > 0);
    page.handlePageModeToggle();
    assert.equal(page.data.pageMode, 'scroll');
    assert.equal(page.data.playingMeasureIndex, 12);
    const target = page.fullLayout.measureHitTargets[0].find((hit) => hit.measureIndex === 12);
    const targetTop = target.yPt * page.data.viewportWidth / page.fullLayout.pages[0].widthPt;
    const expected = Math.max(0, Math.min(page.data.contentHeight - page.data.viewportHeight, Math.round(targetTop - 24)));
    assert.ok(expected > 0);
    assert.equal(page.data.scrollTopPx, expected);
    assert.equal(page.scrollTop, expected);
    assert.ok(targetTop >= expected && targetTop < expected + page.data.viewportHeight);
    const wxml = readFileSync(path.join(__dirname, '../../miniprogram/subpackages/score/workbench/workbench.wxml'), 'utf8');
    assert.match(wxml, /<scroll-view\b[^>]*class="score-scroll"[^>]*scroll-top="\{\{scrollTopPx\}\}"/);
  } finally { page.unload(); host.cleanup(); }
});

test('Minor 1: a 2 ms note clipped at 8 ms decays smoothly from its partial attack level', async () => {
  const specs = [];
  const player = createPianoPlayer({
    available: true, canDecodeSamples: true, decodeMp3Base64: async () => ({ duration: 2 }),
    scheduleBuffer: (_, spec) => { specs.push(spec); return {}; },
  });
  const note = { pitch: 60, velocity: 127, startSeconds: 0, endSeconds: 0.002 };
  const attackGain = LEVEL * 0.002 / 0.005;
  const raw = gainPoints(noteWindow(note, 0, 0.008, 2));
  assert.deepEqual(raw.map((point) => point.ramp), ['set', 'linear', 'linear']);
  closeTo(raw[1].at, 0.002);
  closeTo(raw[1].value, attackGain);

  await player.prepare([note]);
  player.scheduleNote(note, 1, 1, 0, false, false, 0.008);
  const { points, duration, rate } = specs[0];
  assert.deepEqual(points.map((point) => point.ramp), ['set', 'linear', 'linear', 'linear']);
  points.forEach((point, index) => closeTo(point.at, [0, 0.002, 0.003, 0.008][index]));
  closeTo(points[0].value, 0);
  closeTo(points[1].value, attackGain);
  closeTo(points[2].value, attackGain * (1 - 0.001 / RELEASE));
  closeTo(points[3].value, 0);
  closeTo(duration / rate, 0.008);
});
