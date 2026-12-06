const app = getApp();
const defaultBranding = require('../../config/branding.js');
const { getDemoSongById } = require('../../data/songs.js');
const { assertConfirmedScoreModel } = require('../../utils/songmodel.js');
const { getSong } = require('../../utils/songstore.js');

function hasReadyLocalScore(songId) {
    try {
        const model = getDemoSongById(songId) || getSong(songId);
        if (!model) return false;
        assertConfirmedScoreModel(model);
        return true;
    } catch (_) {
        return false;
    }
}

Page({
    data: { branding: null, message: '' },

    onLoad(options = {}) {
        const branding = app.globalData.branding || defaultBranding;
        const context = {};
        for (const key of ['songId', 'choirId', 'inviteCode', 'shareToken']) {
            const value = options?.[key];
            if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)) context[key] = value;
        }
        app.globalData.pendingDeepLink = context;
        if (context.songId) app.globalData.pendingSelectSongId = context.songId;
        this.setData({ branding });
        if (context.songId && hasReadyLocalScore(context.songId)) {
            wx.redirectTo({
                url: '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(context.songId),
                fail: () => this.showLibraryFallback(),
            });
        } else {
            this.showLibraryFallback();
        }
    },

    showLibraryFallback() {
        const text = this.data.branding.shareLanding || defaultBranding.shareLanding;
        this.setData({ message: text.unavailable, libraryButton: text.libraryButton });
        this.handleLibrary();
    },

    handleLibrary() {
        wx.switchTab({ url: '/pages/select/select' });
    },
});
