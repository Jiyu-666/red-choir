const app = getApp();
const defaultBranding = require('../../../config/branding.js');
const cloudConfig = require('../../../utils/cloud-config.js');
const cloudLibrary = require('../../../utils/cloud-library.js');
const { PART_OPTIONS } = require('../../../utils/user-profile.js');

const PART_ROLES = ['S', 'A', 'T', 'B'];

function isEnglishLocale() {
    try {
        const info = typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null;
        return !!(info && /^en(?:$|[-_])/i.test(info.language || ''));
    } catch (_) {
        return false;
    }
}

function resolveErrataBranding() {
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

Page({
    data: {
        branding: null,
        tierEnabled: false,
        busy: false,
        notice: '',
        infoNotice: '',
        choirId: '',
        scoreId: '',
        scoreTitle: '',
        scoreRevision: '',
        isLeader: false,
        measureNumber: '1',
        occurrenceIndex: 0,
        partRole: 'S',
        partRoles: PART_ROLES,
        partOptions: PART_OPTIONS,
        issueKind: 'wrong-pitch',
        note: '',
        resolutionNotes: {},
        items: [],
    },

    onLoad(options = {}) {
        const branding = resolveErrataBranding();
        const tierEnabled = cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE;
        const choirId = typeof options?.choirId === 'string' ? options.choirId : '';
        const scoreId = typeof options?.scoreId === 'string' ? options.scoreId : '';
        const scoreTitle = typeof options?.scoreTitle === 'string' ? decodeURIComponent(options.scoreTitle) : '';
        const scoreRevision = typeof options?.scoreRevision === 'string' ? options.scoreRevision : '';
        const partRole = PART_ROLES.includes(options?.partRole) ? options.partRole : 'S';
        const measureNumber = options?.measureNumber ? String(options.measureNumber) : '1';
        const occ = Number(options?.occurrenceIndex);
        const occurrenceIndex = Number.isSafeInteger(occ) && occ >= 0 ? occ : 0;
        const isLeader = options?.role === 'leader' || options?.role === 'cto';

        this.setData({
            branding,
            tierEnabled,
            choirId,
            scoreId,
            scoreTitle,
            scoreRevision,
            partRole,
            measureNumber,
            occurrenceIndex,
            isLeader,
            notice: tierEnabled ? '' : branding.choir.tierDisabled,
        });
        try {
            wx.setNavigationBarTitle({ title: branding.choir.errata.title });
        } catch (_) { /* 忽略不支持动态标题 */ }

        if (tierEnabled && choirId && options?.autoLoad !== false) {
            this.pendingLoad = this.refreshErrata();
        }
    },

    async refreshErrata() {
        const text = (this.data.branding || resolveErrataBranding()).choir;
        if (!this.data.tierEnabled || !this.data.choirId) return [];
        this.setData({ busy: true, notice: '' });
        try {
            const items = await cloudLibrary.listErrata({
                choirId: this.data.choirId,
                ...(this.data.scoreId ? { scoreId: this.data.scoreId } : {}),
            });
            this.setData({ items: items || [], busy: false });
            return items || [];
        } catch (err) {
            this.setData({
                busy: false,
                notice: err?.code === 'LIBRARY_TIER_DISABLED' ? text.tierDisabled : text.offline,
            });
            return [];
        }
    },

    handleMeasureInput(e) { this.setData({ measureNumber: e?.detail?.value ?? '' }); },
    handleOccurrenceInput(e) {
        const parsed = Number(e?.detail?.value);
        this.setData({ occurrenceIndex: Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0 });
    },
    handlePartRoleTap(e) {
        const role = e?.currentTarget?.dataset?.role;
        if (PART_ROLES.includes(role)) this.setData({ partRole: role });
    },
    handleIssueKindTap(e) {
        const kind = e?.currentTarget?.dataset?.code;
        if (kind) this.setData({ issueKind: kind });
    },
    handleNoteInput(e) { this.setData({ note: e?.detail?.value ?? '' }); },

    handleResolutionNoteInput(e) {
        const id = e?.currentTarget?.dataset?.id;
        if (!id) return;
        this.setData({
            resolutionNotes: { ...this.data.resolutionNotes, [id]: e?.detail?.value ?? '' },
        });
    },

    async handleSubmitErrata() {
        const choirText = (this.data.branding || resolveErrataBranding()).choir;
        const errataText = choirText.errata;
        if (!this.data.tierEnabled || this.data.busy) return null;
        if (!this.data.choirId || !this.data.scoreId) {
            this.setData({ notice: choirText.offline });
            return null;
        }
        const measureNumber = String(this.data.measureNumber || '').trim();
        if (!measureNumber) {
            this.setData({ notice: errataText.measurePlaceholder });
            return null;
        }
        this.setData({ busy: true, notice: '', infoNotice: errataText.submitting });
        try {
            const res = await cloudLibrary.submitErrata({
                choirId: this.data.choirId,
                scoreId: this.data.scoreId,
                ...(this.data.scoreRevision ? { scoreRevision: this.data.scoreRevision } : {}),
                measureNumber,
                occurrenceIndex: this.data.occurrenceIndex,
                partRole: this.data.partRole,
                issueKind: this.data.issueKind,
                note: String(this.data.note || '').trim(),
            });
            this.setData({ busy: false, note: '', infoNotice: errataText.submitted });
            await this.refreshErrata();
            return res;
        } catch (err) {
            const msg = err?.code === 'LIBRARY_MODERATION_REJECTED'
                ? errataText.moderationBlocked
                : (err?.code === 'LIBRARY_TIER_DISABLED' ? choirText.tierDisabled : choirText.offline);
            this.setData({ busy: false, infoNotice: '', notice: msg });
            return null;
        }
    },

    async handleResolveErrata(event) {
        const choirText = (this.data.branding || resolveErrataBranding()).choir;
        const errataText = choirText.errata;
        const errataId = event?.currentTarget?.dataset?.id;
        const status = event?.currentTarget?.dataset?.status || 'resolved';
        if (!errataId || !this.data.isLeader || this.data.busy) return null;
        const resolutionNote = String(this.data.resolutionNotes?.[errataId] || '').trim();
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.resolveErrata({
                choirId: this.data.choirId,
                errataId,
                status,
                resolutionNote,
            });
            this.setData({ busy: false });
            await this.refreshErrata();
            return res;
        } catch (err) {
            const msg = err?.code === 'LIBRARY_MODERATION_REJECTED'
                ? errataText.moderationBlocked
                : choirText.offline;
            this.setData({ busy: false, notice: msg });
            return null;
        }
    },

    async handleReportErrata(event) {
        const choirText = (this.data.branding || resolveErrataBranding()).choir;
        const errataId = event?.currentTarget?.dataset?.id;
        if (!errataId || this.data.busy) return null;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.reportAbuse({
                targetType: 'errata',
                targetId: errataId,
                choirId: this.data.choirId,
                reasonCode: 'other',
            });
            this.setData({ busy: false, infoNotice: choirText.reportSubmitted });
            await this.refreshErrata();
            return res;
        } catch (_) {
            this.setData({ busy: false, notice: choirText.offline });
            return null;
        }
    },
});
