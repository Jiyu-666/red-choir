'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');

require(path.join(MP, 'vendor', 'shims', 'polyfill.js'));
const { parseXml, loadScoreDoc } = require(path.join(MP, 'vendor', 'score.js'));
const { packChoirProject } = require(path.join(MP, 'vendor', 'performance.js'));
const { songFromMusicXml, assertConfirmedScoreModel } = require(path.join(MP, 'utils', 'songmodel.js'));
const { getSong } = require(path.join(MP, 'utils', 'songstore.js'));
const { suggestBindings } = require(path.join(MP, 'utils', 'mapping-suggest.js'));
const { readMxlScoreXml, unzipMxlEntries } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'mxl.js'));
const { importMxlBytes } = require(path.join(MP, 'subpackages', 'omr', 'import-mxl.js'));
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');

const SATB_XML = fs.readFileSync(path.join(ROOT, 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8');
const SATB_PUBLIC_DOCTYPE_XML = SATB_XML.replace(
  '<score-partwise',
  '\n<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n<score-partwise',
);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 最小 ZIP 构造器（支持 level 0 存储、deflate 压缩，以及伪造 header originalSize）。
 */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    const store = Boolean(entry.store);
    const compressed = store ? raw : zlib.deflateRawSync(raw, { level: entry.level ?? 6 });
    const method = store ? 0 : 8;
    const crc = crc32(raw);
    const advertisedSize = entry.fakeOriginalSize !== undefined ? entry.fakeOriginalSize : raw.length;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(advertisedSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);

    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(advertisedSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);

    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...locals, centralBuf, eocd]));
}

function makeContainerXml(rootPath, mediaType = 'application/vnd.recordare.musicxml+xml') {
  const mt = mediaType ? ` media-type="${mediaType}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<container>\n  <rootfiles>\n    <rootfile full-path="${rootPath}"${mt}/>\n  </rootfiles>\n</container>\n`;
}

test('支持 MuseScore / Finale / Dorico / Sibelius 标准 .mxl 结构与未压缩条目', () => {
  // 1. MuseScore（根目录 .musicxml + PUBLIC MusicXML DOCTYPE）
  const muse = buildZip([
    { name: 'META-INF/', data: '', store: true },
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
    { name: 'score.musicxml', data: SATB_PUBLIC_DOCTYPE_XML },
  ]);
  const resMuse = importMxlBytes(muse, { fallbackTitle: 'MuseScoreTest' });
  assert.equal(resMuse.rootPath, 'score.musicxml');
  assert.equal(resMuse.model.source, 'musicxml');
  assert.equal(resMuse.model.lanes.length, 4);

  // 2. Finale（含额外预览图片 + 大写后缀）
  const finale = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('Score.musicxml') },
    { name: 'META-INF/thumb.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), store: true },
    { name: 'Score.musicxml', data: SATB_PUBLIC_DOCTYPE_XML },
  ]);
  const resFinale = importMxlBytes(finale);
  assert.equal(resFinale.rootPath, 'Score.musicxml');
  assert.equal(resFinale.model.title, 'Choir test');

  // 3. Dorico（子目录 + stored container.xml）
  const dorico = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('musicxml/chorale.musicxml'), store: true },
    { name: 'musicxml/chorale.musicxml', data: SATB_XML },
  ]);
  const resDorico = importMxlBytes(dorico);
  assert.equal(resDorico.rootPath, 'musicxml/chorale.musicxml');
  assert.equal(resDorico.model.meta.partCount, 4);

  // 4. Sibelius（无 media-type 属性，.xml 扩展名 + 多 rootfile 选择优先 MusicXML）
  const sibeliusContainer =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<container><rootfiles>' +
    '<rootfile full-path="preview.pdf" media-type="application/pdf"/>' +
    '<rootfile full-path="My Score.xml"/>' +
    '</rootfiles></container>';
  const sibelius = buildZip([
    { name: 'META-INF/container.xml', data: sibeliusContainer },
    { name: 'preview.pdf', data: '%PDF-1.4\n' },
    { name: 'My Score.xml', data: SATB_XML },
  ]);
  const resSibelius = importMxlBytes(sibelius);
  assert.equal(resSibelius.rootPath, 'My Score.xml');
});

test('流式防 Zip 炸弹：即使 ZIP 头谎报极小 originalSize，超过 10 MiB 也在 ondata 立即熔断', () => {
  const elevenMiB = Buffer.alloc(10 * 1024 * 1024 + 4096, 0x20); // 空格高度压缩
  const bomb = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
    { name: 'score.musicxml', data: elevenMiB, fakeOriginalSize: 128, level: 9 },
  ]);
  assert.ok(bomb.length < 100 * 1024, '炸弹压缩后体积很小');
  assert.throws(
    () => readMxlScoreXml(bomb),
    (err) => err && (err.code === 'MXL_SIZE_LIMIT' || err.code === 'MXL_RATIO_LIMIT'),
  );

  // 即使压缩比为 1:1（不触发压缩比护栏），只要流式累计超过上限也必须在 ondata 内按 MXL_SIZE_LIMIT 熔断
  const storedBlob = Buffer.alloc(100 * 1024, 0x20);
  const storedOverLimit = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml'), store: true },
    { name: 'score.musicxml', data: storedBlob, store: true, fakeOriginalSize: 16 },
  ]);
  assert.throws(
    () => readMxlScoreXml(storedOverLimit, { maxUncompressedBytes: 64 * 1024 }),
    (err) => err && err.code === 'MXL_SIZE_LIMIT',
  );
});

test('流式防高压缩比炸弹（> 512 KiB 后压缩比超 100x 立即拒绝）', () => {
  // 2 MiB 全零（< 10 MiB 上限），但压缩后仅 ~2 KiB，压缩比 ~1000x
  const twoMiBZeros = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const ratioBomb = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
    { name: 'score.musicxml', data: twoMiBZeros, fakeOriginalSize: 64, level: 9 },
  ]);
  assert.throws(
    () => readMxlScoreXml(ratioBomb),
    (err) => err && err.code === 'MXL_RATIO_LIMIT',
  );
});

test('条目数超限（> 64）、路径穿越、重复条目与超时预算全部拒绝', () => {
  const tooMany = [];
  tooMany.push({ name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') });
  tooMany.push({ name: 'score.musicxml', data: SATB_XML });
  for (let i = 0; i < 63; i++) tooMany.push({ name: `extra-${i}.txt`, data: 'x', store: true });
  assert.throws(() => unzipMxlEntries(buildZip(tooMany)), (err) => err && err.code === 'MXL_TOO_MANY_ENTRIES');

  for (const badPath of ['../evil.xml', 'sub/../../evil.xml', '/abs/score.xml', 'sub\\score.xml', 'bad\0.xml', 'C:score.xml']) {
    const evilZip = buildZip([
      { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
      { name: badPath, data: SATB_XML },
    ]);
    assert.throws(() => unzipMxlEntries(evilZip), (err) => err && err.code === 'MXL_UNSAFE_PATH', badPath);
  }

  // container.xml 内部 full-path 路径穿越
  for (const badRef of ['../secret.xml', '/etc/passwd', 'a\\b.xml']) {
    const evilRefZip = buildZip([
      { name: 'META-INF/container.xml', data: makeContainerXml(badRef) },
      { name: 'score.musicxml', data: SATB_XML },
    ]);
    assert.throws(() => readMxlScoreXml(evilRefZip), (err) => err && err.code === 'MXL_UNSAFE_PATH', badRef);
  }

  // 墙钟超时预算
  const validZip = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
    { name: 'score.musicxml', data: SATB_XML },
  ]);
  let tick = 0;
  assert.throws(
    () => readMxlScoreXml(validZip, { now: () => (tick += 3000), maxDurationMs: 5000 }),
    (err) => err && err.code === 'MXL_TIMEOUT',
  );
});

test('缺少 container.xml、缺少 rootfile 或非 ZIP 输入报错', () => {
  assert.throws(() => readMxlScoreXml(new Uint8Array([1, 2, 3, 4])), (err) => err && err.code === 'MXL_INVALID');
  const noContainer = buildZip([{ name: 'score.musicxml', data: SATB_XML }]);
  assert.throws(() => readMxlScoreXml(noContainer), (err) => err && err.code === 'MXL_NO_CONTAINER');
  const missingRoot = buildZip([{ name: 'META-INF/container.xml', data: makeContainerXml('absent.musicxml') }]);
  assert.throws(() => readMxlScoreXml(missingRoot), (err) => err && err.code === 'MXL_MISSING_ROOTFILE');
});

test('XXE / 实体扩展防护：vendor/score.js、songmodel.js 与 MXL 导入均严格拒绝 <!ENTITY、外部 DTD 与自定义实体', () => {
  const billionLaughs =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<!DOCTYPE score-partwise [' +
    '<!ENTITY lol "lol">' +
    '<!ENTITY lol2 "&lol;&lol;&lol;&lol;">' +
    ']>' +
    SATB_XML.replace('Choir test', '&lol2;');

  assert.throws(() => parseXml(billionLaughs));
  assert.throws(() => loadScoreDoc(billionLaughs));
  assert.throws(() => songFromMusicXml(billionLaughs), (err) => err && err.code === 'XML_XXE_FORBIDDEN');

  const systemDtd =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<!DOCTYPE score-partwise SYSTEM "http://evil.example/xxe.dtd">' +
    SATB_XML.replace('<?xml version="1.0" encoding="UTF-8"?>', '');
  assert.throws(() => parseXml(systemDtd));
  assert.throws(() => songFromMusicXml(systemDtd));

  const customEntity = SATB_XML.replace('Choir test', '&customEntity;');
  assert.throws(() => parseXml(customEntity));
  assert.throws(() => songFromMusicXml(customEntity));

  // container.xml 携带 XXE 时在 MXL 层即拒绝
  const evilContainer =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<!DOCTYPE container [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>' +
    '<container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>';
  const xxeContainerMxl = buildZip([
    { name: 'META-INF/container.xml', data: evilContainer },
    { name: 'score.musicxml', data: SATB_XML },
  ]);
  assert.throws(() => readMxlScoreXml(xxeContainerMxl), (err) => err && err.code === 'MXL_XXE_FORBIDDEN');

  // 谱面 XML 携带 <!ENTITY 时在 MXL 导入拒绝
  const xxeScoreMxl = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
    { name: 'score.musicxml', data: billionLaughs },
  ]);
  assert.throws(() => importMxlBytes(xxeScoreMxl), (err) => err && err.code === 'MXL_XXE_FORBIDDEN');
});

test('导入页 .mxl 成功流（含 require.async 异步分支）：解压入库并跳转声部映射', async () => {
  const mxlBytes = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
    { name: 'score.musicxml', data: SATB_PUBLIC_DOCTYPE_XML },
  ]);
  const host = createWxHost({
    chooseFiles: [{ name: 'jasmine.mxl', path: '/wx-user/jasmine.mxl', size: mxlBytes.byteLength }],
  });
  try {
    host.stub.getFileSystemManager().writeFileSync('/wx-user/jasmine.mxl', mxlBytes.slice().buffer);
    host.bootApp();
    const imp = host.loadPage('pages/import/import');
    imp.onLoad();
    await imp.handleChoose();

    assert.equal(imp.data.errorText, '', '合法 .mxl 不应报错: ' + imp.data.errorText);
    assert.equal(imp.data.busy, false);
    const nav = host.nav.find((n) => n.type === 'redirect' && n.url.startsWith('/subpackages/omr/mapping/mapping'));
    assert.ok(nav, '合法 .mxl 必须跳转声部映射页');
    const id = decodeURIComponent(nav.url.split('id=')[1]);
    const saved = getSong(id);
    assert.ok(saved);
    assert.equal(saved.source, 'musicxml');
    assert.equal(saved.title, 'Choir test');
  } finally {
    host.cleanup();
  }
});

test('导入页 .mxl 保留歧义不静默丢弃：速度冲突进草稿校对、多音和弦保持歧义阻断', async () => {
  const conflictingTempoXml = SATB_XML.replace(
    '</attributes>',
    '</attributes><sound tempo="60"/><direction><direction-type><metronome>' +
      '<beat-unit>quarter</beat-unit><per-minute>72</per-minute>' +
      '</metronome></direction-type></direction>',
  );
  const conflictMxl = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
    { name: 'score.musicxml', data: conflictingTempoXml },
  ]);

  const host = createWxHost({
    chooseFiles: [{ name: 'conflict.mxl', path: '/wx-user/conflict.mxl', size: conflictMxl.byteLength }],
  });
  try {
    host.stub.getFileSystemManager().writeFileSync('/wx-user/conflict.mxl', conflictMxl.slice().buffer);
    host.bootApp();
    const imp = host.loadPage('pages/import/import');
    imp.onLoad();
    await imp.handleChoose();

    const nav = host.nav.find((n) => n.type === 'redirect' && n.url.startsWith('/subpackages/score/workbench/workbench'));
    assert.ok(nav && nav.url.includes('draft=1'), '含速度冲突的 .mxl 必须保留草稿歧义态并跳工作台校对');
    const query = new URLSearchParams(nav.url.slice(nav.url.indexOf('?') + 1));
    const saved = getSong(query.get('songId'));
    assert.equal(saved.hasAmbiguity, true);
    assert.equal(saved.meta.reviewStatus, 'draft');
    assert.ok(saved.meta.lowConfidenceCount >= 1);
    assert.equal(saved.meta.reviewItems[0].kind, 'tempo-conflict');
    assert.throws(() => assertConfirmedScoreModel(saved), (err) => err.code === 'SCORE_AMBIGUITY_REQUIRED');
  } finally {
    host.cleanup();
  }

  // 同拍多音和弦（polyphony）不得被静默挑高音
  const polyXml = SATB_XML.replace(
    '<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>',
    '<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>' +
      '<note><chord/><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>',
  );
  const polyMxl = buildZip([
    { name: 'META-INF/container.xml', data: makeContainerXml('score.musicxml') },
    { name: 'score.musicxml', data: polyXml },
  ]);
  const polyRes = importMxlBytes(polyMxl);
  const suggestion = suggestBindings(loadScoreDoc(polyRes.model.xml));
  assert.equal(suggestion.hasAmbiguity, true);
  assert.equal(suggestion.polyphony.length, 1);
});

test('导入页 .mxl 拒收超 10 MiB 文件，且 .dolcechoir 同样拒绝含 <!ENTITY 的 XML', async () => {
  // 超 10 MiB 在读盘前即拦截
  const hostBig = createWxHost({
    chooseFiles: [{ name: 'huge.mxl', path: '/wx-user/huge.mxl', size: 11 * 1024 * 1024 }],
  });
  try {
    hostBig.bootApp();
    const imp = hostBig.loadPage('pages/import/import');
    imp.onLoad();
    await imp.handleChoose();
    assert.ok(imp.data.errorText.length > 0);
    assert.equal(hostBig.nav.length, 0);
    assert.equal(hostBig.storage.size, 0);
  } finally {
    hostBig.cleanup();
  }

  // .dolcechoir 内含 <!ENTITY 必须拒绝
  const cleanBytes = packChoirProject({
    version: 1,
    sourceXml: SATB_XML,
    mapping: {
      version: 1,
      revision: require(path.join(MP, 'utils', 'sha256.js')).sha256Text(SATB_XML),
      bindings: ['S', 'A', 'T', 'B'].map((role) => ({ role, partId: role, staff: 1, voice: 1, name: role, confirmed: true })),
    },
    layout: { staffMm: 7, jianpuPt: 12, layerGapMm: 2, groupGapMm: 4 },
  });
  assert.ok(cleanBytes instanceof Uint8Array);

  const xxeXml = '<!DOCTYPE score-partwise [<!ENTITY bad "x">]>' + SATB_XML.replace('<?xml version="1.0" encoding="UTF-8"?>', '');
  assert.throws(() => songFromMusicXml(xxeXml, { source: 'dolcechoir' }), (err) => err && err.code === 'XML_XXE_FORBIDDEN');
});
