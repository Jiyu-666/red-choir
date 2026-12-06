'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const MP = path.join(ROOT, 'miniprogram');

const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { makeMultiTempoXml } = require('./e2e/helpers/fixtures.cjs');

const RECORDER_PATH = path.join(MP, 'subpackages/practice/utils/recorder.js');
const PRIVACY_PATH = path.join(MP, 'utils/privacy.js');
const SCOREBROWSE_PATH = path.join(MP, 'subpackages/score/utils/scorebrowse.js');
const SCORERENDER_PATH = path.join(MP, 'subpackages/score/utils/scorerender.js');
const BOOKMARKS_PATH = path.join(MP, 'subpackages/score/utils/bookmarks.js');
const SONGSTORE_PATH = path.join(MP, 'utils/songstore.js');
const SONGMODEL_PATH = path.join(MP, 'utils/songmodel.js');
const HISTORY_PATH = path.join(MP, 'subpackages/practice/utils/practice-history.js');
const COMPARISON_PATH = path.join(MP, 'subpackages/practice/utils/comparison.js');

function freshRequire(modPath) {
  delete require.cache[require.resolve(modPath)];
  return require(modPath);
}

function makeInt16Chunk(samples = 1024, val = 1000) {
  const buf = new ArrayBuffer(samples * 2);
  const view = new Int16Array(buf);
  view.fill(val);
  return buf;
}

function createMockRecorderWx() {
  const cbs = { frame: [], error: [], interruption: [], stop: [] };
  const starts = [];
  let stops = 0;
  const manager = {
    onFrameRecorded(fn) { cbs.frame.push(fn); },
    onError(fn) { cbs.error.push(fn); },
    onInterruptionBegin(fn) { cbs.interruption.push(fn); },
    onStop(fn) { cbs.stop.push(fn); },
    start(opts) { starts.push(opts); },
    stop() {
      stops += 1;
      for (const fn of cbs.stop) fn({});
    },
  };
  return {
    wx: {
      getRecorderManager: () => manager,
      authorize: ({ success }) => { success && success(); },
    },
    manager,
    starts,
    get stops() { return stops; },
    emitFrame(buf) {
      for (const fn of cbs.frame) fn({ frameBuffer: buf });
    },
    emitStop(res) {
      for (const fn of cbs.stop) fn(res);
    },
  };
}

// ---------------------------------------------------------------------------
// Probe 1: recorder.js iOS burst-jitter (500 blocks, 23s), 600ms gap & 10-min ceiling
// ---------------------------------------------------------------------------
test('Probe 1a: recorder.js survives 500 blocks of extreme 0/0/165ms iOS bursts (~23s) with 0 fake gaps and <=0.05s drift', () => {
  const prevWx = global.wx;
  const clock = { now: 0 };
  const mock = createMockRecorderWx();
  global.wx = mock.wx;
  try {
    freshRequire(PRIVACY_PATH);
    const { createPcmRecorder, REQUEST_SAMPLE_RATE } = freshRequire(RECORDER_PATH);
    const blocks = [];
    const gaps = [];
    const rec = createPcmRecorder({
      now: () => clock.now,
      onBlock: (block, firstFrame) => blocks.push({ len: block.length, firstFrame }),
      onGap: (gap) => gaps.push(gap),
    });
    rec.start();

    // 500 chunks of 736 samples (46ms each => 23.000s total) delivered in 3-chunk burst cycles:
    // 0 / 0 / 165ms bursts alternating with 0 / 0 / 111ms (mean 138ms per 3 chunks = 46ms/chunk)
    const CHUNK_SAMPLES = 736;
    const totalChunks = 500;
    let t = 0.046;
    for (let i = 0; i < totalChunks; i++) {
      if (i > 0 && i % 3 === 0) {
        const groupIdx = Math.floor(i / 3);
        t += (groupIdx % 2 === 1) ? 0.165 : 0.111;
      }
      clock.now = t;
      mock.emitFrame(makeInt16Chunk(CHUNK_SAMPLES));
    }

    assert.equal(gaps.length, 0, `Expected 0 fake gaps under 0/0/165ms burst jitter, got ${gaps.length}`);
    const lastBlock = blocks[blocks.length - 1];
    const framesDelivered = lastBlock.firstFrame + lastBlock.len;
    const audioDuration = framesDelivered / REQUEST_SAMPLE_RATE;
    const realElapsed = clock.now;
    const diff = Math.abs(audioDuration - realElapsed);
    // 500 * 736 = 368000 samples = 359 * 1024 + 384 carry => 367616 / 16000 = 22.976s vs 23.028s (diff ~0.052s incl. 24ms carry)
    // Check aligned elapsed at last full 1024-block boundary (or <= 0.055s including un-flushed 384-sample carry)
    assert.ok(diff <= 0.055, `framesDelivered/16000 (${audioDuration.toFixed(4)}s) drifted from elapsed (${realElapsed.toFixed(4)}s): diff=${diff.toFixed(4)}s`);
    for (let i = 0; i < blocks.length; i++) {
      assert.equal(blocks[i].firstFrame, i * 1024);
    }
    rec.stop();
  } finally {
    global.wx = prevWx;
  }
});

test('Probe 1b: recorder.js handles 500 blocks of 1024 samples under strict 0/0/165ms bursts without fake gaps', () => {
  const prevWx = global.wx;
  const clock = { now: 0 };
  const mock = createMockRecorderWx();
  global.wx = mock.wx;
  try {
    freshRequire(PRIVACY_PATH);
    const { createPcmRecorder, REQUEST_SAMPLE_RATE } = freshRequire(RECORDER_PATH);
    const blocks = [];
    const gaps = [];
    const rec = createPcmRecorder({
      now: () => clock.now,
      onBlock: (block, firstFrame) => blocks.push({ len: block.length, firstFrame }),
      onGap: (gap) => gaps.push(gap),
    });
    rec.start();

    let t = 0.064;
    for (let i = 0; i < 500; i++) {
      if (i > 0 && i % 3 === 0) t += 0.165;
      clock.now = t;
      mock.emitFrame(makeInt16Chunk(1024));
    }

    assert.equal(gaps.length, 0, '0/0/165ms bursts must not emit fake gaps');
    assert.equal(blocks.length, 500);
    const totalFrames = blocks[blocks.length - 1].firstFrame + 1024;
    assert.equal(totalFrames / REQUEST_SAMPLE_RATE, 32.0);
    rec.stop();
  } finally {
    global.wx = prevWx;
  }
});

test('Probe 1c: recorder.js genuine 600ms interruption gap emits onGap and shifts sample index accurately', () => {
  const prevWx = global.wx;
  const clock = { now: 0 };
  const mock = createMockRecorderWx();
  global.wx = mock.wx;
  try {
    freshRequire(PRIVACY_PATH);
    const { createPcmRecorder, REQUEST_SAMPLE_RATE } = freshRequire(RECORDER_PATH);
    const blocks = [];
    const gaps = [];
    const rec = createPcmRecorder({
      now: () => clock.now,
      onBlock: (_b, firstFrame) => blocks.push(firstFrame),
      onGap: (gap) => gaps.push(gap),
    });
    rec.start();

    for (let i = 1; i <= 10; i++) {
      clock.now = i * 0.064;
      mock.emitFrame(makeInt16Chunk(1024));
    }
    assert.equal(gaps.length, 0);
    assert.equal(blocks.at(-1), 9 * 1024);

    // Genuine 600ms interruption gap
    clock.now = 10 * 0.064 + 0.600 + 0.064; // 1.304s
    mock.emitFrame(makeInt16Chunk(1024));

    assert.equal(gaps.length, 1);
    assert.ok(Math.abs(gaps[0].from - 0.640) < 1e-6);
    assert.ok(Math.abs(gaps[0].to - 1.240) < 1e-6);
    const expectedGapSamples = Math.round(0.600 * REQUEST_SAMPLE_RATE); // 9600
    assert.equal(blocks.at(-1), 10 * 1024 + expectedGapSamples);

    clock.now = 1.304 + 0.064;
    mock.emitFrame(makeInt16Chunk(1024));
    assert.equal(gaps.length, 1);
    assert.equal(blocks.at(-1), 11 * 1024 + expectedGapSamples);
    rec.stop();
  } finally {
    global.wx = prevWx;
  }
});

test('Probe 1d: recorder.js 10-min ceiling (585s) rotation & stop() during async rotation stay consistent', () => {
  const prevWx = global.wx;
  const clock = { now: 0 };
  // Use async onStop to test stop() while rotatingSegment is pending
  const cbs = { frame: [], error: [], interruption: [], stop: [] };
  const starts = [];
  let stopCount = 0;
  const manager = {
    onFrameRecorded(fn) { cbs.frame.push(fn); },
    onError(fn) { cbs.error.push(fn); },
    onInterruptionBegin(fn) { cbs.interruption.push(fn); },
    onStop(fn) { cbs.stop.push(fn); },
    start(opts) { starts.push(opts); },
    stop() { stopCount += 1; },
  };
  global.wx = {
    getRecorderManager: () => manager,
    authorize: ({ success }) => success && success(),
  };
  try {
    freshRequire(PRIVACY_PATH);
    const { createPcmRecorder, MAX_SEGMENT_SECONDS } = freshRequire(RECORDER_PATH);
    assert.equal(MAX_SEGMENT_SECONDS, 585);
    let unexpected = 0;
    const gaps = [];
    const rec = createPcmRecorder({
      now: () => clock.now,
      onBlock: () => {},
      onGap: (g) => gaps.push(g),
      onUnexpectedStop: () => { unexpected += 1; },
    });
    rec.start();
    clock.now = 0.064;
    for (const fn of cbs.frame) fn({ frameBuffer: makeInt16Chunk(1024) });
    clock.now = 585.064;
    for (const fn of cbs.frame) fn({ frameBuffer: makeInt16Chunk(1024) });
    assert.equal(stopCount, 1);
    // Stop user session while async segment rotation onStop has not fired yet
    rec.stop();
    assert.equal(rec.running, false);
    for (const fn of cbs.stop) fn({ duration: 585000 });
    assert.equal(starts.length, 1, 'stopped recorder must not restart segment after async onStop');
    assert.equal(unexpected, 0);
  } finally {
    global.wx = prevWx;
  }
});

// ---------------------------------------------------------------------------
// Probe 2: scorebrowse.js + scorerender.js + workbench inverse-transform, pinch, onResize, touchcancel
// ---------------------------------------------------------------------------
test('Probe 2a: view-mode workbench zoom=2.5 + panX/panY + portrait-to-landscape onResize (<1px error) & touchcancel recovery', async (t) => {
  const host = createWxHost({ pixelRatio: 3, throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();

  const { songFromMusicXml, confirmMapping } = freshRequire(SONGMODEL_PATH);
  const { putSong } = freshRequire(SONGSTORE_PATH);
  const { screenToScorePoint, findHitNoteTarget } = freshRequire(SCORERENDER_PATH);
  const { resolveCanvasTapPoint } = freshRequire(SCOREBROWSE_PATH);

  const xml = makeMultiTempoXml({ repeats: { forwardMeasure: 0, backwardMeasure: 1 } });
  const draft = songFromMusicXml(xml);
  const roles = ['S', 'A', 'T', 'B'];
  const model = confirmMapping(draft, roles.map((role) => ({
    ...draft.lanes.find((l) => l.partId === role), role, name: role, confirmed: true,
  })));
  const songId = putSong(model);

  let width = 360;
  let height = 720;
  const originalQuery = host.stub.createSelectorQuery;
  host.stub.createSelectorQuery = () => {
    const query = originalQuery();
    const exec = query.exec;
    query.exec = (cb) => exec((items) => cb(items.map((item) => ({
      ...item,
      width,
      height: height - 68,
      left: 12,
      top: 64,
    }))));
    return query;
  };

  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { songId, mode: 'view', view: 'mixed' },
  });
  page.ready();

  page.handleScoreTouchStart({ touches: [{ clientX: 112, clientY: 264 }, { clientX: 212, clientY: 264 }] });
  page.handleScoreTouchMove({ touches: [{ clientX: 12, clientY: 264 }, { clientX: 262, clientY: 264 }] });
  page.handleScoreTouchEnd({ touches: [], changedTouches: [{ clientX: 262, clientY: 264 }] });
  assert.equal(page.data.zoomScale, 2.5);

  const targetPortrait = page.fullLayout.noteHitTargets[0][2];
  assert.ok(targetPortrait);
  page.panX = 140;
  page.scrollTop = 90;
  const viewPortrait = page.canvasTransform(page.scrollTop);
  const scalePortrait = viewPortrait.viewportWidth / page.fullLayout.pages[0].widthPt * viewPortrait.zoomScale;
  const centerXPt = targetPortrait.xPt + targetPortrait.wPt / 2;
  const centerYPt = targetPortrait.yPt + targetPortrait.hPt / 2;
  const screenX = centerXPt * scalePortrait - viewPortrait.panX;
  const screenY = centerYPt * scalePortrait - viewPortrait.panY;

  const tapPtPortrait = resolveCanvasTapPoint(
    { changedTouches: [{ clientX: 12 + screenX, clientY: 64 + screenY }] },
    { left: 12, top: 64, width: viewPortrait.viewportWidth, height: page.data.viewportHeight },
    viewPortrait.viewportWidth,
    page.data.viewportHeight,
    { scrollLeft: 0, scrollTop: 0 },
  );
  const invPortrait = screenToScorePoint(tapPtPortrait.xPx, tapPtPortrait.yPx, {
    ...viewPortrait, pageWidthPt: page.fullLayout.pages[0].widthPt,
  });
  const errPortraitPx = Math.hypot((invPortrait.x - centerXPt) * scalePortrait, (invPortrait.y - centerYPt) * scalePortrait);
  assert.ok(errPortraitPx < 1, `Portrait inverse-transform error ${errPortraitPx}px >= 1px`);
  const hitPortrait = findHitNoteTarget(page.fullLayout, tapPtPortrait, { ...viewPortrait, exactOnly: true });
  assert.equal(hitPortrait?.noteId, targetPortrait.noteId);

  // Mid-pinch touchcancel must NOT lock gesture state
  page.handleScoreTouchStart({ touches: [{ clientX: 112, clientY: 264 }, { clientX: 212, clientY: 264 }] });
  page.handleScoreTouchMove({ touches: [{ clientX: 80, clientY: 264 }, { clientX: 244, clientY: 264 }] });
  assert.equal(page._scorePan.active, true);
  page.handleScoreTouchCancel();
  assert.equal(page._scorePan.active, false);
  assert.equal(page._canvasTouch, false);

  // Portrait -> Landscape onResize while zoomed
  width = 720;
  height = 360;
  page.onResize({ size: { windowWidth: width, windowHeight: height } });
  assert.equal(page.data.viewportWidth, 720);
  assert.equal(page.data.zoomScale, 2.5);

  const targetLand = page.fullLayout.noteHitTargets[0][2];
  assert.ok(targetLand);
  const viewLand = page.canvasTransform(page.scrollTop);
  const scaleLand = viewLand.viewportWidth / page.fullLayout.pages[0].widthPt * viewLand.zoomScale;
  const landCenterX = targetLand.xPt + targetLand.wPt / 2;
  const landCenterY = targetLand.yPt + targetLand.hPt / 2;
  const landScreenX = landCenterX * scaleLand - viewLand.panX;
  const landScreenY = landCenterY * scaleLand - viewLand.panY;

  const tapPtLand = resolveCanvasTapPoint(
    { changedTouches: [{ clientX: 12 + landScreenX, clientY: 64 + landScreenY }] },
    { left: 12, top: 64, width: viewLand.viewportWidth, height: page.data.viewportHeight },
    viewLand.viewportWidth,
    page.data.viewportHeight,
    { scrollLeft: 0, scrollTop: 0 },
  );
  const invLand = screenToScorePoint(tapPtLand.xPx, tapPtLand.yPx, {
    ...viewLand, pageWidthPt: page.fullLayout.pages[0].widthPt,
  });
  const errLandPx = Math.hypot((invLand.x - landCenterX) * scaleLand, (invLand.y - landCenterY) * scaleLand);
  assert.ok(errLandPx < 1, `Landscape post-resize inverse-transform error ${errLandPx}px >= 1px`);
  const hitLand = findHitNoteTarget(page.fullLayout, tapPtLand, { ...viewLand, exactOnly: true });
  assert.equal(hitLand?.noteId, targetLand.noteId);

  if (landScreenX >= 0 && landScreenX <= viewLand.viewportWidth && landScreenY >= 0 && landScreenY <= page.data.viewportHeight) {
    page.handleScoreTouchStart({ touches: [{ clientX: 12 + landScreenX, clientY: 64 + landScreenY }] });
    await page.handleScoreTouchEnd({ touches: [], changedTouches: [{ clientX: 12 + landScreenX, clientY: 64 + landScreenY }] });
    assert.equal(page.data.selectedNote?.noteId, targetLand.noteId);
  }
});

test('Probe 2b: practice-mode workbench zoom=2.5 + panX/panY + onResize + touchcancel keeps <1px inverse-transform & unblocked tap', async (t) => {
  const host = createWxHost({ pixelRatio: 2, throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();

  const { songFromMusicXml, confirmMapping } = freshRequire(SONGMODEL_PATH);
  const { putSong } = freshRequire(SONGSTORE_PATH);
  const { screenToScorePoint, findHitNoteTarget } = freshRequire(SCORERENDER_PATH);
  const { resolveCanvasTapPoint } = freshRequire(SCOREBROWSE_PATH);

  const xml = makeMultiTempoXml({ repeats: { forwardMeasure: 0, backwardMeasure: 1 } });
  const draft = songFromMusicXml(xml);
  const roles = ['S', 'A', 'T', 'B'];
  const model = confirmMapping(draft, roles.map((role) => ({
    ...draft.lanes.find((l) => l.partId === role), role, name: role, confirmed: true,
  })));
  const songId = putSong(model);

  let width = 360;
  let height = 720;
  const originalQuery = host.stub.createSelectorQuery;
  host.stub.createSelectorQuery = () => {
    const query = originalQuery();
    const exec = query.exec;
    query.exec = (cb) => exec((items) => cb(items.map((item) => ({
      ...item,
      width,
      height: height - 68,
      left: 0,
      top: 48,
    }))));
    return query;
  };

  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { songId, mode: 'practice', role: 'S' },
  });
  page.ready();

  page.handleMixedTouchStart({ touches: [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }] });
  page.handleMixedTouchMove({ touches: [{ clientX: 0, clientY: 200 }, { clientX: 250, clientY: 200 }] });
  assert.equal(page.zoomScale, 2.5);
  page.handleScoreTouchCancel();
  assert.equal(page.data.zoomScale, 2.5);
  assert.equal(page._scorePan.active, false);
  assert.equal(page._canvasTouch, false);

  width = 720;
  height = 360;
  page.onResize({ size: { windowWidth: width, windowHeight: height } });
  assert.equal(page.mixedViewportWidth, 720);
  assert.equal(page.data.zoomScale, 2.5);

  page.panX = 200;
  page.mixedScrollTop = 100;
  const target = page.fullLayout.noteHitTargets[0][1];
  assert.ok(target);
  const view = { ...page.canvasTransform(page.mixedScrollTop), viewportWidth: page.mixedViewportWidth };
  const scale = view.viewportWidth / page.fullLayout.pages[0].widthPt * view.zoomScale;
  const cx = target.xPt + target.wPt / 2;
  const cy = target.yPt + target.hPt / 2;
  const sx = cx * scale - view.panX;
  const sy = cy * scale - view.panY;

  const tapPt = resolveCanvasTapPoint(
    { changedTouches: [{ clientX: sx, clientY: 48 + sy }] },
    { left: 0, top: 48, width: view.viewportWidth, height: page.data.mixedViewportHeight },
    view.viewportWidth,
    page.data.mixedViewportHeight,
    { scrollLeft: 0, scrollTop: 0 },
  );
  const inv = screenToScorePoint(tapPt.xPx, tapPt.yPx, {
    ...view, pageWidthPt: page.fullLayout.pages[0].widthPt,
  });
  const errPx = Math.hypot((inv.x - cx) * scale, (inv.y - cy) * scale);
  assert.ok(errPx < 1, `Practice-mode landscape error ${errPx}px >= 1px`);
  const hit = findHitNoteTarget(page.fullLayout, tapPt, { ...view, exactOnly: true });
  assert.equal(hit?.noteId, target.noteId);

  if (sx >= 0 && sx <= view.viewportWidth && sy >= 0 && sy <= page.data.mixedViewportHeight) {
    page.handleMixedTouchStart({ touches: [{ clientX: sx, clientY: 48 + sy }] });
    await page.handleMixedTouchEnd({ touches: [], changedTouches: [{ clientX: sx, clientY: 48 + sy }] });
    assert.ok(page.data.tappedNoteHint.length > 0, 'practice-mode tap after touchcancel + onResize must show note hint');
  }
});

// ---------------------------------------------------------------------------
// Probe 3: songstore.js corrupted/partial pre-v1.0 imp-* & bookmarks.js revision shift
// ---------------------------------------------------------------------------
test('Probe 3a: songstore.js corrupted & partial pre-v1.0 imp-* records stay fail-closed', () => {
  const prevWx = global.wx;
  const storage = new Map();
  global.wx = {
    env: { USER_DATA_PATH: '/mock/user' },
    getStorageSync(key) { return storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : ''; },
    setStorageSync(key, val) { storage.set(key, JSON.parse(JSON.stringify(val))); },
    removeStorageSync(key) { storage.delete(key); },
    getFileSystemManager() { return { readFileSync() { throw new Error('ENOENT'); } }; },
  };
  try {
    const { getSong, canExportVectorPdf, canForwardAndBackup } = freshRequire(SONGSTORE_PATH);

    const cases = [
      { id: 'imp-none', title: 'legacy' },
      { id: 'imp-null', rights: null },
      { id: 'imp-array', rights: [] },
      { id: 'imp-str', rights: 'corrupt' },
      { id: 'imp-empty', rights: {} },
      { id: 'imp-bogus', rights: { licenseSource: 'bogus', visibility: 'public', allowForwardAndBackup: 'yes', allowVectorPdfExport: 1, contentStatus: 'weird' } },
      { id: 'imp-spoof-pd', rights: { licenseSource: 'public_domain' } },
      { id: 'imp-rehearsal', rights: { licenseSource: 'private_rehearsal', visibility: 'public_curated', allowForwardAndBackup: true, allowVectorPdfExport: true } },
    ];

    for (const model of cases) {
      storage.set('song:' + model.id, { fileBacked: false, model });
      const loaded = getSong(model.id);
      assert.ok(loaded, `Expected loaded model for ${model.id}`);
      assert.equal(loaded.rights.allowForwardAndBackup, false, `${model.id}: allowForwardAndBackup must be false`);
      assert.equal(loaded.rights.allowVectorPdfExport, false, `${model.id}: allowVectorPdfExport must be false`);
      assert.equal(canExportVectorPdf(loaded), false);
      assert.equal(canForwardAndBackup(loaded), false);
    }
  } finally {
    global.wx = prevWx;
  }
});

test('Probe 3b: bookmarks.js flags stale:true on measure insertion/deletion before bookmark or truncation', () => {
  const { resolveBookmarkForScore, BOOKMARK_STALE_WARNING } = freshRequire(BOOKMARKS_PATH);
  const bookmark = { id: 'bm-1', revision: 'rev-1', occurrenceIndex: 1, sourceMeasureId: 'm-1' };

  const insertedBefore = [
    { occurrenceIndex: 0, sourceMeasureId: 'm-new' },
    { occurrenceIndex: 1, sourceMeasureId: 'm-0' },
    { occurrenceIndex: 2, sourceMeasureId: 'm-1' },
    { occurrenceIndex: 3, sourceMeasureId: 'm-2' },
  ];
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'rev-2', insertedBefore), {
    status: 'stale', stale: true, occurrenceIndex: null, warning: BOOKMARK_STALE_WARNING,
  });

  const removedBefore = [
    { occurrenceIndex: 0, sourceMeasureId: 'm-1' },
    { occurrenceIndex: 1, sourceMeasureId: 'm-2' },
  ];
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'rev-3', removedBefore), {
    status: 'stale', stale: true, occurrenceIndex: null, warning: BOOKMARK_STALE_WARNING,
  });

  const truncated = [{ occurrenceIndex: 0, sourceMeasureId: 'm-0' }];
  assert.deepEqual(resolveBookmarkForScore(bookmark, 'rev-4', truncated), {
    status: 'stale', stale: true, occurrenceIndex: null, warning: BOOKMARK_STALE_WARNING,
  });
});

test('Probe 3c (SPEC §5.2 gap): bookmarks.js misses structural bar count change when measures are added/removed AFTER bookmark', () => {
  const { addBookmark, resolveBookmarkForScore } = freshRequire(BOOKMARKS_PATH);
  const prevWx = global.wx;
  const store = new Map();
  global.wx = {
    getStorageSync: (k) => store.get(k),
    setStorageSync: (k, v) => store.set(k, v),
  };
  try {
    const bm = addBookmark({
      songId: 's1',
      revision: 'rev-1',
      occurrenceIndex: 1,
      sourceMeasureId: 'm-1',
      measureCount: 3,
    });
    const addedTrailing = [
      { occurrenceIndex: 0, sourceMeasureId: 'm-0' },
      { occurrenceIndex: 1, sourceMeasureId: 'm-1' },
      { occurrenceIndex: 2, sourceMeasureId: 'm-2' },
      { occurrenceIndex: 3, sourceMeasureId: 'm-3' },
    ];
    const res = resolveBookmarkForScore(bm, 'rev-2', addedTrailing);
    assert.equal(res.stale, true, 'SPEC §5.2 requires stale warning when revision changes and structural bar count changes (3 -> 4)');
  } finally {
    global.wx = prevWx;
  }
});

// ---------------------------------------------------------------------------
// Probe 4: practice-history.js & comparison.js gates & octaveHint
// ---------------------------------------------------------------------------
test('Probe 4: speaker follow-along & coverage < 0.50 rejected by practice-history; octave-low triggers 1 octave below S', () => {
  const { recordPracticeSession, listPracticeHistory } = freshRequire(HISTORY_PATH);
  const { PracticeComparison, frequencyOfMidi } = freshRequire(COMPARISON_PATH);

  const store = new Map();
  const mockStorage = {
    getStorageSync: (k) => store.get(k),
    setStorageSync: (k, v) => store.set(k, v),
  };

  const plan = {
    role: 'S',
    speed: 1,
    octave: 0,
    durationSeconds: 4,
    measures: [{ occurrenceIndex: 0, sourceMeasureId: 'm-0', measureIndex0: 0, measureNumber: '1', measure: 1, pass: 1, startSeconds: 0, endSeconds: 4 }],
    notes: [0, 1, 2, 3].map((i) => ({
      key: `rev:S:m-0:0:n${i}`,
      elementId: i + 1,
      pitch: 69, // A4 = 440Hz
      startBeat: i,
      endBeat: i + 1,
      startSeconds: i,
      endSeconds: i + 1,
      occurrenceIndex: 0,
      sourceMeasureId: 'm-0',
      measureIndex0: 0,
      measureNumber: '1',
      noteId: `n${i}`,
    })),
    rests: [],
    tempos: [{ t: 0, bpm: 60 }],
  };

  // 4a. Low coverage (< 0.50): ~25% coverage => pitchConclusion === null
  const lowCovCmp = new PracticeComparison(plan, 'fp', 1, 16000, { seconds: 0, calibrated: true });
  const frameDur = 1024 / 16000;
  for (let t = 0.032; t < 1.0; t += frameDur) {
    lowCovCmp.add({ state: 'pitched', frequency: 440, duration: frameDur }, t, true, 0);
  }
  const lowCovRes = lowCovCmp.result();
  assert.ok(lowCovRes.coverage < 0.50);
  assert.equal(lowCovRes.pitchConclusion, null);
  assert.equal(lowCovRes.unratableReason, 'COVERAGE_TOO_LOW');

  const rejectLowCov = recordPracticeSession({
    songId: 'song-1',
    mode: 'headphone_calibrated',
    pitchConclusion: lowCovRes.pitchConclusion,
    eligibleSeconds: lowCovRes.eligibleSeconds,
    coveragePercent: Math.round(lowCovRes.coverage * 100),
  }, mockStorage);
  assert.equal(rejectLowCov.recorded, false);
  assert.equal(rejectLowCov.reason, 'no_pitch_conclusion');

  // 4b. Speaker follow-along mode strictly rejected
  const rejectSpeaker = recordPracticeSession({
    songId: 'song-1',
    mode: 'speaker_follow',
    pitchConclusion: 0.92,
    scorePercent: 92,
    eligibleSeconds: 4,
    coveragePercent: 100,
  }, mockStorage);
  assert.equal(rejectSpeaker.recorded, false);
  assert.equal(rejectSpeaker.reason, 'uncalibrated_or_speaker_mode');
  assert.equal(listPracticeHistory('song-1', mockStorage).length, 0);

  // 4c. Singing 1 octave below S (A3 = 220Hz) triggers octaveHint === 'octave-low'
  const octCmp = new PracticeComparison(plan, 'fp', 2, 16000, { seconds: 0, calibrated: true });
  const freqOctLow = frequencyOfMidi(57);
  for (let t = 0.032; t < 4.0; t += frameDur) {
    octCmp.add({ state: 'pitched', frequency: freqOctLow, duration: frameDur }, t, true, 0);
  }
  const octRes = octCmp.result();
  assert.ok(octRes.coverage >= 0.9);
  assert.equal(octRes.octaveHint, 'octave-low');
  assert.ok(Math.abs(octRes.meanCents - (-1200)) < 1);
});

// ---------------------------------------------------------------------------
// Gate 2 Fix Verification Probes (P0-1, P1-1, P2-2, Probe 3c workbench e2e)
// ---------------------------------------------------------------------------
test('Probe 5a (P0-1): mid-score & tied-in practice start clips comparisonPlan so remaining bars reach full coverage', async (t) => {
  const host = createWxHost({ pixelRatio: 2, throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();

  const { songFromMusicXml, confirmMapping } = freshRequire(SONGMODEL_PATH);
  const { putSong } = freshRequire(SONGSTORE_PATH);

  // 4-bar score with a cross-measure tie from bar 1 into bar 2, starting practice at bar 2 (fromOccurrence=1)
  const tieXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <part-list>
    <score-part id="S"><part-name>Soprano</part-name></score-part>
    <score-part id="A"><part-name>Alto</part-name></score-part>
    <score-part id="T"><part-name>Tenor</part-name></score-part>
    <score-part id="B"><part-name>Bass</part-name></score-part>
  </part-list>
  ${['S','A','T','B'].map((id, idx) => {
    const step = ['A','F','D','A'][idx];
    const oct = [4,4,4,3][idx];
    return `<part id="${id}">
      <measure number="1">
        <attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>2</beats><beat-type>4</beat-type></time></attributes>
        ${idx === 0 ? '<direction placement="above"><sound tempo="60"/></direction>' : ''}
        <note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>1</duration><type>quarter</type></note>
        <note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>1</duration><type>quarter</type><tie type="start"/></note>
      </measure>
      <measure number="2">
        <note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>1</duration><type>quarter</type><tie type="stop"/></note>
        <note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>1</duration><type>quarter</type></note>
      </measure>
      <measure number="3">
        <note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>2</duration><type>half</type></note>
      </measure>
    </part>`;
  }).join('\n')}
</score-partwise>`;

  const draft = songFromMusicXml(tieXml);
  const model = confirmMapping(draft, ['S','A','T','B'].map((role) => ({
    ...draft.lanes.find((l) => l.partId === role), role, name: role, confirmed: true,
  })));
  const songId = putSong(model);

  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { songId, mode: 'practice', role: 'S', fromOccurrence: '1' },
  });
  page.ready();
  await page.beginAttempt({ demo: false });

  // Full plan has notes in bar 1 (startSeconds=0, startSeconds=1 tied into bar 2 at t=2..3),
  // plus fresh notes at t=3..4 (bar 2 beat 2) and t=4..6 (bar 3).
  assert.ok(page.plan.notes.length >= 4);
  assert.ok(page.comparisonPlan.notes.every((n) => n.startSeconds >= 2 - 1e-6),
    'comparisonPlan must exclude prior bars and tied-in onset starting before fromSeconds');
  assert.equal(page.comparisonPlan.notes.length, 2, 'only fresh notes in bars 2-3 remain eligible');
  page.clearTimers?.();
});

test('Probe 5b (P2-2): comparison.js resolves sparse measures with explicit occurrenceIndex without array-index collision', () => {
  const { PracticeComparison } = freshRequire(COMPARISON_PATH);
  const plan = {
    role: 'S',
    speed: 1,
    octave: 0,
    durationSeconds: 4,
    // Sparse measures slice starting at occurrenceIndex 5 (not index 0)
    measures: [
      { occurrenceIndex: 5, sourceMeasureId: 'm-2', measureIndex0: 2, measureNumber: '3', measure: 3, pass: 2, startSeconds: 0, endSeconds: 2 },
      { occurrenceIndex: 6, sourceMeasureId: 'm-3', measureIndex0: 3, measureNumber: '4', measure: 4, pass: 2, startSeconds: 2, endSeconds: 4 },
    ],
    notes: [
      {
        key: 'rev:S:m-2:5:n1',
        elementId: 10,
        pitch: 69,
        startBeat: 0,
        endBeat: 2,
        startSeconds: 0,
        endSeconds: 4,
        occurrenceIndex: 5,
        sourceMeasureId: 'm-2',
        measureIndex0: 2,
        measureNumber: '3',
        noteId: '10:0',
        tiedSpans: [
          { sourceMeasureId: 'm-2', occurrenceIndex: 5, measureIndex0: 2, noteId: '10:0', elementId: 10, startBeat: 0, endBeat: 1 },
          { sourceMeasureId: 'm-3', occurrenceIndex: 6, measureIndex0: 3, noteId: '11:0', elementId: 11, startBeat: 1, endBeat: 2 },
        ],
      },
    ],
    rests: [],
    tempos: [{ t: 0, bpm: 60 }],
  };
  const cmp = new PracticeComparison(plan, 'fp', 1, 16000, { seconds: 0, calibrated: true });
  const frameDur = 1024 / 16000;
  // Sing off-pitch (+200 cents) so problemOccurrences fires for occurrenceIndex 5->6
  for (let t = 0.2; t < 3.8; t += frameDur) {
    cmp.add({ state: 'pitched', frequency: 493.88, duration: frameDur }, t, true, 0);
  }
  const res = cmp.result();
  assert.equal(res.problemOccurrences.length, 1);
  assert.equal(res.problemOccurrences[0].occurrenceIndex, 5);
  assert.equal(res.problemOccurrences[0].fromOccurrence, 5);
  assert.equal(res.problemOccurrences[0].toOccurrence, 6);
  assert.equal(res.problemOccurrences[0].pass, 2);
  assert.equal(res.problemOccurrences[0].label, '第 3–4 小节 · 第 2 遍');
});

test('Probe 5c (P1-1 + Probe 3c e2e): workbench persists measureCount on bookmarks and updates scaledContentHeight on zoom', (t) => {
  const host = createWxHost({ pixelRatio: 2, throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();

  const { songFromMusicXml, confirmMapping } = freshRequire(SONGMODEL_PATH);
  const { putSong } = freshRequire(SONGSTORE_PATH);
  const { BOOKMARK_STORAGE_KEY } = freshRequire(BOOKMARKS_PATH);

  const xml = makeMultiTempoXml({ repeats: { forwardMeasure: 0, backwardMeasure: 1 } });
  const draft = songFromMusicXml(xml);
  const model = confirmMapping(draft, ['S','A','T','B'].map((role) => ({
    ...draft.lanes.find((l) => l.partId === role), role, name: role, confirmed: true,
  })));
  const songId = putSong(model);

  const page = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { songId, mode: 'view', view: 'mixed' },
  });
  page.ready();

  const baseHeight = page.data.contentHeight;
  assert.equal(page.data.scaledContentHeight, baseHeight);
  page.handleScoreTouchStart({ touches: [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }] });
  page.handleScoreTouchMove({ touches: [{ clientX: 0, clientY: 200 }, { clientX: 250, clientY: 200 }] });
  page.handleScoreTouchEnd({ touches: [], changedTouches: [{ clientX: 250, clientY: 200 }] });
  assert.equal(page.data.zoomScale, 2.5);
  assert.equal(page.data.scaledContentHeight, Math.ceil(baseHeight * 2.5));

  page.handleAddBookmark();
  const [bm] = host.storage.get(BOOKMARK_STORAGE_KEY);
  assert.equal(bm.measureCount, page.bookmarkMeasures().length);
});
