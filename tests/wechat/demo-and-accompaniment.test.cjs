'use strict';

const { ACCOMPANIMENT_GAIN } = require('../../miniprogram/utils/piano-schedule.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SONGS, getDemoSong, getDemoSongById } = require('../../miniprogram/data/songs.js');
const { compileAccompanimentPlan, compilePerformance, projectChoir } = require('../../miniprogram/vendor/performance.js');
const { loadScoreDoc } = require('../../miniprogram/vendor/score.js');
const { buildImportedPlan, buildAccompanimentPlan } = require('../../miniprogram/utils/songplan.js');
const { putSong, getSong } = require('../../miniprogram/utils/songstore.js');
const { songFromMusicXml } = require('../../miniprogram/utils/songmodel.js');
const { buildScoreData, buildFullScoreSource } = require('../../miniprogram/subpackages/score/utils/scoredata.js');
const { layoutFullScore } = require('../../miniprogram/subpackages/score/utils/scorelayout.js');
const { exportScorePdf } = require('../../miniprogram/subpackages/score/utils/scorepdf.js');
const { createAudioEngine } = require('../../miniprogram/subpackages/practice/utils/audio.js');
const { createPianoPlayer, SAMPLE_KEYS } = require('../../miniprogram/subpackages/practice/utils/piano.js');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');

const DEMOS = [
  ['demo-satb-warmup', 'demo', 4, 4],
  ['demo-jasmine-flower', 'jasmine-flower', 16, 5, -1, 84],
];
const ROLES = ['S', 'A', 'T', 'B'];
const nearly = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, actual + ' != ' + expected);

function feedThrough(host, feed, end) {
  while (host.audio.currentTime < end) {
    host.audio.currentTime = Math.min(end, host.audio.currentTime + 0.25);
    feed.feed();
  }
}

test('the listed demo and explicit legacy fixture preserve XML, have confirmed role bindings and lay out both views', () => {
  assert.deepEqual(SONGS.map((s) => s.id), ['demo-jasmine-flower']);
  assert.equal(getDemoSongById('demo-ave-verum'), null);
  assert.equal(getDemoSong().id, 'demo-jasmine-flower');
  assert.equal(getDemoSongById('demo-jasmine-flower'), getDemoSong());
  assert.equal(getDemoSongById(), getDemoSong());
  assert.equal(getDemoSongById('demo'), getDemoSong());
  assert.equal(getDemoSongById('unknown'), null);
  for (const [id, file, bars, parts, fifths, bpm] of DEMOS) {
    const model = getDemoSongById(id);
    assert.equal(model.xml, fs.readFileSync(path.join(__dirname, '../../public/choir/', file + '.musicxml'), 'utf8'));
    const doc = loadScoreDoc(model.xml);
    const { songId, roles } = buildScoreData(id);
    assert.equal(songId, id);
    assert.deepEqual(roles.map((r) => r.role), ROLES);
    assert.deepEqual(doc.songs[0].parts.map(({ id }) => id), parts === 5 ? [...ROLES, 'Pno'] : ROLES);
    assert.ok(doc.songs[0].parts.every((p) => p.measures.length === bars));
    const projection = projectChoir(doc, model.mapping, model.revision);
    assert.ok(projection.doc);
    assert.deepEqual(projection.issues, []);
    if (parts === 5) {
      const [piano] = doc.songs[0].parts.filter((part) => part.id === 'Pno');
      assert.equal(piano.staffCount, 2);
      assert.deepEqual(piano.measures[0].attrs.clefs.map((clef) => clef.sign), ['G', 'F']);
      assert.equal(piano.measures[0].attrs.key.fifths, fifths);
      assert.deepEqual(model.meta.pianoPartIds, ['Pno']);
      assert.equal(model.meta.bpmDefault, bpm);
      assert.ok(doc.songs[0].parts.slice(0, 4)
        .every((part) => part.measures.slice(0, 2).every((m) => m.elements.every((el) => el.rest))));
      const lyrics = doc.songs[0].parts[0].measures.flatMap((m) => m.elements)
        .flatMap((el) => el.lyrics || []).map((lyric) => lyric.text + (lyric.trailingPunctuation || '')).join('');
      assert.match(lyrics, /好一朵美丽的茉莉花，芬芳美丽满枝桠，又香又白人人夸/);
    }
    for (const partScope of ['source', 'choir']) {
      const source = buildFullScoreSource(id, { partScope });
      for (const view of ['staff', 'mixed']) {
        const layout = layoutFullScore(source, { view, viewportWidth: 430 });
        assert.ok(layout.placed.length > 0, id + ' ' + partScope + ' ' + view);
        assert.ok(layout.contentHeight > 0);
      }
    }
  }
});

test('piano timing matches the voice clock at both speeds, on both staves and through the introduction', () => {
  assert.equal(buildAccompanimentPlan(getDemoSongById('demo-satb-warmup'), 1), null);
  for (const [, file, bars, , , bpm] of DEMOS.slice(1)) {
    const model = getDemoSongById('demo-' + file);
    const doc = loadScoreDoc(model.xml);
    for (const speed of [0.5, 1.5]) {
      const notes = buildAccompanimentPlan(model, speed);
      assert.deepEqual(notes, compileAccompanimentPlan(doc, model.revision, ['Pno'], { speed }));
      const inferred = { ...model, meta: { ...model.meta, pianoPartIds: undefined } };
      assert.deepEqual(buildAccompanimentPlan(inferred, speed), notes);
      const fromMapping = { ...inferred, mapping: { ...model.mapping, pianoPartIds: ['Pno'] } };
      assert.deepEqual(buildAccompanimentPlan(fromMapping, speed), notes);
      assert.deepEqual([...new Set(notes.notes.map((n) => n.staff))].sort(), [1, 2]);
      assert.ok(notes.notes.every((n) => n.partId === 'Pno' && n.staff === n.voice && n.velocity > 0
        && Number.isInteger(n.pitch) && n.startSeconds < n.endSeconds));
      nearly(notes.durationSeconds, bars * 240 / bpm / speed);
      const vocal = buildImportedPlan(model, 'S', speed);
      nearly(vocal.durationSeconds, notes.durationSeconds);
      nearly(vocal.notes[0].startSeconds, 480 / bpm / speed);
      assert.equal(notes.notes[0].startSeconds, 0);
      assert.ok(notes.notes.some((n) => Math.abs(n.startSeconds - vocal.notes[0].startSeconds) < 1e-8));
      const range = compileAccompanimentPlan(doc, model.revision, ['Pno'], { speed, fromOccurrence: 2, toOccurrence: 2 });
      nearly(range.durationSeconds, vocal.measures[2].endSeconds - vocal.measures[2].startSeconds);
      assert.ok(range.notes.every((n) => n.startSeconds >= 0 && n.endSeconds <= range.durationSeconds));
    }
  }
});

test('identical pitches on two piano staves only tie within their own lane', () => {
  const model = getDemoSongById('demo-jasmine-flower');
  const doc = loadScoreDoc(model.xml);
  const piano = doc.songs[0].parts.find((p) => p.id === 'Pno');
  const [top, bottom] = [1, 2].map((staff) => piano.measures[0].elements.find((el) => el.staff === staff));
  const nextTop = piano.measures[0].elements.find((el) => el.staff === 1 && el !== top);
  for (const chord of [top, bottom, nextTop]) chord.notes = [{ pitch: { step: 'C', octave: 4, alter: 0 } }];
  nextTop.notes[0].tie = { stop: true };
  // Give the other stave an adjacent equal-pitch note before the next top-staff attack.
  bottom.duration.divisions = top.duration.divisions;
  const elements = piano.measures[0].elements;
  const nextBottom = elements.find((el) => el.staff === 2 && el !== bottom);
  nextBottom.onset = 4;
  bottom.onset = 0;
  elements.splice(elements.indexOf(bottom), 1);
  elements.splice(elements.indexOf(top) + 1, 0, bottom);
  nextTop.onset = top.duration.divisions;
  const notes = compileAccompanimentPlan(doc, model.revision, ['Pno']).notes.filter((n) => n.pitch === 60);
  const tied = notes.find((n) => n.staff === 1);
  const independent = notes.find((n) => n.staff === 2);
  nearly(tied.endSeconds, 60 / 84);
  nearly(independent.endSeconds, 0.5 * 60 / 84);
});

test('a real cross-staff tie sounds once, while other voices and untied notes attack independently', () => {
  const note = (staff, voice, tie = '') => '<note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration>'
    + (tie ? '<tie type="' + tie + '"/>' : '') + '<voice>' + voice + '</voice><type>quarter</type><staff>' + staff + '</staff></note>';
  const xml = '<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>'
    + '<part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>2</staves></attributes>'
    + '<forward><duration>1</duration></forward>' + note(1, 1, 'stop') + note(1, 1)
    + '<backup><duration>3</duration></backup>' + note(2, 1, 'start')
    + '<backup><duration>1</duration></backup>' + note(2, 2) + note(2, 2) + '</measure></part></score-partwise>';
  const { notes } = compileAccompanimentPlan(loadScoreDoc(xml), 'cross-staff', ['P1']);
  assert.equal(notes.length, 4);
  const beat = 60 / 90;
  assert.deepEqual(notes.filter(({ voice }) => voice === 1).map(({ staff, startSeconds, endSeconds }) =>
    [staff, startSeconds, endSeconds]), [[2, 0, 2 * beat], [1, 2 * beat, 3 * beat]]);
  assert.deepEqual(notes.filter(({ voice }) => voice === 2).map(({ staff, startSeconds, endSeconds }) =>
    [staff, startSeconds, endSeconds]), [[2, 0, beat], [2, beat, 2 * beat]]);
});

test('same-beat tie stops keep the explicit upper tie and the legacy lower tie on their own staves', () => {
  const note = (staff, tie = '') => '<note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration>'
    + (tie ? '<tie type="' + tie + '"/>' : '') + '<voice>1</voice><type>quarter</type><staff>' + staff + '</staff></note>';
  const xml = '<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>'
    + '<part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>2</staves></attributes>'
    + note(2) + note(2, 'stop') + '<backup><duration>2</duration></backup>'
    + note(1, 'start') + note(1, 'stop') + '</measure></part></score-partwise>';
  const { notes } = compileAccompanimentPlan(loadScoreDoc(xml), 'same-beat-ties', ['P1']);
  assert.deepEqual(notes.map(({ staff, pitch, startSeconds, endSeconds }) => [staff, pitch, startSeconds, endSeconds]),
    [[2, 60, 0, 2 * 60 / 90], [1, 60, 0, 2 * 60 / 90]]);

  const noLowerStart = xml.replace(note(2), '<forward><duration>1</duration></forward>');
  const withIndependentAttack = compileAccompanimentPlan(loadScoreDoc(noLowerStart), 'same-beat-reservation', ['P1']);
  assert.deepEqual(withIndependentAttack.notes.map(({ staff, startSeconds, endSeconds }) => [staff, startSeconds, endSeconds]),
    [[1, 0, 2 * 60 / 90], [2, 60 / 90, 2 * 60 / 90]]);
});

test('source-only measure length, a repeat and mid-score tempo changes stay in lockstep', () => {
  const model = getDemoSongById('demo-jasmine-flower');
  const doc = loadScoreDoc(model.xml);
  const [soprano, , , , piano] = doc.songs[0].parts;
  piano.measures[0].duration = 20;
  soprano.measures[1].barlines = [{ location: 'left', repeat: 'forward' }];
  soprano.measures[2].barlines = [{ location: 'right', repeat: 'backward' }];
  soprano.measures[2].directions = [{ type: 'sound', onset: 0, sound: { tempo: 168 } }];
  const projection = projectChoir(doc, model.mapping, model.revision);
  assert.deepEqual(projection.issues, []);
  const speed = 1.25;
  const voice = compilePerformance(projection.doc, model.revision, { role: 'S', speed }, doc);
  const accompaniment = compileAccompanimentPlan(doc, model.revision, ['Pno'], { speed });
  assert.deepEqual(voice.measures.slice(0, 6).map((measure) => measure.measure), [0, 1, 2, 1, 2, 3]);
  nearly(voice.measures[1].startSeconds, 5 * 60 / 84 / speed);
  nearly(voice.measures[2].endSeconds - voice.measures[2].startSeconds, 4 * 60 / 168 / speed);
  nearly(voice.measures[3].endSeconds - voice.measures[3].startSeconds, 4 * 60 / 84 / speed);
  nearly(voice.durationSeconds, accompaniment.durationSeconds);
  for (const measure of voice.measures) {
    assert.ok(accompaniment.notes.some((note) => Math.abs(note.startSeconds - measure.startSeconds) < 1e-8));
  }
});

function saveDraft(extra = {}) {
  const base = getDemoSongById('demo-jasmine-flower');
  const id = 'imp-' + base.revision.slice(0, 12);
  const draft = {
    ...base, id, source: 'omr', hasAmbiguity: true,
    mapping: { ...base.mapping, bindings: base.mapping.bindings.map((b) => ({ ...b, confirmed: false })) },
    meta: { ...base.meta, reviewStatus: 'draft', omrEngine: 'staffomr',
      lowConfidenceCount: 1, reviewItems: [{ id: 'time', message: 'Review tempo', resolved: false }] },
    ...extra,
  };
  putSong(draft);
  return draft;
}

test('draft preview is explicit, keeps review metadata, and cannot bypass invalid mappings or PDF export', async () => {
  const host = createWxHost();
  try {
    const draft = saveDraft();
    for (const build of [buildScoreData, buildFullScoreSource]) {
      assert.throws(() => build(draft.id), { code: 'SCORE_AMBIGUITY_REQUIRED' });
      const view = build(draft.id, { allowDraft: true });
      assert.equal(view.isDraft, true);
      assert.equal(view.reviewMeta.lowConfidenceCount, 1);
      assert.deepEqual(view.pianoPartIds, ['Pno']);

      saveDraft({ id: 'imp-unmapped', mapping: null, hasAmbiguity: false });
      assert.throws(() => build('imp-unmapped', { allowDraft: true }), { code: 'SCORE_MAPPING_REQUIRED' });
      saveDraft({ id: 'imp-stale', mapping: { ...draft.mapping, revision: 'old-revision' } });
      assert.throws(() => build('imp-stale', { allowDraft: true }), /revision/);
    }
    assert.throws(() => buildImportedPlan(draft, 'S', 1));
    assert.ok(buildImportedPlan(draft, 'S', 1, { allowDraft: true }).notes.length > 0);
    await assert.rejects(exportScorePdf(buildFullScoreSource(draft.id, { allowDraft: true })), { code: 'SCORE_DRAFT_EXPORT_BLOCKED' });
    const cleanDraft = saveDraft({ hasAmbiguity: false,
      meta: { ...draft.meta, lowConfidenceCount: 0, reviewItems: [] } });
    assert.throws(() => buildScoreData(cleanDraft.id), { code: 'SCORE_MAPPING_REQUIRED' });
  } finally {
    host.cleanup();
  }
});

test('saved draft is previewable in select and all three scoreview PDF actions are gated', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const draft = saveDraft();
    const select = host.loadPage('pages/select/select.js', { query: { songId: draft.id } });
    select.onShow();
    assert.deepEqual(select.data.songs.map(({ id }) => id), ['demo-jasmine-flower']);
    assert.equal(select.data.importedSongs[0].isDraft, true);
    select.handleScore();
    assert.equal(host.queryOf().get('draft'), '1');
    assert.equal(host.queryOf().get('mode'), 'view');
    assert.equal(host.queryOf().get('songId'), draft.id);

    const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: draft.id } });
    assert.equal(page.data.isDraft, true);
    assert.equal(page.fullSource.isDraft, true);
    assert.ok(page.fullLayout);
    const opened = [];
    host.stub.openDocument = (arg) => opened.push(arg);
    host.stub.shareFileMessage = (arg) => opened.push(arg);
    page.lastExportedPdfPath = '/tmp/old.pdf';
    assert.equal(await page.handleExportPdf(), null);
    page.handleOpenPdf();
    page.handleSharePdf();
    assert.deepEqual(opened, []);
    assert.equal(page.data.exportNotice, page.data.ui.draftExportBlocked);
    page.handlePartScopeToggle();
    assert.equal(page.fullSource.partScope, 'source');
    assert.equal(page.fullSource.isDraft, true);
    page.handlePractice();
    assert.equal(page.data.mode, 'practice');
    assert.equal(page.data.isDraft, true);
    assert.ok(page.plan.notes.length > 0);
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('a single-lane cloud draft previews one source staff and redirects practice to mapping', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const xml = getDemoSongById('demo-jasmine-flower').xml.replace(/<part id="(?:A|T|B|Pno)">[\s\S]*?<\/part>/g, '');
    const model = songFromMusicXml(xml, { source: 'omr' });
    const bindings = ROLES.map((role) => ({ role, name: role, partId: 'S', staff: 1, voice: 1, confirmed: false, allowUnison: true }));
    const draft = { ...model, mapping: { version: 1, revision: model.revision, bindings },
      meta: { ...model.meta, reviewStatus: 'draft' } };
    putSong(draft);

    const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: draft.id } });
    assert.equal(page.data.partScope, 'source');
    assert.equal(page.data.choirReady, false);
    assert.deepEqual(page.data.practiceParts, []);
    assert.deepEqual(page.fullSource.doc.songs[0].parts.map(({ id }) => id), ['S']);
    assert.equal(page.fullSource.derivedDoc, null);
    assert.ok(page.fullLayout.placed.length > 0);
    assert.ok(page.data.ui.unisonDraftNotice);
    assert.ok(page.data.notice.includes(page.data.ui.unisonDraftNotice));
    page.handlePractice();
    assert.equal(host.lastNav(), null);
    assert.equal(await page.handleExportPdf(), null);
    page.handleReviewDraft();
    assert.match(host.lastNav().url, /^\/subpackages\/omr\/mapping\/mapping\?/);
    assert.equal(host.queryOf().get('id'), draft.id);
    page.unload();

    for (const params of [{}, { draft: '1' }]) {
      const priorNavCount = host.nav.length;
      const practice = host.loadPage('subpackages/score/workbench/workbench.js', { query: { mode: 'practice', songId: draft.id, role: 'S', ...params } });
      assert.equal(host.nav.length, priorNavCount + 1);
      assert.equal(host.lastNav().type, 'redirect');
      assert.match(host.lastNav().url, /^\/subpackages\/omr\/mapping\/mapping\?/);
      assert.equal(host.queryOf().get('id'), draft.id);
      assert.equal(practice.plan, undefined);
      practice.unload();
    }
    putSong({ ...draft, meta: { ...draft.meta, reviewStatus: 'confirmed' },
      mapping: { ...draft.mapping, bindings: bindings.map((binding) => ({ ...binding, confirmed: true })) } });
    assert.equal(buildFullScoreSource(draft.id).choirReady, true);
  } finally {
    host.cleanup();
  }
});

test('a piano-only draft opens the original score and plays both staves without SATB or PDF actions', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const xml = getDemoSongById('demo-jasmine-flower').xml.replace(/<part id="[SATB]">[\s\S]*?<\/part>/g, '');
    const model = songFromMusicXml(xml, { source: 'omr' });
    const draft = { ...model, mapping: { version: 1, revision: model.revision, bindings: [] },
      meta: { ...model.meta, reviewStatus: 'draft' } };
    putSong(draft);
    const source = buildFullScoreSource(draft.id, { allowDraft: true });
    assert.equal(source.choirReady, false);
    assert.equal(source.partScope, 'source');
    assert.equal(source.derivedDoc, null);
    assert.deepEqual(source.doc.songs[0].parts.map(({ id }) => id), ['Pno']);
    assert.deepEqual(buildScoreData(draft.id, { allowDraft: true }).roles, []);
    assert.throws(() => buildFullScoreSource(draft.id), { code: 'SCORE_MAPPING_REQUIRED' });
    for (const arg of [source, source.doc, { doc: source.doc }, { doc: source.doc, isDraft: false }]) {
      await assert.rejects(exportScorePdf(arg), { code: 'SCORE_DRAFT_EXPORT_BLOCKED' });
    }

    const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: draft.id } });
    assert.equal(page.data.partScope, 'source');
    assert.equal(page.data.choirReady, false);
    assert.deepEqual(page.data.practiceParts, []);
    assert.ok(page.fullLayout.placed.length > 0);
    assert.equal(page.data.layoutNotice, '');
    page.handlePartScopeToggle();
    assert.equal(page.data.partScope, 'source');
    page.handlePractice();
    assert.equal(host.lastNav(), null);
    assert.equal(await page.handleExportPdf(), null);
    await page.handleReference();
    const piano = buildAccompanimentPlan(draft);
    assert.deepEqual([...new Set(piano.notes.map(({ staff }) => staff))], [1, 2]);
    feedThrough(host, page.referenceFeed, 0.1 + piano.durationSeconds);
    assert.equal(host.audio.buffers.length, piano.notes.length);
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('opening and sharing a cached PDF fails closed if songstore cannot reread the score', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const demo = getDemoSongById('demo-jasmine-flower');
    const confirmed = {
      ...demo,
      id: 'imp-confirmed',
      rights: {
        licenseSource: 'user_imported',
        visibility: 'private_local',
        allowForwardAndBackup: true,
        allowVectorPdfExport: true,
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    };
    putSong(confirmed);
    const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: confirmed.id } });
    assert.equal(page.data.isDraft, false);
    const calls = [];
    host.stub.openDocument = () => calls.push('open');
    host.stub.shareFileMessage = () => calls.push('share');
    page.lastExportedPdfPath = '/tmp/cached.pdf';
    page.handleOpenPdf();
    page.handleSharePdf();
    assert.deepEqual(calls, ['open', 'share']);
    host.stub.getStorageSync = () => { throw new Error('storage unreadable'); };
    page.handleOpenPdf();
    page.handleSharePdf();
    assert.deepEqual(calls, ['open', 'share']);
    assert.ok(page.data.exportNotice);
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('mapping requires proofing for clean cloud drafts and refuses outstanding recognition ambiguities', () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const draft = saveDraft();
    const flagged = host.loadPage('subpackages/omr/mapping/mapping.js', { query: { id: draft.id } });
    assert.equal(flagged.data.omrBlocked, true);
    flagged.handleCloudProofed({ detail: { value: true } });
    flagged.handleConfirm();
    assert.equal(getSong(draft.id).meta.reviewStatus, 'draft');
    flagged.handleCloudReimport();
    assert.deepEqual(host.lastNav(), { type: 'switchTab', url: '/pages/import/import' });
    assert.deepEqual(getApp().globalData.pendingImportOptions, { offline: '1' });
    const importer = host.loadPage('pages/import/import', { query: {} });
    assert.equal(importer.data.offline, true);
    assert.equal(getApp().globalData.pendingImportOptions, undefined);

    saveDraft({ hasAmbiguity: false, meta: { ...draft.meta, reviewItems: [], lowConfidenceCount: 0 } });
    const ready = host.loadPage('subpackages/omr/mapping/mapping.js', { query: { id: draft.id } });
    assert.equal(ready.data.omrBlocked, false);
    assert.equal(ready.data.canConfirm, false);
    ready.handleCloudProofed({ detail: { value: true } });
    assert.equal(ready.data.canConfirm, true);
    ready.handleConfirm();
    assert.equal(getSong(draft.id).meta.reviewStatus, 'confirmed');
    assert.equal(buildFullScoreSource(draft.id).isDraft, false);
  } finally {
    host.cleanup();
  }
});

test('reference audio renders SATB and piano and stops all voices on hide', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const id = 'demo-jasmine-flower';
    const page = host.loadPage('subpackages/score/workbench/workbench.js', { query: { songId: id } });
    await page.handleReference();
    assert.equal(page.data.previewing, true);
    const voiceCount = page.scoreData.roles.reduce((count, role) => count + role.notes.length, 0);
    const piano = buildAccompanimentPlan(getDemoSongById(id));
    assert.ok(host.audio.buffers.length < voiceCount + piano.notes.length);
    nearly(host.audio.buffers[0].at, 0.1 + piano.notes[0].startSeconds);
    feedThrough(host, page.referenceFeed, 0.1 + Math.max(page.scoreData.durationSeconds, piano.durationSeconds));
    assert.equal(host.audio.buffers.length, voiceCount + piano.notes.length);
    const starts = [...page.scoreData.roles.flatMap(({ notes }) => notes), ...piano.notes]
      .map(({ startSeconds }) => startSeconds).sort((a, b) => a - b);
    host.audio.buffers.forEach(({ at }, index) => nearly(at, 0.1 + starts[index]));
    page.hide();
    assert.equal(page.data.previewing, false);
    assert.ok(host.audio.buffers.every((buffer) => buffer.stopped));
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('piano guide feeds the accompaniment at plan zero during the vocal rest introduction', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const practice = host.loadPage('subpackages/score/workbench/workbench.js', {
      query: { mode: 'practice', songId: 'demo-jasmine-flower', bpm: '126', mixMode: 'solo' },
    });
    try {
      practice.togglePiano();
      await practice.handleStart();
      host.audio.currentTime = practice.planStartClock - 0.05;
      practice.feedAudio();
      const accompaniment = practice.accompanimentNotes;
      assert.ok(accompaniment.length > 1);
      assert.equal(practice.noteIndex, 0);
      assert.ok(host.audio.buffers.some((buffer) => Math.abs(buffer.at - practice.planStartClock) < 1e-8));
    } finally {
      practice.unload();
    }
  } finally {
    host.cleanup();
  }
});

test('changing BPM from 84 to 168 during sample preparation invalidates the audition', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const page = host.loadPage('subpackages/score/workbench/workbench.js', {
      query: { mode: 'practice', songId: 'demo-jasmine-flower', bpm: '84', mixMode: 'solo' },
    });
    page.togglePiano();
    const vocals = [], accompaniment = [];
    let finishDecode;
    page.piano = {
      supported: () => true,
      prepare: () => new Promise((resolve) => { finishDecode = resolve; }),
      scheduleNote(note, _base, gain) {
        (gain === ACCOMPANIMENT_GAIN ? accompaniment : vocals).push(note);
      },
      stopAll() {},
    };
    const oldPreview = page.handlePreview();
    await new Promise(setImmediate);
    assert.equal(typeof finishDecode, 'function');
    page.handleBpmInput({ detail: { value: '168' } });
    assert.equal(page.bpm, 168);
    finishDecode();
    await oldPreview;
    assert.deepEqual(vocals, []);
    assert.deepEqual(accompaniment, []);
    assert.equal(page.data.previewing, false);

    const preview = page.handlePreview();
    await new Promise(setImmediate);
    finishDecode();
    await preview;
    feedThrough(host, page.previewFeed, 0.1 + page.plan.durationSeconds);
    assert.deepEqual(vocals, buildImportedPlan(page.model, page.role, 2).notes);
    const byStartAndPitch = (a, b) => a.startSeconds - b.startSeconds || a.pitch - b.pitch;
    assert.deepEqual(accompaniment, buildAccompanimentPlan(page.model, 2).notes.slice().sort(byStartAndPitch));
    nearly(vocals[0].startSeconds, 480 / 168);
    page.unload();
  } finally {
    host.cleanup();
  }
});

test('pausing an in-flight resume leaves the context suspended and cancels both readiness calls', async () => {
  const host = createWxHost();
  try {
    let finishResume;
    const calls = [];
    const ctx = {
      state: 'suspended',
      resume() {
        calls.push('resume');
        return new Promise((resolve) => { finishResume = () => { this.state = 'running'; resolve(); }; });
      },
      suspend() { calls.push('suspend'); this.state = 'suspended'; },
      close() {},
    };
    host.stub.createWebAudioContext = () => ctx;
    const engine = createAudioEngine();
    const ready = engine.ensureReady();
    const concurrent = engine.ensureReady();
    const paused = engine.pause();
    assert.deepEqual(calls, ['resume']);
    finishResume();
    assert.deepEqual(await Promise.all([ready, concurrent]), [false, false]);
    await paused;
    assert.equal(ctx.state, 'suspended');
    assert.deepEqual(calls, ['resume', 'suspend']);
    const afterPause = engine.ensureReady();
    finishResume();
    assert.equal(await afterPause, true);
    assert.equal(ctx.state, 'running');
    engine.close();
  } finally {
    host.cleanup();
  }
});

test('audio resumes an interrupted context and decodes at most two samples concurrently', async () => {
  const host = createWxHost();
  try {
    let active = 0;
    let peak = 0;
    let decodes = 0;
    const options = [];
    const ctx = {
      state: 'interrupted',
      resume() { this.state = 'running'; },
      suspend() { this.state = 'suspended'; },
      decodeAudioData(_, resolve) {
        peak = Math.max(peak, ++active);
        decodes += 1;
        setImmediate(() => {
          active -= 1;
          resolve({ duration: 2 });
        });
      },
      close() {},
    };
    host.stub.createWebAudioContext = () => ctx;
    host.stub.setInnerAudioOption = (value) => options.push(value);
    const engine = createAudioEngine();
    await engine.ensureReady();
    assert.equal(ctx.state, 'running');
    assert.equal(options.length, 2);
    for (const { obeyMuteSwitch, mixWithOther, success, fail } of options) {
      assert.equal(obeyMuteSwitch, false);
      assert.equal(mixWithOther, false);
      assert.equal(typeof success, 'function');
      assert.equal(typeof fail, 'function');
    }
    const first = createPianoPlayer(engine);
    await first.ensureLoaded();
    assert.equal(decodes, 23);
    assert.equal(decodes, SAMPLE_KEYS.length);
    assert.equal(peak, 2);
    engine.pause();
    await engine.ensureReady();
    const second = createPianoPlayer(engine);
    await second.ensureLoaded();
    assert.equal(second.decodedCount, 23);
    assert.equal(decodes, 23);
    engine.close();
  } finally {
    host.cleanup();
  }
});

test('app configures playback on launch and again in the foreground', () => {
  const host = createWxHost();
  try {
    const options = [];
    host.stub.setInnerAudioOption = (value) => { options.push(value); value.success(); };
    const app = host.bootApp();
    app.onLaunch();
    app.onShow();
    assert.equal(options.length, 2);
    for (const { obeyMuteSwitch, mixWithOther, fail } of options) {
      assert.equal(obeyMuteSwitch, false);
      assert.equal(mixWithOther, false);
      assert.equal(typeof fail, 'function');
    }
  } finally {
    host.cleanup();
  }
});

test('sample scheduling recreates a closed context and clamps offsets, rate and automation', () => {
  const host = createWxHost();
  try {
    const starts = [];
    const automation = [];
    const source = { playbackRate: {}, connect() {}, start: (...args) => starts.push(args) };
    const gain = {
      set value(value) { automation.push(['initial', value]); },
      setValueAtTime(value, at) { automation.push(['set', value, at]); },
      linearRampToValueAtTime(value, at) { automation.push(['ramp', value, at]); },
    };
    const context = {
      state: 'running',
      currentTime: 7,
      createBufferSource: () => source,
      createGain: () => ({ gain, connect() {} }),
    };
    const contexts = [{ state: 'closed' }, context];
    host.stub.createWebAudioContext = () => contexts.shift();
    const engine = createAudioEngine();
    engine.ensureReady();
    assert.equal(engine.context, context);
    assert.equal(engine.available, true);
    const buffer = { duration: 2 };
    const points = [
      { at: -1, value: 0.2, ramp: 'set' },
      { at: 0.25, value: 0.5, ramp: 'linear' },
      { at: 0.1, value: 0, ramp: 'set' },
    ];
    assert.equal(engine.scheduleBuffer(buffer, { at: 5, offset: 1.75, duration: 5, rate: 9, points }), source);
    assert.equal(source.playbackRate.value, 4);
    assert.deepEqual(starts, [[7, 1.75, 0.25]]);
    assert.deepEqual(automation, [['initial', 0.2], ['set', 0.2, 7], ['ramp', 0.5, 7.25], ['set', 0, 7.25]]);
    assert.equal(engine.scheduleBuffer(buffer, { at: 7, offset: 3, duration: 1 }), null);
    assert.equal(starts.length, 1);
  } finally {
    host.cleanup();
  }
});

test('a hung sample decode times out and ignores a late success callback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createWxHost();
  try {
    let complete;
    host.stub.createWebAudioContext = () => ({
      decodeAudioData(_buffer, success) { complete = success; },
    });
    const engine = createAudioEngine();
    const pending = assert.rejects(engine.decodeMp3Base64('AAAA'), /decode timed out/);
    t.mock.timers.tick(8000);
    await pending;
    complete({ duration: 2 });
  } finally {
    host.cleanup();
  }
});
