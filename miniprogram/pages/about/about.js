const defaultBranding = require('../../config/branding.js');
const changelog = require('../../utils/changelog.js');
const onboarding = require('../../utils/onboarding.js');

const CALIBRATION_KEY = 'dolce_latency_cal_v1';
const PRACTICE_HISTORY_KEY = 'dolce_practice_history_v1';
const CALIBRATION_PAGE_URL = '/subpackages/practice/calibration/calibration';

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

Page({
    data: {
        branding: null,
        calibrated: false,
        latencyMs: null,
        calibrationStatusText: '未校准',
        validSessionCount: 0,
        emergencyBanner: '',
    },

    onLoad(options) {
        const app = typeof getApp === 'function' ? getApp() : null;
        const branding = (app && app.globalData && app.globalData.branding) || defaultBranding;
        this.setData({ branding });
        this.refreshPracticeStatus();
        this.loadEmergencyBanner(options && options.cloudApi ? { cloudApi: options.cloudApi } : undefined);
    },

    onShow() {
        this.refreshPracticeStatus();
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
