const app = getApp();
const { recordPracticeSession, listPracticeHistory } = require('../utils/practice-history.js');

const LAST_RESULT_FALLBACK_KEY = 'dolce_last_practice_result_v1';

const DEFAULT_RESULT_ZH = {
  title: '练习总结',
  coverage: '有效演唱覆盖率',
  accuracy: '音准正确率',
  overallScore: '本次综合得分',
  scoreUnit: '分',
  speakerFollowNotice: '外放跟练模式（不计百分制）',
  unratableNotice: '本段有效演唱不足，无法评分',
  noConclusion: '本段有效演唱不足，无法评分',
  problemMeasures: '建议重练的小节（点击直接循环）',
  noProblem: '没有明显问题小节，继续保持',
  noRecord: '本次没有可总结的练习记录。',
  retryButton: '重练一遍',
  calibrateButton: '去校准耳机延迟',
  backButton: '返回曲库',
  aboutButton: '前往我的',
  latencyNote: '耳机延迟未校准，本次仅作跟练参考',
  measurePrefix: '第 ',
  measureSuffix: ' 小节',
  historyTitle: '本曲进步曲线（仅本机保存）',
  historyEmpty: '使用已校准耳机完成有效练唱后，将在此记录进步趋势。',
  jumpHint: '点按循环重练',
};

const DEFAULT_RESULT_EN = {
  title: 'Practice Summary',
  coverage: 'Effective Coverage',
  accuracy: 'Pitch Accuracy',
  overallScore: 'Overall Score',
  scoreUnit: 'pts',
  speakerFollowNotice: 'Speaker follow-along mode (no percentage score)',
  unratableNotice: 'Insufficient singing coverage; unable to score',
  noConclusion: 'Insufficient singing coverage; unable to score',
  problemMeasures: 'Segments to Review (Tap to Loop)',
  noProblem: 'No problem measures detected. Keep it up!',
  noRecord: 'No practice record available for summary.',
  retryButton: 'Practice Again',
  calibrateButton: 'Calibrate Headphone Latency',
  backButton: 'Back to Songs',
  aboutButton: 'About & Settings',
  latencyNote: 'Device latency uncalibrated; rhythm score is estimated',
  measurePrefix: 'Measure ',
  measureSuffix: '',
  historyTitle: 'Local Progress Trend',
  historyEmpty: 'Complete a calibrated headphone session to track progress here.',
  jumpHint: 'Tap to loop',
};

function isEnglishLocale() {
  try {
    const info = typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null;
    return !!(info && /^en(?:$|[-_])/i.test(info.language || ''));
  } catch (err) {
    return false;
  }
}

function resolveResultBranding() {
  const raw = (app && app.globalData && app.globalData.branding) || {};
  const en = isEnglishLocale();
  const rawResult = raw.result || {};
  const rawEnResult = (raw.en && raw.en.result) || {};
  const result = {};
  for (const k of Object.keys(DEFAULT_RESULT_ZH)) {
    if (en) {
      if (rawEnResult[k]) result[k] = rawEnResult[k];
      else if (rawResult[k] && rawResult[k] !== DEFAULT_RESULT_ZH[k] && !/[\u4e00-\u9fff]/.test(rawResult[k])) {
        result[k] = rawResult[k];
      } else result[k] = DEFAULT_RESULT_EN[k];
    } else {
      result[k] = rawResult[k] || DEFAULT_RESULT_ZH[k];
    }
  }
  return { ...raw, result };
}

function readLocalResultFallback() {
  if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') return null;
  try {
    const raw = wx.getStorageSync(LAST_RESULT_FALLBACK_KEY);
    return raw && typeof raw === 'object' && raw.result ? raw : null;
  } catch (_) {
    return null;
  }
}

function saveLocalResultFallback(payload) {
  if (typeof wx === 'undefined' || typeof wx.setStorageSync !== 'function' || !payload || !payload.result) return;
  try {
    const r = payload.result;
    wx.setStorageSync(LAST_RESULT_FALLBACK_KEY, {
      songTitle: payload.songTitle || '',
      roleName: payload.roleName || '',
      songId: payload.songId || '',
      revision: payload.revision || '',
      role: payload.role || 'S',
      bpm: payload.bpm || '',
      mode: payload.mode,
      calibratedHeadphone: payload.calibratedHeadphone,
      measureNumbers: Array.isArray(payload.measureNumbers) ? payload.measureNumbers : undefined,
      measures: Array.isArray(payload.measures) ? payload.measures : undefined,
      result: {
        coverage: r.coverage,
        pitchAccuracy: r.pitchAccuracy,
        pitchConclusion: r.pitchConclusion,
        eligibleSeconds: r.eligibleSeconds,
        judgedSeconds: r.judgedSeconds,
        meanCents: r.meanCents,
        centsBias: r.centsBias,
        octaveHint: r.octaveHint,
        octaveHintText: r.octaveHintText,
        mode: r.mode,
        problemMeasures: Array.isArray(r.problemMeasures) ? r.problemMeasures : [],
        problemOccurrences: Array.isArray(r.problemOccurrences) ? r.problemOccurrences : undefined,
        rhythm: r.rhythm || null,
        latency: r.latency || null,
      },
    });
  } catch (_) { /* ignore storage errors */ }
}

function resolveMeanCents(r) {
  if (r && r.meanCents !== null && r.meanCents !== undefined && Number.isFinite(Number(r.meanCents))) {
    return Math.round(Number(r.meanCents) * 10) / 10;
  }
  const notes = Array.isArray(r && r.notes) ? r.notes : [];
  let sum = 0;
  let weight = 0;
  for (const n of notes) {
    if (n && n.judgedSeconds > 0 && n.meanCents !== null && n.meanCents !== undefined && Number.isFinite(Number(n.meanCents))) {
      sum += Number(n.meanCents) * Number(n.judgedSeconds);
      weight += Number(n.judgedSeconds);
    }
  }
  return weight > 0 ? Math.round((sum / weight) * 10) / 10 : null;
}

function formatCentsDiagnostic(meanCents, en) {
  if (meanCents === null || !Number.isFinite(meanCents)) return '';
  const rounded = Math.round(meanCents);
  if (en) {
    if (Math.abs(meanCents) <= 15) return `Pitch centered (${rounded >= 0 ? '+' : ''}${rounded} cents avg)`;
    return meanCents > 15
      ? `Trending ~${Math.abs(rounded)} cents sharp on average`
      : `Trending ~${Math.abs(rounded)} cents flat on average`;
  }
  if (Math.abs(meanCents) <= 15) {
    return `音准整体居中（平均偏差 ${rounded > 0 ? '+' : ''}${rounded} 音分）`;
  }
  return meanCents > 15
    ? `整体偏高约 ${Math.abs(rounded)} 音分，建议放松喉部往下找音`
    : `整体偏低约 ${Math.abs(rounded)} 音分，注意气息托住音高`;
}

function resolveOctaveDiagnostic(r, en) {
  if (!r) return '';
  if (!en && typeof r.octaveHintText === 'string' && r.octaveHintText.trim()) {
    return r.octaveHintText.trim();
  }
  let hint = r.octaveHint || null;
  if (!hint && Array.isArray(r.notes) && r.notes.length) {
    let highSec = 0;
    let lowSec = 0;
    let totalSec = 0;
    for (const n of r.notes) {
      if (!n || !(n.judgedSeconds > 0)) continue;
      totalSec += n.judgedSeconds;
      if (n.status === 'octave-high') highSec += n.judgedSeconds;
      else if (n.status === 'octave-low') lowSec += n.judgedSeconds;
    }
    if (totalSec > 0) {
      if (lowSec / totalSec >= 0.6) hint = 'octave-low';
      else if (highSec / totalSec >= 0.6) hint = 'octave-high';
    }
  }
  if (hint === 'octave-low') {
    return en
      ? 'Singing ~1 octave low; try switching to lower voice or -1 octave.'
      : '检测到整体偏低一个八度，可切到男声或降八度模式';
  }
  if (hint === 'octave-high') {
    return en
      ? 'Singing ~1 octave high; try switching to upper voice or +1 octave.'
      : '检测到整体偏高一个八度，可切到女声或升八度模式';
  }
  return typeof hint === 'string' ? hint : '';
}

function normalizeProblemOccurrences(incoming, en) {
  const r = incoming.result;
  const measureNumbers = Array.isArray(incoming.measureNumbers) ? incoming.measureNumbers : null;
  const measureMeta = Array.isArray(incoming.measures) ? incoming.measures : null;
  const seenRanges = new Set();
  const occurrences = [];

  if (Array.isArray(r.problemOccurrences) && r.problemOccurrences.length) {
    for (const item of r.problemOccurrences) {
      if (!item || typeof item !== 'object') continue;
      const fromOccurrence = Number.isInteger(item.fromOccurrence)
        ? item.fromOccurrence
        : (Number.isInteger(item.occurrenceIndex) ? item.occurrenceIndex : 0);
      const toOccurrence = Number.isInteger(item.toOccurrence)
        ? item.toOccurrence
        : fromOccurrence;
      const rangeKey = `${fromOccurrence}:${toOccurrence}`;
      if (seenRanges.has(rangeKey)) continue;
      seenRanges.add(rangeKey);
      const numText = item.measureNumber !== undefined && item.measureNumber !== null
        ? String(item.measureNumber)
        : String((Number.isInteger(item.measureIndex0) ? item.measureIndex0 : fromOccurrence) + 1);
      const endText = item.endMeasureNumber ? String(item.endMeasureNumber) : '';
      const pass = Number.isInteger(item.pass) && item.pass > 0 ? item.pass : 1;
      const fallbackLabel = en
        ? `Measure ${endText ? `${numText}-${endText}` : numText}${pass > 1 ? ` · Pass ${pass}` : ''}`
        : `第 ${endText ? `${numText}–${endText}` : numText} 小节${pass > 1 ? ` · 第 ${pass} 遍` : ''}`;
      occurrences.push({
        key: rangeKey,
        occurrenceIndex: Number.isInteger(item.occurrenceIndex) ? item.occurrenceIndex : fromOccurrence,
        fromOccurrence,
        toOccurrence,
        measureNumber: numText,
        pass,
        label: (!en && typeof item.label === 'string' && item.label.trim()) ? item.label.trim() : fallbackLabel,
        reason: item.reason || 'pitch',
      });
    }
    return occurrences;
  }

  for (const idx of (r.problemMeasures || [])) {
    const meta = measureMeta && measureMeta[idx];
    const fromOccurrence = meta && Number.isInteger(meta.occurrenceIndex) ? meta.occurrenceIndex : idx;
    const toOccurrence = fromOccurrence;
    const rangeKey = `${fromOccurrence}:${toOccurrence}`;
    if (seenRanges.has(rangeKey)) continue;
    seenRanges.add(rangeKey);
    const num = (meta && meta.measureNumber !== undefined)
      ? meta.measureNumber
      : ((measureNumbers && measureNumbers[idx] !== undefined) ? measureNumbers[idx] : (idx + 1));
    const pass = meta && Number.isInteger(meta.pass) && meta.pass > 0 ? meta.pass : 1;
    const label = en
      ? `Measure ${num}${pass > 1 ? ` · Pass ${pass}` : ''}`
      : `第 ${num} 小节${pass > 1 ? ` · 第 ${pass} 遍` : ''}`;
    occurrences.push({
      key: rangeKey,
      occurrenceIndex: fromOccurrence,
      fromOccurrence,
      toOccurrence,
      measureNumber: String(num),
      pass,
      label,
      reason: 'pitch',
    });
  }
  return occurrences;
}

function formatDateShort(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}/${day}`;
}

function buildHistoryDisplay(songId, en) {
  const all = songId ? listPracticeHistory(songId) : [];
  const recent = all.slice(-10);
  const bars = recent.map((item, idx) => ({
    id: item.id || `bar-${idx}`,
    scorePercent: item.scorePercent,
    heightPercent: Math.max(12, Math.min(100, item.scorePercent)),
    label: `#${all.length - recent.length + idx + 1}`,
    dateText: formatDateShort(item.createdAt),
    isLatest: idx === recent.length - 1,
  }));
  let trendText = '';
  if (all.length === 1) {
    trendText = en ? 'First valid calibrated session saved locally.' : '已记录第 1 次有效耳机练唱成绩。';
  } else if (all.length >= 2) {
    const prev = all[all.length - 2].scorePercent;
    const curr = all[all.length - 1].scorePercent;
    const diff = curr - prev;
    const sign = diff > 0 ? '+' : '';
    trendText = en
      ? `${all.length} calibrated sessions (${sign}${diff} pts vs last)`
      : `已记录 ${all.length} 次有效练唱（较上次 ${sign}${diff} 分）`;
  }
  return { historyBars: bars, historyTotal: all.length, historyTrendText: trendText };
}

Page({
  data: {
    branding: null,
    songTitle: '',
    roleName: '',
    hasResult: false,
    calibratedHeadphone: false,
    mode: 'speaker_follow',
    coveragePercent: 0,
    accuracyPercent: null,
    scorePercent: null,
    showConclusion: false,
    showScore: false,
    scoreStatusText: '',
    centsDiagnostic: '',
    octaveDiagnostic: '',
    problemMeasures: [],
    problemOccurrences: [],
    rhythmEstimated: false,
    historyBars: [],
    historyTotal: 0,
    historyTrendText: '',
    songId: '',
    role: 'S',
    bpm: '',
  },

  onLoad(options) {
    const en = isEnglishLocale();
    const branding = resolveResultBranding();
    const incoming = (app && app.globalData && (app.globalData.lastPracticeResult || app.globalData.lastPractice)) || null;
    if (app && app.globalData) {
      app.globalData.lastPracticeResult = null;
      app.globalData.lastPractice = null;
    }
    try {
      wx.setNavigationBarTitle({ title: branding.result.title });
    } catch (err) {
      /* 部分宿主不支持动态标题 */
    }

    const activePayload = (incoming && incoming.result) ? incoming : readLocalResultFallback();
    if (!activePayload || !activePayload.result) {
      const songId = options && options.songId ? String(options.songId) : '';
      const historyDisplay = buildHistoryDisplay(songId, en);
      this.setData({
        branding,
        hasResult: false,
        songId,
        ...historyDisplay,
      });
      return;
    }

    if (incoming && incoming.result) {
      saveLocalResultFallback(incoming);
    }

    const r = activePayload.result;
    const calibratedHeadphone = typeof activePayload.calibratedHeadphone === 'boolean'
      ? activePayload.calibratedHeadphone
      : (activePayload.mode === 'headphone_calibrated' || r.mode === 'headphone_calibrated'
        ? true
        : (activePayload.mode === 'speaker_follow' || r.mode === 'speaker_follow'
          ? false
          : Boolean(r.latency && r.latency.calibrated === true)));
    const mode = activePayload.mode || r.mode || (calibratedHeadphone ? 'headphone_calibrated' : 'speaker_follow');
    const hasPitchConclusion = r.pitchConclusion !== null && r.pitchConclusion !== undefined && Number.isFinite(Number(r.pitchConclusion));
    const showScore = calibratedHeadphone && hasPitchConclusion;
    const scorePercent = showScore ? Math.round(Number(r.pitchConclusion) * 100) : null;

    let scoreStatusText = '';
    if (!calibratedHeadphone) {
      scoreStatusText = branding.result.speakerFollowNotice;
    } else if (!hasPitchConclusion) {
      scoreStatusText = branding.result.unratableNotice;
    }

    const meanCents = resolveMeanCents(r);
    const centsDiagnostic = formatCentsDiagnostic(meanCents, en);
    const octaveDiagnostic = resolveOctaveDiagnostic(r, en);

    const measureNumbers = Array.isArray(activePayload.measureNumbers) ? activePayload.measureNumbers : null;
    const problemMeasures = [];
    const seen = new Set();
    for (const idx of (r.problemMeasures || [])) {
      const num = (measureNumbers && measureNumbers[idx] !== undefined) ? measureNumbers[idx] : (idx + 1);
      if (!seen.has(num)) {
        seen.add(num);
        problemMeasures.push(num);
      }
    }
    const problemOccurrences = normalizeProblemOccurrences(activePayload, en);

    if (incoming && incoming.result) {
      recordPracticeSession({
        id: activePayload.attemptId,
        songId: activePayload.songId,
        revision: activePayload.revision || '',
        partRole: activePayload.role || 'S',
        scorePercent: hasPitchConclusion ? Math.round(Number(r.pitchConclusion) * 100) : null,
        coveragePercent: Math.round((r.coverage || 0) * 100),
        meanCents,
        mode,
        pitchConclusion: r.pitchConclusion,
        eligibleSeconds: r.eligibleSeconds !== undefined ? r.eligibleSeconds : (r.judgedSeconds || 0),
      });
    }

    const historyDisplay = buildHistoryDisplay(activePayload.songId, en);

    this.setData({
      branding,
      hasResult: true,
      calibratedHeadphone,
      mode,
      songTitle: activePayload.songTitle || '',
      roleName: activePayload.roleName || '',
      songId: activePayload.songId || '',
      role: activePayload.role || 'S',
      bpm: activePayload.bpm || '',
      coveragePercent: Math.round((r.coverage || 0) * 100),
      accuracyPercent: r.pitchAccuracy === null || r.pitchAccuracy === undefined ? null : Math.round(r.pitchAccuracy * 100),
      scorePercent,
      showConclusion: showScore,
      showScore,
      scoreStatusText,
      centsDiagnostic,
      octaveDiagnostic,
      problemMeasures,
      problemOccurrences,
      rhythmEstimated: !!(r.rhythm && r.rhythm.estimated),
      ...historyDisplay,
    });
  },

  handleJumpOccurrence(e) {
    const dataset = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const fromOccurrence = Number(dataset.from);
    const toOccurrence = Number(dataset.to);
    if (!Number.isInteger(fromOccurrence) || fromOccurrence < 0) return;
    const endOccurrence = Number.isInteger(toOccurrence) && toOccurrence >= fromOccurrence ? toOccurrence : fromOccurrence;
    const bpmPart = this.data.bpm ? '&bpm=' + encodeURIComponent(this.data.bpm) : '';
    wx.redirectTo({
      url: '/subpackages/score/workbench/workbench?songId=' + encodeURIComponent(this.data.songId)
        + '&mode=practice&role=' + encodeURIComponent(this.data.role || 'S')
        + '&fromOccurrence=' + fromOccurrence
        + '&toOccurrence=' + endOccurrence
        + '&autoLoop=1'
        + bpmPart,
    });
  },

  handleRetry() {
    const bpmPart = this.data.bpm ? '&bpm=' + encodeURIComponent(this.data.bpm) : '';
    wx.redirectTo({
      url: '/subpackages/score/workbench/workbench?mode=practice&songId=' + encodeURIComponent(this.data.songId)
        + '&role=' + encodeURIComponent(this.data.role || 'S') + bpmPart,
    });
  },

  handleCalibrate() {
    wx.navigateTo({
      url: '/subpackages/practice/calibration/calibration',
    });
  },

  handleBack() {
    wx.switchTab({ url: '/pages/select/select' });
  },

  handleGoAbout() {
    wx.switchTab({ url: '/pages/about/about' });
  },
});
