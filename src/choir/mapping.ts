import type { Chord, Measure, ScoreDoc } from "../model/doc";
import { SIMPLE_DIVISIONS } from "../model/doc";
import { assignDegrees } from "../model/jianpu";

export const ROLES = ["S", "A", "T", "B"] as const;
export type ChoirRole = typeof ROLES[number];
export interface Lane { partId: string; staff: number; voice: number }
export interface NoteChoice { measure: number; entry: number; signature: string; noteIndex: number }
export interface RoleBinding extends Lane {
  role: ChoirRole;
  name: string;
  confirmed: boolean;
  notes?: NoteChoice[];
  /** Explicit permission to share the same source note with another role. */
  allowUnison?: boolean;
}
export interface ChoirMapping { version: 1; revision: string; bindings: RoleBinding[] }
export interface MappingIssue {
  code: "revision" | "roles" | "missing-lane" | "unconfirmed" | "polyphony" | "choice" | "overlap" | "duplicate" | "mark" | "unsupported" | "unassigned";
  role?: ChoirRole;
  measure?: number;
  entry?: number;
}
export interface SourceLink {
  role: ChoirRole; derivedId: number; sourceId: number; noteIndex: number;
  measure: number; entry: number; signature: string; revision: string;
}
export interface ChoirProjection { doc: ScoreDoc | null; issues: MappingIssue[]; links: SourceLink[] }
export type RoleDivisiMap = Record<ChoirRole, boolean>;

const STEP_SEMITONES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

export function lowestNoteIndex(notes: readonly Chord["notes"][number][]): number {
  let bestIdx = 0;
  let bestVal = Infinity;
  notes.forEach((n, i) => {
    const val = n.pitch
      ? (n.pitch.octave + 1) * 12 + (STEP_SEMITONES[n.pitch.step] ?? 0) + (n.pitch.alter ?? 0)
      : Infinity;
    if (val <= bestVal) {
      bestVal = val;
      bestIdx = i;
    }
  });
  return notes.length ? bestIdx : 0;
}

/** Detect whether each mapped choral part+staff has internal divisi (secondary voice or unresolved chord splits). */
export function roleDivisiInfo(source: ScoreDoc | null | undefined, mapping: ChoirMapping | null | undefined): RoleDivisiMap {
  const result: RoleDivisiMap = { S: false, A: false, T: false, B: false };
  const song = source?.songs?.[0];
  if (!song || !mapping?.bindings?.length) return result;
  for (const role of ROLES) {
    const binding = mapping.bindings.find((b) => b?.role === role);
    if (!binding) continue;
    const part = song.parts.find((pt) => pt.id === binding.partId);
    if (!part) continue;
    outer: for (const m of part.measures) {
      for (const el of m.elements) {
        if (el.kind !== "chord" || el.staff !== binding.staff) continue;
        if (el.voice !== binding.voice && (!el.rest || el.notes.length > 0)) {
          result[role] = true;
          break outer;
        }
        if (el.voice === binding.voice && !el.rest && el.notes.length > 1 && !(binding.notes && binding.notes.length)) {
          result[role] = true;
          break outer;
        }
      }
    }
  }
  return result;
}

export interface SubVoiceElement {
  el: Chord;
  ei: number;
  start: number;
  end: number;
  isAlt: boolean;
  trimmedDivisions?: number;
}

/**
 * Extract beat-aligned elements for secondary voice (Voice 2) within a single measure & staff,
 * falling back to primary voice (Voice 1) on uncovered beat intervals (unison bars or `<forward>` gaps).
 */
export function resolveSubVoiceChords(m: Measure, staff: number, primaryVoice: number, startsInput?: number[]): SubVoiceElement[] | null {
  const starts = startsInput ?? positions(m);
  let altVoice: number | undefined;
  for (const el of m.elements) {
    if (el.kind !== "chord" || el.staff !== staff || el.voice === primaryVoice) continue;
    if (!el.rest || el.notes.length > 0) {
      if (altVoice === undefined || el.voice < altVoice) altVoice = el.voice;
    }
  }
  if (altVoice === undefined) return null;

  const altItems: SubVoiceElement[] = [];
  const rawIntervals: [number, number][] = [];
  m.elements.forEach((el, ei) => {
    if (el.kind !== "chord" || el.staff !== staff || el.voice !== altVoice) return;
    const start = starts[ei] ?? 0;
    const dur = el.grace ? 0 : (el.duration?.divisions ?? 0);
    const end = start + dur;
    altItems.push({ el, ei, start, end, isAlt: true });
    if (!el.grace && dur > 0) rawIntervals.push([start, end]);
  });
  if (!altItems.length) return null;

  rawIntervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const covered: [number, number][] = [];
  for (const [s, e] of rawIntervals) {
    const last = covered[covered.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else covered.push([s, e]);
  }

  const out: SubVoiceElement[] = [...altItems];
  m.elements.forEach((el, ei) => {
    if (el.kind !== "chord" || el.staff !== staff || el.voice !== primaryVoice) return;
    const start = starts[ei] ?? 0;
    const dur = el.grace ? 0 : (el.duration?.divisions ?? 0);
    const end = start + dur;
    if (el.grace || dur <= 0) {
      if (!altItems.some((a) => Math.abs(a.start - start) <= 1e-6 && !a.el.grace)) {
        out.push({ el, ei, start, end, isAlt: false });
      }
      return;
    }
    let cur = start;
    for (const [cs, ce] of covered) {
      if (ce <= cur) continue;
      if (cs >= end) break;
      if (cs > cur) {
        out.push({ el, ei, start: cur, end: cs, isAlt: false, trimmedDivisions: cs - cur });
      }
      cur = Math.max(cur, ce);
      if (cur >= end) break;
    }
    if (cur < end) {
      out.push({
        el, ei, start: cur, end, isAlt: false,
        trimmedDivisions: (cur === start && end - cur === dur) ? undefined : end - cur,
      });
    }
  });
  out.sort((a, b) => a.start - b.start || (a.el.grace ? 0 : 1) - (b.el.grace ? 0 : 1) || (a.isAlt ? 0 : 1) - (b.isAlt ? 0 : 1) || a.ei - b.ei);
  return out;
}

export function enumerateLanes(doc: ScoreDoc): Lane[] {
  const found = new Map<string, Lane>();
  for (const p of doc.songs[0]?.parts ?? []) for (const m of p.measures) for (const e of m.elements) {
    if (e.kind !== "chord") continue;
    const lane = { partId: p.id, staff: e.staff, voice: e.voice };
    found.set(JSON.stringify(lane), lane);
  }
  return [...found.values()];
}

/** Content check for a structural locator, deliberately independent of parser-assigned IDs. */
export function chordSignature(c: Chord): string {
  return JSON.stringify([c.voice, c.staff, c.onset ?? null, c.duration, c.rest ?? null,
    c.notes.map(n => [n.pitch ?? null, n.degree ?? null, n.tie ?? null])]);
}

function positions(m: Measure): number[] {
  const ends = new Map<number, number>();
  return m.elements.map(e => {
    const at = e.onset ?? ends.get(e.voice) ?? 0;
    ends.set(e.voice, at + (e.kind === "chord" && e.grace ? 0 : e.duration?.divisions ?? 0));
    return at;
  });
}

/** Draft previews retain review issues in the result. Formal projection requires zero issues. */
export function projectChoir(
  source: ScoreDoc,
  mapping: ChoirMapping,
  revision: string,
  opts: { draftPreview?: boolean; preserveVoices?: boolean; subVoices?: Partial<Record<ChoirRole, 1 | 2>> } = {},
): ChoirProjection {
  const issues: MappingIssue[] = [], links: SourceLink[] = [];
  if (mapping.revision !== revision) issues.push({ code: "revision" });
  if (mapping.version !== 1 || mapping.bindings.length !== 4 || ROLES.some(r => mapping.bindings.filter(b => b.role === r).length !== 1)) {
    return { doc: null, issues: [...issues, { code: "roles" }], links };
  }
  const song = source.songs[0];
  if (!song || source.songs.length !== 1 || source.sourceFormat !== "musicxml") {
    return { doc: null, issues: [...issues, { code: "unsupported" }], links };
  }
  // ScoreDoc's semantic data is plain data. XML layout side tables intentionally do not carry over.
  const doc: ScoreDoc = structuredClone(source);
  const out = doc.songs[0];
  out.parts = []; out.marks = []; delete out.partGroups;
  let nextId = 1;
  const preserveVoices = opts.preserveVoices === true;
  const anySubVoice2 = ROLES.some((r) => opts.subVoices?.[r] === 2);
  const owners = new Map<string, RoleBinding>();
  const mapByRole = new Map<ChoirRole, Map<number, { id: number; noteIndex: number }>>();
  for (const role of ROLES) {
    const binding = mapping.bindings.find(b => b.role === role)!;
    const subVoice = opts.subVoices?.[role] === 2 ? 2 : 1;
    if (!binding.confirmed) issues.push({ code: "unconfirmed", role });
    const original = song.parts.find(p => p.id === binding.partId);
    if (!original || !enumerateLanes(source).some(l => l.partId === binding.partId && l.staff === binding.staff && l.voice === binding.voice)) {
      issues.push({ code: "missing-lane", role }); continue;
    }
    const part = structuredClone(original);
    part.id = `choir-${role}`; part.name = binding.name; part.abbrev = role;
    delete part.staffOf; part.staffCount = 1;
    for (const choice of binding.notes ?? []) {
      const c = original.measures[choice.measure]?.elements[choice.entry];
      if (!c || c.kind !== "chord" || c.staff !== binding.staff || c.voice !== binding.voice ||
          c.rest || choice.signature !== chordSignature(c) || !Number.isInteger(choice.noteIndex) || !c.notes[choice.noteIndex] ||
          binding.notes!.filter(n => n.measure === choice.measure && n.entry === choice.entry).length !== 1) {
        issues.push({ code: "choice", role, measure: choice.measure, entry: choice.entry });
      }
    }
    const idMap = new Map<number, { id: number; noteIndex: number }>();
    mapByRole.set(role, idMap);
    let divisions = SIMPLE_DIVISIONS;
    let time = song.time ?? { beats: 4, beatType: 4 };
    part.measures = original.measures.map((m, mi) => {
      if (m.attrs?.divisions) divisions = m.attrs.divisions;
      if (m.attrs?.time) time = m.attrs.time;
      const nm = structuredClone(m), starts = positions(m);
      nm.elements = [];
      nm.duration = Math.max(m.duration ?? 0, ...m.elements.map((e, i) => starts[i] + (e.kind === "chord" && e.grace ? 0 : e.duration?.divisions ?? 0)));
      const attrs = (a: NonNullable<Measure["attrs"]>) => {
        delete a.staves;
        const clefs = a.clefs?.filter(c => (c.staff ?? 1) === binding.staff);
        if (clefs?.length) a.clefs = clefs.map(c => ({ ...c, staff: 1 }));
        else delete a.clefs;
      };
      if (nm.attrs) attrs(nm.attrs);
      // Resolve direction anchors before filtering notes; divisions remain unchanged.
      nm.directions = (m.directions ?? []).filter(d => (d.staff === undefined || d.staff === binding.staff) && (preserveVoices || d.voice === undefined || d.voice === binding.voice)).map(d => {
        const k = d.afterElements ?? 0, prev = k > 0 ? m.elements[k - 1] : undefined;
        const at = d.onset ?? (prev ? starts[k - 1] + (prev.kind === "chord" && prev.grace ? 0 : prev.duration?.divisions ?? 0) : 0);
        const mappedVoice = preserveVoices && d.voice !== undefined && d.voice !== binding.voice
          ? (d.voice === 1 ? 2 : d.voice) : 1;
        return { ...structuredClone(d), staff: 1, voice: mappedVoice, onset: at, afterElements: 0 };
      });
      const anchorTime = (after: number | undefined, onset: number | undefined): number => {
        if (onset !== undefined) return onset;
        const k = after ?? 0, prev = k > 0 ? m.elements[k - 1] : undefined;
        return prev ? starts[k - 1] + (prev.kind === "chord" && prev.grace ? 0 : prev.duration?.divisions ?? 0) : 0;
      };
      // Middle barlines only have an element-count anchor. Relocate after notes are selected below.
      if (preserveVoices) {
        m.elements.forEach((e, ei) => {
          if (e.staff !== binding.staff) return;
          if (e.kind !== "chord") return;
          if (!e.rest && e.notes.length === 0) return;
          const c = structuredClone(e);
          c.id = nextId++; c.srcId = e.id; c.staff = 1;
          c.voice = e.voice === binding.voice ? 1 : (e.voice === 1 ? 2 : e.voice);
          c.onset = starts[ei];
          if (!e.rest) {
            for (let ni = 0; ni < e.notes.length; ni++) owners.set(`${original.id}/${mi}/${ei}/${ni}`, binding);
          }
          idMap.set(e.id, { id: c.id, noteIndex: 0 });
          links.push({ role, derivedId: c.id, sourceId: e.id, noteIndex: 0, measure: mi, entry: ei, signature: chordSignature(e), revision });
          nm.elements.push(c);
        });
      } else {
        const subPlan = subVoice === 2 ? resolveSubVoiceChords(m, binding.staff, binding.voice, starts) : null;
        const selected = subPlan
          ? subPlan.map((it) => ({ e: it.el as Measure["elements"][number], ei: it.ei, start: it.start, isAlt: it.isAlt, trimmedDur: it.trimmedDivisions }))
          : m.elements.map((e, ei) => ({ e, ei, start: starts[ei], isAlt: false, trimmedDur: undefined as number | undefined }))
              .filter(({ e }) => e.staff === binding.staff && e.voice === binding.voice);
        let end = 0;
        selected.forEach(({ e, ei, start, isAlt, trimmedDur }) => {
          if (e.kind !== "chord") { issues.push({ code: "unsupported", role, measure: mi, entry: ei }); return; }
          if (!e.rest && e.notes.length === 0) { issues.push({ code: "unsupported", role, measure: mi, entry: ei }); return; }
          if (e.sustains?.length) issues.push({ code: "unsupported", role, measure: mi, entry: ei });
          let ni = 0;
          if (!e.rest && e.notes.length !== 1) {
            if (isAlt && subVoice === 2) {
              ni = lowestNoteIndex(e.notes);
            } else {
              const choice = binding.notes?.find(n => n.measure === mi && n.entry === ei);
              if (!choice) {
                if (anySubVoice2) ni = 0;
                else { issues.push({ code: "polyphony", role, measure: mi, entry: ei }); return; }
              } else {
                if (choice.signature !== chordSignature(e) || !Number.isInteger(choice.noteIndex) || !e.notes[choice.noteIndex]) {
                  issues.push({ code: "choice", role, measure: mi, entry: ei }); return;
                }
                ni = choice.noteIndex;
              }
            }
          }
          const c = structuredClone(e);
          c.id = nextId++; c.srcId = e.id; c.staff = 1; c.voice = 1; c.onset = start;
          if (trimmedDur !== undefined && trimmedDur > 0 && !c.grace) {
            c.duration = { ...c.duration, divisions: trimmedDur };
          }
          if (!e.rest) {
            if (start < end && !e.grace) issues.push({ code: "overlap", role, measure: mi, entry: ei });
            const key = `${original.id}/${mi}/${ei}/${ni}`, owner = owners.get(key);
            if (!anySubVoice2 && owner && !(owner.allowUnison && binding.allowUnison)) issues.push({ code: "duplicate", role, measure: mi, entry: ei });
            owners.set(key, binding); c.notes = [c.notes[ni]];
            if (!c.notes[0]?.pitch) issues.push({ code: "unsupported", role, measure: mi, entry: ei });
          }
          if (!e.grace) end = Math.max(end, start + c.duration.divisions);
          if (!idMap.has(e.id)) idMap.set(e.id, { id: c.id, noteIndex: ni });
          links.push({ role, derivedId: c.id, sourceId: e.id, noteIndex: ni, measure: mi, entry: ei, signature: chordSignature(e), revision });
          nm.elements.push(c);
        });
      }
      if (nm.laterAttrs) {
        nm.laterAttrs = nm.laterAttrs.flatMap(la => {
          attrs(la.attrs);
          if (!Object.keys(la.attrs).length) return [];
          const onset = anchorTime(la.afterElements, la.onset);
          const afterElements = nm.elements.filter(c => (c.onset ?? 0) < onset).length;
          return [{ ...la, afterElements, onset }];
        });
        if (!nm.laterAttrs.length) delete nm.laterAttrs;
      }
      nm.barlines = nm.barlines?.map(b => {
        if (b.location !== "middle") return b;
        const at = anchorTime(b.afterElements, undefined);
        const after = nm.elements.findIndex(c => (c.onset ?? 0) + (c.kind === "chord" && c.grace ? 0 : c.duration?.divisions ?? 0) === at);
        if (at !== 0 && after < 0) issues.push({ code: "unsupported", role, measure: mi });
        return { ...b, afterElements: at === 0 ? 0 : after + 1 };
      });
      if (!nm.elements.length) {
        const duration = nm.duration || divisions * time.beats * 4 / time.beatType;
        nm.elements.push({ kind: "chord", id: nextId++, staff: 1, voice: 1, onset: 0, notes: [], rest: { measure: true }, printObject: false,
          duration: { divisions: duration, type: "whole", dots: 0 } });
      }
      return nm;
    });
    assignDegrees(part, song.key ?? { fifths: 0 });
    out.parts.push(part);
  }
  for (const role of ROLES) {
    const ids = mapByRole.get(role);
    if (!ids) continue;
    for (const mark of song.marks) {
      const a = ids.get(mark.start), b = ids.get(mark.end);
      if (!a && !b) continue;
      if (!a || !b) {
        if (!preserveVoices && !anySubVoice2) issues.push({ code: "mark", role });
        continue;
      }
      if (preserveVoices) {
        out.marks.push({ ...structuredClone(mark), start: a.id, end: b.id });
        continue;
      }
      const ownsStart = (mark.startNote ?? 0) === a.noteIndex, ownsEnd = (mark.endNote ?? 0) === b.noteIndex;
      if (!ownsStart && !ownsEnd) continue;
      if (!ownsStart || !ownsEnd) {
        if (!anySubVoice2) issues.push({ code: "mark", role });
        continue;
      }
      out.marks.push({ ...structuredClone(mark), start: a.id, end: b.id, startNote: 0, endNote: 0 });
    }
  }
  // Every note in a selected lane must be accounted for. Other instrumental lanes may be excluded.
  if (!preserveVoices && !anySubVoice2) {
    for (const p of song.parts) p.measures.forEach((m, mi) => m.elements.forEach((e, ei) => {
      if (e.kind !== "chord" || e.rest || !mapping.bindings.some(b => b.partId === p.id && b.staff === e.staff && b.voice === e.voice)) return;
      e.notes.forEach((_, ni) => { if (!owners.has(`${p.id}/${mi}/${ei}/${ni}`)) issues.push({ code: "unassigned", measure: mi, entry: ei }); });
    }));
  }
  // Global play/section references use the first selected role containing each source anchor.
  const remap = (id: number | undefined): number | undefined => {
    if (id === undefined) return undefined;
    for (const ids of mapByRole.values()) { const e = ids.get(id); if (e) return e.id; }
    issues.push({ code: "unsupported" }); return undefined;
  };
  out.sectionMarks = song.sectionMarks?.map(s => ({ ...s, before: remap(s.before)! }));
  out.playOrder = song.playOrder?.map(p => ({ ...p, fromElement: remap(p.fromElement), toElement: remap(p.toElement), fromAnchor: remap(p.fromAnchor), toAnchor: remap(p.toAnchor) }));
  const blocked = issues.some(({ code }) => !opts.draftPreview || (code !== "unconfirmed" && code !== "unassigned"));
  return { doc: blocked ? null : doc, issues, links };
}
