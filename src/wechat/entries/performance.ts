/**
 * 微信小程序 vendor 入口：演奏计划、声部映射、拍秒换算、MIDI。
 * 全部为纯 TS 数据变换；structuredClone / TextEncoder 由
 * miniprogram/vendor/shims/polyfill.js 在运行前注入。
 */
export { compileAccompanimentPlan, compilePerformance, selectPerformance, normalizePlanTimeline } from "../../choir/performance";
export {
  ROLES,
  enumerateLanes,
  chordSignature,
  projectChoir,
  roleDivisiInfo,
  lowestNoteIndex,
  resolveSubVoiceChords,
} from "../../choir/mapping";
export { validateChoirControls } from "../../choir/musicgate";
export { TempoClock } from "../../score/tempo";
export { buildTimeline, playTempo } from "../../score/timeline";
export { playSourceOfDoc, tempoEventsOfDoc } from "../../model/playdoc";
export { packChoirProject, unpackChoirProject } from "../../choir/project";
export type { ChoirProject } from "../../choir/project";
export {
  midiPitch,
  topNote,
  jianpuShape,
  nominalQuarters,
  fillDegreesFromPitch,
} from "../../model/jianpu";
export type { AccompanimentOptions, AccompanimentPlan, PerformanceOptions, PerformancePlan, PlanMeasureOccurrence, PlanNoteOccurrence, TiedNoteSpan } from "../../choir/performance";
export type {
  ChoirRole,
  ChoirMapping,
  ChoirProjection,
  Lane,
  MappingIssue,
  RoleBinding,
  RoleDivisiMap,
} from "../../choir/mapping";
export type { TempoPoint } from "../../score/tempo";
