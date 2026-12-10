import type { ScoreDoc } from "../model/doc";
import { playSourceOfDoc } from "../model/playdoc";
import { buildTimeline, playTempo, type Timeline, type TiedSpan } from "../score/timeline";
import { TempoClock, type TempoPoint } from "../score/tempo";
import { ROLES, type ChoirRole } from "./mapping";
import { validateChoirControls } from "./musicgate";

export interface PerformanceOptions {
  role: ChoirRole;
  speed?: number;
  octave?: -1 | 0 | 1;
  semitoneTranspose?: number;
  /** Optional divisi voice selection for practice scoring (1 = Voice 1, 2 = Voice 2 with unison fallback). */
  subVoice?: 1 | 2;
  /** Inclusive indices in the expanded measure-occurrence list; omitted means whole song. */
  fromOccurrence?: number;
  toOccurrence?: number;
}
export type TiedNoteSpan = TiedSpan;

export interface PlanMeasureOccurrence {
  measure: number;
  occurrence: number;
  pass: number;
  startBeat: number;
  endBeat: number;
  time: { beats: number; beatType: number };
  startSeconds: number;
  endSeconds: number;
  assumedTempo?: boolean;
  occurrenceIndex?: number;
  sourceMeasureId?: string;
  measureIndex0?: number;
  measureNumber?: string;
  isPickup?: boolean;
}

export interface PlanNoteOccurrence {
  key: string;
  elementId: number | undefined;
  pitch: number;
  velocity: number;
  startBeat: number;
  endBeat: number;
  startSeconds: number;
  endSeconds: number;
  revision?: string;
  partRole?: ChoirRole;
  sourceMeasureId?: string;
  occurrenceIndex?: number;
  measureIndex0?: number;
  measureNumber?: string;
  noteId?: string;
  beat?: number;
  tieFromPrev?: boolean;
  tieToNext?: boolean;
  tiedSpans?: TiedNoteSpan[];
}

export interface PerformancePlan {
  version: 1; revision: string; role: ChoirRole; speed: number; octave: number;
  semitoneTranspose?: number;
  occurrencePrecise?: boolean;
  durationBeats: number; durationSeconds: number; tempos: TempoPoint[];
  notes: PlanNoteOccurrence[];
  anchors: { elementId: number | undefined; pass: number; occurrence: number; seconds: number }[];
  measures: PlanMeasureOccurrence[];
  clicks: { seconds: number; down: boolean }[];
  rests: { startSeconds: number; endSeconds: number }[];
  assumedInitialTempo: boolean;
}
export type AccompanimentOptions = Pick<PerformanceOptions, "speed" | "fromOccurrence" | "toOccurrence" | "semitoneTranspose">;
export interface AccompanimentPlan {
  revision: string;
  speed: number;
  durationSeconds: number;
  notes: {
    partId: string; staff: number; voice: number; pitch: number; velocity: number;
    startSeconds: number; endSeconds: number;
  }[];
}

export function validateSemitoneTranspose(value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < -12 || value > 12)) {
    throw new Error("Invalid practice settings");
  }
}

function sliceTiedSpans(spans: readonly TiedNoteSpan[], from: number, to: number): TiedNoteSpan[] {
  return spans.filter(s => s.endBeat > from + 1e-6 && s.startBeat < to - 1e-6)
    .map(s => ({ ...s, startBeat: Math.max(s.startBeat, from) - from, endBeat: Math.min(s.endBeat, to) - from }));
}

function restsBetweenNotes(notes: readonly PlanNoteOccurrence[], durationSeconds: number): PerformancePlan["rests"] {
  const rests: PerformancePlan["rests"] = [];
  let end = 0;
  for (const note of notes) {
    if (note.startSeconds > end) rests.push({ startSeconds: end, endSeconds: note.startSeconds });
    end = Math.max(end, note.endSeconds);
  }
  if (end < durationSeconds) rests.push({ startSeconds: end, endSeconds: durationSeconds });
  return rests;
}

export function normalizePlanTimeline(plan: PerformancePlan): PerformancePlan & { occurrencePrecise: boolean } {
  const occurrencePrecise = plan.occurrencePrecise !== false &&
    plan.measures.every(m => Number.isInteger(m.occurrenceIndex) && typeof m.sourceMeasureId === "string") &&
    plan.notes.every(n => typeof n.noteId === "string" && n.noteId.length > 0 && n.tiedSpans?.length &&
      n.tiedSpans.every(s => Number.isFinite(s.elementId)));
  if (occurrencePrecise) return { ...plan, occurrencePrecise };
  return {
    ...plan, occurrencePrecise,
    measures: plan.measures.map((m, idx) => ({
      ...m, occurrenceIndex: idx, measureIndex0: m.measure,
      measureNumber: m.measureNumber ?? String(m.measure + 1),
      sourceMeasureId: m.sourceMeasureId ?? `m-${m.measure}`, isPickup: Boolean(m.isPickup),
    })),
  };
}

function timelineWindow(timeline: Timeline, options: AccompanimentOptions) {
  const speed = options.speed ?? 1;
  if (!Number.isFinite(speed) || speed < .25 || speed > 3) throw new Error("Invalid practice settings");
  const first = options.fromOccurrence ?? 0, last = options.toOccurrence ?? timeline.occurrences.length - 1;
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first || !timeline.occurrences[last]) {
    throw new Error("Invalid practice measure range");
  }
  const from = timeline.occurrences[first].t0, to = timeline.occurrences[last].t1;
  const clock = new TempoClock(timeline.tempos, speed), origin = clock.secondsAt(from);
  const sec = (beat: number): number => clock.secondsAt(beat) - origin;
  return { speed, first, last, from, to, sec };
}

/** Play all pitches from the requested accompaniment parts on the source score's clock. */
export function compileAccompanimentPlan(
  sourceDoc: ScoreDoc, revision: string, partIds: readonly string[], options: AccompanimentOptions = {},
): AccompanimentPlan {
  validateSemitoneTranspose(options.semitoneTranspose);
  const semitoneTranspose = options.semitoneTranspose ?? 0;
  const song = sourceDoc.songs[0];
  if (!song || sourceDoc.songs.length !== 1) throw new Error("Expected a single accompaniment score");
  validateChoirControls(song);
  const timeline = buildTimeline(playSourceOfDoc(song));
  const { speed, from, to, sec } = timelineWindow(timeline, options);
  const selected = new Set(partIds);
  const notes = timeline.notes.flatMap((note) => {
    const partId = song.parts[note.part].id;
    if (!selected.has(partId) || note.t1 <= from || note.t0 >= to || note.t1 <= note.t0) return [];
    return [{
      partId, staff: note.chord.staff ?? 1, voice: note.chord.voice ?? 1,
      pitch: note.pitch + semitoneTranspose, velocity: note.velocity,
      startSeconds: sec(Math.max(note.t0, from)), endSeconds: sec(Math.min(note.t1, to)),
    }];
  }).sort((a, b) => a.startSeconds - b.startSeconds);
  return { revision, speed, durationSeconds: sec(to), notes };
}


/** Return true if the normalized SATB role part contains explicit Voice 2 divisi or multi-note chords. */
export function partHasDivisi(doc: ScoreDoc, role: ChoirRole): boolean {
  const idx = ROLES.indexOf(role);
  const part = idx >= 0 ? doc.songs[0]?.parts[idx] : undefined;
  if (!part) return false;
  for (const m of part.measures) {
    for (const el of m.elements) {
      if (el.kind === "chord") {
        if ((el.voice ?? 1) > 1 || el.notes.length > 1) return true;
      }
    }
  }
  return false;
}

/** Shared timeline is the sole source of repeats, ties, positions and numeric tempi. */
export function compilePerformance(doc: ScoreDoc, revision: string, options: PerformanceOptions, timingDoc?: ScoreDoc): PerformancePlan {
  const part = ROLES.indexOf(options.role), song = doc.songs[0];
  if (!song || doc.songs.length !== 1 || part < 0 || song.parts.length !== 4) throw new Error("Expected normalized SATB score");
  const octave = options.octave ?? 0;
  validateSemitoneTranspose(options.semitoneTranspose);
  const semitoneTranspose = options.semitoneTranspose ?? 0;
  if (![-1,0,1].includes(octave)) throw new Error("Invalid practice settings");
  validateChoirControls(song);
  const src = playSourceOfDoc(song);
  const timingSong = timingDoc?.songs[0];
  if (timingSong) validateChoirControls(timingSong);
  const timing = timingSong ? playSourceOfDoc(timingSong) : src;
  const tl = buildTimeline(src, timing);
  const { speed, first, last, from, to, sec } = timelineWindow(tl, options);
  let initial = playTempo(timing);
  for (const t of tl.tempos) if (t.t <= from) initial = t.bpm;
  const tempos = [{t:0,bpm:initial},...tl.tempos.filter(t=>t.t>from && t.t<to).map(t=>({t:t.t-from,bpm:t.bpm}))];
  const rawNotes = tl.notes.filter((n) => n.part === part && n.t0 >= from - 1e-6 && n.t0 < to - 1e-6 && n.t1 > n.t0);
  const filteredNotes = (() => {
    const sv = options.subVoice;
    if (sv !== 1 && sv !== 2) return rawNotes;
    const byOcc = new Map<number, typeof rawNotes>();
    for (const n of rawNotes) {
      const occ = n.occurrenceIndex ?? first;
      const arr = byOcc.get(occ) ?? [];
      arr.push(n);
      byOcc.set(occ, arr);
    }
    const out: typeof rawNotes = [];
    for (const [, list] of byOcc) {
      const hasV2 = list.some((n) => (n.chord.voice ?? 1) > 1);
      const hasChordSplit = list.some((n) => n.chord.notes.length > 1);
      if (sv === 1) {
        const v1 = hasV2 ? list.filter((n) => (n.chord.voice ?? 1) === 1) : list;
        if (!hasChordSplit) { out.push(...v1); continue; }
        const byChord = new Map<number | string, typeof rawNotes[number]>();
        for (const n of v1) {
          const k = n.chord.id ?? `${n.t0}`;
          const prev = byChord.get(k);
          if (!prev || n.pitch > prev.pitch) byChord.set(k, n);
        }
        out.push(...byChord.values());
      } else {
        if (hasV2) {
          const v2 = list.filter((n) => (n.chord.voice ?? 1) > 1);
          const v1 = list.filter((n) => (n.chord.voice ?? 1) === 1);
          const merged = [...v2];
          for (const n1 of v1) {
            const covered = v2.some((n2) => n2.t0 < n1.t1 - 1e-4 && n2.t1 > n1.t0 + 1e-4);
            if (!covered) merged.push(n1);
          }
          out.push(...merged);
        } else if (hasChordSplit) {
          const byChord = new Map<number | string, typeof rawNotes[number]>();
          for (const n of list) {
            const k = n.chord.id ?? `${n.t0}`;
            const prev = byChord.get(k);
            if (!prev || n.pitch < prev.pitch) byChord.set(k, n);
          }
          out.push(...byChord.values());
        } else {
          out.push(...list);
        }
      }
    }
    return out;
  })();
  const notes = filteredNotes.flatMap((n, i) => {
    const occurrenceIndex = n.occurrenceIndex ?? first;
    const measureIndex0 = n.measureIndex0 ?? tl.occurrences[occurrenceIndex]?.measure ?? 0;
    const sourceMeasureId = n.sourceMeasureId ?? `m-${measureIndex0}`;
    const measureNumber = n.measureNumber ?? tl.occurrences[occurrenceIndex]?.measureNumber ?? String(measureIndex0 + 1);
    const noteId = n.chord.id !== undefined ? `${n.chord.id}:${n.noteIndex ?? 0}` : `rest:${occurrenceIndex}:${i}`;
    const endBeat = Math.min(n.t1, to);
    return [{
      key: `${revision}:${options.role}:${sourceMeasureId}:${occurrenceIndex}:${noteId}`,
      elementId: n.chord.id, revision, partRole: options.role, sourceMeasureId, occurrenceIndex,
      measureIndex0, measureNumber, noteId, beat: n.beat ?? 0,
      tieFromPrev: Boolean(n.tieFromPrev), tieToNext: Boolean(n.tieToNext),
      tiedSpans: sliceTiedSpans(n.tiedSpans ?? [], from, to),
      pitch: n.pitch + octave * 12 + semitoneTranspose, velocity: n.velocity,
      startBeat: n.t0 - from, endBeat: endBeat - from, startSeconds: sec(n.t0), endSeconds: sec(endBeat),
    }];
  }).sort((a, b) => a.startSeconds - b.startSeconds);
  const durationSeconds = sec(to), rests = restsBetweenNotes(notes, durationSeconds);
  const ids = new Set(song.parts[part].measures.flatMap(m=>m.elements.map(e=>e.id)));
  const assumedAt=(measure:number,beat:number)=>!timing.tempoEvents?.some(t=>t.measure<measure||t.measure===measure&&t.beat<=beat);
  return {version:1,revision,role:options.role,speed,octave,semitoneTranspose,occurrencePrecise:true,durationBeats:to-from,durationSeconds,tempos,notes,rests,
    anchors:tl.allAnchors.filter(a=>a.t0>=from && a.t0<to && a.chord.id!==undefined && ids.has(a.chord.id)).map(a=>({elementId:a.chord.id,pass:a.pass,occurrence:a.occ??0,seconds:sec(a.t0)})),
    measures:tl.occurrences.slice(first,last+1).map((m,idx)=>({occurrenceIndex:first+idx,sourceMeasureId:`m-${m.measure}`,measureIndex0:m.measure,measureNumber:m.measureNumber,isPickup:m.isPickup,measure:m.measure,occurrence:m.occurrence,pass:m.pass,startBeat:m.t0-from,endBeat:m.t1-from,time:{...(src.parts[part].measures[m.measure]?.time ?? timing.parts.find(p=>p.measures[m.measure])!.measures[m.measure]!.time)},startSeconds:sec(m.t0),endSeconds:sec(m.t1),assumedTempo:assumedAt(m.measure,m.sourceFrom)})),
    clicks:tl.clicks.filter(c=>c.t>=from&&c.t<to).map(c=>({seconds:sec(c.t),down:c.down})),
    assumedInitialTempo:assumedAt(tl.occurrences[first].measure,tl.occurrences[first].sourceFrom),
  };
}

/** Derive range/rate/octave from a frozen full-speed plan, including packages compiled by an older v1 reader. */
export function selectPerformance(base: PerformancePlan, options: PerformanceOptions): PerformancePlan {
  validateSemitoneTranspose(options.semitoneTranspose);
  const semitoneTranspose = options.semitoneTranspose ?? 0;
  const speed = options.speed ?? 1, octave = options.octave ?? 0;
  // Selection ranges address the base array. Preserve the original occurrence indices in the result.
  const first = options.fromOccurrence ?? 0, last = options.toOccurrence ?? base.measures.length - 1;
  if(base.speed!==1||base.octave!==0||(base.semitoneTranspose??0)!==0||base.role!==options.role||!Number.isFinite(speed)||speed<.25||speed>3||![-1,0,1].includes(octave)||!Number.isInteger(first)||!Number.isInteger(last)||first<0||last<first||!base.measures[last])throw new Error("Invalid practice selection");
  const start=base.measures[first],end=base.measures[last],from=start.startSeconds,to=end.endSeconds;
  const seconds=(t:number)=>(t-from)/speed;
  let initial=base.tempos[0].bpm;for(const tempo of base.tempos)if(tempo.t<=start.startBeat)initial=tempo.bpm;
  const firstOcc = start.occurrenceIndex ?? first, lastOcc = end.occurrenceIndex ?? last;
  const notes = base.notes.filter(n =>
    (n.occurrenceIndex === undefined || (n.occurrenceIndex >= firstOcc && n.occurrenceIndex <= lastOcc)) &&
    n.startSeconds >= from - 1e-6 && n.startSeconds < to - 1e-6 && n.endSeconds > from + 1e-6
  ).map(n => ({
    ...n, pitch: n.pitch + octave * 12 + semitoneTranspose,
    startBeat: n.startBeat - start.startBeat, endBeat: Math.min(n.endBeat, end.endBeat) - start.startBeat,
    startSeconds: seconds(n.startSeconds), endSeconds: seconds(Math.min(n.endSeconds, to)),
    ...(n.tiedSpans && { tiedSpans: sliceTiedSpans(n.tiedSpans, start.startBeat, end.endBeat) }),
  }));
  const durationSeconds = seconds(to);
  return {...base,speed,octave,semitoneTranspose,durationBeats:end.endBeat-start.startBeat,durationSeconds,
    tempos:[{t:0,bpm:initial},...base.tempos.filter(t=>t.t>start.startBeat&&t.t<end.endBeat).map(t=>({...t,t:t.t-start.startBeat}))],
    notes,
    anchors:base.anchors.filter(a=>a.seconds>=from&&a.seconds<to).map(a=>({...a,seconds:seconds(a.seconds)})),
    measures:base.measures.slice(first,last+1).map(m=>({...m,startBeat:m.startBeat-start.startBeat,endBeat:m.endBeat-start.startBeat,startSeconds:seconds(m.startSeconds),endSeconds:seconds(m.endSeconds)})),
    clicks:base.clicks.filter(c=>c.seconds>=from&&c.seconds<to).map(c=>({...c,seconds:seconds(c.seconds)})),
    rests:restsBetweenNotes(notes,durationSeconds),
    assumedInitialTempo:start.assumedTempo??(base.assumedInitialTempo&&!base.tempos.some(t=>t.t>0&&t.t<=start.startBeat)),
  };
}
