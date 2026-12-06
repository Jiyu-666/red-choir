'use strict';

/**
 * E2E Suite — R4: Score-to-Practice Handoff & Same-Source Sync, Tempo-Change BPM Scaling
 * & Alignment, and Pure Offline Privacy Enforcement.
 *
 * Covers 35 tests:
 * - F09: T1-F09-01..05, T2-F09-01..05
 * - F10: T1-F10-01..05, T2-F10-01..05
 * - F11: T1-F11-01..05, T2-F11-01..05
 * - Tier 3: T3-04, T3-05, T3-07, T3-08, T3-11
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWxHost, MP, ROOT } = require('./helpers/wx-runtime.cjs');
const {
  loadDemoMusicXml,
  loadSatbMusicXml,
  makeMultiTempoXml,
  makeRestOnlyRoleXml,
  makeConflictingTempoXml,
} = require('./helpers/fixtures.cjs');
const { loadCoreModel } = require('./helpers/ts-bridge.cjs');

const branding = require(path.join(MP, 'config', 'branding.js'));

function freshRequire(relPath) {
  const full = path.join(MP, relPath);
  delete require.cache[require.resolve(full)];
  return require(full);
}

function storeConfirmedSatbSong(xml, options) {
  const { songFromMusicXml, confirmMapping } = freshRequire('utils/songmodel.js');
  const { putSong } = freshRequire('utils/songstore.js');
  const opts = options || {};
  const model = songFromMusicXml(xml, {
    fallbackTitle: opts.title,
    source: opts.source || 'musicxml',
  });
  const roles = ['S', 'A', 'T', 'B'];
  const lanes = model.lanes || [];
  const bindings = opts.bindings || roles.map((role, i) => ({
    role,
    ...(lanes[i] || lanes[0]),
    name: role,
    confirmed: true,
    ...(lanes.length < 4 ? { allowUnison: true } : {}),
  }));
  const confirmed = confirmMapping(model, bindings);
  putSong(confirmed);
  return confirmed;
}

function makeCompound68Xml(bpm = 120) {
  const roles = ['S', 'A', 'T', 'B'];
  const partList = roles.map((r) => `<score-part id="${r}"><part-name>${r}</part-name></score-part>`).join('');
  const parts = roles.map((r, idx) => {
    const clef = r === 'B' ? '<clef><sign>F</sign><line>4</line></clef>' : '<clef><sign>G</sign><line>2</line></clef>';
    const attrs = `<attributes><divisions>2</divisions><key><fifths>0</fifths></key><time><beats>6</beats><beat-type>8</beat-type></time>${clef}</attributes>`;
    const dir = idx === 0
      ? `<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${bpm}</per-minute></metronome></direction-type><sound tempo="${bpm}"/></direction>`
      : '';
    const oct = r === 'B' ? 3 : (r === 'T' ? 4 : 5);
    const notes = Array.from({ length: 6 }, () => `<note><pitch><step>C</step><octave>${oct}</octave></pitch><duration>1</duration><voice>1</voice><type>eighth</type></note>`).join('');
    return `<part id="${r}"><measure number="1">${attrs}${dir}${notes}</measure></part>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>Compound 6/8</work-title></work><part-list>${partList}</part-list>${parts}</score-partwise>`;
}

function makeSinePcm16(freqHz, durationSec, sampleRate = 16000) {
  const samples = Math.floor(durationSec * sampleRate);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    pcm[i] = Math.round(14000 * Math.sin(2 * Math.PI * freqHz * (i / sampleRate)));
  }
  return pcm.buffer;
}

function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// ============================================================================
// F09: Score-to-practice handoff & same-source sync (Tier 1 & Tier 2)
// ============================================================================

test('T1-F09-01: scoreview -> practice carries songId, confirmed role, and bpm', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const scorePage = host.loadPage('pages/scoreview/scoreview.js');
    scorePage.onLoad({ songId: 'demo-satb-warmup', role: 'A', bpm: '108' });
    scorePage.handlePractice();

    const nav = host.lastNav();
    assert.ok(nav && nav.type === 'navigate', 'handlePractice must navigate to practice');
    assert.ok(nav.url.startsWith('/pages/practice/practice'), `Unexpected target: ${nav.url}`);
    const q = host.queryOf(nav.url);
    assert.equal(q.get('songId'), 'demo-satb-warmup');
    assert.equal(q.get('role'), 'A');
    assert.ok(
      q.has('bpm') && Number(q.get('bpm')) > 0,
      `[FAIL_UNTIL_M4] scoreview -> practice navigation must carry bpm query param, got ${nav.url}`,
    );
  } finally {
    host.cleanup();
  }
});

test('T1-F09-02: practice -> scoreview -> return to practice preserves songId, role, bpm', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const p1 = host.loadPage('pages/practice/practice.js');
    p1.onLoad({ role: 'A' });
    p1.handleBpmInput({ detail: { value: '108' } });
    assert.equal(p1.data.bpm, 108);

    p1.handleScore();
    const toScore = host.lastNav();
    assert.ok(toScore && toScore.url.startsWith('/pages/scoreview/scoreview'));
    const qs = host.queryOf(toScore.url);
    assert.equal(qs.get('songId'), 'demo-jasmine-flower');
    assert.equal(qs.get('role'), 'A');
    assert.equal(qs.get('bpm'), '108');

    // Open scoreview with those params (including direct open with fromPractice omitted)
    const sv = host.loadPage('pages/scoreview/scoreview.js');
    sv.onLoad({ songId: qs.get('songId'), role: qs.get('role'), bpm: qs.get('bpm') });
    sv.handlePractice();

    const toPractice = host.lastNav();
    assert.ok(toPractice && toPractice.url.startsWith('/pages/practice/practice'));
    const qp = host.queryOf(toPractice.url);
    assert.equal(qp.get('songId'), 'demo-jasmine-flower');
    assert.equal(qp.get('role'), 'A');
    assert.equal(
      qp.get('bpm'),
      '108',
      `[FAIL_UNTIL_M4] Returning from scoreview to practice must preserve bpm=108, got ${toPractice.url}`,
    );

    const p2 = host.loadPage('pages/practice/practice.js');
    p2.onLoad({ songId: qp.get('songId'), role: qp.get('role'), bpm: qp.get('bpm') });
    assert.equal(p2.role, 'A');
    assert.equal(p2.data.bpm, 108);
  } finally {
    host.cleanup();
  }
});

test('T1-F09-03: scoreview and practice consume identical PerformancePlan pitches & duration', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const scoredata = freshRequire('utils/scoredata.js');
    const scoreViewData = scoredata.buildScoreData('demo-satb-warmup', { speed: 1 });

    for (const role of ['S', 'A', 'T', 'B']) {
      const p = host.loadPage('pages/practice/practice.js');
      p.onLoad({ songId: 'demo-satb-warmup', role });
      const svRole = scoreViewData.roles.find((r) => r.role === role);
      assert.ok(svRole, `Missing role ${role} in scoredata`);
      assert.ok(Math.abs(scoreViewData.durationSeconds - p.plan.durationSeconds) < 1e-9);
      assert.equal(svRole.notes.length, p.plan.notes.length);
      for (let i = 0; i < p.plan.notes.length; i++) {
        assert.equal(svRole.notes[i].pitch, p.plan.notes[i].pitch);
        assert.ok(Math.abs(svRole.notes[i].startSeconds - p.plan.notes[i].startSeconds) < 1e-9);
        assert.ok(Math.abs(svRole.notes[i].endSeconds - p.plan.notes[i].endSeconds) < 1e-9);
      }
    }
  } finally {
    host.cleanup();
  }
});

test('T1-F09-04: Practice cue pitch, piano accompaniment, metronome, and cursor share same source', async () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadDemoMusicXml(), { title: 'Demo Sync' });
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: model.id, role: 'S' });
    page.toggleMetronome();
    page.togglePiano();
    assert.equal(page.data.metronomeOn, true);
    assert.equal(page.data.pianoOn, true);

    page.handleCue();
    assert.ok(host.audio.tones.length >= 1);
    const expectedCueHz = midiToHz(page.plan.firstPitch);
    assert.ok(Math.abs(host.audio.tones[0].frequency - expectedCueHz) < 0.1);

    await page.handleStart();
    try {
      // Advance into lookahead right before beat 1, then into beat 1
      host.advanceAudioClock((page.planStartClock - host.audio.currentTime) - 0.05);
      page.feedAudio();
      host.advanceAudioClock(0.15);
      page.feedAudio();
      page.tick();
      assert.equal(page.data.phase, 'practicing');
      assert.equal(page.data.currentNoteKey, page.plan.notes[0].key);

      // Advance to the end to collect all ClickFeed clicks and piano buffer schedules
      const endStep = page.plan.durationSeconds;
      for (let s = 0.2; s <= endStep + 0.2; s += 0.15) {
        host.audio.currentTime = page.planStartClock + s;
        page.feedAudio();
        if (s < endStep - 0.05) page.tick();
      }

      const planBuffers = host.audio.buffers.filter((b) => b.at >= page.planStartClock - 1e-6);
      assert.ok(planBuffers.length >= page.plan.notes.length, 'Every plan note must be scheduled on piano');
      const scheduledNoteAts = planBuffers.slice(0, page.plan.notes.length).map((b) => b.at - page.planStartClock);
      for (let i = 0; i < page.plan.notes.length; i++) {
        assert.ok(Math.abs(scheduledNoteAts[i] - page.plan.notes[i].startSeconds) < 1e-6);
      }
      const countInLen = page.countIn.count;
      const metronomeClicks = host.audio.clicks.slice(countInLen);
      assert.equal(metronomeClicks.length, page.plan.clicks.length);
      for (let i = 0; i < page.plan.clicks.length; i++) {
        assert.ok(Math.abs((metronomeClicks[i].at - page.planStartClock) - page.plan.clicks[i].seconds) < 1e-6);
        assert.equal(metronomeClicks[i].accent, page.plan.clicks[i].down);
      }
    } finally {
      page.unload();
    }
  } finally {
    host.cleanup();
  }
});

test('T1-F09-05: Confirmed .dolcechoir ZIP imports directly into select -> practice & scoreview', async () => {
  const host = createWxHost({ throwOnNetwork: true });
  try {
    host.bootApp();
    const xml = loadSatbMusicXml();
    const { sha256Text } = freshRequire('utils/sha256.js');
    const { loadScoreDoc } = freshRequire('vendor/score.js');
    const { packChoirProject, enumerateLanes } = freshRequire('vendor/performance.js');

    const doc = loadScoreDoc(xml);
    const lanes = enumerateLanes(doc);
    const bindings = ['S', 'A', 'T', 'B'].map((role, i) => ({
      ...lanes[i],
      role,
      name: role,
      confirmed: true,
    }));
    const zipBytes = packChoirProject({
      version: 1,
      sourceXml: xml,
      mapping: { version: 1, revision: sha256Text(xml), bindings },
      layout: { staffMm: 7, jianpuPt: 12, layerGapMm: 2, groupGapMm: 4 },
    });

    const zipPath = `${host.stub.env.USER_DATA_PATH}/chorus.dolcechoir`;
    host.stub.getFileSystemManager().writeFileSync(zipPath, zipBytes.buffer, 'binary');
    host.setChooseFiles([{ name: 'chorus.dolcechoir', path: zipPath, size: zipBytes.byteLength }]);

    const impPage = host.loadPage('pages/import/import.js');
    impPage.onLoad();
    impPage.handleChoose();

    // Wait for async unpackChoirProject promise resolution
    await new Promise((r) => setTimeout(r, 30));

    const nav = host.lastNav();
    assert.ok(nav && nav.url.startsWith('/pages/select/select?songId='), `Expected direct select redirect, got ${nav && nav.url}`);
    const songId = host.queryOf(nav.url).get('songId');

    const selectPage = host.loadPage('pages/select/select.js');
    selectPage.onLoad({ songId });
    selectPage.show();
    const entry = selectPage.data.importedSongs.find((s) => s.id === songId);
    assert.ok(entry && entry.pending === false, 'Confirmed .dolcechoir must not be pending');

    const sv = host.loadPage('pages/scoreview/scoreview.js');
    sv.onLoad({ songId, role: 'S' });
    assert.equal(sv.data.fallback, false);

    const pr = host.loadPage('pages/practice/practice.js');
    pr.onLoad({ songId, role: 'S' });
    assert.equal(pr.data.phase, 'ready');
    assert.equal(pr.plan.notes[0].pitch, 72);
  } finally {
    host.cleanup();
  }
});

test('T2-F09-01: Practice entered with rest-only role shows emptyRole notice without crash', () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeRestOnlyRoleXml('T'), { title: 'Tenor Solo' });
    const page = host.loadPage('pages/practice/practice.js');
    assert.doesNotThrow(() => page.onLoad({ songId: model.id, role: 'S' }));
    assert.ok(page.data.branding);
    assert.equal(page.data.scoreRows.length, 0);
    assert.ok(page.data.notice.includes(branding.practice.emptyRole));
  } finally {
    host.cleanup();
  }
});

test('T2-F09-02: Practice entered with unconfirmed songId redirects to mapping', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { songFromMusicXml } = freshRequire('utils/songmodel.js');
    const { putSong } = freshRequire('utils/songstore.js');
    const model = songFromMusicXml(loadSatbMusicXml(), { source: 'musicxml' });
    putSong(model);

    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: model.id, role: 'S' });
    assert.ok(page.data.branding);
    const nav = host.lastNav();
    assert.ok(nav && nav.type === 'redirect' && nav.url.startsWith('/pages/mapping/mapping?id='));
  } finally {
    host.cleanup();
  }
});

test('T2-F09-03: scoreview excludes rest-only roles from practiceParts picker', () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeRestOnlyRoleXml('T'), { title: 'Tenor Only' });
    const page = host.loadPage('pages/scoreview/scoreview.js');
    page.onLoad({ songId: model.id });
    assert.deepEqual(page.data.practiceParts.map((p) => p.role), ['T']);
  } finally {
    host.cleanup();
  }
});

test('T2-F09-04: Invalid/unknown role query param in scoreview or practice handled safely', () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    const pr = host.loadPage('pages/practice/practice.js');
    assert.doesNotThrow(() => pr.onLoad({ songId: 'demo-satb-warmup', role: 'X' }));
    assert.equal(pr.data.phase, 'unsupported');
    assert.ok(/声部|invalid/i.test(pr.data.notice));

    const sv = host.loadPage('pages/scoreview/scoreview.js');
    assert.doesNotThrow(() => sv.onLoad({ songId: 'demo-satb-warmup', role: 'X' }));
    assert.ok(sv.data.practicePartIndex >= 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F09-05: Changing BPM in scoreview or returning from practice keeps BPM within [40, 208]', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const pHigh = host.loadPage('pages/practice/practice.js');
    pHigh.onLoad({ songId: 'demo-satb-warmup', role: 'S', bpm: '999' });
    assert.equal(pHigh.data.bpm, 208);

    const pLow = host.loadPage('pages/practice/practice.js');
    pLow.onLoad({ songId: 'demo-satb-warmup', role: 'S', bpm: '10' });
    assert.equal(pLow.data.bpm, 40);

    const pRound = host.loadPage('pages/practice/practice.js');
    pRound.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    pRound.handleBpmInput({ detail: { value: '140' } });
    pRound.handleScore();

    const sv = host.loadPage('pages/scoreview/scoreview.js');
    const q = host.queryOf();
    sv.onLoad({ songId: q.get('songId'), role: q.get('role'), bpm: q.get('bpm') });
    sv.handlePractice();

    const back = host.lastNav();
    assert.equal(
      host.queryOf(back.url).get('bpm'),
      '140',
      `[FAIL_UNTIL_M4] Round-trip bpm=140 must be preserved back to practice, got ${back.url}`,
    );
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// F10: Tempo-change BPM scaling & alignment (Tier 1 & Tier 2)
// ============================================================================

test('T1-F10-01: Piecewise TempoClock integrates mid-song tempo changes accurately', () => {
  const { TempoClock } = loadCoreModel();
  const { buildImportedPlan } = freshRequire('utils/songplan.js');
  const host = createWxHost();
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadDemoMusicXml(), { title: 'Demo 90->72' });
    const plan = buildImportedPlan(model, 'S', 1);
    const clock = new TempoClock(plan.tempos, 1);
    assert.ok(Math.abs(clock.secondsAt(8) - 8 * 60 / 90) < 1e-9);
    assert.ok(Math.abs(clock.secondsAt(16) - (8 * 60 / 90 + 8 * 60 / 72)) < 1e-9);
    assert.ok(Math.abs(plan.durationSeconds - 12.0) < 1e-9);
  } finally {
    host.cleanup();
  }
});

test('T1-F10-02: BPM change on mid-song tempo score scales all clicks, notes, and cursor timestamps', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { TempoClock } = loadCoreModel();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    assert.ok(Math.abs(page.plan.durationSeconds - 12.0) < 1e-9);

    // Slowdown: 90 -> 45 (speed = 0.5) => duration doubles to 24.0s
    page.handleBpmInput({ detail: { value: '45' } });
    assert.equal(page.data.bpm, 45);
    assert.ok(Math.abs(page.plan.durationSeconds - 24.0) < 1e-9);
    assert.ok(Math.abs(page.plan.measures[2].startSeconds - 10.6666666667) < 1e-6);
    assert.ok(Math.abs(page.plan.notes[8].startSeconds - 10.6666666667) < 1e-6);
    const clock45 = new TempoClock(page.plan.tempos, 1);
    for (let i = 0; i < page.plan.clicks.length; i++) {
      assert.ok(Math.abs(page.plan.clicks[i].seconds - clock45.secondsAt(i)) < 1e-9);
    }

    // Speedup: 90 -> 135 (speed = 1.5) => duration = 8.0s
    page.handleBpmInput({ detail: { value: '135' } });
    assert.equal(page.data.bpm, 135);
    assert.ok(Math.abs(page.plan.durationSeconds - 8.0) < 1e-9);
    const clock135 = new TempoClock(page.plan.tempos, 1);
    for (let i = 0; i < page.plan.clicks.length; i++) {
      assert.ok(Math.abs(page.plan.clicks[i].seconds - clock135.secondsAt(i)) < 1e-9);
    }
    for (const n of page.plan.notes) {
      assert.ok(Math.abs(n.startSeconds - clock135.secondsAt(n.startBeat)) < 1e-9);
    }
  } finally {
    host.cleanup();
  }
});

test('T1-F10-03: Dotted-quarter metronome & mid-song-only tempo handled per contract', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const xml = makeMultiTempoXml({
      title: 'Dotted Mid-Song Tempo',
      measures: 4,
      tempos: [{ measure: 1, beat: 0, bpm: 80, dottedQuarter: true }],
    });
    const model = storeConfirmedSatbSong(xml, { title: 'Dotted Mid-Song Tempo' });
    const { buildImportedPlan } = freshRequire('utils/songplan.js');

    const p1 = buildImportedPlan(model, 'S', 1);
    assert.equal(p1.assumedInitialTempo, true);
    assert.equal(p1.bpmDefault, 90);
    // m1 (4 beats) at 90 BPM = 8/3s; remaining beats (12 beats) at 80*1.5 = 120 QPM = 6.0s
    const remBeats = p1.durationBeats - 4;
    assert.ok(Math.abs(p1.measures[1].startSeconds - (4 * 60 / 90)) < 1e-9);
    assert.ok(Math.abs(p1.durationSeconds - (4 * 60 / 90 + remBeats * 60 / 120)) < 1e-9);

    // Scaling from 90 to 45 (0.5x) doubles m1 and m2..m3 durations proportionally
    const pHalf = buildImportedPlan(model, 'S', 0.5);
    assert.ok(Math.abs(pHalf.durationSeconds - p1.durationSeconds * 2) < 1e-9);
  } finally {
    host.cleanup();
  }
});

test('T1-F10-04: Compound meter (6/8) count-in uses dotted-quarter beats aligned to effective BPM', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { countInInfo } = freshRequire('utils/metronome.js');
    const info = countInInfo({
      beatsPerMeasure: 6,
      beatType: 8,
      tempos: [{ t: 0, bpm: 120 }],
    }, 0);
    assert.equal(info.compound, true);
    assert.equal(info.count, 2);
    assert.ok(Math.abs(info.step - 0.75) < 1e-9);

    const model = storeConfirmedSatbSong(makeCompound68Xml(120), { title: 'Compound 6/8' });
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: model.id, role: 'S' });
    assert.deepEqual(page.data.countinBeats, [1, 2]);
  } finally {
    host.cleanup();
  }
});

test('T1-F10-05: Piano schedule & cursor (tick) stay synchronized across mid-song tempo boundary', async () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    page.toggleMetronome();
    page.togglePiano();
    await page.handleStart();

    try {
      const m3Start = page.plan.measures[2].startSeconds; // 8 * 60 / 90 = 5.333333...s
      // Step across m1 -> m2 -> m3 tempo boundary
      const samplePoints = [0.05, 2.7, m3Start - 0.05, m3Start + 0.05, m3Start + 2.0];
      for (const sec of samplePoints) {
        host.audio.currentTime = page.planStartClock + sec;
        page.feedAudio();
        page.tick();
        if (sec < m3Start) {
          assert.equal(page.data.currentBpm, 90);
        } else {
          assert.equal(page.data.currentBpm, 72);
          assert.ok(page.data.currentMeasure >= 3);
        }
      }
      // Verify m3 first note key & scheduled buffer timestamp align with m3 downbeat click
      host.audio.currentTime = page.planStartClock + m3Start + 0.01;
      page.tick();
      assert.equal(page.data.currentNoteKey, page.plan.notes[8].key);
      const m3Buffer = host.audio.buffers.find((b) => Math.abs((b.at - page.planStartClock) - m3Start) < 1e-6);
      assert.ok(m3Buffer, 'Piano buffer must schedule at exact m3 tempo boundary');
      const m3Click = host.audio.clicks.slice(page.countIn.count).find(
        (c) => Math.abs((c.at - page.planStartClock) - m3Start) < 1e-6,
      );
      assert.ok(m3Click && m3Click.accent, 'Downbeat click must align with m3 tempo boundary');
    } finally {
      page.unload();
    }
  } finally {
    host.cleanup();
  }
});

test('T2-F10-01: BPM input boundary clamping ([40, 208], NaN, negative, float)', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { clampBpm, clampPracticeBpm } = freshRequire('utils/metronome.js');
    assert.equal(clampBpm(-20), 40);
    assert.equal(clampPracticeBpm(90, -20), 40);

    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });

    page.handleBpmInput({ detail: { value: '10' } });
    assert.equal(page.data.bpm, 40);
    page.handleBpmInput({ detail: { value: '40' } });
    assert.equal(page.data.bpm, 40);
    page.handleBpmInput({ detail: { value: '208' } });
    assert.equal(page.data.bpm, 208);
    page.handleBpmInput({ detail: { value: '500' } });
    assert.equal(page.data.bpm, 208);
    page.handleBpmInput({ detail: { value: '100.6' } });
    assert.equal(page.data.bpm, 101);
    for (const invalid of ['', '-20', '0', 'abc']) {
      page.handleBpmInput({ detail: { value: invalid } });
      assert.equal(page.data.bpm, 101);
    }
  } finally {
    host.cleanup();
  }
});

test('T2-F10-02: Speed multiplier clamping ([0.25, 3]) when bpmDefault is extreme', () => {
  const { speedForBpm } = freshRequire('utils/metronome.js');
  const { compilePerformance, loadScoreDoc, projectChoir } = loadCoreModel();

  assert.equal(speedForBpm(200, 40), 0.25);
  assert.equal(speedForBpm(40, 208), 3);

  const xml = loadSatbMusicXml();
  const doc = loadScoreDoc(xml);
  const bindings = ['S', 'A', 'T', 'B'].map((r) => ({ role: r, partId: r, staff: 1, voice: 1, confirmed: true }));
  const proj = projectChoir(doc, { version: 1, revision: 'r', bindings }, 'r');
  assert.throws(() => compilePerformance(proj.doc, 'r', { role: 'S', speed: 0.2 }));
  assert.throws(() => compilePerformance(proj.doc, 'r', { role: 'S', speed: 3.5 }));
});

test('T2-F10-03: Conflicting same-position numeric tempi across parts throws', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { songFromMusicXml } = freshRequire('utils/songmodel.js');
    const conflictXml = makeConflictingTempoXml();
    assert.throws(() => songFromMusicXml(conflictXml), /Conflicting tempo/i);
  } finally {
    host.cleanup();
  }
});

test('T2-F10-04: Settings locked (settingsLocked: true) freezes BPM, metronome, piano, feedback', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    const bpmBefore = page.data.bpm;
    const metroBefore = page.data.metronomeOn;
    const pianoBefore = page.data.pianoOn;
    const demoBefore = page.data.demoMode;

    await page.handleStart();
    try {
      assert.equal(page.data.settingsLocked, true);
      page.handleBpmStep({ currentTarget: { dataset: { delta: 10 } } });
      page.handleBpmInput({ detail: { value: '150' } });
      page.toggleMetronome();
      page.togglePiano();
      page.toggleFeedback({ detail: { value: false } });

      assert.equal(page.data.bpm, bpmBefore);
      assert.equal(page.data.metronomeOn, metroBefore);
      assert.equal(page.data.pianoOn, pianoBefore);
      assert.equal(page.data.demoMode, demoBefore);
    } finally {
      page.handleStop();
    }
    assert.equal(page.data.settingsLocked, false);
  } finally {
    host.cleanup();
  }
});

test('T2-F10-05: Stale model.meta.bpmDefault healed from authoritative ScoreDoc on load', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const xml = makeMultiTempoXml({ tempos: [{ measure: 0, beat: 0, bpm: 60 }] });
    const { songFromMusicXml, confirmMapping } = freshRequire('utils/songmodel.js');
    const { putSong, getSong } = freshRequire('utils/songstore.js');
    const m0 = songFromMusicXml(xml, { title: 'Tempo 60' });
    const stale = confirmMapping(
      { ...m0, meta: { ...m0.meta, bpmDefault: 90, bpmAssumed: true } },
      m0.lanes.slice(0, 4).map((l, i) => ({ ...l, role: ['S', 'A', 'T', 'B'][i], name: l.partId, confirmed: true })),
    );
    putSong(stale);

    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: stale.id, role: 'S' });
    assert.equal(page.data.bpm, 60);
    assert.equal(page.data.bpmAssumed, false);
    const healed = getSong(stale.id);
    assert.equal(healed.meta.bpmDefault, 60);
    assert.equal(healed.meta.bpmAssumed, false);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// F11: Pure offline privacy enforcement (Tier 1 & Tier 2)
// ============================================================================

test('T1-F11-01: Zero network / CloudBase calls during import, OMR, mapping, scoreview, practice, result', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    const app = host.bootApp();
    const xml = loadSatbMusicXml();
    const xmlPath = `${host.stub.env.USER_DATA_PATH}/satb.musicxml`;
    host.stub.getFileSystemManager().writeFileSync(xmlPath, xml, 'utf8');
    host.setChooseFiles([{ name: 'satb.musicxml', path: xmlPath, size: xml.length }]);

    const imp = host.loadPage('pages/import/import.js');
    imp.onLoad();
    imp.handleChoose();
    const songId = host.queryOf().get('id');

    const mapPage = host.loadPage('pages/mapping/mapping.js');
    mapPage.onLoad({ id: songId });
    mapPage.handleConfirm();

    const sv = host.loadPage('pages/scoreview/scoreview.js');
    sv.onLoad({ songId, role: 'S' });
    sv.handlePractice();

    const pr = host.loadPage('pages/practice/practice.js');
    pr.onLoad({ songId, role: 'S' });
    pr.handleCue();
    await pr.handleStart();
    try {
      host.advanceAudioClock(1.2);
      pr.tick();
      host.recorder.emitFrame(makeSinePcm16(523.25, 0.25), false);
    } finally {
      pr.handleStop();
    }

    const resPage = host.loadPage('pages/result/result.js');
    resPage.onLoad();
    assert.equal(app.globalData.lastPractice, null);
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T1-F11-02: Recorder lazy-created only after user clicks Start practice with feedback enabled', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    assert.equal(page.recorder, null);
    assert.equal(host.recorder.startOptions.length, 0);

    await page.handleStart();
    try {
      assert.ok(page.recorder !== null);
      assert.deepEqual(host.recorder.lastStartOptions, {
        format: 'PCM',
        sampleRate: 16000,
        numberOfChannels: 1,
        frameSize: 2,
        duration: 600000,
      });
    } finally {
      page.unload();
    }
  } finally {
    host.cleanup();
  }
});

test('T1-F11-03: Toggling pitch feedback off runs follow-along without mic permission or scoring', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    let authorizeCalls = 0;
    host.stub.authorize = (o) => {
      authorizeCalls += 1;
      if (o && o.success) o.success();
    };
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    page.toggleFeedback({ detail: { value: false } });
    assert.equal(page.data.demoMode, true);

    await page.handleStart();
    try {
      assert.equal(authorizeCalls, 0);
      assert.equal(host.recorder.startOptions.length, 0);
      assert.equal(page.comparison, null);
    } finally {
      page.handleStop();
    }
    assert.equal(host.nav.some((n) => n.url.includes('/pages/result/result')), false);
  } finally {
    host.cleanup();
  }
});

test('T1-F11-04: Practice result is session-only and cleared on read/unload', async () => {
  const host = createWxHost();
  try {
    const app = host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    await page.handleStart();

    // Advance into practicing phase and feed voiced C5 frames so comparison produces a valid result
    host.audio.currentTime = page.planStartClock + 0.1;
    page.tick();
    for (let i = 0; i < 6; i++) {
      host.recorder.emitFrame(makeSinePcm16(midiToHz(72), 0.1), false);
    }
    page.handleStop();

    assert.ok(app.globalData.lastPractice !== null, 'Result must populate session lastPractice');
    const resPage = host.loadPage('pages/result/result.js');
    resPage.onLoad();
    assert.equal(resPage.data.hasResult, true);
    assert.equal(app.globalData.lastPractice, null, 'lastPractice must clear immediately on result.onLoad');

    // Unload on practice also clears comparison and lastPractice
    const page2 = host.loadPage('pages/practice/practice.js');
    page2.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    await page2.handleStart();
    assert.ok(page2.comparison !== null);
    page2.unload();
    assert.equal(page2.comparison, null);
    assert.equal(app.globalData.lastPractice, null);
  } finally {
    host.cleanup();
  }
});

test('T1-F11-05: Audio & recorder clean up on onHide and onUnload (no background recording leak)', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    await page.handleStart();
    page.hide();
    assert.ok(host.recorder.stopped >= 1);
    assert.equal(host.audio.closed, true);
    assert.equal(page.data.phase, 'ready');
    assert.equal(page.data.settingsLocked, false);

    page.onShow();
    await page.handleStart();
    const stopsBefore = host.recorder.stopped;
    page.unload();
    assert.ok(host.recorder.stopped > stopsBefore);
    assert.equal(page.comparison, null);
  } finally {
    host.cleanup();
  }
});

test('T2-F11-01: Missing wx.getRecorderManager degrades to follow-along demo mode', async () => {
  const host = createWxHost({ hasRecorder: false });
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    assert.equal(page.data.micSupported, false);
    assert.equal(page.data.demoMode, true);
    assert.ok(page.data.notice.length > 0);
    await page.handleStart();
    try {
      assert.equal(page.recorder, null);
      assert.equal(page.comparison, null);
      assert.equal(page.data.phase, 'leadin');
    } finally {
      page.handleStop();
    }
  } finally {
    host.cleanup();
  }
});

test('T2-F11-02: Mic permission denied (wx.authorize fails) enters denied phase', async () => {
  const host = createWxHost({ hasAuthorize: 'deny' });
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    await page.handleStart();
    assert.equal(page.data.phase, 'denied');
    assert.equal(page.data.phaseText, branding.practice.micDenied);
    assert.equal(host.recorder.startOptions.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F11-03: Missing wx.createWebAudioContext degrades cleanly without crash', async () => {
  const host = createWxHost({ hasWebAudio: false });
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    assert.doesNotThrow(() => page.onLoad({ songId: 'demo-satb-warmup', role: 'S' }));
    assert.equal(page.data.audioAvailable, false);
    assert.ok(page.data.notice.includes(branding.practice.audioUnsupported));
    assert.doesNotThrow(() => page.handleCue());
    await page.handleStart();
    try {
      assert.equal(page.data.phase, 'leadin');
    } finally {
      page.handleStop();
    }
  } finally {
    host.cleanup();
  }
});

test('T2-F11-04: Missing piano sample decoding (base64ToArrayBuffer absent) cannot enable pianoOn', async () => {
  const host = createWxHost({ hasBase64: false });
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    page.togglePiano();
    assert.equal(page.data.pianoOn, false);
    assert.ok(page.data.notice.includes(branding.practice.pianoUnsupported));

    await page.handlePreview();
    assert.ok(page.data.notice.includes(branding.practice.previewFallback));
    assert.ok(host.audio.tones.length > 0);
    page.stopPreview();
    assert.equal(page.previewFeed, null);
  } finally {
    host.cleanup();
  }
});

test('T2-F11-05: System audio interruption (onInterruptionBegin) stops recorder & resets state', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    await page.handleStart();
    assert.equal(page.data.settingsLocked, true);

    host.recorder.emitInterruptionBegin();
    assert.ok(host.recorder.stopped >= 1);
    assert.equal(page.data.phase, 'ready');
    assert.equal(page.data.settingsLocked, false);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// Tier 3 Cross-Feature Combinations (T3-04, T3-05, T3-07, T3-08, T3-11)
// ============================================================================

test('T3-04: ScoreDoc -> R3 (scoreview) -> R4 (practice) -> BPM change -> return to R3', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadDemoMusicXml(), { title: 'RoundTrip Score' });
    const scoredata = freshRequire('utils/scoredata.js');

    const sv1 = host.loadPage('pages/scoreview/scoreview.js');
    sv1.onLoad({ songId: model.id, role: 'A' });
    sv1.handlePractice();
    const q1 = host.queryOf();
    assert.equal(q1.get('songId'), model.id);
    assert.equal(q1.get('role'), 'A');

    const pr1 = host.loadPage('pages/practice/practice.js');
    pr1.onLoad({ songId: q1.get('songId'), role: q1.get('role'), bpm: q1.get('bpm') || '' });
    pr1.handleBpmInput({ detail: { value: '120' } });
    assert.equal(pr1.data.bpm, 120);
    pr1.handleScore();

    const q2 = host.queryOf();
    assert.equal(q2.get('songId'), model.id);
    assert.equal(q2.get('role'), 'A');
    assert.equal(q2.get('bpm'), '120');

    const sv2 = host.loadPage('pages/scoreview/scoreview.js');
    sv2.onLoad({ songId: q2.get('songId'), role: q2.get('role'), bpm: q2.get('bpm') });
    sv2.handlePractice();

    const q3 = host.queryOf();
    assert.equal(q3.get('songId'), model.id);
    assert.equal(q3.get('role'), 'A');
    assert.equal(
      q3.get('bpm'),
      '120',
      `[FAIL_UNTIL_M4] scoreview -> practice must preserve bpm=120 from practice -> scoreview -> practice`,
    );

    const speed = 120 / pr1.bpmDefault;
    const svData = scoredata.buildScoreData(model.id, { speed });
    assert.ok(Math.abs(svData.durationSeconds - pr1.plan.durationSeconds) < 1e-9);
  } finally {
    host.cleanup();
  }
});

test('T3-05: Re-mapping roles (S <-> A) at same revision updates both R3 (scoreview) and R4 (practice) + TempoClock', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadSatbMusicXml(), { title: 'Swap S/A' });

    const sv1 = host.loadPage('pages/scoreview/scoreview.js');
    sv1.onLoad({ songId: model.id, role: 'S' });
    const pr1 = host.loadPage('pages/practice/practice.js');
    pr1.onLoad({ songId: model.id, role: 'S' });
    assert.equal(sv1.scoreData.roles.find((r) => r.role === 'S').notes[0].pitch, 72);
    assert.equal(pr1.plan.notes[0].pitch, 72);

    // Swap S <-> A in mapping page (same revision!)
    const mapPage = host.loadPage('pages/mapping/mapping.js');
    mapPage.onLoad({ id: model.id });
    host.setActionSheetTap(1); // A lane
    mapPage.handleRowTap({ currentTarget: { dataset: { role: 'S' } } });
    host.setActionSheetTap(0); // S lane
    mapPage.handleRowTap({ currentTarget: { dataset: { role: 'A' } } });
    mapPage.handleConfirm();

    const sv2 = host.loadPage('pages/scoreview/scoreview.js');
    sv2.onLoad({ songId: model.id, role: 'S' });
    const pr2 = host.loadPage('pages/practice/practice.js');
    pr2.onLoad({ songId: model.id, role: 'S' });
    assert.equal(sv2.scoreData.roles.find((r) => r.role === 'S').notes[0].pitch, 69);
    assert.equal(sv2.scoreData.roles.find((r) => r.role === 'A').notes[0].pitch, 72);
    assert.equal(pr2.plan.notes[0].pitch, 69);
  } finally {
    host.cleanup();
  }
});

test('T3-07: End-to-end offline privacy across all stages (import -> OMR -> mapping -> scoreview -> PDF export -> practice -> result)', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const xml = loadSatbMusicXml();
    const xmlPath = `${host.stub.env.USER_DATA_PATH}/privacy.musicxml`;
    host.stub.getFileSystemManager().writeFileSync(xmlPath, xml, 'utf8');
    host.setChooseFiles([{ name: 'privacy.musicxml', path: xmlPath, size: xml.length }]);

    const imp = host.loadPage('pages/import/import.js');
    imp.onLoad();
    imp.handleChoose();
    const songId = host.queryOf().get('id');

    const mapPage = host.loadPage('pages/mapping/mapping.js');
    mapPage.onLoad({ id: songId });
    mapPage.handleConfirm();

    const sv = host.loadPage('pages/scoreview/scoreview.js');
    sv.onLoad({ songId, role: 'S' });
    assert.equal(typeof sv.handleExportPdf, 'function', '[FAIL_UNTIL_M3] scoreview.handleExportPdf required for full offline privacy chain');
    await sv.handleExportPdf();

    sv.handlePractice();
    const pr = host.loadPage('pages/practice/practice.js');
    pr.onLoad({ songId, role: 'S' });
    await pr.handleStart();
    try {
      host.audio.currentTime = pr.planStartClock + 0.1;
      pr.tick();
      host.recorder.emitFrame(makeSinePcm16(midiToHz(72), 0.15), false);
    } finally {
      pr.handleStop();
    }

    const res = host.loadPage('pages/result/result.js');
    res.onLoad();
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T3-08: zh/en i18n consistency across all 10 pages + runtime language switch', async () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(MP, 'app.json'), 'utf8'));
  const requiredPages = ['home', 'select', 'importPage', 'omrPage', 'mapping', 'scorePage', 'practice', 'result', 'about'];

  for (const lang of ['zh_CN', 'en']) {
    const host = createWxHost({ language: lang, windowWidth: 360, windowHeight: 640 });
    try {
      const app = host.bootApp();
      if (lang === 'en') {
        assert.ok(
          app.globalData.branding && app.globalData.branding.en,
          '[FAIL_UNTIL_M5] branding.en missing',
        );
        for (const section of requiredPages) {
          assert.ok(
            app.globalData.branding.en[section] && Object.keys(app.globalData.branding.en[section]).length > 0,
            `[FAIL_UNTIL_M5] branding.en.${section} missing for complete en i18n parity`,
          );
        }
      }
      for (const pagePath of appJson.pages) {
        const page = host.loadPage(pagePath);
        assert.doesNotThrow(() => page.onLoad({}), `${pagePath} threw on ${lang} empty onLoad`);
      }
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      host.cleanup();
    }
  }
});

test('T3-11: Mid-song tempo change + BPM scaling + missing-mic demo mode', async () => {
  const host = createWxHost({ hasRecorder: false, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const page = host.loadPage('pages/practice/practice.js');
    page.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    assert.equal(page.data.demoMode, true);

    // Scale 90 -> 60 BPM (speed = 2/3): m1-m2 (8 beats) takes 8 * 60 / 60 = 8.0s
    page.handleBpmInput({ detail: { value: '60' } });
    assert.equal(page.data.bpm, 60);
    assert.ok(Math.abs(page.plan.measures[2].startSeconds - 8.0) < 1e-9);

    await page.handleStart();
    try {
      host.audio.currentTime = page.planStartClock + 7.95;
      page.tick();
      assert.equal(page.data.currentBpm, 60);

      host.audio.currentTime = page.planStartClock + 8.05;
      page.tick();
      assert.equal(page.data.currentBpm, 48); // 72 * (60/90) = 48
      assert.equal(page.data.currentMeasure, 3);
    } finally {
      page.handleStop();
    }
    assert.equal(page.data.phase, 'ready');
    assert.equal(host.nav.some((n) => n.url.includes('/pages/result/result')), false);
  } finally {
    host.cleanup();
  }
});
