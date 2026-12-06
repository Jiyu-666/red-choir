/**
 * 混排谱面页生命周期：缺 canvas 2d 必须切文本兜底而非白屏、字号变化触发全量重排、
 * 滚动只画可视区、导入曲未确认声部时明确拒绝、canvas 可用时正确初始化。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { createScorePan } = require('../../miniprogram/subpackages/score/utils/scorebrowse.js');

const MP = path.join(__dirname, '..', '..', 'miniprogram');
const PAGE = path.join(MP, 'subpackages', 'score', 'workbench', 'workbench.js');
const branding = require(path.join(MP, 'config', 'branding.js'));

function fakeCtx() {
  const calls = [];
  const ctx = {};
  for (const m of ['save', 'restore', 'clearRect', 'translate', 'beginPath', 'moveTo',
    'lineTo', 'stroke', 'arc', 'fill', 'fillRect', 'fillText', 'scale']) {
    ctx[m] = (...args) => { calls.push({ m, args }); };
  }
  return { ctx, calls };
}

function canvasQuery(recorder) {
  const node = { width: 0, height: 0, getContext: () => recorder.ctx };
  const query = {
    in() { return this; },
    select() { return this; },
    fields() { return this; },
    exec(cb) { cb([{ node, width: 360, height: 520 }]); },
  };
  return { query, node };
}

function loadPage(wxStub) {
  let captured = null;
  global.wx = new Proxy(wxStub, {
    get(target, prop) { return prop in target ? target[prop] : undefined; },
  });
  global.getApp = () => ({ globalData: { branding } });
  global.Page = (config) => { captured = config; };
  delete require.cache[require.resolve(PAGE)];
  require(PAGE);
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };
  return page;
}

test('宿主没有 canvas 2d：branding 落地、切文本谱面、不白屏', () => {
  const page = loadPage({});
  assert.doesNotThrow(() => page.onLoad({ songId: 'demo-satb-warmup' }));
  assert.ok(page.data.branding, 'branding 必须先落地');
  assert.equal(page.data.title, '四声部练习曲');
  assert.equal(page.data.fallback, true);
  assert.ok(page.data.fallbackSystems.length > 0, '文本兜底必须有内容');
  assert.ok(page.data.notice.indexOf(branding.scorePage.canvasFallback) >= 0);
  assert.equal(page.data.violations, 0);
  assert.equal(page.data.columnCount, 13);
});

test('字号 ± 调整触发全量重排且不产生重叠', () => {
  const page = loadPage({});
  page.onLoad({ songId: 'demo-satb-warmup' });
  const before = page.data.contentHeight;
  const systemsBefore = page.data.systemCount;
  page.handleFontStep({ currentTarget: { dataset: { delta: 4 } } });
  assert.equal(page.data.fontSize, 32);
  assert.ok(page.data.contentHeight !== before, '版面高度必须随字号重算');
  assert.equal(page.data.violations, 0);
  assert.ok(page.data.systemCount >= systemsBefore);
  page.handleFontStep({ currentTarget: { dataset: { delta: -4 } } });
  assert.equal(page.data.fontSize, 28);
  assert.equal(page.data.contentHeight, before, '回到原字号应得到原版面');
  // 边界钳制
  for (let i = 0; i < 20; i++) page.handleFontStep({ currentTarget: { dataset: { delta: 4 } } });
  assert.equal(page.data.fontSize, page.data.fontMax);
});

test('导入曲未确认声部：给出可见提示，不静默画错声部', () => {
  const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
  const xml = readFileSync(path.join(__dirname, '..', '..', 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8');
  const model = songFromMusicXml(xml, { source: 'test' });
  const page = loadPage({
    getStorageSync: (key) => (key === 'song:' + model.id ? { fileBacked: false, model } : null),
  });
  assert.doesNotThrow(() => page.onLoad({ songId: model.id }));
  assert.equal(page.data.fallback, true);
  assert.ok(page.data.notice.indexOf(branding.scorePage.pendingMapping) >= 0);
  assert.equal(page.data.fallbackSystems.length, 0);
});

test('canvas 2d 可用：初始化上下文、绘制可视区、滚动触发重绘', () => {
  const recorder = fakeCtx();
  const { query, node } = canvasQuery(recorder);
  const page = loadPage({
    getWindowInfo: () => ({ windowWidth: 360, windowHeight: 720, pixelRatio: 2 }),
    createSelectorQuery: () => query,
  });
  page.onLoad({ songId: 'demo-jasmine-flower', role: 'A' });
  assert.equal(page.data.fallback, false);
  assert.equal(page.canvasNotice, '');
  assert.ok(page.ctx, '必须保存 2d 上下文');
  assert.equal(node.width, 720, '按 pixelRatio=2 设置画布像素');
  assert.equal(node.height, page.data.viewportHeight * 2, '画布像素高度使用当前工作台视口与像素比');
  assert.ok(page.data.viewportHeight >= 720 * 0.7);
  assert.ok(page.data.visibleInfo.length > 0);
  const drawn = recorder.calls.length;
  assert.ok(drawn > 0);
  const scrollTop = Math.min(200, page.data.maxScrollTop);
  assert.ok(scrollTop > 0);
  assert.doesNotThrow(() => page.handleScroll({ detail: { scrollTop } }));
  assert.ok(recorder.calls.length > drawn, '滚动应触发一次重绘');
  assert.ok(recorder.calls.some((c) => c.m === 'translate' && c.args[1] === -scrollTop));
});

test('scoreview redraws its mounted canvas when shown again', () => {
  const recorder = fakeCtx();
  const { query } = canvasQuery(recorder);
  const page = loadPage({ createSelectorQuery: () => query });
  page.onLoad({ songId: 'demo-jasmine-flower', role: 'A' });
  assert.equal(page.ctx, recorder.ctx);
  assert.equal(page.data.fallback, false);

  page.onHide();
  const draws = () => recorder.calls.filter(({ m }) => m === 'clearRect').length;
  const before = draws();
  page.onShow();
  assert.equal(draws(), before + 1);
});

test('touching to arrest a score glide suppresses that tap only', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const moves = [];
  const pan = createScorePan({ pause() {}, moveBy: (dy) => { moves.push(dy); }, commit() {} });
  const touch = (y) => ({ touches: [{ clientX: 20, clientY: y }] });
  pan.start(touch(200));
  now += 20;
  pan.move(touch(160));
  assert.equal(pan.end(), true);
  t.mock.timers.tick(16);
  assert.equal(moves.length, 2);
  assert.equal(pan.active, true);

  pan.start(touch(160));
  assert.equal(pan.active, false);
  assert.equal(pan.end(), true);
  t.mock.timers.tick(48);
  assert.equal(moves.length, 2);

  pan.start(touch(160));
  assert.equal(pan.end(), false);
});

test('canvas 节点不可用：保留文本谱面并说明环节', () => {
  const brokenQuery = {
    in() { return this; }, select() { return this; }, fields() { return this; },
    exec(cb) { cb([null]); },
  };
  const page = loadPage({ createSelectorQuery: () => brokenQuery });
  page.onLoad({ songId: 'demo-satb-warmup' });
  assert.equal(page.data.fallback, false);
  page.onReady();
  assert.equal(page.data.fallback, true);
  assert.ok(page.data.fallbackSystems.length > 0);
  assert.ok(page.data.notice.includes(branding.scorePage.canvasFallback));
});

test('onReady retries a missing canvas and uses the mounted node width', () => {
  const recorder = fakeCtx();
  const { query, node } = canvasQuery(recorder);
  let mounted = false;
  const page = loadPage({
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 720, pixelRatio: 2 }),
    createSelectorQuery: () => ({
      ...query,
      exec(cb) { cb(mounted ? [{ node, width: 328 }] : []); },
    }),
  });
  page.onLoad({ songId: 'demo-satb-warmup' });
  assert.equal(page.ctx, null);
  assert.equal(page.data.fallback, false);
  assert.equal(page.data.viewportWidth, 390);
  mounted = true;
  page.onReady();
  assert.equal(page.ctx, recorder.ctx);
  assert.equal(page.data.viewportWidth, 328);
  assert.equal(node.width, 656);
  assert.ok(recorder.calls.some(({ m }) => m === 'clearRect'));
});

test('scoreview touch panning, slider and jump to playing keep one reference feed active', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let gestureTime = 1000;
  t.mock.method(Date, 'now', () => gestureTime);
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: 'demo-jasmine-flower' } });
  try {
    await page.handlePreviewToggle();
    const feed = page.referenceFeed;
    const bottom = page.data.maxScrollTop;
    const css = readFileSync(path.join(MP, 'subpackages', 'score', 'workbench', 'workbench.wxss'), 'utf8');
    assert.doesNotMatch(css, /\.score-canvas\s*\{[^}]*pointer-events\s*:\s*none/);
    assert.ok(bottom > 8);
    const before = host.canvasCalls.length;
    page.handleScoreTouchStart({ touches: [{ x: 24, y: 340 }] });
    gestureTime += 20;
    page.handleScoreTouchMove({ touches: [{ x: 24, y: 60 }] });
    page.handleScoreTouchEnd();
    const top = Math.min(bottom, 280);
    assert.equal(page.scrollTop, top);
    assert.equal(page.data.scrollTopPx, top);
    assert.equal(page.data.sliderTop, top);
    assert.equal(page.data.autoFollow, false);
    assert.ok(host.canvasCalls.length > before);
    assert.equal(page._scorePan.active, true);
    const tapToken = page.scoreTapToken;
    await page.handleScoreTap({ detail: { xPx: 24, yPx: 60 } });
    assert.equal(page.scoreTapToken, tapToken);
    assert.equal(page.referenceFeed, feed);

    page.handleScoreSliderChanging({ detail: { value: bottom } });
    page.handleScoreSliderChange({ detail: { value: bottom } });
    assert.equal(page._scorePan.active, false);
    assert.ok(Number(page.data.browseMeasure) > 1);
    host.audio.currentTime = 0.1 + page.scoreData.measures[1].startSeconds + 0.05;
    t.mock.timers.tick(100);
    assert.equal(page.data.playingMeasureIndex, 1);
    assert.equal(page.scrollTop, bottom);
    page.handleJumpToPlaying();
    assert.equal(page.data.autoFollow, true);
    assert.ok(page.scrollTop < bottom);
    assert.equal(page.referenceFeed, feed);
    assert.equal(page.data.previewing, true);

    page.handleScoreTouchStart({ touches: [{ x: 24, y: 340 }] });
    page.handleScoreTouchMove({ touches: [{ x: 24, y: 300 }] });
    page.handleScoreTouchEnd();
    assert.equal(page._scorePan.active, true);
    page.onHide();
    assert.equal(page._scorePan.active, false);
    assert.equal(page.referenceFeed, null);
  } finally {
    page.unload();
    host.cleanup();
  }
});

test('reference preview falls back to synth when sample decoding fails', async () => {
  const host = createWxHost();
  host.bootApp();
  const page = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: 'demo-jasmine-flower' } });
  try {
    page.ensureAudioPlayer();
    page.referencePiano.ensureLoaded = async () => { throw new Error('sample decode timed out'); };
    await page.handleReference();
    assert.equal(page.data.previewing, true);
    assert.equal(page.data.audioNotice, page.data.ui.previewFallback);
    assert.equal(host.audio.buffers.length, 0);
    assert.equal(host.audio.tones[0].startTime, 0.1);
    page.stopReference();
    assert.equal(page.referenceFeed, null);
    assert.ok(host.audio.tones.every(({ stopTime }) => stopTime === 0));
  } finally {
    page.unload();
    host.cleanup();
  }
});
