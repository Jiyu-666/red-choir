/**
 * 演奏计划与简谱映射测试：手工预期值，不由被测解析器生成答案。
 * 预期来源：public/choir/demo.musicxml 的手工读谱（90→72 BPM 全长 12 秒）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const { getDemoSongById } = require('../../miniprogram/data/songs.js');
const { songFromMusicXml, confirmMapping } = require('../../miniprogram/utils/songmodel.js');
const {
  buildImportedPlan,
  derivedDocOf,
  effectiveBpmAt,
  tempoEventsInMeasure,
} = require('../../miniprogram/utils/songplan.js');
const { midiToJianpu } = require('../../miniprogram/subpackages/score/utils/notedisplay.js');
const { midiPitch, TempoClock } = require('../../miniprogram/vendor/performance.js');
const {
  RELEASE,
  buildPianoEvents,
  noteWindow,
  requiredSampleKeys,
} = require('../../miniprogram/utils/piano-schedule.js');

test('音名→MIDI：手工预期（C4=60 为中音 do）', () => {
  assert.equal(midiPitch({ step: 'C', octave: 5, alter: 0 }), 72);
  assert.equal(midiPitch({ step: 'G', octave: 4, alter: 0 }), 67);
  assert.equal(midiPitch({ step: 'E', octave: 4, alter: 0 }), 64);
  assert.equal(midiPitch({ step: 'B', octave: 3, alter: 0 }), 59);
  assert.equal(midiPitch({ step: 'C', octave: 3, alter: 0 }), 48);
  assert.equal(midiPitch({ step: 'G', octave: 2, alter: 0 }), 43);
});

test('小程序内置谱与网页使用同一份 MusicXML', () => {
  const publicXml = readFileSync(path.join(__dirname, '../../public/choir/demo.musicxml'), 'utf8');
  assert.equal(getDemoSongById('demo-satb-warmup').xml, publicXml);
});

test('拍→秒：90→72 BPM 分段积分，全长 12 秒', () => {
  for (const role of ['S', 'A', 'T', 'B']) {
    const plan = buildImportedPlan(getDemoSongById('demo-satb-warmup'), role);
    const clock = new TempoClock(plan.tempos);
    assert.ok(Math.abs(clock.secondsAt(8) - 8 * 60 / 90) < 1e-9);
    assert.ok(Math.abs(clock.secondsAt(16) - (8 * 60 / 90 + 8 * 60 / 72)) < 1e-9);
    assert.ok(Math.abs(plan.durationSeconds - 12) < 1e-9, `${role} duration ${plan.durationSeconds}`);
    assert.equal(plan.notes.length, 13); // 12 个四分 + 1 个全音符
    assert.equal(plan.notes[12].beats, 4);
  }
});

test('四声部旋律与手工读谱一致', () => {
  const expected = {
    S: [72, 74, 76, 79, 77, 76, 74, 72, 74, 76, 77, 74, 72],
    A: [67, 69, 72, 72, 69, 67, 67, 64, 65, 67, 69, 65, 64],
    T: [64, 65, 67, 64, 60, 60, 59, 60, 57, 60, 62, 59, 55],
    B: [48, 53, 48, 48, 53, 48, 43, 48, 50, 48, 50, 43, 48],
  };
  for (const role of ['S', 'A', 'T', 'B']) {
    const plan = buildImportedPlan(getDemoSongById('demo-satb-warmup'), role);
    assert.deepEqual(plan.notes.map((n) => n.pitch), expected[role]);
    assert.equal(plan.firstPitch, expected[role][0]);
  }
});

test('简谱数字与八度点（C 大调，C4 为中音 1）', () => {
  assert.deepEqual(midiToJianpu(60), { digit: '1', diatonic: true, octave: 0 });
  assert.deepEqual(midiToJianpu(72), { digit: '1', diatonic: true, octave: 1 });
  assert.deepEqual(midiToJianpu(48), { digit: '1', diatonic: true, octave: -1 });
  assert.deepEqual(midiToJianpu(59), { digit: '7', diatonic: true, octave: -1 }); // B3 低于 C4，按 C 划八度带下点
  assert.deepEqual(midiToJianpu(43), { digit: '5', diatonic: true, octave: -2 });
  assert.deepEqual(midiToJianpu(67), { digit: '5', diatonic: true, octave: 0 });
});

test('小节界线：变速点落在第 3 小节开头', () => {
  const plan = buildImportedPlan(getDemoSongById('demo-satb-warmup'), 'S');
  assert.equal(plan.measures.length, 4);
  assert.ok(Math.abs(plan.measures[2].startSeconds - 8 * 60 / 90) < 1e-9);
  assert.ok(Math.abs(plan.measures[3].endSeconds - 12) < 1e-9);
});

function buildMultiTempoScoreXml({
  initialTempo = true,
  tempoOnPianoOnly = false,
  timeChanges = false,
  repeat = false,
} = {}) {
  const partList = [
    '<score-part id="P_PIANO"><part-name>Piano</part-name></score-part>',
    '<score-part id="P_S"><part-name>S</part-name></score-part>',
    '<score-part id="P_A"><part-name>A</part-name></score-part>',
    '<score-part id="P_T"><part-name>T</part-name></score-part>',
    '<score-part id="P_B"><part-name>B</part-name></score-part>',
  ];
  const tempoAt = (m, allow) => {
    if (!allow) return '';
    if (m === 1 && initialTempo) return '<sound tempo="90"/>';
    if (m === 5) return '<sound tempo="69"/>';
    if (m === 9) {
      return '<direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>108</per-minute></metronome></direction-type><sound tempo="108"/></direction>';
    }
    return '';
  };
  const parts = [
    { id: 'P_PIANO', isPiano: true, step: 'C', oct: 4 },
    { id: 'P_S', isPiano: false, step: 'C', oct: 5 },
    { id: 'P_A', isPiano: false, step: 'G', oct: 4 },
    { id: 'P_T', isPiano: false, step: 'E', oct: 4 },
    { id: 'P_B', isPiano: false, step: 'C', oct: 3 },
  ];
  const partsXml = parts.map((p) => {
    const measures = [];
    const total = repeat ? 2 : 10;
    for (let m = 1; m <= total; m++) {
      const beats = timeChanges ? (m >= 5 && m <= 8 ? 6 : (m >= 9 ? 2 : 4)) : 4;
      const beatType = timeChanges ? (m >= 5 && m <= 8 ? 8 : 4) : 4;
      const attrs = (m === 1 || (timeChanges && (m === 5 || m === 9)))
        ? `<attributes><divisions>2</divisions>${m === 1 ? '<key><fifths>0</fifths></key>' : ''}<time><beats>${beats}</beats><beat-type>${beatType}</beat-type></time></attributes>`
        : '';
      const dur = Math.round((beats * 4 / beatType) * 2);
      const putTempo = p.isPiano ? true : (!tempoOnPianoOnly && p.id === 'P_S');
      const dir = tempoAt(m, putTempo);
      const words = m === 8 ? '<direction><direction-type><words>rit.</words></direction-type></direction>' : '';
      const fermata = m === 8 ? '<notations><fermata/></notations>' : '';
      const leftBar = repeat && m === 1 ? '<barline location="left"><repeat direction="forward"/></barline>' : '';
      const rightBar = repeat && m === 2 ? '<barline location="right"><repeat direction="backward"/></barline>' : '';
      if (!p.isPiano && m <= 4 && !repeat) {
        measures.push(`<measure number="${m}">${attrs}${dir}<note><rest/><duration>${dur}</duration></note></measure>`);
      } else {
        measures.push(
          `<measure number="${m}">${attrs}${leftBar}${dir}${words}<note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>${dur}</duration>${fermata}</note>${rightBar}</measure>`,
        );
      }
    }
    return `<part id="${p.id}">${measures.join('')}</part>`;
  });
  return `<score-partwise version="3.1"><work><work-title>Multi Tempo</work-title></work><part-list>${partList.join('')}</part-list>${partsXml.join('')}</score-partwise>`;
}

function confirmSatbOverPiano(xml) {
  const m0 = songFromMusicXml(xml, {});
  const mapRole = { P_S: 'S', P_A: 'A', P_T: 'T', P_B: 'B' };
  const bindings = ['P_S', 'P_A', 'P_T', 'P_B'].map((partId) => {
    const lane = m0.lanes.find((l) => l.partId === partId);
    return { ...lane, role: mapRole[partId], name: mapRole[partId], confirmed: true };
  });
  return confirmMapping(m0, bindings);
}

test('未映射钢琴轨上的曲中变速（90→69→108）在投影后保留且不污染原谱缓存', () => {
  const xml = buildMultiTempoScoreXml({ initialTempo: true, tempoOnPianoOnly: true });
  const model = confirmSatbOverPiano(xml);
  const { source, derived } = derivedDocOf(model);
  assert.equal(source.songs[0].parts.length, 5, '原谱保留 5 轨（含 Piano）');
  assert.equal(derived.songs[0].parts.length, 4, '派生谱为规范化 SATB 4 轨');

  // m.1-4: 16 beats @ 90 = 10.6666667s; m.5-8: 16 beats @ 69 = 13.9130435s; m.9-10: 8 beats @ 108 = 4.4444444s
  const nomM5 = 16 * 60 / 90;
  const nomM9 = nomM5 + 16 * 60 / 69;
  const nomTotal = nomM9 + 8 * 60 / 108;

  for (const speed of [0.5, 0.75, 1, 1.25, 1.5]) {
    const plan = buildImportedPlan(model, 'S', speed);
    assert.equal(plan.bpmDefault, 90);
    assert.equal(plan.bpmAssumed, false);
    assert.deepEqual(plan.tempos, [
      { t: 0, bpm: 90 * speed },
      { t: 16, bpm: 69 * speed },
      { t: 32, bpm: 108 * speed },
    ]);
    assert.ok(Math.abs(plan.measures[4].startSeconds - nomM5 / speed) < 1e-7);
    assert.ok(Math.abs(plan.measures[8].startSeconds - nomM9 / speed) < 1e-7);
    assert.ok(Math.abs(plan.durationSeconds - nomTotal / speed) < 1e-7);
    assert.equal(plan.rests.length, 1);
    assert.equal(plan.rests[0].measureIndex, 0);
    assert.equal(plan.rests[0].measure, 1);
    assert.ok(Math.abs(plan.rests[0].endSeconds - nomM5 / speed) < 1e-7);
    assert.equal(plan.notes[0].measureIndex, 4);
    assert.equal(plan.notes[0].measure, 5);
    assert.equal(plan.notes[4].measureIndex, 8);
    assert.equal(plan.notes[4].measure, 9);
    assert.ok(Math.abs(plan.clicks[16].seconds - nomM5 / speed) < 1e-7);
    assert.ok(Math.abs(plan.clicks[32].seconds - nomM9 / speed) < 1e-7);

    const events = buildPianoEvents(plan, 10);
    assert.equal(events.length, plan.notes.length);
    assert.ok(Math.abs(events[0].at - (10 + nomM5 / speed)) < 1e-7);
    assert.ok(Math.abs(events[4].at - (10 + nomM9 / speed)) < 1e-7);
  }
});

test('缺谱首速度（假定 90）且变速仅在未映射钢琴轨 m.5/m.9：假定标记与中段变速同时生效', () => {
  const xml = buildMultiTempoScoreXml({ initialTempo: false, tempoOnPianoOnly: true });
  const model = confirmSatbOverPiano(xml);
  const plan = buildImportedPlan(model, 'S', 0.5);
  assert.equal(plan.bpmDefault, 90);
  assert.equal(plan.bpmAssumed, true);
  assert.deepEqual(plan.tempos, [
    { t: 0, bpm: 45 },
    { t: 16, bpm: 34.5 },
    { t: 32, bpm: 54 },
  ]);
  const expected = (16 * 60 / 90 + 16 * 60 / 69 + 8 * 60 / 108) / 0.5;
  assert.ok(Math.abs(plan.durationSeconds - expected) < 1e-7);
});

test('拍号变化（4/4→6/8→2/4）、反复 occurrence/pass 与 effectiveBpmAt/tempoEventsInMeasure 辅助函数', () => {
  const xml = buildMultiTempoScoreXml({ initialTempo: true, tempoOnPianoOnly: true, timeChanges: true });
  const model = confirmSatbOverPiano(xml);
  const plan = buildImportedPlan(model, 'S', 1.5);
  assert.deepEqual(plan.measures[4].time, { beats: 6, beatType: 8 });
  assert.deepEqual(plan.measures[8].time, { beats: 2, beatType: 4 });
  assert.equal(effectiveBpmAt(plan.tempos, 0), 135);
  assert.equal(effectiveBpmAt(plan.tempos, 16), 103.5);
  assert.equal(effectiveBpmAt(plan.tempos, 28), 162);
  assert.equal(tempoEventsInMeasure(plan.tempos, plan.measures[4].startBeat, plan.measures[4].endBeat).length, 1);
  assert.equal(tempoEventsInMeasure(plan.tempos, plan.measures[2].startBeat, plan.measures[2].endBeat).length, 0);

  // 反复记号保留 occurrence/pass 且 options.fromOccurrence/toOccurrence 转发到 compilePerformance
  const repXml = buildMultiTempoScoreXml({ initialTempo: true, tempoOnPianoOnly: true, repeat: true });
  const repModel = confirmSatbOverPiano(repXml);
  const repPlan = buildImportedPlan(repModel, 'S', 1);
  assert.equal(repPlan.measures.length, 4);
  assert.deepEqual(repPlan.measures.map((m) => [m.measure, m.occurrence, m.pass]), [
    [1, 1, 1], [2, 1, 1], [1, 2, 2], [2, 2, 2],
  ]);
  assert.deepEqual(repPlan.notes.map((n) => n.measureIndex), [0, 1, 2, 3]);

  const slicePlan = buildImportedPlan(repModel, 'S', 1, { fromOccurrence: 2, toOccurrence: 3 });
  assert.equal(slicePlan.measures.length, 2);
  assert.equal(slicePlan.notes.length, 2);
  assert.equal(slicePlan.notes[0].measureIndex, 0);
});

test('piano-schedule：导出 RELEASE=0.18，休止符或无效音符安全跳过且不凭空造音', () => {
  assert.equal(RELEASE, 0.18);
  assert.equal(noteWindow({ rest: true, pitch: null, startSeconds: 0, endSeconds: 1 }, 0, 2, 3), null);
  assert.deepEqual(requiredSampleKeys([{ rest: true, pitch: null }, { pitch: 60 }], [48, 60, 72]), [60]);
  assert.deepEqual(buildPianoEvents({ notes: [] }, 5), []);
});

test('真实谱面 雨后轻风有香.musicxml（若存在）：P1 速度 82 BPM 在投影与缩放后不丢失', () => {
  const fixturePath = path.join(__dirname, '../../testdata/choir/雨后轻风有香.musicxml');
  if (!existsSync(fixturePath)) return;
  const xml = readFileSync(fixturePath, 'utf8');
  const m0 = songFromMusicXml(xml, {});
  assert.equal(m0.meta.bpmDefault, 82);
  assert.equal(m0.meta.bpmAssumed, false);
  // 故意只映射 P2 到全部四声部（允许齐唱），验证未映射 P1 上的 82 BPM 仍被保留
  const p2Lane = m0.lanes.find((l) => l.partId === 'P2');
  assert.ok(p2Lane);
  const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
    ...p2Lane, role, name: role, confirmed: true, allowUnison: true,
  }));
  const model = confirmMapping(m0, bindings);
  const pHalf = buildImportedPlan(model, 'S', 0.5);
  const pFast = buildImportedPlan(model, 'S', 1.5);
  assert.equal(pHalf.bpmDefault, 82);
  assert.equal(pHalf.bpmAssumed, false);
  assert.equal(pHalf.tempos[0].bpm, 41);
  assert.equal(pFast.tempos[0].bpm, 123);
  assert.ok(Math.abs(pHalf.durationSeconds / pFast.durationSeconds - 3) < 1e-6);
});
