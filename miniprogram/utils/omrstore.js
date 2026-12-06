/**
 * 五线谱 OMR 旁路溯源与失效管理（omr:<songId>）：
 * - 存储源页几何、noteBoxes / markBoxes、声部指派、歧义状态与确认标记；
 * - 溯源内容先按修订暂存，再更新活动指针；大记录暂存于 USER_DATA_PATH/omr/。
 * - 严格按 revision = sha256(xml) 校验一致性，XML 变更后自动判定过期并使旧记录失效；
 * - 提供待识别 PDF 临时句柄与单页预览图临时文件清理。
 */

const { sha256Text, sha256Bytes } = require('./sha256.js');

const INDEX_KEY = 'omr:index';
const OMR_PREFIX = 'omr:';
const PENDING_PDF_PREFIX = 'omr:pendingPdf:';
const SPILL_LIMIT = 256 * 1024;
const trackedTempFiles = new Map(); // sessionId -> Set<path>
let stageSequence = 0;

function hasWxStorage() {
  return typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function' && typeof wx.setStorageSync === 'function';
}

function readIndex() {
  if (!hasWxStorage()) return [];
  try {
    const idx = wx.getStorageSync(INDEX_KEY);
    return Array.isArray(idx) ? idx : [];
  } catch (err) {
    return [];
  }
}

function writeIndex(ids) {
  if (!hasWxStorage()) return;
  try {
    wx.setStorageSync(INDEX_KEY, ids);
  } catch (err) { /* 忽略索引写入异常 */ }
}

function ensureDir(dir) {
  if (typeof wx === 'undefined' || typeof wx.getFileSystemManager !== 'function') return;
  const fs = wx.getFileSystemManager();
  try {
    if (typeof fs.mkdirSync === 'function') fs.mkdirSync(dir, true);
  } catch (err) { /* 目录已存在 */ }
}

function unlinkSafe(filePath) {
  if (!filePath || typeof wx === 'undefined' || typeof wx.getFileSystemManager !== 'function') return;
  try {
    const fs = wx.getFileSystemManager();
    if (typeof fs.unlinkSync === 'function') fs.unlinkSync(filePath);
  } catch (err) { /* 文件已不存在 */ }
}

function safeSpillFileName(songId) {
  const raw = String(songId || 'omr');
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+/, '') || 'omr';
  return safe === raw ? safe : safe + '_' + sha256Text(raw).slice(0, 8);
}

function localPdfPath(path) {
  const root = typeof wx !== 'undefined' && wx.env?.USER_DATA_PATH;
  const prefix = root && root + '/omr-pdfs/';
  return prefix && typeof path === 'string' && path.startsWith(prefix)
    && /^[\w-]+\.pdf$/.test(path.slice(prefix.length)) ? path : '';
}

function cacheSourcePdf(file, songId) {
  const root = typeof wx !== 'undefined' && wx.env?.USER_DATA_PATH;
  if (!root || typeof wx.getFileSystemManager !== 'function' || !file?.path) return '';
  const dir = root + '/omr-pdfs';
  let path;
  try {
    const fs = wx.getFileSystemManager();
    const size = fs.statSync ? fs.statSync(file.path).size : file.size;
    if (!Number.isFinite(size) || size <= 0 || size > 15 * 1024 * 1024) return '';
    const bytes = new Uint8Array(fs.readFileSync(file.path));
    if (bytes.length !== size) return '';
    path = dir + '/' + safeSpillFileName(songId) + '-' + sha256Bytes(bytes).slice(0, 16) + '.pdf';
    try { fs.accessSync(path); return path; } catch (_) { /* 尚未缓存 */ }
    ensureDir(dir);
    fs.copyFileSync(file.path, path);
    return path;
  } catch (_) {
    unlinkSafe(path);
    return '';
  }
}

function utf8ByteLength(str) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(str, 'utf8');
  }
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function stageOmr(record, { initialStandaloneWrite = false } = {}) {
  if (!record || !record.songId) throw new Error('OMR 溯源记录缺少 songId');
  const revision = record.revision || (record.xml ? sha256Text(record.xml) : '');
  if (!revision) throw new Error('OMR 溯源记录缺少 revision');

  const payload = {
    version: 1,
    songId: record.songId,
    revision,
    mode: record.mode || 'raster',
    engine: record.engine,
    pages: Array.isArray(record.pages) ? record.pages : [],
    pageCount: record.pageCount || 0,
    pageMetas: record.pageMetas || [],
    pianoPartIds: record.pianoPartIds || [],
    sourcePdfPath: localPdfPath(record.sourcePdfPath),
    noteBoxes: record.noteBoxes || {},
    markBoxes: record.markBoxes || {},
    assignment: Array.isArray(record.assignment) ? record.assignment : [],
    stats: record.stats || {},
    ambiguities: Array.isArray(record.ambiguities) ? record.ambiguities : [],
    hasAmbiguity: Boolean(record.hasAmbiguity),
    confirmed: Boolean(record.confirmed),
    mappingConfirmed: Boolean(record.mappingConfirmed),
    updatedAt: new Date().toISOString(),
  };

  if (!hasWxStorage()) return { payload, commit() {}, discard() {} };

  const prev = wx.getStorageSync(OMR_PREFIX + record.songId);
  const previousPdf = localPdfPath(prev?.sourcePdfPath || readRawRecord(record.songId)?.sourcePdfPath);
  const json = JSON.stringify(payload);
  const byteLength = utf8ByteLength(json);
  const ids = readIndex().filter((x) => x !== record.songId);
  ids.push(record.songId);

  const stageId = safeSpillFileName(record.songId) + '-' + safeSpillFileName(revision) + '-' + Date.now() + '-' + (++stageSequence);
  const fileBacked = byteLength > SPILL_LIMIT && typeof wx.getFileSystemManager === 'function' && wx.env?.USER_DATA_PATH;
  const tempKey = OMR_PREFIX + 'stage:' + stageId;
  const pointer = { fileBacked: !!fileBacked, revision, sourcePdfPath: payload.sourcePdfPath };
  const discard = () => {
    if (pointer.path) unlinkSafe(pointer.path);
    else {
      try { wx.removeStorageSync(tempKey); } catch (_) { /* 暂存记录不可达 */ }
    }
  };
  try {
    if (fileBacked) {
      const dir = wx.env.USER_DATA_PATH + '/omr';
      ensureDir(dir);
      const fileName = initialStandaloneWrite && !prev ? safeSpillFileName(record.songId) : stageId;
      pointer.path = dir + '/' + fileName + '.json';
      wx.getFileSystemManager().writeFileSync(pointer.path, json, 'utf8');
    } else wx.setStorageSync(tempKey, payload);
  } catch (error) {
    discard();
    throw error;
  }
  return { payload, discard, commit() {
    wx.setStorageSync(OMR_PREFIX + record.songId, fileBacked ? pointer : { ...pointer, data: payload });
    if (!fileBacked) discard();
    writeIndex(ids);
    if (prev?.fileBacked && prev.path !== pointer.path) unlinkSafe(prev.path);
    if (previousPdf && previousPdf !== payload.sourcePdfPath) unlinkSafe(previousPdf);
  } };
}

function putOmr(record) {
  const staged = stageOmr(record, { initialStandaloneWrite: true });
  try { staged.commit(); } catch (error) {
    staged.discard();
    throw error;
  }
  return staged.payload;
}

function readRawRecord(songId) {
  if (!songId || !hasWxStorage()) return null;
  try {
    const raw = wx.getStorageSync(OMR_PREFIX + songId);
    if (!raw) return null;
    if (raw.fileBacked) {
      if (typeof wx.getFileSystemManager !== 'function') return null;
      const text = wx.getFileSystemManager().readFileSync(raw.path, 'utf8');
      return JSON.parse(text);
    }
    return raw.data || null;
  } catch (err) {
    return null;
  }
}

function getOmr(songId, expectedRevision) {
  const data = readRawRecord(songId);
  if (!data) {
    return { valid: false, stale: false, status: 'missing', reason: 'not-found', data: null };
  }
  if (expectedRevision && data.revision !== expectedRevision) {
    return {
      valid: false,
      stale: true,
      status: 'stale',
      reason: 'revision-mismatch',
      storedRevision: data.revision,
      data: null,
    };
  }
  return { valid: true, stale: false, status: 'ok', reason: null, data };
}

function removeOmr(songId) {
  if (!songId || !hasWxStorage()) return;
  try {
    const raw = wx.getStorageSync(OMR_PREFIX + songId);
    const path = localPdfPath(raw?.sourcePdfPath || readRawRecord(songId)?.sourcePdfPath);
    if (path) unlinkSafe(path);
    if (raw && raw.fileBacked && raw.path) unlinkSafe(raw.path);
    if (typeof wx.removeStorageSync === 'function') wx.removeStorageSync(OMR_PREFIX + songId);
  } catch (err) { /* 忽略 */ }
  writeIndex(readIndex().filter((x) => x !== songId));
}

function invalidateIfRevisionChanged(songId, newRevision) {
  if (!songId || !hasWxStorage()) return false;
  let raw = null;
  try {
    raw = wx.getStorageSync(OMR_PREFIX + songId);
  } catch (err) {
    raw = null;
  }
  const existing = readRawRecord(songId);
  if (!existing) {
    if (raw || readIndex().includes(songId)) {
      removeOmr(songId);
      return true;
    }
    return false;
  }
  if (existing.revision !== newRevision) {
    removeOmr(songId);
    return true;
  }
  return false;
}

function markMappingConfirmed(songId, expectedRevision, mappingConfirmed = true) {
  const res = getOmr(songId, expectedRevision);
  if (!res.valid || !res.data) return false;
  putOmr({ ...res.data, mappingConfirmed: Boolean(mappingConfirmed) });
  return true;
}

function isConfirmedForSong(model) {
  if (!model || !model.id || !model.revision) return false;
  const res = getOmr(model.id, model.revision);
  if (!res.valid || !res.data) return false;
  return Boolean(res.data.confirmed && !res.data.hasAmbiguity);
}

function setPendingPdf(entry) {
  const key = (entry && entry.key) || ('pdf-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  const payload = {
    key,
    filePath: entry.filePath || '',
    fileName: entry.fileName || '',
    title: entry.title || '',
    pageCount: Number(entry.pageCount || 0),
    pages: Array.isArray(entry.pages) ? entry.pages : [],
    ownedTempFile: Boolean(entry.ownedTempFile),
    createdAt: new Date().toISOString(),
  };
  if (hasWxStorage()) {
    wx.setStorageSync(PENDING_PDF_PREFIX + key, payload);
  }
  return payload;
}

function getPendingPdf(key) {
  if (!key || !hasWxStorage()) return null;
  try {
    return wx.getStorageSync(PENDING_PDF_PREFIX + key) || null;
  } catch (err) {
    return null;
  }
}

function clearPendingPdf(key) {
  if (!key || !hasWxStorage()) return;
  try {
    const entry = wx.getStorageSync(PENDING_PDF_PREFIX + key);
    if (entry && entry.ownedTempFile && entry.filePath) unlinkSafe(entry.filePath);
    if (typeof wx.removeStorageSync === 'function') wx.removeStorageSync(PENDING_PDF_PREFIX + key);
  } catch (err) { /* 忽略 */ }
}

function savePageTempImage(sessionId, pageNumber, ext, bytes) {
  if (typeof wx === 'undefined' || typeof wx.getFileSystemManager !== 'function' || !wx.env || !wx.env.USER_DATA_PATH) {
    return '';
  }
  const sid = String(sessionId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = wx.env.USER_DATA_PATH + '/omr-pages/' + sid;
  ensureDir(dir);
  const filePath = dir + '/page-' + pageNumber + '.' + ext;
  const buf = bytes instanceof Uint8Array ? bytes.slice().buffer : bytes;
  wx.getFileSystemManager().writeFileSync(filePath, buf, 'binary');
  if (!trackedTempFiles.has(sid)) trackedTempFiles.set(sid, new Set());
  trackedTempFiles.get(sid).add(filePath);
  return filePath;
}

function cleanupPageTempImages(sessionId) {
  const sid = String(sessionId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  const set = trackedTempFiles.get(sid);
  if (!set) return;
  for (const p of set) unlinkSafe(p);
  trackedTempFiles.delete(sid);
}

function reviewItemsOf(model, sidecar) {
  const items = new Map();
  const current = sidecar && (!sidecar.revision || sidecar.revision === model?.revision) &&
    (!sidecar.songId || sidecar.songId === model?.id);
  for (const list of [current && sidecar.ambiguities, model?.meta?.reviewItems]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item.id !== 'string' || !item.id) continue;
      const previous = items.get(item.id);
      items.set(item.id, { ...previous, ...item, resolved: (item.resolved ?? previous?.resolved) === true });
    }
  }
  return [...items.values()];
}

function unresolvedItemsOf(model, sidecar) {
  return reviewItemsOf(model, sidecar).filter((item) => !item.resolved);
}

module.exports = {
  reviewItemsOf,
  unresolvedItemsOf,
  SPILL_LIMIT,
  cacheSourcePdf,
  removeSourcePdf: (path) => unlinkSafe(localPdfPath(path)),
  utf8ByteLength,
  putOmr,
  stageOmr,
  getOmr,
  removeOmr,
  invalidateIfRevisionChanged,
  markMappingConfirmed,
  isConfirmedForSong,
  setPendingPdf,
  getPendingPdf,
  clearPendingPdf,
  savePageTempImage,
  cleanupPageTempImages,
};
