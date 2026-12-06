const app = getApp();
const defaultBranding = require('../../../config/branding.js');
const cloudConfig = require('../../../utils/cloud-config.js');
const cloudLibrary = require('../../../utils/cloud-library.js');
const { listSongs, getSong, canForwardAndBackup, normalizeSongRights } = require('../../../utils/songstore.js');

const PART_ROLES = ['S', 'A', 'T', 'B'];

function isEnglishLocale() {
    try {
        const info = typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null;
        return !!(info && /^en(?:$|[-_])/i.test(info.language || ''));
    } catch (_) {
        return false;
    }
}

function resolveChoirBranding() {
    const raw = (app && app.globalData && app.globalData.branding) || defaultBranding;
    const en = isEnglishLocale();
    const base = en ? defaultBranding.en.choir : defaultBranding.choir;
    const override = en ? (raw.en && raw.en.choir) : raw.choir;
    return {
        ...raw,
        choir: {
            ...base,
            ...(override || {}),
            errata: { ...base.errata, ...(override && override.errata ? override.errata : {}) },
        },
    };
}

function isPublishableLocalScore(model) {
    if (!model || !model.id || !model.xml) return false;
    const meta = model.meta || {};
    if (meta.reviewStatus === 'draft' || model.hasAmbiguity || meta.hasAmbiguity) return false;
    const bindings = model.mapping?.bindings;
    if (!Array.isArray(bindings) || bindings.length !== 4 || !bindings.every((b) => b && b.confirmed === true)) {
        return false;
    }
    const rights = normalizeSongRights(model);
    if (rights.contentStatus !== 'active') return false;
    if (rights.licenseSource === 'private_rehearsal') return false;
    if (rights.visibility === 'choir_only' || rights.visibility === 'share_readonly') return false;
    return canForwardAndBackup(model) || rights.licenseSource === 'public_domain' || rights.licenseSource === 'original_cc0';
}

function mapCloudError(error, text) {
    const code = error?.code;
    if (code === 'LIBRARY_TIER_DISABLED') return text.tierDisabled;
    if (code === 'LIBRARY_VERSION_CONFLICT') return text.versionConflict;
    if (code === 'LIBRARY_RIGHTS_REVOKED') return '授权已被撤回或该工作区已下架。';
    if (code === 'LIBRARY_RIGHTS_FORBIDDEN') return '当前账号无权执行该操作或曲目授权不允许发布。';
    if (code === 'LIBRARY_SHARE_EXPIRED') return '邀请码已过期，请联系团长重置。';
    if (code === 'LIBRARY_MODERATION_REJECTED') return '提交的文本未通过安全校验，请修改后重试。';
    if (code === 'LIBRARY_NOT_FOUND') return '未找到对应排练工作区或曲目。';
    if (code === 'LIBRARY_CHOIR_FULL') return '该排练工作区人数已达上限。';
    return text.offline;
}

Page({
    data: {
        branding: null,
        tierEnabled: false,
        busy: false,
        notice: '',
        choirs: [],
        activeChoirId: '',
        activeChoir: null,
        choirScores: [],
        members: [],
        publishableSongs: [],
        selectedPublishId: '',
        allowMemberPdf: false,
        partRoles: PART_ROLES,
        createName: '',
        createDesc: '',
        createAlias: '',
        createRole: 'S',
        joinCode: '',
        joinAlias: '',
        joinRole: 'S',
        reportOpen: false,
        reportTargetType: 'choir',
        reportTargetId: '',
        reportReason: 'copyright',
        reportDetail: '',
        reportNotice: '',
    },

    onLoad(options = {}) {
        const branding = resolveChoirBranding();
        const tierEnabled = cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE;
        const requestedChoirId = typeof options?.choirId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(options.choirId)
            ? options.choirId
            : '';
        this.setData({
            branding,
            tierEnabled,
            activeChoirId: requestedChoirId,
            notice: tierEnabled ? '' : branding.choir.tierDisabled,
        });
        try {
            wx.setNavigationBarTitle({ title: branding.choir.title });
        } catch (_) { /* 忽略不支持动态标题 */ }
        this.refreshPublishableSongs();
        if (tierEnabled && options?.autoLoad !== false && options?.choirId) {
            this.pendingLoad = this.refreshWorkspaces();
        }
    },

    onShow() {
        this.refreshPublishableSongs();
    },

    refreshPublishableSongs() {
        let songs = [];
        try { songs = listSongs().filter(isPublishableLocalScore); } catch (_) { songs = []; }
        const publishableSongs = songs.map((m) => ({
            id: m.id,
            title: m.title,
            revision: m.revision,
        }));
        const selectedPublishId = publishableSongs.some((s) => s.id === this.data.selectedPublishId)
            ? this.data.selectedPublishId
            : (publishableSongs[0]?.id || '');
        this.setData({ publishableSongs, selectedPublishId });
    },

    async refreshWorkspaces() {
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (!this.data.tierEnabled) {
            this.setData({ notice: text.tierDisabled });
            return [];
        }
        this.setData({ busy: true, notice: '' });
        try {
            const choirs = await cloudLibrary.listMyChoirs();
            const currentId = choirs.some((c) => c.choirId === this.data.activeChoirId)
                ? this.data.activeChoirId
                : (choirs[0]?.choirId || '');
            const activeChoir = choirs.find((c) => c.choirId === currentId) || null;
            this.setData({ choirs, activeChoirId: currentId, activeChoir, busy: false });
            if (activeChoir) {
                await this.loadActiveChoirDetails(activeChoir);
            } else {
                this.setData({ choirScores: [], members: [] });
            }
            return choirs;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return [];
        }
    },

    async loadActiveChoirDetails(choir) {
        const target = choir || this.data.activeChoir;
        if (!target) return;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        try {
            const scores = await cloudLibrary.listChoirScores(target.choirId);
            let members = [];
            if (target.role === 'leader') {
                members = await cloudLibrary.listChoirMembers(target.choirId);
            }
            this.setData({ choirScores: scores || [], members: members || [] });
        } catch (err) {
            this.setData({ notice: mapCloudError(err, text) });
        }
    },

    handleSelectChoir(event) {
        const choirId = event?.currentTarget?.dataset?.id;
        const activeChoir = this.data.choirs.find((c) => c.choirId === choirId) || null;
        if (!activeChoir) return;
        this.setData({ activeChoirId: choirId, activeChoir, notice: '' });
        return this.loadActiveChoirDetails(activeChoir);
    },

    handleCreateNameInput(e) { this.setData({ createName: e?.detail?.value ?? '' }); },
    handleCreateDescInput(e) { this.setData({ createDesc: e?.detail?.value ?? '' }); },
    handleCreateAliasInput(e) { this.setData({ createAlias: e?.detail?.value ?? '' }); },
    handleCreateRoleTap(e) {
        const role = e?.currentTarget?.dataset?.role;
        if (PART_ROLES.includes(role)) this.setData({ createRole: role });
    },

    async handleCreateChoir() {
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (!this.data.tierEnabled || this.data.busy) return null;
        const name = String(this.data.createName || '').trim();
        if (!name) {
            this.setData({ notice: text.choirNamePlaceholder });
            return null;
        }
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.createChoir({
                name,
                description: String(this.data.createDesc || '').trim(),
                alias: String(this.data.createAlias || '').trim(),
                partRole: this.data.createRole,
            });
            const choir = res.choir;
            this.setData({
                createName: '',
                createDesc: '',
                createAlias: '',
                activeChoirId: choir.choirId,
                busy: false,
            });
            await this.refreshWorkspaces();
            return choir;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    handleJoinCodeInput(e) { this.setData({ joinCode: e?.detail?.value ?? '' }); },
    handleJoinAliasInput(e) { this.setData({ joinAlias: e?.detail?.value ?? '' }); },
    handleJoinRoleTap(e) {
        const role = e?.currentTarget?.dataset?.role;
        if (PART_ROLES.includes(role)) this.setData({ joinRole: role });
    },

    async handleJoinChoir() {
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (!this.data.tierEnabled || this.data.busy) return null;
        const inviteCode = String(this.data.joinCode || '').trim().toUpperCase();
        if (!inviteCode) {
            this.setData({ notice: text.inviteCodePlaceholder });
            return null;
        }
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.joinChoir({
                inviteCode,
                alias: String(this.data.joinAlias || '').trim(),
                partRole: this.data.joinRole,
            });
            this.setData({
                joinCode: '',
                joinAlias: '',
                activeChoirId: res.choir.choirId,
                busy: false,
            });
            await this.refreshWorkspaces();
            return res.choir;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleRotateInviteCode() {
        const choir = this.data.activeChoir;
        if (!choir || choir.role !== 'leader' || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.rotateInviteCode(choir.choirId);
            const updated = { ...choir, inviteCode: res.inviteCode, inviteCodeExpiresAt: res.inviteCodeExpiresAt };
            this.setData({
                activeChoir: updated,
                choirs: this.data.choirs.map((c) => (c.choirId === choir.choirId ? updated : c)),
                busy: false,
            });
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    handleCopyInviteCode() {
        const code = this.data.activeChoir?.inviteCode;
        if (!code) return;
        if (typeof wx !== 'undefined' && typeof wx.setClipboardData === 'function') {
            wx.setClipboardData({ data: code });
        }
        this.setData({ notice: `${this.data.branding.choir.inviteCodePrefix}${code}` });
    },

    async handleLeaveChoir() {
        const choir = this.data.activeChoir;
        if (!choir || choir.role === 'leader' || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.leaveChoir(choir.choirId);
            this.setData({ busy: false, activeChoirId: '', activeChoir: null });
            await this.refreshWorkspaces();
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleRevokeMember(event) {
        const choir = this.data.activeChoir;
        const memberId = event?.currentTarget?.dataset?.id;
        if (!choir || choir.role !== 'leader' || !memberId || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.revokeChoirMember({ choirId: choir.choirId, memberId });
            this.setData({ busy: false });
            await this.loadActiveChoirDetails(choir);
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    handleSelectPublishSong(event) {
        const id = event?.currentTarget?.dataset?.id;
        if (id) this.setData({ selectedPublishId: id });
    },

    handleToggleAllowPdf(event) {
        const val = typeof event?.detail?.value === 'boolean' ? event.detail.value : !this.data.allowMemberPdf;
        this.setData({ allowMemberPdf: val });
    },

    async handlePublishScore() {
        const choir = this.data.activeChoir;
        const songId = this.data.selectedPublishId;
        if (!choir || choir.role !== 'leader' || !songId || this.data.busy) return null;
        const model = getSong(songId);
        if (!model) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.publishChoirScore(choir.choirId, model, {
                allowVectorPdfExport: this.data.allowMemberPdf,
            });
            this.setData({ busy: false });
            await this.loadActiveChoirDetails(choir);
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleUpdateScore(event) {
        const choir = this.data.activeChoir;
        const scoreId = event?.currentTarget?.dataset?.scoreId;
        const songId = event?.currentTarget?.dataset?.songId || this.data.selectedPublishId;
        const existing = this.data.choirScores.find((s) => s.scoreId === scoreId);
        if (!choir || choir.role !== 'leader' || !scoreId || !songId || !existing || this.data.busy) return null;
        const model = getSong(songId);
        if (!model) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.updateChoirScore(choir.choirId, scoreId, model, {
                expectedVersion: existing.version,
                allowVectorPdfExport: this.data.allowMemberPdf,
            });
            this.setData({ busy: false });
            await this.loadActiveChoirDetails(choir);
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleOpenChoirScore(event) {
        const choir = this.data.activeChoir;
        const scoreId = event?.currentTarget?.dataset?.scoreId;
        if (!choir || !scoreId || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const model = await cloudLibrary.getChoirScore(choir.choirId, scoreId);
            this.setData({ busy: false });
            const roleParam = choir.partRole ? '&role=' + encodeURIComponent(choir.partRole) : '';
            wx.navigateTo({
                url: '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(model.id) + roleParam,
            });
            return model;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    handleOpenErrata(event) {
        const choir = this.data.activeChoir;
        const scoreId = event?.currentTarget?.dataset?.scoreId;
        if (!choir || !scoreId) return;
        const score = this.data.choirScores.find((s) => s.scoreId === scoreId);
        const query = [
            'choirId=' + encodeURIComponent(choir.choirId),
            'scoreId=' + encodeURIComponent(scoreId),
            'role=' + encodeURIComponent(choir.role || 'member'),
            score?.revision ? 'scoreRevision=' + encodeURIComponent(score.revision) : '',
            score?.title ? 'scoreTitle=' + encodeURIComponent(score.title) : '',
        ].filter(Boolean).join('&');
        wx.navigateTo({ url: '/subpackages/choir/errata/errata?' + query });
    },

    handleOpenReport(event) {
        const targetType = event?.currentTarget?.dataset?.targetType || 'choir';
        const targetId = event?.currentTarget?.dataset?.targetId || this.data.activeChoir?.choirId || '';
        if (!targetId) return;
        this.setData({
            reportOpen: true,
            reportTargetType: targetType,
            reportTargetId: targetId,
            reportDetail: '',
            reportNotice: '',
        });
    },

    handleCloseReport() {
        this.setData({ reportOpen: false });
    },

    handleReportReasonTap(event) {
        const reason = event?.currentTarget?.dataset?.code;
        if (reason) this.setData({ reportReason: reason });
    },

    handleReportDetailInput(event) {
        this.setData({ reportDetail: event?.detail?.value ?? '' });
    },

    async handleSubmitReport() {
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (this.data.busy || !this.data.reportTargetId) return null;
        this.setData({ busy: true, reportNotice: '' });
        try {
            const res = await cloudLibrary.reportAbuse({
                targetType: this.data.reportTargetType,
                targetId: this.data.reportTargetId,
                choirId: this.data.activeChoir?.choirId || null,
                reasonCode: this.data.reportReason,
                detail: this.data.reportDetail,
            });
            this.setData({ busy: false, reportOpen: false, reportNotice: text.reportSubmitted });
            if (res.targetStatus === 'takedown') {
                await this.refreshWorkspaces();
            }
            return res;
        } catch (err) {
            this.setData({ busy: false, reportNotice: mapCloudError(err, text) });
            return null;
        }
    },

    onShareAppMessage() {
        const choir = this.data.activeChoir;
        const appName = this.data.branding?.appName || defaultBranding.appName;
        if (choir?.inviteCode) {
            return {
                title: `${appName} · ${choir.name}`,
                path: `/pages/share-landing/index?choirId=${encodeURIComponent(choir.choirId)}&inviteCode=${encodeURIComponent(choir.inviteCode)}`,
            };
        }
        return { title: appName, path: '/pages/select/select' };
    },
});
