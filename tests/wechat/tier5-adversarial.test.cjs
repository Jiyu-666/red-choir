'use strict';

/**
 * Tier 5 Adversarial Coverage Hardening Suite (30 regression specs across Iterations 1, 2 & 3).
 * Executes under `npm test --prefix miniprogram` (`node --test "../tests/wechat/*.test.cjs"`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');

function freshRequire(absPath) {
  delete require.cache[require.resolve(absPath)];
  return require(absPath);
}

function latin1(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function pdfObj(num, body) {
  return latin1(`${num} 0 obj\n${body}\nendobj\n`);
}

function pdfStreamObj(num, dictBody, streamBytes) {
  return concatBytes([
    latin1(`${num} 0 obj\n${dictBody}\nstream\n`),
    streamBytes,
    latin1('\nendstream\nendobj\n'),
  ]);
}

function buildPdf(parts) {
  return concatBytes([latin1('%PDF-1.7\n'), ...parts, latin1('%%EOF\n')]);
}

const MINIMAL_JPEG = latin1('\xff\xd8\xff\xe0JFIF-valid-jpeg-bytes\xff\xd9');

function setupMockOmrWx(overrides) {
  const storage = new Map();
  const files = new Map();
  const fsMock = {
    mkdirSync() {},
    writeFileSync(p, data) {
      files.set(p, typeof data === 'string' ? data : Buffer.from(data));
    },
    readFileSync(p) {
      if (!files.has(p)) throw new Error('ENOENT: ' + p);
      return files.get(p);
    },
    unlinkSync(p) {
      files.delete(p);
    },
    ...(overrides && overrides.fs ? overrides.fs(files) : {}),
  };
  const wxStub = {
    env: { USER_DATA_PATH: '/mock/user' },
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    getFileSystemManager: () => fsMock,
    ...(overrides && overrides.wx ? overrides.wx(storage, files) : {}),
  };
  const prevWx = global.wx;
  global.wx = new Proxy(wxStub, { get: (t, p) => (p in t ? t[p] : undefined) });
  return {
    storage,
    files,
    fsMock,
    restore: () => { global.wx = prevWx; },
  };
}

// ============================================================================
// Area 1: miniprogram/utils/omrstore.js (1.1, 1.2, 1.3)
// ============================================================================

test('T5-1.1: omrstore.putOmr preserves prior spill file and storage entry if writeFileSync throws ENOSPC', () => {
  let failWrite = false;
  const mock = setupMockOmrWx({
    fs: (files) => ({
      writeFileSync(p, data) {
        if (failWrite) {
          const err = new Error('ENOSPC: no space left on device');
          err.code = 'ENOSPC';
          throw err;
        }
        files.set(p, data);
      },
    }),
  });
  try {
    const omrstore = freshRequire(path.join(MP, 'utils', 'omrstore.js'));
    const bigBoxes = {};
    for (let i = 0; i < 4000; i++) {
      bigBoxes['omr' + i] = { page: 0, box: { left: i, right: i + 10, top: 10, bottom: 20 }, step: 'C', octave: 4 };
    }
    omrstore.putOmr({
      songId: 'imp-spillfail',
      revision: 'rev1',
      noteBoxes: bigBoxes,
      confirmed: true,
      hasAmbiguity: false,
    });
    assert.equal(omrstore.getOmr('imp-spillfail', 'rev1').valid, true);

    failWrite = true;
    assert.throws(() => omrstore.putOmr({
      songId: 'imp-spillfail',
      revision: 'rev2',
      noteBoxes: bigBoxes,
      confirmed: true,
      hasAmbiguity: false,
    }), /ENOSPC/);

    const after = omrstore.getOmr('imp-spillfail', 'rev1');
    assert.equal(after.valid, true, 'Prior rev1 spill record MUST stay intact after failed overwrite');
    assert.equal(Object.keys(after.data.noteBoxes).length, 4000);
    assert.ok(mock.files.size >= 1);

    // Also verify rollback when writeFileSync succeeds but wx.setStorageSync fails
    failWrite = false;
    const origSetStorage = mock.wx ? null : null;
    const prevSet = global.wx.setStorageSync;
    let failStorage = true;
    global.wx = new Proxy({
      env: { USER_DATA_PATH: '/mock/user' },
      getStorageSync: (k) => (mock.storage.has(k) ? mock.storage.get(k) : ''),
      setStorageSync: (k, v) => {
        if (failStorage) throw new Error('STORAGE_QUOTA_EXCEEDED');
        mock.storage.set(k, v);
      },
      removeStorageSync: (k) => mock.storage.delete(k),
      getFileSystemManager: () => mock.fsMock,
    }, { get: (t, p) => (p in t ? t[p] : undefined) });
    assert.throws(() => omrstore.putOmr({
      songId: 'imp-spillfail',
      revision: 'rev3',
      noteBoxes: bigBoxes,
      confirmed: true,
      hasAmbiguity: false,
    }), /STORAGE_QUOTA_EXCEEDED/);
    failStorage = false;
    void origSetStorage;
    void prevSet;
    assert.equal(omrstore.getOmr('imp-spillfail', 'rev1').valid, true, 'rev1 spill file content must be restored if setStorageSync throws');
  } finally {
    mock.restore();
  }
});

test('T5-1.2: omrstore.putOmr measures UTF-8 byte length so CJK payloads > 256 KB spill to filesystem', () => {
  const mock = setupMockOmrWx();
  try {
    const omrstore = freshRequire(path.join(MP, 'utils', 'omrstore.js'));
    const cjkMsg = '音'.repeat(180000); // 180k UTF-16 chars < 262144, but ~540k UTF-8 bytes > 262144
    omrstore.putOmr({
      songId: 'imp-cjk-utf8',
      revision: 'rev-cjk',
      ambiguities: [{ id: 'a1', kind: 'unknown-symbol', message: cjkMsg, resolved: false }],
      hasAmbiguity: true,
      confirmed: false,
    });
    const rawMeta = mock.storage.get('omr:imp-cjk-utf8');
    assert.equal(rawMeta.fileBacked, true, 'CJK payload exceeding 256 KB UTF-8 bytes must spill to FS');
    assert.ok(mock.files.has(rawMeta.path));
    const readBack = omrstore.getOmr('imp-cjk-utf8', 'rev-cjk');
    assert.equal(readBack.valid, true);
    assert.equal(readBack.data.ambiguities[0].message.length, 180000);
  } finally {
    mock.restore();
  }
});

test('T5-1.3: omrstore.invalidateIfRevisionChanged cleans up orphaned storage metadata & index on corrupt/missing spill', () => {
  const mock = setupMockOmrWx();
  try {
    const omrstore = freshRequire(path.join(MP, 'utils', 'omrstore.js'));
    const bigBoxes = {};
    for (let i = 0; i < 4000; i++) {
      bigBoxes['omr' + i] = { page: 0, box: { left: i, right: i + 10, top: 10, bottom: 20 } };
    }
    omrstore.putOmr({
      songId: 'imp-corrupt',
      revision: 'rev1',
      noteBoxes: bigBoxes,
      confirmed: true,
      hasAmbiguity: false,
    });
    const rawMeta = mock.storage.get('omr:imp-corrupt');
    assert.equal(rawMeta.fileBacked, true);
    // Corrupt the spill file on disk
    mock.files.set(rawMeta.path, '{corrupt json');

    const cleaned = omrstore.invalidateIfRevisionChanged('imp-corrupt', 'rev2');
    assert.equal(cleaned, true);
    assert.equal(mock.storage.has('omr:imp-corrupt'), false, 'Dangling storage key must be removed');
    assert.equal((mock.storage.get('omr:index') || []).includes('imp-corrupt'), false, 'Dangling index entry must be removed');
    assert.equal(mock.files.has(rawMeta.path), false, 'Corrupt spill file must be unlinked');
  } finally {
    mock.restore();
  }
});

// ============================================================================
// Area 2: miniprogram/subpackages/omr/utils/pdfimage.js (2.1 - 2.5)
// ============================================================================

test('T5-2.1: pdfimage rejects /DecodeParms [ N 0 R ] with Predictor >= 2 instead of corrupting pixels', () => {
  const pdfimage = freshRequire(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  // 2x2 grayscale PNG-Up predictor bytes: [2, 10, 20, 2]
  const raw = new Uint8Array(zlib.deflateSync(Buffer.from([2, 10, 20, 2])));
  const pdf = buildPdf([
    pdfObj(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    pdfObj(2, '<< /Type /Pages /Count 1 /Kids [3 0 R] >>'),
    pdfObj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /XObject << /Im1 4 0 R >> >> >>'),
    pdfStreamObj(
      4,
      `<< /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter [/FlateDecode] /DecodeParms [5 0 R] /Length ${raw.length} >>`,
      raw,
    ),
    pdfObj(5, '<< /Predictor 12 /Colors 1 /BitsPerComponent 8 /Columns 2 >>'),
  ]);
  assert.throws(() => pdfimage.inspectPdfPages(pdf), (err) => {
    assert.equal(err.code, 'PDF_NO_IMAGE');
    assert.match(err.message, /Predictor/);
    return true;
  });
});

test('T5-2.2: pdfimage merges inherited parent /Pages /Resources /XObject when child /Page defines /Font', () => {
  const pdfimage = freshRequire(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const pdf = buildPdf([
    pdfObj(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    pdfObj(2, '<< /Type /Pages /Count 1 /Kids [3 0 R] /Resources << /XObject << /Im1 4 0 R >> >> >>'),
    pdfObj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> >>'),
    pdfStreamObj(
      4,
      `<< /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${MINIMAL_JPEG.length} >>`,
      MINIMAL_JPEG,
    ),
    pdfObj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
  ]);
  const info = pdfimage.inspectPdfPages(pdf);
  assert.equal(info.pageCount, 1);
  assert.equal(info.pages[0].objNum, 4);
  const extracted = pdfimage.extractPageImage(pdf, 0);
  assert.equal(extracted.kind, 'jpeg');
  assert.deepEqual([...extracted.bytes], [...MINIMAL_JPEG]);
});

test('T5-2.3: pdfimage indexObjectsPass ignores stream/endobj keywords inside PDF literal & hex strings', () => {
  const pdfimage = freshRequire(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const pdf = buildPdf([
    pdfObj(1, '<< /Producer (Ghostscript stream writer \\) still literal) % comment stream\n /Title (foo endobj (nested stream) bar) /Hex <73747265616d> >>'),
    pdfObj(2, '<< /Type /Catalog /Pages 3 0 R >>'),
    pdfObj(3, '<< /Type /Pages /Count 1 /Kids [4 0 R] >>'),
    pdfObj(4, '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> >>'),
    pdfStreamObj(
      5,
      `<< /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${MINIMAL_JPEG.length} >>`,
      MINIMAL_JPEG,
    ),
  ]);
  const info = pdfimage.inspectPdfPages(pdf);
  assert.equal(info.pageCount, 1);
  assert.equal(info.pages[0].objNum, 5);
  const extracted = pdfimage.extractPageImage(pdf, 0);
  assert.equal(extracted.kind, 'jpeg');
  assert.deepEqual([...extracted.bytes], [...MINIMAL_JPEG]);
});

test('T5-2.4: pdfimage rejects negative or zero /Width and /Height cleanly without RangeError', () => {
  const pdfimage = freshRequire(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const raw = new Uint8Array(zlib.deflateSync(Buffer.from([0, 0])));
  const pdfNeg = buildPdf([
    pdfStreamObj(
      2,
      `<< /Subtype /Image /Width -10 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${raw.length} >>`,
      raw,
    ),
  ]);
  assert.throws(() => pdfimage.inspectPdfPages(pdfNeg), (err) => {
    assert.equal(err.code, 'PDF_NO_IMAGE');
    assert.match(err.message, /图片缺少尺寸/);
    return true;
  });
  assert.throws(() => pdfimage.extractPageImage(pdfNeg, 0), (err) => err.code === 'PDF_NO_IMAGE');
});

test('T5-2.5: pdfimage unpacks PDF 1.5 /Type /ObjStm containing /Page leaves and extracts their images', () => {
  const pdfimage = freshRequire(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const pageBody = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 4 0 R >> >> >>';
  const header = '3 0 ';
  const stmRaw = new Uint8Array(zlib.deflateSync(Buffer.from(header + pageBody, 'latin1')));
  const pdf = concatBytes([
    latin1('%PDF-1.5\n'),
    pdfObj(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    pdfObj(2, '<< /Type /Pages /Count 1 /Kids [3 0 R] >>'),
    pdfStreamObj(
      4,
      `<< /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${MINIMAL_JPEG.length} >>`,
      MINIMAL_JPEG,
    ),
    pdfStreamObj(
      5,
      `<< /Type /ObjStm /N 1 /First ${header.length} /Filter /FlateDecode /Length ${stmRaw.length} >>`,
      stmRaw,
    ),
    latin1('%%EOF\n'),
  ]);
  const info = pdfimage.inspectPdfPages(pdf);
  assert.equal(info.pageCount, 1);
  assert.equal(info.pages[0].objNum, 4);
  assert.equal(info.pages[0].pageObjNum, 3);
  const extracted = pdfimage.extractPageImage(pdf, 0);
  assert.equal(extracted.kind, 'jpeg');
  assert.deepEqual([...extracted.bytes], [...MINIMAL_JPEG]);
});

// ============================================================================
// Area 3: src/omr/wechat_bridge.ts (3.1 - 3.4)
// ============================================================================

function makeCleanMeasureResult(xml) {
  return {
    xml,
    score: null,
    stats: { notes: 4, harmonies: 0, lyricLines: 0, lyricStats: { rows: 0, hit: 0, parity: 0 }, bars: 1, full: 1, unknown: 0, staves: 1, pages: 1, halftone: null, kind: 'gray', jianpuFix: { pairs: 0, pitch: 0, duration: 0, removed: 0, inserted: 0 } },
    pages: [{
      source: 0,
      pn: 1,
      result: {
        page: { index: 0, width: 100, height: 100, staves: [] },
        bars: [{ index: 0, staff: { index: 0 }, full: true, split: false, sum: 4, expect: 4 }],
      },
    }],
    noteBoxes: new Map([
      ['omr1', { page: 0, box: { left: 10, right: 20, top: 10, bottom: 20 }, step: 'C', octave: 4, alter: 0, rest: false }],
    ]),
    markBoxes: new Map(),
    assignment: () => [[0]],
    rebuild: () => ({ xml, score: null }),
  };
}

const CLEAN_4_4_XML = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list><score-part id="P1"><part-name>S</part-name></score-part></part-list>
<part id="P1"><measure number="1">
  <attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
  <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>90</per-minute></metronome></direction-type><sound tempo="90"/></direction>
  <note id="omr1"><pitch><step>C</step><octave>4</octave></pitch><duration>24</duration><voice>1</voice><type>quarter</type></note>
  <note id="omr2"><pitch><step>D</step><octave>4</octave></pitch><duration>24</duration><voice>1</voice><type>quarter</type></note>
  <note id="omr3"><pitch><step>E</step><octave>4</octave></pitch><duration>24</duration><voice>1</voice><type>quarter</type></note>
  <note id="omr4"><pitch><step>F</step><octave>4</octave></pitch><duration>24</duration><voice>1</voice><type>quarter</type></note>
</measure></part></score-partwise>`;

test('T5-3.1: editing a previously-full measure to an invalid duration triggers bar-duration ambiguity and blocks exportMusicXml', () => {
  const { createOmrReviewSession } = freshRequire(path.join(MP, 'subpackages', 'omr', 'rasteromr.js'));
  const session = createOmrReviewSession(makeCleanMeasureResult(CLEAN_4_4_XML), { title: 'Clean Bar' });
  assert.equal(session.getState().hasAmbiguity, false);

  session.deleteNote({ partId: 'P1', measureIndex: 0, entryIndex: 3 });
  const detail = session.getMeasureDetail('P1', 0);
  assert.equal(detail.durationOk, false);
  const state = session.getState();
  assert.equal(state.hasAmbiguity, true);
  assert.ok(state.ambiguities.some((a) => a.kind === 'bar-duration' && a.partId === 'P1' && a.measure === 0 && !a.resolved));
  assert.throws(() => session.exportMusicXml(), /AMBIGUITY_UNRESOLVED/);
});

test('T5-3.2: addNoteOrRest in voice 2 sets voice-local onset and preserves voice 1 subsequent note onsets across XML round-trip', () => {
  const { createOmrReviewSession } = freshRequire(path.join(MP, 'subpackages', 'omr', 'rasteromr.js'));
  const { loadScoreDoc } = freshRequire(path.join(MP, 'vendor', 'score.js'));
  const session = createOmrReviewSession(makeCleanMeasureResult(CLEAN_4_4_XML), { title: 'Voice2 Onset' });

  const state = session.addNoteOrRest({
    partId: 'P1',
    measureIndex: 0,
    voice: 2,
    afterEntryIndex: 0,
    step: 'G',
    octave: 3,
    type: 'half',
  });
  const doc = loadScoreDoc(state.xml);
  const els = doc.songs[0].parts[0].measures[0].elements;
  const ends = new Map();
  const byLabel = [];
  for (const el of els) {
    const k = `${el.staff}:${el.voice}`;
    const start = el.onset !== undefined ? el.onset : (ends.get(k) || 0);
    ends.set(k, start + el.duration.divisions);
    byLabel.push({ step: el.notes[0].pitch.step, voice: el.voice, onset: start });
  }
  const g3 = byLabel.find((x) => x.step === 'G' && x.voice === 2);
  const d4 = byLabel.find((x) => x.step === 'D' && x.voice === 1);
  assert.equal(g3.onset, 0, 'New voice 2 note must start at voice-2 cursor onset 0');
  assert.equal(d4.onset, 24, 'Subsequent voice 1 note D4 must remain at onset 24');
});

test('T5-3.3: splitChordVoice assigns stable omrId so rebuildSlots index shifts mutate the split chord and never corrupt omr1', () => {
  const { createOmrReviewSession } = freshRequire(path.join(MP, 'subpackages', 'omr', 'rasteromr.js'));
  const makeXml = (prependRest) => `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list><score-part id="P1"><part-name>S</part-name></score-part></part-list>
<part id="P1"><measure number="1">
  <attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
  <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>90</per-minute></metronome></direction-type><sound tempo="90"/></direction>
  ${prependRest ? '<note id="omr0"><rest/><duration>24</duration><voice>1</voice><type>quarter</type></note>' : ''}
  <note id="omr1"><pitch><step>C</step><octave>4</octave></pitch><duration>24</duration><voice>1</voice><type>quarter</type></note>
  <note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>24</duration><voice>1</voice><type>quarter</type></note>
</measure></part></score-partwise>`;

  const fakeResult = {
    xml: makeXml(false),
    score: null,
    stats: { notes: 2, harmonies: 0, lyricLines: 0, lyricStats: { rows: 0, hit: 0, parity: 0 }, bars: 1, full: 1, unknown: 0, staves: 1, pages: 1, halftone: null, kind: 'gray', jianpuFix: { pairs: 0, pitch: 0, duration: 0, removed: 0, inserted: 0 } },
    pages: [{ source: 0, pn: 1, result: { page: { index: 0, width: 100, height: 100, staves: [] }, bars: [] } }],
    noteBoxes: new Map(),
    markBoxes: new Map(),
    assignment: () => [[0]],
    rebuild: (slots) => {
      if (slots[0][0] === -1) {
        return {
          xml: `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>S</part-name></score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>90</per-minute></metronome></direction-type><sound tempo="90"/></direction><note id="omr9"><pitch><step>G</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part></score-partwise>`,
          score: null,
        };
      }
      return { xml: slots[0][0] === 99 ? makeXml(true) : makeXml(false), score: null };
    },
  };

  const session = createOmrReviewSession(fakeResult, { title: 'Stable Split ID' });
  session.splitChordVoice({ partId: 'P1', measureIndex: 0, entryIndex: 0 }, { keepNoteIndex: 0, secondaryVoice: 2 });
  // Update split voice-2 chord (currently at entryIndex 1) from E4 to F4
  session.updateNote({ partId: 'P1', measureIndex: 0, entryIndex: 1 }, { step: 'F' });

  // Rebuild with prepended omr0 rest, shifting omr1 -> 1 and split chord -> 2
  session.rebuildSlots([[99]]);
  const detail = session.getMeasureDetail('P1', 0);
  const omr1Entry = detail.entries.find((e) => e.omrId === 'omr1');
  assert.ok(omr1Entry);
  assert.equal(omr1Entry.notes[0].label, 'C4', 'Original omr1 pitch C4 must NOT be overwritten');
  const splitEntry = detail.entries.find((e) => e.voice === 2);
  assert.ok(splitEntry && splitEntry.omrId, 'Split chord must have a stable omrId');
  assert.equal(splitEntry.notes[0].label, 'F4', 'Update must follow the split chord to its shifted index');

  // When omr1 vanishes completely, both splitChordVoice and updateNote must emit edit-dropped without mutating omr9
  const afterDrop = session.rebuildSlots([[-1]]);
  const dropped = afterDrop.ambiguities.filter((a) => a.kind === 'edit-dropped');
  assert.ok(dropped.length >= 2, 'Dropped split and update must emit edit-dropped ambiguities');
  const omr9Detail = session.getMeasureDetail('P1', 0);
  assert.equal(omr9Detail.entries[0].notes[0].label, 'G4', 'Unrelated omr9 note must remain untouched');
});

test('T5-3.4: updateMeasureMeta rejects zero, negative, and non-power-of-two time signature values', () => {
  const { createOmrReviewSession } = freshRequire(path.join(MP, 'subpackages', 'omr', 'rasteromr.js'));
  const session = createOmrReviewSession(makeCleanMeasureResult(CLEAN_4_4_XML), { title: 'Meta Validation' });
  assert.throws(() => session.updateMeasureMeta({ partId: 'P1', measureIndex: 0, beats: 0, beatType: 0 }), /beats|beatType|拍号/);
  assert.throws(() => session.updateMeasureMeta({ partId: 'P1', measureIndex: 0, beats: -3, beatType: 4 }), /beats|拍号/);
  assert.throws(() => session.updateMeasureMeta({ partId: 'P1', measureIndex: 0, beats: 4, beatType: 3 }), /beatType|拍号/);
  assert.throws(() => session.updateMeasureMeta({ partId: 'P1', measureIndex: 0, beats: 4 }), /beatType|拍号/);
});

// ============================================================================
// Area 4: parts.ts, scorepdf.js, scoreview.js, scoredata.js (4.1 - 4.4)
// ============================================================================

test('T5-4.1: withVisibleParts does not ignore hiddenParts when all parts are hidden; layoutChoirPages throws', () => {
  const layoutCore = freshRequire(path.join(MP, 'subpackages', 'score', 'layout.js'));
  const xml1Part = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1">
    <part-list><score-part id="P1"><part-name>S</part-name></score-part></part-list>
    <part id="P1"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note>
    </measure></part></score-partwise>`;
  const doc = layoutCore.loadScoreDoc(xml1Part);
  const filtered = layoutCore.withVisibleParts(doc, new Set([0]));
  assert.equal(filtered.songs[0].parts.length, 0);
  assert.throws(() => layoutCore.layoutChoirPages({ doc, view: 'staff', widthPt: 320, hiddenParts: [0] }), /没有可排版的声部/);
});

test('T5-4.2: exportScorePdf rejects 0-measure ScoreDoc with SCORE_PDF_EMPTY instead of emitting blank pageCount 0 PDF', async () => {
  const { exportScorePdf } = freshRequire(path.join(MP, 'subpackages', 'score', 'utils', 'scorepdf.js'));
  const emptyDoc = {
    sourceFormat: 'musicxml',
    songs: [{
      work: { title: 'Empty', subtitles: [] },
      parts: [{ id: 'P1', name: 'S', measures: [] }],
      marks: [],
    }],
    diagnostics: [],
  };
  await assert.rejects(
    () => exportScorePdf(emptyDoc, { view: 'staff' }),
    (err) => err && err.code === 'SCORE_PDF_EMPTY',
  );
});

test('T5-4.3: scoreview handleExportPdf re-entrancy guard returns null when exporting is already in progress', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    let pdfCalls = 0;
    let releasePdf;
    const scorepdfPath = require.resolve(path.join(MP, 'subpackages', 'score', 'utils', 'scorepdf.js'));
    const origScorepdf = freshRequire(scorepdfPath);
    require.cache[scorepdfPath].exports = {
      ...origScorepdf,
      exportScorePdf: () => {
        pdfCalls += 1;
        return new Promise((resolve) => {
          releasePdf = () => resolve({ bytes: new Uint8Array([37, 80, 68, 70]), pageCount: 1, view: 'mixed', title: 'Test', filePath: '/mock/test.pdf', overlaps: [] });
        });
      },
    };
    const sv = host.loadPage('subpackages/score/workbench/workbench.js');
    sv.onLoad({ songId: 'demo-satb-warmup' });

    const p1 = sv.handleExportPdf();
    assert.equal(sv.data.exporting, true);
    const p2 = await sv.handleExportPdf();
    assert.equal(p2, null, 'Concurrent second call must return null');
    assert.equal(pdfCalls, 1, 'exportScorePdf must only be invoked once');

    releasePdf();
    const res1 = await p1;
    assert.equal(res1.pageCount, 1);
    assert.equal(sv.data.exporting, false);
  } finally {
    delete require.cache[require.resolve(path.join(MP, 'subpackages', 'score', 'utils', 'scorepdf.js'))];
    host.cleanup();
  }
});

test('T5-4.4: buildScoreData rejects out-of-range or non-finite speed with SCORE_INVALID_SPEED', () => {
  const { buildScoreData } = freshRequire(path.join(MP, 'subpackages', 'score', 'utils', 'scoredata.js'));
  for (const badSpeed of [10, -1, 0, NaN, Infinity, 0.1]) {
    assert.throws(
      () => buildScoreData('demo-satb-warmup', { speed: badSpeed }),
      (err) => err && err.code === 'SCORE_INVALID_SPEED',
      `Speed ${badSpeed} must throw SCORE_INVALID_SPEED`,
    );
  }
  const ok = buildScoreData('demo-satb-warmup', { speed: 1.5 });
  assert.equal(ok.speed, 1.5);
});

// ============================================================================
// Area 5: piano-schedule.js, practice.js, metronome.js, comparison.js (5.1 - 5.5)
// ============================================================================

test('T5-5.1: piano-schedule gainPoints computes accurate release ramp for note.startSeconds > 0 and chunk age > 0', () => {
  const { noteWindow, gainPoints } = freshRequire(path.join(MP, 'utils', 'piano-schedule.js'));
  // Case A: note starts at 5.0s, clipped mid-release at 6.09s (halfway through 180ms RELEASE)
  const winA = noteWindow({ pitch: 60, startSeconds: 5.0, endSeconds: 6.0 }, 0, 6.09, 10);
  const ptsA = gainPoints(winA);
  const endA = ptsA[ptsA.length - 1];
  assert.equal(endA.ramp, 'linear');
  assert.ok(Math.abs(endA.at - winA.playDuration) < 1e-9);
  assert.ok(Math.abs(endA.value - 0.5 * winA.gain) < 1e-9, `Expected 0.5*gain, got ${endA.value}`);

  // Case B: chunk continuation (age = 2.0 > 0), clipped mid-release at 22.09s
  const winB = noteWindow({ pitch: 60, startSeconds: 18.0, endSeconds: 22.0 }, 20.0, 22.09, 10);
  const ptsB = gainPoints(winB);
  const endB = ptsB[ptsB.length - 1];
  assert.equal(endB.ramp, 'linear');
  assert.ok(Math.abs(endB.at - winB.playDuration) < 1e-9);
  assert.ok(Math.abs(endB.value - 0.5 * winB.gain) < 1e-9, `Expected 0.5*gain, got ${endB.value}`);
});

test('T5-5.2: practice onUnload/onHide during async permission or piano.prepare aborts start without leaking recorder/timers', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    let resolveAuth;
    let recorderStarted = false;
    host.stub.authorize = (opts) => {
      resolveAuth = () => { if (opts && opts.success) opts.success({}); };
    };
    host.stub.getRecorderManager = () => ({
      onFrameRecorded() {},
      onError() {},
      onInterruptionBegin() {},
      onStop() {},
      start() { recorderStarted = true; },
      stop() {},
    });

    // Subcase A: onUnload during ensureRecordPermission
    const pr1 = host.loadPage('subpackages/score/workbench/workbench.js');
    pr1.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    const startP1 = pr1.handleStart();
    pr1.onUnload();
    resolveAuth();
    await startP1;
    assert.equal(recorderStarted, false, 'Recorder must not start after onUnload');
    assert.equal(pr1.timer, null);
    assert.equal(pr1.feedTimer, null);

    // Subcase B: onHide during piano.prepare (demo mode)
    const pr2 = host.loadPage('subpackages/score/workbench/workbench.js');
    pr2.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    pr2.setData({ demoMode: true, pianoOn: true });
    let resolvePiano;
    pr2.piano = {
      supported: () => true,
      decodedCount: 1,
      prepare: () => new Promise((resolve) => { resolvePiano = resolve; }),
      stopAll() {},
      scheduleCue() {},
      scheduleNote() {},
    };
    const startP2 = pr2.handleStart();
    pr2.onHide();
    resolvePiano();
    await startP2;
    assert.equal(pr2.timer, null, 'Interval timer must not start after onHide');
    assert.equal(pr2.feedTimer, null, 'Feed timer must not start after onHide');
    assert.equal(pr2.data.phase, 'ready');
    assert.equal(pr2.data.settingsLocked, false);
  } finally {
    host.cleanup();
  }
});

test('T5-5.3: rest-only voice part loads safely on practice without crashing and preserves 3-suite scoreRows contract', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { songFromMusicXml, confirmMapping } = freshRequire(path.join(MP, 'utils', 'songmodel.js'));
    const { putSong } = freshRequire(path.join(MP, 'utils', 'songstore.js'));
    const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1">
      <part-list>
        <score-part id="S"><part-name>S</part-name></score-part>
        <score-part id="A"><part-name>A</part-name></score-part>
        <score-part id="T"><part-name>T</part-name></score-part>
        <score-part id="B"><part-name>B</part-name></score-part>
      </part-list>
      <part id="S"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note></measure><measure number="2"><note><pitch><step>D</step><octave>5</octave></pitch><duration>4</duration></note></measure></part>
      <part id="A"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration></note></measure><measure number="2"><note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>
      <part id="T"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration></note></measure><measure number="2"><note><pitch><step>F</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>
      <part id="B"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><rest measure="yes"/><duration>4</duration></note></measure><measure number="2"><note><rest measure="yes"/><duration>4</duration></note></measure></part>
    </score-partwise>`;
    const m0 = songFromMusicXml(xml, { source: 'musicxml' });
    const bindings = ['S', 'A', 'T', 'B'].map((r) => ({ ...m0.lanes.find((l) => l.partId === r), role: r, name: r, confirmed: true }));
    const model = confirmMapping(m0, bindings);
    putSong(model);

    const pr = host.loadPage('subpackages/score/workbench/workbench.js');
    pr.onLoad({ mode: 'practice', songId: model.id, role: 'B' });
    assert.equal(pr.plan.measures.length, 2);
    assert.equal(pr.plan.notes.length, 0);
    assert.deepEqual(pr.data.scoreRows, [], 'Matches 3-suite contract T2-F09-01 / practice-page:743 / flow-integration:249');
    assert.equal(pr.data.inRest, true);
    assert.ok(pr.data.notice.length > 0);
    pr.setData({ demoMode: true });
    await pr.handleStart();
    assert.equal(pr.data.phase, 'leadin');
    pr.handleStop();
  } finally {
    host.cleanup();
  }
});

test('T5-5.4: metronome effectiveBpmRange and clampPracticeBpm match achievable plan tempo for extreme bpmDefault (10 and 900)', () => {
  const { effectiveBpmRange, clampPracticeBpm, speedForBpm } = freshRequire(path.join(MP, 'subpackages', 'practice', 'utils', 'metronome.js'));
  const { songFromMusicXml, confirmMapping } = freshRequire(path.join(MP, 'utils', 'songmodel.js'));
  const { buildImportedPlan } = freshRequire(path.join(MP, 'utils', 'songplan.js'));

  for (const [bpmDef, expectedAchievable] of [[10, 30], [900, 225]]) {
    assert.deepEqual(effectiveBpmRange(bpmDef), { min: expectedAchievable, max: expectedAchievable });
    const uiBpm = clampPracticeBpm(bpmDef, bpmDef);
    assert.equal(uiBpm, expectedAchievable);

    const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1">
      <part-list>${['S', 'A', 'T', 'B'].map((r) => `<score-part id="${r}"><part-name>${r}</part-name></score-part>`).join('')}</part-list>
      ${['S', 'A', 'T', 'B'].map((r) => `<part id="${r}"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>${r === 'S' ? `<sound tempo="${bpmDef}"/>` : ''}<note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>`).join('')}
    </score-partwise>`;
    const m0 = songFromMusicXml(xml, {});
    const model = confirmMapping(m0, ['S', 'A', 'T', 'B'].map((r) => ({ ...m0.lanes.find((l) => l.partId === r), role: r, name: r, confirmed: true })));
    const plan = buildImportedPlan(model, 'S', speedForBpm(bpmDef, uiBpm));
    assert.equal(uiBpm, Math.round(plan.tempos[0].bpm), `UI BPM must match effective plan BPM for bpmDefault=${bpmDef}`);
  }
});

test('T5-5.5: PracticeComparison.result() defaults BPM to 90 when plan.tempos is empty instead of throwing TypeError', () => {
  const { PracticeComparison } = freshRequire(path.join(MP, 'subpackages', 'practice', 'utils', 'comparison.js'));
  const plan = {
    role: 'S',
    speed: 1,
    octave: 0,
    durationSeconds: 2,
    tempos: [],
    notes: [{ key: 'n1', pitch: 60, startBeat: 0, endBeat: 1, startSeconds: 0, endSeconds: 1, measure: 1 }],
    rests: [],
    measures: [{ measure: 1, startSeconds: 0, endSeconds: 2 }],
  };
  const comp = new PracticeComparison(plan, 'id1', 1, 16000, { seconds: 0, calibrated: false });
  const res = comp.result();
  assert.equal(res.notes.length, 1);
  assert.ok(Math.abs(res.notes[0].onsetToleranceSeconds - (0.2 * 60 / 90)) < 1e-9);
});

// ============================================================================
// Area 6: miniprogram/subpackages/omr/omr/omr.js & mapping/mapping.js (6.1 - 6.2)
// ============================================================================

test('T5-6.1: omr.js handleCancelStaff prevents late-resolving recognition from reviving staffSession or staffReady', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const omrstore = freshRequire(path.join(MP, 'utils', 'omrstore.js'));
    const omrStaffPath = require.resolve(path.join(MP, 'subpackages', 'omr', 'utils', 'omr-staff.js'));
    const origOmrStaff = freshRequire(omrStaffPath);

    let resolveScan;
    require.cache[omrStaffPath].exports = {
      ...origOmrStaff,
      recognizeScannedPdf: () => new Promise((resolve) => {
        resolveScan = () => resolve({
          pages: [{ pageIndex: 0, pageNumber: 1, width: 100, height: 100, pageWidth: 595, pageHeight: 842 }],
          skipped: [],
          result: { stats: {}, pages: [], noteBoxes: new Map(), markBoxes: new Map() },
          session: { getState: () => ({ parts: [], systems: [], pages: [], ambiguities: [], hasAmbiguity: false, tempos: [], noteBoxes: {}, markBoxes: {} }), getMeasureDetail: () => null },
        });
      }),
    };

    const pdfPath = `${host.stub.env.USER_DATA_PATH}/cancel-race.pdf`;
    host.stub.getFileSystemManager().writeFileSync(pdfPath, Buffer.from('%PDF-1.7\n%%EOF\n'), 'binary');
    const pending = omrstore.setPendingPdf({ filePath: pdfPath, title: 'Race', pageCount: 1 });

    const omrPage = host.loadPage('subpackages/omr/omr/omr.js');
    omrPage.onLoad({ mode: 'staff', pdfKey: pending.key });
    const scanP = omrPage.recognizeStaffPdf(pending.key);
    assert.equal(omrPage.data.busy, true);

    omrPage.handleCancelStaff();
    assert.equal(omrPage.data.busy, true, 'busy must stay true until in-flight scan unwinds');
    const cancelStage = omrPage.data.stage;

    resolveScan();
    const res = await scanP;
    assert.equal(res, null);
    assert.equal(omrPage.data.staffReady, false, 'Cancelled scan must NOT mark staffReady=true');
    assert.equal(omrPage.staffSession, undefined, 'Cancelled scan must NOT install staffSession');
    assert.equal(omrPage.data.busy, false);
    assert.equal(omrPage.data.stage, cancelStage);
  } finally {
    delete require.cache[require.resolve(path.join(MP, 'subpackages', 'omr', 'utils', 'omr-staff.js'))];
    host.cleanup();
  }
});

test('T5-6.2: mapping.js handleSplitDivisiVoice removes orphaned old songstore entry and guards against concurrent re-entrancy', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { songFromMusicXml } = freshRequire(path.join(MP, 'utils', 'songmodel.js'));
    const { putSong, listSongs } = freshRequire(path.join(MP, 'utils', 'songstore.js'));
    const omrstore = freshRequire(path.join(MP, 'utils', 'omrstore.js'));

    const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
      <part-list>
        <score-part id="P1"><part-name>S</part-name></score-part>
        <score-part id="P2"><part-name>A</part-name></score-part>
        <score-part id="P3"><part-name>T</part-name></score-part>
        <score-part id="P4"><part-name>B</part-name></score-part>
      </part-list>
      <part id="P1"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
        <note id="omr1"><pitch><step>G</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>
        <note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>
      </measure></part>
      <part id="P2"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr2"><pitch><step>C</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
      <part id="P3"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr3"><pitch><step>G</step><octave>3</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
      <part id="P4"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr4"><pitch><step>C</step><octave>3</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
    </score-partwise>`;

    const oldModel = songFromMusicXml(xml, { source: 'omr', fallbackTitle: 'Divisi OMR' });
    putSong(oldModel);
    omrstore.putOmr({
      songId: oldModel.id,
      revision: oldModel.revision,
      mode: 'raster',
      confirmed: true,
      hasAmbiguity: false,
    });

    const mp = host.loadPage('subpackages/omr/mapping/mapping.js');
    mp.onLoad({ id: oldModel.id });
    assert.equal(listSongs().length, 1);

    const p1 = mp.handleSplitDivisiVoice({
      currentTarget: { dataset: { partId: 'P1', measure: 0, entry: 0, keepNoteIndex: 0 } },
    });
    // Concurrent invocation while _splitting is active must be ignored
    const p2 = mp.handleSplitDivisiVoice({
      currentTarget: { dataset: { partId: 'P1', measure: 0, entry: 0, keepNoteIndex: 0 } },
    });
    await Promise.all([p1, p2]);

    const songs = listSongs();
    assert.equal(songs.length, 1, 'Old orphaned songstore entry must be removed when ID changes');
    assert.notEqual(songs[0].id, oldModel.id);
    assert.equal(omrstore.getOmr(oldModel.id, oldModel.revision).status, 'missing');
    assert.equal(omrstore.getOmr(songs[0].id, songs[0].revision).valid, true);
  } finally {
    host.cleanup();
  }
});

// ============================================================================
// Iteration 2 Regressions: Gaps 2-1 through 2-5 (T5-2.1 - T5-2.5)
// ============================================================================

test('T5-2.1: mapping.js handleSplitDivisiVoice preserves unsplit this.doc & blocks confirmation when reserializeScoreDoc or putSong fails', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { songFromMusicXml } = freshRequire(path.join(MP, 'utils', 'songmodel.js'));
    const songstorePath = require.resolve(path.join(MP, 'utils', 'songstore.js'));
    const { putSong, getSong, listSongs } = freshRequire(songstorePath);
    const omrstore = freshRequire(path.join(MP, 'utils', 'omrstore.js'));
    const omrStaffPath = require.resolve(path.join(MP, 'subpackages', 'omr', 'utils', 'omr-staff.js'));
    const origOmrStaff = freshRequire(omrStaffPath);

    const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
      <part-list>
        <score-part id="P1"><part-name>S</part-name></score-part>
        <score-part id="P2"><part-name>A</part-name></score-part>
        <score-part id="P3"><part-name>T</part-name></score-part>
        <score-part id="P4"><part-name>B</part-name></score-part>
      </part-list>
      <part id="P1"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
        <note id="omr1"><pitch><step>G</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>
        <note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>
      </measure></part>
      <part id="P2"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr2"><pitch><step>C</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
      <part id="P3"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr3"><pitch><step>G</step><octave>3</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
      <part id="P4"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr4"><pitch><step>C</step><octave>3</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
    </score-partwise>`;

    const oldModel = songFromMusicXml(xml, { source: 'omr', fallbackTitle: 'Divisi Failure Rollback' });
    putSong(oldModel);
    omrstore.putOmr({
      songId: oldModel.id,
      revision: oldModel.revision,
      mode: 'raster',
      confirmed: true,
      hasAmbiguity: false,
    });

    // Subcase A: reserializeScoreDoc rejects
    require.cache[omrStaffPath].exports = {
      ...origOmrStaff,
      reserializeScoreDoc: async () => { throw new Error('MOCK_RESERIALIZE_FAIL'); },
    };

    const mp = host.loadPage('subpackages/omr/mapping/mapping.js');
    mp.onLoad({ id: oldModel.id });
    assert.equal(mp.data.canConfirm, false);

    await assert.rejects(
      () => mp.handleSplitDivisiVoice({
        currentTarget: { dataset: { partId: 'P1', measure: 0, entry: 0, keepNoteIndex: 0 } },
      }),
      /MOCK_RESERIALIZE_FAIL/,
    );

    const p1ElementsA = mp.doc.songs[0].parts[0].measures[0].elements;
    assert.equal(p1ElementsA.length, 1, 'this.doc must remain unsplit on reserialize failure');
    assert.equal(p1ElementsA[0].notes.length, 2, 'divisi chord notes must remain unsplit');
    assert.equal(mp.model.id, oldModel.id);

    mp.refreshState();
    assert.equal(mp.data.canConfirm, false, 'canConfirm must stay false after failed split');
    mp.handleConfirm();
    assert.equal(host.nav.length, 0, 'handleConfirm must NOT navigate after failed split');
    assert.equal(getSong(oldModel.id).mapping, null, 'songstore mapping must remain unconfirmed');

    // Subcase B: reserializeScoreDoc succeeds, but omrstore.putOmr throws during persistence
    delete require.cache[omrStaffPath];
    const origPutOmr = omrstore.putOmr;
    omrstore.putOmr = () => { throw new Error('MOCK_OMR_PERSIST_FAIL'); };
    try {
      const mp2 = host.loadPage('subpackages/omr/mapping/mapping.js');
      mp2.onLoad({ id: oldModel.id });
      await assert.rejects(
        () => mp2.handleSplitDivisiVoice({
          currentTarget: { dataset: { partId: 'P1', measure: 0, entry: 0, keepNoteIndex: 0 } },
        }),
        /MOCK_OMR_PERSIST_FAIL/,
      );
      const p1ElementsB = mp2.doc.songs[0].parts[0].measures[0].elements;
      assert.equal(p1ElementsB.length, 1, 'this.doc must stay unsplit when persistence fails');
      assert.equal(p1ElementsB[0].notes.length, 2);
      assert.equal(mp2.model.id, oldModel.id);
      assert.equal(listSongs().length, 1, 'Rolled-back new song record must not leak into songstore');
      assert.equal(listSongs()[0].id, oldModel.id);
      assert.equal(omrstore.getOmr(oldModel.id, oldModel.revision).valid, true);
      mp2.refreshState();
      assert.equal(mp2.data.canConfirm, false);
    } finally {
      omrstore.putOmr = origPutOmr;
    }
  } finally {
    delete require.cache[require.resolve(path.join(MP, 'subpackages', 'omr', 'utils', 'omr-staff.js'))];
    host.cleanup();
  }
});

test('T5-2.2: practice.js handleStart supersedes in-flight preview preparation without starting a feed', async () => {
  const host = createWxHost();
  let pr = null;
  try {
    host.bootApp();
    pr = host.loadPage('subpackages/score/workbench/workbench.js');
    pr.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    pr.setData({ demoMode: true, pianoOn: false });

    let resolvePreviewPrepare;
    let scheduleNoteCalls = 0;
    let stopAllCalls = 0;
    pr.piano = {
      supported: () => true,
      decodedCount: 1,
      prepare: () => new Promise((resolve) => { resolvePreviewPrepare = resolve; }),
      scheduleCue: () => {},
      scheduleNote: () => { scheduleNoteCalls += 1; },
      stopAll: () => { stopAllCalls += 1; },
    };

    const previewP = pr.handlePreview();
    assert.equal(pr.data.previewing, true);
    assert.equal(typeof resolvePreviewPrepare, 'function');

    // User immediately taps Start before preview's piano.prepare() resolves
    await pr.handleStart();
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(pr.data.settingsLocked, true);
    assert.equal(pr.data.previewing, false);
    assert.equal(pr.previewTimer, null);

    // Late resolution of stale preview prepare must NOT schedule preview or overwrite phaseText
    const stopCallsBeforeSettle = stopAllCalls;
    resolvePreviewPrepare();
    await previewP;

    assert.equal(scheduleNoteCalls, 0, 'Superseded preview must NOT schedule a note');
    assert.equal(pr.previewFeed, null);
    assert.equal(pr.data.previewing, false);
    assert.equal(pr.previewTimer, null);
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(pr.data.phaseText, '', 'Superseded preview must NOT overwrite phaseText');
    assert.equal(stopAllCalls, stopCallsBeforeSettle, 'Superseded preview must NOT call stopAll over active attempt');
    pr.handleStop();

    // Subcase B: rejected stale preview prepare must also be ignored cleanly
    pr.setData({ pianoOn: false, notice: '' });
    let rejectPreviewPrepare;
    pr.piano.prepare = () => new Promise((_, reject) => { rejectPreviewPrepare = reject; });
    const previewP2 = pr.handlePreview();
    await pr.handleStart();
    assert.equal(pr.data.phase, 'leadin');
    rejectPreviewPrepare(new Error('LATE_PREVIEW_ERR'));
    await previewP2;
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(pr.data.notice, '', 'Superseded preview rejection must NOT pollute active attempt notice');
    assert.equal(pr.previewFeed, null);
    pr.handleStop();
  } finally {
    if (pr) pr.onUnload();
    host.cleanup();
  }
});

test('T5-2.3: practice.js onHide resets fenced start token so onShow allows immediate re-entry before stale authorize settles', async () => {
  const host = createWxHost();
  let pr = null;
  try {
    host.bootApp();
    const authResolvers = [];
    const authRejectors = [];
    host.stub.authorize = (opts) => {
      authResolvers.push(() => { if (opts && opts.success) opts.success({}); });
      authRejectors.push((err) => { if (opts && opts.fail) opts.fail(err); });
    };

    pr = host.loadPage('subpackages/score/workbench/workbench.js');
    pr.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    assert.equal(pr.data.micSupported, true);
    assert.equal(pr.data.demoMode, false);

    // First handleStart awaits wx.authorize
    const start1 = pr.handleStart();
    assert.equal(authResolvers.length, 1);
    assert.ok(pr._startToken > 0);
    assert.equal(pr._starting, true);

    // User backgrounds app -> onHide -> returns -> onShow -> enables demoMode -> taps Start again
    pr.onHide();
    assert.equal(pr._startToken, 0, 'releaseResources(true) must release start token');
    assert.equal(pr._starting, false);

    pr.onShow();
    pr.setData({ demoMode: true });
    await pr.handleStart();
    assert.equal(pr.data.phase, 'leadin', 'Re-entry after onHide/onShow must succeed immediately');
    assert.ok(pr.timer !== null, 'Second handleStart must start active practice timer');
    pr.handleStop();

    // Subcase B: start a NEW async wx.authorize, then settle the OLD stale wx.authorize (resolve & reject)
    pr.setData({ demoMode: false });
    const start2 = pr.handleStart();
    assert.equal(authResolvers.length, 2);
    const activeToken = pr._startToken;
    assert.ok(activeToken > 0);

    // Settle stale first authorize via resolve
    authResolvers[0]();
    await start1;
    assert.equal(pr._startToken, activeToken, 'Stale start1 finally must NOT clear active start2 token');
    assert.equal(pr._starting, true);

    // Now test stale reject against another active async start
    pr.onHide();
    pr.onShow();
    const start3 = pr.handleStart();
    assert.equal(authResolvers.length, 3);
    const token3 = pr._startToken;
    authRejectors[1]({ errMsg: 'authorize:fail auth deny' });
    await start2;
    assert.equal(pr._startToken, token3, 'Stale rejected start2 must NOT clear active start3 token');
    assert.equal(pr.data.phase, 'ready', 'Stale rejected start2 must NOT force phase=denied on start3');

    authResolvers[2]();
    await start3;
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(pr._startToken, 0);
    assert.equal(pr._starting, false);
    pr.handleStop();
  } finally {
    if (pr) pr.onUnload();
    host.cleanup();
  }
});

test('T5-2.4: songstore.putSong spills CJK-heavy MusicXML exceeding 900 KB UTF-8 bytes even when UTF-16 length is < 900K', () => {
  const mock = setupMockOmrWx();
  try {
    const { putSong, getSong, STORAGE_LIMIT } = freshRequire(path.join(MP, 'utils', 'songstore.js'));
    // 450,000 CJK chars => ~450K UTF-16 code units (< 900K), ~1.35M UTF-8 bytes (> 900K)
    const cjkXml = '<score><lyric>' + '唱'.repeat(450000) + '</lyric></score>';
    const model = {
      id: 'imp-cjk-spill',
      title: '中文大谱测试',
      source: 'musicxml',
      xml: cjkXml,
      revision: 'rev-cjk-1',
      lanes: [],
      mapping: null,
    };
    const jsonLen = JSON.stringify(model).length;
    assert.ok(jsonLen < STORAGE_LIMIT, `UTF-16 length (${jsonLen}) must be below STORAGE_LIMIT (${STORAGE_LIMIT})`);
    assert.ok(Buffer.byteLength(JSON.stringify(model), 'utf8') > STORAGE_LIMIT);

    putSong(model);
    const raw = mock.storage.get('song:' + model.id);
    assert.equal(raw.fileBacked, true, 'CJK payload > 900KB UTF-8 bytes must spill to filesystem');
    assert.ok(mock.files.has(raw.path), 'Spill JSON file must exist on FS');

    const loaded = getSong(model.id);
    assert.equal(loaded.id, model.id);
    assert.equal(loaded.xml.length, cjkXml.length);
  } finally {
    mock.restore();
  }
});

test('T5-2.5: pdfimage.inspectPdfPages detects /Predictor >= 2 through indirect /DecodeParms -> array of indirect refs [ M 0 R ] with cycle guard', () => {
  const { inspectPdfPages } = freshRequire(path.join(MP, 'subpackages', 'omr', 'utils', 'pdfimage.js'));
  const rawPixels = zlib.deflateSync(Uint8Array.from([0, 10, 20, 30, 40]));

  // Case A: /DecodeParms 5 0 R -> 5 0 obj [ 6 0 R ] -> 6 0 obj << /Predictor 12 ... >>
  const predictorPdf = buildPdf([
    pdfObj(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    pdfObj(2, '<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>'),
    pdfObj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 100 100 ] /Resources << /XObject << /Im0 4 0 R >> >> >>'),
    pdfStreamObj(
      4,
      `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter [/FlateDecode] /DecodeParms 5 0 R /Length ${rawPixels.length} >>`,
      rawPixels,
    ),
    pdfObj(5, '[ 6 0 R ]'),
    pdfObj(6, '<< /Predictor 12 /Colors 1 /BitsPerComponent 8 /Columns 2 >>'),
  ]);

  assert.throws(
    () => inspectPdfPages(predictorPdf),
    (err) => err && err.code === 'PDF_NO_IMAGE' && /Predictor/i.test(err.message),
    'Indirect /DecodeParms -> [ M 0 R ] with /Predictor 12 must be rejected',
  );

  // Case B: cyclic indirect /DecodeParms without Predictor must terminate cleanly instead of recursing forever
  const validGray = zlib.deflateSync(Uint8Array.from([10, 20, 30, 40]));
  const cyclicNoPredictorPdf = buildPdf([
    pdfObj(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    pdfObj(2, '<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>'),
    pdfObj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 100 100 ] /Resources << /XObject << /Im0 4 0 R >> >> >>'),
    pdfStreamObj(
      4,
      `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms 5 0 R /Length ${validGray.length} >>`,
      validGray,
    ),
    pdfObj(5, '[ 6 0 R ]'),
    pdfObj(6, '[ 5 0 R ]'),
  ]);
  const info = inspectPdfPages(cyclicNoPredictorPdf);
  assert.equal(info.pageCount, 1);
  assert.equal(info.pages[0].width, 2);
  assert.equal(info.pages[0].height, 2);
});

// ============================================================================
// Iteration 3 Regressions: Gaps 3-1 and 3-2 (T5-7.1 - T5-7.2)
// ============================================================================

test('T5-7.1: practice.js stale piano1.prepare() settlement after onHide -> onShow -> handleStart never calls stopAll on new piano2', async () => {
  const host = createWxHost();
  let pr = null;
  try {
    host.bootApp();
    pr = host.loadPage('subpackages/score/workbench/workbench.js');
    pr.onLoad({ mode: 'practice', songId: 'demo-satb-warmup', role: 'S' });
    pr.setData({ demoMode: true, pianoOn: true });

    // Subcase A: stale beginAttempt() piano1.prepare() resolves after onHide -> onShow -> handleStart
    let resolvePrepare1;
    const piano1 = {
      supported: () => true,
      decodedCount: 1,
      prepare: () => new Promise((resolve) => { resolvePrepare1 = resolve; }),
      scheduleAll: () => 1,
      scheduleCue: () => {},
      scheduleNote: () => {},
      stopAll: () => {},
    };
    pr.piano = piano1;

    const start1P = pr.handleStart();
    assert.equal(typeof resolvePrepare1, 'function');

    pr.onHide();
    pr.onShow();
    pr.setData({ demoMode: true, pianoOn: true });
    const piano2 = pr.piano;
    assert.notEqual(piano2, piano1, 'onShow after onHide must recreate a fresh piano instance');

    let stopAll2Calls = 0;
    let cue2Calls = 0;
    const origStopAll2 = piano2.stopAll.bind(piano2);
    const origScheduleCue2 = piano2.scheduleCue.bind(piano2);
    piano2.stopAll = () => {
      stopAll2Calls += 1;
      return origStopAll2();
    };
    piano2.scheduleCue = (midi, at) => {
      cue2Calls += 1;
      return origScheduleCue2(midi, at);
    };

    await pr.handleStart();
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(cue2Calls, 1, 'Active session on piano2 must schedule cue pitch');
    const stop2BeforeStale = stopAll2Calls;

    resolvePrepare1();
    await start1P;
    assert.equal(stopAll2Calls, stop2BeforeStale, 'Stale beginAttempt piano1.prepare() resolve must NOT call stopAll on piano2');
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(pr.data.pianoOn, true);
    pr.handleStop();

    // Subcase B: stale beginAttempt() piano2.prepare() rejects after onHide -> onShow -> handleStart
    let rejectPrepare2;
    const piano2Deferred = {
      supported: () => true,
      decodedCount: 1,
      prepare: () => new Promise((_, reject) => { rejectPrepare2 = reject; }),
      scheduleAll: () => 1,
      scheduleCue: () => {},
      scheduleNote: () => {},
      stopAll: () => {},
    };
    pr.piano = piano2Deferred;
    pr.setData({ demoMode: true, pianoOn: true, notice: '' });
    const start2P = pr.handleStart();
    assert.equal(typeof rejectPrepare2, 'function');

    pr.onHide();
    pr.onShow();
    pr.setData({ demoMode: true, pianoOn: true, notice: '' });
    const piano3 = pr.piano;
    assert.notEqual(piano3, piano2Deferred);

    let stopAll3Calls = 0;
    let cue3Calls = 0;
    const origStopAll3 = piano3.stopAll.bind(piano3);
    const origScheduleCue3 = piano3.scheduleCue.bind(piano3);
    piano3.stopAll = () => {
      stopAll3Calls += 1;
      return origStopAll3();
    };
    piano3.scheduleCue = (midi, at) => {
      cue3Calls += 1;
      return origScheduleCue3(midi, at);
    };

    await pr.handleStart();
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(cue3Calls, 1);
    const stop3BeforeStale = stopAll3Calls;

    rejectPrepare2(new Error('LATE_PREPARE_REJECT'));
    await start2P;
    assert.equal(stopAll3Calls, stop3BeforeStale, 'Stale beginAttempt piano2.prepare() reject must NOT call stopAll on piano3');
    assert.equal(pr.data.pianoOn, true, 'Stale prepare rejection must NOT disable pianoOn on active session');
    assert.equal(pr.data.notice, '');
    pr.handleStop();

    // Subcase C: stale handlePreview() piano3.prepare() resolves & rejects after onHide -> onShow -> handleStart
    let resolvePreview3;
    const piano3Deferred = {
      supported: () => true,
      decodedCount: 1,
      prepare: () => new Promise((resolve) => { resolvePreview3 = resolve; }),
      scheduleAll: () => 1,
      scheduleCue: () => {},
      scheduleNote: () => {},
      stopAll: () => {},
    };
    pr.piano = piano3Deferred;
    pr.setData({ demoMode: true, pianoOn: true, notice: '' });
    const previewP = pr.handlePreview();
    assert.equal(typeof resolvePreview3, 'function');

    pr.onHide();
    pr.onShow();
    pr.setData({ demoMode: true, pianoOn: true, notice: '' });
    const piano4 = pr.piano;
    assert.notEqual(piano4, piano3Deferred);

    let stopAll4Calls = 0;
    let cue4Calls = 0;
    const origStopAll4 = piano4.stopAll.bind(piano4);
    const origScheduleCue4 = piano4.scheduleCue.bind(piano4);
    piano4.stopAll = () => {
      stopAll4Calls += 1;
      return origStopAll4();
    };
    piano4.scheduleCue = (midi, at) => {
      cue4Calls += 1;
      return origScheduleCue4(midi, at);
    };

    await pr.handleStart();
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(cue4Calls, 1);
    const stop4BeforeStale = stopAll4Calls;

    resolvePreview3();
    await previewP;
    assert.equal(stopAll4Calls, stop4BeforeStale, 'Stale handlePreview piano3.prepare() resolve must NOT call stopAll on piano4');
    assert.equal(pr.data.phase, 'leadin');
    assert.equal(pr.data.previewing, false);
    assert.equal(pr.previewFeed, null);
    pr.handleStop();
  } finally {
    if (pr) pr.onUnload();
    host.cleanup();
  }
});

test('T5-7.2: omr.js handleConfirm() (staff mode) rolls back songstore when omrstore.putOmr throws without leaving orphan records', () => {
  const host = createWxHost();
  let omrstore = null;
  let origPutOmr = null;
  try {
    host.bootApp();
    const { songFromMusicXml, confirmMapping } = freshRequire(path.join(MP, 'utils', 'songmodel.js'));
    const { getSong, putSong, listSongs } = freshRequire(path.join(MP, 'utils', 'songstore.js'));
    omrstore = freshRequire(path.join(MP, 'utils', 'omrstore.js'));
    origPutOmr = omrstore.putOmr;

    const satbXml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
      <part-list>
        <score-part id="P1"><part-name>S</part-name></score-part>
        <score-part id="P2"><part-name>A</part-name></score-part>
        <score-part id="P3"><part-name>T</part-name></score-part>
        <score-part id="P4"><part-name>B</part-name></score-part>
      </part-list>
      <part id="P1"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr1"><pitch><step>C</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
      <part id="P2"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr2"><pitch><step>G</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
      <part id="P3"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr3"><pitch><step>E</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
      <part id="P4"><measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note id="omr4"><pitch><step>C</step><octave>3</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure></part>
    </score-partwise>`;

    const expectedModel = songFromMusicXml(satbXml, { source: 'omr', fallbackTitle: 'Orphan Check' });
    const fakeSession = {
      getState: () => ({
        hasAmbiguity: false,
        pages: [{ pageIndex: 0, pageNumber: 1, width: 100, height: 100 }],
        noteBoxes: {},
        markBoxes: {},
        assignment: [[0, 1, 2, 3]],
        stats: { notes: 4, bars: 1 },
        ambiguities: [],
      }),
      exportMusicXml: () => satbXml,
    };

    // Subcase A: new song (no prior entry in songstore), omrstore.putOmr throws ENOSPC
    omrstore.putOmr = () => {
      const err = new Error('MOCK_OMR_ENOSPC');
      err.code = 'ENOSPC';
      throw err;
    };

    const omrPage = host.loadPage('subpackages/omr/omr/omr.js');
    omrPage.onLoad({ mode: 'staff', title: 'Orphan Check' });
    omrPage.staffSession = fakeSession;
    omrPage.handleConfirm();

    assert.match(omrPage.data.error, /MOCK_OMR_ENOSPC/, 'Save failure error must be surfaced to user');
    assert.equal(host.nav.length, 0, 'Failed handleConfirm must NOT redirect to mapping');
    assert.equal(getSong(expectedModel.id), null, 'New song must be rolled back from songstore when omrstore.putOmr throws');
    assert.equal(listSongs().length, 0, 'songstore must contain zero orphaned unconfirmed OMR records');

    // Subcase B: existing song with same ID in songstore must be restored intact on putOmr throw
    const prevConfirmed = confirmMapping(
      songFromMusicXml(satbXml, { source: 'omr', fallbackTitle: 'Prior Confirmed Title' }),
      ['S', 'A', 'T', 'B'].map((r, i) => ({
        ...expectedModel.lanes[i],
        role: r,
        name: r,
        confirmed: true,
      })),
    );
    putSong(prevConfirmed);
    assert.equal(prevConfirmed.id, expectedModel.id);

    omrPage.setData({ error: '', title: 'Overwritten Title' });
    omrPage.handleConfirm();
    assert.match(omrPage.data.error, /MOCK_OMR_ENOSPC/);
    assert.equal(host.nav.length, 0);
    const restored = getSong(prevConfirmed.id);
    assert.ok(restored, 'Existing songstore entry must remain present after failed putOmr');
    assert.equal(restored.title, 'Prior Confirmed Title', 'Existing song title must be restored on rollback');
    assert.ok(restored.mapping && restored.mapping.bindings.length === 4, 'Existing confirmed mapping must be restored on rollback');
  } finally {
    if (omrstore && origPutOmr) omrstore.putOmr = origPutOmr;
    host.cleanup();
  }
});
