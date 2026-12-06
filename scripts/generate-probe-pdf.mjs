import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const STAFF_SPACE = 7;
const STAFF_LEFT = 44;
const STAFF_RIGHT = 551;
const FIRST_BAR = 78;
const MEASURES = 8;
const CLEF = '&';
const NOTEHEAD = 'œ';
const BRAVURA = new URL('../public/redist/Bravura.otf', import.meta.url);

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
}

async function createProbe(title, pageCount) {
  positiveInteger(pageCount, 'pageCount');
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  doc.setSubject('Original music notation probe. Score content dedicated to the public domain under CC0 1.0.');
  return doc;
}

async function embedNotationFont(doc) {
  const [{ default: opentype }, { default: fontkit }, bytes] = await Promise.all([
    import('opentype.js'), import('@pdf-lib/fontkit'), readFile(BRAVURA),
  ]);
  const bravura = opentype.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const glyphs = [new opentype.Glyph({ name: '.notdef', advanceWidth: 0, path: new opentype.Path() })];
  for (const [name, character, smufl] of [['clef', CLEF, 0xe050], ['head', NOTEHEAD, 0xe0a4]]) {
    const glyph = bravura.charToGlyph(String.fromCharCode(smufl));
    glyphs.push(new opentype.Glyph({
      name, unicode: character.codePointAt(0), advanceWidth: glyph.advanceWidth, path: glyph.path,
    }));
  }
  // Use the legacy glyph encoding recognized by the vector OMR route.
  const font = new opentype.Font({
    familyName: 'MaestroFixture', styleName: 'Regular', unitsPerEm: bravura.unitsPerEm,
    ascender: bravura.ascender, descender: bravura.descender, glyphs,
  });
  doc.registerFontkit(fontkit);
  return doc.embedFont(font.toArrayBuffer(), { customName: 'MaestroFixture' });
}

function layout(pageIndex) {
  const barWidth = (STAFF_RIGHT - FIRST_BAR) / MEASURES;
  const melody = [2, 4, 5, 7, 6, 4, 3, 1];
  const staves = [145, 290, 435, 580];
  return staves.map((top, staffIndex) => ({
    top,
    bars: Array.from({ length: MEASURES + 1 }, (_, bar) => FIRST_BAR + bar * barWidth),
    notes: Array.from({ length: MEASURES * 4 }, (_, i) => ({
      x: FIRST_BAR + (i + 0.45) * barWidth / 4,
      y: top + (8 - melody[(i + pageIndex + staffIndex * 2) % melody.length]) * STAFF_SPACE / 2,
    })),
  }));
}

export async function generateVectorProbePdf({ pageCount = 10, title = 'Music notation probe' } = {}) {
  const doc = await createProbe(title, pageCount);
  const notation = await embedNotationFont(doc);
  const text = await doc.embedFont(StandardFonts.Helvetica);
  const supported = new Set(text.getCharacterSet());
  const visibleTitle = Array.from(title, (character) => supported.has(character.codePointAt(0)) ? character : '?').join('');
  const fontSize = STAFF_SPACE * 4;
  const stemOffset = notation.widthOfTextAtSize(NOTEHEAD, fontSize) - 0.8;
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    page.drawText(visibleTitle, { font: text, size: 18, x: STAFF_LEFT, y: PAGE_HEIGHT - 68, maxWidth: STAFF_RIGHT - STAFF_LEFT });
    page.drawText(String(i + 1), { font: text, size: 11, x: STAFF_RIGHT - 12, y: 36 });
    const line = (x1, y1, x2, y2) => page.drawLine({
      start: { x: x1, y: PAGE_HEIGHT - y1 }, end: { x: x2, y: PAGE_HEIGHT - y2 }, thickness: 0.7,
    });
    for (const { top, bars, notes } of layout(i)) {
      const bottom = top + STAFF_SPACE * 4;
      for (let j = 0; j < 5; j++) line(STAFF_LEFT, top + j * STAFF_SPACE, STAFF_RIGHT, top + j * STAFF_SPACE);
      for (const x of bars) line(x, top, x, bottom);
      line(STAFF_LEFT, top, STAFF_LEFT, bottom);
      page.drawText(CLEF, { font: notation, size: fontSize, x: STAFF_LEFT + 6, y: PAGE_HEIGHT - bottom + STAFF_SPACE });
      for (const { x, y } of notes) {
        page.drawText(NOTEHEAD, { font: notation, size: fontSize, x, y: PAGE_HEIGHT - y });
        line(x + stemOffset, y, x + stemOffset, y - STAFF_SPACE * 3);
      }
    }
  }
  return doc.save();
}

function drawRasterScore(pageIndex, rect, ellipse) {
  for (const { top, bars, notes } of layout(pageIndex)) {
    for (let j = 0; j < 5; j++) rect(STAFF_LEFT, top + j * STAFF_SPACE, STAFF_RIGHT - STAFF_LEFT, 0.8);
    for (const x of [STAFF_LEFT, ...bars]) rect(x, top, 0.9, STAFF_SPACE * 4);
    for (const { x, y } of notes) {
      ellipse(x + 4, y, 4.1, 2.8);
      rect(x + 7.4, y - STAFF_SPACE * 3, 0.9, STAFF_SPACE * 3);
    }
  }
}

function scoreSvg(pageIndex, width, height) {
  const marks = ['<rect width="100%" height="100%" fill="white"/>'];
  drawRasterScore(pageIndex,
    (x, y, w, h) => marks.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}"/>`),
    (x, y, rx, ry) => marks.push(`<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}"/>`));
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}" preserveAspectRatio="none">${marks.join('')}</svg>`);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});

function pngChunk(type, data = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}

function rasterPng(pageIndex, width, height) {
  const stride = width + 1;
  const pixels = Buffer.alloc(stride * height, 255);
  for (let y = 0; y < height; y++) pixels[y * stride] = 0; // PNG filter type 0
  const scaleX = width / PAGE_WIDTH;
  const scaleY = height / PAGE_HEIGHT;
  const rectangle = (x, y, w, h) => {
    const left = Math.floor(x * scaleX);
    const right = Math.ceil((x + w) * scaleX);
    for (let row = Math.floor(y * scaleY); row < Math.ceil((y + h) * scaleY); row++) {
      pixels.fill(0, row * stride + 1 + left, row * stride + 1 + right);
    }
  };
  const oval = (x, y, rx, ry) => {
    for (let row = Math.floor((y - ry) * scaleY); row < Math.ceil((y + ry) * scaleY); row++) {
      const dy = ((row + 0.5) / scaleY - y) / ry;
      if (Math.abs(dy) >= 1) continue;
      const halfWidth = rx * Math.sqrt(1 - dy * dy);
      const start = row * stride + 1 + Math.floor((x - halfWidth) * scaleX);
      const end = row * stride + 1 + Math.ceil((x + halfWidth) * scaleX);
      pixels.fill(0, start, end);
    }
  };
  drawRasterScore(pageIndex, rectangle, oval);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8-bit grayscale.
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND'),
  ]);
}

export async function generateScannedProbePdf({ pageCount = 10, width = 1587, height = 2245 } = {}) {
  positiveInteger(width, 'width');
  positiveInteger(height, 'height');
  const doc = await createProbe('Scanned music notation probe', pageCount);
  let sharp;
  try {
    ({ default: sharp } = await import('sharp'));
  } catch { /* The built-in grayscale PNG encoder can run without native dependencies. */ }
  for (let i = 0; i < pageCount; i++) {
    let png;
    if (sharp) {
      try {
        png = await sharp(scoreSvg(i, width, height)).png().toBuffer();
      } catch {
        sharp = undefined;
      }
    }
    const image = await doc.embedPng(png ?? rasterPng(i, width, height));
    const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    page.drawImage(image, { x: 0, y: 0, width: PAGE_WIDTH, height: PAGE_HEIGHT });
  }
  return doc.save();
}

async function main() {
  const { values } = parseArgs({
    options: { 'out-dir': { type: 'string', default: 'testdata/probe3' } },
  });
  const outDir = resolve(values['out-dir']);
  const [vector, scanned] = await Promise.all([generateVectorProbePdf(), generateScannedProbePdf()]);
  await mkdir(outDir, { recursive: true });
  await Promise.all([
    writeFile(join(outDir, 'probe-vector-10p.pdf'), vector),
    writeFile(join(outDir, 'probe-scanned-10p.pdf'), scanned),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
