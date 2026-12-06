/**
 * 版本更新说明（每版本仅主动提示一次）与静默公告横幅读取。
 * 公告读取失败或无公告时静默返回空字符串，绝不弹报错提示。
 */

const cloudConfig = require('./cloud-config.js');

const CHANGELOG_STORAGE_KEY = 'dolce_changelog_seen_v1';
const cloudInitialized = new WeakSet();

const LATEST_CHANGELOG = Object.freeze({
  version: '1.0.0',
  date: '2026-12-06',
  title: '版本更新说明（v1.0.0）',
  summary: '合唱排练与本地隐私保护全面升级',
  items: Object.freeze([
    '总谱支持横屏自适应、双指缩放与小节书签定位',
    '支持四声部独立静音/独奏/音量调节与半音移调',
    '新增耳机延迟校准，音准评分与问题小节可一键回练',
    '支持多页合唱乐谱断点导入，标黄小节可点击对照原图微调',
    '录音仅用于本地实时测音准，绝不上传音频',
  ]),
});

function resolveHost(options) {
  if (options && options.wx) return options.wx;
  return typeof wx !== 'undefined' ? wx : null;
}

function getLatestChangelog() {
  return {
    version: LATEST_CHANGELOG.version,
    date: LATEST_CHANGELOG.date,
    title: LATEST_CHANGELOG.title,
    summary: LATEST_CHANGELOG.summary,
    items: [...LATEST_CHANGELOG.items],
  };
}

function readSeenVersion(options = {}) {
  const host = resolveHost(options);
  if (!host || typeof host.getStorageSync !== 'function') return '';
  try {
    const raw = host.getStorageSync(CHANGELOG_STORAGE_KEY);
    if (typeof raw === 'string') return raw;
    if (raw && typeof raw === 'object' && typeof raw.version === 'string') {
      return raw.version;
    }
  } catch (_) {
    /* 存储读取失败按未读处理 */
  }
  return '';
}

function shouldShowChangelog(options = {}) {
  return readSeenVersion(options) !== LATEST_CHANGELOG.version;
}

function markChangelogSeen(options = {}) {
  const host = resolveHost(options);
  if (!host || typeof host.setStorageSync !== 'function') return false;
  try {
    host.setStorageSync(CHANGELOG_STORAGE_KEY, {
      version: LATEST_CHANGELOG.version,
      seenAt: Date.now(),
    });
    return true;
  } catch (_) {
    return false;
  }
}

function formatChangelogText(changelog) {
  const list = Array.isArray(changelog.items) ? changelog.items : [];
  return list.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
}

function showChangelogModal(options = {}) {
  const changelog = getLatestChangelog();
  if (options.onlyIfUnseen && !shouldShowChangelog(options)) {
    return { shown: false, changelog };
  }
  const host = resolveHost(options);
  if (!host || typeof host.showModal !== 'function') {
    return { shown: false, changelog };
  }
  try {
    host.showModal({
      title: changelog.title,
      content: formatChangelogText(changelog),
      showCancel: false,
      confirmText: '我知道了',
      success() {
        markChangelogSeen(options);
      },
    });
    markChangelogSeen(options);
    return { shown: true, changelog };
  } catch (_) {
    return { shown: false, changelog };
  }
}

function extractBannerText(raw) {
  if (typeof raw === 'string') return raw.trim();
  if (!raw || typeof raw !== 'object') return '';
  const payload = raw.result && typeof raw.result === 'object' ? raw.result : raw;
  if (payload.ok === false || payload.error || payload.errCode) return '';
  const candidates = [
    payload.banner,
    payload.announcement,
    payload.notice,
    payload.text,
    payload.content,
  ];
  if (payload.ok === true && typeof payload.message === 'string') {
    candidates.push(payload.message);
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return '';
}

async function fetchEmergencyBanner(options = {}) {
  const { cloudApi } = options || {};
  try {
    if (typeof cloudApi === 'function') {
      return extractBannerText(await cloudApi());
    }
    if (cloudApi && typeof cloudApi.getAnnouncement === 'function') {
      return extractBannerText(await cloudApi.getAnnouncement());
    }
    if (cloudApi && typeof cloudApi.fetchEmergencyBanner === 'function') {
      return extractBannerText(await cloudApi.fetchEmergencyBanner());
    }
    if (cloudApi && typeof cloudApi.callFunction === 'function') {
      const res = await cloudApi.callFunction({
        name: 'score-library',
        data: { action: 'getAnnouncement' },
      });
      return extractBannerText(res);
    }

    const host = resolveHost(options);
    const cloud = host && host.cloud;
    if (!cloud || typeof cloud.callFunction !== 'function') {
      return '';
    }
    if (typeof cloud.init === 'function' && !cloudInitialized.has(cloud)) {
      cloudInitialized.add(cloud);
      cloud.init({ env: cloudConfig.CLOUD_ENV_ID, traceUser: true });
    }
    const res = await cloud.callFunction({
      name: 'score-library',
      data: { action: 'getAnnouncement' },
    });
    return extractBannerText(res);
  } catch (_) {
    return '';
  }
}

module.exports = {
  CHANGELOG_STORAGE_KEY,
  getLatestChangelog,
  shouldShowChangelog,
  markChangelogSeen,
  showChangelogModal,
  fetchEmergencyBanner,
};
