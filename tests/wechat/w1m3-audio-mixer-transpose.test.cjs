'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { makeMultiTempoXml } = require('./e2e/helpers/fixtures.cjs');
const { getDemoSongById } = require('../../miniprogram/data/songs.js');
const { songFromMusicXml, confirmMapping } = require('../../miniprogram/utils/songmodel.js');
const { putSong } = require('../../miniprogram/utils/songstore.js');
const { buildImportedPlan, buildAccompanimentPlan } = require('../../miniprogram/utils/songplan.js');
const { ACCOMPANIMENT_GAIN, LEVEL, chooseSampleKey, playbackRateFor } = require('../../miniprogram/utils/piano-schedule.js');
const { SAMPLE_KEYS } = require('../../miniprogram/subpackages/practice/utils/piano.js');
const audioSession = require('../../miniprogram/subpackages/practice/utils/audio-session.js');
const { createAudioEngine, frequencyOfMidi } = require('../../miniprogram/subpackages/practice/utils/audio.js');
const { liveComparison } = require('../../miniprogram/subpackages/practice/utils/comparison.js');
const {
  MIX_CHANNELS, MAX_CHANNEL_GAIN, createChannelMixState, resolveChannelGains, buildMixSchedule, resolvePlaybackWindow,
} = require('../../miniprogram/subpackages/score/utils/mixer.js');

const workbenchPath = 'subpackages/score/workbench/workbench.js';
const jasmine = 'demo-jasmine-flower';
const warmup = 'demo-satb-warmup';
const event = (dataset, value) => ({ currentTarget: { dataset }, detail: { value } });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, String(actual) + ' ≠ ' + expected);

function interruptionCallbacks(host) {
  const callbacks = {};
  host.stub.onAudioInterruptionBegin = (fn) => { callbacks.begin = fn; };
  host.stub.onAudioInterruptionEnd = (fn) => { callbacks.end = fn; };
  return callbacks;
}

test('audio ownership evicts the old context and follows the current wx host', () => {
  const firstHost = createWxHost();
  const old = interruptionCallbacks(firstHost);
  const calls = [];
  const first = { id: 'old', stopRecording: () => calls.push('recording'),
    onPause: () => calls.push('pause'), close: () => calls.push('owner close') };
  const firstContext = { state: 'running', close() { calls.push('context close'); } };
  audioSession.acquire(first);
  audioSession.attachContext(first, firstContext);
  const secondHost = createWxHost();
  const active = interruptionCallbacks(secondHost);
  const second = { id: 'new', onInvalidate: ({ reason }) => calls.push(reason) };
  const secondContext = { state: 'running' };
  try {
    audioSession.acquire(second);
    audioSession.attachContext(second, secondContext);
    assert.deepEqual(calls, ['recording', 'pause', 'owner close', 'context close']);
    assert.equal(firstContext.onstatechange, null);
    audioSession.release(first);
    audioSession.setCalibrated(true);
    old.begin();
    assert.equal(audioSession.isCalibrated(), true);
    active.begin();
    assert.deepEqual(audioSession.getState(), { hasActiveContext: true, ownerId: 'new', route: 'speaker',
      calibrated: false, interrupted: true, contextState: 'running' });
    assert.equal(calls.at(-1), 'interruption_begin');
    active.end();
  } finally {
    audioSession.release(second);
    assert.equal(secondContext.onstatechange, null);
    secondHost.cleanup();
    firstHost.cleanup();
  }
});

test('engine distinguishes intentional suspend, host state change and global interruptions', async () => {
  const host = createWxHost();
  const callbacks = interruptionCallbacks(host);
  const calls = [];
  const context = {
    state: 'running',
    suspend() { this.state = 'suspended'; this.onstatechange?.(); },
    resume() { calls.push('resume'); this.state = 'running'; this.onstatechange?.(); },
    close() { calls.push('close'); this.state = 'closed'; },
  };
  host.stub.createWebAudioContext = () => context;
  const engine = createAudioEngine({ id: 'practice-test' });
  engine.onSessionEvent({
    stopRecording: () => calls.push('stop recording'),
    onPause: () => calls.push('pause playback'),
    onInvalidate: ({ reason, calibrated }) => calls.push([reason, calibrated]),
    onInterruptionEnd: ({ calibrated }) => calls.push(['end', calibrated]),
  });
  try {
    audioSession.setCalibrated(true);
    await engine.pause();
    assert.equal(audioSession.isCalibrated(), true);
    assert.deepEqual(calls, []);
    context.state = 'interrupted';
    context.onstatechange();
    assert.deepEqual(calls, ['stop recording', 'pause playback', ['statechange:interrupted', false]]);
    await engine.pause();
    calls.length = 0;
    await engine.ensureReady();
    context.state = 'suspended';
    context.onstatechange();
    assert.deepEqual(calls, ['resume', 'stop recording', 'pause playback', ['statechange:suspended', false]]);
    assert.equal(audioSession.isCalibrated(), false);
    assert.equal(context.state, 'suspended');
    await engine.ensureReady();
    audioSession.setCalibrated(true);
    callbacks.begin();
    assert.equal(await engine.ensureReady(), false);
    callbacks.end();
    assert.equal(audioSession.isCalibrated(), false);
    assert.equal(context.state, 'suspended');
    assert.deepEqual(calls.slice(-5), ['resume', 'stop recording', 'pause playback', ['interruption_begin', false], ['end', false]]);
  } finally {
    engine.close();
    assert.equal(context.onstatechange, null);
    host.cleanup();
  }
});

test('workbench reapplies both routes immediately after recording starts and cancels the delayed retry on interruption', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createWxHost();
  const callbacks = interruptionCallbacks(host);
  const calls = [];
  const manager = host.stub.getRecorderManager();
  const start = manager.start.bind(manager);
  manager.start = (options) => {
    calls.push('start');
    start(options);
    queueMicrotask(() => host.recorder.emitFrame(new Int16Array(1024).buffer));
  };
  host.stub.getRecorderManager = () => manager;
  host.stub.setInnerAudioOption = (options) => calls.push(options.speakerOn);
  host.bootApp();
  const page = host.loadPage(workbenchPath, { query: { mode: 'practice', songId: warmup } });
  try {
    for (const [route, speakerOn] of [['headphone', false], ['speaker', true]]) {
      audioSession.setCalibrated(true);
      page.setData({ calibrated: true });
      await page.handleAudioRouteChange(event({ route }));
      assert.equal(calls.at(-1), speakerOn);
      assert.equal(page.data.calibrated, false);
      assert.equal(audioSession.isCalibrated(), false);
      await page.handleStart();
      assert.deepEqual(calls.slice(-2), ['start', speakerOn]);
      if (!speakerOn) {
        const before = calls.length;
        t.mock.timers.tick(150);
        assert.deepEqual(calls.slice(before), [false]);
      }
      audioSession.setCalibrated(true);
      page.setData({ calibrated: true });
      callbacks.begin();
      assert.equal(page.recorder.running, false);
      assert.equal(page.data.phase, 'ready');
      assert.equal(page.data.settingsLocked, false);
      assert.equal(page.data.calibrated, false);
      assert.equal(page.data.audioSessionNotice, '音频已中断，请手动继续');
      callbacks.end();
      const after = calls.length;
      t.mock.timers.tick(150);
      assert.equal(calls.length, after);
    }
    assert.equal(host.recorder.startOptions.length, 2);
    assert.equal(host.recorder.stopped, 2);
    await page.handleScore();
    await page.startReference();
    assert.equal(page.data.previewing, true);
    const context = page.referenceEngine.context;
    audioSession.setCalibrated(true);
    context.state = 'suspended';
    context.onstatechange();
    assert.equal(page.data.previewing, false);
    assert.equal(audioSession.isCalibrated(), false);
    assert.ok(host.audio.buffers.every((buffer) => buffer.stopped));
    await page.startReference();
    assert.equal(page.data.previewing, true);
    page.onHide();
    assert.equal(page.data.previewing, false);
    assert.equal(page.data.audioSessionNotice, '音频已中断，请手动继续');
    page.onShow();
    assert.equal(page.data.previewing, false);
    assert.equal(host.recorder.startOptions.length, 2);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('routing preserves audio options when speakerOn is unsupported', () => {
  const host = createWxHost();
  const options = [];
  host.stub.setInnerAudioOption = (option) => {
    options.push(option);
    if ('speakerOn' in option) throw new Error('unsupported');
  };
  try {
    assert.deepEqual(audioSession.reapplyRouteOption('headphone'), { route: 'headphone', speakerOn: false });
    assert.equal(options[0].speakerOn, false);
    assert.equal('speakerOn' in options[1], false);
    assert.equal(options[1].obeyMuteSwitch, false);
    assert.equal(options[1].mixWithOther, false);
  } finally {
    audioSession.reapplyRouteOption('speaker');
    host.cleanup();
  }
});

test('the master bus covers tones, clicks, samples and accompaniment with a gain-only fallback', () => {
  const host = createWxHost();
  try {
    assert.equal(LEVEL, 0.78);
    assert.equal(ACCOMPANIMENT_GAIN, 0.50);
    for (const withCompressor of [true, false]) {
      const links = new Map();
      const gains = [];
      const node = (props) => ({ ...props, connect(destination) { links.set(this, destination); }, start() {}, stop() {} });
      const settings = { threshold: -8, knee: 12, ratio: 6, attack: 0.003, release: 0.15 };
      const compressor = node(Object.fromEntries(Object.keys(settings).map((name) => [name, { value: 0 }])));
      const context = {
        destination: {}, currentTime: 0,
        createOscillator: () => node({ frequency: {} }),
        createBufferSource: () => node({ playbackRate: {} }),
        createGain() {
          const peaks = [];
          const gain = node({ peaks, gain: { value: 1, setValueAtTime() {},
            exponentialRampToValueAtTime(value) { peaks.push(value); } } });
          gains.push(gain);
          return gain;
        },
        ...(withCompressor ? { createDynamicsCompressor: () => compressor } : {}),
      };
      host.stub.createWebAudioContext = () => context;
      const engine = createAudioEngine();
      try {
        const sample = engine.scheduleBuffer({ duration: 1 }, { at: 0 });
        const master = links.get(links.get(sample));
        assert.equal(master.gain.value, 1.35);
        assert.equal(links.get(master), withCompressor ? compressor : context.destination);
        if (withCompressor) {
          assert.equal(links.get(compressor), context.destination);
          for (const [name, expected] of Object.entries(settings)) assert.equal(compressor[name].value, expected);
        }
        engine.playTone(69, 0.6);
        engine.playClick(0, true);
        engine.playClick(0, false);
        const accompaniment = engine.scheduleAccompanimentBuffer({ duration: 1 }, { at: 0 });
        const pianoBus = links.get(links.get(accompaniment));
        assert.equal(links.get(pianoBus), master);
        assert.equal(pianoBus.gain.value, 0.50);
        const envelopes = gains.filter(({ peaks }) => peaks.length);
        assert.deepEqual(envelopes.map(({ peaks }) => peaks[0]), [0.85, 0.70, 0.45]);
        assert.ok(envelopes.every((gain) => links.get(gain) === master));
      } finally { engine.close(); }
    }
    host.stub.createWebAudioContext = () => ({});
    const engine = createAudioEngine();
    try {
      assert.equal(engine.playTone(69, 1), false);
      assert.equal(engine.playClick(0, true), false);
      assert.equal(engine.scheduleBuffer({ duration: 1 }, { at: 0 }), null);
      assert.equal(engine.scheduleAccompanimentBuffer({ duration: 1 }, { at: 0 }), null);
    } finally { engine.close(); }
  } finally { host.cleanup(); }
});

test('channel state clamps gain and combines mute, solo and piano availability', () => {
  assert.deepEqual(MIX_CHANNELS, ['S', 'A', 'T', 'B', 'piano']);
  assert.equal(MAX_CHANNEL_GAIN, 1.5);
  assert.deepEqual(resolveChannelGains({ activeRole: 'A' }), { S: 0.28, A: 1, T: 0.28, B: 0.28, piano: 0.32 });
  assert.equal(resolveChannelGains({ mixMode: 'solo', soloAccompaniment: true }).piano, ACCOMPANIMENT_GAIN);
  const channels = createChannelMixState({ mixMode: 'full' });
  channels.S = { ...channels.S, gain: 2 };
  channels.T = { ...channels.T, gain: -1 };
  channels.B = { ...channels.B, mute: true, solo: true };
  assert.deepEqual(resolveChannelGains({ channels, hasPiano: false }), { S: 1.5, A: 0.62, T: 0, B: 0, piano: 0 });
  channels.A.solo = channels.piano.solo = true;
  assert.deepEqual(resolveChannelGains({ channels }), { S: 0, A: 0.62, T: 0, B: 0, piano: 0.42 });
  const note = { pitch: 60, startSeconds: 0, endSeconds: 1 };
  const mix = buildMixSchedule({ channels, mixMode: 'solo',
    rolePlans: Object.fromEntries(MIX_CHANNELS.slice(0, 4).map((role) => [role, { notes: [note] }])),
    accompanimentPlan: { notes: [note] }, measures: [{ startSeconds: 0, endSeconds: 1 }],
  });
  assert.deepEqual(mix.events.map(({ role, gain }) => [role, gain]), [['A', 0.62], [null, 0.42]]);
});

test('transpose and custom channels reach reference, preview, cue, note taps and practice scoring', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage(workbenchPath, { query: { songId: jasmine, role: 'S', mixMode: 'solo', pageMode: 'paged' } });
  const model = getDemoSongById(jasmine);
  const original = buildImportedPlan(model, 'S');
  const pianoNotes = buildAccompanimentPlan(model).notes.slice()
    .sort((a, b) => a.startSeconds - b.startSeconds || a.pitch - b.pitch);
  const step = (delta) => page.handleTransposeStep(event({ delta }));
  try {
    for (let i = 0; i < 13; i++) step(-1);
    assert.equal(page.data.semitoneTranspose, -12);
    for (let i = 0; i < 25; i++) step(1);
    assert.equal(page.data.semitoneTranspose, 12);
    page.handleResetTranspose();
    step(1);
    step(1);
    page.handleChannelGainChange(event({ channel: 'piano' }, 125));
    page.handleChannelSoloToggle(event({ channel: 'piano' }));
    await page.startReference();
    assert.ok(host.audio.buffers.length > 0);
    const firstBuffer = host.audio.buffers[0];
    const shiftedPiano = pianoNotes[0].pitch + 2;
    near(firstBuffer.rate, playbackRateFor(shiftedPiano, chooseSampleKey(shiftedPiano, SAMPLE_KEYS)));
    near(firstBuffer.gainEvents.find((entry) => entry.op === 'linearRampToValueAtTime').value,
      LEVEL * (pianoNotes[0].velocity ?? 100) / 127 * 1.25);
    page.stopReference();

    const target = page.fullLayout.noteHitTargets.flat().find((hit) => !hit.isPiano);
    assert.ok(target);
    const targetPage = Math.max(0, (target.pageNo || 1) - 1);
    const scale = page.data.viewportWidth / page.fullLayout.pages[targetPage].widthPt;
    page.followScoreMeasure(target.measureIndex, true);
    let replayed;
    page.referencePiano.playSingleNote = (pitch) => { replayed = pitch; return true; };
    await page.handleScoreTap({ detail: { xPx: (target.xPt + target.wPt / 2) * scale - page.panX,
      yPx: (target.yPt + target.hPt / 2) * scale - page.scrollTop } });
    assert.equal(replayed, target.midi + 2);
    await page.handleReplayNote();
    assert.equal(replayed, target.midi + 2);
    const reference = page.referenceEngine;
    await page.handlePractice();
    assert.equal(reference.context, null);
    assert.equal(page.data.semitoneTranspose, 2);
    assert.equal(page.plan.notes[0].pitch, original.notes[0].pitch + 2);
    assert.equal(page.data.customMixActive, true);

    const scheduled = [];
    page.piano.scheduleNote = (note, base, gain) => { scheduled.push({ note, gain }); };
    await page.handlePreview();
    assert.ok(scheduled.length > 0);
    assert.ok(scheduled.every(({ gain }) => gain === 1.25));
    assert.equal(scheduled[0].note.pitch, shiftedPiano);
    page.stopPreview();

    let cuePitch;
    page.piano.scheduleCue = (pitch) => { cuePitch = pitch; return true; };
    await page.handleCue();
    assert.equal(cuePitch, original.notes[0].pitch + 2);

    await page.handleStart();
    assert.ok(page.mixEvents.length > 0, 'custom piano mix is used while the selected preset is Solo');
    assert.ok(page.mixEvents.every(({ channel, gain }) => channel === 'piano' && gain === 1.25));
    assert.equal(page.mixEvents[0].note.pitch, shiftedPiano);
    assert.equal(page.comparison.plan, page.comparisonPlan);
    const note = page.comparison.plan.notes[0];
    assert.equal(note.pitch, original.notes[0].pitch + 2);
    const seconds = (note.startSeconds + note.endSeconds) / 2;
    const frame = { state: 'pitched', frequency: frequencyOfMidi(note.pitch), duration: 0.064 };
    assert.equal(liveComparison(page.comparison.plan, frame, seconds, page.comparison.sampleRate).state, 'correct');
    page.comparison.add(frame, seconds, true);
    assert.equal(page.comparison.result().pitchAccuracy, 1);
    step(1);
    assert.equal(page.data.semitoneTranspose, 2, 'transpose is locked during the attempt');
    page.handleStop();
    page.handleMixChange(event({ mode: 'solo' }));
    assert.equal(page.data.customMixActive, false);
    assert.deepEqual(page.data.mixChannels, createChannelMixState({ mixMode: 'solo' }));
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('practice mixed-score tap plays the written note at the selected transposition', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage(workbenchPath, { query: { mode: 'practice', songId: jasmine, role: 'S' } });
  try {
    page.handleTransposeStep(event({ delta: 1 }));
    const note = page.fullLayout.noteHitTargets[0].find((hit) => hit.measureIndex === 2 && hit.midi === 69);
    assert.ok(note?.jpWPt);
    const { mixedViewportWidth: width } = page;
    const { mixedViewportHeight: height } = page.data;
    const scale = width / page.fullLayout.pages[0].widthPt;
    page.handleMixedScroll({ detail: { scrollTop: Math.max(0, note.jpYPt * scale - 80) } });
    host.stub.createSelectorQuery = () => {
      const query = { in: () => query, select: () => query, fields: () => query,
        exec: (done) => done([{ left: 0, top: 0, width, height }]) };
      return query;
    };
    await page.handleMixedScoreTap({ changedTouches: [{
      clientX: (note.jpXPt + note.jpWPt / 2) * scale,
      clientY: (note.jpYPt + note.jpHPt / 2) * scale - page.mixedScrollTop,
    }] });
    assert.equal(page.data.startMeasureIndex, 2);
    near(host.audio.tones.at(-1).frequency, frequencyOfMidi(70));
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('occurrence endpoints distinguish repeated printed bars and retain a tied continuation without a new attack', async () => {
  const measures = [
    { occurrenceIndex: 5, measure: 1, measureNumber: '1a', startSeconds: 0, endSeconds: 1 },
    { occurrenceIndex: 8, measure: 1, measureNumber: '1a', startSeconds: 1, endSeconds: 2 },
  ];
  const window = resolvePlaybackWindow(measures, { loop: { enabled: true, fromOccurrence: 8, toOccurrence: 8 } });
  assert.deepEqual([window.startIndex, window.fromOccurrence, window.startMeasureNumber], [1, 8, '1a']);
  assert.equal(resolvePlaybackWindow(measures, { fromOccurrence: 5, toOccurrence: 5 }).windowEndSeconds, 1);

  const host = createWxHost({ hasDecodeAudioData: false });
  host.bootApp();
  const xml = makeMultiTempoXml({ repeats: { forwardMeasure: 0, backwardMeasure: 1 } })
    .replace(/(<part id="S">)([\s\S]*?)(<\/part>)/, (_, opening, part, closing) => {
      let beat = 0;
      return opening + part.replace(/<note>[\s\S]*?<\/note>/g, (note) => {
        const tie = beat === 3 ? 'start' : beat === 4 ? 'stop' : null;
        beat += 1;
        return tie ? note.replace(/<step>[^<]+<\/step>/, '<step>C</step>')
          .replace('</duration>', '</duration><tie type="' + tie + '"/>') : note;
      }) + closing;
    });
  const draft = songFromMusicXml(xml);
  const model = confirmMapping(draft, MIX_CHANNELS.slice(0, 4).map((role) => ({
    ...draft.lanes.find((lane) => lane.partId === role), role, name: role, confirmed: true,
  })));
  putSong(model);
  const page = host.loadPage(workbenchPath, { query: { songId: model.id, mixMode: 'solo',
    fromOccurrence: '3', toOccurrence: '3', autoLoop: '1' } });
  try {
    assert.equal(page.data.loopStartPass, 2);
    await page.handlePractice();
    assert.equal(page.data.loopStartOccurrence, 3);
    assert.equal(page.data.loopEndOccurrence, 3);
    page.handleTransposeStep(event({ delta: -1 }));
    const plan = page.plan;
    const a = plan.measures[3].startSeconds;
    const held = plan.notes.find((note) => note.startSeconds < a && note.endSeconds > a);
    assert.ok(held);
    assert.equal(held.pitch, 71);
    assert.equal(plan.notes.some((note) => note.startSeconds === a), false);
    const mix = buildMixSchedule({ rolePlans: { S: plan }, mixMode: 'solo', measures: plan.measures, ...page.playbackRange() });
    assert.equal(mix.events[0].note, held);
    assert.equal(mix.events[0].fromSeconds, a);
    assert.equal(mix.window.toOccurrence, 3);
    await page.handlePreview();
    const continued = host.audio.tones.find((tone) => tone.frequency === frequencyOfMidi(held.pitch));
    assert.ok(continued);
    assert.equal(continued.gainEvents.some((point) => point.value === 0.0001 && point.time === continued.startTime), false);
    page.stopPreview();
    page.handleToggleLoop();
    await page.handleScore();
    await page.handlePractice();
    assert.equal(page.data.loopEnabled, false);
    assert.equal(page.data.loopStartOccurrence, 3);
    assert.equal(page.data.loopEndOccurrence, 3);
    assert.equal(page.data.loopStartPass, 2);
  } finally {
    page.unload();
    host.cleanup();
  }
});
