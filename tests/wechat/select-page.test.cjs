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
