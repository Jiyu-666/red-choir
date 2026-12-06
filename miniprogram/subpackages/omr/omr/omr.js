const app = getApp();
const { recognize, buildMusicXml } = require('../utils/omr.js');
const { songFromMusicXml } = require('../../../utils/songmodel.js');
const { getSong, putSong, removeSong } = require('../../../utils/songstore.js');
const omrstore = require('../../../utils/omrstore.js');
const omrStaff = require('../utils/omr-staff.js');
const { computeCropRegion, renderCropSnippet } = require('../utils/omr-microedit.js');

const MAX_WIDTH = 1200; // 控制真机 getImageData 内存
const STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const NOTE_TYPES = ['whole', 'half', 'quarter', 'eighth', '16th', '32nd'];

/** 简谱识别结果的展示单元：保留原始置信度与原始坐标，供对照原图校对。 */
function viewCells(cells) {
  return cells.map((c, i) => ({
    index: i,
    digit: c.digit,
    confidence: Math.round(c.confidence * 100),
    lowConfidence: c.lowConfidence,
    dotsAbove: c.dotsAbove,
    dotsBelow: c.dotsBelow,
    beams: c.beams,
    x: c.x, y: c.y, w: c.w, h: c.h,
  }));
}

Page({
  data: {
    branding: null,
    i18n: null,
    mode: 'jianpu', // 'jianpu' | 'staff'
    imagePath: '',
    stage: '',
    busy: false,
    error: '',
    cells: [],
    warning: '',
    lowCount: 0,
    title: '识谱导入曲',
    role: 'S',
    roles: ['S', 'A', 'T', 'B'],
    canConfirm: false,

    // 五线谱模式状态
    staffReady: false,
    staffProgress: { done: 0, total: 0 },
    staffPages: [],
    activePageIndex: 0,
    sourcePageImage: '',
    pageNoteBoxes: [],
    pageMarkBoxes: [],
    selectedOmrId: '',
    advancedOpen: false,
    quickFixItem: null,
    activeTab: 'notes', // 'systems' | 'notes' | 'meta' | 'lyrics' | 'ambiguities'
    staffParts: [],
    staffSystems: [],
    activePartId: 'P1',
    activeMeasureIndex: 0,
    measureCount: 0,
    measureDetail: null,
    tempos: [],
    ambiguities: [],
    unresolvedCount: 0,
    hasAmbiguity: false,
    tempoMeasureInput: '5',
    tempoBeatInput: '0',
    tempoBpmInput: '69',
    partNameInput: '',
    lyricDrafts: {},
  },

  onLoad(options) {
    this._staffJobSeq = 0;
    this._staffJobId = 0;
    this._staffRunning = false;
    const opts = options || {};
    const branding = app.globalData.branding || {};
    const i18n = omrStaff.mergePageText(branding, 'omrPage');
    this.setData({ branding, i18n });

    if (opts.title) {
      try {
        const title = decodeURIComponent(opts.title);
        if (title) this.setData({ title });
      } catch (err) { /* 非法编码沿用默认曲名 */ }
    }

    if (opts.mode === 'staff' || opts.pdfKey) {
      this.setData({ mode: 'staff' });
      if (opts.pdfKey) {
        let k = opts.pdfKey;
        try { k = decodeURIComponent(opts.pdfKey); } catch (err) { /* ignore */ }
        this.pendingPdfKey = k;
      }
      return;
    }

    if (opts.imagePath) {
      let p = opts.imagePath;
      try { p = decodeURIComponent(opts.imagePath); } catch (err) { /* 原样使用 */ }
      this.pendingImage = p;
    }
  },

  onReady() {
    if (this.pendingPdfKey) {
      const pdfKey = this.pendingPdfKey;
      this.pendingPdfKey = null;
      this.recognizeStaffPdf(pdfKey);
      return;
    }
    if (this.pendingImage) {
      const path = this.pendingImage;
      this.pendingImage = null;
      this.setData({ imagePath: path, busy: true, error: '', warning: '', cells: [], canConfirm: false });
      this.decodeAndRecognize(path);
    }
  },

  setUpdaterBusy(active) {
    const currentApp = (typeof getApp === 'function' && getApp()) || app;
    const updater = currentApp && (currentApp.updater || currentApp.globalData?.updater);
    if (active) {
      updater?.setBusyTask?.('proofing');
    } else {
      updater?.clearBusyTask?.('proofing');
    }
  },

  onUnload() {
    this.staffCancelled = true;
    this._staffJobId = 0;
    this.staffPdfBytes = null;
    if (this.staffTempSessionId) {
      omrstore.cleanupPageTempImages(this.staffTempSessionId);
    }
    this.setUpdaterBusy(false);
  },

  fail(stage, err) {
    const text = (this.data.branding && this.data.branding.omrPage) || {};
    this.setData({
      busy: false,
      stage,
      error: (text.failedAt || '') + stage + (err ? '：' + (err.message || String(err)) : ''),
    });
    this.setUpdaterBusy(false);
  },

  handleSwitchMode() {
    if (this.data.busy) return;
    const next = this.data.mode === 'staff' ? 'jianpu' : 'staff';
    this.setData({ mode: next, error: '', warning: '' });
  },

  handleChoose() {
    const text = (this.data.branding && this.data.branding.omrPage) || {};
    if (typeof wx.chooseMedia !== 'function') {
      this.setData({ error: text.imageUnsupported || '' });
      return;
    }
    this.setUpdaterBusy(true);
    this.setData({ busy: true, stage: text.choosing || '' });
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file) { this.fail(text.choosing || '', new Error('未返回文件')); return; }
        this.setData({ imagePath: file.tempFilePath, error: '', warning: '', cells: [], canConfirm: false });
        if (this.data.mode === 'staff') {
          this.decodeAndRecognizeStaffImage(file.tempFilePath);
        } else {
          this.decodeAndRecognize(file.tempFilePath);
        }
      },
      fail: (err) => {
        if (typeof err?.errMsg === 'string' && /cancel/i.test(err.errMsg)) {
          this.setData({ busy: false, stage: '' });
          this.setUpdaterBusy(false);
          return;
        }
        this.fail(text.choosing || '', err);
      },
    });
  },

  decodeImageToRgba(path, maxWidth) {
    return new Promise((resolve, reject) => {
      if (!wx.createSelectorQuery) {
        reject(new Error('缺少 createSelectorQuery'));
        return;
      }
      wx.createSelectorQuery().in(this).select('#omr-canvas').fields({ node: true, size: true }).exec((res) => {
        const item = res && res[0];
        if (!item || !item.node || typeof item.node.getContext !== 'function') {
          reject(new Error('canvas 2d 节点不可用'));
          return;
        }
        const canvas = item.node;
        const ctx = canvas.getContext('2d');
        if (!ctx || typeof canvas.createImage !== 'function' || typeof ctx.getImageData !== 'function') {
          reject(new Error('缺少 createImage/getImageData'));
          return;
        }
        const img = canvas.createImage();
        img.onload = () => {
          try {
            const limit = maxWidth || img.width || MAX_WIDTH;
            const w = Math.min(limit, img.width || limit);
            const h = Math.max(1, Math.round((img.height || 1) * w / (img.width || 1)));
            canvas.width = w;
            canvas.height = h;
            ctx.drawImage(img, 0, 0, w, h);
            const rgba = ctx.getImageData(0, 0, w, h).data;
            resolve({ width: w, height: h, data: new Uint8ClampedArray(rgba) });
          } catch (err) {
            reject(err);
          }
        };
        img.onerror = (err) => reject(err || new Error('图片加载失败'));
        img.src = path;
      });
    });
  },

  /** canvas 2d 解码 → RGBA → 端上简谱识别。任何阶段失败都保留原图并写明环节。 */
  decodeAndRecognize(path) {
    const text = (this.data.branding && this.data.branding.omrPage) || {};
    this.setUpdaterBusy(true);
    if (!wx.createSelectorQuery) { this.fail(text.decoding || '', new Error('缺少 createSelectorQuery')); return; }
    this.setData({ stage: text.decoding || '' });
    wx.createSelectorQuery().in(this).select('#omr-canvas').fields({ node: true, size: true }).exec((res) => {
      const item = res && res[0];
      if (!item || !item.node || typeof item.node.getContext !== 'function') {
        this.fail(text.decoding || '', new Error('canvas 2d 节点不可用'));
        return;
      }
      const canvas = item.node;
      const ctx = canvas.getContext('2d');
      if (!ctx || typeof canvas.createImage !== 'function' || typeof ctx.getImageData !== 'function') {
        this.fail(text.decoding || '', new Error('缺少 createImage/getImageData'));
        return;
      }
      const img = canvas.createImage();
      img.onload = () => {
        try {
          const w = Math.min(MAX_WIDTH, img.width || MAX_WIDTH);
          const h = Math.max(1, Math.round((img.height || 1) * w / (img.width || 1)));
          canvas.width = w; canvas.height = h;
          ctx.drawImage(img, 0, 0, w, h);
          const rgba = ctx.getImageData(0, 0, w, h).data;
          this.setData({ stage: text.recognizing || '' });
          const out = recognize(new Uint8ClampedArray(rgba), w, h, { maxWidth: 0 });
          const cells = viewCells(out.cells);
          this.setData({
            busy: false,
            stage: '',
            cells,
            warning: out.warning,
            lowCount: cells.filter((c) => c.lowConfidence).length,
            canConfirm: cells.length > 0,
            error: '',
          });
          this.setUpdaterBusy(false);
        } catch (err) {
          this.fail(text.recognizing || '', err);
        }
      };
      img.onerror = (err) => this.fail(text.decoding || '', err || new Error('图片加载失败'));
      img.src = path;
    });
  },

  async decodeAndRecognizeStaffImage(path) {
    const text = this.data.i18n || {};
    const jobId = (this._staffJobSeq = (this._staffJobSeq || 0) + 1);
    this._staffJobId = jobId;
    this._staffRunning = true;
    this.staffCancelled = false;
    this.setUpdaterBusy(true);
    this.setData({ busy: true, error: '', stage: text.decoding || '解码中…', staffReady: false });
    try {
      const rgba = await this.decodeImageToRgba(path, 2200);
      if (this.staffCancelled || jobId !== this._staffJobId) {
        if (jobId === this._staffJobSeq) {
          this.setData({ busy: false, staffReady: false, stage: text.cancelledText || '已取消本次识别', error: '' });
        }
        return;
      }
      this.setData({ stage: text.recognizing || '正在识别…' });
      const res = await omrStaff.recognizeSingleStaffPixels(rgba, {
        title: this.data.title,
        cancelled: () => Boolean(this.staffCancelled || jobId !== this._staffJobId),
        onPage: (done, total) => {
          if (this.staffCancelled || jobId !== this._staffJobId) return;
          this.setData({ staffProgress: { done, total } });
        },
      });
      if (this.staffCancelled || jobId !== this._staffJobId) {
        if (jobId === this._staffJobSeq) {
          this.setData({ busy: false, staffReady: false, stage: text.cancelledText || '已取消本次识别', error: '' });
        }
        return;
      }
      this.staffSession = res.session;
      this.staffResult = res.result;
      this.staffPdfBytes = null;
      this.setData({ busy: false, stage: '', staffReady: true, sourcePageImage: path });
      this.syncStaffView();
    } catch (err) {
      if (jobId !== this._staffJobSeq) return;
      if (this.staffCancelled || jobId !== this._staffJobId || (err && err.message === '已取消')) {
        this.setData({ busy: false, staffReady: false, stage: text.cancelledText || '已取消本次识别', error: '' });
        return;
      }
      this.fail(text.recognizing || '五线谱识别', err);
    } finally {
      if (jobId === this._staffJobSeq) {
        this._staffRunning = false;
        this.setUpdaterBusy(false);
      }
    }
  },

  /** 扫描版多页 PDF 按页离线识别。 */
  async recognizeStaffPdf(pdfKey, opts) {
    const i18n = this.data.i18n || {};
    const pending = omrstore.getPendingPdf(pdfKey);
    if (!pending || !pending.filePath) {
      this.fail('读取待识别 PDF', new Error('找不到 PDF 句柄：' + pdfKey));
      return null;
    }
    const jobId = (this._staffJobSeq = (this._staffJobSeq || 0) + 1);
    this._staffJobId = jobId;
    this._staffRunning = true;
    this.activePdfKey = pdfKey;
    this.staffCancelled = false;
    this.staffTempSessionId = 'staff-' + Date.now();
    this.setUpdaterBusy(true);
    this.setData({
      mode: 'staff',
      busy: true,
      error: '',
      staffReady: false,
      staffProgress: { done: 0, total: pending.pageCount || 0 },
      stage: i18n.progressPrefix + '0' + i18n.progressMiddle + (pending.pageCount || '?') + i18n.progressSuffix,
    });

    let rawBuf;
    try {
      rawBuf = wx.getFileSystemManager().readFileSync(pending.filePath);
    } catch (err) {
      if (jobId === this._staffJobSeq) this._staffRunning = false;
      this.fail('读取 PDF 文件', err);
      return null;
    }

    const pdfBytes = new Uint8Array(rawBuf);
    this.staffPdfBytes = pdfBytes;

    try {
      const res = await omrStaff.recognizeScannedPdf(pdfBytes, {
        title: this.data.title || pending.title || 'PDF 合唱总谱',
        cancelled: () => Boolean(this.staffCancelled || jobId !== this._staffJobId),
        core: opts && opts.core,
        yieldBetweenPages: opts && opts.yieldBetweenPages,
        decodeJpeg: (opts && opts.decodeJpeg) || (async (jpegBytes, desc) => {
          const p = omrstore.savePageTempImage(this.staffTempSessionId, desc.pageNumber, 'jpg', jpegBytes);
          return this.decodeImageToRgba(p, 0);
        }),
        onPage: (done, total) => {
          if (this.staffCancelled || jobId !== this._staffJobId) return;
          this.setData({
            staffProgress: { done, total },
            stage: (i18n.progressPrefix || '') + done + (i18n.progressMiddle || ' / ') + total + (i18n.progressSuffix || ''),
          });
        },
      });
      if (this.staffCancelled || jobId !== this._staffJobId) {
        if (jobId === this._staffJobSeq) {
          this.setData({
            busy: false,
            staffReady: false,
            stage: i18n.cancelledText || '已取消本次识别',
            error: '',
          });
        }
        return null;
      }
      this.staffSession = res.session;
      this.staffResult = res.result;
      this.setData({
        busy: false,
        stage: '',
        staffReady: true,
        error: '',
      });
      this.syncStaffView();
      this.loadSourcePagePreview(0);
      return res;
    } catch (err) {
      if (jobId !== this._staffJobSeq) return null;
      if (this.staffCancelled || jobId !== this._staffJobId || (err && err.message === '已取消')) {
        this.setData({
          busy: false,
          staffReady: false,
          stage: i18n.cancelledText || '已取消本次识别',
          error: '',
        });
        return null;
      }
      this.fail('扫描版五线谱识别', err);
      return null;
    } finally {
      if (jobId === this._staffJobSeq) {
        this._staffRunning = false;
        this.setUpdaterBusy(false);
      }
    }
  },

  handleCancelStaff() {
    const i18n = this.data.i18n || {};
    this.staffCancelled = true;
    this._staffJobId = 0;
    const patch = {
      stage: i18n.cancelledText || '已取消本次识别',
    };
    if (!this._staffRunning) {
      patch.busy = false;
      this.setUpdaterBusy(false);
    }
    this.setData(patch);
  },

  syncStaffView() {
    if (!this.staffSession) return;
    const state = this.staffSession.getState();
    const parts = state.parts || [];
    const activePartId = parts.some((p) => p.partId === this.data.activePartId)
      ? this.data.activePartId
      : (parts[0] ? parts[0].partId : 'P1');
    const activePartObj = parts.find((p) => p.partId === activePartId);
    const measureCount = activePartObj ? activePartObj.measureCount : 0;
    const activeMeasureIndex = Math.max(0, Math.min(Math.max(0, measureCount - 1), this.data.activeMeasureIndex || 0));
    const detail = this.staffSession.getMeasureDetail(activePartId, activeMeasureIndex);
    const unresolvedCount = state.ambiguities.filter((a) => !a.resolved).length;
    const activePage = Math.max(0, Math.min(Math.max(0, state.pages.length - 1), this.data.activePageIndex || 0));

    const quickFixItem = this.buildQuickFixItem(state, activePage, this.data.selectedOmrId);
    this.setData({
      staffPages: state.pages,
      activePageIndex: activePage,
      staffParts: parts,
      staffSystems: state.systems,
      activePartId,
      activeMeasureIndex,
      measureCount,
      measureDetail: detail,
      tempos: (state.tempos || []).map((t) => ({ ...t, key: t.measure + ':' + t.beat })),
      ambiguities: state.ambiguities,
      unresolvedCount,
      hasAmbiguity: state.hasAmbiguity,
      canConfirm: !state.hasAmbiguity,
      partNameInput: activePartObj ? activePartObj.name : '',
      quickFixItem,
    });
    this.refreshPageBoxes(activePage, state);
    if (quickFixItem && quickFixItem.cropRegion) {
      this.drawCropCanvas(quickFixItem.cropRegion);
    }
  },

  findEntryByOmrId(state, omrId) {
    if (!omrId || !this.staffSession || typeof this.staffSession.getMeasureDetail !== 'function') return null;
    for (const p of (state.parts || [])) {
      for (let mi = 0; mi < (p.measureCount || 0); mi++) {
        const md = this.staffSession.getMeasureDetail(p.partId, mi);
        if (!md || !Array.isArray(md.entries)) continue;
        for (const entry of md.entries) {
          if (entry && entry.omrId === omrId) {
            return { part: p, measureIndex: mi, measureNumber: md.measureNumber || String(mi + 1), entry };
          }
        }
      }
    }
    return null;
  },

  buildQuickFixItem(state, pageIndex, selectedId) {
    if (!this.staffSession || !state) return null;
    const ambs = Array.isArray(state.ambiguities) ? state.ambiguities : [];
    const targetAmb = this.selectedAmbiguityId
      ? ambs.find((a) => a.id === this.selectedAmbiguityId)
      : (!selectedId ? ambs.find((a) => !a.resolved && (a.page === undefined || a.page === pageIndex)) || ambs.find((a) => !a.resolved) : null);

    let loc = selectedId ? this.findEntryByOmrId(state, selectedId) : null;
    let effectiveOmrId = selectedId || '';

    if (!loc && !selectedId && targetAmb) {
      if (targetAmb.noteId) {
        loc = this.findEntryByOmrId(state, targetAmb.noteId);
        if (loc) effectiveOmrId = targetAmb.noteId;
      }
      if (!loc && targetAmb.partId && Number.isInteger(targetAmb.measure)) {
        const md = typeof this.staffSession.getMeasureDetail === 'function'
          ? this.staffSession.getMeasureDetail(targetAmb.partId, targetAmb.measure)
          : null;
        const firstChord = md && Array.isArray(md.entries) ? md.entries.find((e) => e.kind === 'chord') : null;
        if (firstChord) {
          const partObj = (state.parts || []).find((p) => p.partId === targetAmb.partId);
          loc = {
            part: partObj || { partId: targetAmb.partId, name: targetAmb.partId },
            measureIndex: targetAmb.measure,
            measureNumber: md.measureNumber || String(targetAmb.measure + 1),
            entry: firstChord,
          };
          if (firstChord.omrId) effectiveOmrId = firstChord.omrId;
        }
      }
    }

    const boxInfo = effectiveOmrId && state.noteBoxes ? state.noteBoxes[effectiveOmrId] : null;
    if (!loc && !boxInfo && !targetAmb) return null;

    const partId = loc ? loc.part.partId : (targetAmb?.partId || this.data.activePartId);
    const partName = loc ? (loc.part.name || loc.part.partId) : partId;
    const measureIndex = loc ? loc.measureIndex : (Number.isInteger(targetAmb?.measure) ? targetAmb.measure : this.data.activeMeasureIndex);
    const measureNumber = loc ? loc.measureNumber : String(measureIndex + 1);
    const entry = loc ? loc.entry : null;
    const note0 = entry && entry.notes && entry.notes[0];
    const label = entry
      ? (entry.rest ? '休止' : (note0?.label || '?'))
      : (boxInfo ? (boxInfo.rest ? '休止' : `${boxInfo.step || '?'}${boxInfo.octave || ''}`) : '待核对项');

    const matchingAmb = targetAmb || ambs.find((a) => !a.resolved && (
      (effectiveOmrId && (a.noteId === effectiveOmrId || (Array.isArray(a.noteIds) && a.noteIds.includes(effectiveOmrId))))
      || (a.partId === partId && a.measure === measureIndex)
    )) || null;

    const cropRegion = computeCropRegion(
      {
        id: effectiveOmrId || matchingAmb?.id || 'crop',
        noteId: effectiveOmrId || undefined,
        markIndex: matchingAmb?.markIndex,
        page: boxInfo?.page ?? matchingAmb?.page ?? pageIndex,
        partId,
        measureIndex,
        entry: entry ? entry.entryIndex : undefined,
      },
      {
        pageMetas: state.pages || [],
        noteBoxes: state.noteBoxes || {},
        markBoxes: state.markBoxes || {},
      },
    );

    return {
      omrId: effectiveOmrId,
      partId,
      partName,
      measureIndex,
      measureNumber,
      entryIndex: entry ? entry.entryIndex : null,
      noteIndex: 0,
      editable: Boolean(entry && entry.kind === 'chord'),
      rest: Boolean(entry ? entry.rest : boxInfo?.rest),
      pitch: note0?.pitch || (boxInfo ? { step: boxInfo.step, octave: boxInfo.octave, alter: boxInfo.alter || 0 } : null),
      label,
      pageIndex: cropRegion.pageIndex,
      cropRegion,
      ambiguityId: matchingAmb ? matchingAmb.id : '',
      ambiguityMessage: matchingAmb ? matchingAmb.message : '',
      ambiguityResolved: Boolean(matchingAmb && matchingAmb.resolved),
    };
  },

  drawCropCanvas(cropRegion) {
    if (!cropRegion || typeof wx === 'undefined' || typeof wx.createSelectorQuery !== 'function') return;
    try {
      wx.createSelectorQuery().in(this).select('#staff-crop-canvas').fields({ node: true, size: true }).exec((res) => {
        const item = res && res[0];
        if (!item || !item.node || typeof item.node.getContext !== 'function') return;
        const canvas = item.node;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const cw = Math.max(120, Math.round(item.width || 160));
        const ch = Math.max(72, Math.round(item.height || 96));
        canvas.width = cw;
        canvas.height = ch;
        const src = this.data.sourcePageImage;
        if (src && typeof canvas.createImage === 'function') {
          const img = canvas.createImage();
          img.onload = () => {
            try { renderCropSnippet(ctx, cw, ch, cropRegion, img); } catch (_) { renderCropSnippet(ctx, cw, ch, cropRegion, null); }
          };
          img.onerror = () => renderCropSnippet(ctx, cw, ch, cropRegion, null);
          img.src = src;
          return;
        }
        renderCropSnippet(ctx, cw, ch, cropRegion, null);
      });
    } catch (_) { /* ignore crop canvas error */ }
  },

  refreshPageBoxes(pageIndex, cachedState) {
    if (!this.staffSession) return;
    const state = cachedState || this.staffSession.getState();
    const pageMeta = state.pages[pageIndex];
    const pw = Math.max(1, (pageMeta && pageMeta.width) || 1587);
    const ph = Math.max(1, (pageMeta && pageMeta.height) || 2245);
    const selectedId = this.data.selectedOmrId;

    const noteBoxes = [];
    for (const [id, info] of Object.entries(state.noteBoxes || {})) {
      if (info.page !== pageIndex) continue;
      const b = info.box;
      noteBoxes.push({
        id,
        step: info.step,
        octave: info.octave,
        rest: info.rest,
        selected: id === selectedId,
        leftPct: ((b.left / pw) * 100).toFixed(2),
        topPct: ((b.top / ph) * 100).toFixed(2),
        widthPct: (Math.max(4, b.right - b.left) / pw * 100).toFixed(2),
        heightPct: (Math.max(4, b.bottom - b.top) / ph * 100).toFixed(2),
        box: b,
      });
    }
    const markBoxes = [];
    for (const [id, info] of Object.entries(state.markBoxes || {})) {
      if (info.page !== pageIndex) continue;
      const b = info.box;
      markBoxes.push({
        id,
        kind: info.kind,
        leftPct: ((b.left / pw) * 100).toFixed(2),
        topPct: ((b.top / ph) * 100).toFixed(2),
        widthPct: (Math.max(4, b.right - b.left) / pw * 100).toFixed(2),
        heightPct: (Math.max(4, b.bottom - b.top) / ph * 100).toFixed(2),
        box: b,
      });
    }
    this.setData({ pageNoteBoxes: noteBoxes, pageMarkBoxes: markBoxes });
    this.drawProofCanvas(pw, ph, noteBoxes, markBoxes);
  },

  drawProofCanvas(pw, ph, noteBoxes, markBoxes) {
    if (typeof wx === 'undefined' || typeof wx.createSelectorQuery !== 'function') return;
    try {
      wx.createSelectorQuery().in(this).select('#staff-proof-canvas').fields({ node: true, size: true }).exec((res) => {
        const item = res && res[0];
        if (!item || !item.node || typeof item.node.getContext !== 'function') return;
        const canvas = item.node;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const cw = item.width || 320;
        const ch = Math.max(1, Math.round(cw * (ph / pw)));
        canvas.width = cw;
        canvas.height = ch;
        ctx.clearRect(0, 0, cw, ch);
        const sx = cw / pw;
        const sy = ch / ph;
        for (const m of markBoxes) {
          ctx.strokeStyle = 'rgba(41, 128, 185, 0.75)';
          ctx.lineWidth = 1;
          ctx.strokeRect(m.box.left * sx, m.box.top * sy, Math.max(2, (m.box.right - m.box.left) * sx), Math.max(2, (m.box.bottom - m.box.top) * sy));
        }
        for (const n of noteBoxes) {
          ctx.strokeStyle = n.selected ? '#c0392b' : 'rgba(39, 174, 96, 0.8)';
          ctx.lineWidth = n.selected ? 2 : 1;
          ctx.strokeRect(n.box.left * sx, n.box.top * sy, Math.max(3, (n.box.right - n.box.left) * sx), Math.max(3, (n.box.bottom - n.box.top) * sy));
        }
      });
    } catch (err) { /* ignore canvas overlay error */ }
  },

  /** 按需单页提取源页图并显示框overlay（不一次性解压全部 PNG）。 */
  loadSourcePagePreview(pageIndex) {
    if (!this.staffPdfBytes) return;
    try {
      const meta = this.data.staffPages && this.data.staffPages[pageIndex];
      const pdfIdx = (meta && typeof meta.pageIndex === 'number') ? meta.pageIndex : pageIndex;
      const img = omrStaff.extractPageImage(this.staffPdfBytes, pdfIdx);
      const ext = img.kind === 'jpeg' ? 'jpg' : 'png';
      const sid = this.staffTempSessionId || ('staff-' + Date.now());
      this.staffTempSessionId = sid;
      const filePath = omrstore.savePageTempImage(sid, img.pageNumber || (pdfIdx + 1), ext, img.bytes);
      this.setData({ sourcePageImage: filePath });
    } catch (err) { /* 若测试宿主无写文件能力则保留空白，仅用 boxes 校对 */ }
  },

  handleSelectPage(e) {
    const idx = Number(e.currentTarget.dataset.index);
    if (!Number.isFinite(idx) || idx < 0 || idx >= this.data.staffPages.length) return;
    this.setData({ activePageIndex: idx });
    this.refreshPageBoxes(idx);
    this.loadSourcePagePreview(idx);
  },

  handlePrevPage() {
    if (this.data.activePageIndex > 0) {
      this.handleSelectPage({ currentTarget: { dataset: { index: this.data.activePageIndex - 1 } } });
    }
  },

  handleNextPage() {
    if (this.data.activePageIndex + 1 < this.data.staffPages.length) {
      this.handleSelectPage({ currentTarget: { dataset: { index: this.data.activePageIndex + 1 } } });
    }
  },

  handleToggleAdvanced() {
    this.setData({ advancedOpen: !this.data.advancedOpen });
  },

  handleBoxTap(e) {
    const id = e.currentTarget.dataset.id;
    this.selectedAmbiguityId = '';
    this.setData({ selectedOmrId: id });
    const state = this.staffSession ? this.staffSession.getState() : null;
    if (state) {
      const quickFixItem = this.buildQuickFixItem(state, this.data.activePageIndex, id);
      this.setData({ quickFixItem });
      this.refreshPageBoxes(this.data.activePageIndex, state);
      if (quickFixItem && quickFixItem.cropRegion) this.drawCropCanvas(quickFixItem.cropRegion);
    } else {
      this.refreshPageBoxes(this.data.activePageIndex);
    }
  },

  handleQuickStepPitch(e) {
    const q = this.data.quickFixItem;
    if (!this.staffSession || !q || !q.editable || !q.pitch || q.rest) return;
    const delta = Number(e.currentTarget.dataset.delta || 0);
    const idx = STEPS.indexOf(q.pitch.step);
    if (idx < 0) return;
    let nextIdx = idx + delta;
    let octave = q.pitch.octave;
    if (nextIdx >= STEPS.length) { nextIdx = 0; octave++; }
    if (nextIdx < 0) { nextIdx = STEPS.length - 1; octave--; }
    this.staffSession.updateNote(
      { partId: q.partId, measureIndex: q.measureIndex, entryIndex: q.entryIndex, noteIndex: q.noteIndex || 0 },
      { step: STEPS[nextIdx], octave },
    );
    this.syncStaffView();
  },

  handleQuickOctavePitch(e) {
    const q = this.data.quickFixItem;
    if (!this.staffSession || !q || !q.editable || !q.pitch || q.rest) return;
    const delta = Number(e.currentTarget.dataset.delta || 0);
    const nextOct = Math.max(1, Math.min(8, q.pitch.octave + delta));
    this.staffSession.updateNote(
      { partId: q.partId, measureIndex: q.measureIndex, entryIndex: q.entryIndex, noteIndex: q.noteIndex || 0 },
      { octave: nextOct },
    );
    this.syncStaffView();
  },

  handleQuickAlterPitch(e) {
    const q = this.data.quickFixItem;
    if (!this.staffSession || !q || !q.editable || !q.pitch || q.rest) return;
    const explicit = e.currentTarget.dataset.alter;
    const delta = Number(e.currentTarget.dataset.delta || 0);
    const nextAlter = explicit !== undefined && explicit !== ''
      ? Math.max(-2, Math.min(2, Number(explicit)))
      : Math.max(-2, Math.min(2, (q.pitch.alter || 0) + delta));
    const accMap = { '-2': 'double-flat', '-1': 'flat', '0': 'natural', '1': 'sharp', '2': 'double-sharp' };
    this.staffSession.updateNote(
      { partId: q.partId, measureIndex: q.measureIndex, entryIndex: q.entryIndex, noteIndex: q.noteIndex || 0 },
      { alter: nextAlter, accidental: accMap[String(nextAlter)] },
    );
    this.syncStaffView();
  },

  handleQuickToggleRest() {
    const q = this.data.quickFixItem;
    if (!this.staffSession || !q || !q.editable) return;
    this.staffSession.updateNote(
      { partId: q.partId, measureIndex: q.measureIndex, entryIndex: q.entryIndex },
      { rest: !q.rest },
    );
    this.syncStaffView();
  },

  handleTabChange(e) {
    const tab = e.currentTarget.dataset.tab;
    if (tab) {
      this.setData({ activeTab: tab, ...(tab !== 'ambiguities' ? { advancedOpen: true } : {}) });
    }
  },

  handleSelectPart(e) {
    const partId = e.currentTarget.dataset.partId;
    if (!partId) return;
    this.setData({ activePartId: partId, lyricDrafts: {} });
    this.syncStaffView();
  },

  handleSelectMeasure(e) {
    const delta = e.currentTarget.dataset.delta;
    let next = this.data.activeMeasureIndex;
    if (delta !== undefined) next += Number(delta);
    else if (e.currentTarget.dataset.measure !== undefined) next = Number(e.currentTarget.dataset.measure);
    next = Math.max(0, Math.min(Math.max(0, this.data.measureCount - 1), next));
    this.setData({ activeMeasureIndex: next, lyricDrafts: {} });
    this.syncStaffView();
  },

  handlePartNameInput(e) {
    this.setData({ partNameInput: e.detail.value || '' });
  },

  handleRenamePart(e) {
    if (!this.staffSession) return;
    const partId = (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.partId) || this.data.activePartId;
    const name = (this.data.partNameInput || '').trim() || partId;
    this.staffSession.renamePart(partId, name);
    this.syncStaffView();
  },

  handleTogglePartHint(e) {
    if (!this.staffSession) return;
    const { partId, hint } = e.currentTarget.dataset;
    const part = this.data.staffParts.find((p) => p.partId === partId);
    const nextHint = hint || (part && part.isPiano ? 'vocal' : 'piano');
    this.staffSession.renamePart(partId, (part && part.name) || partId, nextHint);
    this.syncStaffView();
  },

  handleSlotChange(e) {
    if (!this.staffSession) return;
    try {
      const si = Number(e.currentTarget.dataset.system);
      const ri = Number(e.currentTarget.dataset.row);
      const delta = Number(e.currentTarget.dataset.delta || 1);
      const assign = this.staffSession.getState().assignment.map((row) => row.slice());
      if (!assign[si] || assign[si][ri] === undefined) return;
      const maxSlot = Math.max(0, ...assign.flat()) + 1;
      let next = assign[si][ri] + delta;
      if (next < -1) next = maxSlot;
      if (next > maxSlot) next = -1;
      assign[si][ri] = next;
      this.staffSession.rebuildSlots(assign);
      this.setData({ error: '', errorText: '', lyricDrafts: {} });
      this.syncStaffView();
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      this.setData({ error: msg, errorText: msg });
      if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
        try { wx.showToast({ title: msg.slice(0, 30), icon: 'none' }); } catch (e2) { /* ignore */ }
      }
    }
  },

  handleMergeSystem(e) {
    if (!this.staffSession) return;
    try {
      const si = Number(e.currentTarget.dataset.system);
      const out = this.staffSession.restructureSystem({ merge: si });
      if (!out) this.setData({ error: '仅支持合并同一页上相邻的两个系统' });
      else {
        this.setData({ error: '', errorText: '', lyricDrafts: {} });
        this.syncStaffView();
      }
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      this.setData({ error: msg, errorText: msg });
    }
  },

  handleSplitSystem(e) {
    if (!this.staffSession) return;
    try {
      const si = Number(e.currentTarget.dataset.system);
      const row = Number(e.currentTarget.dataset.row || 1);
      const out = this.staffSession.restructureSystem({ split: { system: si, row } });
      if (!out) this.setData({ error: '当前系统无法在此谱行处拆分' });
      else {
        this.setData({ error: '', errorText: '', lyricDrafts: {} });
        this.syncStaffView();
      }
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      this.setData({ error: msg, errorText: msg });
    }
  },

  handleStepPitch(e) {
    if (!this.staffSession) return;
    const { entry, note, delta } = e.currentTarget.dataset;
    const detail = this.data.measureDetail;
    const item = detail && detail.entries[Number(entry)];
    const cur = item && item.notes && item.notes[Number(note || 0)];
    if (!cur || !cur.pitch) return;
    const idx = STEPS.indexOf(cur.pitch.step);
    let nextIdx = idx + Number(delta);
    let octave = cur.pitch.octave;
    if (nextIdx >= STEPS.length) { nextIdx = 0; octave++; }
    if (nextIdx < 0) { nextIdx = STEPS.length - 1; octave--; }
    this.staffSession.updateNote(
      { partId: this.data.activePartId, measureIndex: this.data.activeMeasureIndex, entryIndex: Number(entry), noteIndex: Number(note || 0) },
      { step: STEPS[nextIdx], octave },
    );
    this.syncStaffView();
  },

  handleAlterPitch(e) {
    if (!this.staffSession) return;
    const { entry, note, delta } = e.currentTarget.dataset;
    const detail = this.data.measureDetail;
    const item = detail && detail.entries[Number(entry)];
    const cur = item && item.notes && item.notes[Number(note || 0)];
    if (!cur || !cur.pitch) return;
    const nextAlter = Math.max(-2, Math.min(2, (cur.pitch.alter || 0) + Number(delta)));
    const accMap = { '-2': 'double-flat', '-1': 'flat', '0': 'natural', '1': 'sharp', '2': 'double-sharp' };
    this.staffSession.updateNote(
      { partId: this.data.activePartId, measureIndex: this.data.activeMeasureIndex, entryIndex: Number(entry), noteIndex: Number(note || 0) },
      { alter: nextAlter, accidental: accMap[String(nextAlter)] },
    );
    this.syncStaffView();
  },

  handleOctavePitch(e) {
    if (!this.staffSession) return;
    const { entry, note, delta } = e.currentTarget.dataset;
    const detail = this.data.measureDetail;
    const item = detail && detail.entries[Number(entry)];
    const cur = item && item.notes && item.notes[Number(note || 0)];
    if (!cur || !cur.pitch) return;
    const nextOct = Math.max(1, Math.min(8, cur.pitch.octave + Number(delta)));
    this.staffSession.updateNote(
      { partId: this.data.activePartId, measureIndex: this.data.activeMeasureIndex, entryIndex: Number(entry), noteIndex: Number(note || 0) },
      { octave: nextOct },
    );
    this.syncStaffView();
  },

  handleToggleRest(e) {
    if (!this.staffSession) return;
    const entry = Number(e.currentTarget.dataset.entry);
    const item = this.data.measureDetail && this.data.measureDetail.entries[entry];
    if (!item) return;
    this.staffSession.updateNote(
      { partId: this.data.activePartId, measureIndex: this.data.activeMeasureIndex, entryIndex: entry },
      { rest: !item.rest },
    );
    this.syncStaffView();
  },

  handleDurationType(e) {
    if (!this.staffSession) return;
    const entry = Number(e.currentTarget.dataset.entry);
    const delta = Number(e.currentTarget.dataset.delta || 1);
    const item = this.data.measureDetail && this.data.measureDetail.entries[entry];
    if (!item) return;
    const curIdx = Math.max(0, NOTE_TYPES.indexOf((item.duration && item.duration.type) || 'quarter'));
    const nextIdx = (curIdx + delta + NOTE_TYPES.length) % NOTE_TYPES.length;
    this.staffSession.updateNote(
      { partId: this.data.activePartId, measureIndex: this.data.activeMeasureIndex, entryIndex: entry },
      { type: NOTE_TYPES[nextIdx] },
    );
    this.syncStaffView();
  },

  handleDurationDots(e) {
    if (!this.staffSession) return;
    const entry = Number(e.currentTarget.dataset.entry);
    const item = this.data.measureDetail && this.data.measureDetail.entries[entry];
    if (!item) return;
    const nextDots = ((item.duration && item.duration.dots) || 0) >= 2 ? 0 : ((item.duration && item.duration.dots) || 0) + 1;
    this.staffSession.updateNote(
      { partId: this.data.activePartId, measureIndex: this.data.activeMeasureIndex, entryIndex: entry },
      { dots: nextDots },
    );
    this.syncStaffView();
  },

  handleSplitDivisi(e) {
    if (!this.staffSession) return;
    const entry = Number(e.currentTarget.dataset.entry);
    const keepNoteIndex = Number(e.currentTarget.dataset.note || 0);
    this.staffSession.splitChordVoice(
      { partId: this.data.activePartId, measureIndex: this.data.activeMeasureIndex, entryIndex: entry },
      { keepNoteIndex, secondaryVoice: 2 },
    );
    this.syncStaffView();
  },

  handleAddNote(e) {
    if (!this.staffSession) return;
    const rest = Boolean(e.currentTarget.dataset.rest);
    this.staffSession.addNoteOrRest({
      partId: this.data.activePartId,
      measureIndex: this.data.activeMeasureIndex,
      rest,
      step: 'C',
      octave: 4,
      type: 'quarter',
    });
    this.syncStaffView();
  },

  handleDeleteNote(e) {
    if (!this.staffSession) return;
    const entry = Number(e.currentTarget.dataset.entry);
    this.staffSession.deleteNote({
      partId: this.data.activePartId,
      measureIndex: this.data.activeMeasureIndex,
      entryIndex: entry,
    });
    this.syncStaffView();
  },

  handleSetClef(e) {
    if (!this.staffSession) return;
    const sign = e.currentTarget.dataset.sign || 'G';
    const octaveChange = e.currentTarget.dataset.oct ? Number(e.currentTarget.dataset.oct) : undefined;
    const line = sign === 'F' ? 4 : sign === 'C' ? 3 : 2;
    this.staffSession.updateMeasureMeta({
      partId: this.data.activePartId,
      measureIndex: this.data.activeMeasureIndex,
      clef: { sign, line, ...(octaveChange ? { octaveChange } : {}) },
    });
    this.syncStaffView();
  },

  handleSetKey(e) {
    if (!this.staffSession || !this.data.measureDetail) return;
    const delta = Number(e.currentTarget.dataset.delta || 0);
    const next = Math.max(-7, Math.min(7, (this.data.measureDetail.fifths || 0) + delta));
    this.staffSession.updateMeasureMeta({
      partId: this.data.activePartId,
      measureIndex: this.data.activeMeasureIndex,
      fifths: next,
      applyToAllParts: true,
    });
    this.syncStaffView();
  },

  handleSetTime(e) {
    if (!this.staffSession) return;
    const beats = Number(e.currentTarget.dataset.beats || 4);
    const beatType = Number(e.currentTarget.dataset.beatType || 4);
    this.staffSession.updateMeasureMeta({
      partId: this.data.activePartId,
      measureIndex: this.data.activeMeasureIndex,
      beats,
      beatType,
      applyToAllParts: true,
    });
    this.syncStaffView();
  },

  handleTempoMeasureInput(e) {
    this.setData({ tempoMeasureInput: e.detail.value });
  },

  handleTempoBeatInput(e) {
    this.setData({ tempoBeatInput: e.detail.value });
  },

  handleTempoBpmInput(e) {
    this.setData({ tempoBpmInput: e.detail.value });
  },

  handleUpsertTempo() {
    if (!this.staffSession) return;
    const mNum = Math.max(1, Number(this.data.tempoMeasureInput || 1));
    const beat = Math.max(0, Number(this.data.tempoBeatInput || 0));
    const bpm = Number(this.data.tempoBpmInput || 0);
    if (!Number.isFinite(bpm) || bpm <= 0) {
      this.setData({ error: '请输入有效的正数 BPM' });
      return;
    }
    this.staffSession.upsertTempo({ measureIndex: mNum - 1, beat, bpm });
    this.setData({ error: '' });
    this.syncStaffView();
  },

  handleDeleteTempo(e) {
    if (!this.staffSession) return;
    const measure = Number(e.currentTarget.dataset.measure || 0);
    const beat = Number(e.currentTarget.dataset.beat || 0);
    this.staffSession.deleteTempo({ measureIndex: measure, beat });
    this.syncStaffView();
  },

  handleLyricInput(e) {
    const entry = String(e.currentTarget.dataset.entry);
    const drafts = { ...(this.data.lyricDrafts || {}), [entry]: e.detail.value || '' };
    this.setData({ lyricDrafts: drafts });
  },

  handleUpdateLyric(e) {
    if (!this.staffSession) return;
    const entry = Number(e.currentTarget.dataset.entry);
    const text = (this.data.lyricDrafts && this.data.lyricDrafts[String(entry)]) !== undefined
      ? this.data.lyricDrafts[String(entry)]
      : (e.currentTarget.dataset.text || '');
    this.staffSession.updateLyric({
      partId: this.data.activePartId,
      measureIndex: this.data.activeMeasureIndex,
      entryIndex: entry,
      verse: 1,
      text,
    });
    this.syncStaffView();
  },

  handleJumpAmbiguity(e) {
    const { page, partId, measure, id, noteId } = e.currentTarget.dataset;
    const patch = { activeTab: 'notes' };
    this.selectedAmbiguityId = id || '';
    if (noteId) patch.selectedOmrId = noteId;
    if (partId) patch.activePartId = partId;
    if (measure !== undefined && measure !== '') patch.activeMeasureIndex = Math.max(0, Number(measure));
    if (partId || (measure !== undefined && measure !== '')) patch.lyricDrafts = {};
    if (page !== undefined && page !== '') {
      const pi = Number(page);
      patch.activePageIndex = pi;
      this.loadSourcePagePreview(pi);
    }
    this.setData(patch);
    this.syncStaffView();
  },

  handleResolveAmbiguity(e) {
    if (!this.staffSession) return;
    const id = e.currentTarget.dataset.id;
    try {
      this.staffSession.resolveAmbiguity(id);
      this.setData({ error: '' });
      this.syncStaffView();
    } catch (err) {
      this.setData({ error: err && err.message ? err.message : String(err) });
    }
  },

  handleFixMarkConflict(e) {
    if (!this.staffSession) return;
    const markIndex = Number(e.currentTarget.dataset.markIndex);
    try {
      this.staffSession.fixMarkConflict(markIndex, 'remove');
      this.setData({ error: '' });
      this.syncStaffView();
    } catch (err) {
      this.setData({ error: err && err.message ? err.message : String(err) });
    }
  },

  /* ---------------- 简谱模式交互（保持向后兼容） ---------------- */

  /** 点按数字格循环 0–7；改动后清除该格的「待校对」标记。 */
  handleCycleDigit(e) {
    const i = Number(e.currentTarget.dataset.index);
    const cells = this.data.cells.slice();
    const cell = { ...cells[i] };
    cell.digit = (cell.digit + 1) % 8;
    cell.lowConfidence = false;
    cell.confidence = 100; // 人工确认
    cells[i] = cell;
    this.setData({ cells, lowCount: cells.filter((c) => c.lowConfidence).length });
  },

  handleAdjust(e) {
    const { index, field, delta } = e.currentTarget.dataset;
    const i = Number(index), d = Number(delta);
    const cells = this.data.cells.slice();
    const cell = { ...cells[i] };
    if (field === 'beams') cell.beams = Math.max(0, Math.min(2, cell.beams + d));
    if (field === 'dotsAbove') cell.dotsAbove = Math.max(0, Math.min(2, cell.dotsAbove + d));
    if (field === 'dotsBelow') cell.dotsBelow = Math.max(0, Math.min(2, cell.dotsBelow + d));
    cells[i] = cell;
    this.setData({ cells });
  },

  handleDelete(e) {
    const i = Number(e.currentTarget.dataset.index);
    const cells = this.data.cells.slice();
    cells.splice(i, 1);
    this.setData({
      cells: cells.map((c, k) => ({ ...c, index: k })),
      lowCount: cells.filter((c) => c.lowConfidence).length,
      canConfirm: cells.length > 0,
    });
  },

  handleRole(e) {
    this.setData({ role: e.currentTarget.dataset.role });
  },

  handleTitle(e) {
    this.setData({ title: e.detail.value || '识谱导入曲' });
  },

  handleConfirm() {
    const text = (this.data.branding && this.data.branding.omrPage) || {};
    const i18n = this.data.i18n || {};

    if (this.data.mode === 'staff') {
      if (!this.staffSession) return;
      const state = this.staffSession.getState();
      if (state.hasAmbiguity) {
        this.setData({
          error: i18n.ambiguityBlocked || '仍有未解决的识谱歧义，确认前必须处理完毕',
          activeTab: 'ambiguities',
        });
        return;
      }
      try {
        const xml = this.staffSession.exportMusicXml();
        const model = songFromMusicXml(xml, { source: 'omr', fallbackTitle: this.data.title });
        const prevSong = getSong(model.id);
        let songWritten = false;
        try {
          putSong(model);
          songWritten = true;
          omrstore.putOmr({
            songId: model.id,
            revision: model.revision,
            mode: 'raster',
            pages: state.pages,
            noteBoxes: state.noteBoxes,
            markBoxes: state.markBoxes,
            assignment: state.assignment,
            stats: state.stats,
            ambiguities: state.ambiguities,
            hasAmbiguity: false,
            confirmed: true,
            mappingConfirmed: false,
          });
        } catch (persistErr) {
          if (songWritten) {
            try {
              if (prevSong) putSong(prevSong);
              else removeSong(model.id);
            } catch (rollbackErr) { /* 忽略回滚异常 */ }
          }
          throw persistErr;
        }
        if (this.activePdfKey) omrstore.clearPendingPdf(this.activePdfKey);
        if (this.staffTempSessionId) omrstore.cleanupPageTempImages(this.staffTempSessionId);
        this.staffPdfBytes = null;
        wx.redirectTo({ url: '/subpackages/omr/mapping/mapping?id=' + model.id });
      } catch (err) {
        this.fail(text.saving || '保存', err);
      }
      return;
    }

    if (!this.data.cells.length) return;
    try {
      const xml = buildMusicXml(this.data.cells, {
        role: this.data.role,
        title: this.data.title,
      });
      const model = songFromMusicXml(xml, { source: 'omr', fallbackTitle: this.data.title });
      putSong(model);
      try {
        omrstore.putOmr({
          songId: model.id,
          revision: model.revision,
          mode: 'jianpu',
          confirmed: true,
          hasAmbiguity: false,
          ambiguities: [],
        });
      } catch (err) { /* 最小单测环境可能缺 USER_DATA_PATH */ }
      wx.redirectTo({ url: '/subpackages/omr/mapping/mapping?id=' + model.id });
    } catch (err) {
      this.fail(text.saving || '', err);
    }
  },
});
