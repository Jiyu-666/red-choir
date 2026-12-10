/**
 * WeChat Mini Program subpackage entry for full-semantics Staff / Mixed dual-view
 * engraving & pagination (`miniprogram/subpackages/score/layout.js`).
 *
 * IMPORTANT: Must NOT import `src/choir/layout.ts` or `src/layout/painter.ts`
 * (those pull in jspdf / opentype.js / layoutJianpu / DOM globals).
 */
import { layoutStaff } from "../../mixed/layout";
import {
  layoutStaffPages,
  formatMixedScore,
  placeAboveStaff,
  formatChoirScore,
  PAGE_HEIGHT_FALLBACK,
  type StaffPages,
} from "../../mixed/staffpages";
import { MixedOptions, DEFAULT_SCALING, StaffLayout, Sys, Notation, LCR, type NoteLayout } from "../../mixed/model";
import { STAFF_SYSTEM } from "../../mixed/prims";
import { inkBounds } from "../../mixed/ink";
import { JIANPU_COLUMN, JIANPU_DIGIT, JIANPU_DIVISI_ROW, JIANPU_KEY, JIANPU_ROW, JIANPU_TIME } from "../../mixed/jianpuoverlay";
import { staffNoteheadPosition } from "../../mixed/render";
import { musicInk } from "../../engrave/prims";
import { applyStaffStyle } from "../../style/staff";
import { headerRoleOfCredit } from "../../style/header";
import { headerRoleFont } from "../../engrave/header";
import { computeStyleForPaper, THEMES } from "../../style/themes";
import { DEFAULT_CHOIR_LAYOUT, type ChoirLayout } from "../../choir/project";
import { projectChoir, roleDivisiInfo, ROLES } from "../../choir/mapping";
import { loadScoreDoc } from "../../model/fromxml";
import { stavesOf, withVisibleParts } from "../../model/parts";
import { applySolfegeMode, describeNoteSolfege, jianpuMeasures, type JianpuChordContext, type SolfegeMode } from "../../model/jianpu";
import type { Chord, Part, ScoreDoc } from "../../model/doc";
import { MetaData, GlyphCodes, glyphCodeName, type GlyphBBox } from "../../smufl/smufl";
import {
  setMeasureBackend,
  clearMeasureCache,
  svgCollapsedText,
  type FeatureList,
  type FontStyle,
  type FontWeight,
  type MeasureBackend,
  type TextMetrics,
} from "../../common/measure";
import { pathBounds } from "../../common/pathbounds";
import { Rect, Point, Matrix33, colorToCss } from "../../common/geom";
import { walkPageItem, INVISIBLE, type ItemVisitor } from "../../pagetree/walk";
import { PageItem, Group, GraphicLine, GraphicPath, TextFrame, SmuflText } from "../../pagetree/pageitem";
import { Font } from "../../pagetree/font";
import { pageGeometry, type PageGeometry } from "../../layout/result";
import {
  SMUFL_PATHS,
  SMUFL_TEXT_PATHS,
  TRIMMED_SMUFL_META,
  EXTRA_SMUFL_CODE_NAMES,
  traceSvgPath,
  type SmuflGlyphOutline,
  type PathTarget,
} from "../smufl_paths";

export interface CanvasMeasureLike {
  font?: string;
  measureText(text: string): {
    width: number;
    actualBoundingBoxAscent?: number;
    actualBoundingBoxDescent?: number;
    actualBoundingBoxLeft?: number;
    actualBoundingBoxRight?: number;
  };
}

let cachedMeta: MetaData | null = null;

/** Build trimmed Bravura MetaData with aliases for all GlyphCodes + dynamic SMuFL glyphs. */
export function createWechatMetaData(): MetaData {
  if (cachedMeta) return cachedMeta;
  const md = MetaData.fromJson(TRIMMED_SMUFL_META);
  const origGetBBox = md.getBBox.bind(md);
  const origGetAnchor = md.getAnchor.bind(md);
  const lookupName = (c: string): string | undefined => glyphCodeName(c) ?? EXTRA_SMUFL_CODE_NAMES[c];

  md.getBBox = (c: string): GlyphBBox | undefined => {
    const n = lookupName(c);
    if (n) {
      const hit = md.getBBoxByName(n);
      if (hit) return hit;
    }
    const outline = SMUFL_PATHS[c] ?? SMUFL_TEXT_PATHS[c];
    if (outline && outline.d) {
      const r = pathBounds(outline.d);
      if (!r.isEmpty) {
        return {
          bBoxNE: [r.right / 250, -r.top / 250],
          bBoxSW: [r.left / 250, -r.bottom / 250],
        };
      }
      return { bBoxNE: [outline.adv / 250, 0.2], bBoxSW: [0, -0.2] };
    }
    try {
      return origGetBBox(c);
    } catch {
      return { bBoxNE: [0.5, 0.5], bBoxSW: [0, -0.5] };
    }
  };

  md.getAnchor = (c: string) => {
    const n = lookupName(c);
    if (n) {
      const hit = md.getAnchorByName(n);
      if (hit) return hit;
    }
    return origGetAnchor(c);
  };

  MetaData.provide(md);
  cachedMeta = md;
  return md;
}

const NARROW_ASCII = new Set([..."ijlItf.,:;!|'`\"()[]{}"]);
const WIDE_ASCII = new Set([..."MWmw@%#&"]);

function estimateCharAdvance(ch: string, size: number, bold: boolean): number {
  const cp = ch.codePointAt(0) ?? 32;
  const weightScale = bold ? 1.04 : 1.0;
  if (cp === 32 || cp === 9) return size * 0.28;
  // CJK / fullwidth / CJK punctuation / fullwidth ASCII
  if (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x3000 && cp <= 0x303f)
  ) {
    return size * 1.0;
  }
  if (cp >= 0x30 && cp <= 0x39) return size * 0.56 * weightScale;
  if (NARROW_ASCII.has(ch)) return size * 0.30 * weightScale;
  if (WIDE_ASCII.has(ch)) return size * 0.84 * weightScale;
  if (cp >= 0x41 && cp <= 0x5a) return size * 0.66 * weightScale;
  if (cp >= 0x61 && cp <= 0x7a) return size * 0.52 * weightScale;
  if (cp < 0x80) return size * 0.45 * weightScale;
  return size * 0.85 * weightScale;
}

function measureSmuflRun(
  text: string,
  table: Record<string, SmuflGlyphOutline>,
  size: number,
): TextMetrics {
  const scale = size / 1000;
  let penX = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const ch of text) {
    const g = table[ch] ?? SMUFL_PATHS[ch] ?? SMUFL_TEXT_PATHS[ch];
    if (g && g.d) {
      const r = pathBounds(g.d);
      if (!r.isEmpty) {
        minX = Math.min(minX, penX + r.left * scale);
        minY = Math.min(minY, r.top * scale);
        maxX = Math.max(maxX, penX + r.right * scale);
        maxY = Math.max(maxY, r.bottom * scale);
      }
    }
    penX += (g ? g.adv : 500) * scale;
  }
  const bbox = minX <= maxX ? new Rect(minX, minY, maxX, maxY) : new Rect(0, 0, penX, 0);
  return { width: penX, bbox };
}

/**
 * Headless MeasureBackend for WeChat Mini Program (using optional Canvas 2D
 * `ctx.measureText` when provided, and deterministic CJK/Latin/SMuFL metrics
 * + `pathBounds` otherwise — zero DOM required).
 */
export function createWechatMeasureBackend(measureCtx?: CanvasMeasureLike | null): MeasureBackend {
  return {
    glyph(
      text: string,
      family: string,
      size: number,
      weight: FontWeight,
      _features: FeatureList | undefined,
      style: FontStyle,
    ): TextMetrics {
      if (!text) return { width: 0, bbox: new Rect() };
      if (family === "Bravura Text") return measureSmuflRun(text, SMUFL_TEXT_PATHS, size);
      if (family === "Bravura") return measureSmuflRun(text, SMUFL_PATHS, size);

      const collapsed = svgCollapsedText(text);
      const bold = weight === "bold";
      let width = 0;
      let asc: number | undefined;
      let desc: number | undefined;
      let bLeft: number | undefined;
      let bRight: number | undefined;

      if (measureCtx && typeof measureCtx.measureText === "function") {
        try {
          measureCtx.font = `${style === "italic" ? "italic " : ""}${bold ? "bold " : ""}${size}px sans-serif`;
          const m = measureCtx.measureText(collapsed);
          if (m && Number.isFinite(m.width)) {
            width = m.width;
            if (
              typeof m.actualBoundingBoxAscent === "number" &&
              Number.isFinite(m.actualBoundingBoxAscent) &&
              typeof m.actualBoundingBoxDescent === "number" &&
              Number.isFinite(m.actualBoundingBoxDescent) &&
              m.actualBoundingBoxAscent + m.actualBoundingBoxDescent > 0
            ) {
              asc = m.actualBoundingBoxAscent;
              desc = m.actualBoundingBoxDescent;
              if (typeof m.actualBoundingBoxLeft === "number" && Number.isFinite(m.actualBoundingBoxLeft)) {
                bLeft = -m.actualBoundingBoxLeft;
              }
              if (typeof m.actualBoundingBoxRight === "number" && Number.isFinite(m.actualBoundingBoxRight)) {
                bRight = m.actualBoundingBoxRight;
              }
            }
          }
        } catch { /* fall back to pure-JS advance */ }
      }

      if (!(width > 0) && collapsed.length > 0) {
        width = 0;
        for (const ch of collapsed) width += estimateCharAdvance(ch, size, bold);
      }

      if (text.trim().length === 0) {
        return { width, bbox: new Rect() };
      }

      // These ink heights also set the diameter of vector dots and the stroke of sustain dashes.
      if (asc === undefined && (collapsed === "." || collapsed === "-")) {
        const dot = collapsed === ".";
        const halfWidth = dot ? Math.min(width / 2, size * 0.06) : width * 0.4;
        const left = width / 2 - halfWidth;
        const right = width / 2 + halfWidth;
        return { width, bbox: new Rect(left, -size * (dot ? 0.12 : 0.36), right, -size * (dot ? 0 : 0.28)) };
      }
      const top = asc !== undefined ? -asc : -size * 0.80;
      const bottom = desc !== undefined ? desc : size * 0.18;
      const left = bLeft !== undefined ? bLeft : Math.min(width * 0.05, size * 0.04);
      const right = bRight !== undefined ? bRight : Math.max(left, width - Math.min(width * 0.05, size * 0.04));
      return { width, bbox: new Rect(left, top, right, bottom) };
    },

    positions(
      text: string,
      family: string,
      size: number,
      weight: FontWeight,
      _features: FeatureList,
    ): { xs: number[]; width: number } {
      const xs: number[] = [];
      let x = 0;
      for (const ch of text) {
        xs.push(x);
        x += this.glyph(ch, family, size, weight, undefined, "normal").width;
      }
      return { xs, width: x };
    },

    fontMetrics(family: string, size: number, _weight: FontWeight, _style: FontStyle) {
      if (family === "Bravura" || family === "Bravura Text") {
        return { ascent: -2.0 * size, descent: 2.0 * size };
      }
      return { ascent: -0.88 * size, descent: 0.24 * size };
    },

    pathBounds(d: string): Rect {
      return pathBounds(d);
    },
  };
}

let activeCtxRef: CanvasMeasureLike | null | undefined = undefined;

export function ensureWechatEnv(measureCtx?: CanvasMeasureLike | null): MetaData {
  const nextCtx = measureCtx ?? null;
  if (activeCtxRef !== nextCtx) {
    setMeasureBackend(createWechatMeasureBackend(nextCtx));
    activeCtxRef = nextCtx;
  }
  return createWechatMetaData();
}

export interface OverlapViolation {
  readonly kind: "staff-overlap" | "system-overlap";
  readonly page: number;
  readonly systemIndex: number;
  readonly gap: number;
}

/** Verify no vertical ink overlaps occur between staves in a system or systems on a page. */
export function checkPageOverlaps(placed: StaffPages["placed"], minGap = -1e-3): OverlapViolation[] {
  const violations: OverlapViolation[] = [];
  for (let i = 0; i < placed.length; i++) {
    const cur = placed[i]!;
    const sys = cur.sys;
    let prev: typeof sys.staves[number] | null = null;
    for (const st of sys.staves) {
      if (!st.staffVisible) continue;
      if (prev) {
        const [, prevBot] = prev.getYBound(sys);
        const [curTop] = st.getYBound(sys);
        const staffGap = prev.height() + st.distance - curTop + prevBot;
        if (staffGap < minGap) {
          violations.push({ kind: "staff-overlap", page: cur.page, systemIndex: i, gap: staffGap });
        }
      }
      prev = st;
    }
    if (i > 0 && placed[i - 1]!.page === cur.page) {
      const prevSys = placed[i - 1]!;
      const [, prevBot] = prevSys.sys.getYBound();
      const [curTop] = sys.getYBound();
      const sysGap = (cur.top - curTop * (cur.scale ?? 1)) - (prevSys.top - prevBot * (prevSys.scale ?? 1));
      if (sysGap < minGap) {
        violations.push({ kind: "system-overlap", page: cur.page, systemIndex: i, gap: sysGap });
      }
    }
  }
  return violations;
}

export interface LayoutChoirParams {
  doc: ScoreDoc;
  view?: "staff" | "mixed" | "jianpu";
  widthPt?: number;
  heightPt?: number | null;
  marginsPt?: readonly number[];
  override?: boolean;
  hideBarNumber?: boolean;
  staffSizeMm?: number | null;
  lyricPt?: number | null;
  jianpuParts?: number | readonly number[];
  solfegeMode?: SolfegeMode;
  jianpuVoiceByPart?: Readonly<Record<number, 1 | 2>>;
  pianoPartIds?: readonly string[];
  showPiano?: boolean;
  /** Indices in the source document, like hiddenParts. */
  focusPartIndices?: readonly number[];
  dynamicJianpuSpacing?: boolean;
  choirLayout?: ChoirLayout | null;
  hiddenParts?: ReadonlySet<number> | readonly number[];
  measureCtx?: CanvasMeasureLike | null;
  snippet?: boolean;
}

export interface LaidOutPage {
  readonly pageNo: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly geometry: PageGeometry;
  readonly root: Group;
}

export interface LayoutChoirResult {
  readonly title: string;
  readonly view: "staff" | "mixed" | "jianpu";
  readonly scaling: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly pageWidthTenths: number;
  readonly pageHeightTenths: number;
  readonly pageCount: number;
  readonly pages: readonly LaidOutPage[];
  readonly placed: StaffPages["placed"];
  readonly score: StaffLayout;
  readonly overlaps: readonly OverlapViolation[];
  readonly jianpuOverlaps: readonly JianpuOverlap[];
  readonly noteHitTargets: readonly PageNoteHitTarget[][];
  readonly measureHitTargets: readonly PageMeasureHitTarget[][];
}

export interface JianpuOverlap {
  readonly pageNo: number;
  readonly systemIndex: number;
  readonly staffOrder: number;
  readonly previousId?: number;
  readonly nextId?: number;
  readonly kind?: "key-time" | "key-column";
  readonly gapPt: number;
}

/** All rectangles use top-left page coordinates in pt. Indices are zero-based. */
export interface PageMeasureHitTarget {
  pageNo: number;
  measureIndex: number;
  measureNumber: string;
  xPt: number;
  yPt: number;
  wPt: number;
  hPt: number;
}

export interface PageNoteHitTarget {
  pageNo: number;
  measureIndex: number;
  xPt: number;
  yPt: number;
  wPt: number;
  hPt: number;
  jpXPt?: number;
  jpYPt?: number;
  jpWPt?: number;
  jpHPt?: number;
  midi: number;
  pitchName: string;
  movableLabel: string;
  fixedLabel: string;
  measureNumber: string;
  partId: string;
  partIndex: number;
  staffIndex: number;
  isPiano: boolean;
}

function jianpuRows(system: PageItem): Map<number, PageItem[]> {
  const rows = new Map<number, PageItem[]>();
  for (const measure of system.children) {
    for (const row of measure.children) {
      if (!row.classes.has(JIANPU_ROW) || row.classes.has(INVISIBLE)) continue;
      const staffOrder = row.data as number;
      const columns = rows.get(staffOrder) ?? [];
      for (const col of row.children) {
        if (col.classes.has(JIANPU_COLUMN) && !col.classes.has(INVISIBLE)) columns.push(col);
      }
      rows.set(staffOrder, columns);
    }
  }
  return rows;
}

/** Systems may be uniformly scaled to fit a small page. Descendants of a
 * system down to the columns only translate. The digit itself may also scale. */
function systemBox(box: Rect, parent: PageItem, system: PageItem): Rect {
  const pos = parent === system ? new Point(0, 0) : parent.pos(system);
  const scale = system.matrix.scaleY;
  return new Rect(
    system.x + (pos.x + box.left) * scale, system.y + (pos.y + box.top) * scale,
    system.x + (pos.x + box.right) * scale, system.y + (pos.y + box.bottom) * scale,
  );
}

/** Measure the painted columns, including accidentals, dots and sustain strokes. */
export function checkJianpuOverlaps(pages: readonly LaidOutPage[], minGapPt = -1e-3): JianpuOverlap[] {
  const overlaps: JianpuOverlap[] = [];
  for (const page of pages) {
    const systems = page.root.children.filter((it) => it.classes.has(STAFF_SYSTEM));
    for (const [systemIndex, system] of systems.entries()) {
      for (const measure of system.children) {
        for (const row of measure.children) {
          if (!row.classes.has(JIANPU_ROW) || row.classes.has(INVISIBLE)) continue;
          const header = row.children.find((item) => item.classes.has(JIANPU_KEY));
          if (!header) continue;
          const headerBox = inkBounds(header);
          const time = row.children.find((item) => item.classes.has(JIANPU_TIME));
          const columns = row.children.filter((item) => item.classes.has(JIANPU_COLUMN) && !item.classes.has(INVISIBLE));
          const first = columns.reduce<PageItem | undefined>((leftmost, col) =>
            !leftmost || inkBounds(col).left < inkBounds(leftmost).left ? col : leftmost, undefined);
          const check = (item: PageItem | undefined, kind: "key-time" | "key-column") => {
            if (!item) return;
            const gapPt = (inkBounds(item).left - headerBox.right) * system.matrix.scaleY * page.geometry.ptPerUnit;
            if (gapPt < minGapPt) overlaps.push({
              pageNo: page.pageNo, systemIndex, staffOrder: row.data as number, kind, gapPt,
              ...(kind === "key-column" && { nextId: (item.data as NoteLayout).chord.src.id }),
            });
          };
          check(time, "key-time");
          check(first, "key-column");
        }
      }
      for (const [staffOrder, columns] of jianpuRows(system)) {
        const ink = columns.map((col) => {
          return { box: systemBox(inkBounds(col), col.parent!, system), note: col.data as NoteLayout };
        }).sort((a, b) => a.box.left - b.box.left);
        for (let i = 1; i < ink.length; i++) {
          const a = ink[i - 1]!;
          const b = ink[i]!;
          const gapPt = (b.box.left - a.box.right) * page.geometry.ptPerUnit;
          if (gapPt < minGapPt) {
            overlaps.push({ pageNo: page.pageNo, systemIndex, staffOrder, previousId: a.note.chord.src.id, nextId: b.note.chord.src.id, gapPt });
          }
        }
      }
    }
  }
  return overlaps;
}

function pianoPartsOf(parts: readonly Part[], ids?: readonly string[]): Set<string> {
  if (ids !== undefined) return new Set(ids);
  const piano = new Set<string>();
  for (const part of parts) {
    if ((part.staffCount ?? 1) > 1 || stavesOf(part) > 1 || /\b(?:piano|pno)\b|钢琴|伴奏/i.test(`${part.name ?? ""} ${part.abbrev ?? ""}`)) {
      piano.add(part.id);
    }
    if (part.staffOf) {
      piano.add(part.staffOf);
      piano.add(part.id);
    }
  }
  return piano;
}

function pageMeasureTargets(pages: readonly LaidOutPage[], placed: StaffPages["placed"]): PageMeasureHitTarget[][] {
  const targets = pages.map((): PageMeasureHitTarget[] => []);
  const inkByPage = pages.map((page) =>
    page.root.children.filter((item) => item.classes.has(STAFF_SYSTEM)).map(inkBounds));
  const systemIndices = pages.map(() => 0);
  for (const { sys, page, top, scale = 1 } of placed) {
    const index = systemIndices[page]++;
    if (!sys.staves.some((staff) => staff.staffVisible)) continue;
    const { pageNo, geometry, heightPt } = pages[page]!;
    const pt = geometry.ptPerUnit;
    const x0 = sys.score.defaults.leftMargin + sys.leftMargin;
    const systems = inkByPage[page]!;
    const ink = systems[index]!;
    const previous = systems[index - 1];
    const next = systems[index + 1];
    // Adjacent systems share a limit halfway between their facing ink edges.
    const upper = previous ? (previous.bottom + ink.top) / 2 : 0;
    const lower = next ? (ink.bottom + next.top) / 2 : heightPt / pt;
    const padding = 0.5 / pt;
    const y0 = Math.max(0, upper, Math.min(top, ink.top) - padding);
    const y1 = Math.min(heightPt / pt, lower, Math.max(top + sys.height() * scale, ink.bottom) + padding);
    for (const measure of sys.measures) {
      const source = sys.score.song.parts.find((part) => part.measures[measure.index])?.measures[measure.index];
      if (!source) continue;
      targets[page]!.push({
        pageNo, measureIndex: measure.index, measureNumber: source.number,
        xPt: (x0 + measure.xpos() * scale) * pt, yPt: y0 * pt,
        wPt: measure.width * scale * pt, hPt: (y1 - y0) * pt,
      });
    }
  }
  return targets;
}

function pageNoteTargets(
  pages: readonly LaidOutPage[], placed: StaffPages["placed"], sourceIndices: readonly number[], piano: ReadonlySet<string>,
): PageNoteHitTarget[][] {
  const targets = pages.map((): PageNoteHitTarget[] => []);
  const digits = new Map<NoteLayout, Rect>();
  const { score } = placed[0]?.sys ?? {};
  if (!score) return targets;
  const attrsByChord = new Map<Chord, JianpuChordContext>();
  for (const part of score.song.parts) {
    for (const { entries } of jianpuMeasures(part, score.song.key ?? { fifths: 0 })) {
      for (const entry of entries) attrsByChord.set(entry.chord, entry);
    }
  }
  for (const page of pages) {
    for (const system of page.root.children.filter((it) => it.classes.has(STAFF_SYSTEM))) {
      for (const measure of system.children) {
        for (const row of measure.children) {
          if (!row.classes.has(JIANPU_ROW) || row.classes.has(INVISIBLE)) continue;
          const collectCol = (col: PageItem) => {
            if (!col.classes.has(JIANPU_COLUMN) || col.classes.has(INVISIBLE)) return;
            const digit = col.children.find((it) => it.classes.has(JIANPU_DIGIT));
            if (!digit || !col.data) return;
            digits.set(col.data as NoteLayout, systemBox(inkBounds(digit), col, system));
          };
          for (const child of row.children) {
            if (child.classes.has(JIANPU_DIVISI_ROW)) {
              for (const sub of child.children) collectCol(sub);
            } else {
              collectCol(child);
            }
          }
        }
      }
    }
  }
  for (const { sys, page, top, scale: systemScale = 1 } of placed) {
    const { score } = sys;
    const eng = score.options;
    const scale = pages[page]!.geometry.ptPerUnit;
    const x0 = score.defaults.leftMargin + sys.leftMargin;
    for (const st of sys.staves) {
      if (!st.staffVisible) continue;
      const part = st.part();
      const pi = score.parts.indexOf(part);
      const sourcePart = score.song.parts[pi]!;
      const staffIndex = st.partStaff.subIndex;
      const staffY = sys.yposPart(part, staffIndex);
      for (const m of sys.measures) {
        const md = part.measures[m.index];
        if (!md) continue;
        for (const ch of md.chords) {
          const code = ch.sym();
          if (!code || ch.rest) continue;
          for (const n of ch.notes) {
            const pitch = n.src?.pitch;
            if (!pitch || n.staff !== staffIndex || !n.visible) continue;
            const jp = digits.get(n);
            let xPt: number, yPt: number, wPt: number, hPt: number;
            if (eng.pureJianpu) {
              if (!jp) continue;
              xPt = jp.left * scale; yPt = jp.top * scale;
              wPt = jp.width * scale; hPt = jp.height * scale;
            } else {
              const pos = staffNoteheadPosition(eng, n, code);
              if (pos.x < 0) continue;
              const ink = musicInk(code, eng.musicFont.makeWithSize(eng.musicFont.size * pos.scale), eng.meta);
              const x = x0 + (m.xpos() + pos.x + ink.left) * systemScale;
              const y = top + (staffY + n.cy() + ink.top) * systemScale;
              xPt = x * scale; yPt = y * scale;
              wPt = ink.width * scale * systemScale; hPt = ink.height * scale * systemScale;
            }
            const attrs = attrsByChord.get(ch.src)!;
            const tone = describeNoteSolfege(pitch, attrs.key, attrs.octaveChange);
            const transpose = attrs.transpose;
            targets[page]!.push({
              pageNo: pages[page]!.pageNo,
              xPt, yPt, wPt, hPt,
              ...(jp && {
                jpXPt: jp.left * scale, jpYPt: jp.top * scale,
                jpWPt: jp.width * scale, jpHPt: jp.height * scale,
              }),
              midi: tone.midi + (transpose ? transpose.chromatic + 12 * (transpose.octaveChange ?? 0) : 0),
              pitchName: tone.pitchName, movableLabel: tone.movable.label, fixedLabel: tone.fixed.label,
              measureIndex: m.index, measureNumber: sourcePart.measures[m.index]!.number, partId: part.pid,
              partIndex: sourceIndices[pi]!, staffIndex, isPiano: piano.has(part.pid),
            });
          }
        }
      }
    }
  }
  return targets;
}

function wrapTextToWidth(text: string, font: Font, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    if (!para) {
      out.push("");
      continue;
    }
    if (font.measureText(para) <= maxWidth) {
      out.push(para);
      continue;
    }
    let cur = "";
    for (const ch of para) {
      const next = cur + ch;
      if (cur && font.measureText(next) > maxWidth) {
        out.push(cur.trimEnd());
        cur = ch === " " ? "" : ch;
      } else {
        cur = next;
      }
    }
    if (cur) out.push(cur.trimEnd());
  }
  return out.length ? out : [text];
}

function fitNarrowHeaderCredits(score: StaffLayout): void {
  if (!score.credits.length) return;
  const d = score.defaults;
  const pageW = d.pageWidth || 1200;
  const usableW = Math.max(40, pageW - d.leftMargin - d.rightMargin);

  const clonedFonts: typeof score.options.headerFonts = {};
  for (const [k, v] of Object.entries(score.options.headerFonts)) {
    if (v) (clonedFonts as Record<string, typeof v>)[k] = { ...v };
  }
  score.options.headerFonts = clonedFonts;

  const maxCreditSize = Math.max(0, ...score.credits.map((c) => c.fontSize));
  const roles = score.credits.map((cr) => {
    const justify = cr.justify === LCR.Right ? "right" : cr.justify === LCR.Center ? "center" : "left";
    return headerRoleOfCredit(cr.type ?? undefined, justify, maxCreditSize > 0 && cr.fontSize === maxCreditSize);
  });

  // Preserve effective pt size on any credit whose role font overrides cr.fontSize before clearing hf.size
  for (let i = 0; i < score.credits.length; i++) {
    const cr = score.credits[i]!;
    const role = roles[i];
    const hf = role ? clonedFonts[role] : undefined;
    if (!score.keepBreaks && hf?.size) {
      cr.fontSize = hf.size;
    }
  }
  for (const role of Object.keys(clonedFonts) as (keyof typeof clonedFonts)[]) {
    if (clonedFonts[role]) delete clonedFonts[role]!.size;
  }

  for (let i = 0; i < score.credits.length; i++) {
    const cr = score.credits[i]!;
    const role = roles[i];
    const hf = role ? clonedFonts[role] : undefined;
    const fntSz = cr.fontSize > 0 ? cr.fontSize / score.scaling : 20;
    const base = new Font(cr.family ?? (cr.fontSize > 0 ? d.lyricFont.family : "PingFang SC"), fntSz, cr.bold ?? false);
    let font = headerRoleFont(hf, fntSz, base);
    const lines = cr.text.split(/\r?\n/);
    const maxW = Math.max(0, ...lines.map((l) => font.measureText(l)));
    const anchorX = cr.x > 0 ? cr.x : pageW / 2;
    const maxAllowedW = cr.justify === LCR.Center
      ? Math.min(usableW, Math.max(40, 2 * Math.min(anchorX, pageW - anchorX)))
      : cr.justify === LCR.Right
        ? Math.max(40, anchorX)
        : Math.max(40, pageW - anchorX);

    if (maxW <= maxAllowedW) continue;

    const minTenths = Math.max(9 / score.scaling, fntSz * 0.52);
    const scaledSz = Math.max(minTenths, fntSz * (maxAllowedW / maxW) * 0.98);
    cr.fontSize = scaledSz * score.scaling;
    font = headerRoleFont(hf, scaledSz, new Font(base.family, scaledSz, base.bold));

    const newMaxW = Math.max(0, ...lines.map((l) => font.measureText(l)));
    if (newMaxW > maxAllowedW) {
      const wrapped = wrapTextToWidth(cr.text, font, maxAllowedW);
      if (wrapped.length > lines.length) {
        const extraY = (wrapped.length - lines.length) * scaledSz * 1.2;
        const origY = cr.y;
        cr.text = wrapped.join("\n");
        for (const other of score.credits) {
          if (other !== cr && other.page === cr.page && other.y < origY) {
            other.y -= extraY;
          }
        }
      }
    }
  }
}

function clampHeaderFrames(rawPages: readonly Group[], pageWidthTenths: number): void {
  for (const pg of rawPages) {
    for (const child of pg.children) {
      if (!(child instanceof TextFrame) || !child.ident || child.ident.kind !== "header" || !child.text) continue;
      const w = child.font ? child.font.measureText(child.text) : 0;
      const curX = child.matrix.translateX;
      if (curX < 0) {
        child.matrix.translateX = w <= pageWidthTenths ? Math.max(0, (pageWidthTenths - w) / 2) : 0;
      } else if (w > 0 && curX + w > pageWidthTenths) {
        child.matrix.translateX = Math.max(0, pageWidthTenths - w);
      }
    }
  }
}

export function layoutChoirPages(params: LayoutChoirParams): LayoutChoirResult {
  const meta = ensureWechatEnv(params.measureCtx);
  const view: "staff" | "mixed" | "jianpu" = params.view === "staff" ? "staff" : params.view === "jianpu" ? "jianpu" : "mixed";
  const pureJianpu = view === "jianpu";

  const solfegeMode = params.solfegeMode ?? "movable";
  const sourceParts = params.doc.songs[0]?.parts ?? [];
  const piano = pianoPartsOf(sourceParts, params.pianoPartIds);
  const hidden = new Set(params.hiddenParts);
  const focus = params.focusPartIndices && new Set(params.focusPartIndices);
  const sourceIndices: number[] = [];
  sourceParts.forEach((part, i) => {
    if ((focus && !focus.has(i)) || ((params.showPiano === false || pureJianpu) && piano.has(part.id))) hidden.add(i);
    if (!hidden.has(i)) sourceIndices.push(i);
  });
  const filtered = withVisibleParts(params.doc, hidden);
  const visibleDoc = params.solfegeMode ? applySolfegeMode(filtered, solfegeMode) : filtered;
  const song = visibleDoc.songs[0];
  if (!song || !song.parts.length) {
    throw new Error("谱面没有可排版的声部");
  }

  const sheet = computeStyleForPaper([THEMES.staff], { engine: "staff" });
  const options = new MixedOptions(meta);
  applyStaffStyle(options, sheet);
  options.hideBarNumber = params.hideBarNumber ?? false;
  options.solfegeMode = solfegeMode;
  if (params.jianpuVoiceByPart) {
    const mappedVoices: Record<number, 1 | 2> = {};
    sourceIndices.forEach((srcIdx, visIdx) => {
      const v = params.jianpuVoiceByPart?.[srcIdx];
      if (v === 1 || v === 2) mappedVoices[visIdx] = v;
    });
    options.jianpuVoiceByPart = mappedVoices;
  }
  const requested = typeof params.jianpuParts === "number" ? [params.jianpuParts] : params.jianpuParts;
  const jianpuParts = song.parts.flatMap((part, i) => piano.has(part.id) || (requested && !requested.includes(i)) ? [] : [i]);
  if ((view === "mixed" || pureJianpu) && params.dynamicJianpuSpacing !== false) options.jianpuPadParts = new Set(jianpuParts);
  if (pureJianpu) options.pureJianpu = true;

  const widthPt = params.widthPt ?? 595.276;
  const heightPt = params.heightPt === undefined ? null : params.heightPt;
  options.page = {
    widthPt,
    heightPt,
    marginsPt: params.marginsPt ?? (heightPt === null ? [18, 14, 18, 14] : [42, 42, 42, 42]),
    override: params.override ?? true,
  };

  if (params.choirLayout) {
    const c = params.choirLayout;
    const scale = (c.staffMm * 72) / 25.4 / 40;
    options.staffSizeMm = c.staffMm;
    const jpBoost = pureJianpu ? 1.24 : 1;
    options.mixStaffHeight = (((c.jianpuPt * jpBoost) / scale) * 40) / options.jianpuFont.size;
    options.mixStaffDist = (c.layerGapMm * 40) / c.staffMm;
  } else if (pureJianpu) {
    options.mixStaffHeight = options.mixStaffHeight * 1.24;
  }
  if (params.staffSizeMm !== undefined && params.staffSizeMm !== null && params.staffSizeMm > 0) {
    options.staffSizeMm = params.staffSizeMm;
  }
  if (params.lyricPt !== undefined && params.lyricPt !== null && params.lyricPt > 0) {
    options.lyricPt = params.lyricPt;
  }

  const score = layoutStaff(visibleDoc, options);
  if (params.snippet) score.credits = [];
  else fitNarrowHeaderCredits(score);

  const groupGap = params.choirLayout
    ? (params.choirLayout.groupGapMm * 40) / params.choirLayout.staffMm
    : 12;

  const { pages: rawPages, placed } = layoutStaffPages(
    score,
    view === "mixed",
    jianpuParts,
    groupGap,
    params.snippet ?? false,
    pureJianpu,
  );

  const d = score.defaults;
  const wT = d.pageWidth ?? 1200;
  const hT = d.pageHeight ?? PAGE_HEIGHT_FALLBACK;
  clampHeaderFrames(rawPages, wT);
  const geom = pageGeometry(wT, hT, score.scaling);

  const pages: LaidOutPage[] = rawPages.map((root, idx) => ({
    pageNo: idx + 1,
    widthPt: geom.sizePt.w,
    heightPt: geom.sizePt.h,
    geometry: geom,
    root,
  }));

  const overlaps = checkPageOverlaps(placed);

  return {
    title: score.title,
    view,
    scaling: score.scaling,
    widthPt: geom.sizePt.w,
    heightPt: geom.sizePt.h,
    pageWidthTenths: wT,
    pageHeightTenths: hT,
    pageCount: pages.length,
    pages,
    placed,
    score,
    overlaps,
    jianpuOverlaps: checkJianpuOverlaps(pages),
    noteHitTargets: pageNoteTargets(pages, placed, sourceIndices, piano),
    measureHitTargets: pageMeasureTargets(pages, placed),
  };
}

export {
  layoutStaff,
  layoutStaffPages,
  formatMixedScore,
  placeAboveStaff,
  formatChoirScore,
  PAGE_HEIGHT_FALLBACK,
  MixedOptions,
  DEFAULT_SCALING,
  StaffLayout,
  Sys,
  Notation,
  DEFAULT_CHOIR_LAYOUT,
  loadScoreDoc,
  projectChoir,
  ROLES,
  withVisibleParts,
  MetaData,
  GlyphCodes,
  glyphCodeName,
  inkBounds,
  setMeasureBackend,
  clearMeasureCache,
  pathBounds,
  walkPageItem,
  INVISIBLE,
  PageItem,
  Group,
  GraphicLine,
  GraphicPath,
  TextFrame,
  SmuflText,
  Font,
  Rect,
  Point,
  Matrix33,
  colorToCss,
  pageGeometry,
  SMUFL_PATHS,
  SMUFL_TEXT_PATHS,
  TRIMMED_SMUFL_META,
  traceSvgPath,
};
export type { ChoirLayout, ScoreDoc, StaffPages, ItemVisitor, PageGeometry, PathTarget, SmuflGlyphOutline };

export { roleDivisiInfo };
