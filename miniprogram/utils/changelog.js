/**
 * 版本更新公告（每版本仅主动弹出一次）与静默紧急横幅读取。
 * 每次发新版时，只需在 CHANGELOG_HISTORY 顶部新增一条记录，
 * 所有已读旧版本的用户都会在下次打开小程序时自动看到一次新版本公告。
 */

const cloudConfig = require('./cloud-config.js');

const CHANGELOG_STORAGE_KEY = 'dolce_changelog_seen_v1';
const cloudInitialized = new WeakSet();

const CHANGELOG_HISTORY = Object.freeze([
  Object.freeze({
    version: '1.1.3',
    date: '2026-12-10',
    badge: 'v1.1.3 更新公告',
    title: '本次更新内容',
    summary: '',
    ctaText: '我知道了',
    footerNote: '',
    highlights: Object.freeze([
      Object.freeze({
        tag: '纯简谱',
        title: '专业合唱纯简谱视图上线',
        detail: '看谱、练唱与 PDF 导出统一正式合唱排版',
      }),
      Object.freeze({
        tag: '男低修正',
        title: '男低音简谱高八度标准记法',
        detail: '符合中国合唱读谱习惯，放音判分保持真音高',
      }),
      Object.freeze({
        tag: '双声部',
        title: '一二声部纯黑上下叠写',
        detail: '分部小节同屏直看，无需反复切换声部',
      }),
      Object.freeze({
        tag: '分部判分',
        title: '实时跟唱支持一二声部独立判分',
        detail: '练唱时可自选一声部或二声部独立测音准与导唱',
      }),
      Object.freeze({
        tag: '团谱同步',
        title: '合唱团乐谱更新自动覆盖同步',
        detail: '团里发布新版乐谱后自动更新本地缓存',
      }),
    ]),
    items: Object.freeze([
      '专业合唱纯简谱视图上线：排版对齐正式合唱简谱，支持看谱、练唱与导出矢量 PDF',
      '男低音简谱高八度标准记法：对齐中国合唱简谱习惯，告别满屏倍低音点',
      '一二声部纯黑上下叠写：分部小节同屏直看，无需反复切换',
      '实时跟唱分部判分：练唱模式下支持自选一声部或二声部独立判分与领唱',
      '合唱团乐谱自动同步：团里更新新版谱子后自动覆盖旧缓存',
    ]),
    en: Object.freeze({
      badge: "What's New in v1.1.3",
      title: 'Dolce Choir v1.1.3 Update',
      summary: 'Publication-grade choral jianpu, stacked divisi, and split-voice scoring',
      ctaText: 'Got it, start singing',
      footerNote: 'Shown once per release. Reopen anytime from the home footer.',
      highlights: Object.freeze([
        Object.freeze({
          tag: 'Jianpu',
          title: 'Publication-grade pure choral jianpu',
          detail: 'Crisp choral engraving across score view, practice mode, and vector PDF export.',
        }),
        Object.freeze({
          tag: 'Bass',
          title: 'Standard Chinese bass octave notation',
          detail: 'Clean bass jianpu octave display while keeping true sounding pitch for playback and grading.',
        }),
        Object.freeze({
          tag: 'Divisi',
          title: 'Stacked black Voice 1 & Voice 2',
          detail: 'Divisi passages render cleanly stacked on one view with zero extra switching.',
        }),
        Object.freeze({
          tag: 'Scoring',
          title: 'Independent divisi voice pitch grading',
          detail: 'Choose Voice 1 or Voice 2 in Practice mode for targeted pitch scoring and guide vocals.',
        }),
        Object.freeze({
          tag: 'Sync',
          title: 'Automatic choir score updates',
          detail: 'Updated choir scores automatically refresh cached local copies.',
        }),
      ]),
    }),
  }),
  Object.freeze({
    version: '1.0.0',
    date: '2026-12-06',
    badge: 'v1.0.0 更新公告',
    title: '版本更新说明（v1.0.0）',
    summary: '合唱排练与本地隐私保护全面升级',
    ctaText: '我知道了',
    footerNote: '',
    highlights: Object.freeze([]),
    items: Object.freeze([
      '总谱支持横屏自适应、双指缩放与小节书签定位',
      '支持四声部独立静音/独奏/音量调节与半音移调',
      '新增耳机延迟校准，音准评分与问题小节可一键回练',
      '支持多页合唱乐谱断点导入，标黄小节可点击对照原图微调',
      '录音仅用于本地实时测音准，绝不上传音频',
    ]),
  }),
]);

const LATEST_CHANGELOG = CHANGELOG_HISTORY[0];

function resolveHost(options) {
  if (options && options.wx) return options.wx;
  return typeof wx !== 'undefined' ? wx : null;
}

function formatChangelogEntry(entry, options = {}) {
  const en = Boolean(options && options.en && entry.en);
  const loc = en ? entry.en : entry;
  const rawHighlights = Array.isArray(loc.highlights) ? loc.highlights : [];
  const highlights = rawHighlights.map((item) => ({
    tag: item.tag || '',
    title: item.title || '',
    detail: item.detail || '',
  }));
  const items = Array.isArray(entry.items)
    ? [...entry.items]
    : highlights.map((h) => (h.detail ? `${h.title}：${h.detail}` : h.title));
  return {
    version: entry.version,
    date: entry.date,
    badge: loc.badge || `v${entry.version} 更新公告`,
    title: loc.title || entry.title,
    summary: loc.summary || entry.summary,
    ctaText: loc.ctaText || (en ? 'Got it' : '我知道了'),
    footerNote: loc.footerNote || '',
    highlights,
    items,
  };
}

function getLatestChangelog(options = {}) {
  return formatChangelogEntry(LATEST_CHANGELOG, options);
}

function getChangelogHistory(options = {}) {
  return CHANGELOG_HISTORY.map((entry) => formatChangelogEntry(entry, options));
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
  const targetVersion = (options && options.version) || LATEST_CHANGELOG.version;
  return readSeenVersion(options) !== targetVersion;
}

function markChangelogSeen(options = {}) {
  const host = resolveHost(options);
  if (!host || typeof host.setStorageSync !== 'function') return false;
  const targetVersion = (options && options.version) || LATEST_CHANGELOG.version;
  try {
    host.setStorageSync(CHANGELOG_STORAGE_KEY, {
      version: targetVersion,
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
  const changelog = getLatestChangelog(options);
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
  CHANGELOG_HISTORY,
  getLatestChangelog,
  getChangelogHistory,
  shouldShowChangelog,
  markChangelogSeen,
  showChangelogModal,
  fetchEmergencyBanner,
};
