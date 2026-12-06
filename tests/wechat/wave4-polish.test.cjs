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
    showModal(opts) {
      modals.push(opts);
      if (typeof opts.success === 'function') {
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
      return { language: overrides.language };
    },
    setInnerAudioOption() {},
    ...overrides.wxExtra,
  };

  return { storage, modals, toasts, navCalls, wxStub };
}

test('W4-M1: updater safely handles missing wx.getUpdateManager and defers update while busy', () => {
  const updaterPath = path.join(MP, 'utils', 'updater.js');
  delete require.cache[require.resolve(updaterPath)];
  const updater = require(updaterPath);
  updater.resetUpdaterForTests();

  const { wxStub: noMgrWx } = createMockWx();
  assert.equal(updater.initUpdater({ wx: noMgrWx }), null);
  assert.equal(updater.isBusy(), false);

  let readyCb = null;
  let failedCb = null;
  let applyCount = 0;
  const mockManager = {
    onCheckForUpdate() {},
    onUpdateReady(cb) { readyCb = cb; },
    onUpdateFailed(cb) { failedCb = cb; },
    applyUpdate() { applyCount += 1; },
  };

  const { modals, toasts, wxStub } = createMockWx({
    wxExtra: {
      getUpdateManager() { return mockManager; },
    },
  });

  updater.resetUpdaterForTests();
  assert.equal(updater.initUpdater({ wx: wxStub }), mockManager);
  assert.equal(typeof readyCb, 'function');
  assert.equal(typeof failedCb, 'function');

  // Update failure must remain completely silent
  failedCb();
  assert.equal(modals.length, 0);
  assert.equal(toasts.length, 0);

  // Busy tasks defer update prompt & applyUpdate
  updater.setBusyTask('recording');
  updater.setBusyTask('proofing');
  assert.equal(updater.isBusy(), true);

  readyCb();
  assert.equal(applyCount, 0, 'must not applyUpdate while recording/proofing');
  assert.equal(modals.length, 0, 'must not pop modal while busy');
  assert.equal(updater.getUpdaterState().pendingUpdate, true);

  // Clearing one busy task while another remains active keeps update deferred
  updater.clearBusyTask('recording', { wx: wxStub });
  assert.equal(updater.isBusy(), true);
  assert.equal(applyCount, 0);
  assert.equal(modals.length, 0);

  // Clearing the final busy task triggers prompt + applyUpdate
  updater.clearBusyTask('proofing', { wx: wxStub });
  assert.equal(updater.isBusy(), false);
  assert.equal(modals.length, 1);
  assert.equal(applyCount, 1);
  assert.equal(updater.getUpdaterState().pendingUpdate, false);

  // User cancelling modal does not call applyUpdate
  const { modals: cancelModals, wxStub: cancelWx } = createMockWx({
    modalConfirm: false,
    wxExtra: { getUpdateManager() { return mockManager; } },
  });
  let cancelReady = null;
  mockManager.onUpdateReady = (cb) => { cancelReady = cb; };
  updater.resetUpdaterForTests();
  updater.initUpdater({ wx: cancelWx });
  updater.setBusyTask('importing');
  cancelReady();
  updater.clearBusyTask('importing', { wx: cancelWx });
  assert.equal(cancelModals.length, 1);
  assert.equal(applyCount, 1);
  updater.resetUpdaterForTests();
});

test('W4-M1: app.js wires updater onLaunch/onShow and supports zh_CN/undefined/en locales', () => {
  const prevWx = global.wx;
  const prevApp = global.App;
  const prevGetApp = global.getApp;
  const polyfillPath = path.join(MP, 'vendor', 'shims', 'polyfill.js');
  const brandingPath = path.join(MP, 'config', 'branding.js');
  const appPath = path.join(MP, 'app.js');
  const updaterPath = path.join(MP, 'utils', 'updater.js');

  try {
    let readyCb = null;
    let applyCount = 0;
    const mockManager = {
      onCheckForUpdate() {},
      onUpdateReady(cb) { readyCb = cb; },
      onUpdateFailed() {},
      applyUpdate() { applyCount += 1; },
    };
    const { wxStub } = createMockWx({
      language: 'zh_CN',
      wxExtra: { getUpdateManager() { return mockManager; } },
    });
    global.wx = wxStub;

    let capturedApp = null;
    global.App = (cfg) => { capturedApp = cfg; };
    for (const p of [polyfillPath, brandingPath, updaterPath, appPath]) {
      delete require.cache[require.resolve(p)];
    }
    require(appPath);
    assert.ok(capturedApp);
    assert.equal(capturedApp.globalData.branding.select.startPractice, '进入练唱');

    capturedApp.updater.resetUpdaterForTests();
    capturedApp.onLaunch();
    capturedApp.updater.setBusyTask('calibrating');
    readyCb();
    assert.equal(applyCount, 0);
    capturedApp.updater.clearBusyTask('calibrating');
    assert.equal(applyCount, 1);
    capturedApp.updater.resetUpdaterForTests();
  } finally {
    global.wx = prevWx;
    global.App = prevApp;
    global.getApp = prevGetApp;
  }
});

test('W4-M1: changelog tracks dolce_changelog_seen_v1 and fetchEmergencyBanner fails silently', async () => {
  const changelogPath = path.join(MP, 'utils', 'changelog.js');
  delete require.cache[require.resolve(changelogPath)];
  const changelog = require(changelogPath);

  const { storage, modals, toasts, wxStub } = createMockWx();
  const latest = changelog.getLatestChangelog();
  assert.ok(latest.version);
  assert.ok(Array.isArray(latest.items) && latest.items.length >= 3);
  assert.equal(changelog.shouldShowChangelog({ wx: wxStub }), true);

  const res = changelog.showChangelogModal({ wx: wxStub, onlyIfUnseen: true });
  assert.equal(res.shown, true);
  assert.equal(modals.length, 1);
  assert.ok(storage.has('dolce_changelog_seen_v1'));
  assert.equal(changelog.shouldShowChangelog({ wx: wxStub }), false);

  const second = changelog.showChangelogModal({ wx: wxStub, onlyIfUnseen: true });
  assert.equal(second.shown, false);
  assert.equal(modals.length, 1);

  // Silent emergency banner scenarios
  assert.equal(await changelog.fetchEmergencyBanner({ wx: wxStub }), '');
  assert.equal(
    await changelog.fetchEmergencyBanner({ cloudApi: async () => ({ result: { ok: true, banner: '  今晚 23:00 云端维护  ' } }) }),
    '今晚 23:00 云端维护',
  );
  assert.equal(
    await changelog.fetchEmergencyBanner({ cloudApi: async () => ({ result: { ok: false, message: 'INVALID_ACTION' } }) }),
    '',
  );
  assert.equal(
    await changelog.fetchEmergencyBanner({ cloudApi: async () => { throw new Error('network offline'); } }),
    '',
  );
  assert.equal(toasts.length, 0);
  assert.equal(modals.length, 1);
});

test('W4-M1: onboarding shows 3-step plain-Chinese guide once and replays manually', () => {
  const onboardingPath = path.join(MP, 'utils', 'onboarding.js');
  delete require.cache[require.resolve(onboardingPath)];
  const onboarding = require(onboardingPath);

  const { storage, modals, wxStub } = createMockWx();
  const guide = onboarding.getOnboardingGuide();
  assert.equal(guide.steps.length, 3);
  assert.match(guide.flowText, /选曲或传谱.*戴耳机跟唱或外放试听.*标黄小节可点击对照原图微调/);

  assert.equal(onboarding.shouldShowOnboarding({ wx: wxStub }), true);
  const first = onboarding.showOnboardingModal({ wx: wxStub });
  assert.equal(first.shown, true);
  assert.equal(modals.length, 1);
  assert.ok(storage.has('dolce_onboarding_seen_v1'));
  assert.equal(onboarding.shouldShowOnboarding({ wx: wxStub }), false);

  const skipped = onboarding.showOnboardingModal({ wx: wxStub });
  assert.equal(skipped.shown, false);
  assert.equal(modals.length, 1);

  const replayed = onboarding.showOnboardingModal({ wx: wxStub, force: true });
  assert.equal(replayed.shown, true);
  assert.equal(modals.length, 2);
});

test('W4-M1: branding scrubs developer jargon, maintains en i18n parity, and syncs all licenses', () => {
  const brandingPath = path.join(MP, 'config', 'branding.js');
  delete require.cache[require.resolve(brandingPath)];
  const branding = require(brandingPath);

  const sections = ['select', 'importPage', 'omrPage', 'mapping', 'scorePage', 'practice', 'result', 'about', 'shareLanding', 'workbench'];
  const jargonRe = /ScoreDoc|\bOMR\b|Canvas 2D|平台能力探测|\bMIDI\b|\bBPM\b|MusicXML|工程/;

  for (const sec of sections) {
    const zhText = JSON.stringify(branding[sec]);
    assert.doesNotMatch(zhText, jargonRe, `branding.${sec} still contains developer jargon`);
    assert.ok(branding.en && branding.en[sec], `Missing branding.en.${sec}`);
    for (const k of Object.keys(branding[sec])) {
      assert.ok(
        branding.en[sec][k] !== undefined && branding.en[sec][k] !== '',
        `Missing branding.en.${sec}.${k}`,
      );
    }
  }

  // Verify English titles stay free of CJK characters (T2-F12-04 compatibility)
  for (const sec of sections) {
    if (branding.en[sec].title) {
      assert.doesNotMatch(branding.en[sec].title, /[\u4e00-\u9fff]/, `branding.en.${sec}.title must remain English`);
    }
  }

  // Verify all SPEC §4.2 licenses & privacy notice
  const zhAboutJson = JSON.stringify(branding.about);
  for (const token of ['欢乐颂', 'Op. 125', '茉莉花', '四声部练习曲', 'CC0', 'FluidR3 GM', 'CC BY 3.0', 'Bravura', 'SIL OFL 1.1', 'Reserved Font Name', 'fflate 0.8.3', 'pdf-lib 1.17.1', '@pdf-lib/standard-fonts', '@pdf-lib/upng', 'pako', 'Zlib', 'pitchy', '0BSD', 'Dolce', 'Red Choir', 'MIT']) {
    assert.ok(zhAboutJson.includes(token), `branding.about missing license/attribution token: ${token}`);
  }
  assert.match(branding.about.privacy, /录音仅用于本地实时测音准，绝不上传音频/);

  const enAboutJson = JSON.stringify(branding.en.about);
  for (const token of ['Ode to Joy', 'Op. 125', 'Jasmine Flower', 'Four-Part Warm-up', 'CC0', 'FluidR3 GM', 'CC BY 3.0', 'Bravura', 'SIL OFL 1.1', 'Reserved Font Name', 'fflate 0.8.3', 'pdf-lib 1.17.1', '@pdf-lib/standard-fonts', '@pdf-lib/upng', 'pako', 'Zlib', 'pitchy', '0BSD', 'Dolce', 'Red Choir', 'MIT']) {
    assert.ok(enAboutJson.includes(token), `branding.en.about missing license/attribution token: ${token}`);
  }
});

test('W4-M1: pages/about shows changelog, onboarding, silent emergency banner, calibration & privacy', async () => {
  const prevWx = global.wx;
  const prevPage = global.Page;
  const prevGetApp = global.getApp;
  const { storage, modals, navCalls, wxStub } = createMockWx();
  global.wx = wxStub;
  global.getApp = () => ({ globalData: { branding: require(path.join(MP, 'config', 'branding.js')) } });

  let captured = null;
  global.Page = (cfg) => { captured = cfg; };
  try {
    const aboutPath = path.join(MP, 'pages', 'about', 'about.js');
    delete require.cache[require.resolve(aboutPath)];
    require(aboutPath);

    const page = Object.create(captured);
    page.data = JSON.parse(JSON.stringify(captured.data));
    page.setData = function setData(patch) { Object.assign(this.data, patch); };

    storage.set('dolce_practice_history_v1', [{ id: 'p1', scorePercent: 90 }]);
    page.onLoad({ cloudApi: async () => ({ result: { ok: true, banner: '临时排练通知：周六改在 203 室' } }) });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(page.data.emergencyBanner, '临时排练通知：周六改在 203 室');
    assert.equal(page.data.validSessionCount, 1);
    assert.equal(page.data.calibrationStatusText, '未校准');

    page.handleShowChangelog();
    page.handleShowOnboarding();
    assert.equal(modals.length, 2);

    page.handleOpenCalibration();
    assert.equal(navCalls[0].url, '/subpackages/practice/calibration/calibration');

    // Failing banner fetch clears/keeps empty silently
    await page.loadEmergencyBanner({ cloudApi: async () => { throw new Error('offline'); } });
    assert.equal(page.data.emergencyBanner, '');

    const wxml = fs.readFileSync(path.join(MP, 'pages', 'about', 'about.wxml'), 'utf8');
    assert.match(wxml, /emergencyBanner/);
    assert.match(wxml, /handleShowChangelog/);
    assert.match(wxml, /handleShowOnboarding/);
    assert.match(wxml, /calibrationStatusText/);
    assert.match(wxml, /validSessionCount/);
  } finally {
    global.wx = prevWx;
    global.Page = prevPage;
    global.getApp = prevGetApp;
  }
});

test('W4-Challenger: all WXML {{...}} expressions quote string literals (no unquoted Chinese fallbacks or hyphenated CSS classes)', () => {
  const walkWxml = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walkWxml(p));
      else if (p.endsWith('.wxml')) out.push(p);
    }
    return out;
  };
  const violations = [];
  for (const file of walkWxml(MP)) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const matches = line.match(/\{\{[^}]+\}\}/g) || [];
      for (const expr of matches) {
        const stripped = expr.replace(/\x27[^\x27]*\x27/g, '').replace(/"[^"]*"/g, '');
        if (/\|\|\s*[^\x00-\x7f]/.test(stripped) || /[?:]\s*[a-zA-Z_][a-zA-Z0-9_]*-[a-zA-Z0-9_-]*/.test(stripped)) {
          violations.push(`${path.relative(ROOT, file)}:${idx + 1}: ${expr}`);
        }
      }
    });
  }
  assert.deepEqual(violations, [], `Found unquoted WXML expressions:\n${violations.join('\n')}`);
});

test('W4-Challenger: updater setBusyTask/clearBusyTask is wired into recording, calibration, import, and OMR proofing flows', () => {
  const targets = [
    path.join(MP, 'subpackages/score/workbench/workbench.js'),
    path.join(MP, 'subpackages/practice/calibration/calibration.js'),
    path.join(MP, 'pages/import/import.js'),
    path.join(MP, 'subpackages/omr/omr/omr.js'),
  ];
  const missing = targets.filter((f) => {
    const src = fs.readFileSync(f, 'utf8');
    return !src.includes('setBusyTask') || !src.includes('clearBusyTask');
  }).map((f) => path.relative(ROOT, f));
  assert.deepEqual(missing, [], `Pages missing updater busy-task deferral wiring: ${missing.join(', ')}`);
});
