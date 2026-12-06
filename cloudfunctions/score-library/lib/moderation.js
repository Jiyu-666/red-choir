'use strict';

const TIER_MODES = new Set(['tier1', 'tier2', 'tier3']);
const MAX_CHUNK_CHARS = 2000;
const MODERATED_XML_TAGS = new Set([
  'work-title',
  'movement-title',
  'credit-words',
  'text',
  'words',
  'rehearsal',
  'part-name',
  'part-abbreviation',
  'creator',
  'rights',
  'miscellaneous-field',
  'footnote',
  'level',
]);

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function resolveTierMode(configuredTier) {
  const mode = configuredTier || process.env.DOLCE_TIER_MODE || 'tier1';
  if (!TIER_MODES.has(mode)) {
    throw fail('LIBRARY_TIER_DISABLED', 'Unsupported CloudBase service tier configuration.');
  }
  return mode;
}

function assertTierFeature(tierMode, feature) {
  if (tierMode === 'tier3') {
    throw fail('LIBRARY_TIER_DISABLED', 'Cross-user sharing and choir sync are disabled in Tier 3 single-user mode.');
  }
  if (tierMode === 'tier2') {
    if (feature === 'choir' || feature === 'share_token' || feature === 'errata_choir') {
      throw fail('LIBRARY_TIER_DISABLED', 'Persistent choir workspace and multi-claim tokens are disabled in Tier 2 mode.');
    }
  }
  return true;
}

function chunkModerationText(rawText, maxLen = MAX_CHUNK_CHARS) {
  const normalized = String(rawText || '').trim();
  if (!normalized) return [];
  const chunks = [];
  for (let i = 0; i < normalized.length; i += maxLen) {
    const slice = normalized.slice(i, i + maxLen).trim();
    if (slice) chunks.push(slice);
  }
  return chunks;
}

async function checkTextModeration({ cloud, openid, scene = 2, text, label = 'content' }) {
  const chunks = chunkModerationText(text);
  if (!chunks.length) return { ok: true, skipped: true };
  if (typeof openid !== 'string' || !openid) {
    throw fail('LIBRARY_AUTH_REQUIRED', 'Caller openid is required for content moderation.');
  }
  const msgSecCheck = cloud && cloud.openapi && cloud.openapi.security && cloud.openapi.security.msgSecCheck;
  if (typeof msgSecCheck !== 'function') {
    throw fail('LIBRARY_MODERATION_UNAVAILABLE', 'Content moderation API is unavailable.');
  }

  for (const content of chunks) {
    let res;
    try {
      res = await msgSecCheck({
        openid,
        version: 2,
        scene: scene || 2,
        content,
      });
    } catch (err) {
      throw fail('LIBRARY_MODERATION_UNAVAILABLE', `Content moderation failed for ${label}.`, {
        cause: err,
        errCode: err?.errCode ?? err?.errcode ?? null,
      });
    }
    const errCode = res?.errCode ?? res?.errcode ?? 0;
    if (Number(errCode) !== 0) {
      throw fail('LIBRARY_MODERATION_UNAVAILABLE', `Content moderation returned error ${errCode} for ${label}.`, {
        errCode: Number(errCode),
      });
    }
    const suggest = res?.result?.suggest;
    if (suggest === 'pass') continue;
    if (suggest === 'risky' || suggest === 'review') {
      throw fail('LIBRARY_MODERATION_REJECTED', `The ${label} did not pass WeChat content safety review.`, {
        suggest,
        moderationLabel: res?.result?.label ?? null,
      });
    }
    throw fail('LIBRARY_MODERATION_UNAVAILABLE', `Content moderation returned an unexpected decision for ${label}.`);
  }

  return { ok: true, suggest: 'pass', chunks: chunks.length };
}

function collectText(node) {
  if (!node) return '';
  if (node.type) return typeof node.data === 'string' ? node.data : '';
  let out = '';
  for (const child of node.childNodes || []) out += collectText(child);
  return out;
}

function extractScoreModerationText(xml, parseXml) {
  if (typeof xml !== 'string' || typeof parseXml !== 'function') return '';
  const root = parseXml(xml)?.documentElement;
  if (!root) return '';
  const seen = new Set();
  const lines = [];
  const queue = [root];
  while (queue.length) {
    const el = queue.pop();
    if (!el || el.type) continue;
    if (MODERATED_XML_TAGS.has(el.tagName)) {
      const value = collectText(el).trim();
      if (value && !seen.has(value)) {
        seen.add(value);
        lines.push(value);
      }
    }
    for (const child of el.children || []) queue.push(child);
  }
  return lines.join('\n');
}

module.exports = {
  TIER_MODES,
  resolveTierMode,
  assertTierFeature,
  chunkModerationText,
  checkTextModeration,
  extractScoreModerationText,
};
