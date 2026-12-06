/**
 * 首次使用简明三步指引：纯大白话引导选曲/传谱、戴耳机跟唱或外放试听、标黄小节对照原图微调。
 */

const ONBOARDING_STORAGE_KEY = 'dolce_onboarding_seen_v1';
const ONBOARDING_VERSION = '1.0.0';

const ONBOARDING_GUIDE = Object.freeze({
  version: ONBOARDING_VERSION,
  title: '新手使用指引',
  summary: '三步上手合唱分声部练唱',
  flowText: '1. 选曲或传谱 → 2. 戴耳机跟唱或外放试听 → 3. 谱面标黄小节可点击对照原图微调',
  steps: Object.freeze([
    Object.freeze({
      step: 1,
      title: '选曲或传谱',
      detail: '在曲库挑选示范曲，或导入合唱 PDF 总谱与乐谱文件。',
    }),
    Object.freeze({
      step: 2,
      title: '戴耳机跟唱或外放试听',
      detail: '戴耳机做一次延迟校准即可实时测音准；外放适合跟谱听音练唱。',
    }),
    Object.freeze({
      step: 3,
      title: '谱面标黄小节可点击对照原图微调',
      detail: '导入识谱后如有标黄小节，点击即可对照原图放大查看并微调音高或拍子。',
    }),
  ]),
});

function resolveHost(options) {
  if (options && options.wx) return options.wx;
  return typeof wx !== 'undefined' ? wx : null;
}

function getOnboardingGuide() {
  return {
    version: ONBOARDING_GUIDE.version,
    title: ONBOARDING_GUIDE.title,
    summary: ONBOARDING_GUIDE.summary,
    flowText: ONBOARDING_GUIDE.flowText,
    steps: ONBOARDING_GUIDE.steps.map((s) => ({ ...s })),
  };
}

function shouldShowOnboarding(options = {}) {
  const host = resolveHost(options);
  if (!host || typeof host.getStorageSync !== 'function') return true;
  try {
    const raw = host.getStorageSync(ONBOARDING_STORAGE_KEY);
    if (raw === true || raw === ONBOARDING_VERSION) return false;
    if (raw && typeof raw === 'object' && raw.version === ONBOARDING_VERSION) return false;
  } catch (_) {
    /* 存储读取失败按未看过处理 */
  }
  return true;
}

function markOnboardingSeen(options = {}) {
  const host = resolveHost(options);
  if (!host || typeof host.setStorageSync !== 'function') return false;
  try {
    host.setStorageSync(ONBOARDING_STORAGE_KEY, {
      version: ONBOARDING_VERSION,
      seenAt: Date.now(),
    });
    return true;
  } catch (_) {
    return false;
  }
}

function formatOnboardingContent(guide) {
  const details = guide.steps.map((item) => `${item.step}. ${item.title}：${item.detail}`).join('\n');
  return `${guide.flowText}\n\n${details}`;
}

function showOnboardingModal(options = {}) {
  const guide = getOnboardingGuide();
  if (!options.force && options.onlyIfUnseen !== false && !shouldShowOnboarding(options)) {
    return { shown: false, guide };
  }
  const host = resolveHost(options);
  if (!host || typeof host.showModal !== 'function') {
    return { shown: false, guide };
  }
  try {
    host.showModal({
      title: guide.title,
      content: formatOnboardingContent(guide),
      showCancel: false,
      confirmText: '知道了',
      success() {
        markOnboardingSeen(options);
      },
    });
    markOnboardingSeen(options);
    return { shown: true, guide };
  } catch (_) {
    return { shown: false, guide };
  }
}

module.exports = {
  ONBOARDING_STORAGE_KEY,
  ONBOARDING_VERSION,
  getOnboardingGuide,
  shouldShowOnboarding,
  markOnboardingSeen,
  showOnboardingModal,
};
