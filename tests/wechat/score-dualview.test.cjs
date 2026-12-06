/**
 * M3 五线谱／混排双视图排版与渲染测试（node:test）：
 * 验证同一 ScoreDoc 切换五线谱/混排、完整音乐语义保留、缺 <clef> 默认 G/2、
 * 窄屏（360px/280px）重排、分页与长谱滚动、Canvas 2D SMuFL 矢量路径绘制、
 * 未确认/失效映射拦截、双语 UI 与 { songId, role, bpm } 交接。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const PAGE = path.join(MP, 'subpackages', 'score', 'workbench', 'workbench.js');
const branding = require(path.join(MP, 'config', 'branding.js'));

const { buildFullScoreSource } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
const { layoutFullScore, checkPageOverlaps, getScoreCoreSync } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorelayout.js'));
const { renderPageToCanvas, renderVisibleFull } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scorerender.js'));
const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));

const RICH_SATB_PIANO_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtd/partwise.dtd">
<score-partwise version="3.1">
  <work><work-title>双视图语义测试曲</work-title></work>
  <part-list>
    <score-part id="P1"><part-name>Soprano</part-name><part-abbreviation>S</part-abbreviation></score-part>
    <score-part id="P2"><part-name>Alto</part-name><part-abbreviation>A</part-abbreviation></score-part>
    <score-part id="P3"><part-name>Tenor</part-name><part-abbreviation>T</part-abbreviation></score-part>
    <score-part id="P4"><part-name>Bass</part-name><part-abbreviation>B</part-abbreviation></score-part>
    <score-part id="P5"><part-name>Piano</part-name><part-abbreviation>Pno.</part-abbreviation></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>
      <attributes>
        <divisions>2</divisions>
        <key><fifths>2</fifths></key>
        <time><beats>4</beats><beat-type>4</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
      </attributes>
      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>88</per-minute></metronome></direction-type><sound tempo="88"/></direction>
      <direction placement="below"><direction-type><dynamics><f/></dynamics></direction-type></direction>
      <note>
        <pitch><step>F</step><alter>1</alter><octave>5</octave></pitch><duration>2</duration><type>quarter</type>
        <notations><slur type="start" number="1"/></notations>
        <lyric number="1"><text>春</text></lyric>
      </note>
      <note>
        <pitch><step>G</step><alter>1</alter><octave>5</octave></pitch><duration>2</duration><type>quarter</type><accidental>sharp</accidental>
        <notations><slur type="stop" number="1"/></notations>
        <lyric number="1"><text>风</text></lyric>
      </note>
      <note><rest/><duration>2</duration><type>quarter</type></note>
      <note>
        <pitch><step>A</step><octave>5</octave></pitch><duration>2</duration><type>quarter</type>
        <tie type="start"/><notations><tied type="start"/></notations>
        <lyric number="1"><text>吹</text></lyric>
      </note>
    </measure>
    <measure number="2">
      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>112</per-minute></metronome></direction-type><sound tempo="112"/></direction>
      <note>
        <pitch><step>A</step><octave>5</octave></pitch><duration>4</duration><type>half</type>
        <tie type="stop"/><notations><tied type="stop"/></notations>
        <lyric number="1"><text>暖</text></lyric>
      </note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration><type>half</type><lyric number="1"><text>花</text></lyric></note>
      <barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>
    </measure>
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>2</divisions><key><fifths>2</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><type>half</type><lyric number="1"><text>春</text></lyric></note>
      <note><rest/><duration>4</duration><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>8</duration><type>whole</type><lyric number="1"><text>暖</text></lyric></note>
    </measure>
  </part>
  <part id="P3">
    <measure number="1">
      <attributes><divisions>2</divisions><key><fifths>2</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line><clef-octave-change>-1</clef-octave-change></clef></attributes>
      <note><pitch><step>A</step><octave>3</octave></pitch><duration>4</duration><type>half</type></note>
      <note><pitch><step>B</step><octave>3</octave></pitch><duration>4</duration><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>A</step><octave>3</octave></pitch><duration>8</duration><type>whole</type></note>
    </measure>
  </part>
  <part id="P4">
    <measure number="1">
      <attributes><divisions>2</divisions><key><fifths>2</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>
      <note><pitch><step>D</step><octave>3</octave></pitch><duration>8</duration><type>whole</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>A</step><octave>2</octave></pitch><duration>8</duration><type>whole</type></note>
    </measure>
  </part>
  <part id="P5">
    <measure number="1">
      <attributes><divisions>2</divisions><key><fifths>2</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves>
        <clef number="1"><sign>G</sign><line>2</line></clef>
        <clef number="2"><sign>F</sign><line>4</line></clef>
      </attributes>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>8</duration><type>whole</type><voice>1</voice><staff>1</staff></note>
      <backup><duration>8</duration></backup>
      <note><pitch><step>D</step><octave>2</octave></pitch><duration>8</duration><type>whole</type><voice>2</voice><staff>2</staff></note>
    </measure>
    <measure number="2">
      <note><pitch><step>A</step><octave>3</octave></pitch><duration>8</duration><type>whole</type><voice>1</voice><staff>1</staff></note>
      <backup><duration>8</duration></backup>
      <note><pitch><step>A</step><octave>2</octave></pitch><duration>8</duration><type>whole</type><voice>2</voice><staff>2</staff></note>
    </measure>
  </part>
</score-partwise>`;

const NO_CLEF_XML = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <work><work-title>无谱号默认高音谱号测试</work-title></work>
  <part-list>
    <score-part id="P1"><part-name>Part 1</part-name></score-part>
    <score-part id="P2"><part-name>Part 2</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><key><fifths>1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><type>half</type><lyric number="1"><text>山</text></lyric></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><type>half</type><lyric number="1"><text>青</text></lyric></note>
    </measure>
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>1</divisions><key><fifths>1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><type>whole</type><lyric number="1"><text>水</text></lyric></note>
    </measure>
  </part>
</score-partwise>`;

function fakeCanvas2d() {
  const calls = [];
  const ctx = {
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    font: '10px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
  };
  for (const m of [
    'save', 'restore', 'clearRect', 'translate', 'scale',
    'beginPath', 'moveTo', 'lineTo', 'bezierCurveTo', 'closePath',
    'stroke', 'fill', 'arc', 'fillRect', 'fillText',
  ]) {
    ctx[m] = (...args) => { calls.push({ m, args }); };
  }
  return { ctx, calls };
}

function withSongStorage(model, fn) {
  const prev = global.wx;
  global.wx = {
    getStorageSync: (key) => (key === 'song:' + model.id ? { fileBacked: false, model } : null),
  };
  try {
    return fn();
  } finally {
    global.wx = prev;
  }
}

function loadScoreviewPage(wxStub, customBranding) {
  let captured = null;
  global.wx = new Proxy(wxStub || {}, {
    get(target, prop) { return prop in target ? target[prop] : undefined; },
  });
  global.getApp = () => ({ globalData: { branding: customBranding || branding } });
  global.Page = (config) => { captured = config; };
  delete require.cache[require.resolve(PAGE)];
  require(PAGE);
  const page = Object.create(captured);
  page.data = JSON.parse(JSON.stringify(captured.data));
  page.setData = function setData(patch, callback) { Object.assign(this.data, patch); callback?.(); };
  return page;
}

function collectPageTextsAndGlyphs(core, page) {
  const texts = [];
  const glyphs = new Set();
  let lines = 0;
  let paths = 0;
  core.walkPageItem(page.root, null, {
    descend: () => null,
    line: () => { lines += 1; },
    path: () => { paths += 1; },
    text: (it) => {
      if (it.font && (it.font.family === 'Bravura' || it.font.family === 'Bravura Text')) {
        for (const ch of it.text) glyphs.add(ch.codePointAt(0).toString(16));
      } else if (it.text) {
        texts.push(it.text);
      }
    },
  });
  return { texts, glyphs, lines, paths };
}

test('同一 ScoreDoc 切换五线谱(staff)与混排(mixed)双视图并保留完整语义', () => {
  const core = getScoreCoreSync();
  assert.ok(core, 'subpackages/score/layout.js 应可在 Node 测试中加载');

  const model = songFromMusicXml(RICH_SATB_PIANO_XML, { source: 'musicxml' });
  const bindings = ['S', 'A', 'T', 'B'].map((role, idx) => ({
    role,
    partId: `P${idx + 1}`,
    staff: 1,
    voice: 1,
    name: role,
    confirmed: true,
  }));
  const confirmed = confirmMapping(model, bindings);

  withSongStorage(confirmed, () => {
    const choirSrc = buildFullScoreSource(confirmed.id, { partScope: 'choir' });
    assert.equal(choirSrc.hasExtraParts, true, '含钢琴声部时应标识 hasExtraParts');

    const staff = layoutFullScore(choirSrc, { view: 'staff', viewportWidth: 360 });
    const mixed = layoutFullScore(choirSrc, { view: 'mixed', viewportWidth: 360 });
    assert.deepEqual(staff.overlaps, [], '五线谱视图不得重叠');
    assert.deepEqual(mixed.overlaps, [], '混排视图不得重叠');
    assert.ok(mixed.contentHeight > staff.contentHeight, '混排叠简谱层高度应高于纯五线谱');

    const staffDump = collectPageTextsAndGlyphs(core, staff.pages[0]);
    const mixedDump = collectPageTextsAndGlyphs(core, mixed.pages[0]);

    // 谱号 G(e050), F(e062), G8vb(e052), 升号(e262), 休止(e4e5), 力度 f(e522), 反复点(e044), 拍号 4(e084)
    for (const hex of ['e050', 'e062', 'e052', 'e262', 'e4e5', 'e522', 'e044', 'e084']) {
      assert.ok(staffDump.glyphs.has(hex), `五线谱缺少 SMuFL 字形 0x${hex}`);
      assert.ok(mixedDump.glyphs.has(hex), `混排缺少 SMuFL 字形 0x${hex}`);
    }
    assert.ok(staffDump.paths > 0, '延音线/连线/符杠应产生矢量曲线或路径');
    assert.ok(staffDump.texts.some((t) => t.includes('春')), '五线谱必须保留中文歌词');
    assert.ok(mixedDump.texts.some((t) => /^[1-7]$/.test(t)), '混排必须叠加简谱音高数字');

    // 原谱全声部视图包含钢琴大括号 (0xe000)
    const fullSrc = buildFullScoreSource(confirmed.id, { partScope: 'source' });
    const withPiano = layoutFullScore(fullSrc, { view: 'staff', viewportWidth: 595.28, heightPt: 841.89 });
    assert.deepEqual(withPiano.overlaps, []);
    const pianoDump = collectPageTextsAndGlyphs(core, withPiano.pages[0]);
    assert.ok(pianoDump.glyphs.has('e000'), 'SATB+钢琴全谱视图应绘制钢琴大括号 0xe000');

    // Canvas 2D 矢量绘制不依赖 wx.loadFontFace
    const fake = fakeCanvas2d();
    const stat = renderPageToCanvas(fake.ctx, mixed.pages[0], { highlightRole: 'A' });
    assert.ok(stat.lines > 0 && stat.smuflGlyphs > 0 && stat.texts > 0);
    assert.ok(fake.calls.some((c) => c.m === 'bezierCurveTo'), 'SMuFL 与连线必须输出三次贝塞尔路径');
  });
});

test('缺少 <clef> 标签的 MusicXML 自动回落默认 G/2 高音谱号', () => {
  const core = getScoreCoreSync();
  const model = songFromMusicXml(NO_CLEF_XML, { source: 'musicxml' });
  const bindings = ['S', 'A', 'T', 'B'].map((role, idx) => ({
    role,
    partId: idx < 2 ? 'P1' : 'P2',
    staff: 1,
    voice: 1,
    name: role,
    confirmed: true,
    allowUnison: true,
  }));
  const confirmed = confirmMapping(model, bindings);

  withSongStorage(confirmed, () => {
    const src = buildFullScoreSource(confirmed.id);
    const laid = layoutFullScore(src, { view: 'mixed', viewportWidth: 360 });
    assert.deepEqual(laid.overlaps, []);
    const dump = collectPageTextsAndGlyphs(core, laid.pages[0]);
    assert.ok(dump.glyphs.has('e050'), '缺 <clef> 时必须默认渲染 G/2 高音谱号 (0xe050)');
    assert.ok(dump.glyphs.has('e262'), '1 个升号调号 (fifths=1) 必须渲染升号');
  });
});

test('未确认或修订号过期的映射必须 fail-closed 拦截', () => {
  const model = songFromMusicXml(NO_CLEF_XML, { source: 'musicxml' });
  withSongStorage(model, () => {
    assert.throws(() => buildFullScoreSource(model.id), (err) => err.code === 'SCORE_MAPPING_REQUIRED');
  });

  const bindings = ['S', 'A', 'T', 'B'].map((role, idx) => ({
    role,
    partId: idx < 2 ? 'P1' : 'P2',
    staff: 1,
    voice: 1,
    name: role,
    confirmed: true,
    allowUnison: true,
  }));
  const stale = confirmMapping(model, bindings);
  stale.mapping.revision = '0'.repeat(64);
  withSongStorage(stale, () => {
    assert.throws(() => buildFullScoreSource(stale.id), (err) => err.code === 'SCORE_MAPPING_REQUIRED');
  });
});

test('窄屏 (360px/280px) 重排、分页浏览、view 切换与 bpm 交接', () => {
  const rec = fakeCanvas2d();
  const node = { width: 0, height: 0, getContext: () => rec.ctx };
  const navCalls = [];
  const page = loadScoreviewPage({
    getWindowInfo: () => ({ windowWidth: 360, windowHeight: 640, pixelRatio: 2 }),
    createSelectorQuery: () => ({
      in() { return this; },
      select() { return this; },
      fields() { return this; },
      exec(cb) { cb([{ node, width: 360, height: 490 }]); },
    }),
    navigateTo: (arg) => navCalls.push(arg),
  });

  page.onLoad({ songId: 'demo-satb-warmup', role: 'A', bpm: '104' });
  assert.equal(page.data.view, 'mixed');
  assert.equal(page.data.violations, 0);
  const mixedHeight = page.data.contentHeight;

  // 切换到五线谱视图
  page.handleViewChange({ currentTarget: { dataset: { view: 'staff' } } });
  assert.equal(page.data.view, 'staff');
  assert.equal(page.data.violations, 0);
  assert.ok(page.data.contentHeight < mixedHeight, '五线谱视图应比混排视图更紧凑');

  // 切回混排并开启分页模式
  page.handleViewChange({ currentTarget: { dataset: { view: 'mixed' } } });
  page.handlePageModeToggle();
  assert.equal(page.data.pageMode, 'paged');
  assert.ok(page.data.pageCount >= 1);

  page.handlePractice();
  assert.equal(page.data.mode, 'practice');
  assert.equal(page.data.songId, 'demo-satb-warmup');
  assert.equal(page.role, 'A');
  assert.equal(page.data.bpm, 104);
  assert.deepEqual(navCalls, []);

  // 280px 超窄屏下重排系统数 >= 360px 且零重叠
  const narrowSrc = buildFullScoreSource('demo-satb-warmup');
  const w360 = layoutFullScore(narrowSrc, { view: 'mixed', viewportWidth: 360 });
  const w280 = layoutFullScore(narrowSrc, { view: 'mixed', viewportWidth: 280 });
  assert.deepEqual(w360.overlaps, []);
  assert.deepEqual(w280.overlaps, []);
  assert.ok(w280.placed.length >= w360.placed.length);
  assert.ok(checkPageOverlaps(w280.placed).length === 0);
});

test('英文语言环境下 scoreview 控件使用英文标签，无硬编码中文', () => {
  const enBranding = {
    ...branding,
    scorePage: { ...branding.scorePage, ...branding.en.scorePage },
  };
  const page = loadScoreviewPage({
    getAppBaseInfo: () => ({ language: 'en' }),
  }, enBranding);
  page.onLoad({ songId: 'demo-satb-warmup' });
  assert.equal(page.data.ui.viewStaff, 'Staff');
  assert.equal(page.data.ui.viewMixed, 'Mixed');
  assert.equal(page.data.ui.exportPdf, 'Export PDF');

  const pageEnUs = loadScoreviewPage({
    getAppBaseInfo: () => ({ language: 'en_US' }),
  }, { home: { startButton: '选择曲目' } });
  pageEnUs.onLoad({ songId: 'demo-satb-warmup' });
  assert.equal(pageEnUs.data.ui.viewStaff, 'Staff');
  assert.equal(pageEnUs.data.ui.viewMixed, 'Mixed');
  assert.equal(pageEnUs.data.ui.exportPdf, 'Export PDF');
});

function collectHeaderBounds(core, result) {
  let minX = Infinity;
  let maxX = -Infinity;
  for (const pg of result.pages) {
    const k = (pg.geometry && pg.geometry.ptPerUnit) || result.scaling || 1;
    core.walkPageItem(pg.root, [k, 0, 0, k, 0, 0], {
      descend(it, parent) {
        const a = it.matrix && it.matrix.mat ? it.matrix.mat : [1, 0, 0, 0, 1, 0];
        return [
          parent[0] * a[0] + parent[2] * a[3],
          parent[1] * a[0] + parent[3] * a[3],
          parent[0] * a[1] + parent[2] * a[4],
          parent[1] * a[1] + parent[3] * a[4],
          parent[0] * a[2] + parent[2] * a[5] + parent[4],
          parent[1] * a[2] + parent[3] * a[5] + parent[5],
        ];
      },
      text(it, m) {
        if (!it.ident || it.ident.kind !== 'header' || !it.text) return;
        const scale = Math.hypot(m[0], m[1]) || 1;
        const x0 = m[4];
        const w = (it.font && typeof it.font.measureText === 'function' ? it.font.measureText(it.text) : 0) * scale;
        minX = Math.min(minX, x0);
        maxX = Math.max(maxX, x0 + w);
      },
    });
  }
  return { minX, maxX };
}

test('存在未解决歧义 hasAmbiguity 时必须 fail-closed 拦截谱面与布局', () => {
  const { buildScoreData } = require(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  const model = songFromMusicXml(NO_CLEF_XML, { source: 'musicxml' });
  const bindings = ['S', 'A', 'T', 'B'].map((role, idx) => ({
    role,
    partId: idx < 2 ? 'P1' : 'P2',
    staff: 1,
    voice: 1,
    name: role,
    confirmed: true,
    allowUnison: true,
  }));
  const confirmed = confirmMapping(model, bindings);

  const ambDirect = { ...confirmed, hasAmbiguity: true };
  withSongStorage(ambDirect, () => {
    assert.throws(() => buildScoreData(ambDirect.id), (err) => err.code === 'SCORE_AMBIGUITY_REQUIRED');
    assert.throws(() => buildFullScoreSource(ambDirect.id), (err) => err.code === 'SCORE_AMBIGUITY_REQUIRED');
  });

  const ambMeta = { ...confirmed, meta: { hasAmbiguity: true } };
  const page = loadScoreviewPage({
    getStorageSync: (key) => (key === 'song:' + ambMeta.id ? { fileBacked: false, model: ambMeta } : null),
  });
  assert.doesNotThrow(() => page.onLoad({ songId: ambMeta.id }));
  assert.equal(page.data.fallback, true);
  assert.equal(page.data.fallbackSystems.length, 0);
  assert.ok(page.data.notice.length > 0);
});

test('跨三行以上长连音线（>=3 systems slur）与超窄屏长标题在全矩阵下零崩溃、零重叠、不越界', () => {
  const core = getScoreCoreSync();
  const measures = [];
  for (let m = 1; m <= 10; m++) {
    const attrs = m === 1
      ? '<attributes><divisions>1</divisions><key><fifths>1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>'
      : '';
    const sStart = m === 1 ? '<notations><slur type="start" number="1"/></notations>' : '';
    const sStop = m === 10 ? '<notations><slur type="stop" number="1"/></notations>' : '';
    measures.push(`<measure number="${m}">${attrs}
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><type>half</type>${m === 1 ? sStart : ''}<lyric number="1"><text>风</text></lyric></note>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>2</duration><type>half</type>${m === 10 ? sStop : ''}<lyric number="1"><text>香</text></lyric></note>
    </measure>`);
  }
  const longSlurXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <work><work-title>四声部练习曲 · 超长窄屏居中标题回归测试 SATB Long Title</work-title></work>
  <part-list>
    <score-part id="P1"><part-name>Soprano</part-name></score-part>
    <score-part id="P2"><part-name>Alto</part-name></score-part>
  </part-list>
  <part id="P1">${measures.join('\n')}</part>
  <part id="P2">${measures.join('\n').replace(/<notations>[\s\S]*?<\/notations>/g, '').replace(/<octave>4<\/octave>/g, '<octave>3</octave>')}</part>
</score-partwise>`;

  const model = songFromMusicXml(longSlurXml, { source: 'musicxml' });
  const bindings = [
    { role: 'S', partId: 'P1', staff: 1, voice: 1, name: 'S', confirmed: true, allowUnison: true },
    { role: 'A', partId: 'P2', staff: 1, voice: 1, name: 'A', confirmed: true, allowUnison: true },
    { role: 'T', partId: 'P1', staff: 1, voice: 1, name: 'T', confirmed: true, allowUnison: true },
    { role: 'B', partId: 'P2', staff: 1, voice: 1, name: 'B', confirmed: true, allowUnison: true },
  ];
  const confirmed = confirmMapping(model, bindings);

  withSongStorage(confirmed, () => {
    const src = buildFullScoreSource(confirmed.id);
    let sawThreeOrMoreSystems = false;
    for (const vw of [280, 360]) {
      for (const fs of [20, 28, 36, 48]) {
        for (const pageMode of ['scroll', 'paged']) {
          for (const view of ['staff', 'mixed']) {
            const out = layoutFullScore(src, {
              view,
              viewportWidth: vw,
              fontSize: fs,
              pageMode,
              pageHeightPt: 480,
            });
            assert.deepEqual(out.overlaps, [], `matrix vw=${vw} fs=${fs} ${pageMode} ${view} overlap`);
            const hb = collectHeaderBounds(core, out);
            assert.ok(hb.minX >= -1e-3, `header minX=${hb.minX} < 0 at vw=${vw} fs=${fs}`);
            assert.ok(hb.maxX <= vw + 0.5, `header maxX=${hb.maxX} > ${vw} at vw=${vw} fs=${fs}`);
            if (out.placed.length >= 3) sawThreeOrMoreSystems = true;
          }
        }
      }
    }
    assert.ok(sawThreeOrMoreSystems, '矩阵测试必须真正触发 >= 3 系统跨行连音线');
  });

  // 既有 demo-satb-warmup 在 280px 窄屏下标题也不得出现负 X 越界
  const demoSrc = buildFullScoreSource('demo-satb-warmup');
  const demo280 = layoutFullScore(demoSrc, { view: 'mixed', viewportWidth: 280, fontSize: 28 });
  const demoHb = collectHeaderBounds(core, demo280);
  assert.ok(demoHb.minX >= 0, `demo 280px header minX=${demoHb.minX} < 0`);
  assert.ok(demoHb.maxX <= 280 + 0.5, `demo 280px header maxX=${demoHb.maxX} > 280`);
});

test('layoutFullScore 意外失败时 scoreview 必须发出可见告警通知而非静默吞错', () => {
  const rec = fakeCanvas2d();
  const node = { width: 0, height: 0, getContext: () => rec.ctx };
  const page = loadScoreviewPage({
    getWindowInfo: () => ({ windowWidth: 360, windowHeight: 640, pixelRatio: 1 }),
    createSelectorQuery: () => ({
      in() { return this; },
      select() { return this; },
      fields() { return this; },
      exec(cb) { cb([{ node, width: 360, height: 490 }]); },
    }),
  });
  page.onLoad({ songId: 'demo-satb-warmup' });
  assert.ok(page.fullLayout, '正常加载时应生成 fullLayout');
  page.fullSource = { doc: { songs: [{ parts: [] }] } };
  page.relayout();
  assert.equal(page.fullLayout, null);
  assert.ok(page.data.layoutNotice.includes('谱面没有可排版的声部'), '必须把排版降级原因写入 layoutNotice');
  assert.ok(page.data.notice.includes('谱面没有可排版的声部'), 'notice 必须呈现排版降级警告');
});

const LOCAL_YUHOU = path.join(ROOT, 'testdata', 'choir', '雨后轻风有香.musicxml');
if (fs.existsSync(LOCAL_YUHOU)) {
  test('本地长谱《雨后轻风有香》59 小节双视图重排、分页、全窄屏大字号矩阵与零重叠校验', () => {
    const core = getScoreCoreSync();
    const xml = fs.readFileSync(LOCAL_YUHOU, 'utf8');
    const model = songFromMusicXml(xml, { source: 'musicxml' });
    const bindings = [
      { role: 'S', partId: 'P1', staff: 1, voice: 1, name: 'S', confirmed: true, allowUnison: true },
      { role: 'A', partId: 'P2', staff: 1, voice: 1, name: 'A', confirmed: true, allowUnison: true },
      { role: 'T', partId: 'P1', staff: 1, voice: 1, name: 'T', confirmed: true, allowUnison: true },
      { role: 'B', partId: 'P2', staff: 1, voice: 1, name: 'B', confirmed: true, allowUnison: true },
    ];
    const confirmed = confirmMapping(model, bindings);

    withSongStorage(confirmed, () => {
      const src = buildFullScoreSource(confirmed.id);
      const staffPaged = layoutFullScore(src, { view: 'staff', widthPt: 595.28, heightPt: 841.89 });
      const mixedPaged = layoutFullScore(src, { view: 'mixed', widthPt: 595.28, heightPt: 841.89 });
      assert.deepEqual(staffPaged.overlaps, []);
      assert.deepEqual(mixedPaged.overlaps, []);
      assert.ok(staffPaged.pageCount >= 4);
      assert.ok(mixedPaged.pageCount > staffPaged.pageCount, '混排页数应多于纯五线谱');

      const scroll360 = layoutFullScore(src, { view: 'mixed', viewportWidth: 360 });
      assert.deepEqual(scroll360.overlaps, []);
      assert.ok(scroll360.placed.length >= 20);

      // 滚动裁剪：只绘制可视区附近系统，跳过远端系统
      const fake = fakeCanvas2d();
      const head = renderVisibleFull(fake.ctx, scroll360, 0, 500, { width: 360, paddingScreens: 0 });
      assert.ok(head.systemsDrawn > 0 && head.systemsSkipped > 0, '长谱滚动必须跳过不可见系统');

      // 回归矩阵：vw ∈ {280, 360} × fs ∈ {20, 28, 36, 48} × {scroll, paged} × {staff, mixed}
      for (const vw of [280, 360]) {
        for (const fs of [20, 28, 36, 48]) {
          for (const pageMode of ['scroll', 'paged']) {
            for (const view of ['staff', 'mixed']) {
              const out = layoutFullScore(src, {
                view,
                viewportWidth: vw,
                fontSize: fs,
                pageMode,
                pageHeightPt: 480,
              });
              assert.deepEqual(out.overlaps, [], `yuhou choir vw=${vw} fs=${fs} ${pageMode} ${view} overlap`);
              const hb = collectHeaderBounds(core, out);
              assert.ok(hb.minX >= -1e-3, `yuhou header minX=${hb.minX} < 0`);
              assert.ok(hb.maxX <= vw + 0.5, `yuhou header maxX=${hb.maxX} > ${vw}`);
            }
          }
        }
      }

      // source scope 同样在 280/360 × 36/48 下不抛异常
      const fullSrc = buildFullScoreSource(confirmed.id, { partScope: 'source' });
      for (const vw of [280, 360]) {
        for (const fs of [36, 48]) {
          for (const pageMode of ['scroll', 'paged']) {
            for (const view of ['staff', 'mixed']) {
              const out = layoutFullScore(fullSrc, {
                view,
                viewportWidth: vw,
                fontSize: fs,
                pageMode,
                pageHeightPt: 480,
              });
              assert.deepEqual(out.overlaps, [], `yuhou source vw=${vw} fs=${fs} ${pageMode} ${view} overlap`);
            }
          }
        }
      }
    });
  });
}
