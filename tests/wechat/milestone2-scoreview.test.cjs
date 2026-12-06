'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { inflateSync } = require('node:zlib');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { getDemoSongById } = require('../../miniprogram/data/songs.js');
const { buildScoreData, buildFullScoreSource } = require('../../miniprogram/subpackages/score/utils/scoredata.js');
const { findHitNoteTarget } = require('../../miniprogram/subpackages/score/utils/scorerender.js');
const { exportScorePdf, getPdfLibSync } = require('../../miniprogram/subpackages/score/utils/scorepdf.js');
const { chooseSampleKey, playbackRateFor } = require('../../miniprogram/utils/piano-schedule.js');
const { SAMPLE_KEYS } = require('../../miniprogram/subpackages/practice/utils/piano.js');
const { songFromMusicXml, confirmMapping } = require('../../miniprogram/utils/songmodel.js');
const { putSong } = require('../../miniprogram/utils/songstore.js');

const songId = 'demo-jasmine-flower';
const satb = ['choir-S', 'choir-A', 'choir-T', 'choir-B'];
const setMode = (page, mode) => page.handleSolfegeChange({ currentTarget: { dataset: { mode } } });

function openScore(host, query = {}) {
  host.bootApp();
  return host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId, role: 'S', ...query } });
}

function saveDMajorFixture() {
  const parts = [['S', 'F', 1, 4], ['A', 'D', 0, 4], ['T', 'C', 1, 4], ['B', 'D', 0, 3], ['Pno', 'D', 0, 4]];
  const xml = '<score-partwise><part-list>' + parts.map(([id]) =>
    `<score-part id="${id}"><part-name>${id === 'Pno' ? 'Piano' : id}</part-name></score-part>`).join('')
    + '</part-list>' + parts.map(([id, step, alter, octave]) =>
      `<part id="${id}"><measure number="1"><attributes><divisions>1</divisions><key><fifths>2</fifths></key></attributes>`
      + [0, 1].map((i) => `<note><pitch><step>${step}</step><alter>${alter}</alter><octave>${octave}</octave></pitch>`
        + '<duration>2</duration><type>half</type>'
        + (id === 'Pno' ? `<notations><slur type="${i ? 'stop' : 'start'}"/></notations>` : '') + '</note>').join('')
      + '</measure></part>').join('') + '</score-partwise>';
  const model = songFromMusicXml(xml);
  model.meta.pianoPartIds = ['Pno'];
  const mapped = confirmMapping(model, parts.slice(0, 4).map(([role]) =>
    ({ role, partId: role, voice: 1, staff: 1, name: role, confirmed: true })));
  putSong({
    ...mapped,
    rights: {
      licenseSource: 'user_imported',
      visibility: 'private_local',
      allowForwardAndBackup: true,
      allowVectorPdfExport: true,
      contentStatus: 'active',
      rightsConfirmedByUser: true,
    },
  });
  return model.id;
}

function assertLayout(layout, parts, pianoHeads) {
  assert.deepEqual(layout.score.parts.map((p) => p.pid), parts);
  assert.equal(layout.overlaps.length, 0);
  assert.equal(layout.jianpuOverlaps.length, 0);
  const piano = layout.noteHitTargets.flat().filter((target) => target.isPiano);
  assert.equal(piano.length, pianoHeads);
  assert.equal(piano.filter((target) => target.jpXPt !== undefined).length, 0);
  if (pianoHeads) assert.deepEqual([...new Set(piano.map((target) => target.staffIndex))], [0, 1]);
}

async function pdfText(result) {
  assert.equal(Buffer.from(result.bytes.subarray(0, 5)).toString(), '%PDF-');
  const { PDFDocument } = getPdfLibSync();
  const doc = await PDFDocument.load(result.bytes);
  assert.equal(doc.getPageCount(), result.pageCount);
  return doc.getPages().flatMap((page) => page.node.Contents().asArray()).flatMap((ref) => {
    const stream = doc.context.lookup(ref);
    const content = inflateSync(stream.contents).toString('latin1');
    return [...content.matchAll(/<([0-9A-F]+)> Tj/g)].map((match) => Buffer.from(match[1], 'hex').toString('latin1'));
  });
}

function boxCenter(target, jianpu = false) {
  const { xPt, yPt, wPt, hPt, jpXPt, jpYPt, jpWPt, jpHPt } = target;
  return jianpu ? { xPx: jpXPt + jpWPt / 2, yPx: jpYPt + jpHPt / 2 }
    : { xPx: xPt + wPt / 2, yPx: yPt + hPt / 2 };
}

test('Jasmine Flower switches both solfege modes on screen and in actual offline PDF content', async () => {
  const host = createWxHost();
  try {
    const page = openScore(host);
    assert.equal(page.data.hasPiano, true);
    const combined = page.fullSource.doc.songs[0];
    const source = page.fullSource.sourceDoc.songs[0];
    const ids = combined.parts.flatMap((part) => part.measures.flatMap((m) => m.elements.map((e) => e.id)));
    assert.equal(new Set(ids).size, ids.length);
    const piano = combined.parts[4];
    const sourcePiano = new Map(source.parts[4].measures.flatMap((m) => m.elements.map((e) => [e.id, e])));
    const pianoIds = new Map(piano.measures.flatMap((m) => m.elements.map((e) => [e.srcId, e.id])));
    assert.equal(pianoIds.size, sourcePiano.size);
    const sourceMarks = source.marks.filter(({ start, end }) => pianoIds.has(start) && pianoIds.has(end));
    assert.deepEqual(combined.marks.filter(({ start }) => [...pianoIds.values()].includes(start)), sourceMarks.map((mark) => ({
      ...mark, start: pianoIds.get(mark.start), end: pianoIds.get(mark.end),
    })));

    const modes = ['movable', 'fixed', 'movable'];
    for (const mode of modes) {
      setMode(page, mode);
      assert.equal(page.fullLayout.solfegeMode, mode);
      assertLayout(page.fullLayout, [...satb, 'Pno'], 162);
      assert.equal(page.fullLayout.noteHitTargets.flat().length, 430);
      const pdf = await page.handleExportPdf();
      assert.equal(pdf.solfegeMode, mode);
      assert.equal(pdf.overlaps.length, 0);
      assert.equal(pdf.jianpuOverlaps.length, 0);
      const content = await pdfText(pdf);
      assert.ok(content.includes('Pno. · Piano'));
      for (const label of ['S', 'A', 'T', 'B']) assert.ok(content.includes(label));
      assert.equal(content.includes('1=C [F]'), mode === 'fixed');
      assert.equal(content.join('|').includes('1|=|F'), mode === 'movable');
      const digits = content.filter((text) => /^[0-7]$/.test(text)).join('');
      // Soprano's first phrase in bar 3 is A4 A4 C5 D5 F5 F5 D5.
      assert.ok(digits.includes(mode === 'fixed' ? '6612442' : '3356116'));
    }
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('vocal focus and piano visibility compose in canvas and offline PDF', async () => {
  const host = createWxHost();
  try {
    const page = openScore(host);
    page.handlePianoToggle();
    assert.equal(page.data.showPiano, false);
    assertLayout(page.fullLayout, satb, 0);
    page.handleDisplayScopeToggle();
    assert.equal(page.data.displayScope, 'single');
    assertLayout(page.fullLayout, ['choir-S'], 0);
    assert.equal(page.fullLayout.noteHitTargets.flat().length, 67);
    assert.ok(page.data.fallbackSystems.every((sys) => sys.rows.length === 1 && sys.rows[0].role === 'S'));

    const solo = await page.handleExportPdf();
    const soloText = await pdfText(solo);
    assert.equal(soloText.includes('Pno. · Piano'), false);
    assert.equal(soloText.includes('T'), false);
    page.handlePianoToggle();
    assert.equal(page.data.showPiano, true);
    assert.equal(page.data.exportedPdfPath, '');
    assertLayout(page.fullLayout, ['choir-S', 'Pno'], 162);
    const withPiano = await page.handleExportPdf();
    const withPianoText = await pdfText(withPiano);
    assert.ok(withPianoText.includes('Pno. · Piano'));
    assert.equal(withPianoText.includes('T'), false);

    page.handleRoleChange({ detail: { value: 1 } });
    assertLayout(page.fullLayout, ['choir-A', 'Pno'], 162);
    page.handleDisplayScopeToggle();
    assertLayout(page.fullLayout, [...satb, 'Pno'], 162);
    page.handlePartScopeToggle();
    assert.equal(page.fullSource.partScope, 'source');
    assertLayout(page.fullLayout, ['S', 'A', 'T', 'B', 'Pno'], 162);
    page.handleDisplayScopeToggle();
    assert.equal(page.fullSource.partScope, 'choir');
    assertLayout(page.fullLayout, ['choir-A', 'Pno'], 162);
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('tap staff or jianpu for the same A4, play samples, and cancel in-flight playback on hide', async () => {
  const host = createWxHost();
  try {
    const page = openScore(host);
    const layout = page.fullLayout;
    const target = layout.noteHitTargets[0].find((t) => t.partId === 'choir-S' && t.midi === 69 && t.jpWPt);
    assert.ok(target);
    const scrollTop = Math.max(0, Math.floor(target.yPt - 50));
    page.handleScroll({ detail: { scrollTop } });
    for (const jianpu of [false, true]) {
      const { xPx, yPx } = boxCenter(target, jianpu);
      assert.equal(findHitNoteTarget(layout, { xPx, yPx: yPx - scrollTop }, { scrollTop }), target);
    }
    assert.equal(findHitNoteTarget(layout, { xPx: 0, yPx: 0 }), null);

    const head = boxCenter(target);
    const drawStart = host.canvasCalls.length;
    await page.handleScoreTap({ detail: { xPx: head.xPx, yPx: head.yPx - scrollTop } });
    assert.equal(page.selectedNote, target);
    assert.equal(page.data.selectedNote.pitchName, 'A4');
    assert.equal(page.data.selectedNote.movableLabel, '3 (Mi)');
    assert.equal(page.data.selectedNote.fixedLabel, '6 (La)');
    assert.equal(page.data.selectedNote.measureNumber, '3');
    assert.equal(page.data.selectedNote.partLabel, 'S');
    assert.equal(host.canvasCalls.slice(drawStart).filter(({ m }) => m === 'quadraticCurveTo').length, 8);
    const [first] = host.audio.buffers;
    assert.equal(host.audio.buffers.length, 1);
    assert.ok(first.buffer.length > 0 && first.duration > 0);
    assert.equal(first.rate, playbackRateFor(69, chooseSampleKey(69, SAMPLE_KEYS)));

    const next = layout.noteHitTargets[0].find((t) => t.partId === 'choir-S' && t.midi !== 69 && t.jpYPt > scrollTop);
    const digit = boxCenter(next, true);
    const rect = { left: 17, top: 120, width: 330, height: page.data.viewportHeight };
    host.stub.createSelectorQuery = () => {
      const query = { in: () => query, select: () => query, fields: () => query, exec: (cb) => cb([rect]) };
      return query;
    };
    host.audio.currentTime = 0.1;
    await page.handleScoreTap({ changedTouches: [{
      clientX: rect.left + digit.xPx * rect.width / page.data.viewportWidth,
      clientY: rect.top + digit.yPx - scrollTop,
    }] });
    assert.equal(page.selectedNote, next);
    assert.equal(host.audio.buffers.length, 2);
    assert.equal(first.stopped, true);
    assert.equal(host.audio.stops.at(-1).time, 0.125);
    await page.handleReplayNote();
    assert.equal(host.audio.buffers.length, 3);

    let finishPrepare;
    let prepareStarted;
    const enteredPrepare = new Promise((resolve) => { prepareStarted = resolve; });
    page.referencePiano.prepare = () => new Promise((resolve) => {
      finishPrepare = resolve;
      prepareStarted();
    });
    const pending = page.handleReplayNote();
    await enteredPrepare;
    page.onHide();
    finishPrepare();
    await pending;
    assert.equal(page.data.selectedNote, null);
    assert.equal(host.audio.buffers.length, 3);
    assert.ok(host.audio.buffers.every((buffer) => buffer.stopped));
    page.unload();
    assert.equal(host.audio.closed, true);
  } finally {
    host.cleanup();
  }
});

test('paged hit coordinates use the selected page and scaled viewport', () => {
  const host = createWxHost();
  try {
    const page = openScore(host, { pageMode: 'paged' });
    const layout = page.fullLayout;
    assert.ok(layout.pageCount > 1);
    const pageIndex = 1;
    const target = layout.noteHitTargets[pageIndex].find((t) => t.jpWPt);
    const viewportWidth = layout.pages[pageIndex].widthPt * 0.8;
    for (const jianpu of [false, true]) {
      const { xPx, yPx } = boxCenter(target, jianpu);
      assert.equal(findHitNoteTarget(layout, { xPx: xPx * 0.8, yPx: yPx * 0.8 }, {
        pageIndex, viewportWidth, scrollTop: 500,
      }), target);
    }
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('fixed-do compact data and WXML fallback preserve B-flat spelling', () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    const page = openScore(host);
    assert.equal(page.data.fallback, true);
    const movable = buildScoreData(songId).roles[3].notes.find((note) => note.pitch === 46);
    const fixed = buildScoreData(songId, { solfegeMode: 'fixed' }).roles[3].notes.filter((note) => note.pitch === 46);
    assert.deepEqual([movable.digit, movable.accidental], ['4', '']);
    assert.ok(fixed.length > 1);
    assert.ok(fixed.every((note) => note.digit === '7' && note.accidental === '♭'));
    setMode(page, 'fixed');
    assert.ok(page.data.fallbackSystems.some((sys) => sys.rows[3].cells.some((cell) => cell.text === '♭7')));
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('D-major F-sharp retains exact movable and fixed labels on staff, Jianpu, fallback and PDF', async () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    const fixtureId = saveDMajorFixture();
    const page = openScore(host, { songId: fixtureId });
    assert.equal(page.data.fallback, true);
    const layout = page.fullLayout;
    const target = layout.noteHitTargets[0].find((hit) => hit.partId === 'choir-S' && hit.midi === 66);
    assert.ok(target);
    assert.equal(target.pitchName, 'F♯4');
    assert.equal(target.movableLabel, '3 (Mi)');
    assert.equal(target.fixedLabel, '♯4 (♯Fa)');
    for (const jianpu of [false, true]) {
      assert.equal(findHitNoteTarget(layout, boxCenter(target, jianpu)), target);
    }
    const movable = buildScoreData(fixtureId).roles[0].notes.find((note) => note.pitch === 66);
    const fixed = buildScoreData(fixtureId, { solfegeMode: 'fixed' }).roles[0].notes.filter((note) => note.pitch === 66);
    assert.deepEqual([movable.digit, movable.accidental], ['3', '']);
    assert.equal(fixed.length, 2);
    assert.ok(fixed.every((note) => note.digit === '4' && note.accidental === '♯'));
    const sourcePianoSlur = page.fullSource.sourceDoc.songs[0].marks.find(({ type }) => type === 'slur');
    const pianoIds = new Map(page.fullSource.doc.songs[0].parts[4].measures[0].elements.map((el) => [el.srcId, el.id]));
    assert.ok(sourcePianoSlur);
    assert.ok(page.fullSource.doc.songs[0].marks.some(({ type, start, end }) =>
      type === 'slur' && start === pianoIds.get(sourcePianoSlur.start) && end === pianoIds.get(sourcePianoSlur.end)));
    setMode(page, 'fixed');
    assert.ok(page.data.fallbackSystems.some((sys) => sys.rows[0].cells.some((cell) => cell.text === '♯4')));
    assert.ok((await pdfText(await page.handleExportPdf())).includes('1=C [D]'));
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('draft still blocks PDF export, open and share after changing solfege and focus', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const demo = getDemoSongById(songId);
    const draft = { ...demo, id: 'imp-milestone2-draft', meta: { ...demo.meta, reviewStatus: 'draft' } };
    putSong(draft);
    const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: draft.id } });
    setMode(page, 'fixed');
    page.handleDisplayScopeToggle();
    page.handlePianoToggle();
    setMode(page, 'movable');
    assert.equal(page.data.isDraft, true);
    assertLayout(page.fullLayout, ['choir-S'], 0);
    await assert.rejects(exportScorePdf(buildFullScoreSource(draft.id, { allowDraft: true, solfegeMode: 'fixed' }), {
      focusPartIndices: [0], showPiano: false,
    }), { code: 'SCORE_DRAFT_EXPORT_BLOCKED' });
    const actions = [];
    host.stub.openDocument = () => actions.push('open');
    host.stub.shareFileMessage = () => actions.push('share');
    page.lastExportedPdfPath = '/tmp/stale.pdf';
    assert.equal(await page.handleExportPdf(), null);
    page.handleOpenPdf();
    page.handleSharePdf();
    assert.deepEqual(actions, []);
    assert.equal(page.data.exportNotice, page.data.ui.draftExportBlocked);
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('beforeWrite aborts the filesystem write on false or on throw', async () => {
  const host = createWxHost();
  try {
    const page = openScore(host);
    const fs = host.stub.getFileSystemManager();
    let writes = 0;
    let checks = 0;
    fs.writeFileSync = () => { writes++; };
    await assert.rejects(exportScorePdf(page.fullSource, {
      saveToFile: true, beforeWrite() { checks++; return false; },
    }), { code: 'SCORE_PDF_WRITE_CANCELLED' });
    const error = new Error('stale PDF');
    await assert.rejects(exportScorePdf(page.fullSource, {
      saveToFile: true, beforeWrite() { checks++; throw error; },
    }), (caught) => caught === error);
    assert.equal(checks, 2);
    assert.equal(writes, 0);
    await exportScorePdf(page.fullSource, { saveToFile: true, beforeWrite() { checks++; } });
    assert.equal(checks, 3);
    assert.equal(writes, 1);
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('export rechecks stored draft and every view option immediately before writing', async () => {
  const changes = [
    ['draft', (page, song) => putSong({ ...song, meta: { ...song.meta, reviewStatus: 'draft' } })],
    ['view generation', (page) => { page.pdfViewVersion++; }],
    ['solfegeMode', (page) => page.setData({ solfegeMode: 'fixed' })],
    ['displayScope', (page) => page.setData({ displayScope: 'single' })],
    ['showPiano', (page) => page.setData({ showPiano: false })],
    ['partScope', (page) => page.setData({ partScope: 'source' })],
  ];
  for (const [name, change] of changes) {
    const host = createWxHost();
    try {
      host.bootApp();
      const song = {
        ...getDemoSongById(songId),
        id: 'imp-milestone2-export-race',
        rights: {
          licenseSource: 'user_imported',
          visibility: 'private_local',
          allowForwardAndBackup: true,
          allowVectorPdfExport: true,
          contentStatus: 'active',
          rightsConfirmedByUser: true,
        },
      };
      putSong(song);
      const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: song.id } });
      assert.equal(page.data.isDraft, false);
      const fs = host.stub.getFileSystemManager();
      const mkdir = fs.mkdirSync;
      let writes = 0;
      let reachedSave = false;
      fs.writeFileSync = () => { writes++; };
      fs.mkdirSync = (...args) => {
        reachedSave = true;
        change(page, song);
        return mkdir(...args);
      };
      assert.equal(await page.handleExportPdf(), null, name);
      assert.equal(reachedSave, true, name);
      assert.equal(writes, 0, name);
      assert.equal(page.data.exportedPdfPath, '', name);
      assert.equal(page.data.exporting, false, name);
      page.unload();
    } finally {
      host.cleanup();
    }
  }
});

test('hidden reference preview schedules zero nodes and clears in-flight preview', async () => {
  const host = createWxHost();
  try {
    const page = openScore(host);
    page.onHide();
    await page.handlePreviewToggle();
    assert.equal(host.audio.buffers.length, 0);
    assert.equal(host.audio.tones.length, 0);
    assert.equal(host.audio.clicks.length, 0);
    assert.equal(page.data.previewing, false);
    page.onShow();
    for (const awaitPoint of ['ensureReady', 'ensureLoaded']) {
      let finish;
      let notify;
      const entered = new Promise((resolve) => { notify = resolve; });
      const wait = () => new Promise((resolve) => { finish = resolve; notify(); });
      page.ensureAudioPlayer();
      page.referenceEngine.ensureReady = awaitPoint === 'ensureReady' ? wait : async () => true;
      page.referencePiano.ensureLoaded = awaitPoint === 'ensureLoaded' ? wait : async () => {};
      const pending = page.handlePreviewToggle();
      await entered;
      page.onHide();
      finish(true);
      await pending;
      assert.equal(host.audio.buffers.length, 0, awaitPoint);
      assert.equal(host.audio.tones.length, 0, awaitPoint);
      assert.equal(host.audio.clicks.length, 0, awaitPoint);
      assert.equal(page.data.previewing, false, awaitPoint);
      assert.equal(page.referenceFeed, null, awaitPoint);
      page.onShow();
    }
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('text fallback and exported PDF follow the same piano visibility toggle', async () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    const page = openScore(host);
    assert.equal(page.data.fallback, true);
    const xml = require('node:fs').readFileSync(require('node:path').join(__dirname,
      '../../miniprogram/subpackages/score/workbench/workbench.wxml'), 'utf8');
    assert.match(xml, /<scroll-view class="fallback-scroll"[^>]*>\s*<view[^>]*wx:if="\{\{hasPiano && showPiano\}\}"[^>]*>\{\{ui.fallbackPiano\}\}<\/view>/);
    assert.ok(page.data.ui.fallbackPiano);
    for (const show of [true, false]) {
      assert.equal(page.data.hasPiano && page.data.showPiano, show);
      const content = await pdfText(await page.handleExportPdf());
      assert.equal(content.includes('Pno. · Piano'), show);
      page.handlePianoToggle();
    }
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('sample start failure immediately disconnects the source and both gain nodes', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const disconnected = [];
    const error = new Error('start failed');
    const source = { connect() {}, disconnect() { disconnected.push('source'); }, start() { throw error; } };
    const gains = ['amplitude', 'master', 'fade'].map((name) => ({
      gain: { setValueAtTime() {} }, connect() {}, disconnect() { disconnected.push(name); },
    }));
    host.stub.createWebAudioContext = () => ({
      destination: {}, createBufferSource: () => source, createGain: () => gains.shift(),
    });
    const { createAudioEngine } = require('../../miniprogram/subpackages/practice/utils/audio.js');
    const engine = createAudioEngine();
    try {
      assert.throws(() => engine.scheduleBuffer({}, { at: 0, duration: 1, fadeOnStop: true }), (caught) => caught === error);
      assert.deepEqual(disconnected, ['source', 'amplitude', 'fade']);
      assert.equal(source.onended, null);
    } finally { engine.close(); }
  } finally {
    host.cleanup();
  }
});

test('fixed-do sharp and flat headers remain PDF text without offscreen Canvas', async () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    assert.equal(host.stub.createOffscreenCanvas, undefined);
    const core = require('../../miniprogram/subpackages/score/layout.js');
    for (const [fifths, label] of [[6, '1=C [F#]'], [-2, '1=C [Bb]']]) {
      const doc = core.loadScoreDoc('<score-partwise><part-list><score-part id="S"><part-name>S</part-name>' +
        '</score-part></part-list><part id="S"><measure number="1"><attributes><divisions>1</divisions>' +
        '<key><fifths>' + fifths + '</fifths></key></attributes><note><pitch><step>F</step><octave>4</octave>' +
        '</pitch><duration>1</duration><type>quarter</type></note></measure></part></score-partwise>');
      const pdf = await exportScorePdf(doc, { core, solfegeMode: 'fixed' });
      assert.ok((await pdfText(pdf)).includes(label), label);
    }
  } finally {
    host.cleanup();
  }
});

test('Canvas keeps scaled jianpu below 6 px aligned with its note target', () => {
  const host = createWxHost();
  try {
    const page = openScore(host);
    const core = require('../../miniprogram/subpackages/score/layout.js');
    const { renderPageToCanvas } = require('../../miniprogram/subpackages/score/utils/scorerender.js');
    const layout = page.fullLayout;
    const laid = layout.pages[0];
    const system = laid.root.children.find((item) => item.classes.has('staff-system')
      && item.children.some((measure) => measure.children.some((row) => row.classes.has('jianpu-row')
        && row.children.some((col) => col.classes.has('jianpu-column') && col.data.src?.pitch))));
    const columns = system.children.flatMap((m) => m.children).filter((item) => item.classes.has('jianpu-row'))
      .flatMap((row) => row.children).filter((item) => item.classes.has('jianpu-column'));
    const col = columns.find((item) => item.data.src?.pitch);
    assert.ok(col);
    const digit = col.children.find((item) => item.classes.has('jianpu-digit'));
    const ink = core.inkBounds(digit);
    const pos = col.pos(system);
    const displayScale = 0.2;
    const k = laid.geometry.ptPerUnit * system.matrix.scaleY * displayScale;
    const x = system.x * laid.geometry.ptPerUnit * displayScale + (pos.x + digit.x) * k;
    const y = system.y * laid.geometry.ptPerUnit * displayScale + (pos.y + digit.y) * k;
    const expectedSize = digit.font.size * k;
    assert.ok(expectedSize < 6);
    const painted = [];
    const ctx = new Proxy({ fillText(text, x, y) { painted.push({ text, x, y, font: this.font }); } }, {
      get(target, key) { return target[key] ?? (() => {}); },
    });
    renderPageToCanvas(ctx, laid, { core, displayScale });
    const call = painted.find((p) => p.text === digit.text && Math.abs(p.x - x) < 1e-6 && Math.abs(p.y - y) < 1e-6);
    assert.ok(call);
    assert.equal(call.font, expectedSize.toFixed(2) + 'px sans-serif');
    const centerX = x + (ink.left + ink.width / 2 - digit.x) * k;
    const centerY = y + (ink.top + ink.height / 2 - digit.y) * k;
    const target = findHitNoteTarget(layout, { xPx: centerX, yPx: centerY }, { viewportWidth: laid.widthPt * displayScale });
    assert.ok(target && target.jpWPt);
    assert.ok(Math.abs((target.jpXPt + target.jpWPt / 2) * displayScale - centerX) < 1e-6);
    assert.ok(Math.abs((target.jpYPt + target.jpHPt / 2) * displayScale - centerY) < 1e-6);
    page.unload();
  } finally {
    host.cleanup();
  }
});
