const app = getApp();
const { songFromMusicXml, confirmMapping } = require('../../utils/songmodel.js');
const { getSong, putSong } = require('../../utils/songstore.js');
const { unpackChoirProject } = require('../../vendor/performance.js');
const { getSync, loadAsync } = require('../../utils/subpkg.js');
const omrstore = require('../../utils/omrstore.js');
const { mergePageText } = require('../../utils/i18n-fallback.js');
const { isCloudOmrAvailable } = require('../../utils/cloud-config.js');

const PDF_MODULE = ['subpackages/omr/utils/pdfimage.js'];
const CLOUD_OMR_MODULE = ['subpackages/omr/utils/cloud-omr.js'];
const MXL_MODULE = ['subpackages/omr/import-mxl.js'];
const MXL_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** PDF 提取的护栏：避免大文件在手机上把内存打爆（超出只取前 N 张并提示）。 */
const PDF_MAX_FILE_BYTES = 50 * 1024 * 1024;
const PDF_MAX_PAGES = 30;
const PDF_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

Page({
    data: {
        branding: null,
        i18n: null,
        busy: false,
        stageText: '',
        errorText: '',
        cloudAvailable: false,
        offline: false,
        cloudBusy: false,
        cloudNotice: '',
        cloudErrorDetail: '',
        showAdvancedImport: false,
        showSinglePages: false,
        unsupported: false,
        // 扫描版 PDF 索引出的页元信息（多页时按需单页解码，或整本进五线谱识别）
        pdfPages: [],
        pdfTotalCount: 0,
        pdfKey: '',
        pdfTruncated: false,
        resumeCheckpoint: null,
    },

    onLoad(options) {
        const branding = app.globalData.branding || {};
        this.setData({
            branding,
            i18n: mergePageText(branding, 'importPage'),
            cloudAvailable: isCloudOmrAvailable(),
            offline: options?.offline === '1',
            unsupported: typeof wx.chooseMessageFile !== 'function'
                || typeof wx.getFileSystemManager !== 'function',
        });
        this.applyPendingImportOptions();
        this.refreshResumeCheckpoint();
        try { wx.setNavigationBarTitle({ title: (branding.importPage || {}).title || '导入谱子' }); } catch (err) { /* 忽略 */ }
    },

    onShow() {
        this.applyPendingImportOptions();
        this.refreshResumeCheckpoint();
    },

    refreshResumeCheckpoint() {
        const cp = omrstore.getCloudOmrCheckpoint ? omrstore.getCloudOmrCheckpoint() : null;
        if (!cp) {
            if (this.data.resumeCheckpoint) this.setData({ resumeCheckpoint: null });
            return null;
        }
        const summary = {
            jobId: cp.jobId,
            title: cp.title || '未命名 PDF',
            filePath: cp.filePath,
            fileSize: cp.fileSize || 0,
            fileID: cp.fileID,
            mode: cp.mode || null,
            pageCount: cp.pageCount || 0,
            doneCount: Object.keys(cp.scannedPages || {}).length,
            updatedAt: cp.updatedAt,
        };
        this.setData({ resumeCheckpoint: summary });
        return summary;
    },

    cancelRemoteCloudJob(jobId) {
        if (!jobId || !this.data.cloudAvailable) return Promise.resolve();
        const mod = getSync('cloud-omr', CLOUD_OMR_MODULE);
        const loader = mod
            ? Promise.resolve(mod)
            : loadAsync('cloud-omr', () => require.async('../../subpackages/omr/utils/cloud-omr.js'), CLOUD_OMR_MODULE);
        return loader
            .then((cloudOmr) => (typeof cloudOmr?.cancelOmrJob === 'function' ? cloudOmr.cancelOmrJob({ jobId }) : null))
            .catch(() => {});
    },

    applyPendingImportOptions() {
        const options = app.globalData.pendingImportOptions;
        if (!options) return;
        delete app.globalData.pendingImportOptions;
        if (options.offline !== undefined) this.handleOfflineChange({ detail: { value: options.offline === '1' } });
    },

    setUpdaterBusy(active) {
        const currentApp = (typeof getApp === 'function' && getApp()) || app;
        const updater = currentApp && (currentApp.updater || currentApp.globalData?.updater);
        if (active) {
            updater?.setBusyTask?.('importing');
        } else {
            updater?.clearBusyTask?.('importing');
        }
    },

    onUnload() {
        this.unloaded = true;
        if (this.cloudJob) this.cloudJob.signal.aborted = true;
        this.cloudJob = null;
        this.setUpdaterBusy(false);
    },

    handleOpenOmr() {
        if (this.data.busy) return;
        wx.navigateTo({ url: '/subpackages/omr/omr/omr' });
    },

    handleToggleAdvancedImport() {
        this.setData({ showAdvancedImport: !this.data.showAdvancedImport });
    },

    handleToggleSinglePages() {
        this.setData({ showSinglePages: !this.data.showSinglePages });
    },

    handleOfflineChange(event) {
        const offline = !!event.detail.value;
        const pending = this.cloudJob;
        this.setData({ offline, cloudErrorDetail: '' });
        if (!offline || !pending) return;
        this.handleCancelCloud();
        this.setData({ busy: true, cloudNotice: '' });
        this.readAndExtractPdf(pending.file);
    },

    handleCancelCloud() {
        const job = this.cloudJob;
        if (!job) {
            this.setData({ cloudErrorDetail: '' });
            return;
        }
        job.signal.aborted = true;
        this.cloudJob = null;
        if (job.jobId) {
            if (omrstore.clearCloudOmrCheckpoint) omrstore.clearCloudOmrCheckpoint(job.jobId);
            this.cancelRemoteCloudJob(job.jobId);
        }
        this.setData({
            cloudBusy: false,
            busy: false,
            stageText: '',
            resumeCheckpoint: null,
            cloudNotice: (this.data.i18n && this.data.i18n.cloudCancelled) || '已取消云端识谱',
            cloudErrorDetail: '',
        });
        this.setUpdaterBusy(false);
    },

    handleDiscardCheckpoint() {
        if (this.data.cloudBusy) return this.handleCancelCloud();
        const cp = omrstore.getCloudOmrCheckpoint ? omrstore.getCloudOmrCheckpoint() : this.data.resumeCheckpoint;
        if (omrstore.clearCloudOmrCheckpoint) omrstore.clearCloudOmrCheckpoint(cp?.jobId);
        if (cp?.jobId) this.cancelRemoteCloudJob(cp.jobId);
        this.setData({
            resumeCheckpoint: null,
            cloudNotice: (this.data.i18n && this.data.i18n.cloudCancelled) || '已取消云端识谱',
            cloudErrorDetail: '',
            errorText: '',
        });
    },

    async handleResumeCloud() {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        if (this.data.busy) return;
        const cp = omrstore.getCloudOmrCheckpoint ? omrstore.getCloudOmrCheckpoint() : null;
        if (!cp) {
            this.setData({ resumeCheckpoint: null, cloudNotice: text.resumeStaleNotice || '' });
            return;
        }
        const job = {
            file: { path: cp.filePath, name: (cp.title || 'score') + '.pdf', size: cp.fileSize || 0 },
            jobId: cp.jobId,
            signal: { aborted: false },
        };
        this.cloudJob = job;
        this.setUpdaterBusy(true);
        this.setData({
            busy: true,
            cloudBusy: true,
            errorText: '',
            cloudNotice: '',
            cloudErrorDetail: '',
            stageText: (text.cloudStages && text.cloudStages.resume) || '正在恢复识谱进度…',
        });
        try {
            const { runCloudPdfOmr } = await loadAsync('cloud-omr',
                () => require.async('../../subpackages/omr/utils/cloud-omr.js'), CLOUD_OMR_MODULE);
            if (this.cloudJob !== job) return;
            const outcome = await runCloudPdfOmr({
                filePath: cp.filePath,
                fileSize: cp.fileSize || 0,
                title: cp.title || '',
                resumeCheckpoint: cp,
                signal: job.signal,
                onJobStart: ({ jobId }) => { job.jobId = jobId; },
                onProgress: ({ stage, done, total }) => {
                    if (this.cloudJob !== job) return;
                    const label = (text.cloudStages && text.cloudStages[stage]) || '正在识别…';
                    this.setData({ stageText: total > 0 ? label + ' ' + done + '/' + total : label });
                },
            });
            if (this.cloudJob !== job) return;
            this.finishCloudOmrSuccess(job.file, outcome);
        } catch (err) {
            if (this.cloudJob !== job) return;
            const message = err?.message || err?.errMsg || String(err || '');
            const cloudErrorDetail = [err?.code, message].filter(Boolean).join(': ').trim().slice(0, 160);
            const stale = ['OMR_JOB_CANCELLED', 'OMR_JOB_EXPIRED', 'OMR_JOB_NOT_FOUND', 'PDF_INPUT_MISMATCH'].includes(err?.code);
            this.refreshResumeCheckpoint();
            this.setData({
                busy: false,
                cloudBusy: false,
                stageText: '',
                errorText: stale ? (text.resumeStaleNotice || message) : '',
                cloudNotice: stale ? '' : (text.resumeFailedNotice || '恢复云端识谱失败，已完成页进度已保留，可稍后继续。'),
                cloudErrorDetail,
            });
        } finally {
            if (this.cloudJob === job) this.cloudJob = null;
            this.setUpdaterBusy(false);
        }
    },

    handleChoose() {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        if (this.data.busy) return;
        if (this.data.unsupported) {
            this.setData({ errorText: text.unsupported || '', cloudErrorDetail: '' });
            return;
        }
        this.setData({ busy: true, errorText: '', cloudNotice: '', cloudErrorDetail: '', stageText: text.reading || '' });
        wx.chooseMessageFile({
            count: 1,
            type: 'file',
            extension: ['musicxml', 'xml', 'mxl', 'dolcechoir', 'pdf'],
            success: (res) => {
                const file = res.tempFiles && res.tempFiles[0];
                if (!file) {
                    this.setData({ busy: false, stageText: '', errorText: text.noFile || '' });
                    return;
                }
                if (/\.mxl$/i.test(file.name || '')) {
                    this.readAndImportMxl(file);
                    return;
                }
                if (/\.pdf$/i.test(file.name || '')) {
                    this.readPdf(file);
                    return;
                }
                if (/\.dolcechoir$/i.test(file.name || '')) {
                    this.readAndUnpackProject(file);
                    return;
                }
                this.readAndParse(file);
            },
            fail: () => {
                this.setData({ busy: false, stageText: '', errorText: '' }); // 用户取消不视为错误
            },
        });
    },

    async readPdf(file) {
        this.setData({ cloudErrorDetail: '' });
        this.setUpdaterBusy(true);
        if (!this.data.cloudAvailable || this.data.offline || (file.size && file.size > PDF_MAX_FILE_BYTES)) {
            return this.readAndExtractPdf(file);
        }
        const text = this.data.i18n;
        if (this.data.pdfKey) omrstore.clearPendingPdf(this.data.pdfKey);
        this.pdfBytes = null;
        this.pdfPageDescs = null;
        const job = { file, jobId: '', signal: { aborted: false } };
        this.cloudJob = job;
        this.setData({
            busy: true, cloudBusy: true, errorText: '', cloudNotice: '', showSinglePages: false,
            pdfPages: [], pdfKey: '', pdfTotalCount: 0, pdfTruncated: false, resumeCheckpoint: null,
        });
        let delegatedToLocal = false;
        try {
            const { runCloudPdfOmr } = await loadAsync('cloud-omr',
                () => require.async('../../subpackages/omr/utils/cloud-omr.js'), CLOUD_OMR_MODULE);
            if (this.cloudJob !== job) return;
            const outcome = await runCloudPdfOmr({
                filePath: file.path,
                fileSize: file.size || 0,
                title: (file.name || '').replace(/\.pdf$/i, ''),
                signal: job.signal,
                onJobStart: ({ jobId }) => { job.jobId = jobId; },
                onProgress: ({ stage, done, total }) => {
                    if (this.cloudJob !== job) return;
                    const label = (text.cloudStages && text.cloudStages[stage]) || '正在识别…';
                    this.setData({ stageText: total > 0 ? label + ' ' + done + '/' + total : label });
                },
            });
            if (this.cloudJob !== job) return;
            this.finishCloudOmrSuccess(file, outcome);
        } catch (err) {
            if (this.cloudJob !== job || job.signal.aborted) return;
            if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn('[cloud-omr]', err);
            this.refreshResumeCheckpoint();
            const message = err?.message || err?.errMsg || String(err || '');
            const cloudErrorDetail = [err?.code, message].filter(Boolean).join(': ').trim().slice(0, 160);
            this.setData({ cloudBusy: false, cloudNotice: text.cloudFallback, cloudErrorDetail });
            delegatedToLocal = true;
            return this.readAndExtractPdf(file);
        } finally {
            if (this.cloudJob === job) this.cloudJob = null;
            if (!delegatedToLocal) this.setUpdaterBusy(false);
        }
    },

    finishCloudOmrSuccess(file, { model, mode, omrSidecar }) {
        const previous = getSong(model.id);
        const alreadyConfirmed = previous?.revision === model.revision
            && !previous.hasAmbiguity && !previous.meta?.hasAmbiguity && previous.meta?.reviewStatus !== 'draft'
            && (previous.meta?.lowConfidenceCount ?? 0) === 0
            && previous.mapping?.revision === model.revision && previous.mapping?.bindings?.length === 4
            && previous.mapping.bindings.every((binding) => binding.confirmed === true);
        const previousOmr = omrstore.getOmr(model.id).data;
        const cachedPath = omrstore.cacheSourcePdf(file, model.id);
        const changedPdf = cachedPath !== (previousOmr?.sourcePdfPath || '');
        const previouslyEdited = previous && previous.revision !== model.revision && (!cachedPath || !changedPdf);
        if (previouslyEdited) {
            if (!cachedPath && previousOmr?.revision === previous.revision && previousOmr.sourcePdfPath) {
                putSong(previous, { ...previousOmr, sourcePdfPath: '' });
            }
        } else {
            try {
                const sidecar = { ...omrSidecar, mode, sourcePdfPath: cachedPath };
                if (alreadyConfirmed) {
                    putSong(previous, { ...sidecar, confirmed: true, mappingConfirmed: true,
                        hasAmbiguity: false, ambiguities: previous.meta?.reviewItems || [] });
                } else putSong(model, sidecar);
            } catch (error) {
                if (changedPdf && cachedPath) omrstore.removeSourcePdf(cachedPath);
                throw error;
            }
        }
        this.setData({ busy: false, cloudBusy: false, stageText: '', resumeCheckpoint: null });
        this.setUpdaterBusy(false);
        const id = encodeURIComponent(model.id);
        const isDraft = previouslyEdited ? previous.meta?.reviewStatus === 'draft' : !alreadyConfirmed;
        wx.redirectTo({ url: '/subpackages/score/workbench/workbench?mode=view&songId=' + id + (isDraft ? '&draft=1' : '') });
    },

    readAndParse(file) {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        this.setUpdaterBusy(true);
        try {
            let xml;
            try {
                xml = wx.getFileSystemManager().readFileSync(file.path, 'utf8');
            } catch (err) {
                this.setData({ busy: false, stageText: '', errorText: (text.fileFailed || '') + '：' + (err.errMsg || err.message || err) });
                return;
            }
            this.setData({ stageText: text.parsing || '' });
            let model;
            try {
                model = songFromMusicXml(xml, { fallbackTitle: (file.name || '').replace(/\.(musicxml|xml)$/i, ''), source: 'musicxml' });
            } catch (err) {
                this.setData({ busy: false, stageText: '', errorText: (text.parseFailed || '') + '：' + (err.message || err) });
                return;
            }
            try {
                putSong(model);
            } catch (err) {
                this.setData({ busy: false, stageText: '', errorText: (text.fileFailed || '') + '：' + (err.message || err) });
                return;
            }
            this.setData({ busy: false, stageText: text.ok || '' });
            wx.redirectTo({ url: '/subpackages/omr/mapping/mapping?id=' + model.id });
        } finally {
            this.setUpdaterBusy(false);
        }
    },

    /**
     * 扫描版 PDF：轻量索引页树与内嵌位图元信息（零提前解压），
     * 单页自动提取后进入识谱页；多页支持全本五线谱识别或按需单页识别。
     * 矢量谱面 / 加密 / 不支持的压缩格式一律如实报错，不落库、不跳转。
     */
    readAndExtractPdf(file) {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        this.setUpdaterBusy(true);
        if (file.size && file.size > PDF_MAX_FILE_BYTES) {
            this.setData({ busy: false, stageText: '', errorText: text.pdfFileTooLarge || '' });
            this.setUpdaterBusy(false);
            return;
        }
        const pdfModule = getSync('pdfimage', PDF_MODULE);
        if (pdfModule) return this.extractPdf(file, pdfModule);
        this.setData({ stageText: text.pdfExtracting || text.pdfParsing || '' });
        return loadAsync('pdfimage', () => require.async('../../subpackages/omr/utils/pdfimage.js'), PDF_MODULE)
            .then((pdfimage) => {
                if (!this.unloaded) this.extractPdf(file, pdfimage);
                else this.setUpdaterBusy(false);
            }, (err) => {
                if (!this.unloaded) this.setData({ busy: false, stageText: '', errorText: (text.pdfUnsupported || '') + '：' + (err.message || err) });
                this.setUpdaterBusy(false);
            });
    },

    extractPdf(file, { inspectPdfPages }) {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        let rawBuf;
        try {
            rawBuf = wx.getFileSystemManager().readFileSync(file.path); // 不传 encoding：返回 ArrayBuffer
        } catch (err) {
            this.setData({ busy: false, stageText: '', errorText: (text.fileFailed || '') + '：' + (err.errMsg || err.message || err) });
            this.setUpdaterBusy(false);
            return;
        }
        const pdfBytes = new Uint8Array(rawBuf);
        this.setData({ stageText: text.pdfExtracting || text.pdfParsing || '', errorText: '', showSinglePages: false, pdfPages: [], pdfTotalCount: 0, pdfKey: '' });
        let info;
        try {
            info = inspectPdfPages(pdfBytes);
        } catch (err) {
            const map = {
                PDF_ENCRYPTED: text.pdfEncrypted || '',
                PDF_NOT_PDF: text.pdfNotPdf || '',
                PDF_NO_IMAGE: text.pdfNoImage || '',
            };
            const message = map[err && err.code]
                || (text.pdfUnsupported || '') + (err && err.message ? '：' + err.message : '：' + String(err));
            this.setData({ busy: false, stageText: '', errorText: message });
            this.setUpdaterBusy(false);
            return;
        }

        const title = (file.name || '').replace(/\.pdf$/i, '') || 'PDF 识谱导入曲';
        this.pdfBytes = pdfBytes;
        this.pdfPageDescs = info.pages;
        this.pdfTitle = title;

        if (info.pages.length === 1) {
            this.openPdfPage(0);
            return;
        }

        const pending = omrstore.setPendingPdf({
            filePath: file.path,
            fileName: file.name || '',
            title,
            pageCount: info.pageCount,
            pages: info.pages.slice(0, PDF_MAX_PAGES).map((p) => ({
                index: p.index,
                pageNumber: p.pageNumber,
                w: p.width,
                h: p.height,
                kind: p.displayKind === 'jpeg' ? 'JPEG' : 'PNG',
            })),
        });

        const pages = info.pages.slice(0, PDF_MAX_PAGES).map((img, i) => ({
            index: i,
            pageNumber: img.pageNumber || (i + 1),
            w: img.width,
            h: img.height,
            kind: img.displayKind === 'jpeg' ? 'JPEG' : 'PNG',
        }));
        this.setData({
            busy: false,
            stageText: '',
            pdfPages: pages,
            pdfTotalCount: info.pageCount,
            pdfKey: pending.key,
            pdfTruncated: info.pages.length > PDF_MAX_PAGES,
            errorText: info.skipped.length ? (text.pdfSkippedPrefix || '') + info.skipped.length + (text.pdfSkippedSuffix || '') : '',
        });
        this.setUpdaterBusy(false);
    },

    /** 按需仅解码并写出选中的那一页图片，进入识谱校对页。 */
    openPdfPage(index) {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        const desc = this.pdfPageDescs && this.pdfPageDescs[index];
        if (!desc || !this.pdfBytes) {
            this.setUpdaterBusy(false);
            return;
        }
        let img;
        try {
            const { extractPageImage } = getSync('pdfimage', PDF_MODULE);
            img = extractPageImage(this.pdfBytes, desc);
        } catch (err) {
            const msg = err && err.code === 'PDF_IMAGE_TOO_LARGE'
                ? (text.pdfImageTooLarge || '')
                : (text.pdfUnsupported || '') + '：' + (err.message || err);
            this.setData({ busy: false, stageText: '', errorText: msg });
            this.setUpdaterBusy(false);
            return;
        }
        if (img.bytes.length > PDF_MAX_IMAGE_BYTES) {
            this.setData({ busy: false, stageText: '', errorText: text.pdfImageTooLarge || '' });
            this.setUpdaterBusy(false);
            return;
        }
        const ext = img.kind === 'jpeg' ? 'jpg' : 'png';
        const filePath = wx.env.USER_DATA_PATH + '/pdf-page-' + Date.now() + '-' + index + '.' + ext;
        try {
            wx.getFileSystemManager().writeFileSync(filePath, img.bytes.slice().buffer, 'binary');
        } catch (err) {
            this.setData({ busy: false, stageText: '', errorText: (text.fileFailed || '') + '：' + (err.errMsg || err.message || err) });
            this.setUpdaterBusy(false);
            return;
        }
        const title = encodeURIComponent(this.pdfTitle || '');
        if (this.data.pdfKey) omrstore.clearPendingPdf(this.data.pdfKey);
        this.pdfBytes = null;
        this.pdfPageDescs = null;
        this.setData({ busy: false, stageText: '', showSinglePages: false, pdfPages: [], pdfTotalCount: 0, pdfKey: '', pdfTruncated: false });
        this.setUpdaterBusy(false);
        wx.redirectTo({
            url: '/subpackages/omr/omr/omr?imagePath=' + encodeURIComponent(filePath) + '&title=' + title,
        });
    },

    handlePdfPageTap(e) {
        if (this.data.busy) return;
        this.openPdfPage(Number(e.currentTarget.dataset.index));
    },

    /** 全本扫描版 PDF 五线谱识别：只传轻量 pdfKey 到识谱页，按页流式解码识别。 */
    handlePdfFullStaffTap() {
        if (this.data.busy || !this.data.pdfKey) return;
        const pdfKey = encodeURIComponent(this.data.pdfKey);
        const title = encodeURIComponent(this.pdfTitle || '');
        this.pdfBytes = null;
        this.pdfPageDescs = null;
        this.setData({ busy: false, stageText: '', showSinglePages: false, pdfPages: [], pdfTotalCount: 0, pdfKey: '', pdfTruncated: false });
        wx.redirectTo({
            url: '/subpackages/omr/omr/omr?mode=staff&pdfKey=' + pdfKey + '&title=' + title,
        });
    },

    readAndImportMxl(file) {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        this.setUpdaterBusy(true);
        if (file.size && file.size > MXL_MAX_FILE_BYTES) {
            this.setData({ busy: false, stageText: '', errorText: text.mxlTooLarge || text.mxlFailed || '' });
            this.setUpdaterBusy(false);
            return Promise.resolve();
        }
        const mxlModule = getSync('import-mxl', MXL_MODULE);
        if (mxlModule) {
            this.importMxlWithModule(file, mxlModule);
            return Promise.resolve();
        }
        this.setData({ stageText: text.mxlParsing || text.parsing || '' });
        return loadAsync('import-mxl', () => require.async('../../subpackages/omr/import-mxl.js'), MXL_MODULE)
            .then((mod) => {
                if (!this.unloaded) this.importMxlWithModule(file, mod);
                else this.setUpdaterBusy(false);
            }, (err) => {
                if (!this.unloaded) {
                    this.setData({ busy: false, stageText: '', errorText: (text.mxlFailed || text.parseFailed || '') + '：' + (err.message || err) });
                }
                this.setUpdaterBusy(false);
            });
    },

    importMxlWithModule(file, { importMxlBytes }) {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        try {
            let rawBuf;
            try {
                rawBuf = wx.getFileSystemManager().readFileSync(file.path);
            } catch (err) {
                this.setData({ busy: false, stageText: '', errorText: (text.fileFailed || '') + '：' + (err.errMsg || err.message || err) });
                return;
            }
            const bytes = new Uint8Array(rawBuf);
            if (bytes.byteLength > MXL_MAX_FILE_BYTES) {
                this.setData({ busy: false, stageText: '', errorText: text.mxlTooLarge || text.mxlFailed || '' });
                return;
            }
            this.setData({ stageText: text.mxlParsing || text.parsing || '' });
            let imported;
            try {
                imported = importMxlBytes(bytes, {
                    fallbackTitle: (file.name || '').replace(/\.mxl$/i, ''),
                });
            } catch (err) {
                const prefix = (err && (err.code === 'XML_XXE_FORBIDDEN' || err.code === 'MXL_XXE_FORBIDDEN'))
                    ? (text.parseFailed || '')
                    : (text.mxlFailed || text.parseFailed || '');
                this.setData({ busy: false, stageText: '', errorText: prefix + '：' + (err.message || err) });
                return;
            }
            const { model } = imported;
            try {
                putSong(model);
            } catch (err) {
                this.setData({ busy: false, stageText: '', errorText: (text.fileFailed || '') + '：' + (err.message || err) });
                return;
            }
            const isDraft = Boolean(model.hasAmbiguity || model.meta?.hasAmbiguity || model.meta?.reviewStatus === 'draft');
            this.setData({ busy: false, stageText: text.ok || '' });
            if (isDraft) {
                wx.redirectTo({ url: '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(model.id) + '&draft=1' });
            } else {
                wx.redirectTo({ url: '/subpackages/omr/mapping/mapping?id=' + encodeURIComponent(model.id) });
            }
        } finally {
            this.setUpdaterBusy(false);
        }
    },

    readAndUnpackProject(file) {
        const text = this.data.i18n || (this.data.branding && this.data.branding.importPage) || {};
        this.setUpdaterBusy(true);
        if (file.size && file.size > 100 * 1024 * 1024) {
            this.setData({ busy: false, stageText: '', errorText: text.projectFailed || '' });
            this.setUpdaterBusy(false);
            return;
        }
        const fs = wx.getFileSystemManager();
        let bytes;
        try {
            bytes = fs.readFileSync(file.path);
        } catch (err) {
            this.setData({ busy: false, stageText: '', errorText: (text.fileFailed || '') + '：' + (err.errMsg || err.message || err) });
            this.setUpdaterBusy(false);
            return;
        }
        this.setData({ stageText: text.projectParsing || text.parsing || '' });
        unpackChoirProject(new Uint8Array(bytes)).then((project) => {
            try {
                let model;
                try {
                    model = songFromMusicXml(project.sourceXml, {
                        fallbackTitle: (file.name || '').replace(/\.dolcechoir$/i, ''),
                        source: 'dolcechoir',
                    });
                } catch (err) {
                    this.setData({ busy: false, stageText: '', errorText: (text.parseFailed || '') + '：' + (err.message || err) });
                    return;
                }
                const isDraft = Boolean(model.hasAmbiguity || model.meta?.hasAmbiguity || model.meta?.reviewStatus === 'draft');
                const confirmed = !isDraft && project.mapping && project.mapping.bindings
                    && project.mapping.bindings.every((b) => b.confirmed);
                let stored = model;
                if (confirmed) {
                    try {
                        stored = confirmMapping(model, project.mapping.bindings);
                    } catch (err) {
                        this.setData({ busy: false, stageText: '', errorText: (text.projectFailed || '') + '：' + (err.message || err) });
                        return;
                    }
                }
                try {
                    putSong(stored);
                } catch (err) {
                    this.setData({ busy: false, stageText: '', errorText: (text.fileFailed || '') + '：' + (err.message || err) });
                    return;
                }
                if (confirmed) {
                    this.setData({ busy: false, stageText: text.okConfirmed || text.ok || '' });
                    app.globalData.pendingSelectSongId = stored.id;
                    wx.switchTab({ url: '/pages/select/select' });
                } else if (isDraft) {
                    this.setData({ busy: false, stageText: text.ok || '' });
                    wx.redirectTo({ url: '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(model.id) + '&draft=1' });
                } else {
                    this.setData({ busy: false, stageText: text.ok || '' });
                    wx.redirectTo({ url: '/subpackages/omr/mapping/mapping?id=' + model.id });
                }
            } finally {
                this.setUpdaterBusy(false);
            }
        }, (err) => {
            this.setData({ busy: false, stageText: '', errorText: (text.projectFailed || '') + '：' + (err.message || err) });
            this.setUpdaterBusy(false);
        });
    },
});
