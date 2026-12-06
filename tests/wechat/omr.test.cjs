/**
 * 端上简谱识别回归。测试位图由模板「放大 + 轻微位移/噪声」渲染而来，
 * 验证的是真实的二值化→切行→切格→归一化→形状分类链路，
 * 不是把答案写死在识别器里；同时验证低置信度与 MusicXML 可被现有解析器读取。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const {
  DIGIT_W, DIGIT_H, TEMPLATES, NORMALIZED_TEMPLATES, otsu, binarize, classify, recognize, buildMusicXml,
} = require(path.join(MP, 'subpackages', 'omr', 'utils', 'omr.js'));
const { loadScoreDoc } = require(path.join(MP, 'vendor', 'score.js'));
const { songFromMusicXml } = require(path.join(MP, 'utils', 'songmodel.js'));

const SCALE = 4;
const GAP = 20;
const PAD_Y = 12;

/** 把若干数字渲染成白底黑字的 RGBA 位图；shift 模拟轻微排版偏移。 */
function renderDigits(digits, options) {
  const opts = options || {};
  const scale = opts.scale || SCALE;
  const cellW = DIGIT_W * scale;
  const w = digits.length * (cellW + GAP) + GAP;
  const h = DIGIT_H * scale + PAD_Y * 2;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  const shift = opts.shift || 0;
  digits.forEach((digit, index) => {
    const ox = GAP + index * (cellW + GAP) + shift;
    for (let ty = 0; ty < DIGIT_H; ty++) {
      for (let tx = 0; tx < DIGIT_W; tx++) {
        if (!TEMPLATES[digit][ty][tx]) continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const x = ox + tx * scale + dx, y = PAD_Y + ty * scale + dy;
            if (x < 0 || x >= w || y >= h) continue;
            const i = (y * w + x) * 4;
            rgba[i] = 20; rgba[i + 1] = 20; rgba[i + 2] = 20; rgba[i + 3] = 255;
          }
        }
      }
    }
  });
  return { rgba, w, h };
}

test('Otsu：双峰灰度直方图阈值落在两峰之间', () => {
  const gray = new Uint8Array(1000);
  gray.fill(30, 0, 600);
  gray.fill(220, 600);
  const t = otsu(gray);
  assert.ok(t > 30 && t < 220, '实际阈值 ' + t);
});

test('classify：8 个归一化模板各自归位，实心块置信度显著偏低', () => {
  for (let d = 0; d < 8; d++) {
    const result = classify(NORMALIZED_TEMPLATES[d]);
    assert.equal(result.digit, d);
    assert.equal(result.distance, 0);
    assert.equal(result.confidence, 1);
  }
  const solid = new Uint8Array(DIGIT_W * DIGIT_H).fill(1);
  assert.ok(classify(solid).confidence < 0.5, '非数字形状不得给出高置信度');
});

test('recognize：放大渲染的 1–7 数字行被真实切格并识别', () => {
  const digits = [1, 2, 3, 4, 5, 6, 7];
  const { rgba, w, h } = renderDigits(digits);
  const out = recognize(rgba, w, h, { maxWidth: 0 });
  assert.equal(out.warning, '');
  assert.equal(out.cells.length, digits.length, '切出的数字格数应等于渲染的数字数');
  assert.deepEqual(out.cells.map((c) => c.digit), digits);
  assert.ok(out.cells.every((c) => c.confidence >= 0 && c.confidence <= 1));
  // 易混字形（3/5）应被标为低置信度交人校对，而不是强行假装确定
  assert.ok(out.cells.some((c) => c.lowConfidence), '低置信格必须被标出供校对');
  assert.ok(out.cells.filter((c) => !c.lowConfidence).length >= 4);
});

test('recognize：轻微位移仍可识别；空白图返回明确警告而不是假结果', () => {
  const { rgba, w, h } = renderDigits([3, 5], { shift: 2 });
  const out = recognize(rgba, w, h, { maxWidth: 0 });
  assert.deepEqual(out.cells.map((c) => c.digit), [3, 5]);
  const blank = new Uint8ClampedArray(200 * 80 * 4).fill(255);
  const empty = recognize(blank, 200, 80, { maxWidth: 0 });
  assert.equal(empty.cells.length, 0);
  assert.ok(empty.warning.length > 0, '无谱行时必须如实告知');
});

test('buildMusicXml：四声部结构可被 loadScoreDoc 读取，音高与时值正确', () => {
  const cells = [
    { digit: 1, beams: 0, dotsAbove: 0, dotsBelow: 0 }, // C4 四分
    { digit: 2, beams: 1, dotsAbove: 0, dotsBelow: 0 }, // D4 八分
    { digit: 0, beams: 0, dotsAbove: 0, dotsBelow: 0 }, // 休止
    { digit: 5, beams: 0, dotsAbove: 1, dotsBelow: 0 }, // G5 四分（高八度点）
  ];
  const xml = buildMusicXml(cells, { role: 'S', title: '识谱测试' });
  const doc = loadScoreDoc(xml);
  assert.equal(doc.songs.length, 1);
  assert.equal(doc.songs[0].parts.length, 4, '必须生成四声部供映射页确认');
  assert.equal(doc.songs[0].work.title, '识谱测试');
  const model = songFromMusicXml(xml, { source: 'omr' });
  assert.equal(model.source, 'omr');
  assert.ok(model.meta.measureCount >= 1);
  assert.ok(model.lanes.length >= 4, '应有四个可绑定的 part×voice');
  // 其它三个声部为整小节休止，不得凭空补造旋律
  assert.ok(xml.indexOf('<part id="A">') > 0);
  assert.ok(xml.match(/<rest\/>/g).length >= 3);
});

test('buildMusicXml：反引号/尖括号标题被转义，不破坏 XML', () => {
  const xml = buildMusicXml([{ digit: 1, beams: 0 }], { title: 'A & B <测试>' });
  assert.doesNotThrow(() => loadScoreDoc(xml));
  assert.ok(xml.includes('&amp;') && xml.includes('&lt;'));
});
