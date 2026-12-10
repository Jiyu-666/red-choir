const app = getApp();
const { SONGS } = require('../../data/songs.js');
const {
    listSongs, listSongSummaries, getSong, removeSong, renameSong, togglePinSong, canForwardAndBackup, normalizeSongRights,
} = require('../../utils/songstore.js');
const readSongSummaries = typeof listSongSummaries === 'function' ? listSongSummaries : listSongs;
const cloudConfig = require('../../utils/cloud-config.js');
const cloudLibrary = require('../../utils/cloud-library.js');
const { getUserProfile, formatPartLabel } = require('../../utils/user-profile.js');
const defaultBranding = require('../../config/branding.js');
const localChangelog = require('../../utils/changelog.js');

const CHOIR_HOME_CACHE_KEY = 'dolce_choir_home_cache_v1';
const DEMO_FOLD_PREF_KEY = 'dolce_demo_fold_pref_v1';
const PRACTICE_HISTORY_KEY = 'dolce_practice_history_v1';
const AUTO_FOLD_PRACTICE_SESSIONS = 3;
const SEARCH_BAR_THRESHOLD = 4;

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
    const baseChoir = en ? defaultBranding.en.choir : defaultBranding.choir;
    const rawChoir = en ? ((raw.en && raw.en.choir) || {}) : (raw.choir || {});
    const choir = { ...baseChoir, ...rawChoir };
    return { ...raw, select, choir };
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

function readStorageSafe(key, fallback) {
    try {
        if (typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function') {
            const val = wx.getStorageSync(key);
            if (val !== '' && val !== undefined && val !== null) return val;
        }
    } catch (_) { /* noop */ }
    return fallback;
}

function writeStorageSafe(key, value) {
    try {
        if (typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
            wx.setStorageSync(key, value);
        }
    } catch (_) { /* noop */ }
}

function readValidPracticeCount() {
    const raw = readStorageSafe(PRACTICE_HISTORY_KEY, []);
    if (!Array.isArray(raw)) return 0;
    return raw.filter((item) => item && typeof item === 'object').length;
}

function readChoirHomeCache() {
    const raw = readStorageSafe(CHOIR_HOME_CACHE_KEY, null);
    if (!raw || typeof raw !== 'object') {
        return { choirs: [], activeChoirId: '', scoresByChoir: {} };
    }
    return {
        choirs: Array.isArray(raw.choirs) ? raw.choirs : [],
        activeChoirId: typeof raw.activeChoirId === 'string' ? raw.activeChoirId : '',
        scoresByChoir: raw.scoresByChoir && typeof raw.scoresByChoir === 'object' ? raw.scoresByChoir : {},
    };
}

function writeChoirHomeCache(cache) {
    writeStorageSafe(CHOIR_HOME_CACHE_KEY, {
        choirs: Array.isArray(cache.choirs) ? cache.choirs : [],
        activeChoirId: typeof cache.activeChoirId === 'string' ? cache.activeChoirId : '',
        scoresByChoir: cache.scoresByChoir && typeof cache.scoresByChoir === 'object' ? cache.scoresByChoir : {},
        updatedAt: Date.now(),
    });
}

function formatRoleLabel(role, choirText) {
    if (role === 'cto') return (choirText && choirText.ctoTag) || 'CTO';
    if (role === 'leader') return (choirText && choirText.leaderTag) || '团长';
    if (role === 'section_leader') return (choirText && choirText.sectionLeaderTag) || '声部长';
    return (choirText && choirText.memberTag) || '团员';
}

function formatChoirItems(list, branding) {
    const choirText = (branding && branding.choir) || defaultBranding.choir;
    return (Array.isArray(list) ? list : [])
        .filter((item) => item && item.choirId)
        .map((item) => ({
            ...item,
            choirId: String(item.choirId),
            name: String(item.name || '').trim() || '我的合唱团',
            role: item.role || 'member',
            roleLabel: formatRoleLabel(item.role, choirText),
            partRole: item.partRole || '',
            partRoleLabel: formatPartLabel(item.partRole),
        }));
}

function hasCloudRuntime() {
    return typeof wx !== 'undefined'
        && Boolean(wx.cloud)
        && typeof wx.cloud.callFunction === 'function';
}

function isCloudScoreStale(localItem, cloudItem) {
    if (!localItem || !cloudItem) return false;
    if (cloudItem.revision && localItem.revision && cloudItem.revision !== localItem.revision) return true;
    const cloudVer = Number(cloudItem.version || 1);
    const localVer = Number(localItem.cloudVersion || localItem.meta?.cloudVersion || 1);
    return cloudVer > localVer;
}

function computeDemoFolded({ choirScoreCount, localNonDemoCount, validPracticeCount, foldPref }) {
    if (foldPref === 'folded') return true;
    if (foldPref === 'pinned') return false;
    return choirScoreCount > 0 || localNonDemoCount > 0 || validPracticeCount >= AUTO_FOLD_PRACTICE_SESSIONS;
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
        showSearchBar: false,
        notice: '',
        announcement: null,
        announcementModalOpen: false,
        announcementUnread: false,
        choirEnabled: false,
        shareEnabled: false,
        myChoirs: [],
        activeChoirId: '',
        activeChoir: null,
        activeChoirCloudScores: [],
        activeCheckinCount: 0,
        choirLoading: false,
        syncingScoreId: '',
        demoFolded: false,
        demoDrawerOpen: false,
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
        const validIds = new Set(parts.length ? parts.map((p) => p.id) : ['S', 'A', 'T', 'B']);
        const preferredPart = profile && validIds.has(profile.defaultPart)
            ? profile.defaultPart
            : '';
        this._lastProfileDefaultPart = preferredPart;
        this._userSelectedSong = false;
        this._choirApi = options && options.choirApi ? options.choirApi : null;
        const baseSongs = isEnglishLocale() ? SONGS.map((song) => ({
            ...song, title: song.titleEn || song.title, subtitle: song.subtitleEn || song.subtitle,
        })) : SONGS;
        this.requestedSongId = this.consumePendingSongId() || options?.songId;
        this._autoSelectChoirPending = !this.requestedSongId;
        const choirEnabled = cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE;
        const cached = choirEnabled ? readChoirHomeCache() : { choirs: [], activeChoirId: '', scoresByChoir: {} };
        const myChoirs = formatChoirItems(cached.choirs, branding);
        const activeChoir = myChoirs.find((c) => c.choirId === cached.activeChoirId) || myChoirs[0] || null;
        const activeChoirId = activeChoir ? activeChoir.choirId : '';
        const activeChoirCloudScores = activeChoirId && Array.isArray(cached.scoresByChoir[activeChoirId])
            ? cached.scoresByChoir[activeChoirId]
            : [];
        this.setData({
            branding,
            songs: baseSongs,
            filteredSongs: baseSongs,
            parts,
            selectedSongId: this.requestedSongId && getSong(this.requestedSongId)
                ? this.requestedSongId : first?.id || '',
            selectedPartId: preferredPart || (parts[0] ? parts[0].id : 'S'),
            choirEnabled,
            shareEnabled: cloudConfig.TIER_MODE !== 'tier3' && !!cloudConfig.ENABLE_CLOUD_SHARE,
            myChoirs,
            activeChoirId,
            activeChoir,
            activeChoirCloudScores,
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
        const hasPlayableNotes = typeof m.hasPlayableNotes === 'boolean'
            ? m.hasPlayableNotes
            : (typeof m.xml !== 'string' || /<pitch\b/i.test(m.xml));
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
            revision: m.revision || '',
            cloudVersion: Number(meta.cloudVersion || 1),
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
            isCloudOnly: false,
            choirId: rights.choirId || '',
            isShareReadonly,
            isCuratedDownload,
            sourceBadge,
            canBackup: canForwardAndBackup(m),
            canShare: isConfirmedForShare(m),
            visibility: rights.visibility,
            licenseSource: rights.licenseSource,
        };
    },

    mergeChoirScores(importedSongs, activeChoir, cloudScores, selectText) {
        const localChoirSongs = importedSongs.filter((s) => s.isChoir);
        if (!activeChoir || !Array.isArray(cloudScores) || !cloudScores.length) {
            return localChoirSongs;
        }
        const choirId = activeChoir.choirId;
        const localById = new Map(localChoirSongs.map((s) => [s.id, s]));
        const matchedLocalIds = new Set();
        const merged = [];

        for (const cs of cloudScores) {
            if (!cs || !cs.scoreId) continue;
            const localId = cloudLibrary.choirScoreLocalId(choirId, cs.scoreId);
            const localHit = localById.get(localId);
            if (localHit) {
                matchedLocalIds.add(localId);
                const needsSync = isCloudScoreStale(localHit, cs);
                const cloudVersion = cs.version || 1;
                merged.push({
                    ...localHit,
                    choirId,
                    scoreId: cs.scoreId,
                    cloudVersion,
                    cloudRevision: cs.revision || '',
                    needsSync,
                    subtitle: needsSync ? `${localHit.subtitle} · v${cloudVersion} 待更新` : localHit.subtitle,
                    isCloudOnly: false,
                });
            } else {
                const version = cs.version || 1;
                merged.push({
                    id: localId,
                    title: cs.title || '未命名团谱',
                    subtitle: `v${version} · ${selectText.choirCloudSyncHint || '点一下自动同步并选中'}`,
                    pending: false,
                    ambiguous: false,
                    isDraft: false,
                    isPinned: false,
                    pinnedAt: 0,
                    isChoir: true,
                    isCloudOnly: true,
                    choirId,
                    scoreId: cs.scoreId,
                    version,
                    sourceBadge: selectText.choirBadge,
                    canBackup: false,
                    canShare: false,
                });
            }
        }

        for (const localSong of localChoirSongs) {
            if (matchedLocalIds.has(localSong.id)) continue;
            if (!localSong.choirId || localSong.choirId === choirId) {
                merged.push(localSong);
            }
        }
        return merged;
    },

    applySearchFilter(songs, importedSongs, rawQuery, activeChoir = this.data.activeChoir, cloudScores = this.data.activeChoirCloudScores) {
        const selectText = (this.data.branding && this.data.branding.select) || defaultBranding.select;
        const q = String(rawQuery || '').trim().toLowerCase();
        const curatedImported = importedSongs.filter((s) => s.isCuratedDownload);
        const mergedChoirSongs = this.mergeChoirScores(importedSongs, activeChoir, cloudScores, selectText);
        const mySongs = importedSongs.filter((s) => !s.isCuratedDownload && !s.isChoir);
        const allChoirCount = mergedChoirSongs.length;
        const allMyCount = mySongs.length;
        const demoFolded = computeDemoFolded({
            choirScoreCount: allChoirCount,
            localNonDemoCount: allMyCount + curatedImported.length,
            validPracticeCount: readValidPracticeCount(),
            foldPref: readStorageSafe(DEMO_FOLD_PREF_KEY, ''),
        });
        const totalScoreCount = allChoirCount + allMyCount + curatedImported.length + (demoFolded ? 0 : songs.length);
        return {
            filteredSongs: [...songs, ...curatedImported].filter((item) => matchesSearch(item, q)),
            filteredChoirSongs: mergedChoirSongs.filter((item) => matchesSearch(item, q)),
            filteredMySongs: mySongs.filter((item) => matchesSearch(item, q)),
            demoFolded,
            showSearchBar: Boolean(q) || totalScoreCount >= SEARCH_BAR_THRESHOLD,
        };
    },

    recomputeSelectState({ imported, requestedId, activeChoir, activeChoirCloudScores, extraPatch = {} } = {}) {
        const branding = this.data.branding || resolveSelectBranding();
        const selectText = branding.select || defaultBranding.select;
        const list = Array.isArray(imported) ? imported : sortImportedModels(readSongSummaries());
        const importedSongs = list.map((m) => this.buildImportedItem(m, selectText));
        const nextActiveChoir = activeChoir !== undefined ? activeChoir : this.data.activeChoir;
        const nextCloudScores = activeChoirCloudScores !== undefined ? activeChoirCloudScores : this.data.activeChoirCloudScores;
        const filtered = this.applySearchFilter(this.data.songs, importedSongs, this.data.searchQuery, nextActiveChoir, nextCloudScores);

        const allValidIds = new Set([
            ...SONGS.map((s) => s.id),
            ...list.map((m) => m.id),
            ...filtered.filteredChoirSongs.map((s) => s.id),
        ]);
        const demoId = SONGS[0]?.id || '';
        let validSelected = '';
        if (requestedId && allValidIds.has(requestedId)) {
            validSelected = requestedId;
            this._autoSelectChoirPending = false;
        } else if (
            this._autoSelectChoirPending
            && !this._userSelectedSong
            && filtered.demoFolded
            && (!this.data.selectedSongId || this.data.selectedSongId === demoId)
            && (filtered.filteredChoirSongs.length || filtered.filteredMySongs.length)
        ) {
            validSelected = filtered.filteredChoirSongs[0]?.id || filtered.filteredMySongs[0]?.id || demoId;
            if (filtered.filteredChoirSongs.length) {
                this._autoSelectChoirPending = false;
            }
        } else if (this.data.selectedSongId && allValidIds.has(this.data.selectedSongId)) {
            validSelected = this.data.selectedSongId;
        } else {
            validSelected = filtered.demoFolded
                ? (filtered.filteredChoirSongs[0]?.id || filtered.filteredMySongs[0]?.id || demoId)
                : demoId;
        }

        const parts = this.data.parts || [];
        const profile = getUserProfile();
        const validPartIds = new Set(parts.length ? parts.map((p) => p.id) : ['S', 'A', 'T', 'B']);
        const profilePart = profile && validPartIds.has(profile.defaultPart) ? profile.defaultPart : '';
        let nextSelectedPartId = this.data.selectedPartId;
        if (profilePart && profilePart !== (this._lastProfileDefaultPart || '')) {
            nextSelectedPartId = profilePart;
            this._lastProfileDefaultPart = profilePart;
        } else {
            if (!profilePart) {
                this._lastProfileDefaultPart = '';
            }
            if (!nextSelectedPartId || !validPartIds.has(nextSelectedPartId)) {
                nextSelectedPartId = profilePart || (parts[0] ? parts[0].id : 'S');
            }
        }
        const nextPartPatch = nextSelectedPartId !== this.data.selectedPartId
            ? { selectedPartId: nextSelectedPartId }
            : {};

        this.setData({
            importedSongs,
            ...filtered,
            selectedSongId: validSelected,
            ...nextPartPatch,
            ...extraPatch,
        });
    },

    onShow() {
        const appInst = (typeof getApp === 'function' && getApp()) || app;
        const gd = appInst && appInst.globalData;
        const hasPendingDeepLinkOrSong = Boolean(gd && (gd.pendingDeepLink || gd.pendingSelectSongId));
        let imported = [];
        try { imported = sortImportedModels(readSongSummaries()); } catch (err) { imported = []; }
        const requestedId = this.consumePendingSongId() || this.requestedSongId;
        this.requestedSongId = undefined;
        const choirEnabled = cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE;
        const shareEnabled = cloudConfig.TIER_MODE !== 'tier3' && !!cloudConfig.ENABLE_CLOUD_SHARE;

        this.recomputeSelectState({
            imported,
            requestedId,
            extraPatch: {
                choirEnabled,
                shareEnabled,
                notice: '',
            },
        });

        if (choirEnabled && (this._choirApi || hasCloudRuntime())) {
            this.pendingChoirRefresh = this.refreshHomeChoir({ imported });
        }

        const changelogMod = appInst?.changelog || gd?.changelog || localChangelog;
        const latestAnnouncement = changelogMod?.getLatestChangelog?.({ en: isEnglishLocale() }) || null;
        const announcementUnread = Boolean(latestAnnouncement && changelogMod?.shouldShowChangelog?.());
        if (latestAnnouncement) {
            this.setData({ announcement: latestAnnouncement, announcementUnread });
        }

        if (!hasPendingDeepLinkOrSong) {
            if (!this._wave4GuideChecked) {
                this._wave4GuideChecked = true;
                const onboarding = appInst?.onboarding || gd?.onboarding;
                const onboardRes = onboarding?.showOnboardingModal?.({ onlyIfUnseen: true });
                if (!onboardRes?.shown && announcementUnread && !this._announcementAutoOpened) {
                    this._announcementAutoOpened = true;
                    this.openAnnouncementModal();
                }
            } else if (announcementUnread && !this._announcementAutoOpened && !this.data.announcementModalOpen) {
                this._announcementAutoOpened = true;
                this.openAnnouncementModal();
            }
        }
    },

    onHide() {
        this._cancelChoirScorePrefetch();
    },

    onUnload() {
        this._cancelChoirScorePrefetch();
    },

    _cancelChoirScorePrefetch() {
        this._prefetchSeq = (this._prefetchSeq || 0) + 1;
        if (this._prefetchTimer) {
            clearTimeout(this._prefetchTimer);
            this._prefetchTimer = null;
        }
    },

    _fetchAndImportChoirScore(choirId, scoreId) {
        if (!this._inFlightChoirSyncs) this._inFlightChoirSyncs = new Map();
        const key = `${choirId}:${scoreId}`;
        if (this._inFlightChoirSyncs.has(key)) {
            return this._inFlightChoirSyncs.get(key);
        }
        const api = this._choirApi;
        const promise = Promise.resolve().then(async () => {
            const result = api && typeof api.getChoirScore === 'function'
                ? await api.getChoirScore(choirId, scoreId)
                : await cloudLibrary.getChoirScore(choirId, scoreId);
            const model = result?.model || result;
            return model?.id || cloudLibrary.choirScoreLocalId(choirId, scoreId);
        }).finally(() => {
            if (this._inFlightChoirSyncs && this._inFlightChoirSyncs.get(key) === promise) {
                this._inFlightChoirSyncs.delete(key);
            }
        });
        this._inFlightChoirSyncs.set(key, promise);
        return promise;
    },

    scheduleChoirScorePrefetch(choirId, cloudScores) {
        this._cancelChoirScorePrefetch();
        if (this._choirApi || !choirId || !hasCloudRuntime()) return;
        const localById = new Map((this.data.importedSongs || []).map((s) => [s.id, s]));
        const targets = (Array.isArray(cloudScores) ? cloudScores : [])
            .filter((cs) => {
                if (!cs || !cs.scoreId) return false;
                const localHit = localById.get(cloudLibrary.choirScoreLocalId(choirId, cs.scoreId));
                return !localHit || isCloudScoreStale(localHit, cs);
            })
            .slice(0, 6);
        if (!targets.length || typeof setTimeout !== 'function') return;
        const token = this._prefetchSeq;
        this._prefetchTimer = setTimeout(async () => {
            this._prefetchTimer = null;
            for (const cs of targets) {
                if (token !== this._prefetchSeq || this.data.activeChoirId !== choirId || !hasCloudRuntime()) return;
                try {
                    await this._fetchAndImportChoirScore(choirId, cs.scoreId);
                    if (token !== this._prefetchSeq || this.data.activeChoirId !== choirId) return;
                    this.recomputeSelectState();
                } catch (_) {
                    // Silent background prefetch failure
                }
            }
        }, 150);
        if (this._prefetchTimer && typeof this._prefetchTimer.unref === 'function') {
            this._prefetchTimer.unref();
        }
    },

    async refreshHomeChoir(options = {}) {
        const api = options.choirApi || this._choirApi;
        if (!api && (!this.data.choirEnabled || !hasCloudRuntime())) return [];
        const seq = (this._choirRefreshSeq || 0) + 1;
        this._choirRefreshSeq = seq;
        const branding = this.data.branding || resolveSelectBranding();
        this.setData({ choirLoading: true });
        try {
            const rawChoirs = api && typeof api.listMyChoirs === 'function'
                ? await api.listMyChoirs()
                : await cloudLibrary.listMyChoirs();
            if (seq !== this._choirRefreshSeq) return [];
            const list = Array.isArray(rawChoirs) ? rawChoirs : (Array.isArray(rawChoirs?.items) ? rawChoirs.items : []);
            const myChoirs = formatChoirItems(list, branding);
            const preferredId = options.choirId || this.data.activeChoirId;
            const activeChoir = myChoirs.find((c) => c.choirId === preferredId) || myChoirs[0] || null;
            const activeChoirId = activeChoir ? activeChoir.choirId : '';
            const prevCache = readChoirHomeCache();
            const scoresByChoir = { ...(prevCache.scoresByChoir || {}) };
            let activeChoirCloudScores = [];
            let activeCheckinCount = 0;
            if (activeChoirId) {
                const scoresPromise = api && typeof api.listChoirScores === 'function'
                    ? api.listChoirScores(activeChoirId)
                    : cloudLibrary.listChoirScores(activeChoirId);
                const checkinsPromise = api
                    ? (typeof api.listChoirCheckins === 'function' ? api.listChoirCheckins(activeChoirId, { limit: 5 }) : Promise.resolve(null))
                    : cloudLibrary.listChoirCheckins(activeChoirId, { limit: 5 });
                const [scoresResult, checkinsResult] = await Promise.allSettled([scoresPromise, checkinsPromise]);
                if (seq !== this._choirRefreshSeq) return myChoirs;
                if (scoresResult.status === 'fulfilled') {
                    activeChoirCloudScores = Array.isArray(scoresResult.value) ? scoresResult.value : [];
                    scoresByChoir[activeChoirId] = activeChoirCloudScores;
                } else {
                    activeChoirCloudScores = Array.isArray(scoresByChoir[activeChoirId]) ? scoresByChoir[activeChoirId] : [];
                }
                if (checkinsResult.status === 'fulfilled') {
                    const checkinRes = checkinsResult.value;
                    const checkinItems = Array.isArray(checkinRes?.items) ? checkinRes.items : (Array.isArray(checkinRes) ? checkinRes : []);
                    activeCheckinCount = checkinItems.filter(
                        (item) => item && item.phase === 'open' && !(item.myRecord && item.myRecord.status === 'present'),
                    ).length;
                } else {
                    activeCheckinCount = 0;
                }
            }
            writeChoirHomeCache({ choirs: myChoirs, activeChoirId, scoresByChoir });
            this.recomputeSelectState({
                ...(Array.isArray(options.imported) ? { imported: options.imported } : {}),
                activeChoir,
                activeChoirCloudScores,
                extraPatch: {
                    myChoirs,
                    activeChoirId,
                    activeChoir,
                    activeChoirCloudScores,
                    activeCheckinCount,
                    choirLoading: false,
                },
            });
            if (!options.choirApi && !this._choirApi && activeChoirId && hasCloudRuntime() && activeChoirCloudScores.length) {
                this.scheduleChoirScorePrefetch(activeChoirId, activeChoirCloudScores);
            }
            return myChoirs;
        } catch (_) {
            if (seq === this._choirRefreshSeq) {
                this.setData({ choirLoading: false });
            }
            return [];
        }
    },

    async syncCloudChoirScore({ choirId, scoreId }) {
        if (!choirId || !scoreId) return null;
        if (this.data.syncingScoreId) return null;
        const selectText = (this.data.branding && this.data.branding.select) || defaultBranding.select;
        this.setData({ syncingScoreId: scoreId, notice: '' });
        try {
            const localId = await this._fetchAndImportChoirScore(choirId, scoreId);
            this.setData({ syncingScoreId: '' });
            this.recomputeSelectState({ requestedId: localId });
            return localId;
        } catch (error) {
            const message = {
                LIBRARY_RIGHTS_REVOKED: selectText.cloud.rightsRevoked,
                LIBRARY_RIGHTS_FORBIDDEN: selectText.cloud.rightsForbidden,
                LIBRARY_TIER_DISABLED: selectText.cloud.tierDisabled,
            }[error?.code] || selectText.cloud.offline;
            this.setData({ syncingScoreId: '', notice: message });
            return null;
        }
    },

    handleSwitchChoir() {
        const myChoirs = this.data.myChoirs || [];
        if (myChoirs.length <= 1) {
            this.handleOpenActiveChoir();
            return;
        }
        if (typeof wx !== 'undefined' && typeof wx.showActionSheet === 'function') {
            wx.showActionSheet({
                itemList: myChoirs.map((c) => `${c.name}（${c.roleLabel}）`),
                success: (res) => {
                    const picked = myChoirs[res?.tapIndex];
                    if (!picked || picked.choirId === this.data.activeChoirId) return;
                    this._cancelChoirScorePrefetch();
                    const cached = readChoirHomeCache();
                    const cachedScores = Array.isArray(cached.scoresByChoir[picked.choirId])
                        ? cached.scoresByChoir[picked.choirId]
                        : [];
                    writeChoirHomeCache({ ...cached, activeChoirId: picked.choirId });
                    this._autoSelectChoirPending = true;
                    this._userSelectedSong = false;
                    this.recomputeSelectState({
                        activeChoir: picked,
                        activeChoirCloudScores: cachedScores,
                        extraPatch: {
                            activeChoirId: picked.choirId,
                            activeChoir: picked,
                            activeChoirCloudScores: cachedScores,
                            activeCheckinCount: 0,
                        },
                    });
                    if (this._choirApi || hasCloudRuntime()) {
                        this.refreshHomeChoir({ choirId: picked.choirId });
                    }
                },
            });
        }
    },

    handleOpenActiveChoir() {
        if (cloudConfig.TIER_MODE !== 'tier1' || !cloudConfig.ENABLE_CHOIR_WORKSPACE) {
            this.setData({ notice: this.data.branding.select.cloud.tierDisabled });
            return;
        }
        const choirId = this.data.activeChoirId;
        const url = choirId
            ? `/subpackages/choir/workspace/workspace?choirId=${encodeURIComponent(choirId)}`
            : '/subpackages/choir/workspace/workspace';
        wx.navigateTo({ url });
    },

    handleOpenChoirCheckin() {
        if (cloudConfig.TIER_MODE !== 'tier1' || !cloudConfig.ENABLE_CHOIR_WORKSPACE) {
            this.setData({ notice: this.data.branding.select.cloud.tierDisabled });
            return;
        }
        wx.navigateTo({ url: '/subpackages/choir/workspace/workspace?tab=checkin' });
    },

    handleFoldDemo() {
        writeStorageSafe(DEMO_FOLD_PREF_KEY, 'folded');
        this.recomputeSelectState({ extraPatch: { demoDrawerOpen: false } });
    },

    handleRestoreDemo() {
        writeStorageSafe(DEMO_FOLD_PREF_KEY, 'pinned');
        this.recomputeSelectState({ extraPatch: { demoDrawerOpen: false } });
    },

    handleToggleDemoDrawer() {
        this.setData({ demoDrawerOpen: !this.data.demoDrawerOpen });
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
        const ds = (event && event.currentTarget && event.currentTarget.dataset) || {};
        const id = ds.id;
        if (!id) return;
        this._userSelectedSong = true;
        this._autoSelectChoirPending = false;
        this.setData({ selectedSongId: id, notice: '' });
        if ((ds.cloudOnly === '1' || ds.needsSync === '1') && ds.choirId && ds.scoreId) {
            return this.syncCloudChoirScore({ choirId: ds.choirId, scoreId: ds.scoreId });
        }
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
                this._autoSelectChoirPending = false;
                this._userSelectedSong = true;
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

    findSelectedCloudOnly() {
        const { selectedSongId, filteredChoirSongs } = this.data;
        if (!selectedSongId) return null;
        return (filteredChoirSongs || []).find((s) => s.id === selectedSongId && (s.isCloudOnly || s.needsSync)) || null;
    },

    openScoreById(readyId) {
        if (!readyId) return;
        const imported = this.data.importedSongs.find((s) => s.id === readyId);
        if (imported && imported.ambiguous && (!imported.isDraft || !imported.hasPlayableNotes)) {
            const selectText = (this.data.branding && this.data.branding.select) || defaultBranding.select;
            this.setData({ notice: selectText.ambiguityBlocked });
            return;
        }
        if (imported && (imported.pending || imported.cloudDraft) && !imported.isDraft) {
            wx.navigateTo({ url: '/subpackages/omr/mapping/mapping?id=' + readyId });
            return;
        }
        const role = this.data.selectedPartId || 'S';
        wx.navigateTo({
            url: '/subpackages/score/workbench/workbench?mode=view&songId=' + readyId
                + '&role=' + encodeURIComponent(role)
                + (imported?.isDraft ? '&draft=1' : ''),
        });
    },

    openPracticeById(readyId, selectedPartId) {
        if (!readyId || !selectedPartId) return;
        const imported = this.data.importedSongs.find((s) => s.id === readyId);
        if (imported && imported.ambiguous && (!imported.isDraft || !imported.hasPlayableNotes)) {
            const selectText = (this.data.branding && this.data.branding.select) || defaultBranding.select;
            this.setData({ notice: selectText.ambiguityBlocked });
            return;
        }
        if (imported && ((imported.pending || imported.cloudDraft) && !imported.isDraft
            || imported.isDraft && (!imported.hasDraftBindings || imported.unisonDraft || !getSong(imported.id)?.mapping))) {
            wx.navigateTo({ url: '/subpackages/omr/mapping/mapping?id=' + readyId });
            return;
        }
        wx.navigateTo({
            url: '/subpackages/score/workbench/workbench?mode=practice&songId=' + readyId + '&role=' + selectedPartId
                + (imported?.isDraft ? '&draft=1' : ''),
        });
    },

    /** 混排总谱与试听练唱：已有可用声部绑定的 OMR 草稿可直接进工作台试听/练唱；缺映射或零音符才拦截。 */
    handleScore() {
        const { selectedSongId } = this.data;
        if (!selectedSongId) return;
        const cloudOnly = this.findSelectedCloudOnly();
        if (cloudOnly) {
            return this.syncCloudChoirScore({ choirId: cloudOnly.choirId, scoreId: cloudOnly.scoreId })
                .then((readyId) => {
                    if (readyId) this.openScoreById(readyId);
                    else if (!cloudOnly.isCloudOnly) this.openScoreById(selectedSongId);
                });
        }
        this.openScoreById(selectedSongId);
    },

    handleStart() {
        const { selectedSongId, selectedPartId } = this.data;
        if (!selectedSongId || !selectedPartId) return;
        const cloudOnly = this.findSelectedCloudOnly();
        if (cloudOnly) {
            return this.syncCloudChoirScore({ choirId: cloudOnly.choirId, scoreId: cloudOnly.scoreId })
                .then((readyId) => {
                    if (readyId) this.openPracticeById(readyId, selectedPartId);
                    else if (!cloudOnly.isCloudOnly) this.openPracticeById(selectedSongId, selectedPartId);
                });
        }
        this.openPracticeById(selectedSongId, selectedPartId);
    },

    noop() {},

    _resolveChangelog() {
        const appInst = (typeof getApp === 'function' && getApp()) || app;
        const gd = appInst && appInst.globalData;
        return appInst?.changelog || gd?.changelog || localChangelog;
    },

    openAnnouncementModal() {
        const changelogMod = this._resolveChangelog();
        const latest = this.data.announcement
            || changelogMod?.getLatestChangelog?.({ en: isEnglishLocale() })
            || null;
        if (!latest) return false;
        this.setData({
            announcement: latest,
            announcementModalOpen: true,
        });
        return true;
    },

    handleOpenAnnouncement() {
        return this.openAnnouncementModal();
    },

    handleCloseAnnouncement() {
        const changelogMod = this._resolveChangelog();
        changelogMod?.markChangelogSeen?.();
        this.setData({
            announcementModalOpen: false,
            announcementUnread: false,
        });
    },
});
