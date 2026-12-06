const app = getApp();
const { SONGS } = require('../../data/songs.js');
const { listSongs, getSong } = require('../../utils/songstore.js');
const cloudLibrary = require('../../utils/cloud-library.js');
const defaultBranding = require('../../config/branding.js');

const DEFAULT_SELECT_ZH = {
    title: '选择曲目与声部',
    songSection: '曲目',
    importedSection: '导入的曲目',
    partSection: '声部',
    startPractice: '进入练唱',
    pendingMapping: '待确认声部',
    ambiguityBadge: '待校对歧义',
    ambiguityBlocked: '这首谱面仍有未解决的识谱或分部歧义，请先完成校对确认，暂不能打开总谱或进入练唱。',
    importEntry: '导入谱子（MusicXML）',
    omrEntry: '拍照 / 选图识谱',
    scoreEntry: '看四声部混排谱面',
    measureUnit: '小节',
    assumedSuffix: '（假定）',
    pianoBadge: '含钢琴伴奏',
    draftBadge: '草稿',
    reviewParts: '核对声部',
    parts: [
        { id: 'S', name: '女高音 S', hint: '旋律最高声部' },
        { id: 'A', name: '女低音 A', hint: '女声内声部' },
        { id: 'T', name: '男高音 T', hint: '男声内声部' },
        { id: 'B', name: '男低音 B', hint: '最低声部' },
    ],
};

const DEFAULT_SELECT_EN = {
    title: 'Select Song & Part',
    songSection: 'Songs',
    importedSection: 'Imported Scores',
    partSection: 'Voice Part',
    startPractice: 'Start Practice',
    pendingMapping: 'Confirm Parts',
    ambiguityBadge: 'Needs Review',
    ambiguityBlocked: 'This score still has unresolved OMR or voice-assignment ambiguities. Resolve them before viewing or practicing.',
    importEntry: 'Import Score (MusicXML)',
    omrEntry: 'Scan / Photo OMR',
    scoreEntry: 'View Full SATB Score',
    measureUnit: 'measures',
    assumedSuffix: ' (assumed)',
    pianoBadge: 'Piano accompaniment',
    draftBadge: 'Draft',
    reviewParts: 'Review parts',
    parts: [
        { id: 'S', name: 'Soprano S', hint: 'Highest melody part' },
        { id: 'A', name: 'Alto A', hint: 'Lower treble part' },
        { id: 'T', name: 'Tenor T', hint: 'Upper bass/tenor part' },
        { id: 'B', name: 'Bass B', hint: 'Lowest part' },
    ],
};

function isUnconfirmedUnisonDraft(model) {
    const bindings = model && model.mapping && model.mapping.bindings;
    if (!Array.isArray(bindings) || !bindings.some((b) => b && b.allowUnison === true)
        || bindings.every((b) => b && b.confirmed === true)) return false;
    const lanes = new Set(bindings.filter(Boolean).map((b) => JSON.stringify([b.partId, b.staff, b.voice])));
    return lanes.size < 4;
}

function isEnglishLocale() {
    try {
        const info = typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null;
        return !!(info && /^en(?:$|[-_])/i.test(info.language || ''));
    } catch (err) {
        return false;
    }
}

function resolveSelectBranding() {
    const raw = (app && app.globalData && app.globalData.branding) || {};
    const en = isEnglishLocale();
    const rawSelect = raw.select || {};
    const rawEnSelect = (raw.en && raw.en.select) || {};
    const select = {};
    for (const k of Object.keys(DEFAULT_SELECT_ZH)) {
        if (k === 'parts') continue;
        if (en) {
            if (rawEnSelect[k]) select[k] = rawEnSelect[k];
            else if (rawSelect[k] && rawSelect[k] !== DEFAULT_SELECT_ZH[k]) select[k] = rawSelect[k];
            else select[k] = DEFAULT_SELECT_EN[k];
        } else {
            select[k] = rawSelect[k] || DEFAULT_SELECT_ZH[k];
        }
    }
    if (en) {
        select.parts = rawEnSelect.parts || DEFAULT_SELECT_EN.parts;
    } else {
        select.parts = rawSelect.parts || DEFAULT_SELECT_ZH.parts;
    }
    select.cloud = en ? rawEnSelect.cloud || defaultBranding.en.select.cloud : rawSelect.cloud || defaultBranding.select.cloud;
    return { ...raw, select };
}

Page({
    data: {
        branding: null,
        songs: [],
        importedSongs: [],
        parts: [],
        selectedSongId: '',
        selectedPartId: '',
        notice: '',
        cloudOpen: false,
        cloudBusy: false,
        cloudLoaded: false,
        cloudNotice: '',
        curatedScores: [],
        cloudBackups: [],
    },

    onLoad(options) {
        const branding = resolveSelectBranding();
        const first = SONGS[0];
        const parts = (branding.select && branding.select.parts) || [];
        this.requestedSongId = this.consumePendingSongId() || options?.songId;
        this.setData({
            branding,
            songs: isEnglishLocale() ? SONGS.map((song) => ({
                ...song, title: song.titleEn || song.title, subtitle: song.subtitleEn || song.subtitle,
            })) : SONGS,
            parts,
            selectedSongId: this.requestedSongId && getSong(this.requestedSongId)
                ? this.requestedSongId : first?.id || '',
            selectedPartId: parts[0] ? parts[0].id : '',
            notice: '',
        });
        try {
            wx.setNavigationBarTitle({ title: branding.select.title });
        } catch (err) {
            /* 部分宿主不支持动态标题 */
        }
    },

    consumePendingSongId() {
        const id = app.globalData.pendingSelectSongId;
        delete app.globalData.pendingSelectSongId;
        return id;
    },

    onShow() {
        // 导入/确认声部后返回时刷新导入曲列表
        const branding = this.data.branding || resolveSelectBranding();
        const selectText = branding.select || DEFAULT_SELECT_ZH;
        let imported = [];
        try { imported = listSongs(); } catch (err) { imported = []; }
        const requestedId = this.consumePendingSongId() || this.requestedSongId;
        this.requestedSongId = undefined;
        this.setData({
            importedSongs: imported.map((m) => {
                const meta = m.meta || {};
                const ambiguous = Boolean(m.hasAmbiguity || meta.hasAmbiguity);
                const stale = Boolean(
                    m.revision && m.mapping && m.mapping.revision && m.mapping.revision !== m.revision,
                );
                const bindings = m.mapping && Array.isArray(m.mapping.bindings) ? m.mapping.bindings : null;
                const unconfirmed = Boolean(
                    m.mapping
                    && (!bindings
                        || (bindings.length > 0 && bindings.some((b) => !b || b.confirmed !== true))
                        || (m.revision && bindings.length !== 4)),
                );
                const pending = !m.mapping || stale || unconfirmed;
                const cloudDraft = meta.reviewStatus === 'draft';
                const hasDraftBindings = Boolean(
                    !stale && Array.isArray(bindings) && bindings.length === 4 && bindings.every(Boolean),
                );
                const unisonDraft = isUnconfirmedUnisonDraft(m);
                const omrDraft = Boolean(m.source === 'omr' && hasDraftBindings && unconfirmed);
                const isDraft = (cloudDraft || omrDraft) && !stale;
                const hasPlayableNotes = typeof m.xml !== 'string' || /<pitch\b/i.test(m.xml);
                const bpmText = meta.bpmDefault !== undefined ? meta.bpmDefault : 90;
                return {
                    id: m.id,
                    title: m.title,
                    subtitle: (meta.measureCount || '?') + ' ' + selectText.measureUnit + ' · ' + bpmText + ' BPM'
                        + (meta.bpmAssumed ? selectText.assumedSuffix : ''),
                    pending,
                    ambiguous,
                    cloudDraft,
                    hasDraftBindings,
                    unisonDraft,
                    hasPlayableNotes,
                    isDraft,
                };
            }),
            selectedSongId: imported.some((model) => model.id === requestedId) || SONGS.some((song) => song.id === requestedId)
                ? requestedId : this.data.selectedSongId,
            notice: '',
        });
    },

    handleSongTap(event) {
        this.setData({ selectedSongId: event.currentTarget.dataset.id, notice: '' });
    },

    handlePartTap(event) {
        this.setData({ selectedPartId: event.currentTarget.dataset.id });
    },

    handleImport() {
        wx.switchTab({ url: '/pages/import/import' });
    },

    handleOmr() {
        wx.navigateTo({ url: '/subpackages/omr/omr/omr' });
    },

    handleToggleCloudPanel() {
        const cloudOpen = !this.data.cloudOpen;
        this.setData({ cloudOpen });
        if (cloudOpen && !this.data.cloudLoaded) return this.handleRefreshCloudLibrary();
    },

    async handleRefreshCloudLibrary() {
        if (this.data.cloudBusy) return;
        const text = this.data.branding.select.cloud;
        this.setData({ cloudBusy: true, cloudNotice: '' });
        const [curated, personal] = await Promise.allSettled([cloudLibrary.listCuratedScores(), cloudLibrary.listCloudUserScores()]);
        this.setData({
            cloudBusy: false,
            cloudLoaded: curated.status === 'fulfilled' && personal.status === 'fulfilled',
            cloudNotice: curated.status === 'rejected' || personal.status === 'rejected' ? text.offline : '',
            curatedScores: curated.status === 'fulfilled' ? curated.value.map((item) => ({
                ...item, displayTitle: isEnglishLocale() ? item.titleEn || item.title : item.title,
            })) : this.data.curatedScores,
            cloudBackups: personal.status === 'fulfilled' ? personal.value : this.data.cloudBackups,
        });
    },

    async runCloudAction(work, successKey, refreshBackups = false) {
        if (this.data.cloudBusy) return;
        const text = this.data.branding.select.cloud;
        this.setData({ cloudBusy: true, cloudNotice: '' });
        try {
            const result = await work();
            const model = result?.model || result;
            if (model?.id) {
                this.requestedSongId = model.id;
                this.onShow();
            }
            this.setData({ cloudNotice: text[result?.restoredAsCopy ? 'restoredCopy' : successKey] });
            if (refreshBackups) {
                try { this.setData({ cloudBackups: await cloudLibrary.listCloudUserScores() }); } catch (_) {
                    this.setData({ cloudNotice: text[successKey] + ' ' + text.offline });
                }
            }
        } catch (error) {
            const message = {
                LIBRARY_AUDIO_FORBIDDEN: text.audioForbidden,
                LIBRARY_SCORE_TOO_LARGE: text.tooLarge,
                LIBRARY_COLLECTION_MISSING: text.collectionMissing,
                LIBRARY_INVALID_SCORE: text.invalid,
                LIBRARY_INVALID_XML: text.invalid,
                LIBRARY_REVISION_MISMATCH: text.invalid,
            }[error?.code] || text.offline;
            this.setData({ cloudNotice: message });
        } finally {
            this.setData({ cloudBusy: false });
        }
    },

    handleDownloadCurated(event) {
        const item = this.data.curatedScores.find(({ id }) => id === event.currentTarget.dataset.id);
        if (item) return this.runCloudAction(() => cloudLibrary.downloadCuratedScore(item), 'downloaded');
    },

    handleRestoreCloudScore(event) {
        const id = event.currentTarget.dataset.id;
        return this.runCloudAction(() => cloudLibrary.restoreCloudUserScore(id), 'restored');
    },

    handleDeleteCloudScore(event) {
        const id = event.currentTarget.dataset.id;
        return this.runCloudAction(() => cloudLibrary.deleteCloudUserScore(id), 'deleted', true);
    },

    handleSyncCloudScore(event) {
        const model = getSong(event.currentTarget.dataset.id);
        if (model) return this.runCloudAction(() => cloudLibrary.syncLocalScoreToCloud(model), 'synced', true);
    },

    handleReviewParts(event) {
        wx.navigateTo({ url: '/subpackages/omr/mapping/mapping?id=' + encodeURIComponent(event.currentTarget.dataset.id) });
    },

    /** 混排总谱与试听练唱：已有可用声部绑定的 OMR 草稿可直接进工作台试听/练唱；缺映射或零音符才拦截。 */
    handleScore() {
        const { selectedSongId, importedSongs } = this.data;
        if (!selectedSongId) return;
        const imported = importedSongs.find((s) => s.id === selectedSongId);
        if (imported && imported.ambiguous && (!imported.isDraft || !imported.hasPlayableNotes)) {
            const selectText = (this.data.branding && this.data.branding.select) || DEFAULT_SELECT_ZH;
            this.setData({ notice: selectText.ambiguityBlocked });
            return;
        }
        if (imported && (imported.pending || imported.cloudDraft) && !imported.isDraft) {
            wx.navigateTo({ url: '/subpackages/omr/mapping/mapping?id=' + selectedSongId });
            return;
        }
        wx.navigateTo({ url: '/subpackages/score/workbench/workbench?mode=view&songId=' + selectedSongId + (imported?.isDraft ? '&draft=1' : '') });
    },

    handleStart() {
        const { selectedSongId, selectedPartId, importedSongs } = this.data;
        if (!selectedSongId || !selectedPartId) return;
        const imported = importedSongs.find((s) => s.id === selectedSongId);
        if (imported && imported.ambiguous && (!imported.isDraft || !imported.hasPlayableNotes)) {
            const selectText = (this.data.branding && this.data.branding.select) || DEFAULT_SELECT_ZH;
            this.setData({ notice: selectText.ambiguityBlocked });
            return;
        }
        if (imported && ((imported.pending || imported.cloudDraft) && !imported.isDraft
            || imported.isDraft && (!imported.hasDraftBindings || imported.unisonDraft || !getSong(imported.id)?.mapping))) {
            // 未确认声部或未成四声部：先去映射页
            wx.navigateTo({ url: '/subpackages/omr/mapping/mapping?id=' + selectedSongId });
            return;
        }
        wx.navigateTo({
            url: '/subpackages/score/workbench/workbench?mode=practice&songId=' + selectedSongId + '&role=' + selectedPartId
                + (imported?.isDraft ? '&draft=1' : ''),
        });
    },
});
