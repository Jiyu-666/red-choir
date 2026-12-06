/** 将 PDF 惰性按页解码接入本地五线谱识别与校对。 */
const { inspectPdfPages, decodePagePixels, extractPageImage } = require('./pdfimage.js');
const { FALLBACK_I18N, mergePageText } = require('../../../utils/i18n-fallback.js');

let cachedCorePromise = null;

function yieldTick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function loadOmrCore(opts) {
  if (opts && opts.core) return Promise.resolve(opts.core);
  if (!cachedCorePromise) {
    cachedCorePromise = Promise.resolve().then(() => require('../rasteromr.js')).catch((err) => {
      cachedCorePromise = null;
      throw err;
    });
  }
  return cachedCorePromise;
}

function resetOmrCoreCache() {
  cachedCorePromise = null;
}

/**
 * 识别整份扫描版五线谱 PDF（纯离线按页惰性解码，逐页释放像素）。
 */
async function recognizeScannedPdf(pdfBytes, opts) {
  const options = opts || {};
  const buf = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
  const info = inspectPdfPages(buf);
  const core = await loadOmrCore(options);

  const providers = info.pages.map((desc) => ({
    pageIndex: desc.pageIndex,
    pageNumber: desc.pageNumber,
    width: desc.width,
    height: desc.height,
    pageWidth: desc.pageWidth,
    pageHeight: desc.pageHeight,
    view: desc.view,
    rotate: desc.rotate,
    ctm: desc.ctm,
    async loadPixels() {
      const decoded = decodePagePixels(buf, desc);
      if (decoded.kind === 'jpeg') {
        if (typeof options.decodeJpeg !== 'function') {
          const err = new Error('需要图片解码器以处理 JPEG 扫描页');
          err.code = 'JPEG_DECODER_REQUIRED';
          throw err;
        }
        const rgba = await options.decodeJpeg(decoded.bytes, desc);
        return {
          width: rgba.width || desc.width,
          height: rgba.height || desc.height,
          data: rgba.data,
        };
      }
      return {
        width: decoded.width,
        height: decoded.height,
        data: decoded.data,
      };
    },
  }));

  const result = await core.recognizeScannedPages(providers, {
    title: options.title,
    noteIds: true,
    cancelled: options.cancelled,
    onPage: async (done, total) => {
      if (options.yieldBetweenPages !== false) await yieldTick();
      if (typeof options.onPage === 'function') await options.onPage(done, total);
    },
  });

  const session = core.createOmrReviewSession(result, { title: options.title });
  return {
    info,
    pages: info.pages,
    skipped: info.skipped,
    result,
    session,
  };
}

/**
 * 单张五线谱图片识别（用于从相册/单页传入进入五线谱模式）。
 */
async function recognizeSingleStaffPixels(pixels, opts) {
  const options = opts || {};
  const core = await loadOmrCore(options);
  const w = pixels.width;
  const h = pixels.height;
  const pageWidth = options.pageWidth || 595;
  const pageHeight = options.pageHeight || Math.round((pageWidth * h) / Math.max(1, w));
  const result = await core.recognizeScannedPages(
    [
      {
        pageIndex: 0,
        pageNumber: 1,
        width: w,
        height: h,
        pageWidth,
        pageHeight,
        loadPixels: () => ({ width: w, height: h, data: pixels.data }),
      },
    ],
    {
      title: options.title,
      noteIds: true,
      cancelled: options.cancelled,
      onPage: options.onPage,
    },
  );
  const session = core.createOmrReviewSession(result, { title: options.title });
  return {
    pages: [{ pageIndex: 0, pageNumber: 1, width: w, height: h, pageWidth, pageHeight }],
    skipped: [],
    result,
    session,
  };
}

async function reserializeScoreDoc(doc, opts) {
  const core = await loadOmrCore(opts);
  return core.scoreDocToMusicXml(doc);
}

module.exports = {
  loadOmrCore,
  resetOmrCoreCache,
  recognizeScannedPdf,
  recognizeSingleStaffPixels,
  reserializeScoreDoc,
  inspectPdfPages,
  extractPageImage,
  mergePageText,
  FALLBACK_I18N,
};
