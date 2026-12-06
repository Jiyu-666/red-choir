// 必须最先注入：vendor bundles 依赖的 Web 全局（structuredClone/TextEncoder/performance）
require('./vendor/shims/polyfill.js');
const defaults = require('./config/branding.js');
const { applyInnerAudioOption } = require('./utils/audio-option.js');
const updater = require('./utils/updater.js');
const changelog = require('./utils/changelog.js');
const onboarding = require('./utils/onboarding.js');

const language = typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function'
    ? (wx.getAppBaseInfo() || {}).language
    : '';
const SECTIONS = ['select', 'importPage', 'omrPage', 'mapping', 'scorePage', 'practice', 'result', 'about', 'shareLanding', 'workbench', 'choir'];
const branding = /^en(?:$|[-_])/i.test(language || '')
    ? Object.assign(
        { ...defaults, en: defaults.en },
        Object.fromEntries(
            SECTIONS.map((sec) => [sec, { ...defaults[sec], ...(defaults.en && defaults.en[sec]) }]),
        ),
    )
    : defaults;

App({
    onLaunch() {
        applyInnerAudioOption();
        updater.initUpdater();
    },
    onShow() {
        applyInnerAudioOption();
        updater.maybeApplyDeferredUpdate();
    },
    updater,
    changelog,
    onboarding,
    globalData: {
        appName: branding.appName,
        branding,
        updater,
        changelog,
        onboarding,
    },
});
