const app = getApp();
const { SONGS } = require('../../data/songs.js');
const {
    listSongs, getSong, removeSong, renameSong, togglePinSong, canForwardAndBackup, normalizeSongRights,
} = require('../../utils/songstore.js');
const cloudConfig = require('../../utils/cloud-config.js');
const cloudLibrary = require('../../utils/cloud-library.js');
const { getUserProfile } = require('../../utils/user-profile.js');
const defaultBranding = require('../../config/branding.js');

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
    const baseSelect = defaultBranding.select;
    const baseEnSelect = defaultBranding.en.select;
    const rawSelect = raw.select || {};
    const rawEnSelect = (raw.en && raw.en.select) || {};

    const select = {};
    const keys = new Set([...Object.keys(baseSelect), ...Object.keys(rawSelect)]);
    for (const k of keys) {
        if (k === 'parts' || k === 'cloud') continue;
        if (en) {
            if (rawEnSelect[k]) select[k] = rawEnSelect[k];
            else if (rawSelect[k] && rawSelect[k] !== baseSelect[k]) select[k] = rawSelect[k];
            else select[k] = baseEnSelect[k] ?? baseSelect[k];
        } else {
            select[k] = rawSelect[k] ?? baseSelect[k];
        }
    }
    select.parts = en ? (rawEnSelect.parts || baseEnSelect.parts) : (rawSelect.parts || baseSelect.parts);
    select.cloud = en
        ? { ...baseEnSelect.cloud, ...(rawEnSelect.cloud || {}) }
        : { ...baseSelect.cloud, ...(rawSelect.cloud || {}) };
    return { ...raw, select };
}

function matchesSearch(item, query) {
    if (!query) return true;
    const haystack = `${item.title || ''} ${item.subtitle || ''} ${item.sourceBadge || ''}`.toLowerCase();
    return haystack.includes(query);
}

function sortImportedModels(models) {
    return models
        .map((model, idx) => ({ model, idx }))
        .sort((a, b) => {
            const pa = Number.isFinite(a.model.pinnedAt) && a.model.pinnedAt > 0 ? a.model.pinnedAt : 0;
            const pb = Number.isFinite(b.model.pinnedAt) && b.model.pinnedAt > 0 ? b.model.pinnedAt : 0;
            if (pa !== pb) return pb - pa;
            return a.idx - b.idx;
        })
        .map((entry) => entry.model);
}

function isConfirmedForShare(model) {
    if (!model) return false;
    const meta = model.meta || {};
    if (meta.reviewStatus === 'draft' || model.hasAmbiguity || meta.hasAmbiguity) return false;
    const bindings = model.mapping?.bindings;
    if (!Array.isArray(bindings) || bindings.length !== 4 || !bindings.every((b) => b && b.confirmed === true)) {
        return false;
    }
    return canForwardAndBackup(model);
}

Page({
    data: {
        branding: null,
        songs: [],
        importedSongs: [],
        filteredSongs: [],
        filteredChoirSongs: [],
        filteredMySongs: [],
        parts: [],
        selectedSongId: '',
        selectedPartId: '',
        searchQuery: '',
        notice: '',
        choirEnabled: false,
        shareEnabled: false,
        activeShare: null,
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
        const profile = getUserProfile();
        const preferredPart = profile && parts.some((p) => p.id === profile.defaultPart)
            ? profile.defaultPart
            : '';
        this._userSelectedPart = false;
        const baseSongs = isEnglishLocale() ? SONGS.map((song) => ({
            ...song, title: song.titleEn || song.title, subtitle: song.subtitleEn || song.subtitle,
        })) : SONGS;
        this.requestedSongId = this.consumePendingSongId() || options?.songId;
        this.setData({
            branding,
            songs: baseSongs,
            filteredSongs: baseSongs,
            parts,
            selectedSongId: this.requestedSongId && getSong(this.requestedSongId)
                ? this.requestedSongId : first?.id || '',
            selectedPartId: preferredPart || (parts[0] ? parts[0].id : ''),
            choirEnabled: cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE,
            shareEnabled: cloudConfig.TIER_MODE !== 'tier3' && !!cloudConfig.ENABLE_CLOUD_SHARE,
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

    buildImportedItem(m, selectText) {
        const meta = m.meta || {};
        const rights = normalizeSongRights(m);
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
        const isPinned = Number.isFinite(m.pinnedAt) && m.pinnedAt > 0;
        const isChoir = rights.licenseSource === 'choir_authorized' || rights.visibility === 'choir_only';
        const isShareReadonly = rights.visibility === 'share_readonly';
        const isCuratedDownload = rights.visibility === 'public_curated';
        const sourceBadge = isChoir
            ? selectText.choirBadge
            : (isShareReadonly ? selectText.shareBadge : '');
        return {
            id: m.id,
            title: m.title,
            subtitle: (meta.measureCount || '?') + ' ' + selectText.measureUnit + ' · ' + bpmText
                + (selectText.bpmUnit ? ' ' + selectText.bpmUnit : ' 拍/分')
                + (meta.bpmAssumed ? selectText.assumedSuffix : ''),
            pending,
            ambiguous,
            cloudDraft,
            hasDraftBindings,
            unisonDraft,
            hasPlayableNotes,
            isDraft,
            isPinned,
            pinnedAt: isPinned ? m.pinnedAt : 0,
            isChoir,
            isShareReadonly,
            isCuratedDownload,
            sourceBadge,
            canBackup: canForwardAndBackup(m),
            canShare: isConfirmedForShare(m),
            visibility: rights.visibility,
            licenseSource: rights.licenseSource,
        };
    },

    applySearchFilter(songs, importedSongs, rawQuery) {
        const q = String(rawQuery || '').trim().toLowerCase();
        const curatedImported = importedSongs.filter((s) => s.isCuratedDownload);
        const choirSongs = importedSongs.filter((s) => s.isChoir);
        const mySongs = importedSongs.filter((s) => !s.isCuratedDownload && !s.isChoir);
        return {
            filteredSongs: [...songs, ...curatedImported].filter((item) => matchesSearch(item, q)),
            filteredChoirSongs: choirSongs.filter((item) => matchesSearch(item, q)),
            filteredMySongs: mySongs.filter((item) => matchesSearch(item, q)),
        };
    },

    onShow() {
        const branding = this.data.branding || resolveSelectBranding();
        const selectText = branding.select || defaultBranding.select;
        const appInst = (typeof getApp === 'function' && getApp()) || app;
        const gd = appInst && appInst.globalData;
        const hasPendingDeepLinkOrSong = Boolean(gd && (gd.pendingDeepLink || gd.pendingSelectSongId));
        let imported = [];
        try { imported = sortImportedModels(listSongs()); } catch (err) { imported = []; }
        const requestedId = this.consumePendingSongId() || this.requestedSongId;
        this.requestedSongId = undefined;
        const importedSongs = imported.map((m) => this.buildImportedItem(m, selectText));
        const filtered = this.applySearchFilter(this.data.songs, importedSongs, this.data.searchQuery);
        const validSelected = imported.some((model) => model.id === requestedId) || SONGS.some((song) => song.id === requestedId)
            ? requestedId
            : (imported.some((model) => model.id === this.data.selectedSongId) || SONGS.some((song) => song.id === this.data.selectedSongId)
                ? this.data.selectedSongId
                : (SONGS[0]?.id || ''));
        const parts = this.data.parts || [];
        const profile = getUserProfile();
        const nextPartPatch = !this._userSelectedPart && profile && parts.some((p) => p.id === profile.defaultPart)
            ? { selectedPartId: profile.defaultPart }
            : {};
        this.setData({
            importedSongs,
            ...filtered,
            selectedSongId: validSelected,
            ...nextPartPatch,
            choirEnabled: cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE,
            shareEnabled: cloudConfig.TIER_MODE !== 'tier3' && !!cloudConfig.ENABLE_CLOUD_SHARE,
            notice: '',
        });
        if (!hasPendingDeepLinkOrSong && !this._wave4GuideChecked) {
            this._wave4GuideChecked = true;
            const onboarding = appInst?.onboarding || gd?.onboarding;
            const changelog = appInst?.changelog || gd?.changelog;
            const onboardRes = onboarding?.showOnboardingModal?.({ onlyIfUnseen: true });
            if (!onboardRes?.shown) {
                changelog?.showChangelogModal?.({ onlyIfUnseen: true });
            }
        }
    },

    handleSearchInput(event) {
        const searchQuery = event?.detail?.value ?? '';
        const filtered = this.applySearchFilter(this.data.songs, this.data.importedSongs, searchQuery);
        this.setData({ searchQuery, ...filtered });
    },

    handleClearSearch() {
        const filtered = this.applySearchFilter(this.data.songs, this.data.importedSongs, '');
        this.setData({ searchQuery: '', ...filtered });
    },

    handleSongTap(event) {
        this.setData({ selectedSongId: event.currentTarget.dataset.id, notice: '' });
    },

    handlePartTap(event) {
        this._userSelectedPart = true;
        this.setData({ selectedPartId: event.currentTarget.dataset.id });
    },

    handleImport() {
        wx.switchTab({ url: '/pages/import/import' });
    },

    handleOmr() {
        wx.navigateTo({ url: '/subpackages/omr/omr/omr' });
    },

    handleOpenChoirWorkspace() {
        if (cloudConfig.TIER_MODE !== 'tier1' || !cloudConfig.ENABLE_CHOIR_WORKSPACE) {
            this.setData({ notice: this.data.branding.select.cloud.tierDisabled });
            return;
        }
        wx.navigateTo({ url: '/subpackages/choir/workspace/workspace' });
    },

    handlePinSong(event) {
        const id = event?.currentTarget?.dataset?.id || this.data.selectedSongId;
        if (!id) return;
        try {
            togglePinSong(id);
            this.onShow();
        } catch (err) {
            this.setData({ notice: err?.message || '' });
        }
    },

    handleRenameSong(event) {
        const id = event?.currentTarget?.dataset?.id || this.data.selectedSongId;
        const directTitle = event?.currentTarget?.dataset?.title ?? event?.detail?.value;
        if (!id) return;
        const current = getSong(id);
        if (!current) return;
        const selectText = this.data.branding.select;
        if (typeof directTitle === 'string') {
            try {
                renameSong(id, directTitle);
                this.requestedSongId = id;
                this.onShow();
            } catch (err) {
                this.setData({ notice: selectText.renameEmptyError });
            }
            return;
        }
        if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
            wx.showModal({
                title: selectText.renamePromptTitle,
                editable: true,
                placeholderText: current.title,
                content: current.title,
                success: (res) => {
                    if (!res?.confirm) return;
                    const nextTitle = typeof res.content === 'string' ? res.content : '';
                    try {
                        renameSong(id, nextTitle);
                        this.requestedSongId = id;
                        this.onShow();
                    } catch (_) {
                        this.setData({ notice: selectText.renameEmptyError });
                    }
                },
            });
        }
    },

    handleDeleteLocalSong(event) {
        const id = event?.currentTarget?.dataset?.id || this.data.selectedSongId;
        if (!id || SONGS.some((s) => s.id === id)) return;
        const selectText = this.data.branding.select;
        const doDelete = () => {
            removeSong(id);
            if (this.data.selectedSongId === id) {
                this.setData({ selectedSongId: SONGS[0]?.id || '' });
            }
            this.onShow();
        };
        if (event?.currentTarget?.dataset?.confirm === true || typeof wx?.showModal !== 'function') {
            doDelete();
            return;
        }
        wx.showModal({
            title: selectText.deleteConfirmTitle,
            content: selectText.deleteConfirmContent,
            success: (res) => {
                if (res?.confirm) doDelete();
            },
        });
    },

    async handleShareSong(event) {
        const id = event?.currentTarget?.dataset?.id || this.data.selectedSongId;
        const selectText = this.data.branding.select;
        if (!this.data.shareEnabled) {
            this.setData({ notice: selectText.cloud.tierDisabled });
            return null;
        }
        const model = id ? getSong(id) : null;
        if (!isConfirmedForShare(model)) {
            this.setData({ notice: selectText.shareBlockedNotice });
            return null;
        }
        if (this.data.cloudBusy) return null;
        this.setData({ cloudBusy: true, notice: '', activeShare: null });
        try {
            const mode = cloudConfig.TIER_MODE === 'tier2' ? 'snapshot' : 'token';
            const res = await cloudLibrary.createShareToken(model, { mode });
            const activeShare = {
                shareToken: res.shareToken,
                mode: res.mode,
                expiresAt: res.expiresAt,
                title: model.title,
                allowVectorPdfExport: res.allowVectorPdfExport === true,
            };
            this.setData({ activeShare, notice: '' });
            return activeShare;
        } catch (error) {
            const message = {
                LIBRARY_RIGHTS_FORBIDDEN: selectText.shareBlockedNotice,
                LIBRARY_RIGHTS_REVOKED: selectText.cloud.rightsRevoked,
                LIBRARY_TIER_DISABLED: selectText.cloud.tierDisabled,
                LIBRARY_AUDIO_FORBIDDEN: selectText.cloud.audioForbidden,
            }[error?.code] || selectText.cloud.offline;
            this.setData({ notice: message });
            return null;
        } finally {
            this.setData({ cloudBusy: false });
        }
    },

    handleCopyShareToken() {
        const token = this.data.activeShare?.shareToken;
        if (!token) return;
        const selectText = this.data.branding.select;
        if (typeof wx !== 'undefined' && typeof wx.setClipboardData === 'function') {
            wx.setClipboardData({
                data: token,
                success: () => this.setData({ notice: selectText.shareCopied }),
            });
        } else {
            this.setData({ notice: selectText.shareCopied });
        }
    },

    handleCloseSharePanel() {
        this.setData({ activeShare: null });
    },

    handleManageSong(event) {
        const id = event?.currentTarget?.dataset?.id;
        const item = this.data.importedSongs.find((s) => s.id === id);
        if (!item) return;
        const selectText = this.data.branding.select;
        const actions = [
            { label: item.isPinned ? selectText.unpinAction : selectText.pinAction, run: () => this.handlePinSong({ currentTarget: { dataset: { id } } }) },
            { label: selectText.renameAction, run: () => this.handleRenameSong({ currentTarget: { dataset: { id } } }) },
        ];
        if (this.data.shareEnabled && item.canShare) {
            actions.push({ label: selectText.shareAction, run: () => this.handleShareSong({ currentTarget: { dataset: { id } } }) });
        }
        if (item.canBackup) {
            actions.push({ label: selectText.cloud.sync, run: () => this.handleSyncCloudScore({ currentTarget: { dataset: { id } } }) });
        }
        actions.push({ label: selectText.deleteAction, run: () => this.handleDeleteLocalSong({ currentTarget: { dataset: { id } } }) });
        if (typeof wx !== 'undefined' && typeof wx.showActionSheet === 'function') {
            wx.showActionSheet({
                itemList: actions.map((a) => a.label),
                success: (res) => {
                    const picked = actions[res?.tapIndex];
                    if (picked) picked.run();
                },
            });
        }
    },

    onShareAppMessage() {
        const share = this.data.activeShare;
        const appName = this.data.branding?.appName || defaultBranding.appName;
        if (share?.shareToken) {
            return {
                title: `${appName} · ${share.title}`,
                path: `/pages/share-landing/index?shareToken=${encodeURIComponent(share.shareToken)}`,
            };
        }
        return {
            title: appName,
            path: '/pages/select/select',
        };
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
                LIBRARY_RIGHTS_FORBIDDEN: text.rightsForbidden,
                LIBRARY_RIGHTS_REVOKED: text.rightsRevoked,
                LIBRARY_TIER_DISABLED: text.tierDisabled,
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
            const selectText = (this.data.branding && this.data.branding.select) || defaultBranding.select;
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
            const selectText = (this.data.branding && this.data.branding.select) || defaultBranding.select;
            this.setData({ notice: selectText.ambiguityBlocked });
            return;
        }
        if (imported && ((imported.pending || imported.cloudDraft) && !imported.isDraft
            || imported.isDraft && (!imported.hasDraftBindings || imported.unisonDraft || !getSong(imported.id)?.mapping))) {
            wx.navigateTo({ url: '/subpackages/omr/mapping/mapping?id=' + selectedSongId });
            return;
        }
        wx.navigateTo({
            url: '/subpackages/score/workbench/workbench?mode=practice&songId=' + selectedSongId + '&role=' + selectedPartId
                + (imported?.isDraft ? '&draft=1' : ''),
        });
    },
});
