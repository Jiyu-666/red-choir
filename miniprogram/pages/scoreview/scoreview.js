/**
 * 五线谱／混排双视图谱面页（M3 / R3）。
 *
 * 复用同一份 ScoreDoc（scoredata.buildFullScoreSource），经 subpackages/score/layout.js
 * 实现五线谱与简谱+五线谱混排双视图切换、窄屏重排、连续滚动/逐页分页与离线 PDF 导出；
 * 能力缺失（无 canvas 2d 或分包未就绪）时自动降级到 WXML 文本谱面，绝不白屏。
 */
const app = getApp();
const {
  buildScoreData, buildFullScoreSource, buildFallbackSystems, buildSourcePlayback, loadScoreRecord,
  assertConfirmedScoreModel, isUnconfirmedUnisonDraft,
} = require('../../utils/scoredata.js');
const { buildAccompanimentPlan, sourceDocOf } = require('../../utils/songplan.js');
const { createAudioEngine } = require('../../utils/audio.js');
const { createPianoPlayer, createPreviewFeed } = require('../../utils/piano.js');
const { MIX_MODES, buildMixSchedule, normalizeLoopRange, findMeasureIndexAtSeconds } = require('../../utils/mixer.js');
const defaultBranding = require('../../config/branding.js');
const { RELEASE } = require('../../utils/piano-schedule.js');
const { speedForBpm, clampPracticeBpm } = require('../../utils/metronome.js');
const {
  layoutScore,
  getScoreCoreSync,
  loadScoreCore,
  layoutFullScore,
  choirFocusPartIndices,
} = require('../../utils/scorelayout.js');
const { renderVisible, renderVisibleFull, findHitNoteTarget, findHitMeasureTarget } = require('../../utils/scorerender.js');
const {
  clampScrollTop, visibleMeasureNumberAt, createScorePan, createScrollViewSync, resolveCanvasTapPoint, queryCanvasTapRect,
} = require('../../utils/scorebrowse.js');
const { putSong } = require('../../utils/songstore.js');
const { getOmr, savePageTempImage, cleanupPageTempImages } = require('../../utils/omrstore.js');
const { extractVerifiedCropPage } = require('../../utils/pdfimage.js');
const {
  unresolvedItemsOf, uncertainMeasureIndicesOf, describeMicroEditItem, computeCropRegion, renderCropSnippet,
  applyMicroEdit, applyQuickConfirmMapping, canQuickConfirmMapping,
} = require('../../utils/omr-microedit.js');
const { exportScorePdf } = require('../../utils/scorepdf.js');

const FONT_MIN = 20;
const FONT_MAX = 48;
const FONT_STEP = 4;

const ZH_UI = {
  ...defaultBranding.scorePage,
  measureSuffix: ' 小节',
  viewModeLabel: '视图',
  viewStaff: '五线谱',
  viewMixed: '混排',
  pageModeLabel: '分页',
  scrollModeLabel: '长谱',
  prevPage: '上一页',
  nextPage: '下一页',
  pageInfoPrefix: '第 ',
  pageInfoSep: ' / ',
  pageInfoSuffix: ' 页',
  exportPdf: '导出 PDF',
  exportingPdf: '正在生成 PDF…',
  exportSuccess: 'PDF 已导出：',
  exportOpened: '已打开导出的 PDF',
  exportShared: '已打开转发面板',
  exportNoFs: '当前环境不支持文件系统，无法保存 PDF',
  exportFailed: 'PDF 导出失败：',
  openPdf: '打开 PDF',
  sharePdf: '转发 PDF',
  partScopeChoir: '合唱四部',
  partScopeSource: '原谱全声部',
  unisonDraftNotice: '当前显示原谱。请前往声部确认页设置齐唱或手动选择声部，再开始练唱或导出 PDF。',
  ambiguityBlocked: '这首导入曲仍存在未解决的声部/记谱歧义，请先完成校对确认',
  layoutFallbackWarning: '五线谱全量排版异常，已临时降级为简略视图',
  fallbackRowPrefix: '第 ',
  fallbackRowSuffix: ' 行',
  fallbackPiano: '钢琴伴奏已开启。',
  microEdit: '3 秒速改', microNext: '跳过 / 下一处',
  microReview: '完整校对页', microClose: '关闭', microDone: '谱面问题已核对，可以确认四声部。',
  microNeedsMapping: '谱面问题已核对，请到声部页完成分配。',
  quickConfirm: '确认四声部解锁导出', microUnlocked: '四声部已确认，可以导出 PDF。',
  microFailed: '无法保存这项修改。请核对所选音符，或在完整校对页处理。',
  microPage: '源谱页',
  browseMeasurePrefix: '看谱 ',
  browseMeasureSuffix: ' 小节',
  backToPlayingPrefix: '回到第 ',
  backToPlayingSuffix: ' 小节',
  previewFallback: '钢琴采样无法播放，正在使用合成音试听。',
};

const EN_UI = {
  ...defaultBranding.en.scorePage,
  measureSuffix: '',
  viewModeLabel: 'View',
  viewStaff: 'Staff',
  viewMixed: 'Mixed',
  pageModeLabel: 'Pages',
  scrollModeLabel: 'Scroll',
  prevPage: 'Prev',
  nextPage: 'Next',
  pageInfoPrefix: 'Page ',
  pageInfoSep: ' / ',
  pageInfoSuffix: '',
  exportPdf: 'Export PDF',
  exportingPdf: 'Exporting PDF…',
  exportSuccess: 'PDF saved: ',
  exportOpened: 'PDF opened',
  exportShared: 'Share sheet opened',
  exportNoFs: 'File system unavailable; cannot save PDF',
  exportFailed: 'PDF export failed: ',
  openPdf: 'Open PDF',
  sharePdf: 'Share PDF',
  partScopeChoir: 'SATB',
  partScopeSource: 'Full Score',
  unisonDraftNotice: 'Showing the original score. Set unison or assign parts manually on the Confirm Parts page before practicing or exporting a PDF.',
  ambiguityBlocked: 'Unresolved score ambiguities remain; please complete proofing first.',
  layoutFallbackWarning: 'Full staff layout failed; degraded to fallback view',
  fallbackRowPrefix: 'Row ',
  fallbackRowSuffix: '',
  fallbackPiano: 'Piano accompaniment is on.',
  microEdit: 'Quick score review', microNext: 'Skip / Next',
  microReview: 'Full score review', microClose: 'Close', microDone: 'Score review complete. Confirm the four voice parts to export.',
  microNeedsMapping: 'Score review complete. Finish assigning the voice parts on the mapping page.',
  quickConfirm: 'Confirm SATB and unlock export', microUnlocked: 'SATB confirmed. PDF export is available.',
  microFailed: 'Could not save this edit. Check the selected note or use the full review page.',
  microPage: 'Source page',
  browseMeasurePrefix: 'View ',
  browseMeasureSuffix: '',
  backToPlayingPrefix: 'Back to m.',
  backToPlayingSuffix: '',
  previewFallback: 'Piano samples are unavailable. Playing synthesized preview tones.',
};

function isEnglishBranding(branding) {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function') {
      const info = wx.getAppBaseInfo();
      if (info && /^en(?:$|[-_])/i.test(info.language || '')) return true;
    }
  } catch (err) { /* ignore */ }
  return !!(branding && branding.home && branding.home.startButton === 'Choose a song');
}

function buildUiStrings(branding) {
  const overrides = branding?.scorePage || {};
  if (!isEnglishBranding(branding)) return { ...ZH_UI, ...overrides };
  const custom = Object.fromEntries(Object.entries(overrides).filter(([key, value]) =>
    value !== defaultBranding.scorePage[key]));
  return { ...EN_UI, ...custom, ...branding?.en?.scorePage };
}

function readViewport() {
  let info = null;
  try {
    if (typeof wx.getWindowInfo === 'function') info = wx.getWindowInfo();
    else if (typeof wx.getSystemInfoSync === 'function') info = wx.getSystemInfoSync();
  } catch (err) {
    info = null;
  }
  return {
    width: Math.max(280, Math.round((info && info.windowWidth) || 360)),
    height: Math.max(320, Math.round((info && info.windowHeight) || 720) - 150),
    pixelRatio: Math.min(3, Math.max(1, (info && info.pixelRatio) || 1)),
  };
}

Page({
  data: {
    branding: null,
    ui: ZH_UI,
    songId: '',
    title: '',
    measureCount: 0,
    practiceParts: [],
    practicePartIndex: 0,
    fromPractice: false,
    view: 'mixed',
    pageMode: 'scroll',
    partScope: 'choir',
    solfegeMode: 'movable',
    displayScope: 'all',
    hasPiano: false,
    showPiano: true,
    selectedNote: null,
    selectedMeasure: null,
    choirReady: false,
    hasExtraParts: false,
    pageIndex: 0,
    pageCount: 1,
    fontSize: 28,
    fontMin: FONT_MIN,
    fontMax: FONT_MAX,
    viewportWidth: 360,
    viewportHeight: 520,
    contentHeight: 0,
    scrollTopPx: 0,
    maxScrollTop: 0,
    sliderTop: 0,
    browseMeasure: '1',
    autoFollow: true,
    systemCount: 0,
    columnCount: 0,
    violations: 0,
    fallback: false,
    fallbackSystems: [],
    notice: '',
    layoutNotice: '',
    visibleInfo: '',
    exporting: false,
    exportedPdfPath: '',
    exportNotice: '',
    isDraft: false,
    draftCount: 0,
    uncertainMeasures: [],
    canQuickConfirm: false,
    activeMicroEdit: null,
    microNotice: '',
    previewing: false,
    audioNotice: '',
    mixMode: 'lead',
    mixOptions: [],
    startMeasureIndex: 0,
    startMeasureNumber: '1',
    playingMeasureIndex: null,
    playingMeasureNumber: null,
    loopStartIndex: null,
    loopEndIndex: null,
    loopStartMeasure: null,
    loopEndMeasure: null,
    loopEnabled: false,
  },

  onLoad(options) {
    // 渲染数据必须最先落地：任何能力探测或数据失败都不能导致整页 wx:if 为空
    const branding = app.globalData.branding || {};
    const ui = buildUiStrings(branding);
    const opts = options || {};
    const vp = readViewport();
    this.ctx = null;
    this.scrollTop = 0;
    this._scrollView = createScrollViewSync(this, 'scrollTopPx');
    this._scorePan = createScorePan({
      pause: () => this.pauseScoreFollow(),
      moveBy: (dy) => this.panScoreBy(dy),
      commit: () => this.syncScoreBrowse(true),
    });
    this.canvasNotice = '';
    this.pixelRatio = vp.pixelRatio;
    this.fullSource = null;
    this.fullLayout = null;
    this.legacyLayout = null;
    this.lastExportedPdfPath = '';
    this.pdfViewVersion = 0;
    this.pageHidden = false;
    this.cropSession = 'crop-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    this.isEn = isEnglishBranding(branding);
    this.mixModeSelected = false;
    const parsedBpm = opts.bpm !== undefined && opts.bpm !== '' ? Number(opts.bpm) : NaN;
    this.bpm = Number.isFinite(parsedBpm) && parsedBpm > 0 ? parsedBpm : null;
    const initialView = opts.view === 'staff' ? 'staff' : 'mixed';
    const initialPageMode = opts.pageMode === 'paged' ? 'paged' : 'scroll';

    this.setData({
      branding,
      ui,
      songId: opts.songId || '',
      isDraft: opts.draft === '1',
      fromPractice: opts.fromPractice === '1',
      view: initialView,
      pageMode: initialPageMode,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    // 页面标题同样走可配置文案（json 里只留缺省值）
    try {
      wx.setNavigationBarTitle({ title: ui.title || '四声部混排谱面' });
    } catch (err) { /* 宿主无该接口时忽略 */ }

    let data;
    try {
      const model = loadScoreRecord(opts.songId);
      this.unisonDraft = isUnconfirmedUnisonDraft(model);
      const isDraft = opts.draft === '1' || model.meta?.reviewStatus === 'draft' || this.unisonDraft;
      this.setData({ isDraft });
      this.updateMicroReview(model);
      data = buildScoreData(opts.songId, { allowDraft: isDraft, allowUnmappedDraft: true, solfegeMode: this.data.solfegeMode });
    } catch (err) {
      const detail = err && err.code === 'SCORE_MAPPING_REQUIRED'
        ? ui.pendingMapping
        : err && err.code === 'SCORE_AMBIGUITY_REQUIRED'
          ? (ui.ambiguityBlocked || err.message)
          : (ui.scoreUnavailable || '') + (err ? err.message || String(err) : '');
      this.setData({ fallback: true, title: opts.songId || '', layoutNotice: detail });
      this.refreshNotice();
      return;
    }
    this.scoreData = data;
    try {
      this.fullSource = buildFullScoreSource(opts.songId, {
        partScope: this.data.partScope, allowDraft: this.data.isDraft, allowUnmappedDraft: true,
        solfegeMode: this.data.solfegeMode,
      });
    } catch (err) {
      this.fullSource = null;
    }
    const practiceParts = data.roles.filter((part) => part.notes.length)
      .map(({ role, label }) => ({ role, label }));
    const practicePartIndex = Math.max(0, practiceParts.findIndex((part) => part.role === opts.role));
    this.highlightRole = practiceParts[practicePartIndex]?.role || '';
    this.setData({
      title: data.title,
      measureCount: data.measureCount,
      partScope: data.choirReady ? this.fullSource?.partScope || this.data.partScope : 'source',
      choirReady: data.choirReady,
      practiceParts,
      practicePartIndex,
      hasExtraParts: !!(this.fullSource && this.fullSource.hasExtraParts),
      hasPiano: this.fullSource?.hasPiano ?? data.hasPiano,
      mixMode: data.choirReady ? 'lead' : 'full',
      mixOptions: ['Solo', 'Lead', 'Full', 'Piano'].map((key, i) => ({ mode: MIX_MODES[i], label: ui['mix' + key] })),
      startMeasureNumber: data.measureNumbers[0] || '1',
    });

    this.relayout();
    this.initCanvas();

    if (this.fullSource && !getScoreCoreSync()) {
      loadScoreCore().then(() => {
        if (this.fullSource) this.relayout();
      }).catch(() => { /* 保留既有简略画布或文本兜底 */ });
    }
  },

  onReady() {
    this._viewReady = true;
    if (!this.ctx && !this.data.fallback) this.initCanvas();
  },

  refreshNotice() {
    const parts = [];
    if (this.canvasNotice) parts.push(this.canvasNotice);
    if (this.data.layoutNotice) parts.push(this.data.layoutNotice);
    if (this.unisonDraft) parts.push(this.data.ui.unisonDraftNotice);
    this.setData({ notice: parts.join('；') });
  },

  scoreViewOptions(fullSource = this.fullSource, highlightRole = this.highlightRole) {
    const focusPartIndices = this.data.displayScope === 'single'
      ? choirFocusPartIndices(fullSource, highlightRole) : undefined;
    return {
      view: this.data.view,
      fontSize: this.data.fontSize,
      solfegeMode: this.data.solfegeMode,
      pianoPartIds: fullSource?.pianoPartIds,
      showPiano: this.data.showPiano,
      focusPartIndices,
    };
  },

  layoutLegacyView(scoreData, highlightRole) {
    const roles = this.data.displayScope === 'single'
      ? scoreData.roles.filter((part) => part.role === (highlightRole || 'S')) : scoreData.roles;
    return layoutScore(roles, { fontSize: this.data.fontSize, viewportWidth: this.data.viewportWidth });
  },

  layoutFullView(fullSource, highlightRole) {
    return layoutFullScore(fullSource, {
      ...this.scoreViewOptions(fullSource, highlightRole),
      viewportWidth: this.data.viewportWidth,
      pageMode: this.data.pageMode,
      pageHeightPt: this.data.viewportHeight,
    });
  },

  /** 视图/分页/字号变化必须整体重排：从 ScoreDoc 重新排版，不做局部缩放。 */
  relayout(prepared) {
    this._scorePan?.cancel();
    if (!this.scoreData) return;
    this.clearSelectedNote();
    this.pdfViewVersion++;
    this.lastExportedPdfPath = '';
    if (this.data.exportedPdfPath) this.setData({ exportedPdfPath: '', exportNotice: '' });
    const ui = this.data.ui || (this.data.branding && this.data.branding.scorePage) || {};
    const legacy = prepared?.legacy || this.layoutLegacyView(this.scoreData, this.highlightRole);
    this.legacyLayout = legacy;
    this.fullLayout = null;

    let contentHeight = Math.ceil(legacy.contentHeight);
    let systemCount = legacy.systems.length;
    let pageCount = 1;
    let pageIndex = 0;
    let scrollTopPx = this.scrollTop;
    let violations = legacy.violations.length;
    let fullLayoutError = '';

    const core = getScoreCoreSync();
    if (prepared?.full || (core && this.fullSource)) {
      try {
        const full = prepared?.full || this.layoutFullView(this.fullSource, this.highlightRole);
        this.fullLayout = full;
        const pageWidth = full.pages[0]?.widthPt;
        const scale = pageWidth ? this.data.viewportWidth / pageWidth : 1;
        contentHeight = Math.ceil(full.contentHeight * scale);
        systemCount = full.placed.length;
        pageCount = Math.max(1, full.pageCount);
        pageIndex = Math.max(0, Math.min(pageCount - 1, this.data.pageIndex || 0));
        const activeMeasure = this.data.playingMeasureIndex;
        if (this.data.previewing && this.data.autoFollow && activeMeasure != null) {
          if (this.data.pageMode === 'paged') {
            const activePage = this.pageOfMeasure(activeMeasure);
            if (activePage >= 0) pageIndex = activePage;
          } else {
            const target = full.measureHitTargets[0]?.find((hit) => hit.measureIndex === activeMeasure);
            if (target) {
              const targetTopPx = target.yPt * scale;
              const maxScrollTop = Math.max(0, contentHeight - this.data.viewportHeight);
              scrollTopPx = Math.max(0, Math.min(maxScrollTop, Math.round(targetTopPx - 24)));
            }
          }
        }
        violations = (full.violations || []).length;
      } catch (err) {
        this.fullLayout = null;
        fullLayoutError = (ui.layoutFallbackWarning || '五线谱全量排版异常，已临时降级为简略视图')
          + (err && err.message ? '：' + err.message : '');
      }
    }

    const hasNotes = legacy.columns.length > 0 || (!this.data.choirReady && !!this.fullLayout);
    const layoutNotice = fullLayoutError
      || (violations
        ? (ui.overlapWarning || '')
        : (hasNotes ? '' : (ui.empty || '')));
    const maxScrollTop = this.data.pageMode === 'scroll' ? Math.max(0, contentHeight - this.data.viewportHeight) : 0;
    this.scrollTop = clampScrollTop(scrollTopPx, maxScrollTop);
    this.setData({
      contentHeight,
      maxScrollTop,
      systemCount,
      columnCount: legacy.columns.length,
      pageCount,
      pageIndex,
      violations,
      fallbackSystems: buildFallbackSystems(legacy),
      layoutNotice,
    });
    this.refreshNotice();
    this.draw();
    this.syncScoreBrowse(true);
  },

  initCanvas() {
    if (this.ctx || this.pageHidden) return;
    const ui = this.data.ui || (this.data.branding && this.data.branding.scorePage) || {};
    if (typeof wx.createSelectorQuery !== 'function') {
      this.setFallback(ui.canvasFallback || '');
      return;
    }
    const token = (this._canvasQueryToken || 0) + 1;
    this._canvasQueryToken = token;
    try {
      wx.createSelectorQuery().in(this).select('#score-canvas')
        .fields({ node: true, size: true })
        .exec((res) => {
          if (token !== this._canvasQueryToken || this.pageHidden) return;
          try {
            const item = res?.[0];
            const canvas = item?.node;
            const ctx = canvas?.getContext?.('2d');
            if (!(typeof ctx?.setTransform === 'function' || typeof ctx?.scale === 'function')) {
              if (this._viewReady) this.setFallback(ui.canvasFallback || '');
              return;
            }
            const widthChanged = Number.isFinite(item.width) && item.width > 0 && item.width !== this.data.viewportWidth;
            const width = widthChanged ? item.width : this.data.viewportWidth;
            const dpr = this.pixelRatio;
            canvas.width = Math.round(width * dpr);
            canvas.height = Math.round(this.data.viewportHeight * dpr);
            if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            else ctx.scale(dpr, dpr);
            this.ctx = ctx;
            this.canvasNotice = '';
            this.setData({ fallback: false, viewportWidth: width });
            this.refreshNotice();
            if (widthChanged) this.relayout();
            else this.draw();
          } catch (_) {
            if (this._viewReady) this.setFallback(ui.canvasFallback || '');
          }
        });
    } catch (err) {
      if (this._viewReady) this.setFallback((ui.canvasFallback || '') + (err ? '：' + (err.message || String(err)) : ''));
    }
  },

  setFallback(reason) {
    this._scorePan?.cancel();
    this.ctx = null;
    this.canvasNotice = reason;
    this.setData({ fallback: true, visibleInfo: '' });
    this.refreshNotice();
  },

  /** Draw the current page or the visible part of the long score. */
  draw(updateInfo = true) {
    if (!this.ctx || (!this.fullLayout && !this.legacyLayout)) return;
    try {
      if (this.fullLayout) {
        const stat = renderVisibleFull(
          this.ctx,
          this.fullLayout,
          this.scrollTop,
          this.data.viewportHeight,
          {
            width: this.data.viewportWidth,
            pageIndex: this.data.pageIndex,
            highlightRole: this.highlightRole,
            selectedNote: this.selectedNote,
            uncertainMeasures: this.data.uncertainMeasures,
            playingMeasureIndex: this.data.playingMeasureIndex,
            loopRange: {
              enabled: this.data.loopEnabled, startIndex: this.data.loopStartIndex, endIndex: this.data.loopEndIndex,
              measureIndices: this.loopMeasureIndices,
            },
          },
        );
        this._scoreVisibleInfo = `${stat.pageNo}/${stat.pageCount} · ${stat.systemsDrawn || this.data.systemCount}`;
        if (updateInfo && this._scoreVisibleInfo !== this.data.visibleInfo) {
          this.setData({ visibleInfo: this._scoreVisibleInfo });
        }
        return;
      }
      const stat = renderVisible(
        this.ctx,
        this.legacyLayout,
        this.scrollTop,
        this.data.viewportHeight,
        { width: this.data.viewportWidth, highlightRole: this.highlightRole },
      );
      this._scoreVisibleInfo = stat.drawn + '/' + this.legacyLayout.systems.length;
      if (updateInfo && this._scoreVisibleInfo !== this.data.visibleInfo) {
        this.setData({ visibleInfo: this._scoreVisibleInfo });
      }
    } catch (err) {
      const ui = this.data.ui || (this.data.branding && this.data.branding.scorePage) || {};
      this.setFallback((ui.canvasFallback || '') + '（绘制失败：' + (err.message || String(err)) + '）');
    }
  },

  handleScroll(event) {
    if (this.data.pageMode !== 'scroll' || this.data.fallback || this.pageHidden) return;
    const next = clampScrollTop(event?.detail?.scrollTop, this.data.maxScrollTop);
    if (this._scrollView.isEcho(next) || this._scorePan.active || next === this.scrollTop) return;
    this.pauseScoreFollow();
    this.scrollTop = next;
    this.draw();
    this.syncScoreBrowse();
  },

  syncScoreBrowse(syncScroll = false, throttle = false) {
    if (this.data.fallback) return;
    const now = Date.now();
    if (throttle && now - (this._scoreBrowseUpdatedAt || 0) < 120) return;
    this._scoreBrowseUpdatedAt = now;
    const top = Math.round(this.scrollTop);
    const patch = { sliderTop: top, browseMeasure: visibleMeasureNumberAt(this.fullLayout, this.data.viewportWidth,
      top, this.scoreData?.measureNumbers[0] || '1') };
    if (this._scoreVisibleInfo !== undefined) patch.visibleInfo = this._scoreVisibleInfo;
    if (syncScroll) this._scrollView.write(top, patch);
    else this.setData(patch);
  },

  pauseScoreFollow() {
    if (this.data.autoFollow) this.setData({ autoFollow: false });
  },

  panScoreBy(dy) {
    this.scrollTop = clampScrollTop(this.scrollTop + dy, this.data.maxScrollTop);
    this.draw(false);
    this.syncScoreBrowse(false, true);
    return dy < 0 ? this.scrollTop === 0 : this.scrollTop >= this.data.maxScrollTop;
  },

  handleScoreTouchStart(event) {
    if (this.data.pageMode === 'scroll' && !this.data.fallback && !this.pageHidden) this._scorePan.start(event);
  },

  handleScoreTouchMove(event) { this._scorePan?.move(event); },

  handleScoreTouchEnd() {
    if (this._scorePan?.end()) this._suppressScoreTapUntil = Date.now() + 350;
  },

  handleScoreSliderChanging(event) {
    this._scorePan.cancel();
    this.pauseScoreFollow();
    this.scrollTop = clampScrollTop(event.detail.value, this.data.maxScrollTop);
    this.draw(false);
    this.syncScoreBrowse(false, true);
  },

  handleScoreSliderChange(event) {
    this.handleScoreSliderChanging(event);
    this.syncScoreBrowse(true);
  },

  handleJumpToPlaying() {
    this._scorePan.cancel();
    this.setData({ autoFollow: true });
    this.followScoreMeasure(this.data.playingMeasureIndex ?? this.data.startMeasureIndex, true);
  },

  handleViewChange(event) {
    const next = (event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.view) === 'staff'
      ? 'staff'
      : 'mixed';
    if (next === this.data.view) return;
    this.setData({ view: next, pageIndex: 0 });
    this.relayout();
  },

  handlePageModeToggle() {
    const next = this.data.pageMode === 'paged' ? 'scroll' : 'paged';
    this.scrollTop = 0;
    this.setData({ pageMode: next, pageIndex: 0, autoFollow: next === 'paged' || this.data.autoFollow });
    this.relayout();
  },

  handlePageStep(event) {
    const delta = Number((event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.delta) || 0);
    const maxIdx = Math.max(0, (this.data.pageCount || 1) - 1);
    const next = Math.max(0, Math.min(maxIdx, (this.data.pageIndex || 0) + delta));
    if (next === this.data.pageIndex) return;
    this.clearSelectedNote();
    this.scrollTop = 0;
    this.setData({ pageIndex: next });
    this.draw();
  },

  handlePartScopeToggle() {
    if (!this.fullSource?.choirReady) return;
    const next = this.data.partScope === 'source' ? 'choir' : 'source';
    try {
      this.fullSource = buildFullScoreSource(this.data.songId, {
        partScope: next, allowDraft: this.data.isDraft, solfegeMode: this.data.solfegeMode,
      });
      this.setData({ partScope: next, displayScope: 'all', pageIndex: 0 });
      this.relayout();
    } catch (err) { /* ignore */ }
  },

  handleSolfegeChange(event) {
    const mode = event?.currentTarget?.dataset?.mode;
    if (!this.scoreData || (mode !== 'movable' && mode !== 'fixed') || mode === this.data.solfegeMode) return;
    this.scoreData = buildScoreData(this.data.songId, {
      allowDraft: this.data.isDraft, allowUnmappedDraft: true, solfegeMode: mode,
    });
    if (this.fullSource) this.fullSource = { ...this.fullSource, solfegeMode: mode };
    this.setData({ solfegeMode: mode });
    this.relayout();
  },

  handleDisplayScopeToggle() {
    if (!this.data.choirReady) return;
    const displayScope = this.data.displayScope === 'single' ? 'all' : 'single';
    if (this.data.partScope === 'source') {
      this.fullSource = buildFullScoreSource(this.data.songId, {
        partScope: 'choir', allowDraft: this.data.isDraft, solfegeMode: this.data.solfegeMode,
      });
    }
    this.setData({ displayScope, partScope: 'choir', pageIndex: 0 });
    this.relayout();
  },

  handlePianoToggle() {
    if (!this.data.hasPiano) return;
    this.setData({ showPiano: !this.data.showPiano, pageIndex: 0 });
    this.relayout();
  },

  handleFontStep(event) {
    const delta = Number((event.currentTarget.dataset || {}).delta) || 0;
    const next = Math.min(FONT_MAX, Math.max(FONT_MIN, this.data.fontSize + delta));
    if (next === this.data.fontSize) return;
    this.setData({ fontSize: next });
    this.relayout();
  },

  handleRoleChange(event) {
    const index = Number(event.detail.value);
    const part = this.data.practiceParts[index];
    if (!part || index === this.data.practicePartIndex) return;
    this.highlightRole = part.role;
    this.setData({ practicePartIndex: index });
    if (this.data.displayScope === 'single') this.relayout();
    else this.draw();
    if (this.data.previewing) return this.startReference();
  },

  async handleScoreTap(event) {
    if (Date.now() < (this._suppressScoreTapUntil || 0)) return;
    const layout = this.fullLayout;
    if (!layout || this.pageHidden) return;
    try { this.referenceEngine?.ensureReady?.()?.catch?.(() => {}); }
    catch (_) { /* The note can still be selected when audio is unavailable. */ }
    const tapToken = (this.scoreTapToken || 0) + 1;
    this.scoreTapToken = tapToken;
    const { pageMode, pageIndex, viewportWidth, viewportHeight } = this.data;
    const scrollTop = this.scrollTop;
    const detail = event?.detail || event || {};
    let point = detail;
    if (!Number.isFinite(point.xPx) || !Number.isFinite(point.yPx)) {
      try {
        const [rect, scrollOffset] = await queryCanvasTapRect(this, '#score-canvas', event);
        point = resolveCanvasTapPoint(event, rect, viewportWidth, viewportHeight, scrollOffset);
      } catch (_) { return; }
    }
    if (!point) return;
    const { xPx, yPx } = point;
    if (tapToken !== this.scoreTapToken || xPx < 0 || xPx > viewportWidth || yPx < 0 || yPx > viewportHeight) return;
    const view = { pageMode, pageIndex, scrollTop, viewportWidth };
    const measure = findHitMeasureTarget(layout, point, view);
    if (measure && this.data.uncertainMeasures.includes(measure.measureIndex)) {
      const item = this.microItems.find((value) =>
        uncertainMeasureIndicesOf([value], this.microSourceDoc).includes(measure.measureIndex));
      if (item) {
        this.openMicroEdit(this.microItems.indexOf(item));
        return;
      }
    }
    const target = findHitNoteTarget(layout, point, { ...view, exactOnly: !!measure });
    const popupTop = yPx > viewportHeight / 2;
    if (!target) {
      this.clearSelectedNote();
      if (measure) this.setData({ selectedMeasure: { ...measure, popupTop } });
      this.draw();
      return;
    }
    const part = this.fullSource.doc.songs[0].parts[target.partIndex];
    this.selectedNote = target;
    this.setData({ selectedMeasure: null, selectedNote: {
      ...target,
      partLabel: target.isPiano ? this.data.ui.pianoName : part?.abbrev || part?.name || target.partId,
      popupTop,
    } });
    this.draw();
    return this.handleReplayNote();
  },

  async handleReplayNote() {
    const target = this.selectedNote;
    if (!target || this.pageHidden) return;
    if (this.data.previewing) this.stopReference();
    const token = (this.noteAudioToken || 0) + 1;
    this.noteAudioToken = token;
    this.ensureAudioPlayer();
    const engine = this.referenceEngine;
    const piano = this.referencePiano;
    try {
      const ready = engine.ensureReady();
      engine.stopTones?.();
      if (this.data.audioNotice) this.setData({ audioNotice: '' });
      if (await ready === false || token !== this.noteAudioToken) return;
      try {
        await piano.prepare([{ pitch: target.midi }]);
        if (token !== this.noteAudioToken) return;
        if (piano.playSingleNote(target.midi)) return;
      } catch (_) {
        if (token !== this.noteAudioToken) return;
      }
      if (!engine.available || !engine.playTone(target.midi, 0.45)) {
        this.setData({ audioNotice: this.data.ui.noteAudioUnavailable });
      }
    } catch (_) {
      if (token === this.noteAudioToken) this.setData({ audioNotice: this.data.ui.noteAudioUnavailable });
    }
  },

  clearSelectedNote() {
    this.scoreTapToken = (this.scoreTapToken || 0) + 1;
    this.noteAudioToken = (this.noteAudioToken || 0) + 1;
    this.referencePiano?.stopSingleNote?.();
    if (!this.data.previewing) this.referenceEngine?.stopTones?.();
    this.selectedNote = null;
    if (this.data.selectedNote || this.data.selectedMeasure) this.setData({ selectedNote: null, selectedMeasure: null });
  },

  handleNotePopupTap() {},

  handleCloseNote() {
    this.clearSelectedNote();
    this.draw();
  },

  handleReviewDraft() {
    this.handleCloseMicroEdit();
    const id = this.data.songId;
    if (id && id.startsWith('imp-')) wx.navigateTo({ url: '/pages/mapping/mapping?id=' + encodeURIComponent(id) });
  },

  updateMicroReview(model) {
    const stored = getOmr(model.id, model.revision);
    const sidecar = stored.data;
    this.microSidecar = sidecar;
    this.microRevision = model.revision;
    this.microItems = unresolvedItemsOf(model, sidecar);
    this.microSourceDoc = this.data.isDraft ? sourceDocOf(model) : null;
    this.setData({
      draftCount: Math.max(this.microItems.length, model.meta?.lowConfidenceCount || 0),
      uncertainMeasures: uncertainMeasureIndicesOf(this.microItems, this.microSourceDoc),
      canQuickConfirm: this.data.isDraft && !stored.stale && !this.microItems.length && canQuickConfirmMapping(model, sidecar),
    });
  },

  handleOpenNextMicroEdit() {
    this.openMicroEdit(0);
  },

  openMicroEdit(index) {
    const item = this.microItems?.[index];
    if (!item || !this.data.isDraft) return;
    this.clearSelectedNote();
    cleanupPageTempImages(this.cropSession);
    const measureIndex = uncertainMeasureIndicesOf([item], this.microSourceDoc)[0];
    const part = this.microSourceDoc.songs[0].parts.find((value) => value.id === item.partId) ||
      this.microSourceDoc.songs[0].parts[0];
    const described = describeMicroEditItem({ ...item, measureIndex,
      measureNumber: part?.measures[measureIndex]?.number ?? item.measureNumber }, this.isEn);
    const crop = computeCropRegion(item, this.microSidecar);
    crop.badge = this.data.ui.microPage + ' ' + (crop.pageIndex + 1) +
      (described.measureNumber ? ' · ' + described.measureNumber : '');
    const token = this.microCropToken = {};
    this.microEditGen = (this.microEditGen || 0) + 1;
    this.microIndex = index;
    this.setData({ activeMicroEdit: { ...described, counter: (index + 1) + ' / ' + this.microItems.length, badge: crop.badge },
      microNotice: '', microEditGen: this.microEditGen }, () => this.drawMicroCrop(crop, token));
  },

  drawMicroCrop(crop, token) {
    if (typeof wx.createSelectorQuery !== 'function') return;
    const current = () => this.microCropToken === token && !this.pageHidden;
    wx.createSelectorQuery().in(this).select('#omr-crop-canvas').fields({ node: true, size: true }).exec((result) => {
      const { node, width, height } = result?.[0] || {};
      if (!current() || typeof node?.getContext !== 'function' || !width || !height) return;
      const ratio = this.pixelRatio;
      node.width = Math.round(width * ratio);
      node.height = Math.round(height * ratio);
      const ctx = node.getContext('2d');
      if (!ctx) return;
      ctx.scale(ratio, ratio);
      renderCropSnippet(ctx, width, height, crop);
      const path = this.microSidecar?.sourcePdfPath;
      if (!path || !crop.hasCrop || !node.createImage || /^(staffomr|outlineomr)$/.test(this.microSidecar.engine)) return;
      const loadImage = (bytes) => {
        if (!current()) return;
        try {
          const page = extractVerifiedCropPage(bytes, crop.pageNumber, crop.pixelWidth, crop.pixelHeight);
          if (!page || page.bytes.length > 15 * 1024 * 1024) return;
          const image = node.createImage();
          image.onload = () => {
            if (current() && Math.abs(image.width / crop.pixelWidth - 1) <= 0.02 &&
                Math.abs(image.height / crop.pixelHeight - 1) <= 0.02) renderCropSnippet(ctx, width, height, crop, image);
          };
          image.onerror = () => {};
          image.src = savePageTempImage(this.cropSession, crop.pageNumber, page.kind === 'jpeg' ? 'jpg' : 'png', page.bytes);
        } catch (_) { /* 已绘出谱表上下文 */ }
      };
      try {
        const fs = wx.getFileSystemManager();
        if (fs.readFile) fs.readFile({ filePath: path, success: ({ data }) => loadImage(data) });
        else loadImage(fs.readFileSync(path));
      } catch (_) { /* 已绘出谱表上下文 */ }
    });
  },

  handleCloseMicroEdit() {
    this.microCropToken = null;
    if (this.cropSession) cleanupPageTempImages(this.cropSession);
    if (this.data.activeMicroEdit) this.setData({ activeMicroEdit: null });
  },

  handleNextMicroEdit() {
    if (this.data.activeMicroEdit && this.microItems.length) {
      this.openMicroEdit((this.microIndex + 1) % this.microItems.length);
    }
  },

  handleMicroEditAction(event) {
    const id = this.data.activeMicroEdit?.id;
    const { itemId, gen, type, delta, choice, bpm } = event.currentTarget.dataset;
    if (!id || !this.data.isDraft || itemId !== id || Number(gen) !== this.microEditGen || this._applyingMicroEdit) return;
    this._applyingMicroEdit = true;
    try {
      const model = loadScoreRecord(this.data.songId);
      if (model.revision !== this.microRevision) throw new Error('Stale review view');
      const result = applyMicroEdit(model, this.microSidecar, id, { type, delta: Number(delta), choice, bpm: Number(bpm) });
      const index = this.microIndex;
      this.commitMicroEdit(result);
      if (result.remainingCount) this.openMicroEdit(index % result.remainingCount);
    } catch (error) {
      this.handleMicroEditFailure(error);
    } finally {
      this._applyingMicroEdit = false;
    }
  },

  handleQuickConfirmDraft() {
    if (!this.data.isDraft || this._applyingMicroEdit) return;
    this._applyingMicroEdit = true;
    try {
      const model = loadScoreRecord(this.data.songId);
      const sidecar = getOmr(model.id, model.revision);
      const result = sidecar.stale ? null : applyQuickConfirmMapping(model, sidecar.data);
      if (result?.ok) this.commitMicroEdit(result);
      else this.handleReviewDraft();
    } catch (error) {
      this.handleMicroEditFailure(error);
    } finally {
      this._applyingMicroEdit = false;
    }
  },

  prepareMicroEditView(model, isDraft) {
    const { songId, partScope, solfegeMode } = this.data;
    const options = { partScope, allowDraft: isDraft, allowUnmappedDraft: true, solfegeMode };
    const scoreData = buildScoreData(songId, options, model);
    const fullSource = buildFullScoreSource(songId, options, model);
    const practiceParts = scoreData.roles.filter((part) => part.notes.length).map(({ role, label }) => ({ role, label }));
    const practicePartIndex = Math.max(0, practiceParts.findIndex((part) => part.role === this.highlightRole));
    const highlightRole = practiceParts[practicePartIndex]?.role || '';
    const legacy = this.layoutLegacyView(scoreData, highlightRole);
    const full = this.layoutFullView(fullSource, highlightRole);
    return { scoreData, fullSource, practiceParts, practicePartIndex, highlightRole, legacy, full };
  },

  commitMicroEdit(result) {
    const prepared = this.prepareMicroEditView(result.model, !result.unlockedExport);
    putSong(result.model, result.sidecar);
    this.refreshAfterMicroEdit(result, prepared);
  },

  handleMicroEditFailure(error) {
    if (error.code === 'SONG_ROLLBACK_FAILED') {
      this.handleCloseMicroEdit();
      this.clearSelectedNote();
      this.stopReference();
      try {
        const model = loadScoreRecord(this.data.songId);
        const unlockedExport = model.meta?.reviewStatus === 'confirmed' && !isUnconfirmedUnisonDraft(model);
        const remainingCount = unresolvedItemsOf(model, getOmr(model.id, model.revision).data).length;
        this.refreshAfterMicroEdit({ model, unlockedExport, remainingCount }, this.prepareMicroEditView(model, !unlockedExport));
      } catch (_) {
        this.pdfViewVersion++;
        this.scoreData = this.fullSource = this.fullLayout = this.legacyLayout = null;
        this.setData({ isDraft: true, fallback: true, fallbackSystems: [], choirReady: false,
          canQuickConfirm: false, exportedPdfPath: '', layoutNotice: this.data.ui.scoreUnavailable });
        this.refreshNotice();
      }
    }
    this.setData({ microNotice: this.data.ui.microFailed });
  },

  refreshAfterMicroEdit(result, prepared) {
    this.handleCloseMicroEdit();
    this.clearSelectedNote();
    this.stopReference();
    this.unisonDraft = isUnconfirmedUnisonDraft(result.model);
    const isDraft = !result.unlockedExport;
    const { ui } = this.data;
    this.setData({ isDraft, exportedPdfPath: '', exportNotice: '' });
    this.lastExportedPdfPath = '';
    this.updateMicroReview(result.model);
    this.setData({ microNotice: result.unlockedExport ? ui.microUnlocked
      : result.remainingCount ? '' : this.data.canQuickConfirm ? ui.microDone : ui.microNeedsMapping });
    try {
      this.scoreData = prepared.scoreData;
      this.fullSource = prepared.fullSource;
      const { practiceParts, practicePartIndex } = prepared;
      this.highlightRole = prepared.highlightRole;
      this.setData({ practiceParts, practicePartIndex, choirReady: this.scoreData.choirReady,
        partScope: this.fullSource.partScope, hasExtraParts: this.fullSource.hasExtraParts, hasPiano: this.fullSource.hasPiano });
      this.relayout(prepared);
    } catch (_) {
      this.pdfViewVersion++;
      this.scoreData = this.fullSource = this.fullLayout = this.legacyLayout = null;
      this.setData({ fallback: true, fallbackSystems: [], choirReady: false, layoutNotice: ui.scoreUnavailable });
      this.refreshNotice();
    }
  },

  ensureAudioPlayer() {
    if (!this.referenceEngine?.available) {
      this.referenceEngine = createAudioEngine();
      this.referencePiano = createPianoPlayer(this.referenceEngine);
    }
  },

  handleReference() {
    return this.handlePreviewToggle();
  },

  handleMixChange(event) {
    const mode = event?.currentTarget?.dataset?.mode;
    if (!MIX_MODES.includes(mode)) return;
    if (mode === 'piano' && !this.data.hasPiano) {
      this.setData({ audioNotice: this.data.ui.pianoUnavailable });
      return;
    }
    this.mixModeSelected = true;
    if (mode === this.data.mixMode) return;
    this.setData({ mixMode: mode, audioNotice: '' });
    if (this.data.previewing) return this.startReference();
  },

  handlePlayFromSelectedMeasure() {
    const selection = this.data.selectedNote || this.data.selectedMeasure;
    if (!selection) return;
    const startMeasureIndex = selection.measureIndex;
    this.startMeasureChosen = true;
    const inside = this.data.loopEnabled && this.loopMeasureIndices?.has(startMeasureIndex);
    this._scorePan.cancel();
    this.setData({ startMeasureIndex, startMeasureNumber: selection.measureNumber, loopEnabled: inside, autoFollow: true });
    return this.startReference(true);
  },

  handleResetStartMeasure() {
    this.startMeasureChosen = false;
    this._scorePan.cancel();
    this.setData({ startMeasureIndex: 0, startMeasureNumber: this.scoreData.measureNumbers[0] || '1',
      loopEnabled: false, autoFollow: true });
    if (this.data.previewing) return this.startReference();
    this.draw();
  },

  updateLoop(startIndex, endIndex, enabled) {
    const range = normalizeLoopRange(this.data.measureCount, startIndex, endIndex, enabled && endIndex != null);
    const numbers = this.scoreData.measureNumbers;
    this.setData({
      loopEnabled: range.enabled,
      loopStartIndex: startIndex == null ? null : range.startIndex,
      loopEndIndex: endIndex == null ? null : range.endIndex,
      loopStartMeasure: startIndex == null ? null : numbers[range.startIndex],
      loopEndMeasure: endIndex == null ? null : numbers[range.endIndex],
    });
    this.loopMeasureIndices = new Set();
    if (range.enabled) {
      try {
        const measures = this.scoreData.measures ?? buildSourcePlayback(loadScoreRecord(this.scoreData.songId), 1).measures;
        this.loopMeasureIndices = this.referenceRange(measures).measureIndices;
      } catch (err) {
        this.setData({ audioNotice: err.code === 'SCORE_UNSUPPORTED_NAVIGATION'
          ? this.data.ui.unsupportedNavigation : this.data.ui.referenceUnavailable });
      }
    }
    if (this.data.previewing) return this.startReference();
    this.draw();
  },

  handleSetLoopA() {
    const selection = this.data.selectedNote || this.data.selectedMeasure;
    if (!selection) return;
    const start = selection.measureIndex;
    const end = this.data.loopEndIndex;
    return this.updateLoop(start, end == null ? null : Math.max(start, end), this.data.loopEnabled);
  },

  handleSetLoopB() {
    const selection = this.data.selectedNote || this.data.selectedMeasure;
    if (!selection) return;
    return this.updateLoop(this.data.loopStartIndex ?? 0, selection.measureIndex, true);
  },

  handleToggleLoop() {
    const { loopStartIndex, loopEndIndex, loopEnabled } = this.data;
    if (loopStartIndex == null || loopEndIndex == null) return;
    return this.updateLoop(loopStartIndex, loopEndIndex, !loopEnabled);
  },

  handleClearLoop() {
    return this.updateLoop(null, null, false);
  },

  handlePreviewToggle() {
    if (this.data.previewing) return this.stopReference();
    return this.startReference();
  },

  referenceRange(measures) {
    // A printed bar may occur several times. Use the first A and first reachable B.
    const occurrenceOf = (sourceIndex, from = 0) => sourceIndex == null ? -1 : measures.findIndex(
      (measure, index) => index >= from && measure.measure === sourceIndex + 1);
    const startMeasureIndex = this.startMeasureChosen || this.data.startMeasureIndex > 0
      ? occurrenceOf(this.data.startMeasureIndex) : 0;
    const startIndex = occurrenceOf(this.data.loopStartIndex);
    const endIndex = occurrenceOf(this.data.loopEndIndex, startIndex);
    const measureIndices = new Set(startIndex >= 0 && endIndex >= 0
      ? measures.slice(startIndex, endIndex + 1).map((measure) => measure.measure - 1) : []);
    return {
      startMeasureIndex, measureIndices,
      loop: { enabled: this.data.loopEnabled, startIndex, endIndex },
      available: this.data.loopEnabled ? startIndex >= 0 && endIndex >= 0 : !!measures[startMeasureIndex],
    };
  },

  async startReference(fromSelection = false) {
    if (this.pageHidden || !this.scoreData) return;
    this.stopReference();
    this.clearSelectedNote();
    const token = this.referenceToken;
    const current = () => token === this.referenceToken && !this.pageHidden;
    this.ensureAudioPlayer();
    const engine = this.referenceEngine;
    const piano = this.referencePiano;
    try {
      const ready = engine.ensureReady();
      this.setData({ previewing: true, audioNotice: '' });
      const readyResult = await ready;
      if (!current()) return;
      if (readyResult === false) {
        this.stopReference();
        return;
      }
      if (!engine.available) throw new Error('WebAudio unavailable');
      const model = loadScoreRecord(this.scoreData.songId);
      const bpmDefault = this.scoreData.bpmDefault ?? model.meta.bpmDefault;
      const speed = this.bpm === null ? 1 : speedForBpm(bpmDefault, clampPracticeBpm(bpmDefault, this.bpm));
      const score = !this.data.choirReady ? buildSourcePlayback(model, speed)
        : speed === 1 ? this.scoreData : buildScoreData(model.id, { speed, allowDraft: this.data.isDraft });
      const accompanimentPlan = buildAccompanimentPlan(model, speed);
      const { measures } = score;
      const range = this.referenceRange(measures);
      this.loopMeasureIndices = range.measureIndices;
      if (!range.available) {
        this.stopReference();
        this.setData({ audioNotice: this.data.ui.playbackRangeUnavailable });
        return;
      }
      const options = {
        rolePlans: score.roles, accompanimentPlan, mixMode: this.data.mixMode,
        activeRole: this.highlightRole || score.roles[0]?.role,
        measures, ...range,
        totalDurationSeconds: Math.max(score.durationSeconds, accompanimentPlan?.durationSeconds ?? 0),
      };
      const mix = buildMixSchedule(options);
      if (mix.pianoUnavailable || !mix.hasPlayableNotes) {
        this.stopReference();
        this.setData({ audioNotice: mix.pianoUnavailable ? this.data.ui.pianoUnavailable : this.data.ui.playbackRangeUnavailable });
        return;
      }
      const { window } = mix;
      if (!window.windowDurationSeconds) throw new Error('Empty playback window');
      const selectedIndex = measures.findIndex((measure, index) => index >= window.startIndex &&
        index <= window.endIndex && measure.measure === this.data.startMeasureIndex + 1);
      const first = fromSelection && window.looping && selectedIndex > window.startIndex
        ? buildMixSchedule({ ...options, loop: { ...range.loop, startIndex: selectedIndex } })
        : mix;
      let useSynth = !piano?.supported();
      if (!useSynth) {
        try {
          await piano.ensureLoaded(mix.events.map(({ note }) => note));
        } catch (error) {
          if (!current()) return;
          if (!engine.available) throw error;
          useSynth = true;
        }
      }
      if (!current()) return;

      const at = engine.now() + 0.1;
      const firstWindow = first.window;
      const firstEnd = at + firstWindow.windowDurationSeconds;
      this.referenceFeed = createPreviewFeed(engine, piano, mix, at, {
        lookaheadSeconds: 1.5, pollMs: 80, firstEvents: first.events, firstWindow, useSynth,
        onError: () => {
          if (!current()) return;
          this.stopReference();
          this.setData({ audioNotice: this.data.ui.referenceUnavailable });
        },
      });
      this.referenceFeed.start();
      if (!current()) return;
      if (useSynth) this.setData({ audioNotice: this.data.ui.previewFallback });
      const tick = () => {
        if (!current()) return;
        const now = engine.now();
        const seconds = now < firstEnd || !window.looping
          ? firstWindow.windowStartSeconds + Math.max(0, now - at)
          : window.windowStartSeconds + (now - firstEnd) % window.windowDurationSeconds;
        const index = Math.min(window.endIndex, findMeasureIndexAtSeconds(measures, seconds));
        this.showPlayingMeasure(measures[index]?.measure - 1);
      };
      tick();
      this.referenceTickTimer = setInterval(tick, 100);
      if (!window.looping) {
        this.referenceTimer = setTimeout(() => {
          if (current()) this.stopReference();
        }, Math.max(4, (firstEnd + RELEASE - engine.now()) * 1000));
      }
    } catch (err) {
      if (!current()) return;
      this.stopReference();
      this.setData({ audioNotice: err.code === 'SCORE_UNSUPPORTED_NAVIGATION'
        ? this.data.ui.unsupportedNavigation : this.data.ui.referenceUnavailable });
    }
  },

  pageOfMeasure(index) {
    return this.fullLayout?.measureHitTargets?.findIndex((targets) =>
      targets.some((target) => target.measureIndex === index)) ?? -1;
  },

  showPlayingMeasure(index) {
    if (!Number.isInteger(index) || index === this.data.playingMeasureIndex) return;
    this.setData({ playingMeasureIndex: index, playingMeasureNumber: this.scoreData.measureNumbers[index] || String(index + 1) });
    if (this.data.autoFollow) this.followScoreMeasure(index);
    else this.draw(!this._scorePan.active);
  },

  followScoreMeasure(index, force = false) {
    let scrollChanged = false;
    if (this.data.pageMode === 'paged') {
      const pageIndex = this.pageOfMeasure(index);
      if (pageIndex >= 0 && pageIndex !== this.data.pageIndex) this.setData({ pageIndex });
    } else {
      const target = this.fullLayout?.measureHitTargets[0]?.find((hit) => hit.measureIndex === index);
      if (target) {
        const y = target.yPt * this.data.viewportWidth / this.fullLayout.pages[0].widthPt;
        if (force || y < this.scrollTop + 24 || y > this.scrollTop + this.data.viewportHeight - 90) {
          const top = clampScrollTop(Math.round(y - 24), this.data.maxScrollTop);
          scrollChanged = this.scrollTop !== top;
          this.scrollTop = top;
        }
      }
    }
    this.draw();
    if (force || scrollChanged) this.syncScoreBrowse(true);
  },

  stopReference() {
    this.referenceToken = (this.referenceToken || 0) + 1;
    this.referenceFeed?.stop();
    this.referenceFeed = null;
    if (this.referenceTimer != null) clearTimeout(this.referenceTimer);
    if (this.referenceTickTimer != null) clearInterval(this.referenceTickTimer);
    this.referenceTimer = null;
    this.referenceTickTimer = null;
    this.referencePiano?.stopAll();
    this.referenceEngine?.stopTones?.();
    if (this.data.previewing || this.data.playingMeasureIndex != null) {
      const patch = { previewing: false, playingMeasureIndex: null, playingMeasureNumber: null };
      if (this.data.ui?.previewFallback && this.data.audioNotice === this.data.ui.previewFallback) {
        patch.audioNotice = '';
      }
      this.setData(patch);
      this.draw();
    }
  },

  onHide() {
    this.pageHidden = true;
    this._scorePan?.cancel();
    this._scrollView?.cancel();
    this._canvasQueryToken = (this._canvasQueryToken || 0) + 1;
    this.handleCloseMicroEdit();
    this.handleCloseNote();
    this.stopReference();
    this.referenceEngine?.pause();
  },

  onShow() {
    this.pageHidden = false;
    if (this.data.fallback) return;
    if (this.ctx) this.draw();
    else if (this._viewReady) this.initCanvas();
  },

  onUnload() {
    this.pageHidden = true;
    this._scorePan?.cancel();
    this._scrollView?.cancel();
    this._canvasQueryToken = (this._canvasQueryToken || 0) + 1;
    this.handleCloseMicroEdit();
    this.clearSelectedNote();
    this.pdfViewVersion++;
    this.stopReference();
    this.referenceEngine?.close();
  },

  blockDraftPdf() {
    const ui = this.data.ui || ZH_UI;
    if (this.data.isDraft !== false || this.fullSource?.isDraft || this.fullSource?.choirReady === false) {
      this.setData({ exportNotice: ui.draftExportBlocked });
      return true;
    }
    try {
      const model = loadScoreRecord(this.data.songId);
      assertConfirmedScoreModel(model);
      const sidecar = getOmr(model.id, model.revision);
      if (sidecar.stale || sidecar.data?.hasAmbiguity || unresolvedItemsOf(model, sidecar.data).length) {
        throw new Error(ui.draftExportBlocked);
      }
      if (this.fullSource && (model.revision !== this.fullSource.revision ||
          JSON.stringify(model.mapping) !== JSON.stringify(this.fullSource.mapping))) {
        throw new Error(ui.pendingMapping);
      }
      return false;
    } catch (error) {
      this.setData({ exportNotice: (ui.exportFailed || '') + (error.message || ui.scoreUnavailable || '') });
      return true;
    }
  },

  async handleExportPdf() {
    if (this.blockDraftPdf()) return null;
    if (this.data.exporting) return null;
    const ui = this.data.ui || ZH_UI;
    if (!this.fullSource) {
      this.setData({ exportNotice: (ui.exportFailed || '') + (ui.pendingMapping || '无法读取谱面') });
      return null;
    }
    this.setData({ exporting: true, exportNotice: ui.exportingPdf || '正在生成 PDF…' });
    const version = this.pdfViewVersion;
    const { solfegeMode, displayScope, showPiano, partScope } = this.data;
    const isCurrentView = () => version === this.pdfViewVersion &&
      solfegeMode === this.data.solfegeMode && displayScope === this.data.displayScope &&
      showPiano === this.data.showPiano && partScope === this.data.partScope;
    let blockedBeforeWrite = false;
    try {
      const res = await exportScorePdf(this.fullSource, {
        ...this.scoreViewOptions(),
        saveToFile: true,
        beforeWrite: () => {
          if (!isCurrentView()) return false;
          blockedBeforeWrite = this.blockDraftPdf();
          return !blockedBeforeWrite;
        },
      });
      if (!isCurrentView()) {
        this.setData({ exporting: false, exportNotice: '' });
        return null;
      }
      if (this.blockDraftPdf()) {
        this.setData({ exporting: false });
        return null;
      }
      this.lastExportedPdfPath = res.filePath || '';
      this.setData({
        exporting: false,
        exportedPdfPath: this.lastExportedPdfPath,
        exportNotice: `${ui.exportSuccess || ''}${this.lastExportedPdfPath} (${res.pageCount})`,
      });
      return res;
    } catch (err) {
      if (blockedBeforeWrite) {
        this.setData({ exporting: false });
        return null;
      }
      if (!isCurrentView()) {
        this.setData({ exporting: false, exportNotice: '' });
        return null;
      }
      const msg = err && err.code === 'SCORE_PDF_NO_FS'
        ? (ui.exportNoFs || err.message)
        : (ui.exportFailed || '') + (err ? err.message || String(err) : '');
      this.setData({ exporting: false, exportNotice: msg });
      return null;
    }
  },

  handleOpenPdf() {
    if (this.blockDraftPdf()) return;
    const ui = this.data.ui || ZH_UI;
    const filePath = this.lastExportedPdfPath || this.data.exportedPdfPath;
    if (!filePath) return;
    if (typeof wx !== 'undefined' && typeof wx.openDocument === 'function') {
      wx.openDocument({
        filePath,
        fileType: 'pdf',
        showMenu: true,
        success: () => { this.setData({ exportNotice: ui.exportOpened || filePath }); },
        fail: (err) => { this.setData({ exportNotice: (ui.exportFailed || '') + (err && err.errMsg ? err.errMsg : '') }); },
      });
    } else {
      this.setData({ exportNotice: `${ui.exportSuccess || ''}${filePath}` });
    }
  },

  handleSharePdf() {
    if (this.blockDraftPdf()) return;
    const ui = this.data.ui || ZH_UI;
    const filePath = this.lastExportedPdfPath || this.data.exportedPdfPath;
    if (!filePath) return;
    if (typeof wx !== 'undefined' && typeof wx.shareFileMessage === 'function') {
      wx.shareFileMessage({
        filePath,
        success: () => { this.setData({ exportNotice: ui.exportShared || filePath }); },
        fail: (err) => { this.setData({ exportNotice: (ui.exportFailed || '') + (err && err.errMsg ? err.errMsg : '') }); },
      });
    } else {
      this.handleOpenPdf();
    }
  },

  handlePractice() {
    if (!this.data.choirReady) return;
    if (this.data.fromPractice) {
      this.stopReference();
      wx.navigateBack();
      return;
    }
    const part = this.data.practiceParts[this.data.practicePartIndex];
    if (!part || !this.scoreData) return;
    const range = this.referenceRange(this.scoreData.measures);
    if (!range.available) {
      this.setData({ audioNotice: this.data.ui.playbackRangeUnavailable });
      return;
    }
    let url = '/pages/practice/practice?songId=' + this.scoreData.songId + '&role=' + part.role
      + '&solfegeMode=' + this.data.solfegeMode
      + '&displayScope=' + this.data.displayScope
      + '&includePiano=' + (this.data.hasPiano && this.data.showPiano ? '1' : '0');
    if (this.bpm !== null) {
      url += '&bpm=' + encodeURIComponent(String(this.bpm));
    }
    // Keep the original practice entry and its solo default for untouched
    // a cappella scores. Forward any explicit choice or configured playback.
    if (this.data.hasPiano || this.mixModeSelected || this.bpm !== null ||
        this.data.startMeasureIndex > 0 || this.data.loopEnabled) {
      url += '&mixMode=' + this.data.mixMode;
    }
    if (this.data.startMeasureIndex > 0) url += '&startMeasure=' + (this.data.startMeasureIndex + 1);
    if (this.data.loopEnabled) {
      const { loop } = range;
      url += '&loopA=' + (loop.startIndex + 1) + '&loopB=' + (loop.endIndex + 1);
    }
    if (this.data.isDraft) url += '&draft=1';
    this.stopReference();
    wx.navigateTo({ url });
  },
});
