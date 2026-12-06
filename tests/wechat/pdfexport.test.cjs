/**
 * M3 离线多页矢量+CJK PDF 导出与包体限制测试（node:test）：
 * 程序化通过 pdf-lib PDFDocument.load 解析导出字节流，验证 %PDF- / %%EOF、
 * 页数与布局页数一致、每页解码内容流非空并含矢量/文字/图像操作码、CJK 不抛 WinAnsi、
 * 零网络请求，以及 miniprogram/subpackages/score/ 总大小 <= 2.00 MiB。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const SUBPKG_DIR = path.join(MP, 'subpackages', 'score');
const PAGE = path.join(MP, 'subpackages', 'score', 'workbench', 'workbench.js');
const branding = require(path.join(MP, 'config', 'branding.js'));

const pdflib = require(path.join(SUBPKG_DIR, 'pdflib.js'));
const { exportScorePdf } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorepdf.js'));
const { buildFullScoreSource } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
const { layoutFullScore } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorelayout.js'));
const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));

const MULTI_PAGE_CJK_XML = (() => {
  const measures = [];
  for (let i = 1; i <= 18; i++) {
    const attrs = i === 1
      ? '<attributes><divisions>1</divisions><key><fifths>2</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'
      : '';
    const dyn = i === 1
      ? '<direction placement="below"><direction-type><dynamics><f/></dynamics></direction-type></direction>'
      : '';
    const slurStart = i % 2 === 1 ? '<notations><slur type="start" number="1"/></notations>' : '';
    const slurStop = i % 2 === 0 ? '<notations><slur type="stop" number="1"/></notations>' : '';
    measures.push(`<measure number="${i}">${attrs}${dyn}
      <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>quarter</type>${slurStart}<lyric number="1"><text>风</text></lyric></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type><lyric number="1"><text>吹</text></lyric></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type><lyric number="1"><text>花</text></lyric></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type>${slurStop}<lyric number="1"><text>香</text></lyric></note>
    </measure>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <work><work-title>离线导出多页测试</work-title></work>
  <part-list>
    <score-part id="S"><part-name>Soprano</part-name></score-part>
    <score-part id="A"><part-name>Alto</part-name></score-part>
    <score-part id="T"><part-name>Tenor</part-name></score-part>
    <score-part id="B"><part-name>Bass</part-name></score-part>
  </part-list>
  <part id="S">${measures.join('\n')}</part>
  <part id="A">${measures.join('\n').replace(/<octave>4<\/octave>/g, '<octave>4</octave>')}</part>
  <part id="T">${measures.join('\n').replace(/<octave>4<\/octave>/g, '<octave>3</octave>')}</part>
  <part id="B">${measures.join('\n').replace(/<octave>4<\/octave>/g, '<octave>3</octave>')}</part>
</score-partwise>`;
})();

function decodePageContent(loaded, page) {
  const contents = page.node.Contents();
  assert.ok(contents, 'PDF 页面必须包含 /Contents');
  const rawList = [];
  if (contents instanceof pdflib.PDFRawStream) {
    rawList.push(contents);
  } else if (contents && typeof contents.asArray === 'function') {
    for (const ref of contents.asArray()) {
      const obj = loaded.context.lookup(ref);
      if (obj instanceof pdflib.PDFRawStream) rawList.push(obj);
    }
  }
  assert.ok(rawList.length > 0, '页面 /Contents 必须包含至少一个 PDFRawStream');
  let decoded = '';
  for (const raw of rawList) {
    const bytes = pdflib.decodePDFRawStream(raw).decode();
    decoded += Buffer.from(bytes).toString('latin1');
  }
  return decoded;
}

async function verifyPdfBytes(bytes, expectedPages) {
  assert.ok(bytes instanceof Uint8Array, '导出结果必须为 Uint8Array');
  const head = Buffer.from(bytes.slice(0, 8)).toString('ascii');
  const tail = Buffer.from(bytes.slice(-32)).toString('ascii');
  assert.ok(head.startsWith('%PDF-'), `缺少 %PDF- 文件头: ${head}`);
  assert.ok(tail.includes('%%EOF'), '缺少 %%EOF 文件尾');

  const loaded = await pdflib.PDFDocument.load(bytes);
  const count = loaded.getPageCount();
  assert.equal(count, expectedPages, `PDF 页数 (${count}) 必须等于排版页数 (${expectedPages})`);

  for (let i = 0; i < count; i++) {
    const page = loaded.getPages()[i];
    const size = page.getSize();
    assert.ok(size.width > 500 && size.height > 700, '默认 A4 尺寸应保持');
    const stream = decodePageContent(loaded, page);
    assert.ok(stream.length > 100, `第 ${i + 1} 页解码内容流不应为空`);
    assert.ok(/\s[mlc]\s/.test(stream) || /\sm\n/.test(stream), `第 ${i + 1} 页应含矢量路径指令`);
    assert.ok(/\sDo\b/.test(stream) || /\sTj\b/.test(stream) || /\sf\b/.test(stream), `第 ${i + 1} 页应含图像/文字/填充绘制`);
  }
  return loaded;
}

test('分包体积门禁：miniprogram/subpackages/score/ <= 2.00 MiB (2,097,152 B)', () => {
  let total = 0;
  for (const name of fs.readdirSync(SUBPKG_DIR)) {
    const st = fs.statSync(path.join(SUBPKG_DIR, name));
    if (st.isFile()) total += st.size;
  }
  assert.ok(total > 100 * 1024, '分包产物不应为空');
  assert.ok(total <= 2 * 1024 * 1024, `分包超限：${total} bytes`);
});

test('内置示例曲分别导出五线谱与混排 PDF，内容保留各自视图设置', async () => {
  const src = buildFullScoreSource('demo-satb-warmup');
  const staffOut = await exportScorePdf(src, { view: 'staff' });
  const mixedOut = await exportScorePdf(src, { view: 'mixed' });

  assert.deepEqual(staffOut.overlaps, []);
  assert.deepEqual(mixedOut.overlaps, []);
  await verifyPdfBytes(staffOut.bytes, staffOut.pageCount);
  await verifyPdfBytes(mixedOut.bytes, mixedOut.pageCount);
  assert.ok(mixedOut.bytes.length > staffOut.bytes.length, '混排 PDF 应包含额外的简谱层绘制内容');
});

test('18 小节中文歌词混排/五线谱导出多页 PDF（无 WinAnsi 编码崩溃）', async () => {
  const model = songFromMusicXml(MULTI_PAGE_CJK_XML, { source: 'musicxml' });
  const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
    role,
    partId: role,
    staff: 1,
    voice: 1,
    name: role,
    confirmed: true,
  }));
  const confirmed = confirmMapping(model, bindings);
  const prevWx = global.wx;
  global.wx = {
    getStorageSync: (key) => (key === 'song:' + confirmed.id ? { fileBacked: false, model: confirmed } : null),
  };
  try {
    const src = buildFullScoreSource(confirmed.id);
    const mixedLayout = layoutFullScore(src, { view: 'mixed', widthPt: 595.28, heightPt: 841.89 });
    assert.ok(mixedLayout.pageCount >= 2, '18 小节合唱混排应分页导出 >= 2 页');

    const staffPdf = await exportScorePdf(src, { view: 'staff' });
    const mixedPdf = await exportScorePdf(src, { view: 'mixed' });
    assert.equal(mixedPdf.pageCount, mixedLayout.pageCount);
    await verifyPdfBytes(staffPdf.bytes, staffPdf.pageCount);
    await verifyPdfBytes(mixedPdf.bytes, mixedPdf.pageCount);
  } finally {
    global.wx = prevWx;
  }
});

test('scoreview 页面离线导出 PDF 到本地文件系统并支持打开/转发，零网络请求', async () => {
  const files = new Map();
  const opened = [];
  const shared = [];
  const fsMock = {
    mkdirSync() {},
    writeFileSync(p, data) {
      files.set(p, Buffer.from(data));
    },
    readFileSync(p) {
      return files.get(p);
    },
  };
  const wxStub = {
    env: { USER_DATA_PATH: '/fake/user' },
    getFileSystemManager: () => fsMock,
    openDocument: (opts) => { opened.push(opts); if (opts.success) opts.success(); },
    shareFileMessage: (opts) => { shared.push(opts); if (opts.success) opts.success(); },
    request: () => { throw new Error('离线导出禁止调用 wx.request'); },
    uploadFile: () => { throw new Error('离线导出禁止调用 wx.uploadFile'); },
  };

  let captured = null;
  global.wx = new Proxy(wxStub, {
    get(target, prop) { return prop in target ? target[prop] : undefined; },
  });
  global.getApp = () => ({ globalData: { branding } });
  global.Page = (config) => { captured = config; };
  delete require.cache[require.resolve(PAGE)];
  require(PAGE);
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };

  page.onLoad({ songId: 'demo-satb-warmup', view: 'staff' });
  const res = await page.handleExportPdf();
  assert.ok(res && res.filePath.startsWith('/fake/user/exports/'));
  assert.equal(page.data.exporting, false);
  assert.equal(page.data.exportedPdfPath, res.filePath);

  const savedBytes = new Uint8Array(files.get(res.filePath));
  await verifyPdfBytes(savedBytes, res.pageCount);

  page.handleOpenPdf();
  page.handleSharePdf();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].filePath, res.filePath);
  assert.equal(shared.length, 1);
  assert.equal(shared[0].filePath, res.filePath);
});

test('缺少文件系统或打开/转发接口时安全降级，不抛未捕获异常', async () => {
  let captured = null;
  global.wx = new Proxy({}, {
    get(target, prop) { return prop in target ? target[prop] : undefined; },
  });
  global.getApp = () => ({ globalData: { branding } });
  global.Page = (config) => { captured = config; };
  delete require.cache[require.resolve(PAGE)];
  require(PAGE);
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };

  page.onLoad({ songId: 'demo-satb-warmup' });
  const res = await page.handleExportPdf();
  assert.equal(res, null);
  assert.equal(page.data.exporting, false);
  assert.ok(page.data.exportNotice.includes('文件系统'));
});

test('离屏 Canvas ctx.getImageData 抛异常或返回空缓冲区时安全回落纯 JS PNG 光栅化', async () => {
  const prevWx = global.wx;
  let getImageDataCalls = 0;
  global.wx = {
    createOffscreenCanvas: () => ({
      width: 512,
      height: 128,
      getContext: () => ({
        font: '',
        fillStyle: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        measureText: (t) => ({ width: Math.max(10, t.length * 14) }),
        clearRect() {},
        fillText() {},
        getImageData() {
          getImageDataCalls += 1;
          throw new Error('offscreen getImageData failed in base lib');
        },
      }),
    }),
  };
  try {
    const src = buildFullScoreSource('demo-satb-warmup');
    const out = await exportScorePdf(src, { view: 'mixed' });
    assert.ok(getImageDataCalls >= 1, '应先尝试离屏 Canvas getImageData');
    await verifyPdfBytes(out.bytes, out.pageCount);
  } finally {
    global.wx = prevWx;
  }

  // 返回空缓冲区同样回落纯 JS PNG
  global.wx = {
    createOffscreenCanvas: () => ({
      width: 512,
      height: 128,
      getContext: () => ({
        font: '',
        fillStyle: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        measureText: (t) => ({ width: Math.max(10, t.length * 14) }),
        clearRect() {},
        fillText() {},
        getImageData: () => ({ data: new Uint8ClampedArray(0) }),
      }),
    }),
  };
  try {
    const src = buildFullScoreSource('demo-satb-warmup');
    const out = await exportScorePdf(src, { view: 'mixed' });
    await verifyPdfBytes(out.bytes, out.pageCount);
  } finally {
    global.wx = prevWx;
  }
});

test('非 WinAnsi 文本含 charXs 时按字符横坐标独立绘制并复用单字 PNG 缓存', async () => {
  const { getScoreCoreSync } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorelayout.js'));
  const { encodeRgbaPng } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorepdf.js'));
  const baseCore = getScoreCoreSync();
  const src = buildFullScoreSource('demo-satb-warmup');
  const rasterCalls = [];
  const wrappedCore = {
    ...baseCore,
    layoutChoirPages: (params) => {
      const res = baseCore.layoutChoirPages(params);
      const tf = new baseCore.TextFrame();
      tf.text = '春风';
      tf.font = new baseCore.Font('PingFang SC', 24, false);
      tf.charXs = [0, 42];
      const m = new baseCore.Matrix33();
      m.setAffine([1, 0, 0, 1, 100, 120]);
      tf.matrix = m;
      res.pages[0].root.add(tf);
      return res;
    },
  };
  const out = await exportScorePdf(src, {
    view: 'staff',
    core: wrappedCore,
    rasterizeTextSpan: (span) => {
      rasterCalls.push(span.text);
      return {
        pngBytes: encodeRgbaPng(new Uint8Array(4 * 4 * 4).fill(255), 4, 4, pdflib.zlibSync),
        widthPt: 10,
        heightPt: 10,
        offsetXPt: 0,
        ascentPt: 8,
        descentPt: 2,
      };
    },
  });
  assert.ok(rasterCalls.includes('春') && rasterCalls.includes('风'), '含 charXs 的 CJK 字符串应按单字位置分别光栅化');
  await verifyPdfBytes(out.bytes, out.pageCount);
});

const LOCAL_YUHOU = path.join(ROOT, 'testdata', 'choir', '雨后轻风有香.musicxml');
if (fs.existsSync(LOCAL_YUHOU)) {
  test('本地长谱《雨后轻风有香》离线多页 PDF 导出（五线谱 + 混排逐页核验）', async () => {
    const xml = fs.readFileSync(LOCAL_YUHOU, 'utf8');
    const model = songFromMusicXml(xml, { source: 'musicxml' });
    const bindings = [
      { role: 'S', partId: 'P1', staff: 1, voice: 1, name: 'S', confirmed: true, allowUnison: true },
      { role: 'A', partId: 'P2', staff: 1, voice: 1, name: 'A', confirmed: true, allowUnison: true },
      { role: 'T', partId: 'P1', staff: 1, voice: 1, name: 'T', confirmed: true, allowUnison: true },
      { role: 'B', partId: 'P2', staff: 1, voice: 1, name: 'B', confirmed: true, allowUnison: true },
    ];
    const confirmed = confirmMapping(model, bindings);
    const prevWx = global.wx;
    global.wx = {
      getStorageSync: (key) => (key === 'song:' + confirmed.id ? { fileBacked: false, model: confirmed } : null),
    };
    try {
      const src = buildFullScoreSource(confirmed.id);
      const staffOut = await exportScorePdf(src, { view: 'staff' });
      const mixedOut = await exportScorePdf(src, { view: 'mixed' });
      assert.ok(staffOut.pageCount >= 4);
      assert.ok(mixedOut.pageCount >= 6);
      await verifyPdfBytes(staffOut.bytes, staffOut.pageCount);
      await verifyPdfBytes(mixedOut.bytes, mixedOut.pageCount);
    } finally {
      global.wx = prevWx;
    }
  });
}


test('矢量 PDF 导出权利门禁回归：旧版未确认 imp-* 拒绝，确认后放行多页中文标题导出，private_rehearsal 永久阻断', async () => {
  const {
    getSong,
    putSong,
    confirmSongRights,
    checkSongExportRights,
    canExportVectorPdf,
  } = require(path.join(MP, 'utils', 'songstore.js'));

  const storage = new Map();
  const prevWx = global.wx;
  global.wx = {
    getStorageSync: (key) => (storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : ''),
    setStorageSync: (key, val) => storage.set(key, JSON.parse(JSON.stringify(val))),
    removeStorageSync: (key) => storage.delete(key),
  };

  try {
    const model = songFromMusicXml(MULTI_PAGE_CJK_XML, { source: 'musicxml' });
    const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
      role,
      partId: role,
      staff: 1,
      voice: 1,
      name: role,
      confirmed: true,
    }));
    const confirmed = confirmMapping(model, bindings);

    // Pre-v1.0 legacy record written without rights
    storage.set('song:' + confirmed.id, { fileBacked: false, model: confirmed });
    storage.set('songs:index', [confirmed.id]);

    const legacy = getSong(confirmed.id);
    const blocked = checkSongExportRights(legacy);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'EXPORT_RIGHTS_UNCONFIRMED');
    assert.equal(canExportVectorPdf(legacy), false);

    // Owner confirms vector PDF export only (forward/backup remains false)
    const afterConfirm = confirmSongRights(confirmed.id, {
      allowVectorPdfExport: true,
      allowForwardAndBackup: false,
    });
    assert.equal(canExportVectorPdf(afterConfirm), true);
    assert.equal(afterConfirm.rights.allowForwardAndBackup, false);

    const src = buildFullScoreSource(confirmed.id);
    const out = await exportScorePdf(src, { view: 'mixed' });
    assert.ok(out.pageCount >= 2, '确认后的多页中文标题总谱应导出 >= 2 页');
    assert.equal(out.title, '离线导出多页测试');
    await verifyPdfBytes(out.bytes, out.pageCount);

    // private_rehearsal stays hard-blocked even if caller tries to enable export
    putSong({
      ...confirmed,
      rights: {
        licenseSource: 'private_rehearsal',
        allowVectorPdfExport: true,
        allowForwardAndBackup: true,
        rightsConfirmedByUser: true,
      },
    });
    const rehearsalCheck = checkSongExportRights(getSong(confirmed.id));
    assert.equal(rehearsalCheck.allowed, false);
    assert.equal(rehearsalCheck.reason, 'PRIVATE_REHEARSAL_BLOCKED');
  } finally {
    global.wx = prevWx;
  }
});


test('assertPdfExportRights 与 exportScorePdf({ model }) 门禁校验：未确认/private_rehearsal/revoked 阻断，向后兼容无 model 调用', async () => {
  const { assertPdfExportRights } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorepdf.js'));
  const { getSong, putSong, confirmSongRights } = require(path.join(MP, 'utils', 'songstore.js'));

  const storage = new Map();
  const prevWx = global.wx;
  global.wx = {
    getStorageSync: (key) => (storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : ''),
    setStorageSync: (key, val) => storage.set(key, JSON.parse(JSON.stringify(val))),
    removeStorageSync: (key) => storage.delete(key),
  };

  try {
    // 1. Omitting model remains backward-compatible
    assert.deepEqual(assertPdfExportRights(null), { allowed: true, reason: 'OK' });

    const model = songFromMusicXml(MULTI_PAGE_CJK_XML, { source: 'musicxml' });
    const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
      role, partId: role, staff: 1, voice: 1, name: role, confirmed: true,
    }));
    const confirmed = confirmMapping(model, bindings);
    putSong(confirmed);

    const src = buildFullScoreSource(confirmed.id);

    // 2. Unconfirmed user_imported blocked both directly and via exportScorePdf({ model })
    assert.throws(() => assertPdfExportRights(getSong(confirmed.id)), { code: 'EXPORT_RIGHTS_UNCONFIRMED' });
    await assert.rejects(() => exportScorePdf(src, { view: 'staff', model: getSong(confirmed.id) }), {
      code: 'EXPORT_RIGHTS_UNCONFIRMED',
    });

    // 3. Confirmed user_imported passes
    const allowedModel = confirmSongRights(confirmed.id, { allowVectorPdfExport: true, allowForwardAndBackup: false });
    assert.equal(assertPdfExportRights(allowedModel).allowed, true);
    const okPdf = await exportScorePdf(src, { view: 'staff', model: allowedModel });
    await verifyPdfBytes(okPdf.bytes, okPdf.pageCount);

    // 4. Revoked content blocked
    assert.throws(() => assertPdfExportRights({ ...allowedModel, rights: { ...allowedModel.rights, contentStatus: 'revoked' } }), {
      code: 'RIGHTS_REVOKED',
    });

    // 5. Custom checkFn supported
    assert.throws(() => assertPdfExportRights(allowedModel, () => ({ allowed: false, reason: 'PRIVATE_REHEARSAL_BLOCKED' })), {
      code: 'PRIVATE_REHEARSAL_BLOCKED',
    });
  } finally {
    global.wx = prevWx;
  }
});
