'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { deflateSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');
const { makeConflictingTempoXml, makeSyntheticMultiPagePdf } = require('./e2e/helpers/fixtures.cjs');
const { createLibraryHost } = require('../cloud/score-library.node16.test.cjs');
const { BUILTIN_CURATED_SEED } = require('../../cloudfunctions/score-library');
const { loadScoreDoc, parseXml, serializeXml } = require('../../miniprogram/vendor/score.js');
const { midiPitch, chordSignature } = require('../../miniprogram/vendor/performance.js');
const { songFromMusicXml } = require('../../miniprogram/utils/songmodel.js');
const { sha256Text } = require('../../miniprogram/utils/sha256.js');
const { getSong, putSong, removeSong } = require('../../miniprogram/utils/songstore.js');
const {
  getOmr, removeOmr, summarizeReviewItems: storeSummarizeReviewItems,
  dismissSoftReminders: storeDismissSoftReminders, applyTopVoiceDraftChoices: storeApplyTopVoiceDraftChoices,
} = require('../../miniprogram/utils/omrstore.js');
const { extractOmrSidecar } = require('../../miniprogram/subpackages/omr/utils/cloud-omr.js');
const { extractVerifiedCropPage } = require('../../miniprogram/subpackages/omr/utils/pdfimage.js');
const { mappingToWire, readLibraryXml } = require('../../miniprogram/utils/library-payload.js');
const library = require('../../miniprogram/utils/cloud-library.js');
const {
  unresolvedItemsOf, uncertainMeasureIndicesOf, describeMicroEditItem, computeCropRegion, renderCropSnippet,
  applyMicroEdit, applyQuickConfirmMapping, canQuickConfirmMapping,
  summarizeReviewItems, dismissSoftReminders, applyTopVoiceDraftChoices,
} = require('../../miniprogram/subpackages/omr/utils/omr-microedit.js');

const seed = BUILTIN_CURATED_SEED.find((item) => item.slug === 'ode-to-joy');
const pitchItem = { id: 'pitch-review', kind: 'unknown-symbol', partId: 'S', measure: 1, entry: 0, page: 0 };
const confirmItem = { id: 'second-bar', kind: 'bar-duration', partId: 'S', measure: '2' };
const tempoItem = { id: 'tempo-check', kind: 'tempo-review', measure: 1, beat: 0 };
const event = (dataset) => ({ currentTarget: { dataset } });
const microEvent = (page, dataset) => event({ itemId: page.data.activeMicroEdit.id, gen: page.data.microEditGen, ...dataset });
const pdfHash = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

function draft(items, xml = seed.xmlInline) {
  const model = songFromMusicXml(xml, { source: 'omr', allowTempoReview: true });
  return { ...model, hasAmbiguity: !!items.length,
    mapping: { ...seed.mapping, revision: model.revision,
      bindings: seed.mapping.bindings.map((binding) => ({ ...binding, confirmed: false })) },
    meta: { ...model.meta, reviewStatus: 'draft', lowConfidenceCount: items.length, reviewItems: items,
      pianoPartIds: ['Pno'] } };
}

function sourceGeometry(model) {
  return {
    pageCount: 1, pageMetas: [{ pageIndex: 0, pageNumber: 1, width: 320, height: 240, pageWidth: 320, pageHeight: 240 }],
    noteBoxes: {
      omr1: { page: 0, partId: 'S', measure: 1, entry: 0, box: { left: 40, top: 85, right: 52, bottom: 98 } },
      omr2: { page: 0, partId: 'S', measure: 1, entry: 1, box: { left: 58, top: 84, right: 62, bottom: 98 } },
    },
    markBoxes: { omrD1: { page: 0, markIndex: 1, box: { left: 41, top: 103, right: 50, bottom: 109 } } },
    reviewMeta: { engine: 'rasteromr', items: model.meta.reviewItems, lowConfidenceCount: model.meta.lowConfidenceCount },
  };
}

function pitchOf(model, index = 0) {
  return midiPitch(loadScoreDoc(model.xml).songs[0].parts[0].measures[0].elements[0].notes[index].pitch);
}

test('cloud import preserves OMR provenance and removes cached source PDFs through either store', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const model = draft([pitchItem, confirmItem]);
    const result = { ...sourceGeometry(model), mode: 'scanned', xml: model.xml, draftMapping: model.mapping,
      ambiguities: model.meta.reviewItems };
    const fs = host.stub.getFileSystemManager();
    fs.copyFileSync = (src, dst) => fs.writeFileSync(dst, fs.readFileSync(src));
    const bytes = await makeSyntheticMultiPagePdf(1, { withImages: true, imageWidth: 320, imageHeight: 240 });
    const localPath = '/tmp/source.pdf';
    fs.writeFileSync(localPath, bytes);
    host.stub.cloud = {
      init() {},
      async uploadFile() { return { fileID: 'cloud://omr/source.pdf' }; },
      async downloadFile() { throw new Error('Inline result should not download a file'); },
      async callFunction({ data }) {
        if (data.action === 'initJob') return { result: { ok: true, jobId: data.jobId, openid: 'singer',
          uploadPath: 'omr-tmp/singer/' + data.jobId + '/input.pdf' } };
        assert.equal(data.action, 'inspect');
        return { result: { ok: true, mode: 'scanned', pageCount: 1,
          resultZlibBase64: deflateSync(JSON.stringify(result)).toString('base64') } };
      },
    };
    const page = host.loadPage('import', { autoLoad: true });
    await page.readPdf({ path: localPath, name: 'source.pdf', size: bytes.length });
    assert.equal(host.queryOf(host.lastNav().url).get('draft'), '1');
    const stored = getOmr(model.id, model.revision).data;
    assert.deepEqual(stored.pageMetas, result.pageMetas);
    assert.deepEqual(stored.noteBoxes, result.noteBoxes);
    assert.deepEqual(stored.markBoxes, result.markBoxes);
    assert.deepEqual(stored.ambiguities, result.ambiguities);
    assert.equal(stored.sourcePdfPath, host.stub.env.USER_DATA_PATH + '/omr-pdfs/' + model.id + '-' + pdfHash(bytes) + '.pdf');
    assert.deepEqual(fs.readFileSync(stored.sourcePdfPath), fs.readFileSync(localPath));
    const newBytes = Buffer.concat([bytes, Buffer.from('\n% distinct PDF bytes\n')]);
    fs.writeFileSync(localPath, newBytes);
    const set = host.stub.setStorageSync;
    host.stub.setStorageSync = (key, value) => {
      if (key === 'omr:' + model.id) {
        fs.accessSync(stored.sourcePdfPath);
        throw new Error('injected active pointer failure');
      }
      set(key, value);
    };
    await page.readPdf({ path: localPath, name: 'source.pdf', size: newBytes.length });
    assert.equal(getOmr(model.id).data.sourcePdfPath, stored.sourcePdfPath);
    const nextPath = stored.sourcePdfPath.replace(pdfHash(bytes), pdfHash(newBytes));
    assert.throws(() => fs.accessSync(nextPath));
    host.stub.setStorageSync = set;
    await page.readPdf({ path: localPath, name: 'source.pdf', size: newBytes.length });
    assert.equal(getOmr(model.id).data.sourcePdfPath, nextPath);
    assert.deepEqual(fs.readFileSync(nextPath), fs.readFileSync(localPath));
    assert.throws(() => fs.accessSync(stored.sourcePdfPath));
    removeOmr(model.id);
    assert.throws(() => fs.accessSync(nextPath));
    await page.readPdf({ path: localPath, name: 'source.pdf', size: bytes.length });
    fs.accessSync(nextPath);
    removeSong(model.id);
    assert.equal(getSong(model.id), null);
    assert.equal(getOmr(model.id).status, 'missing');
    assert.throws(() => fs.accessSync(nextPath));
    assert.doesNotThrow(() => fs.accessSync(localPath));

    fs.copyFileSync = () => { throw new Error('storage full'); };
    await page.readPdf({ path: localPath, name: 'source.pdf', size: bytes.length });
    assert.equal(getOmr(model.id).data.sourcePdfPath, '');
    assert.ok(getSong(model.id));

    fs.copyFileSync = (src, dst) => fs.writeFileSync(dst, fs.readFileSync(src));
    await page.readPdf({ path: localPath, name: 'source.pdf', size: newBytes.length });
    const confirmed = applyQuickConfirmMapping(draft([], model.xml), null).model;
    assert.equal(confirmed.meta.reviewStatus, 'confirmed');
    putSong(confirmed, { ...getOmr(model.id).data, confirmed: true, mappingConfirmed: true, ambiguities: [] });
    fs.writeFileSync(localPath, bytes);
    result.noteBoxes = { fresh: { page: 0, box: { left: 1, top: 2, right: 3, bottom: 4 } } };
    await page.readPdf({ path: localPath, name: 'source.pdf', size: bytes.length });
    const fresh = getOmr(model.id).data;
    assert.equal(fresh.sourcePdfPath, stored.sourcePdfPath);
    assert.deepEqual(fresh.noteBoxes, result.noteBoxes);
    assert.equal(fresh.mappingConfirmed, true);
    assert.deepEqual(fresh.ambiguities, []);
    assert.equal(getSong(model.id).meta.reviewStatus, 'confirmed');

    fs.writeFileSync(localPath, newBytes);
    fs.copyFileSync = () => { throw new Error('storage full during reimport'); };
    result.markBoxes = { fresh: { page: 0, box: { left: 5, top: 6, right: 7, bottom: 8 } } };
    await page.readPdf({ path: localPath, name: 'source.pdf', size: newBytes.length });
    const uncached = getOmr(model.id).data;
    assert.equal(uncached.sourcePdfPath, '');
    assert.deepEqual(uncached.markBoxes, result.markBoxes);
    assert.throws(() => fs.accessSync(fresh.sourcePdfPath));
  } finally { host.cleanup(); }
});

test('crop geometry targets the actual symbol and renders either a sub-image or staff context', () => {
  const sidecar = sourceGeometry(draft([pitchItem]));
  const region = computeCropRegion(pitchItem, sidecar);
  assert.equal(region.hasCrop, true);
  assert.deepEqual(region.focusBoxes, [sidecar.noteBoxes.omr1.box]);
  assert.ok(region.contextBoxes.includes(sidecar.noteBoxes.omr2.box) ||
    region.contextBoxes.some((box) => box.left === 58));
  assert.ok(region.cropBox.left < 40 && region.cropBox.top < 85 && region.cropBox.right > 52);
  assert.deepEqual(computeCropRegion({ page: 3 }, {}), { hasCrop: false, pageIndex: 3, focusBoxes: [], contextBoxes: [] });
  assert.deepEqual(computeCropRegion({ ...pitchItem, markIndex: 1 }, sidecar).focusBoxes, [sidecar.markBoxes.omrD1.box]);

  const calls = [];
  const ctx = {
    save() {}, restore() {}, fillRect() {},
    drawImage(...args) { calls.push(['image', ...args]); },
    strokeRect(...args) { calls.push([this.strokeStyle, ...args]); },
    fillText(...args) { calls.push(['badge', ...args]); },
    setLineDash(...args) { calls.push(['dash', ...args]); },
  };
  const image = { width: 640, height: 480 };
  renderCropSnippet(ctx, 160, 100, region, image);
  const { x, y, w, h } = region.normCrop;
  assert.deepEqual(calls[0], ['image', image, x * 640, y * 480, w * 640, h * 480, 0, 0, 160, 100]);
  assert.equal(calls[1][0], '#c52222');
  assert.ok(calls[1][1] > 0 && calls[1][3] < 160);
  calls.length = 0;
  renderCropSnippet(ctx, 160, 100, { ...region, badge: 'p. 1 · m. 1' });
  assert.ok(calls.some(([style]) => style === '#64748b'));
  assert.deepEqual(calls.find(([kind]) => kind === 'dash'), ['dash', [5, 3]]);
  assert.deepEqual(calls.at(-1).slice(0, 2), ['badge', 'p. 1 · m. 1']);
});

test('targeted edits preserve score identity and only rebind the revised score', () => {
  const initial = draft([pitchItem, confirmItem]);
  const doc = loadScoreDoc(initial.xml);
  const sidecar = extractOmrSidecar(sourceGeometry(initial), initial, '/tmp/mock.pdf');
  assert.deepEqual(unresolvedItemsOf(initial, sidecar).map(({ id }) => id), [pitchItem.id, confirmItem.id]);
  assert.deepEqual(uncertainMeasureIndicesOf([confirmItem, pitchItem], doc), [0, 1]);
  assert.deepEqual(describeMicroEditItem(pitchItem, false).actions.map(({ type }) => type), [
    'confirm-as-is', 'shift-semitone', 'shift-semitone',
  ]);
  assert.ok(describeMicroEditItem(tempoItem, true).actions.some((action) => action.type === 'set-tempo'));
  for (const delta of [1, -1]) {
    const edited = applyMicroEdit(initial, sidecar, pitchItem.id, { type: 'shift-semitone', delta });
    assert.equal(pitchOf(edited.model), pitchOf(initial) + delta);
    assert.equal(edited.changedXml, true);
    assert.equal(edited.model.revision, sha256Text(edited.model.xml));
    assert.notEqual(edited.model.revision, initial.revision);
    assert.equal(edited.model.mapping.revision, edited.model.revision);
    assert.deepEqual(edited.model.mapping.bindings.map(({ confirmed }) => confirmed), [false, false, false, false]);
    assert.equal(edited.sidecar.revision, edited.model.revision);
    assert.equal(edited.sidecar.sourcePdfPath, sidecar.sourcePdfPath);
    assert.equal(edited.remainingCount, 1);
    const next = applyMicroEdit(edited.model, edited.sidecar, confirmItem.id, { type: 'confirm-as-is' });
    assert.equal(next.changedXml, false);
    assert.equal(next.model.revision, edited.model.revision);
    assert.equal(next.remainingCount, 0);
    assert.equal(next.unlockedExport, false);
    assert.equal(next.sidecar.confirmed, true);
    assert.equal(next.sidecar.mappingConfirmed, false);
    assert.equal(canQuickConfirmMapping(next.model, next.sidecar), true);
    const confirmed = applyQuickConfirmMapping(next.model, next.sidecar);
    assert.equal(confirmed.unlockedExport, true);
    assert.equal(confirmed.model.meta.reviewStatus, 'confirmed');
    assert.equal(confirmed.sidecar.mappingConfirmed, true);
  }
  assert.throws(() => applyMicroEdit(initial, sidecar, 'missing', { type: 'confirm-as-is' }));
  assert.throws(() => applyMicroEdit({ ...initial, revision: 'stale' }, sidecar, pitchItem.id, { type: 'confirm-as-is' }));
  assert.throws(() => applyMicroEdit(initial, sidecar, pitchItem.id, { type: 'shift-semitone', delta: 2 }));
  assert.equal(applyQuickConfirmMapping(initial, sidecar).ok, false);
});

test('chord choices and tempo edits round-trip and invalid quick confirmation remains blocked', () => {
  const chordXml = seed.xmlInline.replace('</note>', '</note><note><chord/><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>');
  const item = { id: 'choose-poly', kind: 'chord-polyphony', partId: 'S', measure: 1, entry: 0 };
  const model = draft([item], chordXml);
  const slot = loadScoreDoc(chordXml).songs[0].parts[0].measures[0].elements[0];
  model.mapping.bindings[0].notes = [{ measure: 0, entry: 0, signature: chordSignature(slot), noteIndex: 0 }];
  for (const choice of ['highest', 'lowest']) {
    const res = applyMicroEdit(model, null, item.id, { type: 'pick-chord-tone', choice });
    assert.equal(pitchOf(res.model), choice === 'highest' ? 67 : 64);
    const remaining = loadScoreDoc(res.model.xml).songs[0].parts[0].measures[0].elements[0];
    assert.equal(remaining.notes.length, 1);
    assert.equal(remaining.duration.divisions, 2);
    assert.equal(res.model.revision, sha256Text(res.model.xml));
    assert.deepEqual(res.model.mapping.bindings[0].notes, []);
    assert.equal(canQuickConfirmMapping(res.model), true);
  }
  const heard = applyMicroEdit(model, null, item.id, { type: 'confirm-as-is' });
  assert.equal(canQuickConfirmMapping(heard.model), false);
  assert.ok(applyQuickConfirmMapping(heard.model).issues.some((issue) => issue.code === 'unassigned'));
  const clean = draft([]);
  assert.equal(canQuickConfirmMapping({ ...clean, mapping: { ...clean.mapping, revision: 'stale' } }), false);
  const duplicate = clean.mapping.bindings.map((binding) => ({ ...binding, partId: 'S' }));
  assert.equal(canQuickConfirmMapping({ ...clean, mapping: { ...clean.mapping, bindings: duplicate } }), false);

  const missingSound = draft([tempoItem], seed.xmlInline.replace('<sound tempo="96"/>', ''));
  const inserted = applyMicroEdit(missingSound, null, tempoItem.id, { type: 'set-tempo', bpm: 12 });
  assert.match(inserted.model.xml, /<sound tempo="30"\/>/);
  assert.equal(inserted.model.meta.bpmDefault, 30);
  const conflict = { ...tempoItem, kind: 'tempo-conflict' };
  const conflictModel = draft([conflict], makeConflictingTempoXml());
  const resolved = applyMicroEdit(conflictModel, null, conflict.id, { type: 'set-tempo', bpm: 999 });
  assert.equal(resolved.model.meta.bpmDefault, 240);
  assert.equal(songFromMusicXml(resolved.model.xml).meta.bpmDefault, 240);
  assert.equal(resolved.model.revision, sha256Text(resolved.model.xml));
});

test('scoreview highlights two uncertain measures, rolls back failed storage, then unlocks PDF only after SATB confirmation', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    let shared = 0;
    host.stub.shareFileMessage = () => { shared++; };
    const model = draft([pitchItem, confirmItem]);
    const bytes = await makeSyntheticMultiPagePdf(1, { withImages: true, imageWidth: 320, imageHeight: 240 });
    const sourcePdfPath = host.stub.env.USER_DATA_PATH + '/omr-pdfs/' + model.id + '.pdf';
    host.stub.getFileSystemManager().writeFileSync(sourcePdfPath, bytes);
    putSong(model, extractOmrSidecar(sourceGeometry(model), model, sourcePdfPath));
    const page = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: model.id, draft: '1' } });
    assert.equal(page.data.draftCount, 2);
    assert.deepEqual(page.data.uncertainMeasures, [0, 1]);
    assert.ok(host.canvasCalls.some(({ selector, m, args }) => selector === '#score-canvas' && m === 'fillText' && args[0] === '?'));
    const target = page.fullLayout.measureHitTargets[0][0];
    const scale = page.data.viewportWidth / page.fullLayout.pages[0].widthPt;
    await page.handleScoreTap({ detail: { xPx: (target.xPt + target.wPt - 8) * scale, yPx: (target.yPt + 5) * scale } });
    assert.equal(page.data.activeMicroEdit.id, pitchItem.id);
    assert.equal(page.data.activeMicroEdit.counter, '1 / 2');
    assert.ok(host.canvasCalls.some(({ selector, m, args }) =>
      selector === '#omr-crop-canvas' && m === 'drawImage' && args[0].endsWith('/page-1.png')));
    const originalSet = host.stub.setStorageSync;
    host.stub.setStorageSync = (key, value) => {
      if (key === 'omr:' + model.id) throw new Error('storage full');
      originalSet(key, value);
    };
    const firstTap = microEvent(page, { type: 'shift-semitone', delta: 1 });
    page.handleMicroEditAction(firstTap);
    assert.equal(page.data.draftCount, 2);
    assert.equal(getSong(model.id).revision, model.revision);
    assert.equal(page.fullSource.revision, model.revision);
    host.stub.setStorageSync = originalSet;
    page.handleMicroEditAction(firstTap);
    assert.equal(page.data.draftCount, 1);
    assert.deepEqual(page.data.uncertainMeasures, [1]);
    assert.equal(page.data.activeMicroEdit.id, confirmItem.id);
    page.handleMicroEditAction(firstTap);
    page.handleMicroEditAction(microEvent(page, { gen: firstTap.currentTarget.dataset.gen, type: 'confirm-as-is' }));
    page.handleMicroEditAction(microEvent(page, { itemId: pitchItem.id, type: 'confirm-as-is' }));
    assert.equal(page.data.draftCount, 1);
    assert.equal(getSong(model.id).meta.reviewItems.find(({ id }) => id === confirmItem.id).resolved, false);
    page.handleMicroEditAction(microEvent(page, { type: 'confirm-as-is' }));
    assert.equal(page.data.activeMicroEdit, null);
    assert.equal(page.data.draftCount, 0);
    assert.equal(page.data.isDraft, true);
    assert.equal(page.data.canQuickConfirm, true);
    page.setData({ exportedPdfPath: '/tmp/previous.pdf' });
    assert.equal(await page.handleExportPdf(), null);
    page.handleOpenPdf();
    page.handleSharePdf();
    assert.equal(host.openedDocuments.length, 0);
    assert.equal(shared, 0);
    page.handleQuickConfirmDraft();
    assert.equal(page.data.isDraft, false);
    assert.equal(page.data.exportedPdfPath, '');
    assert.equal(await page.handleExportPdf(), null);
    page.handleConfirmExportRights();
    const pdf = await page.handleExportPdf();
    assert.equal(Buffer.from(pdf.bytes.subarray(0, 5)).toString(), '%PDF-');
    page.handleOpenPdf();
    page.handleSharePdf();
    assert.equal(host.openedDocuments.length, 1);
    assert.equal(shared, 1);
    page.unload();
  } finally { host.cleanup(); }
});

test('select is offline at launch, then supports curated practice, authenticated backup, draft restore and offline fallback', async () => {
  const host = createWxHost({ language: 'en' });
  try {
    const server = createLibraryHost();
    const calls = [];
    const init = [];
    let offline = false;
    host.stub.cloud = {
      init(options) { init.push(options); },
      async callFunction({ name, data }) {
        assert.equal(name, 'score-library');
        calls.push(data);
        if (offline) throw new Error('offline');
        return { result: await server.handler(data) };
      },
      async uploadFile({ cloudPath, filePath }) {
        const fileID = 'cloud://' + library.CLOUD_ENV_ID + '.bucket/' + cloudPath;
        server.files.set(fileID, Buffer.from(host.stub.getFileSystemManager().readFileSync(filePath, 'utf8')));
        return { fileID };
      },
      async downloadFile() { assert.fail('Personal score restore must use the authenticated function response'); },
    };
    host.bootApp();
    const page = host.loadPage('select', { autoLoad: true });
    page.show();
    assert.equal(page.data.cloudOpen, false);
    assert.equal(page.data.selectedSongId, 'demo-jasmine-flower');
    assert.deepEqual(init, []);
    assert.deepEqual(calls, []);
    await page.handleToggleCloudPanel();
    assert.deepEqual(init, [{ env: library.CLOUD_ENV_ID, traceUser: true }]);
    assert.deepEqual(calls.map(({ action }) => action).sort(), ['listCurated', 'listMyChoirs', 'listUserScores']);
    await page.handleDownloadCurated(event({ id: seed.slug }));
    const curated = getSong(page.data.selectedSongId);
    assert.equal(curated.meta.reviewStatus, 'confirmed');
    assert.throws(() => library.importDownloadedScore({ ...seed, revision: 'invalid' }), { code: 'LIBRARY_REVISION_MISMATCH' });
    const score = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: curated.id } });
    assert.equal(score.data.choirReady, true);
    score.handlePractice();
    assert.equal(score.data.mode, 'practice');
    assert.ok(score.data.measureCount > 0);
    assert.ok(score.plan.measures.length > 0);
    score.unload();
    if (page.pendingChoirRefresh) await page.pendingChoirRefresh;

    const model = {
      ...draft([pitchItem], seed.xmlInline + '\n'),
      rights: {
        licenseSource: 'user_imported',
        visibility: 'private_local',
        allowForwardAndBackup: true,
        allowVectorPdfExport: false,
        choirId: null,
        ownerOpenId: null,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    putSong(model);
    const unsafe = { ...model, meta: { ...model.meta, input: { rawPCM: [0.25, 0.5] } } };
    const before = calls.length;
    await assert.rejects(library.syncLocalScoreToCloud(unsafe), { code: 'LIBRARY_AUDIO_FORBIDDEN' });
    assert.equal(calls.length, before);
    assert.throws(() => library.buildSafeUserScorePayload({ ...model, arbitraryLocalField: 'local only' }), { code: 'LIBRARY_INVALID_SCORE' });
    const safe = library.buildSafeUserScorePayload(model);
    assert.equal('arbitraryLocalField' in safe, false);
    assert.equal('lanes' in safe, false);
    assert.equal(safe.allowForwardAndBackup, true);
    await page.handleSyncCloudScore(event({ id: model.id }));
    assert.equal(page.data.cloudBackups[0].localId, model.id);
    assert.equal(page.data.cloudBackups[0].reviewStatus, 'draft');
    const localChange = { ...draft([pitchItem], model.xml + '\n'), id: model.id, rights: model.rights };
    const originalPdf = host.stub.env.USER_DATA_PATH + '/omr-pdfs/' + model.id + '-0123456789abcdef.pdf';
    host.stub.getFileSystemManager().writeFileSync(originalPdf, 'pdf bytes');
    putSong(localChange, extractOmrSidecar(sourceGeometry(localChange), localChange, originalPdf));
    await page.handleRestoreCloudScore(event({ id: model.id }));
    assert.match(page.data.selectedSongId, /^imp-cloud-/);
    assert.equal(getSong(page.data.selectedSongId).revision, model.revision);
    assert.equal(page.data.cloudNotice, page.data.branding.select.cloud.restoredCopy);
    assert.equal(getSong(model.id).revision, localChange.revision);
    assert.equal(getOmr(model.id).data.sourcePdfPath, originalPdf);
    assert.equal(host.stub.getFileSystemManager().readFileSync(originalPdf, 'utf8'), 'pdf bytes');
    const copied = await library.restoreCloudUserScore(model.id);
    assert.equal(copied.restoredAsCopy, true);
    assert.equal(copied.conflictDetected, true);
    assert.notEqual(copied.model.id, page.data.selectedSongId);
    const overwritten = await library.restoreCloudUserScore(model.id, { conflictPolicy: 'overwrite' });
    assert.deepEqual([overwritten.restoredAsCopy, overwritten.conflictDetected, overwritten.model.id], [false, true, model.id]);
    assert.equal(getOmr(model.id).status, 'missing');
    assert.throws(() => host.stub.getFileSystemManager().accessSync(originalPdf));
    removeSong(model.id);
    await page.handleRestoreCloudScore(event({ id: model.id }));
    assert.equal(getSong(model.id).meta.reviewStatus, 'draft');
    assert.equal(getSong(model.id).hasAmbiguity, true);
    const restored = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: model.id } });
    assert.equal(restored.data.isDraft, true);
    assert.equal(await restored.handleExportPdf(), null);
    restored.unload();
    await page.handleDeleteCloudScore(event({ id: model.id }));
    assert.deepEqual(page.data.cloudBackups, []);
    assert.ok(getSong(model.id));

    const largeModel = {
      ...draft([], seed.xmlInline + ' '.repeat(460 * 1024)),
      rights: {
        licenseSource: 'user_imported',
        visibility: 'private_local',
        allowForwardAndBackup: true,
        allowVectorPdfExport: true,
        choirId: null,
        ownerOpenId: null,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    await library.syncLocalScoreToCloud(largeModel);
    const fileSync = calls.findLast(({ action }) => action === 'syncUpsertUserScore');
    assert.equal(fileSync.xmlInline, undefined);
    assert.match(fileSync.xmlFileID, /\/user-scores\/alice\/imp-[\w-]+\/[a-f0-9]{64}-[a-f0-9]{32}\.xml$/);
    assert.equal((await library.restoreCloudUserScore(largeModel.id)).model.xml, largeModel.xml);
    assert.equal([...host.files.keys()].some((path) => path.includes('/library-')), false);

    offline = true;
    const local = [...page.data.importedSongs];
    await page.handleRefreshCloudLibrary();
    assert.equal(page.data.cloudNotice, page.data.branding.select.cloud.offline);
    assert.deepEqual(page.data.importedSongs, local);
    assert.equal(init.length, 1);
  } finally { host.cleanup(); }
});

test('an unmapped cloud draft can view and hear the original parts with PDF actions blocked', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const model = { ...draft([pitchItem]), mapping: null };
    putSong(model);
    const page = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: model.id } });
    assert.equal(page.data.choirReady, false);
    assert.equal(page.fullSource.partScope, 'source');
    assert.equal(page.fullSource.doc.songs[0].parts.length, 5);
    page.handleSolfegeChange(event({ mode: 'fixed' }));
    assert.equal(page.data.solfegeMode, 'fixed');
    await page.handlePreviewToggle();
    assert.equal(page.data.previewing, true);
    assert.equal(await page.handleExportPdf(), null);
    page.unload();
  } finally { host.cleanup(); }
});

test('bar-duration review cannot be cleared with a pitch-only edit', () => {
  const item = { ...pitchItem, kind: 'bar-duration', pitched: true };
  assert.equal(describeMicroEditItem(item, true).actions.some(({ type }) => type === 'shift-semitone'), false);
  assert.throws(() => applyMicroEdit(draft([item]), null, item.id, { type: 'shift-semitone', delta: 1 }));
  assert.equal(applyMicroEdit(draft([item]), null, item.id, { type: 'confirm-as-is' }).remainingCount, 0);
});

test('quick confirm rejects inferred unison even when every other review is complete', () => {
  const model = draft([]);
  model.mapping.allowUnison = true;
  assert.equal(canQuickConfirmMapping(model), false);
  assert.equal(applyQuickConfirmMapping(model).reason, 'unison-requires-consent');
  delete model.mapping.allowUnison;
  model.mapping.bindings[1] = { ...model.mapping.bindings[1], partId: 'S', allowUnison: true };
  model.mapping.bindings[0].allowUnison = true;
  assert.equal(applyQuickConfirmMapping(model).reason, 'unison-requires-consent');
});

test('backup construction rejects extra nested keys and audio-shaped values before any upload', () => {
  const model = draft([{ ...pitchItem, resolved: false }]);
  const [binding] = model.mapping.bindings;
  for (const mapping of [{ ...model.mapping, extra: true }, { ...model.mapping, bindings: [{ ...binding, extra: true }] },
    { ...model.mapping, bindings: [{ ...binding, notes: [{ measure: 0, entry: 0, noteIndex: 0, signature: 'sig', extra: true }] }] }]) {
    assert.throws(() => library.buildSafeUserScorePayload({ ...model, mapping }), { code: 'LIBRARY_INVALID_SCORE' });
  }
  for (const patch of [{ unknown: true }, { kind: 'misspelled' }, { page: 0.1 }, { resolved: 0 }, { message: ' '.repeat(301) }]) {
    assert.throws(() => library.buildSafeUserScorePayload({ ...model, meta: { ...model.meta,
      reviewItems: [{ ...pitchItem, ...patch }] } }), { code: 'LIBRARY_INVALID_SCORE' });
  }
  for (const message of [new ArrayBuffer(8), Buffer.from([1]), Uint8Array.of(1), [1, 'sample'], [1, 2],
    'data:application/octet-stream;base64,QQ==', 'data:audio/wav,1', 'A'.repeat(192),
    ...['mp3', 'wav', 'pcm', 'm4a', 'silk', 'ogg', 'aac', 'flac', 'webm'].map((ext) => 'path.' + ext + ', tail')]) {
    assert.throws(() => library.buildSafeUserScorePayload({ ...model, meta: { ...model.meta,
      reviewItems: [{ ...pitchItem, message }] } }), { code: 'LIBRARY_AUDIO_FORBIDDEN' });
  }
  assert.deepEqual(library.buildSafeUserScorePayload(model).reviewItems, [{ ...pitchItem, resolved: false, measureIndex: 0 }]);
});

test('curated import rejects arbitrary roots, stale or absent mapping revisions, and contradictory review state', () => {
  const record = { ...seed, mapping: mappingToWire(seed.mapping) };
  const revision = record.revision;
  for (const patch of [{ mapping: { ...record.mapping, revision: undefined } },
    { mapping: { ...record.mapping, revision: '0'.repeat(64) } },
    { mapping: { ...record.mapping, bindings: record.mapping.bindings.map((binding) => ({ ...binding, confirmed: false })) } },
    { reviewStatus: 'draft' }, { lowConfidenceCount: 1 }, { hasAmbiguity: true },
    { reviewItems: [{ ...pitchItem, resolved: false }] }]) {
    assert.throws(() => library.importDownloadedScore({ ...record, ...patch }), { code: 'LIBRARY_INVALID_SCORE' });
  }
  assert.throws(() => library.importDownloadedScore({ ...record, revision: undefined }), { code: 'LIBRARY_REVISION_MISMATCH' });
  assert.equal(record.mapping.revision, revision);
  for (const xmlInline of ['<other><part id="S"><measure/></part></other>', '<score-partwise/>', '<score-partwise>']) {
    const revision = sha256Text(xmlInline);
    assert.throws(() => library.importDownloadedScore({ ...record, xmlInline, revision, mapping: { ...record.mapping, revision } }),
      { code: 'LIBRARY_INVALID_XML' });
  }
});

test('a failed view build writes nothing, and a failed rollback reloads the actual stored song', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const model = draft([pitchItem]);
    putSong(model, { ...extractOmrSidecar(sourceGeometry(model), model), stats: { padding: 'x'.repeat(270 * 1024) } });
    const page = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: model.id, draft: '1' } });
    page.openMicroEdit(0);
    const tap = microEvent(page, { type: 'shift-semitone', delta: 1 });
    const prepare = page.prepareMicroEditView;
    const initialFiles = [...host.files.keys()].sort();
    const set = host.stub.setStorageSync;
    const writes = [];
    host.stub.setStorageSync = (key, value) => { writes.push(key); set(key, value); };
    page.prepareMicroEditView = () => { throw new Error('injected candidate build failure'); };
    page.handleMicroEditAction(tap);
    assert.deepEqual(writes, []);
    assert.deepEqual([...host.files.keys()].sort(), initialFiles);
    assert.equal(getSong(model.id).revision, model.revision);
    page.prepareMicroEditView = prepare;
    host.stub.setStorageSync = (key, value) => {
      if (key === 'omr:' + model.id) {
        assert.ok([...host.files.keys()].some((path) => path.includes(getSong(model.id).revision)));
        for (const path of initialFiles) host.stub.getFileSystemManager().accessSync(path);
        page.handleMicroEditAction(tap); // Reentrant delivery while the pointer commit is in progress.
        throw new Error('injected sidecar pointer failure');
      }
      if (key === 'song:' + model.id && value.model.revision === model.revision) throw new Error('injected rollback failure');
      set(key, value);
    };
    page.handleMicroEditAction(tap);
    const persisted = getSong(model.id);
    assert.notEqual(persisted.revision, model.revision);
    assert.equal(page.fullSource.revision, persisted.revision);
    assert.equal(page.data.activeMicroEdit, null);
    assert.equal(getOmr(model.id, persisted.revision).status, 'stale');
    assert.deepEqual([...host.files.keys()].sort(), initialFiles);
    host.stub.setStorageSync = set;
    const confirmable = { ...draft([]), id: model.id };
    putSong(confirmable, extractOmrSidecar(sourceGeometry(confirmable), confirmable));
    const secondPage = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: model.id, draft: '1' } });
    secondPage.prepareMicroEditView = () => { throw new Error('injected quick-confirm build failure'); };
    secondPage.handleQuickConfirmDraft();
    assert.equal(getSong(model.id).meta.reviewStatus, 'draft');
    assert.equal(getOmr(model.id).data.mappingConfirmed, false);
  } finally { host.cleanup(); }
});

function shortScore(measures) {
  return '<score-partwise><part-list><score-part id="P"><part-name>Test</part-name></score-part></part-list><part id="P">' +
    measures.map((content, index) => '<measure number="' + (index + 1) + '">' + (index ? '' :
      '<attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>') + content + '</measure>').join('') +
    '</part></score-partwise>';
}

test('both review actions abort before storage on a candidate layout failure', () => {
  const host = createWxHost();
  const layouts = require('../../miniprogram/subpackages/score/utils/scorelayout.js');
  const { layoutScore, layoutFullScore } = layouts;
  try {
    host.bootApp();
    for (const quickConfirm of [false, true]) {
      const model = draft(quickConfirm ? [] : [pitchItem]);
      putSong(model, extractOmrSidecar(sourceGeometry(model), model));
      for (const layout of ['layoutScore', 'layoutFullScore']) {
        const page = host.loadPage('subpackages/score/workbench/workbench', { query: { songId: model.id, draft: '1' } });
        if (!quickConfirm) page.openMicroEdit(0);
        const oldScore = page.scoreData;
        const oldFull = page.fullLayout;
        const oldSidecar = getOmr(model.id).data;
        const oldSet = host.stub.setStorageSync;
        const writes = [];
        let calls = 0;
        host.stub.setStorageSync = (...args) => { writes.push(args[0]); oldSet(...args); };
        layouts[layout] = () => { calls++; throw new Error('injected candidate layout failure'); };
        // Capture the injected layout function in the page module's destructured imports.
        const faulted = host.loadPage('subpackages/score/workbench/workbench');
        Object.setPrototypeOf(page, Object.getPrototypeOf(faulted));
        if (quickConfirm) page.handleQuickConfirmDraft();
        else page.handleMicroEditAction(microEvent(page, { type: 'shift-semitone', delta: 1 }));
        host.stub.setStorageSync = oldSet;
        layouts.layoutScore = layoutScore;
        layouts.layoutFullScore = layoutFullScore;
        assert.equal(calls, 1);
        assert.deepEqual(writes, []);
        assert.equal(getSong(model.id).revision, model.revision);
        assert.equal(getSong(model.id).meta.reviewStatus, 'draft');
        assert.deepEqual(getOmr(model.id).data, oldSidecar);
        assert.equal(page.scoreData, oldScore);
        assert.equal(page.fullLayout, oldFull);
        assert.equal(page.data.microNotice, page.data.ui.microFailed);
      }
    }
  } finally {
    layouts.layoutScore = layoutScore;
    layouts.layoutFullScore = layoutFullScore;
    host.cleanup();
  }
});

test('same-revision restore protects confirmed local review and SATB mapping', () => {
  const host = createWxHost();
  try {
    const confirmed = applyQuickConfirmMapping(draft([]), null).model;
    const wire = mappingToWire(confirmed.mapping);
    for (const [local, reviewStatus, mapping] of [
      [confirmed, 'draft', wire],
      [confirmed, 'confirmed', null],
      [{ ...confirmed, meta: { ...confirmed.meta, reviewStatus: 'draft' } }, 'confirmed',
        { ...wire, bindings: wire.bindings.map((binding, index) => ({ ...binding, confirmed: index !== 0 })) }],
      [{ ...confirmed, mapping: null }, 'draft', null],
    ]) {
      putSong(local);
      const result = library.importDownloadedScore({ localId: local.id, revision: local.revision,
        xmlInline: local.xml, reviewStatus, mapping });
      assert.equal(result.conflictDetected, true);
      assert.equal(result.restoredAsCopy, true);
      assert.match(result.model.id, /^imp-cloud-/);
      assert.deepEqual(getSong(local.id).mapping, local.mapping);
      assert.equal(getSong(local.id).meta.reviewStatus, local.meta.reviewStatus);
    }
    putSong(confirmed);
    const equivalent = { ...wire, bindings: [...wire.bindings].reverse() };
    assert.equal(library.importDownloadedScore({ localId: confirmed.id, revision: confirmed.revision,
      xmlInline: confirmed.xml, reviewStatus: 'confirmed', mapping: equivalent }).conflictDetected, false);
  } finally { host.cleanup(); }
});

test('Timewise restores retain measure alignment and support a targeted pitch edit', () => {
  const host = createWxHost();
  try {
    const xml = '<score-timewise><part-list><score-part id="P"><part-name>Solo</part-name></score-part>' +
      '<score-part id="A"><part-name>Alto</part-name></score-part></part-list>' +
      '<measure number="1"><part id="P"><note><pitch><step>C</step><octave>4</octave></pitch>' +
      '<duration>1</duration></note></part><part id="A"><note><rest/><duration>1</duration></note></part></measure>' +
      '<measure number="2"><part id="A"><note><rest/><duration>1</duration></note></part>' +
      '<part id="P"><note><rest/><duration>1</duration></note></part></measure></score-timewise>';
    const invalid = xml.replace(/<part id="A">.*?<[/]part>/, '');
    assert.throws(() => loadScoreDoc(invalid), /timewise.*measure.*declared part/i);
    assert.throws(() => readLibraryXml(invalid, { parseXml, loadScoreDoc }), { code: 'LIBRARY_INVALID_XML' });
    const item = { ...pitchItem, partId: 'P', measureIndex: 0 };
    const { model } = library.importDownloadedScore({ localId: 'imp-timewise', revision: sha256Text(xml), xmlInline: xml,
      reviewStatus: 'draft', reviewItems: [{ ...item, resolved: false }] });
    assert.deepEqual(loadScoreDoc(model.xml).songs[0].parts.map(({ id, measures }) => [id, measures.map(({ number }) => number)]),
      [['P', ['1', '2']], ['A', ['1', '2']]]);
    const edit = applyMicroEdit(model, null, item.id, { type: 'shift-semitone', delta: 1 });
    assert.equal(pitchOf(edit.model), 61);
    assert.equal(parseXml(edit.model.xml).documentElement.tagName, 'score-timewise');
    assert.equal(edit.model.revision, sha256Text(edit.model.xml));
  } finally { host.cleanup(); }
});

test('an incoming unclosed tie to an untagged note blocks a semitone edit in or across measures', () => {
  const note = (marks = '', voice = 1) => '<note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration>' +
    '<voice>' + voice + '</voice>' + marks + '</note>';
  for (const marks of ['<tie type="start"/>', '<notations><tied type="start" number="2"/></notations>']) {
    for (const acrossBar of [false, true]) {
      const item = { ...pitchItem, partId: 'P', measureIndex: acrossBar ? 1 : 0, entry: acrossBar ? 0 : 1 };
      const xml = shortScore(acrossBar ? [note(marks), note()] : [note(marks) + note()]);
      assert.throws(() => applyMicroEdit(draft([item], xml), null, item.id, { type: 'shift-semitone', delta: 1 }),
        { code: 'broken-tie-chain' });
      const differentVoice = xml.replace('<voice>1</voice>', '<voice>2</voice>');
      assert.equal(applyMicroEdit(draft([item], differentVoice), null, item.id, { type: 'shift-semitone', delta: 1 }).changedXml, true);
    }
  }
});

test('chord promotion retains anchor attributes and merges lyrics by verse', () => {
  const xml = shortScore(['<note print-object="no" print-spacing="no"><pitch><step>C</step><octave>4</octave></pitch>' +
    '<duration>2</duration><lyric number="1"><text>Anchor</text></lyric></note>' +
    '<note id="kept"><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>2</duration>' +
    '<lyric number="1"><text>Duplicate</text></lyric><lyric number="2"><text>Second</text></lyric></note>']);
  const item = { ...pitchItem, partId: 'P', kind: 'chord-polyphony' };
  const edit = applyMicroEdit(draft([item], xml), null, item.id, { type: 'pick-chord-tone', choice: 'highest' });
  const [note] = parseXml(edit.model.xml).getElementsByTagName('note');
  assert.equal(note.getAttribute('id'), 'kept');
  assert.equal(note.getAttribute('print-object'), 'no');
  assert.equal(note.getAttribute('print-spacing'), 'no');
  assert.deepEqual(note.getElementsByTagName('lyric').map((lyric) => [lyric.getAttribute('number'), lyric.textContent]),
    [['1', 'Anchor'], ['2', 'Second']]);
});

test('edits preserve the exact bytes outside the affected partwise measure', () => {
  const xml = seed.xmlInline.replace('<part id="S">', "<part id='S'>")
    .replace(/(<part id='S'>.*?<note[ >][^>]*>.*?)(<[/]note>)/s, '$1<lyric><text>one&#13;two</text></lyric>$2');
  const original = parseXml(xml).getElementsByTagName('part').find((part) => part.getAttribute('id') === 'A').children[0];
  const item = { ...pitchItem, partId: 'A' };
  const edit = applyMicroEdit(draft([item], xml), null, item.id, { type: 'shift-semitone', delta: 1 });
  const changed = parseXml(edit.model.xml).getElementsByTagName('part').find((part) => part.getAttribute('id') === 'A').children[0];
  assert.match(xml, /one&#13;two/);
  assert.equal(edit.model.xml.slice(0, changed.start), xml.slice(0, original.start));
  assert.equal(edit.model.xml.slice(changed.end), xml.slice(original.end));
});

test('tempo conflicts require a tempo edit and support all remaining metronome units', () => {
  const item = { ...tempoItem, kind: 'tempo-conflict' };
  assert.ok(describeMicroEditItem(item, true).actions.every(({ type }) => type === 'set-tempo'));
  for (const [unit, expected] of [['maxima', '3'], ['long', '6'], ['breve', '12'], ['32nd', '768'],
    ['64th', '1536'], ['128th', '3072'], ['256th', '6144']]) {
    const xml = shortScore(['<direction><direction-type><metronome><beat-unit>' + unit + '</beat-unit>' +
      '<per-minute>50</per-minute></metronome></direction-type><sound tempo="72"/></direction>' +
      '<sound tempo="120"/><note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration></note>']);
    const model = draft([item], xml);
    assert.throws(() => applyMicroEdit(model, null, item.id, { type: 'confirm-as-is' }), /tempo/i);
    const edit = applyMicroEdit(model, null, item.id, { type: 'set-tempo', bpm: 96 });
    assert.equal(parseXml(edit.model.xml).getElementsByTagName('per-minute')[0].textContent, expected);
    assert.equal(edit.model.meta.bpmDefault, 96);
    assert.equal(edit.remainingCount, 0);
  }
});

test('semitone shifts traverse both directions through tie and tied chains and reject a broken connection', () => {
  const note = (ends, step = 'C') => '<note><pitch><step>' + step + '</step><octave>4</octave></pitch><duration>8</duration>' +
    ends.map((end) => '<tie type="' + end + '"/>').join('') + '<voice>1</voice><type>whole</type><notations>' +
    ends.map((end) => '<tied type="' + end + '"/>').join('') + '</notations></note>';
  const item = { ...pitchItem, partId: 'P', measureIndex: 1 };
  const xml = shortScore([note(['start']), note(['stop', 'start']), note(['stop']), note([])]);
  const model = draft([item], xml);
  const result = applyMicroEdit(model, null, item.id, { type: 'shift-semitone', delta: 1 });
  const reparsed = loadScoreDoc(result.model.xml);
  assert.deepEqual(reparsed.songs[0].parts[0].measures.map((measure) => midiPitch(measure.elements[0].notes[0].pitch)), [61, 61, 61, 60]);
  assert.equal(parseXml(result.model.xml).getElementsByTagName('accidental').filter((el) => el.textContent === 'sharp').length, 3);
  assert.throws(() => applyMicroEdit(draft([item], shortScore([note(['start']), note(['stop', 'start']), note(['stop'], 'D')])),
    null, item.id, { type: 'shift-semitone', delta: 1 }), /full proofing/);
});

test('promoting a chord tone keeps anchor notation and rejects cross-staff or ambiguous slur ownership', () => {
  const anchor = '<note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><dot/>' +
    '<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><stem>up</stem><staff>1</staff>' +
    '<beam number="1">begin</beam><notations><articulations><staccato/></articulations><ornaments><trill-mark/></ornaments>' +
    '<fermata/><dynamics><p/></dynamics><slur type="start"/><tuplet type="start"/></notations><lyric><text>La</text></lyric></note>';
  const upper = '<note><chord/><pitch><step>G</step><alter>1</alter><octave>4</octave></pitch><duration>2</duration><voice>1</voice>' +
    '<type>quarter</type><accidental>sharp</accidental><staff>1</staff></note>';
  const item = { ...pitchItem, partId: 'P', kind: 'chord-polyphony' };
  const pick = (tone) => applyMicroEdit(draft([item], shortScore([anchor + tone])), null, item.id,
    { type: 'pick-chord-tone', choice: 'highest' });
  const result = pick(upper);
  const tree = parseXml(result.model.xml);
  assert.equal(tree.getElementsByTagName('note').length, 1);
  for (const tag of ['duration', 'type', 'dot', 'time-modification', 'stem', 'beam', 'lyric', 'articulations', 'ornaments',
    'fermata', 'dynamics', 'slur', 'tuplet', 'accidental']) assert.equal(tree.getElementsByTagName(tag).length, 1, tag);
  assert.equal(tree.getElementsByTagName('step')[0].textContent, 'G');
  assert.equal(tree.getElementsByTagName('chord').length, 0);
  assert.throws(() => pick(upper.replace('<staff>1', '<staff>2')));
  assert.throws(() => pick(upper.replace('</note>', '<notations><slur type="stop"/></notations></note>')), /full proofing/);
  const tiedUpper = upper.replace('</note>', '<notations><tied type="start"/></notations></note>');
  const tiedEnd = upper.replace('<chord/>', '').replace('</note>', '<notations><tied type="stop"/></notations></note>');
  const tiedResult = applyMicroEdit(draft([item], shortScore([anchor + tiedUpper, tiedEnd])), null, item.id,
    { type: 'pick-chord-tone', choice: 'highest' });
  const notations = parseXml(tiedResult.model.xml).getElementsByTagName('note')[0].getElementsByTagName('notations');
  assert.equal(notations.length, 1);
  assert.equal(notations[0].getElementsByTagName('tied')[0].getAttribute('type'), 'start');
  assert.equal(notations[0].getElementsByTagName('articulations').length, 1);
});

test('editing Alto leaves original Soprano attributes and clefs untouched', () => {
  const xml = seed.xmlInline.replace('<clef><sign>G</sign><line>2</line></clef></attributes>',
    '</attributes><attributes><clef><sign>G</sign><line>2</line></clef></attributes>');
  const item = { ...pitchItem, partId: 'A' };
  const edited = applyMicroEdit(draft([item], xml), null, item.id, { type: 'shift-semitone', delta: -1 });
  const soprano = (source) => serializeXml(parseXml(source).getElementsByTagName('part').find((node) => node.getAttribute('id') === 'S'));
  assert.equal(parseXml(soprano(xml)).getElementsByTagName('clef').length, 1);
  assert.equal(soprano(edited.model.xml), soprano(xml));
});

test('tempo resolution converts metronome units and re-derives starting BPM after a later conflict', () => {
  const direction = (unit, dots, bpm) => '<direction><direction-type><metronome><beat-unit>' + unit + '</beat-unit>' +
    '<beat-unit-dot/>'.repeat(dots) + '<per-minute>50</per-minute></metronome></direction-type><sound tempo="' + bpm + '"/></direction>';
  const item = { ...tempoItem, kind: 'tempo-conflict', measure: 2 };
  for (const [unit, dots, expected] of [['whole', 0, '27'], ['half', 1, '36'], ['quarter', 0, '108'],
    ['eighth', 1, '144'], ['16th', 2, '246.86']]) {
    const xml = seed.xmlInline.replace('<measure number="2">', '<measure number="2">' + direction(unit, dots, 75))
      .replace(/(<part id="A".*?<measure number="2">)/, '$1<sound tempo="100"/>');
    const model = draft([item], xml);
    assert.equal(model.meta.bpmAssumed, true);
    const edited = applyMicroEdit(model, null, item.id, { type: 'set-tempo', bpm: 108 });
    assert.equal(parseXml(edited.model.xml).getElementsByTagName('per-minute')[0].textContent, expected);
    assert.equal(parseXml(edited.model.xml).getElementsByTagName('sound').filter((el) => el.getAttribute('tempo') === '108').length, 2);
    assert.equal(edited.model.meta.bpmDefault, 96);
    assert.equal(edited.model.meta.bpmAssumed, false);
  }
});

test('verified PDF crop selects the physical page and rejects tiles, rotation and mismatched pixel dimensions', async () => {
  const { PDFDocument, degrees } = require('../../miniprogram/subpackages/score/pdflib.js');
  const { makeBlankWhitePng } = require('./e2e/helpers/fixtures.cjs');
  const pdf = await PDFDocument.create();
  const image = await pdf.embedPng(makeBlankWhitePng(320, 240));
  const add = () => pdf.addPage([320, 240]);
  add(); // A blank cover must not shift the physical page lookup.
  add().drawImage(image, { x: 0, y: 0, width: 320, height: 240 });
  const tiles = add();
  tiles.drawImage(image, { x: 0, y: 0, width: 160, height: 240 });
  tiles.drawImage(image, { x: 160, y: 0, width: 160, height: 240 });
  add().drawImage(image, { x: 240, y: 0, width: 320, height: 240, rotate: degrees(90) });
  const rotated = add();
  rotated.drawImage(image, { x: 0, y: 0, width: 320, height: 240 });
  rotated.setRotation(degrees(90));
  const bytes = await pdf.save({ useObjectStreams: false });
  assert.equal(extractVerifiedCropPage(bytes, 2, 320, 240).pageNumber, 2);
  assert.equal(extractVerifiedCropPage(bytes, 2, 314, 236).pageNumber, 2);
  for (const [page, width, height] of [[1, 320, 240], [2, 640, 480], [2, 313, 240], [2, 320, 235],
    [3, 320, 240], [4, 320, 240], [5, 320, 240]]) assert.strictEqual(extractVerifiedCropPage(bytes, page, width, height) === null, true);
});

test('PDF comments and nested literal strings cannot alter the image graphics state', async () => {
  const { PDFDocument } = require('../../miniprogram/subpackages/score/pdflib.js');
  const { makeBlankWhitePng } = require('./e2e/helpers/fixtures.cjs');
  const pdf = await PDFDocument.create();
  const image = await pdf.embedPng(makeBlankWhitePng(320, 240));
  for (const [matrix, ignored] of [
    ['0 1 -1 0 240 0', '% Q'],
    ['0 1 -1 0 240 0', 'BT (Rate (50%) ' + String.fromCharCode(92) + ') Q) Tj ET'],
    ['1 0 0 1 0 0', '% Q /Other Do BI'],
  ]) {
    const page = pdf.addPage([320, 240]);
    const name = page.node.newXObject('Image', image.ref);
    const content = ['q', matrix + ' cm', ignored, '320 0 0 240 0 0 cm', name + ' Do', 'Q', ''].join(String.fromCharCode(10));
    page.node.addContentStream(pdf.context.register(pdf.context.flateStream(content)));
  }
  const bytes = await pdf.save({ useObjectStreams: false });
  assert.strictEqual(extractVerifiedCropPage(bytes, 1, 320, 240) === null, true);
  assert.strictEqual(extractVerifiedCropPage(bytes, 2, 320, 240) === null, true);
  assert.equal(extractVerifiedCropPage(bytes, 3, 320, 240).pageNumber, 3);
});

test('summarizeReviewItems collapses duplicate warnings per measureIndex and separates soft from review', () => {
  assert.equal(summarizeReviewItems, storeSummarizeReviewItems);
  const items = [
    { id: 'bar:0:0:0', kind: 'bar-duration', partId: 'S', measure: 0, message: '第 1 小节拍值略有出入，不影响先试听跟唱', resolved: false },
    { id: 'bar:0:1:0', kind: 'bar-duration', partId: 'A', measure: 0, message: '第 1 小节拍值略有出入，不影响先试听跟唱', resolved: false },
    { id: 'mark:0', kind: 'mark-conflict', partId: 'S', measure: 0, message: '连线提示', resolved: false },
    { id: 'tempo:initial', kind: 'tempo-review', measure: 0, beat: 0, message: '速度提示', resolved: false },
    { id: 'unknown:summary', kind: 'unknown-symbol', count: 2, message: '未识别符号', resolved: false },
    { id: 'poly:S:0:0', kind: 'chord-polyphony', partId: 'S', measure: 0, entry: 0, message: 'S 同拍多音', resolved: false },
    { id: 'poly:A:0:0', kind: 'chord-polyphony', partId: 'A', measure: 0, entry: 0, message: 'A 同拍多音', resolved: false },
    { id: 'tempo:conflict', kind: 'tempo-conflict', measure: 1, beat: 0, message: '速度冲突', resolved: false },
    { id: 'bar:0:0:1', kind: 'bar-duration', partId: 'S', measure: 1, message: '已确认', resolved: true },
  ];
  const model = draft(items);
  const summary = summarizeReviewItems(items, model);
  assert.equal(summary.totalCount, 8);
  assert.equal(summary.softCount, 5);
  assert.equal(summary.reviewCount, 3);
  assert.equal(summary.hasBlockingReview, true);
  assert.equal(summary.onlySoftReminders, false);
  // Measure 0 collapses 4 soft reminders into 1 group; unknown-symbol has measureIndex -1.
  assert.equal(summary.soft.length, 2);
  assert.equal(summary.soft[0].measureIndex, 0);
  assert.equal(summary.soft[0].count, 4);
  assert.deepEqual(summary.soft[0].kinds, ['bar-duration', 'mark-conflict', 'tempo-review']);
  assert.equal(summary.soft[1].measureIndex, -1);
  assert.deepEqual(summary.soft[1].kinds, ['unknown-symbol']);
  // Measure 0 collapses 2 chord-polyphony items into 1 review group; Measure 1 has tempo-conflict.
  assert.equal(summary.review.length, 2);
  assert.equal(summary.review[0].measureIndex, 0);
  assert.equal(summary.review[0].count, 2);
  assert.deepEqual(summary.review[0].partIds, ['S', 'A']);
  assert.equal(summary.review[1].measureIndex, 1);
  assert.deepEqual(summary.review[1].kinds, ['tempo-conflict']);
});

test('dismissSoftReminders and applyTopVoiceDraftChoices enable draft preview without unlocking confirmation or PDF export', () => {
  assert.equal(dismissSoftReminders, storeDismissSoftReminders);
  assert.equal(applyTopVoiceDraftChoices, storeApplyTopVoiceDraftChoices);
  const { projectChoir } = require('../../miniprogram/vendor/performance.js');
  const { assertConfirmedScoreModel } = require('../../miniprogram/utils/songmodel.js');
  const chordXml = seed.xmlInline.replace('</note>', '</note><note><chord/><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type></note>');
  const polyItem = { id: 'poly:S:0:0', kind: 'chord-polyphony', partId: 'S', measure: 0, entry: 0, message: '同拍多音', resolved: false };
  const softBar = { id: 'bar:0:0:0', kind: 'bar-duration', partId: 'S', measure: 0, message: '第 1 小节拍值略有出入，不影响先试听跟唱', resolved: false };
  const baseModel = { ...draft([softBar, polyItem], chordXml), mapping: null };
  const sidecar = extractOmrSidecar(sourceGeometry(baseModel), baseModel, '/tmp/mock.pdf');

  const dismissed = dismissSoftReminders(baseModel, sidecar);
  assert.equal(dismissed.dismissedCount, 1);
  assert.equal(dismissed.remainingReviewCount, 1);
  assert.equal(dismissed.model.meta.reviewStatus, 'draft');
  assert.equal(dismissed.model.meta.softRemindersDismissed, true);
  assert.equal(dismissed.sidecar.confirmed, false);
  assert.equal(dismissed.sidecar.softRemindersDismissed, true);
  assert.equal(canQuickConfirmMapping(dismissed.model, dismissed.sidecar), false);
  assert.throws(() => assertConfirmedScoreModel(dismissed.model));
  const afterDismissSummary = summarizeReviewItems(unresolvedItemsOf(dismissed.model, dismissed.sidecar), dismissed.model);
  assert.equal(afterDismissSummary.softCount, 0);
  assert.equal(afterDismissSummary.dismissedSoftCount, 1);
  assert.equal(afterDismissSummary.reviewCount, 1);
  // Existing bar-duration confirm-as-is microedit still works after soft dismissal.
  const barConfirmed = applyMicroEdit(dismissed.model, dismissed.sidecar, softBar.id, { type: 'confirm-as-is' });
  assert.equal(barConfirmed.remainingCount, 1);

  const drafted = applyTopVoiceDraftChoices(dismissed.model, dismissed.sidecar);
  assert.equal(drafted.appliedCount, 1);
  assert.equal(drafted.model.meta.reviewStatus, 'draft');
  assert.equal(drafted.model.meta.topVoiceDraftApplied, true);
  assert.equal(drafted.model.mapping.bindings.every((b) => b.confirmed === false), true);
  assert.equal(drafted.model.mapping.bindings[0].notes[0].noteIndex, 0);
  assert.equal(drafted.sidecar.confirmed, false);
  assert.equal(drafted.sidecar.mappingConfirmed, false);
  // chord-polyphony remains unresolved and strict confirmation / PDF export remain blocked.
  assert.equal(unresolvedItemsOf(drafted.model, drafted.sidecar).some((item) => item.id === polyItem.id), true);
  assert.equal(canQuickConfirmMapping(drafted.model, drafted.sidecar), false);
  assert.throws(() => assertConfirmedScoreModel(drafted.model));
  const doc = loadScoreDoc(drafted.model.xml);
  assert.equal(projectChoir(doc, drafted.model.mapping, drafted.model.revision, { draftPreview: false }).doc, null);
  const preview = projectChoir(doc, drafted.model.mapping, drafted.model.revision, { draftPreview: true });
  assert.ok(preview.doc);
});

test('Contract A: Wave 2 reviewItems pass validateBackup, unauthorized sync rejects locally, and verifyModelExportRights enforces all 5 origins', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    let cloudCalls = 0;
    host.stub.cloud = {
      init() {},
      async callFunction() {
        cloudCalls++;
        return { result: { ok: true } };
      },
    };

    const wave2Item = {
      id: 'bar:0:0:0',
      kind: 'bar-duration',
      partId: 'S',
      measure: 0,
      severity: 'soft',
      dismissed: true,
      noteId: 'n-1',
      resolved: false,
    };
    const unconfirmed = {
      ...draft([wave2Item], seed.xmlInline),
      rights: {
        licenseSource: 'user_imported',
        visibility: 'private_local',
        allowForwardAndBackup: false,
        allowVectorPdfExport: true,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    const payload = library.buildSafeUserScorePayload(unconfirmed);
    assert.equal(payload.reviewItems[0].severity, 'soft');
    assert.equal(payload.reviewItems[0].dismissed, true);
    assert.equal('noteId' in payload.reviewItems[0], false);
    assert.equal(payload.licenseSource, 'user_imported');
    assert.equal(payload.allowForwardAndBackup, false);

    // syncLocalScoreToCloud must reject locally before touching cloud when allowForwardAndBackup=false or private_rehearsal
    await assert.rejects(library.syncLocalScoreToCloud(unconfirmed), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });
    await assert.rejects(
      library.syncLocalScoreToCloud({
        ...unconfirmed,
        rights: { ...unconfirmed.rights, licenseSource: 'private_rehearsal', allowForwardAndBackup: true },
      }),
      { code: 'LIBRARY_RIGHTS_FORBIDDEN' },
    );
    assert.equal(cloudCalls, 0);

    // verifyModelExportRights synchronous rejections (draft, ambiguity, private_rehearsal, revoked, unconfirmed export)
    const confirmedLocal = {
      ...songFromMusicXml(seed.xmlInline, { source: 'musicxml' }),
      mapping: { ...seed.mapping, revision: sha256Text(seed.xmlInline) },
      meta: { reviewStatus: 'confirmed', lowConfidenceCount: 0, hasAmbiguity: false, pianoPartIds: ['Pno'] },
      hasAmbiguity: false,
      rights: {
        licenseSource: 'user_imported',
        visibility: 'private_local',
        allowForwardAndBackup: false,
        allowVectorPdfExport: true,
        choirId: null,
        ownerOpenId: null,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    await assert.rejects(library.verifyModelExportRights({ ...confirmedLocal, meta: { ...confirmedLocal.meta, reviewStatus: 'draft' } }), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });
    await assert.rejects(library.verifyModelExportRights({ ...confirmedLocal, hasAmbiguity: true }), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });
    await assert.rejects(library.verifyModelExportRights({ ...confirmedLocal, rights: { ...confirmedLocal.rights, licenseSource: 'private_rehearsal' } }), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });
    await assert.rejects(library.verifyModelExportRights({ ...confirmedLocal, rights: { ...confirmedLocal.rights, contentStatus: 'takedown' } }), { code: 'LIBRARY_RIGHTS_REVOKED' });
    await assert.rejects(library.verifyModelExportRights({ ...confirmedLocal, rights: { ...confirmedLocal.rights, allowVectorPdfExport: false } }), { code: 'LIBRARY_RIGHTS_FORBIDDEN' });

    // Pure private_local allows offline cleanly when allowVectorPdfExport === true
    assert.deepEqual(await library.verifyModelExportRights(confirmedLocal), { ok: true, origin: 'private_local' });

    // Demo / public_curated allows cleanly offline
    const demo = require('../../miniprogram/data/songs.js').getDemoSong();
    assert.deepEqual(await library.verifyModelExportRights(demo), { ok: true, origin: 'public_curated' });

    // Cloud-linked origins fail closed when offline, succeed when online, and propagate server revocation
    const offlineAdapter = {
      async verifyExportRights() {
        throw new Error('network timeout');
      },
    };
    const choirModel = {
      ...confirmedLocal,
      meta: { ...confirmedLocal.meta, cloudBacked: true, cloudScoreId: 'cs-1', choirId: 'choir-1' },
      rights: { ...confirmedLocal.rights, licenseSource: 'choir_authorized', visibility: 'choir_only', choirId: 'choir-1' },
    };
    const shareModel = {
      ...confirmedLocal,
      meta: { ...confirmedLocal.meta, cloudBacked: true, shareToken: 'shr-12345678' },
      rights: { ...confirmedLocal.rights, visibility: 'share_readonly', allowForwardAndBackup: false },
    };
    const userCloudModel = {
      ...confirmedLocal,
      meta: { ...confirmedLocal.meta, cloudBacked: true, cloudLocalId: confirmedLocal.id },
      rights: { ...confirmedLocal.rights, ownerOpenId: 'alice' },
    };

    await assert.rejects(library.verifyModelExportRights(choirModel, { cloudApi: offlineAdapter }), { code: 'LIBRARY_EXPORT_OFFLINE_DENIED' });
    await assert.rejects(library.verifyModelExportRights(shareModel, { cloudApi: offlineAdapter }), { code: 'LIBRARY_EXPORT_OFFLINE_DENIED' });
    await assert.rejects(library.verifyModelExportRights(userCloudModel, { cloudApi: offlineAdapter }), { code: 'LIBRARY_EXPORT_OFFLINE_DENIED' });

    const seenPayloads = [];
    const onlineAdapter = {
      async verifyExportRights(req) {
        seenPayloads.push(req);
        return { ok: true, allowed: true };
      },
    };
    assert.deepEqual(await library.verifyModelExportRights(choirModel, { cloudApi: onlineAdapter }), { ok: true, origin: 'choir_authorized' });
    assert.deepEqual(await library.verifyModelExportRights(shareModel, { cloudApi: onlineAdapter }), { ok: true, origin: 'share_readonly' });
    assert.deepEqual(await library.verifyModelExportRights(userCloudModel, { cloudApi: onlineAdapter }), { ok: true, origin: 'user_scores' });
    assert.equal(seenPayloads[0].origin, 'choir_authorized');
    assert.equal(seenPayloads[0].choirId, 'choir-1');
    assert.equal(seenPayloads[0].scoreId, 'cs-1');
    assert.equal(seenPayloads[1].origin, 'share_readonly');
    assert.equal(seenPayloads[1].shareToken, 'shr-12345678');
    assert.equal(seenPayloads[2].origin, 'user_scores');
    assert.equal(seenPayloads[2].localId, confirmedLocal.id);

    const revokedAdapter = {
      async verifyExportRights() {
        return { ok: false, code: 'LIBRARY_RIGHTS_REVOKED', message: 'Revoked' };
      },
    };
    await assert.rejects(library.verifyModelExportRights(choirModel, { cloudApi: revokedAdapter }), { code: 'LIBRARY_RIGHTS_REVOKED' });
  } finally {
    host.cleanup();
  }
});
