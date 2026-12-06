import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';
import { gunzipSync, gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import opentype from 'opentype.js';
import fontkit from '@pdf-lib/fontkit';
import {
  PDFDocument, PDFHexString, StandardFonts, concatTransformationMatrix, drawObject, popGraphicsState, pushGraphicsState, rgb,
} from 'pdf-lib';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'dolce-cloud-omr-'));
after(() => rm(temp, { recursive: true, force: true }));
await symlink(join(root, 'node_modules'), join(temp, 'node_modules'), 'dir');
const bundle = join(temp, 'omr.mjs');
await build({
  stdin: {
    resolveDir: root,
    contents: `
      export * from './src/cloud/omr-core';
      export * from './src/cloud/page-codec';
      export { projectChoir } from './src/choir/mapping';
      export { loadScoreDoc } from './src/model/fromxml';
      export { openNodePdf } from './src/omrkit/pdf.node';
      export { pageImageOf } from './src/rasteromr/rasterpage';
      export { recognizeRasterSong } from './src/rasteromr/song';
      export { packPageResult } from './src/rasteromr/pagetransfer';
      export { createDefaultLookup } from './src/omr/wechat_bridge';
    `,
  },
  bundle: true, platform: 'node', format: 'esm', packages: 'external', outfile: bundle,
});
const omr = await import(bundle);
const { inspectAndRoutePdf, recognizeVectorPdf, recognizeScannedPage, mergeScannedPages, decodePageForMerge } = omr;

const scannedPath = join(root, 'testdata/choir/身骑白马 SATB 总谱 武汉理工大学星光合唱团_扫描版 (1).pdf');

test('真实扫描谱前两页往返无损，MusicXML 逐字一致，校对和钢琴分轨完整', async (t) => {
  const bytes = await readFile(scannedPath);
  const start = performance.now();
  const inspected = await inspectAndRoutePdf(bytes);
  assert.equal(inspected.mode, 'scanned');
  assert.equal(inspected.pageCount, 11);
  assert.deepEqual(inspected.pages.map(({ pageIndex }) => pageIndex), Array.from({ length: 11 }, (_, i) => i));
  t.diagnostic(`11 页检测 ${(performance.now() - start).toFixed(1)} ms`);
  const look = omr.createDefaultLookup();
  const pages = [];
  let carryHint;
  for (let i = 0; i < 2; i++) {
    const at = performance.now();
    const result = await recognizeScannedPage(bytes, i, { look, carryHint });
    assert.equal(result.pageIndex, i);
    assert.ok(result.stats.notes > 0);
    assert.ok(Buffer.isBuffer(result.pageBuffer));
    assert.ok(result.pageBuffer.byteLength < 1024 ** 2);
    const decoded = decodePageForMerge(result.pageBuffer);
    assert.equal(decoded.notes.length, result.stats.notes);
    assert.equal(decoded.page.index, i + 1);
    assert.equal(decoded.raster, null);
    assert.equal(decoded.contours, null);
    assert.equal(decoded.ledger, null);
    for (const note of decoded.notes) {
      assert.equal(note.staff.page, decoded.page);
      assert.ok(decoded.ctx.has(note.staff));
      assert.equal(note.sym.parent.symbols[note.sym.index], note.sym);
    }
    const staff = decoded.page.staves.find((s) => s.lineYsAt);
    assert.equal(typeof staff?.lineYsAt, 'function');
    assert.equal(staff.lineYsAt(staff.box.left).length, 5);
    assert.ok(decoded.notes.some((note) => note.sym.hasAnyTag()));
    t.diagnostic(`第 ${i + 1} 页识别+编码+解码 ${(performance.now() - at).toFixed(1)} ms，gzip ${result.pageBuffer.byteLength} 字节，v8 ${gunzipSync(result.pageBuffer).byteLength} 字节`);
    t.diagnostic(`第 ${i + 1} 页 carryChanged=${result.carryChanged}`);
    carryHint = { ...result.carryOut, wantHeader: result.wantHeaderNext };
    pages.push(result);
  }
  const mergeStart = performance.now();
  const merged = mergeScannedPages(pages.slice().reverse(), { pageCount: 2 });
  t.diagnostic(`两页解码、并页和草稿生成 ${(performance.now() - mergeStart).toFixed(1)} ms`);
  assert.equal(merged.mode, 'scanned');
  assert.equal(merged.pageCount, 2);
  assert.deepEqual(merged.reviewMeta.pianoPartIds, ['P5']);
  assert.deepEqual(merged.draftMapping.pianoPartIds, ['P5']);
  assert.deepEqual(merged.parts.filter(({ isPiano }) => isPiano).map(({ partId, staffCount }) => [partId, staffCount]), [['P5', 2]]);
  assert.equal(merged.reviewMeta.status, 'draft');
  assert.equal(merged.reviewMeta.lowConfidenceCount, merged.ambiguities.filter(({ resolved }) => !resolved).length);
  assert.ok(merged.ambiguities.some(({ kind, resolved }) => kind === 'chord-polyphony' && !resolved));
  assert.equal(merged.ambiguities.some(({ kind, partId }) => (kind === 'bar-duration' || kind === 'mark-conflict') && merged.reviewMeta.pianoPartIds.includes(partId)), false);
  assert.ok(Number.isInteger(merged.reviewMeta.pianoIgnoredCount) && merged.reviewMeta.pianoIgnoredCount > 0);
  for (const item of merged.ambiguities) {
    assert.equal(item.severity, (item.kind === 'chord-polyphony' || item.kind === 'tempo-conflict') ? 'review' : 'soft');
    if (item.kind === 'bar-duration') {
      assert.equal(/\(\d+\.\d+\s*\/\s*\d+\.\d+\)/.test(item.message), false);
      assert.match(item.message, /小节拍值略有出入，不影响先试听跟唱/);
    }
  }
  assert.ok(merged.draftMapping.bindings.some(({ notes }) => notes?.length));
  const doc = omr.loadScoreDoc(merged.xml);
  const mapping = merged.draftMapping;
  assert.equal(omr.projectChoir(doc, mapping, mapping.revision).doc, null);
  const projection = omr.projectChoir(doc, mapping, mapping.revision, { draftPreview: true });
  assert.ok(projection.doc, JSON.stringify(projection.issues));
  assert.deepEqual(projection.doc.songs[0].parts.map(({ id }) => id), ['choir-S', 'choir-A', 'choir-T', 'choir-B']);
  assert.ok(projection.issues.some(({ code }) => code === 'unassigned'));

  const directStart = performance.now();
  const { doc: pdf, OPS, close } = await omr.openNodePdf(bytes, true);
  try {
    const direct = await omr.recognizeRasterSong([{ pdf: { numPages: 2, getPage: (pn) => pdf.getPage(pn) }, OPS }], look, { noteIds: true });
    assert.equal(merged.xml, direct.xml, '拆页后写出的 MusicXML 与原整曲入口逐字一致');
    assert.deepEqual(merged.stats, direct.stats);
    assert.deepEqual(merged.noteBoxes, Object.fromEntries(direct.noteBoxes));
    assert.deepEqual(merged.markBoxes, Object.fromEntries(direct.markBoxes));
    const size = serialize(omr.packPageResult(direct.pages[0].result)).byteLength;
    const chords = doc.songs[0].parts.reduce((sum, part) => sum + part.measures.flatMap((m) => m.elements).filter((e) => e.kind === 'chord').length, 0);
    t.diagnostic(`直接整曲 ${(performance.now() - directStart).toFixed(1)} ms，原第 1 页 v8 ${size} 字节，XML ${Buffer.byteLength(merged.xml)} 字节，${merged.parts.length} 个 part，${merged.parts[0].measureCount} 小节，${chords} 个音符/休止事件，识别音符 ${merged.stats.notes}`);
  } finally {
    await close();
  }
  assert.throws(() => mergeScannedPages([pages[1]], { pageCount: 2 }), { code: 'PDF_MISSING_PAGE' });
  assert.throws(() => mergeScannedPages([pages[0], pages[0]], { pageCount: 2 }), { code: 'PDF_DUPLICATE_PAGE' });
  assert.throws(() => mergeScannedPages([{ ...pages[0], pageIndex: 0.5 }, pages[1]], { pageCount: 2 }), { code: 'PDF_PAGE_OUT_OF_RANGE' });
  assert.throws(() => mergeScannedPages([{ ...pages[1], pageIndex: 0 }, pages[1]], { pageCount: 2 }), { code: 'PDF_INVALID_PAGE_BUFFER' });
});

async function pdfWithStaff(pageCount, mode) {
  const doc = await PDFDocument.create();
  const coverFont = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i < pageCount; i++) {
    doc.addPage().drawText('Cover', { font: coverFont, x: 50, y: 730 });
  }
  const page = doc.addPage();
  const bravuraBytes = await readFile(join(root, 'public/redist/Bravura.otf'));
  const { buffer, byteOffset, byteLength } = bravuraBytes;
  const bravura = opentype.parse(buffer.slice(byteOffset, byteOffset + byteLength));
  const head = bravura.charToGlyph(String.fromCharCode(0xe0a4));
  const clef = bravura.charToGlyph(String.fromCharCode(0xe050));
  const glyph = (name, unicode, original) => new opentype.Glyph({ name, unicode, advanceWidth: original.advanceWidth, path: original.path });
  let musicFont;
  let headOutline;
  if (mode === 'vector') {
    const maestroFixture = new opentype.Font({
      familyName: 'MaestroFixture', styleName: 'Regular', unitsPerEm: bravura.unitsPerEm,
      ascender: bravura.ascender, descender: bravura.descender,
      glyphs: [new opentype.Glyph({ name: '.notdef', advanceWidth: 0, path: new opentype.Path() }), glyph('head', 0x153, head), glyph('clef', 0x26, clef)],
    });
    doc.registerFontkit(fontkit);
    musicFont = await doc.embedFont(maestroFixture.toArrayBuffer(), { customName: 'MaestroFixture' });
    page.drawText('&', { font: musicFont, size: 24, x: 45, y: 656 });
  } else {
    const { classes } = JSON.parse(await readFile(join(root, 'src/staffomr/glyphmap.json'), 'utf8'));
    const outline = (code) => classes.find((entry) => entry.family === 'Maestro' && entry.smufl === code).d;
    headOutline = outline('noteheadBlack');
    page.drawSvgPath(outline('gClef'), { x: 45, y: 656, scale: 24, color: rgb(0, 0, 0) });
  }
  for (let i = 0; i < 5; i++) {
    page.drawLine({ start: { x: 44, y: 650 + i * 6 }, end: { x: 560, y: 650 + i * 6 }, thickness: 0.7 });
  }
  for (let bar = 0; bar <= 13; bar++) {
    const x = 44 + bar * 39.6;
    page.drawLine({ start: { x, y: 650 }, end: { x, y: 674 }, thickness: 0.7 });
  }
  for (let i = 0; i < 52; i++) {
    const x = 52 + i * 9.9;
    const y = 650 + i % 5 * 6;
    if (musicFont) page.drawText('œ', { font: musicFont, size: 24, x, y });
    else page.drawSvgPath(headOutline, { x, y, scale: 24, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: x + 3.5, y }, end: { x: x + 3.5, y: y + 18 }, thickness: 0.7 });
  }
  return doc.save();
}

test('实际 PDF 中末页决定矢量和转曲路由，小本直接识别，大本延迟', async () => {
  for (const mode of ['vector', 'outlined']) {
    const small = await pdfWithStaff(8, mode);
    const lazy = await inspectAndRoutePdf(small);
    assert.deepEqual(lazy, { mode, pageCount: 8 });
    const direct = await inspectAndRoutePdf(small, { runVectorImmediately: true });
    assert.equal(direct.result.pageCount, 8);
    assert.equal(direct.result.mode, mode);
    assert.ok(direct.result.stats.notes > 0, `${mode} 必须输出音符`);
    assert.ok(Object.keys(direct.result.noteBoxes).length > 0);
    assert.ok(Object.values(direct.result.noteBoxes).every(({ page }) => page === 7));
    assert.equal(direct.result.draftMapping.bindings.length, 4);
    assert.ok(direct.result.draftMapping.bindings.every(({ allowUnison }) => allowUnison));
    const { draftMapping, xml } = direct.result;
    assert.ok(omr.projectChoir(omr.loadScoreDoc(xml), draftMapping, draftMapping.revision, { draftPreview: true }).doc);
    const separate = await recognizeVectorPdf(small, { mode });
    assert.equal(direct.result.xml, separate.xml);
    const big = await pdfWithStaff(16, mode);
    assert.deepEqual(await inspectAndRoutePdf(big, { runVectorImmediately: true }), { mode, pageCount: 16 });
  }
});

function paintFlate(doc, page, width, height, x, y) {
  const data = new Uint8Array(width * height).fill(255);
  for (let row = 10; row <= 30; row += 5) data.fill(0, row * width + 6, (row + 1) * width - 6);
  const stream = doc.context.flateStream(data, {
    Type: 'XObject', Subtype: 'Image', Width: width, Height: height, BitsPerComponent: 8, ColorSpace: 'DeviceGray',
  });
  const name = page.node.newXObject('Scan', doc.context.register(stream));
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(width, 0, 0, height, x, y), drawObject(name), popGraphicsState());
}

test('Flate 纯 Node 回退保留物理页索引，多块位图沿 PDF 矩阵拼图', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([220, 180]);
  paintFlate(doc, doc.addPage([220, 180]), 200, 127, 10, 0);
  const mosaic = doc.addPage([220, 180]);
  paintFlate(doc, mosaic, 200, 80, 10, 0);
  paintFlate(doc, mosaic, 200, 80, 10, 100);
  const bytes = await doc.save();
  const deps = { openPdf: async () => { throw new Error('pdf.js unavailable'); }, decodeJpeg: null };
  const route = await inspectAndRoutePdf(bytes, { deps });
  assert.equal(route.pageCount, 3);
  assert.deepEqual(route.pages.map(({ pageIndex }) => pageIndex), [0, 1, 2]);
  const blank = await recognizeScannedPage(bytes, 0, { deps });
  assert.equal(blank.stats.hasStaff, false);
  assert.equal(blank.wantHeaderNext, true);
  assert.equal(blank.carryChanged, false);
  const flate = await recognizeScannedPage(bytes, 1, { deps, carryHint: { wantHeader: blank.wantHeaderNext } });
  assert.equal(decodePageForMerge(flate.pageBuffer).page.width, 200);
  const decodedByPdfJs = await recognizeScannedPage(bytes, 1, { deps: { decodeJpeg: null } });
  assert.deepEqual(decodedByPdfJs.stats, flate.stats);
  const tiled = await recognizeScannedPage(bytes, 2, { deps: { decodeJpeg: null } });
  assert.equal(decodePageForMerge(tiled.pageBuffer).page.height, 180);
  const tiledFallback = await recognizeScannedPage(bytes, 2, { deps });
  assert.deepEqual(tiledFallback.stats, tiled.stats);
  assert.equal(decodePageForMerge(tiledFallback.pageBuffer).page.height, 180);
  const opened = await omr.openNodePdf(bytes);
  try {
    const image = await omr.pageImageOf(await opened.doc.getPage(3), opened.OPS);
    assert.equal(image.width, 200);
    assert.equal(image.height, 180);
    assert.equal(image.data[10 * 200 + 50], 0);
    assert.equal(image.data[90 * 200 + 50], 255);
    assert.equal(image.data[110 * 200 + 50], 0);
  } finally {
    await opened.close();
  }
  const cleared = await recognizeScannedPage(bytes, 0, {
    deps,
    carryHint: { carryTime: { beats: 3, beatType: 8 }, carryKey: { code: 'accidentalSharp', n: 3 }, openWedges: [null, { type: 'crescendo', sure: true }] },
  });
  assert.equal(cleared.carryChanged, true);
  assert.deepEqual(cleared.carryOut.carryTime, { beats: 3, beatType: 8 });
  assert.equal(cleared.carryOut.carryKey.n, 3);
});

test('非法 PDF、越界页与扫描页数上限返回结构化错误', async () => {
  await assert.rejects(inspectAndRoutePdf(Buffer.from('not a PDF')), { code: 'PDF_NOT_PDF' });
  await assert.rejects(inspectAndRoutePdf(Buffer.from('%PDF-1.7\n%%EOF')), { code: 'PDF_INVALID' });
  const pdf = await PDFDocument.create();
  pdf.addPage();
  await assert.rejects(recognizeScannedPage(await pdf.save(), 1), { code: 'PDF_PAGE_OUT_OF_RANGE' });
  for (let i = 1; i < 31; i++) pdf.addPage();
  const oversized = await pdf.save();
  await assert.rejects(inspectAndRoutePdf(oversized), { code: 'PDF_TOO_MANY_PAGES' });
  await assert.rejects(recognizeScannedPage(oversized, 0), { code: 'PDF_TOO_MANY_PAGES' });
  assert.throws(() => mergeScannedPages([], { pageCount: 31 }), { code: 'PDF_TOO_MANY_PAGES' });
});

test('总页数在探测任何页面前受限，gzip 并页数据在反序列化前受限', async () => {
  let reads = 0;
  let closes = 0;
  const deps = { openPdf: async () => ({
    doc: { numPages: 61, getMetadata: async () => ({ info: {} }), getPage() { reads++; throw new Error('page read'); } },
    OPS: {}, async close() { closes++; },
  }) };
  const bytes = Buffer.from('%PDF-1.7');
  await assert.rejects(inspectAndRoutePdf(bytes, { deps }), { code: 'PDF_TOO_MANY_PAGES' });
  await assert.rejects(recognizeVectorPdf(bytes, { deps, mode: 'vector' }), { code: 'PDF_TOO_MANY_PAGES' });
  assert.equal(reads, 0);
  assert.equal(closes, 2);
  const compressed = gzipSync(Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.throws(() => decodePageForMerge(compressed), { code: 'ERR_BUFFER_TOO_LARGE' });
  assert.throws(() => mergeScannedPages([{ pageIndex: 0, pageBuffer: compressed }], { pageCount: 1 }), (error) => {
    assert.equal(error.code, 'PDF_INVALID_PAGE_BUFFER');
    assert.ok(error.cause instanceof RangeError);
    assert.equal(error.cause.code, 'ERR_BUFFER_TOO_LARGE');
    return true;
  });
});

test('相距过远的两块小图在分配拼图缓冲前受 40 MP 上限约束', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([21_000, 21_000]);
  paintFlate(doc, page, 200, 80, 0, 0);
  paintFlate(doc, page, 200, 80, 20_000, 20_000);
  await assert.rejects(recognizeScannedPage(await doc.save(), 0, { deps: { decodeJpeg: null } }), { code: 'PDF_IMAGE_TOO_LARGE' });
});

test('加密 PDF 返回 PDF_ENCRYPTED', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const encryption = pdf.context.obj({
    Filter: 'Standard', V: 1, R: 2, P: -4,
    O: PDFHexString.of('F0'.repeat(32)), U: PDFHexString.of('A0'.repeat(32)),
  });
  pdf.context.trailerInfo.Encrypt = pdf.context.register(encryption);
  pdf.context.trailerInfo.ID = pdf.context.obj([PDFHexString.of('AB'.repeat(16)), PDFHexString.of('AB'.repeat(16))]);
  const bytes = await pdf.save({ useObjectStreams: false });
  await assert.rejects(inspectAndRoutePdf(bytes), { code: 'PDF_ENCRYPTED' });
  await assert.rejects(recognizeScannedPage(bytes, 0), { code: 'PDF_ENCRYPTED' });
});
