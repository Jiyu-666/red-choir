'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  ROOT,
  MP,
  createWxHost,
  createSandboxCopy,
  cleanupDir,
} = require('./helpers/wx-runtime.cjs');
const {
  SCANNED_PDF_1,
  BASS_ABC,
  RAIN_MUSICXML,
  loadRainMusicXml,
} = require('./helpers/fixtures.cjs');
const { loadCoreModel } = require('./helpers/ts-bridge.cjs');

const TEAMWORK_RUN_ROOT = '/Users/goodluck/.gemini/antigravity/scratch/teamwork/1db1e2a7-4831-4de9-9a67-c6b657119358/.agents/teamwork';
const SIMULATOR_COMMIT = 'f019544f';
const BASELINE_ANCHOR = '7a7c7cc0';
// These commands consume no stdin. Only capture the diagnostic streams.
const CHILD_STDIO = ['ignore', 'pipe', 'pipe'];

function git(args, cwd = ROOT) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: CHILD_STDIO });
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findFileRecursive(dir, filename) {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === filename) return full;
    if (entry.isDirectory()) {
      const hit = findFileRecursive(full, filename);
      if (hit) return hit;
    }
  }
  return null;
}

function locateCleanupList() {
  return (
    findFileRecursive(TEAMWORK_RUN_ROOT, 'downloads_cleanup_list.md')
    || findFileRecursive(path.join(ROOT, 'docs'), 'downloads_cleanup_list.md')
  );
}

function flattenKeys(obj, prefix = '') {
  const keys = [];
  if (!obj || typeof obj !== 'object') return keys;
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (Array.isArray(v)) {
      keys.push({ path: next, type: 'array', value: v });
    } else if (v && typeof v === 'object') {
      keys.push(...flattenKeys(v, next));
    } else {
      keys.push({ path: next, type: typeof v, value: v });
    }
  }
  return keys;
}

function allExpectedE2EIds() {
  const ids = [];
  for (let f = 1; f <= 13; f++) {
    const ff = `F${String(f).padStart(2, '0')}`;
    for (let i = 1; i <= 5; i++) {
      ids.push(`T1-${ff}-0${i}`);
      ids.push(`T2-${ff}-0${i}`);
    }
  }
  for (let i = 1; i <= 15; i++) {
    ids.push(`T3-${String(i).padStart(2, '0')}`);
  }
  for (let i = 1; i <= 7; i++) {
    ids.push(`T4-0${i}`);
  }
  return ids;
}

function makeSandboxWithBuildDeps() {
  const dir = createSandboxCopy();
  for (const linkName of ['node_modules', 'src', 'public']) {
    const srcPath = path.join(ROOT, linkName);
    const dstPath = path.join(dir, linkName);
    if (fs.existsSync(srcPath) && !fs.existsSync(dstPath)) {
      fs.symlinkSync(srcPath, dstPath, 'dir');
    }
  }
  return dir;
}

function spawnWithCapturedOutput(command, args, options) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dolce-child-output-'));
  const stdoutPath = path.join(dir, 'stdout');
  const stderrPath = path.join(dir, 'stderr');
  try {
    const stdoutFd = fs.openSync(stdoutPath, 'w');
    try {
      const stderrFd = fs.openSync(stderrPath, 'w');
      try {
        const result = spawnSync(command, args, { ...options, stdio: ['ignore', stdoutFd, stderrFd] });
        if (result.error) throw result.error;
        return { ...result, stdout: fs.readFileSync(stdoutPath, 'utf8'), stderr: fs.readFileSync(stderrPath, 'utf8') };
      } finally {
        fs.closeSync(stderrFd);
      }
    } finally {
      fs.closeSync(stdoutFd);
    }
  } finally {
    cleanupDir(dir);
  }
}

function runVerifyInSandbox(sandboxDir) {
  return spawnWithCapturedOutput(process.execPath, [path.join(sandboxDir, 'scripts', 'verify-wechat.mjs')], {
    cwd: sandboxDir,
    env: { ...process.env, HOME: sandboxDir },
  });
}

// ============================================================================
// F01: Simulator Fix Clean Commit & Git Hygiene (T1-F01-01..05, T2-F01-01..05)
// ============================================================================

test('T1-F01-01: Standalone simulator-fix commit f019544f exists with Chinese title', () => {
  const out = git(['log', '-n', '1', '--format=%H%x09%s', SIMULATOR_COMMIT]).trim();
  assert.ok(out.startsWith(SIMULATOR_COMMIT), `Expected commit ${SIMULATOR_COMMIT}, got: ${out}`);
  const subject = out.split('\t')[1] || '';
  assert.match(subject, /[\u4e00-\u9fff]/, `Commit subject must contain Chinese characters: ${subject}`);
  assert.match(subject, /模拟器/, `Commit subject should describe simulator fixes: ${subject}`);
});

test('T1-F01-02: Commit f019544f contains exact 13 verified simulator-fix files', () => {
  const files = git(['show', '--name-only', '--format=', SIMULATOR_COMMIT])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.equal(files.length, 13, `Expected 13 files in ${SIMULATOR_COMMIT}, got ${files.length}: ${files.join(', ')}`);
  const expected = new Set([
    'docs/wechat/LOCAL-CHECK.md',
    'miniprogram/app.json',
    'miniprogram/app.wxss',
    'miniprogram/pages/index/index.wxss',
    'miniprogram/pages/omr/omr.wxss',
    'miniprogram/pages/practice/practice.wxml',
    'miniprogram/pages/practice/practice.wxss',
    'miniprogram/pages/scoreview/scoreview.wxss',
    'miniprogram/pages/select/select.wxss',
    'miniprogram/pages/spike/spike.js',
    'miniprogram/pages/spike/spike.wxml',
    'miniprogram/pages/spike/spike.wxss',
    'tests/wechat/flow-integration.test.cjs',
  ]);
  for (const f of expected) {
    assert.ok(files.includes(f), `Missing expected file ${f} in ${SIMULATOR_COMMIT}`);
  }
});

test('T1-F01-03: Commit f019544f excludes miniprogram/project.config.json', () => {
  const files = git(['show', '--name-only', '--format=', SIMULATOR_COMMIT])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(!files.includes('miniprogram/project.config.json'), 'miniprogram/project.config.json must not be in f019544f');
});

test('T1-F01-04: Commit f019544f has no Co-Authored-By footer', () => {
  const body = git(['show', '-s', '--format=%B', SIMULATOR_COMMIT]);
  assert.doesNotMatch(body, /Co-Authored-By:/i, 'Commit message must not contain Co-Authored-By');
});

test('T1-F01-05: Staged index is clean (git diff --cached --name-only is empty)', () => {
  const staged = git(['diff', '--cached', '--name-only']).trim();
  assert.equal(staged, '', `Expected empty staged diff, found: ${staged}`);
});

test('T2-F01-01: Staging miniprogram/project.config.json guard and touristappid in committed blobs', () => {
  const staged = git(['diff', '--cached', '--name-only']).trim().split(/\r?\n/).filter(Boolean);
  assert.ok(!staged.includes('miniprogram/project.config.json'), 'project.config.json must never be staged');
  for (const rev of [SIMULATOR_COMMIT, 'HEAD']) {
    const cfg = JSON.parse(git(['show', `${rev}:miniprogram/project.config.json`]));
    assert.equal(cfg.appid, 'touristappid', `${rev}:miniprogram/project.config.json must hold touristappid`);
  }
});

test('T2-F01-02: All commits after baseline anchor have Chinese titles and zero Co-Authored-By trailers', () => {
  const hashes = git(['log', `${BASELINE_ANCHOR}..HEAD`, '--format=%H'])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(hashes.length >= 1, 'Expected at least 1 commit after baseline anchor');
  for (const h of hashes) {
    const subject = git(['show', '-s', '--format=%s', h]).trim();
    const body = git(['show', '-s', '--format=%B', h]);
    assert.match(subject, /[\u4e00-\u9fff]/, `Commit ${h} subject must be Chinese: ${subject}`);
    assert.doesNotMatch(body, /Co-Authored-By:/i, `Commit ${h} must not contain Co-Authored-By`);
  }
});

test('T2-F01-03: Working tree has no .agents/teamwork/ metadata or temp artifacts inside repo', () => {
  const porcelain = git(['status', '--porcelain']);
  const lines = porcelain.split(/\r?\n/).filter(Boolean);
  const bad = lines.filter((line) => {
    const p = line.slice(3).trim();
    return (
      p.includes('.agents/teamwork')
      || p.includes('teamwork_tmp')
      || /(?:^|\/)AGENTS\.md$/.test(p) && p !== 'AGENTS.md'
      || /(?:^|\/)GEMINI\.md$/.test(p)
      || /\.(?:tmp|bak)$/i.test(p)
    );
  });
  assert.deepEqual(bad, [], `Disallowed metadata/temp files in repo status: ${bad.join('; ')}`);
});

test('T2-F01-04: Active pages preserve simulator compatibility and retired pages are removed', () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(MP, 'app.json'), 'utf8'));
  assert.equal(appJson.permission?.['scope.record'], undefined, 'app.json must omit deprecated scope.record');
  for (const route of ['pages/index', 'pages/spike', 'subpackages/omr/index', 'subpackages/score/index']) {
    assert.equal(fs.existsSync(path.join(MP, route)), false, route + ' must be removed');
  }
  const host = createWxHost({ windowWidth: 360 });
  try {
    let deprecatedCalled = false;
    host.stub.getSystemInfoSync = () => { deprecatedCalled = true; return {}; };
    const score = host.loadPage('subpackages/score/workbench/workbench');
    score.onLoad({ songId: 'demo-satb-warmup' });
    assert.equal(deprecatedCalled, false, 'Score view must prefer getWindowInfo');
    assert.ok(score.data.viewportWidth > 0);
    assert.equal(score.data.fallback, false);
  } finally {
    host.cleanup();
  }
});

test('T2-F01-05: All registered pages in app.json tolerate empty onLoad({}) without throwing', () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(MP, 'app.json'), 'utf8'));
  assert.deepEqual(appJson.pages, ['pages/select/select', 'pages/import/import', 'pages/about/about', 'pages/share-landing/index']);
  assert.deepEqual(appJson.tabBar.list.map(({ pagePath, text }) => [pagePath, text]), [
    ['pages/select/select', '曲库'], ['pages/import/import', '导入'], ['pages/about/about', '我的'],
  ]);
  const routes = [...appJson.pages, ...appJson.subpackages.flatMap(({ root, pages }) => pages.map((page) => root + '/' + page))];
  const host = createWxHost();
  try {
    host.bootApp();
    for (const route of routes) {
      const page = host.loadPage(route);
      assert.doesNotThrow(() => page.onLoad({}), route + '.onLoad({}) threw');
      assert.ok(page.data.branding, route + ' must populate branding on onLoad({})');
    }
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// F02: Downloads Score Relocation & Cleanup List (T1-F02-01..05, T2-F02-01..05)
// ============================================================================

test('T1-F02-01: All 3 retained choir/Dolce fixtures exist in testdata/choir/ with exact expected sizes', () => {
  const expected = [
    { file: SCANNED_PDF_1, minBytes: 6352028 },
    { file: BASS_ABC, minBytes: 3976 },
    { file: RAIN_MUSICXML, minBytes: 185837 },
  ];
  for (const item of expected) {
    assert.ok(fs.existsSync(item.file), `Missing fixture: ${item.file}`);
    const st = fs.statSync(item.file);
    assert.equal(st.size, item.minBytes, `Unexpected size for ${path.basename(item.file)}: ${st.size}`);
  }
});

test('T1-F02-02: .gitignore ignores /testdata', () => {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /^\/testdata\/?$/m, '.gitignore must contain /testdata rule');
});

test('T1-F02-03: Zero copyrighted fixtures tracked or staged in Git', () => {
  const tracked = git(['ls-files', 'testdata']).trim();
  assert.equal(tracked, '', `testdata/ must not be tracked in Git: ${tracked}`);
  const status = git(['status', '--porcelain', 'testdata']).trim();
  assert.equal(status, '', `testdata/ must not appear in git status: ${status}`);
});

test('T1-F02-04: 雨后轻风有香.musicxml parses cleanly via loadScoreDoc', () => {
  const { loadScoreDoc } = loadCoreModel();
  const xml = loadRainMusicXml();
  const doc = loadScoreDoc(xml);
  assert.equal(doc.songs.length, 1);
  const song = doc.songs[0];
  assert.equal(song.parts.length, 2);
  assert.equal(song.parts[0].measures.length, 59);
  assert.equal(song.parts[1].measures.length, 59);
  assert.equal(song.work && song.work.title, '雨后轻风有香');
});

test('T1-F02-05: Cleanup review list artifact exists, is non-destructive, and retained fixtures remain intact', () => {
  const cleanupPath = locateCleanupList();
  assert.ok(cleanupPath && fs.existsSync(cleanupPath), 'downloads_cleanup_list.md must exist under teamwork run root or docs/');
  const content = fs.readFileSync(cleanupPath, 'utf8');
  assert.match(content, /未删除/, 'Cleanup list must state no files were deleted');
  assert.match(content, /身骑白马 SATB 总谱 武汉理工大学星光合唱团_扫描版 \(1\)\.pdf/);
  assert.match(content, /雨后轻风有香\.musicxml/);
  for (const f of [SCANNED_PDF_1, BASS_ABC, RAIN_MUSICXML]) {
    assert.ok(fs.existsSync(f) && fs.statSync(f).size > 0, `Relocated fixture missing/empty: ${f}`);
  }
});

test('T2-F02-01: Retained PDF in testdata/choir/ is a readable %PDF- file and Git-ignored', () => {
  for (const pdfPath of [SCANNED_PDF_1]) {
    const fd = fs.openSync(pdfPath, 'r');
    const head = Buffer.alloc(8);
    try {
      fs.readSync(fd, head, 0, 8, 0);
    } finally {
      fs.closeSync(fd);
    }
    assert.ok(head.toString('ascii').startsWith('%PDF-'), `${path.basename(pdfPath)} must start with %PDF-`);
    const ignored = spawnSync('git', ['check-ignore', '-q', pdfPath], { cwd: ROOT, stdio: CHILD_STDIO });
    assert.equal(ignored.status, 0, `${pdfPath} must be ignored by git`);
  }
});

test('T2-F02-02: .abc fixture is Git-ignored and readable as UTF-8 starting with %abc-2.1', () => {
  const ignored = spawnSync('git', ['check-ignore', '-q', BASS_ABC], { cwd: ROOT, stdio: CHILD_STDIO });
  assert.equal(ignored.status, 0, `${BASS_ABC} must be ignored by git`);
  const content = fs.readFileSync(BASS_ABC, 'utf8');
  assert.ok(content.startsWith('%abc-2.1'), 'ABC fixture must begin with %abc-2.1');
  assert.match(content, /Q:1\/4=63/);
});

test('T2-F02-03: Cleanup review list contains no destructive rm commands and awaits user confirmation', () => {
  const cleanupPath = locateCleanupList();
  assert.ok(cleanupPath, 'downloads_cleanup_list.md must exist');
  const content = fs.readFileSync(cleanupPath, 'utf8');
  assert.doesNotMatch(content, /(?:^|\s)rm\s+-rf?\s+\/Users/m, 'Cleanup review list must not include destructive rm commands');
  assert.match(content, /等待用户审核|未经.*确认.*不得删除|未删除/);
  for (const f of [SCANNED_PDF_1, BASS_ABC, RAIN_MUSICXML]) {
    assert.ok(fs.existsSync(f) && fs.statSync(f).size > 0);
  }
});

test('T2-F02-04: Non-existent fixture path throws ENOENT cleanly without creating dummy file', () => {
  const missing = path.join(ROOT, 'testdata', 'choir', '__nonexistent_e2e_fixture__.pdf');
  assert.throws(() => fs.readFileSync(missing), (err) => err && err.code === 'ENOENT');
  assert.equal(fs.existsSync(missing), false);
});

test('T2-F02-05: Valid compressed .mxl MusicXML imports cleanly and corrupt .mxl is rejected', async () => {
  const zlib = require('node:zlib');
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const xmlText = loadRainMusicXml();
  const container = '<?xml version="1.0" encoding="UTF-8"?><container><rootfiles><rootfile full-path="rain.musicxml" media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>';
  const entries = [
    { name: 'META-INF/container.xml', data: Buffer.from(container, 'utf8') },
    { name: 'rain.musicxml', data: Buffer.from(xmlText, 'utf8') },
  ];
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const comp = zlib.deflateRawSync(e.data);
    const crc = crc32(e.data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26); name.copy(local, 30);
    locals.push(local, comp);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(e.data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + comp.length;
  }
  const cBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  const mxlBytes = Buffer.concat([...locals, cBuf, eocd]);

  const okHost = createWxHost({
    chooseFiles: [{ name: 'rain.mxl', path: '/wx-user/rain.mxl', size: mxlBytes.byteLength }],
  });
  try {
    okHost.stub.getFileSystemManager().writeFileSync('/wx-user/rain.mxl', mxlBytes.slice().buffer);
    okHost.bootApp();
    const imp = okHost.loadPage('pages/import/import');
    imp.onLoad();
    await imp.handleChoose();
    assert.equal(imp.data.errorText, '');
    assert.ok(okHost.nav.some((n) => n.type === 'redirect' && n.url.startsWith('/subpackages/omr/mapping/mapping')));
    assert.ok(okHost.storage.size > 0);
  } finally {
    okHost.cleanup();
  }

  const badHost = createWxHost({
    chooseFiles: [{ name: 'score.mxl', path: '/wx-user/score.mxl', size: 16 }],
  });
  try {
    badHost.stub.getFileSystemManager().writeFileSync('/wx-user/score.mxl', Buffer.from('corrupt-mxl').buffer);
    badHost.bootApp();
    const imp = badHost.loadPage('pages/import/import');
    imp.onLoad();
    await imp.handleChoose();
    assert.ok(imp.data.errorText.length > 0, `Expected corrupt MXL error, got: ${imp.data.errorText}`);
    assert.equal(badHost.nav.length, 0, 'corrupt .mxl rejection must perform 0 navigations');
    assert.equal(badHost.storage.size, 0, 'corrupt .mxl rejection must perform 0 storage writes');
  } finally {
    badHost.cleanup();
  }
});

// ============================================================================
// F12: Vendor Build, Subpackage Sizing, i18n & Licenses (T1-F12-01..05, T2-F12-01..05)
// ============================================================================

test('T1-F12-01: build-wechat-vendor.mjs rebuilds all vendor bundles + manifest.json cleanly in sandbox', () => {
  const sandbox = makeSandboxWithBuildDeps();
  try {
    const res = spawnSync(process.execPath, [path.join(sandbox, 'scripts', 'build-wechat-vendor.mjs')], {
      cwd: sandbox,
      encoding: 'utf8',
      stdio: CHILD_STDIO,
    });
    assert.equal(res.status, 0, `build-wechat-vendor.mjs failed: ${res.stderr}\n${res.stdout}`);

    const manifestPath = path.join(sandbox, 'miniprogram', 'vendor', 'manifest.json');
    assert.ok(fs.existsSync(manifestPath), 'vendor/manifest.json must be generated');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const name of ['score', 'performance', 'inflate']) {
      assert.ok(manifest.bundles[name], `manifest.bundles.${name} missing`);
      const outPath = path.join(sandbox, 'miniprogram', 'vendor', `${name}.js`);
      assert.ok(fs.existsSync(outPath), `vendor/${name}.js missing`);
      assert.equal(sha256File(outPath), manifest.bundles[name].sha256, `sha256 mismatch for vendor/${name}.js`);
    }
    const demoPath = path.join(sandbox, 'miniprogram', 'data', 'demo-xml.js');
    assert.ok(fs.existsSync(demoPath), 'miniprogram/data/demo-xml.js missing');
    assert.equal(sha256File(demoPath), manifest.demo.sha256, 'sha256 mismatch for demo-xml.js');
    assert.deepEqual(manifest.demoCatalog.sources, {
      'demo-jasmine-flower': 'public/choir/jasmine-flower.musicxml',
    });
    const catalogPath = path.join(sandbox, manifest.demoCatalog.output);
    assert.equal(sha256File(catalogPath), manifest.demoCatalog.sha256);
    assert.deepEqual(Object.keys(require(catalogPath)), ['demo-jasmine-flower']);
  } finally {
    cleanupDir(sandbox);
  }
});

test('T1-F12-02: [FAIL_UNTIL_M5] verify-wechat.mjs enforces main < 2 MiB, each subpackage < 2 MiB, total <= 30 MiB', () => {
  const verifySrc = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-wechat.mjs'), 'utf8');
  assert.match(
    verifySrc,
    /subpackages|subPackages/i,
    '[FAIL_UNTIL_M5] scripts/verify-wechat.mjs does not yet implement app.json subpackages size enforcement',
  );
  assert.match(verifySrc, /30/, '[FAIL_UNTIL_M5] scripts/verify-wechat.mjs must enforce 30 MB total package cap');

  const sandbox = createSandboxCopy();
  try {
    const res = runVerifyInSandbox(sandbox);
    assert.equal(res.status, 0, `verify-wechat.mjs failed in sandbox:\n${res.stdout}\n${res.stderr}`);
    const report = fs.readFileSync(path.join(sandbox, 'docs', 'wechat', 'LOCAL-CHECK.md'), 'utf8');
    assert.match(report, /分包|subpackage/i, '[FAIL_UNTIL_M5] LOCAL-CHECK.md must report subpackage size accounting');
  } finally {
    cleanupDir(sandbox);
  }
});

test('T1-F12-03: [FAIL_UNTIL_M5] zh and en i18n parity in branding.js across all active pages', () => {
  const brandingPath = path.join(MP, 'config', 'branding.js');
  delete require.cache[require.resolve(brandingPath)];
  const branding = require(brandingPath);
  const requiredSections = ['select', 'importPage', 'omrPage', 'mapping', 'scorePage', 'practice', 'result', 'about', 'shareLanding', 'workbench'];
  const missing = [];

  for (const sec of requiredSections) {
    assert.ok(branding[sec] && typeof branding[sec] === 'object', `Missing zh section: ${sec}`);
    const enSec = branding.en && branding.en[sec];
    if (!enSec || typeof enSec !== 'object') {
      missing.push(`en.${sec} (entire section missing)`);
      continue;
    }
    for (const item of flattenKeys(branding[sec], sec)) {
      const enPath = item.path.split('.').slice(1);
      let cur = enSec;
      for (const seg of enPath) cur = cur && cur[seg];
      if (cur === undefined || cur === null || (typeof cur === 'string' && !cur.trim())) {
        missing.push(`en.${item.path}`);
      } else if (item.type === 'array' && (!Array.isArray(cur) || cur.length === 0)) {
        missing.push(`en.${item.path} (empty/non-array)`);
      }
    }
  }
  assert.deepEqual(missing, [], `[FAIL_UNTIL_M5] Missing en i18n keys in branding.js: ${missing.join(', ')}`);
});

test('T1-F12-04: [FAIL_UNTIL_M5] docs/wechat/LICENSES.md and about page accurately document all bundled packages', () => {
  const licensesMd = fs.readFileSync(path.join(ROOT, 'docs', 'wechat', 'LICENSES.md'), 'utf8');
  const branding = require(path.join(MP, 'config', 'branding.js'));
  const aboutText = JSON.stringify(branding.about || {});

  for (const required of ['Dolce', 'MIT', '0BSD', 'CC BY 3.0', 'CC0', 'fflate']) {
    assert.ok(licensesMd.includes(required), `LICENSES.md missing ${required}`);
    assert.ok(aboutText.includes(required), `branding.about missing ${required}`);
  }

  // If subpackages/score bundles pdf-lib or SMuFL/Bravura paths, LICENSES.md & about must accurately reflect them
  const scoreSubpkgDir = path.join(MP, 'subpackages', 'score');
  if (fs.existsSync(path.join(scoreSubpkgDir, 'pdflib.js'))) {
    assert.match(licensesMd, /pdf-lib/i, '[FAIL_UNTIL_M5] LICENSES.md must document bundled pdf-lib');
    assert.match(aboutText, /pdf-lib/i, '[FAIL_UNTIL_M5] branding.about must document bundled pdf-lib');
  }
  const omrSubpkgDir = path.join(MP, 'subpackages', 'omr');
  if (!fs.existsSync(omrSubpkgDir)) {
    assert.fail('[FAIL_UNTIL_M5] subpackages/omr not yet integrated for final license audit');
  }
});

test('T1-F12-05: miniprogram/project.config.json never contains committed private AppID leak', () => {
  const headCfg = JSON.parse(git(['show', 'HEAD:miniprogram/project.config.json']));
  assert.equal(headCfg.appid, 'touristappid', 'HEAD project.config.json must stay touristappid');
  const staged = git(['diff', '--cached', '--name-only']).trim().split(/\r?\n/).filter(Boolean);
  assert.ok(!staged.includes('miniprogram/project.config.json'), 'project.config.json must not be staged');
});

test('T2-F12-01: verify-wechat.mjs detects main package > 2 MB overflow in isolated sandbox', () => {
  const sandbox = createSandboxCopy();
  try {
    const bigFile = path.join(sandbox, 'miniprogram', 'data', 'overflow-test.bin');
    fs.writeFileSync(bigFile, Buffer.alloc(2.2 * 1024 * 1024, 0x41));
    const res = runVerifyInSandbox(sandbox);
    assert.equal(res.status, 1, 'verify-wechat.mjs must exit 1 when main package exceeds 2 MB');
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.match(combined, /主包体积/, `Expected 主包体积 failure message, got:\n${combined}`);
  } finally {
    cleanupDir(sandbox);
  }
});

test('T2-F12-02: [FAIL_UNTIL_M5] verify-wechat.mjs detects subpackage > 2 MB overflow in isolated sandbox', () => {
  const sandbox = createSandboxCopy();
  try {
    const appJsonPath = path.join(sandbox, 'miniprogram', 'app.json');
    const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
    const subDir = path.join(sandbox, 'miniprogram', 'subpackages', 'testbig', 'pages', 'stub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'stub.js'), 'Page({});\n');
    fs.writeFileSync(path.join(subDir, 'stub.wxml'), '<view>ok</view>\n');
    fs.writeFileSync(path.join(sandbox, 'miniprogram', 'subpackages', 'testbig', 'huge.bin'), Buffer.alloc(2.2 * 1024 * 1024, 0x42));
    appJson.subpackages = [...(appJson.subpackages || []), { root: 'subpackages/testbig', name: 'testbig', pages: ['pages/stub/stub'] }];
    fs.writeFileSync(appJsonPath, JSON.stringify(appJson, null, 2));

    const res = runVerifyInSandbox(sandbox);
    assert.equal(res.status, 1, `[FAIL_UNTIL_M5] verify-wechat.mjs must exit 1 when a subpackage exceeds 2 MB; stdout:\n${res.stdout}`);
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.match(
      combined,
      /(?:分包[^\n]*testbig[^\n]*(?:体积|超过|上限)|subpackage\b[^\n]*testbig[^\n]*(?:size|limit|exceed))/i,
      `[FAIL_UNTIL_M5] Expected subpackage overflow error, got:\n${combined}`,
    );
  } finally {
    cleanupDir(sandbox);
  }
});

test('T2-F12-03: [FAIL_UNTIL_M5] Incomplete en i18n key parity detected across every section and nested field', () => {
  const brandingPath = path.join(MP, 'config', 'branding.js');
  delete require.cache[require.resolve(brandingPath)];
  const branding = require(brandingPath);
  const sections = ['select', 'importPage', 'omrPage', 'mapping', 'scorePage', 'practice', 'result', 'about', 'shareLanding', 'workbench'];
  const missingSections = sections.filter((s) => !branding.en || !branding.en[s]);
  assert.deepEqual(missingSections, [], `[FAIL_UNTIL_M5] Missing en sections: ${missingSections.join(', ')}`);

  for (const s of sections) {
    for (const k of Object.keys(branding[s])) {
      assert.ok(branding.en[s][k] !== undefined && branding.en[s][k] !== '', `[FAIL_UNTIL_M5] Missing branding.en.${s}.${k}`);
    }
  }
});

test('T2-F12-04: [FAIL_UNTIL_M5] app.js switches cleanly between zh_CN, en-US, and undefined for all pages', () => {
  const enHost = createWxHost({ language: 'en-US' });
  try {
    const enApp = enHost.bootApp();
    const enBranding = enApp.globalData.branding;
    assert.equal(enBranding.select.startPractice, 'Start Practice');
    assert.equal(enBranding.shareLanding.libraryButton, 'Go to Library');
    assert.ok(enBranding.select && enBranding.select.startPractice && !/[\u4e00-\u9fff]/.test(enBranding.select.startPractice),
      '[FAIL_UNTIL_M5] app.js must apply English select strings when language=en-US');
    assert.ok(enBranding.importPage && enBranding.importPage.title && !/[\u4e00-\u9fff]/.test(enBranding.importPage.title),
      '[FAIL_UNTIL_M5] app.js must apply English importPage strings when language=en-US');
    assert.ok(enBranding.omrPage && enBranding.omrPage.title && !/[\u4e00-\u9fff]/.test(enBranding.omrPage.title),
      '[FAIL_UNTIL_M5] app.js must apply English omrPage strings when language=en-US');
    assert.ok(enBranding.mapping && enBranding.mapping.title && !/[\u4e00-\u9fff]/.test(enBranding.mapping.title),
      '[FAIL_UNTIL_M5] app.js must apply English mapping strings when language=en-US');
    assert.ok(enBranding.result && enBranding.result.title && !/[\u4e00-\u9fff]/.test(enBranding.result.title),
      '[FAIL_UNTIL_M5] app.js must apply English result strings when language=en-US');
    assert.ok(enBranding.about && enBranding.about.title && !/[\u4e00-\u9fff]/.test(enBranding.about.title),
      '[FAIL_UNTIL_M5] app.js must apply English about strings when language=en-US');
  } finally {
    enHost.cleanup();
  }

  for (const lang of ['zh_CN', undefined]) {
    const zhHost = createWxHost({ language: lang });
    try {
      if (lang === undefined) {
        zhHost.stub.getAppBaseInfo = () => ({});
      }
      const zhApp = zhHost.bootApp();
      assert.equal(zhApp.globalData.branding.select.startPractice, '进入练唱');
    } finally {
      zhHost.cleanup();
    }
  }
});

test('T2-F12-05: project.config.json AppID leak check across git index and tracked blobs', () => {
  const stageInfo = git(['ls-files', '--stage', 'miniprogram/project.config.json']).trim();
  assert.ok(stageInfo.length > 0, 'miniprogram/project.config.json must remain tracked in index as touristappid template');
  const blobHash = stageInfo.split(/\s+/)[1];
  const blobJson = JSON.parse(git(['cat-file', '-p', blobHash]));
  assert.equal(blobJson.appid, 'touristappid', 'Git index blob for project.config.json must hold touristappid');
  assert.doesNotMatch(JSON.stringify(blobJson), /wx[0-9a-f]{16}/i, 'Index must never hold a real wx AppID');
});

// ============================================================================
// F13: Quality Gate, Verification Integrity & STATUS Hygiene (T1-F13-01..05, T2-F13-01..05)
// ============================================================================

test('T1-F13-01: Full Vitest shared-core suite (npm run typecheck && npm test) passes with 0 failures', () => {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const tc = spawnSync(npmCmd, ['run', 'typecheck'], { cwd: ROOT, encoding: 'utf8', stdio: CHILD_STDIO });
  assert.equal(tc.status, 0, `npm run typecheck failed:\n${tc.stdout}\n${tc.stderr}`);
  const vt = spawnSync(npmCmd, ['test', '--', '--no-file-parallelism'], { cwd: ROOT, encoding: 'utf8', stdio: CHILD_STDIO });
  assert.equal(vt.status, 0, `npm test (vitest) failed:\n${vt.stdout}\n${vt.stderr}`);
});

test('T1-F13-02: Full Mini Program unit/integration suite (npm test --prefix miniprogram) passes', () => {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnWithCapturedOutput(npmCmd, ['test', '--prefix', 'miniprogram'], { cwd: ROOT, env });
  assert.equal(res.status, 0, `npm test --prefix miniprogram failed:\n${res.stdout}\n${res.stderr}`);
  const output = `${res.stdout}\n${res.stderr}`;
  assert.match(output, /fail 0/, `Expected fail 0 in miniprogram tests:\n${output}`);
  assert.match(output, /skipped 0/, `Expected skipped 0 in miniprogram tests:\n${output}`);
});

test('T1-F13-03: All 5 E2E suite files exist, pass node --check, and cover all 152 test IDs', () => {
  const expectedFiles = [
    'r1-r5-r6-hygiene-packaging.test.cjs',
    'r2-pdf-omr.test.cjs',
    'r3-scoreview-pdf.test.cjs',
    'r4-practice-tempo.test.cjs',
    't4-real-world-scenarios.test.cjs',
  ];
  const e2eDir = path.join(ROOT, 'tests', 'wechat', 'e2e');
  let combinedSource = '';
  for (const f of expectedFiles) {
    const full = path.join(e2eDir, f);
    assert.ok(fs.existsSync(full), `[FAIL_UNTIL_M5] Missing E2E test file: ${f}`);
    const chk = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8', stdio: CHILD_STDIO });
    assert.equal(chk.status, 0, `node --check failed for ${f}: ${chk.stderr}`);
    combinedSource += '\n' + fs.readFileSync(full, 'utf8');
  }
  const missingIds = allExpectedE2EIds().filter((id) => !combinedSource.includes(id));
  assert.deepEqual(missingIds, [], `Missing required E2E test IDs across suite: ${missingIds.join(', ')}`);
});

test('T1-F13-04: [FAIL_UNTIL_M5] docs/wechat/LOCAL-CHECK.md regenerates cleanly via verify-wechat.mjs in sandbox', () => {
  const sandbox = createSandboxCopy();
  try {
    const res = runVerifyInSandbox(sandbox);
    assert.equal(res.status, 0, `[FAIL_UNTIL_M5] verify-wechat.mjs failed:\n${res.stdout}\n${res.stderr}`);
    const report = fs.readFileSync(path.join(sandbox, 'docs', 'wechat', 'LOCAL-CHECK.md'), 'utf8');
    assert.match(report, /\|\s*失败\s*\|\s*0\s*\|/, `Expected 失败 | 0 in LOCAL-CHECK.md:\n${report}`);
    assert.match(report, /JS 语法/);
    assert.match(report, /WXML 标签配对/);
  } finally {
    cleanupDir(sandbox);
  }
});

test('T1-F13-05: [FAIL_UNTIL_M5] docs/wechat/STATUS.md records current commits and separates Node/simulator vs physical device', () => {
  const statusMd = fs.readFileSync(path.join(ROOT, 'docs', 'wechat', 'STATUS.md'), 'utf8');
  const headShort = git(['rev-parse', '--short', 'HEAD']).trim();
  assert.ok(
    statusMd.includes(SIMULATOR_COMMIT) || (headShort.length >= 7 && statusMd.includes(headShort)),
    `[FAIL_UNTIL_M5] STATUS.md must reference current commits (${SIMULATOR_COMMIT} or ${headShort})`,
  );
  assert.doesNotMatch(statusMd, /输入提交 `0460dff1`/, '[FAIL_UNTIL_M5] STATUS.md still reflects stale 2026-11-21 0460dff1 baseline');
  assert.doesNotMatch(statusMd, /真机[^|\n]*\|\s*已验证/, 'STATUS.md must never falsely mark physical device acceptance as 已验证');
});

test('T2-F13-01: Assertion integrity: E2E suite uses zero .skip/.only and zero business-module mocks', () => {
  const e2eDir = path.join(ROOT, 'tests', 'wechat', 'e2e');
  const files = fs.readdirSync(e2eDir).filter((f) => f.endsWith('.test.cjs'));
  assert.ok(files.length >= 2, 'Expected E2E test files in tests/wechat/e2e');
  for (const f of files) {
    const src = fs.readFileSync(path.join(e2eDir, f), 'utf8');
    assert.doesNotMatch(src, /^\s*(?:test|it)\s*\.\s*skip\s*\(/m, `${f} must not skip tests`);
    assert.doesNotMatch(src, /^\s*(?:test|it)\s*\([^,\n]+,\s*\{\s*skip\s*:\s*true\b/m, `${f} must not pass skip:true`);
    assert.doesNotMatch(src, /^\s*(?:test|it)\s*\.\s*only\s*\(/m, `${f} must not isolate tests with .only`);
    assert.doesNotMatch(src, /mock\.(?:method|fn)\([^)]*(?:recognize|layoutScore|scorepdf|projectChoir|compilePerformance)/i,
      `${f} must not mock core business logic`);
  }
});

test('T2-F13-02: verify-wechat.mjs detects broken WXML and unregistered route in isolated sandbox', () => {
  const sandbox = createSandboxCopy();
  try {
    const landingWxml = path.join(sandbox, 'miniprogram', 'pages', 'share-landing', 'index.wxml');
    fs.appendFileSync(landingWxml, '\n<view><text>unclosed');
    const landingJs = path.join(sandbox, 'miniprogram', 'pages', 'share-landing', 'index.js');
    fs.appendFileSync(landingJs, "\nfunction __badNav() { wx.navigateTo({ url: '/pages/nonexistent/nonexistent' }); }\n");

    const res = runVerifyInSandbox(sandbox);
    assert.equal(res.status, 1, 'verify-wechat.mjs must fail on broken WXML + unregistered route');
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.match(combined, /WXML 标签配对/);
    assert.match(combined, /跳转目标/);
  } finally {
    cleanupDir(sandbox);
  }
});

test('T2-F13-03: vendor/manifest.json SHA-256 hashes match actual miniprogram/vendor/*.js files and piano/LICENSE.txt exists', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(MP, 'vendor', 'manifest.json'), 'utf8'));
  for (const [name, meta] of Object.entries(manifest.bundles || {})) {
    const bundlePath = path.join(MP, 'vendor', `${name}.js`);
    assert.ok(fs.existsSync(bundlePath), `Missing vendor bundle ${name}.js`);
    assert.equal(sha256File(bundlePath), meta.sha256, `manifest.json sha256 mismatch for ${name}.js`);
  }
  const licensePath = path.join(MP, 'subpackages', 'practice', 'piano', 'LICENSE.txt');
  assert.ok(fs.existsSync(licensePath) && fs.statSync(licensePath).size > 100, 'miniprogram/subpackages/practice/piano/LICENSE.txt must exist and be non-empty');
});

test('T2-F13-04: Performance timing guard: 59-measure 雨后轻风有香 pipeline completes < 2000 ms with 0 layout violations', () => {
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { putSong, removeSong } = require(path.join(MP, 'utils', 'songstore.js'));
  const { buildScoreData } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  const { layoutScore } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorelayout.js'));

  const host = createWxHost();
  try {
    const xml = loadRainMusicXml();
    const t0 = performance.now();
    const model = songFromMusicXml(xml, { fallbackTitle: '雨后轻风有香', source: 'musicxml' });
    const l0 = model.lanes[0];
    const l1 = model.lanes[1] || model.lanes[0];
    const bindings = [
      { role: 'S', partId: l0.partId, staff: l0.staff, voice: l0.voice, name: 'S', confirmed: true, allowUnison: true },
      { role: 'A', partId: l1.partId, staff: l1.staff, voice: l1.voice, name: 'A', confirmed: true, allowUnison: true },
      { role: 'T', partId: l0.partId, staff: l0.staff, voice: l0.voice, name: 'T', confirmed: true, allowUnison: true },
      { role: 'B', partId: l1.partId, staff: l1.staff, voice: l1.voice, name: 'B', confirmed: true, allowUnison: true },
    ];
    const confirmed = confirmMapping(model, bindings);
    putSong(confirmed);
    const data = buildScoreData(confirmed.id);
    const layout = layoutScore(data.roles, { fontSize: 28, viewportWidth: 360 });
    const elapsed = performance.now() - t0;
    removeSong(confirmed.id);

    assert.equal(data.measureCount, 59);
    assert.equal(layout.violations.length, 0, `Expected 0 violations, got ${layout.violations.length}`);
    assert.ok(elapsed < 2000, `59-measure pipeline took ${elapsed.toFixed(1)} ms (budget < 2000 ms)`);
  } finally {
    host.cleanup();
  }
});

test('T2-F13-05: Sandbox helper createSandboxCopy/cleanupDir creates zero persistent files inside repo working tree', () => {
  const before = git(['status', '--porcelain']);
  const sandbox = createSandboxCopy();
  assert.ok(fs.existsSync(path.join(sandbox, 'miniprogram', 'app.json')));
  assert.ok(!sandbox.startsWith(ROOT), 'Sandbox must be created outside repository root');
  cleanupDir(sandbox);
  assert.equal(fs.existsSync(sandbox), false, 'Sandbox must be deleted by cleanupDir');
  const after = git(['status', '--porcelain']);
  assert.equal(after, before, 'Repo working tree status must remain unchanged');
});

// ============================================================================
// Tier 3 Pairwise Integrations in R1/R5/R6 Scope (T3-14, T3-15)
// ============================================================================

test('T3-14: [FAIL_UNTIL_M5] Subpackage boundary: OMR & Score/PDF bundles stay in registered subpackages < 2 MiB, main < 2 MiB', () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(MP, 'app.json'), 'utf8'));
  const subpackages = appJson.subpackages || appJson.subPackages || [];
  const roots = subpackages.map((s) => s.root);
  assert.ok(roots.includes('subpackages/omr'), '[FAIL_UNTIL_M5] app.json must register subpackages/omr');
  assert.ok(roots.includes('subpackages/score'), '[FAIL_UNTIL_M5] app.json must register subpackages/score');
  assert.ok(roots.includes('subpackages/practice'), 'app.json must register subpackages/practice');

  for (const sub of subpackages) {
    const subDir = path.join(MP, sub.root);
    assert.ok(fs.existsSync(subDir), `Registered subpackage directory missing: ${sub.root}`);
    assert.ok(Array.isArray(sub.pages) && sub.pages.length >= 1, `Subpackage ${sub.root} must declare pages`);
    for (const p of sub.pages) {
      assert.ok(fs.existsSync(path.join(subDir, `${p}.js`)), `Missing subpackage page ${sub.root}/${p}.js`);
      assert.ok(fs.existsSync(path.join(subDir, `${p}.wxml`)), `Missing subpackage page ${sub.root}/${p}.wxml`);
    }
  }

  const sandbox = createSandboxCopy();
  try {
    const res = runVerifyInSandbox(sandbox);
    assert.equal(res.status, 0, `verify-wechat.mjs failed:\n${res.stdout}\n${res.stderr}`);
  } finally {
    cleanupDir(sandbox);
  }
});

test('T3-15: [FAIL_UNTIL_M5] Simultaneous repo integrity: vendor manifest + licenses + gitignore + clean commits + verify-wechat', () => {
  // 1) Vendor manifest hashes valid
  const manifest = JSON.parse(fs.readFileSync(path.join(MP, 'vendor', 'manifest.json'), 'utf8'));
  for (const [name, meta] of Object.entries(manifest.bundles || {})) {
    const bundlePath = path.join(MP, 'vendor', `${name}.js`);
    assert.ok(fs.existsSync(bundlePath));
    assert.equal(sha256File(bundlePath), meta.sha256);
  }
  // 2) Gitignore & zero tracked testdata
  assert.equal(git(['ls-files', 'testdata']).trim(), '');
  // 3) project.config.json clean
  const headCfg = JSON.parse(git(['show', 'HEAD:miniprogram/project.config.json']));
  assert.equal(headCfg.appid, 'touristappid');
  assert.ok(!git(['diff', '--cached', '--name-only']).includes('miniprogram/project.config.json'));
  // 4) Commits Chinese & no Co-Authored-By
  const hashes = git(['log', `${BASELINE_ANCHOR}..HEAD`, '--format=%H']).trim().split(/\r?\n/).filter(Boolean);
  for (const h of hashes) {
    assert.match(git(['show', '-s', '--format=%s', h]), /[\u4e00-\u9fff]/);
    assert.doesNotMatch(git(['show', '-s', '--format=%B', h]), /Co-Authored-By:/i);
  }
  // 5) Licenses & subpackages verified via verify-wechat
  const licensesMd = fs.readFileSync(path.join(ROOT, 'docs', 'wechat', 'LICENSES.md'), 'utf8');
  assert.match(licensesMd, /pdf-lib/i, '[FAIL_UNTIL_M5] LICENSES.md must include newly bundled packages (pdf-lib)');
  const sandbox = createSandboxCopy();
  try {
    const res = runVerifyInSandbox(sandbox);
    assert.equal(res.status, 0, `verify-wechat.mjs failed:\n${res.stdout}\n${res.stderr}`);
  } finally {
    cleanupDir(sandbox);
  }
});
