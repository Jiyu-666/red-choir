/**
 * 离线扫描版五线谱 OMR、分包体积、校对会话、歧义拦截、修订失效与 11 页真实扫描合唱总谱全链测试。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const SUBPKG = path.join(MP, 'subpackages', 'omr');
const REAL_PDF = path.join(ROOT, 'testdata', 'choir', '身骑白马 SATB 总谱 武汉理工大学星光合唱团_扫描版 (1).pdf');

function walkBytes(dir, excludeSubpkg) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.DS_Store') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeSubpkg && full === path.join(MP, 'subpackages')) continue;
      total += walkBytes(full, excludeSubpkg);
    } else {
      total += fs.statSync(full).size;
    }
  }
  return total;
}

function setupMockWx() {
  const storage = new Map();
  const files = new Map();
  const stub = {
    env: { USER_DATA_PATH: '/mock/user' },
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    getFileSystemManager: () => ({
      readFileSync: (p) => {
        if (!files.has(p)) throw new Error('ENOENT: ' + p);
        return files.get(p);
      },
      writeFileSync: (p, data) => files.set(p, data),
      mkdirSync: () => {},
      unlinkSync: (p) => files.delete(p),
    }),
  };
  global.wx = new Proxy(stub, { get: (t, p) => (p in t ? t[p] : undefined) });
  return { storage, files };
}

test('OMR 分包体积与纯净性：<= 2 MiB 且零云端/ONNX/rasterlyrics 依赖', () => {
  const bundlePath = path.join(SUBPKG, 'rasteromr.js');
  assert.ok(fs.existsSync(bundlePath), '必须先构建 subpackages/omr/rasteromr.js');
  const bundleSize = fs.statSync(bundlePath).size;
  const subpkgSize = walkBytes(SUBPKG, false);
  const mainSize = walkBytes(MP, true);
  assert.ok(bundleSize <= 2 * 1024 * 1024, `rasteromr.js 体积超限: ${bundleSize}`);
  assert.ok(subpkgSize <= 2 * 1024 * 1024, `subpackages/omr 总体积超限: ${subpkgSize}`);
  assert.ok(mainSize <= 2 * 1024 * 1024, `主包体积（不含 subpackages）超限: ${mainSize}`);

  const code = fs.readFileSync(bundlePath, 'utf8');
  assert.equal(code.includes('rasterlyrics.json'), false, '不得包含 rasterlyrics.json');
  assert.equal(/onnxruntime/i.test(code), false, '不得包含 onnxruntime');
  assert.equal(/pdfjs-dist/i.test(code), false, '不得包含 pdfjs-dist');
});

test('omrstore 旁路溢出与 revision = sha256(xml) 自动失效', () => {
  const { files } = setupMockWx();
  const omrstore = require(path.join(MP, 'utils', 'omrstore.js'));
  const { sha256Text } = require(path.join(MP, 'utils', 'sha256.js'));

  const xml1 = '<score-partwise><part id="P1"><measure number="1"/></part></score-partwise>';
  const rev1 = sha256Text(xml1);
  // 构造 > 256 KB noteBoxes 触发文件溢出
  const bigBoxes = {};
  for (let i = 0; i < 4000; i++) {
    bigBoxes['omr' + i] = { page: i % 11, box: { left: i, right: i + 10, top: 20, bottom: 30 }, step: 'C', octave: 4, alter: 0, rest: false };
  }
  omrstore.putOmr({
    songId: 'imp-' + rev1.slice(0, 12),
    revision: rev1,
    mode: 'raster',
    pages: [{ pageIndex: 0, pageNumber: 1 }],
    noteBoxes: bigBoxes,
    markBoxes: {},
    confirmed: true,
    hasAmbiguity: false,
  });

  const spillPath = '/mock/user/omr/imp-' + rev1.slice(0, 12) + '.json';
  assert.ok(files.has(spillPath), '超过 256 KB 必须溢出到文件系统');

  const hit = omrstore.getOmr('imp-' + rev1.slice(0, 12), rev1);
  assert.equal(hit.valid, true);
  assert.equal(hit.stale, false);
  assert.equal(Object.keys(hit.data.noteBoxes).length, 4000);
  assert.equal(omrstore.isConfirmedForSong({ id: 'imp-' + rev1.slice(0, 12), revision: rev1 }), true);

  // XML 变化产生新 revision，旧 OMR 必须判定 stale 并可失效清理
  const rev2 = sha256Text(xml1 + '<!-- edited -->');
  const mismatch = omrstore.getOmr('imp-' + rev1.slice(0, 12), rev2);
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.stale, true);
  assert.equal(mismatch.reason, 'revision-mismatch');
  assert.equal(mismatch.data, null);
  assert.equal(omrstore.isConfirmedForSong({ id: 'imp-' + rev1.slice(0, 12), revision: rev2 }), false);

  assert.equal(omrstore.invalidateIfRevisionChanged('imp-' + rev1.slice(0, 12), rev2), true);
  assert.equal(files.has(spillPath), false, '失效后应清理溢出文件');

  // 路径穿越防护：../ 或 / 不得逃逸出 USER_DATA_PATH/omr/
  const traversalId = '../escape_test/../../bad';
  omrstore.putOmr({
    songId: traversalId,
    revision: rev1,
    mode: 'raster',
    pages: [{ pageIndex: 0, pageNumber: 1 }],
    noteBoxes: bigBoxes,
    markBoxes: {},
    confirmed: true,
    hasAmbiguity: false,
  });
  const storedPaths = [...files.keys()].filter((k) => k.endsWith('.json'));
  assert.ok(storedPaths.length >= 1);
  assert.ok(storedPaths.every((p) => p.startsWith('/mock/user/omr/') && !p.includes('..')), '溢出文件路径必须限制在 /mock/user/omr/ 内: ' + storedPaths.join(','));
  const gotTraversal = omrstore.getOmr(traversalId, rev1);
  assert.equal(gotTraversal.valid, true);
});

test('Bug #1：rebuildSlots 与 restructureSystem 保留先前的速度/音符/小节属性/歌词/声部命名/拆声部校对编辑', () => {
  const { createOmrReviewSession } = require(path.join(SUBPKG, 'rasteromr.js'));
  const makeXml = (p1Name, p2Name, swapped) => `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="P1"><part-name>${p1Name}</part-name></score-part>
  <score-part id="P2"><part-name>${p2Name}</part-name></score-part>
</part-list>
<part id="P1">
  <measure number="1"><attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
    <note id="${swapped ? 'omr2' : 'omr1'}"><pitch><step>${swapped ? 'E' : 'C'}</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>
  </measure>
  <measure number="2"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="3"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="4"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="5"><note id="omr5"><pitch><step>G</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
</part>
<part id="P2">
  <measure number="1"><attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
    <note id="${swapped ? 'omr1' : 'omr2'}"><pitch><step>${swapped ? 'C' : 'E'}</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>
    ${swapped ? '' : '<note><chord/><pitch><step>C</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>'}
  </measure>
  <measure number="2"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="3"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="4"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
  <measure number="5"><note><rest measure="yes"/><duration>96</duration><voice>1</voice></note></measure>
</part>
</score-partwise>`;

  let slots = [[0, 1]];
  let swapped = false;
  const fakeResult = {
    xml: makeXml('P1', 'P2', false),
    score: null,
    stats: { notes: 3, harmonies: 0, lyricLines: 0, lyricStats: { rows: 0, hit: 0, parity: 0 }, bars: 10, full: 10, unknown: 0, staves: 2, pages: 1, halftone: null, kind: 'gray', jianpuFix: { pairs: 0, pitch: 0, duration: 0, removed: 0, inserted: 0 } },
    pages: [{ source: 0, pn: 1, result: { page: { index: 0, width: 100, height: 100, staves: [] }, bars: [] } }],
    noteBoxes: new Map([
      ['omr1', { page: 0, box: { left: 10, right: 20, top: 10, bottom: 20 }, step: 'C', octave: 5, alter: 0, rest: false }],
      ['omr2', { page: 0, box: { left: 10, right: 20, top: 40, bottom: 50 }, step: 'E', octave: 5, alter: 0, rest: false }],
    ]),
    markBoxes: new Map(),
    assignment: () => slots.map((r) => r.slice()),
    rebuild: (nextSlots) => {
      slots = nextSlots.map((r) => r.slice());
      swapped = slots[0][0] === 1 && slots[0][1] === 0;
      return { xml: makeXml('P1', 'P2', swapped), score: null };
    },
    restructure: () => ({ xml: makeXml('P1', 'P2', swapped), score: null }),
  };

  const sess = createOmrReviewSession(fakeResult, { title: '校对保留测试' });
  sess.upsertTempo({ measureIndex: 0, beat: 0, bpm: 80 });
  sess.upsertTempo({ measureIndex: 4, beat: 0, bpm: 69 });
  sess.updateNote({ partId: 'P1', measureIndex: 0, entryIndex: 0 }, { step: 'F', alter: 1, octave: 5, accidental: 'sharp' });
  sess.updateMeasureMeta({ partId: 'P1', measureIndex: 0, fifths: 2, applyToAllParts: true });
  sess.updateLyric({ partId: 'P1', measureIndex: 0, entryIndex: 0, verse: 1, text: '白' });
  sess.renamePart('P1', 'Soprano', 'vocal');
  sess.splitChordVoice({ partId: 'P2', measureIndex: 0, entryIndex: 0 }, { keepNoteIndex: 0, secondaryVoice: 2 });

  // 1. rebuildSlots（交换槽位后）必须保留所有编辑；omr1 的音高/歌词随 id 跟到 P2
  const afterRebuild = sess.rebuildSlots([[1, 0]]);
  assert.deepEqual(afterRebuild.tempos, [
    { measure: 0, beat: 0, bpm: 80 },
    { measure: 4, beat: 0, bpm: 69 },
  ]);
  assert.equal(afterRebuild.parts.find((p) => p.partId === 'P1').name, 'Soprano');
  const p2Detail = sess.getMeasureDetail('P2', 0);
  assert.equal(p2Detail.fifths, 2);
  assert.equal(p2Detail.entries[0].omrId, 'omr1');
  assert.equal(p2Detail.entries[0].notes[0].label, 'F#5');
  assert.equal(p2Detail.entries[0].lyrics[0].text, '白');

  // 2. 切回原槽位并调用 restructureSystem，拆分声部与速度/音符/歌词/命名同样保留
  sess.rebuildSlots([[0, 1]]);
  const afterRestructure = sess.restructureSystem({ merge: 0 });
  assert.ok(afterRestructure);
  assert.deepEqual(afterRestructure.tempos, [
    { measure: 0, beat: 0, bpm: 80 },
    { measure: 4, beat: 0, bpm: 69 },
  ]);
  const p1After = sess.getMeasureDetail('P1', 0);
  assert.equal(p1After.fifths, 2);
  assert.equal(p1After.entries[0].notes[0].label, 'F#5');
  assert.equal(p1After.entries[0].lyrics[0].text, '白');
  const p2After = sess.getMeasureDetail('P2', 0);
  assert.equal(p2After.entries.length, 2, 'splitChordVoice 拆分后的两个声部条目必须保留');
  assert.equal(p2After.entries[1].voice, 2);
});

test('recognizeScannedPdf 支持按页取消（cancelled）', async () => {
  setupMockWx();
  const omrStaff = require(path.join(MP, 'subpackages', 'omr', 'utils', 'omr-staff.js'));
  const zlib = require('node:zlib');
  const raw = Buffer.from(zlib.deflateSync(Buffer.alloc(20 * 20, 255)));
  const makePage = (n) => Buffer.concat([
    Buffer.from(`${n} 0 obj\n<< /Subtype /Image /Width 20 /Height 20 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${raw.length} >>\nstream\n`, 'latin1'),
    raw,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]);
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.7\n', 'latin1'),
    makePage(1),
    makePage(2),
    Buffer.from('%%EOF\n', 'latin1'),
  ]);
  let pagesDone = 0;
  await assert.rejects(
    () => omrStaff.recognizeScannedPdf(new Uint8Array(pdf), {
      onPage: () => { pagesDone++; },
      cancelled: () => pagesDone >= 1,
    }),
    /已取消/,
  );
  assert.equal(pagesDone, 1);
});

test('真实 11 页扫描版《身骑白马》纯离线识别 → 源框保留 → 校对与第 5 小节 69 BPM → 歧义拦截 → 映射/计划/失效全闭环', { timeout: 900000 }, async (t) => {
  if (!fs.existsSync(REAL_PDF)) {
    t.skip('本地未放置测试语料: ' + REAL_PDF);
    return;
  }
  setupMockWx();
  const omrStaff = require(path.join(MP, 'subpackages', 'omr', 'utils', 'omr-staff.js'));
  const omrstore = require(path.join(MP, 'utils', 'omrstore.js'));
  const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
  const { suggestBindings } = require(path.join(MP, 'utils', 'mapping-suggest.js'));
  const { loadScoreDoc } = require(path.join(MP, 'vendor', 'score.js'));
  const { projectChoir, chordSignature, tempoEventsOfDoc } = require(path.join(MP, 'vendor', 'performance.js'));
  const { buildImportedPlan } = require(path.join(MP, 'utils', 'songplan.js'));
  const { sha256Text } = require(path.join(MP, 'utils', 'sha256.js'));

  const pdfBytes = new Uint8Array(fs.readFileSync(REAL_PDF));
  const progressLog = [];
  const recognized = await omrStaff.recognizeScannedPdf(pdfBytes, {
    title: '身骑白马',
    onPage: (done, total) => { progressLog.push([done, total]); },
  });

  // 1. 按页顺序识别并释放重型像素数组
  assert.equal(recognized.pages.length, 11);
  assert.equal(progressLog.length, 11);
  assert.deepEqual(progressLog[10], [11, 11]);
  assert.ok(recognized.result.noteBoxes.size > 3000, `noteBoxes 数量=${recognized.result.noteBoxes.size}`);
  assert.ok(recognized.result.markBoxes.size > 400, `markBoxes 数量=${recognized.result.markBoxes.size}`);
  for (const p of recognized.result.pages) {
    assert.equal(p.result.contours, null, '重型 contours 必须已释放');
    assert.equal(p.result.raster, null, '重型 raster 必须已释放');
    assert.equal(p.result.ledger, null, '重型 ledger 必须已释放');
  }

  // 2. 初始状态存在歧义，exportMusicXml 必须 fail-closed 抛错
  const session = recognized.session;
  const initState = session.getState();
  assert.equal(initState.hasAmbiguity, true);
  assert.equal(initState.parts.length, 5, '应认出 5 个声部（SATB + 钢琴）');
  assert.throws(() => session.exportMusicXml(), /AMBIGUITY_UNRESOLVED/);

  // 3. 校对编辑：改音高/时值、加曲首速度与第 5 小节 69 BPM、补歌词、命名钢琴、拆分人声分部和弦
  session.renamePart('P5', 'Piano', 'piano');
  session.upsertTempo({ measureIndex: 0, beat: 0, bpm: 76 });
  session.upsertTempo({ measureIndex: 4, beat: 0, bpm: 69 });

  // 找到一个带音符的小节修改音高/歌词验证写回
  const p1Detail = session.getMeasureDetail('P1', 0);
  const firstNoteEntry = p1Detail.entries.find((e) => e.kind === 'chord' && !e.rest);
  if (firstNoteEntry) {
    session.updateNote({ partId: 'P1', measureIndex: 0, entryIndex: firstNoteEntry.entryIndex }, { step: 'G', octave: 4 });
    session.updateLyric({ partId: 'P1', measureIndex: 0, entryIndex: firstNoteEntry.entryIndex, verse: 1, text: '我' });
  }

  // 显式拆分全部分部和弦为 voice=2，并移除跨声部冲突连线后才允许导出
  let polyAmb;
  while ((polyAmb = session.getAmbiguities().find((a) => a.kind === 'chord-polyphony'))) {
    session.splitChordVoice(
      { partId: polyAmb.partId, measureIndex: polyAmb.measure, entryIndex: polyAmb.entry },
      { keepNoteIndex: 0, secondaryVoice: 2 },
    );
  }
  let markAmb;
  while ((markAmb = session.getAmbiguities().find((a) => a.kind === 'mark-conflict'))) {
    session.fixMarkConflict(markAmb.markIndex, 'remove');
  }

  // 显式核对消除其余歧义后才允许导出
  for (const amb of session.getAmbiguities()) {
    if (!amb.resolved) session.resolveAmbiguity(amb.id);
  }
  assert.equal(session.getState().hasAmbiguity, false);

  const xml = session.exportMusicXml();
  assert.ok(/<note\b[^>]*\bid="omr\d+"/.test(xml), 'MusicXML 必须保留 <note id="omrK"> 溯源');

  // 4. 经过单一 XML 解析器进入 ScoreDoc，存入 songmodel + omrstore
  const model = songFromMusicXml(xml, { source: 'omr', fallbackTitle: '身骑白马' });
  const doc = loadScoreDoc(model.xml);
  const tempos = tempoEventsOfDoc(doc.songs[0]);
  assert.ok(tempos.some((t) => t.measure === 4 && t.beat === 0 && t.bpm === 69), '第 5 小节 69 BPM 必须进入 ScoreDoc');

  const st = session.getState();
  omrstore.putOmr({
    songId: model.id,
    revision: model.revision,
    mode: 'raster',
    pages: st.pages,
    noteBoxes: st.noteBoxes,
    markBoxes: st.markBoxes,
    assignment: st.assignment,
    stats: st.stats,
    ambiguities: st.ambiguities,
    hasAmbiguity: false,
    confirmed: true,
  });
  assert.equal(omrstore.isConfirmedForSong(model), true);

  // 5. SATB + Piano 建议与显式投影，生成共享演奏计划
  const suggested = suggestBindings(doc);
  assert.equal(suggested.structure, 'ok');
  assert.ok(suggested.excludedLanes.some((l) => l.partId === 'P5'), '钢琴轨 P5 必须被自动排除');
  assert.ok(suggested.suggestions.every((s) => s.lane && s.lane.partId !== 'P5'));
  assert.equal(suggested.polyphony.length, 0, '拆分 voice=2 后主声部应无未处理和弦');

  const bindings = suggested.suggestions.map((s) => ({
    role: s.role,
    partId: s.lane.partId,
    staff: s.lane.staff,
    voice: s.lane.voice,
    name: s.role,
    confirmed: true,
  }));

  const proj = projectChoir(doc, { version: 1, revision: model.revision, bindings }, model.revision);
  assert.ok(proj.doc, '显式解决分部后 projectChoir 必须通过：' + JSON.stringify(proj.issues));
  assert.equal(proj.issues.length, 0);

  const confirmedModel = confirmMapping(model, bindings);
  const plan = buildImportedPlan(confirmedModel, 'S', 1);
  // buildImportedPlan 输出的 measures[].measure 为 1 起序号（第 5 小节即 measure === 5）
  const m5 = plan.measures.find((m) => m.measure === 5);
  assert.ok(m5, '演奏计划必须包含第 5 小节');
  assert.ok(
    plan.tempos.some((t) => Math.abs(t.t - m5.startBeat) < 1e-6 && t.bpm === 69),
    'PerformancePlan 必须包含第 5 小节拍位处的 69 BPM 变速点',
  );

  // 6. 源变更使旁路 OMR 资产与映射失效
  const editedXml = xml.replace('<work-title>身骑白马</work-title>', '<work-title>身骑白马修订</work-title>');
  const newRev = sha256Text(editedXml);
  assert.notEqual(newRev, model.revision);
  const checkStale = omrstore.getOmr(model.id, newRev);
  assert.equal(checkStale.valid, false);
  assert.equal(checkStale.stale, true);
  assert.equal(checkStale.reason, 'revision-mismatch');
});

test('mergePageText 在 en_US 与 zh_CN 语言环境下正确切换兜底双语文案', () => {
  const { mergePageText, FALLBACK_I18N } = require(path.join(MP, 'subpackages', 'omr', 'utils', 'omr-staff.js'));
  const prevWx = global.wx;
  try {
    global.wx = { getAppBaseInfo: () => ({ language: 'en_US' }) };
    const enText = mergePageText({}, 'omrPage');
    assert.equal(enText.staffModeTitle, FALLBACK_I18N.en.omrPage.staffModeTitle);
    assert.equal(enText.cancelButton, 'Cancel');

    global.wx = { getAppBaseInfo: () => ({ language: 'zh_CN' }) };
    const zhText = mergePageText({}, 'omrPage');
    assert.equal(zhText.staffModeTitle, FALLBACK_I18N.zh.omrPage.staffModeTitle);
  } finally {
    global.wx = prevWx;
  }
});
