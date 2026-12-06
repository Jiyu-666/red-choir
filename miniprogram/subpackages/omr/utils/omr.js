/**
 * 端上简谱数字识别（纯逻辑、node 可测、零模型 / 零 WASM / 零网络）。
 *
 * 适用范围（明确边界，不做过度承诺）：正放、清晰、单行的印刷体简谱数字行，
 * 识别 0（休止）/1–7，附带八度点与减时线的几何判据，低置信度位置交给人校对。
 * 不处理：五线谱、倾斜/透视拍照、多声部混排、歌词、复杂反复与弧线。
 * 这些复杂情形仍在 docs/wechat/SPIKE-RESULTS.md 与 STATUS.md 中标为受阻/二期。
 *
 * 选择这条路径的原因：网页端 OMR 的数字值唯一来源是 PaddleOCR ONNX
 * （模型+wasm 约 40MB，无法进小程序包，且 WXWebAssembly 加载外部路径待实测）。
 * 本模块自写模板分类器，复用「数字格已分割」这一几何思路，是真实的形状分类，
 * 不是预置答案；识别结果一律带置信度并必须经校对页确认才能成为谱面。
 */
const DIGIT_W = 12;
const DIGIT_H = 16;

/** 0–7 的 12×16 位图模板（自制，随本文件分发，无第三方来源）。 */
const TEMPLATES = [
  [// 0
    '    ####    ', '   ##  ##   ', '  ##    ##  ', '  ##    ##  ',
    '  ##    ##  ', '  ##    ##  ', '  ##    ##  ', '  ##    ##  ',
    '  ##    ##  ', '  ##    ##  ', '  ##    ##  ', '  ##    ##  ',
    '  ##    ##  ', '   ##  ##   ', '    ####    ', '            ',
  ],
  [// 1
    '     ##     ', '    ###     ', '   ####     ', '  ## ##     ',
    '     ##     ', '     ##     ', '     ##     ', '     ##     ',
    '     ##     ', '     ##     ', '     ##     ', '     ##     ',
    '     ##     ', '   ######   ', '            ', '            ',
  ],
  [// 2
    '   #####    ', '  ##   ##   ', ' ##     ##  ', '         ## ',
    '        ##  ', '       ##   ', '      ##    ', '     ##     ',
    '    ##      ', '   ##       ', '  ##        ', ' ##         ',
    ' ##         ', '##########  ', '            ', '            ',
  ],
  [// 3
    '   #####    ', '  ##   ##   ', '         ## ', '         ## ',
    '        ##  ', '   #####    ', '   #####    ', '        ##  ',
    '         ## ', '         ## ', '         ## ', '  ##   ##   ',
    '   #####    ', '            ', '            ', '            ',
  ],
  [// 4
    '       ##   ', '      ###   ', '     ####   ', '    ## ##   ',
    '   ##  ##   ', '  ##   ##   ', ' ##    ##   ', '##########  ',
    '       ##   ', '       ##   ', '       ##   ', '       ##   ',
    '       ##   ', '            ', '            ', '            ',
  ],
  [// 5
    '##########  ', '##          ', '##          ', '##          ',
    '#######     ', '      ###   ', '        ##  ', '         ## ',
    '         ## ', '         ## ', '         ## ', '##      ##  ',
    '  ######    ', '            ', '            ', '            ',
  ],
  [// 6
    '    ####    ', '   ##       ', '  ##        ', ' ##         ',
    '##          ', '#######     ', '##    ##    ', '##     ##   ',
    '##     ##   ', '##     ##   ', '##     ##   ', ' ##   ##    ',
    '  ## ##     ', '   ###      ', '            ', '            ',
  ],
  [// 7
    '##########  ', '        ##  ', '       ##   ', '      ##    ',
    '     ##     ', '     ##     ', '    ##      ', '    ##      ',
    '   ##       ', '   ##       ', '  ##        ', '  ##        ',
    ' ##         ', '            ', '            ', '            ',
  ],
].map((rows) => rows.map((r) => Array.from(r, (c) => (c === '#' ? 1 : 0))));

/** 大津法求二值阈值。 */
function otsu(gray) {
  const hist = new Uint32Array(256);
  for (const v of gray) hist[v] += 1;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, threshold = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; threshold = t; }
  }
  // Otsu 的 t 是「背景类」的上界；阈值需越过它，否则恰好等于 t 的墨点会被判为背景
  return Math.min(255, threshold + 1);
}

/** RGBA → 灰度 → 二值墨点（1=墨）。可选缩图上限，控制真机内存。 */
function binarize(rgba, width, height, maxWidth) {
  const w = maxWidth && width > maxWidth ? maxWidth : width;
  const h = maxWidth && width > maxWidth ? Math.round(height * maxWidth / width) : height;
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(height - 1, Math.floor(y * height / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(width - 1, Math.floor(x * width / w));
      const i = (sy * width + sx) * 4;
      const a = rgba[i + 3] === undefined ? 255 : rgba[i + 3];
      const lum = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
      gray[y * w + x] = a < 128 ? 255 : Math.round(lum);
    }
  }
  const threshold = otsu(gray);
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i++) ink[i] = gray[i] < threshold ? 1 : 0;
  return { w, h, ink };
}

/** 一维投影中连续墨段的区间列表；gap 允许合并小于 mergeGap 的空隙。 */
function runs(projection, minInk, mergeGap) {
  const on = projection.map((v) => v >= minInk);
  const out = [];
  let start = -1, gap = 0;
  for (let i = 0; i <= on.length; i++) {
    const hit = i < on.length && on[i];
    if (hit) {
      if (start < 0) start = i;
      gap = 0;
    } else if (start >= 0) {
      gap += 1;
      if (gap > mergeGap || i === on.length) {
        out.push([start, i - gap]);
        start = -1;
      }
    }
  }
  return out.filter(([a, b]) => b >= a);
}

/** 按横向投影切出「谱行」。 */
function findBands(bin, minHeight) {
  const proj = new Uint32Array(bin.h);
  for (let y = 0; y < bin.h; y++) {
    let n = 0;
    for (let x = 0; x < bin.w; x++) n += bin.ink[y * bin.w + x];
    proj[y] = n;
  }
  return runs(proj, Math.max(1, Math.floor(bin.w * 0.005)), Math.max(1, Math.floor(bin.h * 0.004)))
    .filter(([a, b]) => b - a >= (minHeight || 8));
}

/** 在某一行内按纵向投影切出数字格。 */
function findCells(bin, y0, y1) {
  const proj = new Uint32Array(bin.w);
  for (let x = 0; x < bin.w; x++) {
    let n = 0;
    for (let y = y0; y <= y1; y++) n += bin.ink[y * bin.w + x];
    proj[x] = n;
  }
  const gap = Math.max(1, Math.round((y1 - y0) * 0.12));
  return runs(proj, 1, gap).filter(([a, b]) => (b - a) >= 2);
}

/** 把任意矩形墨迹面积平均重采样成 DIGIT_W×DIGIT_H 的 0/1 签名。 */
function signature(bin, rect) {
  const [x0, y0, x1, y1] = rect;
  const rw = x1 - x0 + 1, rh = y1 - y0 + 1;
  const sig = new Uint8Array(DIGIT_W * DIGIT_H);
  for (let ty = 0; ty < DIGIT_H; ty++) {
    for (let tx = 0; tx < DIGIT_W; tx++) {
      const ax0 = x0 + Math.floor(tx * rw / DIGIT_W);
      const ax1 = Math.max(ax0 + 1, x0 + Math.ceil((tx + 1) * rw / DIGIT_W));
      const ay0 = y0 + Math.floor(ty * rh / DIGIT_H);
      const ay1 = Math.max(ay0 + 1, y0 + Math.ceil((ty + 1) * rh / DIGIT_H));
      let ink = 0, count = 0;
      for (let y = ay0; y < ay1 && y <= y1; y++) {
        for (let x = ax0; x < ax1 && x <= x1; x++) {
          ink += bin.ink[y * bin.w + x];
          count += 1;
        }
      }
      sig[ty * DIGIT_W + tx] = count && ink / count >= 0.35 ? 1 : 0;
    }
  }
  return sig;
}

/**
 * 生成「标准签名」：把模板按 4 倍放大渲染成位图，再走与真实输入完全相同的
 * 紧贴墨迹裁切 → 补留白 → 面积平均归一化流程。这样模板与输入处于同一坐标系，
 * 避免手写模板留白与真实切格位置不一致造成的系统性误判。
 */
function canonicalSignature(rows) {
  const S = 4, PAD = 3;
  const w = (DIGIT_W + PAD * 2) * S, h = (DIGIT_H + PAD * 2) * S;
  const ink = new Uint8Array(w * h);
  for (let y = 0; y < DIGIT_H; y++) {
    for (let x = 0; x < DIGIT_W; x++) {
      if (!rows[y][x]) continue;
      for (let dy = 0; dy < S; dy++) {
        for (let dx = 0; dx < S; dx++) {
          ink[((PAD + y) * S + dy) * w + (PAD + x) * S + dx] = 1;
        }
      }
    }
  }
  const bin = { w, h, ink };
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (ink[y * w + x]) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    }
  }
  const px = Math.max(1, Math.round((x1 - x0) * 0.18));
  const py = Math.max(1, Math.round((y1 - y0) * 0.12));
  return signature(bin, [
    Math.max(0, x0 - px), Math.max(0, y0 - py),
    Math.min(w - 1, x1 + px), Math.min(h - 1, y1 + py),
  ]);
}
const NORMALIZED_TEMPLATES = TEMPLATES.map(canonicalSignature);

/** 模板汉明距离分类；返回 digit、距离与置信度（0–1）。 */
function classify(sig) {
  let bestDigit = 0, bestDist = Infinity, second = Infinity;
  for (let d = 0; d < NORMALIZED_TEMPLATES.length; d++) {
    let dist = 0;
    for (let i = 0; i < sig.length; i++) {
      if (sig[i] !== NORMALIZED_TEMPLATES[d][i]) dist += 1;
    }
    if (dist < bestDist) { second = bestDist; bestDist = dist; bestDigit = d; }
    else if (dist < second) second = dist;
  }
  const maxDist = sig.length;
  const confidence = Math.max(0, Math.min(1, 1 - bestDist / (maxDist * 0.45)));
  const margin = second === Infinity ? 1 : (second - bestDist) / maxDist;
  return { digit: bestDigit, distance: bestDist, confidence, margin };
}

/** 八度点：数字格上方/下方的小墨团数量（按连通块粗估）。 */
function countDots(bin, x0, x1, yTop, yBottom) {
  const proj = new Uint32Array(x1 - x0 + 1);
  for (let y = yTop; y <= yBottom; y++) {
    for (let x = x0; x <= x1; x++) proj[x - x0] += bin.ink[y * bin.w + x];
  }
  return runs(proj, 1, 1).filter(([a, b]) => (b - a) <= Math.max(2, (x1 - x0) * 0.5)).length;
}

/** 减时线：数字格下方贯穿宽度一半以上的水平墨线数。 */
function countBeams(bin, x0, x1, yTop, yBottom) {
  let count = 0, prev = false;
  for (let y = yTop; y <= yBottom; y++) {
    let n = 0;
    for (let x = x0; x <= x1; x++) n += bin.ink[y * bin.w + x];
    const hit = n >= (x1 - x0 + 1) * 0.55;
    if (hit && !prev) count += 1;
    prev = hit;
  }
  return Math.min(2, count);
}

/** 从 RGBA 位图识别一行（目前取墨量最大的谱行），产出可校对单元。 */
function recognize(rgba, width, height, options) {
  const opts = options || {};
  const bin = binarize(rgba, width, height, opts.maxWidth || 1200);
  const bands = findBands(bin, 8);
  if (!bands.length) return { width: bin.w, height: bin.h, cells: [], warning: '没有检测到谱行' };
  const [y0, y1] = bands.reduce((a, b) => {
    const inkOf = ([s, e]) => {
      let n = 0;
      for (let y = s; y <= e; y++) for (let x = 0; x < bin.w; x++) n += bin.ink[y * bin.w + x];
      return n;
    };
    return inkOf(b) > inkOf(a) ? b : a;
  });
  const pad = Math.max(2, Math.round((y1 - y0) * 0.35));
  const cells = [];
  for (const [x0, x1] of findCells(bin, y0, y1)) {
    // 模板含留白边，切格是紧贴墨迹的；补一圈留白后再归一化，避免字形被横向拉伸
    const px = Math.max(1, Math.round((x1 - x0) * 0.18));
    const py = Math.max(1, Math.round((y1 - y0) * 0.12));
    const rect = [
      Math.max(0, x0 - px), Math.max(0, y0 - py),
      Math.min(bin.w - 1, x1 + px), Math.min(bin.h - 1, y1 + py),
    ];
    const result = classify(signature(bin, rect));
    cells.push({
      x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1,
      digit: result.digit,
      confidence: result.confidence,
      margin: result.margin,
      dotsAbove: countDots(bin, x0, x1, Math.max(0, y0 - pad), y0 - 1),
      dotsBelow: countDots(bin, x0, x1, y1 + 1, Math.min(bin.h - 1, y1 + pad)),
      beams: countBeams(bin, x0, x1, y1 + 1, Math.min(bin.h - 1, y1 + pad)),
      lowConfidence: result.confidence < (opts.confidenceThreshold || 0.82),
    });
  }
  return { width: bin.w, height: bin.h, cells, warning: '' };
}

const STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const TYPES = ['quarter', 'eighth', '16th'];

/** 校对后的单元 → 四声部 MusicXML（识别到的旋律放指定声部，其余声部整小节休止）。 */
function buildMusicXml(cells, options) {
  const opts = options || {};
  const role = opts.role || 'S';
  const roles = ['S', 'A', 'T', 'B'];
  const beatsPerMeasure = opts.beatsPerMeasure || 4;
  const divisions = 4; // 每四分音符 4 divisions
  const measureUnits = beatsPerMeasure * divisions;
  const title = opts.title || '识谱导入曲';
  const baseOctave = role === 'B' ? 3 : role === 'T' ? 3 : 4;

  const notes = [];
  for (const cell of cells) {
    if (cell.digit === 0) {
      notes.push({ rest: true, units: divisions / Math.pow(2, cell.beams || 0) });
      continue;
    }
    const step = STEPS[(cell.digit - 1) % 7];
    const octave = baseOctave + (cell.dotsAbove || 0) - (cell.dotsBelow || 0);
    notes.push({
      rest: false, step, octave,
      units: divisions / Math.pow(2, cell.beams || 0),
      type: TYPES[Math.min(2, cell.beams || 0)],
    });
  }
  // 按拍位组装小节；余数补休止，保证每个声部小节时值合法
  const measures = [];
  let current = [], used = 0;
  for (const note of notes) {
    const units = Math.max(1, Math.round(note.units));
    if (current.length && used + units > measureUnits) {
      measures.push({ notes: current, rest: measureUnits - used });
      current = []; used = 0;
    }
    current.push({ ...note, duration: units });
    used += units;
  }
  if (current.length) measures.push({ notes: current, rest: measureUnits - used });
  if (!measures.length) measures.push({ notes: [], rest: measureUnits });

  const noteXml = (n) => (n.rest
    ? `<note><rest/><duration>${n.duration}</duration><voice>1</voice></note>`
    : `<note><pitch><step>${n.step}</step><octave>${n.octave}</octave></pitch><duration>${n.duration}</duration><voice>1</voice><type>${n.type}</type></note>`);
  const parts = roles.map((r) => {
    const body = measures.map((m, i) => {
      const attrs = i === 0
        ? `<attributes><divisions>${divisions}</divisions><key><fifths>0</fifths></key><time><beats>${beatsPerMeasure}</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>`
        : '';
      const mine = r === role ? m.notes.map(noteXml).join('') : '';
      const filler = r === role
        ? (m.rest > 0 ? `<note><rest/><duration>${m.rest}</duration><voice>1</voice></note>` : '')
        : `<note><rest/><duration>${measureUnits}</duration><voice>1</voice></note>`;
      return `<measure number="${i + 1}">${attrs}${mine}${filler}</measure>`;
    }).join('');
    return `<part id="${r}">${body}</part>`;
  }).join('');
  const partList = roles.map((r) => `<score-part id="${r}"><part-name>${r}</part-name></score-part>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>${escapeXml(title)}</work-title></work><part-list>${partList}</part-list>${parts}</score-partwise>`;
}

function escapeXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

module.exports = {
  DIGIT_W, DIGIT_H, TEMPLATES, NORMALIZED_TEMPLATES, canonicalSignature,
  otsu, binarize, runs, findBands, findCells, signature, classify,
  countDots, countBeams, recognize, buildMusicXml,
};
