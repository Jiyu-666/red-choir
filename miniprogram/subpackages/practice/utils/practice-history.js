/**
 * 纯本地练唱进步记录（只存本机 wx.getStorageSync，绝不上传云端）。
 *
 * 门禁：仅当 mode === "headphone_calibrated" 且 pitchConclusion !== null
 * 且 eligibleSeconds > 0 时才写入曲线；外放跟练（speaker_follow）与
 * 有效演唱不足（pitchConclusion === null）的记录一律拦截，避免污染进步曲线。
 */

const STORAGE_KEY = 'dolce_practice_history_v1';
const MAX_PER_SONG = 50;
const MAX_TOTAL = 50;

function resolveStorage(storage) {
  if (storage && typeof storage.getStorageSync === 'function' && typeof storage.setStorageSync === 'function') {
    return storage;
  }
  if (typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function' && typeof wx.setStorageSync === 'function') {
    return wx;
  }
  return null;
}

function isFiniteNumber(v) {
  return typeof v === 'number' ? Number.isFinite(v) : (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)));
}

function clampPercent(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function hasValidGate(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.mode !== 'headphone_calibrated') return false;
  if (!isFiniteNumber(entry.pitchConclusion)) return false;
  if (!isFiniteNumber(entry.eligibleSeconds) || Number(entry.eligibleSeconds) <= 0) return false;
  if (typeof entry.songId !== 'string' || !entry.songId.trim()) return false;
  return true;
}

function rejectReason(entry) {
  if (!entry || typeof entry !== 'object') return 'invalid_entry';
  if (entry.mode !== 'headphone_calibrated') return 'uncalibrated_or_speaker_mode';
  if (!isFiniteNumber(entry.pitchConclusion)) return 'no_pitch_conclusion';
  if (!isFiniteNumber(entry.eligibleSeconds) || Number(entry.eligibleSeconds) <= 0) return 'zero_eligible_seconds';
  if (typeof entry.songId !== 'string' || !entry.songId.trim()) return 'missing_song_id';
  return 'rejected';
}

function normalizeEntry(entry) {
  const createdAt = isFiniteNumber(entry.createdAt) ? Number(entry.createdAt) : Date.now();
  const scorePercent = isFiniteNumber(entry.scorePercent)
    ? clampPercent(entry.scorePercent)
    : clampPercent(Number(entry.pitchConclusion) * 100);
  const coveragePercent = isFiniteNumber(entry.coveragePercent)
    ? clampPercent(entry.coveragePercent)
    : isFiniteNumber(entry.coverage)
      ? clampPercent(Number(entry.coverage) * 100)
      : 0;
  const meanCents = isFiniteNumber(entry.meanCents)
    ? Math.round(Number(entry.meanCents) * 10) / 10
    : null;
  const partRole = typeof entry.partRole === 'string' && entry.partRole.trim()
    ? entry.partRole.trim()
    : (typeof entry.role === 'string' && entry.role.trim() ? entry.role.trim() : 'S');
  const explicitId = typeof entry.id === 'string' && entry.id.trim()
    ? entry.id.trim()
    : (typeof entry.sessionId === 'string' && entry.sessionId.trim() ? entry.sessionId.trim() : '');
  const id = explicitId || `ph-${createdAt}-${Math.random().toString(36).slice(2, 8)}`;

  return {
    id,
    songId: entry.songId.trim(),
    revision: typeof entry.revision === 'string' ? entry.revision : '',
    partRole,
    scorePercent,
    coveragePercent,
    meanCents,
    mode: 'headphone_calibrated',
    createdAt,
  };
}

function isStoredRecord(item) {
  return Boolean(
    item
    && typeof item === 'object'
    && item.mode === 'headphone_calibrated'
    && typeof item.songId === 'string'
    && item.songId.trim()
    && isFiniteNumber(item.scorePercent),
  );
}

function readAllHistory(storage) {
  const store = resolveStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getStorageSync(STORAGE_KEY);
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.entries) ? raw.entries : []);
    return list
      .filter(isStoredRecord)
      .map((item) => ({
        id: typeof item.id === 'string' && item.id ? item.id : `ph-${Number(item.createdAt) || 0}`,
        songId: item.songId.trim(),
        revision: typeof item.revision === 'string' ? item.revision : '',
        partRole: typeof item.partRole === 'string' && item.partRole ? item.partRole : 'S',
        scorePercent: clampPercent(item.scorePercent),
        coveragePercent: isFiniteNumber(item.coveragePercent) ? clampPercent(item.coveragePercent) : 0,
        meanCents: isFiniteNumber(item.meanCents) ? Math.round(Number(item.meanCents) * 10) / 10 : null,
        mode: 'headphone_calibrated',
        createdAt: isFiniteNumber(item.createdAt) ? Number(item.createdAt) : 0,
      }));
  } catch (_) {
    return [];
  }
}

function capHistory(entries) {
  const bySongCounts = new Map();
  const keptReversed = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i];
    const count = bySongCounts.get(item.songId) || 0;
    if (count >= MAX_PER_SONG) continue;
    bySongCounts.set(item.songId, count + 1);
    keptReversed.push(item);
    if (keptReversed.length >= MAX_TOTAL) break;
  }
  return keptReversed.reverse();
}

function recordPracticeSession(entry, storage) {
  const existing = readAllHistory(storage);
  if (!hasValidGate(entry)) {
    return { recorded: false, reason: rejectReason(entry), entries: existing };
  }
  const normalized = normalizeEntry(entry);
  const hasExplicitId = Boolean((typeof entry.id === 'string' && entry.id.trim()) || (typeof entry.sessionId === 'string' && entry.sessionId.trim()));
  const dup = hasExplicitId ? existing.find((item) => item.id === normalized.id) : null;
  if (dup) {
    return { recorded: false, duplicate: true, reason: 'duplicate_session', entry: dup, entries: existing };
  }
  const next = capHistory([...existing, normalized]);
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setStorageSync(STORAGE_KEY, next);
    } catch (_) {
      return { recorded: false, reason: 'storage_write_failed', entries: existing };
    }
  }
  return { recorded: true, entry: normalized, entries: next };
}

function listPracticeHistory(songId, storage) {
  const all = readAllHistory(storage);
  if (typeof songId === 'string' && songId.trim()) {
    const target = songId.trim();
    return all.filter((item) => item.songId === target);
  }
  return all;
}

function clearPracticeHistory(songId, storage) {
  const store = resolveStorage(storage);
  if (!store) return [];
  const next = typeof songId === 'string' && songId.trim()
    ? readAllHistory(storage).filter((item) => item.songId !== songId.trim())
    : [];
  try {
    store.setStorageSync(STORAGE_KEY, next);
  } catch (_) { /* ignore */ }
  return next;
}

module.exports = {
  STORAGE_KEY,
  MAX_PER_SONG,
  MAX_TOTAL,
  hasValidGate,
  recordPracticeSession,
  listPracticeHistory,
  clearPracticeHistory,
};
