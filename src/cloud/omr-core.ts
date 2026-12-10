import { createHash } from "node:crypto";
import { chordSignature, enumerateLanes, ROLES, type ChoirMapping, type Lane, type NoteChoice } from "../choir/mapping";
import type { RgbaImage } from "../omrkit/decode";
import { decodeImage } from "../omrkit/decode.node";
import { pageImageOps } from "../omrkit/pdf";
import type { ScoreDoc } from "../model/doc";
import { surfaceOf } from "../model/xmlsurface";
import { tempoConflictsOfDoc } from "../model/playdoc";
import { openNodePdf, pdfJpegDecoder } from "../omrkit/pdf.node";
import { createDefaultLookup, createOmrReviewSession, type OmrAmbiguity } from "../omr/wechat_bridge";
import { OutlineGlyphLookup } from "../outlineomr/glyphs";
import { isOutlinedStaffPdf, recognizeOutlinedDoc, type OutlinedPdfResult } from "../outlineomr/song";
import { pageImageOf, rasterizeImage } from "../rasteromr/rasterpage";
import { recognizeRasterPage, type ClefTally, type PageCarry, type RasterLiveOcr } from "../rasteromr/recognize";
import type { RasterGlyphLookup } from "../rasteromr/rasterglyphs";
import { finalizeRasterPages, type RasterOcrCaches } from "../rasteromr/song";
import { isStaffPdf, recognizeStaffDoc, type StaffPdfResult } from "../staffomr/song";
import { StaffGlyphLookup, type StaffGlyphDict } from "../staffomr/staffglyphs";
import { TextGlyphLookup, type TextGlyphDict } from "../staffomr/textglyphs";
import mappingSuggest from "../../miniprogram/utils/mapping-suggest.js";
import pdfImage, { type PdfPageGeometry } from "../../miniprogram/subpackages/omr/utils/pdfimage.js";
import { decodePageForMerge, encodePageForMerge } from "./page-codec";

export type VectorMode = "vector" | "outlined";
export type PdfMode = VectorMode | "scanned";
type NodePdf = Awaited<ReturnType<typeof openNodePdf>>;
type JpegDecoder = (bytes: Uint8Array) => Promise<RgbaImage>;
type ReviewResult = Parameters<typeof createOmrReviewSession>[0];
type LocatedAmbiguity = OmrAmbiguity & { measureIndex?: number; measureNumber?: string; noteIds?: string[]; markIds?: string[]; severity: "review" | "soft" };

export interface OmrCoreDependencies {
  openPdf?: typeof openNodePdf;
  /** null 关闭 sharp，走 pdf.js 像素或纯 Flate 回退。 */
  decodeJpeg?: JpegDecoder | null;
}

interface ScoreOptions {
  title?: string;
  /** 调用方的源谱修订号。缺省用生成的 MusicXML 的 SHA-256。 */
  revision?: string;
}

interface VectorOptions extends ScoreOptions {
  live?: RasterLiveOcr;
  deps?: OmrCoreDependencies;
}

interface ScanPageOptions extends RasterOcrCaches {
  carryHint?: PageCarry;
  look?: RasterGlyphLookup;
  live?: RasterLiveOcr;
  deps?: OmrCoreDependencies;
}

export interface IndexedPageBuffer {
  pageIndex: number;
  pageBuffer: Uint8Array;
}

const MAX_PDF_PAGES = 60;
const MAX_SCANNED_PAGES = 30;
const INLINE_VECTOR_PAGES = 15;

function omrError(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message), { code, cause });
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

function validatePdfHeader(bytes: Uint8Array): void {
  if (!Buffer.from(bytes.subarray(0, 1024)).includes("%PDF-")) {
    throw omrError("PDF_NOT_PDF", "缺少 %PDF 文件头");
  }
}

async function openPdf(bytes: Uint8Array, deps?: OmrCoreDependencies): Promise<NodePdf>;
async function openPdf(bytes: Uint8Array, deps: OmrCoreDependencies | undefined, allowFallback: true): Promise<NodePdf | null>;
async function openPdf(bytes: Uint8Array, deps?: OmrCoreDependencies, allowFallback = false): Promise<NodePdf | null> {
  validatePdfHeader(bytes);
  let opened: NodePdf;
  try {
    opened = await (deps?.openPdf ?? openNodePdf)(bytes, true);
  } catch (error) {
    if (error instanceof Error && error.name === "PasswordException") throw omrError("PDF_ENCRYPTED", "PDF 已加密", error);
    if (error instanceof Error && error.name === "InvalidPDFException") throw omrError("PDF_INVALID", "PDF 无法解析", error);
    if (allowFallback) return null;
    throw omrError("PDF_DECODER_UNAVAILABLE", "无法打开 pdf.js 解码器", error);
  }
  try {
    const { info } = await opened.doc.getMetadata();
    // 有些 PDF 用空密码打开，但仍有 Encrypt 字典。
    if ("EncryptFilterName" in info && info.EncryptFilterName) throw omrError("PDF_ENCRYPTED", "PDF 已加密");
    if (!Number.isInteger(opened.doc.numPages) || opened.doc.numPages < 1) throw omrError("PDF_INVALID", "PDF 缺少有效页树");
    return opened;
  } catch (error) {
    await opened.close().catch(() => undefined);
    if (errorCode(error)) throw error;
    throw omrError("PDF_INVALID", "PDF 元信息无法解析", error);
  }
}

function validatePageCount(pageCount: number): void {
  if (!Number.isInteger(pageCount) || pageCount < 1) throw omrError("PDF_INVALID", "PDF 缺少有效页树");
  if (pageCount > MAX_SCANNED_PAGES) {
    throw omrError("PDF_TOO_MANY_PAGES", `扫描 PDF 有 ${pageCount} 页，超过 ${MAX_SCANNED_PAGES} 页上限`);
  }
}

function validateTotalPages(pageCount: number): void {
  if (pageCount > MAX_PDF_PAGES) {
    throw omrError("PDF_TOO_MANY_PAGES", "PDF 页数超过 " + MAX_PDF_PAGES + " 页上限");
  }
}

export async function scannedPdfPageCount(pdfBytes: Uint8Array, deps?: OmrCoreDependencies): Promise<number> {
  const opened = await openPdf(pdfBytes, deps, true);
  try {
    const pageCount = opened?.doc.numPages ?? pdfImage.inspectPdfPageTree(pdfBytes).length;
    validatePageCount(pageCount);
    return pageCount;
  } finally {
    await opened?.close();
  }
}

function validatePageIndex(pageIndex: number, pageCount: number): void {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
    throw omrError("PDF_PAGE_OUT_OF_RANGE", `页索引 ${pageIndex} 超出 0..${pageCount - 1}`);
  }
}

async function vectorModeOf({ doc, OPS }: NodePdf): Promise<VectorMode | null> {
  if (await isStaffPdf(doc, OPS, "all")) return "vector";
  if (await isOutlinedStaffPdf(doc, OPS, "all")) return "outlined";
  return null;
}

function draftMappingOf(doc: ScoreDoc, revision: string) {
  const { suggestions, pianoPartIds } = mappingSuggest.suggestBindings(doc);
  const lanes = enumerateLanes(doc).filter((lane) => !pianoPartIds.includes(lane.partId));
  const sameLane = (a: Lane, b: Lane) => a.partId === b.partId && a.staff === b.staff && a.voice === b.voice;
  const unison = lanes.length > 0 && lanes.length < ROLES.length;
  const bindings: ChoirMapping["bindings"] = [];
  for (const { role, lane: suggested } of suggestions) {
    const unused = lanes.find((lane) => lane.voice === 1 && !bindings.some((binding) => sameLane(binding, lane)))
      || lanes.find((lane) => !bindings.some((binding) => sameLane(binding, lane)));
    const preferred = suggested && !pianoPartIds.includes(suggested.partId) ? suggested : null;
    const lane = preferred ?? unused ?? (unison ? lanes[lanes.length - 1] : undefined);
    if (!lane) continue;
    const { partId, staff, voice } = lane;
    const part = doc.songs[0].parts.find((p) => p.id === partId)!;
    const notes: NoteChoice[] = [];
    part.measures.forEach((measure, mi) => measure.elements.forEach((entry, ei) => {
      if (entry.kind !== "chord" || entry.rest || entry.staff !== staff || entry.voice !== voice || entry.notes.length < 2) return;
      // 以 MusicXML 主音作草稿占位，其余音保留在源谱，校对项仍待解决。
      notes.push({ measure: mi, entry: ei, signature: chordSignature(entry), noteIndex: 0 });
    }));
    bindings.push({ role, name: role, partId, staff, voice, confirmed: false, ...(unison ? { allowUnison: true } : {}), ...(notes.length ? { notes } : {}) });
  }
  return { version: 1, revision, bindings, pianoPartIds } satisfies ChoirMapping & { pianoPartIds: string[] };
}

function reviewOutput<Mode extends PdfMode>(result: ReviewResult, mode: Mode, pageCount: number, opts: ScoreOptions) {
  if (!result.xml || !result.score) throw omrError("PDF_NO_STAFF", "PDF 中没有识别出五线谱");
  const state = createOmrReviewSession(result).getState();
  const revision = opts.revision ?? createHash("sha256").update(state.xml).digest("hex");
  const draftMapping = draftMappingOf(state.doc, revision);
  const { pianoPartIds } = draftMapping;
  const pianoPartSet = new Set(pianoPartIds);
  const sourcePage = (page: number): number => (result.pages[page]?.pn ?? page + 1) - 1;
  const song = state.doc.songs[0]!;
  let pianoIgnoredCount = 0;
  const ambiguities = state.ambiguities.flatMap<LocatedAmbiguity>((item) => {
    if ((item.kind === "bar-duration" || item.kind === "mark-conflict") && item.partId && pianoPartSet.has(item.partId)) {
      pianoIgnoredCount++;
      return [];
    }
    const severity = (item.kind === "chord-polyphony" || item.kind === "tempo-conflict") ? "review" as const : "soft" as const;
    if (item.kind === "tempo-conflict") {
      return tempoConflictsOfDoc(song).map(([first], index) => ({
        ...item, id: index ? item.id + ":" + index : item.id,
        measure: first!.measure, measureIndex: first!.measure, beat: first!.beat, partId: first!.partId,
        severity,
        message: `第 ${first!.measure + 1} 小节第 ${first!.beat + 1} 拍存在冲突速度标记`,
      }));
    }
    const measure = item.measure === undefined ? undefined
      : song.parts.find((part) => part.id === item.partId)?.measures[item.measure];
    const mark = item.markIndex === undefined ? undefined : song.marks[item.markIndex];
    const markIds = mark ? ["start", "stop"].map((slot) => surfaceOf(mark, slot)?.getAttribute("id"))
      .filter((id): id is string => !!id) : [];
    const noteIds = measure?.elements.flatMap((element, index) =>
      element.kind === "chord" && (item.entry === undefined || index === item.entry)
        ? element.notes.map((note) => surfaceOf(note)?.getAttribute("id")).filter((id): id is string => !!id) : []) ?? [];
    const measureLabel = measure?.number || (item.measure !== undefined ? String(item.measure + 1) : "");
    const message = item.kind === "bar-duration"
      ? (measureLabel ? `第 ${measureLabel} 小节拍值略有出入，不影响先试听跟唱` : "小节拍值略有出入，不影响先试听跟唱")
      : item.message;
    return [{
      ...item, page: item.page === undefined ? undefined : sourcePage(item.page),
      measureIndex: item.measure, measureNumber: measure?.number,
      severity, message,
      ...(noteIds.length ? { noteIds } : {}), ...(markIds.length ? { markIds } : {}),
    }];
  });
  const boxesByPage = new Map<number, { right: number; bottom: number }>();
  for (const { page, box } of [...result.noteBoxes.values(), ...result.markBoxes.values()]) {
    const extent = boxesByPage.get(page) ?? { right: 1, bottom: 1 };
    if (Number.isFinite(box.right)) extent.right = Math.max(extent.right, box.right);
    if (Number.isFinite(box.bottom)) extent.bottom = Math.max(extent.bottom, box.bottom);
    boxesByPage.set(page, extent);
  }
  const pageMetas = result.pages.map(({ pn, result: { page } }, index) => {
    const pageIndex = sourcePage(index);
    const dimension = (size: number, edge: "right" | "bottom") => Number.isFinite(size) && size > 0
      ? size : boxesByPage.get(index)?.[edge] ?? 1;
    return { pageIndex, pageNumber: pn ?? pageIndex + 1,
      ...(mode === "scanned" && { width: page.width, height: page.height }),
      pageWidth: dimension(page.sizePt?.w ?? page.width, "right"),
      pageHeight: dimension(page.sizePt?.h ?? page.height, "bottom") };
  });
  for (const [id, box] of result.noteBoxes) state.noteBoxes[id] = { ...box, page: sourcePage(box.page) };
  for (const [id, box] of result.markBoxes) state.markBoxes[id] = { ...box, page: sourcePage(box.page) };
  const engine = mode === "vector" ? "staffomr" : mode === "outlined" ? "outlineomr" : "rasteromr";
  return {
    xml: state.xml, mode, pageCount, stats: result.stats, draftMapping,
    parts: state.parts.map((part) => {
      const isPiano = pianoPartIds.includes(part.partId);
      return { ...part, isPiano, hint: isPiano ? "piano" : "vocal" };
    }),
    ambiguities, noteBoxes: state.noteBoxes, markBoxes: state.markBoxes, pageMetas,
    reviewMeta: {
      status: "draft" as const, engine, items: ambiguities, pianoPartIds, pianoIgnoredCount,
      lowConfidenceCount: ambiguities.filter((item) => !item.resolved).length,
    },
  };
}

async function recognizeVectorDoc({ doc, OPS }: NodePdf, mode: VectorMode, opts: VectorOptions) {
  const { default: glyphs } = await import("../staffomr/glyphmap.json");
  const dict = glyphs as unknown as StaffGlyphDict;
  const { title, live } = opts;
  let result: StaffPdfResult;
  let stats: OutlinedPdfResult["stats"] | undefined;
  if (mode === "outlined") {
    const outlined = await recognizeOutlinedDoc(doc, OPS, new OutlineGlyphLookup(dict), { title, live, noteIds: true });
    result = outlined;
    stats = outlined.stats;
  } else {
    const { default: text } = await import("../staffomr/lyricglyphs.json");
    result = await recognizeStaffDoc(doc, OPS, new StaffGlyphLookup(dict), new TextGlyphLookup(text as TextGlyphDict), { title, noteIds: true });
  }
  const detail = result.detail;
  if (!detail || !detail.pages.length || !result.musicxml) throw omrError("PDF_NO_STAFF", "PDF 中没有识别出五线谱");
  const bars = detail.pages.flatMap((page) => page.bars);
  return reviewOutput({
    xml: result.musicxml,
    score: detail.score,
    pages: detail.pages.map(({ pn, page, bars }) => ({ source: 0, pn, result: { page, bars } })),
    noteBoxes: detail.noteBoxes,
    markBoxes: detail.markBoxes,
    assignment: detail.assignment,
    rebuild: detail.rebuild,
    stats: {
      notes: result.notes, parts: result.parts, pages: detail.pages.length, systems: detail.score.systems.length,
      staves: detail.pages.reduce((n, { page }) => n + page.staves.length, 0),
      unknown: detail.pages.reduce((n, page) => n + page.unknown, 0),
      bars: bars.length, full: bars.filter((bar) => bar.full || bar.split).length, kind: mode, halftone: null,
      harmonies: stats?.harmonies ?? 0, lyricLines: stats?.lyricRows ?? 0, lyricStats: { rows: 0, hit: 0, parity: 0 },
      jianpuFix: stats?.jianpuFix ?? { pairs: 0, pitch: 0, duration: 0, removed: 0, inserted: 0 },
    },
  }, mode, doc.numPages, opts);
}

export async function inspectAndRoutePdf(pdfBytes: Uint8Array, opts: VectorOptions & { runVectorImmediately?: boolean } = {}) {
  const opened = await openPdf(pdfBytes, opts.deps, true);
  if (!opened) {
    const pages = pdfImage.inspectPdfPageTree(pdfBytes);
    validatePageCount(pages.length);
    // 只有轻量解析器确认了位图才走扫描回退。
    pdfImage.inspectPdfPages(pdfBytes);
    return { mode: "scanned" as const, pageCount: pages.length, pages };
  }
  try {
    const pageCount = opened.doc.numPages;
    validateTotalPages(pageCount);
    const mode = await vectorModeOf(opened);
    if (mode) {
      if (opts.runVectorImmediately && pageCount <= INLINE_VECTOR_PAGES) {
        return { mode, pageCount, result: await recognizeVectorDoc(opened, mode, opts) };
      }
      return { mode, pageCount };
    }
    validatePageCount(pageCount);
    const pages: PdfPageGeometry[] = [];
    for (let i = 0; i < pageCount; i++) {
      const page = await opened.doc.getPage(i + 1);
      const viewport = page.getViewport({ scale: 1 });
      pages.push({ pageIndex: i, pageNumber: i + 1, pageWidth: viewport.width, pageHeight: viewport.height, view: page.view, rotate: page.rotate });
      page.cleanup();
    }
    return { mode: "scanned" as const, pageCount, pages };
  } finally {
    await opened.close();
  }
}

export async function recognizeVectorPdf(pdfBytes: Uint8Array, opts: VectorOptions & { mode?: VectorMode } = {}) {
  const opened = await openPdf(pdfBytes, opts.deps);
  try {
    validateTotalPages(opened.doc.numPages);
    const mode = opts.mode ?? await vectorModeOf(opened);
    if (!mode) throw omrError("PDF_NOT_VECTOR", "PDF 未检测到矢量五线谱");
    return await recognizeVectorDoc(opened, mode, opts);
  } finally {
    await opened.close();
  }
}

async function fallbackRaster(bytes: Uint8Array, pageIndex: number, decode: JpegDecoder | null) {
  const pages = pdfImage.inspectPdfPageTree(bytes);
  validatePageCount(pages.length);
  validatePageIndex(pageIndex, pages.length);
  const info = pdfImage.inspectPdfPages(bytes, { allImages: true });
  const skipped = info.skipped.find((page) => page.pageNumber === pageIndex + 1);
  if (skipped) throw omrError("PDF_NO_IMAGE", skipped.reason);
  const images = info.pages.filter((page) => page.pageNumber === pageIndex + 1);
  if (!images.length) return null;

  // 轻量读取器提供同一组位图绘制指令，沿用 rasterpage 的摆正与拼图。
  const OPS = { save: 10, restore: 11, transform: 12, paintImageXObject: 85 };
  const geometry = pages[pageIndex];
  const pixels = await Promise.all(images.map(async (descriptor) => {
    const page = pdfImage.decodePagePixels(bytes, descriptor);
    if (page.kind === "raw") {
      return { ...page, kind: undefined };
    }
    const decoded = await decode?.(page.bytes).catch(() => null);
    if (!decoded) throw omrError("PDF_DECODER_UNAVAILABLE", "JPEG 页需要 pdf.js 或 sharp 解码");
    return { ...decoded, kind: 3 };
  }));
  const page = {
    view: geometry.view,
    getViewport: () => ({ width: geometry.pageWidth, height: geometry.pageHeight }),
    async getOperatorList() {
      return {
        fnArray: images.flatMap(() => [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore]),
        argsArray: images.flatMap((image, i) => [[], image.ctm, [String(i)], []]),
      };
    },
    objs: { get: (id: string, cb: (obj: (typeof pixels)[number]) => void) => cb(pixels[Number(id)]) },
  };
  const image = await pageImageOf(page, OPS);
  return image ? rasterizeImage(image) : null;
}

function clefTallyKey(tally: ClefTally | undefined): string {
  // 系统签名不分先后，g8 的数组下标仍对应各谱表在系统内的位置。
  const entries = tally ?? {};
  return JSON.stringify(Object.keys(entries).sort().map((key) => {
    const entry = entries[key]!;
    const seen = entry.seen || 0;
    return [key, Array.from(entry.g8 || [], (count) => {
      const c = count || 0;
      if (c >= 2 && c * 2 > seen) return "P";
      if (c === 0) return "0";
      return `${seen}:${c}`;
    })];
  }));
}

let cachedDefaultLookup: RasterGlyphLookup | null = null;
function defaultLookup(): RasterGlyphLookup {
  return (cachedDefaultLookup ??= createDefaultLookup());
}

export async function recognizeScannedPage(pdfBytes: Uint8Array, pageIndex: number, opts: ScanPageOptions = {}) {
  const opened = await openPdf(pdfBytes, opts.deps, true);
  const { carryHint, deps, look = defaultLookup(), ...pageOpts } = opts;
  const wantHeader = carryHint?.wantHeader ?? (pageIndex === 0);
  const rasterOptions = { ...pageOpts, ...carryHint, wantHeader, pageSeq: pageIndex };
  const recognize = async () => {
    const decode = deps?.decodeJpeg === undefined ? decodeImage : deps.decodeJpeg;
    if (!opened) {
      const raster = await fallbackRaster(pdfBytes, pageIndex, decode);
      return recognizeRasterPage(null, {}, look, pageIndex + 1, {
        ...rasterOptions, raster, source: { raster: async () => raster, composeHeader: async () => null },
      });
    }
    validatePageCount(opened.doc.numPages);
    validatePageIndex(pageIndex, opened.doc.numPages);
    const page = await opened.doc.getPage(pageIndex + 1);
    try {
      const image = await pageImageOf(page, opened.OPS, decode ? pdfJpegDecoder(pdfBytes, decode) : undefined);
      const raster = image ? rasterizeImage(image) : null;
      if (!raster && (image || (await pageImageOps(page, opened.OPS)).length)) {
        throw omrError("PDF_NO_IMAGE", `第 ${pageIndex + 1} 页内嵌图片无法解码`);
      }
      return await recognizeRasterPage(page, opened.OPS, look, pageIndex + 1, { ...rasterOptions, raster });
    } finally {
      page.cleanup();
    }
  };
  const result = await recognize().finally(() => opened?.close());
  const { carryTime, carryKey, wedgeRows, hasStaff } = result;
  const openWedges = wedgeRows?.open;
  const beforeWedges = carryHint?.openWedges ?? [];
  const afterWedges = openWedges ?? [];
  const carriesChanged = carryTime?.beats !== carryHint?.carryTime?.beats || carryTime?.beatType !== carryHint?.carryTime?.beatType ||
    carryKey?.code !== carryHint?.carryKey?.code || carryKey?.n !== carryHint?.carryKey?.n ||
    clefTallyKey(carryKey?.clefs) !== clefTallyKey(carryHint?.carryKey?.clefs);
  // 空行（包括尾部空行）不携带跨页松叶。
  let wedgesChanged = false;
  for (let i = 0; i < Math.max(beforeWedges.length, afterWedges.length); i++) {
    const before = beforeWedges[i], after = afterWedges[i];
    if (before?.type !== after?.type || before?.sure !== after?.sure) {
      wedgesChanged = true;
      break;
    }
  }
  const stats = {
    hasStaff, notes: result.notes.length, unknown: result.unknown, bars: result.bars.length,
    staves: result.page.staves.length, kind: result.raster?.kind ?? null,
  };
  return {
    pageIndex, pageBuffer: encodePageForMerge(result), stats,
    carryOut: { carryTime, carryKey, openWedges },
    carryChanged: carriesChanged || wedgesChanged,
    wantHeaderNext: wantHeader && !hasStaff,
  };
}

export function mergeScannedPages(
  pageBuffers: readonly IndexedPageBuffer[],
  opts: ScoreOptions & { pageCount: number },
) {
  validatePageCount(opts.pageCount);
  const indexed = new Map<number, Uint8Array>();
  for (const { pageIndex, pageBuffer } of pageBuffers) {
    validatePageIndex(pageIndex, opts.pageCount);
    if (indexed.has(pageIndex)) throw omrError("PDF_DUPLICATE_PAGE", `重复的页索引 ${pageIndex}`);
    indexed.set(pageIndex, pageBuffer);
  }
  for (let i = 0; i < opts.pageCount; i++) {
    if (!indexed.has(i)) throw omrError("PDF_MISSING_PAGE", `缺少页索引 ${i}`);
  }
  const pages = Array.from({ length: opts.pageCount }, (_, i) => {
    try {
      const result = decodePageForMerge(indexed.get(i)!);
      if (result.page.index !== i + 1) throw new Error(`并页数据来自第 ${result.page.index} 页`);
      return { source: 0, pn: i + 1, result };
    } catch (error) {
      throw omrError("PDF_INVALID_PAGE_BUFFER", `页索引 ${i} 的并页数据无效`, error);
    }
  });
  const result = finalizeRasterPages(pages, { title: opts.title, noteIds: true });
  return reviewOutput(result, "scanned", opts.pageCount, opts);
}
