/**
 * 选曲页「看四声部混排谱面」入口：内置曲直接开总谱，
 * 未确认声部的导入曲先送回声部映射页（总谱需要四声部齐备）。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const MP = path.join(__dirname, '..', '..', 'miniprogram');
const PAGE = path.join(MP, 'pages', 'select', 'select.js');
const branding = require(path.join(MP, 'config', 'branding.js'));

function loadSelectPage(wxStub, storage) {
  let captured = null;
  const store = storage || {};
  global.wx = new Proxy({
    getStorageSync: (key) => store[key] || null,
    ...wxStub,
  }, { get(target, prop) { return prop in target ? target[prop] : undefined; } });
  global.getApp = () => ({ globalData: { branding } });
  global.Page = (config) => { captured = config; };
  delete require.cache[require.resolve(PAGE)];
  require(PAGE);
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };
  return page;
}

test('内置曲：打开混排总谱并带上曲目 id', () => {
  const urls = [];
  const page = loadSelectPage({ navigateTo: ({ url }) => urls.push(url) });
  page.onLoad();
  page.onShow();
  assert.equal(page.data.selectedSongId, 'demo-jasmine-flower');
  page.handleScore();
  assert.equal(urls.length, 1);
  assert.equal(urls[0], '/subpackages/score/workbench/workbench?mode=view&songId=demo-jasmine-flower');
});

test('导入曲未确认声部：先去映射页，不打开不完整的总谱', () => {
  const model = {
    id: 'imp-abc123',
    title: '待确认的曲子',
    mapping: null,
    meta: { measureCount: 4, bpmDefault: 90, bpmAssumed: false },
  };
  const urls = [];
  const page = loadSelectPage({ navigateTo: ({ url }) => urls.push(url) }, {
    'songs:index': [model.id],
    ['song:' + model.id]: { fileBacked: false, model },
  });
  page.onLoad();
  page.onShow();
  assert.equal(page.data.importedSongs.length, 1);
  assert.equal(page.data.importedSongs[0].pending, true);
  page.handleSongTap({ currentTarget: { dataset: { id: model.id } } });
  page.handleScore();
  assert.equal(urls.length, 1);
  assert.equal(urls[0], '/subpackages/omr/mapping/mapping?id=' + model.id);
});

test('导入曲已确认声部：可直接打开混排总谱', () => {
  const model = {
    id: 'imp-def456',
    title: '已确认的曲子',
    mapping: { version: 1, revision: 'r', bindings: [] },
    meta: { measureCount: 2, bpmDefault: 80, bpmAssumed: true },
  };
  const urls = [];
  const page = loadSelectPage({ navigateTo: ({ url }) => urls.push(url) }, {
    'songs:index': [model.id],
    ['song:' + model.id]: { fileBacked: false, model },
  });
  page.onLoad();
  page.onShow();
  assert.equal(page.data.importedSongs[0].pending, false);
  page.handleSongTap({ currentTarget: { dataset: { id: model.id } } });
  page.handleScore();
  assert.equal(urls[0], '/subpackages/score/workbench/workbench?mode=view&songId=' + model.id);
});

test('W2-FIX-2: 已带四声部绑定的 OMR 草稿（即使未确认且有歧义）可直接打开总谱与进入练唱', () => {
  const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
    role, partId: role, staff: 1, voice: 1, name: role, confirmed: false,
  }));
  const scanDraft = {
    id: 'imp-scan01',
    title: '云端扫描合唱谱',
    source: 'omr',
    revision: 'rev1',
    hasAmbiguity: true,
    xml: '<score-partwise><part id="S"><measure number="1"><note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note></measure></part></score-partwise>',
    mapping: { version: 1, revision: 'rev1', bindings },
    meta: { measureCount: 8, bpmDefault: 90, bpmAssumed: false, hasAmbiguity: true, reviewStatus: 'draft' },
  };
  const omrUnconfirmedDraft = {
    ...scanDraft,
    id: 'imp-scan02',
    meta: { measureCount: 8, bpmDefault: 90, bpmAssumed: false, hasAmbiguity: true },
  };
  const brokenAmbiguous = {
    id: 'imp-broken01',
    title: '缺映射谱',
    source: 'omr',
    hasAmbiguity: true,
    mapping: null,
    meta: { measureCount: 4, bpmDefault: 90, bpmAssumed: false, hasAmbiguity: true },
  };
  const urls = [];
  const page = loadSelectPage({ navigateTo: ({ url }) => urls.push(url) }, {
    'songs:index': [scanDraft.id, omrUnconfirmedDraft.id, brokenAmbiguous.id],
    ['song:' + scanDraft.id]: { fileBacked: false, model: scanDraft },
    ['song:' + omrUnconfirmedDraft.id]: { fileBacked: false, model: omrUnconfirmedDraft },
    ['song:' + brokenAmbiguous.id]: { fileBacked: false, model: brokenAmbiguous },
  });
  page.onLoad();
  page.onShow();

  page.handleSongTap({ currentTarget: { dataset: { id: scanDraft.id } } });
  page.handleScore();
  page.handleStart();
  assert.equal(urls[0], '/subpackages/score/workbench/workbench?mode=view&songId=imp-scan01&draft=1');
  assert.equal(urls[1], '/subpackages/score/workbench/workbench?mode=practice&songId=imp-scan01&role=S&draft=1');

  page.handleSongTap({ currentTarget: { dataset: { id: omrUnconfirmedDraft.id } } });
  page.handleScore();
  page.handleStart();
  assert.equal(urls[2], '/subpackages/score/workbench/workbench?mode=view&songId=imp-scan02&draft=1');
  assert.equal(urls[3], '/subpackages/score/workbench/workbench?mode=practice&songId=imp-scan02&role=S&draft=1');

  page.handleSongTap({ currentTarget: { dataset: { id: brokenAmbiguous.id } } });
  page.handleScore();
  page.handleStart();
  assert.equal(urls.length, 4, '缺映射且有歧义的谱面仍应被拦截');
  assert.equal(page.data.notice, branding.select.ambiguityBlocked);
});
