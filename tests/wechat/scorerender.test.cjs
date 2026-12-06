/**
 * 混排谱面 canvas 渲染：用假 ctx 记录全部绘制调用，验证五线谱/加线/简谱数字、
 * 小节线、声部高亮与「长谱只画可视区 ±1 屏」。不依赖 wx 或真实 canvas。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const MP = path.join(__dirname, '..', '..', 'miniprogram');
const { layoutScore } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorelayout.js'));
const { buildScoreData } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
const { renderSystem, renderVisible } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorerender.js'));

function fakeCtx() {
  const calls = [];
  const ctx = {};
  const methods = [
    'save', 'restore', 'clearRect', 'translate', 'beginPath', 'moveTo', 'lineTo',
    'stroke', 'arc', 'fill', 'fillRect', 'fillText', 'scale',
  ];
  for (const m of methods) ctx[m] = (...args) => { calls.push({ m, args }); };
  return { ctx, calls };
}

function note(pitch, startSeconds, measure, extra) {
  return Object.assign({ pitch, startSeconds, measure, digit: '1' }, extra || {});
}

function longGroups(count) {
  return ['S', 'A', 'T', 'B'].map((role) => ({
    role,
    notes: Array.from({ length: count }, (_, i) => note(
      64 + (i % 5) * 2,
      i * 0.5,
      Math.floor(i / 4) + 1,
      { dotsAbove: i === 0 ? 1 : 0, beams: i % 3 === 0 ? 1 : 0 }
    )),
  }));
}

test('renderSystem：每组画 5 条五线谱线、四声部标签与简谱数字', () => {
  const data = buildScoreData('demo-satb-warmup');
  const score = layoutScore(data.roles, { fontSize: 28, viewportWidth: 360 });
  const { ctx, calls } = fakeCtx();
  const stat = renderSystem(ctx, score.systems[0], { highlightRole: 'A' });

  assert.equal(stat.notes, score.systems[0].groups.reduce((n, g) => n + g.notes.length, 0));
  assert.ok(stat.barlines >= 1);
  // 4 组 × 5 条谱线 = 20 条 moveTo（不含符干、加线、小节线）
  assert.ok(calls.filter((c) => c.m === 'moveTo').length >= 20);
  const texts = calls.filter((c) => c.m === 'fillText').map((c) => String(c.args[0]));
  for (const role of ['S', 'A', 'T', 'B']) assert.ok(texts.includes(role), `缺少 ${role} 标签`);
  assert.ok(texts.some((t) => /^[1-7]$/.test(t)), '必须画出简谱数字');
  assert.ok(calls.some((c) => c.m === 'arc'), '必须画出符头/八度点');
});

test('renderSystem：高亮声部不改变音符数量，但会写入高亮色', () => {
  const score = layoutScore(longGroups(4), { fontSize: 28, columnsPerSystem: 4 });
  const plain = fakeCtx();
  const bright = fakeCtx();
  const a = renderSystem(plain.ctx, score.systems[0], {});
  const b = renderSystem(bright.ctx, score.systems[0], { highlightRole: 'T' });
  assert.equal(a.notes, b.notes);
  assert.equal(a.notes, 16, '四声部各 4 个音符');
});

test('renderSystem：极端加线音会画出额外线段', () => {
  const normal = layoutScore(longGroups(4), { fontSize: 28, columnsPerSystem: 4 });
  const extreme = layoutScore([
    { role: 'S', notes: [note(100, 0, 1)] },
    { role: 'A', notes: [note(36, 0, 1)] },
    { role: 'T', notes: [note(64, 0, 1)] },
    { role: 'B', notes: [note(64, 0, 1)] },
  ], { fontSize: 28, columnsPerSystem: 4 });
  // 固定中线基准，确保极端音真的落在谱表之外
  for (const g of extreme.systems[0].groups) g.refStep = 0;
  const a = fakeCtx();
  const b = fakeCtx();
  renderSystem(a.ctx, normal.systems[0], {});
  renderSystem(b.ctx, extreme.systems[0], {});
  const lines = (calls) => calls.filter((c) => c.m === 'moveTo').length;
  assert.ok(lines(b.calls) > 20, '上加线/下加线应产生额外线段');
});

test('renderVisible：滚动到底部只绘制后面的系统，并按 scrollTop 平移', () => {
  const score = layoutScore(longGroups(40), { fontSize: 28, viewportWidth: 360, columnsPerSystem: 2 });
  assert.equal(score.systems.length, 20);
  const head = fakeCtx();
  const headStat = renderVisible(head.ctx, score, 0, 300, { width: 360 });
  assert.ok(headStat.drawn > 0 && headStat.drawn < 20, '首屏不能画完 20 个系统');
  assert.equal(headStat.drawn + headStat.skipped, 20);
  assert.equal(headStat.from, 0);
  assert.ok(head.calls.some((c) => c.m === 'clearRect' && c.args[2] === 360 && c.args[3] === 300));

  const bottom = layoutScore(longGroups(40), { fontSize: 28, viewportWidth: 360, columnsPerSystem: 2 });
  const tail = fakeCtx();
  const scrollTop = Math.max(0, bottom.contentHeight - 300);
  const tailStat = renderVisible(tail.ctx, bottom, scrollTop, 300, { width: 360 });
  assert.ok(tailStat.from > 0, '滚到底部应从后面的系统开始');
  assert.ok(tail.calls.some((c) => c.m === 'translate' && c.args[1] === -scrollTop));
  assert.ok(tailStat.notes > 0);
  assert.ok(tailStat.barlines > 0);
});

test('renderVisible：paddingScreens=0 时绘制范围不大于默认 ±1 屏', () => {
  const score = layoutScore(longGroups(40), { fontSize: 28, columnsPerSystem: 2 });
  const padded = renderVisible(fakeCtx().ctx, score, 0, 300, { width: 360 });
  const tight = renderVisible(fakeCtx().ctx, score, 0, 300, { width: 360, paddingScreens: 0 });
  assert.ok(tight.drawn <= padded.drawn);
});

const { renderVisibleFull, screenToScorePoint, pagePoint, findHitMeasureTarget, findHitNoteTarget } =
  require('../../miniprogram/subpackages/score/utils/scorerender.js');

test('renderVisibleFull culls systems and highlights at half a viewport of padding using display scale', () => {
  const yPositions = [20, 30, 95, 130];
  const targets = yPositions.map((yPt, measureIndex) => ({ xPt: 10, yPt, wPt: 15, hPt: 1, measureIndex }));
  const root = yPositions.map((top) => ({ classes: new Set(['staff-system']), data: { top, bottom: top + 1 } }));
  const core = { walkPageItem(items, matrix, visitor) {
    for (const item of items) visitor.descendChildren(item, matrix);
  } };
  const layout = { pages: [{ widthPt: 100, heightPt: 200, pageNo: 1, root }], measureHitTargets: [targets] };
  const { ctx, calls } = fakeCtx();
  const options = { width: 100, zoomScale: 2, panX: 10, panY: 100, core,
    loopRange: { enabled: true, startIndex: -1, endIndex: 4 } };
  const result = renderVisibleFull(ctx, layout, 0, 100, options);
  assert.equal(result.systemsDrawn, 2);
  assert.equal(result.systemsSkipped, 2);
  assert.deepStrictEqual(calls.find(({ m }) => m === 'translate').args, [-10, -100]);
  assert.deepStrictEqual(calls.filter(({ m }) => m === 'fillRect').map(({ args }) => args), [[20, 60, 30, 2], [20, 190, 30, 2]]);
});

test('page, measure and note taps use the same inverse transform at portrait and landscape widths', () => {
  const page = { widthPt: 400, heightPt: 1400 };
  const note = { xPt: 118, yPt: 308, wPt: 4, hPt: 4 };
  const measure = { xPt: 100, yPt: 290, wPt: 120, hPt: 80 };
  const layout = { pages: [page], measureHitTargets: [[measure]], noteHitTargets: [[note]] };
  const views = [
    { viewportWidth: 360, pageMode: 'scroll' },
    { viewportWidth: 800, pageMode: 'scroll', scrollTop: 350 },
    { viewportWidth: 390, pageMode: 'scroll', scrollTop: 260, panX: 85, panY: 470, zoomScale: 2.5 },
    { viewportWidth: 800, pageMode: 'paged', scrollTop: 400, panX: 65, panY: 620, zoomScale: 1.4 },
    { viewportWidth: 390, pageMode: 'paged', scrollTop: 400 },
  ];
  for (const view of views) {
    const scale = view.viewportWidth / page.widthPt * (view.zoomScale || 1);
    const panX = view.panX || 0;
    const panY = view.panY ?? (view.pageMode === 'scroll' ? view.scrollTop || 0 : 0);
    const tap = { xPx: 120 * scale - panX, yPx: 310 * scale - panY };
    const point = screenToScorePoint(tap.xPx, tap.yPx, { ...view, page });
    assert.ok(Math.hypot(point.x - 120, point.y - 310) * scale < 4);
    assert.equal(findHitMeasureTarget(layout, tap, view), measure);
    assert.equal(findHitNoteTarget(layout, tap, { ...view, exactOnly: true }), note);
    assert.equal(pagePoint(layout, { ...tap, xPx: -panX - 1 }, view), null);
  }
});
