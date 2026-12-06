/**
 * 四声部混排谱面的 canvas 2d 渲染（纯 ctx 调用、不引用 wx，node 可用假 ctx 测）。
 *
 * 当前用矢量几何画符头 / 符干 / 加线 / 小节线，简谱数字用系统字体绘制；
 * **未接入 Bravura / SMuFL 字形**（wx.loadFontFace 本地路径与 measureText 可行性
 * 属于 M-A1 待实测项，不假造成功）。谱号、调号、临时记号字形因此暂不绘制，
 * 升降号以简谱数字前缀文本表示。
 */
const {
  STAFF_LINES,
  staffStepOf,
  ledgerLinesAbove,
  ledgerLinesBelow,
  visibleRange,
  getScoreCoreSync,
} = require('./scorelayout.js');

const COLORS = {
  ink: '#2b2b2b',
  staff: '#c9bdb1',
  label: '#8a6d5a',
  bar: '#7a6a5c',
  highlight: '#c0392b',
};

function setFont(ctx, size, bold) {
  ctx.font = (bold ? 'bold ' : '') + Math.round(size) + 'px sans-serif';
}

function barline(ctx, x, top, bottom, double) {
  ctx.strokeStyle = COLORS.bar;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, top);
  ctx.lineTo(x, bottom);
  if (double) {
    ctx.moveTo(x + 3, top);
    ctx.lineTo(x + 3, bottom);
  }
  ctx.stroke();
}

/** 画一个系统：四组（五线谱行 + 简谱行）纵向堆叠，同拍共用横坐标。 */
function renderSystem(ctx, system, options) {
  const opts = options || {};
  const fontSize = system.fontSize;
  const lineGap = system.lineGap;
  const x0 = system.x0;
  const columnWidth = system.columnWidth;
  const staffRight = x0 + Math.max(1, system.columnCount) * columnWidth;
  const groups = system.groups || [];
  if (!groups.length) return { notes: 0, barlines: 0 };

  const staffTop = groups[0].staffTop;
  const staffBottom = groups[groups.length - 1].staffBottom;

  ctx.save();
  // 系统编号
  ctx.fillStyle = COLORS.label;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  setFont(ctx, fontSize * 0.42, false);
  ctx.fillText(String(system.index + 1), 2, staffTop - fontSize * 0.8);

  // 小节线：按任一声部在该列的 measure 变化判界，右侧画终止线
  const measureByColumn = new Map();
  for (const g of groups) {
    for (const n of g.notes) {
      if (!measureByColumn.has(n.column)) measureByColumn.set(n.column, n.measure);
    }
  }
  let previousMeasure = null;
  let barlines = 0;
  for (let i = 0; i < system.columnCount; i++) {
    const measure = measureByColumn.get(system.startColumn + i);
    if (measure !== undefined && previousMeasure !== null && measure !== previousMeasure) {
      barline(ctx, x0 + i * columnWidth, staffTop, staffBottom, false);
      barlines += 1;
    }
    if (measure !== undefined) previousMeasure = measure;
  }
  barline(ctx, staffRight, staffTop, staffBottom, true);
  barlines += 1;

  let noteCount = 0;
  for (const g of groups) {
    const highlighted = opts.highlightRole && opts.highlightRole === g.role;
    // 声部标签
    ctx.fillStyle = highlighted ? COLORS.highlight : COLORS.label;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    setFont(ctx, fontSize * 0.5, highlighted);
    ctx.fillText(g.role, 2, (g.staffTop + g.staffBottom) / 2);

    // 五线谱五条线
    ctx.strokeStyle = COLORS.staff;
    ctx.lineWidth = Math.max(0.8, lineGap * 0.12);
    ctx.beginPath();
    for (let k = 0; k < STAFF_LINES; k++) {
      const y = g.staffTop + k * lineGap;
      ctx.moveTo(x0, y);
      ctx.lineTo(staffRight, y);
    }
    ctx.stroke();

    const digitY = g.jianpuTop + (system.jianpuHeight || fontSize * 1.4) * 0.55;
    for (const n of g.notes) {
      const localColumn = n.column === undefined ? 0 : n.column - system.startColumn;
      const x = x0 + localColumn * columnWidth + columnWidth / 2;
      const rel = staffStepOf(n.pitch) - g.refStep;
      const y = g.staffBottom - rel * (lineGap / 2);
      const headRadius = lineGap * 0.46;

      // 上加线 / 下加线
      const above = ledgerLinesAbove(rel);
      const below = ledgerLinesBelow(rel);
      if (above || below) {
        ctx.strokeStyle = COLORS.ink;
        ctx.lineWidth = Math.max(0.8, lineGap * 0.14);
        ctx.beginPath();
        for (let k = 1; k <= above; k++) {
          const ly = g.staffTop - k * lineGap;
          ctx.moveTo(x - headRadius * 1.8, ly);
          ctx.lineTo(x + headRadius * 1.8, ly);
        }
        for (let k = 1; k <= below; k++) {
          const ly = g.staffBottom + k * lineGap;
          ctx.moveTo(x - headRadius * 1.8, ly);
          ctx.lineTo(x + headRadius * 1.8, ly);
        }
        ctx.stroke();
      }

      // 符头 + 符干（低音朝下、高音朝上，与网页端 noteStem 的方向语义一致）
      ctx.fillStyle = COLORS.ink;
      ctx.beginPath();
      ctx.arc(x, y, headRadius, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = COLORS.ink;
      ctx.lineWidth = Math.max(0.8, lineGap * 0.14);
      ctx.beginPath();
      const stemX = x + (rel < 4 ? headRadius : -headRadius);
      ctx.moveTo(stemX, y);
      ctx.lineTo(stemX, y + (rel < 4 ? -lineGap * 2.2 : lineGap * 2.2));
      ctx.stroke();

      // 简谱数字（含升降号前缀）
      ctx.fillStyle = highlighted ? COLORS.highlight : COLORS.ink;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      setFont(ctx, fontSize, true);
      ctx.fillText((n.accidental || '') + (n.digit || '0'), x, digitY);

      // 高 / 低八度点
      const dotRadius = Math.max(1, fontSize * 0.045);
      for (let k = 0; k < (n.dotsAbove || 0); k++) {
        ctx.beginPath();
        ctx.arc(x, digitY - fontSize * 0.62 - k * dotRadius * 2.6, dotRadius, 0, Math.PI * 2);
        ctx.fill();
      }
      for (let k = 0; k < (n.dotsBelow || 0); k++) {
        ctx.beginPath();
        ctx.arc(x, digitY + fontSize * 0.62 + k * dotRadius * 2.6, dotRadius, 0, Math.PI * 2);
        ctx.fill();
      }

      // 减时线（画在数字下方，层数即时值线数）
      for (let k = 0; k < (n.beams || 0); k++) {
        ctx.fillRect(x - fontSize * 0.32, digitY + fontSize * 0.62 + k * lineGap * 0.36,
          fontSize * 0.64, Math.max(1, fontSize * 0.05));
      }
      // 延音横线
      for (let k = 0; k < (n.dashes || 0); k++) {
        ctx.fillRect(x + fontSize * 0.42 + k * fontSize * 0.22, digitY,
          fontSize * 0.16, Math.max(1, fontSize * 0.05));
      }
      // 附点
      if (n.augDot) {
        ctx.beginPath();
        ctx.arc(x + fontSize * 0.46, digitY + fontSize * 0.24, dotRadius, 0, Math.PI * 2);
        ctx.fill();
      }
      noteCount += 1;
    }
  }
  ctx.restore();
  return { notes: noteCount, barlines };
}

/**
 * 只画可视区 ±1 屏。canvas 覆盖视口，靠 translate(-scrollTop) 把绝对版面坐标
 * 映射到屏幕；返回绘制/跳过系统数，便于真机排查与单测断言。
 */
function renderVisible(ctx, score, scrollTop, viewportHeight, options) {
  const opts = options || {};
  const width = opts.width || (score.systems[0] ? score.systems[0].width : 360);
  const { zoomScale = 1, panX = 0, panY = scrollTop || 0 } = opts;
  const range = visibleRange(score, panY / zoomScale, viewportHeight / zoomScale, opts.paddingScreens);
  ctx.save();
  if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, width, viewportHeight);
  ctx.translate(-panX || 0, -panY || 0);
  if (zoomScale !== 1) ctx.scale(zoomScale, zoomScale);
  let notes = 0;
  let barlines = 0;
  for (let i = range.from; i < range.to; i++) {
    const stat = renderSystem(ctx, score.systems[i], opts);
    notes += stat.notes;
    barlines += stat.barlines;
  }
  ctx.restore();
  return {
    from: range.from,
    to: range.to,
    drawn: range.to - range.from,
    skipped: score.systems.length - (range.to - range.from),
    notes,
    barlines,
  };
}

function matOf(item) {
  const a = item.matrix && item.matrix.mat ? item.matrix.mat : [1, 0, 0, 0, 1, 0];
  return [a[0], a[3], a[1], a[4], a[2], a[5]];
}

function concatMat(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function applyX(m, x, y) {
  return m[0] * x + m[2] * y + m[4];
}

function applyY(m, x, y) {
  return m[1] * x + m[3] * y + m[5];
}

function scaleOfMat(m) {
  return Math.hypot(m[0], m[1]) || 1;
}

function argbCss(argb, fallback) {
  if (typeof argb !== 'number') return fallback || COLORS.ink;
  const a = (argb >>> 24) & 0xff;
  const r = (argb >>> 16) & 0xff;
  const g = (argb >>> 8) & 0xff;
  const b = argb & 0xff;
  if (a === 0xff) return `rgb(${r},${g},${b})`;
  return `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`;
}

function isHighlightedChoirLabel(text, highlightRole) {
  if (!highlightRole || !text) return false;
  return text === highlightRole || text.indexOf(highlightRole + ' · ') === 0;
}

function noteBoxes(target) {
  const boxes = [[target.xPt, target.yPt, target.wPt, target.hPt]];
  if (Number.isFinite(target.jpXPt)) boxes.push([target.jpXPt, target.jpYPt, target.jpWPt, target.jpHPt]);
  return boxes;
}

function screenToScorePoint(tapX, tapY, viewTransform) {
  const { panX = 0, panY, scrollTop = 0, zoomScale = 1, viewportWidth,
    pageWidthPt = viewTransform.page?.widthPt, pageMode } = viewTransform;
  const scale = viewportWidth / pageWidthPt * zoomScale;
  const effectivePanX = Number.isFinite(panX) ? panX : 0;
  const effectivePanY = Number.isFinite(panY) ? panY : (pageMode === 'paged' ? 0 : scrollTop || 0);
  return { x: (tapX + effectivePanX) / scale, y: (tapY + effectivePanY) / scale,
    scale, panX: effectivePanX, panY: effectivePanY, zoomScale };
}

function pagePoint(fullLayout, tap, options = {}) {
  const pages = fullLayout?.pages || [];
  const paged = (options.pageMode || fullLayout?.pageMode) === 'paged';
  const index = paged ? options.pageIndex ?? 0 : 0;
  const page = pages[index];
  if (!page || !Number.isFinite(tap?.xPx) || !Number.isFinite(tap?.yPx)) return null;
  const { x, y } = screenToScorePoint(tap.xPx, tap.yPx, {
    ...options, pageWidthPt: page.widthPt, pageMode: paged ? 'paged' : 'scroll',
    viewportWidth: options.viewportWidth || fullLayout.viewportWidth || page.widthPt,
  });
  if (!(x >= 0 && x <= page.widthPt && y >= 0 && y <= page.heightPt)) return null;
  return { index, x, y };
}

function findHitMeasureTarget(fullLayout, tap, options = {}) {
  const point = pagePoint(fullLayout, tap, options);
  if (!point) return null;
  const { index, x, y } = point;
  return (fullLayout.measureHitTargets?.[index] || []).find((target) =>
    x >= target.xPt && x < target.xPt + target.wPt &&
    y >= target.yPt && y <= target.yPt + target.hPt) || null;
}

function findHitNoteTarget(fullLayout, tap, options = {}) {
  const point = pagePoint(fullLayout, tap, options);
  if (!point) return null;
  const { index, x, y } = point;

  let exact = null;
  let nearest = null;
  let exactDistance = Infinity;
  let nearestDistance = 22 ** 2;
  for (const target of fullLayout.noteHitTargets?.[index] || []) {
    for (const [left, top, width, height] of noteBoxes(target)) {
      const distance = (x - left - width / 2) ** 2 + (y - top - height / 2) ** 2;
      if (x >= left && x <= left + width && y >= top && y <= top + height && distance < exactDistance) {
        exact = target;
        exactDistance = distance;
      }
      if (distance < nearestDistance || (distance === nearestDistance && !nearest)) {
        nearest = target;
        nearestDistance = distance;
      }
    }
  }
  return exact || (options.exactOnly ? null : nearest);
}

function drawSelectedNote(ctx, target, scale, offX, offY) {
  ctx.save();
  ctx.fillStyle = 'rgba(211, 138, 52, 0.25)';
  for (const [left, top, width, height] of noteBoxes(target)) {
    const x = left * scale + offX - 3;
    const y = top * scale + offY - 3;
    const w = width * scale + 6;
    const h = height * scale + 6;
    const r = 3;
    if (typeof ctx.quadraticCurveTo !== 'function') {
      ctx.fillRect(x, y, w, h);
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.fill();
  }
  ctx.restore();
}

const compiledPathsByTracer = new WeakMap(); // traceFn -> Map<d, number[]>
const MAX_COMPILED_PATHS = 256;

function compileSvgPath(d, traceFn) {
  let cache = compiledPathsByTracer.get(traceFn);
  if (!cache) {
    cache = new Map();
    compiledPathsByTracer.set(traceFn, cache);
  }
  let cmds = cache.get(d);
  if (cmds) return cmds;
  cmds = [];
  traceFn(d, {
    moveTo(x, y) { cmds.push(0, x, y); },
    lineTo(x, y) { cmds.push(1, x, y); },
    bezierCurveTo(x1, y1, x2, y2, x, y) { cmds.push(2, x1, y1, x2, y2, x, y); },
    closePath() { cmds.push(3); },
  });
  if (cache.size >= MAX_COMPILED_PATHS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(d, cmds);
  return cmds;
}

/**
 * 将布局页面树（PageItem）直接绘制到 Canvas 2D（零 wx.loadFontFace 依赖）：
 * SMuFL 记号走 Bravura/BravuraText 预提取轮廓 M/L/C/Z，其余线条/曲线/文本原样绘制。
 */
function renderPageToCanvas(ctx, page, options) {
  const opts = options || {};
  const core = opts.core || getScoreCoreSync();
  if (!core) throw new Error('排版分包尚未加载，无法渲染五线谱页');
  if (!page || !page.root) {
    return { lines: 0, paths: 0, smuflGlyphs: 0, texts: 0, systemsDrawn: 0, systemsSkipped: 0 };
  }

  const hasBezier = typeof ctx.bezierCurveTo === 'function';
  const hasClose = typeof ctx.closePath === 'function';

  const displayScale = Number.isFinite(opts.displayScale) ? opts.displayScale : 1;
  const ptPerUnit = (page.geometry && page.geometry.ptPerUnit) || 1;
  const k = ptPerUnit * displayScale;
  const offX = opts.offsetX || 0;
  const offY = opts.offsetY || 0;
  const baseMat = [k, 0, 0, k, offX, offY];
  if (opts.selectedNote?.pageNo === page.pageNo) {
    drawSelectedNote(ctx, opts.selectedNote, displayScale, offX, offY);
  }

  const hasCull = Number.isFinite(opts.cullTop) && Number.isFinite(opts.cullBottom);
  const cullTop = hasCull ? opts.cullTop : -Infinity;
  const cullBottom = hasCull ? opts.cullBottom : Infinity;
  const cullMargin = Number.isFinite(opts.cullMargin) ? opts.cullMargin : 90;

  const stats = {
    lines: 0,
    paths: 0,
    smuflGlyphs: 0,
    texts: 0,
    systemsDrawn: 0,
    systemsSkipped: 0,
  };

  const visitor = {
    descend(it, parent) {
      return concatMat(parent, matOf(it));
    },
    descendChildren(it, m) {
      if (hasCull && it.classes && it.classes.has('staff-system') && it.data) {
        const yTop = applyY(m, 0, it.data.top) - cullMargin;
        const yBot = applyY(m, 0, it.data.bottom) + cullMargin;
        if (yBot < cullTop || yTop > cullBottom) {
          stats.systemsSkipped += 1;
          return false;
        }
        stats.systemsDrawn += 1;
      }
      return true;
    },
    line(it, m) {
      const x1 = applyX(m, it.p0.x, it.p0.y);
      const y1 = applyY(m, it.p0.x, it.p0.y);
      const x2 = applyX(m, it.p1.x, it.p1.y);
      const y2 = applyY(m, it.p1.x, it.p1.y);
      ctx.strokeStyle = argbCss(it.strokeColor, COLORS.ink);
      ctx.lineWidth = Math.max(0.5, (it.strokeWidth || 1) * scaleOfMat(m));
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      stats.lines += 1;
    },
    path(it, m) {
      const segs = it.segs || [];
      if (!segs.length) return;
      ctx.beginPath();
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        const pts = seg.pts || [];
        if (seg.op === 'M' && pts.length >= 2) {
          ctx.moveTo(applyX(m, pts[0], pts[1]), applyY(m, pts[0], pts[1]));
        } else if (seg.op === 'L' && pts.length >= 2) {
          ctx.lineTo(applyX(m, pts[0], pts[1]), applyY(m, pts[0], pts[1]));
        } else if (seg.op === 'C' && pts.length >= 6) {
          if (typeof ctx.bezierCurveTo === 'function') {
            ctx.bezierCurveTo(
              applyX(m, pts[0], pts[1]),
              applyY(m, pts[0], pts[1]),
              applyX(m, pts[2], pts[3]),
              applyY(m, pts[2], pts[3]),
              applyX(m, pts[4], pts[5]),
              applyY(m, pts[4], pts[5]),
            );
          } else {
            ctx.lineTo(applyX(m, pts[4], pts[5]), applyY(m, pts[4], pts[5]));
          }
        } else if (seg.op === 'Z') {
          if (typeof ctx.closePath === 'function') ctx.closePath();
        }
      }
      if (it.fill) {
        ctx.fillStyle = argbCss(it.fillColor, COLORS.ink);
        ctx.fill();
      }
      if (it.stroke) {
        ctx.strokeStyle = argbCss(it.strokeColor, COLORS.ink);
        ctx.lineWidth = Math.max(0.5, (it.strokeWidth || 1) * scaleOfMat(m));
        ctx.stroke();
      }
      stats.paths += 1;
    },
    text(it, m) {
      if (!it.text) return;
      const family = (it.font && it.font.family) || 'sans-serif';
      if (family === 'Bravura' || family === 'Bravura Text') {
        const table = family === 'Bravura Text' ? core.SMUFL_TEXT_PATHS : core.SMUFL_PATHS;
        const fontSize = (it.font && it.font.size) || 40;
        const gScale = fontSize / 1000;
        const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3], m4 = m[4], m5 = m[5];
        let penX = 0;
        ctx.fillStyle = argbCss(it.color, COLORS.ink);
        for (const ch of it.text) {
          const outline = (table && table[ch]) || (core.SMUFL_PATHS && core.SMUFL_PATHS[ch]) || (core.SMUFL_TEXT_PATHS && core.SMUFL_TEXT_PATHS[ch]);
          if (outline && outline.d) {
            const cmds = compileSvgPath(outline.d, core.traceSvgPath);
            ctx.beginPath();
            for (let i = 0, len = cmds.length; i < len;) {
              const op = cmds[i++];
              if (op === 0) {
                const lx = penX + cmds[i++] * gScale;
                const ly = cmds[i++] * gScale;
                ctx.moveTo(m0 * lx + m2 * ly + m4, m1 * lx + m3 * ly + m5);
              } else if (op === 1) {
                const lx = penX + cmds[i++] * gScale;
                const ly = cmds[i++] * gScale;
                ctx.lineTo(m0 * lx + m2 * ly + m4, m1 * lx + m3 * ly + m5);
              } else if (op === 2) {
                const lx1 = penX + cmds[i++] * gScale;
                const ly1 = cmds[i++] * gScale;
                const lx2 = penX + cmds[i++] * gScale;
                const ly2 = cmds[i++] * gScale;
                const lx = penX + cmds[i++] * gScale;
                const ly = cmds[i++] * gScale;
                if (hasBezier) {
                  ctx.bezierCurveTo(
                    m0 * lx1 + m2 * ly1 + m4, m1 * lx1 + m3 * ly1 + m5,
                    m0 * lx2 + m2 * ly2 + m4, m1 * lx2 + m3 * ly2 + m5,
                    m0 * lx + m2 * ly + m4, m1 * lx + m3 * ly + m5,
                  );
                } else {
                  ctx.lineTo(m0 * lx + m2 * ly + m4, m1 * lx + m3 * ly + m5);
                }
              } else if (op === 3) {
                if (hasClose) ctx.closePath();
              }
            }
            ctx.fill();
            stats.smuflGlyphs += 1;
          }
          penX += (outline ? outline.adv : 500) * gScale;
        }
        return;
      }

      const fontSizePt = Math.max(0.5, ((it.font && it.font.size) || 10) * scaleOfMat(m));
      const bold = !!(it.font && it.font.bold);
      const italic = !!(it.font && it.font.italic);
      const highlighted = isHighlightedChoirLabel(it.text, opts.highlightRole);
      ctx.fillStyle = highlighted ? COLORS.highlight : argbCss(it.color, COLORS.ink);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${fontSizePt.toFixed(2)}px sans-serif`;

      const chars = [...it.text];
      if (it.charXs && it.charXs.length === chars.length) {
        for (let i = 0; i < chars.length; i++) {
          ctx.fillText(chars[i], applyX(m, it.charXs[i], 0), applyY(m, it.charXs[i], 0));
        }
      } else {
        ctx.fillText(it.text, applyX(m, 0, 0), applyY(m, 0, 0));
      }
      stats.texts += 1;
    },
  };

  core.walkPageItem(page.root, baseMat, visitor);
  return stats;
}

/**
 * 全语义谱面可视区渲染：支持连续长谱滚动（±1 屏裁剪）与逐页分页浏览。
 */
function renderVisibleFull(ctx, fullLayout, scrollTop, viewportHeight, options) {
  const opts = options || {};
  const pages = fullLayout && fullLayout.pages ? fullLayout.pages : [];
  const paged = fullLayout?.pageMode === 'paged';
  const pageIndex = paged ? Math.max(0, Math.min(pages.length - 1, opts.pageIndex || 0)) : 0;
  const page = pages[pageIndex];
  const width = opts.width || (page ? page.widthPt : 360);
  const panX = Number.isFinite(opts.panX) ? opts.panX : 0;
  const panY = Number.isFinite(opts.panY) ? opts.panY : (paged ? 0 : scrollTop || 0);
  const baseScale = page ? width / page.widthPt : 1;
  const displayScale = baseScale * (opts.zoomScale ?? 1);
  const pad = Number.isFinite(opts.paddingScreens) ? opts.paddingScreens : 0.5;
  const cullTop = panY - pad * viewportHeight;
  const cullBottom = panY + (1 + pad) * viewportHeight;

  ctx.save();
  if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, width, viewportHeight);
  ctx.translate(-panX || 0, -panY || 0);

  if (page && (opts.loopRange?.enabled || Number.isInteger(opts.playingMeasureIndex))) {
    const scale = displayScale;
    const loop = opts.loopRange;
    for (const target of fullLayout.measureHitTargets?.[pageIndex] || []) {
      const { measureIndex } = target;
      const y = target.yPt * scale;
      const h = target.hPt * scale;
      if (y + h < cullTop || y > cullBottom) continue;
      const x = target.xPt * scale;
      const w = target.wPt * scale;
      const inLoop = loop?.measureIndices ? loop.measureIndices.has(measureIndex)
        : measureIndex >= loop?.startIndex && measureIndex <= loop?.endIndex;
      if (loop?.enabled && inLoop) {
        ctx.fillStyle = 'rgba(217, 119, 6, 0.08)';
        ctx.fillRect(x, y, w, h);
        ctx.fillStyle = 'rgba(217, 119, 6, 0.55)';
        if (measureIndex === loop.startIndex) ctx.fillRect(x, y, 2, h);
        if (measureIndex === loop.endIndex) ctx.fillRect(x + w - 2, y, 2, h);
      }
      if (measureIndex === opts.playingMeasureIndex) {
        ctx.fillStyle = 'rgba(192, 57, 43, 0.10)';
        ctx.fillRect(x, y, w, h);
        ctx.fillStyle = 'rgba(192, 57, 43, 0.45)';
        ctx.fillRect(x, y, 3, h);
      }
    }
  }

  const stat = page
    ? renderPageToCanvas(ctx, page, {
        ...opts,
        displayScale,
        cullTop,
        cullBottom,
        cullMargin: opts.cullMargin ?? 0,
      })
    : { lines: 0, paths: 0, smuflGlyphs: 0, texts: 0, systemsDrawn: 0, systemsSkipped: 0 };

  if (page && opts.uncertainMeasures) {
    const uncertain = opts.uncertainMeasures instanceof Set ? opts.uncertainMeasures : new Set(opts.uncertainMeasures);
    const scale = displayScale;
    for (const target of fullLayout.measureHitTargets?.[pageIndex] || []) {
      const y = target.yPt * scale;
      const h = target.hPt * scale;
      if (!uncertain.has(target.measureIndex) || y + h < cullTop || y > cullBottom) continue;
      const x = target.xPt * scale, w = target.wPt * scale;
      ctx.strokeStyle = 'rgba(217, 119, 6, 0.72)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, y, w, h);
      const badgeX = x + Math.max(1, w - 17);
      ctx.fillStyle = '#fef3c7';
      ctx.fillRect(badgeX, y + 2, 15, 15);
      ctx.fillStyle = '#92400e';
      ctx.font = 'bold 11px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('?', badgeX + 7.5, y + 9.5);
    }
  }

  ctx.restore();
  return {
    pageNo: page ? page.pageNo : 0,
    pageCount: pages.length,
    ...stat,
  };
}

module.exports = {
  COLORS,
  renderSystem,
  renderVisible,
  renderPageToCanvas,
  renderVisibleFull,
  pagePoint,
  screenToScorePoint,
  findHitNoteTarget,
  findHitMeasureTarget,
};
