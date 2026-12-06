/**
 * 音准/节奏统计，移植自 src/choir/comparison.ts（上游 MIT）。
 * 判定常数与网页版一致：A4=440 Hz，±50 音分，严格八度识别；
 * 音符两端各去掉 min(80ms, 15%) 过渡区；覆盖率 <50% 不给整段结论。
 * 仅设备端会话内使用，不上传任何证据。
 */

const PITCH_WINDOW = 4096;

function frequencyOfMidi(midi) { return 440 * Math.pow(2, (midi - 69) / 12); }
function pitchCents(actual, midi) { return 1200 * Math.log2(actual / frequencyOfMidi(midi)); }

/** @returns {'correct'|'sharp'|'flat'|'octave-high'|'octave-low'} */
function centsStatus(cents) {
  if (Math.abs(cents) <= 50) return 'correct';
  if (Math.abs(cents - 1200) <= 50) return 'octave-high';
  if (Math.abs(cents + 1200) <= 50) return 'octave-low';
  return cents > 0 ? 'sharp' : 'flat';
}

function core(note, sampleRate) {
  const duration = note.endSeconds - note.startSeconds;
  const trim = Math.min(0.08, duration * 0.15);
  return {
    start: note.startSeconds + trim,
    end: note.endSeconds - trim,
    eligible: duration < PITCH_WINDOW / sampleRate ? 0 : duration - 2 * trim,
  };
}

function findMeasureByOccurrence(measures, occurrenceIndex) {
  if (!Array.isArray(measures) || !Number.isInteger(occurrenceIndex)) return null;
  const matched = measures.find((m) => m && m.occurrenceIndex === occurrenceIndex);
  if (matched) return matched;
  const hasExplicitOccurrence = measures.some((m) => m && Number.isInteger(m.occurrenceIndex));
  return !hasExplicitOccurrence && measures[occurrenceIndex] ? measures[occurrenceIndex] : null;
}

function resolveMeasureForNote(plan, note) {
  const measures = Array.isArray(plan.measures) ? plan.measures : [];
  if (Number.isInteger(note.occurrenceIndex)) {
    const matched = findMeasureByOccurrence(measures, note.occurrenceIndex);
    if (matched) return { m: matched, occIdx: note.occurrenceIndex };
  }
  if (Number.isInteger(note.measureIndex) && measures[note.measureIndex]) {
    const m = measures[note.measureIndex];
    return { m, occIdx: Number.isInteger(m.occurrenceIndex) ? m.occurrenceIndex : note.measureIndex };
  }
  const idx = measures.findIndex((m) => m.startSeconds <= note.startSeconds + 1e-6 && m.endSeconds > note.startSeconds);
  if (idx >= 0) {
    const m = measures[idx];
    return { m, occIdx: Number.isInteger(m.occurrenceIndex) ? m.occurrenceIndex : idx };
  }
  return { m: null, occIdx: Number.isInteger(note.occurrenceIndex) ? note.occurrenceIndex : 0 };
}

function formatOccurrenceLabel(measureNumber, endMeasureNumber, pass) {
  const displayMeasure = endMeasureNumber && endMeasureNumber !== measureNumber
    ? `${measureNumber}–${endMeasureNumber}`
    : String(measureNumber);
  return `第 ${displayMeasure} 小节 · 第 ${pass} 遍`;
}

const noteOrderCache = new WeakMap();

function inspectNoteOrder(notes) {
  const cached = noteOrderCache.get(notes);
  if (cached && cached.length === notes.length) return cached;
  let sorted = true;
  let disjoint = true;
  for (let i = 0; i < notes.length; i++) {
    const cur = notes[i];
    if (!cur || !Number.isFinite(cur.startSeconds) || !Number.isFinite(cur.endSeconds)) {
      sorted = false;
      disjoint = false;
      break;
    }
    if (i > 0) {
      const prev = notes[i - 1];
      if (cur.startSeconds < prev.startSeconds) {
        sorted = false;
        disjoint = false;
        break;
      }
      if (cur.startSeconds < prev.endSeconds) disjoint = false;
    }
  }
  const info = { length: notes.length, sorted, disjoint };
  noteOrderCache.set(notes, info);
  return info;
}

function findLiveNote(notes, seconds) {
  if (!Array.isArray(notes) || !notes.length || !Number.isFinite(seconds)) return null;
  const order = inspectNoteOrder(notes);
  if (!order.sorted) {
    return notes.find((n) => n && n.startSeconds <= seconds && n.endSeconds > seconds) || null;
  }
  if (seconds < notes[0].startSeconds) return null;
  let lo = 0;
  let hi = notes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (notes[mid].startSeconds <= seconds) lo = mid;
    else hi = mid - 1;
  }
  if (order.disjoint) {
    const candidate = notes[lo];
    return candidate && candidate.startSeconds <= seconds && candidate.endSeconds > seconds ? candidate : null;
  }
  // Sorted by startSeconds with possible overlaps: match the earliest note just like Array.prototype.find.
  let earliest = null;
  for (let i = lo; i >= 0; i--) {
    const n = notes[i];
    if (n.startSeconds <= seconds && n.endSeconds > seconds) earliest = n;
  }
  return earliest;
}

/** 实时判定：当前帧相对当前计划音符的状态。 */
function liveComparison(plan, frame, seconds, sampleRate) {
  if (frame.state !== 'pitched' || frame.frequency === null) {
    return { state: frame.state === 'silent' ? 'silent' : 'uncertain' };
  }
  const note = findLiveNote(plan.notes, seconds);
  if (!note) return { state: 'rest-voice' };
  const c = core(note, sampleRate);
  if (!c.eligible) return { state: 'unjudgeable', key: note.key };
  if (seconds < c.start || seconds > c.end) return { state: 'transition', key: note.key };
  const cents = pitchCents(frame.frequency, note.pitch);
  return { state: centsStatus(cents), cents, key: note.key };
}

/**
 * 会话内练习证据累计与结果统计（对应网页版 PracticeComparison）。
 * 缺失采样永远不会变成唱对的音符，也不会从覆盖率里消失。
 */
class PracticeComparison {
  constructor(plan, fingerprint, attempt, sampleRate, latency) {
    this.plan = plan;
    this.fingerprint = fingerprint;
    this.attempt = attempt;
    this.sampleRate = sampleRate;
    this.latency = latency; // {seconds, calibrated}
    this._evidence = [];
    this._onsets = [];
    this._gaps = [];
    this._lastMidi = null;
    this._silence = false;
    this._candidate = null;
  }

  add(frame, planSeconds, active, floor) {
    const f = floor || 0;
    const t = planSeconds - this.latency.seconds;
    if (frame.state === 'pitched' && frame.frequency) {
      const midi = 69 + 12 * Math.log2(frame.frequency / 440);
      const changed = this._lastMidi !== null && Math.abs(midi - this._lastMidi) > 0.8;
      if (this._candidate && Math.abs(midi - this._candidate.midi) < 0.4) {
        this._candidate.frames++;
      } else if (this._silence || changed) {
        this._candidate = { seconds: t, midi, frames: 1, active };
      } else {
        this._candidate = null;
      }
      if (this._candidate && this._candidate.frames >= 2) {
        if (this._candidate.active && this._candidate.seconds >= f && this._candidate.seconds >= 0) {
          this._onsets.push({ seconds: this._candidate.seconds, midi: this._candidate.midi });
        }
        this._candidate = null;
        this._silence = false;
      }
      this._lastMidi = midi;
    } else {
      this._lastMidi = null;
      this._candidate = null;
      this._silence = frame.state === 'silent';
    }
    if (!active) return;
    const start = Math.max(f, 0, t - frame.duration / 2);
    const end = Math.min(this.plan.durationSeconds, t + frame.duration / 2);
    if (end > start) this._evidence.push({ start, end, frequency: frame.frequency, state: frame.state });
  }

  gap(gap) {
    const from = Math.max(0, gap.from - this.latency.seconds);
    const to = Math.min(this.plan.durationSeconds, gap.to - this.latency.seconds);
    if (to > from) this._gaps.push({ from, to });
    this._lastMidi = null;
    this._silence = false;
    this._candidate = null;
  }

  result() {
    // 去重/裁剪重叠帧区间，重试与投递顺序不能虚增时长
    let cursor = 0;
    let evidence = this._evidence.slice().sort((a, b) => a.start - b.start).flatMap((f) => {
      const start = Math.max(cursor, f.start);
      cursor = Math.max(cursor, f.end);
      return f.end > start ? [Object.assign({}, f, { start })] : [];
    });
    for (const gap of this._gaps) {
      evidence = evidence.flatMap((f) => {
        if (f.end <= gap.from || f.start >= gap.to) return [f];
        const pieces = [];
        if (f.start < gap.from) pieces.push(Object.assign({}, f, { end: gap.from }));
        if (f.end > gap.to) pieces.push(Object.assign({}, f, { start: gap.to }));
        return pieces;
      });
    }

    let pitchedCount = 0;
    let uncertainCount = 0;
    let silentCount = 0;
    for (const f of evidence) {
      if (f.state === 'pitched' && f.frequency) pitchedCount += 1;
      else if (f.state === 'silent') silentCount += 1;
      else uncertainCount += 1;
    }

    let matchedPitchedCount = 0;
    let octaveHighCount = 0;
    let octaveLowCount = 0;
    let totalSumCents = 0;

    const observedOnsets = this._onsets.filter(
      (o) => !this._gaps.some((g) => o.seconds >= g.from && o.seconds < g.to));
    const used = new Set();
    const plan = this.plan;
    const notes = plan.notes.map((note, ni) => {
      const c = core(note, this.sampleRate);
      const buckets = new Map();
      let judged = 0, correct = 0, silent = 0, uncertain = 0, sumCents = 0;
      if (c.eligible) {
        for (const f of evidence) {
          if (f.start >= c.end) break;
          if (f.end <= c.start) continue;
          const weight = Math.max(0, Math.min(c.end, f.end) - Math.max(c.start, f.start));
          let state = f.state === 'silent' ? 'silent' : 'uncertain';
          if (f.state === 'pitched' && f.frequency) {
            const cents = pitchCents(f.frequency, note.pitch);
            state = centsStatus(cents);
            judged += weight;
            sumCents += cents * weight;
            totalSumCents += cents * weight;
            matchedPitchedCount += 1;
            if (state === 'correct') correct += weight;
            else if (state === 'octave-high') octaveHighCount += 1;
            else if (state === 'octave-low') octaveLowCount += 1;
          } else if (state === 'silent') {
            silent += weight;
          } else {
            uncertain += weight;
          }
          buckets.set(state, (buckets.get(state) || 0) + weight);
        }
      }
      const gapSeconds = Math.max(0, c.eligible - judged - silent - uncertain);
      const tempos = Array.isArray(plan.tempos) ? plan.tempos : [];
      let bpm = (tempos[0] && Number.isFinite(tempos[0].bpm) && tempos[0].bpm > 0) ? tempos[0].bpm : 90;
      for (const tempo of tempos) {
        if (tempo && Number.isFinite(tempo.t) && tempo.t <= note.startBeat + 1e-9 && Number.isFinite(tempo.bpm) && tempo.bpm > 0) {
          bpm = tempo.bpm;
        }
      }
      const tolerance = Math.max(0.12, 0.2 * 60 / bpm);
      const limit = Math.min(0.5, Math.max(0.24, tolerance * 2));
      const previous = plan.notes[ni - 1], next = plan.notes[ni + 1];
      const low = Math.max(0, note.startSeconds - limit, previous ? (previous.startSeconds + note.startSeconds) / 2 : 0);
      const high = Math.min(note.startSeconds + limit, next ? (note.startSeconds + next.startSeconds) / 2 : Infinity);
      let onset = null, best = Infinity;
      if (c.eligible) {
        for (let i = 0; i < observedOnsets.length; i++) {
          const o = observedOnsets[i];
          if (!used.has(i) && o.seconds >= low && o.seconds <= high && Math.abs(o.seconds - note.startSeconds) < best) {
            onset = i;
            best = Math.abs(o.seconds - note.startSeconds);
          }
        }
      }
      if (onset !== null) used.add(onset);
      const offset = onset === null ? null : observedOnsets[onset].seconds - note.startSeconds;
      let dominant = 'uncertain', dominantWeight = -1;
      for (const entry of buckets) if (entry[1] > dominantWeight) { dominant = entry[0]; dominantWeight = entry[1]; }
      const status = !c.eligible ? 'unjudgeable'
        : judged / c.eligible < 0.5 ? (silent > uncertain + gapSeconds ? 'silent' : 'uncertain')
        : dominant;

      const { m, occIdx } = resolveMeasureForNote(plan, note);
      const occurrenceIndex = Number.isInteger(note.occurrenceIndex) ? note.occurrenceIndex : occIdx;
      const measureIndex0 = Number.isInteger(note.measureIndex0) ? note.measureIndex0
        : (Number.isInteger(m?.measureIndex0) ? m.measureIndex0
          : (Number.isInteger(note.measureIndex) ? note.measureIndex
            : (Number.isInteger(note.measure) ? Math.max(0, note.measure - 1) : 0)));
      const sourceMeasureId = note.sourceMeasureId ?? m?.sourceMeasureId ?? ('m-' + measureIndex0);
      const measureNumber = note.measureNumber ?? m?.measureNumber
        ?? String(Number.isInteger(m?.measure) ? m.measure : (Number.isInteger(note.measure) ? note.measure : measureIndex0 + 1));
      const noteId = note.noteId ?? (note.elementId !== undefined ? (note.elementId + ':0') : ('note:' + occurrenceIndex + ':' + ni));
      const pass = Number.isInteger(m?.pass) ? m.pass : (Number.isInteger(m?.occurrence) ? m.occurrence + 1 : 1);

      return {
        key: note.key,
        measure: note.measure,
        occurrenceIndex,
        sourceMeasureId,
        measureIndex0,
        measureNumber,
        noteId,
        pass,
        eligibleSeconds: c.eligible,
        judgedSeconds: judged,
        correctSeconds: correct,
        silenceSeconds: silent,
        uncertainSeconds: uncertain,
        gapSeconds,
        meanCents: judged ? sumCents / judged : null,
        status,
        onsetOffsetSeconds: offset,
        onsetToleranceSeconds: tolerance,
        onsetWithinTolerance: offset === null ? null : Math.abs(offset) <= tolerance,
      };
    });

    // 休止区间发声统计（固定时间线，不做自由时间伸缩）
    let restVoicingSeconds = 0;
    for (const rest of plan.rests) {
      for (const f of evidence) {
        if (f.state === 'pitched' && f.frequency) {
          restVoicingSeconds += Math.max(0, Math.min(rest.endSeconds, f.end) - Math.max(rest.startSeconds, f.start));
        }
      }
    }
    const eligibleSeconds = notes.reduce((a, n) => a + n.eligibleSeconds, 0);
    const judgedSeconds = notes.reduce((a, n) => a + n.judgedSeconds, 0);
    const correctSeconds = notes.reduce((a, n) => a + n.correctSeconds, 0);
    const coverage = eligibleSeconds ? Math.min(1, judgedSeconds / eligibleSeconds) : 0;
    const accuracy = judgedSeconds ? correctSeconds / judgedSeconds : null;
    const meanCents = judgedSeconds > 0 ? totalSumCents / judgedSeconds : null;
    const centsBias = meanCents === null ? null
      : (Math.abs(meanCents) <= 20 ? 'balanced' : (meanCents > 0 ? 'sharp' : 'flat'));

    let octaveHint = null;
    if (coverage >= 0.4 && accuracy !== null && accuracy < 0.25 && matchedPitchedCount > 0) {
      if (octaveLowCount / matchedPitchedCount >= 0.6) octaveHint = 'octave-low';
      else if (octaveHighCount / matchedPitchedCount >= 0.6) octaveHint = 'octave-high';
    }
    const octaveHintText = octaveHint === 'octave-low'
      ? '检测到整体偏低一个八度，可切到男声或降八度模式'
      : (octaveHint === 'octave-high' ? '检测到整体偏高一个八度，可切到女声或升八度模式' : null);

    const onsets = notes.filter((n) => n.onsetOffsetSeconds !== null);
    const problems = new Set();
    const occProblems = new Map();
    const measures = Array.isArray(plan.measures) ? plan.measures : [];

    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const lowNoteCoverage = !!(n.eligibleSeconds && n.judgedSeconds / n.eligibleSeconds < 0.9);
      const offPitch = !!(n.judgedSeconds && n.correctSeconds / n.judgedSeconds < 0.8);
      const offRhythm = n.onsetWithinTolerance === false;
      if (lowNoteCoverage || offPitch || offRhythm) {
        const target = plan.notes[i];
        measures.forEach((m, k) => {
          if (m.startSeconds < target.endSeconds && m.endSeconds > target.startSeconds) problems.add(k);
        });

        const spanOccs = Array.isArray(target.tiedSpans)
          ? target.tiedSpans.map((s) => s.occurrenceIndex).filter(Number.isInteger)
          : [];
        const fromOccurrence = spanOccs.length ? Math.min(n.occurrenceIndex, ...spanOccs) : n.occurrenceIndex;
        const toOccurrence = spanOccs.length ? Math.max(n.occurrenceIndex, ...spanOccs) : n.occurrenceIndex;
        const fromM = findMeasureByOccurrence(measures, fromOccurrence);
        const endM = toOccurrence !== fromOccurrence ? findMeasureByOccurrence(measures, toOccurrence) : null;
        const startMeasureNumber = fromM
          ? (fromM.measureNumber ?? String(Number.isInteger(fromM.measure) ? fromM.measure : (fromOccurrence + 1)))
          : n.measureNumber;
        const endMeasureNumber = endM
          ? (endM.measureNumber ?? String(Number.isInteger(endM.measure) ? endM.measure : (toOccurrence + 1)))
          : null;
        const startPass = fromM && Number.isInteger(fromM.pass) ? fromM.pass : n.pass;

        const reasons = [];
        if (offPitch) reasons.push('pitch');
        if (offRhythm) reasons.push('rhythm');
        if (lowNoteCoverage && !offPitch) reasons.push('coverage');

        const occKey = n.occurrenceIndex;
        const existing = occProblems.get(occKey);
        if (!existing) {
          occProblems.set(occKey, {
            occurrenceIndex: n.occurrenceIndex,
            fromOccurrence,
            toOccurrence,
            sourceMeasureId: n.sourceMeasureId,
            measureIndex0: n.measureIndex0,
            measureNumber: startMeasureNumber,
            endMeasureNumber: endMeasureNumber && endMeasureNumber !== startMeasureNumber ? endMeasureNumber : null,
            pass: startPass,
            noteId: n.noteId,
            reasons,
            _sumCents: n.meanCents !== null ? n.meanCents * n.judgedSeconds : 0,
            _judgedSeconds: n.judgedSeconds,
          });
        } else {
          if (toOccurrence > existing.toOccurrence) {
            existing.toOccurrence = toOccurrence;
            if (endMeasureNumber && endMeasureNumber !== existing.measureNumber) {
              existing.endMeasureNumber = endMeasureNumber;
            }
          }
          for (const r of reasons) {
            if (!existing.reasons.includes(r)) existing.reasons.push(r);
          }
          if (n.meanCents !== null) {
            existing._sumCents += n.meanCents * n.judgedSeconds;
            existing._judgedSeconds += n.judgedSeconds;
          }
        }
      }
    }
    if (restVoicingSeconds > 0.05) {
      measures.forEach((m, k) => {
        if (plan.rests.some((r) => evidence.some((f) => f.state === 'pitched'
          && Math.min(m.endSeconds, r.endSeconds, f.end) - Math.max(m.startSeconds, r.startSeconds, f.start) > 0.05))) {
          problems.add(k);
          const occIdx = Number.isInteger(m.occurrenceIndex) ? m.occurrenceIndex : k;
          const existing = occProblems.get(occIdx);
          if (existing) {
            if (!existing.reasons.includes('rest-voice')) existing.reasons.push('rest-voice');
          } else {
            const measureIndex0 = Number.isInteger(m.measureIndex0) ? m.measureIndex0
              : (Number.isInteger(m.measure) ? Math.max(0, m.measure - 1) : k);
            const measureNumber = m.measureNumber ?? String(Number.isInteger(m.measure) ? m.measure : (measureIndex0 + 1));
            const pass = Number.isInteger(m.pass) ? m.pass : (Number.isInteger(m.occurrence) ? m.occurrence + 1 : 1);
            occProblems.set(occIdx, {
              occurrenceIndex: occIdx,
              fromOccurrence: occIdx,
              toOccurrence: occIdx,
              sourceMeasureId: m.sourceMeasureId ?? ('m-' + measureIndex0),
              measureIndex0,
              measureNumber,
              endMeasureNumber: null,
              pass,
              noteId: null,
              reasons: ['rest-voice'],
              _sumCents: 0,
              _judgedSeconds: 0,
            });
          }
        }
      });
    }

    const problemOccurrences = Array.from(occProblems.values())
      .sort((a, b) => a.occurrenceIndex - b.occurrenceIndex)
      .map((entry) => ({
        occurrenceIndex: entry.occurrenceIndex,
        fromOccurrence: entry.fromOccurrence,
        toOccurrence: entry.toOccurrence,
        sourceMeasureId: entry.sourceMeasureId,
        measureIndex0: entry.measureIndex0,
        measureNumber: entry.measureNumber,
        endMeasureNumber: entry.endMeasureNumber,
        pass: entry.pass,
        noteId: entry.noteId,
        label: formatOccurrenceLabel(entry.measureNumber, entry.endMeasureNumber, entry.pass),
        reason: entry.reasons[0] || 'pitch',
        reasons: entry.reasons,
        meanCents: entry._judgedSeconds > 0 ? entry._sumCents / entry._judgedSeconds : null,
      }));

    return {
      version: 1,
      fingerprint: this.fingerprint,
      role: plan.role,
      speed: plan.speed,
      octave: plan.octave,
      attempt: this.attempt,
      notes,
      coverage,
      pitchAccuracy: accuracy,
      pitchConclusion: coverage >= 0.5 ? accuracy : null,
      unratableReason: coverage < 0.5 ? 'COVERAGE_TOO_LOW' : null,
      meanCents,
      centsBias,
      octaveHint,
      octaveHintText,
      diagnostics: {
        pitchedCount,
        uncertainCount,
        silentCount,
        matchedPitchedCount,
        octaveHighCount,
        octaveLowCount,
      },
      eligibleSeconds,
      judgedSeconds,
      restVoicingSeconds,
      rhythm: {
        judged: onsets.length,
        withinTolerance: onsets.filter((n) => n.onsetWithinTolerance).length,
        meanAbsoluteOffsetSeconds: onsets.length
          ? onsets.reduce((sum, n) => sum + Math.abs(n.onsetOffsetSeconds), 0) / onsets.length : null,
        estimated: !this.latency.calibrated,
      },
      gaps: this._gaps.map((g) => ({ from: g.from, to: g.to })),
      problemMeasures: Array.from(problems).sort((a, b) => a - b),
      problemOccurrences,
      latency: { seconds: this.latency.seconds, calibrated: this.latency.calibrated },
    };
  }
}

module.exports = {
  frequencyOfMidi,
  pitchCents,
  centsStatus,
  liveComparison,
  PracticeComparison,
};
