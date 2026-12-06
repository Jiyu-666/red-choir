'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { makeMultiTempoXml } = require('./e2e/helpers/fixtures.cjs');
const { songFromMusicXml, confirmMapping } = require('../../miniprogram/utils/songmodel.js');
const { putSong } = require('../../miniprogram/utils/songstore.js');
const { BOOKMARK_STORAGE_KEY, BOOKMARK_STALE_WARNING } = require('../../miniprogram/subpackages/score/utils/bookmarks.js');

const route = 'subpackages/score/workbench/workbench.js';
const roles = ['S', 'A', 'T', 'B'];
const touch = (...points) => ({ touches: points.map(([x, y]) => ({ x, y })) });

function saveScore(xml, songId) {
  const draft = songFromMusicXml(xml);
  const model = confirmMapping(draft, roles.map((role) => ({
    ...draft.lanes.find((lane) => lane.partId === role), role, name: role, confirmed: true,
  })));
  return putSong(songId ? { ...model, id: songId } : model);
}

test('workbench keeps repeated-bar loop, playback, zoom, and bookmarks across rotation', async (t) => {
  const host = createWxHost({ pixelRatio: 3, throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();
  const originalQuery = host.stub.createSelectorQuery;
  let width = 360;
  host.stub.createSelectorQuery = () => {
    const query = originalQuery();
    const exec = query.exec;
    query.exec = (callback) => exec((items) => callback(items.map((item) => ({ ...item, width, left: 0, top: 48 }))));
    return query;
  };
  let memoryListener;
  host.stub.onMemoryWarning = (listener) => { memoryListener = listener; };
  host.stub.offMemoryWarning = (listener) => {
    assert.equal(listener, memoryListener);
    memoryListener = null;
  };
  const songId = saveScore(makeMultiTempoXml({ repeats: { forwardMeasure: 0, backwardMeasure: 1 } }));
  const page = host.loadPage(route, { query: { songId, mode: 'practice', role: 'A', bpm: '95', mixMode: 'full',
    fromOccurrence: '2', toOccurrence: '4', autoLoop: 'true' } });
  try {
    page.ready();
    assert.equal(page.plan.measures[0].measure, page.plan.measures[2].measure);
    assert.equal(page.data.startMeasureIndex, 2);
    assert.deepEqual([page.data.loopStartIndex, page.data.loopEndIndex, page.data.loopEnabled], [2, 4, true]);
    page.handleAddBookmark();
    const [bookmark] = host.storage.get(BOOKMARK_STORAGE_KEY);
    assert.equal(bookmark.occurrenceIndex, 2);

    await page.handlePreview();
    assert.equal(page.data.previewing, true);
    const feed = page.previewFeed;
    assert.ok(feed);
    const plan = page.plan;
    page.handleScoreTouchStart(touch([100, 160], [200, 160]));
    page.handleScoreTouchMove(touch([75, 160], [225, 160]));
    page.handleScoreTouchCancel();
    assert.equal(page.data.zoomScale, 1.5);
    assert.equal(page._scorePan.active, false);

    const oldCanvas = page.scoreCanvas;
    assert.equal(oldCanvas.width, 720);
    width = 720;
    page.onResize({ size: { windowWidth: width, windowHeight: 360 } });
    assert.equal(page.scoreCanvas.width, 1440);
    assert.equal(page.scoreCanvas.height, page.data.viewportHeight * 2);
    assert.ok(page.data.viewportHeight >= 360 * 0.7);
    assert.equal(page.canvasRect.top, 48);
    assert.equal(page.plan, plan);
    assert.equal(page.previewFeed, feed);
    assert.equal(page.data.previewing, true);
    assert.deepEqual([page.data.zoomScale, page.data.bpm, page.data.mixMode], [1.5, 95, 'full']);
    assert.deepEqual([page.data.loopStartIndex, page.data.loopEndIndex, page.data.loopEnabled], [2, 4, true]);
    assert.equal(page.data.bookmarks[0].id, bookmark.id);

    page.stopPreview();
    page.setStartMeasure(0);
    page.handleJumpBookmark(bookmark.id);
    assert.equal(page.data.startMeasureIndex, 2);
    assert.equal(page.data.activeMeasureId, 'm-2');

    page.setData({ pageCount: 12 });
    memoryListener({ level: 10 });
    assert.equal(page.data.pageMode, 'paged');
    assert.equal(page.scoreCanvas.width, 1080);
    memoryListener({ level: 10 });
    assert.equal(page.scoreCanvas.width, 720);
    memoryListener({ level: 10 });
    assert.equal(page.data.canvasFallback, false);
    const canvas = page.scoreCanvas;
    memoryListener({ level: 10 });
    assert.equal(page.data.canvasFallback, true);
    assert.ok(page.data.scoreRows.length);
    assert.deepEqual([canvas.width, canvas.height], [0, 0]);
    assert.deepEqual(host.networkCalls, []);
  } finally {
    page.unload();
    assert.equal(memoryListener, null);
  }
});

test('a revised score keeps a displaced bookmark stale and never jumps to another occurrence', (t) => {
  const host = createWxHost({ hasCanvas2d: false, throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();
  const xml = makeMultiTempoXml();
  const songId = saveScore(xml);
  const first = host.loadPage(route, { query: { songId, fromOccurrence: '1' } });
  let bookmark;
  try {
    first.handleAddBookmark();
    [bookmark] = first.data.bookmarks;
    assert.equal(bookmark.occurrenceIndex, 1);
  } finally { first.unload(); }

  // Insert a new printed bar immediately before bar 2 in each part, retaining bar 2's content and number.
  saveScore(xml.replace(/<measure number="2">([\s\S]*?)<\/measure>/g,
    (bar, content) => '<measure number="1a">' + content + '</measure>' + bar), songId);
  const revised = host.loadPage(route, { query: { songId, view: 'jianpu' } });
  try {
    assert.equal(revised.bookmarkMeasures()[2].sourceMeasureId, bookmark.sourceMeasureId);
    assert.equal(revised.data.bookmarks[0].stale, true);
    assert.equal(revised.data.bookmarks[0].warning, BOOKMARK_STALE_WARNING);
    revised.handleJumpBookmark(bookmark.id);
    assert.equal(revised.data.startMeasureIndex, 0);
    assert.equal(host.toasts.at(-1).title, BOOKMARK_STALE_WARNING);
    revised.handleRemoveBookmark(bookmark.id);
    assert.deepEqual(host.storage.get(BOOKMARK_STORAGE_KEY), []);
  } finally { revised.unload(); }
});


function makeSinePcm16(freqHz, durationSec, sampleRate = 16000, amplitude = 0.25) {
  const total = Math.round(durationSec * sampleRate);
  const buf = new ArrayBuffer(total * 2);
  const view = new Int16Array(buf);
  for (let i = 0; i < total; i++) {
    view[i] = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
  }
  return buf;
}

test("W1-M4-INT: privacy decline falls back to listen-only practice without starting mic, and mic denial offers follow-along", async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();

  let onNeedCb = null;
  let modalConfirm = false;
  host.stub.getPrivacySetting = ({ success }) => success({ needAuthorization: true, privacyContractName: "《测试隐私指引》" });
  host.stub.onNeedPrivacyAuthorization = (cb) => { onNeedCb = cb; };
  host.stub.showModal = ({ success }) => success({ confirm: modalConfirm });
  host.stub.requirePrivacyAuthorize = ({ success, fail }) => {
    onNeedCb((decision) => {
      if (decision && decision.event === "agree") success();
      else fail({ errMsg: "requirePrivacyAuthorize:fail user disagree" });
    });
  };

  const page = host.loadPage(route, { query: { mode: "practice", songId: "demo-satb-warmup", role: "S" } });
  try {
    await page.handleStart();
    assert.equal(host.recorder.startOptions.length, 0, "privacy decline must never start recorder");
    assert.equal(page.data.demoMode, true);
    assert.equal(page.data.phase, "leadin");
    assert.ok(page.data.notice.includes("隐私"), "must show plain-Chinese privacy notice");
    page.handleStop();
    assert.equal(page.data.phase, "ready");

    // Mic permission denied -> phase denied -> handleFollowWithoutMic runs listen-only
    page.setData({ demoMode: false });
    modalConfirm = true;
    host.stub.authorize = ({ fail }) => fail && fail({ errMsg: "authorize:fail auth deny" });
    await page.handleStart();
    assert.equal(page.data.phase, "denied");
    assert.equal(host.recorder.startOptions.length, 0);
    await page.handleFollowWithoutMic();
    assert.equal(page.data.demoMode, true);
    assert.equal(page.data.phase, "leadin");
    assert.equal(host.recorder.startOptions.length, 0);
    page.handleStop();
  } finally {
    page.unload();
  }
});

test("W1-M4-INT: recorder-first AVAudioSession settle eliminates -640 ms startup drift and reapplies speaker route after settle", async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();

  const events = [];
  const manager = host.stub.getRecorderManager();
  const origStart = manager.start.bind(manager);
  manager.start = (opts) => {
    events.push("recorder.start");
    origStart(opts);
    // Simulate iPhone 640 ms AVAudioSession startup latency before first PCM frame arrives
    setTimeout(() => {
      host.advanceAudioClock(0.64);
      events.push("first.pcm");
      host.recorder.emitFrame(new Int16Array(1024).buffer);
    }, 10);
  };
  host.stub.getRecorderManager = () => manager;
  host.stub.setInnerAudioOption = (opts) => events.push(`route:${opts.speakerOn}`);

  const page = host.loadPage(route, { query: { mode: "practice", songId: "demo-satb-warmup", role: "S" } });
  try {
    await page.handleStart();
    assert.deepEqual(events.slice(-3), ["recorder.start", "first.pcm", "route:true"]);
    // Playback anchored at t0 = 0.64 + 0.12 = 0.76 (no -640 ms drift!); count-in starts at t0 + 0.6 + 0.18 + 0.3 = 1.84
    assert.ok(Math.abs(page.countStartClock - (0.64 + 0.12 + 0.6 + 0.18 + 0.3)) < 1e-6);
    // recordAnchor corresponds to captureStartTime of first block = 0.64 - 1024/16000 = 0.576
    assert.ok(Math.abs(page.recordAnchor - (0.64 - 1024 / 16000)) < 1e-6);
    page.handleStop();
  } finally {
    page.unload();
  }
});

test("W1-M4-INT: recorder onGap wires directly into PracticeComparison.gap even across 10-min segmentation without duplicating pushed.gap", async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();

  const page = host.loadPage(route, { query: { mode: "practice", songId: "demo-satb-warmup", role: "S" } });
  try {
    await page.handleStart();
    const startClock = page.planStartClock;
    host.audio.currentTime = startClock + 0.05;
    page.tick();

    // Emit initial PCM frames
    for (let i = 0; i < 4; i++) {
      host.audio.currentTime += 0.064;
      host.recorder.emitFrame(makeSinePcm16(523.251, 0.064));
    }
    // Simulate a 10-minute segment rotation gap from sample 4096 (0.256s) into active practicing via recorder onGap
    const gapFrom = 4096 / 16000;
    const gapToSamples = Math.round((startClock - page.recordAnchor + 1.1) * 16000);
    const gapTo = gapToSamples / 16000;
    page.handleRecorderGap({ from: gapFrom, to: gapTo });
    const res1 = page.comparison.result();
    assert.equal(res1.gaps.length, 1);

    // And when the matching pushed.gap follows from analyzer.push, it must NOT duplicate the gap
    page.handleBlock(new Float32Array(1024), gapToSamples);
    const res2 = page.comparison.result();
    assert.equal(res2.gaps.length, 1);
    page.handleStop();
  } finally {
    page.unload();
  }
});

test("W1-M4-INT: speaker_follow blocks history writes, calibrated headphone writes result + history, and interruption invalidates calibration", async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  let interruptBeginCb = null;
  let interruptEndCb = null;
  host.stub.onAudioInterruptionBegin = (cb) => { interruptBeginCb = cb; };
  host.stub.onAudioInterruptionEnd = (cb) => { interruptEndCb = cb; };
  const app = host.bootApp();
  const { listPracticeHistory, STORAGE_KEY } = require("../../miniprogram/subpackages/practice/utils/practice-history.js");

  const page = host.loadPage(route, { query: { mode: "practice", songId: "demo-satb-warmup", role: "S" } });
  try {
    // 1. Default route is speaker -> speaker_follow (SPEAKER_SCORING_ENABLED = false)
    assert.equal(page.data.audioRoute, "speaker");
    assert.equal(page.data.speakerScoringEnabled, false);
    await page.handleStart();
    host.audio.currentTime = page.planStartClock + 0.1;
    page.tick();
    for (let i = 0; i < 8; i++) {
      host.audio.currentTime += 0.1;
      host.recorder.emitFrame(makeSinePcm16(523.251, 0.1));
    }
    page.handleStop();

    assert.equal(host.lastNav().url, "/subpackages/practice/result/result");
    assert.equal(app.globalData.lastPracticeResult.mode, "speaker_follow");
    assert.equal(app.globalData.lastPracticeResult.calibratedHeadphone, false);
    assert.ok(Array.isArray(app.globalData.lastPracticeResult.result.problemOccurrences));
    assert.deepEqual(host.storage.get("dolce_last_practice_result_v1").mode, "speaker_follow");
    assert.equal(listPracticeHistory("demo-satb-warmup").length, 0, "speaker_follow must never write practice-history");

    // 2. Switch to headphone, store calibration, reload onShow, practice -> headphone_calibrated writes history + result
    await page.handleAudioRouteChange({ currentTarget: { dataset: { route: "headphone" } } });
    assert.equal(page.data.audioRoute, "headphone");
    assert.equal(page.data.calibrated, false);
    assert.equal(page.data.calibrationInvalidated, true);

    host.storage.set("dolce_latency_cal_v1", {
      version: 1,
      seconds: 0.08,
      ms: 80,
      calibrated: true,
      method: "loopback",
      invalidatedReason: "",
      updatedAt: Date.now(),
    });
    page.onShow();
    assert.equal(page.data.calibrated, true);
    assert.equal(page.data.calibrationMs, 80);
    assert.equal(page.data.calibrationInvalidated, false);

    // Interruption invalidates calibration and handleOpenCalibration navigates to calibration page
    assert.equal(typeof interruptBeginCb, "function");
    interruptBeginCb();
    assert.equal(page.data.calibrated, false);
    assert.equal(page.data.calibrationInvalidated, true);
    assert.equal(host.storage.get("dolce_latency_cal_v1").calibrated, false);
    interruptEndCb();
    assert.equal(page.data.calibrated, false);
    assert.equal(page.data.calibrationInvalidated, true);
    page.handleOpenCalibration();
    assert.equal(host.lastNav().url, "/subpackages/practice/calibration/calibration");

    // Re-calibrate and finish a valid calibrated headphone practice attempt
    host.storage.set("dolce_latency_cal_v1", {
      version: 1,
      seconds: 0.06,
      ms: 60,
      calibrated: true,
      method: "loopback",
      invalidatedReason: "",
      updatedAt: Date.now(),
    });
    page.onShow();
    await page.handleStart();
    const baseClock = page.recordAnchor;
    const startClock = page.planStartClock;
    for (let sec = 0.1; baseClock + sec <= startClock + 7.0; sec += 0.1) {
      host.audio.currentTime = baseClock + sec;
      if (host.audio.currentTime >= startClock) page.tick();
      host.recorder.emitFrame(makeSinePcm16(523.251, 0.1));
    }
    page.handleStop();

    const payload = app.globalData.lastPracticeResult;
    assert.equal(payload.mode, "headphone_calibrated");
    assert.equal(payload.calibratedHeadphone, true);
    assert.deepEqual(payload.result.latency, { seconds: 0.06, calibrated: true });
    assert.ok(payload.result.pitchConclusion !== null);
    assert.equal(listPracticeHistory("demo-satb-warmup").length, 1);
    assert.equal(host.storage.get(STORAGE_KEY).length, 1);
  } finally {
    page.unload();
  }
});

test("W1-M4-INT: workbench.onLoad arms AB loop [fromOccurrence, toOccurrence] with autoLoop=1 and scrolls to fromOccurrence", (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const songId = saveScore(makeMultiTempoXml({ repeats: { forwardMeasure: 0, backwardMeasure: 1 } }));
  const page = host.loadPage(route, {
    query: { songId, mode: "practice", role: "S", fromOccurrence: "2", toOccurrence: "3", autoLoop: "1" },
  });
  try {
    assert.equal(page.data.loopEnabled, true);
    assert.equal(page.data.loopStartIndex, 2);
    assert.equal(page.data.loopEndIndex, 3);
    assert.equal(page.data.startMeasureIndex, 2);
    assert.equal(page.data.activeMeasureIndex, 2);
    assert.equal(page.data.activeMeasureId, "m-2");
    assert.ok(page.mixedScrollTop >= 0);
  } finally {
    page.unload();
  }
});



test("P0-1 regression: non-AB mid-score start filters skipped bars out of comparisonPlan and excludes tied-in continuations", async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();

  // Part 1: non-AB mid-score start (startMeasure=3 on 4-bar warmup) must filter bars 1..2 from comparisonPlan
  const page = host.loadPage(route, {
    query: { mode: "practice", songId: "demo-satb-warmup", role: "S", startMeasure: "3" },
  });
  try {
    assert.equal(page.data.loopEnabled, false);
    assert.equal(page.data.startMeasureIndex, 2);
    await page.handleStart();
    const from = page.plan.measures[2].startSeconds;
    assert.ok(from > 0);
    const expectedNotes = page.plan.notes.filter((n) => n.startSeconds >= from - 1e-6);
    assert.ok(expectedNotes.length > 0 && expectedNotes.length < page.plan.notes.length);
    assert.ok(page.comparisonPlan.notes.every((n) => n.startSeconds >= from - 1e-6),
      "non-AB mid-score start must exclude skipped bars before fromSeconds");
    assert.equal(page.comparisonPlan.notes.length, expectedNotes.length);
    page.handleStop();
  } finally {
    page.unload();
  }

  // Part 2: AB loop starting on a tied continuation bar excludes the prior bar's tied-in note from comparisonPlan and cue
  const baseXml = makeMultiTempoXml();
  // Bar 1 has 4 quarter notes (C5); Bar 2 starts with a tied-in quarter C5 then D5, E5, F5
  const tiedXml = baseXml.replace(/(<part id="S">)([\s\S]*?)(<\/part>)/, (_, opening, part, closing) => {
    let idx = 0;
    return opening + part.replace(/<note>[\s\S]*?<\/note>/g, (note) => {
      const n = idx++;
      if (n === 3) {
        return note.replace(/<step>[^<]+<\/step>/, "<step>C</step>").replace("</duration>", "</duration><tie type=\"start\"/>");
      }
      if (n === 4) {
        return note.replace(/<step>[^<]+<\/step>/, "<step>C</step>").replace("</duration>", "</duration><tie type=\"stop\"/>");
      }
      if (n === 5) {
        return note.replace(/<step>[^<]+<\/step>/, "<step>D</step>");
      }
      return note;
    }) + closing;
  });
  const tiedSongId = saveScore(tiedXml);
  const tiedPage = host.loadPage(route, {
    query: { mode: "practice", songId: tiedSongId, role: "S", fromOccurrence: "1", toOccurrence: "1", autoLoop: "1" },
  });
  try {
    const bar2Start = tiedPage.plan.measures[1].startSeconds;
    const heldFromBar1 = tiedPage.plan.notes.find((n) => n.startSeconds < bar2Start - 1e-6 && n.endSeconds > bar2Start + 1e-6);
    assert.ok(heldFromBar1, "plan must contain tied note crossing bar 1 -> bar 2");

    const tones = [];
    tiedPage.engine.playTone = (...args) => { tones.push(args); return true; };
    await tiedPage.handleCue();
    // Next fresh onset in bar 2 is D5 (MIDI 74), NOT the tied-in C5 (MIDI 72)
    assert.equal(tones.length, 1);
    assert.equal(tones[0][0], 74);

    await tiedPage.handleStart();
    const pass0Plan = tiedPage.loopPasses.get(0)?.comparison.plan || tiedPage.comparisonPlan;
    assert.ok(pass0Plan.notes.every((n) => n.startSeconds >= bar2Start - 1e-6),
      "AB loop on tied continuation bar must exclude tied-in continuation from prior bar");
    assert.ok(!pass0Plan.notes.some((n) => n.key === heldFromBar1.key));
    tiedPage.handleStop();
  } finally {
    tiedPage.unload();
  }
});

test("P1-1 regression: scroll-view inner filler heights scale with zoomScale=2 in both view and practice modes", (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const fs = require("node:fs");
  const wxml = fs.readFileSync(require("node:path").resolve(__dirname, "../../miniprogram/subpackages/score/workbench/workbench.wxml"), "utf8");
  assert.match(wxml, /scaledContentHeight/);
  assert.match(wxml, /scaledMixedContentHeight/);

  const page = host.loadPage(route, { query: { songId: "demo-jasmine-flower", role: "S" } });
  try {
    page.ready();
    const baseHeight = page.data.contentHeight;
    assert.ok(baseHeight > 0);
    assert.equal(page.data.scaledContentHeight, baseHeight);
    page.handleScoreTouchStart(touch([100, 160], [200, 160]));
    page.handleScoreTouchMove(touch([50, 160], [250, 160]));
    page.handleScoreTouchEnd();
    assert.equal(page.data.zoomScale, 2);
    assert.equal(page.data.scaledContentHeight, Math.ceil(baseHeight * 2));

    page.handlePractice();
    const mixedBase = page.data.mixedContentHeight;
    assert.ok(mixedBase > 0);
    assert.equal(page.data.scaledMixedContentHeight, Math.ceil(mixedBase * 2));
    page.applyGestureView({ zoomScale: 1, panX: 0, panY: 0 });
    page.commitGestureView();
    assert.equal(page.data.scaledMixedContentHeight, mixedBase);
    page.handleScoreTouchStart(touch([100, 160], [200, 160]));
    page.handleScoreTouchMove(touch([50, 160], [250, 160]));
    page.handleScoreTouchEnd();
    assert.equal(page.data.zoomScale, 2);
    assert.equal(page.data.scaledMixedContentHeight, Math.ceil(mixedBase * 2));
  } finally {
    page.unload();
  }
});

test("P2-1 regression: onShow clears stale audioSessionNotice once calibration is restored", (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  let interruptBegin = null;
  let interruptEnd = null;
  host.stub.onAudioInterruptionBegin = (cb) => { interruptBegin = cb; };
  host.stub.onAudioInterruptionEnd = (cb) => { interruptEnd = cb; };
  host.bootApp();

  host.storage.set("dolce_latency_cal_v1", {
    version: 1, seconds: 0.05, ms: 50, calibrated: true, method: "loopback", invalidatedReason: "", updatedAt: Date.now(),
  });
  const page = host.loadPage(route, { query: { mode: "practice", songId: "demo-satb-warmup", role: "S" } });
  try {
    assert.equal(page.data.calibrated, true);
    interruptBegin();
    assert.equal(page.data.calibrated, false);
    assert.ok(page.data.audioSessionNotice.length > 0);
    interruptEnd();
    page.onShow();
    // Still uncalibrated -> stale notice remains until re-calibrated
    assert.equal(page.data.calibrated, false);
    assert.ok(page.data.audioSessionNotice.length > 0);

    // User completes calibration and returns via onShow
    host.storage.set("dolce_latency_cal_v1", {
      version: 1, seconds: 0.05, ms: 50, calibrated: true, method: "loopback", invalidatedReason: "", updatedAt: Date.now(),
    });
    page.onShow();
    assert.equal(page.data.calibrated, true);
    assert.equal(page.data.calibrationInvalidated, false);
    assert.equal(page.data.audioSessionNotice, "");
  } finally {
    page.unload();
  }
});


test("W2-FIX-2: OMR draft with confirmed:false & hasAmbiguity opens directly in view and practice, groups banner by unique measures, and keeps PDF export blocked", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const omrstore = require("../../miniprogram/utils/omrstore.js");
  const wxml = fs.readFileSync(path.resolve(__dirname, "../../miniprogram/subpackages/score/workbench/workbench.wxml"), "utf8");
  assert.match(wxml, /uncertainMeasures\.length/);

  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();

  const base = songFromMusicXml(makeMultiTempoXml(), { source: "omr", fallbackTitle: "草稿直唱曲" });
  const reviewItems = [
    { id: "poly:S:0:0", kind: "chord-polyphony", partId: "S", measure: 0, resolved: false },
    { id: "poly:S:0:1", kind: "chord-polyphony", partId: "S", measure: 0, resolved: false },
    { id: "poly:S:0:2", kind: "chord-polyphony", partId: "S", measure: 0, resolved: false },
    { id: "poly:A:1:0", kind: "chord-polyphony", partId: "A", measure: 1, resolved: false },
  ];
  const draftModel = {
    ...base,
    hasAmbiguity: true,
    mapping: {
      version: 1,
      revision: base.revision,
      bindings: roles.map((role) => ({
        ...base.lanes.find((l) => l.partId === role),
        role,
        name: role,
        confirmed: false,
      })),
    },
    meta: {
      ...base.meta,
      reviewStatus: "draft",
      hasAmbiguity: true,
      lowConfidenceCount: 4,
      reviewItems,
    },
  };
  putSong(draftModel);
  omrstore.putOmr({
    songId: draftModel.id,
    revision: draftModel.revision,
    engine: "staffomr",
    confirmed: false,
    hasAmbiguity: true,
    ambiguities: reviewItems,
  });

  const viewPage = host.loadPage(route, { query: { songId: draftModel.id, mode: "view" } });
  try {
    assert.equal(viewPage.data.isDraft, true);
    assert.equal(viewPage.data.choirReady, true);
    assert.deepEqual(viewPage.data.uncertainMeasures, [0, 1]);
    assert.equal(viewPage.data.uncertainMeasureCount, 2);
    assert.equal(viewPage.data.draftCount, 4);
    assert.match(viewPage.data.ui.draftPrefix + viewPage.data.uncertainMeasureCount + viewPage.data.ui.draftSuffix, /已可先试听练唱（其中 2 个小节标黄/);
    assert.equal(await viewPage.handleExportPdf(), null, "PDF export must remain strictly blocked on draft");
  } finally {
    viewPage.unload();
  }

  const practicePage = host.loadPage(route, { query: { songId: draftModel.id, mode: "practice", role: "S" } });
  try {
    assert.equal(practicePage.data.isDraft, true);
    assert.equal(practicePage.data.phase, "ready");
    assert.ok(practicePage.plan && practicePage.plan.notes.length > 0, "practice must open directly on draft");
  } finally {
    practicePage.unload();
  }
});


test("W3-M2B: Exit-3 export gate blocks private_rehearsal & unconfirmed user_imported, allows offline private_local after confirmation, and locks choir/share toggles", async (t) => {
  const host = createWxHost({ throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();

  const songId = saveScore(makeMultiTempoXml());
  const page = host.loadPage(route, { query: { songId, mode: "view" } });
  try {
    // 1. Unconfirmed user_imported blocked with calm drawer prompt
    assert.equal(page.data.needsRightsConfirm, true);
    assert.equal(page.data.rightsLocked, false);
    assert.equal(page.data.exportRightsAllowed, false);
    assert.equal(await page.handleExportPdf(), null);
    assert.equal(page.data.exporting, false);
    assert.equal(page.data.exportedPdfPath, "");
    assert.match(page.data.exportNotice, /确认作者或已获授权/);

    // 2. Confirm rights in drawer -> unlocks offline private_local export + open + share with zero network
    const updated = page.handleConfirmExportRights();
    assert.equal(updated.rights.allowVectorPdfExport, true);
    assert.equal(updated.rights.allowForwardAndBackup, true);
    assert.equal(page.data.needsRightsConfirm, false);
    assert.equal(page.data.exportRightsAllowed, true);

    const opened = [];
    const shared = [];
    host.stub.openDocument = (opts) => { opened.push(opts); opts.success?.(); };
    host.stub.shareFileMessage = (opts) => { shared.push(opts); opts.success?.(); };
    const exported = await page.handleExportPdf();
    assert.ok(exported && exported.filePath);
    assert.equal(page.data.exportedPdfPath, exported.filePath);
    assert.equal(page.handleOpenPdf(), true);
    assert.equal(page.handleSharePdf(), true);
    assert.equal(opened.length, 1);
    assert.equal(shared.length, 1);
    assert.deepEqual(host.networkCalls, []);

    // 3. Marking another user_imported as private_rehearsal permanently locks & blocks export
    const rehearsalId = saveScore(makeMultiTempoXml(), "imp-rehearsal-only");
    const rehearsalPage = host.loadPage(route, { query: { songId: rehearsalId, mode: "view" } });
    try {
      const locked = rehearsalPage.handleMarkPrivateRehearsal();
      assert.equal(locked.rights.licenseSource, "private_rehearsal");
      assert.equal(locked.rights.allowVectorPdfExport, false);
      assert.equal(rehearsalPage.data.needsRightsConfirm, false);
      assert.equal(rehearsalPage.data.rightsLocked, true);
      // Attempting client-side elevation via handleConfirmExportRights must fail
      assert.equal(rehearsalPage.handleConfirmExportRights(), null);
      assert.equal(await rehearsalPage.handleExportPdf(), null);
      assert.match(rehearsalPage.data.exportNotice, /个人离线练习/);
      assert.equal(rehearsalPage.handleOpenPdf(), null);
      assert.equal(rehearsalPage.handleSharePdf(), null);
    } finally {
      rehearsalPage.unload();
    }
  } finally {
    page.unload();
  }
});

test("W3-M2B: choir_authorized & share_readonly fail closed offline/revoked/conflict/expired and allow only on live server OK", async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();

  const base = songFromMusicXml(makeMultiTempoXml());
  const confirmed = confirmMapping(base, roles.map((role) => ({
    ...base.lanes.find((l) => l.partId === role), role, name: role, confirmed: true,
  })));

  // A. choir_authorized score
  const choirSongId = "imp-choir-score-1";
  putSong({
    ...confirmed,
    id: choirSongId,
    meta: { ...confirmed.meta, cloudScoreId: "score-choir-1" },
    rights: {
      licenseSource: "choir_authorized",
      visibility: "choir_only",
      allowForwardAndBackup: false,
      allowVectorPdfExport: true,
      choirId: "choir-abc",
      contentStatus: "active",
      rightsConfirmedByUser: true,
    },
  });

  // Offline (no wx.cloud.callFunction) -> fail closed
  const prevCloud = host.stub.cloud;
  host.stub.cloud = {};
  const choirOfflinePage = host.loadPage(route, { query: { songId: choirSongId, mode: "view" } });
  try {
    assert.equal(choirOfflinePage.data.needsRightsConfirm, false);
    assert.equal(choirOfflinePage.data.rightsLocked, true);
    assert.equal(choirOfflinePage.handleConfirmExportRights(), null);
    assert.equal(await choirOfflinePage.handleExportPdf(), null);
    assert.equal(choirOfflinePage.data.exportedPdfPath, "");
    assert.match(choirOfflinePage.data.exportNotice, /联网核验/);
  } finally {
    choirOfflinePage.unload();
    host.stub.cloud = prevCloud;
  }

  // Online server allow -> export/open/share succeed; then server revokes -> open/share & export fail closed
  let serverResponse = { ok: true, allowed: true, origin: "choir_authorized", contentStatus: "active", allowVectorPdfExport: true };
  const cloudCalls = [];
  host.stub.cloud = {
    init: async () => {},
    callFunction: async ({ name, data }) => {
      cloudCalls.push({ name, data });
      return { result: serverResponse };
    },
  };
  const opened = [];
  host.stub.openDocument = (opts) => { opened.push(opts); opts.success?.(); };

  const choirPage = host.loadPage(route, { query: { songId: choirSongId, mode: "view" } });
  try {
    const res = await choirPage.handleExportPdf();
    assert.ok(res && res.filePath);
    assert.equal(cloudCalls[0].data.action, "verifyExportRights");
    assert.equal(cloudCalls[0].data.origin, "choir_authorized");
    assert.equal(cloudCalls[0].data.choirId, "choir-abc");
    assert.equal(await choirPage.handleOpenPdf(), true);
    assert.equal(opened.length, 1);

    // Server version conflict -> fail closed & clears exportedPdfPath
    serverResponse = { ok: false, code: "LIBRARY_VERSION_CONFLICT", message: "Choir score revision changed" };
    assert.equal(await choirPage.handleExportPdf(), null);
    assert.equal(choirPage.data.exportedPdfPath, "");
    assert.match(choirPage.data.exportNotice, /版本已更新/);

    // Server revoked -> fail closed
    serverResponse = { ok: false, code: "LIBRARY_RIGHTS_REVOKED", message: "Revoked" };
    assert.equal(await choirPage.handleExportPdf(), null);
    assert.match(choirPage.data.exportNotice, /已撤销/);
  } finally {
    choirPage.unload();
  }

  // B. share_readonly score: online allow vs LIBRARY_SHARE_EXPIRED & offline fail closed
  const shareSongId = "imp-share-readonly-1";
  putSong({
    ...confirmed,
    id: shareSongId,
    meta: { ...confirmed.meta, shareToken: "tok-xyz-123" },
    rights: {
      licenseSource: "user_imported",
      visibility: "share_readonly",
      allowForwardAndBackup: false,
      allowVectorPdfExport: true,
      contentStatus: "active",
      rightsConfirmedByUser: true,
    },
  });
  const sharePage = host.loadPage(route, { query: { songId: shareSongId, mode: "view" } });
  try {
    assert.equal(sharePage.data.needsRightsConfirm, false);
    assert.equal(sharePage.data.rightsLocked, true);
    serverResponse = { ok: true, allowed: true, origin: "share_readonly", contentStatus: "active", allowVectorPdfExport: true };
    const ok = await sharePage.handleExportPdf();
    assert.ok(ok && ok.filePath);
    assert.equal(cloudCalls[cloudCalls.length - 1].data.origin, "share_readonly");
    assert.equal(cloudCalls[cloudCalls.length - 1].data.shareToken, "tok-xyz-123");

    serverResponse = { ok: false, code: "LIBRARY_SHARE_EXPIRED", message: "Expired" };
    assert.equal(await sharePage.handleExportPdf(), null);
    assert.equal(sharePage.data.exportedPdfPath, "");
    assert.match(sharePage.data.exportNotice, /已过期/);
  } finally {
    sharePage.unload();
  }

  // C. cloudLibrary.verifyModelExportRights interface for cloud-backed user_scores
  const userCloudId = "imp-user-cloud-1";
  putSong({
    ...confirmed,
    id: userCloudId,
    rights: {
      licenseSource: "user_imported",
      visibility: "private_local",
      allowForwardAndBackup: true,
      allowVectorPdfExport: true,
      ownerOpenId: "openid-owner-1",
      contentStatus: "active",
      rightsConfirmedByUser: true,
    },
  });
  const userCloudPage = host.loadPage(route, { query: { songId: userCloudId, mode: "view" } });
  try {
    let verifyCalls = 0;
    userCloudPage.cloudLibrary = {
      async verifyModelExportRights(modelArg) {
        verifyCalls += 1;
        assert.equal(modelArg.id, userCloudId);
        return { ok: true, origin: "user_scores" };
      },
    };
    const res = await userCloudPage.handleExportPdf();
    assert.ok(res && res.filePath);
    assert.equal(verifyCalls, 1);
  } finally {
    userCloudPage.unload();
  }
});

test("W3-M2B: source-routed errata dispatches choir_authorized -> choir errata, user_imported -> local proofing/mapping, and public_curated/share_readonly -> reportAbuse", async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();

  const navUrls = [];
  host.stub.navigateTo = (opts) => { navUrls.push(opts.url); opts.success?.(); };
  const cloudCalls = [];
  host.stub.cloud = {
    init: async () => {},
    callFunction: async ({ name, data }) => {
      cloudCalls.push({ name, data });
      return { result: { ok: true, reportId: "rpt-1", targetStatus: "active" } };
    },
  };

  const base = songFromMusicXml(makeMultiTempoXml());
  const confirmed = confirmMapping(base, roles.map((role) => ({
    ...base.lanes.find((l) => l.partId === role), role, name: role, confirmed: true,
  })));

  // 1. choir_authorized -> /subpackages/choir/errata/errata
  const choirSongId = "imp-errata-choir";
  putSong({
    ...confirmed,
    id: choirSongId,
    scoreId: "score-errata-1",
    rights: {
      licenseSource: "choir_authorized",
      visibility: "choir_only",
      allowForwardAndBackup: false,
      allowVectorPdfExport: true,
      choirId: "choir-errata-9",
      contentStatus: "active",
    },
  });
  const choirPage = host.loadPage(route, { query: { songId: choirSongId, mode: "view" } });
  try {
    const out = choirPage.handleOpenSourceErrata();
    assert.equal(out.route, "choir_errata");
    assert.equal(navUrls[0], "/subpackages/choir/errata/errata?choirId=choir-errata-9&scoreId=score-errata-1&songId=imp-errata-choir");
  } finally {
    choirPage.unload();
  }

  // 2. user_imported (confirmed) -> local mapping route with calm guidance
  const localSongId = saveScore(makeMultiTempoXml(), "imp-errata-local");
  const localPage = host.loadPage(route, { query: { songId: localSongId, mode: "view" } });
  try {
    const out = localPage.handleOpenSourceErrata();
    assert.equal(out.route, "local_mapping");
    assert.match(localPage.data.errataNotice, /声部/);
    assert.equal(navUrls[1], "/subpackages/omr/mapping/mapping?id=imp-errata-local");
  } finally {
    localPage.unload();
  }

  // 3. public_curated -> structured report sheet + reportAbuse submission
  const demoPage = host.loadPage(route, { query: { songId: "demo-satb-warmup", mode: "view" } });
  try {
    const out = demoPage.handleOpenSourceErrata();
    assert.equal(out.route, "curated_report");
    assert.equal(demoPage.data.reportSheetOpen, true);
    demoPage.handleReportReasonChange({ detail: { value: 0 } });
    demoPage.handleReportDetailInput({ detail: { value: "第 2 小节歌词缺字" } });
    const submitted = await demoPage.handleSubmitAbuseReport();
    assert.equal(submitted.ok, true);
    assert.equal(demoPage.data.reportSheetOpen, false);
    assert.equal(cloudCalls[0].data.action, "reportAbuse");
    assert.equal(cloudCalls[0].data.targetType, "curated_score");
    assert.equal(cloudCalls[0].data.targetId, "demo-satb-warmup");
    assert.equal(cloudCalls[0].data.reasonCode, "copyright");
  } finally {
    demoPage.unload();
  }
});
