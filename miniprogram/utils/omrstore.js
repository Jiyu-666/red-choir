/**
 * 五线谱 OMR 旁路溯源与失效管理（omr:<songId>）：
 * - 存储源页几何、noteBoxes / markBoxes、声部指派、歧义状态与确认标记；
 * - 溯源内容先按修订暂存，再更新活动指针；大记录暂存于 USER_DATA_PATH/omr/。
 * - 严格按 revision = sha256(xml) 校验一致性，XML 变更后自动判定过期并使旧记录失效；
 * - 提供待识别 PDF 临时句柄与单页预览图临时文件清理。
 */

const { loadScoreDoc } = require('../vendor/score.js');
const { ROLES, chordSignature, enumerateLanes } = require('../vendor/performance.js');
const { suggestBindings } = require('./mapping-suggest.js');
const { sha256Text, sha256Bytes } = require('./sha256.js');

const INDEX_KEY = 'omr:index';
const OMR_PREFIX = 'omr:';
const PENDING_PDF_PREFIX = 'omr:pendingPdf:';
const CLOUD_OMR_CHECKPOINT_KEY = 'dolce_cloud_omr_checkpoint_v1';
const CLOUD_OMR_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;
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

function normalizeScannedPages(scannedPages) {
  const out = {};
  if (!scannedPages || typeof scannedPages !== 'object') return out;
  for (const [k, v] of Object.entries(scannedPages)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || !v || typeof v.pageFileID !== 'string' || !v.pageFileID || !v.carryOut) continue;
    out[String(idx)] = {
      pageFileID: v.pageFileID,
      carryOut: v.carryOut,
      ...(typeof v.usedCarryKey === 'string' ? { usedCarryKey: v.usedCarryKey } : {}),
    };
  }
  return out;
}

function getCloudOmrCheckpoint(nowMs = Date.now()) {
  if (!hasWxStorage()) return null;
  try {
    const raw = wx.getStorageSync(CLOUD_OMR_CHECKPOINT_KEY);
    if (!raw || typeof raw !== 'object' || typeof raw.jobId !== 'string' || !raw.jobId || typeof raw.fileID !== 'string' || !raw.fileID) {
      return null;
    }
    const updatedAtMs = typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.parse(raw.updatedAt || '');
    if (Number.isFinite(updatedAtMs) && nowMs - updatedAtMs > CLOUD_OMR_CHECKPOINT_TTL_MS) {
      clearCloudOmrCheckpoint(raw.jobId);
      return null;
    }
    return {
      jobId: raw.jobId,
      filePath: typeof raw.filePath === 'string' ? raw.filePath : '',
      fileSize: Number.isFinite(Number(raw.fileSize)) ? Number(raw.fileSize) : 0,
      title: typeof raw.title === 'string' ? raw.title : '',
      fileID: raw.fileID,
      manifestFileID: typeof raw.manifestFileID === 'string' ? raw.manifestFileID : '',
      mode: typeof raw.mode === 'string' ? raw.mode : null,
      pageCount: Number.isInteger(raw.pageCount) && raw.pageCount >= 0 ? raw.pageCount : 0,
      scannedPages: normalizeScannedPages(raw.scannedPages),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(updatedAtMs || nowMs).toISOString(),
    };
  } catch (err) {
    return null;
  }
}

function setCloudOmrCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint.jobId !== 'string' || !checkpoint.jobId || typeof checkpoint.fileID !== 'string' || !checkpoint.fileID) {
    return null;
  }
  const payload = {
    jobId: checkpoint.jobId,
    filePath: typeof checkpoint.filePath === 'string' ? checkpoint.filePath : '',
    fileSize: Number.isFinite(Number(checkpoint.fileSize)) ? Number(checkpoint.fileSize) : 0,
    title: typeof checkpoint.title === 'string' ? checkpoint.title : '',
    fileID: checkpoint.fileID,
    manifestFileID: typeof checkpoint.manifestFileID === 'string' ? checkpoint.manifestFileID : '',
    mode: typeof checkpoint.mode === 'string' ? checkpoint.mode : null,
    pageCount: Number.isInteger(checkpoint.pageCount) && checkpoint.pageCount >= 0 ? checkpoint.pageCount : 0,
    scannedPages: normalizeScannedPages(checkpoint.scannedPages),
    updatedAt: checkpoint.updatedAt || new Date().toISOString(),
  };
  if (hasWxStorage()) {
    try {
      wx.setStorageSync(CLOUD_OMR_CHECKPOINT_KEY, payload);
    } catch (err) { /* 忽略持久化异常 */ }
  }
  return payload;
}

function clearCloudOmrCheckpoint(expectedJobId) {
  if (!hasWxStorage()) return;
  try {
    if (expectedJobId) {
      const raw = wx.getStorageSync(CLOUD_OMR_CHECKPOINT_KEY);
      if (raw && raw.jobId && raw.jobId !== expectedJobId) return;
    }
    if (typeof wx.removeStorageSync === 'function') wx.removeStorageSync(CLOUD_OMR_CHECKPOINT_KEY);
    else wx.setStorageSync(CLOUD_OMR_CHECKPOINT_KEY, '');
  } catch (err) { /* 忽略 */ }
}

const REVIEW_CHOICE_KINDS = new Set(['chord-polyphony', 'tempo-conflict']);
const NATIVE_ITEM_ID = /^(?:bar:(?:\d+:\d+:\d+|edited:[^:]+:\d+)|poly:[^:]+:\d+:\d+|mark:\d+|tempo:(?:initial|conflict(?::\d+)?)|edit-dropped:\d+)$/;

function severityOfItem(item) {
  if (item?.severity === 'review' || item?.severity === 'soft') return item.severity;
  return REVIEW_CHOICE_KINDS.has(item?.kind) ? 'review' : 'soft';
}

function measureIndexOf(item, part) {
  if (!item || typeof item !== 'object') return -1;
  if (Number.isInteger(item.measureIndex)) return item.measureIndex;
  const number = item.measureNumber ?? item.measure;
  if (typeof number === 'string') return part
    ? part.measures.findIndex((measure) => measure.number === number)
    : /^[1-9][0-9]*$/.test(number) ? Number(number) - 1 : -1;
  if (!Number.isInteger(number)) return -1;
  // Older recognizer records used zero-based indices, identified by their generated IDs.
  if (number === 0 || NATIVE_ITEM_ID.test(item.id)) return number;
  return number - 1;
}

function resolveScoreDoc(model) {
  if (!model || typeof model !== 'object') return null;
  if (Array.isArray(model.songs) && model.songs[0]?.parts) return model;
  if (typeof model.xml === 'string' && model.xml) {
    try { return loadScoreDoc(model.xml); } catch (_) { return null; }
  }
  return null;
}

function summarizeReviewItems(items, model) {
  const list = Array.isArray(items)
    ? items
    : (items && typeof items === 'object' ? reviewItemsOf(items, model) : []);
  const scoreDoc = resolveScoreDoc(model);
  const parts = scoreDoc?.songs?.[0]?.parts || [];
  const softDismissed = Boolean(model?.meta?.softRemindersDismissed);

  const softItems = [];
  const reviewItems = [];
  let dismissedSoftCount = 0;

  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) continue;
    if (raw.resolved === true) continue;
    const severity = severityOfItem(raw);
    if (severity === 'soft' && (raw.dismissed === true || softDismissed)) {
      dismissedSoftCount++;
      continue;
    }
    const part = raw.partId ? parts.find((candidate) => candidate.id === raw.partId) : parts[0];
    const measureIndex = measureIndexOf(raw, part);
    const measureNumber = raw.measureNumber ?? (
      typeof raw.measure === 'string' && raw.measure
        ? raw.measure
        : (measureIndex >= 0 ? (part?.measures?.[measureIndex]?.number ?? String(measureIndex + 1)) : '')
    );
    const entry = {
      ...raw,
      severity,
      measureIndex,
      ...(measureNumber ? { measureNumber } : {}),
    };
    if (severity === 'review') reviewItems.push(entry);
    else softItems.push(entry);
  }

  const groupEntries = (entries, severity) => {
    const groups = new Map();
    for (const entry of entries) {
      const key = entry.measureIndex >= 0
        ? 'm:' + entry.measureIndex
        : 'g:' + (entry.kind || entry.id);
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          severity,
          measureIndex: entry.measureIndex,
          measureNumber: entry.measureNumber || (entry.measureIndex >= 0 ? String(entry.measureIndex + 1) : ''),
          kinds: [],
          partIds: [],
          itemIds: [],
          items: [],
          primaryItem: entry,
          count: 0,
          message: '',
        };
        groups.set(key, group);
      }
      group.items.push(entry);
      group.itemIds.push(entry.id);
      group.count++;
      if (entry.kind && !group.kinds.includes(entry.kind)) group.kinds.push(entry.kind);
      if (entry.partId && !group.partIds.includes(entry.partId)) group.partIds.push(entry.partId);
    }
    for (const group of groups.values()) {
      if (group.count === 1) {
        group.message = group.primaryItem.message || '';
      } else if (severity === 'soft') {
        group.message = group.measureNumber
          ? `第 ${group.measureNumber} 小节有 ${group.count} 处提示，不影响先试听跟唱`
          : `有 ${group.count} 处提示，不影响先试听跟唱`;
      } else {
        group.message = group.measureNumber
          ? `第 ${group.measureNumber} 小节有 ${group.count} 处声部或速度待确认`
          : `有 ${group.count} 处声部或速度待确认`;
      }
    }
    return [...groups.values()].sort((a, b) => {
      const am = a.measureIndex >= 0 ? a.measureIndex : Number.MAX_SAFE_INTEGER;
      const bm = b.measureIndex >= 0 ? b.measureIndex : Number.MAX_SAFE_INTEGER;
      if (am !== bm) return am - bm;
      return a.key.localeCompare(b.key);
    });
  };

  const soft = groupEntries(softItems, 'soft');
  const review = groupEntries(reviewItems, 'review');

  return {
    totalCount: softItems.length + reviewItems.length,
    softCount: softItems.length,
    reviewCount: reviewItems.length,
    dismissedSoftCount,
    soft,
    review,
    softItems,
    reviewItems,
    hasBlockingReview: reviewItems.length > 0,
    onlySoftReminders: softItems.length > 0 && reviewItems.length === 0,
  };
}

function dismissSoftReminders(model, sidecar) {
  if (!model || typeof model !== 'object') {
    throw new Error('Missing score model');
  }
  if (sidecar && ((sidecar.revision && sidecar.revision !== model.revision) || (sidecar.songId && sidecar.songId !== model.id))) {
    throw new Error('Stale review provenance');
  }
  const items = reviewItemsOf(model, sidecar);
  let dismissedCount = 0;
  let remainingReviewCount = 0;
  const nextItems = items.map((item) => {
    const severity = severityOfItem(item);
    if (severity === 'review') {
      if (!item.resolved) remainingReviewCount++;
      return item.severity === 'review' ? item : { ...item, severity: 'review' };
    }
    if (!item.resolved && !item.dismissed) dismissedCount++;
    return item.resolved ? item : { ...item, severity: 'soft', dismissed: true };
  });
  // 仅记录草稿忽略标记，绝不把 reviewStatus 标为 confirmed 或消除 chord-polyphony。
  const nextReviewStatus = model.meta?.reviewStatus === 'confirmed' ? 'draft' : (model.meta?.reviewStatus || 'draft');
  const nextModel = {
    ...model,
    meta: {
      ...model.meta,
      reviewStatus: nextReviewStatus,
      softRemindersDismissed: true,
      ...(nextItems.length ? { reviewItems: nextItems } : {}),
    },
  };
  const nextSidecar = sidecar
    ? {
        ...sidecar,
        ambiguities: nextItems,
        softRemindersDismissed: true,
        confirmed: false,
      }
    : sidecar;
  return {
    model: nextModel,
    sidecar: nextSidecar,
    dismissedCount,
    remainingReviewCount,
  };
}

function buildDraftBindingsFromDoc(doc, existingMapping) {
  const song = doc?.songs?.[0];
  if (!song) return [];
  const existingBindings = Array.isArray(existingMapping?.bindings) ? existingMapping.bindings : [];
  if (existingBindings.some(Boolean)) {
    return existingBindings.map((binding) => {
      if (!binding) return binding;
      const { notes: _ignored, ...rest } = binding;
      const part = song.parts.find((candidate) => candidate.id === binding.partId);
      if (!part) return { ...rest, confirmed: false };
      const existingByPos = new Map(
        Array.isArray(binding.notes)
          ? binding.notes.map((choice) => [`${choice.measure}:${choice.entry}`, choice])
          : [],
      );
      const notes = [];
      part.measures.forEach((measure, mi) => {
        measure.elements.forEach((entry, ei) => {
          if (entry.kind !== 'chord' || entry.rest || entry.staff !== binding.staff ||
              entry.voice !== binding.voice || entry.notes.length < 2) return;
          const signature = chordSignature(entry);
          const prev = existingByPos.get(`${mi}:${ei}`);
          const validPrev = prev && prev.signature === signature &&
            Number.isInteger(prev.noteIndex) && entry.notes[prev.noteIndex];
          notes.push({
            measure: mi,
            entry: ei,
            signature,
            noteIndex: validPrev ? prev.noteIndex : 0,
          });
        });
      });
      return {
        ...rest,
        confirmed: false,
        ...(notes.length ? { notes } : {}),
      };
    });
  }

  const { suggestions, pianoPartIds } = suggestBindings(doc);
  const pianoSet = new Set(pianoPartIds || []);
  const lanes = enumerateLanes(doc).filter((lane) => !pianoSet.has(lane.partId));
  const sameLane = (a, b) => a.partId === b.partId && a.staff === b.staff && a.voice === b.voice;
  const unison = lanes.length > 0 && lanes.length < ROLES.length;
  const bindings = [];
  for (const { role, lane: suggested } of suggestions) {
    const unused = lanes.find((lane) => lane.voice === 1 && !bindings.some((binding) => sameLane(binding, lane)))
      || lanes.find((lane) => !bindings.some((binding) => sameLane(binding, lane)));
    const preferred = suggested && !pianoSet.has(suggested.partId) ? suggested : null;
    const lane = preferred || unused || (unison ? lanes[lanes.length - 1] : undefined);
    if (!lane) continue;
    const { partId, staff, voice } = lane;
    const part = song.parts.find((candidate) => candidate.id === partId);
    const notes = [];
    if (part) {
      part.measures.forEach((measure, mi) => {
        measure.elements.forEach((entry, ei) => {
          if (entry.kind !== 'chord' || entry.rest || entry.staff !== staff ||
              entry.voice !== voice || entry.notes.length < 2) return;
          notes.push({ measure: mi, entry: ei, signature: chordSignature(entry), noteIndex: 0 });
        });
      });
    }
    bindings.push({
      role,
      name: role,
      partId,
      staff,
      voice,
      confirmed: false,
      ...(unison ? { allowUnison: true } : {}),
      ...(notes.length ? { notes } : {}),
    });
  }
  return bindings;
}

function applyTopVoiceDraftChoices(model, sidecar) {
  if (!model || typeof model !== 'object' || typeof model.xml !== 'string' || !model.revision) {
    throw new Error('Missing score model');
  }
  if (sidecar && ((sidecar.revision && sidecar.revision !== model.revision) || (sidecar.songId && sidecar.songId !== model.id))) {
    throw new Error('Stale review provenance');
  }
  const doc = loadScoreDoc(model.xml);
  const bindings = buildDraftBindingsFromDoc(doc, model.mapping);
  const appliedCount = bindings.reduce((sum, binding) => sum + (binding?.notes?.length || 0), 0);
  const nextMapping = {
    ...(model.mapping && typeof model.mapping === 'object' ? model.mapping : {}),
    version: model.mapping?.version || 1,
    revision: model.revision,
    bindings,
  };
  const nextModel = {
    ...model,
    mapping: nextMapping,
    meta: {
      ...model.meta,
      reviewStatus: 'draft',
      topVoiceDraftApplied: true,
    },
  };
  const nextSidecar = sidecar
    ? {
        ...sidecar,
        topVoiceDraftApplied: true,
        confirmed: false,
        mappingConfirmed: false,
      }
    : sidecar;
  return {
    model: nextModel,
    sidecar: nextSidecar,
    mapping: nextMapping,
    appliedCount,
  };
}

function unresolvedItemsOf(model, sidecar) {
  return reviewItemsOf(model, sidecar).filter((item) => !item.resolved);
}

module.exports = {
  reviewItemsOf,
  unresolvedItemsOf,
  measureIndexOf,
  severityOfItem,
  summarizeReviewItems,
  dismissSoftReminders,
  applyTopVoiceDraftChoices,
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
  CLOUD_OMR_CHECKPOINT_KEY,
  getCloudOmrCheckpoint,
  setCloudOmrCheckpoint,
  clearCloudOmrCheckpoint,
};
