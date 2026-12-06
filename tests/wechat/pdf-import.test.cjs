/**
 * PDF 导入页面流：导入页收到 .pdf → 提取页图 → 写临时文件 → 跳识谱页；
 * 识谱页带 imagePath/title 参数进入时自动开始解码。加密与无图场景 fail-closed。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const branding = require(path.join(MP, 'config', 'branding.js'));

/* ---------------- 最小 PDF 构造 ---------------- */

function latin1(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

function concat(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

const JPEG = latin1('\xff\xd8\xff\xe0JFIF-fake-jpeg-bytes');

function jpegPdf(count) {
  const parts = [latin1('%PDF-1.7\n')];
  for (let i = 0; i < count; i++) {
    parts.push(latin1((i + 1) + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width 800 /Height 600 /Filter /DCTDecode /Length ' + JPEG.length + ' >>\nstream\n'));
    parts.push(JPEG);
    parts.push(latin1('\nendstream\nendobj\n'));
  }
  parts.push(latin1('%%EOF\n'));
  return concat(parts).buffer;
}

/* ---------------- 模拟宿主与页面装载 ---------------- */

function createHost(pdfBuffer, fileName) {
  const storage = new Map();
  const files = new Map();
  const nav = [];
  files.set('/fake/' + fileName, pdfBuffer);
  const fsm = {
    readFileSync(p) {
      if (!files.has(p)) { const e = new Error('ENOENT: ' + p); e.errMsg = e.message; throw e; }
      return files.get(p);
    },
    writeFileSync(p, data) { files.set(p, data); },
    mkdirSync() {},
    unlinkSync(p) { files.delete(p); },
  };
  const stub = {
    env: { USER_DATA_PATH: '/fake/user' },
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    getFileSystemManager: () => fsm,
    chooseMessageFile: ({ success }) => success && success({
      tempFiles: [{ name: fileName, path: '/fake/' + fileName, size: pdfBuffer.byteLength }],
    }),
    navigateTo: ({ url }) => nav.push({ type: 'navigate', url }),
    redirectTo: ({ url }) => nav.push({ type: 'redirect', url }),
    setNavigationBarTitle: () => {},
  };
  global.wx = new Proxy(stub, { get: (t, p) => (p in t ? t[p] : undefined) });
  global.getApp = () => ({ globalData: { branding } });
  return { storage, files, nav };
}

function loadPage(name) {
  let captured = null;
  global.Page = (config) => { captured = config; };
  const route = name.includes('/') ? name : 'pages/' + name + '/' + name;
  const file = path.join(MP, route + '.js');
  delete require.cache[require.resolve(file)];
  require(file);
  assert.ok(captured, name + ' 未调用 Page()');
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };
  return page;
}

/* ---------------- 导入页 ---------------- */

test('单页扫描 PDF：提取 → 写临时文件 → 跳识谱页（带图与曲名）', () => {
  const host = createHost(jpegPdf(1), '赞美诗第8首.pdf');
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();

  assert.equal(imp.data.errorText, '', '不应报错：' + imp.data.errorText);
  const url = host.nav.find((n) => n.type === 'redirect' && n.url.indexOf('/subpackages/omr/omr/omr') === 0);
  assert.ok(url, '必须跳转识谱页');
  const query = new URLSearchParams(url.url.slice(url.url.indexOf('?') + 1));
  const imagePath = query.get('imagePath');
  assert.ok(imagePath.indexOf('/fake/user/pdf-page-') === 0, '写入用户目录：' + imagePath);
  assert.ok(/\.jpg$/.test(imagePath), 'JPEG 用 .jpg 扩展名');
  assert.equal(query.get('title'), '赞美诗第8首');
  const written = host.files.get(imagePath);
  assert.ok(written instanceof ArrayBuffer, '写入的是二进制图片');
  assert.equal(new Uint8Array(written)[0], 0xff, 'JPEG 魔数保留');
  assert.equal(imp.data.pdfPages.length, 0, '跳转后清空页图列表');
});

test('多页扫描 PDF：列出页图，点选后跳识谱页', () => {
  const host = createHost(jpegPdf(3), '诗歌本.pdf');
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();

  assert.equal(host.nav.length, 0, '多页不自动跳转');
  assert.equal(imp.data.pdfPages.length, 3);
  assert.deepEqual(imp.data.pdfPages.map((p) => p.w), [800, 800, 800]);
  assert.equal(imp.data.pdfPages[0].kind, 'JPEG');

  imp.handlePdfPageTap({ currentTarget: { dataset: { index: 2 } } });
  const url = host.nav.find((n) => n.type === 'redirect');
  assert.ok(url, '点选后跳转');
  const query = new URLSearchParams(url.url.slice(url.url.indexOf('?') + 1));
  const imagePath = query.get('imagePath');
  assert.ok(/pdf-page-\d+-2\.jpg$/.test(imagePath), '选中的是第 3 张（索引 2）：' + imagePath);
  assert.ok(host.files.has(imagePath), '页图已落盘');
});

test('加密 PDF：如实报错，不落库不跳转', () => {
  const encrypted = latin1('%PDF-1.7\ntrailer << /Encrypt 8 0 R >>\n%%EOF\n');
  const host = createHost(concat([encrypted]).buffer, 'locked.pdf');
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();

  assert.ok(imp.data.errorText.indexOf(branding.importPage.pdfEncrypted) >= 0, '提示加密：' + imp.data.errorText);
  assert.equal(host.nav.length, 0, '不得跳转');
  assert.equal(imp.data.busy, false);
});

test('矢量 PDF：提示无图片页并给出替代路径', () => {
  const vector = latin1('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  const host = createHost(vector.buffer, 'vector.pdf');
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();

  assert.ok(imp.data.errorText.indexOf(branding.importPage.pdfNoImage) >= 0, '提示矢量 PDF：' + imp.data.errorText);
  assert.equal(host.nav.length, 0);
});

test('超限 PDF 文件（>50MB）：读文件前拒绝', () => {
  const host = createHost(jpegPdf(1), 'huge.pdf');
  // 直接篡改宿主返回的 size，避免真的构造 50MB
  const orig = global.wx.chooseMessageFile;
  global.wx.chooseMessageFile = ({ success }) => success && success({
    tempFiles: [{ name: 'huge.pdf', path: '/fake/huge.pdf', size: 60 * 1024 * 1024 }],
  });
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();

  assert.ok(imp.data.errorText.indexOf(branding.importPage.pdfFileTooLarge) >= 0, '提示文件过大：' + imp.data.errorText);
  assert.equal(host.nav.length, 0);
  global.wx.chooseMessageFile = orig;
});

/* ---------------- 识谱页参数进入 ---------------- */

test('识谱页：imagePath/title 参数进入后 onReady 自动开始解码', () => {
  const decoded = [];
  const omr = loadPage('subpackages/omr/omr/omr');
  omr.onLoad({
    imagePath: encodeURIComponent('/fake/user/pdf-page-1-0.jpg'),
    title: encodeURIComponent('赞美诗第8首'),
  });
  assert.equal(omr.data.branding, branding, 'branding 落地');
  assert.equal(omr.data.title, '赞美诗第8首', '曲名来自 PDF 文件名');
  assert.equal(omr.data.imagePath, '', 'onLoad 阶段不设图，避免 canvas 未就绪');
  assert.equal(omr.pendingImage, '/fake/user/pdf-page-1-0.jpg');

  omr.decodeAndRecognize = (p) => decoded.push(p);
  omr.onReady();
  assert.deepEqual(decoded, ['/fake/user/pdf-page-1-0.jpg'], 'onReady 触发解码');
  assert.equal(omr.data.imagePath, '/fake/user/pdf-page-1-0.jpg');
  assert.equal(omr.data.busy, true);
  assert.equal(omr.pendingImage, null, '只触发一次');
});

test('识谱页：无参数打开（选曲页入口）行为不变', () => {
  const omr = loadPage('subpackages/omr/omr/omr');
  omr.onLoad();
  omr.onReady();
  assert.equal(omr.data.title, '识谱导入曲', '默认曲名不变');
  assert.equal(omr.data.busy, false);
  assert.equal(omr.data.imagePath, '');
});

test('多页扫描 PDF：点击全本五线谱识别跳转 mode=staff&pdfKey=... 且保留矢量 PDF fail-closed', () => {
  const host = createHost(jpegPdf(4), '合唱总谱.pdf');
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();

  assert.equal(imp.data.pdfPages.length, 4);
  assert.equal(imp.data.pdfTotalCount, 4);
  assert.ok(imp.data.pdfKey);

  imp.handlePdfFullStaffTap();
  const url = host.nav.find((n) => n.type === 'redirect' && n.url.indexOf('/subpackages/omr/omr/omr') === 0);
  assert.ok(url, '必须跳转到五线谱识谱页');
  const query = new URLSearchParams(url.url.slice(url.url.indexOf('?') + 1));
  assert.equal(query.get('mode'), 'staff');
  assert.ok(query.get('pdfKey'));
  assert.equal(query.get('title'), '合唱总谱');
});
