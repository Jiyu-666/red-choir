"use strict";

const { deflateSync } = require("node:zlib");

const COLLECTION = "omr_jobs";
const MAX_ACTIVE_JOBS = 3;
const MAX_DAILY_JOBS = 20;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const INLINE_LIMIT = 700_000;
const MISSING_STORAGE_FILE = -503003;
const SWEEP_LEASE_MS = 2 * 60 * 1000;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function tempFilePath(fileID, prefix, env) {
  const match = typeof fileID === "string" && /^cloud:\/\/([A-Za-z0-9_.-]+)\/(\S+)$/u.exec(fileID);
  if (!match || (env && match[1] !== env && !match[1].startsWith(`${env}.`)) ||
      !match[2].startsWith(prefix) || /[%\\?#\u0000-\u001f]/u.test(match[2]) ||
      match[2].split("/").some((part) => !part || part === "." || part === "..")) {
    fail("OMR_UNSAFE_FILE_ID", "文件路径不在当前任务的云存储目录");
  }
  return match[2].slice(prefix.length);
}

function validateResultFileID(fileID, openid, jobId, env) {
  if (tempFilePath(fileID, `omr-results/${openid}/${jobId}/`, env) !== "result.json") {
    fail("OMR_UNSAFE_FILE_ID", "结果文件路径无效");
  }
}

function isMissingStorageFile(error) {
  return Number(error?.errCode ?? error?.code) === MISSING_STORAGE_FILE ||
    error?.code === "STORAGE_FILE_NONEXIST" || error?.errCode === "STORAGE_FILE_NONEXIST";
}

function isDeletedItem(item) {
  const status = item?.status;
  return Number(status) === 0 || Number(status) === MISSING_STORAGE_FILE ||
    status === "STORAGE_FILE_NONEXIST" || item?.errMsg === "STORAGE_FILE_NONEXIST" ||
    item?.code === "STORAGE_FILE_NONEXIST" || item?.errCode === "STORAGE_FILE_NONEXIST";
}

async function pendingDeletes(cloud, fileIDs) {
  const pending = [];
  for (let offset = 0; offset < fileIDs.length; offset += 50) {
    const batch = fileIDs.slice(offset, offset + 50);
    try {
      const { fileList } = await cloud.deleteFile({ fileList: batch });
      const deleted = new Set((fileList || []).filter(isDeletedItem).map(({ fileID }) => fileID));
      pending.push(...batch.filter((fileID) => !deleted.has(fileID)));
    } catch (error) {
      if (batch.length === 1) {
        if (!isMissingStorageFile(error)) pending.push(...batch);
      } else if (isMissingStorageFile(error)) {
        for (const fileID of batch) {
          pending.push(...await pendingDeletes(cloud, [fileID]));
        }
      } else {
        // A whole-batch error doesn't identify which files still exist.
        pending.push(...batch);
      }
    }
  }
  return pending;
}

async function download(cloud, fileID) {
  const { fileContent } = await cloud.downloadFile({ fileID });
  if (!(fileContent instanceof Uint8Array)) fail("OMR_STORAGE_ERROR", "云存储未返回文件内容");
  return fileContent;
}

function collectionMissing(error) {
  return [error?.errCode, error?.code].some((code) => Number(code) === -502005 || code === "DATABASE_COLLECTION_NOT_EXIST") ||
    /DATABASE_COLLECTION_NOT_EXIST|collection.{0,100}(?:not exist|not found)/i.test(error?.errMsg || error?.message || "");
}

async function getDocument(collection, id) {
  try {
    const { data } = await collection.doc(id).get();
    return Array.isArray(data) ? data[0] : data;
  } catch (error) {
    if (!collectionMissing(error) && (error?.code === "DATABASE_DOCUMENT_NOT_EXIST" ||
        /document.{0,120}(?:does not exist|not found)/i.test(error?.errMsg || error?.message || ""))) return null;
    throw error;
  }
}

function serialQueue() {
  let tail = Promise.resolve();
  return (run) => {
    const current = tail.then(run);
    tail = current.catch(() => undefined);
    return current;
  };
}

const localQueues = new WeakMap();

function createDatabaseBackend(db) {
  if (!localQueues.has(db)) localQueues.set(db, serialQueue());
  const command = db.command;
  const collection = () => db.collection(COLLECTION);

  async function withCollection(run) {
    try {
      return await run();
    } catch (error) {
      if (!collectionMissing(error) || typeof db.createCollection !== "function") throw error;
      try { await db.createCollection(COLLECTION); } catch { /* A concurrent invocation may have created it. */ }
      return run();
    }
  }

  const generation = (job) => ({ _id: job._id, _openid: job._openid, createdAt: job.createdAt });
  return {
    init(openid, run) {
      const initialize = (jobs) => run(
        (id) => getDocument(jobs, id),
        (id, data) => jobs.doc(id).set({ data }),
      );
      return withCollection(() => typeof db.runTransaction === "function"
        ? db.runTransaction(async (transaction) => {
          const jobs = transaction.collection(COLLECTION);
          // Write a shared owner document so concurrent quota checks must serialize across instances.
          await jobs.doc(`quota:${openid}`).set({ data: { touchedAt: new Date() } });
          return initialize(jobs);
        })
        : localQueues.get(db)(() => initialize(collection())));
    },
    get: (id) => withCollection(() => getDocument(collection(), id)),
    async counts(openid, date) {
      const jobs = collection();
      const [active, daily] = await Promise.all([
        jobs.where({ _openid: openid, status: "running", expiresAt: command.gt(date) }).count(),
        jobs.where({ _openid: openid, createdAt: command.gt(new Date(+date - JOB_TTL_MS)) }).count(),
      ]);
      return [active.total, daily.total];
    },
    async update(job, data, { activeAt, sweepStartedAt, fileIDs = [] } = {}) {
      const filter = generation(job);
      if (activeAt) Object.assign(filter, { status: "running", expiresAt: command.gt(activeAt) });
      if (sweepStartedAt !== undefined) filter.sweepStartedAt = sweepStartedAt;
      // The SDK flattens plain objects into nested fields. Replace an entire rescanned page.
      if (typeof command.set === "function") {
        data = Object.fromEntries(Object.entries(data).map(([key, value]) =>
          [key, key.startsWith("completedPages.") ? command.set(value) : value]));
      }
      if (fileIDs.length) data = { ...data, fileIDs: command.addToSet({ $each: [...new Set(fileIDs)] }) };
      const { stats } = await withCollection(() => collection().where(filter).update({ data }));
      return stats.updated > 0;
    },
    async expired(date, limit, openid) {
      const filter = { expiresAt: command.lte(date) };
      if (openid) filter._openid = openid;
      const { data } = await withCollection(() => collection().where(filter).orderBy("expiresAt", "asc").limit(limit).get());
      return data;
    },
    async remove(job, sweepStartedAt) {
      await withCollection(() => collection().where({ ...generation(job), sweepStartedAt }).remove());
    },
  };
}

// Only injected/test clouds can select this backend.
function createMemoryBackend() {
  const jobs = new Map();
  const enqueue = serialQueue();
  const get = async (id) => jobs.get(id);
  return {
    init: (_openid, run) => enqueue(() => run(get, (id, data) => jobs.set(id, { ...data, _id: id }))),
    get,
    async counts(openid, date) {
      const owned = [...jobs.values()].filter((job) => job._openid === openid);
      return [
        owned.filter((job) => job.status === "running" && +job.expiresAt > +date).length,
        owned.filter((job) => +job.createdAt > +date - JOB_TTL_MS).length,
      ];
    },
    async update(job, data, { activeAt, sweepStartedAt, fileIDs = [] } = {}) {
      const current = jobs.get(job._id);
      const sameSweep = sweepStartedAt === undefined ||
        (current?.sweepStartedAt == null && sweepStartedAt == null) ||
        (current?.sweepStartedAt != null && sweepStartedAt != null && +current.sweepStartedAt === +sweepStartedAt);
      if (!current || +current.createdAt !== +job.createdAt ||
          (activeAt && (current.status !== "running" || +current.expiresAt <= +activeAt)) ||
          !sameSweep) return false;
      const next = { ...current, completedPages: { ...current.completedPages } };
      for (const [key, value] of Object.entries(data)) {
        if (key.startsWith("completedPages.")) next.completedPages[key.split(".")[1]] = value;
        else next[key] = value;
      }
      next.fileIDs = [...new Set([...current.fileIDs, ...fileIDs])];
      jobs.set(job._id, next);
      return true;
    },
    async expired(date, limit, openid) {
      return [...jobs.values()].filter((job) => +job.expiresAt <= +date && (!openid || job._openid === openid))
        .sort((a, b) => +a.expiresAt - +b.expiresAt).slice(0, limit);
    },
    async remove(job, sweepStartedAt) {
      if (+jobs.get(job._id)?.sweepStartedAt === +sweepStartedAt) jobs.delete(job._id);
    },
  };
}

function sortedPages(job) {
  return Object.values(job.completedPages || {}).sort((a, b) => a.pageIndex - b.pageIndex);
}

function jobFiles(job, candidates = [
  job.inputFileID, job.manifestFileID, job.resultFileID, ...(job.fileIDs || []),
  ...sortedPages(job).map(({ pageFileID }) => pageFileID), ...(job.pendingDeletes || []),
]) {
  const prefix = `omr-tmp/${job._openid}/${job.jobId}/`;
  // Filter persisted IDs as well, including records from previous versions.
  return [...new Set(candidates.filter((fileID) => {
    if (typeof fileID !== "string") return false;
    try {
      if (fileID === job.resultFileID || fileID.includes("/omr-results/")) validateResultFileID(fileID, job._openid, job.jobId);
      else tempFilePath(fileID, prefix);
      return true;
    } catch {
      return false;
    }
  }))];
}

function assertOwner(job, openid) {
  if (!job) fail("OMR_JOB_NOT_FOUND", "未找到识谱任务");
  if (job._openid !== openid) fail("OMR_FORBIDDEN_JOB", "无法访问其他用户的识谱任务");
}

function assertNotCancelled(job) {
  if (job.status === "cancelled") fail("OMR_JOB_CANCELLED", "识谱任务已取消");
}

function createJobStore({ cloud, db = cloud.database?.(), now = Date.now, allowMemory = false }) {
  if (!db && !allowMemory) fail("OMR_DB_UNAVAILABLE", "识谱任务数据库不可用");
  const backend = db ? createDatabaseBackend(db) : createMemoryBackend();
  const time = () => new Date(now());

  async function owned(jobId, openid) {
    const job = await backend.get(jobId);
    assertOwner(job, openid);
    return job;
  }

  async function initJob(openid, jobId) {
    return backend.init(openid, async (get, set) => {
      const current = await get(jobId);
      const date = time();
      if (current) {
        assertOwner(current, openid);
        assertNotCancelled(current);
        if (current.status === "completed") fail("OMR_JOB_CONFLICT", "识谱任务已完成");
        if (current.sweepStartedAt) fail("OMR_JOB_EXPIRED", "识谱任务已过期，正在清理");
      }
      const [activeCount, dailyCount] = await backend.counts(openid, date);
      const uploadPath = `omr-tmp/${openid}/${jobId}/input.pdf`;
      if (current?.status === "running" && +current.expiresAt > +date) {
        return { jobId, openid, uploadPath, activeCount, expiresAt: new Date(current.expiresAt).toISOString(), reused: true };
      }
      if (activeCount >= MAX_ACTIVE_JOBS || dailyCount >= MAX_DAILY_JOBS) {
        fail("OMR_QUOTA_EXCEEDED", "已达到同时运行或每日识谱任务上限");
      }
      const expiresAt = new Date(+date + JOB_TTL_MS);
      // Set MongoDB TTL 24h after expiresAt so sweepExpired deletes Storage blobs first.
      const expireAt = new Date(+expiresAt + JOB_TTL_MS);
      await set(jobId, {
        _openid: openid, jobId, mode: null, pageCount: null, inputFileID: null, manifestFileID: null,
        resultFileID: null, completedPages: {}, status: "running", fileIDs: current ? jobFiles(current) : [],
        createdAt: date, updatedAt: date, expiresAt, expireAt, sweepStartedAt: null,
      });
      return { jobId, openid, uploadPath, activeCount: activeCount + 1, expiresAt: expiresAt.toISOString() };
    });
  }

  async function assertOwnedActive(jobId, openid, generation) {
    const job = await owned(jobId, openid);
    assertNotCancelled(job);
    if (job.status !== "running") fail("OMR_JOB_CONFLICT", "识谱任务已结束");
    if (+job.expiresAt <= +time() || (generation && +job.createdAt !== +generation.createdAt)) {
      fail("OMR_JOB_EXPIRED", "识谱任务已过期");
    }
    return job;
  }

  async function updateActive(job, data, fileIDs = []) {
    const current = await assertOwnedActive(job.jobId, job._openid, job);
    const date = time();
    if (!await backend.update(current, { ...data, updatedAt: date }, { activeAt: date, fileIDs })) {
      // CloudBase reports zero modified records for a repeated write with identical data.
      await assertOwnedActive(job.jobId, job._openid, job);
    }
  }

  async function cancelJob(openid, jobId, extraFileIDs = [], env) {
    const job = await owned(jobId, openid);
    if (!Array.isArray(extraFileIDs) || extraFileIDs.length > 50) {
      fail("OMR_BAD_REQUEST", "extraFileIDs 必须为最多 50 个文件 ID 的数组");
    }
    for (const id of extraFileIDs) tempFilePath(id, `omr-tmp/${openid}/${jobId}/`, env);
    const date = time();
    const updated = await backend.update(job, { status: "cancelled", cancelledAt: date, updatedAt: date }, { fileIDs: extraFileIDs });
    const current = await backend.get(jobId);
    if (!updated) assertOwner(current, openid);
    if (current && (+current.createdAt !== +job.createdAt || current.status !== "cancelled")) {
      fail("OMR_JOB_CONFLICT", "识谱任务状态已改变");
    }
    const files = [...new Set([...jobFiles(current || job), ...extraFileIDs])];
    const cleanupPendingFileIDs = await pendingDeletes(cloud, files);
    if (cleanupPendingFileIDs.length || current?.pendingDeletes?.length) {
      await backend.update(job, { pendingDeletes: cleanupPendingFileIDs });
    }
    return { jobId, status: "cancelled", deletedFileCount: files.length - cleanupPendingFileIDs.length, cleanupPendingFileIDs };
  }

  async function getJob(openid, jobId) {
    const job = await owned(jobId, openid);
    const { status, mode, pageCount, inputFileID, manifestFileID, resultFileID, fileIDs, createdAt, updatedAt, expiresAt } = job;
    const completedPages = sortedPages(job);
    return {
      jobId, openid, status, mode, pageCount, inputFileID, manifestFileID, resultFileID, completedPages,
      completedPageIndices: completedPages.map(({ pageIndex }) => pageIndex), fileIDs,
      createdAt, updatedAt, expiresAt, expired: +expiresAt <= +time(),
    };
  }

  async function getResult(openid, jobId, fileID, { env, chunkIndex = 0, chunkSize = INLINE_LIMIT } = {}) {
    const job = await owned(jobId, openid);
    assertNotCancelled(job);
    const resultFileID = fileID === undefined ? job.resultFileID : fileID;
    if (!resultFileID) fail("OMR_RESULT_NOT_FOUND", "未找到识谱结果文件");
    validateResultFileID(resultFileID, openid, jobId, env);
    if (job.resultFileID && job.resultFileID !== resultFileID) fail("OMR_UNSAFE_FILE_ID", "结果文件与任务记录不匹配");
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 ||
        !Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > INLINE_LIMIT) {
      fail("OMR_BAD_REQUEST", "结果分片参数无效");
    }
    let bytes;
    try {
      bytes = await download(cloud, resultFileID);
    } catch (error) {
      if (isMissingStorageFile(error)) fail("OMR_RESULT_NOT_FOUND", "未找到识谱结果文件");
      throw error;
    }
    assertNotCancelled(await owned(jobId, openid));
    const base64 = deflateSync(bytes).toString("base64");
    const totalLength = base64.length;
    const totalChunks = Math.ceil(totalLength / chunkSize);
    if (chunkIndex >= totalChunks) fail("OMR_BAD_REQUEST", "结果分片索引超出范围");
    return {
      jobId, resultFileID, resultZlibBase64: base64.slice(chunkIndex * chunkSize, (chunkIndex + 1) * chunkSize),
      chunkIndex, totalChunks, totalLength, chunked: totalChunks > 1,
    };
  }

  async function sweepExpired({ limit = 50, dryRun = false, openid } = {}) {
    if (!Number.isInteger(limit) || limit < 1) fail("OMR_BAD_REQUEST", "清理任务数量无效");
    const date = time();
    const expired = await backend.expired(date, Math.min(limit, 100), openid);
    let sweptJobs = 0;
    let deletedFiles = 0;
    let failedJobs = 0;
    const pending = [];
    for (const job of expired) {
      if (dryRun) {
        sweptJobs++;
        continue;
      }
      const startedAt = job.sweepStartedAt ?? null;
      if (startedAt && +date - +startedAt < SWEEP_LEASE_MS) continue;
      if (!await backend.update(job, { sweepStartedAt: date }, { sweepStartedAt: startedAt })) continue;
      const files = jobFiles(job, job.pendingDeletes?.length ? job.pendingDeletes : undefined);
      const retry = await pendingDeletes(cloud, files);
      deletedFiles += files.length - retry.length;
      if (retry.length) {
        await backend.update(job, { pendingDeletes: retry, updatedAt: time(), sweepStartedAt: null }, { sweepStartedAt: date });
        pending.push(...retry);
        failedJobs++;
      } else {
        await backend.remove(job, date);
        sweptJobs++;
      }
    }
    return { sweptJobs, deletedFiles, failedJobs, pendingDeletes: [...new Set(pending)] };
  }

  async function recordPendingDeletes(job, fileIDs = []) {
    if (!fileIDs.length) return;
    const current = await backend.get(job.jobId);
    if (!current || +current.createdAt !== +job.createdAt) return;
    const merged = [...new Set([...(current.pendingDeletes || []), ...fileIDs])];
    await backend.update(current, { pendingDeletes: merged }, { fileIDs });
  }

  return { initJob, assertOwnedActive, updateActive, recordPendingDeletes, cancelJob, getJob, getResult, sweepExpired };
}

module.exports = {
  createJobStore, fail, download, tempFilePath, validateResultFileID, pendingDeletes, isMissingStorageFile, INLINE_LIMIT,
};
