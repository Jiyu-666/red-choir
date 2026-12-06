'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const verifyScript = path.resolve(__dirname, '../../scripts/verify-wechat.mjs');
const LIMIT = 2 * 1024 * 1024;

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-wechat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'docs', 'wechat'), { recursive: true });
  const script = path.join(root, 'scripts', 'verify-wechat.mjs');
  fs.copyFileSync(verifyScript, script);
  const mp = path.join(root, 'miniprogram');
  const pages = ['pages/select/select', 'pages/import/import', 'pages/about/about'];
  const subpackages = ['score', 'practice', 'omr'].map((name) => ({
    root: 'subpackages/' + name, name, pages: ['stub/stub'],
  }));
  const config = { pages, tabBar: { list: pages.map((pagePath) => ({ pagePath })) },
    window: { navigationBarTitleText: 'Red Choir' }, subpackages };
  const write = (file, data) => {
    const target = path.join(mp, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  };
  const writeConfig = () => write('app.json', JSON.stringify(config));
  writeConfig();
  write('app.js', 'App({});');
  write('app.wxss', '');
  write('sitemap.json', '{}');
  write('project.config.json', '{}');
  write('config/branding.js', "module.exports = { appName: 'Red Choir' };");
  write('subpackages/practice/piano/LICENSE.txt', 'test license');
  for (const route of [...pages, ...subpackages.map(({ root }) => root + '/stub/stub')]) {
    write(route + '.js', 'Page({});');
    write(route + '.wxml', '<view />');
  }
  const verify = () => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
  return { config, mp, verify, write, writeConfig };
}

function packageBytes(dir, skip = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => {
    if (entry.name === skip) return total;
    const target = path.join(dir, entry.name);
    return total + (entry.isDirectory() ? packageBytes(target) : fs.statSync(target).size);
  }, 0);
}

test('main and all subpackages pass at 2 MiB minus one byte and fail at exactly 2 MiB', (t) => {
  const { mp, config, verify, write } = makeFixture(t);
  write('padding.bin', Buffer.alloc(LIMIT - 1 - packageBytes(mp, 'subpackages')));
  for (const sub of config.subpackages) {
    write(sub.root + '/padding.bin', Buffer.alloc(LIMIT - 1 - packageBytes(path.join(mp, sub.root))));
  }
  const pass = verify();
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  fs.appendFileSync(path.join(mp, 'padding.bin'), 'x');
  for (const sub of config.subpackages) fs.appendFileSync(path.join(mp, sub.root, 'padding.bin'), 'x');
  const fail = verify();
  assert.equal(fail.status, 1, fail.stdout + fail.stderr);
  assert.match(fail.stdout, /FAIL 主包体积/);
  for (const sub of config.subpackages) assert.match(fail.stdout, new RegExp('FAIL 分包体积:.*' + sub.name));
});

test('verifier enforces tab registration, icons, navigation methods and query-free switchTab', (t) => {
  const { config, verify, write, writeConfig } = makeFixture(t);
  write('tab.png', 'icon fixture');
  config.tabBar.list[0].iconPath = 'tab.png';
  writeConfig();
  write('pages/select/select.js', "Page({ go() { wx.switchTab({ url: '/pages/import/import' }); } });");
  assert.equal(verify().status, 0);

  config.tabBar.list[0] = { pagePath: 'subpackages/omr/stub/stub', iconPath: 'missing.png', selectedIconPath: 'missing-selected.png' };
  writeConfig();
  write('pages/select/select.js', [
    "wx.navigateTo({ url: '/pages/import/import' });",
    "wx.redirectTo({ url: '/pages/about/about' });",
    "wx.switchTab({ url: '/pages/import/import?offline=1' });",
  ].join('\n'));
  write('pages/select/select.wxml', [
    "<navigator url='../import/import?offline=1' open-type='redirect'>Go</navigator>",
    '<navigator url="/pages/about/about" open-type="navigate">Go</navigator>',
  ].join('\n'));
  const res = verify();
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stdout, /FAIL tabBar: 标签页必须在 app.json.pages 注册/);
  assert.match(res.stdout, /FAIL tabBar: app.json.pages\[0\]/);
  assert.match(res.stdout, /FAIL tabBar: .*iconPath.*missing\.png/);
  assert.match(res.stdout, /FAIL tabBar: .*selectedIconPath.*missing-selected\.png/);
  assert.equal(res.stdout.match(/FAIL tabBar 跳转: .*select\.js.*必须使用 switchTab/g)?.length, 2);
  assert.equal(res.stdout.match(/FAIL tabBar 跳转: .*select\.wxml.*必须使用 switchTab/g)?.length, 2);
  assert.match(res.stdout, /FAIL tabBar 跳转: .*switchTab 不允许查询参数/);
});

test('verifier rejects static imports between packages and checks async import targets', (t) => {
  const { verify, write } = makeFixture(t);
  write('subpackages/omr/utils/entry.js', 'module.exports = {};');
  write('subpackages/omr/stub/stub.js', "require('../utils/entry.js'); require('../../../config/branding.js');");
  write('app.js', "require.async('./subpackages/omr/utils/entry.js');");
  assert.equal(verify().status, 0);
  write('app.js', "require('./subpackages/omr/utils/entry.js'); require.async('./subpackages/omr/utils/missing.js');");
  write('subpackages/score/stub/stub.js', "require('../../omr/utils/entry');");
  const res = verify();
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stdout, /FAIL 分包隔离: miniprogram\/app\.js/);
  assert.match(res.stdout, /FAIL 分包隔离: miniprogram\/subpackages\/score\/stub\/stub\.js/);
  assert.match(res.stdout, /FAIL require\.async 路径: .*missing\.js/);
});
