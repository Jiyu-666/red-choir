import { readFileSync } from "node:fs";
import { expect,it } from "vitest";
import { loadScoreDoc } from "../../src/model/fromxml";
import { compilePerformance,selectPerformance } from "../../src/choir/performance";
import { partHasDivisi } from "../../src/choir/performance";
import { choirPaintRequest } from "../../src/choir/layout";
import { DEFAULT_CHOIR_LAYOUT } from "../../src/choir/project";
const xml=readFileSync(new URL('./fixtures/satb.musicxml',import.meta.url),'utf8');
it('isolates actual bass pitch and applies explicitly requested octave and speed',()=>{
 const doc=loadScoreDoc(xml);const plan=compilePerformance(doc,'revision',{role:'B',octave:1,speed:.5});
 expect(plan.notes.map(n=>n.pitch)).toEqual([60]);expect(plan.durationSeconds).toBeCloseTo(16/3);expect(plan.revision).toBe('revision');
});
it('derives range/rate/octave from stored targets without modifying or recomputing them',()=>{
 const doc=loadScoreDoc(xml);for(const p of doc.songs[0].parts){const m=structuredClone(p.measures[0]);m.elements[0].onset=1;m.elements[0].duration.divisions=2;m.duration=4;p.measures.push(m);}
 const base=compilePerformance(doc,'r',{role:'B'}),before=JSON.stringify(base);
 const selected=selectPerformance(base,{role:'B',fromOccurrence:1,toOccurrence:1,speed:.5,octave:1});
 expect(selected.notes.map(n=>n.pitch)).toEqual([60]);expect(selected.notes[0].startBeat).toBe(1);expect(selected.notes[0].endBeat).toBe(3);
 expect(selected.notes[0].startSeconds).toBeCloseTo(4/3);expect(selected.durationSeconds).toBeCloseTo(16/3);expect(selected.rests).toHaveLength(2);
 expect(selected.assumedInitialTempo).toBe(true);expect(JSON.stringify(base)).toBe(before);
});
it('clips a range to the selected occurrence and keeps leading/trailing silence',()=>{
 const doc=loadScoreDoc(xml);for(const p of doc.songs[0].parts){const m=structuredClone(p.measures[0]);m.elements[0].onset=1;m.elements[0].duration.divisions=2;m.duration=4;p.measures.push(m);}
 const plan=compilePerformance(doc,'revision',{role:'S',fromOccurrence:1,toOccurrence:1});
 expect(plan.notes[0].startBeat).toBe(1);expect(plan.notes[0].endBeat).toBe(3);expect(plan.rests).toHaveLength(2);expect(plan.measures[0].measure).toBe(1);
 expect(()=>compilePerformance(doc,'revision',{role:'S',fromOccurrence:2})).toThrow();
});

it("supports divisi subVoice 1/2 scoring with unison fallback and pure jianpu paint requests", () => {
  const divisiXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
    <score-part id="S"><part-name>S</part-name></score-part>
    <score-part id="A"><part-name>A</part-name></score-part>
    <score-part id="T"><part-name>T</part-name></score-part>
    <score-part id="B"><part-name>B</part-name></score-part>
  </part-list>
  <part id="S"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure><measure number="2"><note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure></part>
  <part id="A"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure><measure number="2"><note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure></part>
  <part id="T"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure><measure number="2"><note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure></part>
  <part id="B">
    <measure number="1">
      <attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>
      <note><pitch><step>G</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
      <backup><duration>4</duration></backup>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>whole</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>F</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
    </measure>
  </part>
</score-partwise>`;
  const doc = loadScoreDoc(divisiXml);
  expect(partHasDivisi(doc, "S")).toBe(false);
  expect(partHasDivisi(doc, "B")).toBe(true);

  const v1 = compilePerformance(doc, "rev-div", { role: "B", subVoice: 1 });
  const v2 = compilePerformance(doc, "rev-div", { role: "B", subVoice: 2 });
  expect(v1.notes.map((n) => n.pitch)).toEqual([55, 53]); // G3, F3
  expect(v2.notes.map((n) => n.pitch)).toEqual([48, 53]); // C3 (divisi), F3 (unison fallback)

  const jpReq = choirPaintRequest(doc, DEFAULT_CHOIR_LAYOUT, new Set(), "jianpu");
  expect(jpReq.view).toBe("jianpu");
});
