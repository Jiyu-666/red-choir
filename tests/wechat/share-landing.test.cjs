'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { getDemoSong } = require('../../miniprogram/data/songs.js');
const { putSong } = require('../../miniprogram/utils/songstore.js');

function launch(t, options) {
  const host = createWxHost();
  t.after(host.cleanup);
  const app = host.bootApp();
  const page = host.loadPage('pages/share-landing/index', { query: options });
  assert.equal(page.data.branding, app.globalData.branding);
  return { host, app, page };
}

test('share landing opens a ready demo and stores only supported share parameters', (t) => {
  const context = { songId: 'demo-jasmine-flower', choirId: 'Choir_1', inviteCode: 'Join-me', shareToken: 'x'.repeat(128) };
  const { host, app } = launch(t, { ...context, ignored: 'data' });
  assert.deepEqual(app.globalData.pendingDeepLink, context);
  assert.equal(app.globalData.pendingSelectSongId, context.songId);
  assert.deepEqual(host.lastNav(), {
    type: 'redirect', url: '/subpackages/score/workbench/workbench?mode=view&songId=demo-jasmine-flower',
  });
});

test('share landing stores only allowlisted string values and switches to the library on an invalid song', (t) => {
  const { host, app, page } = launch(t, { songId: '../pages', choirId: 'x'.repeat(129), inviteCode: ['code'], shareToken: 'token_1' });
  assert.deepEqual(app.globalData.pendingDeepLink, { shareToken: 'token_1' });
  assert.equal(app.globalData.pendingSelectSongId, undefined);
  assert.equal(page.data.libraryButton, '前往曲库');
  assert.ok(page.data.message);
  assert.deepEqual(host.lastNav(), { type: 'switchTab', url: '/pages/select/select' });
});

test('empty onLoad populates branding and offers a library fallback', (t) => {
  const { host, app, page } = launch(t, {});
  assert.deepEqual(app.globalData.pendingDeepLink, {});
  assert.equal(app.globalData.pendingSelectSongId, undefined);
  assert.ok(page.data.message);
  page.handleLibrary();
  assert.deepEqual(host.lastNav(), { type: 'switchTab', url: '/pages/select/select' });
});

test('share landing redirects only after an imported score is confirmed', (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  const app = host.bootApp();
  const demo = getDemoSong();
  const songId = 'imp-shared';
  putSong({ ...demo, id: songId, meta: { ...demo.meta, reviewStatus: 'draft' } });
  host.loadPage('pages/share-landing/index', { query: { songId } });
  assert.deepEqual(host.lastNav(), { type: 'switchTab', url: '/pages/select/select' });
  assert.equal(app.globalData.pendingSelectSongId, songId);
  putSong({ ...demo, id: songId });
  host.loadPage('pages/share-landing/index', { query: { songId } });
  assert.deepEqual(host.lastNav(), {
    type: 'redirect', url: '/subpackages/score/workbench/workbench?mode=view&songId=imp-shared',
  });
});

test('open tabs consume pending import options and selected song on show', (t) => {
  const host = createWxHost();
  t.after(host.cleanup);
  const app = host.bootApp();
  const select = host.loadPage('pages/select/select', { query: {} });
  const importer = host.loadPage('pages/import/import', { query: {} });
  const songId = 'imp-new-song';
  putSong({ ...getDemoSong(), id: songId });
  app.globalData.pendingSelectSongId = songId;
  select.onShow();
  assert.equal(select.data.selectedSongId, songId);
  assert.equal(app.globalData.pendingSelectSongId, undefined);
  app.globalData.pendingImportOptions = { offline: '1' };
  importer.onShow();
  assert.equal(importer.data.offline, true);
  assert.equal(app.globalData.pendingImportOptions, undefined);
  importer.handleOfflineChange({ detail: { value: false } });
  importer.onShow();
  assert.equal(importer.data.offline, false);
});

test('share landing claims valid shareToken with Contract A share_readonly and handles expired/revoked/takedown/tier3 cleanly', async (t) => {
  const { createLibraryHost } = require('../cloud/score-library.node16.test.cjs');
  const { BUILTIN_CURATED_SEED } = require('../../cloudfunctions/score-library');
  const { mappingToWire } = require('../../miniprogram/utils/library-payload.js');
  const { getSong } = require('../../miniprogram/utils/songstore.js');
  const cloudConfig = require('../../miniprogram/utils/cloud-config.js');
  const seed = BUILTIN_CURATED_SEED.find((item) => item.slug === 'ode-to-joy');
  const host = createWxHost();
  t.after(host.cleanup);

  const server = createLibraryHost({ openid: 'alice' });
  const created = await server.handler({
    action: 'createShareToken',
    mode: 'token',
    title: seed.title,
    revision: seed.revision,
    xmlInline: seed.xmlInline,
    mapping: mappingToWire(seed.mapping),
    pianoPartIds: seed.pianoPartIds,
    reviewStatus: 'confirmed',
    lowConfidenceCount: 0,
    hasAmbiguity: false,
    reviewItems: [],
    licenseSource: 'original_cc0',
    visibility: 'private_local',
    allowForwardAndBackup: true,
    allowVectorPdfExport: true,
  });
  assert.ok(created.shareToken);

  server.user('bob');
  host.stub.cloud = {
    init() {},
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  };
  const app = host.bootApp();
  const page = host.loadPage('pages/share-landing/index', { query: { shareToken: created.shareToken } });
  const claimedModel = await page.pendingTask;
  assert.ok(claimedModel && claimedModel.id);
  const saved = getSong(claimedModel.id);
  assert.equal(saved.rights.visibility, 'share_readonly');
  assert.equal(saved.rights.allowForwardAndBackup, false);
  assert.equal(saved.meta.shareToken, created.shareToken);
  assert.equal(app.globalData.pendingSelectSongId, claimedModel.id);
  assert.deepEqual(host.lastNav(), {
    type: 'redirect',
    url: '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(claimedModel.id),
  });

  // Revoke token -> landing shows calm status + report entry without crashing
  server.user('alice');
  await server.handler({ action: 'revokeShareToken', shareToken: created.shareToken });
  server.user('bob');
  const revokedPage = host.loadPage('pages/share-landing/index', { query: { shareToken: created.shareToken } });
  await revokedPage.pendingTask;
  assert.equal(revokedPage.data.message, app.globalData.branding.shareLanding.revoked);
  assert.equal(revokedPage.data.canReport, true);
  assert.equal(await revokedPage.handleSubmitReport(), true);
  assert.equal(revokedPage.data.reportMessage, app.globalData.branding.shareLanding.reportDone);

  // Tier 3 disabled renders calm notice without throwing or hitting cloud
  const prevTier = cloudConfig.TIER_MODE;
  const prevShare = cloudConfig.ENABLE_CLOUD_SHARE;
  cloudConfig.TIER_MODE = 'tier3';
  cloudConfig.ENABLE_CLOUD_SHARE = false;
  try {
    const tier3Page = host.loadPage('pages/share-landing/index', { query: { shareToken: created.shareToken } });
    assert.equal(tier3Page.data.message, app.globalData.branding.shareLanding.tierDisabled);
    assert.equal(tier3Page.data.canReport, false);
  } finally {
    cloudConfig.TIER_MODE = prevTier;
    cloudConfig.ENABLE_CLOUD_SHARE = prevShare;
  }
});

test('share landing supports ?choirId=...&inviteCode=... join flow and redirects to choir workspace', async (t) => {
  const { createLibraryHost } = require('../cloud/score-library.node16.test.cjs');
  const host = createWxHost();
  t.after(host.cleanup);
  const server = createLibraryHost({ openid: 'leader1' });
  const created = await server.handler({ action: 'createChoir', name: '青松合唱团', partRole: 'S' });
  assert.ok(created.choir.inviteCode);

  server.user('member1');
  host.stub.cloud = {
    init() {},
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  };
  host.bootApp();
  const page = host.loadPage('pages/share-landing/index', {
    query: { choirId: created.choir.choirId, inviteCode: created.choir.inviteCode },
  });
  assert.equal(page.data.mode, 'invite');
  assert.equal(page.data.inviteCode, created.choir.inviteCode);
  page.handlePartRoleTap({ currentTarget: { dataset: { role: 'A' } } });
  page.handleAliasInput({ detail: { value: '女低 1' } });
  const joinRes = await page.handleJoinChoir();
  assert.equal(joinRes.choir.choirId, created.choir.choirId);
  assert.equal(joinRes.choir.partRole, 'A');
  assert.deepEqual(host.lastNav(), {
    type: 'redirect',
    url: '/subpackages/choir/workspace/workspace?choirId=' + encodeURIComponent(created.choir.choirId),
  });
});
