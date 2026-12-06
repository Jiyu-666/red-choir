/**
 * MusicXML 歌曲 → 练唱视图模型：把 vendor 的 PerformancePlan 适配成练唱页所需结构。
 * 纯逻辑、node 可测。
 *
 * 时间线、反复、变速、拍秒换算全部来自网页端 compilePerformance（vendor），
 * 本文件只做「视图层取值」：measure 归属、简谱度数（网页端解析时已按调号填好
 * degree，这里原样取用，不在小程序端重算）、简谱时值形状（jianpuShape）。
 *
 * 输出结构：
 * {
 *   role, speed, bpmDefault, bpmAssumed, beatsPerMeasure, measureCount,
 *   tempos: [{t, bpm}], durationSeconds, firstPitch,
 *   measures: [{measure, startBeat, endBeat, startSeconds, endSeconds, beats}],
 *   notes: [{key, pitch, startBeat, beats, startSeconds, endSeconds, measure,
 *            degree: {number, octaveShift, accidental?} | null,
 *            shape: {beams, dots, sustains}}]
 * }
 */

const { loadScoreDoc, applySolfegeMode, describeNoteSolfege } = require('../vendor/score.js');
const { suggestBindings } = require('./mapping-suggest.js');
const {
  compileAccompanimentPlan,
  compilePerformance,
  projectChoir,
  tempoEventsOfDoc,
  TempoClock,
  jianpuShape,
  nominalQuarters,
  ROLES,
} = require('../vendor/performance.js');

// 只缓存「原谱解析结果」：同一 XML 文本解析结果不变，可跨映射复用。
// 派生谱绝不缓存——同一份 XML 换声部分配后必须按当前映射重新投影，
// 否则旧派生谱会让新分配仍唱旧旋律、还会放行对不上号的无效映射（WX-01 缺陷 1）。
const docCache = new Map(); // revision -> 解析后的原谱 ScoreDoc

/**
 * 保留原谱中被 projectChoir 丢弃的未映射声部（例如 Piano 第 1 轨）上的数字速度标记。
 * 绝不修改 cached source；仅把缺失的速度事件注入到当前新生成的 derived.parts[0]。
 */
function preserveSourceTempos(source, derived) {
  const sourceSong = source && source.songs && source.songs[0];
  const derivedSong = derived && derived.songs && derived.songs[0];
  if (!sourceSong || !derivedSong || !derivedSong.parts || !derivedSong.parts.length) return;
  const sourceTempos = tempoEventsOfDoc(sourceSong);
  const derivedTempos = tempoEventsOfDoc(derivedSong);
  const hasSameEvent = (list, ev) => list.some(
    (t) => t.measure === ev.measure && Math.abs(t.beat - ev.beat) < 1e-6,
  );
  const targetPart = derivedSong.parts[0];
  const divByMeasure = [];
  let div = (targetPart.measures[0] && targetPart.measures[0].attrs && targetPart.measures[0].attrs.divisions) || 1;
  for (let i = 0; i < targetPart.measures.length; i++) {
    const m = targetPart.measures[i];
    if (m.attrs && m.attrs.divisions) div = m.attrs.divisions;
    divByMeasure.push(div);
  }
  for (const ev of sourceTempos) {
    if (hasSameEvent(derivedTempos, ev)) continue;
    const m = targetPart.measures[ev.measure];
    if (!m) continue;
    const rawOnset = ev.beat * divByMeasure[ev.measure];
    const onset = Math.abs(rawOnset - Math.round(rawOnset)) < 1e-6 ? Math.round(rawOnset) : rawOnset;
    if (!m.directions) m.directions = [];
    m.directions.push({
      type: 'sound',
      staff: 1,
      voice: 1,
      onset,
      afterElements: 0,
      sound: { tempo: ev.bpm },
    });
    derivedTempos.push(ev);
  }
}

function sourceDocOf(model) {
  let source = docCache.get(model.revision);
  if (!source) {
    source = loadScoreDoc(model.xml);
    docCache.set(model.revision, source);
  }
  return source;
}

function derivedDocOf(model, options) {
  if (!model.mapping) throw new Error('声部映射未确认');
  const draftPreview = options && options.allowDraft === true;
  if (!draftPreview && model.meta && model.meta.reviewStatus === 'draft') {
    throw new Error('草稿谱面尚未完成校对');
  }
  const source = sourceDocOf(model);
  const proj = projectChoir(source, model.mapping, model.revision, { draftPreview });
  if (!proj.doc) {
    const codes = proj.issues.map((i) => i.code).join(', ');
    throw new Error('声部映射无效：' + codes);
  }
  preserveSourceTempos(source, proj.doc);
  return { source, derived: proj.doc, issues: proj.issues };
}

const suggestedPianoParts = new WeakMap();

function pianoPartIdsOf(model, source = sourceDocOf(model)) {
  const explicit = model.meta?.pianoPartIds ?? model.mapping?.pianoPartIds;
  if (!suggestedPianoParts.has(source) && !Array.isArray(explicit)) {
    suggestedPianoParts.set(source, suggestBindings(source).pianoPartIds);
  }
  const boundParts = new Set((model.mapping?.bindings || []).map((binding) => binding.partId));
  return [...new Set(Array.isArray(explicit) ? explicit : suggestedPianoParts.get(source))]
    .filter((id) => !boundParts.has(id) && source.songs[0].parts.some((part) => part.id === id));
}

function buildAccompanimentPlan(model, speedOrOptions = 1) {
  const { speed, semitoneTranspose, fromOccurrence, toOccurrence } = typeof speedOrOptions === 'number'
    ? { speed: speedOrOptions } : speedOrOptions;
  const source = sourceDocOf(model);
  const pianoPartIds = pianoPartIdsOf(model, source);
  return pianoPartIds.length ? compileAccompanimentPlan(source, model.revision, pianoPartIds, { speed, semitoneTranspose, fromOccurrence, toOccurrence }) : null;
}

/** 查询给定拍位（或默认 0 拍）下的有效 BPM。 */
function effectiveBpmAt(tempos, beat) {
  if (!Array.isArray(tempos) || !tempos.length) return 90;
  const target = Number.isFinite(beat) ? beat : 0;
  let bpm = Number.isFinite(tempos[0].bpm) && tempos[0].bpm > 0 ? tempos[0].bpm : 90;
  for (const t of tempos) {
    if (t && Number.isFinite(t.t) && t.t <= target + 1e-9 && Number.isFinite(t.bpm) && t.bpm > 0) {
      bpm = t.bpm;
    }
  }
  return bpm;
}

/** 查询落在 [startBeat, endBeat) 区间内的速度事件（按拍位升序）。 */
function tempoEventsInMeasure(tempos, startBeat, endBeat) {
  if (!Array.isArray(tempos) || !tempos.length) return [];
  const lo = Number.isFinite(startBeat) ? startBeat : 0;
  const hi = Number.isFinite(endBeat) ? endBeat : Infinity;
  return tempos.filter(
    (t) => t && Number.isFinite(t.t) && t.t >= lo - 1e-9 && t.t < hi - 1e-9,
  );
}

function findMeasureIndexByBeat(measures, beat) {
  if (!measures.length) return 0;
  let lo = 0;
  let hi = measures.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measures[mid].startBeat <= beat + 1e-9) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function findMeasureIndexBySeconds(measures, seconds) {
  if (!measures.length) return 0;
  let lo = 0;
  let hi = measures.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measures[mid].startSeconds <= seconds + 1e-9) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** 元素 id → chord 索引（指定角色声部）。 */
function chordIndex(derived, role) {
  const partIndex = ROLES.indexOf(role);
  const part = derived.songs[0].parts[partIndex];
  const map = new Map();
  let divisions = 1;
  for (const m of part.measures) {
    if (m.attrs && m.attrs.divisions) divisions = m.attrs.divisions;
    for (const e of m.elements) {
      if (e.kind === 'chord' && e.id !== undefined) {
        map.set(e.id, { chord: e, divisions });
      }
    }
  }
  return map;
}

/**
 * 构建某角色的练唱视图模型。
 * @param model 内部歌曲模型（mapping 已确认）
 * @param role 'S'|'A'|'T'|'B'
 * @param speed 速度倍率（= 用户 BPM / 谱面基准 BPM），默认 1
 */
function buildImportedPlan(model, role, speed, options) {
  const opts = options || {};
  const { source, derived } = derivedDocOf(model, opts);
  const compileOpts = { role, speed: speed || 1 };
  if (opts.semitoneTranspose !== undefined) compileOpts.semitoneTranspose = opts.semitoneTranspose;
  if (opts.octave !== undefined) compileOpts.octave = opts.octave;
  if (opts.fromOccurrence !== undefined) compileOpts.fromOccurrence = opts.fromOccurrence;
  if (opts.toOccurrence !== undefined) compileOpts.toOccurrence = opts.toOccurrence;
  const timingSource = pianoPartIdsOf(model, source).length ? source : undefined;
  const plan = compilePerformance(derived, model.revision, compileOpts, timingSource);
  const fixed = opts.solfegeMode === 'fixed';
  const chords = chordIndex(fixed ? applySolfegeMode(derived, 'fixed') : derived, role);

  // plan.measures[].measure 是 0 起内部序号；视图统一为 1 起显示号（与内置示例曲一致）
  const measures = plan.measures.map((m, index) => ({
    occurrenceIndex: m.occurrenceIndex ?? index,
    sourceMeasureId: m.sourceMeasureId ?? `m-${m.measure}`,
    measureIndex0: m.measureIndex0 ?? m.measure,
    measureNumber: m.measureNumber ?? String(m.measure + 1),
    isPickup: Boolean(m.isPickup),
    measure: m.measure + 1,
    occurrence: m.occurrence,
    pass: m.pass,
    startBeat: m.startBeat,
    endBeat: m.endBeat,
    startSeconds: m.startSeconds,
    endSeconds: m.endSeconds,
    beats: m.time.beats,
    beatType: m.time.beatType,
    time: { beats: m.time.beats, beatType: m.time.beatType },
    assumedTempo: !!m.assumedTempo,
  }));

  const notes = plan.notes.map((n) => {
    let degree = null;
    let shape = { beams: 0, dots: 0, sustains: Math.max(0, Math.round(n.endBeat - n.startBeat) - 1) };
    const hit = n.elementId !== undefined ? chords.get(n.elementId) : null;
    if (hit) {
      // The projected lane is monophonic. Its written pitch may differ from the playback MIDI.
      const noteIndex = Number(String(n.noteId).split(':')[1]);
      const target = hit.chord.notes[noteIndex] ?? hit.chord.notes[0];
      if (target && target.degree) {
        degree = target.degree;
        if (fixed && target.pitch && !degree.accidental) {
          // The simplified view omits tied continuations and can wrap within a bar.
          const accidental = describeNoteSolfege(target.pitch, { fifths: 0 }).fixed.accidental;
          if (accidental) degree = { ...degree, accidental };
        }
      }
      const quarters = nominalQuarters(hit.chord, hit.divisions);
      shape = jianpuShape(quarters);
    }
    const measureIndex = findMeasureIndexByBeat(measures, n.startBeat);
    const measure = measures[measureIndex] ? measures[measureIndex].measure : 1;
    return {
      key: n.key,
      elementId: n.elementId,
      revision: n.revision,
      occurrenceIndex: n.occurrenceIndex,
      sourceMeasureId: n.sourceMeasureId,
      measureIndex0: n.measureIndex0,
      measureNumber: n.measureNumber,
      noteId: n.noteId,
      beat: n.beat,
      partRole: n.partRole,
      tieFromPrev: n.tieFromPrev,
      tieToNext: n.tieToNext,
      tiedSpans: n.tiedSpans,
      pitch: n.pitch,
      velocity: n.velocity,
      startBeat: n.startBeat,
      beats: n.endBeat - n.startBeat,
      startSeconds: n.startSeconds,
      endSeconds: n.endSeconds,
      measure,
      measureIndex,
      degree,
      shape,
    };
  });

  const rests = (plan.rests || []).map((r) => {
    const measureIndex = findMeasureIndexBySeconds(measures, r.startSeconds);
    const measure = measures[measureIndex] ? measures[measureIndex].measure : 1;
    return {
      startSeconds: r.startSeconds,
      endSeconds: r.endSeconds,
      measureIndex,
      measure,
    };
  });

  const firstMeasure = plan.measures[0];
  // 统一约定：tempos[].bpm 为「有效 BPM」（已含速度倍率）。
  // vendor compilePerformance 的 tempos 是名义 BPM、秒线由 TempoClock(speed) 缩放，
  // 故此处补齐倍率；clicks 已是缩放后的秒线，直接使用。
  // 基准 BPM / 假定标记取自计划本身（谱首数字速度或缺省 90），
  // 不读 model.meta——旧版保存的 meta 可能带着错误速度（WX-01 缺陷 2）。
  return {
    role,
    revision: plan.revision,
    occurrencePrecise: plan.occurrencePrecise,
    semitoneTranspose: plan.semitoneTranspose ?? (opts.semitoneTranspose ?? 0),
    speed: plan.speed,
    bpmDefault: plan.tempos.length ? plan.tempos[0].bpm : model.meta.bpmDefault,
    bpmAssumed: plan.assumedInitialTempo,
    beatsPerMeasure: firstMeasure ? firstMeasure.time.beats : model.meta.beats,
    beatType: firstMeasure ? firstMeasure.time.beatType : model.meta.beatType,
    measureCount: model.meta.measureCount,
    tempos: plan.tempos.map((t) => ({ t: t.t, bpm: t.bpm * plan.speed })),
    clicks: plan.clicks,
    durationSeconds: plan.durationSeconds,
    durationBeats: plan.durationBeats,
    rests,
    firstPitch: notes.length ? notes[0].pitch : null,
    assumedInitialTempo: plan.assumedInitialTempo,
    measures,
    notes,
  };
}

module.exports = {
  sourceDocOf,
  buildAccompanimentPlan,
  pianoPartIdsOf,
  buildImportedPlan,
  derivedDocOf,
  effectiveBpmAt,
  tempoEventsInMeasure,
  TempoClock,
};
