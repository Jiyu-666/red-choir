const { unzlibSync } = require('../../../vendor/inflate.js');
const { songFromMusicXml } = require('../../../utils/songmodel.js');
const { CLOUD_ENV_ID, isCloudOmrAvailable } = require('../../../utils/cloud-config.js');

const FUNCTION_NAME = 'omr-pdf';
const CLOUD_CONFIG = { env: CLOUD_ENV_ID };
const initialized = new WeakMap();

function hostCloud() {
  return typeof wx === 'undefined' ? undefined : wx.cloud;
}

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function ensureActive(signal) {
  if (signal?.aborted) throw failure('OMR_CANCELLED', '已取消云端识谱');
}

function decodeBase64(text) {
  if (typeof wx !== 'undefined' && typeof wx.base64ToArrayBuffer === 'function') {
    return new Uint8Array(wx.base64ToArrayBuffer(text));
  }
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(text, 'base64'));
  throw failure('OMR_RESULT_INVALID', '当前环境无法解码云识谱结果');
}

function decodeResult(encoded) {
  return JSON.parse(new TextDecoder().decode(unzlibSync(decodeBase64(encoded))));
}

async function callOmr(action, { cloudApi, ...fields } = {}, onPayload) {
  const cloud = cloudApi || hostCloud();
  if (typeof cloud?.callFunction !== 'function') throw failure('OMR_CLOUD_UNAVAILABLE', '当前环境不支持云端识谱');
  const response = await cloud.callFunction({
    name: FUNCTION_NAME, config: CLOUD_CONFIG, data: { ...fields, action },
  });
  const payload = response?.result;
  if (onPayload) onPayload(payload);
  if (!payload?.ok) {
    const error = failure(payload?.code || 'OMR_CLOUD_FAILED', payload?.message || '云端识谱调用失败');
    error.payload = payload;
    throw error;
  }
  return payload;
}

async function fetchOmrResult({ jobId, resultFileID, cloudApi, chunkSize }) {
  const request = { jobId, resultFileID, cloudApi, ...(chunkSize === undefined ? {} : { chunkSize }) };
  const first = await callOmr('getResult', request);
  const { totalChunks = 1, totalLength } = first;
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || !first.resultZlibBase64) {
    throw failure('OMR_RESULT_INVALID', '云端未返回可读取的识谱结果');
  }
  if (first.resultFileID) request.resultFileID = first.resultFileID;
  const chunks = [first.resultZlibBase64];
  for (let chunkIndex = 1; chunkIndex < totalChunks; chunkIndex++) {
    const chunk = await callOmr('getResult', { ...request, chunkIndex });
    if (!chunk.resultZlibBase64 || chunk.chunkIndex !== chunkIndex ||
        chunk.totalChunks !== totalChunks || chunk.totalLength !== totalLength) {
      throw failure('OMR_RESULT_INVALID', '云端识谱结果分片不完整');
    }
    chunks.push(chunk.resultZlibBase64);
  }
  const encoded = chunks.join('');
  if (totalLength !== undefined && encoded.length !== totalLength) {
    throw failure('OMR_RESULT_INVALID', '云端识谱结果长度无效');
  }
  return decodeResult(encoded);
}

function cancelOmrJob({ jobId, extraFileIDs, cloudApi }) {
  return callOmr('cancelJob', { jobId, cloudApi, ...(extraFileIDs === undefined ? {} : { extraFileIDs }) });
}

function getOmrJob({ jobId, cloudApi }) {
  return callOmr('getJob', { jobId, cloudApi });
}

function probeMsgSecCheck({ content, scene = 2, cloudApi }) {
  return callOmr('probeMsgSecCheck', { content, scene, cloudApi });
}

async function unpackCloudResult(payload, cloudApi) {
  if (payload?.resultZlibBase64) return decodeResult(payload.resultZlibBase64);
  if (payload?.resultFileID) {
    const cloud = cloudApi || hostCloud();
    if (typeof cloud?.downloadFile === 'function' && !payload.preferGetResult) {
      try {
        const downloaded = await cloud.downloadFile({ fileID: payload.resultFileID, config: CLOUD_CONFIG });
        if (downloaded?.fileContent instanceof Uint8Array || downloaded?.fileContent instanceof ArrayBuffer) {
          return JSON.parse(new TextDecoder().decode(downloaded.fileContent));
        }
        if (downloaded?.tempFilePath && typeof wx !== 'undefined') {
          const fs = wx.getFileSystemManager();
          try {
            return JSON.parse(fs.readFileSync(downloaded.tempFilePath, 'utf8'));
          } finally {
            try { fs.unlinkSync(downloaded.tempFilePath); } catch (_) { /* 微信临时文件可能已被回收。 */ }
          }
        }
      } catch (_) { /* 存储权限或文件读取失败时，改由云函数验证并读取结果。 */ }
    }
    return fetchOmrResult({ jobId: payload.jobId, resultFileID: payload.resultFileID, cloudApi: cloud });
  }
  throw failure('OMR_RESULT_INVALID', '云端未返回可读取的识谱结果');
}

/** 比较云传输后的 carry，规整谱号见证、对象字段顺序与尾部空松叶行。 */
function carryKey(carry) {
  const wedges = (carry?.openWedges || []).map((wedge) => wedge || null);
  while (wedges.length && wedges[wedges.length - 1] === null) wedges.pop();
  const normalized = { ...carry, wantHeader: !!carry?.wantHeader, openWedges: wedges };
  const clefs = carry?.carryKey?.clefs;
  if (clefs) {
    const signature = Object.keys(clefs).sort().map((key) => {
      const entry = clefs[key];
      const seen = entry.seen || 0;
      // 与云端 clefTallyKey 一致，仍把原始见证随 carryHint 传给识谱。
      return [key, Array.from(entry.g8 || [], (count) => {
        const c = count || 0;
        if (c >= 2 && c * 2 > seen) return 'P';
        if (c === 0) return '0';
        return `${seen}:${c}`;
      })];
    });
    normalized.carryKey = { ...carry.carryKey, clefs: signature };
  }
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return JSON.stringify(canonical(normalized));
}

function modelFromResult(result, title) {
  if (typeof result?.xml !== 'string') throw failure('OMR_RESULT_INVALID', '云端识谱结果缺少 MusicXML');
  const review = result.reviewMeta || {};
  const model = songFromMusicXml(result.xml, { source: 'omr', fallbackTitle: title, allowTempoReview: true });
  const mapping = result.draftMapping || null;
  if (mapping && (mapping.revision !== model.revision || !Array.isArray(mapping.bindings))) {
    throw failure('OMR_RESULT_INVALID', '云端声部映射与谱面修订不一致');
  }
  const reviewItems = Array.isArray(review.items) ? review.items : (result.ambiguities || []);
  const lowConfidenceCount = Math.max(review.lowConfidenceCount || 0, reviewItems.filter((item) => !item.resolved).length);
  return {
    ...model,
    mapping,
    hasAmbiguity: lowConfidenceCount > 0,
    meta: {
      ...model.meta,
      reviewStatus: 'draft',
      omrEngine: review.engine,
      pianoPartIds: review.pianoPartIds || mapping?.pianoPartIds || [],
      lowConfidenceCount,
      reviewItems,
    },
  };
}

function extractOmrSidecar(result, model, sourcePdfPath = '') {
  const review = result.reviewMeta || {};
  const reviewItems = model.meta?.reviewItems ?? review.items ?? result.ambiguities ?? [];
  const count = model.meta?.lowConfidenceCount ?? Math.max(review.lowConfidenceCount || 0,
    reviewItems.filter((item) => !item.resolved).length);
  return {
    songId: model.id, revision: model.revision, engine: review.engine,
    confirmed: count === 0, hasAmbiguity: count > 0, mappingConfirmed: false,
    pageCount: result.pageCount || 0, pageMetas: result.pageMetas || [],
    noteBoxes: result.noteBoxes || {}, markBoxes: result.markBoxes || {},
    ambiguities: reviewItems, pianoPartIds: model.meta?.pianoPartIds ?? review.pianoPartIds ?? [], sourcePdfPath,
  };
}

async function runCloudPdfOmr({ filePath, title, onProgress, signal, cloudApi }) {
  ensureActive(signal);
  if (!cloudApi && !isCloudOmrAvailable()) throw failure('OMR_CLOUD_UNAVAILABLE', '当前环境不支持云端识谱');
  const cloud = cloudApi || hostCloud();
  if (!initialized.has(cloud) && typeof cloud.init === 'function') {
    const init = Promise.resolve(cloud.init({ env: CLOUD_ENV_ID, traceUser: true })).catch((err) => {
      initialized.delete(cloud);
      throw err;
    });
    initialized.set(cloud, init);
  }
  await initialized.get(cloud);
  ensureActive(signal);

  const jobId = 'pdf-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const temporary = new Set();
  const cleanupFileIDs = new Set();
  let resultFileID;
  let delivered = false;
  let model;
  let fileID;

  function call(action, fields = {}) {
    return callOmr(action, { cloudApi: cloud, jobId, ...fields }, (payload) => {
      if (payload?.resultFileID) resultFileID = payload.resultFileID;
      if (payload?.manifestFileID) temporary.add(payload.manifestFileID);
      for (const id of payload?.cleanupPendingFileIDs || []) cleanupFileIDs.add(id);
    });
  }

  function progress(stage, done, total) {
    ensureActive(signal);
    if (onProgress) onProgress({ stage, done, total });
  }

  async function scanPage(pageIndex, carryHint) {
    ensureActive(signal);
    const page = await call('scanPage', { fileID, pageIndex, carryHint });
    if (page.pageFileID) temporary.add(page.pageFileID);
    ensureActive(signal);
    if (page.pageIndex !== pageIndex || !page.pageFileID || !page.carryOut) {
      throw failure('OMR_RESULT_INVALID', '云端扫描页结果不完整');
    }
    return page;
  }

  async function scanWave(indices, scan) {
    let next = 0;
    let workerError;
    async function scanWorker() {
      try {
        while (!workerError && next < indices.length) await scan(indices[next++]);
      } catch (err) {
        workerError ||= { error: err };
      }
    }
    // 等待已发出的调用返回，确保取消和失败时也能清理其产物。
    await Promise.all(Array.from({ length: Math.min(4, indices.length) }, scanWorker));
    if (workerError) throw workerError.error;
  }

  try {
    progress('upload');
    const init = await call('initJob');
    ensureActive(signal);
    if (init.jobId !== jobId || !/^[A-Za-z0-9_-]+$/.test(init.openid || '')
        || init.uploadPath !== 'omr-tmp/' + init.openid + '/' + jobId + '/input.pdf') {
      throw failure('OMR_RESULT_INVALID', '云端未分配有效的上传路径');
    }
    const uploaded = await cloud.uploadFile({ cloudPath: init.uploadPath, filePath, config: CLOUD_CONFIG });
    fileID = uploaded?.fileID;
    if (!fileID) throw failure('OMR_CLOUD_FAILED', '云端未返回上传文件 ID');
    temporary.add(fileID);

    progress('inspect');
    let result = await call('inspect', { fileID, title, runVectorImmediately: true });
    ensureActive(signal);
    if (!result.resultZlibBase64 && !result.resultFileID) {
      if (result.mode === 'vector' || result.mode === 'outlined') {
        progress('vector', 0, result.pageCount);
        result = await call('recognizeVector', { fileID, title, mode: result.mode });
      } else if (result.mode === 'scanned') {
        const total = result.pageCount;
        if (!Number.isInteger(total) || total < 1 || total > 30) {
          throw failure('OMR_RESULT_INVALID', '云端返回的扫描页数无效');
        }
        progress('scan', 0, total);
        const pages = [await scanPage(0)];
        const seed = pages[0].carryOut;
        const seedKey = carryKey(seed);
        // 第一页的松叶只沿用到紧接的第二页。
        const steadySeed = { ...seed, openWedges: [] };
        const steadyKey = carryKey(steadySeed);
        const usedCarryKeys = [];
        let done = 1;
        progress('scan', done, total);
        await scanWave(Array.from({ length: total - 1 }, (_, i) => i + 1), async (index) => {
          pages[index] = await scanPage(index, index === 1 ? seed : steadySeed);
          usedCarryKeys[index] = index === 1 ? seedKey : steadyKey;
          progress('scan', ++done, total);
        });

        async function rescanPage(index, carryHint, expectedKey) {
          progress('rescan', index + 1, total);
          const previousFileID = pages[index].pageFileID;
          const replacement = await scanPage(index, carryHint);
          if (previousFileID !== replacement.pageFileID) cleanupFileIDs.add(previousFileID);
          pages[index] = replacement;
          usedCarryKeys[index] = expectedKey;
        }

        let carry = seed;
        let parallelRescanWaves = 0;
        for (let index = 1; index < total; index++) {
          const expectedKey = carryKey(carry);
          if (expectedKey !== usedCarryKeys[index]) {
            await rescanPage(index, carry, expectedKey);
            const nextCarry = pages[index].carryOut;
            if (carryKey(nextCarry) === expectedKey && parallelRescanWaves < 2) {
              const remaining = [];
              for (let j = index + 1; j < total; j++) {
                if (usedCarryKeys[j] !== expectedKey) remaining.push(j);
              }
              if (remaining.length >= 4) {
                parallelRescanWaves++;
                // 后续循环仍会逐页核对并行结果的沿用值。
                await scanWave(remaining, (j) => rescanPage(j, nextCarry, expectedKey));
              }
            }
          }
          carry = pages[index].carryOut;
        }
        progress('merge', total, total);
        result = await call('merge', { pageFileIDs: pages.map((p) => p.pageFileID), inputFileID: fileID, title });
      } else {
        throw failure('OMR_RESULT_INVALID', '云端未返回支持的 PDF 识别模式');
      }
    }

    progress('unpack', result.pageCount, result.pageCount);
    const payload = await unpackCloudResult({ ...result, jobId }, cloud);
    ensureActive(signal);
    const score = modelFromResult(payload, title);
    const pageCount = payload.pageCount ?? result.pageCount;
    model = {
      ...score, model: score, pageCount, mode: payload.mode ?? result.mode,
      stats: payload.stats, parts: payload.parts, reviewMeta: payload.reviewMeta,
      omrSidecar: extractOmrSidecar({ ...payload, pageCount }, score),
    };
    delivered = true;
  } finally {
    if (!delivered) for (const id of temporary) cleanupFileIDs.add(id);
    if (cleanupFileIDs.size || resultFileID) {
      // 替换页超过 50 个时按云函数的单批限制重试清理。
      const ids = [...cleanupFileIDs];
      for (let i = 0; i < ids.length || i === 0; i += 50) {
        try {
          await call('cleanup', {
            fileIDs: ids.slice(i, i + 50),
            ...(i === 0 && resultFileID ? { resultFileID } : {}),
          });
        } catch (_) { /* 清理失败不覆盖识谱结果、取消或原错误。 */ }
      }
    }
  }
  ensureActive(signal);
  return model;
}

module.exports = {
  CLOUD_ENV_ID, isCloudOmrAvailable, unpackCloudResult, runCloudPdfOmr, extractOmrSidecar,
  callOmr, fetchOmrResult, cancelOmrJob, getOmrJob, probeMsgSecCheck,
};
