/**
 * 四声部混排谱面的数据装配（纯逻辑，node 可测）。
 *
 * 1) 既有简略视图数据 `buildScoreData`：内置示例和导入曲都使用 vendor/performance.js 的演奏计划。
 * 2) 全语义 ScoreDoc 数据 `buildFullScoreSource`：保留完整 ScoreDoc / projectChoir 派生谱，
 *    供双视图五线谱/混排排版（subpackages/score/layout.js）与离线 PDF 导出（scorepdf.js）共用。
 */
const { getDemoSongById } = require('../../../data/songs.js');
const { noteDisplay } = require('./notedisplay.js');
const { buildImportedPlan, derivedDocOf, mappingCacheKey, pianoPartIdsOf, roleDivisiInfo, sourceDocOf } = require('../../../utils/songplan.js');
const { buildTimeline, playSourceOfDoc, TempoClock, validateChoirControls } = require('../../../vendor/performance.js');
const { getSong } = require('../../../utils/songstore.js');
const { assertConfirmedScoreModel } = require('../../../utils/songmodel.js');
const { ROLES } = require('./scorelayout.js');
const branding = require('../../../config/branding.js');

const MAX_SCORE_DATA_CACHE = 8;
const MAX_FULL_SOURCE_CACHE = 8;
const scoreDataCache = new Map();
const fullSourceCache = new Map();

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

function scoreDataModelKey(model) {
  const items = Array.isArray(model.meta?.reviewItems)
    ? model.meta.reviewItems.map((it) => `${it?.id ?? ''}:${it?.resolved === true ? 1 : 0}:${it?.message ?? ''}`).join(',')
    : '';
  return [
    model.id ?? '',
    model.title ?? '',
    mappingCacheKey(model),
    model.meta?.omrEngine ?? '',
    model.meta?.lowConfidenceCount ?? '',
    model.meta?.measureCount ?? '',
    items,
  ].join('|');
}

function tagged(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** 读取歌曲记录（内置示例曲或导入曲），未找到时抛 SCORE_NOT_FOUND。 */
function loadScoreRecord(songId) {
  const model = songId && songId.indexOf('imp-') === 0 ? getSong(songId) : getDemoSongById(songId);
  if (!model) throw tagged('SCORE_NOT_FOUND', '未找到这首导入曲，可能已被删除');
  return model;
}

/** 单个声部的练唱计划 → 谱面音符（把简谱显示要素摊平，供排版与渲染直接读）。 */
function scoreNotes(plan, solfegeMode) {
  return plan.notes.map((n) => ({ ...n, ...noteDisplay(n, solfegeMode) }));
}

function isUnconfirmedUnisonDraft(model) {
  const bindings = model.mapping?.bindings;
  if (!Array.isArray(bindings) || !bindings.some((binding) => binding?.allowUnison === true) ||
      bindings.every((binding) => binding?.confirmed === true)) return false;
  const lanes = new Set(bindings.filter(Boolean).map(({ partId, staff, voice }) => JSON.stringify([partId, staff, voice])));
  return lanes.size < ROLES.length;
}

function scoreReview(model, options) {
  const unmappedPreview = options?.allowUnmappedDraft === true && model.meta?.reviewStatus === 'draft';
  const isDraft = options?.allowDraft === true && (!!model.mapping || unmappedPreview);
  if (!isDraft) assertConfirmedScoreModel(model);
  const bindings = model.mapping?.bindings;
  let choirReady = !isDraft || (!isUnconfirmedUnisonDraft(model) && bindings?.length === ROLES.length);
  if (isDraft && model.mapping && (model.mapping.revision !== model.revision || model.mapping.version !== 1)) {
    throw tagged('SCORE_MAPPING_REQUIRED', '声部映射无效：revision');
  }
  if (isDraft && choirReady) {
    try { derivedDocOf(model, { allowDraft: true }); } catch (_) { choirReady = false; }
  }
  const pianoPartIds = pianoPartIdsOf(model);
  return {
    isDraft,
    choirReady,
    reviewMeta: isDraft ? {
      status: 'draft',
      engine: model.meta?.omrEngine,
      lowConfidenceCount: model.meta?.lowConfidenceCount ?? 0,
      items: model.meta?.reviewItems ?? [],
    } : null,
    pianoPartIds,
    hasPiano: pianoPartIds.length > 0,
  };
}

/**
 * @param songId 内置曲 id 或 'imp-' 前缀的导入曲 id；空则取第一首内置曲
 * @param options { speed, solfegeMode } 速度倍率与简谱唱名模式
 */
function buildScoreData(songId, options, candidate) {
  const rawSpeed = options && options.speed !== undefined ? Number(options.speed) : 1;
  if (!Number.isFinite(rawSpeed) || rawSpeed < 0.25 || rawSpeed > 3) {
    throw tagged('SCORE_INVALID_SPEED', '速度倍率必须在 0.25 至 3.0 之间');
  }
  const speed = rawSpeed;
  const model = (candidate && typeof candidate === 'object') ? candidate : loadScoreRecord(songId);
  const solfegeMode = options?.solfegeMode === 'fixed' ? 'fixed' : 'movable';
  const allowDraft = options?.allowDraft === true;
  const allowUnmappedDraft = options?.allowUnmappedDraft === true;
  const subVoices = options?.subVoices && typeof options.subVoices === 'object' ? options.subVoices : null;
  const subSig = subVoices ? ROLES.filter((r) => subVoices[r] === 2).map((r) => `${r}:2`).join(',') : '';
  const cacheKey = (model && typeof model.revision === 'string' && model.revision)
    ? `${model.id ?? songId ?? ''}|${speed}|${solfegeMode}|${allowDraft ? 1 : 0}|${allowUnmappedDraft ? 1 : 0}|${subSig}|${scoreDataModelKey(model)}`
    : null;
  if (cacheKey) {
    const hit = lruGet(scoreDataCache, cacheKey);
    if (hit) return { ...hit };
  }
  const review = scoreReview(model, options);
  const sourceParts = sourceDocOf(model).songs[0].parts;
  const measureNumbers = Array.from({ length: model.meta.measureCount }, (_, index) =>
    sourceParts.find((part) => part.measures[index])?.measures[index].number || String(index + 1));
  if (!review.choirReady) {
    const draftResult = { songId: model.id, title: model.title, roles: [], speed, measureCount: measureNumbers.length,
      measureNumbers, solfegeMode, ...review };
    if (cacheKey) lruSet(scoreDataCache, cacheKey, draftResult, MAX_SCORE_DATA_CACHE);
    return { ...draftResult };
  }
  const plans = ROLES.map((role) => buildImportedPlan(model, role, speed, {
    allowDraft: review.isDraft,
    solfegeMode,
    subVoice: subVoices?.[role] === 2 ? 2 : 1,
  }));
  const divisiRoles = roleDivisiInfo(sourceDocOf(model), model.mapping);
  const parts = (branding.select && branding.select.parts) || [];
  const roles = ROLES.map((role, i) => {
    const meta = parts.find((p) => p.id === role);
    return {
      role,
      label: meta ? meta.name : role,
      notes: scoreNotes(plans[i], solfegeMode),
      durationSeconds: plans[i].durationSeconds,
    };
  });
  const first = plans[0];
  const result = {
    songId: model.id,
    title: model.title,
    roles,
    speed,
    solfegeMode,
    bpmDefault: first.bpmDefault,
    measureNumbers,
    measures: first.measures,
    measureCount: first.measureCount || (first.measures || []).length,
    beatsPerMeasure: first.beatsPerMeasure,
    durationSeconds: first.durationSeconds,
    divisiRoles,
    hasDivisi: Object.values(divisiRoles).some(Boolean),
    ...review,
  };
  if (cacheKey) lruSet(scoreDataCache, cacheKey, result, MAX_SCORE_DATA_CACHE);
  return { ...result };
}

/** Source-only drafts have no SATB projection. Keep every written non-piano lane. */
function buildSourcePlayback(model, speed) {
  const doc = sourceDocOf(model);
  const song = doc.songs[0];
  try {
    validateChoirControls(song);
  } catch (err) {
    throw tagged('SCORE_UNSUPPORTED_NAVIGATION', err.message);
  }
  const timeline = buildTimeline(playSourceOfDoc(song));
  const clock = new TempoClock(timeline.tempos, speed);
  const firstBeat = timeline.occurrences[0]?.t0 ?? 0;
  const origin = clock.secondsAt(firstBeat);
  const piano = new Set(pianoPartIdsOf(model, doc));
  const plans = song.parts.map((part) => piano.has(part.id) ? null : { role: part.id, notes: [] });
  for (const note of timeline.notes) {
    if (note.t1 <= note.t0) continue;
    plans[note.part]?.notes.push({
      pitch: note.pitch,
      velocity: note.velocity,
      startSeconds: clock.secondsAt(note.t0) - origin,
      endSeconds: clock.secondsAt(note.t1) - origin,
    });
  }
  return {
    roles: plans.filter(Boolean),
    measures: timeline.occurrences.map(({ measure, t0, t1 }) => ({
      measure: measure + 1,
      startSeconds: clock.secondsAt(t0) - origin,
      endSeconds: clock.secondsAt(t1) - origin,
    })),
    durationSeconds: clock.secondsAt(timeline.duration) - origin,
  };
}

function appendPiano(derivedDoc, sourceSong, sourcePianoIds) {
  const song = derivedDoc.songs[0];
  const partIds = new Set(song.parts.map((part) => part.id));
  const pianoParts = sourceSong.parts.filter((part) => sourcePianoIds.includes(part.id));
  const pianoIds = new Map();
  for (const part of pianoParts) {
    let id = part.id;
    while (partIds.has(id)) id += '-piano';
    partIds.add(id);
    pianoIds.set(part.id, id);
  }
  let lastId = 0;
  for (const part of song.parts) {
    for (const measure of part.measures) {
      for (const element of measure.elements) lastId = Math.max(lastId, element.id);
    }
  }
  // projectChoir numbers its elements independently of the source.
  const pianoElements = new Map();
  const parts = pianoParts.map((part) => ({
    ...part,
    id: pianoIds.get(part.id),
    staffOf: pianoIds.get(part.staffOf),
    measures: part.measures.map((measure) => ({
      ...measure,
      elements: measure.elements.map((element) => {
        const id = ++lastId;
        pianoElements.set(element.id, id);
        return { ...element, id, srcId: element.id };
      }),
    })),
  }));
  const marks = sourceSong.marks
    .filter(({ start, end }) => pianoElements.has(start) && pianoElements.has(end))
    .map((mark) => ({ ...mark, start: pianoElements.get(mark.start), end: pianoElements.get(mark.end) }));
  const partGroups = sourceSong.partGroups?.map((group) => ({
    ...group,
    parts: group.parts.filter((id) => pianoIds.has(id)).map((id) => pianoIds.get(id)),
  })).filter((group) => group.parts.length > 1);
  return {
    ...derivedDoc,
    songs: [{ ...song, parts: [...song.parts, ...parts], marks: [...song.marks, ...marks], partGroups }],
  };
}

/**
 * 读取完整音乐语义 ScoreDoc（单曲唯一事实源 + projectChoir 派生谱），
 * 拒绝未确认声部或修订号失效的映射（SCORE_MAPPING_REQUIRED）。
 *
 * @param songId 内置曲或导入曲 id
 * @param options { partScope?: 'choir' | 'source', solfegeMode?: 'movable' | 'fixed' }
 */
function buildFullScoreSource(songId, options, candidate) {
  const opts = options || {};
  const model = (candidate && typeof candidate === 'object') ? candidate : loadScoreRecord(songId);
  const partScopeOpt = opts.partScope === 'source' ? 'source' : 'choir';
  const solfegeMode = opts.solfegeMode === 'fixed' ? 'fixed' : 'movable';
  const allowDraft = opts.allowDraft === true;
  const allowUnmappedDraft = opts.allowUnmappedDraft === true;
  const cacheKey = (model && typeof model.revision === 'string' && model.revision)
    ? `${model.id ?? songId ?? ''}|${partScopeOpt}|${solfegeMode}|${allowDraft ? 1 : 0}|${allowUnmappedDraft ? 1 : 0}|${scoreDataModelKey(model)}`
    : null;
  if (cacheKey) {
    const hit = lruGet(fullSourceCache, cacheKey);
    if (hit) return { ...hit };
  }
  const review = scoreReview(model, opts);
  let sourceDoc = sourceDocOf(model);
  let derivedDoc = null;
  const divisiRoles = review.choirReady ? roleDivisiInfo(sourceDoc, model.mapping) : { S: false, A: false, T: false, B: false };
  const hasDivisi = Object.values(divisiRoles).some(Boolean);
  if (review.choirReady) {
    try {
      // Visual score display preserves internal voice 2 divisi on each SATB staff.
      derivedDoc = derivedDocOf(model, { allowDraft: review.isDraft, preserveVoices: hasDivisi }).derived;
    } catch (err) {
      throw tagged('SCORE_MAPPING_REQUIRED', err && err.message ? err.message : '声部映射未确认或已失效');
    }
  }
  if (review.isDraft) {
    // 仅标记草稿预览引用，共享原谱/派生谱缓存仍可供后续复用。
    sourceDoc = { ...sourceDoc, isDraft: true };
    if (derivedDoc) derivedDoc = { ...derivedDoc, isDraft: true };
  }
  const partScope = partScopeOpt === 'source' || !review.choirReady ? 'source' : 'choir';
  const choirDoc = derivedDoc && review.hasPiano ? appendPiano(derivedDoc, sourceDoc.songs[0], review.pianoPartIds) : derivedDoc;
  const activeDoc = partScope === 'source' ? sourceDoc : choirDoc;
  const pianoPartIds = partScope === 'source' || !review.hasPiano
    ? review.pianoPartIds : choirDoc.songs[0].parts.slice(ROLES.length).map((part) => part.id);
  const srcParts = (sourceDoc.songs[0] && sourceDoc.songs[0].parts) || [];
  const hasExtraParts = srcParts.length !== 4 || srcParts.some((p) => (p.staffCount || 1) > 1) || hasDivisi;
  const result = {
    songId: model.id,
    title: model.title,
    revision: model.revision,
    xml: model.xml,
    mapping: model.mapping,
    partScope,
    solfegeMode,
    hasExtraParts,
    hasDivisi,
    divisiRoles,
    sourceDoc,
    derivedDoc,
    doc: activeDoc,
    ...review,
    pianoPartIds,
  };
  if (cacheKey) lruSet(fullSourceCache, cacheKey, result, MAX_FULL_SOURCE_CACHE);
  return { ...result };
}

/**
 * canvas 2d 不可用时的 WXML 文本兜底数据。
 * 把每个系统的四组简谱压成纯文本，保证预览宿主 / 老基础库里也不白屏。
 */
function buildFallbackSystems(layout, source, showPiano) {
  if (source && !source.choirReady) {
    const parts = source.doc.songs[0].parts.filter((part) => showPiano || !source.pianoPartIds.includes(part.id));
    const count = Math.max(0, ...parts.map((part) => part.measures.length));
    return Array.from({ length: count }, (_, index) => ({
      index: index + 1,
      anchor: 'bar-' + index,
      rows: parts.map((part) => ({
        role: part.id,
        label: part.abbrev || part.name || part.id,
        cells: (part.measures[index]?.elements || []).map((element, index) => ({
          index,
          text: element.kind === 'rest' ? '0' : element.notes?.map((note) =>
            note.degree?.number || note.pitch?.step).filter(Boolean).join('/') || '·',
        })),
      })),
    }));
  }
  const anchored = new Set();
  return (layout.systems || []).map((sys) => ({
    index: sys.index + 1,
    rows: (sys.groups || []).map((g) => ({
      role: g.role,
      label: g.label,
      cells: (g.notes || []).map((n, i) => {
        const anchor = Number.isInteger(n.measure) && !anchored.has(n.measure) ? 'bar-' + (n.measure - 1) : '';
        anchored.add(n.measure);
        return {
          index: i,
          anchor,
          text: (n.accidental || '') + (n.digit || '0'),
          dotsAbove: '·'.repeat(Math.max(0, n.dotsAbove || 0)),
          dotsBelow: '·'.repeat(Math.max(0, n.dotsBelow || 0)),
          underlines: '='.repeat(Math.max(0, n.beams || 0)),
          dashes: '–'.repeat(Math.max(0, n.dashes || 0)),
        };
      }),
    })),
  }));
}

module.exports = {
  buildScoreData,
  buildSourcePlayback,
  buildFullScoreSource,
  loadScoreRecord,
  assertConfirmedScoreModel,
  isUnconfirmedUnisonDraft,
  scoreNotes,
  buildFallbackSystems,
};
