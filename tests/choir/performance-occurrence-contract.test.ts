import { describe, expect, test } from "vitest";
import { loadScoreDoc } from "../../src/model/fromxml";
import {
  compilePerformance,
  selectPerformance,
  type PerformanceOptions,
  type PerformancePlan,
} from "../../src/choir/performance";
import { PracticeComparison, frequencyOfMidi } from "../../src/choir/comparison";
import type { PitchFrame } from "../../src/choir/pitch";

const REVISION = "cc0-contract-rev-0001";

function partMeasuresXml(bodyMeasures: string, pickupNoteXml: string): string {
  return `
    <measure number="0" implicit="yes" id="m0">
      <attributes>
        <divisions>1</divisions>
        <key><fifths>0</fifths></key>
        <time><beats>4</beats><beat-type>4</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
      </attributes>
      <direction><direction-type><words>tempo</words></direction-type><sound tempo="60"/></direction>
      ${pickupNoteXml}
    </measure>
    ${bodyMeasures}
  `;
}

function whole(step: string, octave: number): string {
  return `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>`;
}

function quarter(step: string, octave: number, extra = ""): string {
  return `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type>${extra}</note>`;
}

function dottedHalf(step: string, octave: number): string {
  return `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>3</duration><voice>1</voice><type>half</type><dot/></note>`;
}

function makeSimplePartBody(step: string, octave: number): string {
  return `
    <measure number="1" id="m1">
      <barline location="left"><repeat direction="forward"/></barline>
      ${whole(step, octave)}
    </measure>
    <measure number="2" id="m2">${whole(step, octave)}</measure>
    <measure number="3" id="m3">${whole(step, octave)}</measure>
    <measure number="4" id="m4">
      ${whole(step, octave)}
      <barline location="right"><repeat direction="backward"/></barline>
    </measure>
  `;
}

const SYNTHETIC_CC0_XML = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work><work-title>CC0 Pickup Repeat Tie Oracle</work-title></work>
  <identification>
    <rights>CC0 1.0 Universal</rights>
  </identification>
  <part-list>
    <score-part id="S"><part-name>S</part-name></score-part>
    <score-part id="A"><part-name>A</part-name></score-part>
    <score-part id="T"><part-name>T</part-name></score-part>
    <score-part id="B"><part-name>B</part-name></score-part>
  </part-list>
  <part id="S">
    ${partMeasuresXml(`
      <measure number="1" id="m1">
        <barline location="left"><repeat direction="forward"/></barline>
        ${whole("D", 5)}
      </measure>
      <measure number="2" id="m2">
        ${whole("E", 5)}
      </measure>
      <measure number="3" id="m3">
        ${dottedHalf("F", 5)}
        ${quarter("G", 5, `<tie type="start"/><notations><tied type="start"/></notations>`)}
      </measure>
      <measure number="4" id="m4">
        ${quarter("G", 5, `<tie type="stop"/><notations><tied type="stop"/></notations>`)}
        ${dottedHalf("A", 5)}
        <barline location="right"><repeat direction="backward"/></barline>
      </measure>
    `, quarter("C", 5))}
  </part>
  <part id="A">${partMeasuresXml(makeSimplePartBody("A", 4), quarter("A", 4))}</part>
  <part id="T">${partMeasuresXml(makeSimplePartBody("E", 4), quarter("E", 4))}</part>
  <part id="B">${partMeasuresXml(makeSimplePartBody("C", 3), quarter("C", 3))}</part>
</score-partwise>`;

function frame(t: number, midi: number | null, duration = 0.02): PitchFrame {
  return {
    audioTime: t,
    duration,
    frequency: midi === null ? null : frequencyOfMidi(midi),
    rawFrequency: midi === null ? 0 : frequencyOfMidi(midi),
    state: midi === null ? "silent" : "pitched",
    clarity: midi === null ? 0 : 1,
    rms: midi === null ? 0 : 0.1,
  };
}

function singPlan(plan: PerformancePlan, midiAt: (t: number) => number | null) {
  const comparison = new PracticeComparison(plan, "fp-cc0", 1, 48000, {
    seconds: 0,
    calibrated: false,
  });
  // Pre-roll count-in silence so t = 0 note onset is detected cleanly
  comparison.add(frame(-0.01, null, 0.02), -0.01, false);
  const totalFrames = Math.round(plan.durationSeconds / 0.02);
  for (let i = 0; i < totalFrames; i++) {
    const t = i * 0.02 + 0.01;
    comparison.add(frame(t, midiAt(t), 0.02), t, true);
  }
  return comparison.result();
}

describe("Contract B: ScoreDoc -> PerformancePlan occurrence timeline (§5.2)", () => {
  const doc = loadScoreDoc(SYNTHETIC_CC0_XML);

  test("1. every PlanMeasureOccurrence carries occurrenceIndex, sourceMeasureId, measureIndex0, measureNumber, pass, isPickup", () => {
    const plan = compilePerformance(doc, REVISION, { role: "S" });

    expect(plan.measures).toHaveLength(9);

    const expectedMeasureIndex0 = [0, 1, 2, 3, 4, 1, 2, 3, 4];
    const expectedMeasureNumber = ["0", "1", "2", "3", "4", "1", "2", "3", "4"];
    const expectedPass = [1, 1, 1, 1, 1, 2, 2, 2, 2];
    const expectedIsPickup = [true, false, false, false, false, false, false, false, false];
    const expectedBeats: [number, number][] = [
      [0, 1],
      [1, 5],
      [5, 9],
      [9, 13],
      [13, 17],
      [17, 21],
      [21, 25],
      [25, 29],
      [29, 33],
    ];

    const distinctSourceIds = new Set<string>();
    plan.measures.forEach((m: any, idx) => {
      const mi0 = expectedMeasureIndex0[idx]!;
      expect(m.occurrenceIndex).toBe(idx);
      expect(m.measureIndex0).toBe(mi0);
      expect(m.measureNumber).toBe(expectedMeasureNumber[idx]);
      expect(m.pass).toBe(expectedPass[idx]);
      expect(m.isPickup).toBe(expectedIsPickup[idx]);
      expect(typeof m.sourceMeasureId).toBe("string");
      expect(m.sourceMeasureId).toMatch(new RegExp(`^m-?${mi0}$`));
      expect(m.startBeat).toBe(expectedBeats[idx]![0]);
      expect(m.endBeat).toBe(expectedBeats[idx]![1]);
      if (idx < 5) distinctSourceIds.add(m.sourceMeasureId);
      else expect(m.sourceMeasureId).toBe(plan.measures[mi0]!.sourceMeasureId);
    });
    expect(distinctSourceIds.size).toBe(5);

    // Slicing via selectPerformance preserves global occurrenceIndex, sourceMeasureId, measureIndex0, pass, and isPickup
    const pass2 = selectPerformance(plan, { role: "S", fromOccurrence: 5, toOccurrence: 8 });
    expect(pass2.measures.map((m: any) => m.occurrenceIndex)).toEqual([5, 6, 7, 8]);
    expect(pass2.measures.map((m: any) => m.measureIndex0)).toEqual([1, 2, 3, 4]);
    expect(pass2.measures.map((m: any) => m.pass)).toEqual([2, 2, 2, 2]);
    expect(pass2.measures.map((m: any) => m.isPickup)).toEqual([false, false, false, false]);
    expect(pass2.measures[0]!.startBeat).toBe(0);
    expect(pass2.measures[3]!.endBeat).toBe(16);
  });

  test("2. every PlanNoteOccurrence carries provenance fields and merged cross-measure tiedSpans", () => {
    const plan = compilePerformance(doc, REVISION, { role: "S" });

    // m0(C5) + pass1[D5, E5, F5, G5(tied m3->m4), A5] + pass2[D5, E5, F5, G5(tied m3->m4), A5] = 11 onset notes
    expect(plan.notes).toHaveLength(11);

    for (const rawNote of plan.notes) {
      const n = rawNote as any;
      expect(n.revision).toBe(REVISION);
      expect(n.partRole).toBe("S");
      expect(typeof n.sourceMeasureId).toBe("string");
      expect(Number.isInteger(n.occurrenceIndex)).toBe(true);
      expect(Number.isInteger(n.measureIndex0)).toBe(true);
      expect(typeof n.measureNumber).toBe("string");
      expect(typeof n.noteId).toBe("string");
      expect(n.noteId).toMatch(/^\d+:\d+$/);
      expect(typeof n.beat).toBe("number");
      expect(n.beat).toBeGreaterThanOrEqual(0);
      expect(typeof n.tieFromPrev).toBe("boolean");
      expect(typeof n.tieToNext).toBe("boolean");
      expect(Array.isArray(n.tiedSpans)).toBe(true);
      expect(n.tiedSpans.length).toBeGreaterThanOrEqual(1);
      expect(n.key).toBe(`${REVISION}:S:${n.sourceMeasureId}:${n.occurrenceIndex}:${n.noteId}`);

      const measureMeta = plan.measures[n.occurrenceIndex] as any;
      expect(measureMeta).toBeDefined();
      expect(n.sourceMeasureId).toBe(measureMeta.sourceMeasureId);
      expect(n.measureIndex0).toBe(measureMeta.measureIndex0);
      expect(n.measureNumber).toBe(measureMeta.measureNumber);

      for (const span of n.tiedSpans) {
        expect(typeof span.sourceMeasureId).toBe("string");
        expect(Number.isInteger(span.occurrenceIndex)).toBe(true);
        expect(Number.isInteger(span.measureIndex0)).toBe(true);
        expect(typeof span.elementId).toBe("number");
        expect(typeof span.noteId).toBe("string");
        expect(span.noteId).toBe(`${span.elementId}:0`);
        expect(typeof span.startBeat).toBe("number");
        expect(typeof span.endBeat).toBe("number");
        expect(span.endBeat).toBeGreaterThan(span.startBeat);
      }
    }

    const tiedNotes = plan.notes.filter((n) => n.pitch === 79) as any[];
    expect(tiedNotes).toHaveLength(2);

    const [tiedPass1, tiedPass2] = tiedNotes;
    const m3Id = (plan.measures[3] as any).sourceMeasureId;
    const m4Id = (plan.measures[4] as any).sourceMeasureId;

    // Pass 1 cross-measure tie: m3 beat 4 (beat=3) -> m4 beat 1 (occurrenceIndex 3 -> 4)
    expect(tiedPass1.occurrenceIndex).toBe(3);
    expect(tiedPass1.measureIndex0).toBe(3);
    expect(tiedPass1.measureNumber).toBe("3");
    expect(tiedPass1.sourceMeasureId).toBe(m3Id);
    expect(tiedPass1.beat).toBe(3);
    expect(tiedPass1.startBeat).toBe(12);
    expect(tiedPass1.endBeat).toBe(14);
    expect(tiedPass1.tieFromPrev).toBe(false);
    expect(tiedPass1.tieToNext).toBe(true);
    expect(tiedPass1.tiedSpans).toHaveLength(2);
    expect(tiedPass1.tiedSpans[0]).toMatchObject({
      sourceMeasureId: m3Id,
      occurrenceIndex: 3,
      measureIndex0: 3,
      startBeat: 12,
      endBeat: 13,
    });
    expect(tiedPass1.tiedSpans[1]).toMatchObject({
      sourceMeasureId: m4Id,
      occurrenceIndex: 4,
      measureIndex0: 4,
      startBeat: 13,
      endBeat: 14,
    });
    expect(tiedPass1.tiedSpans[1].elementId).not.toBe(tiedPass1.tiedSpans[0].elementId);

    // Pass 2 cross-measure tie: m3 beat 4 -> m4 beat 1 (occurrenceIndex 7 -> 8)
    expect(tiedPass2.occurrenceIndex).toBe(7);
    expect(tiedPass2.measureIndex0).toBe(3);
    expect(tiedPass2.measureNumber).toBe("3");
    expect(tiedPass2.sourceMeasureId).toBe(m3Id);
    expect(tiedPass2.beat).toBe(3);
    expect(tiedPass2.startBeat).toBe(28);
    expect(tiedPass2.endBeat).toBe(30);
    expect(tiedPass2.tieFromPrev).toBe(false);
    expect(tiedPass2.tieToNext).toBe(true);
    expect(tiedPass2.tiedSpans).toHaveLength(2);
    expect(tiedPass2.tiedSpans[0]).toMatchObject({
      sourceMeasureId: m3Id,
      occurrenceIndex: 7,
      measureIndex0: 3,
      elementId: tiedPass1.tiedSpans[0].elementId,
      noteId: tiedPass1.tiedSpans[0].noteId,
      startBeat: 28,
      endBeat: 29,
    });
    expect(tiedPass2.tiedSpans[1]).toMatchObject({
      sourceMeasureId: m4Id,
      occurrenceIndex: 8,
      measureIndex0: 4,
      elementId: tiedPass1.tiedSpans[1].elementId,
      noteId: tiedPass1.tiedSpans[1].noteId,
      startBeat: 29,
      endBeat: 30,
    });
  });

  test("3. starting at tied continuation (fromOccurrence=4) does not re-strike onset, and full scoring treats merged tiedSpans as one window", () => {
    const fullPlan = compilePerformance(doc, REVISION, { role: "S" });
    const m3Id = (fullPlan.measures[3] as any).sourceMeasureId;

    // 3a. Starting directly on tied continuation measure (fromOccurrence = 4, m4 pass 1)
    for (const subPlan of [
      compilePerformance(doc, REVISION, { role: "S", fromOccurrence: 4, toOccurrence: 4 }),
      selectPerformance(fullPlan, { role: "S", fromOccurrence: 4, toOccurrence: 4 }),
    ]) {
      expect(subPlan.measures).toHaveLength(1);
      expect((subPlan.measures[0] as any).occurrenceIndex).toBe(4);
      // Must NOT re-strike G5 (MIDI 79) at beat 0..1 of m4
      expect(subPlan.notes.some((n) => n.pitch === 79 && n.startBeat < 1)).toBe(false);
      // Only the fresh onset A5 (MIDI 81) at beat 1..4 should be scheduled
      expect(subPlan.notes).toHaveLength(1);
      expect(subPlan.notes[0]!.pitch).toBe(81);
      expect(subPlan.notes[0]!.startBeat).toBe(1);
      expect(subPlan.notes[0]!.endBeat).toBe(4);
      expect((subPlan.notes[0] as any).occurrenceIndex).toBe(4);
      expect((subPlan.notes[0] as any).beat).toBe(1);

      // Metronome clicks still mark all 4 beats of m4
      expect(subPlan.clicks.map((c) => c.seconds)).toEqual([0, 1, 2, 3]);

      // Staying silent during the tied-in beat [0, 1) and singing A5 on [1, 4) yields clean 100% score
      const contResult = singPlan(subPlan, (t) => (t >= 1 && t < 4 ? 81 : null));
      expect(contResult.coverage).toBeCloseTo(1);
      expect(contResult.pitchAccuracy).toBeCloseTo(1);
      expect(contResult.rhythm.judged).toBe(1);
      expect(contResult.rhythm.withinTolerance).toBe(1);
      expect(contResult.restVoicingSeconds).toBe(0);
    }

    // 3b. Full-timeline scoring treats merged tiedSpans (occurrenceIndex 3+4) as one onset/sustain window
    // Sing pass 1 accurately (holding G5 continuously across [12, 14)), and sing pass 2's tied G5 ([28, 30)) sharp (MIDI 80)
    const expectedPitch = (t: number): number | null => {
      if (t < 1) return 72;
      if (t < 5) return 74;
      if (t < 9) return 76;
      if (t < 12) return 77;
      if (t < 14) return 79; // pass 1 merged tie m3->m4
      if (t < 17) return 81;
      if (t < 21) return 74;
      if (t < 25) return 76;
      if (t < 28) return 77;
      if (t < 30) return 80; // pass 2 merged tie sung 1 semitone sharp
      if (t < 33) return 81;
      return null;
    };

    const result = singPlan(fullPlan, expectedPitch);
    const tiedPass1 = fullPlan.notes.find((n: any) => n.occurrenceIndex === 3 && n.pitch === 79) as any;
    const tiedPass2 = fullPlan.notes.find((n: any) => n.occurrenceIndex === 7 && n.pitch === 79) as any;

    expect(tiedPass1).toBeDefined();
    expect(tiedPass2).toBeDefined();
    expect(tiedPass1.sourceMeasureId).toBe(m3Id);
    expect(result.notes).toHaveLength(11);
    expect(result.rhythm.judged).toBe(11);

    const tiedResult1 = result.notes.find((n) => n.key === tiedPass1.key);
    const tiedResult2 = result.notes.find((n) => n.key === tiedPass2.key);
    expect(tiedResult1).toBeDefined();
    expect(tiedResult2).toBeDefined();

    // Pass 1 merged 2s sustain window is evaluated as one onset + sustain
    expect(tiedResult1!.eligibleSeconds).toBeCloseTo(1.84);
    expect(tiedResult1!.status).toBe("correct");
    expect(tiedResult1!.onsetWithinTolerance).toBe(true);

    // Pass 2 failure is isolated to occurrenceIndex 7..8 (never triggers pass 1 measures 3..4)
    expect(tiedResult2!.status).toBe("sharp");
    expect(tiedResult2!.correctSeconds).toBe(0);
    expect(result.problemMeasures).toEqual([7, 8]);
  });

  test("4. semitoneTranspose shifts all output pitches cleanly across compilePerformance, selectPerformance, and comparison", () => {
    const base = compilePerformance(doc, REVISION, { role: "S" });
    const transposed = compilePerformance(doc, REVISION, {
      role: "S",
      semitoneTranspose: 2,
    } as PerformanceOptions);
    const combined = compilePerformance(doc, REVISION, {
      role: "S",
      semitoneTranspose: -3,
      octave: 1,
    } as PerformanceOptions);
    const selectedTransposed = selectPerformance(base, {
      role: "S",
      semitoneTranspose: -2,
      fromOccurrence: 3,
      toOccurrence: 4,
    } as PerformanceOptions);

    expect(transposed.notes.map((n) => n.pitch)).toEqual(base.notes.map((n) => n.pitch + 2));
    expect(combined.notes.map((n) => n.pitch)).toEqual(base.notes.map((n) => n.pitch + 9));

    const expectedSlice = base.notes
      .filter((n: any) => n.occurrenceIndex === 3 || n.occurrenceIndex === 4)
      .map((n) => n.pitch - 2);
    expect(selectedTransposed.notes.map((n) => n.pitch)).toEqual(expectedSlice);

    // Singing at the transposed pitch scores 100% accurate against the transposed plan
    const result = singPlan(selectedTransposed, (t) => {
      if (t < 3) return 75; // F5 - 2
      if (t < 5) return 77; // G5 - 2
      if (t < 8) return 79; // A5 - 2
      return null;
    });
    expect(result.coverage).toBeCloseTo(1);
    expect(result.pitchAccuracy).toBeCloseTo(1);

    // Out-of-range or non-integer semitoneTranspose fails validation
    expect(() =>
      compilePerformance(doc, REVISION, { role: "S", semitoneTranspose: 13 } as PerformanceOptions),
    ).toThrow();
    expect(() =>
      compilePerformance(doc, REVISION, { role: "S", semitoneTranspose: -13 } as PerformanceOptions),
    ).toThrow();
    expect(() =>
      compilePerformance(doc, REVISION, { role: "S", semitoneTranspose: 1.5 } as PerformanceOptions),
    ).toThrow();
  });
});
