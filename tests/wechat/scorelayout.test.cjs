/**
 * M-A6 四声部混排版面：极端加线 / 八度点 / 减时线下的相邻组不重叠、
 * 同拍列对齐、字号变化整体重排、长谱 ±1 屏裁剪、内置曲与导入曲四声部装配。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { readFileSync } = require('node:fs');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const FIXTURE = readFileSync(path.join(ROOT, 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8');

const L = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorelayout.js'));
const { buildScoreData, buildFallbackSystems } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));

function note(pitch, startSeconds, extra) {
  return Object.assign({ pitch, startSeconds, measure: 1, digit: '1' }, extra || {});
}

test('staffStepOf：以 E4 为第一线的全音阶级换算', () => {
  assert.equal(L.staffStepOf(64), 0);   // E4 第一线
  assert.equal(L.staffStepOf(72), 5);   // C5 第三间
  assert.equal(L.staffStepOf(60), -2);  // C4 第一下加线
  assert.equal(L.staffStepOf(43), -12); // G2
  assert.equal(L.ledgerLinesAbove(10), 1);
  assert.equal(L.ledgerLinesAbove(12), 2);
  assert.equal(L.ledgerLinesBelow(-2), 1);
  assert.equal(L.ledgerLinesBelow(-4), 2);
});

test('roleMetrics：极高/极低音、八度点、减时线与附点都被计入留白', () => {
  const m = L.roleMetrics([
    note(100, 0, { dotsAbove: 2 }),
    note(30, 0.5, { dotsBelow: 3, beams: 2, augDot: true }),
  ], 0);
  assert.ok(m.ledgerAbove > 0, '高音应产生上加线');
  assert.ok(m.ledgerBelow > 0, '低音应产生下加线');
  assert.equal(m.dotsAbove, 2);
  assert.equal(m.dotsBelow, 3);
  assert.equal(m.beams, 2);
  assert.equal(m.augDots, 1);
  assert.equal(m.noteCount, 2);
  const pad = L.groupPadding(m, { lineGap: 7, dotHeight: 2 });
  assert.ok(pad.padTop > 7 * 2.2, '顶部留白必须包含加线与符干');
  assert.ok(pad.padBottom > 0, '下加线应占用五线谱与简谱之间的空');
});

test('layoutGroups：极端 fixture 下四组墨迹不重叠（硬约束）', () => {
  const groups = [
    { role: 'S', label: '女高音 S', refStep: 0, notes: [note(100, 0, { dotsAbove: 2 })] },
    { role: 'A', label: '女低音 A', refStep: 0, notes: [note(36, 0, { dotsBelow: 3, beams: 2, augDot: true })] },
    { role: 'T', label: '男高音 T', refStep: 0, notes: [note(88, 0)] },
    { role: 'B', label: '男低音 B', refStep: 0, notes: [note(40, 0, { dotsBelow: 2, beams: 3 })] },
  ];
  const layout = L.layoutGroups(groups, { fontSize: 28, lineGap: 7, groupGap: 18 });
  assert.equal(layout.groups.length, 4);
  assert.deepEqual(layout.violations, []);
  for (let i = 0; i < 4; i++) {
    const g = layout.groups[i];
    assert.ok(g.jianpuTop >= g.staffBottom, '简谱行不得压到本组五线谱');
    assert.ok(g.bottom >= g.jianpuBottom);
    if (i < 3) {
      const gap = layout.groups[i + 1].top - g.bottom;
      assert.ok(gap >= layout.minGap - 1e-6, `第 ${i}/${i + 1} 组净距不足：${gap}`);
    }
  }
  assert.ok(layout.groups[0].padTop > layout.groups[2].padTop, '上加线多的组顶部留白更大');
});

test('checkOverlaps：故意破坏墨迹区间时必须报出重叠（校验不是自证）', () => {
  const groups = [
    { role: 'S', label: 'S', refStep: 0, notes: [note(72, 0)] },
    { role: 'A', label: 'A', refStep: 0, notes: [note(64, 0)] },
  ];
  const layout = L.layoutGroups(groups, { fontSize: 28 });
  assert.deepEqual(layout.violations, []);
  const broken = JSON.parse(JSON.stringify(layout.groups));
  broken[0].bottom = broken[1].top + 10; // 上一组墨迹越过下一组顶部
  const found = L.checkOverlaps(broken, layout.minGap);
  assert.ok(found.some((v) => v.type === 'group-overlap' && v.between[0] === 'S'));
  broken[1].jianpuTop = broken[1].staffBottom - 1;
  assert.ok(L.checkOverlaps(broken, layout.minGap).some((v) => v.type === 'jianpu-overlaps-staff'));
});

test('alignColumns：四声部同拍共用同一列，浮点误差可容忍', () => {
  const groups = [
    { role: 'S', notes: [note(72, 0), note(74, 0.5), note(76, 1)] },
    { role: 'A', notes: [note(64, 0), note(65, 0.5), note(67, 1)] },
    { role: 'T', notes: [note(60, 0.0004), note(59, 1)] },
    { role: 'B', notes: [note(48, 0), note(48, 0.5)] },
  ];
  const columns = L.alignColumns(groups);
  assert.deepEqual(columns, [0, 0.5, 1]);
  assert.equal(L.columnIndexOf(0.0004, columns), 0);
  assert.equal(L.columnIndexOf(0.5, columns), 1);
  assert.equal(L.columnIndexOf(1, columns), 2);
});

test('layoutScore：内置示例曲拆成多系统，四组齐备、列号正确、无重叠', () => {
  const data = buildScoreData('demo-satb-warmup');
  const layout = L.layoutScore(data.roles, { fontSize: 28, viewportWidth: 360 });
  assert.equal(layout.columns.length, 13, '13 个不同起音时刻（12 拍 + 末小节长音）');
  assert.equal(layout.systems.length, 2, '360px 视口应拆成 2 个系统');
  assert.deepEqual(layout.violations, []);
  for (const sys of layout.systems) {
    assert.deepEqual(sys.groups.map((g) => g.role), ['S', 'A', 'T', 'B']);
    for (const g of sys.groups) {
      assert.ok(g.refStep !== undefined);
      for (const n of g.notes) {
        assert.ok(n.column >= sys.startColumn && n.column < sys.startColumn + sys.columnCount);
      }
    }
  }
  assert.ok(layout.contentHeight > layout.systems[0].height);
});

test('字号变化：整体重排而非局部缩放，且不引入重叠', () => {
  const data = buildScoreData('demo-satb-warmup');
  const small = L.layoutScore(data.roles, { fontSize: 20, viewportWidth: 360 });
  const large = L.layoutScore(data.roles, { fontSize: 44, viewportWidth: 360 });
  assert.deepEqual(small.violations, []);
  assert.deepEqual(large.violations, []);
  assert.ok(large.columnWidth > small.columnWidth);
  assert.ok(large.lineGap > small.lineGap);
  assert.ok(large.systems.length >= small.systems.length, '大字号应拆出更多系统');
  assert.ok(large.contentHeight > small.contentHeight);
  // 不是把小字号的结果按比例放大：每系统列数必须按新列宽重新计算
  assert.notEqual(large.columnsPerSystem, small.columnsPerSystem);
  assert.equal(L.layoutScore(data.roles, { fontSize: 28, viewportWidth: 360 }).contentHeight,
    L.layoutScore(data.roles, { fontSize: 28, viewportWidth: 360 }).contentHeight);
});

test('visibleRange：长谱只保留可视区 ±1 屏，滚动后切换到后面的系统', () => {
  const groups = ['S', 'A', 'T', 'B'].map((role) => ({
    role,
    notes: Array.from({ length: 40 }, (_, i) => note(64 + (i % 5) * 2, i * 0.5, { measure: Math.floor(i / 4) + 1 })),
  }));
  const layout = L.layoutScore(groups, { fontSize: 28, viewportWidth: 360, columnsPerSystem: 2 });
  assert.equal(layout.systems.length, 20);
  assert.deepEqual(layout.violations, []);
  const head = L.visibleRange(layout, 0, 300, 1);
  assert.equal(head.from, 0);
  assert.ok(head.to > 0 && head.to < 20, '首屏不能一次画完 20 个系统');
  const tight = L.visibleRange(layout, 0, 300, 0);
  assert.ok(tight.to - tight.from <= head.to - head.from, '关掉 ±1 屏预取后绘制范围应更小');
  const tail = L.visibleRange(layout, layout.contentHeight - 300, 300, 1);
  assert.ok(tail.from > head.from, '滚到底部应绘制后面的系统');
});

test('buildScoreData：内置示例曲四声部装配与简谱显示要素', () => {
  const data = buildScoreData('demo-satb-warmup');
  assert.equal(data.roles.length, 4);
  assert.deepEqual(data.roles.map((r) => r.role), ['S', 'A', 'T', 'B']);
  assert.equal(data.roles[0].notes.length, 13);
  assert.equal(data.roles[0].notes[0].digit, '1');
  assert.equal(data.roles[0].notes[0].dotsAbove, 1, 'C5 高八度应带一个上点');
  assert.ok(data.roles[3].notes[0].dotsBelow >= 1, 'C3 低八度应带下点');
  // 同拍对齐的前提：四个声部的起音时刻集合一致
  const times = data.roles.map((r) => r.notes.map((n) => n.startSeconds).join(','));
  assert.equal(new Set(times).size, 1);
});

test('buildScoreData：导入曲（vendor compilePerformance）也能出四声部总谱', () => {
  const model = songFromMusicXml(FIXTURE, { source: 'test' });
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = model.lanes.find((l) => l.partId === role);
    return Object.assign({}, lane, { role, name: role, confirmed: true });
  });
  const confirmed = confirmMapping(model, bindings);
  const previous = global.wx;
  global.wx = {
    getStorageSync: (key) => (key === 'song:' + confirmed.id ? { fileBacked: false, model: confirmed } : null),
  };
  try {
    const data = buildScoreData(confirmed.id);
    assert.equal(data.roles.length, 4);
    assert.ok(data.roles.every((r) => r.notes.length > 0), '四声部都必须有音符');
    assert.equal(data.measureCount, 1);
    const layout = L.layoutScore(data.roles, { fontSize: 28, viewportWidth: 360 });
    assert.deepEqual(layout.violations, []);
  } finally {
    global.wx = previous;
  }
});

test('buildScoreData：导入曲未确认声部时明确拒绝，不静默画错声部', () => {
  const model = songFromMusicXml(FIXTURE, { source: 'test' });
  const previous = global.wx;
  global.wx = {
    getStorageSync: (key) => (key === 'song:' + model.id ? { fileBacked: false, model } : null),
  };
  try {
    assert.throws(() => buildScoreData(model.id), (err) => err.code === 'SCORE_MAPPING_REQUIRED');
  } finally {
    global.wx = previous;
  }
});

test('buildFallbackSystems：canvas 不可用时文本兜底保留全部音符', () => {
  const data = buildScoreData('demo-satb-warmup');
  const layout = L.layoutScore(data.roles, { fontSize: 28, viewportWidth: 360 });
  const systems = buildFallbackSystems(layout);
  assert.equal(systems.length, layout.systems.length);
  const total = systems.reduce((sum, s) => sum + s.rows.reduce((n, r) => n + r.cells.length, 0), 0);
  assert.equal(total, data.roles.reduce((n, r) => n + r.notes.length, 0));
  assert.ok(systems[0].rows.every((r) => r.role && r.label));
  assert.ok(systems[0].rows[0].cells[0].text.length > 0);
});
