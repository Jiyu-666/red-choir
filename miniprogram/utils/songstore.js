/**
 * 导入曲持久化（wx 依赖层，薄封装）。
 * - 索引：storage key 'songs:index' = [id,...]
 * - 单曲：storage key 'song:<id>' = 完整模型 JSON
 * - 超过 STORAGE_LIMIT 的模型改走文件系统（USER_DATA_PATH/songs/<id>.json），
 *   索引项标记 fileBacked，读取时自动分流。
 * - 读取与写入统一归一化 ScoreRightsMetadata（pre-v1.0 旧记录默认双出口 fail-closed）。
 * 失败（容量满/读写异常）原样抛出，由页面提示，不静默丢失。
 */

const { stageOmr, removeOmr, utf8ByteLength } = require('./omrstore.js');
const INDEX_KEY = 'songs:index';
const SUMMARIES_KEY = 'songs:summaries';
const CACHE_EPOCH_KEY = 'songs:cacheEpoch';
const SONG_PREFIX = 'song:';
const STORAGE_LIMIT = 900 * 1024; // 单曲 storage 上限（留余量，总限额 10MB 共享）
const SONG_CACHE_MAX = 6;

const songCache = new Map();
let cachedWxRef = null;
let cachedEpoch = null;
let epochCounter = 0;

const LICENSE_SOURCES = [
  'user_imported',
  'public_domain',
  'original_cc0',
  'choir_authorized',
  'private_rehearsal',
];
const VISIBILITY_SCOPES = [
  'public_curated',
  'private_local',
  'choir_only',
  'share_readonly',
];
const CONTENT_STATUSES = [
  'active',
  'pending_review',
  'rejected',
  'revoked',
  'takedown',
];

const DEMO_RIGHTS_BY_ID = {
  'demo-jasmine-flower': {
    licenseSource: 'public_domain',
    visibility: 'public_curated',
    allowForwardAndBackup: true,
    allowVectorPdfExport: true,
    choirId: null,
    ownerOpenId: null,
    contentStatus: 'active',
    rightsConfirmedByUser: true,
  },
  'demo-satb-warmup': {
    licenseSource: 'original_cc0',
    visibility: 'public_curated',
    allowForwardAndBackup: true,
    allowVectorPdfExport: true,
    choirId: null,
    ownerOpenId: null,
    contentStatus: 'active',
    rightsConfirmedByUser: true,
  },
};

function defaultVisibilityForSource(licenseSource) {
  if (licenseSource === 'public_domain' || licenseSource === 'original_cc0') return 'public_curated';
  if (licenseSource === 'choir_authorized') return 'choir_only';
  return 'private_local';
}

function normalizeOptionalId(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizePinnedAt(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function legacyFailClosedRights() {
  return {
    licenseSource: 'user_imported',
    visibility: 'private_local',
    allowForwardAndBackup: false,
    allowVectorPdfExport: false,
    choirId: null,
    ownerOpenId: null,
    contentStatus: 'active',
    rightsConfirmedByUser: false,
  };
}

function extractRawRights(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if ('id' in entry || 'xml' in entry || 'rights' in entry) {
    return entry.rights && typeof entry.rights === 'object' ? entry.rights : null;
  }
  if (
    'licenseSource' in entry ||
    'visibility' in entry ||
    'allowForwardAndBackup' in entry ||
    'allowVectorPdfExport' in entry ||
    'contentStatus' in entry ||
    'rightsConfirmedByUser' in entry
  ) {
    return entry;
  }
  return null;
}

function normalizeSongRights(entry) {
  const demoId = entry && typeof entry === 'object' && typeof entry.id === 'string' ? entry.id : '';
  const raw = extractRawRights(entry);
  if (!raw) {
    if (demoId && DEMO_RIGHTS_BY_ID[demoId]) {
      return { ...DEMO_RIGHTS_BY_ID[demoId] };
    }
    return legacyFailClosedRights();
  }

  const fallbackDemo = demoId && DEMO_RIGHTS_BY_ID[demoId] ? DEMO_RIGHTS_BY_ID[demoId] : null;
  const rawIsShareReadonly = raw.licenseSource === 'share_readonly' || raw.visibility === 'share_readonly';
  const licenseSource = LICENSE_SOURCES.includes(raw.licenseSource)
    ? raw.licenseSource
    : (fallbackDemo ? fallbackDemo.licenseSource : 'user_imported');
  const isPrivateRehearsal = licenseSource === 'private_rehearsal';
  const isChoirOnly = licenseSource === 'choir_authorized' || raw.visibility === 'choir_only';
  const visibility = isPrivateRehearsal
    ? 'private_local'
    : (rawIsShareReadonly
      ? 'share_readonly'
      : (VISIBILITY_SCOPES.includes(raw.visibility)
        ? raw.visibility
        : (fallbackDemo ? fallbackDemo.visibility : defaultVisibilityForSource(licenseSource))));
  const contentStatus = CONTENT_STATUSES.includes(raw.contentStatus)
    ? raw.contentStatus
    : 'active';
  const rightsConfirmedByUser = typeof raw.rightsConfirmedByUser === 'boolean'
    ? raw.rightsConfirmedByUser
    : (fallbackDemo ? fallbackDemo.rightsConfirmedByUser : false);

  const allowForwardAndBackup = (isPrivateRehearsal || rawIsShareReadonly || isChoirOnly)
    ? false
    : (typeof raw.allowForwardAndBackup === 'boolean'
      ? raw.allowForwardAndBackup
      : (fallbackDemo ? fallbackDemo.allowForwardAndBackup : false));

  const allowVectorPdfExport = isPrivateRehearsal
    ? false
    : (typeof raw.allowVectorPdfExport === 'boolean'
      ? raw.allowVectorPdfExport
      : (rightsConfirmedByUser ? true : (fallbackDemo ? fallbackDemo.allowVectorPdfExport : false)));

  return {
    licenseSource,
    visibility,
    allowForwardAndBackup,
    allowVectorPdfExport,
    choirId: normalizeOptionalId(raw.choirId),
    ownerOpenId: normalizeOptionalId(raw.ownerOpenId),
    contentStatus,
    rightsConfirmedByUser,
  };
}

function withNormalizedRights(model) {
  if (!model || typeof model !== 'object') return null;
  const pinnedAt = normalizePinnedAt(model.pinnedAt);
  const next = { ...model, rights: normalizeSongRights(model) };
  if (pinnedAt) next.pinnedAt = pinnedAt;
  else delete next.pinnedAt;
  return next;
}

function checkSongExportRights(entry) {
  const rights = normalizeSongRights(entry);
  if (rights.contentStatus !== 'active') {
    return { allowed: false, reason: 'RIGHTS_REVOKED', rights };
  }
  if (rights.licenseSource === 'private_rehearsal') {
    return { allowed: false, reason: 'PRIVATE_REHEARSAL_BLOCKED', rights };
  }
  if (rights.allowVectorPdfExport !== true) {
    return { allowed: false, reason: 'EXPORT_RIGHTS_UNCONFIRMED', rights };
  }
  return { allowed: true, reason: 'OK', rights };
}

function canExportVectorPdf(entry) {
  return checkSongExportRights(entry).allowed;
}

function canForwardAndBackup(entry) {
  const rights = normalizeSongRights(entry);
  if (rights.contentStatus !== 'active') return false;
  if (rights.licenseSource === 'private_rehearsal') return false;
  if (rights.licenseSource === 'choir_authorized' || rights.visibility === 'choir_only') return false;
  if (rights.visibility === 'share_readonly') return false;
  return rights.allowForwardAndBackup === true;
}

function readIndex() {
  try {
    return wx.getStorageSync(INDEX_KEY) || [];
  } catch (err) {
    return [];
  }
}

function writeIndex(ids) {
  wx.setStorageSync(INDEX_KEY, ids);
}

function syncCacheContext() {
  const wxRef = typeof wx !== 'undefined' ? wx : null;
  let storedEpoch = '';
  try {
    if (wxRef && typeof wxRef.getStorageSync === 'function') {
      storedEpoch = wxRef.getStorageSync(CACHE_EPOCH_KEY) || '';
    }
  } catch (_) {
    storedEpoch = '';
  }
  if (wxRef !== cachedWxRef || (cachedEpoch !== null && storedEpoch !== cachedEpoch)) {
    songCache.clear();
    cachedWxRef = wxRef;
    cachedEpoch = storedEpoch || null;
  } else if (cachedEpoch === null && storedEpoch) {
    cachedEpoch = storedEpoch;
  }
  return { wxRef, storedEpoch };
}

function bumpCacheEpoch() {
  const next = Date.now().toString(36) + '-' + (++epochCounter);
  wx.setStorageSync(CACHE_EPOCH_KEY, next);
  cachedWxRef = typeof wx !== 'undefined' ? wx : null;
  cachedEpoch = next;
}

function cloneSongModel(model) {
  if (!model || typeof model !== 'object') return null;
  const copy = { ...model };
  if (model.rights && typeof model.rights === 'object') {
    copy.rights = { ...model.rights };
  }
  if (model.meta && typeof model.meta === 'object') {
    copy.meta = { ...model.meta };
  }
  return copy;
}

function summaryOfModel(model) {
  if (!model || typeof model !== 'object' || !model.id) return null;
  const normalized = withNormalizedRights(model);
  const hasPlayableNotes = typeof normalized.hasPlayableNotes === 'boolean'
    ? normalized.hasPlayableNotes
    : (typeof normalized.xml !== 'string' || /<pitch\b/i.test(normalized.xml));
  const summary = {
    id: normalized.id,
    title: normalized.title,
    revision: normalized.revision,
    source: normalized.source,
    hasAmbiguity: Boolean(normalized.hasAmbiguity),
    hasPlayableNotes,
    mapping: normalized.mapping ?? null,
    meta: normalized.meta || {},
    rights: normalized.rights,
  };
  if (normalized.pinnedAt) summary.pinnedAt = normalized.pinnedAt;
  return summary;
}

function readSummaries() {
  try {
    const raw = wx.getStorageSync(SUMMARIES_KEY);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  } catch (_) {
    return {};
  }
}

function writeSummaries(summaries) {
  wx.setStorageSync(SUMMARIES_KEY, summaries);
}

function listSongSummaries() {
  const ids = readIndex();
  if (!ids.length) return [];
  const summaries = readSummaries();
  let dirty = false;
  const out = [];
  for (const id of ids) {
    const cached = summaries[id];
    if (cached && typeof cached === 'object') {
      out.push(withNormalizedRights(cached));
      continue;
    }
    const model = getSong(id);
    if (model) {
      const summary = summaryOfModel(model);
      if (summary) {
        summaries[id] = summary;
        dirty = true;
        out.push(summary);
      }
    }
  }
  if (dirty) {
    try {
      writeSummaries(summaries);
      bumpCacheEpoch();
    } catch (_) { /* 只读场景或 mock 缺省 setStorageSync 时忽略回填失败 */ }
  }
  return out;
}

function listSongs() {
  const out = [];
  for (const id of readIndex()) {
    const model = getSong(id);
    if (model) out.push(model);
  }
  return out;
}

function getSong(id) {
  const { storedEpoch } = syncCacheContext();
  const cached = songCache.get(id);
  if (cached) {
    songCache.delete(id);
    songCache.set(id, cached);
    return cloneSongModel(cached);
  }
  try {
    const raw = wx.getStorageSync(SONG_PREFIX + id);
    if (!raw) return null;
    let model = null;
    if (raw.fileBacked) {
      const fs = wx.getFileSystemManager();
      const text = fs.readFileSync(raw.path, 'utf8');
      model = withNormalizedRights(JSON.parse(text));
    } else {
      model = withNormalizedRights(raw.model || null);
    }
    if (model && storedEpoch) {
      if (songCache.size >= SONG_CACHE_MAX) {
        songCache.delete(songCache.keys().next().value);
      }
      songCache.set(id, model);
    }
    return cloneSongModel(model);
  } catch (err) {
    return null;
  }
}

function putSong(model, sidecar) {
  if (!model || !model.id) throw new Error('歌曲模型缺少 id');
  if (sidecar && (sidecar.songId !== model.id || sidecar.revision !== model.revision)) {
    throw new Error('OMR sidecar does not match the score');
  }
  const normalizedModel = withNormalizedRights(model);
  const json = JSON.stringify(normalizedModel);
  const key = SONG_PREFIX + normalizedModel.id;
  const prev = wx.getStorageSync(key);
  const ids = readIndex();
  const nextIds = ids[ids.length - 1] !== normalizedModel.id
    ? [...ids.filter((id) => id !== normalizedModel.id), normalizedModel.id]
    : ids;
  const staged = sidecar && stageOmr(sidecar);
  let path;
  let written = false;
  let indexed = false;
  songCache.delete(normalizedModel.id);
  try {
    let record = { fileBacked: false, model: normalizedModel };
    if (utf8ByteLength(json) > STORAGE_LIMIT) {
      const fs = wx.getFileSystemManager();
      const dir = wx.env.USER_DATA_PATH + '/songs';
      try { fs.mkdirSync(dir, true); } catch (_) { /* 已存在 */ }
      const base = dir + '/' + encodeURIComponent(normalizedModel.id);
      path = base + (prev?.path === base + '.json' ? '.next.json' : '.json');
      fs.writeFileSync(path, json, 'utf8');
      record = { fileBacked: true, path };
    }
    wx.setStorageSync(key, record);
    written = true;
    if (nextIds !== ids) {
      writeIndex(nextIds);
      indexed = true;
    }
    if (staged) staged.commit();
  } catch (error) {
    songCache.delete(normalizedModel.id);
    staged?.discard();
    try {
      if (written) {
        if (prev) wx.setStorageSync(key, prev);
        else wx.removeStorageSync(key);
      }
      if (indexed) writeIndex(ids);
    } catch (rollbackError) {
      try {
        const summaries = readSummaries();
        delete summaries[normalizedModel.id];
        writeSummaries(summaries);
        bumpCacheEpoch();
      } catch (_) { /* best-effort */ }
      // The song may still point at the new payload. Preserve both files for recovery.
      throw Object.assign(new Error('Could not roll back song storage'), { code: 'SONG_ROLLBACK_FAILED', cause: rollbackError });
    }
    unlinkSongFile(path);
    throw error;
  }
  try {
    const validIdSet = new Set(nextIds);
    const summaries = readSummaries();
    for (const existingId of Object.keys(summaries)) {
      if (!validIdSet.has(existingId)) delete summaries[existingId];
    }
    const summary = summaryOfModel(normalizedModel);
    if (summary) summaries[normalizedModel.id] = summary;
    writeSummaries(summaries);
    bumpCacheEpoch();
  } catch (_) {
    try {
      const summaries = readSummaries();
      delete summaries[normalizedModel.id];
      writeSummaries(summaries);
      bumpCacheEpoch();
    } catch (__) { /* best-effort */ }
  }
  if (prev?.fileBacked && prev.path !== path) unlinkSongFile(prev.path);
  return normalizedModel.id;
}

function confirmSongRights(id, options = {}) {
  const current = getSong(id);
  if (!current) {
    throw Object.assign(new Error('未找到歌曲，无法确认权限'), { code: 'SONG_NOT_FOUND' });
  }
  const opts = options && typeof options === 'object' ? options : {};
  const base = normalizeSongRights(current);
  const licenseSource = LICENSE_SOURCES.includes(opts.licenseSource) ? opts.licenseSource : base.licenseSource;
  const isPrivateRehearsal = licenseSource === 'private_rehearsal';
  const visibility = isPrivateRehearsal
    ? 'private_local'
    : (VISIBILITY_SCOPES.includes(opts.visibility) ? opts.visibility : base.visibility);
  const nextRights = normalizeSongRights({
    id: current.id,
    rights: {
      ...base,
      licenseSource,
      visibility,
      choirId: opts.choirId !== undefined ? opts.choirId : base.choirId,
      ownerOpenId: opts.ownerOpenId !== undefined ? opts.ownerOpenId : base.ownerOpenId,
      contentStatus: CONTENT_STATUSES.includes(opts.contentStatus) ? opts.contentStatus : base.contentStatus,
      allowForwardAndBackup: isPrivateRehearsal
        ? false
        : (typeof opts.allowForwardAndBackup === 'boolean' ? opts.allowForwardAndBackup : base.allowForwardAndBackup),
      allowVectorPdfExport: isPrivateRehearsal
        ? false
        : (typeof opts.allowVectorPdfExport === 'boolean' ? opts.allowVectorPdfExport : base.allowVectorPdfExport),
      rightsConfirmedByUser: opts.rightsConfirmedByUser === false ? false : true,
    },
  });
  putSong({ ...current, rights: nextRights });
  return getSong(id);
}

function updateSongRights(id, options = {}) {
  return confirmSongRights(id, options);
}

function renameSong(id, newTitle) {
  const current = getSong(id);
  if (!current) {
    throw Object.assign(new Error('未找到歌曲，无法重命名'), { code: 'SONG_NOT_FOUND' });
  }
  const title = typeof newTitle === 'string' ? newTitle.trim() : '';
  if (!title || title.length > 128) {
    throw Object.assign(new Error('曲目名称需为 1 至 128 个字符'), { code: 'SONG_INVALID_TITLE' });
  }
  putSong({ ...current, title, updatedAt: Date.now() });
  return getSong(id);
}

function togglePinSong(id, pinned) {
  const current = getSong(id);
  if (!current) {
    throw Object.assign(new Error('未找到歌曲，无法置顶'), { code: 'SONG_NOT_FOUND' });
  }
  const currentlyPinned = !!normalizePinnedAt(current.pinnedAt);
  const nextPinned = typeof pinned === 'boolean' ? pinned : !currentlyPinned;
  const nextModel = { ...current };
  if (nextPinned) nextModel.pinnedAt = Date.now();
  else delete nextModel.pinnedAt;
  putSong(nextModel);
  return getSong(id);
}

function unlinkSongFile(path) {
  if (!path) return;
  try { wx.getFileSystemManager().unlinkSync(path); } catch (_) { /* 文件已不在 */ }
}

function removeSong(id) {
  songCache.delete(id);
  try {
    const raw = wx.getStorageSync(SONG_PREFIX + id);
    if (raw && raw.fileBacked) {
      try { wx.getFileSystemManager().unlinkSync(raw.path); } catch (err) { /* 文件已不在 */ }
    }
    wx.removeStorageSync(SONG_PREFIX + id);
  } catch (err) { /* 忽略单项清理失败 */ }
  removeOmr(id);
  const nextIds = readIndex().filter((x) => x !== id);
  writeIndex(nextIds);
  try {
    const validIdSet = new Set(nextIds);
    const summaries = readSummaries();
    delete summaries[id];
    for (const existingId of Object.keys(summaries)) {
      if (!validIdSet.has(existingId)) delete summaries[existingId];
    }
    writeSummaries(summaries);
    bumpCacheEpoch();
  } catch (_) { /* 忽略摘要清理失败 */ }
}

module.exports = {
  listSongs,
  listSongSummaries,
  getSong,
  putSong,
  removeSong,
  renameSong,
  togglePinSong,
  normalizeSongRights,
  confirmSongRights,
  updateSongRights,
  checkSongExportRights,
  canExportVectorPdf,
  canForwardAndBackup,
  LICENSE_SOURCES,
  VISIBILITY_SCOPES,
  CONTENT_STATUSES,
  STORAGE_LIMIT,
};
