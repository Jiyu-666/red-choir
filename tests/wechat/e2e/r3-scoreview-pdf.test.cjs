'use strict';

/**
 * E2E Suite — R3: Full-Semantics Staff/Mixed Dual View, Narrow-Screen Reflow &
 * Multi-Page Pagination, and Offline Multi-Page Score PDF Export.
 *
 * Covers 33 tests:
 * - F06: T1-F06-01..05, T2-F06-01..05
 * - F07: T1-F07-01..05, T2-F07-01..05
 * - F08: T1-F08-01..05, T2-F08-01..05
 * - Tier 3: T3-02, T3-03, T3-12
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { createWxHost, MP } = require('./helpers/wx-runtime.cjs');
const {
  loadRainMusicXml,
  loadSatbMusicXml,
  makeFullSemanticsXml,
  makeRestOnlyRoleXml,
} = require('./helpers/fixtures.cjs');
const { loadCoreModel, loadPdfLib } = require('./helpers/ts-bridge.cjs');

const branding = require(path.join(MP, 'config', 'branding.js'));

function freshRequire(relPath) {
  const full = path.join(MP, relPath);
  delete require.cache[require.resolve(full)];
  return require(full);
}

function storeConfirmedSatbSong(xml, options) {
  const { songFromMusicXml, confirmMapping } = freshRequire('utils/songmodel.js');
  const { putSong } = freshRequire('utils/songstore.js');
  const opts = options || {};
  const model = songFromMusicXml(xml, {
    fallbackTitle: opts.title,
    source: opts.source || 'musicxml',
  });
  let bindings = opts.bindings;
  if (!bindings) {
    const roles = ['S', 'A', 'T', 'B'];
    const lanes = model.lanes || [];
    if (lanes.length >= 4) {
      bindings = roles.map((role, i) => ({
        role,
        partId: lanes[i].partId,
        staff: lanes[i].staff,
        voice: lanes[i].voice,
        name: role,
        confirmed: true,
      }));
    } else if (lanes.length === 2) {
      bindings = [
        { role: 'S', ...lanes[0], name: 'S', confirmed: true, allowUnison: true },
        { role: 'A', ...lanes[1], name: 'A', confirmed: true, allowUnison: true },
        { role: 'T', ...lanes[0], name: 'T', confirmed: true, allowUnison: true },
        { role: 'B', ...lanes[1], name: 'B', confirmed: true, allowUnison: true },
      ];
    } else if (lanes.length === 1) {
      bindings = roles.map((role) => ({
        role,
        ...lanes[0],
        name: role,
        confirmed: true,
        allowUnison: true,
      }));
    } else {
      throw new Error('No lanes available to bind');
    }
  }
  const confirmed = confirmMapping(model, bindings);
  putSong(confirmed);
  return confirmed;
}

function loadScorePdfModule() {
  const candidates = [
    path.join(MP, 'subpackages', 'score', 'utils', 'scorepdf.js'),
    path.join(MP, 'subpackages', 'score', 'pdf.js'),
    path.join(MP, 'subpackages', 'score', 'scorepdf.js'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      delete require.cache[require.resolve(p)];
      return require(p);
    }
  }
  assert.fail('[FAIL_UNTIL_M3] Offline PDF export module missing (expected miniprogram/subpackages/score/utils/scorepdf.js)');
}

function resolveScoreViewMode(page) {
  return page.data.view || page.data.viewMode || page.data.mode || null;
}

function toggleScoreViewMode(page, targetMode) {
  if (typeof page.handleViewChange === 'function') {
    return page.handleViewChange({
      currentTarget: { dataset: { view: targetMode, mode: targetMode } },
    });
  }
  const candidates = [
    'handleViewToggle',
    'handleViewMode',
    'handleModeToggle',
    'toggleViewMode',
    'setViewMode',
    'handleSwitchView',
  ];
  for (const fn of candidates) {
    if (typeof page[fn] === 'function') {
      return page[fn]({
        currentTarget: { dataset: { mode: targetMode, view: targetMode } },
        detail: { value: targetMode },
      });
    }
  }
  assert.fail('[FAIL_UNTIL_M3] scoreview page missing Staff/Mixed dual-view toggle handler & view state');
}

function buildSourceForPdf(songId) {
  const { buildFullScoreSource } = freshRequire('subpackages/score/utils/scoredata.js');
  return buildFullScoreSource(songId);
}

function triggerScorePdfExport(page) {
  const candidates = ['handleExportPdf', 'handlePdfExport', 'exportPdf', 'handleExport'];
  for (const fn of candidates) {
    if (typeof page[fn] === 'function') {
      return page[fn]();
    }
  }
  assert.fail('[FAIL_UNTIL_M3] scoreview page missing offline PDF export handler (e.g. handleExportPdf)');
}

function extractPdfContentText(pdfDoc, page) {
  const { PDFName, PDFArray, PDFRawStream, PDFRef } = loadPdfLib();
  const contents = page.node.get(PDFName.of('Contents'));
  assert.ok(contents, 'PDF page must have a /Contents entry');

  const streams = [];
  const collect = (obj) => {
    const resolved = obj instanceof PDFRef ? pdfDoc.context.lookup(obj) : obj;
    if (!resolved) return;
    if (resolved instanceof PDFArray) {
      for (let i = 0; i < resolved.size(); i++) collect(resolved.get(i));
    } else if (resolved instanceof PDFRawStream) {
      streams.push(resolved);
    } else if (resolved.contents) {
      streams.push(resolved);
    }
  };
  collect(contents);
  assert.ok(streams.length > 0, 'PDF page /Contents must resolve to at least one stream');

  let combined = '';
  for (const st of streams) {
    const raw = Buffer.from(st.contents);
    const dict = st.dict ? st.dict.toString() : '';
    let decoded = raw;
    if (/FlateDecode/.test(dict)) {
      try {
        decoded = zlib.inflateSync(raw);
      } catch {
        decoded = raw;
      }
    }
    combined += decoded.toString('latin1') + '\n';
  }
  return combined;
}

async function assertValidPdfBytes(bytes, opts) {
  const cfg = opts || {};
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  assert.ok(u8.byteLength > 500, `PDF byteLength (${u8.byteLength}) must be > 500`);
  const head = Buffer.from(u8.subarray(0, 8)).toString('ascii');
  assert.ok(head.startsWith('%PDF-'), `PDF must start with %PDF-, got ${JSON.stringify(head)}`);
  const tail = Buffer.from(u8.subarray(Math.max(0, u8.length - 64))).toString('ascii');
  assert.ok(tail.includes('%%EOF'), 'PDF must end with %%EOF');

  const rawText = Buffer.from(u8).toString('latin1');
  assert.equal(rawText.includes('<score-partwise'), false, 'PDF must not leak raw MusicXML');

  const { PDFDocument } = loadPdfLib();
  const pdfDoc = await PDFDocument.load(u8);
  const pageCount = pdfDoc.getPageCount();
  if (cfg.minPages !== undefined) {
    assert.ok(pageCount >= cfg.minPages, `Expected pageCount >= ${cfg.minPages}, got ${pageCount}`);
  } else {
    assert.ok(pageCount >= 1, `Expected pageCount >= 1, got ${pageCount}`);
  }

  const pageStreams = [];
  for (const page of pdfDoc.getPages()) {
    const content = extractPdfContentText(pdfDoc, page);
    assert.ok(content.trim().length > 0, 'Every PDF page must have non-empty content stream');
    assert.ok(/\b(?:m|l|re|S|f|Tj|TJ|Do|cm)\b/.test(content), 'PDF page stream must contain drawing/text operators');
    pageStreams.push(content);
  }
  return { pdfDoc, pageCount, pageStreams };
}

function makeRichSemanticsXml() {
  const partSpecs = [
    { id: 'S', clef: '<clef><sign>G</sign><line>2</line></clef>', oct: 5 },
    { id: 'A', clef: '<clef><sign>G</sign><line>2</line></clef>', oct: 4 },
    { id: 'T', clef: '<clef><sign>G</sign><line>2</line><clef-octave-change>-1</clef-octave-change></clef>', oct: 4 },
    { id: 'B', clef: '<clef><sign>F</sign><line>4</line></clef>', oct: 3 },
  ];
  const partList = partSpecs.map((p) => `<score-part id="${p.id}"><part-name>${p.id}</part-name></score-part>`).join('');
  const partsXml = partSpecs.map((p, idx) => {
    const attrs1 = `<attributes><divisions>1</divisions><key><fifths>2</fifths></key><time><beats>3</beats><beat-type>4</beat-type></time>${p.clef}</attributes>`;
    const attrs2 = '<attributes><key><fifths>-1</fifths></key></attributes>';
    const tempoDir = idx === 0
      ? '<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>104</per-minute></metronome></direction-type><sound tempo="104"/></direction>'
      : '';
    const ppDir = '<direction placement="below"><direction-type><dynamics><pp/></dynamics></direction-type></direction>';
    const ffDir = '<direction placement="below"><direction-type><dynamics><ff/></dynamics></direction-type></direction>';
    const m1 = [
      '<measure number="1">',
      '<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>',
      attrs1,
      tempoDir,
      ppDir,
      `<note><pitch><step>F</step><alter>1</alter><octave>${p.oct}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type><accidental>sharp</accidental><notations><slur type="start" number="1"/></notations><lyric number="1"><syllabic>single</syllabic><text>春</text></lyric><lyric number="2"><syllabic>single</syllabic><text>One</text></lyric></note>`,
      `<note><pitch><step>B</step><alter>-1</alter><octave>${p.oct}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type><accidental>flat</accidental><notations><slur type="stop" number="1"/></notations><lyric number="1"><syllabic>single</syllabic><text>风</text></lyric><lyric number="2"><syllabic>single</syllabic><text>Two</text></lyric></note>`,
      `<note><pitch><step>B</step><alter>0</alter><octave>${p.oct}</octave></pitch><duration>1</duration><tie type="start"/><voice>1</voice><type>quarter</type><accidental>natural</accidental><notations><tied type="start"/></notations></note>`,
      '</measure>',
    ].join('');
    const m2 = [
      '<measure number="2">',
      attrs2,
      ffDir,
      `<note><pitch><step>B</step><alter>0</alter><octave>${p.oct}</octave></pitch><duration>1</duration><tie type="stop"/><voice>1</voice><type>quarter</type><notations><tied type="stop"/></notations></note>`,
      `<note><pitch><step>G</step><alter>2</alter><octave>${p.oct}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type><accidental>double-sharp</accidental></note>`,
      `<note><pitch><step>E</step><alter>-2</alter><octave>${p.oct}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type><accidental>flat-flat</accidental><notations><fermata type="upright"/></notations></note>`,
      '<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>',
      '</measure>',
    ].join('');
    return `<part id="${p.id}">${m1}${m2}</part>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>Rich Semantics Score</work-title></work><part-list>${partList}</part-list>${partsXml}</score-partwise>`;
}

// ============================================================================
// F06: Full-semantics Staff + Mixed dual view (Tier 1 & Tier 2)
// ============================================================================

test('T1-F06-01: scoredata & scoreview read full musical semantics from ScoreDoc', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeFullSemanticsXml(), { title: 'Full Semantics Test' });
    const scoredata = freshRequire('subpackages/score/utils/scoredata.js');
    assert.equal(typeof scoredata.buildFullScoreSource, 'function', '[FAIL_UNTIL_M3] scoredata.buildFullScoreSource missing');

    const full = scoredata.buildFullScoreSource(model.id);
    assert.equal(full.revision, model.revision);
    const song = full.derivedDoc.songs[0];
    assert.equal(song.parts.length, 4);
    assert.equal(song.parts[0].measures[0].attrs.key.fifths, 2);
    assert.deepEqual(song.parts[0].measures[0].attrs.time, { beats: 3, beatType: 4 });
    assert.equal(song.parts[0].measures[0].attrs.clefs[0].sign, 'G');
    assert.equal(song.parts[2].measures[0].attrs.clefs[0].octaveChange, -1);
    assert.equal(song.parts[3].measures[0].attrs.clefs[0].sign, 'F');

    const sM1 = song.parts[0].measures[0];
    assert.ok(sM1.directions.some((d) => d.type === 'dynamics' && d.text === 'pp'));
    assert.ok(sM1.barlines.some((b) => b.repeat === 'forward'));
    const chordsM1 = sM1.elements.filter((e) => e.kind === 'chord');
    assert.equal(chordsM1[0].notes[0].accidental, 'sharp');
    assert.equal(chordsM1[0].lyrics[0].text, '春');
    assert.ok(song.parts[0].measures[1].elements.some((e) => e.kind === 'chord' && e.rest));

    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.equal(page.data.fallback, false);
    assert.ok(
      resolveScoreViewMode(page) === 'staff' || resolveScoreViewMode(page) === 'mixed',
      '[FAIL_UNTIL_M3] scoreview page must expose viewMode ("staff" | "mixed") backed by full ScoreDoc semantics',
    );
  } finally {
    host.cleanup();
  }
});

test('T1-F06-02: scoreview toggles between Staff-only (staff) and Mixed (mixed) on same ScoreDoc', () => {
  const host = createWxHost({ windowWidth: 375, windowHeight: 700 });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: 'demo-satb-warmup' });
    assert.equal(page.data.fallback, false);

    const initialMode = resolveScoreViewMode(page);
    assert.ok(
      initialMode === 'staff' || initialMode === 'mixed',
      '[FAIL_UNTIL_M3] scoreview must expose active viewMode ("staff" or "mixed")',
    );

    const revBefore = page.scoreData && page.scoreData.durationSeconds;
    const target1 = initialMode === 'staff' ? 'mixed' : 'staff';
    toggleScoreViewMode(page, target1);
    assert.equal(resolveScoreViewMode(page), target1);
    const callsAfterFirst = host.canvasCalls.length;

    const target2 = target1 === 'staff' ? 'mixed' : 'staff';
    toggleScoreViewMode(page, target2);
    assert.equal(resolveScoreViewMode(page), target2);
    assert.ok(host.canvasCalls.length > callsAfterFirst, 'Toggling view mode must trigger canvas re-render');
    assert.equal(page.scoreData.durationSeconds, revBefore, 'View toggle must preserve the same ScoreDoc timeline');
  } finally {
    host.cleanup();
  }
});

test('T1-F06-03: Staff-only and Mixed views draw SMuFL/vector clefs, key/time sigs, accidentals on canvas', () => {
  const host = createWxHost({ windowWidth: 375, windowHeight: 720 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeFullSemanticsXml(), { title: 'Canvas Semantics' });
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.equal(page.data.fallback, false);

    assert.ok(
      resolveScoreViewMode(page) === 'staff' || resolveScoreViewMode(page) === 'mixed',
      '[FAIL_UNTIL_M3] scoreview has not integrated M3 Staff/Mixed dual-view full-semantics canvas rendering',
    );

    const hasVectorClefOrCurve = host.canvasCalls.some(
      (c) => c.m === 'bezierCurveTo' || c.m === 'quadraticCurveTo',
    );
    const drawnTexts = host.canvasCalls
      .filter((c) => c.m === 'fillText')
      .map((c) => String(c.args[0] || ''));

    assert.ok(
      hasVectorClefOrCurve,
      '[FAIL_UNTIL_M3] Canvas rendering must draw SMuFL/vector Bezier glyph outlines (clefs/key/time/accidentals)',
    );
    assert.ok(
      drawnTexts.some((t) => t.includes('春') || t.includes('Spring')),
      '[FAIL_UNTIL_M3] Canvas rendering must draw lyrics from ScoreDoc',
    );
  } finally {
    host.cleanup();
  }
});

test('T1-F06-04: WXML text fallback renders non-blank score when canvas 2d is absent', () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    assert.doesNotThrow(() => page.onLoad({ songId: 'demo-satb-warmup' }));
    assert.ok(page.data.branding, 'branding must be set before fallback');
    assert.equal(page.data.fallback, true);
    assert.ok(page.data.fallbackSystems.length > 0, 'fallbackSystems must be populated');
    assert.equal(page.data.violations, 0);
    assert.ok(page.data.notice.includes(branding.scorePage.canvasFallback));
  } finally {
    host.cleanup();
  }
});

test('T1-F06-05: High-pitched and bass ledger-line notes render with accurate staff positions & ledger lines', () => {
  const host = createWxHost({ hasCanvas2d: true });
  try {
    const {
      staffStepOf,
      ledgerLinesAbove,
      ledgerLinesBelow,
      layoutGroups,
    } = freshRequire('subpackages/score/utils/scorelayout.js');
    const { renderSystem } = freshRequire('subpackages/score/utils/scorerender.js');

    // Treble reference (refStep = 0 => E4 is step 0, F5 is step 8):
    // C6 (MIDI 84) = step 12 => 2 ledger lines above (A5=10, C6=12)
    // A5 (MIDI 81) = step 10 => 1 ledger line above
    // C3 (MIDI 48) = step -9 => 4 ledger lines below
    // G2 (MIDI 43) = step -12 => 6 ledger lines below
    assert.equal(ledgerLinesAbove(staffStepOf(81)), 1);
    assert.equal(ledgerLinesAbove(staffStepOf(84)), 2);
    assert.equal(ledgerLinesBelow(staffStepOf(48)), 4);
    assert.equal(ledgerLinesBelow(staffStepOf(43)), 6);

    const laid = layoutGroups([
      {
        role: 'S',
        refStep: 0,
        notes: [
          { pitch: 81, digit: '6', dotsAbove: 1, startSeconds: 0, measure: 1 },
          { pitch: 84, digit: '1', dotsAbove: 2, startSeconds: 0.5, measure: 1 },
        ],
      },
      {
        role: 'B',
        refStep: 0,
        notes: [
          { pitch: 48, digit: '1', dotsBelow: 1, startSeconds: 0, measure: 1 },
          { pitch: 43, digit: '5', dotsBelow: 2, startSeconds: 0.5, measure: 1 },
        ],
      },
    ], { fontSize: 28, lineGap: 7 });
    assert.equal(laid.violations.length, 0);

    const calls = [];
    const ctx = {};
    for (const m of ['save', 'restore', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'arc', 'fill', 'fillRect', 'fillText']) {
      ctx[m] = (...args) => calls.push({ m, args });
    }
    const stat = renderSystem(ctx, {
      index: 0,
      startColumn: 0,
      columnCount: 2,
      columnWidth: 40,
      x0: 34,
      fontSize: 28,
      lineGap: 7,
      jianpuHeight: laid.jianpuHeight,
      groups: laid.groups,
    });
    assert.equal(stat.notes, 4);
    // Expected short horizontal ledger segments: width = 2 * (lineGap * 0.46 * 1.8) ≈ 11.59
    const ledgerMoveTos = calls.filter((c, i) => {
      if (c.m !== 'moveTo') return false;
      const next = calls[i + 1];
      if (!next || next.m !== 'lineTo') return false;
      const dx = Math.abs(next.args[0] - c.args[0]);
      const dy = Math.abs(next.args[1] - c.args[1]);
      return dy < 1e-6 && dx > 8 && dx < 16;
    });
    // 1 + 2 (S) + 4 + 6 (B) = 13 ledger lines
    assert.equal(ledgerMoveTos.length, 13);
  } finally {
    host.cleanup();
  }
});

test('T2-F06-01: Score with octave clef (G 8vb) and bass clef (F 4) preserves sounding pitch and displays clefs', () => {
  const host = createWxHost({ windowWidth: 375, windowHeight: 700 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeFullSemanticsXml(), { title: 'Clef Semantics' });
    const scoredata = freshRequire('subpackages/score/utils/scoredata.js');
    const full = scoredata.buildFullScoreSource(model.id);
    const tClef = full.derivedDoc.songs[0].parts[2].measures[0].attrs.clefs[0];
    const bClef = full.derivedDoc.songs[0].parts[3].measures[0].attrs.clefs[0];
    assert.equal(tClef.sign, 'G');
    assert.equal(tClef.octaveChange, -1);
    assert.equal(bClef.sign, 'F');
    assert.equal(bClef.line, 4);

    // Sounding pitch in MusicXML stays exact (F#4 = 66 for T in makeFullSemanticsXml, F#3 = 54 for B)
    const { buildImportedPlan } = freshRequire('utils/songplan.js');
    const tPlan = buildImportedPlan(model, 'T', 1);
    const bPlan = buildImportedPlan(model, 'B', 1);
    assert.equal(tPlan.notes[0].pitch, 66);
    assert.equal(bPlan.notes[0].pitch, 54);

    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.ok(
      resolveScoreViewMode(page) === 'staff' || resolveScoreViewMode(page) === 'mixed',
      '[FAIL_UNTIL_M3] scoreview must render G8vb and F4 clefs via full-semantics layout',
    );
  } finally {
    host.cleanup();
  }
});

test('T2-F06-02: Score with key-signature change + mid-measure accidentals (#, b, natural, ##, bb)', () => {
  const host = createWxHost({ windowWidth: 375, windowHeight: 700 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeRichSemanticsXml(), { title: 'Key & Accidentals' });
    const scoredata = freshRequire('subpackages/score/utils/scoredata.js');
    const full = scoredata.buildFullScoreSource(model.id);
    const sPart = full.derivedDoc.songs[0].parts[0];
    assert.equal(sPart.measures[0].attrs.key.fifths, 2);
    assert.equal(sPart.measures[1].attrs.key.fifths, -1);

    const accList = [
      ...sPart.measures[0].elements.filter((e) => e.kind === 'chord').map((c) => c.notes[0].accidental),
      ...sPart.measures[1].elements.filter((e) => e.kind === 'chord').map((c) => c.notes[0].accidental),
    ];
    assert.ok(accList.includes('sharp'));
    assert.ok(accList.includes('flat'));
    assert.ok(accList.includes('natural'));
    assert.ok(accList.includes('double-sharp'));
    assert.ok(accList.includes('flat-flat'));

    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.ok(
      resolveScoreViewMode(page) === 'staff' || resolveScoreViewMode(page) === 'mixed',
      '[FAIL_UNTIL_M3] scoreview must render mid-score key changes & full accidental set in Staff and Mixed views',
    );
  } finally {
    host.cleanup();
  }
});

test('T2-F06-03: Score with ties, slurs, dynamics (pp..ff), multi-verse lyrics, fermata/barlines', () => {
  const host = createWxHost({ windowWidth: 375, windowHeight: 700 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeRichSemanticsXml(), { title: 'Rich Marks' });
    const scoredata = freshRequire('subpackages/score/utils/scoredata.js');
    const full = scoredata.buildFullScoreSource(model.id);
    const sPart = full.derivedDoc.songs[0].parts[0];

    assert.ok(sPart.measures[0].directions.some((d) => d.type === 'dynamics' && d.text === 'pp'));
    assert.ok(sPart.measures[1].directions.some((d) => d.type === 'dynamics' && d.text === 'ff'));
    const m1Chords = sPart.measures[0].elements.filter((e) => e.kind === 'chord');
    assert.equal(m1Chords[0].lyrics.length, 2);
    assert.ok(m1Chords[2].notes[0].tie && m1Chords[2].notes[0].tie.start);
    const m2Chords = sPart.measures[1].elements.filter((e) => e.kind === 'chord');
    assert.ok(m2Chords[2].notations && m2Chords[2].notations.fermata);

    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.ok(
      resolveScoreViewMode(page) === 'staff' || resolveScoreViewMode(page) === 'mixed',
      '[FAIL_UNTIL_M3] scoreview must preserve ties, slurs, dynamics, multi-verse lyrics, fermata & barlines',
    );
  } finally {
    host.cleanup();
  }
});

test('T2-F06-04: Unconfirmed imported song opened in scoreview blocks cleanly', () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    const { songFromMusicXml } = freshRequire('utils/songmodel.js');
    const { putSong } = freshRequire('utils/songstore.js');
    const model = songFromMusicXml(loadSatbMusicXml(), { source: 'musicxml' });
    putSong(model);

    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    assert.doesNotThrow(() => page.onLoad({ songId: model.id }));
    assert.equal(page.data.fallback, true);
    assert.ok(page.data.notice.includes(branding.scorePage.pendingMapping));
    assert.equal(page.data.fallbackSystems.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F06-05: Non-existent songId opened in scoreview shows unavailable notice without throwing', () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    assert.doesNotThrow(() => page.onLoad({ songId: 'imp-doesnotexist' }));
    assert.equal(page.data.fallback, true);
    assert.ok(page.data.notice.includes(branding.scorePage.scoreUnavailable));
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// F07: Narrow-screen reflow & multi-page pagination (Tier 1 & Tier 2)
// ============================================================================

test('T1-F07-01: Narrow 360px viewport reflows columns per system with violations === 0', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: 'demo-satb-warmup' });
    assert.equal(page.data.viewportWidth, 360);
    assert.equal(page.data.violations, 0);
    assert.ok(page.data.systemCount >= 1);
    const legacy = page.legacyLayout || page.layout;
    assert.ok(legacy && Array.isArray(legacy.systems));
    for (const sys of legacy.systems) {
      assert.ok(sys.width <= 360 + 20, `System ${sys.index} width (${sys.width}) exceeded 360px viewport`);
    }
    if (page.fullLayout) {
      assert.ok(page.fullLayout.widthPt <= 360 + 20);
    }
  } finally {
    host.cleanup();
  }
});

test('T1-F07-02: Font size step (+/-) performs full reflow without introducing overlap', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: 'demo-satb-warmup' });
    const heightBefore = page.data.contentHeight;
    const sysBefore = page.data.systemCount;

    page.handleFontStep({ currentTarget: { dataset: { delta: 4 } } });
    assert.equal(page.data.fontSize, 32);
    assert.notEqual(page.data.contentHeight, heightBefore);
    assert.equal(page.data.violations, 0);
    assert.ok(page.data.systemCount >= sysBefore);

    page.handleFontStep({ currentTarget: { dataset: { delta: -4 } } });
    assert.equal(page.data.fontSize, 28);
    assert.equal(page.data.contentHeight, heightBefore);
    assert.equal(page.data.violations, 0);
  } finally {
    host.cleanup();
  }
});

test('T1-F07-03: Long 59-measure score (雨后轻风有香.musicxml) paginates into multiple systems/pages', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadRainMusicXml(), { title: '雨后轻风有香' });
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });

    assert.equal(page.data.measureCount, 59);
    assert.ok(page.data.systemCount > 5, `Expected >5 systems for 59 measures, got ${page.data.systemCount}`);
    assert.equal(page.data.violations, 0);

    // Switch to paged mode to paginate across pages
    if (typeof page.handlePageModeToggle === 'function' && page.data.pageMode !== 'paged') {
      page.handlePageModeToggle();
    }
    const pageCount = page.data.pageCount || (page.fullLayout && page.fullLayout.pageCount) || 0;
    assert.ok(
      pageCount > 1,
      `[FAIL_UNTIL_M3] scoreview must expose multi-page pagination (pageCount > 1) for 59-measure score, got ${pageCount}`,
    );
  } finally {
    host.cleanup();
  }
});

test('T1-F07-04: Dense Chinese lyrics & bass ledger lines reflow with zero ink overlap', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadRainMusicXml(), { title: '雨后轻风有香' });
    const scoredata = freshRequire('subpackages/score/utils/scoredata.js');
    const full = scoredata.buildFullScoreSource(model.id);

    const { layoutFullScoreWithCore, getScoreCoreSync } = freshRequire('subpackages/score/utils/scorelayout.js');
    const core = getScoreCoreSync();
    assert.ok(core, '[FAIL_UNTIL_M3] scorelayout.getScoreCoreSync() must load subpackages/score/layout.js');
    const laid = layoutFullScoreWithCore(core, full, {
      view: 'mixed',
      viewportWidth: 360,
      pageMode: 'paged',
      pageHeightPt: 640,
    });
    assert.equal(laid.violations.length, 0, 'Full-semantics Mixed layout of 雨后轻风有香 must have 0 overlaps');
    assert.ok(laid.pageCount > 1, '59-measure score must span multiple pages at 360px width');

    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.equal(page.data.violations, 0);
    assert.ok(
      resolveScoreViewMode(page) === 'staff' || resolveScoreViewMode(page) === 'mixed',
      '[FAIL_UNTIL_M3] scoreview must wire full-semantics layout with lyrics & ledger lines',
    );
  } finally {
    host.cleanup();
  }
});

test('T1-F07-05: visibleRange virtualizes long score to viewport +-1 screen on scroll', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadRainMusicXml(), { title: '雨后轻风有香' });
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.equal(page.data.fallback, false);
    assert.ok(page.data.systemCount > 10);

    const callsBefore = host.canvasCalls.length;
    page.handleScroll({ detail: { scrollTop: 800 } });
    assert.ok(host.canvasCalls.length > callsBefore);

    const { renderVisibleFull } = freshRequire('subpackages/score/utils/scorerender.js');
    if (page.fullLayout && typeof renderVisibleFull === 'function') {
      const m = String(page.data.visibleInfo || '').match(/·\s*(\d+)/);
      const drawn = m ? Number(m[1]) : 0;
      assert.ok(drawn > 0 && drawn < page.data.systemCount, `Expected 0 < drawn (${drawn}) < systemCount (${page.data.systemCount})`);
    } else {
      const parts = String(page.data.visibleInfo || '').split('/');
      assert.equal(parts.length, 2);
      const drawn = Number(parts[0]);
      const total = Number(parts[1]);
      assert.ok(drawn > 0 && drawn < total, `Expected 0 < drawn (${drawn}) < total (${total}) when virtualized`);
    }
  } finally {
    host.cleanup();
  }
});

test('T2-F07-01: Score layout uses the measured canvas width on narrow and standard screens', () => {
  const host240 = createWxHost({ windowWidth: 240, windowHeight: 500 });
  try {
    host240.bootApp();
    const p240 = host240.loadPage('subpackages/score/workbench/workbench.js');
    p240.onLoad({ songId: 'demo-satb-warmup' });
    assert.equal(p240.data.viewportWidth, 240);
    assert.equal(p240.data.violations, 0);
    assert.ok(p240.data.systemCount >= 1);
  } finally {
    host240.cleanup();
  }

  const host360 = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host360.bootApp();
    const p360 = host360.loadPage('subpackages/score/workbench/workbench.js');
    p360.onLoad({ songId: 'demo-satb-warmup' });
    assert.equal(p360.data.viewportWidth, 360);
    assert.equal(p360.data.violations, 0);
  } finally {
    host360.cleanup();
  }
});

test('T2-F07-02: Font size clamped at FONT_MIN (20) and FONT_MAX (48)', () => {
  const host = createWxHost({ windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: 'demo-satb-warmup' });

    for (let i = 0; i < 20; i++) page.handleFontStep({ currentTarget: { dataset: { delta: -4 } } });
    assert.equal(page.data.fontSize, 20);
    assert.equal(page.data.violations, 0);

    for (let i = 0; i < 20; i++) page.handleFontStep({ currentTarget: { dataset: { delta: 4 } } });
    assert.equal(page.data.fontSize, 48);
    assert.equal(page.data.violations, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F07-03: Extreme pitch range (C2 bass ledger lines + C6 high soprano + double beams + dots)', () => {
  const { layoutGroups, layoutScore } = freshRequire('subpackages/score/utils/scorelayout.js');
  const normal = layoutGroups([
    { role: 'S', notes: [{ pitch: 72, digit: '1', startSeconds: 0 }] },
    { role: 'B', notes: [{ pitch: 48, digit: '1', startSeconds: 0 }] },
  ], { fontSize: 28, lineGap: 7 });

  const extreme = layoutGroups([
    {
      role: 'S',
      refStep: 0,
      notes: [{ pitch: 84, digit: '1', dotsAbove: 2, beams: 2, augDot: true, startSeconds: 0 }],
    },
    {
      role: 'B',
      refStep: 0,
      notes: [{ pitch: 36, digit: '1', dotsBelow: 2, beams: 2, augDot: true, startSeconds: 0 }],
    },
  ], { fontSize: 28, lineGap: 7 });

  assert.equal(extreme.violations.length, 0);
  assert.ok(extreme.groups[0].padTop > normal.groups[0].padTop);
  assert.ok(extreme.groups[1].padBottom > normal.groups[1].padBottom);

  const scored = layoutScore([
    { role: 'S', notes: [{ pitch: 84, digit: '1', dotsAbove: 2, beams: 2, augDot: true, startSeconds: 0 }] },
    { role: 'A', notes: [{ pitch: 69, digit: '6', startSeconds: 0 }] },
    { role: 'T', notes: [{ pitch: 60, digit: '1', startSeconds: 0 }] },
    { role: 'B', notes: [{ pitch: 36, digit: '1', dotsBelow: 2, beams: 2, augDot: true, startSeconds: 0 }] },
  ], { viewportWidth: 360, fontSize: 28 });
  assert.equal(scored.violations.length, 0);
});

test('T2-F07-04: Adversarial checkOverlaps negative test (corrupted ink intervals)', () => {
  const { checkOverlaps } = freshRequire('subpackages/score/utils/scorelayout.js');
  const corrupted = [
    { role: 'S', top: 20, staffTop: 10, staffBottom: 40, jianpuTop: 35, jianpuBottom: 70, bottom: 60 },
    { role: 'A', top: 65, staffTop: 70, staffBottom: 100, jianpuTop: 110, jianpuBottom: 140, bottom: 140 },
  ];
  const violations = checkOverlaps(corrupted, 18);
  const types = new Set(violations.map((v) => v.type));
  assert.ok(types.has('staff-before-ink-top'), 'Must detect staffTop < top');
  assert.ok(types.has('jianpu-overlaps-staff'), 'Must detect jianpuTop < staffBottom');
  assert.ok(types.has('ink-bottom-before-jianpu'), 'Must detect bottom < jianpuBottom');
  assert.ok(types.has('group-overlap'), 'Must detect group gap < minGap');
});

test('T2-F07-05: Empty score (0 notes across all 4 roles) in layoutScore / scoreview', () => {
  const host = createWxHost({ hasCanvas2d: false });
  try {
    host.bootApp();
    const { layoutScore } = freshRequire('subpackages/score/utils/scorelayout.js');
    const emptyLayout = layoutScore([
      { role: 'S', notes: [] },
      { role: 'A', notes: [] },
      { role: 'T', notes: [] },
      { role: 'B', notes: [] },
    ], { viewportWidth: 360, fontSize: 28 });
    assert.equal(emptyLayout.violations.length, 0);
    assert.equal(emptyLayout.columns.length, 0);

    const restXml = makeRestOnlyRoleXml('NONE');
    const model = storeConfirmedSatbSong(restXml, { title: 'All Rests' });
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.equal(page.data.violations, 0);
    assert.ok(page.data.notice.includes(branding.scorePage.empty));
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// F08: Offline multi-page score PDF export (Tier 1 & Tier 2)
// ============================================================================

test('T1-F08-01: Offline PDF export generates valid %PDF- bytes from ScoreDoc', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const scorepdf = loadScorePdfModule();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;
    assert.equal(typeof exportFn, 'function', '[FAIL_UNTIL_M3] scorepdf must export exportScorePdf(...)');

    const source = buildSourceForPdf('demo-satb-warmup');
    const out = await exportFn(source, { view: 'mixed' });
    const bytes = out && out.bytes ? out.bytes : out;
    await assertValidPdfBytes(bytes, { minPages: 1 });
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T1-F08-02: Exported PDF saves cleanly to wx.env.USER_DATA_PATH via FileSystemManager', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: 'demo-satb-warmup' });
    await triggerScorePdfExport(page);

    const pdfPaths = [...host.files.keys()].filter(
      (p) => p.startsWith(host.stub.env.USER_DATA_PATH) && p.toLowerCase().endsWith('.pdf'),
    );
    assert.ok(pdfPaths.length >= 1, '[FAIL_UNTIL_M3] handleExportPdf must write a .pdf file under USER_DATA_PATH');
    await assertValidPdfBytes(host.files.get(pdfPaths[0]), { minPages: 1 });
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T1-F08-03: Multi-page PDF export page count matches paginated score (>1 page for long score)', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadRainMusicXml(), { title: '雨后轻风有香' });
    const scorepdf = loadScorePdfModule();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;
    assert.equal(typeof exportFn, 'function', '[FAIL_UNTIL_M3] scorepdf export function missing');

    const source = buildSourceForPdf(model.id);
    const out = await exportFn(source, { view: 'mixed', widthPt: 360 });
    const bytes = out && out.bytes ? out.bytes : out;
    await assertValidPdfBytes(bytes, { minPages: 2 });
  } finally {
    host.cleanup();
  }
});

test('T1-F08-04: Exported PDF preserves active view mode (staff vs mixed)', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const scorepdf = loadScorePdfModule();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;
    assert.equal(typeof exportFn, 'function', '[FAIL_UNTIL_M3] scorepdf export function missing');

    const source = buildSourceForPdf('demo-satb-warmup');
    const staffOut = await exportFn(source, { view: 'staff' });
    const mixedOut = await exportFn(source, { view: 'mixed' });
    const staffBytes = staffOut && staffOut.bytes ? staffOut.bytes : staffOut;
    const mixedBytes = mixedOut && mixedOut.bytes ? mixedOut.bytes : mixedOut;
    const staffParsed = await assertValidPdfBytes(staffBytes, { minPages: 1 });
    const mixedParsed = await assertValidPdfBytes(mixedBytes, { minPages: 1 });

    assert.notDeepEqual(
      Buffer.from(staffBytes),
      Buffer.from(mixedBytes),
      'Staff-only PDF and Mixed PDF must produce distinct rendered PDF output',
    );
    assert.notEqual(
      staffParsed.pageStreams.join('\n'),
      mixedParsed.pageStreams.join('\n'),
      'Staff-only and Mixed PDF page content streams must reflect the active view mode',
    );
  } finally {
    host.cleanup();
  }
});

test('T1-F08-05: Exported PDF preserves layout/font settings & title metadata', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadRainMusicXml(), { title: '雨后轻风有香' });
    const scorepdf = loadScorePdfModule();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;
    assert.equal(typeof exportFn, 'function', '[FAIL_UNTIL_M3] scorepdf export function missing');

    const source = buildSourceForPdf(model.id);
    const smallOut = await exportFn(source, { view: 'mixed', fontSize: 20, staffSizeMm: 5 });
    const largeOut = await exportFn(source, { view: 'mixed', fontSize: 40, staffSizeMm: 9 });
    const smallParsed = await assertValidPdfBytes(smallOut.bytes || smallOut, { minPages: 2 });
    const largeParsed = await assertValidPdfBytes(largeOut.bytes || largeOut, { minPages: 2 });

    assert.ok(
      largeParsed.pageCount >= smallParsed.pageCount,
      `Larger font/staff size (${largeParsed.pageCount} pages) should need >= smaller size (${smallParsed.pageCount} pages)`,
    );
    const title = largeParsed.pdfDoc.getTitle() || '';
    assert.ok(
      title.includes('雨后轻风有香'),
      `Exported PDF must preserve title metadata (got: ${JSON.stringify(title)})`,
    );
  } finally {
    host.cleanup();
  }
});

test('T2-F08-01: PDF export blocked on unconfirmed mapping or missing ScoreDoc', async () => {
  const host = createWxHost({ throwOnNetwork: true });
  try {
    host.bootApp();
    const { songFromMusicXml } = freshRequire('utils/songmodel.js');
    const { putSong } = freshRequire('utils/songstore.js');
    const unconfirmed = songFromMusicXml(loadSatbMusicXml(), { source: 'musicxml' });
    putSong(unconfirmed);

    const scoredata = freshRequire('subpackages/score/utils/scoredata.js');
    assert.throws(
      () => scoredata.buildFullScoreSource(unconfirmed.id),
      (err) => err && err.code === 'SCORE_MAPPING_REQUIRED',
    );
    assert.throws(
      () => scoredata.buildFullScoreSource('imp-nonexistent'),
      (err) => err && err.code === 'SCORE_NOT_FOUND',
    );

    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: unconfirmed.id });
    const res = await triggerScorePdfExport(page);
    assert.equal(res, null);
    const pdfFiles = [...host.files.keys()].filter((p) => p.toLowerCase().endsWith('.pdf'));
    assert.equal(pdfFiles.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T2-F08-02: PDF export on empty / rest-only score never produces corrupt 0-byte PDF', async () => {
  const host = createWxHost({ throwOnNetwork: true });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeRestOnlyRoleXml('NONE'), { title: 'Empty Score' });
    const scorepdf = loadScorePdfModule();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;
    assert.equal(typeof exportFn, 'function', '[FAIL_UNTIL_M3] scorepdf export function missing');

    const source = buildSourceForPdf(model.id);
    let bytes = null;
    let errCaught = null;
    try {
      const out = await exportFn(source, { view: 'mixed' });
      bytes = out && out.bytes ? out.bytes : out;
    } catch (err) {
      errCaught = err;
    }
    if (bytes) {
      await assertValidPdfBytes(bytes, { minPages: 1 });
    } else {
      assert.ok(errCaught && errCaught.message.length > 0, 'Empty score rejection must carry explicit error');
    }
  } finally {
    host.cleanup();
  }
});

test('T2-F08-03: PDF export on 59-measure 雨后轻风有香.musicxml at narrow vs large font size', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadRainMusicXml(), { title: '雨后轻风有香' });
    const scorepdf = loadScorePdfModule();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;
    assert.equal(typeof exportFn, 'function', '[FAIL_UNTIL_M3] scorepdf export function missing');

    const source = buildSourceForPdf(model.id);
    const b20 = await exportFn(source, { view: 'mixed', fontSize: 20, widthPt: 360 });
    const b40 = await exportFn(source, { view: 'mixed', fontSize: 40, widthPt: 360 });
    const p20 = await assertValidPdfBytes(b20.bytes || b20, { minPages: 2 });
    const p40 = await assertValidPdfBytes(b40.bytes || b40, { minPages: 2 });
    assert.ok(p40.pageCount >= p20.pageCount);
  } finally {
    host.cleanup();
  }
});

test('T2-F08-04: PDF export handles FileSystemManager write failure (ENOSPC) gracefully', async () => {
  const host = createWxHost({ failFsWriteError: 'ENOSPC', windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: 'demo-satb-warmup' });
    await triggerScorePdfExport(page);

    assert.equal(Boolean(page.data.exporting), false, 'exporting flag must reset after FS write error');
    const visibleMsg = [page.data.exportNotice, page.data.notice, page.data.errorText, page.data.layoutNotice, ...host.toasts.map((t) => t.title)]
      .filter(Boolean)
      .join(' ');
    assert.ok(visibleMsg.length > 0, 'FS write failure must surface visible error message');
  } finally {
    host.cleanup();
  }
});

test('T2-F08-05: Exported PDF contains no raw unescaped XML or broken xref/EOF', async () => {
  const host = createWxHost({ throwOnNetwork: true });
  try {
    host.bootApp();
    const scorepdf = loadScorePdfModule();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;
    assert.equal(typeof exportFn, 'function', '[FAIL_UNTIL_M3] scorepdf export function missing');

    const source = buildSourceForPdf('demo-satb-warmup');
    const out = await exportFn(source, { view: 'staff' });
    const parsed = await assertValidPdfBytes(out.bytes || out, { minPages: 1 });
    assert.ok(parsed.pageCount >= 1);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// Tier 3 Cross-Feature Combinations (T3-02, T3-03, T3-12)
// ============================================================================

test('T3-02: Confirmed ScoreDoc -> R3 dual view (staff & mixed) -> PDF export', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 375, windowHeight: 700 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(makeFullSemanticsXml(), { title: 'Dual View Export' });
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.ok(page.handleConfirmExportRights());

    toggleScoreViewMode(page, 'staff');
    assert.equal(resolveScoreViewMode(page), 'staff');
    await triggerScorePdfExport(page);

    toggleScoreViewMode(page, 'mixed');
    assert.equal(resolveScoreViewMode(page), 'mixed');
    await triggerScorePdfExport(page);

    const pdfFiles = [...host.files.keys()].filter((p) => p.toLowerCase().endsWith('.pdf'));
    assert.ok(pdfFiles.length >= 1);
    for (const p of pdfFiles) {
      await assertValidPdfBytes(host.files.get(p), { minPages: 1 });
    }
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

test('T3-03: Narrow-screen (360px) reflow + font-size change + 59-measure pagination -> PDF export', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const model = storeConfirmedSatbSong(loadRainMusicXml(), { title: '雨后轻风有香' });
    const page = host.loadPage('subpackages/score/workbench/workbench.js');
    page.onLoad({ songId: model.id });
    assert.ok(page.handleConfirmExportRights());
    assert.equal(page.data.viewportWidth, 360);
    assert.equal(page.data.violations, 0);

    page.handleFontStep({ currentTarget: { dataset: { delta: 4 } } });
    page.handleFontStep({ currentTarget: { dataset: { delta: 4 } } });
    assert.equal(page.data.fontSize, 36);
    assert.equal(page.data.violations, 0);

    toggleScoreViewMode(page, 'mixed');
    await triggerScorePdfExport(page);

    const pdfFiles = [...host.files.keys()].filter((p) => p.toLowerCase().endsWith('.pdf'));
    assert.ok(pdfFiles.length >= 1);
    await assertValidPdfBytes(host.files.get(pdfFiles[pdfFiles.length - 1]), { minPages: 2 });
  } finally {
    host.cleanup();
  }
});

test('T3-12: Real 59-measure fixture (雨后轻风有香.musicxml) -> mapping -> narrow 360px layout -> multi-page PDF export', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const xml = loadRainMusicXml();
    const { songFromMusicXml } = freshRequire('utils/songmodel.js');
    const { putSong } = freshRequire('utils/songstore.js');
    const rawModel = songFromMusicXml(xml, { fallbackTitle: '雨后轻风有香', source: 'musicxml' });
    putSong(rawModel);

    // Confirm through mapping page UI (2-part score: bind S/T -> P1, A/B -> P2, enable unison)
    const mappingPage = host.loadPage('subpackages/omr/mapping/mapping.js');
    mappingPage.onLoad({ id: rawModel.id });
    host.setActionSheetTap(0);
    mappingPage.handleRowTap({ currentTarget: { dataset: { role: 'S' } } });
    mappingPage.handleRowTap({ currentTarget: { dataset: { role: 'T' } } });
    host.setActionSheetTap(1);
    mappingPage.handleRowTap({ currentTarget: { dataset: { role: 'A' } } });
    mappingPage.handleRowTap({ currentTarget: { dataset: { role: 'B' } } });
    mappingPage.handleUnisonChange({ detail: { value: true } });
    assert.equal(mappingPage.data.canConfirm, true);
    mappingPage.handleConfirm();

    const scorePage = host.loadPage('subpackages/score/workbench/workbench.js');
    scorePage.onLoad({ songId: rawModel.id });
    assert.equal(scorePage.data.measureCount, 59);
    assert.equal(scorePage.data.viewportWidth, 360);
    assert.equal(scorePage.data.violations, 0);
    assert.equal(await scorePage.handleExportPdf(), null);
    assert.ok(scorePage.handleConfirmExportRights());

    await triggerScorePdfExport(scorePage);
    const pdfFiles = [...host.files.keys()].filter((p) => p.toLowerCase().endsWith('.pdf'));
    assert.ok(pdfFiles.length >= 1);
    await assertValidPdfBytes(host.files.get(pdfFiles[pdfFiles.length - 1]), { minPages: 2 });
  } finally {
    host.cleanup();
  }
});
