/**
 * 声部映射页（subpackages/omr/mapping/mapping.js）增强行为测试：
 * - >6 条轨道（13 轨）打开页内滚动选择器而非截断或报错；
 * - 同拍多音和弦阻塞确认，支持逐音 NoteChoice 选择或拆分为声部 2（并使旧 OMR revision 失效）；
 * - unassigned / stale OMR 均严格阻塞确认。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const branding = require(path.join(MP, 'config', 'branding.js'));
const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));
const { putSong } = require(path.join(MP, 'utils', 'songstore.js'));
const omrstore = require(path.join(MP, 'utils', 'omrstore.js'));
const { sha256Text } = require(path.join(MP, 'utils', 'sha256.js'));

function createHost() {
  const storage = new Map();
  const files = new Map();
  const nav = [];
  const stub = {
    env: { USER_DATA_PATH: '/fake/user' },
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    getFileSystemManager: () => ({
      readFileSync: (p) => files.get(p),
      writeFileSync: (p, d) => files.set(p, d),
      mkdirSync: () => {},
      unlinkSync: (p) => files.delete(p),
    }),
    redirectTo: ({ url }) => nav.push({ type: 'redirect', url }),
    switchTab: ({ url }) => nav.push({ type: 'switchTab', url }),
    navigateTo: ({ url }) => nav.push({ type: 'navigate', url }),
    setNavigationBarTitle: () => {},
  };
  global.wx = new Proxy(stub, { get: (t, p) => (p in t ? t[p] : undefined) });
  global.getApp = () => ({ globalData: { branding } });
  return { storage, files, nav, stub };
}

function loadMappingPage() {
  let captured = null;
  global.Page = (cfg) => { captured = cfg; };
  const file = path.join(MP, 'subpackages', 'omr', 'mapping', 'mapping.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };
  return page;
}

test('unison consent uses a switch and refreshes confirmation for both boolean values', () => {
  const wxml = readFileSync(path.join(MP, 'subpackages', 'omr', 'mapping', 'mapping.wxml'), 'utf8');
  assert.match(wxml, /<switch\b[^>]*checked="{{unisonAllowed}}"[^>]*bindchange="handleUnisonChange"/);
  assert.doesNotMatch(wxml, /<checkbox\b[^>]*bindchange=/);

  createHost();
  const page = loadMappingPage();
  const states = [];
  page.refreshState = () => states.push(page.data.unisonAllowed);
  page.handleUnisonChange({ detail: { value: true } });
  page.handleUnisonChange({ detail: { value: false } });
  assert.deepEqual(states, [true, false]);
});

const NOTE = (step, octave, voice, staff) =>
  `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>4</duration><voice>${voice}</voice>${staff ? `<staff>${staff}</staff>` : ''}<type>whole</type></note>`;
const BACKUP = '<backup><duration>4</duration></backup>';
const ATTRS = '<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>';

function divisi13LaneXml() {
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="P1"><part-name>P1</part-name></score-part>
  <score-part id="P2"><part-name>P2</part-name></score-part>
  <score-part id="P3"><part-name>P3</part-name></score-part>
  <score-part id="P4"><part-name>P4</part-name></score-part>
  <score-part id="P5"><part-name>P5</part-name></score-part>
</part-list>
<part id="P1"><measure number="1">${ATTRS}
  <note id="omr1"><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type><lyric number="1"><text>啦</text></lyric></note>
  <note><chord/><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
  ${BACKUP}${NOTE('A', 4, 2)}
</measure></part>
<part id="P2"><measure number="1">${ATTRS}${NOTE('A', 4, 1)}${BACKUP}${NOTE('F', 4, 2)}</measure></part>
<part id="P3"><measure number="1">${ATTRS}${NOTE('E', 4, 1)}${BACKUP}${NOTE('C', 4, 2)}</measure></part>
<part id="P4"><measure number="1">${ATTRS}${NOTE('C', 3, 1)}${BACKUP}${NOTE('G', 2, 2)}</measure></part>
<part id="P5"><measure number="1">
  <attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>
  ${NOTE('C', 4, 1, 1)}${BACKUP}${NOTE('E', 4, 2, 1)}${BACKUP}${NOTE('G', 4, 3, 1)}${BACKUP}${NOTE('C', 3, 5, 2)}${BACKUP}${NOTE('G', 2, 6, 2)}
</measure></part>
</score-partwise>`;
}

test('13 轨声部打开页内选择器（非 6 项上限），且未处理多音分部前禁止确认', async () => {
  const host = createHost();
  const xml = divisi13LaneXml();
  const model = songFromMusicXml(xml, { source: 'omr', fallbackTitle: '分部测试' });
  putSong(model);
  omrstore.putOmr({
    songId: model.id,
    revision: model.revision,
    mode: 'raster',
    confirmed: true,
    hasAmbiguity: false,
  });

  const mp = loadMappingPage();
  mp.onLoad({ id: model.id });

  assert.equal(mp.lanes.length, 13);
  assert.ok(mp.data.excludedInfo.includes('P5'));
  assert.equal(mp.data.polyphonyItems.length, 1);
  assert.equal(mp.data.canConfirm, false, '未解决多音和弦前禁止确认');

  mp.handleConfirm();
  assert.equal(host.nav.length, 0);

  // 打开页内选择器，展示全部 13 条轨道并标出钢琴轨道
  mp.handleRowTap({ currentTarget: { dataset: { role: 'S' } } });
  assert.equal(mp.data.pickerVisible, true);
  assert.equal(mp.data.pickerOptions.length, 13);
  assert.equal(mp.data.pickerOptions.filter((o) => o.isPiano).length, 5);
  mp.handleClosePicker();
  assert.equal(mp.data.pickerVisible, false);

  // 路径 A：选 NoteChoice 后，单角色仍剩同轨未分配音符（unassigned），继续阻塞！
  mp.handleSelectChordNote({ currentTarget: { dataset: { role: 'S', measure: 0, entry: 0, noteIndex: 0 } } });
  assert.equal(mp.data.polyphonyItems.length, 0);
  assert.equal(mp.data.unassignedItems.length, 1, '单人声分部剩余音未分配必须报 unassigned');
  assert.equal(mp.data.canConfirm, false, 'unassigned 必须阻断确认');

  // 路径 B：在映射页把分部音拆至声部 2（voice=2），生成新 revision 并使旧 OMR 失效，然后确认通过
  await mp.handleSplitDivisiVoice({ currentTarget: { dataset: { partId: 'P1', measure: 0, entry: 0, keepNoteIndex: 0 } } });
  assert.notEqual(mp.model.revision, model.revision, '拆分声部后 XML 变更必须生成新 revision');
  const oldCheck = omrstore.getOmr(model.id, model.revision);
  assert.equal(oldCheck.valid, false, '旧 revision 的 OMR 必须失效');
  assert.equal(mp.data.canConfirm, true, '拆分为单音后映射可确认');

  mp.handleConfirm();
  assert.equal(host.nav.length, 1);
  assert.deepEqual(host.nav[0], { type: 'switchTab', url: '/pages/select/select' });
});

test('未确认或 revision 过期的五线谱 OMR 记录禁止在映射页确认', () => {
  const host = createHost();
  const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="S"><part-name>S</part-name></score-part>
  <score-part id="A"><part-name>A</part-name></score-part>
  <score-part id="T"><part-name>T</part-name></score-part>
  <score-part id="B"><part-name>B</part-name></score-part>
</part-list>
<part id="S"><measure number="1">${ATTRS}<note id="omr1"><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure></part>
<part id="A"><measure number="1">${ATTRS}${NOTE('A', 4, 1)}</measure></part>
<part id="T"><measure number="1">${ATTRS}${NOTE('E', 4, 1)}</measure></part>
<part id="B"><measure number="1">${ATTRS}${NOTE('C', 3, 1)}</measure></part>
</score-partwise>`;

  const model = songFromMusicXml(xml, { source: 'omr', fallbackTitle: '未确认' });
  putSong(model);
  // 写入一个带旧 revision 的过期 OMR 记录
  omrstore.putOmr({
    songId: model.id,
    revision: sha256Text(xml + 'old'),
    mode: 'raster',
    confirmed: true,
    hasAmbiguity: false,
  });

  const mp = loadMappingPage();
  mp.onLoad({ id: model.id });
  assert.equal(mp.data.omrBlocked, true);
  assert.equal(mp.data.canConfirm, false);
  mp.handleConfirm();
  assert.equal(host.nav.length, 0);
});

test('source === omr 且无 id="omrK" 属性时，缺 omrstore 记录在 onLoad 与 handleConfirm 均严格阻断', () => {
  const host = createHost();
  const xmlNoOmrAttr = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="S"><part-name>S</part-name></score-part>
  <score-part id="A"><part-name>A</part-name></score-part>
  <score-part id="T"><part-name>T</part-name></score-part>
  <score-part id="B"><part-name>B</part-name></score-part>
</part-list>
<part id="S"><measure number="1">${ATTRS}${NOTE('C', 5, 1)}</measure></part>
<part id="A"><measure number="1">${ATTRS}${NOTE('A', 4, 1)}</measure></part>
<part id="T"><measure number="1">${ATTRS}${NOTE('E', 4, 1)}</measure></part>
<part id="B"><measure number="1">${ATTRS}${NOTE('C', 3, 1)}</measure></part>
</score-partwise>`;

  const model = songFromMusicXml(xmlNoOmrAttr, { source: 'omr', fallbackTitle: '缺失溯源' });
  putSong(model);
  // 故意不调用 omrstore.putOmr()

  const mp = loadMappingPage();
  mp.onLoad({ id: model.id });
  assert.equal(mp.data.omrBlocked, true, '缺失 OMR 旁路记录时 onLoad 必须阻断');
  assert.equal(mp.data.canConfirm, false);

  // 即使人为绕过 canConfirm/omrBlocked，handleConfirm 仍需二次拦截
  mp.setData({ omrBlocked: false, canConfirm: true });
  mp.handleConfirm();
  assert.equal(mp.data.omrBlocked, true, 'handleConfirm 必须对 missing 状态二次阻断');
  assert.equal(mp.data.canConfirm, false);
  assert.equal(host.nav.length, 0);
});

test('W2-M3: 一键确认建议声部配置（canQuickConfirm / handleQuickConfirm）在无分部与歧义时一步确认，有分部或歧义时严格阻断', () => {
  const host = createHost();
  const cleanXml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="S"><part-name>S</part-name></score-part>
  <score-part id="A"><part-name>A</part-name></score-part>
  <score-part id="T"><part-name>T</part-name></score-part>
  <score-part id="B"><part-name>B</part-name></score-part>
</part-list>
<part id="S"><measure number="1">${ATTRS}${NOTE('C', 5, 1)}</measure></part>
<part id="A"><measure number="1">${ATTRS}${NOTE('A', 4, 1)}</measure></part>
<part id="T"><measure number="1">${ATTRS}${NOTE('E', 4, 1)}</measure></part>
<part id="B"><measure number="1">${ATTRS}${NOTE('C', 3, 1)}</measure></part>
</score-partwise>`;
  const cleanModel = songFromMusicXml(cleanXml, { source: 'musicxml', fallbackTitle: '清晰四声部' });
  putSong(cleanModel);

  const mp1 = loadMappingPage();
  mp1.onLoad({ id: cleanModel.id });
  assert.equal(mp1.data.canQuickConfirm, true);
  mp1.handleQuickConfirm();
  assert.equal(host.nav.length, 1);
  assert.deepEqual(host.nav[0], { type: 'switchTab', url: '/pages/select/select' });

  // Divisi / polyphony blocks quick confirm
  const host2 = createHost();
  const polyModel = songFromMusicXml(divisi13LaneXml(), { source: 'musicxml', fallbackTitle: '分部阻塞' });
  putSong(polyModel);
  const mp2 = loadMappingPage();
  mp2.onLoad({ id: polyModel.id });
  assert.equal(mp2.data.canQuickConfirm, false);
  mp2.handleQuickConfirm();
  assert.equal(host2.nav.length, 0);
});

test('W2-FIX-2: cloudDraft && omrBlocked with 4-part rows offers handlePracticeDraftAsIs (top-voice draft) while keeping handleConfirm strictly gated', () => {
  const { getSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const { assertConfirmedScoreModel } = require(path.join(MP, 'utils', 'songmodel.js'));
  const host = createHost();
  const wxml = readFileSync(path.join(MP, 'subpackages', 'omr', 'mapping', 'mapping.wxml'), 'utf8');
  assert.match(wxml, /wx:if="\{\{canPracticeDraft\}\}"/);
  assert.match(wxml, /bindtap="handlePracticeDraftAsIs"/);
  assert.match(wxml, /wx:if="\{\{showCloudReviewList\}\}"/);

  const choirPolyXml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="S"><part-name>S</part-name></score-part>
  <score-part id="A"><part-name>A</part-name></score-part>
  <score-part id="T"><part-name>T</part-name></score-part>
  <score-part id="B"><part-name>B</part-name></score-part>
</part-list>
<part id="S"><measure number="1">${ATTRS}
  <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
  <note><chord/><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
</measure></part>
<part id="A"><measure number="1">${ATTRS}${NOTE('A', 4, 1)}</measure></part>
<part id="T"><measure number="1">${ATTRS}${NOTE('E', 4, 1)}</measure></part>
<part id="B"><measure number="1">${ATTRS}${NOTE('C', 3, 1)}</measure></part>
</score-partwise>`;

  const base = songFromMusicXml(choirPolyXml, { source: 'omr', fallbackTitle: '多音合唱草稿' });
  const reviewItems = Array.from({ length: 52 }, (_, i) => ({
    id: 'poly:S:0:' + i,
    kind: 'chord-polyphony',
    partId: 'S',
    measure: 0,
    message: '待核对和弦 #' + (i + 1),
    resolved: false,
  }));
  const draftModel = {
    ...base,
    hasAmbiguity: true,
    meta: {
      ...base.meta,
      reviewStatus: 'draft',
      lowConfidenceCount: 52,
      reviewItems,
    },
  };
  putSong(draftModel);

  const mp = loadMappingPage();
  mp.onLoad({ id: draftModel.id });
  assert.equal(mp.data.cloudDraft, true);
  assert.equal(mp.data.omrBlocked, true);
  assert.equal(mp.data.canConfirm, false);
  assert.equal(mp.data.canPracticeDraft, true);
  assert.equal(mp.data.showCloudReviewList, false);

  mp.handleConfirm();
  assert.equal(host.nav.length, 0, 'handleConfirm must stay blocked while omrBlocked is true');

  mp.handlePracticeDraftAsIs();
  assert.equal(host.nav.length, 1);
  assert.equal(
    host.nav[0].url,
    '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(draftModel.id) + '&draft=1',
  );

  const saved = getSong(draftModel.id);
  assert.equal(saved.meta.reviewStatus, 'draft', 'draft trial must never fake reviewStatus confirmed');
  assert.equal(saved.mapping.bindings.length, 4);
  assert.ok(saved.mapping.bindings.every((b) => b.confirmed === false), 'draft bindings must stay confirmed: false');
  const sBinding = saved.mapping.bindings.find((b) => b.role === 'S');
  assert.equal(sBinding.notes[0].noteIndex, 1, 'must pick top-voice E5 (index 1) over C4 (index 0)');
  assert.throws(() => assertConfirmedScoreModel(saved), (err) => err && (err.code === 'SCORE_AMBIGUITY_REQUIRED' || err.code === 'SCORE_MAPPING_REQUIRED'));
});
