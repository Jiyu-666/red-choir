/**
 * M-A5 端到端联调：在 Node 里模拟一套最小 wx 宿主，把页面逐个真实 onLoad，
 * 串起「MusicXML 导入 / 识谱产物 → 声部映射 → 选曲 → 练唱 → 四声部总谱」。
 *
 * 与既有页面单测的区别：这里不单独测某个方法，而是共用一份 storage / 文件系统 /
 * 导航记录，检查页面之间传递的 id、mapping、时间线是否一致，以及每一步是否都能
 * 渲染（首版真实缺陷：onLoad 抛异常 → branding 未落地 → 整页白屏）。
 *
 * 不覆盖：微信原生编译、canvas/WebAudio/录音等真机能力（见 SPIKE-RESULTS.md）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const branding = require(path.join(MP, 'config', 'branding.js'));
const XML = fs.readFileSync(path.join(ROOT, 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8');

/** 最小 wx 宿主：storage / 文件系统 / 导航都真实记录，缺能力时按真实返回 undefined。 */
function createHost(options) {
  const opts = options || {};
  const storage = new Map();
  const files = new Map();
  const nav = [];
  const titles = [];
  const fsm = {
    readFileSync(p) {
      if (!files.has(p)) { const e = new Error('ENOENT: ' + p); e.errMsg = e.message; throw e; }
      return files.get(p);
    },
    writeFileSync(p, text) { files.set(p, text); },
    mkdirSync() {},
    unlinkSync(p) { files.delete(p); },
    accessSync(p) { if (!files.has(p)) throw new Error('ENOENT: ' + p); },
  };
  files.set('/fake/' + (opts.fileName || 'satb.musicxml'), opts.xml === undefined ? XML : opts.xml);

  const stub = {
    env: { USER_DATA_PATH: '/fake/user' },
    getStorageSync: (key) => (storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : ''),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: (key) => storage.delete(key),
    getFileSystemManager: () => fsm,
    chooseMessageFile: ({ success }) => success && success({
      tempFiles: [{ name: opts.fileName || 'satb.musicxml', path: '/fake/' + (opts.fileName || 'satb.musicxml') }],
    }),
    chooseMedia: ({ success }) => success && success({ tempFiles: [{ tempFilePath: '/fake/score.png' }] }),
    navigateTo: ({ url }) => nav.push({ type: 'navigate', url }),
    redirectTo: ({ url }) => nav.push({ type: 'redirect', url }),
    switchTab: ({ url }) => nav.push({ type: 'switchTab', url }),
    setNavigationBarTitle: ({ title }) => titles.push(title),
    getWindowInfo: () => ({ windowWidth: 360, windowHeight: 720, pixelRatio: 2 }),
    getSystemInfoSync: () => ({ brand: 'node', model: 'fake', system: 'test', SDKVersion: '0' }),
    showActionSheet: ({ itemList, success }) => success && success({ tapIndex: 0 }),
    setClipboardData: () => {},
  };
  global.wx = new Proxy(stub, { get: (target, prop) => (prop in target ? target[prop] : undefined) });
  const app = { globalData: { branding, lastPractice: null } };
  global.getApp = () => app;
  return { app, stub, storage, files, nav, titles };
}

/** 加载页面定义并模拟页面实例：setData 合并到 data，方法挂在原型链上。 */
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

function queryOf(url) {
  const i = url.indexOf('?');
  return new (require('node:url').URLSearchParams)(i < 0 ? '' : url.slice(i + 1));
}

function lastUrl(nav, type, prefix) {
  const hits = nav.filter((n) => n.type === type && n.url.indexOf(prefix) === 0);
  return hits.length ? hits[hits.length - 1].url : '';
}

/** 导入页 → 映射页，返回导入曲 id 与页面实例。 */
function importAndGetMapping(host) {
  const imp = loadPage('import');
  imp.onLoad();
  assert.equal(imp.data.unsupported, false, '宿主应提供 chooseMessageFile');
  imp.handleChoose();
  const url = lastUrl(host.nav, 'redirect', '/subpackages/omr/mapping/mapping');
  assert.ok(url, '导入成功后应跳映射页');
  return { imp, id: queryOf(url).get('id') };
}

/** 映射页 → 确认 → 选曲页。 */
function confirmMapping(host, id) {
  const mp = loadPage('subpackages/omr/mapping/mapping');
  mp.onLoad({ id });
  assert.equal(mp.data.rows.length, 4);
  assert.equal(mp.data.canConfirm, true, '四声部结构应能自动给出完整建议');
  mp.handleConfirm();
  assert.equal(lastUrl(host.nav, 'switchTab', '/pages/select/select'), '/pages/select/select', '确认后应回选曲页');
  assert.equal(host.app.globalData.pendingSelectSongId, id);
  return mp;
}

function storedModel(host, id) {
  const raw = host.storage.get('song:' + id);
  return raw && raw.model;
}

test('曲库为首个标签页，可进入导入标签和拍照识谱', () => {
  const host = createHost();
  const appJson = require(path.join(MP, 'app.json'));
  assert.equal(appJson.pages[0], 'pages/select/select');
  const select = loadPage('select');
  select.onLoad({});
  select.handleImport();
  select.handleOmr();
  assert.deepEqual(host.nav, [
    { type: 'switchTab', url: '/pages/import/import' },
    { type: 'navigate', url: '/subpackages/omr/omr/omr' },
  ]);
});

test('MusicXML 导入 → 映射 → 选曲 → 练唱 → 混排总谱：全链路无白屏、数据同源', () => {
  const host = createHost();
  const { imp, id } = importAndGetMapping(host);
  const mp = confirmMapping(host, id);
  const model = storedModel(host, id);
  assert.ok(model && model.mapping, '确认后的模型必须落库');
  assert.equal(model.mapping.bindings.length, 4);
  assert.ok(model.mapping.bindings.every((b) => b.confirmed === true));

  const select = loadPage('select');
  select.onLoad({});
  select.onShow();
  assert.equal(select.data.importedSongs.length, 1);
  assert.equal(select.data.importedSongs[0].pending, false);
  assert.equal(select.data.selectedSongId, id, '确认映射后默认选中刚导入的谱');
  select.handlePartTap({ currentTarget: { dataset: { id: 'S' } } });
  select.handleStart();
  assert.ok(lastUrl(host.nav, 'navigate', '/subpackages/score/workbench/workbench?mode=practice&'));

  const practice = loadPage('subpackages/score/workbench/workbench');
  practice.onLoad({ mode: 'practice', songId: id, role: 'S' });
  assert.ok(practice.data.scoreRows.length > 0);
  assert.equal(practice.data.songTitle, 'Choir test');
  assert.equal(practice.plan.firstPitch, 72, 'C5 在网页端 C4=60 约定下为 72');
  assert.equal(practice.data.bpmAssumed, true, '无 tempo 谱面必须标出假定速度');

  const scoredata = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  const data = scoredata.buildScoreData(id);
  assert.equal(data.roles.length, 4);
  assert.deepEqual(data.roles.map((r) => r.role), ['S', 'A', 'T', 'B']);
  for (const role of data.roles) {
    assert.ok(role.notes.length > 0, role.role + ' 应有音符');
    assert.equal(role.notes.length, practice.plan.notes.length, '同谱四声部音符数应一致');
  }
  assert.ok(Math.abs(data.durationSeconds - practice.plan.durationSeconds) < 1e-9,
    '总谱与练唱页必须用同一份 PerformancePlan 时间线');

  const score = loadPage('subpackages/score/workbench/workbench');
  score.onLoad({ songId: id, role: 'S' });
  assert.equal(score.data.violations, 0);
  assert.ok(score.data.columnCount > 0);
  assert.ok(score.data.fallbackSystems.length > 0);
  assert.equal(score.data.fallbackSystems[0].rows.length, 4, '文本谱面必须有四组');
  score.handleRoleChange({ detail: { value: '1' } });
  score.handlePractice();
  assert.equal(score.data.mode, 'practice');
  assert.equal(score.data.songId, id);
  assert.equal(score.role, 'A');
  assert.equal(score.data.solfegeMode, 'movable');
  assert.equal(score.data.displayScope, 'all');
  assert.equal(score.data.includePiano, false);
  assert.equal(score.plan.firstPitch, 69, '从总谱进入时跟唱选择的女低音');

  // 全链路所有页面都必须先落地 branding（首版白屏缺陷的回归点）
  for (const [name, page] of [['import', imp], ['mapping', mp], ['select', select],
    ['practice', practice], ['scoreview', score]]) {
    assert.ok(page.data.branding, name + ' 的 branding 未落地会导致整页空白');
  }
});

test('未确认声部的导入曲：选曲/练唱/总谱都先去映射页，且跳转前不白屏', () => {
  const host = createHost();
  const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const model = songFromMusicXml(XML, { source: 'musicxml' });
  putSong(model);

  const select = loadPage('select');
  select.onLoad();
  select.onShow();
  assert.equal(select.data.importedSongs[0].pending, true);
  select.handleSongTap({ currentTarget: { dataset: { id: model.id } } });
  select.handleStart();
  assert.ok(lastUrl(host.nav, 'navigate', '/subpackages/omr/mapping/mapping'));
  select.handleScore();
  assert.equal(host.nav.filter((n) => n.url.indexOf('/subpackages/omr/mapping/') === 0).length, 2);

  const practice = loadPage('subpackages/score/workbench/workbench');
  practice.onLoad({ mode: 'practice', songId: model.id, role: 'S' });
  assert.ok(lastUrl(host.nav, 'redirect', '/subpackages/omr/mapping/mapping'));
  assert.ok(practice.data.branding, '跳转前的渲染数据也必须落地，不能留下空白帧');

  const score = loadPage('subpackages/score/workbench/workbench');
  score.onLoad({ songId: model.id });
  assert.ok(score.data.notice.indexOf(branding.scorePage.pendingMapping) >= 0);
  assert.equal(score.data.fallbackSystems.length, 0);
});

function makeMinimalMxlBuffer(xmlContent) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const zlib = require('node:zlib');
  const container = '<?xml version="1.0" encoding="UTF-8"?><container><rootfiles><rootfile full-path="score.musicxml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>';
  const entries = [
    { name: 'META-INF/container.xml', data: Buffer.from(container, 'utf8') },
    { name: 'score.musicxml', data: Buffer.from(xmlContent, 'utf8') },
  ];
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const comp = zlib.deflateRawSync(e.data);
    const crc = crc32(e.data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26); name.copy(local, 30);
    locals.push(local, comp);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(e.data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + comp.length;
  }
  const cBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cBuf, eocd]);
}

test('导入合法 .mxl 压缩乐谱可安全解压入库并跳转声部映射，损坏 .mxl 明确拒绝', () => {
  const mxlBuf = makeMinimalMxlBuffer(XML);
  const host = createHost({ fileName: 'score.mxl', xml: Uint8Array.from(mxlBuf).buffer });
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();
  assert.equal(imp.data.errorText, '');
  assert.ok(lastUrl(host.nav, 'redirect', '/subpackages/omr/mapping/mapping'));
  assert.equal([...host.storage.keys()].filter((k) => k.indexOf('song:') === 0).length, 1);

  const badHost = createHost({ fileName: 'corrupt.mxl', xml: Buffer.from('not-a-zip').buffer });
  const badImp = loadPage('import');
  badImp.onLoad();
  badImp.handleChoose();
  assert.ok(badImp.data.errorText.length > 0);
  assert.equal(badHost.nav.length, 0);
  assert.equal([...badHost.storage.keys()].filter((k) => k.indexOf('song:') === 0).length, 0);
});

test('识谱产物（三声部整小节休止）也能走完映射、练唱与总谱', () => {
  const host = createHost();
  const { buildMusicXml } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'omr.js'));
  const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const cells = [1, 2, 3, 5].map((digit, i) => ({
    digit, beams: 0, dotsAbove: 0, dotsBelow: 0, x: i * 12, y: 0, w: 12, h: 16, confidence: 1,
  }));
  const xml = buildMusicXml(cells, { role: 'T', title: '识谱联调' });
  const model = songFromMusicXml(xml, { source: 'omr' });
  putSong(model);

  const mp = confirmMapping(host, model.id);
  assert.equal(mp.data.errorText, '');
  const scoredata = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  const data = scoredata.buildScoreData(model.id);
  assert.equal(data.roles.find((r) => r.role === 'T').notes.length, 4);
  for (const role of ['S', 'A', 'B']) {
    assert.equal(data.roles.find((r) => r.role === role).notes.length, 0,
      role + ' 在本谱只有休止，不应凭空补旋律');
  }

  const practice = loadPage('subpackages/score/workbench/workbench');
  practice.onLoad({ mode: 'practice', songId: model.id, role: 'T' });
  assert.ok(practice.data.scoreRows.length > 0);
  const empty = loadPage('subpackages/score/workbench/workbench');
  empty.onLoad({ mode: 'practice', songId: model.id, role: 'S' });
  assert.equal(empty.data.scoreRows.length, 0);
  assert.ok(empty.data.branding, '空声部也不能白屏');
  assert.ok(empty.data.notice.length > 0, '纯休止声部必须给出可见提示');

  const score = loadPage('subpackages/score/workbench/workbench');
  score.onLoad({ songId: model.id, role: 'T' });
  assert.equal(score.data.violations, 0);
  assert.equal(score.data.fallbackSystems[0].rows.length, 4);
});

test('齐唱需二次确认：未勾选禁止确认，勾选后 bindings 带 allowUnison', () => {
  const host = createHost();
  const { id } = importAndGetMapping(host);
  const mp = loadPage('subpackages/omr/mapping/mapping');
  mp.onLoad({ id });
  const rows = mp.data.rows.map((r) => ({ ...r }));
  rows[1].lane = rows[0].lane; // A 与 S 共用同一来源
  rows[1].laneKey = mp.laneKey(rows[0].lane);
  mp.setData({ rows });
  mp.refreshState();
  assert.equal(mp.data.hasUnison, true);
  assert.equal(mp.data.canConfirm, false);
  mp.handleConfirm();
  assert.equal(storedModel(host, id).mapping, null, '未确认齐唱不得落库');

  mp.handleUnisonChange({ detail: { value: true } });
  assert.equal(mp.data.canConfirm, true);
  mp.handleConfirm();
  const bindings = storedModel(host, id).mapping.bindings;
  assert.equal(bindings.find((b) => b.role === 'S').allowUnison, true);
  assert.equal(bindings.find((b) => b.role === 'A').allowUnison, true);
  assert.equal(bindings.find((b) => b.role === 'B').allowUnison, undefined);
});

test('BPM 改动后练唱与总谱数据层同源；设置冻结后不可再改', () => {
  const host = createHost();
  const { id } = importAndGetMapping(host);
  confirmMapping(host, id);
  const practice = loadPage('subpackages/score/workbench/workbench');
  practice.onLoad({ mode: 'practice', songId: id, role: 'S' });
  const before = practice.plan.durationSeconds;
  practice.handleBpmStep({ currentTarget: { dataset: { delta: 10 } } });
  assert.equal(practice.bpm, 100);
  assert.ok(practice.plan.durationSeconds < before, '提速后总时长必须缩短');
  assert.equal(practice.plan.tempos[0].bpm, 100, '有效 BPM 必须与用户设置一致');

  const scoredata = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  const speed = practice.bpm / practice.bpmDefault;
  const data = scoredata.buildScoreData(id, { speed });
  assert.ok(Math.abs(data.durationSeconds - practice.plan.durationSeconds) < 1e-9);

  practice.setData({ settingsLocked: true });
  practice.handleBpmStep({ currentTarget: { dataset: { delta: 10 } } });
  assert.equal(practice.bpm, 100, '练习开始后速度必须冻结');
});

test('重复导入同一份谱：索引不重复、模型被覆盖', () => {
  const host = createHost();
  const first = importAndGetMapping(host);
  const second = importAndGetMapping(host);
  assert.equal(first.id, second.id, 'revision 相同应得到同一 id');
  const index = host.storage.get('songs:index') || [];
  assert.equal(index.length, 1);
  assert.equal([...host.storage.keys()].filter((k) => k.indexOf('song:') === 0).length, 1);
});

test('所有注册页面无参数 onLoad 均不抛异常，渲染数据落地', () => {
  createHost();
  const { pages, subpackages } = require(path.join(MP, 'app.json'));
  const routes = [...pages, ...subpackages.flatMap(({ root, pages }) => pages.map((page) => root + '/' + page))];
  for (const route of routes) {
    const page = loadPage(route);
    assert.doesNotThrow(() => page.onLoad({}), route + '.onLoad 抛异常');
    assert.ok(page.data.branding, route + ' 的界面文案未落地');
  }
});

test('换分配后保存重读：练唱计划与总谱跟随新映射，无效映射不放行（WX-01 缺陷 1）', () => {
  const host = createHost();
  const { imp, id } = importAndGetMapping(host);
  confirmMapping(host, id); // 自动建议：S→S、A→A、T→T、B→B

  const practiceFirst = loadPage('subpackages/score/workbench/workbench');
  practiceFirst.onLoad({ mode: 'practice', songId: id, role: 'S' });
  assert.equal(practiceFirst.plan.firstPitch, 72, '原分配女高唱 C5=72');

  const scoredata = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  const dataFirst = scoredata.buildScoreData(id);
  assert.equal(dataFirst.roles.find((r) => r.role === 'S').notes[0].pitch, 72);
  assert.equal(dataFirst.roles.find((r) => r.role === 'A').notes[0].pitch, 69);

  // 重开映射页，走真实页面交互仅互换 S/A 来源（ActionSheet 选对应 lane）
  const mp = loadPage('subpackages/omr/mapping/mapping');
  mp.onLoad({ id });
  const pickLane = (partId) => {
    host.stub.showActionSheet = ({ success }) => success && success({
      tapIndex: mp.lanes.findIndex((l) => l.partId === partId),
    });
  };
  pickLane('A');
  mp.handleRowTap({ currentTarget: { dataset: { role: 'S' } } });
  pickLane('S');
  mp.handleRowTap({ currentTarget: { dataset: { role: 'A' } } });
  assert.equal(mp.data.canConfirm, true, '互换两个不同来源后仍应可确认');
  mp.handleConfirm();

  const swapped = storedModel(host, id);
  assert.equal(swapped.mapping.bindings.find((b) => b.role === 'S').partId, 'A', 'S 的来源应已换成 A 声部');
  assert.equal(swapped.revision, practiceFirst.model.revision, 'XML 未变，revision 不变');

  // 重新读取（真实 storage 路径）生成新练唱计划与总谱
  const practiceSecond = loadPage('subpackages/score/workbench/workbench');
  practiceSecond.onLoad({ mode: 'practice', songId: id, role: 'S' });
  assert.equal(practiceSecond.plan.firstPitch, 69, '换分配后女高应唱 A4=69');

  const dataSecond = scoredata.buildScoreData(id);
  assert.equal(dataSecond.roles.find((r) => r.role === 'S').notes[0].pitch, 69,
    '总谱女高必须跟随新映射');
  assert.equal(dataSecond.roles.find((r) => r.role === 'A').notes[0].pitch, 72,
    '总谱女低必须跟随新映射');

  // 此前已生成有效派生谱：无效/未确认映射必须被拒绝，旧缓存不得放行
  const { buildImportedPlan } = require(path.join(MP, 'utils', 'songplan.js'));
  const wrongRevision = { ...swapped, mapping: { ...swapped.mapping, revision: 'f'.repeat(64) } };
  assert.throws(() => buildImportedPlan(wrongRevision, 'S', 1), /声部映射无效/);
  assert.throws(() => buildImportedPlan({ ...swapped, mapping: null }, 'S', 1), /声部映射未确认/);
});

test('.dolcechoir 合唱工程导入：已确认映射直接进选曲练唱，全链同源', async () => {
  // 用 vendor 的 packChoirProject 造包（与网页端保存同一实现）
  const { sha256Text } = require(path.join(MP, 'utils', 'sha256.js'));
  const { loadScoreDoc } = require(path.join(MP, 'vendor', 'score.js'));
  const { packChoirProject, enumerateLanes } = require(path.join(MP, 'vendor', 'performance.js'));
  const doc = loadScoreDoc(XML);
  const lanes = enumerateLanes(doc);
  const bindings = ['S', 'A', 'T', 'B'].map((role, i) => ({ ...lanes[i], role, name: role, confirmed: true }));
  const bytes = packChoirProject({
    version: 1, sourceXml: XML,
    mapping: { version: 1, revision: sha256Text(XML), bindings },
    layout: { staffMm: 7, jianpuPt: 12, layerGapMm: 2, groupGapMm: 4 },
  });

  const host = createHost({ fileName: 'choir.dolcechoir', xml: bytes });
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();
  // unpack→digest→落库是异步链（Node 的 crypto.subtle 走线程池），轮询等 busy 落定
  for (let i = 0; i < 50 && imp.data.busy; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(imp.data.errorText, '', '工程解包不应报错：' + imp.data.errorText);
  const url = lastUrl(host.nav, 'switchTab', '/pages/select/select');
  assert.equal(url, '/pages/select/select', '已确认映射的工程应直接进选曲，不再走映射页');
  const selectedId = host.app.globalData.pendingSelectSongId;
  assert.match(selectedId, /^imp-/);

  // 选曲页：导入曲不显示「待确认」
  const select = loadPage('select');
  select.onLoad({});
  select.onShow();
  assert.equal(select.data.importedSongs.length, 1);
  assert.equal(select.data.importedSongs[0].pending, false, '工程自带映射，pending 应为 false');
  assert.equal(select.data.selectedSongId, selectedId);
  assert.equal(host.app.globalData.pendingSelectSongId, undefined);

  // 练唱页直接可用：计划音高与工程映射一致（satb 恒等映射，女高 C5=72）
  const id = select.data.importedSongs[0].id;
  assert.equal(select.data.selectedSongId, id, '打开合唱工程后默认选中工程里的谱');
  const practice = loadPage('subpackages/score/workbench/workbench');
  practice.onLoad({ mode: 'practice', songId: id, role: 'S' });
  assert.ok(practice.data.scoreRows.length > 0);
  assert.equal(practice.plan.firstPitch, 72);
  assert.equal(practice.model.source, 'dolcechoir');

  // 总谱路径同样直接可用
  const scoredata = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  const data = scoredata.buildScoreData(id);
  assert.equal(data.roles.length, 4);
  assert.equal(data.roles.find((r) => r.role === 'A').notes[0].pitch, 69);
});

test('.dolcechoir 未确认工程：解包成功但必须仍走声部映射页', async () => {
  const { sha256Text } = require(path.join(MP, 'utils', 'sha256.js'));
  const { loadScoreDoc } = require(path.join(MP, 'vendor', 'score.js'));
  const { packChoirProject, enumerateLanes } = require(path.join(MP, 'vendor', 'performance.js'));
  const doc = loadScoreDoc(XML);
  const lanes = enumerateLanes(doc);
  const bindings = ['S', 'A', 'T', 'B'].map((role, i) => ({ ...lanes[i], role, name: role, confirmed: false }));
  const bytes = packChoirProject({
    version: 1, sourceXml: XML,
    mapping: { version: 1, revision: sha256Text(XML), bindings },
    layout: { staffMm: 7, jianpuPt: 12, layerGapMm: 2, groupGapMm: 4 },
  });

  const host = createHost({ fileName: 'draft.dolcechoir', xml: bytes });
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();
  for (let i = 0; i < 50 && imp.data.busy; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(imp.data.errorText, '');
  assert.ok(lastUrl(host.nav, 'redirect', '/subpackages/omr/mapping/mapping'),
    '未确认工程必须去映射页确认，不得静默练错声部');
});

test('.dolcechoir 损坏文件：如实报错，不落库、不跳转', async () => {
  const host = createHost({ fileName: 'broken.dolcechoir', xml: new Uint8Array([1, 2, 3, 4]) });
  const imp = loadPage('import');
  imp.onLoad();
  imp.handleChoose();
  for (let i = 0; i < 50 && imp.data.busy; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(imp.data.errorText.length > 0, '解包失败必须给出可见错误');
  assert.equal(host.nav.length, 0, '失败不得跳转');
  assert.equal([...host.storage.keys()].filter((k) => k.indexOf('song:') === 0).length, 0, '失败不落库');
});

test('app.json 不声明无效 scope.record 权限，谱面优先使用 getWindowInfo', () => {
  const appJson = require(path.join(MP, 'app.json'));
  assert.equal(appJson.permission?.['scope.record'], undefined);
  const host = createHost();
  let deprecatedCalled = false;
  host.stub.getSystemInfoSync = () => { deprecatedCalled = true; return {}; };
  const score = loadPage('subpackages/score/workbench/workbench');
  score.onLoad({ songId: 'demo-satb-warmup' });
  assert.equal(deprecatedCalled, false);
  assert.ok(score.data.viewportWidth > 0);
});

test('app.js 在 wx.getAppBaseInfo 返回 undefined / null 时不崩溃并回退中文，en_US 时切换英文', () => {
  const appFile = path.join(MP, 'app.js');
  const prevWx = global.wx;
  const prevApp = global.App;
  try {
    for (const ret of [undefined, null]) {
      let captured = null;
      global.App = (cfg) => { captured = cfg; };
      global.wx = { getAppBaseInfo: () => ret };
      delete require.cache[require.resolve(appFile)];
      require(appFile);
      assert.ok(captured && captured.globalData && captured.globalData.branding);
      assert.equal(captured.globalData.branding.select.startPractice, branding.select.startPractice);
    }

    let enCaptured = null;
    global.App = (cfg) => { enCaptured = cfg; };
    global.wx = { getAppBaseInfo: () => ({ language: 'en_US' }) };
    delete require.cache[require.resolve(appFile)];
    require(appFile);
    assert.equal(enCaptured.globalData.branding.select.startPractice, branding.en.select.startPractice);
  } finally {
    delete require.cache[require.resolve(appFile)];
    global.wx = prevWx;
    global.App = prevApp;
  }
});

test('W2-FIX-2 联调：含 52 处多音待核对的云端草稿在映射页按默认高声部试唱 → 直进工作台看谱/练唱，选曲页也可直接复开且导出仍严禁', async () => {
  const host = createHost();
  const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong, getSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const polyXml = XML.replace(
    '<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><type>whole</type></note>',
    '<note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note><note><chord/><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><type>whole</type></note>',
  );
  const base = songFromMusicXml(polyXml, { source: 'omr', fallbackTitle: '大合唱草稿' });
  const reviewItems = Array.from({ length: 52 }, (_, i) => ({
    id: 'poly:S:0:' + i,
    kind: 'chord-polyphony',
    partId: 'S',
    measure: 0,
    message: '和弦分部待确认 #' + (i + 1),
    resolved: false,
  }));
  putSong({
    ...base,
    hasAmbiguity: true,
    meta: { ...base.meta, reviewStatus: 'draft', hasAmbiguity: true, lowConfidenceCount: 52, reviewItems },
  });

  const mapping = loadPage('subpackages/omr/mapping/mapping');
  mapping.onLoad({ id: base.id });
  assert.equal(mapping.data.canPracticeDraft, true);
  assert.equal(mapping.data.canConfirm, false);
  mapping.handlePracticeDraftAsIs();
  const nav = lastUrl(host.nav, 'redirect', '/subpackages/score/workbench/workbench');
  assert.ok(nav && queryOf(nav).get('draft') === '1');
  assert.equal(getSong(base.id).meta.reviewStatus, 'draft');

  const view = loadPage('subpackages/score/workbench/workbench');
  view.onLoad({ mode: 'view', songId: base.id, draft: '1' });
  assert.equal(view.data.isDraft, true);
  assert.equal(view.data.choirReady, true);
  assert.equal(await view.handleExportPdf(), null);

  const select = loadPage('select');
  select.onLoad();
  select.onShow();
  select.handleSongTap({ currentTarget: { dataset: { id: base.id } } });
  select.handleStart();
  const navPractice = lastUrl(host.nav, 'navigate', '/subpackages/score/workbench/workbench?mode=practice');
  assert.ok(navPractice && queryOf(navPractice).get('draft') === '1');

  const practice = loadPage('subpackages/score/workbench/workbench');
  practice.onLoad({ mode: 'practice', songId: base.id, role: 'S', draft: '1' });
  assert.equal(practice.data.phase, 'ready');
  assert.equal(practice.plan.notes[0].pitch, 72, '默认高声部试唱应取 C5 (MIDI 72)');
});
