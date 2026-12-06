'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');

function createMockWx(overrides = {}) {
  const storage = new Map();
  const modals = [];
  const toasts = [];
  const navCalls = [];
  const clipboard = [];

  const wxStub = {
    getStorageSync(key) {
      return storage.has(key) ? storage.get(key) : '';
    },
    setStorageSync(key, value) {
      storage.set(key, value);
    },
    removeStorageSync(key) {
      storage.delete(key);
    },
    setClipboardData(opts) {
      clipboard.push(opts);
      if (opts && typeof opts.success === 'function') {
        opts.success({ errMsg: 'setClipboardData:ok' });
      }
    },
    showModal(opts) {
      modals.push(opts);
      if (opts && typeof opts.success === 'function') {
        const confirm = overrides.modalConfirm !== undefined ? overrides.modalConfirm : true;
        opts.success({ confirm, cancel: !confirm, errMsg: 'showModal:ok' });
      }
    },
    showToast(opts) {
      toasts.push(opts);
    },
    navigateTo(opts) {
      navCalls.push(opts);
    },
    getAppBaseInfo() {
      return { language: overrides.language || 'zh_CN' };
    },
    ...overrides.wxExtra,
  };

  return { storage, modals, toasts, navCalls, clipboard, wxStub };
}

function loadPageModule(relPath, { wxStub, branding }) {
  const fullPath = path.join(MP, relPath);
  const prevWx = global.wx;
  const prevPage = global.Page;
  const prevGetApp = global.getApp;
  let captured = null;

  global.wx = wxStub;
  global.getApp = () => ({ globalData: { branding } });
  global.Page = (cfg) => { captured = cfg; };

  try {
    delete require.cache[require.resolve(fullPath)];
    require(fullPath);
    const page = Object.create(captured);
    page.data = JSON.parse(JSON.stringify(captured.data));
    page.setData = function setData(patch) { Object.assign(this.data, patch); };
    return {
      page,
      cleanup() {
        global.wx = prevWx;
        global.Page = prevPage;
        global.getApp = prevGetApp;
      },
    };
  } catch (err) {
    global.wx = prevWx;
    global.Page = prevPage;
    global.getApp = prevGetApp;
    throw err;
  }
}

test('2x2 SATB grid layout in select, share-landing, and errata WXSS/WXML', () => {
  const selectWxss = fs.readFileSync(path.join(MP, 'pages/select/select.wxss'), 'utf8');
  assert.match(selectWxss, /\.part-grid\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s);
  assert.match(selectWxss, /\.part-card\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s);

  const shareWxss = fs.readFileSync(path.join(MP, 'pages/share-landing/index.wxss'), 'utf8');
  const shareWxml = fs.readFileSync(path.join(MP, 'pages/share-landing/index.wxml'), 'utf8');
  assert.match(shareWxss, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/);
  assert.match(shareWxml, /data-role="\{\{item\.id\}\}"/);
  assert.match(shareWxml, /\{\{item\.label\}\}/);

  const errataWxss = fs.readFileSync(path.join(MP, 'subpackages/choir/errata/errata.wxss'), 'utf8');
  const errataWxml = fs.readFileSync(path.join(MP, 'subpackages/choir/errata/errata.wxml'), 'utf8');
  assert.match(errataWxss, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/);
  assert.match(errataWxml, /data-role="\{\{item\.id\}\}"/);
  assert.match(errataWxml, /\{\{item\.label\}\}/);
});

test('user-profile.js generates persistent RC-XXXXXX ID, trims nickname, validates defaultPart, and tolerates missing wx', () => {
  const profilePath = path.join(MP, 'utils/user-profile.js');
  const prevWx = global.wx;

  try {
    // Missing wx must not throw
    global.wx = undefined;
    delete require.cache[require.resolve(profilePath)];
    const userProfileNoWx = require(profilePath);
    const ephemeral = userProfileNoWx.getUserProfile();
    assert.match(ephemeral.userId, /^RC-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(ephemeral.nickname, '');
    assert.equal(ephemeral.defaultPart, '');
    const savedNoWx = userProfileNoWx.saveUserProfile({ nickname: '  小花  ', defaultPart: 'S' });
    assert.equal(savedNoWx.nickname, '小花');
    assert.equal(savedNoWx.defaultPart, 'S');

    assert.deepEqual(userProfileNoWx.PART_OPTIONS, [
      { id: 'S', label: '女高 S' },
      { id: 'A', label: '女低 A' },
      { id: 'T', label: '男高 T' },
      { id: 'B', label: '男低 B' },
    ]);
    assert.equal(userProfileNoWx.formatPartLabel('S'), '女高 S');
    assert.equal(userProfileNoWx.formatPartLabel('A'), '女低 A');
    assert.equal(userProfileNoWx.formatPartLabel('T'), '男高 T');
    assert.equal(userProfileNoWx.formatPartLabel('B'), '男低 B');
    assert.equal(userProfileNoWx.formatPartLabel('Z'), '');

    // With wx storage
    const { storage, wxStub } = createMockWx();
    global.wx = wxStub;
    delete require.cache[require.resolve(profilePath)];
    const userProfile = require(profilePath);

    const first = userProfile.getUserProfile();
    assert.match(first.userId, /^RC-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(storage.get('dolce_user_profile_v1').userId, first.userId);

    const second = userProfile.getUserProfile();
    assert.equal(second.userId, first.userId);

    // Trims & caps nickname to 16 chars, preserves userId
    const updated = userProfile.saveUserProfile({
      userId: 'RC-HACK00',
      nickname: '  一二三四五六七八九十甲乙丙丁戊己庚辛  ',
      defaultPart: 'A',
    });
    assert.equal(updated.userId, first.userId);
    assert.equal(updated.nickname, '一二三四五六七八九十甲乙丙丁戊己');
    assert.equal(updated.defaultPart, 'A');

    // Invalid defaultPart normalizes to '' and explicit clear works
    const invalidPart = userProfile.saveUserProfile({ defaultPart: 'X' });
    assert.equal(invalidPart.defaultPart, '');

    const setTenor = userProfile.saveUserProfile({ defaultPart: 'T' });
    assert.equal(setTenor.defaultPart, 'T');
    const cleared = userProfile.saveUserProfile({ defaultPart: '' });
    assert.equal(cleared.defaultPart, '');
    assert.equal(userProfile.getUserProfile().nickname, '一二三四五六七八九十甲乙丙丁戊己');
  } finally {
    global.wx = prevWx;
  }
});

test('pages/select preselects defaultPart from user-profile and updates onShow only when profile defaultPart changes', () => {
  const branding = require(path.join(MP, 'config/branding.js'));
  const { storage, wxStub } = createMockWx();
  const prevWx = global.wx;
  global.wx = wxStub;

  const profilePath = path.join(MP, 'utils/user-profile.js');
  delete require.cache[require.resolve(profilePath)];
  const userProfile = require(profilePath);
  userProfile.saveUserProfile({ defaultPart: 'B' });

  const loaded = loadPageModule('pages/select/select.js', { wxStub, branding });
  try {
    loaded.page.onLoad();
    assert.equal(loaded.page.data.selectedPartId, 'B');

    // Updating defaultPart in「我的」updates onShow selection
    userProfile.saveUserProfile({ defaultPart: 'T' });
    loaded.page.onShow();
    assert.equal(loaded.page.data.selectedPartId, 'T');

    // Manual tap on home page is kept across onShow while profile defaultPart is unchanged
    loaded.page.handlePartTap({ currentTarget: { dataset: { id: 'A' } } });
    assert.equal(loaded.page.data.selectedPartId, 'A');
    loaded.page.onShow();
    assert.equal(loaded.page.data.selectedPartId, 'A');

    // Changing「我的声部」in profile propagates to pages/select onShow even after an earlier manual tap
    userProfile.saveUserProfile({ defaultPart: 'S' });
    loaded.page.onShow();
    assert.equal(loaded.page.data.selectedPartId, 'S');

    // Free switching on home page continues to work after propagation
    loaded.page.handlePartTap({ currentTarget: { dataset: { id: 'B' } } });
    assert.equal(loaded.page.data.selectedPartId, 'B');
    assert.ok(storage.get('dolce_user_profile_v1'));
  } finally {
    loaded.cleanup();
    global.wx = prevWx;
  }
});

test('我的声部 defaultPart propagates to openScoreById, workbench (view & practice), and choir workspace while allowing free switching', async () => {
  const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
  const host = createWxHost();
  try {
    host.bootApp();
    const userProfile = require(path.join(MP, 'utils/user-profile.js'));
    userProfile.saveUserProfile({ defaultPart: 'T' });

    // 1) select openScoreById propagates defaultPart in &role=
    const selectPage = host.loadPage('pages/select/select', { autoLoad: true });
    selectPage.onShow();
    assert.equal(selectPage.data.selectedPartId, 'T');
    selectPage.openScoreById('demo-jasmine-flower');
    assert.equal(
      host.lastNav().url,
      '/subpackages/score/workbench/workbench?mode=view&songId=demo-jasmine-flower&role=T',
    );

    // 2) workbench view mode defaults to profile.defaultPart when options.role is omitted, and allows switching
    const wbView = host.loadPage('subpackages/score/workbench/workbench', {
      query: { mode: 'view', songId: 'demo-jasmine-flower' },
    });
    assert.equal(wbView.highlightRole, 'T');
    assert.equal(wbView.data.practiceParts[wbView.data.practicePartIndex].role, 'T');
    const altoIdx = wbView.data.practiceParts.findIndex((p) => p.role === 'A');
    wbView.handleRoleChange({ detail: { value: altoIdx } });
    assert.equal(wbView.highlightRole, 'A');
    wbView.unload();

    // Explicit options.role overrides defaultPart
    const wbExplicitView = host.loadPage('subpackages/score/workbench/workbench', {
      query: { mode: 'view', songId: 'demo-jasmine-flower', role: 'B' },
    });
    assert.equal(wbExplicitView.highlightRole, 'B');
    wbExplicitView.unload();

    // 3) workbench practice mode defaults to profile.defaultPart when options.part/role is omitted, and allows switching
    const wbPractice = host.loadPage('subpackages/score/workbench/workbench', { autoLoad: false });
    await wbPractice.onLoad({ mode: 'practice', songId: 'demo-satb-warmup' });
    assert.equal(wbPractice.role, 'T');
    assert.equal(wbPractice.highlightRole, 'T');
    const sopIdx = wbPractice.data.practiceParts.findIndex((p) => p.role === 'S');
    wbPractice.handleRoleChange({ detail: { value: sopIdx } });
    assert.equal(wbPractice.role, 'S');
    assert.equal(wbPractice.highlightRole, 'S');
    wbPractice.unload();

    // Explicit options.part overrides defaultPart
    const wbPracticePartOpt = host.loadPage('subpackages/score/workbench/workbench', { autoLoad: false });
    await wbPracticePartOpt.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', part: 'A' });
    assert.equal(wbPracticePartOpt.role, 'A');
    wbPracticePartOpt.unload();

    // 4) choir workspace handleOpenChoirScore prefers profile.defaultPart over choir.partRole
    const { getDemoSong } = require(path.join(MP, 'data/songs.js'));
    const cloudLibrary = require(path.join(MP, 'utils/cloud-library.js'));
    const origGetChoirScore = cloudLibrary.getChoirScore;
    cloudLibrary.getChoirScore = async () => ({ ...getDemoSong(), id: 'imp-choir-mock' });
    try {
      const ws = host.loadPage('subpackages/choir/workspace/workspace', { autoLoad: false });
      ws.setData({
        activeChoir: { choirId: 'c1', name: '测试团', role: 'member', partRole: 'A' },
        busy: false,
      });
      await ws.handleOpenChoirScore({ currentTarget: { dataset: { scoreId: 's1' } } });
      assert.equal(
        host.lastNav().url,
        '/subpackages/score/workbench/workbench?mode=view&songId=imp-choir-mock&role=T',
      );

      // Falls back to choir.partRole when profile.defaultPart is empty
      userProfile.saveUserProfile({ defaultPart: '' });
      await ws.handleOpenChoirScore({ currentTarget: { dataset: { scoreId: 's1' } } });
      assert.equal(
        host.lastNav().url,
        '/subpackages/score/workbench/workbench?mode=view&songId=imp-choir-mock&role=A',
      );
    } finally {
      cloudLibrary.getChoirScore = origGetChoirScore;
    }
  } finally {
    host.cleanup();
  }
});

test('pages/about loads without avatar, manages profile & choirs silently, toggles legal modal, and preserves Wave 4 hooks', async () => {
  const branding = require(path.join(MP, 'config/branding.js'));
  const { storage, modals, toasts, navCalls, clipboard, wxStub } = createMockWx();
  storage.set('dolce_latency_cal_v1', { version: 1, seconds: 0.036, ms: 36, calibrated: true });
  storage.set('dolce_practice_history_v1', [{ id: 's1' }, { id: 's2' }, { id: 's3' }]);

  const loaded = loadPageModule('pages/about/about.js', { wxStub, branding });
  try {
    const { page } = loaded;
    page.onLoad({
      cloudApi: async () => ({ result: { ok: true, banner: '周日晚 19:00 合排' } }),
      choirListApi: async () => ([
        { choirId: 'choir-1', name: '红星合唱团', role: 'leader', partRole: 'S' },
        { choirId: 'choir-2', name: '晨曦室内团', role: 'section_leader', partRole: 'A' },
        { choirId: 'choir-3', name: '校园青年团', role: 'member', partRole: 'T' },
      ]),
    });
    await new Promise((r) => setTimeout(r, 20));

    // Wave 4 hooks preserved
    assert.equal(page.data.emergencyBanner, '周日晚 19:00 合排');
    assert.equal(page.data.calibrated, true);
    assert.equal(page.data.calibrationStatusText, '已校准 36 ms');
    assert.equal(page.data.validSessionCount, 3);

    page.handleShowChangelog();
    page.handleShowOnboarding();
    assert.equal(modals.length, 2);

    page.handleOpenCalibration();
    assert.equal(navCalls[0].url, '/subpackages/practice/calibration/calibration');

    // User ID & copy
    assert.match(page.data.userId, /^RC-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    page.handleCopyUserId();
    assert.equal(clipboard.length, 1);
    assert.equal(clipboard[0].data, page.data.userId);
    assert.equal(toasts[toasts.length - 1].title, branding.about.copiedIdToast);

    // Nickname input & save
    page.handleNicknameInput({ detail: { value: '  男高小明  ' } });
    const savedProfile = page.handleSaveProfile();
    assert.equal(savedProfile.nickname, '男高小明');
    assert.equal(page.data.nickname, '男高小明');
    assert.equal(toasts[toasts.length - 1].title, branding.about.profileSavedToast);

    // Default part selects and stays fixed (radio-style, single active part)
    page.handleDefaultPartTap({ currentTarget: { dataset: { id: 'T' } } });
    assert.equal(page.data.defaultPart, 'T');
    assert.equal(storage.get('dolce_user_profile_v1').defaultPart, 'T');
    page.handleDefaultPartTap({ currentTarget: { dataset: { id: 'T' } } });
    assert.equal(page.data.defaultPart, 'T');
    page.handleDefaultPartTap({ currentTarget: { dataset: { id: 'S' } } });
    assert.equal(page.data.defaultPart, 'S');
    assert.equal(storage.get('dolce_user_profile_v1').defaultPart, 'S');

    // Joined choirs rendered with role badge & partRoleLabel and navigate to workspace
    assert.equal(page.data.myChoirs.length, 3);
    assert.equal(page.data.myChoirs[0].roleLabel, '团长');
    assert.equal(page.data.myChoirs[0].partRoleLabel, '女高 S');
    assert.equal(page.data.myChoirs[1].roleLabel, '声部长');
    assert.equal(page.data.myChoirs[1].partRoleLabel, '女低 A');
    assert.equal(page.data.myChoirs[2].roleLabel, '团员');
    assert.equal(page.data.myChoirs[2].partRoleLabel, '男高 T');

    page.handleOpenChoirItem({ currentTarget: { dataset: { choirId: 'choir-2' } } });
    assert.equal(navCalls[1].url, '/subpackages/choir/workspace/workspace?choirId=choir-2');

    page.handleOpenChoirWorkspace();
    assert.equal(navCalls[2].url, '/subpackages/choir/workspace/workspace');

    // Offline choir list error must be caught silently without toast or modal
    const toastCountBefore = toasts.length;
    const modalCountBefore = modals.length;
    const offlineResult = await page.loadMyChoirs({
      choirListApi: async () => { throw new Error('network offline'); },
    });
    assert.deepEqual(offlineResult, []);
    assert.equal(toasts.length, toastCountBefore);
    assert.equal(modals.length, modalCountBefore);

    // Legal modal opens and closes cleanly
    assert.equal(page.data.legalModalOpen, false);
    page.handleOpenLegalModal();
    assert.equal(page.data.legalModalOpen, true);
    page.handleCloseLegalModal();
    assert.equal(page.data.legalModalOpen, false);

    // Verify WXML structure: no avatar, no userId/nickname clutter, has defaultPart, choir & create entry, and legalModalOpen
    const aboutWxml = fs.readFileSync(path.join(MP, 'pages/about/about.wxml'), 'utf8');
    const aboutJs = fs.readFileSync(path.join(MP, 'pages/about/about.js'), 'utf8');
    assert.doesNotMatch(aboutWxml + aboutJs, /avatar|chooseAvatar|userInfo/i);
    assert.doesNotMatch(aboutWxml, /user-id-pill|profile-input/);
    assert.match(aboutWxml, /handleDefaultPartTap/);
    assert.match(aboutWxml, /handleOpenChoirWorkspace/);
    assert.match(aboutWxml, /handleCreateChoirEntry/);
    assert.match(aboutWxml, /legalModalOpen/);
    assert.match(aboutWxml, /handleOpenLegalModal/);
    assert.match(aboutWxml, /handleCloseLegalModal/);
    assert.doesNotMatch(aboutWxml, /privacy-card/);
    const modalStart = aboutWxml.indexOf('legal-modal-mask');
    assert.ok(modalStart > 0);
    assert.ok(aboutWxml.indexOf('branding.about.upstream') > modalStart);
    assert.ok(aboutWxml.indexOf('branding.about.licenses') > modalStart);
    assert.ok(aboutWxml.indexOf('branding.about.privacy') > modalStart);
  } finally {
    loaded.cleanup();
  }
});
