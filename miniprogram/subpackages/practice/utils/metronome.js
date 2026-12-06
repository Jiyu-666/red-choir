/**
 * 节拍器调度内核（纯逻辑、node 可测）。
 *
 * 语义与网页端 src/choir/transport.ts 一致，不另写简化算法：
 * - 音频时钟是唯一权威时间；定时器只负责「喂」调度，动画只呈现结果
 * - 40ms 轮询、200ms 前瞻，节拍按时基 base 换算成音频绝对时刻
 * - 预备拍：普通拍号每拍一次；复拍子（6/8、9/8、12/8）按三大拍计数
 * - 咔哒声强拍 1320Hz / 弱拍 880Hz（频率常量在 audio.js 中）
 *
 * plan 需提供：tempos[{t,bpm}]、durationBeats、durationSeconds、
 *              beatsPerMeasure、beatType、measures[]（可选）。
 */
const FEED_INTERVAL_MS = 40;
const LOOKAHEAD_SECONDS = 0.2;
const BPM_MIN = 40;
const BPM_MAX = 208;

/** 拍号是否复拍子：8 分音符为单位、拍数 >3 且能被 3 整除。 */
function isCompound(beats, beatType) {
  return beatType === 8 && beats > 3 && beats % 3 === 0;
}

/**
 * 预备拍信息（移植 transport.ts::countIn）。
 * 返回 { count, step }：count 为预备拍数，step 为每拍秒数。
 * 注意 plan.tempos 已含速度倍率（有效 BPM），故此处不再除 speed。
 */
function countInInfo(plan, fromSeconds) {
  const pos = Number.isFinite(fromSeconds) && fromSeconds >= 0 ? fromSeconds : 0;
  const measures = (plan && plan.measures) || [];
  const measure = measures.find((m) => m.startSeconds <= pos && m.endSeconds > pos)
    || (pos > 0 && measures.length && pos >= measures[measures.length - 1].endSeconds
      ? measures[measures.length - 1]
      : measures[0]);
  const beats = (measure && (measure.beats || (measure.time && measure.time.beats)))
    || (plan && plan.beatsPerMeasure) || 4;
  const beatType = (measure && (measure.beatType || (measure.time && measure.time.beatType)))
    || (plan && plan.beatType) || 4;
  const compound = isCompound(beats, beatType);
  const count = compound ? beats / 3 : beats;
  const tempos = (plan && Array.isArray(plan.tempos)) ? plan.tempos : [];
  let bpm = (tempos[0] && Number.isFinite(tempos[0].bpm) && tempos[0].bpm > 0) ? tempos[0].bpm : 90;
  const startBeat = measure ? (measure.startBeat || 0) : 0;
  for (const t of tempos) {
    if (t && Number.isFinite(t.t) && t.t <= startBeat + 1e-9 && Number.isFinite(t.bpm) && t.bpm > 0) {
      bpm = t.bpm;
    }
  }
  // 复拍子按附点四分（3 个八分）为一拍；普通拍按四分音符时值折算
  const step = (compound ? 1.5 : 4 / beatType) * 60 / bpm;
  return { count, step, bpm, beats, beatType, compound };
}

/** 把基准 BPM 换成速度倍率，并夹到 compilePerformance 允许的 [0.25, 3]。 */
function speedForBpm(bpmDefault, bpm) {
  if (!(bpmDefault > 0)) return 1;
  const speed = bpm / bpmDefault;
  return Math.max(0.25, Math.min(3, speed));
}

function clampBpm(bpm) {
  const n = Number(bpm);
  if (!Number.isFinite(n)) return 90;
  return Math.max(BPM_MIN, Math.min(BPM_MAX, Math.round(n)));
}

/**
 * 结合 [BPM_MIN, BPM_MAX] 与 compilePerformance 速度倍率 [0.25, 3] 的可达有效 BPM 范围。
 */
function effectiveBpmRange(bpmDefault) {
  if (!(Number.isFinite(bpmDefault) && bpmDefault > 0)) {
    return { min: BPM_MIN, max: BPM_MAX };
  }
  const min = Math.max(BPM_MIN, Math.ceil(bpmDefault * 0.25 - 1e-9));
  const max = Math.min(BPM_MAX, Math.floor(bpmDefault * 3 + 1e-9));
  if (min > max) {
    const single = bpmDefault * 3 < BPM_MIN
      ? Math.max(1, Math.round(bpmDefault * 3))
      : Math.max(1, Math.round(bpmDefault * 0.25));
    return { min: single, max: single };
  }
  return { min, max };
}

/** 把目标 BPM 夹到既在 UI 范围又可由 speedForBpm 精确达到的整数有效 BPM。 */
function clampPracticeBpm(bpmDefault, bpm) {
  const range = effectiveBpmRange(bpmDefault);
  const raw = Number(bpm);
  const base = Number.isFinite(raw) ? Math.round(raw) : Math.round(bpmDefault || 90);
  const clamped = Math.max(range.min, Math.min(range.max, base));
  if (!(Number.isFinite(bpmDefault) && bpmDefault > 0)) return clamped;
  const speed = speedForBpm(bpmDefault, clamped);
  return Math.max(range.min, Math.min(range.max, Math.round(bpmDefault * speed)));
}

/**
 * 前瞻调度器：把「计划秒」换算成音频绝对时刻并按时喂给 emit。
 * emit(atSeconds, click) 由 wx 音频层提供；now() 必须返回音频时钟秒。
 */
class ClickFeed {
  constructor(clicks, options) {
    this.clicks = clicks || [];
    if (options && options.base !== undefined) {
      if (typeof options.base !== 'number' || !Number.isFinite(options.base)) {
        throw new TypeError('ClickFeed base must be a finite number');
      }
      this.base = options.base;
    } else {
      this.base = 0;
    }
    this.now = (options && options.now) || (() => 0);
    this.emit = (options && options.emit) || (() => {});
    this.lookahead = (options && Number.isFinite(options.lookahead) && options.lookahead > 0)
      ? options.lookahead : LOOKAHEAD_SECONDS;
    this.index = 0;
  }

  /** 从计划时间 fromSeconds 继续（暂停恢复时回到该处，不重放已过的拍）。 */
  reset(fromSeconds) {
    this.index = this.clicks.findIndex((c) => c.seconds >= fromSeconds - 1e-6);
    if (this.index < 0) this.index = this.clicks.length;
  }

  /** 每次定时器调用：调度所有落在 [now, now+lookahead) 的拍点。 */
  feed(earliest = -Infinity) {
    const horizon = this.now() + this.lookahead;
    let scheduled = 0;
    while (this.index < this.clicks.length) {
      const click = this.clicks[this.index];
      const at = this.base + click.seconds;
      if (at >= horizon) break;
      this.index += 1;
      if (at < earliest - 1e-9) continue;
      this.emit(at, click);
      scheduled += 1;
    }
    return scheduled;
  }

  get done() { return this.index >= this.clicks.length; }
}

module.exports = {
  FEED_INTERVAL_MS,
  LOOKAHEAD_SECONDS,
  BPM_MIN,
  BPM_MAX,
  isCompound,
  countInInfo,
  speedForBpm,
  clampBpm,
  effectiveBpmRange,
  clampPracticeBpm,
  ClickFeed,
};
