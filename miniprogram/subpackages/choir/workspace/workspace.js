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
const CHOIR_HOME_CACHE_KEY = 'dolce_choir_home_cache_v1';
const CHECKIN_DURATION_OPTIONS = [
    { min: 15, label: '15分钟', labelEn: '15m' },
    { min: 30, label: '30分钟', labelEn: '30m' },
    { min: 60, label: '60分钟', labelEn: '60m' },
    { min: 120, label: '2小时', labelEn: '2h' },
    { min: 0, label: '自定义', labelEn: 'Custom' },
];
const CHECKIN_RADIUS_OPTIONS = [50, 100, 200, 500, 1000];

function isChoirCtoRole(role) {
    return role === 'cto';
}

function isChoirAdminRole(role) {
    return role === 'cto' || role === 'leader';
}

function isChoirStaffRole(role) {
    return role === 'cto' || role === 'leader' || role === 'section_leader';
}

function roleFlagsForChoir(choir) {
    const role = choir && choir.role ? choir.role : '';
    const isCto = isChoirCtoRole(role);
    const isLeader = isChoirAdminRole(role);
    const isStaff = isChoirStaffRole(role);
    return {
        isCto,
        isLeader,
        canManageChoir: isLeader,
        canManageCheckins: isLeader,
        canCreateHomework: isStaff,
        canPublishScore: isStaff,
    };
}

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
            checkin: { ...base.checkin, ...(override && override.checkin ? override.checkin : {}) },
        },
    };
}

function resolveApi(page, name) {
    const injected = page && page._choirApi;
    if (injected && typeof injected[name] === 'function') {
        return (...args) => injected[name](...args);
    }
    return (...args) => cloudLibrary[name](...args);
}

function callWxAsync(fn, opts = {}) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const doneOk = (res) => { if (!settled) { settled = true; resolve(res); } };
        const doneErr = (err) => { if (!settled) { settled = true; reject(err); } };
        try {
            const ret = fn({ ...opts, success: doneOk, fail: doneErr });
            if (ret && typeof ret.then === 'function') {
                ret.then(doneOk, doneErr);
            }
        } catch (err) {
            doneErr(err);
        }
    });
}

function isLocationPermissionError(err) {
    const msg = String(err?.errMsg || err?.message || '').toLowerCase();
    return msg.includes('auth deny')
        || msg.includes('auth denied')
        || msg.includes('permission')
        || msg.includes('authorize')
        || msg.includes('denied');
}

function pad2(n) {
    return n < 10 ? '0' + n : String(n);
}

function formatCheckinWindow(startsAt, endsAt) {
    const s = new Date(startsAt);
    const e = new Date(endsAt);
    if (!Number.isFinite(s.getTime()) || !Number.isFinite(e.getTime())) return '';
    const sDay = `${pad2(s.getMonth() + 1)}-${pad2(s.getDate())}`;
    const sTime = `${pad2(s.getHours())}:${pad2(s.getMinutes())}`;
    const eDay = `${pad2(e.getMonth() + 1)}-${pad2(e.getDate())}`;
    const eTime = `${pad2(e.getHours())}:${pad2(e.getMinutes())}`;
    return sDay === eDay ? `${sDay} ${sTime} ~ ${eTime}` : `${sDay} ${sTime} ~ ${eDay} ${eTime}`;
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
    if (code === 'OUT_OF_RANGE') {
        const dist = error?.distanceMeters !== undefined ? error.distanceMeters : '?';
        const rad = error?.radiusMeters !== undefined ? error.radiusMeters : '?';
        return `不在签到范围内，当前距离 ${dist} 米，要求 ${rad} 米内`;
    }
    if (code === 'CHECKIN_EXPIRED') return '本次签到已截止，无法再定位签到。';
    if (code === 'CHECKIN_CLOSED') return '本次签到已结束。';
    if (code === 'CHECKIN_NOT_STARTED') return '本次签到尚未开始，请稍后再试。';
    return text.offline;
}

function formatCheckinSessionsForView(list, choir, text) {
    const chkText = text.checkin || {};
    const en = isEnglishLocale();
    return (Array.isArray(list) ? list : []).map((item) => {
        const phase = item.phase || 'closed';
        let phaseLabel = chkText.phaseClosed || '已结束';
        let phaseClass = 'checkin-phase-closed';
        if (phase === 'open') {
            phaseLabel = chkText.phaseOpen || '进行中';
            phaseClass = 'checkin-phase-open';
        } else if (phase === 'upcoming') {
            phaseLabel = chkText.phaseUpcoming || '未开始';
            phaseClass = 'checkin-phase-upcoming';
        } else if (phase === 'ended') {
            phaseLabel = chkText.phaseEnded || '已截止';
            phaseClass = 'checkin-phase-closed';
        }
        const locName = (item.location && item.location.name) || (en ? 'Rehearsal Venue' : '排练签到点');
        const radius = item.radiusMeters || 200;
        const locationLine = en ? `${locName} · ${radius}m` : `${locName} · ${radius}米内`;
        const myRec = item.myRecord || null;
        const myStatus = myRec && myRec.status ? myRec.status : '';
        let myStatusLabel = '';
        let myStatusNote = '';
        if (myStatus === 'present') {
            myStatusLabel = chkText.statusPresent || '已签到';
            if (myRec.source === 'leader_manual') {
                myStatusNote = en ? 'Marked by leader' : '团长补签';
            } else if (myRec.distanceMeters !== null && myRec.distanceMeters !== undefined) {
                myStatusNote = en ? `${myRec.distanceMeters}m away` : `距离 ${myRec.distanceMeters} 米`;
            }
        } else if (myStatus === 'leave') {
            myStatusLabel = chkText.statusLeave || '请假';
        }
        const stats = item.stats || null;
        const statsLine = stats
            ? `${chkText.statusPresent} ${stats.presentCount || 0} · ${chkText.statusLeave} ${stats.leaveCount || 0} · ${chkText.statusAbsent} ${stats.absentCount || 0}`
            : '';
        return {
            ...item,
            phaseLabel,
            phaseClass,
            timeWindowText: formatCheckinWindow(item.startsAt, item.endsAt),
            locationLine,
            myStatus,
            myStatusLabel,
            myStatusNote,
            canGpsCheckin: phase === 'open' && myStatus !== 'present',
            canClose: Boolean(choir && isChoirAdminRole(choir.role) && (phase === 'open' || phase === 'upcoming')),
            statsLine,
        };
    });
}

function buildTargetPartMap(parts) {
    const map = { S: false, A: false, T: false, B: false };
    for (const p of Array.isArray(parts) ? parts : []) {
        if (PART_ROLES.includes(p)) map[p] = true;
    }
    return map;
}

function formatMembersForView(list, text, activeChoir) {
    const activeRole = activeChoir && activeChoir.role ? activeChoir.role : '';
    const isCto = isChoirCtoRole(activeRole);
    return (Array.isArray(list) ? list : []).map((m) => {
        const partShort = PART_SHORT_NAMES[m.partRole] || '';
        let roleBadge = text.memberTag;
        if (m.role === 'cto') roleBadge = text.ctoTag || 'CTO';
        else if (m.role === 'leader') roleBadge = text.leaderTag;
        else if (m.role === 'section_leader') roleBadge = partShort ? (partShort + text.sectionLeaderTag) : text.sectionLeaderTag;
        const isActiveMember = !m.status || m.status === 'active';
        const canToggleLeader = Boolean(isCto && isActiveMember && m.role !== 'cto');
        const canToggleSectionLeader = Boolean(
            isActiveMember && ((isCto && m.role !== 'cto') || (activeRole === 'leader' && m.role !== 'leader' && m.role !== 'cto'))
        );
        const canRevoke = Boolean(
            isActiveMember && ((isCto && m.role !== 'cto') || (activeRole === 'leader' && m.role !== 'leader' && m.role !== 'cto'))
        );
        return {
            ...m,
            partLabel: PART_LABELS[m.partRole] || m.partRole || '-',
            roleBadge,
            canToggleLeader,
            canToggleSectionLeader,
            canRevoke,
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
        isCto: false,
        isLeader: false,
        canManageChoir: false,
        canManageCheckins: false,
        canCreateHomework: false,
        canPublishScore: false,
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
        checkinSessions: [],
        checkinSubView: 'sessions',
        showCreateCheckin: false,
        checkinTitle: '排练签到',
        checkinDurationMin: 30,
        checkinDurationOptions: CHECKIN_DURATION_OPTIONS,
        checkinCustomStart: '19:00',
        checkinCustomEnd: '20:00',
        checkinLocation: null,
        checkinRadius: 200,
        checkinRadiusOptions: CHECKIN_RADIUS_OPTIONS,
        checkinBusyId: '',
        expandedCheckinId: '',
        checkinDetailsById: {},
        checkinSummary: null,
        isEnglish: false,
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
        const en = isEnglishLocale();
        const tierEnabled = cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE;
        const createMode = options?.mode === 'create';
        this._choirApi = options && options.choirApi ? options.choirApi : null;
        let requestedChoirId = typeof options?.choirId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(options.choirId)
            ? options.choirId
            : '';
        if (!requestedChoirId) {
            try {
                const cached = typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function'
                    ? wx.getStorageSync(CHOIR_HOME_CACHE_KEY)
                    : null;
                if (cached && typeof cached.activeChoirId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(cached.activeChoirId)) {
                    requestedChoirId = cached.activeChoirId;
                }
            } catch (_) { /* ignore */ }
        }
        const requestedTab = (options?.tab === 'checkin' || options?.tab === 'homework' || options?.tab === 'members' || options?.tab === 'scores')
            ? options.tab
            : 'scores';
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
            isEnglish: en,
            tierEnabled,
            createMode,
            activeChoirId: requestedChoirId,
            activeTab: requestedTab,
            checkinTitle: en ? 'Rehearsal Check-in' : '排练签到',
            notice: tierEnabled ? '' : branding.choir.tierDisabled,
            ...profilePatch,
        });
        try {
            wx.setNavigationBarTitle({ title: createMode ? branding.choir.createTitle : branding.choir.title });
        } catch (_) { /* 忽略不支持动态标题 */ }
        this.refreshPublishableSongs();
        const hasCloud = typeof wx !== 'undefined' && wx.cloud && typeof wx.cloud.callFunction === 'function';
        if (tierEnabled && !createMode && options?.autoLoad !== false && (options?.choirId || this._choirApi || hasCloud)) {
            this.pendingLoad = this.refreshWorkspaces({ background: !options?.choirId && !this._choirApi });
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
            const choirs = await resolveApi(this, 'listMyChoirs')();
            if (seq !== this._workspaceSeq) return choirs;
            const currentId = choirs.some((c) => c.choirId === this.data.activeChoirId)
                ? this.data.activeChoirId
                : (choirs[0]?.choirId || '');
            const activeChoir = choirs.find((c) => c.choirId === currentId) || null;
            this.setData({
                choirs,
                activeChoirId: currentId,
                activeChoir,
                ...roleFlagsForChoir(activeChoir),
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
                this.setData({ choirScores: [], members: [], assignments: [], checkinSessions: [], checkinSummary: null });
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
            const scores = await resolveApi(this, 'listChoirScores')(target.choirId);
            let members = [];
            if (isChoirStaffRole(target.role)) {
                members = await resolveApi(this, 'listChoirMembers')(target.choirId);
            }
            let assignments = [];
            try {
                assignments = await resolveApi(this, 'listHomeworkAssignments')(target.choirId);
            } catch (_) {
                assignments = [];
            }
            let checkinItems = [];
            try {
                const chkRes = await resolveApi(this, 'listChoirCheckins')(target.choirId, { limit: 20 });
                checkinItems = Array.isArray(chkRes?.items) ? chkRes.items : (Array.isArray(chkRes) ? chkRes : []);
            } catch (_) {
                checkinItems = [];
            }
            this.setData({
                choirScores: scores || [],
                members: formatMembersForView(members, text, target),
                assignments: formatAssignmentsForView(assignments, target, text),
                checkinSessions: formatCheckinSessionsForView(checkinItems, target, text),
            });
            if (
                this.data.activeTab === 'checkin'
                && this.data.checkinSubView === 'summary'
                && isChoirStaffRole(target.role)
            ) {
                await this.loadCheckinSummary(target);
            }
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
            ...roleFlagsForChoir(activeChoir),
            expandedSubmissionsId: '',
            submissionsByAssignment: {},
            expandedCheckinId: '',
            checkinDetailsById: {},
            checkinSummary: null,
            checkinSubView: 'sessions',
            showCreateCheckin: false,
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
        if (tab === 'scores' || tab === 'homework' || tab === 'checkin' || tab === 'members') {
            this.setData({ activeTab: tab, notice: '' });
            if (tab === 'checkin' && this.data.activeChoir) {
                if (
                    this.data.checkinSubView === 'summary'
                    && isChoirStaffRole(this.data.activeChoir.role)
                ) {
                    return this.loadCheckinSummary();
                }
                return this.loadCheckins();
            }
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
        if (!choir || !isChoirAdminRole(choir.role) || this.data.busy) return null;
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
        if (!choir || isChoirAdminRole(choir.role) || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await cloudLibrary.leaveChoir(choir.choirId);
            this.cleanupMedia();
            this.setData({ busy: false, activeChoirId: '', activeChoir: null, ...roleFlagsForChoir(null) });
            await this.refreshWorkspaces();
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleToggleLeader(event) {
        const choir = this.data.activeChoir;
        const memberId = event?.currentTarget?.dataset?.id;
        if (!choir || !isChoirCtoRole(choir.role) || !memberId || this.data.busy) return null;
        const target = this.data.members.find((m) => m.memberId === memberId);
        if (!target || target.role === 'cto') return null;
        const nextRole = target.role === 'leader' ? 'member' : 'leader';
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await resolveApi(this, 'setChoirMemberRole')({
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

    async handleToggleSectionLeader(event) {
        const choir = this.data.activeChoir;
        const memberId = event?.currentTarget?.dataset?.id;
        if (!choir || !isChoirAdminRole(choir.role) || !memberId || this.data.busy) return null;
        const target = this.data.members.find((m) => m.memberId === memberId);
        if (!target || target.role === 'cto') return null;
        if (!isChoirCtoRole(choir.role) && target.role === 'leader') return null;
        const nextRole = target.role === 'section_leader' ? 'member' : 'section_leader';
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await resolveApi(this, 'setChoirMemberRole')({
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
        if (!choir || !isChoirAdminRole(choir.role) || !memberId || this.data.busy) return null;
        const target = this.data.members.find((m) => m.memberId === memberId);
        if (target && (target.role === 'cto' || (!isChoirCtoRole(choir.role) && target.role === 'leader'))) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await resolveApi(this, 'revokeChoirMember')({ choirId: choir.choirId, memberId });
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
        if (!choir || !isChoirStaffRole(choir.role) || !songId || this.data.busy) return null;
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
        if (!choir || !isChoirStaffRole(choir.role) || !scoreId || !songId || !existing || this.data.busy) return null;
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
        if (!choir || !isChoirStaffRole(choir.role) || this.data.busy) return null;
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

    // --- GPS Rehearsal Check-In & Attendance ---

    promptLocationPermission() {
        const text = (this.data.branding || resolveChoirBranding()).choir;
        const msg = text.checkin.locationPermissionDenied;
        this.setData({ notice: msg });
        if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
            wx.showModal({
                content: msg,
                confirmText: text.checkin.openSettingButton,
                success: (res) => {
                    if (res?.confirm && typeof wx.openSetting === 'function') {
                        wx.openSetting({});
                    }
                },
            });
        }
    },

    async loadCheckins(choirArg) {
        const choir = choirArg || this.data.activeChoir;
        if (!choir) return [];
        const text = (this.data.branding || resolveChoirBranding()).choir;
        try {
            const res = await resolveApi(this, 'listChoirCheckins')(choir.choirId, { limit: 20 });
            const rawItems = Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : []);
            const formatted = formatCheckinSessionsForView(rawItems, choir, text);
            this.setData({ checkinSessions: formatted });
            return formatted;
        } catch (err) {
            this.setData({ notice: mapCloudError(err, text) });
            return [];
        }
    },

    handleSwitchCheckinSubView(event) {
        const view = event?.currentTarget?.dataset?.view;
        const choir = this.data.activeChoir;
        if (view !== 'sessions' && view !== 'summary') return null;
        if (view === 'summary' && (!choir || !isChoirStaffRole(choir.role))) {
            return null;
        }
        this.setData({ checkinSubView: view, notice: '' });
        if (view === 'summary') return this.loadCheckinSummary();
        return this.loadCheckins();
    },

    handleToggleCreateCheckin() {
        const choir = this.data.activeChoir;
        if (!choir || !isChoirAdminRole(choir.role)) return;
        this.setData({ showCreateCheckin: !this.data.showCreateCheckin, notice: '' });
    },

    handleCheckinTitleInput(event) {
        this.setData({ checkinTitle: event?.detail?.value ?? '' });
    },

    handleCheckinDurationTap(event) {
        const raw = event?.currentTarget?.dataset?.min;
        const min = Number(raw);
        if (Number.isFinite(min) && min >= 0) {
            this.setData({ checkinDurationMin: min });
        }
    },

    handleCheckinStartTimeChange(event) {
        const val = event?.detail?.value;
        if (typeof val === 'string' && /^\d{2}:\d{2}$/.test(val)) {
            this.setData({ checkinCustomStart: val });
        }
    },

    handleCheckinEndTimeChange(event) {
        const val = event?.detail?.value;
        if (typeof val === 'string' && /^\d{2}:\d{2}$/.test(val)) {
            this.setData({ checkinCustomEnd: val });
        }
    },

    handleCheckinRadiusTap(event) {
        const radius = Number(event?.currentTarget?.dataset?.radius);
        if (Number.isSafeInteger(radius) && radius >= 30 && radius <= 5000) {
            this.setData({ checkinRadius: radius });
        }
    },

    async handlePickCheckinLocation() {
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (typeof wx === 'undefined' || typeof wx.chooseLocation !== 'function') {
            this.setData({ notice: '当前环境不支持地图选点。' });
            return null;
        }
        try {
            const res = await callWxAsync(wx.chooseLocation, {});
            if (!res || typeof res.latitude !== 'number' || typeof res.longitude !== 'number') {
                return null;
            }
            const location = {
                latitude: res.latitude,
                longitude: res.longitude,
                name: String(res.name || res.address || '排练签到点').trim().slice(0, 80),
                address: String(res.address || '').trim().slice(0, 160),
            };
            this.setData({ checkinLocation: location, notice: '' });
            return location;
        } catch (err) {
            if (isLocationPermissionError(err)) {
                this.promptLocationPermission();
            } else if (!/cancel/i.test(String(err?.errMsg || ''))) {
                this.setData({ notice: text.checkin.locationEmpty });
            }
            return null;
        }
    },

    async handleUseCurrentLocation() {
        if (typeof wx === 'undefined' || typeof wx.getLocation !== 'function') {
            this.setData({ notice: '当前环境不支持定位功能。' });
            return null;
        }
        try {
            const res = await callWxAsync(wx.getLocation, { type: 'gcj02' });
            if (!res || typeof res.latitude !== 'number' || typeof res.longitude !== 'number') {
                return null;
            }
            const location = {
                latitude: res.latitude,
                longitude: res.longitude,
                name: isEnglishLocale() ? 'Current Rehearsal Location' : '当前排练位置',
                address: '',
            };
            this.setData({ checkinLocation: location, notice: '' });
            return location;
        } catch (err) {
            if (isLocationPermissionError(err)) {
                this.promptLocationPermission();
            } else {
                this.setData({ notice: '获取定位失败，请检查手机定位开关后重试。' });
            }
            return null;
        }
    },

    async handleCreateCheckin() {
        const choir = this.data.activeChoir;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (!choir || !isChoirAdminRole(choir.role) || this.data.busy) return null;
        const title = String(this.data.checkinTitle || '').trim();
        if (!title) {
            this.setData({ notice: text.checkin.titlePlaceholder });
            return null;
        }
        const loc = this.data.checkinLocation;
        if (!loc || typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') {
            this.setData({ notice: text.checkin.locationEmpty });
            return null;
        }
        let startsAt;
        let endsAt;
        const durationMin = Number(this.data.checkinDurationMin);
        if (durationMin > 0) {
            const nowMs = Date.now();
            startsAt = new Date(nowMs).toISOString();
            endsAt = new Date(nowMs + durationMin * 60 * 1000).toISOString();
        } else {
            const [sh, sm] = String(this.data.checkinCustomStart || '19:00').split(':').map(Number);
            const [eh, em] = String(this.data.checkinCustomEnd || '20:00').split(':').map(Number);
            const startDate = new Date();
            startDate.setHours(Number.isFinite(sh) ? sh : 19, Number.isFinite(sm) ? sm : 0, 0, 0);
            const endDate = new Date();
            endDate.setHours(Number.isFinite(eh) ? eh : 20, Number.isFinite(em) ? em : 0, 0, 0);
            if (endDate.getTime() <= startDate.getTime()) {
                this.setData({ notice: '截止时间必须晚于开始时间。' });
                return null;
            }
            startsAt = startDate.toISOString();
            endsAt = endDate.toISOString();
        }
        this.setData({ busy: true, notice: '' });
        try {
            const res = await resolveApi(this, 'createChoirCheckin')({
                choirId: choir.choirId,
                title,
                startsAt,
                endsAt,
                location: loc,
                radiusMeters: this.data.checkinRadius || 200,
            });
            this.setData({
                busy: false,
                showCreateCheckin: false,
                checkinTitle: isEnglishLocale() ? 'Rehearsal Check-in' : '排练签到',
                checkinLocation: null,
            });
            await this.loadCheckins(choir);
            return res.checkin || res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleSubmitGpsCheckin(event) {
        const choir = this.data.activeChoir;
        const checkinId = event?.currentTarget?.dataset?.id;
        if (!choir || !checkinId || this.data.busy || this.data.checkinBusyId) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        if (typeof wx === 'undefined' || typeof wx.getLocation !== 'function') {
            this.setData({ notice: '当前环境不支持定位签到。' });
            return null;
        }
        this.setData({ checkinBusyId: checkinId, notice: '' });
        let loc;
        try {
            loc = await callWxAsync(wx.getLocation, { type: 'gcj02' });
        } catch (err) {
            this.setData({ checkinBusyId: '' });
            if (isLocationPermissionError(err)) {
                this.promptLocationPermission();
            } else {
                this.setData({ notice: '获取定位失败，请检查手机定位开关后重试。' });
            }
            return null;
        }
        if (!loc || typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') {
            this.setData({ checkinBusyId: '', notice: '未获取到有效定位坐标，请重试。' });
            return null;
        }
        try {
            const res = await resolveApi(this, 'submitChoirCheckin')({
                choirId: choir.choirId,
                checkinId,
                latitude: loc.latitude,
                longitude: loc.longitude,
                ...(typeof loc.accuracy === 'number' && Number.isFinite(loc.accuracy) ? { accuracy: loc.accuracy } : {}),
            });
            if (res && res.ok === false) {
                const err = Object.assign(new Error(res.message || 'OUT_OF_RANGE'), {
                    code: res.code || 'OUT_OF_RANGE',
                    distanceMeters: res.distanceMeters,
                    radiusMeters: res.radiusMeters,
                });
                throw err;
            }
            this.setData({ checkinBusyId: '' });
            if (typeof wx !== 'undefined' && typeof wx.showToast === 'function') {
                const distText = res?.distanceMeters !== undefined && res?.distanceMeters !== null
                    ? `签到成功 · 距离 ${res.distanceMeters} 米`
                    : '签到成功';
                wx.showToast({ title: distText, icon: 'success' });
            }
            await this.loadCheckins(choir);
            return res;
        } catch (err) {
            this.setData({ checkinBusyId: '', notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleCloseCheckin(event) {
        const choir = this.data.activeChoir;
        const checkinId = event?.currentTarget?.dataset?.id;
        if (!choir || !isChoirAdminRole(choir.role) || !checkinId || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await resolveApi(this, 'closeChoirCheckin')(choir.choirId, checkinId);
            this.setData({ busy: false });
            await this.loadCheckins(choir);
            if (this.data.expandedCheckinId === checkinId) {
                await this.loadCheckinDetail(checkinId);
            }
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async loadCheckinDetail(checkinId) {
        const choir = this.data.activeChoir;
        if (!choir || !checkinId || !isChoirStaffRole(choir.role)) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        const en = isEnglishLocale();
        try {
            const res = await resolveApi(this, 'getChoirCheckinDetail')(choir.choirId, checkinId);
            const members = (res.members || []).map((m) => {
                let statusLabel = text.checkin.statusAbsent;
                let statusClass = 'checkin-status-absent';
                let sourceNote = '';
                if (m.status === 'present') {
                    statusLabel = text.checkin.statusPresent;
                    statusClass = 'checkin-status-present';
                    if (m.source === 'leader_manual') {
                        sourceNote = en ? 'Manual' : '团长补签';
                    } else if (m.distanceMeters !== null && m.distanceMeters !== undefined) {
                        sourceNote = en ? `${m.distanceMeters}m` : `${m.distanceMeters}米`;
                    }
                } else if (m.status === 'leave') {
                    statusLabel = text.checkin.statusLeave;
                    statusClass = 'checkin-status-leave';
                }
                return {
                    ...m,
                    partLabel: PART_LABELS[m.partRole] || m.partRole || '-',
                    statusLabel,
                    statusClass,
                    sourceNote,
                };
            });
            const detail = {
                ...res,
                scopeLabel: res.scope === 'choir' ? text.checkin.scopeChoir : text.checkin.scopePart,
                members,
            };
            this.setData({
                checkinDetailsById: {
                    ...this.data.checkinDetailsById,
                    [checkinId]: detail,
                },
            });
            return detail;
        } catch (err) {
            this.setData({ notice: mapCloudError(err, text) });
            return null;
        }
    },

    async handleToggleCheckinDetail(event) {
        const choir = this.data.activeChoir;
        const checkinId = event?.currentTarget?.dataset?.id;
        if (!choir || !checkinId || !isChoirStaffRole(choir.role)) return null;
        if (this.data.expandedCheckinId === checkinId) {
            this.setData({ expandedCheckinId: '' });
            return null;
        }
        this.setData({ expandedCheckinId: checkinId, notice: '' });
        return this.loadCheckinDetail(checkinId);
    },

    async handleMarkCheckinMember(event) {
        const choir = this.data.activeChoir;
        const ds = event?.currentTarget?.dataset || {};
        const checkinId = ds.id;
        const targetOpenId = ds.openId;
        const status = ds.status;
        if (!choir || !isChoirAdminRole(choir.role) || !checkinId || !targetOpenId || !status || this.data.busy) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        this.setData({ busy: true, notice: '' });
        try {
            const res = await resolveApi(this, 'markChoirCheckinMember')({
                choirId: choir.choirId,
                checkinId,
                targetOpenId,
                status,
            });
            this.setData({ busy: false });
            await this.loadCheckinDetail(checkinId);
            await this.loadCheckins(choir);
            return res;
        } catch (err) {
            this.setData({ busy: false, notice: mapCloudError(err, text) });
            return null;
        }
    },

    async loadCheckinSummary(choirArg) {
        const choir = choirArg || this.data.activeChoir;
        if (!choir || !isChoirStaffRole(choir.role)) return null;
        const text = (this.data.branding || resolveChoirBranding()).choir;
        const en = isEnglishLocale();
        try {
            const res = await resolveApi(this, 'getChoirAttendanceSummary')(choir.choirId);
            const byPart = res.byPart || {};
            const byPartList = [];
            for (const key of ['S', 'A', 'T', 'B', 'unassigned']) {
                const entry = byPart[key];
                if (!entry) continue;
                if (key === 'unassigned' && !entry.memberCount) continue;
                byPartList.push({
                    partRole: key,
                    partLabel: PART_LABELS[key] || (en ? 'Unassigned' : '未分声部'),
                    ...entry,
                });
            }
            const members = (res.members || []).map((m) => ({
                ...m,
                partLabel: PART_LABELS[m.partRole] || m.partRole || '-',
            }));
            const summary = {
                ...res,
                scopeLabel: res.scope === 'choir' ? text.checkin.scopeChoir : text.checkin.scopePart,
                byPartList,
                members,
            };
            this.setData({ checkinSummary: summary });
            return summary;
        } catch (err) {
            this.setData({ notice: mapCloudError(err, text) });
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
