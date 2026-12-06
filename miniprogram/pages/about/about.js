const defaultBranding = require('../../config/branding.js');
const changelog = require('../../utils/changelog.js');
const onboarding = require('../../utils/onboarding.js');
const cloudConfig = require('../../utils/cloud-config.js');
const cloudLibrary = require('../../utils/cloud-library.js');
const {
    PART_OPTIONS,
    formatPartLabel,
    getUserProfile,
    saveUserProfile,
} = require('../../utils/user-profile.js');

const CALIBRATION_KEY = 'dolce_latency_cal_v1';
const PRACTICE_HISTORY_KEY = 'dolce_practice_history_v1';
const CALIBRATION_PAGE_URL = '/subpackages/practice/calibration/calibration';
const CHOIR_WORKSPACE_URL = '/subpackages/choir/workspace/workspace';

function readCalibrationStatus() {
    try {
        if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') {
            return { calibrated: false, latencyMs: null, calibrationStatusText: '未校准' };
        }
        const cal = wx.getStorageSync(CALIBRATION_KEY);
        if (cal && cal.calibrated === true && Number.isFinite(cal.seconds)) {
            const ms = Number.isFinite(cal.ms) ? Math.round(cal.ms) : Math.round(cal.seconds * 1000);
            return {
                calibrated: true,
                latencyMs: ms,
                calibrationStatusText: `已校准 ${ms} ms`,
            };
        }
    } catch (_) {
        /* 存储不可用时按未校准展示 */
    }
    return { calibrated: false, latencyMs: null, calibrationStatusText: '未校准' };
}

function readValidSessionCount() {
    try {
        if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') {
            return 0;
        }
        const raw = wx.getStorageSync(PRACTICE_HISTORY_KEY);
        if (!Array.isArray(raw)) return 0;
        return raw.filter((item) => item && typeof item === 'object').length;
    } catch (_) {
        return 0;
    }
}

function mapChoirItems(rawItems, branding) {
    if (!Array.isArray(rawItems)) return [];
    const choirText = (branding && branding.choir) || defaultBranding.choir;
    return rawItems.filter(Boolean).map((item) => {
        const roleLabel = item.role === 'cto'
            ? (choirText.ctoTag || 'CTO')
            : (item.role === 'leader'
                ? (choirText.leaderTag || '团长')
                : (item.role === 'section_leader'
                    ? (choirText.sectionLeaderTag || '声部长')
                    : (choirText.memberTag || '团员')));
        const partRoleLabel = formatPartLabel(item.partRole);
        return {
            ...item,
            roleLabel,
            partRoleLabel,
        };
    });
}

function showSilentToast(title) {
    if (!title || typeof wx === 'undefined' || typeof wx.showToast !== 'function') return;
    try {
        wx.showToast({ title, icon: 'none' });
    } catch (_) {
        /* 忽略宿主提示差异 */
    }
}

function buildChoirSummaryText(myChoirs, branding) {
    if (!Array.isArray(myChoirs) || !myChoirs.length) return '';
    const first = myChoirs[0];
    if (myChoirs.length === 1) {
        return first.roleLabel ? `${first.name} · ${first.roleLabel}` : first.name;
    }
    const suffix = (branding && branding.about && branding.about.choirCompactMultiSuffix) || ' 个合唱团';
    return `${first.name} 等 ${myChoirs.length}${suffix}`;
}

Page({
    data: {
        branding: null,
        calibrated: false,
        latencyMs: null,
        calibrationStatusText: '未校准',
        validSessionCount: 0,
        emergencyBanner: '',
        userId: '',
        nickname: '',
        defaultPart: '',
        partOptions: PART_OPTIONS,
        myChoirs: [],
        choirSummaryText: '',
        choirsLoaded: false,
        choirEnabled: false,
        legalModalOpen: false,
    },

    onLoad(options) {
        const app = typeof getApp === 'function' ? getApp() : null;
        const branding = (app && app.globalData && app.globalData.branding) || defaultBranding;
        const choirEnabled = cloudConfig.TIER_MODE === 'tier1' && !!cloudConfig.ENABLE_CHOIR_WORKSPACE;
        this._choirListApi = options && typeof options.choirListApi === 'function' ? options.choirListApi : null;
        this.setData({
            branding,
            partOptions: PART_OPTIONS,
            choirEnabled,
        });
        this.refreshProfile();
        this.refreshPracticeStatus();
        this.loadEmergencyBanner(options && options.cloudApi ? { cloudApi: options.cloudApi } : undefined);
        this.pendingChoirsLoad = this.loadMyChoirs(
            this._choirListApi ? { choirListApi: this._choirListApi } : undefined,
        );
    },

    onShow() {
        this.refreshProfile();
        this.refreshPracticeStatus();
        this.pendingChoirsLoad = this.loadMyChoirs(
            this._choirListApi ? { choirListApi: this._choirListApi } : undefined,
        );
    },

    refreshProfile() {
        const profile = getUserProfile();
        this.setData({
            userId: profile.userId,
            nickname: profile.nickname,
            defaultPart: profile.defaultPart,
        });
        return profile;
    },

    refreshPracticeStatus() {
        const cal = readCalibrationStatus();
        const validSessionCount = readValidSessionCount();
        this.setData({
            calibrated: cal.calibrated,
            latencyMs: cal.latencyMs,
            calibrationStatusText: cal.calibrationStatusText,
            validSessionCount,
        });
    },

    async loadEmergencyBanner(options) {
        try {
            const banner = await changelog.fetchEmergencyBanner(options);
            if (typeof this.setData === 'function' && banner !== (this.data && this.data.emergencyBanner)) {
                this.setData({ emergencyBanner: banner || '' });
            }
            return banner || '';
        } catch (_) {
            return '';
        }
    },

    async loadMyChoirs(options) {
        const customApi = (options && typeof options.choirListApi === 'function' ? options.choirListApi : null)
            || this._choirListApi;
        try {
            if (!customApi && (cloudConfig.TIER_MODE !== 'tier1' || !cloudConfig.ENABLE_CHOIR_WORKSPACE)) {
                if (typeof this.setData === 'function') {
                    this.setData({ myChoirs: [], choirSummaryText: '', choirsLoaded: true });
                }
                return [];
            }
            const raw = customApi ? await customApi() : await cloudLibrary.listMyChoirs();
            const list = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.items) ? raw.items : []);
            const myChoirs = mapChoirItems(list, this.data && this.data.branding);
            if (typeof this.setData === 'function') {
                this.setData({
                    myChoirs,
                    choirSummaryText: buildChoirSummaryText(myChoirs, this.data && this.data.branding),
                    choirsLoaded: true,
                });
            }
            return myChoirs;
        } catch (_) {
            if (typeof this.setData === 'function') {
                this.setData({ choirsLoaded: true });
            }
            return [];
        }
    },

    handleCopyUserId() {
        const userId = this.data && this.data.userId;
        if (!userId) return;
        const aboutText = (this.data && this.data.branding && this.data.branding.about) || defaultBranding.about;
        const toastTitle = aboutText.copiedIdToast || '编号已复制';
        if (typeof wx !== 'undefined' && typeof wx.setClipboardData === 'function') {
            wx.setClipboardData({
                data: userId,
                success: () => showSilentToast(toastTitle),
            });
        } else {
            showSilentToast(toastTitle);
        }
    },

    handleNicknameInput(e) {
        const nickname = e && e.detail && e.detail.value !== undefined ? String(e.detail.value) : '';
        this.setData({ nickname });
    },

    handleSaveProfile() {
        const aboutText = (this.data && this.data.branding && this.data.branding.about) || defaultBranding.about;
        const saved = saveUserProfile({
            nickname: this.data ? this.data.nickname : '',
            defaultPart: this.data ? this.data.defaultPart : '',
        });
        this.setData({
            userId: saved.userId,
            nickname: saved.nickname,
            defaultPart: saved.defaultPart,
        });
        showSilentToast(aboutText.profileSavedToast || '资料已保存');
        return saved;
    },

    handleDefaultPartTap(e) {
        const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
        if (!id) return null;
        const saved = saveUserProfile({ defaultPart: id });
        this.setData({
            userId: saved.userId,
            nickname: saved.nickname,
            defaultPart: saved.defaultPart,
        });
        return saved;
    },

    handleCreateChoirEntry() {
        if (typeof wx !== 'undefined' && typeof wx.navigateTo === 'function') {
            wx.navigateTo({ url: '/subpackages/choir/workspace/workspace?mode=create' });
        }
    },

    handleOpenChoirItem(e) {
        const choirId = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.choirId;
        const url = choirId
            ? `${CHOIR_WORKSPACE_URL}?choirId=${encodeURIComponent(choirId)}`
            : CHOIR_WORKSPACE_URL;
        if (typeof wx !== 'undefined' && typeof wx.navigateTo === 'function') {
            wx.navigateTo({ url });
        }
    },

    handleOpenChoirWorkspace() {
        if (typeof wx !== 'undefined' && typeof wx.navigateTo === 'function') {
            wx.navigateTo({ url: CHOIR_WORKSPACE_URL });
        }
    },

    handleOpenLegalModal() {
        this.setData({ legalModalOpen: true });
    },

    handleCloseLegalModal() {
        this.setData({ legalModalOpen: false });
    },

    noop() {},

    handleOpenCalibration() {
        if (typeof wx !== 'undefined' && typeof wx.navigateTo === 'function') {
            wx.navigateTo({ url: CALIBRATION_PAGE_URL });
        }
    },

    handleShowChangelog() {
        return changelog.showChangelogModal();
    },

    handleShowOnboarding() {
        return onboarding.showOnboardingModal({ force: true });
    },
});
