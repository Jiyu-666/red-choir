const BOOKMARK_STORAGE_KEY = 'dolce_bookmarks_v1';
const BOOKMARK_STALE_WARNING = '乐谱已修订，请核对书签位置';
let sequence = 0;

function readBookmarks() {
  try {
    const records = wx.getStorageSync(BOOKMARK_STORAGE_KEY);
    return Array.isArray(records) ? records.filter((record) => record && typeof record.songId === 'string') : [];
  } catch (_) {
    return null;
  }
}

function saveBookmarks(records) {
  try {
    wx.setStorageSync(BOOKMARK_STORAGE_KEY, records);
    return true;
  } catch (_) {
    return false;
  }
}

function listBookmarks(songId) {
  return (readBookmarks() || []).filter((record) => songId === undefined || record.songId === songId)
    .sort((a, b) => a.occurrenceIndex - b.occurrenceIndex || a.createdAt - b.createdAt);
}

function nonNegativeIndex(value, fallback) {
  const index = Number(value);
  return value != null && value !== '' && Number.isInteger(index) && index >= 0 ? index : fallback;
}

function addBookmark(entry) {
  const songId = String(entry?.songId ?? '').trim();
  if (!songId) return null;
  const records = readBookmarks();
  if (!records) return null;
  const occurrenceIndex = nonNegativeIndex(entry.occurrenceIndex, 0);
  const measureIndex0 = nonNegativeIndex(entry.measureIndex0, occurrenceIndex);
  const createdAt = Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now();
  const record = {
    id: String(entry.id ?? '').trim() || 'bookmark-' + Date.now().toString(36) + '-' + (++sequence).toString(36),
    songId,
    revision: entry.revision ?? '',
    sourceMeasureId: String(entry.sourceMeasureId ?? ''),
    occurrenceIndex,
    measureIndex0,
    measureNumber: entry.measureNumber ?? measureIndex0 + 1,
    ...(Number.isInteger(entry.measureCount) && entry.measureCount > 0 ? { measureCount: entry.measureCount } : {}),
    partRole: String(entry.partRole ?? ''),
    label: String(entry.label ?? '').trim(),
    createdAt,
  };
  const updated = records.filter((old) => old.songId !== songId || old.id !== record.id);
  updated.push(record);
  return saveBookmarks(updated) ? record : null;
}

function removeBookmark(songId, id) {
  const records = readBookmarks();
  if (!records) return false;
  const remaining = records.filter((record) => record.songId !== songId || record.id !== id);
  return remaining.length < records.length && saveBookmarks(remaining);
}

function sourceMeasureIdOf(measure, index) {
  return measure.sourceMeasureId || ('m-' + (Number.isInteger(measure.measureIndex0) ? measure.measureIndex0
    : (Number.isInteger(measure.measure) ? measure.measure - 1 : index)));
}

function resolveBookmarkForScore(bookmark, songRevision, measures) {
  const occurrenceIndex = bookmark?.occurrenceIndex;
  if (Number.isInteger(occurrenceIndex) && occurrenceIndex >= 0 && Array.isArray(measures)) {
    const revisionMismatch = Boolean(songRevision && bookmark.revision && songRevision !== bookmark.revision);
    const measureCountMismatch = revisionMismatch
      && Number.isInteger(bookmark.measureCount)
      && bookmark.measureCount !== measures.length;
    if (!measureCountMismatch) {
      const index = measures.findIndex((measure) => measure?.occurrenceIndex === occurrenceIndex);
      const targetIndex = index < 0 ? occurrenceIndex : index;
      const target = measures[targetIndex];
      const sourceId = target && sourceMeasureIdOf(target, targetIndex);
      if (target && (sourceId === bookmark.sourceMeasureId ||
        (songRevision === bookmark.revision && !bookmark.sourceMeasureId))) {
        return { status: 'exact', stale: false, occurrenceIndex, warning: '' };
      }
    }
  }
  return { status: 'stale', stale: true, occurrenceIndex: null, warning: BOOKMARK_STALE_WARNING };
}

module.exports = { BOOKMARK_STORAGE_KEY, BOOKMARK_STALE_WARNING, listBookmarks, addBookmark, removeBookmark,
  resolveBookmarkForScore, sourceMeasureIdOf };
