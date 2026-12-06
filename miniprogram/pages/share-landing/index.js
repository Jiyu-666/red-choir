const app = getApp();
const defaultBranding = require('../../config/branding.js');
const { getDemoSongById } = require('../../data/songs.js');
const { assertConfirmedScoreModel } = require('../../utils/songmodel.js');
const { getSong } = require('../../utils/songstore.js');
const cloudConfig = require('../../utils/cloud-config.js');
const cloudLibrary = require('../../utils/cloud-library.js');
const { PART_OPTIONS } = require('../../utils/user-profile.js');

const VALID_SHARE_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const PART_ROLES = ['S', 'A', 'T', 'B'];

function hasReadyLocalScore(songId) {
    try {
        const model = getDemoSongById(songId) || getSong(songId);
        if (!model) return false;
        if (model.rights?.contentStatus && model.rights.contentStatus !== 'active') return false;
        assertConfirmedScoreModel(model);
        return true;
    } catch (_) {
        return false;
    }
}

function isEnglishLocale() {
    try {
        const info = typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null;
        return !!(info && /^en(?:$|[-_])/i.test(info.language || ''));
    } catch (_) {
        return false;
    }
}

function resolveChoirText(raw) {
    const en = isEnglishLocale();
    const base = en ? defaultBranding.en.choir : defaultBranding.choir;
    const override = en ? (raw && raw.en && raw.en.choir) : (raw && raw.choir);
    return { ...base, ...(override || {}) };
}

Page({
    data: {
        branding: null,
        choirText: null,
        message: '',
        libraryButton: '',
        busy: false,
        mode: 'status',
        choirId: '',
        inviteCode: '',
        partRole: 'S',
        alias: '',
        partRoles: PART_ROLES,
        partOptions: PART_OPTIONS,
        shareToken: '',
        canReport: false,
        reportOpen: false,
        reportReason: 'copyright',
        reportDetail: '',
        reportMessage: '',
    },

    onLoad(options = {}) {
        const branding = (app && app.globalData && app.globalData.branding) || defaultBranding;
        const text = (branding.shareLanding) || defaultBranding.shareLanding;
        const choirText = resolveChoirText(branding);
        const context = {};
        for (const key of ['songId', 'choirId', 'inviteCode', 'shareToken']) {
            const value = options?.[key];
            if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)) context[key] = value;
        }
        app.globalData.pendingDeepLink = context;
        if (context.songId) app.globalData.pendingSelectSongId = context.songId;

        this.setData({
            branding,
            choirText,
            libraryButton: text.libraryButton,
            message: '',
            busy: false,
            mode: 'status',
            choirId: context.choirId || '',
            inviteCode: context.inviteCode || '',
            shareToken: context.shareToken || '',
            canReport: false,
            reportOpen: false,
            reportMessage: '',
        });

        if (context.songId && hasReadyLocalScore(context.songId)) {
            wx.redirectTo({
                url: '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(context.songId),
                fail: () => this.showLibraryFallback(),
            });
            return;
        }

        if (context.shareToken) {
            if (!cloudConfig.ENABLE_CLOUD_SHARE || cloudConfig.TIER_MODE === 'tier3') {
                this.setData({ message: text.tierDisabled, canReport: false });
                return;
            }
            if (!VALID_SHARE_TOKEN.test(context.shareToken)) {
                this.showLibraryFallback();
                return;
            }
            this.pendingTask = this.claimSharedScore(context.shareToken);
            return;
        }

        if (context.inviteCode) {
            if (!cloudConfig.ENABLE_CHOIR_WORKSPACE || cloudConfig.TIER_MODE !== 'tier1') {
                this.setData({ message: text.tierDisabled, canReport: false });
                return;
            }
            this.setData({
                mode: 'invite',
                inviteCode: context.inviteCode.toUpperCase(),
                choirId: context.choirId || '',
                canReport: !!context.choirId,
                message: '',
            });
            return;
        }

        this.showLibraryFallback();
    },

    async claimSharedScore(shareToken) {
        const text = (this.data.branding || defaultBranding).shareLanding || defaultBranding.shareLanding;
        this.setData({ busy: true, message: text.claiming, canReport: false });
        try {
            const res = await cloudLibrary.claimShareToken(shareToken);
            const model = res?.model || res;
            if (!model?.id) throw Object.assign(new Error('Invalid score'), { code: 'LIBRARY_INVALID_SCORE' });
            app.globalData.pendingSelectSongId = model.id;
            this.setData({ busy: false, message: '' });
            wx.redirectTo({
                url: '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(model.id),
                fail: () => this.handleLibrary(),
            });
            return model;
        } catch (error) {
            const message = {
                LIBRARY_SHARE_EXPIRED: text.expired,
                LIBRARY_SHARE_CLAIMED: text.claimed,
                LIBRARY_RIGHTS_REVOKED: text.revoked,
                LIBRARY_TIER_DISABLED: text.tierDisabled,
                LIBRARY_NOT_FOUND: text.unavailable,
                LIBRARY_INVALID_SCORE: text.unavailable,
            }[error?.code] || text.offline;
            this.setData({
                busy: false,
                message,
                canReport: error?.code !== 'LIBRARY_TIER_DISABLED',
            });
            return null;
        }
    },

    handlePartRoleTap(event) {
        const partRole = event?.currentTarget?.dataset?.role;
        if (PART_ROLES.includes(partRole)) {
            this.setData({ partRole });
        }
    },

    handleAliasInput(event) {
        this.setData({ alias: event?.detail?.value ?? '' });
    },

    async handleJoinChoir() {
        const text = (this.data.branding || defaultBranding).shareLanding || defaultBranding.shareLanding;
        if (this.data.busy) return null;
        if (!cloudConfig.ENABLE_CHOIR_WORKSPACE || cloudConfig.TIER_MODE !== 'tier1') {
            this.setData({ message: text.tierDisabled });
            return null;
        }
        this.setData({ busy: true, message: text.joining });
        try {
            const res = await cloudLibrary.joinChoir({
                inviteCode: this.data.inviteCode,
                partRole: this.data.partRole,
                alias: this.data.alias,
            });
            const choirId = res?.choir?.choirId || this.data.choirId;
            this.setData({ busy: false, message: text.joinSuccess });
            wx.redirectTo({
                url: '/subpackages/choir/workspace/workspace?choirId=' + encodeURIComponent(choirId || ''),
                fail: () => this.handleLibrary(),
            });
            return res;
        } catch (error) {
            const message = {
                LIBRARY_SHARE_EXPIRED: text.expired,
                LIBRARY_RIGHTS_REVOKED: text.revoked,
                LIBRARY_TIER_DISABLED: text.tierDisabled,
                LIBRARY_NOT_FOUND: text.unavailable,
            }[error?.code] || text.offline;
            this.setData({ busy: false, message });
            return null;
        }
    },

    handleToggleReport() {
        this.setData({ reportOpen: !this.data.reportOpen, reportMessage: '' });
    },

    handleReportReasonTap(event) {
        const reason = event?.currentTarget?.dataset?.code;
        if (reason) this.setData({ reportReason: reason });
    },

    handleReportDetailInput(event) {
        this.setData({ reportDetail: event?.detail?.value ?? '' });
    },

    async handleSubmitReport() {
        const text = (this.data.branding || defaultBranding).shareLanding || defaultBranding.shareLanding;
        if (this.data.busy) return null;
        const targetType = this.data.shareToken
            ? (this.data.shareToken.startsWith('snap-') ? 'share_snapshot' : 'share_token')
            : 'choir';
        const targetId = this.data.shareToken || this.data.choirId;
        if (!targetId) return null;
        this.setData({ busy: true });
        try {
            await cloudLibrary.reportAbuse({
                targetType,
                targetId,
                ...(this.data.choirId ? { choirId: this.data.choirId } : {}),
                reasonCode: this.data.reportReason,
                detail: this.data.reportDetail,
            });
            this.setData({ busy: false, reportOpen: false, reportMessage: text.reportDone });
            return true;
        } catch (_) {
            this.setData({ busy: false, reportMessage: text.offline });
            return false;
        }
    },

    showLibraryFallback() {
        const text = (this.data.branding || defaultBranding).shareLanding || defaultBranding.shareLanding;
        this.setData({ message: text.unavailable, libraryButton: text.libraryButton });
        this.handleLibrary();
    },

    handleLibrary() {
        wx.switchTab({ url: '/pages/select/select' });
    },
});
