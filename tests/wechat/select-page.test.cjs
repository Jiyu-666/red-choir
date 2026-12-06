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

test('W3-M2A: 本地曲库搜索、分组、重命名、置顶、删除与合唱团工作区入口', () => {
  const { getDemoSong } = require(path.join(MP, 'data', 'songs.js'));
  const { putSong, getSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
  const host = createWxHost();
  try {
    host.bootApp();
    const demo = getDemoSong();
    const mine = {
      ...demo,
      id: 'imp-mine-1',
      title: '我的练唱曲',
      rights: {
        licenseSource: 'user_imported',
        visibility: 'private_local',
        allowForwardAndBackup: true,
        allowVectorPdfExport: true,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    const choir = {
      ...demo,
      id: 'imp-choir-1',
      title: '红星合唱团排练谱',
      rights: {
        licenseSource: 'choir_authorized',
        visibility: 'choir_only',
        allowForwardAndBackup: false,
        allowVectorPdfExport: false,
        choirId: 'choir-1',
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    putSong(mine);
    putSong(choir);

    const page = host.loadPage('select', { autoLoad: true });
    page.show();
    assert.equal(page.data.choirEnabled, true);
    assert.equal(page.data.filteredSongs.length, 1);
    assert.equal(page.data.filteredChoirSongs.length, 1);
    assert.equal(page.data.filteredMySongs.length, 1);

    // Search filters across sections
    page.handleSearchInput({ detail: { value: '红星' } });
    assert.equal(page.data.filteredSongs.length, 0);
    assert.equal(page.data.filteredChoirSongs.length, 1);
    assert.equal(page.data.filteredMySongs.length, 0);
    page.handleClearSearch();
    assert.equal(page.data.filteredMySongs.length, 1);

    // Pin sorts choir song first inside importedSongs
    page.handlePinSong({ currentTarget: { dataset: { id: choir.id } } });
    assert.equal(page.data.importedSongs[0].id, choir.id);
    assert.equal(page.data.importedSongs[0].isPinned, true);
    page.handlePinSong({ currentTarget: { dataset: { id: mine.id } } });
    assert.equal(getSong(mine.id).pinnedAt > 0, true);

    // Rename preserves XML/revision/mapping/rights
    page.handleRenameSong({ currentTarget: { dataset: { id: mine.id, title: '改名后的练唱曲' } } });
    assert.equal(getSong(mine.id).title, '改名后的练唱曲');
    assert.equal(getSong(mine.id).revision, mine.revision);

    // Choir entry navigates to 4th subpackage workspace
    page.handleOpenChoirWorkspace();
    assert.deepEqual(host.lastNav(), { type: 'navigate', url: '/subpackages/choir/workspace/workspace' });

    // Delete removes local score cleanly
    host.setModalConfirm(true);
    page.handleSongTap({ currentTarget: { dataset: { id: mine.id } } });
    page.handleDeleteLocalSong({ currentTarget: { dataset: { id: mine.id } } });
    assert.equal(getSong(mine.id), null);
    assert.equal(page.data.selectedSongId, 'demo-jasmine-flower');
  } finally {
    host.cleanup();
  }
});

test('W3-M2A: 分享按钮遵守 Contract A Exit 1a，仅已确认且授权可转发的个人曲目可生成分享', async () => {
  const { getDemoSong } = require(path.join(MP, 'data', 'songs.js'));
  const { putSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
  const { createLibraryHost } = require('../cloud/score-library.node16.test.cjs');
  const host = createWxHost();
  try {
    const server = createLibraryHost();
    let calls = 0;
    host.stub.cloud = {
      init() {},
      async callFunction({ data }) {
        calls++;
        return { result: await server.handler(data) };
      },
    };
    host.bootApp();
    const demo = getDemoSong();
    const blocked = {
      ...demo,
      id: 'imp-rehearsal-blocked',
      title: '私有排练曲',
      rights: {
        licenseSource: 'private_rehearsal',
        visibility: 'private_local',
        allowForwardAndBackup: false,
        allowVectorPdfExport: false,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    const shareable = {
      ...demo,
      id: 'imp-shareable-ok',
      title: '可分享原创 CC0',
      rights: {
        licenseSource: 'original_cc0',
        visibility: 'private_local',
        allowForwardAndBackup: true,
        allowVectorPdfExport: true,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    putSong(blocked);
    putSong(shareable);
    const page = host.loadPage('select', { autoLoad: true });
    page.show();

    assert.equal(await page.handleShareSong({ currentTarget: { dataset: { id: blocked.id } } }), null);
    assert.equal(calls, 0);
    assert.equal(page.data.notice, page.data.branding.select.shareBlockedNotice);

    const created = await page.handleShareSong({ currentTarget: { dataset: { id: shareable.id } } });
    assert.ok(created && created.shareToken);
    assert.equal(page.data.activeShare.shareToken, created.shareToken);
    const sharePayload = page.onShareAppMessage();
    assert.match(sharePayload.path, /^\/pages\/share-landing\/index\?shareToken=/);
  } finally {
    host.cleanup();
  }
});
