const app = getApp();
const defaultBranding = require('../../../config/branding.js');
const cloudConfig = require('../../../utils/cloud-config.js');
const cloudLibrary = require('../../../utils/cloud-library.js');
const { listSongs, getSong, canForwardAndBackup, normalizeSongRights } = require('../../../utils/songstore.js');
const { getUserProfile } = require('../../../utils/user-profile.js');

const PART_ROLES = ['S', 'A', 'T', 'B'];
const PART_LABELS = { S: '女高 S', A: '女低 A', T: '男高 T', B: '男低 B' };
const PART_SHORT_NAMES = { S: '女高', A: '女低', T: '男高', B: '男低' };
const PART_ROLE_OPTIONS = [
    { code: 'S', label: '女高 S' },
    { code: 'A', label: '女低 A' },
    { code: 'T', label: '男高 T' },
    { code: 'B', label: '男低 B' },
];
const USER_PROFILE_KEY = 'dolce_user_profile_v1';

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
            homework: { ...base.homework, ...(override && override.homework ? override.homework : {}) },
        },
    };
}

function readLocalUserProfile() {
    try {
        if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') return null;
        const raw = wx.getStorageSync(USER_PROFILE_KEY);
        if (!raw || typeof raw !== 'object') return null;
        const aliasRaw = typeof raw.nickname === 'string' ? raw.nickname : (typeof raw.alias === 'string' ? raw.alias : '');
        const alias = aliasRaw.trim().slice(0, 16);
        const rawPart = raw.defaultPart || raw.partRole;
        const partRole = PART_ROLES.includes(rawPart) ? rawPart : '';
        return { alias, partRole };
    } catch (_) {
        return null;
    }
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
    if (code === 'LIBRARY_RIGHTS_REVOKED') return '授权已被撤回、作业已关闭或该合唱团已下架。';
    if (code === 'LIBRARY_RIGHTS_FORBIDDEN') return '当前账号无权执行该操作或曲目授权不允许发布。';
    if (code === 'LIBRARY_SHARE_EXPIRED') return '邀请码或作业音频已过期，请刷新或联系团长。';
    if (code === 'LIBRARY_MODERATION_REJECTED') return '提交的文本未通过安全校验，请修改后重试。';
    if (code === 'LIBRARY_NOT_FOUND') return '未找到对应合唱团、曲目或作业记录。';
    if (code === 'LIBRARY_CHOIR_FULL') return '该合唱团人数已达上限。';
    if (code === 'LIBRARY_SCORE_TOO_LARGE') return '上传的语音文件超过 3 MB 上限。';
    if (code === 'LIBRARY_STORAGE_FORBIDDEN') return '上传凭证无效或已过期，请重新录制提交。';
    if (code === 'LIBRARY_INVALID_SCORE') return error?.message || '输入内容格式不正确，请核对后重试。';
    return text.offline;
}

function buildTargetPartMap(parts) {
    const map = { S: false, A: false, T: false, B: false };
    for (const p of Array.isArray(parts) ? parts : []) {
        if (PART_ROLES.includes(p)) map[p] = true;
    }
    return map;
}

function formatMembersForView(list, text) {
    return (Array.isArray(list) ? list : []).map((m) => {
        const partShort = PART_SHORT_NAMES[m.partRole] || '';
        let roleBadge = text.memberTag;
        if (m.role === 'leader') roleBadge = text.leaderTag;
        else if (m.role === 'section_leader') roleBadge = partShort ? (partShort + text.sectionLeaderTag) : text.sectionLeaderTag;
        return {
            ...m,
            partLabel: PART_LABELS[m.partRole] || m.partRole || '-',
            roleBadge,
        };
    });
}

function formatAssignmentsForView(list, choir, text) {
    const hwText = text.homework || {};
    return (Array.isArray(list) ? list : []).map((a) => {
        const targetParts = Array.isArray(a.targetParts) ? a.targetParts : [];
        const mySub = a.mySubmission || null;
        let myStatusText = '';
        if (mySub) {
            myStatusText = mySub.status === 'reviewed' ? hwText.myStatusReviewed : hwText.myStatusSubmitted;
        }
        return {
            ...a,
            targetPartsText: targetParts.map((p) => PART_LABELS[p] || p).join(' · '),
            myStatusText,
            canSubmit: a.status === 'active' && (!choir.partRole || targetParts.includes(choir.partRole)),
        };
    });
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
        activeTab: 'scores',
        choirScores: [],
        members: [],
        assignments: [],
        publishableSongs: [],
        selectedPublishId: '',
        allowMemberPdf: false,
        partRoles: PART_ROLES,
        partRoleOptions: PART_ROLE_OPTIONS,
        createName: '',
        createDesc: '',
        createAlias: '',
        createRole: 'S',
        joinCode: '',
        joinAlias: '',
        joinRole: 'S',
        hwTitle: '',
        hwMeasureRange: '',
        hwNote: '',
        hwDueText: '',
        hwTargetParts: ['S', 'A', 'T', 'B'],
        hwTargetPartMap: { S: true, A: true, T: true, B: true },
        recordingAssignmentId: '',
        recordedClips: {},
        previewPlayingId: '',
        hwSubmitNotes: {},
        expandedSubmissionsId: '',
        submissionsByAssignment: {},
        playingHomeworkId: '',
        feedbackDrafts: {},
        reportOpen: false,
        reportTargetType: 'choir',
        reportTargetId: '',
        reportReason: 'copyright',
        reportDetail: '',
        reportNotice: '',
        createMode: false,
    },

    onLoad(options = {}) {
        const branding = resolveChoirBranding();
        const tierEnabled = cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE;
        const createMode = options?.mode === 'create';
        const requestedChoirId = typeof options?.choirId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(options.choirId)
            ? options.choirId
            : '';
        const profile = readLocalUserProfile();
        const profilePatch = {};
        if (profile?.alias) {
            profilePatch.joinAlias = profile.alias;
            profilePatch.createAlias = profile.alias;
        }
        if (profile?.partRole) {
            profilePatch.joinRole = profile.partRole;
            profilePatch.createRole = profile.partRole;
        }
        this.setData({
            branding,
            tierEnabled,
            createMode,
            activeChoirId: requestedChoirId,
            notice: tierEnabled ? '' : branding.choir.tierDisabled,
            ...profilePatch,
        });
        try {
            wx.setNavigationBarTitle({ title: createMode ? branding.choir.createTitle : branding.choir.title });
        } catch (_) { /* 忽略不支持动态标题 */ }
        this.refreshPublishableSongs();
        const hasCloud = typeof wx !== 'undefined' && wx.cloud && typeof wx.cloud.callFunction === 'function';
        if (tierEnabled && !createMode && options?.autoLoad !== false && (options?.choirId || hasCloud)) {
            this.pendingLoad = this.refreshWorkspaces({ background: !options?.choirId });
        }
    },

    onShow() {
        this.refreshPublishableSongs();
    },

    onHide() {
        this.cleanupMedia();
    },

    onUnload() {
        this.cleanupMedia();
    },

    ensureRecorder() {
        if (this._recorder) return this._recorder;
        if (typeof wx === 'undefined' || typeof wx.getRecorderManager !== 'function') return null;
        const rec = wx.getRecorderManager();
        if (typeof rec.onStop === 'function') {
            rec.onStop((res = {}) => {
                const assignmentId = this._recordingForId || this.data.recordingAssignmentId;
                this._recordingForId = '';
                if (!assignmentId) {
                    this.setData({ recordingAssignmentId: '' });
                    return;
                }
                const tempFilePath = typeof res.tempFilePath === 'string' ? res.tempFilePath : '';
                let durationSec = res.duration
                    ? Math.max(1, Math.round(Number(res.duration) / 1000))
                    : Math.max(1, Math.round((Date.now() - (this._recordStartedAt || Date.now())) / 1000));
                if (!Number.isFinite(durationSec) || durationSec < 1) durationSec = 1;
                let byteSize = Number.isSafeInteger(res.fileSize) && res.fileSize > 0 ? res.fileSize : 0;
                if (!byteSize && tempFilePath) {
                    try {
                        const fsm = wx.getFileSystemManager();
                        const stat = fsm && typeof fsm.statSync === 'function' ? fsm.statSync(tempFilePath) : null;
                        if (stat && Number.isSafeInteger(stat.size)) byteSize = stat.size;
                    } catch (_) { /* 保持默认值 */ }
                }
                this.setData({
                    recordingAssignmentId: '',
                    recordedClips: {
                        ...this.data.recordedClips,
                        [assignmentId]: { tempFilePath, durationSec, byteSize },
                    },
                });
            });
        }
        if (typeof rec.onError === 'function') {
            rec.onError(() => {
                this._recordingForId = '';
                this.setData({
                    recordingAssignmentId: '',
                    notice: '录音失败，请检查麦克风权限后重试。',
                });
            });
        }
        this._recorder = rec;
        return rec;
    },

    ensureAudioContext() {
        if (this._audioCtx) return this._audioCtx;
        if (typeof wx === 'undefined' || typeof wx.createInnerAudioContext !== 'function') return null;
        const ctx = wx.createInnerAudioContext();
        if (typeof ctx.onEnded === 'function') {
            ctx.onEnded(() => this.setData({ previewPlayingId: '', playingHomeworkId: '' }));
        }
        if (typeof ctx.onStop === 'function') {
            ctx.onStop(() => this.setData({ previewPlayingId: '', playingHomeworkId: '' }));
        }
        if (typeof ctx.onError === 'function') {
            ctx.onError(() => this.setData({
                previewPlayingId: '',
                playingHomeworkId: '',
                notice: '音频播放失败，请重试。',
            }));
        }
        this._audioCtx = ctx;
        return ctx;
    },

    stopAudioPlayback() {
        if (this._audioCtx && typeof this._audioCtx.stop === 'function') {
            try { this._audioCtx.stop(); } catch (_) {}
        }
        if (this.data.previewPlayingId || this.data.playingHomeworkId) {
            this.setData({ previewPlayingId: '', playingHomeworkId: '' });
        }
    },

    cleanupMedia() {
        if (this._recorder && this.data.recordingAssignmentId && typeof this._recorder.stop === 'function') {
            try { this._recorder.stop(); } catch (_) {}
        }
        this._recordingForId = '';
        this.stopAudioPlayback();
        if (this._audioCtx && typeof this._audioCtx.destroy === 'function') {
            try { this._audioCtx.destroy(); } catch (_) {}
        }
        this._audioCtx = null;
        if (this.data.recordingAssignmentId || this.data.previewPlayingId || this.data.playingHomeworkId) {
            this.setData({ recordingAssignmentId: '', previewPlayingId: '', playingHomeworkId: '' });
        }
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

    syncHomeworkTargetPartsForChoir(choir) {
        if (choir && choir.role === 'section_leader' && PART_ROLES.includes(choir.partRole)) {
            const parts = [choir.partRole];
            this.setData({ hwTargetParts: parts, hwTargetPartMap: buildTargetPartMap(parts) });
        } else {
            const parts = [...PART_ROLES];
            this.setData({ hwTargetParts: parts, hwTargetPartMap: buildTargetPartMap(parts) });
        }
    },

    async refreshWorkspaces(opts = {}) {
        const background = Boolean(opts && opts.background);
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (!this.data.tierEnabled) {
            if (!background) this.setData({ notice: text.tierDisabled });
            return [];
        }
        const seq = (this._workspaceSeq || 0) + 1;
        this._workspaceSeq = seq;
        if (!background) this.setData({ busy: true, notice: '' });
        try {
            const choirs = await cloudLibrary.listMyChoirs();
            if (seq !== this._workspaceSeq) return choirs;
            const currentId = choirs.some((c) => c.choirId === this.data.activeChoirId)
                ? this.data.activeChoirId
                : (choirs[0]?.choirId || '');
            const activeChoir = choirs.find((c) => c.choirId === currentId) || null;
            this.setData({
                choirs,
                activeChoirId: currentId,
                activeChoir,
                ...(background ? {} : { busy: false }),
            });
            if (activeChoir) {
                try {
                    if (typeof wx !== 'undefined' && typeof wx.setNavigationBarTitle === 'function') {
                        wx.setNavigationBarTitle({ title: activeChoir.name || text.title });
                    }
                } catch (_) { /* noop */ }
                this.syncHomeworkTargetPartsForChoir(activeChoir);
                await this.loadActiveChoirDetails(activeChoir);
            } else {
                try {
                    if (typeof wx !== 'undefined' && typeof wx.setNavigationBarTitle === 'function') {
                        wx.setNavigationBarTitle({ title: text.title });
                    }
                } catch (_) { /* noop */ }
                this.setData({ choirScores: [], members: [], assignments: [] });
            }
            return choirs;
        } catch (err) {
            if (seq === this._workspaceSeq && !background) {
                this.setData({ busy: false, notice: mapCloudError(err, text) });
            }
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
            if (target.role === 'leader' || target.role === 'section_leader') {
                members = await cloudLibrary.listChoirMembers(target.choirId);
            }
            let assignments = [];
            try {
                assignments = await cloudLibrary.listHomeworkAssignments(target.choirId);
            } catch (_) {
                assignments = [];
            }
            this.setData({
                choirScores: scores || [],
                members: formatMembersForView(members, text),
                assignments: formatAssignmentsForView(assignments, target, text),
            });
        } catch (err) {
            this.setData({ notice: mapCloudError(err, text) });
        }
    },

    handleSelectChoir(event) {
        const choirId = event?.currentTarget?.dataset?.id;
        const activeChoir = this.data.choirs.find((c) => c.choirId === choirId) || null;
        if (!activeChoir) return;
        this.cleanupMedia();
        this.setData({
            activeChoirId: choirId,
            activeChoir,
            expandedSubmissionsId: '',
            submissionsByAssignment: {},
            notice: '',
        });
        this.syncHomeworkTargetPartsForChoir(activeChoir);
        try {
            if (typeof wx !== 'undefined' && typeof wx.setNavigationBarTitle === 'function') {
                wx.setNavigationBarTitle({ title: activeChoir.name || (this.data.branding || resolveChoirBranding()).choir.title });
            }
        } catch (_) { /* noop */ }
        return this.loadActiveChoirDetails(activeChoir);
    },

    handleSwitchTab(event) {
        const tab = event?.currentTarget?.dataset?.tab;
        if (tab === 'scores' || tab === 'homework' || tab === 'members') {
            this.setData({ activeTab: tab, notice: '' });
        }
    },

    handleEnterCreateMode() {
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ createMode: true, notice: '' });
        try {
            if (typeof wx !== 'undefined' && typeof wx.setNavigationBarTitle === 'function') {
                wx.setNavigationBarTitle({ title: text.createTitle });
            }
        } catch (_) { /* noop */ }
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
        this._workspaceSeq = (this._workspaceSeq || 0) + 1;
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
                createMode: false,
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
        this._workspaceSeq = (this._workspaceSeq || 0) + 1;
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
            this.cleanupMedia();
            this.setData({ busy: false, activeChoirId: '', activeChoir: null });
            await this.refreshWorkspaces();
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleToggleSectionLeader(event) {
        const choir = this.data.activeChoir;
        const memberId = event?.currentTarget?.dataset?.id;
        if (!choir || choir.role !== 'leader' || !memberId || this.data.busy) return null;
        const target = this.data.members.find((m) => m.memberId === memberId);
        if (!target || target.role === 'leader') return null;
        const nextRole = target.role === 'section_leader' ? 'member' : 'section_leader';
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.setChoirMemberRole({
                choirId: choir.choirId,
                memberId,
                role: nextRole,
                ...(target.partRole ? { partRole: target.partRole } : {}),
            });
            this.setData({ busy: false });
            await this.loadActiveChoirDetails(choir);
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
        if (!choir || (choir.role !== 'leader' && choir.role !== 'section_leader') || !songId || this.data.busy) return null;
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
        if (!choir || (choir.role !== 'leader' && choir.role !== 'section_leader') || !scoreId || !songId || !existing || this.data.busy) return null;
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
            const profilePart = getUserProfile().defaultPart;
            const targetRole = (PART_ROLES.includes(profilePart) ? profilePart : '')
                || (PART_ROLES.includes(choir.partRole) ? choir.partRole : '')
                || 'S';
            const roleParam = '&role=' + encodeURIComponent(targetRole);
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

    // --- Homework Assignments & Audio Submissions ---
    handleHwTitleInput(e) { this.setData({ hwTitle: e?.detail?.value ?? '' }); },
    handleHwMeasureInput(e) { this.setData({ hwMeasureRange: e?.detail?.value ?? '' }); },
    handleHwNoteInput(e) { this.setData({ hwNote: e?.detail?.value ?? '' }); },
    handleHwDueInput(e) { this.setData({ hwDueText: e?.detail?.value ?? '' }); },

    handleHwToggleTargetPart(e) {
        const choir = this.data.activeChoir;
        const part = e?.currentTarget?.dataset?.role;
        if (!PART_ROLES.includes(part)) return;
        if (choir && choir.role === 'section_leader') return;
        const current = Array.isArray(this.data.hwTargetParts) ? this.data.hwTargetParts : [];
        let next;
        if (current.includes(part)) {
            if (current.length <= 1) return;
            next = current.filter((p) => p !== part);
        } else {
            next = PART_ROLES.filter((p) => current.includes(p) || p === part);
        }
        this.setData({
            hwTargetParts: next,
            hwTargetPartMap: buildTargetPartMap(next),
        });
    },

    async handleCreateHomework() {
        const choir = this.data.activeChoir;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (!choir || (choir.role !== 'leader' && choir.role !== 'section_leader') || this.data.busy) return null;
        const title = String(this.data.hwTitle || '').trim();
        if (!title) {
            this.setData({ notice: text.homework.titlePlaceholder });
            return null;
        }
        const targetParts = choir.role === 'section_leader' && PART_ROLES.includes(choir.partRole)
            ? [choir.partRole]
            : this.data.hwTargetParts;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.createHomeworkAssignment({
                choirId: choir.choirId,
                title,
                measureRange: String(this.data.hwMeasureRange || '').trim(),
                note: String(this.data.hwNote || '').trim(),
                dueText: String(this.data.hwDueText || '').trim(),
                targetParts,
            });
            this.setData({
                hwTitle: '',
                hwMeasureRange: '',
                hwNote: '',
                hwDueText: '',
                busy: false,
            });
            this.syncHomeworkTargetPartsForChoir(choir);
            await this.loadActiveChoirDetails(choir);
            return res.assignment;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleCloseHomework(event) {
        const choir = this.data.activeChoir;
        const assignmentId = event?.currentTarget?.dataset?.id;
        if (!choir || !assignmentId || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.closeHomeworkAssignment({ choirId: choir.choirId, assignmentId });
            this.setData({ busy: false });
            await this.loadActiveChoirDetails(choir);
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    handleStartRecordHomework(event) {
        const assignmentId = event?.currentTarget?.dataset?.id;
        if (!assignmentId || this.data.busy) return;
        const rec = this.ensureRecorder();
        if (!rec) {
            this.setData({ notice: '当前环境不支持录音功能。' });
            return;
        }
        this.stopAudioPlayback();
        if (this.data.recordingAssignmentId && this.data.recordingAssignmentId !== assignmentId) {
            try { rec.stop(); } catch (_) {}
        }
        this._recordingForId = assignmentId;
        this._recordStartedAt = Date.now();
        this.setData({ recordingAssignmentId: assignmentId, notice: '' });
        rec.start({
            duration: 180000,
            sampleRate: 16000,
            numberOfChannels: 1,
            encodeBitRate: 32000,
            format: 'mp3',
        });
    },

    handleStopRecordHomework() {
        if (!this._recorder || !this.data.recordingAssignmentId) return;
        try {
            this._recorder.stop();
        } catch (_) {
            this._recordingForId = '';
            this.setData({ recordingAssignmentId: '' });
        }
    },

    handleTogglePreviewHomework(event) {
        const assignmentId = event?.currentTarget?.dataset?.id;
        if (!assignmentId) return;
        if (this.data.previewPlayingId === assignmentId) {
            this.stopAudioPlayback();
            return;
        }
        const clip = this.data.recordedClips[assignmentId];
        if (!clip || !clip.tempFilePath) return;
        const ctx = this.ensureAudioContext();
        if (!ctx) {
            this.setData({ notice: '当前环境不支持音频播放。' });
            return;
        }
        this.stopAudioPlayback();
        ctx.src = clip.tempFilePath;
        this.setData({ previewPlayingId: assignmentId, playingHomeworkId: '' });
        if (typeof ctx.play === 'function') ctx.play();
    },

    handleHwSubmitNoteInput(event) {
        const assignmentId = event?.currentTarget?.dataset?.id;
        if (!assignmentId) return;
        this.setData({
            hwSubmitNotes: {
                ...this.data.hwSubmitNotes,
                [assignmentId]: event?.detail?.value ?? '',
            },
        });
    },

    async handleSubmitHomework(event) {
        const choir = this.data.activeChoir;
        const assignmentId = event?.currentTarget?.dataset?.id;
        if (!choir || !assignmentId || this.data.busy) return null;
        const clip = this.data.recordedClips[assignmentId];
        if (!clip || !clip.tempFilePath) {
            this.setData({ notice: '请先录制语音作业再提交。' });
            return null;
        }
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.stopAudioPlayback();
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.submitHomeworkAudio({
                choirId: choir.choirId,
                assignmentId,
                tempFilePath: clip.tempFilePath,
                durationSec: clip.durationSec,
                byteSize: clip.byteSize,
                note: String(this.data.hwSubmitNotes[assignmentId] || '').trim(),
                partRole: choir.partRole,
            });
            const nextClips = { ...this.data.recordedClips };
            delete nextClips[assignmentId];
            const nextNotes = { ...this.data.hwSubmitNotes };
            delete nextNotes[assignmentId];
            this.setData({
                recordedClips: nextClips,
                hwSubmitNotes: nextNotes,
                busy: false,
            });
            await this.loadActiveChoirDetails(choir);
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleWithdrawHomework(event) {
        const choir = this.data.activeChoir;
        const assignmentId = event?.currentTarget?.dataset?.id;
        const homeworkId = event?.currentTarget?.dataset?.homeworkId;
        if (!choir || (!assignmentId && !homeworkId) || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.stopAudioPlayback();
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.withdrawHomework({
                choirId: choir.choirId,
                ...(homeworkId ? { homeworkId } : { assignmentId }),
            });
            this.setData({ busy: false });
            await this.loadActiveChoirDetails(choir);
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async loadSubmissionsForAssignment(assignmentId) {
        const choir = this.data.activeChoir;
        if (!choir || !assignmentId) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        try {
            const res = await cloudLibrary.listHomeworkSubmissions({
                choirId: choir.choirId,
                assignmentId,
            });
            const items = (res.items || []).map((row) => ({
                ...row,
                partLabel: PART_LABELS[row.partRole] || row.partRole || '-',
                statusTag: row.status === 'reviewed' ? text.homework.reviewedTag : text.homework.submittedTag,
            }));
            const unsubmittedMembers = (res.unsubmittedMembers || []).map((m) => ({
                ...m,
                partLabel: PART_LABELS[m.partRole] || m.partRole || '-',
            }));
            const drafts = { ...this.data.feedbackDrafts };
            for (const row of items) {
                if (drafts[row.homeworkId] === undefined && row.feedback?.text) {
                    drafts[row.homeworkId] = row.feedback.text;
                }
            }
            this.setData({
                feedbackDrafts: drafts,
                submissionsByAssignment: {
                    ...this.data.submissionsByAssignment,
                    [assignmentId]: { items, unsubmittedMembers },
                },
            });
            return { items, unsubmittedMembers };
        } catch (err) {
            this.setData({ notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleToggleSubmissions(event) {
        const assignmentId = event?.currentTarget?.dataset?.id;
        if (!assignmentId) return null;
        if (this.data.expandedSubmissionsId === assignmentId) {
            this.setData({ expandedSubmissionsId: '' });
            return null;
        }
        this.setData({ expandedSubmissionsId: assignmentId });
        return this.loadSubmissionsForAssignment(assignmentId);
    },

    async handlePlaySubmission(event) {
        const choir = this.data.activeChoir;
        const homeworkId = event?.currentTarget?.dataset?.homeworkId;
        if (!choir || !homeworkId) return null;
        if (this.data.playingHomeworkId === homeworkId) {
            this.stopAudioPlayback();
            return null;
        }
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.stopAudioPlayback();
        this.setData({ notice: '' });
        try {
            const res = await cloudLibrary.getHomeworkAudioUrl({
                choirId: choir.choirId,
                homeworkId,
            });
            const ctx = this.ensureAudioContext();
            if (!ctx) {
                this.setData({ notice: '当前环境不支持音频播放。' });
                return res;
            }
            ctx.src = res.tempFileURL;
            this.setData({ playingHomeworkId: homeworkId, previewPlayingId: '' });
            if (typeof ctx.play === 'function') ctx.play();
            return res;
        } catch (err) {
            this.setData({ notice: mapCloudError(err, text) });
            return null;
        }
    },

    handleFeedbackInput(event) {
        const homeworkId = event?.currentTarget?.dataset?.homeworkId;
        if (!homeworkId) return;
        this.setData({
            feedbackDrafts: {
                ...this.data.feedbackDrafts,
                [homeworkId]: event?.detail?.value ?? '',
            },
        });
    },

    async handleSaveFeedback(event) {
        const choir = this.data.activeChoir;
        const homeworkId = event?.currentTarget?.dataset?.homeworkId;
        const assignmentId = event?.currentTarget?.dataset?.assignmentId;
        if (!choir || !homeworkId || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        const feedbackText = String(this.data.feedbackDrafts[homeworkId] || '').trim();
        if (!feedbackText) {
            this.setData({ notice: text.homework.feedbackPlaceholder });
            return null;
        }
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.reviewHomework({
                choirId: choir.choirId,
                homeworkId,
                feedbackText,
            });
            this.setData({ busy: false });
            if (assignmentId) await this.loadSubmissionsForAssignment(assignmentId);
            await this.loadActiveChoirDetails(choir);
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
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
                title: `邀请你加入「${choir.name}」`,
                path: `/pages/share-landing/index?choirId=${encodeURIComponent(choir.choirId)}&inviteCode=${encodeURIComponent(choir.inviteCode)}`,
            };
        }
        return { title: appName, path: '/pages/select/select' };
    },
});
