'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { MP, createWxHost } = require('./helpers/wx-runtime.cjs');
const {
  loadScannedPdf1,
  loadSatbMusicXml,
  makeDivisiXml,
  makeMultiTempoXml,
  makeSyntheticVectorPdfDoc,
  makeBlankWhitePng,
} = require('./helpers/fixtures.cjs');
const {
  loadStaffOmr,
  loadCoreModel,
  loadPdfLib,
  loadPdfJs,
} = require('./helpers/ts-bridge.cjs');

const OMR_STAFF_UTIL = path.join(MP, 'subpackages', 'omr', 'utils', 'omr-staff.js');
const OMR_STORE_UTIL = path.join(MP, 'utils', 'omrstore.js');
const OMR_SUBPKG_DIR = path.join(MP, 'subpackages', 'omr');
const SCORE_PDF_UTIL = path.join(MP, 'subpackages', 'score', 'utils', 'scorepdf.js');

function assertM2ModuleExists(filePath, desc) {
  assert.ok(fs.existsSync(filePath), `[FAIL_UNTIL_M2] Missing M2 artifact (${desc}): ${path.relative(path.resolve(MP, '..'), filePath)}`);
}

function makeConfirmatoryBindings(model) {
  const lanes = model.lanes;
  assert.ok(lanes && lanes.length > 0, 'Expected at least 1 lane');
  const roles = ['S', 'A', 'T', 'B'];
  return roles.map((role, idx) => {
    const lane = lanes[Math.min(idx, lanes.length - 1)];
    return {
      role,
      partId: lane.partId,
      staff: lane.staff,
      voice: lane.voice,
      name: role,
      confirmed: true,
      ...(lanes.length < 4 ? { allowUnison: true } : {}),
    };
  });
}

let cachedPage2OmrPromise = null;
async function getScannedPage2Omr() {
  if (!cachedPage2OmrPromise) {
    cachedPage2OmrPromise = (async () => {
      const omrStaff = require(OMR_STAFF_UTIL);
      const { decodePagePixels } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
      const pdfBytes = new Uint8Array(loadScannedPdf1());
      const p2 = decodePagePixels(pdfBytes, 1); // page 2 (SATB + piano)
      return omrStaff.recognizeSingleStaffPixels(p2, { title: '身骑白马 p2' });
    })();
  }
  return cachedPage2OmrPromise;
}

function buildUnsupportedFilterPdfBytes(includeOneValidPng = false) {
  const objs = [];
  const kids = includeOneValidPng ? '[3 0 R 9 0 R 10 0 R 11 0 R]' : '[3 0 R 9 0 R 10 0 R]';
  const count = includeOneValidPng ? 4 : 3;
  objs.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objs.push(`2 0 obj\n<< /Type /Pages /Kids ${kids} /Count ${count} >>\nendobj\n`);
  objs.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im4 4 0 R /Im5 5 0 R >> >> >>\nendobj\n');

  // obj 4: references obj 5 as /SMask, and uses unsupported /CCITTFaxDecode
  const ccittBytes = 'AAAA';
  objs.push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width 10 /Height 10 /Filter /CCITTFaxDecode /SMask 5 0 R /Length ${ccittBytes.length} >>\nstream\n${ccittBytes}\nendstream\nendobj\n`);

  // obj 5: valid FlateDecode grayscale BUT referenced as SMask -> must be excluded silently
  const grayZlib = zlib.deflateSync(Buffer.alloc(10 * 10, 200));
  objs.push(Buffer.concat([
    Buffer.from(`5 0 obj\n<< /Type /XObject /Subtype /Image /Width 10 /Height 10 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${grayZlib.length} >>\nstream\n`, 'latin1'),
    grayZlib,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]));

  // obj 6: unsupported /DeviceCMYK
  const cmykZlib = zlib.deflateSync(Buffer.alloc(4 * 4 * 4, 0));
  objs.push(Buffer.concat([
    Buffer.from(`6 0 obj\n<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceCMYK /BitsPerComponent 8 /Filter /FlateDecode /Length ${cmykZlib.length} >>\nstream\n`, 'latin1'),
    cmykZlib,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]));

  // obj 7: unsupported /Predictor 12
  const predZlib = zlib.deflateSync(Buffer.alloc(4 * 4, 0));
  objs.push(Buffer.concat([
    Buffer.from(`7 0 obj\n<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceGray /BitsPerComponent 8 /DecodeParms << /Predictor 12 >> /Filter /FlateDecode /Length ${predZlib.length} >>\nstream\n`, 'latin1'),
    predZlib,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]));

  objs.push('9 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im6 6 0 R >> >> >>\nendobj\n');
  objs.push('10 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im7 7 0 R >> >> >>\nendobj\n');

  if (includeOneValidPng) {
    const validZlib = zlib.deflateSync(Buffer.alloc(8 * 8, 255));
    objs.push(Buffer.concat([
      Buffer.from(`8 0 obj\n<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${validZlib.length} >>\nstream\n`, 'latin1'),
      validZlib,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]));
    objs.push('11 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im8 8 0 R >> >> >>\nendobj\n');
  }

  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  for (const o of objs) {
    parts.push(typeof o === 'string' ? Buffer.from(o, 'latin1') : o);
  }
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return new Uint8Array(Buffer.concat(parts));
}

function buildGiantWhitePdfBytes(width = 2650, height = 2650) {
  // 2650*2650*3 = 21,067,500 raw bytes (> 20 MB PNG), compresses to ~22 KB in PDF
  const rawZlib = zlib.deflateSync(Buffer.alloc(width * height * 3, 255));
  const head = Buffer.from(
    '%PDF-1.4\n'
    + '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
    + '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
    + '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 4 0 R >> >> >>\nendobj\n'
    + `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${rawZlib.length} >>\nstream\n`,
    'latin1',
  );
  const tail = Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1');
  return new Uint8Array(Buffer.concat([head, rawZlib, tail]));
}

async function buildTwoPageScannedPdfFromFixture() {
  const { extractPageImage } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const pdfBytes = new Uint8Array(loadScannedPdf1());
  const p0 = extractPageImage(pdfBytes, 0);
  const p1 = extractPageImage(pdfBytes, 1);
  const { PDFDocument } = loadPdfLib();
  const doc = await PDFDocument.create();
  for (const p of [p0, p1]) {
    const img = await doc.embedPng(p.bytes);
    const page = doc.addPage([p.pageWidth || 595, p.pageHeight || 842]);
    page.drawImage(img, { x: 0, y: 0, width: p.pageWidth || 595, height: p.pageHeight || 842 });
  }
  return new Uint8Array(await doc.save({ useObjectStreams: false }));
}

// ============================================================================
// F03: Dual-Path PDF Ingestion & Page Extraction (T1-F03-01..05, T2-F03-01..05)
// ============================================================================

test('T1-F03-01: Vector PDF detection & recognition (recognizeStaffDoc) preserved alongside scanned PDF discrimination', async () => {
  const pdfjs = await loadPdfJs();
  const { isStaffPdf, recognizeStaffDoc, loadGlyphMap } = loadStaffOmr();
  const { loadScoreDoc } = loadCoreModel();

  const vectorPdf = makeSyntheticVectorPdfDoc(pdfjs.OPS);
  assert.equal(await isStaffPdf(vectorPdf, pdfjs.OPS), true, 'Synthetic Maestro vector PDF must pass isStaffPdf');

  const res = await recognizeStaffDoc(vectorPdf, pdfjs.OPS, loadGlyphMap(), undefined, {
    noteIds: true,
    title: 'Vector Preservation Test',
  });
  assert.ok(res.notes >= 40, `Expected >= 40 vector notes, got ${res.notes}`);
  assert.ok(res.parts >= 1, `Expected >= 1 part, got ${res.parts}`);
  assert.ok(res.detail && res.detail.noteBoxes.size > 0, 'recognizeStaffDoc must populate detail.noteBoxes');
  assert.match(res.musicxml, /<note id="omr\d+"/, 'Vector OMR XML must retain <note id="omrK">');
  const doc = loadScoreDoc(res.musicxml);
  assert.equal(doc.songs.length, 1);

  const scannedBytes = loadScannedPdf1();
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(scannedBytes), disableWorker: true });
  try {
    const scannedPdf = await loadingTask.promise;
    assert.equal(await isStaffPdf(scannedPdf, pdfjs.OPS, 2), false, 'Scanned image PDF must return false for isStaffPdf');
  } finally {
    await loadingTask.destroy();
  }
});

test('T1-F03-02: Scanned PDF page extraction extracts all 11 1587x2245 PNG pages from 身骑白马_扫描版 (1).pdf', () => {
  const { extractImages } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const bytes = loadScannedPdf1();
  const out = extractImages(new Uint8Array(bytes));
  assert.equal(out.images.length, 11, 'Expected 11 extracted page images');
  assert.equal(out.skipped.length, 0, 'Expected 0 skipped images');
  for (let i = 0; i < out.images.length; i++) {
    const img = out.images[i];
    assert.equal(img.index, i);
    assert.equal(img.kind, 'png');
    assert.equal(img.width, 1587);
    assert.equal(img.height, 2245);
    assert.deepEqual(Array.from(img.bytes.slice(0, 4)), [137, 80, 78, 71], `Page ${i} must be valid PNG`);
  }
});

test('T1-F03-03: pdfimage.js provides memory-safe single-page extraction API for page 0 and page 10', () => {
  const pdfimage = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const singleFn = pdfimage.extractPageImage || pdfimage.extractPage;
  assert.equal(typeof singleFn, 'function', 'pdfimage.js must export extractPageImage');

  const bytes = new Uint8Array(loadScannedPdf1());
  const p0 = singleFn(bytes, 0);
  const p10 = singleFn(bytes, 10);
  assert.equal(p0.width, 1587);
  assert.equal(p0.height, 2245);
  assert.equal(p0.pageNumber, 1);
  assert.ok(p0.bytes instanceof Uint8Array && p0.bytes.length > 10000);
  assert.equal(p10.width, 1587);
  assert.equal(p10.height, 2245);
  assert.equal(p10.pageNumber, 11);
  assert.ok(p10.bytes instanceof Uint8Array && p10.bytes.length > 10000);
  assert.notEqual(Buffer.compare(Buffer.from(p0.bytes), Buffer.from(p10.bytes)), 0, 'Page 0 and Page 10 bytes must differ');
});

test('T1-F03-04: pdfimage.js extracts MediaBox / page geometry (~595x842 pt) in page order 1..11', () => {
  const pdfimage = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  assert.equal(typeof pdfimage.inspectPdfPages, 'function');
  const bytes = new Uint8Array(loadScannedPdf1());
  const info = pdfimage.inspectPdfPages(bytes);
  assert.equal(info.pageCount, 11);
  assert.equal(info.pages.length, 11);
  for (let i = 0; i < info.pages.length; i++) {
    const p = info.pages[i];
    assert.equal(p.pageNumber, i + 1);
    const mb = p.view || [0, 0, p.pageWidth, p.pageHeight];
    const w = Math.abs(mb[2] - mb[0]);
    const h = Math.abs(mb[3] - mb[1]);
    assert.ok(Math.abs(w - 595) < 5 && Math.abs(h - 842) < 5, `Expected ~595x842 MediaBox, got ${w}x${h}`);
  }
});

test('T1-F03-05: Import page lists 11 extracted scanned PDF pages and passes selected page or full pdfKey to OMR', () => {
  const bytes = loadScannedPdf1();
  const host = createWxHost({
    chooseFiles: [{ name: '身骑白马_扫描版.pdf', path: '/wx-user/scan.pdf', size: bytes.length }],
  });
  try {
    host.bootApp();
    host.stub.getFileSystemManager().writeFileSync('/wx-user/scan.pdf', bytes);
    const imp = host.loadPage('pages/import/import');
    imp.onLoad({ offline: '1' });
    imp.handleChoose();
    assert.equal(imp.data.pdfPages.length, 11);
    assert.equal(imp.data.pdfTotalCount, 11);
    assert.equal(imp.data.pdfTruncated, false);
    assert.equal(imp.data.busy, false);
    assert.ok(imp.data.pdfKey);

    imp.handlePdfPageTap({ currentTarget: { dataset: { index: 0 } } });
    const nav = host.lastNav();
    assert.ok(nav && nav.url.startsWith('/subpackages/omr/omr/omr?'), `Expected redirect to /subpackages/omr/omr/omr, got: ${nav && nav.url}`);
    const imagePath = host.queryOf(nav.url).get('imagePath');
    assert.ok(imagePath && host.files.has(imagePath), 'Selected PDF page PNG must be written to USER_DATA_PATH');
  } finally {
    host.cleanup();
  }
});

test('T2-F03-01: Empty 0-byte PDF file throws PDF_NOT_PDF and import page performs 0 nav / 0 storage writes', () => {
  const { extractImages } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  assert.throws(() => extractImages(new Uint8Array(0)), (err) => err && err.code === 'PDF_NOT_PDF');

  const host = createWxHost({
    chooseFiles: [{ name: 'empty.pdf', path: '/wx-user/empty.pdf', size: 0 }],
  });
  try {
    const app = host.bootApp();
    host.stub.getFileSystemManager().writeFileSync('/wx-user/empty.pdf', new Uint8Array(0));
    const imp = host.loadPage('pages/import/import');
    imp.onLoad({ offline: '1' });
    imp.handleChoose();
    assert.equal(imp.data.errorText, app.globalData.branding.importPage.pdfNotPdf);
    assert.equal(host.nav.length, 0);
    assert.equal(host.storage.size, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F03-02: Corrupt / truncated non-PDF bytes throw PDF_NOT_PDF and reset import busy=false', async () => {
  const { extractImages } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  assert.throws(() => extractImages(Uint8Array.from([0x00, 0x01, 0x02, 0x03])), (err) => err && err.code === 'PDF_NOT_PDF');
  const corrupt = Buffer.from('%NOT-A-PDF-CORRUPT-BYTES%', 'utf8');
  assert.throws(() => extractImages(new Uint8Array(corrupt)), (err) => err && err.code === 'PDF_NOT_PDF');

  const host = createWxHost({
    chooseFiles: [{ name: 'corrupt.pdf', path: '/wx-user/corrupt.pdf', size: corrupt.length }],
  });
  try {
    host.bootApp();
    host.stub.getFileSystemManager().writeFileSync('/wx-user/corrupt.pdf', corrupt);
    const imp = host.loadPage('pages/import/import');
    imp.onLoad({ offline: '1' });
    imp.handleChoose();
    assert.ok(imp.data.errorText.length > 0);
    assert.equal(imp.data.busy, false);
    assert.equal(host.nav.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F03-03: Encrypted PDF (/Encrypt dictionary) throws PDF_ENCRYPTED and shows pdfEncrypted', async () => {
  const { extractImages } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const { makeSyntheticMultiPagePdf } = require('./helpers/fixtures.cjs');
  const encBytes = await makeSyntheticMultiPagePdf(2, { encrypted: true, withImages: true });
  assert.throws(() => extractImages(new Uint8Array(encBytes)), (err) => err && err.code === 'PDF_ENCRYPTED');

  const host = createWxHost({
    chooseFiles: [{ name: 'locked.pdf', path: '/wx-user/locked.pdf', size: encBytes.length }],
  });
  try {
    const app = host.bootApp();
    host.stub.getFileSystemManager().writeFileSync('/wx-user/locked.pdf', encBytes);
    const imp = host.loadPage('pages/import/import');
    imp.onLoad({ offline: '1' });
    imp.handleChoose();
    assert.equal(imp.data.errorText, app.globalData.branding.importPage.pdfEncrypted);
    assert.equal(host.nav.length, 0);
    assert.equal(host.storage.size, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F03-04: PDF > 50 MB / Page image > 20 MB / > 30 pages limits enforced', async () => {
  const { PDFDocument } = loadPdfLib();
  const pdfDoc = await PDFDocument.create();
  const img = await pdfDoc.embedPng(makeBlankWhitePng(8, 8));
  for (let i = 0; i < 35; i++) {
    const p = pdfDoc.addPage([595, 842]);
    p.drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
  }
  const pdf35 = await pdfDoc.save({ useObjectStreams: false });
  const giantPdf = buildGiantWhitePdfBytes(2650, 2650); // 1 page whose decoded RGB PNG > 20 MB

  const host = createWxHost({
    chooseFiles: [
      { name: 'too-big.pdf', path: '/wx-user/too-big.pdf', size: 51 * 1024 * 1024 },
      { name: 'many.pdf', path: '/wx-user/many.pdf', size: pdf35.length },
      { name: 'giant-img.pdf', path: '/wx-user/giant-img.pdf', size: giantPdf.length },
    ],
  });
  try {
    const app = host.bootApp();
    const imp = host.loadPage('pages/import/import');
    imp.onLoad({ offline: '1' });

    // 1) > 50 MB rejected pre-read
    imp.handleChoose();
    assert.equal(imp.data.errorText, app.globalData.branding.importPage.pdfFileTooLarge);

    // 2) 35-page PDF truncated to 30 pages with pdfTruncated=true
    host.stub.getFileSystemManager().writeFileSync('/wx-user/many.pdf', pdf35);
    imp.handleChoose();
    assert.equal(imp.data.pdfPages.length, 30);
    assert.equal(imp.data.pdfTruncated, true);

    // 3) > 20 MB single-page decoded PNG rejected on openPdfPage
    host.stub.getFileSystemManager().writeFileSync('/wx-user/giant-img.pdf', giantPdf);
    imp.handleChoose();
    assert.equal(imp.data.errorText, app.globalData.branding.importPage.pdfImageTooLarge);
    assert.equal(host.nav.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F03-05: Unsupported PDF image filters (CCITT/CMYK/Predictor>=2) skipped and SMask excluded', () => {
  const { extractImages } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const allUnsupported = buildUnsupportedFilterPdfBytes(false);
  assert.throws(() => extractImages(allUnsupported), (err) => err && err.code === 'PDF_NO_IMAGE');

  const withOneValid = buildUnsupportedFilterPdfBytes(true);
  const out = extractImages(withOneValid);
  assert.equal(out.images.length, 1, 'SMask must be excluded and only the 1 valid image returned');
  assert.equal(out.skipped.length, 3, 'CCITT, CMYK, and Predictor=12 must all be recorded in skipped');
});

// ============================================================================
// F04: Offline Scanned Staff OMR (T1-F04-01..05, T2-F04-01..05)
// ============================================================================

test('T1-F04-01: Offline scanned staff OMR bundle loads from subpackages/omr/ without network, DOM, or ONNX', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const host = createWxHost({ throwOnNetwork: true });
  try {
    const omrStaff = require(OMR_STAFF_UTIL);
    omrStaff.resetOmrCoreCache();
    assert.equal(typeof omrStaff.loadOmrCore, 'function');
    assert.equal(typeof omrStaff.recognizeScannedPdf, 'function');
    assert.equal(typeof omrStaff.recognizeSingleStaffPixels, 'function');
    const core = await omrStaff.loadOmrCore();
    assert.equal(typeof core.recognizeScannedPages, 'function');
    assert.equal(typeof core.createOmrReviewSession, 'function');
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T1-F04-02: Offline scanned staff OMR recognizes real scanned SATB+piano page from 身骑白马', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const res = await getScannedPage2Omr();
  assert.ok(res && res.result && res.result.xml, 'Scanned OMR must return non-null MusicXML');
  assert.match(res.result.xml, /<note id="omr\d+"/, 'Emitted XML must preserve <note id="omrK">');
  assert.ok(res.result.stats.notes > 0, `Expected notes > 0, got ${res.result.stats.notes}`);
  assert.ok(res.result.stats.staves >= 4, `Expected staves >= 4, got ${res.result.stats.staves}`);
});

test('T1-F04-03: Offline scanned OMR retains noteBoxes and markBoxes with source page & coordinates', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const { result } = await getScannedPage2Omr();
  const ids = [...result.xml.matchAll(/<note id="(omr\d+)"/g)].map((m) => m[1]);
  assert.ok(ids.length > 0, 'Expected <note id="omrK"> ids in XML');
  assert.ok(result.noteBoxes && result.noteBoxes.size > 0, 'noteBoxes must be populated');
  for (const id of ids.slice(0, 30)) {
    const entry = result.noteBoxes.get(id);
    assert.ok(entry && entry.box, `Missing noteBox for ${id}`);
    assert.ok(typeof entry.page === 'number' && entry.box.right > entry.box.left && entry.box.bottom > entry.box.top);
  }
  assert.ok(result.markBoxes && result.markBoxes.size > 0, 'markBoxes must be populated');
});

test('T1-F04-04: Offline scanned OMR separates piano vs vocal staves and preserves rests', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const omrStaff = require(OMR_STAFF_UTIL);
  const twoPagePdf = await buildTwoPageScannedPdfFromFixture();
  const res = await omrStaff.recognizeScannedPdf(twoPagePdf, {
    title: '身骑白马 p1-p2',
    yieldBetweenPages: false,
  });
  assert.ok(res.result.stats.parts >= 5, `Expected SATB + piano (>= 5 parts), got ${res.result.stats.parts}`);
  assert.match(res.result.xml, /<rest\b/, 'Vocal rests during piano intro must be preserved as <rest/>');
});

test('T1-F04-05: Offline scanned OMR runs page-by-page with sequential onPage callback and zero network calls', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const omrStaff = require(OMR_STAFF_UTIL);
  const twoPagePdf = await buildTwoPageScannedPdfFromFixture();
  const host = createWxHost({ throwOnNetwork: true });
  try {
    const progress = [];
    await omrStaff.recognizeScannedPdf(twoPagePdf, {
      title: 'Sequential Offline',
      yieldBetweenPages: false,
      onPage: (done, total) => progress.push([done, total]),
    });
    assert.deepEqual(progress, [[1, 2], [2, 2]]);
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F04-01: Blank white image (0 staves) fed to scanned OMR never invents notes', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const omrStaff = require(OMR_STAFF_UTIL);
  const blankRgb = new Uint8Array(1000 * 1400 * 3).fill(255);
  const res = await omrStaff.recognizeSingleStaffPixels({ width: 1000, height: 1400, data: blankRgb }, { title: 'Blank' });
  assert.equal(res.result.xml, null, 'Blank image must return xml: null');
  assert.equal(res.result.stats.notes, 0, 'Blank image must produce 0 notes');
  assert.throws(() => res.result.rebuild([]), /没有谱表/);
});

test('T2-F04-02: Corrupt / empty image buffer fed to scanned OMR fails cleanly without crashing', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const omrStaff = require(OMR_STAFF_UTIL);
  const emptyRes = await omrStaff.recognizeSingleStaffPixels({ width: 0, height: 0, data: new Uint8Array(0) }, { title: 'Bad' });
  assert.equal(emptyRes.result.xml, null, 'Empty pixel buffer must return xml: null');
  assert.equal(emptyRes.result.stats.notes, 0, 'Empty pixel buffer must produce 0 notes');
  await assert.rejects(
    async () => omrStaff.recognizeScannedPdf(new Uint8Array([1, 2, 3, 4]), { title: 'Bad PDF' }),
    (err) => err && err.code === 'PDF_NOT_PDF',
  );
});

test('T2-F04-03: Scanned page with uncertain glyphs triggers explicit ambiguity flags rather than silent drops', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const { result, session } = await getScannedPage2Omr();
  const state = session.getState();
  assert.ok(result.stats.unknown > 0, `Expected stats.unknown > 0, got ${result.stats.unknown}`);
  assert.ok(state.ambiguities.length > 0, 'Session must list unresolved ambiguities');
  assert.equal(state.hasAmbiguity, true);
});

test('T2-F04-04: 5-part SATB + Piano page (身骑白马 p2) does not collapse piano into 4 vocal parts', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const { result } = await getScannedPage2Omr();
  assert.ok(result.stats.parts >= 5, `5+ part SATB+piano must not be silently collapsed into 4 parts (got ${result.stats.parts})`);
});

test('T2-F04-05: Memory-bounded page-by-page cancellation mid-PDF aborts cleanly with 0 published SongRecords', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const omrStaff = require(OMR_STAFF_UTIL);
  const pdfBytes = new Uint8Array(loadScannedPdf1());
  const host = createWxHost();
  try {
    let doneCount = 0;
    await assert.rejects(
      async () => omrStaff.recognizeScannedPdf(pdfBytes, {
        yieldBetweenPages: false,
        onPage: (d) => { doneCount = d; },
        cancelled: () => doneCount >= 3,
      }),
      /取消|cancel/i,
    );
    assert.equal(doneCount, 3);
    assert.equal(host.storage.size, 0, 'Cancelled OMR must not persist partial SongRecord');
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// F05: Source-Box Proofing, Mapping & ScoreDoc Invalidation (T1-F05-01..05, T2-F05-01..05)
// ============================================================================

test('T1-F05-01: Proofing page (subpackages/omr/omr/omr) displays scanned staff source image, noteBoxes/markBoxes overlays, and ambiguities', async () => {
  const { extractPageImage } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const p2Png = extractPageImage(new Uint8Array(loadScannedPdf1()), 1);
  const host = createWxHost();
  try {
    host.bootApp();
    host.stub.getFileSystemManager().writeFileSync('/wx-user/p2.png', p2Png.bytes);
    const omr = host.loadPage('subpackages/omr/omr/omr');
    omr.onLoad({ mode: 'staff', title: '身骑白马 p2' });
    await omr.decodeAndRecognizeStaffImage('/wx-user/p2.png');

    assert.equal(omr.data.mode, 'staff');
    assert.equal(omr.data.staffReady, true);
    assert.equal(omr.data.sourcePageImage, '/wx-user/p2.png');
    assert.ok(omr.data.pageNoteBoxes.length > 0, 'pageNoteBoxes must be populated');
    assert.ok(omr.data.pageMarkBoxes.length > 0, 'pageMarkBoxes must be populated');
    assert.ok(omr.data.ambiguities.length > 0, 'ambiguities must be surfaced');
    assert.equal(omr.data.canConfirm, false, 'Unresolved ambiguities must block confirmation');

    const firstId = omr.data.pageNoteBoxes[0].id;
    omr.handleBoxTap({ currentTarget: { dataset: { id: firstId } } });
    assert.equal(omr.data.selectedOmrId, firstId);
  } finally {
    host.cleanup();
  }
});

test('T1-F05-02: Proofing correction updates MusicXML with <note id="omrK"> and stores sidecar in omrstore.js keyed by songId+revision', async () => {
  assertM2ModuleExists(OMR_STORE_UTIL, 'miniprogram/utils/omrstore.js');
  const omrstore = require(OMR_STORE_UTIL);
  const { extractPageImage } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const { getSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const { sha256Text } = require(path.join(MP, 'utils', 'sha256.js'));
  const { loadScoreDoc } = loadCoreModel();

  const p2Png = extractPageImage(new Uint8Array(loadScannedPdf1()), 1);
  const host = createWxHost();
  try {
    host.bootApp();
    host.stub.getFileSystemManager().writeFileSync('/wx-user/p2.png', p2Png.bytes);
    const omr = host.loadPage('subpackages/omr/omr/omr');
    omr.onLoad({ mode: 'staff', title: 'OMR Proofed' });
    await omr.decodeAndRecognizeStaffImage('/wx-user/p2.png');

    // Attempt confirm while unresolved -> must stay blocked
    omr.handleConfirm();
    assert.equal(host.nav.length, 0, 'Unresolved ambiguities must block handleConfirm');

    // Resolve all ambiguities & add a tempo correction
    for (const amb of omr.data.ambiguities) {
      omr.handleResolveAmbiguity({ currentTarget: { dataset: { id: amb.id } } });
    }
    assert.equal(omr.data.hasAmbiguity, false);
    assert.equal(omr.data.canConfirm, true);

    omr.handleConfirm();
    const nav = host.lastNav();
    assert.ok(nav && nav.url.startsWith('/subpackages/omr/mapping/mapping?id='));
    const songId = host.queryOf(nav.url).get('id');
    const saved = getSong(songId);
    assert.ok(saved && /<note id="omr\d+"/.test(saved.xml));
    assert.equal(saved.revision, sha256Text(saved.xml));
    assert.equal(loadScoreDoc(saved.xml).songs.length, 1);

    const sidecar = omrstore.getOmr(songId, saved.revision);
    assert.equal(sidecar.valid, true);
    assert.equal(sidecar.data.confirmed, true);
    assert.ok(Object.keys(sidecar.data.noteBoxes).length > 0);
  } finally {
    host.cleanup();
  }
});

test('T1-F05-03: Mapping page suggests & confirms 4 distinct SATB lanes yielding 4 monophonic parts + SourceLink[]', () => {
  const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong, getSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const { loadScoreDoc, projectChoir } = loadCoreModel();

  const host = createWxHost();
  try {
    host.bootApp();
    const model = songFromMusicXml(loadSatbMusicXml(), { source: 'musicxml', fallbackTitle: 'SATB' });
    putSong(model);
    const mp = host.loadPage('subpackages/omr/mapping/mapping');
    mp.onLoad({ id: model.id });
    assert.equal(mp.data.rows.length, 4);
    assert.equal(mp.data.canConfirm, true);
    mp.handleConfirm();
    assert.deepEqual(host.lastNav(), { type: 'switchTab', url: '/pages/select/select' });
    assert.equal(getApp().globalData.pendingSelectSongId, model.id);

    const saved = getSong(model.id);
    assert.ok(saved && saved.mapping);
    assert.equal(saved.mapping.bindings.length, 4);
    assert.ok(saved.mapping.bindings.every((b) => b.confirmed === true));

    const proj = projectChoir(loadScoreDoc(saved.xml), saved.mapping, saved.revision);
    assert.deepEqual(proj.issues, []);
    assert.ok(proj.doc && proj.doc.songs[0].parts.length === 4);
    assert.ok(proj.links.length > 0);
  } finally {
    host.cleanup();
  }
});

test('T1-F05-04: Explicit NoteChoice resolves divisi/chord without silent highest-note split (including mapping.js UI)', () => {
  const { loadScoreDoc, projectChoir, chordSignature } = loadCoreModel();
  const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong, getSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const { sha256Text } = require(path.join(MP, 'utils', 'sha256.js'));

  const divisiXml = makeDivisiXml();
  const rev = sha256Text(divisiXml);
  const doc = loadScoreDoc(divisiXml);
  const sPart = doc.songs[0].parts.find((p) => p.id === 'S');
  const chordEntries = sPart.measures[0].elements
    .map((el, ei) => ({ el, ei }))
    .filter(({ el }) => el.kind === 'chord' && !el.rest && el.notes.length > 1);
  assert.equal(chordEntries.length, 2);

  // 1) Without NoteChoice -> MUST fail with polyphony
  const badMapping = {
    version: 1,
    revision: rev,
    bindings: [
      { role: 'S', partId: 'S', staff: 1, voice: 1, name: 'S', confirmed: true, allowUnison: true },
      { role: 'A', partId: 'S', staff: 1, voice: 1, name: 'A', confirmed: true, allowUnison: true },
      { role: 'T', partId: 'T', staff: 1, voice: 1, name: 'T', confirmed: true },
      { role: 'B', partId: 'B', staff: 1, voice: 1, name: 'B', confirmed: true },
    ],
  };
  const rejected = projectChoir(doc, badMapping, rev);
  assert.equal(rejected.doc, null);
  assert.ok(rejected.issues.some((i) => i.code === 'polyphony'));

  // 2) Exercise mapping.js interactive NoteChoice resolution
  const host = createWxHost();
  try {
    host.bootApp();
    const model = songFromMusicXml(divisiXml, { source: 'musicxml', fallbackTitle: 'Divisi' });
    putSong(model);
    const mp = host.loadPage('subpackages/omr/mapping/mapping');
    mp.onLoad({ id: model.id });

    assert.equal(mp.data.canConfirm, false, 'Unresolved divisi must block confirm');
    assert.equal(mp.data.polyphonyItems.length, 2);

    // Map A to the same S lane with unison allowed, then assign explicit NoteChoice 0 to S and 1 to A
    mp.applyLaneForRole('A', 0);
    mp.handleUnisonChange({ detail: { value: true } });
    for (const { ei } of chordEntries) {
      mp.handleSelectChordNote({ currentTarget: { dataset: { role: 'S', measure: 0, entry: ei, noteIndex: 0 } } });
      mp.handleSelectChordNote({ currentTarget: { dataset: { role: 'A', measure: 0, entry: ei, noteIndex: 1 } } });
    }
    assert.equal(mp.data.canConfirm, true);
    mp.handleConfirm();

    const saved = getSong(model.id);
    assert.ok(saved && saved.mapping);
    const proj = projectChoir(doc, saved.mapping, rev);
    assert.deepEqual(proj.issues, []);
    assert.equal(proj.doc.songs[0].parts[0].measures[0].elements[0].notes[0].pitch.step, 'G');
    assert.equal(proj.doc.songs[0].parts[1].measures[0].elements[0].notes[0].pitch.step, 'E');
  } finally {
    host.cleanup();
  }
});

test('T1-F05-05: revision change invalidates OMR sidecar (omrstore.js), mapping, and derived plans', () => {
  assertM2ModuleExists(OMR_STORE_UTIL, 'miniprogram/utils/omrstore.js');
  const omrstore = require(OMR_STORE_UTIL);
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { buildImportedPlan } = require(path.join(MP, 'utils', 'songplan.js'));
  const { loadScoreDoc, projectChoir } = loadCoreModel();

  const host = createWxHost();
  try {
    const xml1 = loadSatbMusicXml();
    const xml2 = xml1.replace('<step>C</step>', '<step>D</step>');
    const m1 = songFromMusicXml(xml1, { source: 'omr', fallbackTitle: 'Rev Test' });
    const m2 = songFromMusicXml(xml2, { source: 'omr', fallbackTitle: 'Rev Test' });
    assert.notEqual(m1.revision, m2.revision);

    omrstore.putOmr({
      songId: m1.id,
      revision: m1.revision,
      noteBoxes: { omr1: { page: 0, box: { left: 1, right: 2, top: 3, bottom: 4 } } },
      confirmed: true,
      hasAmbiguity: false,
    });
    const lookup2 = omrstore.getOmr(m1.id, m2.revision);
    assert.equal(lookup2.valid, false);
    assert.equal(lookup2.stale, true);

    const confirmed1 = confirmMapping(m1, makeConfirmatoryBindings(m1));
    const proj = projectChoir(loadScoreDoc(xml2), confirmed1.mapping, m2.revision);
    assert.equal(proj.doc, null);
    assert.ok(proj.issues.some((i) => i.code === 'revision'));

    const staleModel = { ...m2, mapping: confirmed1.mapping };
    assert.throws(() => buildImportedPlan(staleModel, 'S', 1), /revision|映射无效/);
  } finally {
    host.cleanup();
  }
});

test('T2-F05-01: Divisi / 2-note chord in S lane without explicit NoteChoice blocks confirmation (never picks highest note)', () => {
  const omrstore = require(OMR_STORE_UTIL);
  const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong, getSong } = require(path.join(MP, 'utils', 'songstore.js'));

  const host = createWxHost();
  try {
    host.bootApp();
    const model = songFromMusicXml(makeDivisiXml(), { source: 'omr', fallbackTitle: 'Divisi Guard' });
    putSong(model);
    omrstore.putOmr({
      songId: model.id,
      revision: model.revision,
      mode: 'raster',
      confirmed: true,
      hasAmbiguity: false,
    });
    const mp = host.loadPage('subpackages/omr/mapping/mapping');
    mp.onLoad({ id: model.id });
    assert.equal(mp.data.omrBlocked, false);
    assert.equal(mp.data.canConfirm, false);
    assert.equal(mp.data.polyphonyItems.length, 2);
    mp.handleConfirm();
    assert.equal(getSong(model.id).mapping, null, 'Unresolved polyphony must never save mapping');
    assert.ok(mp.data.errorText.length > 0, 'Must surface explicit polyphony error');
  } finally {
    host.cleanup();
  }
});

test('T2-F05-02: Partial chord allocation leaves second tone unassigned and fails projectChoir', () => {
  const { loadScoreDoc, projectChoir, chordSignature } = loadCoreModel();
  const { sha256Text } = require(path.join(MP, 'utils', 'sha256.js'));
  const xml = makeDivisiXml();
  const rev = sha256Text(xml);
  const doc = loadScoreDoc(xml);
  const sPart = doc.songs[0].parts.find((p) => p.id === 'S');
  const chords = sPart.measures[0].elements
    .map((el, ei) => ({ el, ei }))
    .filter(({ el }) => el.kind === 'chord' && !el.rest && el.notes.length > 1);

  const partialChoices = chords.map(({ el, ei }) => ({ measure: 0, entry: ei, signature: chordSignature(el), noteIndex: 0 }));
  const mapping = {
    version: 1,
    revision: rev,
    bindings: [
      { role: 'S', partId: 'S', staff: 1, voice: 1, name: 'S', confirmed: true, notes: partialChoices },
      { role: 'A', partId: 'A', staff: 1, voice: 1, name: 'A', confirmed: true },
      { role: 'T', partId: 'T', staff: 1, voice: 1, name: 'T', confirmed: true },
      { role: 'B', partId: 'B', staff: 1, voice: 1, name: 'B', confirmed: true },
    ],
  };
  const proj = projectChoir(doc, mapping, rev);
  assert.equal(proj.doc, null, 'Partial chord allocation must not silently drop unassigned note');
  assert.ok(proj.issues.some((i) => i.code === 'unassigned'), 'Must report unassigned issue');
});

test('T2-F05-03: Unconfirmed unison (two roles share same lane without allowUnison) blocks confirmation', () => {
  const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong, getSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const host = createWxHost({ actionSheetTapIndex: 0 });
  try {
    const app = host.bootApp();
    const model = songFromMusicXml(loadSatbMusicXml(), { source: 'musicxml', fallbackTitle: 'Unison Guard' });
    putSong(model);
    const mp = host.loadPage('subpackages/omr/mapping/mapping');
    mp.onLoad({ id: model.id });
    mp.handleRowTap({ currentTarget: { dataset: { role: 'A' } } });
    assert.equal(mp.data.hasUnison, true);
    assert.equal(mp.data.canConfirm, false);
    assert.equal(mp.data.errorText, app.globalData.branding.mapping.unisonBlocked);
    mp.handleConfirm();
    assert.equal(getSong(model.id).mapping, null);
  } finally {
    host.cleanup();
  }
});

test('T2-F05-04: [FAIL_UNTIL_M2] Unresolved OMR ambiguity blocks publication, mapping, scoreview, and practice entry', () => {
  assertM2ModuleExists(OMR_STORE_UTIL, 'miniprogram/utils/omrstore.js');
  const omrstore = require(OMR_STORE_UTIL);
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong } = require(path.join(MP, 'utils', 'songstore.js'));

  const host = createWxHost();
  try {
    host.bootApp();
    const base = songFromMusicXml(loadSatbMusicXml(), { source: 'omr', fallbackTitle: 'Ambiguous OMR' });
    const ambiguous = { ...confirmMapping(base, makeConfirmatoryBindings(base)), hasAmbiguity: true };
    putSong(ambiguous);
    omrstore.putOmr({
      songId: ambiguous.id,
      revision: ambiguous.revision,
      confirmed: false,
      hasAmbiguity: true,
      ambiguities: [{ id: 'amb-1', reason: 'low-confidence' }],
    });

    // mapping blocks confirm
    const mp = host.loadPage('subpackages/omr/mapping/mapping');
    mp.onLoad({ id: ambiguous.id });
    assert.equal(mp.data.omrBlocked, true);
    assert.equal(mp.data.canConfirm, false);

    // select blocks scoreview & practice
    const select = host.loadPage('pages/select/select');
    select.onLoad({ songId: ambiguous.id });
    select.onShow();
    select.handlePartTap({ currentTarget: { dataset: { id: 'S' } } });
    select.handleScore();
    assert.equal(host.nav.length, 0, 'select.handleScore must block ambiguous song');
    select.handleStart();
    assert.equal(host.nav.length, 0, 'select.handleStart must block ambiguous song');

    // Direct scoreview & practice entry must also block ambiguous song
    const sv = host.loadPage('subpackages/score/workbench/workbench');
    sv.onLoad({ songId: ambiguous.id });
    assert.equal(sv.data.fallback, true, '[FAIL_UNTIL_M2] scoreview must block direct open of ambiguous SongRecord');

    const pr = host.loadPage('subpackages/score/workbench/workbench');
    pr.onLoad({ mode: 'practice', songId: ambiguous.id, role: 'S' });
    assert.ok(!pr.plan, '[FAIL_UNTIL_M2] practice must block direct open of ambiguous SongRecord');
  } finally {
    host.cleanup();
  }
});

test('T2-F05-05: Source XML edit changes revision and invalidates OMR/mapping/scoreview/practice caches', () => {
  assertM2ModuleExists(OMR_STORE_UTIL, 'miniprogram/utils/omrstore.js');
  const omrstore = require(OMR_STORE_UTIL);
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const { buildScoreData } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  const { buildImportedPlan } = require(path.join(MP, 'utils', 'songplan.js'));

  const host = createWxHost();
  try {
    const xml1 = loadSatbMusicXml();
    const xml2 = xml1.replace('<step>C</step>', '<step>D</step>');
    const base1 = songFromMusicXml(xml1, { source: 'omr' });
    const m1 = confirmMapping(base1, makeConfirmatoryBindings(base1));
    const m2Base = songFromMusicXml(xml2, { source: 'omr' });
    assert.notEqual(m1.revision, m2Base.revision);

    omrstore.putOmr({ songId: m1.id, revision: m1.revision, confirmed: true, hasAmbiguity: false });
    assert.equal(omrstore.getOmr(m1.id, m2Base.revision).valid, false);
    assert.equal(omrstore.invalidateIfRevisionChanged(m1.id, m2Base.revision), true);
    assert.equal(omrstore.getOmr(m1.id, m1.revision).status, 'missing');

    const stale = { ...m2Base, id: m1.id, mapping: m1.mapping };
    putSong(stale);
    assert.throws(() => buildScoreData(stale.id), /revision|映射无效/);
    assert.throws(() => buildImportedPlan(stale, 'S', 1), /revision|映射无效/);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// Tier 3 Cross-Feature Combinations in R2 Scope (T3-01, T3-06, T3-09, T3-10, T3-13)
// ============================================================================

test('T3-01: Scanned PDF -> page extraction -> offline OMR -> proofing -> MusicXML -> loadScoreDoc -> projectChoir', async () => {
  assertM2ModuleExists(OMR_SUBPKG_DIR, 'subpackages/omr directory');
  assertM2ModuleExists(OMR_STAFF_UTIL, 'miniprogram/subpackages/omr/utils/omr-staff.js');
  const { result, session } = await getScannedPage2Omr();
  assert.ok(result.xml && /<note id="omr\d+"/.test(result.xml));
  assert.ok(result.noteBoxes && result.noteBoxes.size > 0);

  for (const amb of session.getState().ambiguities) {
    session.resolveAmbiguity(amb.id);
  }
  const { suggestBindings } = require(path.join(MP, 'utils', 'mapping-suggest.js'));
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { loadScoreDoc, projectChoir } = loadCoreModel();

  // Resolve any divisi chords in suggested vocal lanes during proofing
  let proofedXml = session.exportMusicXml();
  let sug = suggestBindings(loadScoreDoc(proofedXml));
  let initialBindings = sug.suggestions.map((s) => ({
    role: s.role,
    partId: s.lane.partId,
    staff: s.lane.staff,
    voice: s.lane.voice,
    name: s.role,
    confirmed: true,
  }));
  let preCheck = projectChoir(loadScoreDoc(proofedXml), { version: 1, revision: 'tmp', bindings: initialBindings }, 'tmp');
  for (const iss of preCheck.issues.filter((i) => i.code === 'polyphony')) {
    const b = initialBindings.find((x) => x.role === iss.role);
    if (b) {
      session.splitChordVoice(
        { partId: b.partId, measureIndex: iss.measure, entryIndex: iss.entry },
        { keepNoteIndex: 0, secondaryVoice: 2 },
      );
    }
  }
  proofedXml = session.exportMusicXml();
  const model = songFromMusicXml(proofedXml, { source: 'omr', fallbackTitle: '身骑白马' });
  sug = suggestBindings(loadScoreDoc(model.xml));
  const bindings = sug.suggestions.map((s) => ({
    role: s.role,
    partId: s.lane.partId,
    staff: s.lane.staff,
    voice: s.lane.voice,
    name: s.role,
    confirmed: true,
  }));
  const confirmed = confirmMapping(model, bindings);
  const proj = projectChoir(loadScoreDoc(confirmed.xml), confirmed.mapping, confirmed.revision);
  assert.deepEqual(proj.issues, []);
  assert.equal(proj.doc.songs[0].parts.length, 4);
  assert.ok(proj.links.length > 0);
});

test('T3-06: Source XML edit -> revision sha256 change invalidates OMR provenance, mapping, scoreview, and practice', () => {
  assertM2ModuleExists(OMR_STORE_UTIL, 'miniprogram/utils/omrstore.js');
  const omrstore = require(OMR_STORE_UTIL);
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong } = require(path.join(MP, 'utils', 'songstore.js'));

  const host = createWxHost();
  try {
    host.bootApp();
    const xml1 = loadSatbMusicXml();
    const xml2 = xml1.replace('<step>E</step>', '<step>F</step>');
    const base1 = songFromMusicXml(xml1, { source: 'omr' });
    const m1 = confirmMapping(base1, makeConfirmatoryBindings(base1));
    const m2 = songFromMusicXml(xml2, { source: 'omr' });
    assert.notEqual(m1.revision, m2.revision);

    omrstore.putOmr({ songId: m1.id, revision: m1.revision, confirmed: true, hasAmbiguity: false });
    assert.equal(omrstore.getOmr(m1.id, m2.revision).stale, true);

    putSong({ ...m2, id: m1.id, mapping: m1.mapping });
    const sv = host.loadPage('subpackages/score/workbench/workbench');
    sv.onLoad({ songId: m1.id });
    assert.equal(sv.data.fallback, true);

    const pr = host.loadPage('subpackages/score/workbench/workbench');
    pr.onLoad({ mode: 'practice', songId: m1.id, role: 'S' });
    assert.ok(!pr.plan, 'practice must not compile PerformancePlan for stale mapping');
    assert.ok(host.lastNav() && host.lastNav().url.startsWith('/subpackages/omr/mapping/mapping'));
  } finally {
    host.cleanup();
  }
});

test('T3-09: Vector PDF OMR (recognizeStaffDoc) and Scanned PDF OMR converge on single ScoreDoc + PerformancePlan', async () => {
  const pdfjs = await loadPdfJs();
  const { recognizeStaffDoc, loadGlyphMap } = loadStaffOmr();
  const { suggestBindings } = require(path.join(MP, 'utils', 'mapping-suggest.js'));
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { buildImportedPlan } = require(path.join(MP, 'utils', 'songplan.js'));
  const { loadScoreDoc } = loadCoreModel();

  // Vector path
  const vecOut = await recognizeStaffDoc(makeSyntheticVectorPdfDoc(pdfjs.OPS), pdfjs.OPS, loadGlyphMap(), undefined, {
    noteIds: true,
    title: 'Vector Song',
  });
  const vecBase = songFromMusicXml(vecOut.musicxml, { source: 'omr', fallbackTitle: 'Vector Song' });
  const vecModel = confirmMapping(vecBase, makeConfirmatoryBindings(vecBase));
  const vecPlan = buildImportedPlan(vecModel, 'S', 1);
  assert.ok(vecPlan.notes.length > 0 && vecPlan.durationSeconds > 0);

  // Scanned path (M2 mini program bridge) — resolve any divisi chords if not yet split (order-independent)
  const { session } = await getScannedPage2Omr();
  let scanXml = session.exportMusicXml();
  let scanRaw = songFromMusicXml(scanXml, { source: 'omr', fallbackTitle: 'Scanned Song' });
  let sug = suggestBindings(loadScoreDoc(scanRaw.xml));
  let bindings = sug.suggestions.map((s) => ({
    role: s.role,
    partId: s.lane.partId,
    staff: s.lane.staff,
    voice: s.lane.voice,
    name: s.role,
    confirmed: true,
  }));
  const { projectChoir } = loadCoreModel();
  const preCheck = projectChoir(loadScoreDoc(scanRaw.xml), { version: 1, revision: scanRaw.revision, bindings }, scanRaw.revision);
  for (const iss of preCheck.issues.filter((i) => i.code === 'polyphony')) {
    const b = bindings.find((x) => x.role === iss.role);
    if (b) {
      session.splitChordVoice(
        { partId: b.partId, measureIndex: iss.measure, entryIndex: iss.entry },
        { keepNoteIndex: 0, secondaryVoice: 2 },
      );
    }
  }
  scanXml = session.exportMusicXml();
  scanRaw = songFromMusicXml(scanXml, { source: 'omr', fallbackTitle: 'Scanned Song' });
  sug = suggestBindings(loadScoreDoc(scanRaw.xml));
  bindings = sug.suggestions.map((s) => ({
    role: s.role,
    partId: s.lane.partId,
    staff: s.lane.staff,
    voice: s.lane.voice,
    name: s.role,
    confirmed: true,
  }));
  const scanModel = confirmMapping(scanRaw, bindings);
  const scanPlan = buildImportedPlan(scanModel, 'S', 1);
  assert.ok(scanPlan.notes.length > 0 && scanPlan.durationSeconds > 0);
});

test('T3-10: [FAIL_UNTIL_M2] Unresolved ambiguity / unconfirmed mapping blocks BOTH R3 (scoreview + PDF export) and R4 (practice)', async () => {
  assertM2ModuleExists(OMR_STORE_UTIL, 'miniprogram/utils/omrstore.js');
  const omrstore = require(OMR_STORE_UTIL);
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong } = require(path.join(MP, 'utils', 'songstore.js'));

  const host = createWxHost();
  try {
    host.bootApp();
    const unconfirmed = songFromMusicXml(loadSatbMusicXml(), { source: 'omr', fallbackTitle: 'Unconfirmed' });
    putSong(unconfirmed);

    const sv1 = host.loadPage('subpackages/score/workbench/workbench');
    sv1.onLoad({ songId: unconfirmed.id });
    assert.equal(sv1.data.fallback, true);

    const pr1 = host.loadPage('subpackages/score/workbench/workbench');
    pr1.onLoad({ mode: 'practice', songId: unconfirmed.id, role: 'S' });
    assert.ok(host.lastNav() && host.lastNav().url.startsWith('/subpackages/omr/mapping/mapping'));

    // Now test ambiguous confirmed song
    const amb = { ...confirmMapping(unconfirmed, makeConfirmatoryBindings(unconfirmed)), hasAmbiguity: true };
    putSong(amb);
    omrstore.putOmr({ songId: amb.id, revision: amb.revision, confirmed: false, hasAmbiguity: true });

    const sv2 = host.loadPage('subpackages/score/workbench/workbench');
    sv2.onLoad({ songId: amb.id });
    assert.equal(sv2.data.fallback, true, '[FAIL_UNTIL_M2] scoreview must block ambiguous score');

    const { buildFullScoreSource } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
    assert.throws(
      () => buildFullScoreSource(amb.id),
      (err) => err && (err.code === 'SCORE_AMBIGUITY_REQUIRED' || /ambiguity|mapping|歧义/i.test(err.message)),
    );
    const pdfRes = await sv2.handleExportPdf();
    assert.equal(pdfRes, null, '[FAIL_UNTIL_M2] scoreview handleExportPdf must return null for ambiguous score');
    const writtenPdfs = [...host.files.keys()].filter((k) => /\.pdf$/i.test(k));
    assert.deepEqual(writtenPdfs, [], 'Ambiguous score must write zero PDF files');

    const pr2 = host.loadPage('subpackages/score/workbench/workbench');
    pr2.onLoad({ mode: 'practice', songId: amb.id, role: 'S' });
    assert.ok(!pr2.plan, '[FAIL_UNTIL_M2] practice must block ambiguous score');
  } finally {
    host.cleanup();
  }
});

test('T3-13: Large SongRecord (> 900 KB STORAGE_LIMIT) uses file-backed songstore, loads in scoreview & practice, and cleans up on removeSong', () => {
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong, getSong, removeSong, STORAGE_LIMIT } = require(path.join(MP, 'utils', 'songstore.js'));

  const host = createWxHost();
  try {
    host.bootApp();
    const baseXml = makeMultiTempoXml({ measures: 4, title: 'Large File-Backed Score' });
    const commentPad = `<!-- ${'x'.repeat(950 * 1024)} -->`;
    const bigXml = baseXml.replace('</score-partwise>', `${commentPad}</score-partwise>`);
    assert.ok(Buffer.byteLength(bigXml, 'utf8') > STORAGE_LIMIT, `Expected XML > ${STORAGE_LIMIT} bytes, got ${bigXml.length}`);

    const baseModel = songFromMusicXml(bigXml, { source: 'musicxml', fallbackTitle: 'Large Score' });
    const model = confirmMapping(baseModel, makeConfirmatoryBindings(baseModel));
    const id = putSong(model);

    const indexEntry = host.storage.get(`song:${id}`);
    assert.equal(indexEntry.fileBacked, true, 'Large SongRecord must be stored as fileBacked: true');
    assert.ok(host.files.has(indexEntry.path), 'File-backed SongRecord JSON must exist in virtual FS');

    const reloaded = getSong(id);
    assert.ok(reloaded && reloaded.id === id && reloaded.xml === bigXml);

    const sv = host.loadPage('subpackages/score/workbench/workbench');
    sv.onLoad({ songId: id });
    assert.equal(sv.data.measureCount, 4);

    const pr = host.loadPage('subpackages/score/workbench/workbench');
    pr.onLoad({ mode: 'practice', songId: id, role: 'S' });
    assert.ok(pr.plan && pr.plan.measures.length === 4);

    removeSong(id);
    assert.equal(host.files.has(indexEntry.path), false, 'removeSong must unlink file-backed JSON');
    assert.equal(getSong(id), null);
  } finally {
    host.cleanup();
  }
});

test('W2-M3 E2E: 10-page cloud PDF checkpoint/resume across app kill + cancel guard rejects late writebacks', async () => {
  const { createHandler } = require(path.join(path.resolve(MP, '..'), 'cloudfunctions', 'omr-pdf', 'index.js'));
  const { CLOUD_OMR_CHECKPOINT_KEY, getCloudOmrCheckpoint } = require(path.join(MP, 'utils', 'omrstore.js'));
  const { CLOUD_ENV_ID } = require(path.join(MP, 'utils', 'cloud-config.js'));
  const xmlText = loadSatbMusicXml();

  const bucket = new Map();
  const ROOT_URL = `cloud://${CLOUD_ENV_ID}.bucket/`;
  const pdfBytes = Buffer.from('%PDF-1.4\n%synthetic-10-page-pdf\n%%EOF');
  const carryA = { carryTime: { beats: 4, beatType: 4 }, wantHeader: false, openWedges: [] };
  const carryB = { carryTime: { beats: 3, beatType: 4 }, wantHeader: false, openWedges: [] };

  let failAfter4 = true;
  const scanLog = [];
  const fakeCore = {
    async inspectAndRoutePdf() {
      return { mode: 'scanned', pageCount: 10 };
    },
    async scannedPdfPageCount() {
      return 10;
    },
    async recognizeScannedPage(_bytes, pageIndex, opts) {
      scanLog.push({ pageIndex, hint: opts?.carryHint });
      const outCarry = pageIndex >= 2 ? carryB : carryA;
      return {
        pageIndex,
        pageBuffer: Buffer.from(JSON.stringify({ pageIndex, carryOut: outCarry })),
        carryOut: outCarry,
        wantHeaderNext: false,
        carryChanged: pageIndex === 2,
        stats: { notes: 4 },
      };
    },
    mergeScannedPages(pages, { title, pageCount }) {
      assert.equal(pages.length, 10);
      return {
        mode: 'scanned',
        pageCount,
        xml: xmlText,
        stats: { notes: 40 },
        reviewMeta: { status: 'draft', engine: 'staffomr', lowConfidenceCount: 0, items: [] },
      };
    },
  };

  const serverCloud = {
    getWXContext: () => ({ OPENID: 'singer1', APPID: 'wx9142fc0ff112bdba', ENV: CLOUD_ENV_ID }),
    async uploadFile({ cloudPath, fileContent }) {
      const fileID = ROOT_URL + cloudPath;
      bucket.set(fileID, Buffer.from(fileContent));
      return { fileID };
    },
    async downloadFile({ fileID }) {
      const hit = bucket.get(fileID);
      if (!hit) {
        const err = new Error('STORAGE_FILE_NONEXIST');
        err.errCode = -503003;
        throw err;
      }
      return { fileContent: new Uint8Array(hit) };
    },
    async deleteFile({ fileList }) {
      return {
        fileList: (fileList || []).map((id) => {
          bucket.delete(id);
          return { fileID: id, status: 0 };
        }),
      };
    },
  };

  const handler = createHandler({ cloud: serverCloud, core: fakeCore, allowMemoryJobStore: true });

  const clientCloud = {
    init() {},
    async downloadFile() { return { fileContent: new Uint8Array(0) }; },
    async uploadFile({ cloudPath, filePath }) {
      const fileID = ROOT_URL + cloudPath;
      const bytes = host.files.get(filePath) || pdfBytes;
      bucket.set(fileID, Buffer.from(bytes));
      return { fileID };
    },
    async callFunction({ data }) {
      if (failAfter4 && data.action === 'scanPage' && data.pageIndex >= 5) {
        return { result: { ok: false, code: 'OMR_CLOUD_FAILED', message: 'simulated drop' } };
      }
      return { result: await handler(data) };
    },
  };

  const host = createWxHost();
  try {
    host.stub.cloud = clientCloud;
    host.files.set('/wx-user/ten.pdf', Uint8Array.from(pdfBytes).buffer);
    host.bootApp();

    // Run 1: fails partway through 10-page PDF, leaving checkpoint on disk
    const imp1 = host.loadPage('pages/import/import');
    imp1.onLoad();
    const { runCloudPdfOmr } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'cloud-omr.js'));
    await assert.rejects(
      runCloudPdfOmr({ filePath: '/wx-user/ten.pdf', fileSize: pdfBytes.length, title: '十页测试', cloudApi: clientCloud, retryDelayMs: 0 }),
      { code: 'OMR_CLOUD_FAILED' },
    );

    const savedCp = host.storage.get(CLOUD_OMR_CHECKPOINT_KEY);
    assert.ok(savedCp && savedCp.jobId && savedCp.pageCount === 10);
    assert.ok(savedCp.scannedPages['0'] && savedCp.scannedPages['4']);

    // Simulated app kill & fresh import page boot
    failAfter4 = false;
    scanLog.length = 0;
    const imp2 = host.loadPage('pages/import/import');
    imp2.onLoad();
    assert.equal(imp2.data.resumeCheckpoint.jobId, savedCp.jobId);

    await imp2.handleResumeCloud();
    assert.equal(getCloudOmrCheckpoint(), null);
    assert.ok(host.lastNav() && host.lastNav().url.startsWith('/subpackages/score/workbench/workbench'));
    // Verify pages 0..2 were NOT re-scanned on resume, while 3..9 were rescanned/scanned with carryB propagation
    assert.equal(scanLog.some((s) => s.pageIndex <= 2), false);
    assert.ok(scanLog.some((s) => s.pageIndex === 3 && s.hint?.carryTime?.beats === 3));

    // Verify cancel guard rejects late in-flight writebacks on server
    const initRes = await handler({ action: 'initJob', jobId: 'cancel-late-1' });
    assert.equal(initRes.ok, true);
    const inputId = ROOT_URL + initRes.uploadPath;
    bucket.set(inputId, pdfBytes);
    const cancelRes = await handler({ action: 'cancelJob', jobId: 'cancel-late-1' });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, 'cancelled');
    const lateRes = await handler({ action: 'scanPage', jobId: 'cancel-late-1', fileID: inputId, pageIndex: 0 });
    assert.equal(lateRes.ok, false);
    assert.equal(lateRes.code, 'OMR_JOB_CANCELLED');
  } finally {
    host.cleanup();
  }
});
