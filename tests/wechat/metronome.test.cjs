/**
 * 节拍器与速度联动回归：数值必须与网页端 transport.ts 的语义一致，
 * 且导入曲（vendor compilePerformance）与内置曲走同一套拍点生成。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const {
  countInInfo, speedForBpm, clampBpm, effectiveBpmRange, clampPracticeBpm, ClickFeed,
  LOOKAHEAD_SECONDS, BPM_MIN, BPM_MAX, isCompound,
} = require(path.join(MP, 'subpackages', 'practice', 'utils', 'metronome.js'));
const { getDemoSongById } = require(path.join(MP, 'data', 'songs.js'));
const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
const { buildImportedPlan } = require(path.join(MP, 'utils', 'songplan.js'));
const { TempoClock } = require(path.join(MP, 'vendor', 'performance.js'));

const DEMO = getDemoSongById('demo-satb-warmup');

test('4/4 90BPM 预备拍：4 拍、每拍 2/3 秒（与 transport.countIn 一致）', () => {
  const plan = buildImportedPlan(DEMO, 'S');
  const info = countInInfo(plan, 0);
  assert.equal(info.count, 4);
  assert.equal(info.compound, false);
  assert.ok(Math.abs(info.step - 2 / 3) < 1e-9);
  assert.equal(info.bpm, 90);
});

test('复拍子 6/8：按三大拍预备，每拍为附点四分', () => {
  assert.equal(isCompound(6, 8), true);
  assert.equal(isCompound(4, 4), false);
  const plan = { tempos: [{ t: 0, bpm: 90 }], measures: [{ startSeconds: 0, endSeconds: 2, startBeat: 0, beats: 6, beatType: 8 }], beatsPerMeasure: 6, beatType: 8 };
  const info = countInInfo(plan, 0);
  assert.equal(info.count, 2);
  assert.equal(info.compound, true);
  assert.ok(Math.abs(info.step - 1.0) < 1e-9, '1.5 × 60/90 = 1.0 秒');
});

test('BPM 倍率：120→60 时计划时长翻倍，tempos 与秒线同源', () => {
  const p1 = buildImportedPlan(DEMO, 'S', 1);
  const p2 = buildImportedPlan(DEMO, 'S', 0.5);
  assert.equal(p2.tempos[0].bpm, p1.tempos[0].bpm * 0.5);
  assert.ok(Math.abs(p2.durationSeconds - p1.durationSeconds * 2) < 1e-6);
  for (const n of p2.notes) {
    const orig = p1.notes.find((x) => x.key === n.key);
    assert.ok(Math.abs(n.startSeconds - orig.startSeconds * 2) < 1e-6);
  }
  assert.equal(speedForBpm(120, 60), 0.5);
  assert.equal(speedForBpm(120, 600), 3, '速度倍率夹到 compilePerformance 上限');
  assert.equal(clampBpm(1), BPM_MIN);
  assert.equal(clampBpm(9999), BPM_MAX);
  assert.equal(clampBpm('abc'), 90);
});

test('导入曲变速：vendor 秒线与有效 BPM 同时缩放（不另写简化算法）', () => {
  const xml = fs.readFileSync(path.join(ROOT, 'tests/choir/fixtures/satb.musicxml'), 'utf8');
  const m0 = songFromMusicXml(xml, {});
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = m0.lanes.find((l) => l.partId === role) || m0.lanes[['S', 'A', 'T', 'B'].indexOf(role)];
    return Object.assign({}, lane, { role, name: role, confirmed: true });
  });
  const model = confirmMapping(m0, bindings);
  const p1 = buildImportedPlan(model, 'S', 1);
  const p2 = buildImportedPlan(model, 'S', 0.5);
  assert.ok(Math.abs(p2.durationSeconds - p1.durationSeconds * 2) < 1e-6);
  assert.ok(Math.abs(p2.tempos[0].bpm - p1.tempos[0].bpm * 0.5) < 1e-9);
  assert.ok(Math.abs(p2.clicks[0].seconds - p1.clicks[0].seconds * 2) < 1e-9);
});

test('示例曲节拍点：小节强拍与分段变速秒线', () => {
  const { clicks } = buildImportedPlan(DEMO, 'S');
  assert.equal(clicks.length, 16);
  assert.equal(clicks[0].seconds, 0);
  assert.equal(clicks[0].down, true);
  assert.equal(clicks[1].down, false);
  // 示例曲 90→72 BPM：跨段后秒线不能按首段 BPM 线性外推
  assert.equal(clicks[8].down, true);
  assert.ok(Math.abs(clicks[9].seconds - (8 * 60 / 90 + 60 / 72)) < 1e-9);
});

test('ClickFeed：200ms 前瞻只调度窗口内拍点，reset 不重放已过的拍', () => {
  const clicks = [
    { seconds: 0, down: true }, { seconds: 0.5, down: false },
    { seconds: 1.0, down: false }, { seconds: 1.5, down: false },
  ];
  let now = 10; // now() 必须返回音频绝对时钟（与 base 同一时基）
  const emitted = [];
  const feed = new ClickFeed(clicks, {
    base: 10,
    now: () => now,
    emit: (at) => emitted.push(at),
    lookahead: LOOKAHEAD_SECONDS,
  });
  // horizon=10.2 → 只有拍点 10.0 落进窗口
  assert.equal(feed.feed(), 1);
  assert.deepEqual(emitted, [10]);
  now = 10.5; // horizon=10.7 → 10.5 也应被调度
  assert.equal(feed.feed(), 1);
  assert.deepEqual(emitted, [10, 10.5]);
  feed.reset(1.5);
  now = 11.4; // 从 1.5 继续，horizon=11.6 → 调度 11.5
  assert.ok(feed.feed() >= 1);
  assert.ok(emitted.includes(11.5));
  assert.equal(feed.done, true);
});

test('ClickFeed 拒绝非有限 base（如 NaN），undefined 时默认 0', () => {
  const defaultFeed = new ClickFeed([]);
  assert.equal(defaultFeed.base, 0);
  const undefFeed = new ClickFeed([], { base: undefined });
  assert.equal(undefFeed.base, 0);
  assert.throws(() => new ClickFeed([], { base: NaN }), TypeError);
  assert.throws(() => new ClickFeed([], { base: Infinity }), TypeError);
  assert.throws(() => new ClickFeed([], { base: '10' }), TypeError);
});

test('countInInfo 与 ClickFeed 跨曲中变速和拍号切换边界保持对齐（0.5x..1.5x）', () => {
  const xml = `
    <score-partwise version="3.1">
      <part-list>
        <score-part id="S"><part-name>S</part-name></score-part>
        <score-part id="A"><part-name>A</part-name></score-part>
        <score-part id="T"><part-name>T</part-name></score-part>
        <score-part id="B"><part-name>B</part-name></score-part>
      </part-list>
      ${['S', 'A', 'T', 'B'].map((id) => `
        <part id="${id}">
          <measure number="1">
            <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
            ${id === 'S' ? '<sound tempo="90"/>' : ''}
            <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>
          </measure>
          <measure number="2">
            <attributes><time><beats>6</beats><beat-type>8</beat-type></time></attributes>
            ${id === 'S' ? '<sound tempo="69"/>' : ''}
            <note><pitch><step>D</step><octave>4</octave></pitch><duration>3</duration></note>
          </measure>
          <measure number="3">
            <attributes><time><beats>2</beats><beat-type>4</beat-type></time></attributes>
            ${id === 'S' ? '<sound tempo="108"/>' : ''}
            <note><pitch><step>E</step><octave>4</octave></pitch><duration>2</duration></note>
          </measure>
        </part>`).join('')}
    </score-partwise>`;
  const m0 = songFromMusicXml(xml, {});
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = m0.lanes.find((l) => l.partId === role);
    return { ...lane, role, name: role, confirmed: true };
  });
  const model = confirmMapping(m0, bindings);

  for (const speed of [0.5, 0.75, 1.25, 1.5]) {
    const plan = buildImportedPlan(model, 'S', speed);
    const m2Start = plan.measures[1].startSeconds;
    const m3Start = plan.measures[2].startSeconds;
    const ci1 = countInInfo(plan, 0);
    const ci2 = countInInfo(plan, m2Start);
    const ci3 = countInInfo(plan, m3Start);

    assert.equal(ci1.count, 4);
    assert.ok(Math.abs(ci1.step - (60 / (90 * speed))) < 1e-9);
    assert.equal(ci2.count, 2);
    assert.equal(ci2.compound, true);
    assert.ok(Math.abs(ci2.step - (1.5 * 60 / (69 * speed))) < 1e-9);
    assert.equal(ci3.count, 2);
    assert.equal(ci3.compound, false);
    assert.ok(Math.abs(ci3.step - (60 / (108 * speed))) < 1e-9);

    // 边界保护：NaN fromSeconds 与空 tempos
    assert.equal(countInInfo(plan, NaN).count, 4);
    assert.equal(countInInfo({ tempos: [], beatsPerMeasure: 4, beatType: 4 }, 0).bpm, 90);

    // ClickFeed 全程排程与 TempoClock 对齐
    let now = 5;
    const emitted = [];
    const feed = new ClickFeed(plan.clicks, {
      base: 5,
      now: () => now,
      emit: (at, click) => emitted.push({ at, down: click.down }),
      lookahead: LOOKAHEAD_SECONDS,
    });
    while (!feed.done) {
      feed.feed();
      now += 0.1;
    }
    const clock = new TempoClock(plan.tempos, 1);
    assert.equal(emitted.length, 4 + 2 + 2);
    assert.ok(Math.abs(emitted[4].at - (5 + clock.secondsAt(4))) < 1e-9);
    assert.ok(Math.abs(emitted[5].at - (5 + clock.secondsAt(5.5))) < 1e-9);
    assert.ok(Math.abs(emitted[6].at - (5 + clock.secondsAt(7))) < 1e-9);

    // 从第 2 小节起点 reset 后仅触发后续拍点
    const resumed = [];
    const feedFromM2 = new ClickFeed(plan.clicks, {
      base: 20 - m2Start,
      now: () => 20,
      emit: (at) => resumed.push(at),
      lookahead: 100,
    });
    feedFromM2.reset(m2Start);
    feedFromM2.feed();
    assert.equal(resumed.length, 4);
    assert.ok(Math.abs(resumed[0] - 20) < 1e-9);
  }
});

test('effectiveBpmRange 与 clampPracticeBpm 保证 UI BPM 与 speedForBpm([0.25,3]) 一致', () => {
  assert.deepEqual(effectiveBpmRange(45), { min: 40, max: 135 });
  assert.deepEqual(effectiveBpmRange(200), { min: 50, max: 208 });
  assert.deepEqual(effectiveBpmRange(32), { min: 40, max: 96 });
  assert.equal(clampPracticeBpm(45, 200), 135);
  assert.equal(clampPracticeBpm(200, 40), 50);
  assert.equal(clampPracticeBpm(82.5, 82.5), 83);
  assert.equal(clampPracticeBpm(90, NaN), 90);
});
