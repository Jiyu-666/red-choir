'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');

// Real fixture absolute paths
const SCANNED_PDF_1 = path.join(ROOT, 'testdata', 'choir', '身骑白马 SATB 总谱 武汉理工大学星光合唱团_扫描版 (1).pdf');
const BASS_ABC = path.join(ROOT, 'testdata', 'choir', '身骑白马 - 男低声部练习（从原谱第16小节起）.abc');
const RAIN_MUSICXML = path.join(ROOT, 'testdata', 'choir', '雨后轻风有香.musicxml');
const DEMO_MUSICXML = path.join(ROOT, 'public', 'choir', 'demo.musicxml');
const SATB_MUSICXML = path.join(ROOT, 'tests', 'choir', 'fixtures', 'satb.musicxml');

function loadScannedPdf1() { return fs.readFileSync(SCANNED_PDF_1); }
function loadBassAbc() { return fs.readFileSync(BASS_ABC, 'utf8'); }
function loadRainMusicXml() { return fs.readFileSync(RAIN_MUSICXML, 'utf8'); }
function loadDemoMusicXml() { return fs.readFileSync(DEMO_MUSICXML, 'utf8'); }
function loadSatbMusicXml() { return fs.readFileSync(SATB_MUSICXML, 'utf8'); }

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function defaultPitchForPart(partId, idx) {
  const base = {
    S: [{ step: 'C', octave: 5 }, { step: 'D', octave: 5 }, { step: 'E', octave: 5 }, { step: 'G', octave: 5 }],
    A: [{ step: 'G', octave: 4 }, { step: 'A', octave: 4 }, { step: 'B', octave: 4 }, { step: 'C', octave: 5 }],
    T: [{ step: 'E', octave: 4 }, { step: 'F', octave: 4 }, { step: 'G', octave: 4 }, { step: 'E', octave: 4 }],
    B: [{ step: 'C', octave: 3 }, { step: 'D', octave: 3 }, { step: 'E', octave: 3 }, { step: 'G', octave: 3 }],
  }[partId] || [{ step: 'C', octave: 4 }, { step: 'D', octave: 4 }, { step: 'E', octave: 4 }, { step: 'F', octave: 4 }];
  return base[idx % base.length];
}

/**
 * Build a MusicXML string with configurable tempo changes, dotted-quarter metronome,
 * conflicting same-position tempi, and optional repeats.
 *
 * @param {object} [opts]
 * @param {Array<{measure:number, beat?:number, bpm:number, dottedQuarter?:boolean, beatUnit?:string, partId?:string}>} [opts.tempos]
 * @param {string[]|number} [opts.parts]
 * @param {boolean|{forwardMeasure?:number, backwardMeasure?:number}} [opts.repeats]
 * @param {string} [opts.title]
 * @param {number} [opts.measures]
 */
function makeMultiTempoXml(opts) {
  const cfg = opts || {};
  const title = cfg.title || 'Multi-Tempo Test';
  const partIds = Array.isArray(cfg.parts)
    ? cfg.parts
    : typeof cfg.parts === 'number'
      ? ['S', 'A', 'T', 'B'].slice(0, cfg.parts)
      : ['S', 'A', 'T', 'B'];
  const tempos = Array.isArray(cfg.tempos) && cfg.tempos.length
    ? cfg.tempos
    : [{ measure: 0, beat: 0, bpm: 90 }, { measure: 2, beat: 0, bpm: 72 }];

  const maxTempoMeasure = tempos.reduce((m, t) => Math.max(m, (t.measure || 0) + 1), 4);
  const measureCount = Math.max(cfg.measures || 4, maxTempoMeasure);
  const divisions = 4; // 4 divisions per quarter note -> 16 divisions per 4/4 measure

  const repeatForward = cfg.repeats === true ? 0 : (cfg.repeats && cfg.repeats.forwardMeasure);
  const repeatBackward = cfg.repeats === true ? measureCount - 1 : (cfg.repeats && cfg.repeats.backwardMeasure);

  const partList = partIds
    .map((id) => `<score-part id="${escapeXml(id)}"><part-name>${escapeXml(id)}</part-name></score-part>`)
    .join('');

  const directionXml = (t) => {
    if (t.dottedQuarter) {
      return `<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><beat-unit-dot/><per-minute>${t.bpm}</per-minute></metronome></direction-type></direction>`;
    }
    const unit = t.beatUnit || 'quarter';
    return `<direction placement="above"><direction-type><metronome><beat-unit>${unit}</beat-unit><per-minute>${t.bpm}</per-minute></metronome></direction-type><sound tempo="${t.bpm}"/></direction>`;
  };

  const partsXml = partIds.map((pid, pIdx) => {
    const clef = pid === 'B' ? '<clef><sign>F</sign><line>4</line></clef>' : '<clef><sign>G</sign><line>2</line></clef>';
    const measuresXml = [];
    for (let mi = 0; mi < measureCount; mi++) {
      const attrs = mi === 0
        ? `<attributes><divisions>${divisions}</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time>${clef}</attributes>`
        : '';
      const leftBar = repeatForward === mi
        ? '<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>'
        : '';
      const rightBar = repeatBackward === mi
        ? '<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>'
        : '';

      // Tempos targeting this part (or all parts when partId omitted; if partId omitted, attach to part 0 or all parts consistently)
      const measureTempos = tempos.filter((t) => (t.measure || 0) === mi && (!t.partId ? pIdx === 0 : t.partId === pid));
      const notesXml = [];
      for (let beat = 0; beat < 4; beat++) {
        // Emit any tempo at this beat (or fractional beat within [beat, beat+1))
        for (const t of measureTempos) {
          const tb = t.beat || 0;
          if (tb === beat) {
            notesXml.push(directionXml(t));
          }
        }
        const halfBeatTempo = measureTempos.find((t) => (t.beat || 0) > beat && (t.beat || 0) < beat + 1);
        const p = defaultPitchForPart(pid, mi * 4 + beat);
        if (halfBeatTempo) {
          const firstDur = Math.max(1, Math.round(((halfBeatTempo.beat || 0) - beat) * divisions));
          const remDur = divisions - firstDur;
          notesXml.push(`<note><pitch><step>${p.step}</step><octave>${p.octave}</octave></pitch><duration>${firstDur}</duration><voice>1</voice><type>eighth</type></note>`);
          notesXml.push(directionXml(halfBeatTempo));
          notesXml.push(`<note><pitch><step>${p.step}</step><octave>${p.octave}</octave></pitch><duration>${remDur}</duration><voice>1</voice><type>eighth</type></note>`);
        } else {
          notesXml.push(`<note><pitch><step>${p.step}</step><octave>${p.octave}</octave></pitch><duration>${divisions}</duration><voice>1</voice><type>quarter</type></note>`);
        }
      }
      measuresXml.push(`<measure number="${mi + 1}">${leftBar}${attrs}${notesXml.join('')}${rightBar}</measure>`);
    }
    return `<part id="${escapeXml(pid)}">${measuresXml.join('')}</part>`;
  }).join('');

  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>${escapeXml(title)}</work-title></work><part-list>${partList}</part-list>${partsXml}</score-partwise>`;
}

/**
 * Build a MusicXML fixture where the Soprano vocal lane has a 2-note chord divisi
 * plus rests, requiring explicit NoteChoice disambiguation before projection.
 */
function makeDivisiXml() {
  const parts = [
    { id: 'S', clef: '<clef><sign>G</sign><line>2</line></clef>', step: 'C', oct: 5 },
    { id: 'A', clef: '<clef><sign>G</sign><line>2</line></clef>', step: 'A', oct: 4 },
    { id: 'T', clef: '<clef><sign>G</sign><line>2</line></clef>', step: 'E', oct: 4 },
    { id: 'B', clef: '<clef><sign>F</sign><line>4</line></clef>', step: 'C', oct: 3 },
  ];
  const partList = parts.map((p) => `<score-part id="${p.id}"><part-name>${p.id}</part-name></score-part>`).join('');
  const partsXml = parts.map((p) => {
    const attrs = `<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time>${p.clef}</attributes>`;
    const body = p.id === 'S'
      ? [
          '<note><pitch><step>G</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>',
          '<note><chord/><pitch><step>E</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>',
          '<note><rest/><duration>1</duration><voice>1</voice><type>quarter</type></note>',
          '<note><pitch><step>F</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>',
          '<note><chord/><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>',
          '<note><rest/><duration>1</duration><voice>1</voice><type>quarter</type></note>',
        ].join('')
      : `<note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>2</duration><voice>1</voice><type>half</type></note><note><rest/><duration>2</duration><voice>1</voice><type>half</type></note>`;
    return `<part id="${p.id}"><measure number="1">${attrs}${body}</measure></part>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>Divisi Test</work-title></work><part-list>${partList}</part-list>${partsXml}</score-partwise>`;
}

/**
 * Build a comprehensive MusicXML fixture containing full musical semantics:
 * - Clefs: G, G8vb (clef-octave-change=-1), F
 * - Key signature: fifths=2 (D major)
 * - Time signature: 3/4
 * - Accidentals: sharp, flat, natural
 * - Chinese and English lyrics
 * - Rests, dynamics (pp, ff), ties, slurs, repeat/double barlines, tempo mark
 */
function makeFullSemanticsXml() {
  const partSpecs = [
    { id: 'S', clef: '<clef><sign>G</sign><line>2</line></clef>', oct: 5 },
    { id: 'A', clef: '<clef><sign>G</sign><line>2</line></clef>', oct: 4 },
    { id: 'T', clef: '<clef><sign>G</sign><line>2</line><clef-octave-change>-1</clef-octave-change></clef>', oct: 4 },
    { id: 'B', clef: '<clef><sign>F</sign><line>4</line></clef>', oct: 3 },
  ];
  const partList = partSpecs.map((p) => `<score-part id="${p.id}"><part-name>${p.id}</part-name></score-part>`).join('');
  const partsXml = partSpecs.map((p, idx) => {
    const attrs = `<attributes><divisions>1</divisions><key><fifths>2</fifths></key><time><beats>3</beats><beat-type>4</beat-type></time>${p.clef}</attributes>`;
    const tempoDir = idx === 0
      ? '<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>108</per-minute></metronome></direction-type><sound tempo="108"/></direction>'
      : '';
    const ppDir = '<direction placement="below"><direction-type><dynamics><pp/></dynamics></direction-type></direction>';
    const ffDir = '<direction placement="below"><direction-type><dynamics><ff/></dynamics></direction-type></direction>';
    const m1 = [
      '<measure number="1">',
      '<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>',
      attrs,
      tempoDir,
      ppDir,
      `<note><pitch><step>F</step><alter>1</alter><octave>${p.oct}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type><accidental>sharp</accidental><notations><slur type="start" number="1"/></notations><lyric number="1"><syllabic>single</syllabic><text>春</text></lyric></note>`,
      `<note><pitch><step>B</step><alter>-1</alter><octave>${p.oct}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type><accidental>flat</accidental><notations><slur type="stop" number="1"/></notations><lyric number="1"><syllabic>single</syllabic><text>Spring</text></lyric></note>`,
      `<note><pitch><step>B</step><alter>0</alter><octave>${p.oct}</octave></pitch><duration>1</duration><tie type="start"/><voice>1</voice><type>quarter</type><accidental>natural</accidental><notations><tied type="start"/></notations><lyric number="1"><syllabic>single</syllabic><text>风</text></lyric></note>`,
      '</measure>',
    ].join('');
    const m2 = [
      '<measure number="2">',
      ffDir,
      `<note><pitch><step>B</step><alter>0</alter><octave>${p.oct}</octave></pitch><duration>1</duration><tie type="stop"/><voice>1</voice><type>quarter</type><notations><tied type="stop"/></notations><lyric number="1"><syllabic>single</syllabic><text>Breeze</text></lyric></note>`,
      '<note><rest/><duration>1</duration><voice>1</voice><type>quarter</type></note>',
      `<note><pitch><step>A</step><octave>${p.oct}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type><lyric number="1"><syllabic>single</syllabic><text>起</text></lyric></note>`,
      '<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>',
      '</measure>',
    ].join('');
    const m3 = [
      '<measure number="3">',
      `<note><pitch><step>D</step><octave>${p.oct}</octave></pitch><duration>3</duration><voice>1</voice><type>half</type><dot/><lyric number="1"><syllabic>single</syllabic><text>归</text></lyric></note>`,
      '<barline location="right"><bar-style>light-light</bar-style></barline>',
      '</measure>',
    ].join('');
    return `<part id="${p.id}">${m1}${m2}${m3}</part>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>Full Semantics Test</work-title></work><part-list>${partList}</part-list>${partsXml}</score-partwise>`;
}

/**
 * Build a MusicXML fixture with one active role and three rest-only roles.
 */
function makeRestOnlyRoleXml(activeRole) {
  const active = activeRole || 'S';
  const roles = ['S', 'A', 'T', 'B'];
  const partList = roles.map((r) => `<score-part id="${r}"><part-name>${r}</part-name></score-part>`).join('');
  const partsXml = roles.map((r) => {
    const clef = r === 'B' ? '<clef><sign>F</sign><line>4</line></clef>' : '<clef><sign>G</sign><line>2</line></clef>';
    const attrs = `<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time>${clef}</attributes>`;
    const notes = r === active
      ? ['C', 'D', 'E', 'F'].map((step) => `<note><pitch><step>${step}</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type></note>`).join('')
      : '<note><rest/><duration>4</duration><voice>1</voice></note>';
    return `<part id="${r}"><measure number="1">${attrs}${notes}</measure></part>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>Rest-Only Roles Test</work-title></work><part-list>${partList}</part-list>${partsXml}</score-partwise>`;
}

/**
 * Build a MusicXML fixture with two parts carrying conflicting <sound tempo> at the same position.
 */
function makeConflictingTempoXml() {
  return makeMultiTempoXml({
    title: 'Conflicting Tempo Test',
    parts: ['S', 'A', 'T', 'B'],
    tempos: [
      { measure: 0, beat: 0, bpm: 90, partId: 'S' },
      { measure: 0, beat: 0, bpm: 120, partId: 'A' },
    ],
  });
}

/**
 * Create a genuine multi-object vector PDF (0 embedded raster images) via pdf-lib.
 */
async function makeSyntheticVectorPdfBytes() {
  const { loadPdfLib } = require('./ts-bridge.cjs');
  const { PDFDocument, StandardFonts, rgb } = loadPdfLib();
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  // Draw 5 staff lines and barlines
  const left = 60;
  const right = 520;
  const topY = 700;
  const space = 6;
  for (let i = 0; i < 5; i++) {
    const y = topY - i * space;
    page.drawLine({ start: { x: left, y }, end: { x: right, y }, thickness: 0.8, color: rgb(0, 0, 0) });
  }
  for (const x of [left, 290, right]) {
    page.drawLine({ start: { x, y: topY }, end: { x, y: topY - 4 * space }, thickness: 1, color: rgb(0, 0, 0) });
  }
  page.drawText('Synthetic Vector Staff', { x: left, y: 740, size: 14, font, color: rgb(0, 0, 0) });
  return await pdfDoc.save();
}

/**
 * Parse a subset of SVG path commands (M, L, Q, C, Z) from glyphmap.json into DrawOPS Float32Array.
 */
function svgPathToDrawOps(d) {
  const tokens = d.match(/[MLQCZ]|[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?/gi) || [];
  const ops = [];
  let cmd = '';
  let idx = 0;
  const num = () => Number(tokens[idx++]);
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[MLQCZ]$/i.test(tok)) {
      cmd = tok.toUpperCase();
      idx++;
      if (cmd === 'Z') {
        ops.push(4);
      }
      continue;
    }
    if (cmd === 'M') {
      ops.push(0, num(), num());
      cmd = 'L';
    } else if (cmd === 'L') {
      ops.push(1, num(), num());
    } else if (cmd === 'C') {
      ops.push(2, num(), num(), num(), num(), num(), num());
    } else if (cmd === 'Q') {
      ops.push(3, num(), num(), num(), num());
    } else {
      idx++;
    }
  }
  return new Float32Array(ops);
}

let cachedGlyphOutlines = null;
function getMaestroOutlines() {
  if (cachedGlyphOutlines) return cachedGlyphOutlines;
  const gmPath = path.join(ROOT, 'src', 'staffomr', 'glyphmap.json');
  const gm = JSON.parse(fs.readFileSync(gmPath, 'utf8'));
  const find = (smufl) => gm.classes.find((c) => c.family === 'Maestro' && c.smufl === smufl);
  const gClef = find('gClef');
  const timeSig4 = find('timeSig4');
  const noteheadBlack = find('noteheadBlack');
  cachedGlyphOutlines = {
    gClef: { outline: svgPathToDrawOps(gClef.d), code: gClef.codes[0], unicode: String.fromCodePoint(gClef.unicodes[0]), width: Math.round(gClef.w * 1000) },
    timeSig4: { outline: svgPathToDrawOps(timeSig4.d), code: timeSig4.codes[0], unicode: String.fromCodePoint(timeSig4.unicodes[0]), width: Math.round(timeSig4.w * 1000) },
    noteheadBlack: { outline: svgPathToDrawOps(noteheadBlack.d), code: noteheadBlack.codes[0], unicode: String.fromCodePoint(noteheadBlack.unicodes[0]), width: Math.round(noteheadBlack.w * 1000) },
  };
  return cachedGlyphOutlines;
}

// Fallback OPS table matching pdfjs-dist v6 OPS enum (used if caller omits OPS)
const DEFAULT_OPS = {
  setLineWidth: 2,
  save: 10,
  restore: 11,
  transform: 12,
  stroke: 20,
  closeStroke: 21,
  fill: 22,
  eoFill: 23,
  fillStroke: 24,
  eoFillStroke: 25,
  closeFillStroke: 26,
  closeEOFillStroke: 27,
  endPath: 28,
  beginText: 31,
  endText: 32,
  setFont: 37,
  moveText: 40,
  setTextMatrix: 42,
  showText: 44,
  constructPath: 91,
};

/**
 * Construct a genuine pdfjs-shaped document with real Maestro glyphs from
 * `src/staffomr/glyphmap.json`, staff lines, barlines, stems, and noteheads
 * suitable for `recognizeStaffDoc(pdf, OPS, loadGlyphMap(), undefined, { noteIds: true })`.
 *
 * @param {Record<string, number>} [opsOverride] - pass `pdfjs.OPS` when available
 */
function makeSyntheticVectorPdfDoc(opsOverride) {
  const OPS = opsOverride || DEFAULT_OPS;
  const outlines = getMaestroOutlines();
  const pageWidth = 600;
  const pageHeight = 800;

  const fnArray = [];
  const argsArray = [];
  const pushOp = (name, args) => {
    fnArray.push(OPS[name]);
    argsArray.push(args);
  };

  // Staff geometry in device coords (y down), converted to PDF user coords (pdfY = pageHeight - devY)
  // Emit 3 systems x 5 measures x 4 quarter notes = 60 notes (> 50 music glyphs so isStaffPdf() === true)
  const space = 6;
  const staffHeight = space * 4; // 24 pt
  const leftX = 50;
  const rightX = 550;

  const pushStrokeLine = (x1, devY1, x2, devY2, lw = 0.8) => {
    const y1 = pageHeight - devY1;
    const y2 = pageHeight - devY2;
    const minx = Math.min(x1, x2);
    const miny = Math.min(y1, y2);
    const maxx = Math.max(x1, x2);
    const maxy = Math.max(y1, y2);
    pushOp('setLineWidth', [lw]);
    pushOp('constructPath', [
      OPS.stroke,
      [new Float32Array([0, x1, y1, 1, x2, y2])],
      [minx, miny, maxx, maxy],
    ]);
  };

  // Font setup: Maestro at 24pt (= staffHeight)
  const fontKey = 'g_d0_f1';
  const commonMap = new Map();
  commonMap.set(fontKey, {
    loadedName: fontKey,
    name: 'AAAAAA+Maestro',
    fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    bbox: [-200, -700, 1200, 1200],
  });
  commonMap.set(`${fontKey}_path_clef`, { path: outlines.gClef.outline });
  commonMap.set(`${fontKey}_path_four`, { path: outlines.timeSig4.outline });
  commonMap.set(`${fontKey}_path_head`, { path: outlines.noteheadBlack.outline });

  const commonObjs = {
    has: (k) => commonMap.has(k),
    get: (k) => commonMap.get(k),
  };

  const drawGlyph = (fontChar, spec, devX, devY) => {
    pushOp('beginText', []);
    pushOp('setFont', [fontKey, staffHeight]);
    pushOp('setTextMatrix', [[1, 0, 0, 1, devX, pageHeight - devY]]);
    pushOp('showText', [[{ fontChar, unicode: spec.unicode, originalCharCode: spec.code, width: spec.width, isSpace: false }]]);
    pushOp('endText', []);
  };

  const headW = 0.324 * staffHeight;
  const systemTops = [120, 260, 400];
  const barXs = [leftX, 185, 276, 367, 458, rightX];
  const pitchOffsets = [4, 3.5, 3, 2.5];

  for (let si = 0; si < systemTops.length; si++) {
    const topDevY = systemTops[si];
    // 5 staff lines
    for (let i = 0; i < 5; i++) {
      const y = topDevY + i * space;
      pushStrokeLine(leftX, y, rightX, y, 0.7);
    }
    // Barlines
    for (const bx of barXs) {
      pushStrokeLine(bx, topDevY, bx, topDevY + staffHeight, 1.0);
    }
    // G clef on 2nd line from bottom
    drawGlyph('clef', outlines.gClef, leftX + 8, topDevY + 3 * space);
    // 4/4 time signature on first system
    if (si === 0) {
      drawGlyph('four', outlines.timeSig4, leftX + 34, topDevY + space);
      drawGlyph('four', outlines.timeSig4, leftX + 34, topDevY + 3 * space);
    }
    // 5 measures x 4 quarter notes
    for (let mi = 0; mi < 5; mi++) {
      const mStart = mi === 0 ? (si === 0 ? leftX + 58 : leftX + 38) : barXs[mi] + 10;
      const mEnd = barXs[mi + 1] - 8;
      const stepX = (mEnd - mStart) / 4;
      for (let bi = 0; bi < 4; bi++) {
        const nx = mStart + bi * stepX;
        const ny = topDevY + pitchOffsets[(mi + bi) % pitchOffsets.length] * space;
        drawGlyph('head', outlines.noteheadBlack, nx, ny);
        const sx = nx + headW - 0.5;
        pushStrokeLine(sx, ny - 0.5, sx, ny - 3.5 * space, 0.9);
      }
    }
  }

  const pageProxy = {
    pageNumber: 1,
    commonObjs,
    getViewport({ scale = 1 } = {}) {
      return {
        width: pageWidth * scale,
        height: pageHeight * scale,
        rotation: 0,
        transform: [scale, 0, 0, -scale, 0, pageHeight * scale],
      };
    },
    async getOperatorList() {
      return { fnArray, argsArray };
    },
    async getTextContent() {
      return { items: [{ str: '&' }, { str: '4' }] };
    },
    cleanup() {},
  };

  return {
    numPages: 1,
    async getPage(n) {
      if (n !== 1) throw new Error(`Invalid page number ${n}`);
      return pageProxy;
    },
    async destroy() {},
  };
}

/**
 * Create a valid PNG Buffer filled with solid opaque white pixels.
 */
function makeBlankWhitePng(width = 64, height = 64) {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));

  // Raw scanlines: filter byte 0 + RGB (3 bytes/px)
  const stride = 1 + w * 3;
  const raw = Buffer.alloc(stride * h, 255);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0; // filter type None
  }
  const idatData = zlib.deflateSync(raw);

  const crcTable = makeCrcTable();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([len, t, data, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idatData),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let _crcTable = null;
function makeCrcTable() {
  if (_crcTable) return _crcTable;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  _crcTable = t;
  return t;
}

/**
 * Create a multi-page synthetic PDF via pdf-lib (optionally with embedded PNG images,
 * /Encrypt marker, or corrupt header for negative tests).
 *
 * @param {number} pageCount
 * @param {object} [options]
 * @param {boolean} [options.withImages] - embed a small PNG on each page
 * @param {boolean} [options.encrypted] - inject /Encrypt marker to trigger PDF_ENCRYPTED
 * @param {boolean} [options.corrupt] - return malformed non-PDF bytes
 * @param {number} [options.width]
 * @param {number} [options.height]
 */
async function makeSyntheticMultiPagePdf(pageCount, options) {
  const opts = options || {};
  if (opts.corrupt) {
    return Buffer.from('%NOT-A-PDF-CORRUPT-BYTES%', 'utf8');
  }
  const { PDFDocument } = require('./ts-bridge.cjs').loadPdfLib();
  const pdfDoc = await PDFDocument.create();
  let embeddedPng = null;
  if (opts.withImages) {
    embeddedPng = await pdfDoc.embedPng(makeBlankWhitePng(opts.imageWidth || 32, opts.imageHeight || 32));
  }
  const count = Math.max(1, pageCount || 1);
  for (let i = 0; i < count; i++) {
    const page = pdfDoc.addPage([opts.width || 595, opts.height || 842]);
    if (embeddedPng) {
      page.drawImage(embeddedPng, { x: 0, y: 0, width: 595, height: 842 });
    }
  }
  const bytes = await pdfDoc.save({ useObjectStreams: false });
  if (opts.encrypted) {
    // Inject /Encrypt dictionary reference into trailer for parser encryption detection
    const text = Buffer.from(bytes).toString('latin1');
    const patched = text.replace('trailer\n<<', 'trailer\n<< /Encrypt 999 0 R');
    if (patched === text) {
      return Buffer.from(text + '\n% /Encrypt 999 0 R\n', 'latin1');
    }
    return Buffer.from(patched, 'latin1');
  }
  return Buffer.from(bytes);
}

module.exports = {
  ROOT,
  SCANNED_PDF_1,
  BASS_ABC,
  RAIN_MUSICXML,
  DEMO_MUSICXML,
  SATB_MUSICXML,
  loadScannedPdf1,
  loadBassAbc,
  loadRainMusicXml,
  loadDemoMusicXml,
  loadSatbMusicXml,
  makeMultiTempoXml,
  makeDivisiXml,
  makeFullSemanticsXml,
  makeRestOnlyRoleXml,
  makeConflictingTempoXml,
  makeSyntheticVectorPdfBytes,
  makeSyntheticVectorPdfDoc,
  makeSyntheticMultiPagePdf,
  makeBlankWhitePng,
};
