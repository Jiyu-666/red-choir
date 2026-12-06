'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const scoreLayout = require('../../miniprogram/utils/scorelayout.js');
const { resolveCanvasTapPoint } = require('../../miniprogram/utils/scorebrowse.js');

function openPractice(host, query = {}) {
  const page = host.loadPage('practice', { query });
  page.ready();
  return page;
}

const event = (dataset) => ({ currentTarget: { dataset } });
const parts = (page) => page.fullLayout.score.parts.map(({ pid }) => pid);

test('practice opens on the focused mixed score and locks layout controls during singing', (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const page = openPractice(host, { role: 'A' });
  t.after(() => page.unload());

  assert.equal(page.data.songTitle, '茉莉花');
  assert.equal(page.fullSource.songId, 'demo-jasmine-flower');
  assert.equal(page.data.scoreViewMode, 'mixed');
  assert.equal(page.data.solfegeMode, 'movable');
  assert.equal(page.data.mixedFallback, false);
  assert.equal(page.fullLayout.pageMode, 'scroll');
  assert.deepEqual(parts(page), ['choir-A']);
  assert.ok(page.fullLayout.noteHitTargets[0].some((hit) => hit.jpWPt > 0));
  assert.ok(host.canvasCalls.some(({ selector, m }) => selector === '#practice-score-canvas' && m === 'clearRect'));

  page.handleMixedSolfege(event({ mode: 'fixed' }));
  assert.equal(page.fullLayout.solfegeMode, 'fixed');
  page.handleMixedScope(event({ scope: 'all' }));
  assert.deepEqual(parts(page), ['choir-S', 'choir-A', 'choir-T', 'choir-B']);
  page.handleMixedPiano();
  assert.deepEqual(parts(page), ['choir-S', 'choir-A', 'choir-T', 'choir-B', 'Pno']);
  const layout = page.fullLayout;

  page.setData({ settingsLocked: true });
  page.handleMixedSolfege(event({ mode: 'movable' }));
  page.handleMixedScope(event({ scope: 'single' }));
  page.handleMixedPiano();
  page.handleScoreViewMode(event({ mode: 'jianpu' }));
  assert.equal(page.data.scoreViewMode, 'mixed');
  assert.equal(page.fullLayout, layout);

  page.setData({ settingsLocked: false });
  page.handleScoreViewMode(event({ mode: 'jianpu' }));
  assert.equal(page.data.scoreViewMode, 'jianpu');
  assert.equal(page.mixedCtx, null);
  assert.ok(page.data.scoreRows.length);
  page.handleScoreViewMode(event({ mode: 'mixed' }));
  assert.equal(page.data.scoreViewMode, 'mixed');
  assert.ok(page.mixedCtx);
  assert.equal(page.fullLayout.solfegeMode, 'fixed');
  page.handleMixedScope(event({ scope: 'single' }));
  assert.deepEqual(parts(page), ['choir-A', 'Pno']);
  page.handleMixedPiano();
  assert.deepEqual(parts(page), ['choir-A']);
});

test('scoreview passes solfege, scope and piano visibility into practice', (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const score = host.loadPage('scoreview', { query: { songId: 'demo-jasmine-flower', role: 'T' } });
  t.after(() => score.unload());
  score.handleDisplayScopeToggle();
  score.handleSolfegeChange(event({ mode: 'fixed' }));
  score.handlePractice();
  const query = Object.fromEntries(host.queryOf());
  assert.equal(query.solfegeMode, 'fixed');
  assert.equal(query.displayScope, 'single');
  assert.equal(query.includePiano, '1');

  const practice = openPractice(host, query);
  t.after(() => practice.unload());
  assert.equal(practice.data.scoreViewMode, 'mixed');
  assert.equal(practice.data.solfegeMode, 'fixed');
  assert.equal(practice.data.displayScope, 'single');
  assert.equal(practice.data.includePiano, true);
  assert.deepEqual(parts(practice), ['choir-T', 'Pno']);

  score.handlePianoToggle();
  score.handlePractice();
  assert.equal(host.queryOf().get('includePiano'), '0');
});

test('practice follows playback and loop jumps, drawing once per measure or scroll position', async (t) => {
  const host = createWxHost({ hasRecorder: false });
  t.after(() => host.cleanup());
  host.bootApp();
  const page = openPractice(host);
  t.after(() => page.unload());
  const draws = () => host.canvasCalls.filter(({ selector, m }) => selector === '#practice-score-canvas' && m === 'clearRect').length;
  const fills = [];
  const fillRect = page.mixedCtx.fillRect;
  page.mixedCtx.fillRect = function (...args) {
    fills.push({ color: this.fillStyle, args });
    return fillRect.apply(this, args);
  };
  const last = page.plan.measures.length - 1;
  const target = page.fullLayout.measureHitTargets[0].find((m) => m.measureIndex === last);
  const scale = page.mixedViewportWidth / page.fullLayout.pages[0].widthPt;
  const expectedTop = Math.min(page.data.mixedContentHeight - page.data.mixedViewportHeight, Math.round(target.yPt * scale - 24));

  const initial = draws();
  page.setStartMeasure(last);
  assert.equal(draws(), initial + 1);
  assert.ok(expectedTop > 0);
  assert.equal(page.data.mixedScrollTopPx, expectedTop);
  page.handleMixedScroll({ detail: { scrollTop: expectedTop } });
  assert.equal(page.mixedScrollTop, expectedTop);
  assert.equal(page.data.mixedAutoFollow, true);
  assert.equal(draws(), initial + 1);
  assert.ok(fills.some(({ color, args }) => color === 'rgba(192, 57, 43, 0.10)'
    && args[0] === target.xPt * scale && args[1] === target.yPt * scale));
  page.handleMixedScroll({ detail: { scrollTop: expectedTop } });
  page.setStartMeasure(last);
  assert.equal(draws(), initial + 1);

  page.updateLoop(2, last, true);
  assert.equal(draws(), initial + 2);
  assert.ok(fills.some(({ color, args }) => color === 'rgba(217, 119, 6, 0.08)'
    && args[0] === target.xPt * scale && args[1] === target.yPt * scale));
  await page.handleStart();
  assert.equal(page.data.activeMeasureIndex, 2);
  const at = page.planStartClock;
  host.audio.currentTime = at + page.plan.measures[last].startSeconds + 0.05;
  page.tick();
  assert.equal(page.data.activeMeasureIndex, last);
  const onLast = draws();
  host.audio.currentTime += 0.05;
  page.tick();
  assert.equal(draws(), onLast);
  host.audio.currentTime = at + page.plan.measures[last].endSeconds + 0.05;
  page.tick();
  assert.equal(page.data.activeMeasureIndex, 2);
  assert.equal(page.data.loopCount, 1);
  assert.equal(draws(), onLast + 1);
});

test('preview uses the shared practice cursor and releases its timer on stop', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const page = openPractice(host, { startMeasureIndex: '1' });
  t.after(() => page.unload());
  await page.handlePreview();
  assert.equal(page.data.previewing, true);
  const start = page.plan.measures[1];
  host.audio.currentTime = 0.1 + page.plan.measures[5].startSeconds - start.startSeconds + 0.1;
  t.mock.timers.tick(100);
  assert.equal(page.data.activeMeasureIndex, 5);
  assert.equal(host.audio.clicks.length, 0);
  page.stopPreview();
  assert.equal(page.previewFollowTimer, null);
  assert.equal(page.previewFeed, null);
  assert.equal(page.data.activeMeasureIndex, 1);
  assert.equal(page.data.activeMeasureId, 'm-1');
  assert.equal(page.data.currentMeasure, start.measure);
  assert.equal(page.data.currentBeat, 1);
  assert.equal(page.data.currentNoteKey, '');
  assert.equal(page.data.activeRestKey, '');
  assert.equal(page.data.progress, 0);
});

test('preview metronome follows the loop clock and can be toggled without stopping preview', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const page = openPractice(host, { loopA: '3', loopB: '3' });
  t.after(() => page.unload());
  const { startSeconds, endSeconds } = page.plan.measures[2];
  page.clicks = [
    { seconds: 0, down: false },
    { seconds: startSeconds, down: true },
    { seconds: endSeconds, down: false },
  ];
  page.toggleMetronome();
  await page.handlePreview();
  const clicks = host.audio.clicks;
  assert.equal(page.data.previewing, true);
  assert.equal(clicks.length, 1);
  assert.ok(Math.abs(clicks[0].at - 0.1) < 1e-8);

  const seam = 0.1 + (endSeconds - startSeconds);
  host.audio.currentTime = seam - 0.03;
  t.mock.timers.tick(100);
  assert.deepEqual(clicks.map(({ accent }) => accent), [true, true]);
  assert.ok(Math.abs(clicks[1].at - seam) < 1e-8);

  page.toggleMetronome();
  assert.equal(clicks[1]._oscRecord.stopTime, host.audio.currentTime);
  t.mock.timers.tick(100);
  assert.equal(clicks.length, 2);
  page.toggleMetronome();
  assert.equal(page.data.previewing, true);
  assert.equal(clicks.length, 3);
  assert.ok(Math.abs(clicks[2].at - seam) < 1e-8);

  const feed = page.previewFeed;
  page.stopPreview();
  assert.equal(page.previewFeed, null);
  assert.equal(clicks[2]._oscRecord.stopTime, host.audio.currentTime);
  host.audio.currentTime = seam + (endSeconds - startSeconds);
  feed.feed();
  assert.equal(clicks.length, 3);
});

test('canvas drag and scrub keep preview running while the user browses other measures', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let gestureTime = 1000;
  t.mock.method(Date, 'now', () => gestureTime);
  const host = createWxHost();
  host.bootApp();
  const page = openPractice(host, { displayScope: 'all', includePiano: '1' });
  try {
    await page.handlePreview();
    const css = readFileSync(path.join(__dirname, '../../miniprogram/pages/practice/practice.wxss'), 'utf8');
    assert.doesNotMatch(css, /\.mixed-canvas\s*\{[^}]*pointer-events\s*:\s*none/);

    const draws = host.canvasCalls.length;
    const bottom = page.data.mixedMaxScrollTop;
    assert.ok(bottom > 8);
    page.handleMixedTouchStart({ touches: [{ clientX: 20, clientY: 320 }] });
    page.handleMixedTouchMove({ touches: [{ clientX: 20, clientY: 316 }] });
    assert.equal(page.mixedScrollTop, 0);
    gestureTime += 20;
    page.handleMixedTouchMove({ touches: [{ clientX: 20, clientY: 40 }] });
    assert.equal(page.mixedScrollTop, Math.min(bottom, 280));
    assert.ok(host.canvasCalls.length > draws);
    gestureTime += 130;
    page.handleMixedTouchEnd();
    assert.equal(page.data.mixedScrollTopPx, page.mixedScrollTop);
    assert.equal(page.data.mixedSliderTop, page.mixedScrollTop);
    const probe = (page.mixedScrollTop + 28) * page.fullLayout.pages[0].widthPt / page.mixedViewportWidth;
    const visible = page.fullLayout.measureHitTargets[0].find(({ yPt, hPt }) => yPt <= probe && yPt + hPt >= probe);
    if (visible) assert.equal(page.data.mixedBrowseMeasure, visible.measureNumber || String(visible.measureIndex + 1));
    assert.equal(page.data.mixedAutoFollow, false);

    const tapToken = page._mixedTapToken;
    await page.handleMixedScoreTap({ detail: { x: 20, y: 40 } });
    assert.equal(page._mixedTapToken, tapToken);
    assert.equal(page.data.previewing, true);

    page.handleMixedSliderChanging({ detail: { value: bottom } });
    page.handleMixedSliderChange({ detail: { value: bottom } });
    assert.equal(page.data.mixedSliderTop, bottom);
    assert.ok(Number(page.data.mixedBrowseMeasure) > 1);
    assert.equal(page.data.mixedAutoFollow, false);
    host.audio.currentTime = 0.1 + page.plan.measures[1].startSeconds + 0.05;
    t.mock.timers.tick(100);
    assert.equal(page.data.activeMeasureIndex, 1);
    assert.equal(page.mixedScrollTop, bottom);
    page.handleResumeMixedFollow();
    assert.equal(page.data.mixedAutoFollow, true);
    assert.ok(page.mixedScrollTop < bottom);
    page.handleMixedScroll({ detail: { scrollTop: bottom } });
    assert.equal(page.data.mixedAutoFollow, false);
    assert.equal(page.data.mixedSliderTop, bottom);
    assert.equal(page.data.previewing, true);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('lead preview plays the piano intro and solo clears the rest banner on entry', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const host = createWxHost({ language: 'en_US' });
  host.bootApp();
  const page = openPractice(host);
  try {
    assert.equal(page.data.mixMode, 'lead');
    assert.ok(page.plan.notes[0].startSeconds > 2.5);
    const loading = page.handlePreview();
    assert.equal(page.data.phaseText, page.data.branding.practice.previewPreparing);
    await loading;
    assert.ok(host.audio.buffers.length > 0);
    assert.equal(host.audio.buffers[0].at, 0.1);
    page.stopPreview();

    page.handleMixChange(event({ mode: 'solo' }));
    const before = host.audio.buffers.length;
    page.toggleMetronome();
    await page.handlePreview();
    assert.equal(host.audio.buffers.length, before);
    assert.match(page.data.phaseText, /until m\.3.*piano intro/);
    assert.equal(host.audio.clicks[0].at, 0.1);
    host.audio.currentTime = 0.1 + page.plan.notes[0].startSeconds + 0.01;
    t.mock.timers.tick(100);
    assert.equal(page.data.phaseText, page.data.branding.practice.previewWithSamples);
    assert.equal(page._previewIntroUntil, null);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('sample preparation failure starts a synth preview and cancels its pending tones on stop', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = openPractice(host);
  try {
    page.piano.prepare = async () => { throw new Error('decode failed'); };
    await page.handlePreview();
    assert.equal(page.data.previewing, true);
    assert.equal(page.data.notice, page.data.branding.practice.previewFallback);
    assert.equal(host.audio.buffers.length, 0);
    assert.equal(host.audio.tones[0].startTime, 0.1);
    const feed = page.previewFeed;
    const scheduled = host.audio.tones.length;
    page.stopPreview();
    assert.equal(page.previewFeed, null);
    assert.ok(host.audio.tones.every(({ stopTime }) => stopTime === 0));
    host.audio.currentTime = 5;
    feed.feed();
    assert.equal(host.audio.tones.length, scheduled);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('practice redraws the same mixed score when shown again', (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const page = openPractice(host);
  t.after(() => page.unload());
  const draws = () => host.canvasCalls.filter(({ selector, m }) =>
    selector === '#practice-score-canvas' && m === 'clearRect').length;
  assert.ok(page._lastCanvasKey);
  page.hide();
  const before = draws();
  page.show();
  assert.equal(draws(), before + 1);
});

test('canvas tap coordinates resolve viewport, local and scrolled page points identically', () => {
  const rect = { left: 20, top: 100, width: 200, height: 100 };
  const scroll = { scrollLeft: 10, scrollTop: 300 };
  const expected = { xPx: 80, yPx: 90 };
  for (const tap of [
    { changedTouches: [{ clientX: 60, clientY: 130, x: 1, y: 1 }] },
    { changedTouches: [{ x: 40, y: 30 }] },
    { detail: { x: 70, y: 430 } },
  ]) {
    assert.deepEqual(resolveCanvasTapPoint(tap, rect, 400, 300, scroll), expected);
  }
  assert.deepEqual(resolveCanvasTapPoint({ detail: { x: 60, y: 130 } }, rect, 400, 300), expected);
});

test('practice falls back to Jianpu on missing canvas or a failed layout', (t) => {
  const host = createWxHost({ hasCanvas2d: false });
  t.after(() => host.cleanup());
  host.bootApp();
  const page = openPractice(host);
  t.after(() => page.unload());
  assert.equal(page.data.mixedFallback, true);
  assert.equal(page.mixedCtx, null);
  assert.ok(page.data.scoreRows.length);

  t.mock.method(scoreLayout, 'layoutFullScore', () => { throw new Error('layout failed'); });
  const failed = openPractice(host);
  t.after(() => failed.unload());
  assert.equal(failed.data.mixedFallback, true);
  assert.equal(failed.fullLayout, null);
  assert.deepEqual(failed.data.scoreRows, page.data.scoreRows);
});

test('practice redraws after the score subpackage becomes ready', async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const getCore = scoreLayout.getScoreCoreSync;
  let ready = false;
  let finish;
  t.mock.method(scoreLayout, 'getScoreCoreSync', () => ready ? getCore() : null);
  t.mock.method(scoreLayout, 'loadScoreCore', () => new Promise((resolve) => { finish = resolve; }));

  const page = openPractice(host);
  t.after(() => page.unload());
  assert.equal(page.data.mixedFallback, true);
  const pending = page._mixedCoreLoad;
  ready = true;
  finish();
  await pending;
  assert.equal(page.data.mixedFallback, false);
  assert.ok(page.fullLayout);
  assert.ok(page.mixedCtx);
});

test('a mixed score tap chooses the printed bar and identifies a pitched note', async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  host.bootApp();
  const page = openPractice(host);
  t.after(() => page.unload());
  const width = page.mixedViewportWidth;
  const height = page.data.mixedViewportHeight;
  const rect = { left: 16, top: 140, width: width - 20, height };
  host.stub.createSelectorQuery = () => {
    const query = {
      in: () => query,
      select(id) { assert.equal(id, '#practice-score-canvas'); return query; },
      fields(args) { assert.deepEqual(args, { rect: true, size: true }); return query; },
      exec(cb) { cb([rect]); },
    };
    return query;
  };
  const scale = width / page.fullLayout.pages[0].widthPt;
  const tap = (xPt, yPt) => page.handleMixedScoreTap({ changedTouches: [{
    clientX: rect.left + xPt * scale * rect.width / width,
    clientY: rect.top + yPt * scale - page.mixedScrollTop,
  }] });
  const rest = page.fullLayout.measureHitTargets[0].find((m) => m.measureIndex === 1);
  await tap(rest.xPt + rest.wPt / 2, rest.yPt + Math.min(4, rest.hPt / 2));
  assert.equal(page.data.startMeasureIndex, 1);
  assert.equal(page.data.tappedNoteHint, '');

  const note = page.fullLayout.noteHitTargets[0].find((hit) => hit.measureIndex === 2 && hit.midi === 69);
  assert.ok(note?.jpWPt);
  page.handleMixedScroll({ detail: { scrollTop: Math.max(0, note.jpYPt * scale - 80) } });
  const tones = host.audio.tones.length;
  const tapNote = () => tap(note.jpXPt + note.jpWPt / 2, note.jpYPt + note.jpHPt / 2);
  await tapNote();
  assert.equal(page.data.startMeasureIndex, 2);
  assert.equal(page.data.tappedNoteHint, 'A4 · 首调 3 (Mi) / 固定调 6 (La)');
  assert.ok(host.audio.tones.length > tones);
  page.clearTappedNoteHint();
  assert.equal(page.data.tappedNoteHint, '');
  const after = host.audio.tones.length;
  page.setData({ audioAvailable: false });
  await tapNote();
  assert.ok(page.data.tappedNoteHint);
  assert.equal(host.audio.tones.length, after);
});
