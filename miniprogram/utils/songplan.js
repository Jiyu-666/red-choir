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
  roleDivisiInfo,
  tempoEventsOfDoc,
  TempoClock,
  jianpuShape,
  nominalQuarters,
  ROLES,
} = require('../vendor/performance.js');

const MAX_DOC_CACHE = 16;
const MAX_DERIVED_CACHE = 10;
const MAX_PLAN_CACHE = 16;

// 只缓存「原谱解析结果」：同一 XML 文本解析结果不变，可跨映射复用。
// 派生谱与练唱计划必须同时以完整的 mappingCacheKey（含 revision、bindings、pianoPartIds、
// reviewStatus、hasAmbiguity）与全部选项为键，确保任意映射或状态变更立即失效（WX-01 缺陷 1）。
const docCache = new Map(); // revision -> 解析后的原谱 ScoreDoc
const derivedDocCache = new Map(); // mappingCacheKey|allowDraft -> { source, derived, issues }
const importedPlanCache = new Map(); // mappingCacheKey|role|speed|opts -> plan

function lruGet(cache, key) {
  if (!cache.has(key)) return undefined;
  const val = cache.get(key);
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function lruSet(cache, key, val, maxSize) {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, val);
  return val;
}

/** 预热原谱解析缓存（例如云端导入后立即注入，避免首开重复解析）。 */
function seedSourceDocCache(revision, doc) {
  if (typeof revision !== 'string' || !revision) return false;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  lruSet(docCache, revision, doc, MAX_DOC_CACHE);
  return true;
}

/** 计算模型映射与审核状态的确定性缓存键，任一关键字段变更即失效。 */
function mappingCacheKey(model) {
  if (!model || typeof model !== 'object') return 'none';
  const rev = model.revision ?? '';
  const hasAmb = model.hasAmbiguity ? 1 : 0;
  const reviewStatus = model.meta?.reviewStatus ?? '';
  const metaAmb = model.meta?.hasAmbiguity ? 1 : 0;
  const pianoTop = Array.isArray(model.pianoPartIds) ? model.pianoPartIds.join(',') : '';
  const pianoMeta = Array.isArray(model.meta?.pianoPartIds) ? model.meta.pianoPartIds.join(',') : '';
  const pianoMap = Array.isArray(model.mapping?.pianoPartIds) ? model.mapping.pianoPartIds.join(',') : '';
  const mapping = model.mapping;
  let mapSig = 'null';
  if (mapping && typeof mapping === 'object') {
    const bindings = Array.isArray(mapping.bindings)
      ? mapping.bindings.map((b) => (b ? [
          b.role ?? '',
          b.partId ?? '',
          b.staff ?? '',
          b.voice ?? '',
          b.name ?? '',
          b.confirmed === true ? 1 : 0,
          b.allowUnison === true ? 1 : 0,
          b.notes ?? null,
          b.resolvedChoices ?? null,
        ] : null))
      : null;
    mapSig = JSON.stringify([mapping.version ?? '', mapping.revision ?? '', bindings]);
  }
  return `${rev}|${hasAmb}|${reviewStatus}|${metaAmb}|${pianoTop}|${pianoMeta}|${pianoMap}|${mapSig}`;
}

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
  const rev = model && typeof model.revision === 'string' && model.revision ? model.revision : null;
  let source = rev ? lruGet(docCache, rev) : undefined;
  if (!source) {
    source = loadScoreDoc(model.xml);
    if (rev) lruSet(docCache, rev, source, MAX_DOC_CACHE);
  }
  return source;
}

function subVoicesCacheSig(subVoices) {
  if (!subVoices || typeof subVoices !== 'object') return '';
  const parts = ROLES.filter((r) => subVoices[r] === 2).map((r) => `${r}:2`);
  return parts.join(',');
}

function derivedDocOf(model, options) {
  if (!model || !model.mapping) throw new Error('声部映射未确认');
  const draftPreview = Boolean(options && options.allowDraft === true);
  const preserveVoices = Boolean(options && options.preserveVoices === true);
  const subVoices = options && options.subVoices && typeof options.subVoices === 'object' ? options.subVoices : undefined;
  const subSig = subVoicesCacheSig(subVoices);
  if (!draftPreview && model.meta && model.meta.reviewStatus === 'draft') {
    throw new Error('草稿谱面尚未完成校对');
  }
  const cacheKey = (typeof model.revision === 'string' && model.revision)
    ? `${mappingCacheKey(model)}|${draftPreview ? 1 : 0}|${preserveVoices ? 1 : 0}|${subSig}`
    : null;
  if (cacheKey) {
    const hit = lruGet(derivedDocCache, cacheKey);
    if (hit) return { source: hit.source, derived: hit.derived, issues: hit.issues };
  }
  const source = sourceDocOf(model);
  const proj = projectChoir(source, model.mapping, model.revision, {
    draftPreview,
    ...(preserveVoices ? { preserveVoices: true } : {}),
    ...(subSig ? { subVoices } : {}),
  });
  if (!proj.doc) {
    const codes = proj.issues.map((i) => i.code).join(', ');
    throw new Error('声部映射无效：' + codes);
  }
  preserveSourceTempos(source, proj.doc);
  const res = { source, derived: proj.doc, issues: proj.issues };
  if (cacheKey) lruSet(derivedDocCache, cacheKey, res, MAX_DERIVED_CACHE);
  return { source: res.source, derived: res.derived, issues: res.issues };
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
  const effSpeed = speed || 1;
  const allowDraft = opts.allowDraft === true;
  const solfegeMode = opts.solfegeMode === 'fixed' ? 'fixed' : 'movable';
  const subVoice = (opts.subVoice === 2 || opts.subVoices?.[role] === 2) ? 2 : 1;
  const cacheKey = (model && typeof model.revision === 'string' && model.revision)
    ? [
        mappingCacheKey(model),
        role ?? '',
        subVoice,
        effSpeed,
        opts.semitoneTranspose ?? 0,
        opts.octave ?? 0,
        allowDraft ? 1 : 0,
        solfegeMode,
        opts.fromOccurrence ?? '',
        opts.toOccurrence ?? '',
        opts.startMeasure ?? '',
        opts.endMeasure ?? '',
        model.meta?.measureCount ?? '',
      ].join('|')
    : null;
  if (cacheKey) {
    const hit = lruGet(importedPlanCache, cacheKey);
    if (hit) return { ...hit };
  }
  const derivedOpts = subVoice === 2 ? { ...opts, subVoices: { [role]: 2 } } : opts;
  const { source, derived } = derivedDocOf(model, derivedOpts);
  const compileOpts = { role, speed: effSpeed };
  if (opts.semitoneTranspose !== undefined) compileOpts.semitoneTranspose = opts.semitoneTranspose;
  if (opts.octave !== undefined) compileOpts.octave = opts.octave;
  if (opts.fromOccurrence !== undefined) compileOpts.fromOccurrence = opts.fromOccurrence;
  if (opts.toOccurrence !== undefined) compileOpts.toOccurrence = opts.toOccurrence;
  const timingSource = pianoPartIdsOf(model, source).length ? source : undefined;
  const plan = compilePerformance(derived, model.revision, compileOpts, timingSource);
  const fixed = solfegeMode === 'fixed';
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
  const built = {
    role,
    subVoice,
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
  if (cacheKey) lruSet(importedPlanCache, cacheKey, built, MAX_PLAN_CACHE);
  return { ...built };
}

module.exports = {
  sourceDocOf,
  seedSourceDocCache,
  mappingCacheKey,
  buildAccompanimentPlan,
  pianoPartIdsOf,
  buildImportedPlan,
  derivedDocOf,
  roleDivisiInfo,
  effectiveBpmAt,
  tempoEventsInMeasure,
  TempoClock,
};
