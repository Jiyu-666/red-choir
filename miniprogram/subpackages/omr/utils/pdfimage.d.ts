export interface PdfPageGeometry {
  pageIndex: number;
  pageNumber: number;
  pageWidth: number;
  pageHeight: number;
  rotate: number;
  view: number[];
}
interface PdfImageGeometry extends PdfPageGeometry {
  width: number;
  height: number;
  ctm: number[];
}
interface PdfImageDescriptor extends PdfImageGeometry {
  streamStart: number;
  streamEnd: number;
  bpc: number;
  filter: "/DCTDecode" | "/FlateDecode";
}
export function inspectPdfPageTree(bytes: Uint8Array): PdfPageGeometry[];
export function inspectPdfPages(bytes: Uint8Array, opts?: { allImages?: boolean }): { pages: PdfImageDescriptor[]; pageCount: number; skipped: { pageNumber?: number; reason: string }[] };
export function decodePagePixels(bytes: Uint8Array, page: PdfImageDescriptor): PdfImageGeometry & (
  { kind: "raw"; data: Uint8Array } | { kind: "jpeg"; bytes: Uint8Array }
);
