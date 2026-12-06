'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { createWxHost, MP } = require('./e2e/helpers/wx-runtime.cjs');
const subpkgFile = path.join(MP, 'utils/subpkg.js');
const { getSync, loadAsync } = require(subpkgFile);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function simulateAsyncRuntime(t) {
  const host = createWxHost();
  t.after(host.cleanup);
  host.bootApp();
  const gate = deferred();
  const asyncPaths = [];
  let subpkg;
  function compile(file, registerPage) {
    const fromFile = createRequire(file);
    const hostRequire = (specifier) => {
      if (specifier.endsWith('/utils/subpkg.js')) return subpkg;
      if (specifier === './bridges.js') return compile(fromFile.resolve(specifier));
      return fromFile(specifier);
    };
    hostRequire.async = (specifier) => {
      const resolved = fromFile.resolve(specifier);
      asyncPaths.push(path.relative(MP, resolved));
      return gate.promise.then(() => fromFile(specifier));
    };
    const mod = { exports: {} };
    compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', 'Page'], { filename: file })(
      hostRequire, mod, registerPage,
    );
    return mod.exports;
  }
  subpkg = compile(subpkgFile);
  function loadPage(route) {
    let page;
    compile(path.join(MP, route + '.js'), (config) => {
      page = { ...config, setData(patch, callback) { Object.assign(this.data, patch); callback?.(); } };
    });
    return page;
  }
  return { gate, asyncPaths, loadPage };
}

test('Node loading uses require.cache and supports an explicit base directory', async () => {
  const segments = ['subpackages', 'omr', 'utils', 'pdfimage.js'];
  const resolved = require.resolve(path.join(MP, ...segments));
  const before = getSync('pdfimage', segments);
  delete require.cache[resolved];
  const after = getSync('pdfimage', ['pdfimage.js'], path.dirname(resolved));
  assert.notEqual(before, after);
  assert.equal(await loadAsync('pdfimage', () => assert.fail('Node must use module.require'), segments), after);
});

test('practice renders immediately, then initializes score and mix after async package loads', async (t) => {
  const { gate, asyncPaths, loadPage } = simulateAsyncRuntime(t);
  const page = loadPage('subpackages/score/workbench/workbench');
  t.after(() => page.onUnload());
  const ready = page.onLoad({ mode: 'practice', songId: 'demo-jasmine-flower', role: 'A' });
  assert.ok(page.data.branding);
  assert.equal(page.data.settingsLocked, true);
  assert.equal(page.plan, undefined);
  page.onShow();
  page.onReady();
  gate.resolve();
  await ready;
  assert.equal(page.data.settingsLocked, false);
  assert.equal(page.data.phase, 'ready');
  assert.ok(page.data.scoreRows.length > 0);
  assert.equal(page.data.mixMode, 'lead');
  assert.equal(typeof page.practiceAudio.audioSession.reapplyRouteOption, 'function');
  assert.deepEqual(asyncPaths.sort(), [
    'audio-session', 'audio', 'comparison', 'metronome', 'pcm', 'piano', 'pitch', 'recorder',
  ].map((name) => 'subpackages/practice/utils/' + name + '.js'));
  const cachedPage = loadPage('subpackages/score/workbench/workbench');
  t.after(() => cachedPage.onUnload());
  assert.equal(cachedPage.onLoad({ mode: 'practice', songId: 'demo-jasmine-flower', role: 'S' }), undefined);
  assert.ok(cachedPage.data.scoreRows.length > 0);
  assert.equal(asyncPaths.length, 8);
});

test('score reference awaits practice modules and cancels playback if hidden during loading', async (t) => {
  const { gate, asyncPaths, loadPage } = simulateAsyncRuntime(t);
  const page = loadPage('subpackages/score/workbench/workbench');
  t.after(() => page.onUnload());
  page.onLoad({ mode: 'view', songId: 'demo-jasmine-flower' });
  const pending = page.startReference();
  assert.equal(page.data.previewing, true);
  page.onHide();
  gate.resolve();
  await pending;
  assert.equal(page.data.previewing, false);
  assert.equal(page.referenceEngine, undefined);
  assert.deepEqual(asyncPaths.sort(), ['audio', 'metronome', 'piano'].map((name) => 'subpackages/practice/utils/' + name + '.js'));
  page.onShow();
  await page.startReference();
  assert.ok(page.referenceFeed);
  assert.equal(asyncPaths.length, 3);
});

test('score opens a draft and enables quick proofing once its OMR module loads', async (t) => {
  const { gate, asyncPaths, loadPage } = simulateAsyncRuntime(t);
  const { getDemoSong } = require(path.join(MP, 'data/songs.js'));
  const { putSong } = require(path.join(MP, 'utils/songstore.js'));
  const demo = getDemoSong();
  const draft = { ...demo, id: 'imp-async-draft', meta: { ...demo.meta, reviewStatus: 'draft' } };
  putSong(draft);
  const page = loadPage('subpackages/score/workbench/workbench');
  t.after(() => page.onUnload());
  page.onLoad({ mode: 'view', songId: draft.id });
  assert.equal(page.data.isDraft, true);
  assert.equal(page.data.canQuickConfirm, false);
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asyncPaths, ['subpackages/omr/utils/omr-microedit.js']);
  assert.equal(page.data.canQuickConfirm, true);
});
