'use strict';

/**
 * E2E Suite — Tier 4: Real-World Application Scenarios (T4-01 .. T4-07).
 *
 * Exercises full end-to-end user workflows with real corpus fixtures in `testdata/choir/`
 * and strict interface contracts across M2 (OMR/proofing/mapping), M3 (dual-view/PDF export),
 * M4 (practice/tempo alignment/privacy), and M5 (subpackages/i18n).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { createWxHost, MP } = require('./helpers/wx-runtime.cjs');
const {
  loadScannedPdf1,
  loadRainMusicXml,
  loadDemoMusicXml,
  makeMultiTempoXml,
  makeDivisiXml,
  makeSyntheticVectorPdfDoc,
} = require('./helpers/fixtures.cjs');
const {
  loadStaffOmr,
  loadRasterOmr,
  loadCoreModel,
  loadPdfLib,
  loadPdfJs,
} = require('./helpers/ts-bridge.cjs');

function freshRequire(relPath) {
  const full = path.join(MP, relPath);
  delete require.cache[require.resolve(full)];
  return require(full);
}

function loadM2StaffOmrBridge() {
  return freshRequire('subpackages/omr/utils/omr-staff.js');
}

function loadM2OmrStore() {
  const p = path.join(MP, 'utils', 'omrstore.js');
  if (!fs.existsSync(p)) {
    assert.fail('[FAIL_UNTIL_M2] OMR provenance sidecar store missing (expected miniprogram/utils/omrstore.js)');
  }
  delete require.cache[require.resolve(p)];
  return require(p);
}

function loadM3ScorePdf() {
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

async function verifyPdfDoc(bytes, minPages) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  assert.ok(u8.byteLength > 500, `PDF byteLength (${u8.byteLength}) too small`);
  assert.ok(Buffer.from(u8.subarray(0, 8)).toString('ascii').startsWith('%PDF-'));
  const { PDFDocument, PDFName, PDFArray, PDFRawStream, PDFRef } = loadPdfLib();
  const pdfDoc = await PDFDocument.load(u8);
  const count = pdfDoc.getPageCount();
  assert.ok(count >= (minPages || 1), `Expected >= ${minPages || 1} PDF pages, got ${count}`);
  for (const page of pdfDoc.getPages()) {
    const contents = page.node.get(PDFName.of('Contents'));
    assert.ok(contents, 'PDF page missing /Contents');
    const streams = [];
    const walk = (o) => {
      const r = o instanceof PDFRef ? pdfDoc.context.lookup(o) : o;
      if (!r) return;
      if (r instanceof PDFArray) {
        for (let i = 0; i < r.size(); i++) walk(r.get(i));
      } else if (r instanceof PDFRawStream || r.contents) {
        streams.push(r);
      }
    };
    walk(contents);
    assert.ok(streams.length > 0);
    const decoded = streams.map((s) => {
      const raw = Buffer.from(s.contents);
      const dict = s.dict ? s.dict.toString() : '';
      if (/FlateDecode/.test(dict)) {
        try { return zlib.inflateSync(raw).toString('latin1'); } catch { return raw.toString('latin1'); }
      }
      return raw.toString('latin1');
    }).join('\n');
    assert.ok(decoded.trim().length > 0, 'PDF page content stream must be non-empty');
  }
  return pdfDoc;
}

// ============================================================================
// T4-01: 11-Page Scanned Choir Score (身骑白马) Full Offline Pipeline
// ============================================================================

test('T4-01: 11-page scanned choir score (身骑白马) full local offline ingestion -> page-by-page OMR -> proofing -> ScoreDoc -> PDF export -> practice', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const pdfBytes = loadScannedPdf1();
    const pdfPath = `${host.stub.env.USER_DATA_PATH}/shenqibaima.pdf`;
    host.stub.getFileSystemManager().writeFileSync(pdfPath, pdfBytes.buffer, 'binary');
    host.setChooseFiles([{ name: '身骑白马_扫描版.pdf', path: pdfPath, size: pdfBytes.byteLength }]);

    // Step 1: Import page inspection (memory-safe lazy indexing)
    const imp = host.loadPage('pages/import/import.js');
    imp.onLoad({ offline: '1' });
    imp.handleChoose();
    assert.equal(imp.data.pdfPages.length, 11, 'Must extract all 11 pages of 身骑白马 PDF');
    assert.ok(imp.data.pdfKey, 'Multi-page PDF must register pending pdfKey');
    assert.equal(host.networkCalls.length, 0);

    const pdfimage = freshRequire('subpackages/omr/utils/pdfimage.js');
    assert.equal(typeof pdfimage.inspectPdfPages, 'function');
    assert.equal(typeof pdfimage.extractPageImage, 'function');
    const indexed = pdfimage.inspectPdfPages(new Uint8Array(pdfBytes));
    assert.equal(indexed.pages.length, 11);
    const p1Img = pdfimage.extractPageImage(new Uint8Array(pdfBytes), indexed.pages[0]);
    const p11Img = pdfimage.extractPageImage(new Uint8Array(pdfBytes), indexed.pages[10]);
    assert.equal(p1Img.width, 1587);
    assert.equal(p11Img.width, 1587);

    // Step 2: Navigate to OMR staff mode and run genuine 11-page offline OMR
    imp.handlePdfFullStaffTap();
    const toOmr = host.lastNav();
    assert.ok(toOmr && toOmr.url.startsWith('/subpackages/omr/omr/omr?mode=staff'));
    const qOmr = host.queryOf(toOmr.url);

    const omrPage = host.loadPage('subpackages/omr/omr/omr.js');
    omrPage.onLoad({ mode: 'staff', pdfKey: qOmr.get('pdfKey'), title: qOmr.get('title') });
    const omrRes = await omrPage.recognizeStaffPdf(qOmr.get('pdfKey'), { yieldBetweenPages: false });
    assert.ok(omrRes && omrRes.result && omrRes.session, '11-page offline scanned OMR must succeed');
    assert.equal(omrPage.data.staffReady, true);
    assert.equal(omrPage.data.staffPages.length, 11);
    assert.equal(omrPage.data.staffProgress.done, 11);
    assert.equal(omrPage.data.staffProgress.total, 11);
    assert.equal(host.networkCalls.length, 0);

    const state0 = omrPage.staffSession.getState();
    assert.ok(Object.keys(state0.noteBoxes || {}).length > 0, 'Must retain noteBoxes provenance');
    assert.ok(state0.parts && state0.parts.length >= 2, 'Must separate staves/parts');

    // Step 3: Ambiguity blocking -> proofing resolution -> MusicXML -> ScoreDoc + omrstore
    if (omrPage.data.hasAmbiguity) {
      assert.equal(omrPage.data.canConfirm, false);
      const navCountBefore = host.nav.length;
      omrPage.handleConfirm();
      assert.equal(host.nav.length, navCountBefore, 'Unresolved ambiguities must block OMR confirmation');
      // First resolve mark-conflict items one-by-one (splice shifts markIndex)
      while (true) {
        const markAmb = (omrPage.data.ambiguities || []).find((a) => !a.resolved && a.kind === 'mark-conflict');
        if (!markAmb) break;
        omrPage.handleFixMarkConflict({ currentTarget: { dataset: { markIndex: markAmb.markIndex } } });
      }
      // Split vocal polyphony chords to voice=2 so SATB lanes stay monophonic
      while (true) {
        const polyAmb = (omrPage.data.ambiguities || []).find((a) => !a.resolved && a.kind === 'chord-polyphony');
        if (!polyAmb) break;
        omrPage.staffSession.splitChordVoice(
          { partId: polyAmb.partId, measureIndex: polyAmb.measure, entryIndex: polyAmb.entry },
          { keepNoteIndex: 0, secondaryVoice: 2 },
        );
        omrPage.syncStaffView();
      }
      // Resolve remaining review ambiguities (duration/tempo)
      for (const amb of (omrPage.data.ambiguities || []).filter((a) => !a.resolved)) {
        omrPage.handleResolveAmbiguity({ currentTarget: { dataset: { id: amb.id } } });
      }
    }
    assert.equal(omrPage.data.hasAmbiguity, false);
    assert.equal(omrPage.data.canConfirm, true);
    omrPage.handleConfirm();

    const toMap = host.lastNav();
    assert.ok(toMap && toMap.url.startsWith('/subpackages/omr/mapping/mapping?id='));
    const songId = host.queryOf(toMap.url).get('id');

    const omrstore = loadM2OmrStore();
    const { getSong, putSong } = freshRequire('utils/songstore.js');
    const { confirmMapping } = freshRequire('utils/songmodel.js');
    const storedModel = getSong(songId);
    assert.ok(storedModel && storedModel.xml.includes('<note id="omr'), 'Confirmed OMR XML must carry <note id="omrK">');
    assert.equal(omrstore.getOmr(songId, storedModel.revision).valid, true);

    // Step 4: Confirm SATB mapping (resolving any divisi/unison cleanly)
    const mapPage = host.loadPage('subpackages/omr/mapping/mapping.js');
    mapPage.onLoad({ id: songId });
    if (!mapPage.data.rows.every((r) => r.lane)) {
      const lanes = storedModel.lanes || [];
      for (let i = 0; i < mapPage.data.rows.length; i++) {
        if (!mapPage.data.rows[i].lane && lanes.length) {
          host.setActionSheetTap(i % lanes.length);
          mapPage.handleRowTap({ currentTarget: { dataset: { role: mapPage.data.rows[i].role } } });
        }
      }
    }
    if (mapPage.data.hasUnison && !mapPage.data.unisonAllowed) {
      mapPage.handleUnisonChange({ detail: { value: true } });
    }
    mapPage.handleConfirm();
    // If polyphony on vocal lane blocks confirm without explicit NoteChoice, resolve first chord choices via projectChoir
    if (!getSong(songId).mapping) {
      const core = loadCoreModel();
      const doc = core.loadScoreDoc(storedModel.xml);
      const lanes = storedModel.lanes;
      const vocalLane = lanes.find((l) => !/piano|伴奏/i.test(l.partId)) || lanes[0];
      const part = doc.songs[0].parts.find((p) => p.id === vocalLane.partId);
      const choicesFor = (noteIdx) => {
        const out = [];
        part.measures.forEach((m, mi) => {
          m.elements.forEach((e, ei) => {
            if (e.kind === 'chord' && !e.rest && e.staff === vocalLane.staff && e.voice === vocalLane.voice && e.notes.length > 1) {
              out.push({ measure: mi, entry: ei, signature: core.chordSignature(e), noteIndex: Math.min(noteIdx, e.notes.length - 1) });
            }
          });
        });
        return out;
      };
      const bindings = ['S', 'A', 'T', 'B'].map((role, idx) => ({
        role,
        partId: vocalLane.partId,
        staff: vocalLane.staff,
        voice: vocalLane.voice,
        name: role,
        confirmed: true,
        allowUnison: true,
        notes: choicesFor(idx),
      }));
      putSong(confirmMapping(storedModel, bindings));
    }

    // Step 5: Dual-view scoreview (Staff + Mixed) + multi-page PDF export + practice handoff
    const sv = host.loadPage('subpackages/score/workbench/workbench.js');
    sv.onLoad({ songId, role: 'S' });
    assert.equal(
      sv.data.fallback,
      false,
      `[FAIL_UNTIL_M2] scoreview blocked on 11-page 身骑白马 OMR mapping/projection (${sv.data.notice || sv.data.layoutNotice})`,
    );
    assert.ok(sv.data.view === 'staff' || sv.data.view === 'mixed');
    sv.handleViewChange({ currentTarget: { dataset: { view: 'staff' } } });
    assert.equal(sv.data.view, 'staff');
    sv.handleViewChange({ currentTarget: { dataset: { view: 'mixed' } } });
    assert.equal(sv.data.view, 'mixed');

    // Contract A Exit 3: newly OMR-imported score blocks PDF export until explicit rights confirmation
    assert.equal(await sv.handleExportPdf(), null);
    assert.ok(sv.handleConfirmExportRights());
    await sv.handleExportPdf();
    const pdfOut = [...host.files.keys()].find((k) => k.toLowerCase().endsWith('.pdf') && k !== pdfPath);
    assert.ok(pdfOut, 'Exported PDF must be written to USER_DATA_PATH');
    await verifyPdfDoc(host.files.get(pdfOut), 2);

    sv.handlePractice();
    assert.equal(sv.data.mode, 'practice');
    assert.equal(sv.data.songId, songId);
    assert.ok(sv.role);
    const pr = sv;
    assert.notEqual(pr.data.phase, 'unsupported');
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// T4-02: 59-Measure Multi-Part Score (雨后轻风有香.musicxml) Pagination, PDF & Practice
// ============================================================================

test('T4-02: 59-measure score (雨后轻风有香.musicxml) dual-view pagination, PDF export & practice', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const xml = loadRainMusicXml();
    const xmlPath = `${host.stub.env.USER_DATA_PATH}/rain.musicxml`;
    host.stub.getFileSystemManager().writeFileSync(xmlPath, xml, 'utf8');
    host.setChooseFiles([{ name: '雨后轻风有香.musicxml', path: xmlPath, size: xml.length }]);

    const imp = host.loadPage('pages/import/import.js');
    imp.onLoad();
    imp.handleChoose();
    const songId = host.queryOf().get('id');

    const mapPage = host.loadPage('subpackages/omr/mapping/mapping.js');
    mapPage.onLoad({ id: songId });
    host.setActionSheetTap(0);
    mapPage.handleRowTap({ currentTarget: { dataset: { role: 'S' } } });
    mapPage.handleRowTap({ currentTarget: { dataset: { role: 'T' } } });
    host.setActionSheetTap(1);
    mapPage.handleRowTap({ currentTarget: { dataset: { role: 'A' } } });
    mapPage.handleRowTap({ currentTarget: { dataset: { role: 'B' } } });
    mapPage.handleUnisonChange({ detail: { value: true } });
    assert.equal(mapPage.data.canConfirm, true);
    mapPage.handleConfirm();

    const sv = host.loadPage('subpackages/score/workbench/workbench.js');
    sv.onLoad({ songId, role: 'S' });
    assert.equal(sv.data.measureCount, 59);
    assert.equal(sv.data.viewportWidth, 360);
    assert.equal(sv.data.violations, 0);

    // Require M3 dual-view toggle + multi-page PDF export
    assert.ok(
      sv.data.view === 'staff' || sv.data.view === 'mixed',
      '[FAIL_UNTIL_M3] scoreview must expose Staff/Mixed dual-view mode for 雨后轻风有香',
    );
    const { buildFullScoreSource } = freshRequire('subpackages/score/utils/scoredata.js');
    const scorepdf = loadM3ScorePdf();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;
    assert.equal(typeof exportFn, 'function', '[FAIL_UNTIL_M3] scorepdf export function missing');
    const pdfOut = await exportFn(buildFullScoreSource(songId), { view: 'mixed', widthPt: 360 });
    await verifyPdfDoc(pdfOut.bytes || pdfOut, 2);

    sv.handlePractice();
    assert.equal(sv.data.mode, 'practice');
    const pr = sv;
    assert.equal(pr.data.bpm, 82);
    assert.equal(pr.data.measureCount, 59);
    pr.handleCue();
    assert.ok(host.audio.tones.length >= 1);
    assert.equal(host.networkCalls.length, 0);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// T4-03: Mid-Song Tempo-Changing Choir Score Practice Under BPM Scaling
// ============================================================================

test('T4-03: Mid-song tempo-changing choir score practice under BPM slowdown/speedup scaling', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const { TempoClock } = loadCoreModel();
    const { songFromMusicXml, confirmMapping } = freshRequire('utils/songmodel.js');
    const { putSong } = freshRequire('utils/songstore.js');
    const scoredata = freshRequire('subpackages/score/utils/scoredata.js');

    const multiXml = makeMultiTempoXml({
      title: 'Multi-Tempo 60-120-80',
      measures: 4,
      tempos: [
        { measure: 0, beat: 0, bpm: 60 },
        { measure: 2, beat: 0, bpm: 120 },
        { measure: 3, beat: 0, bpm: 80 },
      ],
    });
    const m0 = songFromMusicXml(multiXml, { title: 'Multi-Tempo 60-120-80' });
    const model = confirmMapping(
      m0,
      m0.lanes.slice(0, 4).map((l, i) => ({ ...l, role: ['S', 'A', 'T', 'B'][i], name: l.partId, confirmed: true })),
    );
    putSong(model);

    // 1) Test demo.musicxml (90 -> 72) at 45 BPM and 135 BPM via scoreview <-> practice round-trip
    const prDemo = host.loadPage('subpackages/score/workbench/workbench.js');
    prDemo.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    prDemo.handleBpmInput({ detail: { value: '45' } });
    assert.ok(Math.abs(prDemo.plan.durationSeconds - 24.0) < 1e-9);
    prDemo.handleScore();
    assert.equal(prDemo.data.mode, 'view');
    prDemo.handlePractice();
    assert.equal(prDemo.data.mode, 'practice');
    assert.equal(prDemo.data.bpm, 45);

    // 2) Test 60 -> 120 -> 80 scaled 1.5x (90 -> 180 -> 120) with active metronome, piano, and cursor
    const pr = host.loadPage('subpackages/score/workbench/workbench.js');
    pr.onLoad({ mode: 'practice', songId: model.id, role: 'S', bpm: '90' });
    pr.toggleMetronome();
    pr.togglePiano();
    await pr.handleStart();

    try {
      const clock = new TempoClock(pr.plan.tempos, 1);
      const svScaled = scoredata.buildScoreData(model.id, { speed: 90 / 60 });
      assert.ok(Math.abs(svScaled.durationSeconds - pr.plan.durationSeconds) < 1e-9);

      // Step through all 16 beats across the 2 tempo boundaries (beat 8: 60->120, beat 12: 120->80)
      for (let b = 0; b < 16; b++) {
        host.audio.currentTime = pr.planStartClock + clock.secondsAt(b) - 0.05;
        pr.feedAudio();
        host.audio.currentTime = pr.planStartClock + clock.secondsAt(b) + 0.02;
        pr.feedAudio();
        pr.tick();
      }
      const metronomeClicks = host.audio.clicks.slice(pr.countIn.count);
      assert.equal(metronomeClicks.length, pr.plan.clicks.length);
      for (let i = 0; i < pr.plan.clicks.length; i++) {
        assert.ok(Math.abs((metronomeClicks[i].at - pr.planStartClock) - clock.secondsAt(i)) < 1e-9);
      }
      const planBuffers = host.audio.buffers.filter((b) => b.at >= pr.planStartClock - 1e-6);
      for (let i = 0; i < pr.plan.notes.length; i++) {
        assert.ok(Math.abs((planBuffers[i].at - pr.planStartClock) - clock.secondsAt(pr.plan.notes[i].startBeat)) < 1e-9);
      }
    } finally {
      pr.unload();
    }
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// T4-04: Vector PDF OMR (recognizeStaffDoc) Preservation Alongside Scanned PDF Path
// ============================================================================

test('T4-04: Vector PDF OMR (recognizeStaffDoc) preservation alongside scanned PDF path converging on ScoreDoc + PerformancePlan', async () => {
  const pdfjs = await loadPdfJs();
  const staffOmr = loadStaffOmr();
  const core = loadCoreModel();

  // 1) Vector PDF path (preserved intact)
  const vecDoc = makeSyntheticVectorPdfDoc(pdfjs.OPS);
  assert.equal(await staffOmr.isStaffPdf(vecDoc, pdfjs.OPS), true);
  const vecRes = await staffOmr.recognizeStaffDoc(vecDoc, pdfjs.OPS, staffOmr.loadGlyphMap(), undefined, {
    title: 'Vector Staff',
    noteIds: true,
  });
  assert.ok(vecRes.notes >= 50);
  assert.ok(vecRes.musicxml.includes('<note id="omr'));
  assert.ok(vecRes.detail && vecRes.detail.noteBoxes.size === vecRes.notes);

  const vecScore = core.loadScoreDoc(vecRes.musicxml);
  const vecLanes = core.enumerateLanes(vecScore);
  const vecBindings = ['S', 'A', 'T', 'B'].map((role) => ({
    role,
    ...vecLanes[0],
    name: role,
    confirmed: true,
    allowUnison: true,
  }));
  const vecProj = core.projectChoir(vecScore, { version: 1, revision: 'vec1', bindings: vecBindings }, 'vec1');
  assert.ok(vecProj.doc);
  const vecPlan = core.compilePerformance(vecProj.doc, 'vec1', { role: 'S', speed: 1 });
  assert.ok(vecPlan.notes.length >= 50);

  // 2) Scanned PDF path must be rejected by isStaffPdf and handled by recognizeRasterSong + M2 offline scanned OMR
  const scannedBytes = loadScannedPdf1();
  const scannedPdf = await pdfjs.getDocument({ data: new Uint8Array(scannedBytes) }).promise;
  assert.equal(await staffOmr.isStaffPdf(scannedPdf, pdfjs.OPS), false);
  if (scannedPdf && typeof scannedPdf.destroy === 'function') await scannedPdf.destroy();

  const pdfimage = freshRequire('subpackages/omr/utils/pdfimage.js');
  const indexed = pdfimage.inspectPdfPages(new Uint8Array(scannedBytes));
  const p1Img = pdfimage.extractPageImage(new Uint8Array(scannedBytes), indexed.pages[0]);
  const { PDFDocument } = loadPdfLib();
  const onePageDoc = await PDFDocument.create();
  const emb = await onePageDoc.embedPng(p1Img.bytes);
  const pg = onePageDoc.addPage([595, 842]);
  pg.drawImage(emb, { x: 0, y: 0, width: 595, height: 842 });
  const onePagePdf = await onePageDoc.save();

  const onePdfJs = await pdfjs.getDocument({ data: new Uint8Array(onePagePdf) }).promise;
  const rasterOmr = loadRasterOmr();
  const rasterRes = await rasterOmr.recognizeRasterSong(
    [{ pdf: onePdfJs, OPS: pdfjs.OPS }],
    rasterOmr.loadRasterGlyphMap(),
    { title: 'Scanned P1', noteIds: true },
  );
  if (onePdfJs && typeof onePdfJs.destroy === 'function') await onePdfJs.destroy();
  assert.ok(rasterRes.xml && rasterRes.xml.includes('<note id="omr'), 'recognizeRasterSong must emit <note id="omrK">');
  assert.ok(rasterRes.noteBoxes.size > 0);

  const omrStaff = loadM2StaffOmrBridge();
  assert.equal(typeof omrStaff.recognizeScannedPdf, 'function', '[FAIL_UNTIL_M2] M2 scanned OMR entrypoint required alongside vector path');
  const scannedRes = await omrStaff.recognizeScannedPdf(new Uint8Array(onePagePdf), {
    title: 'Scanned Path',
    yieldBetweenPages: false,
  });
  for (const amb of scannedRes.session.getAmbiguities()) {
    if (!amb.resolved) scannedRes.session.resolveAmbiguity(amb.id);
  }
  const scannedXml = scannedRes.session.exportMusicXml();
  const scannedDoc = core.loadScoreDoc(scannedXml);
  assert.equal(scannedDoc.songs.length, 1);
  const sLanes = core.enumerateLanes(scannedDoc);
  const vocalLanes = sLanes.filter((l) => l.partId === 'P1' || l.partId === 'P2');
  const sBindings = ['S', 'A', 'T', 'B'].map((role, i) => ({
    role,
    ...(vocalLanes[i % vocalLanes.length] || sLanes[0]),
    name: role,
    confirmed: true,
    allowUnison: true,
  }));
  const sProj = core.projectChoir(scannedDoc, { version: 1, revision: 'scan1', bindings: sBindings }, 'scan1');
  assert.ok(sProj.doc, 'Scanned OMR ScoreDoc must project cleanly onto SATB: ' + JSON.stringify(sProj.issues));
  const sPlan = core.compilePerformance(sProj.doc, 'scan1', { role: 'S', speed: 1 });
  assert.ok(sPlan.durationSeconds > 0);
});

// ============================================================================
// T4-05: Offline Privacy & Missing-Mic Rehearsal Across Pages + zh/en i18n Switch
// ============================================================================

test('T4-05: Offline privacy & missing-mic rehearsal across pages + zh/en i18n switch', async () => {
  // Phase A: English locale, no recorder, network spy active
  const hostEn = createWxHost({ language: 'en', hasRecorder: false, throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    const appEn = hostEn.bootApp();
    const requiredSections = ['select', 'importPage', 'omrPage', 'mapping', 'scorePage', 'practice', 'result', 'about', 'shareLanding'];
    for (const sec of requiredSections) {
      assert.ok(
        appEn.globalData.branding.en && appEn.globalData.branding.en[sec],
        `[FAIL_UNTIL_M5] branding.en.${sec} must be populated for full en i18n parity`,
      );
    }

    const landing = hostEn.loadPage('pages/share-landing/index.js');
    landing.onLoad({});
    assert.equal(landing.data.branding.shareLanding.libraryButton, 'Go to Library');
    assert.deepEqual(hostEn.lastNav(), { type: 'switchTab', url: '/pages/select/select' });
    const sel = hostEn.loadPage('pages/select/select.js');
    sel.onLoad({});
    sel.show();
    if (sel.pendingChoirRefresh) await sel.pendingChoirRefresh;
    const nonChoirHomeCalls = hostEn.networkCalls.filter((c) => {
      if (!c) return true;
      if (c.api === 'wx.cloud.init') return false;
      if (c.api === 'wx.cloud.callFunction' && c.args?.[0]?.data?.action === 'listMyChoirs') return false;
      return true;
    });
    assert.equal(nonChoirHomeCalls.length, 0);
    const callsBeforeScoreAndPractice = hostEn.networkCalls.length;
    const sv = hostEn.loadPage('subpackages/score/workbench/workbench.js');
    sv.onLoad({ songId: 'demo-satb-warmup', role: 'S' });
    sv.handlePractice();

    const pr = hostEn.loadPage('subpackages/score/workbench/workbench.js');
    pr.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    assert.equal(pr.data.demoMode, true);
    await pr.handleStart();
    hostEn.advanceAudioClock(2.5);
    pr.tick();
    pr.handleStop();

    assert.equal(appEn.globalData.lastPractice, null);
    assert.equal(hostEn.networkCalls.length, callsBeforeScoreAndPractice);
  } finally {
    hostEn.cleanup();
  }

  // Phase B: zh_CN locale
  const hostZh = createWxHost({ language: 'zh_CN', hasRecorder: false, throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    const appZh = hostZh.bootApp();
    assert.equal(appZh.globalData.branding.select.startPractice, '练唱');
    const pr = hostZh.loadPage('subpackages/score/workbench/workbench.js');
    pr.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    assert.equal(pr.data.branding.practice.startButton, '开始练唱');
    assert.equal(hostZh.networkCalls.length, 0);
  } finally {
    hostZh.cleanup();
  }
});

// ============================================================================
// T4-06: Ambiguous Divisi / Unconfirmed Mapping Gate Scenario
// ============================================================================

test('T4-06: Ambiguous divisi / unconfirmed mapping gate blocks scoreview/PDF/practice until resolved', async () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const core = loadCoreModel();
    const divisiXml = makeDivisiXml();
    const { songFromMusicXml, confirmMapping } = freshRequire('utils/songmodel.js');
    const { putSong } = freshRequire('utils/songstore.js');

    const model = songFromMusicXml(divisiXml, { title: 'Divisi Gate' });
    putSong(model);
    const doc = core.loadScoreDoc(divisiXml);

    // 1) Unresolved divisi returns polyphony (never picks highest note silently)
    const baseBindings = ['S', 'A', 'T', 'B'].map((role) => ({
      role,
      partId: role,
      staff: 1,
      voice: 1,
      confirmed: true,
    }));
    const polyRes = core.projectChoir(doc, { version: 1, revision: model.revision, bindings: baseBindings }, model.revision);
    assert.equal(polyRes.doc, null);
    assert.ok(polyRes.issues.some((i) => i.code === 'polyphony' && i.role === 'S'));

    // 2) Partial NoteChoice (noteIndex 0 assigned to S, noteIndex 1 omitted) returns unassigned
    const c0 = doc.songs[0].parts[0].measures[0].elements[0];
    const c2 = doc.songs[0].parts[0].measures[0].elements[2];
    const partialBindings = [
      {
        role: 'S', partId: 'S', staff: 1, voice: 1, name: 'S', confirmed: true, allowUnison: true,
        notes: [
          { measure: 0, entry: 0, signature: core.chordSignature(c0), noteIndex: 0 },
          { measure: 0, entry: 2, signature: core.chordSignature(c2), noteIndex: 0 },
        ],
      },
      { role: 'A', partId: 'A', staff: 1, voice: 1, name: 'A', confirmed: true },
      { role: 'T', partId: 'T', staff: 1, voice: 1, name: 'T', confirmed: true },
      { role: 'B', partId: 'B', staff: 1, voice: 1, name: 'B', confirmed: true },
    ];
    const partialRes = core.projectChoir(doc, {
      version: 1,
      revision: model.revision,
      bindings: partialBindings,
    }, model.revision);
    assert.equal(partialRes.doc, null);
    assert.ok(partialRes.issues.some((i) => i.code === 'unassigned'));

    // 3) Unconfirmed model blocks scoreview, practice, and PDF export
    const svBlocked = host.loadPage('subpackages/score/workbench/workbench.js');
    svBlocked.onLoad({ songId: model.id });
    assert.equal(svBlocked.data.fallback, true);
    assert.equal(svBlocked.data.fallbackSystems.length, 0);

    const prBlocked = host.loadPage('subpackages/score/workbench/workbench.js');
    prBlocked.onLoad({ mode: 'practice', songId: model.id, role: 'S' });
    assert.equal(host.lastNav().type, 'redirect');
    assert.ok(host.lastNav().url.startsWith('/subpackages/omr/mapping/mapping'));

    const { buildFullScoreSource } = freshRequire('subpackages/score/utils/scoredata.js');
    assert.throws(() => buildFullScoreSource(model.id), (err) => err && err.code === 'SCORE_MAPPING_REQUIRED');

    const scorepdf = loadM3ScorePdf();
    const exportFn = scorepdf.exportScorePdf || scorepdf.generateScorePdf || scorepdf.exportPdf;

    // 4) Explicit NoteChoice on RoleBinding.notes resolves divisi and unblocks scoreview, PDF export, and practice
    const resolvedBindings = [
      {
        role: 'S', partId: 'S', staff: 1, voice: 1, name: 'S', confirmed: true, allowUnison: true,
        notes: [
          { measure: 0, entry: 0, signature: core.chordSignature(c0), noteIndex: 0 },
          { measure: 0, entry: 2, signature: core.chordSignature(c2), noteIndex: 0 },
        ],
      },
      {
        role: 'A', partId: 'S', staff: 1, voice: 1, name: 'A', confirmed: true, allowUnison: true,
        notes: [
          { measure: 0, entry: 0, signature: core.chordSignature(c0), noteIndex: 1 },
          { measure: 0, entry: 2, signature: core.chordSignature(c2), noteIndex: 1 },
        ],
      },
      { role: 'T', partId: 'T', staff: 1, voice: 1, name: 'T', confirmed: true },
      { role: 'B', partId: 'B', staff: 1, voice: 1, name: 'B', confirmed: true },
    ];
    const okProj = core.projectChoir(doc, {
      version: 1,
      revision: model.revision,
      bindings: resolvedBindings,
    }, model.revision);
    assert.ok(okProj.doc && okProj.issues.length === 0);

    const confirmed = confirmMapping(model, resolvedBindings);
    putSong(confirmed);

    const svOk = host.loadPage('subpackages/score/workbench/workbench.js');
    svOk.onLoad({ songId: confirmed.id, role: 'S' });
    assert.equal(svOk.data.fallback, false);
    const pdfOut = await exportFn(buildFullScoreSource(confirmed.id), { view: 'mixed' });
    await verifyPdfDoc(pdfOut.bytes || pdfOut, 1);

    const prOk = host.loadPage('subpackages/score/workbench/workbench.js');
    prOk.onLoad({ mode: 'practice', songId: confirmed.id, role: 'A' });
    assert.equal(prOk.data.phase, 'ready');
    assert.equal(prOk.plan.notes[0].pitch, 76); // E5 assigned to A
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// T4-07: Source Revision Edit & Re-Proofing Invalidation Scenario
// ============================================================================

test('T4-07: Source revision edit & re-proofing invalidation across OMR sidecar, mapping, scoreview, and practice', () => {
  const host = createWxHost({ throwOnNetwork: true, windowWidth: 360, windowHeight: 640 });
  try {
    host.bootApp();
    const omrStore = loadM2OmrStore();
    const core = loadCoreModel();
    const { songFromMusicXml, confirmMapping } = freshRequire('utils/songmodel.js');
    const { putSong } = freshRequire('utils/songstore.js');

    const xmlA = loadDemoMusicXml();
    const mA0 = songFromMusicXml(xmlA, { source: 'omr', title: 'Revision A' });
    const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
      role,
      partId: role,
      staff: 1,
      voice: 1,
      name: role,
      confirmed: true,
    }));
    const mA = confirmMapping(mA0, bindings);
    putSong(mA);

    omrStore.putOmr({
      songId: mA.id,
      revision: mA.revision,
      mode: 'raster',
      noteBoxes: { omr1: { page: 1, box: { left: 10, top: 20, right: 30, bottom: 40 } } },
      confirmed: true,
      hasAmbiguity: false,
    });
    assert.equal(omrStore.getOmr(mA.id, mA.revision).valid, true);

    // Edit one pitch in source XML -> revision_B !== revision_A
    const xmlB = xmlA.replace('<step>C</step><octave>5</octave>', '<step>D</step><octave>5</octave>');
    const mB0 = songFromMusicXml(xmlB, { source: 'omr', title: 'Revision B' });
    assert.notEqual(mB0.revision, mA.revision);

    // 1) Old sidecar invalidated for revision_B
    const staleSidecar = omrStore.getOmr(mA.id, mB0.revision);
    assert.equal(staleSidecar.valid, false);
    assert.equal(staleSidecar.stale, true);

    // 2) Old mapping fails projectChoir with revision issue
    const docB = core.loadScoreDoc(xmlB);
    const staleProj = core.projectChoir(docB, mA.mapping, mB0.revision);
    assert.equal(staleProj.doc, null);
    assert.ok(staleProj.issues.some((i) => i.code === 'revision'));

    // 3) Storing updated XML with stale mapping blocks scoreview and practice until re-confirmed
    const staleRecord = { ...mA, xml: xmlB, revision: mB0.revision };
    putSong(staleRecord);

    const svStale = host.loadPage('subpackages/score/workbench/workbench.js');
    svStale.onLoad({ songId: staleRecord.id });
    assert.equal(svStale.data.fallback, true);
    assert.equal(svStale.data.fallbackSystems.length, 0);

    const prStale = host.loadPage('subpackages/score/workbench/workbench.js');
    prStale.onLoad({ mode: 'practice', songId: staleRecord.id, role: 'S' });
    assert.equal(host.lastNav().type, 'redirect');
    assert.ok(host.lastNav().url.startsWith('/subpackages/omr/mapping/mapping'));

    // 4) Re-confirming at revision_B restores scoreview & practice
    const reconfirmed = confirmMapping(staleRecord, bindings);
    putSong(reconfirmed);
    const svOk = host.loadPage('subpackages/score/workbench/workbench.js');
    svOk.onLoad({ songId: reconfirmed.id, role: 'S' });
    assert.equal(svOk.data.fallback, false);
    const prOk = host.loadPage('subpackages/score/workbench/workbench.js');
    prOk.onLoad({ mode: 'practice', songId: reconfirmed.id, role: 'S' });
    assert.equal(prOk.data.phase, 'ready');
    assert.equal(prOk.plan.notes[0].pitch, 74); // D5 after source edit
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// T4-08: 3-Role CC0 Choir + Share + Revocation + Takedown E2E Scenario
// ============================================================================

test('T4-08: 3-role CC0 choir workspace + share-landing + Contract A + revocation + takedown E2E', async () => {
  const { createLibraryHost } = require('../../cloud/score-library.node16.test.cjs');
  const server = createLibraryHost({ openid: 'leader_alice', autoQuarantineThreshold: 3 });

  const makeCloudStub = () => ({
    init() {},
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  });

  // 1. Leader (Alice): imports CC0 score, confirms SATB, creates choir, publishes choir score, and creates share token
  const leaderHost = createWxHost();
  let choirId;
  let inviteCode;
  let scoreId;
  let shareToken;
  try {
    leaderHost.stub.cloud = makeCloudStub();
    leaderHost.bootApp();
    const { songFromMusicXml, confirmMapping } = freshRequire('utils/songmodel.js');
    const { putSong } = freshRequire('utils/songstore.js');
    const cloudLibrary = freshRequire('utils/cloud-library.js');

    const xml = loadDemoMusicXml();
    const base = songFromMusicXml(xml, { source: 'musicxml', fallbackTitle: 'CC0 合唱新编' });
    const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
      role, partId: role, staff: 1, voice: 1, name: role, confirmed: true,
    }));
    const confirmed = {
      ...confirmMapping(base, bindings),
      rights: {
        licenseSource: 'original_cc0',
        visibility: 'private_local',
        allowForwardAndBackup: true,
        allowVectorPdfExport: true,
        choirId: null,
        ownerOpenId: null,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    putSong(confirmed);

    const leaderWs = leaderHost.loadPage('subpackages/choir/workspace/workspace.js', { query: {} });
    leaderWs.handleCreateNameInput({ detail: { value: '晨光测试团' } });
    const createdChoir = await leaderWs.handleCreateChoir();
    choirId = createdChoir.choirId;
    inviteCode = createdChoir.inviteCode;

    leaderWs.handleSelectPublishSong({ currentTarget: { dataset: { id: confirmed.id } } });
    leaderWs.handleToggleAllowPdf({ detail: { value: true } });
    const published = await leaderWs.handlePublishScore();
    scoreId = published.scoreId;
    assert.equal(published.licenseSource, 'choir_authorized');
    assert.equal(published.visibility, 'choir_only');
    assert.equal(published.allowForwardAndBackup, false);

    const selectPage = leaderHost.loadPage('pages/select/select.js', { autoLoad: true });
    selectPage.show();
    const shareRes = await selectPage.handleShareSong({ currentTarget: { dataset: { id: confirmed.id } } });
    shareToken = shareRes.shareToken;
    assert.ok(shareToken);

    // 2. Member (Bob): joins choir via share-landing?choirId=...&inviteCode=..., opens choir score, submits errata, exports online only
    server.user('member_bob');
    const bobHost = createWxHost();
    try {
      bobHost.stub.cloud = makeCloudStub();
      bobHost.bootApp();
      const { getSong } = freshRequire('utils/songstore.js');
      const bobLib = freshRequire('utils/cloud-library.js');

      const inviteLanding = bobHost.loadPage('pages/share-landing/index.js', {
        query: { choirId, inviteCode },
      });
      assert.equal(inviteLanding.data.mode, 'invite');
      await inviteLanding.handleJoinChoir();
      assert.equal(bobHost.lastNav().type, 'redirect');
      assert.match(bobHost.lastNav().url, /^\/subpackages\/choir\/workspace\/workspace\?choirId=/);

      const bobWs = bobHost.loadPage('subpackages/choir/workspace/workspace.js', { query: { choirId } });
      await bobWs.pendingLoad;
      const bobModel = await bobWs.handleOpenChoirScore({ currentTarget: { dataset: { scoreId } } });
      const bobSaved = getSong(bobModel.id);
      assert.equal(bobSaved.rights.licenseSource, 'choir_authorized');
      assert.equal(bobSaved.rights.visibility, 'choir_only');
      assert.equal(bobSaved.rights.allowForwardAndBackup, false);

      // Online Exit 3 check passes while active member; offline fails closed
      assert.deepEqual(await bobLib.verifyModelExportRights(bobSaved), { ok: true, origin: 'choir_authorized' });
      bobHost.stub.cloud = null;
      await assert.rejects(bobLib.verifyModelExportRights(bobSaved), { code: 'LIBRARY_EXPORT_OFFLINE_DENIED' });
      bobHost.stub.cloud = makeCloudStub();

      // Bob cannot re-share or backup choir_only score
      await assert.rejects(bobLib.createShareToken(bobSaved), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });
      await assert.rejects(bobLib.syncLocalScoreToCloud(bobSaved), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });

      // Bob submits structured errata
      const bobErrata = bobHost.loadPage('subpackages/choir/errata/errata.js', {
        query: { choirId, scoreId, role: 'member', measureNumber: '2', partRole: 'T' },
      });
      await bobErrata.pendingLoad;
      bobErrata.handleNoteInput({ detail: { value: '第 2 小节男高音节奏需确认' } });
      const errataRes = await bobErrata.handleSubmitErrata();
      assert.ok(errataRes && errataRes.errataId);

      // 3. External User (Carol): claims shareToken via share-landing?shareToken=...
      server.user('external_carol');
      const carolHost = createWxHost();
      try {
        carolHost.stub.cloud = makeCloudStub();
        carolHost.bootApp();
        const carolStore = freshRequire('utils/songstore.js');
        const carolLib = freshRequire('utils/cloud-library.js');

        const shareLanding = carolHost.loadPage('pages/share-landing/index.js', { query: { shareToken } });
        const claimedModel = await shareLanding.pendingTask;
        const carolSaved = carolStore.getSong(claimedModel.id);
        assert.equal(carolSaved.rights.visibility, 'share_readonly');
        assert.equal(carolSaved.rights.allowForwardAndBackup, false);
        assert.deepEqual(await carolLib.verifyModelExportRights(carolSaved), { ok: true, origin: 'share_readonly' });
        await assert.rejects(carolLib.createShareToken(carolSaved), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });
        await assert.rejects(carolLib.syncLocalScoreToCloud(carolSaved), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });

        // 4. Revocation & Auto-Quarantine Takedown
        server.user('leader_alice');
        await leaderWs.refreshWorkspaces();
        const bobMember = leaderWs.data.members.find((m) => m.role === 'member');
        await leaderWs.handleRevokeMember({ currentTarget: { dataset: { id: bobMember.memberId } } });
        await cloudLibrary.revokeShareToken(shareToken);

        server.user('member_bob');
        await assert.rejects(bobLib.verifyModelExportRights(bobSaved), { code: 'LIBRARY_RIGHTS_REVOKED' });
        server.user('external_carol');
        await assert.rejects(carolLib.verifyModelExportRights(carolSaved), { code: 'LIBRARY_RIGHTS_REVOKED' });

        // 3 abuse reports trigger choir_score takedown
        for (const reporter of ['rep_1', 'rep_2', 'rep_3']) {
          server.user(reporter);
          await carolLib.reportAbuse({
            targetType: 'choir_score',
            targetId: scoreId,
            choirId,
            reasonCode: 'copyright',
          });
        }
        server.user('leader_alice');
        await assert.rejects(cloudLibrary.getChoirScore(choirId, scoreId), { code: 'LIBRARY_RIGHTS_REVOKED' });
      } finally {
        carolHost.cleanup();
      }
    } finally {
      bobHost.cleanup();
    }
  } finally {
    leaderHost.cleanup();
  }
});
