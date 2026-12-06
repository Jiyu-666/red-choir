'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { deflateSync, deflateRawSync } = require('node:zlib');

const ROOT = path.resolve(__dirname, '../..');
const MP = path.join(ROOT, 'miniprogram');

const MXL_PATH = path.join(MP, 'subpackages/omr/utils/mxl.js');
const IMPORT_MXL_PATH = path.join(MP, 'subpackages/omr/import-mxl.js');
const CLOUD_OMR_PATH = path.join(MP, 'subpackages/omr/utils/cloud-omr.js');
const PDFIMAGE_PATH = path.join(MP, 'subpackages/omr/utils/pdfimage.js');
const OMRSTORE_PATH = path.join(MP, 'utils/omrstore.js');
const OMR_PAGE_PATH = path.join(MP, 'subpackages/omr/omr/omr.js');
const RASTEROMR_PATH = path.join(MP, 'subpackages/omr/rasteromr.js');
const OMR_CLOUD_FN_PATH = path.join(ROOT, 'cloudfunctions/omr-pdf/index.js');
const { getDemoSongById } = require(path.join(MP, 'data/songs.js'));
const branding = require(path.join(MP, 'config/branding.js'));
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');

const { readMxlScoreXml } = require(MXL_PATH);
const { importMxlBytes } = require(IMPORT_MXL_PATH);
const {
  CLOUD_ENV_ID, decodeResult, runCloudPdfOmr, cancelOmrJob, clearCloudOmrCheckpoint,
} = require(CLOUD_OMR_PATH);
const { inspectPdfPages, decodePagePixels, extractPageImage } = require(PDFIMAGE_PATH);

// Minimal raw ZIP builder allowing arbitrary filenames & spoofed uncompressed sizes
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8');
    const comp = item.store ? rawBuf : deflateRawSync(rawBuf, { level: 9 });
    const method = item.store ? 0 : 8;
    const crc = item.crc !== undefined ? item.crc : crc32(rawBuf);
    const declaredSize = item.spoofOriginalSize !== undefined ? (item.spoofOriginalSize >>> 0) : (rawBuf.length >>> 0);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length >>> 0, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    locals.push(local, comp);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length >>> 0, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset >>> 0, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

const VALID_CONTAINER = `<?xml version="1.0" encoding="UTF-8"?>
<container><rootfiles><rootfile full-path="score.musicxml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>`;

const MINIMAL_XML = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>S</part-name></score-part></part-list>
  <part id="P1"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
  <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure></part>
</score-partwise>`;

// ---------------------------------------------------------------------------
// Probe 1: Streaming MXL Zip Bomb, ZIP Slip, >64 Entries, XXE / SYSTEM DTD
// ---------------------------------------------------------------------------
test('Probe 1a: MXL rejects spoofed ZIP originalSize >10 MiB AND spoofed small header with >100x ratio or >10 MiB stream', () => {
  // 1. Spoofed huge originalSize (>10 MiB) in header
  const spoofedHuge = buildZip([
    { name: 'META-INF/container.xml', data: VALID_CONTAINER },
    { name: 'score.musicxml', data: MINIMAL_XML, spoofOriginalSize: 15 * 1024 * 1024 },
  ]);
  assert.throws(() => readMxlScoreXml(spoofedHuge), (err) => err.code === 'MXL_SIZE_LIMIT');

  // 2. Spoofed tiny originalSize (16 bytes) hiding a 2 MiB highly compressible payload (>100x ratio)
  const twoMibZeros = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const ratioBomb = buildZip([
    { name: 'META-INF/container.xml', data: VALID_CONTAINER },
    { name: 'score.musicxml', data: twoMibZeros, spoofOriginalSize: 16 },
  ]);
  assert.throws(() => readMxlScoreXml(ratioBomb), (err) => err.code === 'MXL_RATIO_LIMIT');

  // 3. Spoofed small originalSize (100 bytes) hiding >10 MiB uncompressed stream (with low ratio <= 100x)
  // Build 10.5 MiB pseudo-random/varied bytes? Even simpler: compress 10.5 MiB with maxCompressionRatio bypassed via options? No, use default options with repeated 64-byte incompressible chunks?
  // Wait: let's generate 10.5 MiB with LCG bytes so deflate doesn't compress >100x, OR use store:true!
  // Wait: store:true is >10 MiB compressed too, so let's make a 200KB-compressed 10.5 MiB stream (ratio ~52x < 100x) using fast PRNG!
  const size10_5M = 10 * 1024 * 1024 + 512 * 1024;
  const bigChunk = Buffer.allocUnsafe(size10_5M);
  // Fill 150 KiB of PRNG and repeat? If repeated every 64 KiB (beyond deflate 32 KiB sliding window!), zlib CANNOT match across >32 KiB!
  const seedBlock = Buffer.allocUnsafe(64 * 1024);
  let x = 0x12345678;
  for (let i = 0; i < seedBlock.length; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    seedBlock[i] = (x >>> 24) & 0xff;
  }
  for (let off = 0; off < size10_5M; off += seedBlock.length) {
    seedBlock.copy(bigChunk, off, 0, Math.min(seedBlock.length, size10_5M - off));
  }
  // Wait: 10.5 MiB incompressible would be ~10.5 MiB compressed (>10 MiB compressed limit)!
  // Instead test with compressible 10.5 MiB where compressed size ~ 300 KiB (ratio ~35x < 100x):
  // Fill 10.5 MiB with 4 KiB PRNG blocks + zeros so ratio is ~30x!
  const mixed = Buffer.alloc(size10_5M, 0x20);
  for (let off = 0; off < size10_5M; off += 64 * 1024) {
    seedBlock.copy(mixed, off, 0, 2048); // 2 KB random per 64 KB => ~330 KB compressed, ratio ~32x (<100x)!
  }
  const sizeBomb = buildZip([
    { name: 'META-INF/container.xml', data: VALID_CONTAINER },
    { name: 'score.musicxml', data: mixed, spoofOriginalSize: 100 },
  ]);
  assert.throws(() => readMxlScoreXml(sizeBomb), (err) => err.code === 'MXL_SIZE_LIMIT');
});

test('Probe 1b: MXL rejects ZIP slip in ZIP entries and in <rootfile full-path>, and >64 entries', () => {
  const slipEntry = buildZip([
    { name: '../evil.xml', data: MINIMAL_XML },
    { name: 'META-INF/container.xml', data: VALID_CONTAINER },
  ]);
  assert.throws(() => readMxlScoreXml(slipEntry), (err) => err.code === 'MXL_UNSAFE_PATH');

  const slipRootfile = buildZip([
    {
      name: 'META-INF/container.xml',
      data: `<container><rootfiles><rootfile full-path="../x.xml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>`,
    },
    { name: 'score.musicxml', data: MINIMAL_XML },
  ]);
  assert.throws(() => readMxlScoreXml(slipRootfile), (err) => err.code === 'MXL_UNSAFE_PATH');

  const tooMany = [];
  for (let i = 0; i < 65; i++) {
    tooMany.push({ name: `part-${i}.txt`, data: 'x' });
  }
  assert.throws(() => readMxlScoreXml(buildZip(tooMany)), (err) => err.code === 'MXL_TOO_MANY_ENTRIES');
});

test('Probe 1c: MXL & importMxlBytes reject <!ENTITY> and <!DOCTYPE ... SYSTEM> in container.xml and inner MusicXML', () => {
  const entityContainer = buildZip([
    {
      name: 'META-INF/container.xml',
      data: `<!DOCTYPE container [<!ENTITY xxe "pwn">]><container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>`,
    },
    { name: 'score.musicxml', data: MINIMAL_XML },
  ]);
  assert.throws(() => readMxlScoreXml(entityContainer), (err) => err.code === 'MXL_XXE_FORBIDDEN');

  const systemContainer = buildZip([
    {
      name: 'META-INF/container.xml',
      data: `<!DOCTYPE container SYSTEM "http://evil.example/a.dtd"><container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>`,
    },
    { name: 'score.musicxml', data: MINIMAL_XML },
  ]);
  assert.throws(() => readMxlScoreXml(systemContainer), (err) => err.code === 'MXL_XXE_FORBIDDEN');

  const entityXml = buildZip([
    { name: 'META-INF/container.xml', data: VALID_CONTAINER },
    { name: 'score.musicxml', data: `<!DOCTYPE score-partwise [<!ENTITY boom "x">]>` + MINIMAL_XML },
  ]);
  assert.throws(() => importMxlBytes(entityXml), (err) => err.code === 'MXL_XXE_FORBIDDEN');

  const systemXml = buildZip([
    { name: 'META-INF/container.xml', data: VALID_CONTAINER },
    { name: 'score.musicxml', data: `<!DOCTYPE score-partwise SYSTEM "http://evil.example/partwise.dtd">\n` + MINIMAL_XML },
  ]);
  assert.throws(() => importMxlBytes(systemXml), (err) => /err\.xmlParse|SYSTEM/.test(err.message));
});

// ---------------------------------------------------------------------------
// Probe 2: cloud-omr.js decodeResult bomb (>16 MiB), 10-page crash/resume with cross-page tie, cancelJob
// ---------------------------------------------------------------------------
test('Probe 2a: cloud-omr.js decodeResult rejects zlib payload bomb expanding beyond 16 MiB', () => {
  const payloadOver16M = Buffer.alloc(16 * 1024 * 1024 + 1024, 0x20);
  const encodedBomb = deflateSync(payloadOver16M, { level: 9 }).toString('base64');
  assert.throws(() => decodeResult(encodedBomb), (err) => err.code === 'OMR_RESULT_INVALID');
});

test('Probe 2b: cloud-omr.js resumes 10-page scanned PDF after crash at page 3 preserving cross-page tie carry', async (t) => {
  const host = createWxHost();
  t.after(() => host.cleanup());
  const demo = getDemoSongById('demo-satb-warmup');
  const FILE_ROOT = `cloud://${CLOUD_ENV_ID}.bucket/`;
  const finalResult = {
    xml: demo.xml,
    draftMapping: {
      ...demo.mapping,
      bindings: demo.mapping.bindings.map((b) => ({ ...b, confirmed: false })),
      pianoPartIds: ['Pno'],
    },
    reviewMeta: { status: 'draft', engine: 'staffomr', lowConfidenceCount: 0, pianoPartIds: ['Pno'], items: [] },
  };
  const encodedFinal = deflateSync(JSON.stringify(finalResult)).toString('base64');

  const steadyCarry = { carryTime: { beats: 4, beatType: 4 }, wantHeader: false, openWedges: [], openTies: [] };
  const tieCarry = {
    carryTime: { beats: 4, beatType: 4 },
    wantHeader: true,
    openWedges: [],
    openTies: [{ partId: 'P1', step: 'C', octave: 4 }],
  };

  let crashedRun1 = true;
  let inputFileID = '';
  const scanCalls = [];
  let mergeArgs = null;
  const serverCompletedPages = {};

  const cloud = {
    async uploadFile({ cloudPath }) {
      inputFileID = FILE_ROOT + cloudPath;
      return { fileID: inputFileID };
    },
    async callFunction({ data }) {
      if (data.action === 'initJob') {
        return { result: { ok: true, jobId: data.jobId, openid: 'u1', uploadPath: `omr-tmp/u1/${data.jobId}/input.pdf` } };
      }
      if (data.action === 'cleanup') return { result: { ok: true } };
      if (data.action === 'getJob') {
        return {
          result: {
            ok: true,
            job: {
              jobId: data.jobId,
              status: 'active',
              mode: 'scanned',
              pageCount: 10,
              inputFileID,
              manifestFileID: FILE_ROOT + 'manifest.json',
              completedPages: serverCompletedPages,
            },
          },
        };
      }
      if (data.action === 'inspect') {
        return { result: { ok: true, mode: 'scanned', pageCount: 10, manifestFileID: FILE_ROOT + 'manifest.json' } };
      }
      if (data.action === 'scanPage') {
        const idx = data.pageIndex;
        if (idx >= 3 && crashedRun1) {
          return { result: { ok: false, code: 'OMR_NETWORK_DROP', message: 'simulated crash' } };
        }
        scanCalls.push({ pageIndex: idx, carryHint: data.carryHint || null });
        const hasTieHint = Boolean(data.carryHint?.openTies?.length);
        const pageFileID = `${FILE_ROOT}page-${idx}${hasTieHint ? '-tied' : ''}`;
        const carryOut = idx === 2 ? tieCarry : steadyCarry;
        const entry = { pageIndex: idx, pageFileID, carryOut, carryChanged: idx === 2 };
        serverCompletedPages[idx] = entry;
        return { result: { ok: true, ...entry } };
      }
      if (data.action === 'merge') {
        mergeArgs = data;
        return { result: { ok: true, mode: 'scanned', pageCount: 10, resultZlibBase64: encodedFinal } };
      }
      throw new Error('Unexpected action: ' + data.action);
    },
  };

  // Run 1: crashes on page 3 after pages 0, 1, 2 completed
  let capturedJobId = null;
  await assert.rejects(
    () => runCloudPdfOmr({
      filePath: '/tmp/10page.pdf',
      title: 'TenPage',
      cloudApi: cloud,
      maxPageRetries: 0,
      onJobStart: ({ jobId }) => { capturedJobId = jobId; },
    }),
    (err) => err.code === 'OMR_NETWORK_DROP',
  );
  assert.ok(capturedJobId);
  assert.deepEqual(scanCalls.map((c) => c.pageIndex).sort((a, b) => a - b), [0, 1, 2]);

  crashedRun1 = false;
  // Run 2: resume from saved checkpoint; pages 0..2 reused, 3..9 scanned, then page 3 rescanned with page 2's tieCarry!
  const { getCloudOmrCheckpoint } = require(CLOUD_OMR_PATH);
  const checkpoint = getCloudOmrCheckpoint(capturedJobId);
  assert.ok(checkpoint, 'checkpoint must be preserved after crash at page 3');
  scanCalls.length = 0;
  const resumed = await runCloudPdfOmr({
    filePath: '/tmp/10page.pdf',
    title: 'TenPage',
    cloudApi: cloud,
    maxPageRetries: 0,
    resumeCheckpoint: checkpoint,
  });
  assert.equal(resumed.pageCount, 10);
  // Pages 0, 1, 2 must NOT be re-scanned on resume
  assert.equal(scanCalls.some((c) => c.pageIndex <= 2), false);
  // Page 3 must be rescanned with page 2's tieCarry
  const tiedRescan = scanCalls.find((c) => c.pageIndex === 3 && c.carryHint?.openTies?.length === 1);
  assert.ok(tiedRescan, 'Page 3 must be rescanned with page 2 cross-page tie carryHint');
  assert.equal(tiedRescan.carryHint.wantHeader, true);
  assert.equal(mergeArgs.pageFileIDs.length, 10);
  assert.equal(mergeArgs.pageFileIDs[3], `${FILE_ROOT}page-3-tied`);
  clearCloudOmrCheckpoint(capturedJobId);
});

test('Probe 2c: omr-pdf cloud function rejects late scanPage & merge after cancelJob', async () => {
  const { createHandler } = require(OMR_CLOUD_FN_PATH);
  const storage = new Map();
  const handler = createHandler({
    cloud: {
      getWXContext: () => ({ OPENID: 'singer1', APPID: 'wx9142fc0ff112bdba', ENV: 'dolce-d0g4g643258589ae3' }),
      async uploadFile({ cloudPath, fileContent }) {
        const fileID = `cloud://${CLOUD_ENV_ID}.bucket/${cloudPath}`;
        storage.set(fileID, Buffer.from(fileContent));
        return { fileID };
      },
      async downloadFile({ fileID }) {
        if (!storage.has(fileID)) throw Object.assign(new Error('not found'), { errCode: -503003, code: 'STORAGE_FILE_NONEXIST' });
        return { fileContent: storage.get(fileID) };
      },
      async deleteFile({ fileList }) {
        for (const f of fileList) storage.delete(f);
        return { fileList: fileList.map((fileID) => ({ fileID, status: 0 })) };
      },
    },
    allowMemoryJobStore: true,
    core: {
      async inspectAndRoutePdf() { return { mode: 'scanned', pageCount: 2 }; },
      async recognizeScannedPage(_bytes, pageIndex) {
        return { pageIndex, pageBuffer: Buffer.from(`page-${pageIndex}`), carryOut: {}, wantHeaderNext: false, carryChanged: false, stats: {} };
      },
      mergeScannedPages() { return { mode: 'scanned', pageCount: 2, xml: MINIMAL_XML }; },
    },
  });

  const jobId = 'job-cancel-probe';
  const initRes = await handler({ action: 'initJob', jobId });
  assert.equal(initRes.ok, true);

  const fileID = `cloud://${CLOUD_ENV_ID}.bucket/omr-tmp/singer1/${jobId}/input.pdf`;
  storage.set(fileID, Buffer.from('%PDF-1.7\n'));
  const inspRes = await handler({ action: 'inspect', jobId, fileID });
  assert.equal(inspRes.ok, true);

  const p0 = await handler({ action: 'scanPage', jobId, fileID, pageIndex: 0 });
  assert.equal(p0.ok, true);

  const cancelRes = await cancelOmrJob({
    jobId,
    cloudApi: { callFunction: async ({ data }) => ({ result: await handler(data) }) },
  });
  assert.equal(cancelRes.ok, true);

  const lateScan = await handler({ action: 'scanPage', jobId, fileID, pageIndex: 1 });
  assert.equal(lateScan.ok, false);
  assert.equal(lateScan.code, 'OMR_JOB_CANCELLED');

  const lateMerge = await handler({ action: 'merge', jobId, inputFileID: fileID, pageFileIDs: [p0.pageFileID, p0.pageFileID.replace('page-0', 'page-1')] });
  assert.equal(lateMerge.ok, false);
  assert.equal(lateMerge.code, 'OMR_JOB_CANCELLED');
});

// ---------------------------------------------------------------------------
// Probe 3: pdfimage.js oversized /FlateDecode stream decompression bomb
// ---------------------------------------------------------------------------
test('Probe 3: pdfimage.js bounds /FlateDecode image & ObjStm streams against decompression bombs', () => {
  // 3a. 10x10 grayscale image claiming 100 bytes but FlateDecode expands to 512 KiB
  const bombPayload = deflateSync(Buffer.alloc(512 * 1024, 0x7f), { level: 9 });
  const header = Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Subtype /Image /Width 10 /Height 10 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${bombPayload.length} >>\nstream\n`,
    'latin1',
  );
  const footer = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1');
  const pdfBomb = Buffer.concat([header, bombPayload, footer]);
  const info = inspectPdfPages(pdfBomb);
  assert.equal(info.pages.length, 1);
  assert.throws(() => decodePagePixels(pdfBomb, info.pages[0]), (err) => err.code === 'PDF_NO_IMAGE');
  assert.throws(() => extractPageImage(pdfBomb, 0), (err) => err.code === 'PDF_NO_IMAGE');

  // 3b. /ObjStm whose FlateDecode stream expands >4 MiB MAX_PDF_STREAM_BYTES is bounded safely
  const objStmBomb = deflateSync(Buffer.alloc(5 * 1024 * 1024, 0x20), { level: 9 });
  const objStmPdf = Buffer.concat([
    Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${objStmBomb.length} >>\nstream\n`, 'latin1'),
    objStmBomb,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
  assert.throws(() => inspectPdfPages(objStmPdf), (err) => err.code === 'PDF_NO_IMAGE');
});

// ---------------------------------------------------------------------------
// Probe 4: omr.js source-crop quick fix + 进阶校对 toggle preserving ambiguity counts
// ---------------------------------------------------------------------------
test('Probe 4: omr.js source-crop quick fix & 进阶校对 toggle preserve unresolvedCount and hasAmbiguity', async () => {
  const omrstore = require(OMRSTORE_PATH);
  const rasteromr = require(RASTEROMR_PATH);
  const stored = {};
  const files = new Map();
  let captured = null;

  global.wx = new Proxy({
    env: { USER_DATA_PATH: '/mock/user' },
    setStorageSync: (k, v) => { stored[k] = v; },
    getStorageSync: (k) => stored[k] || null,
    removeStorageSync: (k) => { delete stored[k]; },
    getFileSystemManager: () => ({
      mkdirSync() {},
      writeFileSync(p, data) { files.set(p, data); },
      readFileSync(p) {
        if (!files.has(p)) throw new Error('ENOENT: ' + p);
        return files.get(p);
      },
      unlinkSync(p) { files.delete(p); },
    }),
    redirectTo() {},
    navigateTo() {},
  }, { get: (t, p) => (p in t ? t[p] : undefined) });
  global.getApp = () => ({ globalData: { branding } });
  global.Page = (cfg) => { captured = cfg; };
  delete require.cache[require.resolve(OMR_PAGE_PATH)];
  require(OMR_PAGE_PATH);

  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };

  const pending = omrstore.setPendingPdf({
    key: 'w2-probe-amb',
    filePath: '/fake/amb.pdf',
    fileName: 'amb.pdf',
    title: '歧义校对',
    pageCount: 1,
  });
  const imgBytes = Buffer.from('\xff\xd8\xff\xe0FAKE-JPEG', 'latin1');
  files.set('/fake/amb.pdf', Buffer.concat([
    Buffer.from('%PDF-1.7\n', 'latin1'),
    Buffer.from(`1 0 obj\n<< /Subtype /Image /Width 200 /Height 200 /Filter /DCTDecode /Length ${imgBytes.length} >>\nstream\n`, 'latin1'),
    imgBytes,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]));

  const sampleXml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list><score-part id="P1"><part-name>P1</part-name></score-part></part-list>
<part id="P1">
  <measure number="1"><attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
  <note id="omr1"><pitch><step>C</step><octave>5</octave></pitch><duration>48</duration><voice>1</voice><type>half</type></note>
  <note id="omr2"><pitch><step>E</step><octave>5</octave></pitch><duration>48</duration><voice>1</voice><type>half</type></note></measure>
</part></score-partwise>`;

  // Provide 2 unresolved ambiguities (e.g. bar-sum mismatch + low-confidence note) via mocked session wrapper
  const realSession = rasteromr.createOmrReviewSession({
    xml: sampleXml,
    score: null,
    stats: { notes: 2, harmonies: 0, lyricLines: 0, lyricStats: { rows: 0, hit: 0, parity: 0 }, bars: 1, full: 1, unknown: 0, staves: 1, pages: 1, halftone: null, kind: 'gray', jianpuFix: { pairs: 0, pitch: 0, duration: 0, removed: 0, inserted: 0 } },
    pages: [{ source: 0, pn: 1, result: { page: { index: 0, width: 200, height: 200, staves: [] }, bars: [{ staff: { index: 0, bars: [] }, index: 0, sum: 0.5, expect: 1, count: 2, full: false, beat: 0.25 }] } }],
    noteBoxes: new Map([
      ['omr1', { page: 0, box: { left: 40, right: 60, top: 50, bottom: 70 }, step: 'C', octave: 5, alter: 0, rest: false }],
      ['omr2', { page: 0, box: { left: 90, right: 110, top: 45, bottom: 65 }, step: 'E', octave: 5, alter: 0, rest: false }],
    ]),
    markBoxes: new Map(),
    assignment: () => [[0]],
    rebuild: () => ({ xml: sampleXml, score: null }),
    pageMetas: [{ pageIndex: 0, pageNumber: 1, width: 200, height: 200, pageWidth: 595, pageHeight: 842, scale: 1 }],
  }, { title: '歧义校对' });

  const resolvedSet = new Set();
  const customAmbs = () => [
    { id: 'amb-1', kind: 'bar-duration', page: 0, partId: 'P1', measure: 0, noteId: 'omr1', message: '第 1 小节时值待核对', resolved: resolvedSet.has('amb-1') },
    { id: 'amb-2', kind: 'low-confidence', page: 0, partId: 'P1', measure: 0, noteId: 'omr2', message: '音符 omr2 置信度偏低', resolved: resolvedSet.has('amb-2') },
  ];
  const wrappedSession = Object.create(realSession);
  wrappedSession.getState = () => {
    const base = realSession.getState();
    const ambs = customAmbs();
    return { ...base, ambiguities: ambs, hasAmbiguity: ambs.some((a) => !a.resolved) };
  };
  wrappedSession.resolveAmbiguity = (id) => { resolvedSet.add(id); };

  const fakeCore = {
    scoreDocToMusicXml: rasteromr.scoreDocToMusicXml,
    async recognizeScannedPages() { return {}; },
    createOmrReviewSession: () => wrappedSession,
  };
  const origPdfImage = require(PDFIMAGE_PATH);
  const origDecode = origPdfImage.decodePagePixels;
  origPdfImage.decodePagePixels = () => ({ kind: 'raw', width: 200, height: 200, comps: 1, bpc: 8, data: new Uint8Array(40000) });
  try {
    page.onLoad({ mode: 'staff', pdfKey: pending.key });
    await page.recognizeStaffPdf(pending.key, { core: fakeCore, yieldBetweenPages: false });
  } finally {
    origPdfImage.decodePagePixels = origDecode;
  }

  assert.equal(page.data.advancedOpen, false);
  assert.equal(page.data.unresolvedCount, 2);
  assert.equal(page.data.hasAmbiguity, true);
  assert.equal(page.data.canConfirm, false);

  // Quick-fix pitch on source-crop box must preserve ambiguity counts
  page.handleBoxTap({ currentTarget: { dataset: { id: 'omr1' } } });
  assert.equal(page.data.quickFixItem.cropRegion.hasCrop, true);
  assert.equal(page.data.quickFixItem.ambiguityId, 'amb-1');
  page.handleQuickStepPitch({ currentTarget: { dataset: { delta: 1 } } });
  assert.equal(page.data.quickFixItem.pitch.step, 'D');
  assert.equal(page.data.unresolvedCount, 2);
  assert.equal(page.data.hasAmbiguity, true);
  assert.equal(page.data.canConfirm, false);

  // Toggling 进阶校对 open and closed preserves unresolvedCount & hasAmbiguity
  page.handleToggleAdvanced();
  assert.equal(page.data.advancedOpen, true);
  assert.equal(page.data.unresolvedCount, 2);
  assert.equal(page.data.hasAmbiguity, true);
  page.handleToggleAdvanced();
  assert.equal(page.data.advancedOpen, false);
  assert.equal(page.data.unresolvedCount, 2);
  assert.equal(page.data.hasAmbiguity, true);

  // Resolving 1 of 2 decrements unresolvedCount but keeps hasAmbiguity=true, canConfirm=false
  page.handleResolveAmbiguity({ currentTarget: { dataset: { id: 'amb-1' } } });
  assert.equal(page.data.unresolvedCount, 1);
  assert.equal(page.data.hasAmbiguity, true);
  assert.equal(page.data.canConfirm, false);

  // Resolving 2nd ambiguity unlocks confirmation
  page.handleResolveAmbiguity({ currentTarget: { dataset: { id: 'amb-2' } } });
  assert.equal(page.data.unresolvedCount, 0);
  assert.equal(page.data.hasAmbiguity, false);
  assert.equal(page.data.canConfirm, true);
});

// ---------------------------------------------------------------------------
// Probe 5 (W2-FIX-1 & W2-FIX-2): top-voice draft preview, blocked PDF export & piano bar-duration exclusion
// ---------------------------------------------------------------------------
test('Probe 5: W2-FIX-1/W2-FIX-2 draft practice enables workbench playback while staying draft & blocking PDF export, and omr-core excludes piano bar-duration', async (t) => {
  const host = createWxHost({ pixelRatio: 2, throwOnNetwork: true });
  t.after(() => host.cleanup());
  host.bootApp();

  const { songFromMusicXml } = require(path.join(MP, 'utils/songmodel.js'));
  const { putSong, getSong } = require(path.join(MP, 'utils/songstore.js'));
  const omrstore = require(OMRSTORE_PATH);

  const choirPolyXml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="S"><part-name>S</part-name></score-part>
  <score-part id="A"><part-name>A</part-name></score-part>
  <score-part id="T"><part-name>T</part-name></score-part>
  <score-part id="B"><part-name>B</part-name></score-part>
</part-list>
<part id="S"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
  <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
  <note><chord/><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
</measure></part>
<part id="A"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
  <note><pitch><step>F</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
</measure></part>
<part id="T"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
  <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
</measure></part>
<part id="B"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
  <note><pitch><step>F</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
</measure></part>
</score-partwise>`;

  const base = songFromMusicXml(choirPolyXml, { source: 'omr', fallbackTitle: '云端草稿曲' });
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = base.lanes.find((l) => l.partId === role);
    return { ...lane, role, name: role, confirmed: false };
  });
  const model = {
    ...base,
    hasAmbiguity: true,
    mapping: { version: 1, revision: base.revision, bindings },
    meta: {
      ...base.meta,
      reviewStatus: 'draft',
      hasAmbiguity: true,
      lowConfidenceCount: 1,
      reviewItems: [{ id: 'poly:S:0:0', kind: 'chord-polyphony', partId: 'S', measure: 0, entry: 0, message: '同拍多音', resolved: false }],
    },
  };
  putSong(model);
  omrstore.putOmr({
    songId: model.id,
    revision: model.revision,
    engine: 'staffomr',
    confirmed: false,
    hasAmbiguity: true,
    ambiguities: model.meta.reviewItems,
    pageMetas: [],
    noteBoxes: {},
    markBoxes: {},
  });

  // 1. applyTopVoiceDraftChoices keeps draft & unconfirmed bindings
  const drafted = omrstore.applyTopVoiceDraftChoices(model, omrstore.getOmr(model.id, model.revision).data);
  assert.equal(drafted.appliedCount, 1);
  assert.equal(drafted.model.meta.reviewStatus, 'draft');
  assert.equal(drafted.model.mapping.bindings.every((b) => b.confirmed === false), true);
  assert.equal(drafted.sidecar.confirmed, false);
  assert.equal(drafted.sidecar.mappingConfirmed, false);

  // 2. mapping.js handlePracticeDraftAsIs saves draftModel without confirming & opens workbench?draft=1
  const navBefore = host.nav.length;
  const mappingPage = host.loadPage('subpackages/omr/mapping/mapping.js', { query: { id: model.id } });
  assert.equal(mappingPage.data.omrBlocked, true);
  assert.equal(mappingPage.data.canConfirm, false);
  assert.equal(mappingPage.data.canPracticeDraft, true);
  mappingPage.handlePracticeDraftAsIs();
  assert.equal(host.nav.length, navBefore + 1);
  const targetUrl = host.nav[host.nav.length - 1].url;
  assert.match(targetUrl, /\/subpackages\/score\/workbench\/workbench\?mode=view&songId=.*&draft=1/);

  const saved = getSong(model.id);
  assert.equal(saved.meta.reviewStatus, 'draft');
  assert.equal(saved.mapping.bindings.every((b) => b.confirmed === false), true);

  // 3. workbench with draft=1 allows playback/practice while strictly blocking PDF export
  const wbView = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'view', songId: model.id, draft: '1' },
  });
  wbView.ready();
  assert.equal(wbView.data.isDraft, true);
  assert.equal(wbView.fullSource.isDraft, true);
  assert.ok(wbView.scoreData.roles.length === 4);
  assert.equal(wbView.blockDraftPdf(), true);
  assert.equal(await wbView.handleExportPdf(), null);
  assert.ok(wbView.data.exportNotice.length > 0);
  wbView.clearTimers?.();

  const wbPractice = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: model.id, draft: '1', role: 'S' },
  });
  wbPractice.ready();
  assert.equal(wbPractice.data.isDraft, true);
  assert.ok(wbPractice.plan.notes.length >= 1);
  assert.equal(wbPractice.blockDraftPdf(), true);
  await wbPractice.handlePreview();
  assert.equal(wbPractice.data.previewing, true);
  wbPractice.stopPreview();
  wbPractice.clearTimers?.();

  // 4. omr-core.cjs excludes pianoPartIds bar-duration items from ambiguities
  const fs = require('node:fs');
  const { PDFDocument, rgb } = require('pdf-lib');
  const core = require(path.join(ROOT, 'cloudfunctions/omr-pdf/lib/omr-core.cjs'));
  const pdfjs = require(path.join(ROOT, 'cloudfunctions/omr-pdf/lib/pdfjs-bundle.cjs'));
  const pdfDoc = await PDFDocument.create();
  const pdfPage = pdfDoc.addPage([600, 800]);
  const { classes } = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/staffomr/glyphmap.json'), 'utf8'));
  const outline = (code) => classes.find((e) => e.family === 'Maestro' && e.smufl === code).d;
  const gClef = outline('gClef');
  const fClef = outline('fClef');
  const head = outline('noteheadBlack');
  const ys = [700, 620, 540, 460, 360, 300];
  for (let si = 0; si < ys.length; si++) {
    const y0 = ys[si];
    pdfPage.drawSvgPath(si === 3 || si === 5 ? fClef : gClef, { x: 48, y: y0 + 6, scale: 24, color: rgb(0, 0, 0) });
    for (let i = 0; i < 5; i++) pdfPage.drawLine({ start: { x: 44, y: y0 + i * 6 }, end: { x: 520, y: y0 + i * 6 }, thickness: 0.7 });
    const count = si >= 4 ? 1 : 4;
    for (let b = 0; b < 2; b++) {
      for (let n = 0; n < count; n++) {
        const x = 95 + b * 180 + n * 35;
        const y = y0 + (n % 3) * 6;
        pdfPage.drawSvgPath(head, { x, y, scale: 24, color: rgb(0, 0, 0) });
        pdfPage.drawLine({ start: { x: x + 3.5, y }, end: { x: x + 3.5, y: y + 18 }, thickness: 0.7 });
      }
    }
  }
  for (const x of [44, 240, 520]) {
    pdfPage.drawLine({ start: { x, y: 300 }, end: { x, y: 724 }, thickness: 0.8 });
  }
  pdfPage.drawLine({ start: { x: 40, y: 300 }, end: { x: 40, y: 384 }, thickness: 1.5 });
  const pdfBytes = await pdfDoc.save();
  const omrOut = await core.recognizeVectorPdf(pdfBytes, {
    mode: 'outlined',
    deps: {
      async openPdf(b, strict) {
        const task = pdfjs.getDocument({ data: Uint8Array.from(b), isOffscreenCanvasSupported: false, isImageDecoderSupported: false, disableFontFace: true, fontExtraProperties: true, verbosity: 0, useWorkerFetch: false, stopAtErrors: strict });
        return { doc: await task.promise, OPS: pdfjs.OPS, close: () => task.destroy() };
      },
    },
  });
  assert.ok(omrOut.reviewMeta.pianoPartIds.length >= 1);
  assert.ok(omrOut.reviewMeta.pianoIgnoredCount > 0, 'piano bar-duration mismatches must be ignored');
  assert.equal(
    omrOut.ambiguities.some((a) => (a.kind === 'bar-duration' || a.kind === 'mark-conflict') && omrOut.reviewMeta.pianoPartIds.includes(a.partId)),
    false,
    'pianoPartIds bar-duration items must not appear in ambiguities',
  );
});
