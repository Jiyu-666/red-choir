/**
 * 四声部混排谱面的版面计算（纯函数、node 可测；不引用 wx / DOM / canvas）。
 *
 * 结构：一个「系统」(system) 里四个声部各占一组，组 = 五线谱行 + 简谱行，
 * 按 S/A/T/B 自上而下堆叠；同拍音符共用全局横坐标列（alignColumns）。
 * 长谱按 columnsPerSystem 拆成多个系统，页面只画可视区 ±1 屏（visibleRange）。
 *
 * 硬约束：上一组墨迹底 + 净距 ≤ 下一组墨迹顶；组内五线谱与简谱不得重叠。
 * 顶部留白考虑上加线、符干上凸、高八度点；底部留白考虑下加线、低八度点、
 * 减时线与附点。字号变化必须由 layoutScore 从头整体重排，禁止只缩放某一层。
 *
 * 比例来源（不另造一套）：
 *  - src/mixed/layoutpass.ts 自动版面常量，单位 tenths（10 tenths = 1 个线距）：
 *    AUTO_MIN_SLOT=22 / AUTO_END_PAD=16 / AUTO_NOTE_PAD=8。
 *  - src/engrave/jianpustyle.ts：数字墨迹高按字号推、八度点直径按墨迹高折半、
 *    小节线相对数字基线 −1em / +1/3em，本文件按同一「相对字号」口径折算。
 *
 * 显示约定：每个声部按自身音域的中位音级自动对齐到谱表中线（仅决定画在哪条线，
 * 不改音高、不改时间线、不替代谱号）。这样低声部不会因为用高音谱表基准而
 * 平白多出 6 条下加线。真正的谱号 / 调号 / Bravura 字形仍待平台实测后接入。
 *
 * 单位为相对像素（rpx 换算前的抽象单位），调用方按设备像素比统一缩放。
 */
const ROLES = ['S', 'A', 'T', 'B'];
const STAFF_LINES = 5;
const TENTHS_PER_SPACE = 10;
const AUTO_MIN_SLOT_TENTHS = 22;   // layoutpass.ts
const AUTO_END_PAD_TENTHS = 16;    // layoutpass.ts
const AUTO_NOTE_PAD_TENTHS = 8;    // layoutpass.ts
const REF_STEP_PITCH = 64;         // E4，高音谱表第一线（MIDI）
const LETTER_OF_PC = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6]; // 半音 → 自然音级 C..B

/** MIDI 音高 → 全音阶级数（以 E4 为 0；每 2 级 = 1 个线距）。升降号落到相邻自然音级。 */
function staffStepOf(pitch) {
  const p = Number.isFinite(pitch) ? Math.round(pitch) : REF_STEP_PITCH;
  const octave = Math.floor(p / 12) - 1;
  const pc = ((p % 12) + 12) % 12;
  return (octave * 7 + LETTER_OF_PC[pc]) - (4 * 7 + 2);
}

/** 中线对齐基准：让该声部音级中位数落在谱表第 3 线（相对级数 4）。 */
function centerRefStep(notes) {
  const steps = (notes || [])
    .map((n) => staffStepOf(n.pitch))
    .sort((a, b) => a - b);
  if (!steps.length) return 0;
  const mid = steps[Math.floor(steps.length / 2)];
  return 2 * Math.round((mid - 4) / 2);
}

/** 相对级数 → 上/下加线条数。谱表线在相对级数 0/2/4/6/8。 */
function ledgerLinesAbove(step) {
  return step >= 10 ? Math.floor(step / 2) - 4 : 0;
}
function ledgerLinesBelow(step) {
  return step < 0 ? Math.floor(-step / 2) : 0;
}

/**
 * 某组音符的排版极值。
 * notes: [{pitch, dotsAbove, dotsBelow, beams, augDot}]，refStep 由调用方给出。
 */
function roleMetrics(notes, refStep) {
  const ref = Number.isFinite(refStep) ? refStep : 0;
  let ledgerAbove = 0, ledgerBelow = 0, dotsAbove = 0, dotsBelow = 0;
  let beams = 0, augDots = 0, minStep = Infinity, maxStep = -Infinity;
  for (const n of notes || []) {
    const step = staffStepOf(n.pitch) - ref;
    minStep = Math.min(minStep, step);
    maxStep = Math.max(maxStep, step);
    ledgerAbove = Math.max(ledgerAbove, ledgerLinesAbove(step));
    ledgerBelow = Math.max(ledgerBelow, ledgerLinesBelow(step));
    dotsAbove = Math.max(dotsAbove, n.dotsAbove || 0);
    dotsBelow = Math.max(dotsBelow, n.dotsBelow || 0);
    beams = Math.max(beams, n.beams || 0);
    augDots = Math.max(augDots, n.augDot ? 1 : 0);
  }
  if (!notes || !notes.length) { minStep = 0; maxStep = 0; }
  return { ledgerAbove, ledgerBelow, dotsAbove, dotsBelow, beams, augDots, minStep, maxStep, noteCount: (notes || []).length };
}

/** 单组在给定字号下的上下留白需求。 */
function groupPadding(metrics, options) {
  const lineGap = options.lineGap;
  const dotHeight = options.dotHeight;
  const stemUp = lineGap * 2.2; // 符干上凸
  const padTop = metrics.ledgerAbove * lineGap + stemUp + metrics.dotsAbove * dotHeight * 2;
  // 下加线占用五线谱与简谱行之间的空；其余底部装饰落在简谱行内
  const padBottom = metrics.ledgerBelow * lineGap;
  return { padTop, padBottom, stemUp };
}

/**
 * 独立校验墨迹区间：相邻组净距、组内层次顺序。
 * 可被渲染层在拿到任意版面后调用；刻意构造的错误版面也必须能被检出。
 */
function checkOverlaps(groups, minGap) {
  const violations = [];
  const need = Number.isFinite(minGap) ? minGap : 0;
  for (const g of groups) {
    if (!(g.staffTop >= g.top)) violations.push({ type: 'staff-before-ink-top', role: g.role });
    if (!(g.jianpuTop >= g.staffBottom)) violations.push({ type: 'jianpu-overlaps-staff', role: g.role });
    if (!(g.bottom >= g.jianpuBottom)) violations.push({ type: 'ink-bottom-before-jianpu', role: g.role });
  }
  for (let i = 0; i < groups.length - 1; i++) {
    const a = groups[i], b = groups[i + 1];
    const gap = b.top - a.bottom;
    if (gap < need - 1e-6) {
      violations.push({ type: 'group-overlap', between: [a.role, b.role], gap, required: need });
    }
  }
  return violations;
}

/**
 * 单个系统内四组的纵向版面。
 * @param groups [{role, notes, refStep}] 顺序 S/A/T/B
 * @param options {fontSize, lineGap, groupGap, topMargin, jianpuGap}
 */
function layoutGroups(groups, options) {
  const opts = Object.assign({
    fontSize: 28,
    lineGap: 7,
    groupGap: 18,
    topMargin: 12,
    jianpuGap: 10,
  }, options || {});
  const dotHeight = Math.max(1, opts.fontSize * 0.07);
  const base = { ...opts, dotHeight };
  const staffHeight = (STAFF_LINES - 1) * opts.lineGap;
  const jianpuHeight = opts.fontSize * 1.4;
  const minGap = Math.max(opts.groupGap, opts.fontSize * 0.6);

  let cursor = opts.topMargin;
  const laid = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i] || {};
    const notes = g.notes || [];
    const refStep = Number.isFinite(g.refStep) ? g.refStep : centerRefStep(notes);
    const metrics = roleMetrics(notes, refStep);
    const { padTop, padBottom } = groupPadding(metrics, base);
    const top = cursor;                       // 本组墨迹最高点
    const staffTop = top + padTop;
    const staffBottom = staffTop + staffHeight;
    const jianpuTop = staffBottom + opts.jianpuGap + padBottom
      + metrics.dotsAbove * dotHeight * 2;
    const jianpuBottom = jianpuTop + jianpuHeight
      + metrics.dotsBelow * dotHeight * 2
      + metrics.beams * dotHeight
      + metrics.augDots * dotHeight;
    const bottom = jianpuBottom;             // 本组墨迹最低点
    const nextTop = bottom + minGap;
    laid.push({
      role: g.role || ROLES[i] || '?',
      label: g.label || g.role || ROLES[i] || '?',
      notes,
      refStep,
      metrics,
      padTop,
      padBottom,
      top,
      staffTop,
      staffBottom,
      jianpuTop,
      jianpuBottom,
      bottom,
      nextTop,
      height: bottom - top,
    });
    cursor = nextTop;
  }
  return {
    groups: laid,
    height: cursor - minGap + opts.topMargin,
    minGap,
    fontSize: opts.fontSize,
    lineGap: opts.lineGap,
    staffHeight,
    jianpuHeight,
    dotHeight,
    violations: checkOverlaps(laid, minGap),
  };
}

/** 同拍共用横坐标：四组音符的 startSeconds 量化后去重升序。 */
function alignColumns(groups, quantum) {
  const q = quantum || 0.001;
  const keys = new Set();
  for (const g of groups || []) {
    for (const n of g.notes || []) keys.add(Math.round((n.startSeconds || 0) / q));
  }
  return Array.from(keys).sort((a, b) => a - b).map((k) => k * q);
}

/** 时间 → 全局列号（二分查找 O(log C)，找不到返回 -1，并保持首个匹配下标的边界语义）。 */
function columnIndexOf(startSeconds, columns, quantum) {
  if (!columns || !columns.length) return -1;
  const q = quantum || 0.001;
  const key = Math.round((startSeconds || 0) / q);
  let lo = 0;
  let hi = columns.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const midKey = Math.round(columns[mid] / q);
    if (midKey === key) {
      found = mid;
      hi = mid - 1;
    } else if (midKey < key) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * 完整版面：列宽 → 每系统列数 → 逐系统按该系统的音符重新算四组间距。
 * 返回 systems / contentHeight / violations，供 canvas 渲染与 WXML 兜底共用。
 */
function layoutScore(groups, options) {
  const opts = Object.assign({
    fontSize: 28,
    lineGap: null,
    groupGap: 18,
    topMargin: 12,
    jianpuGap: 10,
    systemGap: null,
    leftLabel: 34,
    rightPad: 12,
    viewportWidth: 360,
    quantum: 0.001,
    columnsPerSystem: 0,
  }, options || {});
  const fontSize = opts.fontSize;
  const lineGap = Number.isFinite(opts.lineGap) ? opts.lineGap : Math.max(4, fontSize * 0.25);
  const systemGap = Number.isFinite(opts.systemGap) ? opts.systemGap : fontSize * 1.2;
  const slotMin = (AUTO_MIN_SLOT_TENTHS / TENTHS_PER_SPACE) * lineGap;
  const notePad = (AUTO_NOTE_PAD_TENTHS / TENTHS_PER_SPACE) * lineGap;
  const endPad = (AUTO_END_PAD_TENTHS / TENTHS_PER_SPACE) * lineGap;
  const columnWidth = Math.max(fontSize * 1.25, slotMin) + notePad;
  const usable = Math.max(columnWidth, opts.viewportWidth - opts.leftLabel - opts.rightPad - endPad);
  const perSystem = opts.columnsPerSystem > 0
    ? opts.columnsPerSystem
    : Math.max(1, Math.floor(usable / columnWidth));

  const columns = alignColumns(groups, opts.quantum);
  // 每个声部的中线基准按整曲音域算一次，跨系统保持一致
  const refs = (groups || []).map((g) => centerRefStep(g.notes));
  const systems = [];
  const violations = [];
  let cursor = opts.topMargin;

  const count = Math.max(1, columns.length);
  for (let start = 0; start < count; start += perSystem) {
    const slice = columns.slice(start, start + perSystem);
    const localGroups = (groups || []).map((g, gi) => ({
      role: g.role || ROLES[gi],
      label: g.label || g.role || ROLES[gi],
      refStep: refs[gi],
      notes: (g.notes || []).map((n) => ({
        ...n,
        column: columnIndexOf(n.startSeconds, columns, opts.quantum),
      })).filter((n) => n.column >= start && n.column < start + perSystem),
    }));
    const inner = layoutGroups(localGroups, {
      fontSize,
      lineGap,
      groupGap: opts.groupGap,
      topMargin: 0,
      jianpuGap: opts.jianpuGap,
    });
    // 组内坐标换到整页绝对坐标
    const abs = inner.groups.map((g) => ({
      ...g,
      top: g.top + cursor,
      staffTop: g.staffTop + cursor,
      staffBottom: g.staffBottom + cursor,
      jianpuTop: g.jianpuTop + cursor,
      jianpuBottom: g.jianpuBottom + cursor,
      bottom: g.bottom + cursor,
      nextTop: g.nextTop + cursor,
    }));
    const sys = {
      index: systems.length,
      startColumn: start,
      columnCount: slice.length,
      columns: slice,
      columnWidth,
      x0: opts.leftLabel,
      width: opts.leftLabel + slice.length * columnWidth + endPad,
      top: cursor,
      height: inner.height,
      groups: abs,
      minGap: inner.minGap,
      fontSize,
      lineGap,
      staffHeight: inner.staffHeight,
      jianpuHeight: inner.jianpuHeight,
      dotHeight: inner.dotHeight,
    };
    for (const v of checkOverlaps(abs, inner.minGap)) {
      violations.push({ system: sys.index, ...v });
    }
    systems.push(sys);
    cursor += inner.height + systemGap;
  }

  return {
    fontSize,
    lineGap,
    systemGap,
    columnWidth,
    columnsPerSystem: perSystem,
    columns,
    leftLabel: opts.leftLabel,
    systems,
    contentHeight: cursor - systemGap + opts.topMargin,
    violations,
  };
}

/**
 * 长谱只画可视区 ±1 屏：返回需要绘制的系统区间 [from, to)（左闭右开）。
 * 系统高度可不同（按各自音符极值算），因此按绝对 top/height 判定，不用等分近似。
 */
function visibleRange(score, scrollTop, viewportHeight, paddingScreens) {
  const pad = Number.isFinite(paddingScreens) ? paddingScreens : 1;
  const top = (scrollTop || 0) - pad * viewportHeight;
  const bottom = (scrollTop || 0) + (1 + pad) * viewportHeight;
  let from = score.systems.length;
  let to = 0;
  for (let i = 0; i < score.systems.length; i++) {
    const s = score.systems[i];
    if (s.top + s.height < top || s.top > bottom) continue;
    from = Math.min(from, i);
    to = Math.max(to, i + 1);
  }
  if (from >= to) return { from: 0, to: 0 };
  return { from, to };
}

function getScoreCoreSync() {
  try {
    return require('../layout.js');
  } catch (_) {
    return null;
  }
}

function loadScoreCore() {
  return Promise.resolve().then(() => require('../layout.js'));
}

function resolveDocArg(sourceOrDoc) {
  if (!sourceOrDoc) throw new Error('缺少 ScoreDoc');
  if (Array.isArray(sourceOrDoc.songs)) return sourceOrDoc;
  if (sourceOrDoc.doc && Array.isArray(sourceOrDoc.doc.songs)) return sourceOrDoc.doc;
  throw new Error('无效的 ScoreDoc');
}

function choirLayoutForFontSize(fontSize) {
  const fsVal = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 28;
  const k = Math.max(0.55, Math.min(2.0, fsVal / 28));
  return {
    staffMm: 7 * k,
    jianpuPt: 12 * k,
    layerGapMm: 2 * k,
    groupGapMm: 4 * k,
  };
}

function choirFocusPartIndices(source, role) {
  if (source?.partScope !== 'choir') return undefined;
  const parts = source.doc.songs[0].parts;
  return [Math.max(0, ROLES.indexOf(role)), ...parts.flatMap((part, index) =>
    source.pianoPartIds.includes(part.id) ? [index] : [])];
}

const MAX_FULL_LAYOUT_CACHE = 8;
const fullLayoutCache = new Map();
const objectIds = new WeakMap();
let nextObjectId = 1;

function getObjectId(obj) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return '0';
  let id = objectIds.get(obj);
  if (!id) {
    id = nextObjectId++;
    objectIds.set(obj, id);
  }
  return id;
}

function lruGet(cache, key) {
  if (!cache.has(key)) return undefined;
  const val = cache.get(key);
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function lruSet(cache, key, val, maxSize) {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, val);
  return val;
}

function serializeMapping(mapping) {
  if (!mapping || typeof mapping !== 'object') return 'null';
  const bindings = Array.isArray(mapping.bindings)
    ? mapping.bindings.map((b) => (b ? [
        b.role ?? '',
        b.partId ?? '',
        b.staff ?? '',
        b.voice ?? '',
        b.name ?? '',
        b.confirmed === true ? 1 : 0,
        b.allowUnison === true ? 1 : 0,
        b.notes ?? null,
        b.resolvedChoices ?? null,
      ] : null))
    : null;
  return JSON.stringify([mapping.version ?? '', mapping.revision ?? '', mapping.pianoPartIds ?? null, bindings]);
}

function fullLayoutCacheKey(core, sourceOrDoc, doc, opts, view, widthPt, heightPt, choirLayout, solfegeMode) {
  const parts = doc.songs?.[0]?.parts || [];
  const partsSig = parts.map((p) => `${p?.id ?? ''}:${p?.measures?.length ?? 0}`).join(',');
  const pianoIds = opts.pianoPartIds ?? sourceOrDoc?.pianoPartIds;
  const pianoSig = Array.isArray(pianoIds) ? pianoIds.join(',') : (pianoIds ? [...pianoIds].join(',') : 'undef');
  const marginsSig = Array.isArray(opts.marginsPt) ? opts.marginsPt.join(',') : 'default';
  const jianpuSig = Array.isArray(opts.jianpuParts) ? opts.jianpuParts.join(',') : (opts.jianpuParts ?? '');
  const focusSig = opts.focusPartIndices ? [...opts.focusPartIndices].join(',') : 'undef';
  const subVoicesSig = opts.subVoices && typeof opts.subVoices === 'object'
    ? ROLES.filter((r) => opts.subVoices[r] === 2).map((r) => `${r}:2`).join(',')
    : '';
  const hiddenSig = opts.hiddenParts ? [...opts.hiddenParts].sort((a, b) => a - b).join(',') : 'undef';
  const choirSig = [
    choirLayout?.staffMm ?? '',
    choirLayout?.jianpuPt ?? '',
    choirLayout?.layerGapMm ?? '',
    choirLayout?.groupGapMm ?? '',
  ].join(',');
  return [
    getObjectId(core),
    getObjectId(doc),
    sourceOrDoc?.songId ?? '',
    sourceOrDoc?.revision ?? '',
    sourceOrDoc?.partScope ?? '',
    sourceOrDoc?.isDraft ? 1 : 0,
    doc.isDraft ? 1 : 0,
    serializeMapping(sourceOrDoc?.mapping),
    partsSig,
    view,
    widthPt,
    heightPt === null ? 'scroll' : heightPt,
    Number.isFinite(opts.fontSize) ? opts.fontSize : 28,
    opts.pageMode ?? '',
    opts.scope ?? '',
    opts.role ?? '',
    solfegeMode,
    marginsSig,
    opts.override !== undefined ? Boolean(opts.override) : true,
    Boolean(opts.hideBarNumber),
    opts.staffSizeMm ?? '',
    opts.lyricPt ?? '',
    jianpuSig,
    pianoSig,
    opts.showPiano === undefined ? 'undef' : String(opts.showPiano),
    focusSig,
    subVoicesSig,
    opts.dynamicJianpuSpacing === undefined ? 'undef' : Boolean(opts.dynamicJianpuSpacing),
    choirSig,
    hiddenSig,
    opts.measureCtx ? getObjectId(opts.measureCtx) : 'null',
    Boolean(opts.snippet),
  ].join('|');
}

function layoutFullScoreWithCore(core, sourceOrDoc, options) {
  const opts = options || {};
  const doc = resolveDocArg(sourceOrDoc);
  const view = opts.view === 'staff' ? 'staff' : opts.view === 'jianpu' ? 'jianpu' : 'mixed';
  const widthPt = Number.isFinite(opts.widthPt)
    ? opts.widthPt
    : Math.max(240, Number.isFinite(opts.viewportWidth) ? opts.viewportWidth : 360);
  const heightPt = opts.heightPt !== undefined
    ? opts.heightPt
    : (opts.pageMode === 'paged' ? Math.max(360, opts.pageHeightPt || Math.round(widthPt * Math.SQRT2)) : null);
  const choirLayout = opts.choirLayout || choirLayoutForFontSize(opts.fontSize);
  const solfegeMode = opts.solfegeMode ?? sourceOrDoc?.solfegeMode ?? 'movable';

  const cacheKey = fullLayoutCacheKey(core, sourceOrDoc, doc, opts, view, widthPt, heightPt, choirLayout, solfegeMode);
  const hit = lruGet(fullLayoutCache, cacheKey);
  if (hit) return { ...hit };

  let jianpuVoiceByPart;
  if (opts.subVoices && typeof opts.subVoices === 'object') {
    const map = {};
    const docParts = doc.songs?.[0]?.parts || [];
    if (sourceOrDoc?.partScope === 'choir') {
      ROLES.forEach((role, idx) => {
        if (opts.subVoices[role] === 2) map[idx] = 2;
      });
    } else if (sourceOrDoc?.mapping?.bindings?.length) {
      for (const b of sourceOrDoc.mapping.bindings) {
        if (!b || opts.subVoices[b.role] !== 2) continue;
        const idx = docParts.findIndex((pt) => pt.id === b.partId);
        if (idx >= 0) map[idx] = 2;
      }
    }
    if (Object.keys(map).length) jianpuVoiceByPart = map;
  }

  const result = core.layoutChoirPages({
    doc,
    view,
    widthPt,
    heightPt,
    marginsPt: opts.marginsPt,
    override: opts.override !== undefined ? opts.override : true,
    hideBarNumber: opts.hideBarNumber || false,
    staffSizeMm: opts.staffSizeMm,
    lyricPt: opts.lyricPt,
    jianpuParts: opts.jianpuParts,
    solfegeMode,
    jianpuVoiceByPart,
    pianoPartIds: opts.pianoPartIds ?? sourceOrDoc?.pianoPartIds,
    showPiano: opts.showPiano,
    focusPartIndices: opts.focusPartIndices,
    dynamicJianpuSpacing: opts.dynamicJianpuSpacing,
    choirLayout,
    hiddenParts: opts.hiddenParts,
    measureCtx: opts.measureCtx || null,
    snippet: opts.snippet || false,
  });

  const laid = {
    ...result,
    measureHitTargets: result.measureHitTargets ?? result.pages.map(() => []),
    solfegeMode,
    fontSize: Number.isFinite(opts.fontSize) ? opts.fontSize : 28,
    viewportWidth: widthPt,
    pageMode: heightPt === null ? 'scroll' : 'paged',
    contentHeight: result.heightPt,
    violations: result.overlaps || [],
  };
  lruSet(fullLayoutCache, cacheKey, laid, MAX_FULL_LAYOUT_CACHE);
  return { ...laid };
}

function layoutFullScore(sourceOrDoc, options) {
  const core = getScoreCoreSync();
  if (!core) throw new Error('排版分包尚未加载，请先调用 loadScoreCore()');
  return layoutFullScoreWithCore(core, sourceOrDoc, options);
}

async function layoutFullScoreAsync(sourceOrDoc, options) {
  const core = await loadScoreCore();
  return layoutFullScoreWithCore(core, sourceOrDoc, options);
}

function checkPageOverlaps(placed, minGap) {
  const core = getScoreCoreSync();
  if (!core || typeof core.checkPageOverlaps !== 'function') return [];
  return core.checkPageOverlaps(placed, minGap);
}

module.exports = {
  ROLES,
  STAFF_LINES,
  AUTO_MIN_SLOT_TENTHS,
  AUTO_END_PAD_TENTHS,
  AUTO_NOTE_PAD_TENTHS,
  staffStepOf,
  centerRefStep,
  ledgerLinesAbove,
  ledgerLinesBelow,
  roleMetrics,
  groupPadding,
  checkOverlaps,
  layoutGroups,
  alignColumns,
  columnIndexOf,
  layoutScore,
  visibleRange,
  getScoreCoreSync,
  loadScoreCore,
  layoutFullScore,
  choirFocusPartIndices,
  layoutFullScoreAsync,
  layoutFullScoreWithCore,
  checkPageOverlaps,
  choirLayoutForFontSize,
};
