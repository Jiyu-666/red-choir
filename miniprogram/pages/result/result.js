const app = getApp();

const DEFAULT_RESULT_ZH = {
    title: '练习总结',
    coverage: '有效演唱覆盖率',
    accuracy: '音准正确率',
    noConclusion: '覆盖率不足 50%，本次不给出整段音准结论',
    problemMeasures: '建议重练的小节',
    noProblem: '没有明显问题小节，继续保持',
    noRecord: '本次没有可总结的练习记录。',
    retryButton: '重练一遍',
    backButton: '返回选曲',
    latencyNote: '设备延迟未校准，节奏评价为估计值',
    measurePrefix: '第 ',
    measureSuffix: ' 小节',
};

const DEFAULT_RESULT_EN = {
    title: 'Practice Summary',
    coverage: 'Effective Coverage',
    accuracy: 'Pitch Accuracy',
    noConclusion: 'Coverage below 50%; no overall pitch conclusion.',
    problemMeasures: 'Measures to Review',
    noProblem: 'No problem measures detected. Keep it up!',
    noRecord: 'No practice record available for summary.',
    retryButton: 'Practice Again',
    backButton: 'Back to Songs',
    latencyNote: 'Device latency uncalibrated; rhythm score is estimated',
    measurePrefix: 'Measure ',
    measureSuffix: '',
};

function isEnglishLocale() {
    try {
        const info = typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null;
        return !!(info && /^en(?:$|[-_])/i.test(info.language || ''));
    } catch (err) {
        return false;
    }
}

function resolveResultBranding() {
    const raw = (app && app.globalData && app.globalData.branding) || {};
    const en = isEnglishLocale();
    const rawResult = raw.result || {};
    const rawEnResult = (raw.en && raw.en.result) || {};
    const result = {};
    for (const k of Object.keys(DEFAULT_RESULT_ZH)) {
        if (en) {
            if (rawEnResult[k]) result[k] = rawEnResult[k];
            else if (rawResult[k] && rawResult[k] !== DEFAULT_RESULT_ZH[k]) result[k] = rawResult[k];
            else result[k] = DEFAULT_RESULT_EN[k];
        } else {
            result[k] = rawResult[k] || DEFAULT_RESULT_ZH[k];
        }
    }
    return { ...raw, result };
}

Page({
    data: {
        branding: null,
        songTitle: '',
        roleName: '',
        hasResult: false,
        coveragePercent: 0,
        accuracyPercent: null,
        showConclusion: false,
        problemMeasures: [],
        rhythmEstimated: false,
        songId: '',
        role: '',
        bpm: '',
    },

    onLoad() {
        const branding = resolveResultBranding();
        const last = app && app.globalData ? app.globalData.lastPractice : null;
        if (app && app.globalData) app.globalData.lastPractice = null; // 成绩仅当前会话，读取后即从全局清除
        try {
            wx.setNavigationBarTitle({ title: branding.result.title });
        } catch (err) {
            /* 部分宿主不支持动态标题 */
        }
        if (!last || !last.result) {
            this.setData({ branding, hasResult: false });
            return;
        }
        const r = last.result;
        const measureNumbers = Array.isArray(last.measureNumbers) ? last.measureNumbers : null;
        const problemMeasures = [];
        const seen = new Set();
        for (const idx of (r.problemMeasures || [])) {
            const num = (measureNumbers && measureNumbers[idx] !== undefined) ? measureNumbers[idx] : (idx + 1);
            if (!seen.has(num)) {
                seen.add(num);
                problemMeasures.push(num);
            }
        }
        this.setData({
            branding,
            hasResult: true,
            songTitle: last.songTitle,
            roleName: last.roleName,
            songId: last.songId,
            role: last.role,
            bpm: last.bpm || '',
            coveragePercent: Math.round(r.coverage * 100),
            accuracyPercent: r.pitchAccuracy === null ? null : Math.round(r.pitchAccuracy * 100),
            showConclusion: r.pitchConclusion !== null,
            problemMeasures,
            rhythmEstimated: !!(r.rhythm && r.rhythm.estimated),
        });
    },

    handleRetry() {
        const bpmPart = this.data.bpm ? '&bpm=' + encodeURIComponent(this.data.bpm) : '';
        wx.redirectTo({
            url: '/pages/practice/practice?songId=' + encodeURIComponent(this.data.songId)
                + '&role=' + encodeURIComponent(this.data.role) + bpmPart,
        });
    },

    handleBack() {
        if (typeof getCurrentPages === 'function' && typeof wx.navigateBack === 'function') {
            const pages = getCurrentPages();
            for (let index = pages.length - 2; index >= 0; index--) {
                if (pages[index].route === 'pages/select/select') {
                    wx.navigateBack({ delta: pages.length - 1 - index });
                    return;
                }
            }
        }
        wx.redirectTo({ url: '/pages/select/select' });
    },
});
