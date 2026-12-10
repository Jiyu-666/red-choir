/**
 * 离线多页矢量+文字+CJK 谱面 PDF 导出（不联网、不依赖云端或原生字体文件）。
 *
 * 复用与 Canvas 预览同一份布局页面树（layoutFullScoreWithCore -> PageItem[]），
 * 在 A4 纸张（595.28 x 841.89 pt）上按当前视图（'staff' | 'mixed'）逐页写出：
 *   - GraphicLine / GraphicPath → PDF 矢量线段与贝塞尔曲线
 *   - SMuFL TextFrame（Bravura / Bravura Text）→ PDF 矢量轮廓（支持非等比大括号缩放）
 *   - WinAnsi TextFrame → PDF StandardFonts（Helvetica / TimesRoman）可选中矢量文字
 *   - CJK / 非 WinAnsi TextFrame → 高 DPI 紧凑裁剪 PNG（缓存复用，WeChat 走离屏 Canvas + zlib，Node 走纯 JS 位图兜底）
 */
const {
  getScoreCoreSync,
  loadScoreCore,
  layoutFullScoreWithCore,
} = require('./scorelayout.js');
const { checkSongExportRights } = require('../../../utils/songstore.js');

function assertPdfExportRights(model, checkFn) {
  if (!model) return { allowed: true, reason: 'OK' };
  const check = typeof checkFn === 'function' ? checkFn : checkSongExportRights;
  const res = check(model);
  if (!res || res.allowed !== true) {
    const reason = (res && res.reason) || 'EXPORT_RIGHTS_BLOCKED';
    const msg = reason === 'PRIVATE_REHEARSAL_BLOCKED'
      ? '此曲谱为个人离线练习谱，禁止导出 PDF'
      : reason === 'RIGHTS_REVOKED'
        ? '曲谱权限已撤销或内容已下架，无法导出 PDF'
        : '请先确认曲谱作者或已获授权权限，再导出 PDF';
    const err = new Error(msg);
    err.code = reason;
    if (res && res.rights) err.rights = res.rights;
    throw err;
  }
  return res;
}

function getPdfLibSync() {
  try {
    return require('../pdflib.js');
  } catch (_) {
    return null;
  }
}

function loadPdfLib() {
  return Promise.resolve().then(() => require('../pdflib.js'));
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

function argbToRgbTuple(argb) {
  if (typeof argb !== 'number') return [0, 0, 0];
  const r = ((argb >>> 16) & 0xff) / 255;
  const g = ((argb >>> 8) & 0xff) / 255;
  const b = (argb & 0xff) / 255;
  return [r, g, b];
}

function argbToCssRgb(argb) {
  if (typeof argb !== 'number') return 'rgb(0,0,0)';
  return `rgb(${(argb >>> 16) & 0xff},${(argb >>> 8) & 0xff},${argb & 0xff})`;
}

// ---------------- 纯 JS PNG 编码（RGBA8 -> zlib IDAT -> PNG Uint8Array） ----------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeU32BE(buf, offset, val) {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out, 4, 8 + data.length);
  writeU32BE(out, 8 + data.length, crc);
  return out;
}

function encodeRgbaPng(rgba, width, height, zlibSync) {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowOff + 1);
  }
  const compressed = zlibSync(raw, { level: 6 });

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIHDR = pngChunk('IHDR', ihdr);
  const cIDAT = pngChunk('IDAT', compressed);
  const cIEND = pngChunk('IEND', new Uint8Array(0));
  const total = sig.length + cIHDR.length + cIDAT.length + cIEND.length;
  const png = new Uint8Array(total);
  let pos = 0;
  for (const part of [sig, cIHDR, cIDAT, cIEND]) {
    png.set(part, pos);
    pos += part.length;
  }
  return png;
}

function defaultOffscreenRasterizer(zlibSync) {
  let canvas = null;
  let ctx = null;
  if (typeof wx !== 'undefined' && typeof wx.createOffscreenCanvas === 'function') {
    try {
      canvas = wx.createOffscreenCanvas({ type: '2d', width: 512, height: 128 });
      ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    } catch (err) {
      canvas = null;
      ctx = null;
    }
  }

  return function rasterize(span) {
    const scale = 3;
    const fontSizePt = Math.max(6, span.fontSizePt || 10);
    const estWidthPt = Math.max(fontSizePt * 0.5, span.widthPt || fontSizePt * span.text.length);
    const ascentPt = fontSizePt * 0.9;
    const descentPt = fontSizePt * 0.3;
    const heightPt = ascentPt + descentPt;

    if (canvas && ctx) {
      try {
        const fontSpec = `${span.italic ? 'italic ' : ''}${span.bold ? 'bold ' : ''}${(fontSizePt * scale).toFixed(2)}px sans-serif`;
        ctx.font = fontSpec;
        const measured = typeof ctx.measureText === 'function' ? ctx.measureText(span.text) : null;
        const textWidthPx = Math.max(4, Math.ceil((measured && measured.width) || estWidthPt * scale));
        const padX = Math.ceil(fontSizePt * 0.15 * scale);
        const wPx = Math.min(2048, Math.max(8, textWidthPx + padX * 2));
        const hPx = Math.min(512, Math.max(8, Math.ceil(heightPt * scale)));
        if (canvas.width < wPx) canvas.width = wPx;
        if (canvas.height < hPx) canvas.height = hPx;
        ctx.clearRect(0, 0, wPx, hPx);
        ctx.font = fontSpec;
        ctx.fillStyle = argbToCssRgb(span.colorArgb);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(span.text, padX, Math.round(ascentPt * scale));
        if (typeof ctx.getImageData !== 'function') {
          throw new Error('offscreen getImageData unavailable');
        }
        const imgData = ctx.getImageData(0, 0, wPx, hPx);
        const raw = imgData && imgData.data;
        const needBytes = wPx * hPx * 4;
        if (!raw || raw.length < needBytes) {
          throw new Error('offscreen getImageData returned empty buffer');
        }
        const rgba = raw.buffer
          ? new Uint8Array(raw.buffer, raw.byteOffset || 0, needBytes)
          : Uint8Array.from(raw.slice(0, needBytes));
        return {
          pngBytes: encodeRgbaPng(rgba, wPx, hPx, zlibSync),
          widthPt: wPx / scale,
          heightPt: hPx / scale,
          offsetXPt: -padX / scale,
          ascentPt,
          descentPt,
        };
      } catch (err) {
        // 离屏 Canvas 2D 在部分基础库不支持 getImageData 或抛出异常时，回落到纯 JS 位图光栅化
        canvas = null;
        ctx = null;
      }
    }

    // 无头 Node 兜底：纯 JS 确定性像素文字生成有效 RGBA PNG（不依赖系统字体或 native canvas）
    const pxScale = 2;
    const wPx = Math.max(8, Math.min(1024, Math.ceil(estWidthPt * pxScale)));
    const hPx = Math.max(8, Math.min(256, Math.ceil(heightPt * pxScale)));
    const rgba = new Uint8Array(wPx * hPx * 4);
    const r = (span.colorArgb >>> 16) & 0xff;
    const g = (span.colorArgb >>> 8) & 0xff;
    const b = span.colorArgb & 0xff;
    const chars = [...span.text];
    const cellW = Math.max(4, Math.floor(wPx / Math.max(1, chars.length)));
    const topY = Math.max(1, Math.floor(hPx * 0.16));
    const botY = Math.min(hPx - 2, Math.floor(hPx * 0.80));

    for (let ci = 0; ci < chars.length; ci++) {
      const cp = chars[ci].codePointAt(0) || 32;
      if (cp <= 32) continue;
      const x0 = ci * cellW + 1;
      const x1 = Math.min(wPx - 1, (ci + 1) * cellW - 1);
      for (let y = topY; y <= botY; y++) {
        for (let x = x0; x < x1; x++) {
          const rx = (x - x0) / Math.max(1, x1 - x0);
          const ry = (y - topY) / Math.max(1, botY - topY);
          const hStroke = ((cp >> 0) & 1) ? Math.abs(ry - 0.5) < 0.14 : false;
          const vStroke = ((cp >> 1) & 1) ? Math.abs(rx - 0.5) < 0.16 : false;
          const topBar = ry < 0.15;
          const botBar = ((cp >> 2) & 1) && ry > 0.85;
          const diag = Math.abs(rx - ry) < 0.16 || Math.abs(rx + ry - 1) < 0.16;
          if (hStroke || vStroke || topBar || botBar || diag) {
            const idx = (y * wPx + x) * 4;
            rgba[idx] = r;
            rgba[idx + 1] = g;
            rgba[idx + 2] = b;
            rgba[idx + 3] = 255;
          }
        }
      }
    }

    return {
      pngBytes: encodeRgbaPng(rgba, wPx, hPx, zlibSync),
      widthPt: wPx / pxScale,
      heightPt: hPx / pxScale,
      offsetXPt: 0,
      ascentPt,
      descentPt,
    };
  };
}

function canEncodeWinAnsi(font, str) {
  if (!str) return true;
  // ASCII + Latin-1 快速判定后仍经 font.encodeText 校验，绝不抛出 WinAnsi 异常
  for (const ch of str) {
    const cp = ch.codePointAt(0) || 0;
    if (cp > 0xff && cp !== 0x2013 && cp !== 0x2014 && cp !== 0x2018 && cp !== 0x2019 && cp !== 0x201c && cp !== 0x201d && cp !== 0x2026) {
      return false;
    }
  }
  try {
    font.encodeText(str);
    return true;
  } catch (err) {
    return false;
  }
}

function sanitizeFileName(name) {
  const clean = String(name || 'score').replace(/[\\/:*?"<>|\r\n]+/g, '-').trim();
  return clean || 'score';
}

function savePdfToWechatFs(bytes, title, view, customFileName, beforeWrite) {
  if (typeof wx === 'undefined' || typeof wx.getFileSystemManager !== 'function') {
    const err = new Error('当前环境不支持文件系统，无法保存 PDF');
    err.code = 'SCORE_PDF_NO_FS';
    throw err;
  }
  const fs = wx.getFileSystemManager();
  const baseDir = (wx.env && wx.env.USER_DATA_PATH) ? wx.env.USER_DATA_PATH : '';
  const dir = baseDir ? `${baseDir}/exports` : 'exports';
  try {
    fs.mkdirSync(dir, true);
  } catch (err) { /* 目录已存在 */ }
  const fname = customFileName || `${sanitizeFileName(title)}-${view}.pdf`;
  const filePath = `${dir}/${fname}`;
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  if (beforeWrite?.() === false) {
    const err = new Error('PDF write cancelled');
    err.code = 'SCORE_PDF_WRITE_CANCELLED';
    throw err;
  }
  fs.writeFileSync(filePath, ab, 'binary');
  return filePath;
}

/**
 * 离线导出多页 PDF。
 *
 * @param sourceOrDoc ScoreDoc 或 buildFullScoreSource() 返回值
 * @param options {
 *   view?: 'staff' | 'mixed',
 *   widthPt?: number, heightPt?: number, marginsPt?: number[],
 *   fontSize?: number, choirLayout?: object, hiddenParts?: number[]|Set<number>,
 *   jianpuParts?: number|number[], saveToFile?: boolean, fileName?: string,
 *   solfegeMode?: 'movable'|'fixed', pianoPartIds?: string[], showPiano?: boolean,
 *   focusPartIndices?: number[], hiddenParts?: Set<number>|number[],
 *   rasterizeTextSpan?: Function, beforeWrite?: () => boolean | void
 * }
 * @returns Promise<{ bytes: Uint8Array, pageCount: number, view: 'staff'|'mixed', title: string, filePath?: string, overlaps: Array }>
 */
async function exportScorePdf(sourceOrDoc, options) {
  if (sourceOrDoc?.isDraft || sourceOrDoc?.choirReady === false || sourceOrDoc?.reviewMeta?.status === 'draft' ||
      sourceOrDoc?.meta?.reviewStatus === 'draft' || sourceOrDoc?.doc?.isDraft) {
    const err = new Error('Draft scores require proofing and confirmed parts before export');
    err.code = 'SCORE_DRAFT_EXPORT_BLOCKED';
    throw err;
  }
  const opts = options || {};
  const rightsTarget = opts.model || (sourceOrDoc && sourceOrDoc.rights ? sourceOrDoc : null);
  if (rightsTarget) {
    assertPdfExportRights(rightsTarget, opts.checkExportRights);
  }
  const [core, pdflib] = await Promise.all([
    opts.core ? Promise.resolve(opts.core)
      : (getScoreCoreSync() ? Promise.resolve(getScoreCoreSync()) : loadScoreCore()),
    getPdfLibSync() ? Promise.resolve(getPdfLibSync()) : loadPdfLib(),
  ]);

  const view = opts.view === 'staff' ? 'staff' : opts.view === 'jianpu' ? 'jianpu' : 'mixed';
  const widthPt = Number.isFinite(opts.widthPt) ? opts.widthPt : 595.28;
  const heightPt = Number.isFinite(opts.heightPt) ? opts.heightPt : 841.89;
  const layoutResult = layoutFullScoreWithCore(core, sourceOrDoc, {
    ...opts,
    view,
    widthPt,
    heightPt,
    marginsPt: opts.marginsPt || [42, 42, 42, 42],
    override: true,
  });

  if (!layoutResult || !Array.isArray(layoutResult.pages) || layoutResult.pages.length === 0) {
    const err = new Error('谱面为空（0 页 / 无可导出小节），无法导出 PDF');
    err.code = 'SCORE_PDF_EMPTY';
    throw err;
  }

  const pdfDoc = await pdflib.PDFDocument.create();
  const title = layoutResult.title || (sourceOrDoc && sourceOrDoc.title) || 'Red Choir Score';
  pdfDoc.setTitle(title);
  pdfDoc.setCreator('Red Choir (Dolce)');
  pdfDoc.setProducer('Red Choir Offline PDF');

  const fontCache = new Map();
  async function getStdFont(family, bold, italic) {
    const isSerif = /times|serif|song/i.test(family || '');
    const key = `${isSerif ? 'T' : 'H'}-${bold ? 1 : 0}-${italic ? 1 : 0}`;
    if (fontCache.has(key)) return fontCache.get(key);
    let std = pdflib.StandardFonts.Helvetica;
    if (isSerif) {
      std = bold && italic ? pdflib.StandardFonts.TimesRomanBoldItalic
        : bold ? pdflib.StandardFonts.TimesRomanBold
          : italic ? pdflib.StandardFonts.TimesRomanItalic
            : pdflib.StandardFonts.TimesRoman;
    } else {
      std = bold && italic ? pdflib.StandardFonts.HelveticaBoldOblique
        : bold ? pdflib.StandardFonts.HelveticaBold
          : italic ? pdflib.StandardFonts.HelveticaOblique
            : pdflib.StandardFonts.Helvetica;
    }
    const embedded = await pdfDoc.embedFont(std);
    fontCache.set(key, embedded);
    return embedded;
  }

  const rasterize = typeof opts.rasterizeTextSpan === 'function'
    ? opts.rasterizeTextSpan
    : defaultOffscreenRasterizer(pdflib.zlibSync);
  const cjkImageCache = new Map();

  async function getCjkImage(span) {
    const key = `${span.text}|${span.fontSizePt.toFixed(2)}|${span.bold ? 1 : 0}|${span.italic ? 1 : 0}|${span.colorArgb}`;
    if (cjkImageCache.has(key)) return cjkImageCache.get(key);
    const rendered = await rasterize(span);
    const pdfImage = await pdfDoc.embedPng(rendered.pngBytes);
    const entry = {
      pdfImage,
      widthPt: rendered.widthPt,
      heightPt: rendered.heightPt,
      offsetXPt: rendered.offsetXPt || 0,
      ascentPt: rendered.ascentPt,
      descentPt: rendered.descentPt,
    };
    cjkImageCache.set(key, entry);
    return entry;
  }

  for (const laidPage of layoutResult.pages) {
    const pw = laidPage.widthPt || widthPt;
    const ph = laidPage.heightPt || heightPt;
    const pdfPage = pdfDoc.addPage([pw, ph]);
    const k = laidPage.geometry ? laidPage.geometry.ptPerUnit : layoutResult.scaling;
    const baseMat = [k, 0, 0, k, 0, 0];
    const pendingTexts = [];

    core.walkPageItem(laidPage.root, baseMat, {
      descend(it, parent) {
        return concatMat(parent, matOf(it));
      },
      line(it, m) {
        const x1 = applyX(m, it.p0.x, it.p0.y);
        const y1 = ph - applyY(m, it.p0.x, it.p0.y);
        const x2 = applyX(m, it.p1.x, it.p1.y);
        const y2 = ph - applyY(m, it.p1.x, it.p1.y);
        const [r, g, b] = argbToRgbTuple(it.strokeColor);
        pdfPage.drawLine({
          start: { x: x1, y: y1 },
          end: { x: x2, y: y2 },
          thickness: Math.max(0.25, (it.strokeWidth || 1) * scaleOfMat(m)),
          color: pdflib.rgb(r, g, b),
        });
      },
      path(it, m) {
        const segs = it.segs || [];
        if (!segs.length) return;
        const ops = [pdflib.pushGraphicsState()];
        if (it.fill) {
          const [r, g, b] = argbToRgbTuple(it.fillColor);
          ops.push(pdflib.setFillingColor(pdflib.rgb(r, g, b)));
        }
        if (it.stroke) {
          const [r, g, b] = argbToRgbTuple(it.strokeColor);
          ops.push(pdflib.setStrokingColor(pdflib.rgb(r, g, b)));
          ops.push(pdflib.setLineWidth(Math.max(0.25, (it.strokeWidth || 1) * scaleOfMat(m))));
        }
        let hasGeom = false;
        for (const seg of segs) {
          const pts = seg.pts || [];
          if (seg.op === 'M' && pts.length >= 2) {
            ops.push(pdflib.moveTo(applyX(m, pts[0], pts[1]), ph - applyY(m, pts[0], pts[1])));
            hasGeom = true;
          } else if (seg.op === 'L' && pts.length >= 2) {
            ops.push(pdflib.lineTo(applyX(m, pts[0], pts[1]), ph - applyY(m, pts[0], pts[1])));
            hasGeom = true;
          } else if (seg.op === 'C' && pts.length >= 6) {
            ops.push(pdflib.appendBezierCurve(
              applyX(m, pts[0], pts[1]),
              ph - applyY(m, pts[0], pts[1]),
              applyX(m, pts[2], pts[3]),
              ph - applyY(m, pts[2], pts[3]),
              applyX(m, pts[4], pts[5]),
              ph - applyY(m, pts[4], pts[5]),
            ));
            hasGeom = true;
          } else if (seg.op === 'Z') {
            ops.push(pdflib.closePath());
          }
        }
        if (!hasGeom) return;
        if (it.fill && it.stroke) ops.push(pdflib.fillAndStroke());
        else if (it.fill) ops.push(pdflib.fill());
        else if (it.stroke) ops.push(pdflib.stroke());
        ops.push(pdflib.popGraphicsState());
        pdfPage.pushOperators(...ops);
      },
      text(it, m) {
        if (!it.text) return;
        const family = (it.font && it.font.family) || 'sans-serif';
        if (family === 'Bravura' || family === 'Bravura Text') {
          const table = family === 'Bravura Text' ? core.SMUFL_TEXT_PATHS : core.SMUFL_PATHS;
          const fontSize = (it.font && it.font.size) || 40;
          const gScale = fontSize / 1000;
          const [r, g, b] = argbToRgbTuple(it.color);
          const color = pdflib.rgb(r, g, b);
          let penX = 0;
          for (const ch of it.text) {
            const outline = table[ch] || core.SMUFL_PATHS[ch] || core.SMUFL_TEXT_PATHS[ch];
            if (outline && outline.d) {
              const gm = concatMat(m, [gScale, 0, 0, gScale, penX, 0]);
              const svgOps = [];
              core.traceSvgPath(outline.d, {
                moveTo(gx, gy) {
                  svgOps.push(pdflib.moveTo(gx, gy));
                },
                lineTo(gx, gy) {
                  svgOps.push(pdflib.lineTo(gx, gy));
                },
                bezierCurveTo(x1, y1, x2, y2, x, y) {
                  svgOps.push(pdflib.appendBezierCurve(x1, y1, x2, y2, x, y));
                },
                closePath() {
                  svgOps.push(pdflib.closePath());
                },
              });
              if (svgOps.length) {
                pdfPage.pushOperators(
                  pdflib.pushGraphicsState(),
                  pdflib.concatTransformationMatrix(gm[0], -gm[1], gm[2], -gm[3], gm[4], ph - gm[5]),
                  pdflib.setFillingColor(color),
                  ...svgOps,
                  pdflib.fill(),
                  pdflib.popGraphicsState(),
                );
              }
            }
            penX += (outline ? outline.adv : 500) * gScale;
          }
          return;
        }
        pendingTexts.push({ it, m });
      },
    });

    for (const { it, m } of pendingTexts) {
      const fontSizePt = Math.max(5, ((it.font && it.font.size) || 10) * scaleOfMat(m));
      const bold = !!(it.font && it.font.bold);
      const italic = !!(it.font && it.font.italic);
      const family = (it.font && it.font.family) || 'sans-serif';
      const [r, g, b] = argbToRgbTuple(it.color);
      const stdFont = await getStdFont(family, bold, italic);

      if (canEncodeWinAnsi(stdFont, it.text)) {
        const chars = [...it.text];
        if (it.charXs && it.charXs.length === chars.length) {
          for (let i = 0; i < chars.length; i++) {
            const x = applyX(m, it.charXs[i], 0);
            const y = ph - applyY(m, it.charXs[i], 0);
            pdfPage.drawText(chars[i], {
              x,
              y,
              size: fontSizePt,
              font: stdFont,
              color: pdflib.rgb(r, g, b),
            });
          }
        } else {
          pdfPage.drawText(it.text, {
            x: applyX(m, 0, 0),
            y: ph - applyY(m, 0, 0),
            size: fontSizePt,
            font: stdFont,
            color: pdflib.rgb(r, g, b),
          });
        }
      } else {
        const chars = [...it.text];
        const colorArgb = typeof it.color === 'number' ? it.color : 0xff000000;
        if (it.charXs && it.charXs.length === chars.length && chars.length > 1) {
          for (let i = 0; i < chars.length; i++) {
            const ch = chars[i];
            if (!ch || !ch.trim()) continue;
            const widthPtEst = it.font && typeof it.font.measureText === 'function'
              ? it.font.measureText(ch) * scaleOfMat(m)
              : fontSizePt;
            const x = applyX(m, it.charXs[i], 0);
            const yDown = applyY(m, it.charXs[i], 0);
            const imgEntry = await getCjkImage({
              text: ch,
              fontSizePt,
              widthPt: widthPtEst,
              bold,
              italic,
              family,
              colorArgb,
            });
            pdfPage.drawImage(imgEntry.pdfImage, {
              x: x + (imgEntry.offsetXPt || 0),
              y: ph - yDown - imgEntry.descentPt,
              width: imgEntry.widthPt,
              height: imgEntry.heightPt,
            });
          }
        } else {
          const widthPtEst = it.font && typeof it.font.measureText === 'function'
            ? it.font.measureText(it.text) * scaleOfMat(m)
            : fontSizePt * it.text.length;
          const x = applyX(m, 0, 0);
          const yDown = applyY(m, 0, 0);
          const imgEntry = await getCjkImage({
            text: it.text,
            fontSizePt,
            widthPt: widthPtEst,
            bold,
            italic,
            family,
            colorArgb,
          });
          pdfPage.drawImage(imgEntry.pdfImage, {
            x: x + (imgEntry.offsetXPt || 0),
            y: ph - yDown - imgEntry.descentPt,
            width: imgEntry.widthPt,
            height: imgEntry.heightPt,
          });
        }
      }
    }
  }

  const bytes = await pdfDoc.save();
  const result = {
    bytes,
    pageCount: layoutResult.pageCount,
    view: layoutResult.view,
    title,
    solfegeMode: layoutResult.solfegeMode,
    overlaps: layoutResult.overlaps || [],
    jianpuOverlaps: layoutResult.jianpuOverlaps || [],
  };

  if (opts.saveToFile) {
    result.filePath = savePdfToWechatFs(bytes, title, layoutResult.view, opts.fileName, opts.beforeWrite);
  }
  return result;
}

module.exports = {
  assertPdfExportRights,
  exportScorePdf,
  loadPdfLib,
  getPdfLibSync,
  encodeRgbaPng,
  canEncodeWinAnsi,
};
