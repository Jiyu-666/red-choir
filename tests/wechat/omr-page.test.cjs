/**
 * 识谱页生命周期：能力缺失不得白屏、失败保留原图与环节、
 * 校对确认后必须产出可被现有解析器读取的四声部工程并跳映射页。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const OMR_PAGE = path.join(MP, 'subpackages', 'omr', 'omr', 'omr.js');
const branding = require(path.join(MP, 'config', 'branding.js'));
const { loadScoreDoc } = require(path.join(MP, 'vendor', 'score.js'));

function loadOmrPage(wxStub) {
  let captured = null;
  global.wx = new Proxy(wxStub, {
    get(target, prop) { return prop in target ? target[prop] : undefined; },
  });
  global.getApp = () => ({ globalData: { branding } });
  global.Page = (config) => { captured = config; };
  delete require.cache[require.resolve(OMR_PAGE)];
  require(OMR_PAGE);
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };
  return { page };
}

test('识谱页 onLoad 落地 branding，缺选择图片接口时给出可见错误而非白屏', () => {
  const { page } = loadOmrPage({});
  page.onLoad();
  assert.ok(page.data.branding, 'branding 必须落地');
  page.handleChoose();
  assert.ok(page.data.error.length > 0);
  assert.equal(page.data.busy, false);
});

test('canceling the image picker leaves the current recognition available', () => {
  const { page } = loadOmrPage({
    chooseMedia: ({ fail }) => fail({ errMsg: 'chooseMedia:fail cancel' }),
  });
  page.onLoad();
  const cells = [{ index: 0, digit: 3 }];
  page.setData({ imagePath: '/tmp/score.png', cells, canConfirm: true });
  page.handleChoose();
  assert.equal(page.data.error, '');
  assert.equal(page.data.busy, false);
  assert.equal(page.data.stage, '');
  assert.equal(page.data.canConfirm, true);
  assert.deepEqual(page.data.cells, cells);
});

test('校对确认：生成四声部 MusicXML、持久化并跳转映射页', () => {
  const stored = {};
  const redirects = [];
  const { page } = loadOmrPage({
    setStorageSync: (k, v) => { stored[k] = v; },
    getStorageSync: (k) => stored[k] || null,
    redirectTo: ({ url }) => redirects.push(url),
    navigateTo: () => {},
  });
  page.onLoad();
  page.setData({
    imagePath: '/tmp/score.png',
    cells: [
      { index: 0, digit: 1, confidence: 100, lowConfidence: false, dotsAbove: 0, dotsBelow: 0, beams: 0 },
      { index: 1, digit: 2, confidence: 73, lowConfidence: true, dotsAbove: 0, dotsBelow: 0, beams: 1 },
    ],
    canConfirm: true,
    role: 'A',
    title: '校对后的曲子',
  });
  page.handleConfirm();

  assert.equal(page.data.error, '', '确认流程不应报错');
  assert.equal(redirects.length, 1);
  const id = redirects[0].split('id=')[1];
  assert.ok(id && id.indexOf('imp-') === 0);
  const model = stored['song:' + id].model;
  assert.equal(model.source, 'omr');
  assert.equal(model.title, '校对后的曲子');
  assert.equal(model.mapping, null, '确认后仍需声部分配');
  const doc = loadScoreDoc(model.xml);
  assert.equal(doc.songs[0].parts.length, 4);
  assert.ok(Array.isArray(stored['songs:index']));
});

test('低置信度格人工改值后清除待校对标记，删除格会重排索引', () => {
  const { page } = loadOmrPage({});
  page.onLoad();
  page.setData({
    cells: [
      { index: 0, digit: 3, confidence: 73, lowConfidence: true, dotsAbove: 0, dotsBelow: 0, beams: 0 },
      { index: 1, digit: 5, confidence: 73, lowConfidence: true, dotsAbove: 0, dotsBelow: 0, beams: 0 },
    ],
    lowCount: 2,
  });
  page.handleCycleDigit({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(page.data.cells[0].digit, 4);
  assert.equal(page.data.cells[0].lowConfidence, false);
  assert.equal(page.data.lowCount, 1);
  page.handleDelete({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(page.data.cells.length, 1);
  assert.equal(page.data.cells[0].index, 0);
});

test('五线谱模式页面流程：存在歧义时拦截确认，补齐第 5 小节 69 BPM 与确认后落库跳转映射页', async () => {
  const stored = {};
  const files = new Map();
  const redirects = [];
  const fakePdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Subtype /Image /Width 10 /Height 10 /Filter /FlateDecode /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 12 >>\nstream\n123456789012\nendstream\nendobj\n%%EOF\n', 'latin1');
  files.set('/fake/score.pdf', fakePdf.buffer.slice(fakePdf.byteOffset, fakePdf.byteOffset + fakePdf.byteLength));

  const stub = {
    env: { USER_DATA_PATH: '/fake/user' },
    setStorageSync: (k, v) => { stored[k] = v; },
    getStorageSync: (k) => (k in stored ? stored[k] : ''),
    removeStorageSync: (k) => { delete stored[k]; },
    getFileSystemManager: () => ({
      readFileSync: (p) => {
        if (!files.has(p)) throw new Error('ENOENT ' + p);
        return files.get(p);
      },
      writeFileSync: (p, d) => { files.set(p, d); },
      mkdirSync: () => {},
      unlinkSync: (p) => { files.delete(p); },
    }),
    redirectTo: ({ url }) => redirects.push(url),
    navigateTo: () => {},
  };
  const { page } = loadOmrPage(stub);
  const omrstore = require(path.join(MP, 'utils', 'omrstore.js'));
  const pending = omrstore.setPendingPdf({
    key: 'test-pdf-1',
    filePath: '/fake/score.pdf',
    fileName: 'score.pdf',
    title: '合唱谱',
    pageCount: 1,
  });

  const sampleXml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list><score-part id="P1"><part-name>P1</part-name></score-part></part-list>
<part id="P1">
  <measure number="1"><attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note id="omr1"><pitch><step>C</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
  <measure number="2"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="3"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="4"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="5"><note id="omr2"><pitch><step>D</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
</part></score-partwise>`;

  const rasteromr = require(path.join(MP, 'subpackages', 'omr', 'rasteromr.js'));
  const fakeCore = {
    scoreDocToMusicXml: rasteromr.scoreDocToMusicXml,
    async recognizeScannedPages(providers, opts) {
      if (opts && opts.onPage) await opts.onPage(1, providers.length);
      return {
        xml: sampleXml,
        score: null,
        stats: { notes: 2, harmonies: 0, lyricLines: 0, lyricStats: { rows: 0, hit: 0, parity: 0 }, bars: 5, full: 4, unknown: 1, staves: 1, pages: 1, halftone: null, kind: 'gray', jianpuFix: { pairs: 0, pitch: 0, duration: 0, removed: 0, inserted: 0 } },
        pages: [{ source: 0, pn: 1, result: { page: { index: 0, width: 100, height: 100, staves: [] }, bars: [{ staff: { index: 0, bars: [] }, index: 0, sum: 0.5, expect: 1, count: 1, full: false, beat: 0.25 }] } }],
        noteBoxes: new Map([['omr1', { page: 0, box: { left: 10, right: 20, top: 20, bottom: 30 }, step: 'C', octave: 5, alter: 0, rest: false }]]),
        markBoxes: new Map(),
        assignment: () => [[0]],
        rebuild: () => ({ xml: sampleXml, score: null }),
        pageMetas: [{ pageIndex: 0, pageNumber: 1, width: 100, height: 100, pageWidth: 595, pageHeight: 842, scale: 1 }],
      };
    },
    createOmrReviewSession: rasteromr.createOmrReviewSession,
  };

  page.onLoad({ mode: 'staff', pdfKey: pending.key, title: encodeURIComponent('合唱谱') });
  // 替换 decodePagePixels 结果通过 mock core 验证页面状态机
  const origPdfImage = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const origDecode = origPdfImage.decodePagePixels;
  origPdfImage.decodePagePixels = () => ({ kind: 'raw', width: 10, height: 10, comps: 1, bpc: 8, data: new Uint8Array(100) });
  try {
    await page.recognizeStaffPdf(pending.key, { core: fakeCore, yieldBetweenPages: false });
  } finally {
    origPdfImage.decodePagePixels = origDecode;
  }

  assert.equal(page.data.staffReady, true);
  assert.equal(page.data.hasAmbiguity, true);
  assert.equal(page.data.canConfirm, false);
  assert.equal(page.data.pageNoteBoxes.length, 1);

  // 未消除歧义时强行调用 handleConfirm 必须被拦截
  page.handleConfirm();
  assert.equal(redirects.length, 0);
  assert.ok(page.data.error.length > 0);

  // 设定第 5 小节速度 69 BPM，更新歌词，逐条消除歧义
  page.handleTempoMeasureInput({ detail: { value: '5' } });
  page.handleTempoBeatInput({ detail: { value: '0' } });
  page.handleTempoBpmInput({ detail: { value: '69' } });
  page.handleUpsertTempo();
  for (const amb of page.data.ambiguities) {
    if (!amb.resolved) {
      page.handleResolveAmbiguity({ currentTarget: { dataset: { id: amb.id } } });
    }
  }
  assert.equal(page.data.hasAmbiguity, false);
  assert.equal(page.data.canConfirm, true);

  page.handleConfirm();
  assert.equal(redirects.length, 1);
  const id = redirects[0].split('id=')[1];
  const savedOmr = omrstore.getOmr(id, stored['song:' + id].model.revision);
  assert.equal(savedOmr.valid, true);
  assert.equal(savedOmr.data.confirmed, true);
  assert.ok(stored['song:' + id].model.xml.includes('id="omr1"'));
  assert.ok(stored['song:' + id].model.xml.includes('tempo="69"'));
});

test('Finding 1 & 交互稳健性：非谱封面页对齐 pageMeta.pageIndex、切小节/声部清空 lyricDrafts、handleSlotChange 异常不崩溃', async () => {
  const stored = {};
  const files = new Map();
  const toasts = [];
  const latin1 = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 0xff));
  const coverJpeg = latin1('\xff\xd8\xff\xe0COVER-PAGE-0');
  const staffJpeg = latin1('\xff\xd8\xff\xe0STAFF-PAGE-1');
  const pdfBuf = Buffer.concat([
    Buffer.from('%PDF-1.7\n', 'latin1'),
    Buffer.from(`1 0 obj\n<< /Subtype /Image /Width 10 /Height 10 /Filter /DCTDecode /Length ${coverJpeg.length} >>\nstream\n`, 'latin1'),
    Buffer.from(coverJpeg),
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
    Buffer.from(`2 0 obj\n<< /Subtype /Image /Width 10 /Height 10 /Filter /DCTDecode /Length ${staffJpeg.length} >>\nstream\n`, 'latin1'),
    Buffer.from(staffJpeg),
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
  const stub = {
    env: { USER_DATA_PATH: '/fake/user' },
    setStorageSync: (k, v) => { stored[k] = v; },
    getStorageSync: (k) => (k in stored ? stored[k] : ''),
    removeStorageSync: (k) => { delete stored[k]; },
    showToast: (opt) => toasts.push(opt),
    getFileSystemManager: () => ({
      readFileSync: (p) => files.get(p),
      writeFileSync: (p, d) => { files.set(p, d); },
      mkdirSync: () => {},
      unlinkSync: (p) => { files.delete(p); },
    }),
  };
  const { page } = loadOmrPage(stub);
  page.onLoad({ mode: 'staff', title: encodeURIComponent('封面测试') });
  page.staffPdfBytes = new Uint8Array(pdfBuf);
  page.staffTempSessionId = 'cover-test';
  // PDF 第 0 张是无谱封面，第 1 张才是 staffPages[0]（pageIndex: 1, pageNumber: 2）
  page.setData({
    staffPages: [{ pageIndex: 1, pageNumber: 2, width: 10, height: 10, pageWidth: 595, pageHeight: 842, scale: 1 }],
  });
  page.loadSourcePagePreview(0);
  assert.ok(page.data.sourcePageImage.endsWith('page-2.jpg'), '应写入第 2 页图而非第 1 页封面: ' + page.data.sourcePageImage);
  assert.deepEqual([...new Uint8Array(files.get(page.data.sourcePageImage))], [...staffJpeg]);

  // lyricDrafts 在切换声部、切换小节、跳转歧义时均应清空
  page.staffSession = {
    getState: () => ({
      pages: [{ pageIndex: 1, pageNumber: 2, width: 10, height: 10 }],
      parts: [{ partId: 'P1', name: 'P1', measureCount: 3 }, { partId: 'P2', name: 'P2', measureCount: 3 }],
      systems: [],
      assignment: [[0]],
      tempos: [],
      ambiguities: [],
      hasAmbiguity: false,
      noteBoxes: {},
      markBoxes: {},
    }),
    getMeasureDetail: () => ({ entries: [] }),
    rebuildSlots: () => { throw new Error('SLOT_REBUILD_BOOM'); },
  };
  page.setData({ measureCount: 3, activeMeasureIndex: 0, lyricDrafts: { '0': '旧词' } });
  page.handleSelectMeasure({ currentTarget: { dataset: { delta: 1 } } });
  assert.deepEqual(page.data.lyricDrafts, {});

  page.setData({ lyricDrafts: { '0': '旧词2' } });
  page.handleSelectPart({ currentTarget: { dataset: { partId: 'P2' } } });
  assert.deepEqual(page.data.lyricDrafts, {});

  page.setData({ lyricDrafts: { '0': '旧词3' } });
  page.handleJumpAmbiguity({ currentTarget: { dataset: { partId: 'P1', measure: 2 } } });
  assert.deepEqual(page.data.lyricDrafts, {});

  // handleSlotChange 遇到 rebuildSlots 抛错时不崩溃且写出可读错误
  assert.doesNotThrow(() => {
    page.handleSlotChange({ currentTarget: { dataset: { system: 0, row: 0, delta: 1 } } });
  });
  assert.match(page.data.error, /SLOT_REBUILD_BOOM/);
  assert.equal(toasts.length, 1);
});

test('W2-M3: Source-Crop 速修面板、进阶校对折叠切换与拍照/离线边界提示', async () => {
  const fs = require('node:fs');
  const omrWxml = fs.readFileSync(path.join(MP, 'subpackages', 'omr', 'omr', 'omr.wxml'), 'utf8');
  const importWxml = fs.readFileSync(path.join(MP, 'pages', 'import', 'import.wxml'), 'utf8');
  assert.match(omrWxml, /staff-crop-canvas/);
  assert.match(omrWxml, /advancedOpen/);
  assert.match(omrWxml, /jianpuBoundaryHint/);
  assert.match(omrWxml, /staffBoundaryHint/);
  assert.match(importWxml, /offlineBoundaryHint/);
  assert.match(importWxml, /resumeCheckpoint/);

  const stored = {};
  const files = new Map();
  const stub = {
    env: { USER_DATA_PATH: '/fake/user' },
    setStorageSync: (k, v) => { stored[k] = v; },
    getStorageSync: (k) => stored[k] || null,
    removeStorageSync: (k) => { delete stored[k]; },
    getFileSystemManager: () => ({
      readFileSync: (p) => files.get(p),
      writeFileSync: (p, d) => files.set(p, d),
      mkdirSync: () => {},
      unlinkSync: (p) => files.delete(p),
    }),
  };
  const { page } = loadOmrPage(stub);
  const omrstore = require(path.join(MP, 'utils', 'omrstore.js'));
  const pending = omrstore.setPendingPdf({
    key: 'test-crop-1',
    filePath: '/fake/crop.pdf',
    fileName: 'crop.pdf',
    title: '切片速修',
    pageCount: 1,
  });
  const imgBytes = Buffer.from('\xff\xd8\xff\xe0FAKE-CROP-JPEG', 'latin1');
  const realPdfBuf = Buffer.concat([
    Buffer.from('%PDF-1.7\n', 'latin1'),
    Buffer.from(`1 0 obj\n<< /Subtype /Image /Width 200 /Height 200 /Filter /DCTDecode /Length ${imgBytes.length} >>\nstream\n`, 'latin1'),
    imgBytes,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
  files.set('/fake/crop.pdf', realPdfBuf);

  const sampleXml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list><score-part id="P1"><part-name>P1</part-name></score-part></part-list>
<part id="P1">
  <measure number="1"><attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note id="omr1"><pitch><step>C</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
</part></score-partwise>`;

  const rasteromr = require(path.join(MP, 'subpackages', 'omr', 'rasteromr.js'));
  const fakeCore = {
    scoreDocToMusicXml: rasteromr.scoreDocToMusicXml,
    async recognizeScannedPages() {
      return {
        xml: sampleXml,
        score: null,
        stats: { notes: 1, harmonies: 0, lyricLines: 0, lyricStats: { rows: 0, hit: 0, parity: 0 }, bars: 1, full: 1, unknown: 0, staves: 1, pages: 1, halftone: null, kind: 'gray', jianpuFix: { pairs: 0, pitch: 0, duration: 0, removed: 0, inserted: 0 } },
        pages: [{ source: 0, pn: 1, result: { page: { index: 0, width: 200, height: 200, staves: [] }, bars: [{ staff: { index: 0, bars: [] }, index: 0, sum: 0.5, expect: 1, count: 1, full: false, beat: 0.25 }] } }],
        noteBoxes: new Map([['omr1', { page: 0, box: { left: 40, right: 60, top: 50, bottom: 70 }, step: 'C', octave: 5, alter: 0, rest: false }]]),
        markBoxes: new Map(),
        assignment: () => [[0]],
        rebuild: () => ({ xml: sampleXml, score: null }),
        pageMetas: [{ pageIndex: 0, pageNumber: 1, width: 200, height: 200, pageWidth: 595, pageHeight: 842, scale: 1 }],
      };
    },
    createOmrReviewSession: rasteromr.createOmrReviewSession,
  };
  const origPdfImage = require(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const origDecode = origPdfImage.decodePagePixels;
  origPdfImage.decodePagePixels = () => ({ kind: 'raw', width: 200, height: 200, comps: 1, bpc: 8, data: new Uint8Array(40000) });
  try {
    page.onLoad({ mode: 'staff', pdfKey: pending.key });
    assert.equal(page.data.advancedOpen, false, '进阶校对默认折叠');
    await page.recognizeStaffPdf(pending.key, { core: fakeCore, yieldBetweenPages: false });
  } finally {
    origPdfImage.decodePagePixels = origDecode;
  }

  assert.equal(page.data.advancedOpen, false);
  page.handleToggleAdvanced();
  assert.equal(page.data.advancedOpen, true);
  page.handleToggleAdvanced();
  assert.equal(page.data.advancedOpen, false);

  page.handleBoxTap({ currentTarget: { dataset: { id: 'omr1' } } });
  assert.ok(page.data.quickFixItem);
  assert.equal(page.data.quickFixItem.cropRegion.hasCrop, true);
  assert.equal(page.data.quickFixItem.pitch.step, 'C');

  page.handleQuickStepPitch({ currentTarget: { dataset: { delta: 1 } } });
  assert.equal(page.data.quickFixItem.pitch.step, 'D');
  page.handleQuickAlterPitch({ currentTarget: { dataset: { alter: 1 } } });
  assert.equal(page.data.quickFixItem.pitch.alter, 1);
  page.handleQuickOctavePitch({ currentTarget: { dataset: { delta: -1 } } });
  assert.equal(page.data.quickFixItem.pitch.octave, 4);
});
