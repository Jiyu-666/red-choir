// 必须最先注入：vendor bundles 依赖的 Web 全局（structuredClone/TextEncoder/performance）
require('./vendor/shims/polyfill.js');
const defaults = require('./config/branding.js');
const { applyInnerAudioOption } = require('./utils/audio.js');
const language = typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function'
    ? (wx.getAppBaseInfo() || {}).language
    : '';
const SECTIONS = ['home', 'select', 'importPage', 'omrPage', 'mapping', 'scorePage', 'practice', 'result', 'about'];
const branding = /^en(?:$|[-_])/i.test(language || '')
    ? Object.assign(
        { ...defaults, en: defaults.en },
        Object.fromEntries(
            SECTIONS.map((sec) => [sec, { ...defaults[sec], ...(defaults.en && defaults.en[sec]) }]),
        ),
    )
    : defaults;

App({
    onLaunch() { applyInnerAudioOption(); },
    onShow() { applyInnerAudioOption(); },
    globalData: {
        appName: branding.appName,
        branding,
    },
});
