/**
 * 钢琴采样调度数学（纯逻辑、node 可测），数值与网页端 src/choir/piano.ts 一致。
 * wx 音频节点封装在 utils/piano.js；本文件不引用任何 wx API。
 */
const SAMPLE_RATE = 44100;
const ATTACK = 0.005;
const RELEASE = 0.18;
const LEVEL = 0.78;
const ACCOMPANIMENT_GAIN = 0.50;

/** 采样包络：线性起音、尾部线性释音。 */
function envelope(age, duration) {
  const attackLevel = Math.max(0, Math.min(1, Math.min(age, duration) / ATTACK));
  if (age <= duration) return attackLevel;
  return attackLevel * Math.max(0, (duration + RELEASE - age) / RELEASE);
}

/**
 * 计算某音符在 [from, to) 时间窗内的采样播放片段。
 * 与网页端 schedulePianoNote 同式：start 取窗内较晚者，end 受音符尾、释音尾、
 * 采样长度三者约束；age 保留「已从音符起点过去多久」，保证跨 20s 分块时
 * 采样位置与包络连续、不重新触发起音。
 */
function noteWindow(note, from, to, bufferDuration) {
  if (
    !note
    || note.rest
    || note.pitch === null
    || note.pitch === undefined
    || !Number.isFinite(note.pitch)
    || !Number.isFinite(note.startSeconds)
    || !Number.isFinite(note.endSeconds)
    || !Number.isFinite(bufferDuration)
    || bufferDuration <= 0
  ) {
    return null;
  }
  const start = Math.max(from, note.startSeconds);
  const end = Math.min(to, note.endSeconds + RELEASE, note.startSeconds + bufferDuration);
  if (end <= start) return null;
  const age = start - note.startSeconds;
  const duration = note.endSeconds - note.startSeconds;
  const velocity = note.velocity === undefined ? 100 : note.velocity;
  const gain = LEVEL * velocity / 127;
  return {
    start,
    end,
    age,
    duration,
    playDuration: end - start,
    gain,
    startGain: envelope(age, duration) * gain,
    attackGain: envelope(Math.min(ATTACK, duration), duration) * gain,
  };
}

/** 增益自动化点（相对本次调度起点，秒）。供 wx 层 setValueAtTime/linearRampToValueAtTime。 */
function gainPoints(win) {
  const points = [{ at: 0, value: win.startGain, ramp: 'set' }];
  if (win.age < Math.min(ATTACK, win.duration)) {
    points.push({
      at: Math.min(ATTACK, win.duration) - win.age,
      value: win.attackGain,
      ramp: 'linear',
    });
  }
  const noteEndRel = win.duration - win.age;
  if (noteEndRel > 0 && win.duration > ATTACK) {
    points.push({ at: noteEndRel, value: envelope(win.duration, win.duration) * win.gain, ramp: 'set' });
  }
  const releaseRel = win.duration + RELEASE - win.age;
  if (releaseRel <= win.playDuration) {
    points.push({ at: releaseRel, value: 0, ramp: 'linear' });
  } else if (win.playDuration > noteEndRel) {
    points.push({
      at: win.playDuration,
      value: envelope(win.age + win.playDuration, win.duration) * win.gain,
      ramp: 'linear',
    });
  }
  return points.filter((p, i) => i === 0 || p.at >= points[i - 1].at);
}

/** 最近可用采样键；keys 为 MIDI 音高数组。 */
function chooseSampleKey(midi, keys) {
  if (!keys || !keys.length) return null;
  let best = keys[0];
  let distance = Math.abs(midi - best);
  for (const key of keys) {
    const d = Math.abs(midi - key);
    if (d < distance) { best = key; distance = d; }
  }
  return best;
}

/** 用 playbackRate 把采样键移到目标音高（每半音 2^(1/12)）。 */
function playbackRateFor(midi, sampleKey) {
  return Math.pow(2, (midi - sampleKey) / 12);
}

/** 本次演奏实际需要的采样键集合（裁剪后只解码用到的键，省内存）。 */
function requiredSampleKeys(notes, keys) {
  if (!Array.isArray(notes) || !notes.length) return [];
  const out = new Set();
  for (const note of notes) {
    if (!note || note.rest || !Number.isFinite(note.pitch)) continue;
    const key = chooseSampleKey(note.pitch, keys);
    if (key !== null) out.add(key);
  }
  return Array.from(out).sort((a, b) => a - b);
}

/** 含释音尾的钢琴总时长。 */
function pianoDuration(plan) {
  if (!plan) return 0;
  const base = Number.isFinite(plan.durationSeconds) ? plan.durationSeconds : 0;
  return (plan.notes || []).reduce(
    (end, n) => (n && Number.isFinite(n.endSeconds) ? Math.max(end, n.endSeconds + RELEASE) : end),
    base,
  );
}

/**
 * 从已缩放的 PerformancePlan 生成纯钢琴调度事件（绝不凭空捏造休止期音高）。
 */
function buildPianoEvents(plan, baseAt) {
  if (!plan || !Array.isArray(plan.notes) || !plan.notes.length) return [];
  const base = baseAt === undefined ? 0 : baseAt;
  if (typeof base !== 'number' || !Number.isFinite(base)) {
    throw new TypeError('buildPianoEvents baseAt must be a finite number');
  }
  const events = [];
  for (const note of plan.notes) {
    if (!note || note.rest || !Number.isFinite(note.pitch)) continue;
    if (!Number.isFinite(note.startSeconds) || !Number.isFinite(note.endSeconds)) continue;
    events.push({
      key: note.key,
      pitch: note.pitch,
      velocity: note.velocity === undefined ? 100 : note.velocity,
      startSeconds: note.startSeconds,
      endSeconds: note.endSeconds,
      at: base + note.startSeconds,
      measureIndex: note.measureIndex,
      measure: note.measure,
    });
  }
  return events;
}

/** 按统一时间基调度单个计划音符（休止/无效音符安全跳过）。 */
function schedulePlanNote(scheduleFn, note, baseAt) {
  if (typeof scheduleFn !== 'function') return null;
  if (!note || note.rest || !Number.isFinite(note.pitch)) return null;
  if (!Number.isFinite(baseAt)) return null;
  return scheduleFn(note, baseAt);
}

module.exports = {
  SAMPLE_RATE,
  ATTACK,
  RELEASE,
  LEVEL,
  ACCOMPANIMENT_GAIN,
  envelope,
  noteWindow,
  gainPoints,
  chooseSampleKey,
  playbackRateFor,
  requiredSampleKeys,
  pianoDuration,
  buildPianoEvents,
  schedulePlanNote,
};
