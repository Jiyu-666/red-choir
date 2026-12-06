/**
 * 小程序本地静态自检（不依赖微信开发者工具 / 真机）。
 *
 * 覆盖：JS 语法、JSON 解析、app.json 页面文件、WXML 标签配对、WXML 事件绑定
 * 与页面方法对应、WXML/JS 里的本地资源与 require 路径、页面跳转目标是否注册、
 * 分包隔离、标签栏、包体积、许可文件与品牌文案一致性。
 *
 * 明确不覆盖：微信原生编译、WXML/WXSS 编译器语义、canvas/WebAudio/录音等运行时
 * 能力、字体与分包加载、真机性能。这些仍由 docs/wechat/SPIKE-RESULTS.md 跟踪。
 *
 * 用法：node scripts/verify-wechat.mjs
 * 输出：docs/wechat/LOCAL-CHECK.md（每次复跑覆盖），失败时进程退出码 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MP = path.join(ROOT, 'miniprogram');
const REPORT = path.join(ROOT, 'docs', 'wechat', 'LOCAL-CHECK.md');

const failures = [];
const warnings = [];
const counts = new Map();
const bump = (key, n = 1) => counts.set(key, (counts.get(key) || 0) + n);
const fail = (check, detail) => failures.push({ check, detail });
const warn = (check, detail) => warnings.push({ check, detail });
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function walk(dir, filter) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.DS_Store') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, filter));
    else if (!filter || filter(full)) out.push(full);
  }
  return out;
}

const jsFiles = walk(MP, (p) => p.endsWith('.js'));
const jsonFiles = walk(MP, (p) => p.endsWith('.json'));
const wxmlFiles = walk(MP, (p) => p.endsWith('.wxml'));
const wxssFiles = walk(MP, (p) => p.endsWith('.wxss'));

// 1. JS 语法
for (const file of jsFiles) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status !== 0) fail('JS 语法', `${rel(file)}: ${(r.stderr || '').trim().split('\n')[0]}`);
  else bump('JS 语法');
}

// 2. JSON 解析
const jsonOf = new Map();
for (const file of jsonFiles) {
  try {
    jsonOf.set(file, JSON.parse(fs.readFileSync(file, 'utf8')));
    bump('JSON 解析');
  } catch (err) {
    fail('JSON 解析', `${rel(file)}: ${err.message}`);
  }
}

// 3. app.json 页面注册与页面文件齐备（含分包）
const appJsonFile = path.join(MP, 'app.json');
const appJson = jsonOf.get(appJsonFile) || {};
const pages = appJson.pages || [];
if (!pages.length) fail('app.json', 'pages 为空');
const pageSet = new Set(pages);
const tabPages = new Set();
const tabList = appJson.tabBar?.list;
if (!Array.isArray(tabList) || tabList.length < 2 || tabList.length > 5) {
  fail('tabBar', 'tabBar.list 应包含 2 至 5 个页面');
}
for (const tab of Array.isArray(tabList) ? tabList : []) {
  const pagePath = tab?.pagePath;
  if (!pages.includes(pagePath)) fail('tabBar', '标签页必须在 app.json.pages 注册：' + pagePath);
  else if (tabPages.has(pagePath)) fail('tabBar', '标签页重复：' + pagePath);
  else bump('tabBar');
  tabPages.add(pagePath);
  for (const key of ['iconPath', 'selectedIconPath']) {
    if (!tab || !Object.hasOwn(tab, key)) continue;
    const icon = tab[key];
    if (typeof icon !== 'string' || !isFile(path.join(MP, icon))) {
      fail('tabBar', pagePath + ' 的 ' + key + ' 文件不存在：' + icon);
    } else bump('tabBar');
  }
}
if (!tabPages.has(pages[0])) fail('tabBar', 'app.json.pages[0] 必须位于 tabBar.list');
else bump('tabBar');
for (const page of pages) {
  for (const ext of ['.js', '.wxml']) {
    const p = path.join(MP, page + ext);
    if (!fs.existsSync(p)) fail('页面文件', `缺少 ${rel(p)}`);
    else bump('页面文件');
  }
  for (const ext of ['.wxss', '.json']) {
    if (!fs.existsSync(path.join(MP, page + ext))) warn('页面文件', `${page}${ext} 缺失（可选，页面可用全局样式/默认标题）`);
  }
}
const subpackages = appJson.subpackages || appJson.subPackages || [];
const subRootDirs = new Set();
const subEntries = [];
for (const sub of subpackages) {
  const root = String(sub.root || '').replace(/^\/+|\/+$/g, '');
  const subName = sub.name || root;
  if (!root) {
    fail('分包配置', '存在缺少 root 的分包条目');
    continue;
  }
  const subDir = path.join(MP, root);
  subRootDirs.add(path.resolve(subDir));
  if (!fs.existsSync(subDir)) {
    fail('分包配置', `分包 ${subName}（${root}）目录不存在`);
    continue;
  }
  if (!Array.isArray(sub.pages) || !sub.pages.length) {
    fail('分包配置', `分包 ${subName}（${root}）pages 为空`);
    continue;
  }
  bump('分包配置');
  subEntries.push({ name: subName, root, dir: subDir, pages: sub.pages });
  for (const p of sub.pages) {
    const norm = String(p).replace(/^\/+|\/+$/g, '');
    const fullPage = `${root}/${norm}`;
    pageSet.add(fullPage);
    for (const ext of ['.js', '.wxml']) {
      const fp = path.join(MP, fullPage + ext);
      if (!fs.existsSync(fp)) fail('页面文件', `缺少 ${rel(fp)}`);
      else bump('页面文件');
    }
    for (const ext of ['.wxss', '.json']) {
      if (!fs.existsSync(path.join(MP, fullPage + ext))) warn('页面文件', `${fullPage}${ext} 缺失（可选，页面可用全局样式/默认标题）`);
    }
  }
}
for (const special of ['app.js', 'app.wxss', 'sitemap.json', 'project.config.json']) {
  if (!fs.existsSync(path.join(MP, special))) fail('工程根', `缺少 ${special}`);
  else bump('工程根');
}
const sitemap = appJson.sitemapLocation;
if (sitemap && !fs.existsSync(path.join(MP, sitemap))) fail('app.json', `sitemapLocation 指向的 ${sitemap} 不存在`);

// 4. WXML 标签配对 / 事件绑定 / 本地资源引用
const VOID_TAGS = new Set(['image', 'input', 'icon', 'canvas', 'import', 'include', 'wxs', 'br', 'hr', 'slot']);
function checkWxml(file) {
  const src = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const token = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g;
  let m;
  while ((m = token.exec(src))) {
    const [, closing, tag, attrs, selfClose] = m;
    if (closing) {
      if (VOID_TAGS.has(tag)) continue;
      if (!stack.length || stack[stack.length - 1] !== tag) {
        fail('WXML 标签配对', `${rel(file)}: </${tag}> 与 ${stack.length ? '<' + stack[stack.length - 1] + '>' : '空栈'} 不匹配`);
        return;
      }
      stack.pop();
    } else if (!selfClose && !VOID_TAGS.has(tag)) {
      stack.push(tag);
    }
  }
  if (stack.length) { fail('WXML 标签配对', `${rel(file)}: 未闭合 ${stack.join(', ')}`); return; }
  bump('WXML 标签配对');

  const pageJs = file.replace(/\.wxml$/, '.js');
  const js = fs.existsSync(pageJs) ? fs.readFileSync(pageJs, 'utf8') : '';
  const handlers = new Set();
  const event = /\b(?:bind|catch|capture-bind|capture-catch):?[a-zA-Z]+\s*=\s*"([A-Za-z_$][\w$]*)"/g;
  while ((m = event.exec(src))) handlers.add(m[1]);
  for (const h of handlers) {
    if (!new RegExp(`\\b${h}\\s*\\(`).test(js) && !new RegExp(`\\b${h}\\s*:`).test(js)) {
      fail('WXML 事件绑定', `${rel(file)}: ${h} 在 ${rel(pageJs)} 中未定义`);
    } else bump('WXML 事件绑定');
  }

  const asset = /\b(?:src|url)\s*=\s*"([^"{}]+\.(?:png|jpg|jpeg|svg|wxml|wxss|wxs|js))"/g;
  while ((m = asset.exec(src))) {
    const value = m[1];
    const p = value.startsWith('/') ? path.join(MP, value.slice(1)) : path.resolve(path.dirname(file), value);
    if (!fs.existsSync(p)) fail('WXML 资源', `${rel(file)}: ${value} 不存在`);
    else bump('WXML 资源');
  }
}
for (const file of wxmlFiles) checkWxml(file);

// 5. JS require 路径与分包隔离
function isFile(file) {
  return fs.existsSync(file) && fs.statSync(file).isFile();
}

function subpackageOf(file) {
  for (const subDir of subRootDirs) {
    if (file === subDir || file.startsWith(subDir + path.sep)) return subDir;
  }
  return null;
}

for (const file of jsFiles) {
  const src = fs.readFileSync(file, 'utf8');
  const req = /\brequire\s*(\.\s*async)?\s*\(\s*(['"])([./][^'"\r\n]+)\2\s*\)/g;
  for (const [, async, , spec] of src.matchAll(req)) {
    const target = spec.startsWith('/') ? path.join(MP, spec) : path.resolve(path.dirname(file), spec);
    const found = [target, target + '.js', path.join(target, 'index.js')].find(isFile);
    const check = async ? 'require.async 路径' : 'require 路径';
    if (!found) {
      fail(check, `${rel(file)}: ${spec} 不存在`);
      continue;
    }
    bump(check);
    if (!async) {
      const destination = subpackageOf(found);
      if (destination && destination !== subpackageOf(file)) {
        fail('分包隔离', `${rel(file)}: 禁止跨包静态 require ${spec}（请改用 require.async）`);
      } else bump('分包隔离');
    }
  }
}

// 6. 页面跳转目标与标签页导航
function checkNavigation(file, url, method) {
  const [route] = url.split('?');
  const target = (route.startsWith('/') ? route.slice(1)
    : path.relative(MP, path.resolve(path.dirname(file), route))).replace(/\/$/, '');
  if (/^(pages|subpackages)\//.test(target)) {
    if (!pageSet.has(target)) fail('跳转目标', `${rel(file)}: ${target} 未在 app.json 注册`);
    else bump('跳转目标');
  }
  if (tabPages.has(target) && method && method !== 'switchTab') {
    fail('tabBar 跳转', `${rel(file)}: ${target} 必须使用 switchTab`);
  }
  if (method === 'switchTab') {
    if (url.includes('?')) fail('tabBar 跳转', `${rel(file)}: switchTab 不允许查询参数（${url}）`);
    if (!tabPages.has(target)) fail('tabBar 跳转', `${rel(file)}: switchTab 目标 ${target} 不在 tabBar.list`);
    else if (!url.includes('?')) bump('tabBar 跳转');
  }
}

for (const file of jsFiles) {
  const src = fs.readFileSync(file, 'utf8');
  const url = /(?:\bwx\s*\.\s*(navigateTo|redirectTo|switchTab|reLaunch)\s*\(\s*\{[^{}]*?)?(?:\burl|['"]url['"])\s*:\s*(['"`])([^'"`\r\n]*)\2/g;
  for (const [, method, , value] of src.matchAll(url)) checkNavigation(file, value, method);
}
for (const file of wxmlFiles) {
  const src = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  for (const [, attrs] of src.matchAll(/<navigator\b([^>]*)>/g)) {
    const url = /\surl\s*=\s*(['"])([^'"{}]+)\1/.exec(attrs)?.[2];
    if (!url) continue;
    const method = /\sopen-type\s*=\s*(['"])([^'"]+)\1/.exec(attrs)?.[2] || 'navigate';
    checkNavigation(file, url, method);
  }
}

// 7. 页面 json 的组件与标题
for (const file of jsonFiles) {
  const data = jsonOf.get(file);
  if (!data) continue;
  const comps = data.usingComponents || {};
  for (const [name, spec] of Object.entries(comps)) {
    const p = spec.startsWith('/') ? path.join(MP, spec.slice(1)) : path.resolve(path.dirname(file), spec);
    if (!fs.existsSync(p + '.js') && !fs.existsSync(p + '.wxml') && !fs.existsSync(p)) {
      fail('自定义组件', `${rel(file)}: ${name} → ${spec} 不存在`);
    } else bump('自定义组件');
  }
}

// 8. 主包、分包与总包体积（主包 < 2 MiB，单分包 < 2 MiB，总包 <= 30 MiB）
const MAIN_LIMIT_BYTES = 2 * 1024 * 1024;
const SUB_LIMIT_BYTES = 2 * 1024 * 1024;
const TOTAL_LIMIT_BYTES = 30 * 1024 * 1024;

function walkFiles(dir, skipDirs = null) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.DS_Store') continue;
    const full = path.join(dir, entry.name);
    if (skipDirs && skipDirs.has(path.resolve(full))) continue;
    if (entry.isDirectory()) out.push(...walkFiles(full, skipDirs));
    else out.push(full);
  }
  return out;
}

let mainBytes = 0;
for (const file of walkFiles(MP, subRootDirs)) mainBytes += fs.statSync(file).size;
const mainMb = mainBytes / 1024 / 1024;
if (mainBytes >= MAIN_LIMIT_BYTES) fail('主包体积', `${mainBytes} B，须小于 ${MAIN_LIMIT_BYTES} B`);
else bump('主包体积');

const subReports = [];
let totalSubBytes = 0;
for (const sub of subEntries) {
  let subBytes = 0;
  for (const file of walkFiles(sub.dir)) subBytes += fs.statSync(file).size;
  totalSubBytes += subBytes;
  const subMb = subBytes / 1024 / 1024;
  if (subBytes >= SUB_LIMIT_BYTES) {
    fail('分包体积', `分包 ${sub.name}（${sub.root}）体积 ${subBytes} B，须小于 ${SUB_LIMIT_BYTES} B`);
  } else bump('分包体积');
  subReports.push({ name: sub.name, root: sub.root, bytes: subBytes, mb: subMb, pages: sub.pages.length });
}

const totalBytes = mainBytes + totalSubBytes;
const totalMb = totalBytes / 1024 / 1024;
if (totalBytes > TOTAL_LIMIT_BYTES) fail('总包体积', `${totalMb.toFixed(2)} MB 超过 30 MB 上限`);
else bump('总包体积');

// 9. 许可与品牌一致性
const license = path.join(MP, 'subpackages', 'practice', 'piano', 'LICENSE.txt');
if (!fs.existsSync(license)) fail('许可', `缺少 ${rel(license)}`);
else bump('许可');
const brandingSrc = fs.readFileSync(path.join(MP, 'config', 'branding.js'), 'utf8');
const appNameMatch = /appName\s*:\s*'([^']+)'/.exec(brandingSrc);
if (!appNameMatch) fail('品牌文案', 'branding.js 未找到 appName');
else if (appNameMatch[1] !== appJson.window?.navigationBarTitleText) {
  fail('品牌文案', `branding.appName=${appNameMatch[1]} 与 app.json 标题=${appJson.window?.navigationBarTitleText} 不一致`);
} else bump('品牌文案');

const projectConfig = jsonOf.get(path.join(MP, 'project.config.json')) || {};
if (projectConfig.appid === 'touristappid' || !projectConfig.appid) {
  warn('工程配置', 'project.config.json 仍是 touristappid；仅用于本地游客调试，真机预览、上传与提审需要真实 AppID');
}

// 微信开发者工具 CLI 只按官方默认位置判断存在性，不启动任何进程（Skill 约定）
const IDE_CLI = [
  '/Applications/wechatwebdevtools.app/Contents/MacOS/cli',
  path.join(process.env.HOME || '', 'Applications', 'wechatwebdevtools.app', 'Contents', 'MacOS', 'cli'),
];
const ideFound = IDE_CLI.some((p) => fs.existsSync(p));
if (!ideFound) {
  warn('IDE', '未检测到微信开发者工具 CLI（/Applications 与 ~/Applications 默认位置）；未执行原生编译、模拟器与真机调试');
}

// 10. 报告
const checks = ['JS 语法', 'JSON 解析', '页面文件', '工程根', '分包配置', 'WXML 标签配对', 'WXML 事件绑定',
  'WXML 资源', 'require 路径', 'require.async 路径', '分包隔离', 'tabBar', 'tabBar 跳转', '跳转目标', '自定义组件', '主包体积', '分包体积', '总包体积', '许可', '品牌文案'];
const subPageTotal = subReports.reduce((n, s) => n + s.pages, 0);
const lines = [
  '# 小程序本地静态自检报告',
  '',
  '> 由 `node scripts/verify-wechat.mjs` 生成，每次复跑覆盖本文件。',
  `> 生成时间：${new Date().toISOString()}`,
  '> **范围声明**：这是源码与配置的静态检查，**不等于**微信开发者工具原生编译、模拟器运行、真机运行或性能验证；后者见 `SPIKE-RESULTS.md` 与 `RUNNING.md` 的真机清单，当前仍未执行。',
  '',
  '## 结果总览',
  '',
  `| 项 | 结果 |`,
  `| --- | --- |`,
  `| 检查通过项 | ${checks.reduce((n, k) => n + (counts.get(k) || 0), 0)} |`,
  `| 失败 | ${failures.length} |`,
  `| 警告（外部条件 / 可选文件） | ${warnings.length} |`,
  `| 主包体积（不含已注册分包） | ${mainBytes} B (${mainMb.toFixed(2)} MiB) / < 2 MiB |`,
  `| 分包数 / 分包总体积 | ${subReports.length} 个 / ${(totalSubBytes / 1024 / 1024).toFixed(2)} MiB |`,
  `| 总包体积（主包 + 全部分包） | ${totalMb.toFixed(2)} MiB / 30 MiB |`,
  `| JS / JSON / WXML / WXSS 文件数 | ${jsFiles.length} / ${jsonFiles.length} / ${wxmlFiles.length} / ${wxssFiles.length} |`,
  `| app.json 注册页面数 | ${pages.length}（主包）+ ${subPageTotal}（分包） |`,
  '',
  '## 分包体积明细',
  '',
  '| 分包名称 | 根目录 | 页面数 | 体积 |',
  '| --- | --- | --- | --- |',
  ...subReports.map((s) => `| ${s.name} | \`${s.root}\` | ${s.pages} | ${s.bytes} B (${s.mb.toFixed(2)} MiB) / < 2 MiB |`),
  ...(subReports.length ? [] : ['| （无已注册分包） | - | 0 | 0.00 MiB / < 2 MiB |']),
  '',
  '| 检查项 | 通过数 | 失败数 |',
  '| --- | --- | --- |',
];
for (const k of checks) {
  lines.push(`| ${k} | ${counts.get(k) || 0} | ${failures.filter((f) => f.check === k).length} |`);
}
lines.push('', '## 失败明细', '');
if (failures.length) {
  for (const f of failures) lines.push(`- **${f.check}**：${f.detail}`);
} else lines.push('无。', '');
lines.push('## 警告（未覆盖 / 外部条件）', '');
for (const w of warnings) lines.push(`- **${w.check}**：${w.detail}`);
lines.push('- **运行时能力**：录音 PCM 帧、WebAudio MP3 解码、`canvas type="2d"` 同层渲染与滚动、`wx.loadFontFace`、`WXWebAssembly` 外部 `.wasm`、分包与下载域名、真机音频延迟，静态检查均无法判定，状态见 `SPIKE-RESULTS.md`。');
lines.push(`- **原生编译**：${ideFound ? '已检测到微信开发者工具 CLI，但本脚本不会启动 IDE；编译/模拟器/真机调试需另行执行。' : '未检测到微信开发者工具 CLI，未执行 WXML/WXSS 编译、模拟器与真机调试。'}`);
lines.push('', '## 复跑', '', '```bash', 'node scripts/verify-wechat.mjs', 'node --test "tests/wechat/*.test.cjs"', 'npm test', '```', '');
fs.writeFileSync(REPORT, lines.join('\n') + '\n', 'utf8');

console.log(`静态自检：通过 ${checks.reduce((n, k) => n + (counts.get(k) || 0), 0)} 项，失败 ${failures.length} 项，警告 ${warnings.length} 项，主包 ${mainMb.toFixed(2)} MiB (${mainBytes} B)，分包 ${subReports.length} 个，总包 ${totalMb.toFixed(2)} MiB`);
for (const sub of subReports) console.log(`  ${sub.name}：${sub.mb.toFixed(2)} MiB (${sub.bytes} B)`);
for (const f of failures) console.log(`  FAIL ${f.check}: ${f.detail}`);
console.log(`报告：${rel(REPORT)}`);
process.exit(failures.length ? 1 : 0);
