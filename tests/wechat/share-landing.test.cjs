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
