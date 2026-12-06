/**
 * 内部歌曲模型（导入曲）：MusicXML/识谱产物的统一载体。
 * 纯逻辑、node 可测；wx 持久化层在 songstore.js。
 *
 * 模型字段：
 *   id        'imp-' + revision 前 12 位
 *   title     曲名（work-title / movement-title，缺省用文件名）
 *   source    'musicxml' | 'omr' | 'dolcechoir'（网页端合唱工程解包而来）
 *   createdAt ISO 时间
 *   xml       原始 MusicXML 文本（识谱产物同样序列化为 XML，保证唯一事实源）
 *   revision  sha256(xml)，与网页端 sourceRevision 语义一致
 *   lanes     enumerateLanes 缓存（打开时也会重算校验）
 *   mapping   ChoirMapping | null（确认后写入）
 *   meta      { measureCount, beats, beatType, bpmDefault, partCount }
 */

const { loadScoreDoc, tempoConflictsOfDoc } = require('../vendor/score.js');
const { enumerateLanes, ROLES, tempoEventsOfDoc } = require('../vendor/performance.js');
const { sha256Text } = require('./sha256.js');

const DEFAULT_ASSUMED_BPM = 90; // 与网页端 playTempo 的缺省假定一致（assumedInitialTempo）

function scoreModelError(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertSafeMusicXmlSource(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    throw scoreModelError('XML_INVALID', '谱面为空：请提供有效的 MusicXML 文本');
  }
  if (/<!\s*ENTITY\b/i.test(xmlText)) {
    throw scoreModelError('XML_XXE_FORBIDDEN', '不安全的 XML：禁止使用 <!ENTITY 声明');
  }
}

/** 从 ScoreDoc 提取标题（work-title 在 song.work.title）。 */
function titleOfDoc(doc, fallback) {
  const song = doc.songs[0];
  const work = (song && song.work) || {};
  return work.title || (song && song.title) || fallback || '未命名谱';
}

/**
 * 谱首（第 1 小节第 0 拍）数字速度，与网页端 tempoEventsOfDoc 同一解析：
 * header tempo、<sound tempo>、<metronome>（附点拍单位换算为四分音符）都算数。
 * 同位置冲突速度由 vendor 抛错（Conflicting tempo），不悄悄挑值；
 * 谱首无标记才用缺省 90 并标记 assumed；曲中标记不算谱首速度（WX-01 缺陷 2）。
 */
function initialBpm(doc) {
  const events = tempoEventsOfDoc(doc.songs[0]);
  const atStart = events.find((t) => t.measure === 0 && t.beat === 0);
  return atStart ? { bpm: atStart.bpm, assumed: false } : { bpm: DEFAULT_ASSUMED_BPM, assumed: true };
}

function buildReviewItemsFromDoc(doc, song, opts, tempoConflicts) {
  const items = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) return;
    seen.add(item.id);
    items.push({ ...item, resolved: item.resolved === true });
  };

  for (const list of [opts.reviewItems, opts.ambiguities]) {
    if (Array.isArray(list)) list.forEach(push);
  }

  if (opts.allowTempoReview && tempoConflicts.length) {
    tempoConflicts.forEach((group, idx) => {
      const first = group[0];
      if (!first) return;
      push({
        id: 'tempo:conflict:' + idx,
        kind: 'tempo-conflict',
        measure: first.measure,
        beat: first.beat,
        bpm: first.bpm,
        resolved: false,
      });
    });
  }

  if (Array.isArray(doc.diagnostics)) {
    doc.diagnostics.forEach((diag, idx) => {
      if (!diag) return;
      push({
        id: 'diag:' + (diag.code || 'unknown') + ':' + idx,
        kind: 'unknown-symbol',
        message: diag.message || String(diag.code || ''),
        resolved: false,
      });
    });
  }

  return items;
}

/**
 * 解析 MusicXML 文本为内部歌曲模型（mapping 待确认）。
 * 解析失败原样抛出 loadScoreDoc 的错误（含具体阶段信息），由页面展示。
 */
function songFromMusicXml(xmlText, options) {
  const opts = options || {};
  assertSafeMusicXmlSource(xmlText);
  const doc = (opts.precomputedDoc && Array.isArray(opts.precomputedDoc.songs))
    ? opts.precomputedDoc
    : loadScoreDoc(xmlText);
  const song = doc.songs[0];
  if (!song) throw new Error('谱面为空：没有找到任何声部');
  const revision = (typeof opts.precomputedRevision === 'string' && /^[a-f0-9]{64}$/.test(opts.precomputedRevision))
    ? opts.precomputedRevision
    : sha256Text(xmlText);
  const lanes = enumerateLanes(doc);
  const time = song.time || { beats: 4, beatType: 4 };
  const tempoConflicts = tempoConflictsOfDoc(song);
  const { bpm, assumed } = opts.allowTempoReview && tempoConflicts.length
    ? { bpm: DEFAULT_ASSUMED_BPM, assumed: true } : initialBpm(doc);
  const measureCount = Math.max(0, ...song.parts.map((p) => p.measures.length));

  const reviewItems = buildReviewItemsFromDoc(doc, song, opts, tempoConflicts);
  const unresolvedCount = reviewItems.filter((item) => item.resolved !== true).length;
  const hasAmbiguity = Boolean(
    opts.hasAmbiguity ||
    unresolvedCount > 0 ||
    (typeof opts.lowConfidenceCount === 'number' && opts.lowConfidenceCount > 0)
  );
  const lowConfidenceCount = typeof opts.lowConfidenceCount === 'number'
    ? Math.max(opts.lowConfidenceCount, unresolvedCount)
    : unresolvedCount;
  const reviewStatus = opts.reviewStatus || (hasAmbiguity ? 'draft' : undefined);

  const meta = {
    measureCount,
    beats: time.beats,
    beatType: time.beatType,
    bpmDefault: bpm,
    bpmAssumed: assumed,
    partCount: song.parts.length,
    ...(reviewItems.length ? { reviewItems } : {}),
    ...(hasAmbiguity || typeof opts.lowConfidenceCount === 'number' ? { hasAmbiguity, lowConfidenceCount } : {}),
    ...(reviewStatus ? { reviewStatus } : {}),
  };

  return {
    id: 'imp-' + revision.slice(0, 12),
    title: titleOfDoc(doc, opts.fallbackTitle),
    source: opts.source || 'musicxml',
    createdAt: new Date().toISOString(),
    xml: xmlText,
    revision,
    lanes,
    mapping: null,
    ...(hasAmbiguity ? { hasAmbiguity: true } : {}),
    meta,
  };
}

/**
 * 确认映射：把页面选择的 bindings 写入模型。
 * bindings: [{role, partId, staff, voice, name, confirmed:true, allowUnison?}]
 * 返回新模型对象（不改入参）。
 */
function confirmMapping(model, bindings) {
  if (!model || !model.revision) throw new Error('歌曲模型缺少 revision');
  if (!Array.isArray(bindings) || bindings.length !== ROLES.length) {
    throw new Error('需要四个声部的完整绑定');
  }
  for (const role of ROLES) {
    if (bindings.filter((b) => b.role === role).length !== 1) {
      throw new Error('声部 ' + role + ' 必须恰好绑定一次');
    }
  }
  const mapping = { version: 1, revision: model.revision, bindings };
  return { ...model, mapping };
}

function assertConfirmedScoreModel(model) {
  if (model.hasAmbiguity || model.meta?.hasAmbiguity) {
    throw scoreModelError('SCORE_AMBIGUITY_REQUIRED', '这首导入曲仍存在未解决的声部/记谱歧义，请先完成校对确认');
  }
  const bindings = model.mapping?.bindings;
  if (model.mapping && model.mapping.revision !== model.revision) {
    throw scoreModelError('SCORE_MAPPING_REQUIRED', '声部映射无效：revision');
  }
  if (!Array.isArray(bindings) || bindings.length !== ROLES.length ||
      !ROLES.every((role) => bindings.some((binding) => binding?.role === role && binding.confirmed === true)) ||
      model.meta?.reviewStatus === 'draft') {
    throw scoreModelError('SCORE_MAPPING_REQUIRED', '这首导入曲尚未确认声部分配');
  }
  if ((model.meta?.lowConfidenceCount ?? 0) !== 0 || model.meta?.reviewItems?.some((item) => item?.resolved !== true)) {
    throw scoreModelError('SCORE_AMBIGUITY_REQUIRED', '这首导入曲仍存在未解决的声部/记谱歧义，请先完成校对确认');
  }
}

module.exports = {
  assertConfirmedScoreModel,
  assertSafeMusicXmlSource,
  songFromMusicXml,
  confirmMapping,
  titleOfDoc,
  initialBpm,
  DEFAULT_ASSUMED_BPM,
};
