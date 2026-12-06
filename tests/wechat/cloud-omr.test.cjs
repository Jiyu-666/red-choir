'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { deflateSync } = require('node:zlib');
const { getDemoSongById } = require('../../miniprogram/data/songs.js');
const { getSong } = require('../../miniprogram/utils/songstore.js');
const {
  CLOUD_ENV_ID, isCloudOmrAvailable, runCloudPdfOmr, unpackCloudResult,
} = require('../../miniprogram/subpackages/omr/utils/cloud-omr.js');
const { createWxHost } = require('./e2e/helpers/wx-runtime.cjs');

const demo = getDemoSongById('demo-satb-warmup');
const FILE_ROOT = 'cloud://' + CLOUD_ENV_ID + '.bucket/';
const source = {
  xml: demo.xml,
  draftMapping: {
    ...demo.mapping,
    bindings: demo.mapping.bindings.map((binding) => ({ ...binding, confirmed: false })),
    pianoPartIds: ['Pno'],
  },
  reviewMeta: {
    status: 'draft', engine: 'staffomr', lowConfidenceCount: 1,
    pianoPartIds: ['Pno'], items: [{ id: 'time', kind: 'tempo-review', resolved: false }],
  },
};
const encoded = deflateSync(JSON.stringify(source)).toString('base64');

function fakeCloud(handle) {
  const calls = [];
  let inputFileID;
  const cloud = {
    init(options) {
      calls.push({ action: 'init', options });
    },
    async uploadFile({ config, cloudPath, filePath }) {
      assert.equal(config.env, CLOUD_ENV_ID);
      calls.push({ action: 'upload', cloudPath, filePath });
      inputFileID = FILE_ROOT + cloudPath;
      return { fileID: inputFileID };
    },
    async downloadFile({ fileID, config }) {
      assert.equal(config.env, CLOUD_ENV_ID);
      calls.push({ action: 'download', fileID });
      return { fileContent: Buffer.from(JSON.stringify(source)) };
    },
    async callFunction({ name, config, data }) {
      assert.equal(name, 'omr-pdf');
      assert.equal(config.env, CLOUD_ENV_ID);
      calls.push(data);
      if (data.action === 'initJob') {
        assert.match(data.jobId, /^[a-zA-Z0-9_-]+$/);
        return { result: { ok: true, jobId: data.jobId, openid: 'singer', uploadPath: 'omr-tmp/singer/' + data.jobId + '/input.pdf' } };
      }
      if (data.action === 'cleanup') return { result: { ok: true } };
      if (data.action !== 'merge') assert.equal(data.fileID, inputFileID);
      const response = await handle(data);
      return { result: { ok: true, ...response } };
    },
  };
  return { cloud, calls, inputID: () => inputFileID };
}

function pageResponse(pageIndex, carryOut, carryChanged = false, replacement = false) {
  return { pageIndex, pageFileID: FILE_ROOT + 'page-' + pageIndex + (replacement ? '-replacement' : ''),
    carryOut, carryChanged };
}

const carry0 = { carryTime: { beats: 4, beatType: 4 }, wantHeader: false, openWedges: [] };
const carry1 = { carryTime: { beats: 3, beatType: 4 }, wantHeader: false, openWedges: [] };

test('detects the WeChat cloud Proxy even when its has trap hides the APIs', () => {
  const host = createWxHost();
  try {
    const { cloud, calls } = fakeCloud();
    host.stub.cloud = new Proxy(cloud, { has: () => false });
    assert.equal('init' in wx.cloud, false);
    assert.equal(isCloudOmrAvailable(), true);
    host.bootApp();
    const page = host.loadPage('pages/import/import.js', { autoLoad: true });
    assert.equal(page.data.cloudAvailable, true);
    assert.deepEqual(calls, []);
  } finally {
    host.cleanup();
  }
});

test('vector inline delivers a revision-bound draft and only initializes lazily once', async () => {
  const { cloud, calls } = fakeCloud((data) => {
    assert.equal(data.action, 'inspect');
    assert.equal(data.runVectorImmediately, true);
    return { pageCount: 2, mode: 'vector', resultZlibBase64: encoded };
  });
  assert.equal(isCloudOmrAvailable(), false);
  assert.deepEqual(calls, []);
  const progress = [];
  const model = await runCloudPdfOmr({ filePath: '/tmp/score.pdf', cloudApi: cloud, onProgress: (p) => progress.push(p) });
  assert.deepEqual(calls.map((c) => c.action), ['init', 'initJob', 'upload', 'inspect']);
  assert.deepEqual(calls[0].options, { env: CLOUD_ENV_ID, traceUser: true });
  assert.equal(calls[2].filePath, '/tmp/score.pdf');
  assert.equal(model.xml, demo.xml);
  assert.equal(model.revision, demo.revision);
  assert.equal(model.source, 'omr');
  assert.deepEqual(model.mapping, source.draftMapping);
  assert.equal(model.hasAmbiguity, true);
  assert.equal(model.meta.reviewStatus, 'draft');
  assert.equal(model.meta.omrEngine, 'staffomr');
  assert.deepEqual(model.meta.pianoPartIds, ['Pno']);
  assert.deepEqual(model.meta.reviewItems, source.reviewMeta.items);
  assert.deepEqual(progress.map((p) => p.stage), ['upload', 'inspect', 'unpack']);
  await runCloudPdfOmr({ filePath: '/tmp/second.pdf', cloudApi: cloud });
  assert.equal(calls.filter((c) => c.action === 'init').length, 1);
});

test('deferred outlined PDF downloads its result and cleans the delivered result and pending input', async () => {
  const resultFileID = FILE_ROOT + 'omr-results/singer/job/result.json';
  const { cloud, calls, inputID } = fakeCloud((data) => {
    if (data.action === 'inspect') return { mode: 'outlined', pageCount: 16 };
    assert.equal(data.action, 'recognizeVector');
    assert.equal(data.mode, 'outlined');
    return { resultFileID, cleanupPendingFileIDs: [inputID()] };
  });
  const model = await runCloudPdfOmr({ filePath: '/tmp/score.pdf', cloudApi: cloud });
  assert.equal(model.xml, demo.xml);
  assert.deepEqual(calls.map((c) => c.action), ['init', 'initJob', 'upload', 'inspect', 'recognizeVector', 'download', 'cleanup']);
  assert.deepEqual(calls.at(-1).fileIDs, [inputID()]);
  assert.equal(calls.at(-1).resultFileID, resultFileID);
  assert.deepEqual(await unpackCloudResult({ resultZlibBase64: encoded }), source);
  await assert.rejects(unpackCloudResult({ resultZlibBase64: 'aW52YWxpZA==' }));
  await assert.rejects(unpackCloudResult({}), { code: 'OMR_RESULT_INVALID' });
});

test('scans page 0 first, caps the second wave at four and replays only affected pages', async () => {
  let active = 0;
  let peak = 0;
  let initialPageDone = false;
  const firstPass = new Set();
  const rescanned = [];
  const progress = [];
  const { cloud, calls, inputID } = fakeCloud(async (data) => {
    if (data.action === 'inspect') return { mode: 'scanned', pageCount: 7 };
    if (data.action === 'merge') {
      assert.deepEqual(data.pageFileIDs, Array.from({ length: 7 }, (_, i) =>
        pageResponse(i, carry0, false, i === 3 || i === 4).pageFileID));
      assert.equal(data.inputFileID, inputID());
      return { resultZlibBase64: encoded };
    }
    const { pageIndex, carryHint } = data;
    if (pageIndex === 0) {
      assert.equal(carryHint, undefined);
      await new Promise(setImmediate);
      initialPageDone = true;
      return pageResponse(pageIndex, carry0, true);
    }
    assert.ok(initialPageDone);
    if (firstPass.has(pageIndex)) {
      assert.equal(active, 0);
      assert.deepEqual(carryHint, carry1);
      rescanned.push(pageIndex);
      return pageResponse(pageIndex, pageIndex === 4 ? carry0 : carry1, pageIndex === 4, true);
    }
    firstPass.add(pageIndex);
    assert.deepEqual(carryHint, carry0);
    peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    active -= 1;
    return pageResponse(pageIndex, pageIndex === 2 ? carry1 : carry0, pageIndex === 2);
  });

  await runCloudPdfOmr({ filePath: '/tmp/score.pdf', cloudApi: cloud, onProgress: (p) => progress.push(p) });
  assert.equal(peak, 4);
  assert.deepEqual(rescanned, [3, 4]);
  assert.deepEqual(progress.filter((p) => p.stage === 'scan').map((p) => p.done), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(progress.filter((p) => p.stage === 'rescan').map((p) => p.done), [4, 5]);
  assert.deepEqual(calls.at(-1).fileIDs, [pageResponse(3, carry0).pageFileID, pageResponse(4, carry0).pageFileID]);
});

test('cancellation drains in-flight page results and cleans only the files already uploaded', async () => {
  const signal = { aborted: false };
  const { cloud, calls, inputID } = fakeCloud(async (data) => {
    if (data.action === 'inspect') return { mode: 'scanned', pageCount: 10 };
    assert.equal(data.action, 'scanPage');
    if (data.pageIndex > 0) await new Promise(setImmediate);
    if (data.pageIndex === 1) signal.aborted = true;
    return pageResponse(data.pageIndex, carry0);
  });
  await assert.rejects(runCloudPdfOmr({ filePath: '/tmp/score.pdf', cloudApi: cloud, signal }), { code: 'OMR_CANCELLED' });
  assert.deepEqual(calls.filter((c) => c.action === 'scanPage').map((c) => c.pageIndex), [0, 1, 2, 3, 4]);
  assert.equal(calls.some((c) => c.action === 'merge'), false);
  assert.deepEqual(new Set(calls.at(-1).fileIDs), new Set([inputID(), ...[0, 1, 2, 3, 4].map((i) => pageResponse(i, carry0).pageFileID)]));
});

test('rescans a stable carry in parallel and cleans every replaced page of an eight-page score', async () => {
  const total = 8;
  const firstPass = new Set();
  const rescanned = [];
  const rescanProgress = [];
  let active = 0;
  let peak = 0;
  const { cloud, calls } = fakeCloud(async (data) => {
    if (data.action === 'inspect') return { mode: 'scanned', pageCount: total };
    if (data.action === 'merge') {
      assert.deepEqual(data.pageFileIDs, Array.from({ length: total }, (_, i) =>
        pageResponse(i, carry1, false, i >= 2).pageFileID));
      return { resultZlibBase64: encoded };
    }
    const { pageIndex, carryHint } = data;
    if (!firstPass.has(pageIndex)) {
      firstPass.add(pageIndex);
      return pageResponse(pageIndex, pageIndex === 1 ? carry1 : carry0);
    }
    assert.deepEqual(carryHint, carry1);
    rescanned.push(pageIndex);
    peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    active -= 1;
    return pageResponse(pageIndex, carry1, false, true);
  });

  await runCloudPdfOmr({
    filePath: '/tmp/score.pdf', cloudApi: cloud,
    onProgress: ({ stage, done }) => { if (stage === 'rescan') rescanProgress.push(done); },
  });
  assert.ok(peak >= 2 && peak <= 4, 'parallel rescan concurrency: ' + peak);
  assert.deepEqual(rescanned, [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(rescanProgress, [3, 4, 5, 6, 7, 8]);
  const cleanup = calls.filter(({ action }) => action === 'cleanup').flatMap(({ fileIDs }) => fileIDs);
  assert.deepEqual(cleanup.sort(), rescanned.map((i) => pageResponse(i, carry0).pageFileID).sort());
});

test('clef evidence alone causes rescan even when the server change flag is false', async () => {
  const key = { code: 'accidentalSharp', n: 2 };
  const seed = { ...carry0, carryKey: { ...key, clefs: { '4:gggf': { seen: 1, g8: [0, 0, 1, 0] } } } };
  const tenor = { ...carry0, carryKey: { ...key, clefs: { '4:gggf': { seen: 2, g8: [0, 0, 2, 0] } } } };
  const { cloud, calls } = fakeCloud((data) => {
    if (data.action === 'inspect') return { mode: 'scanned', pageCount: 3 };
    if (data.action === 'merge') return { resultZlibBase64: encoded };
    return pageResponse(data.pageIndex, data.pageIndex === 0 ? seed : tenor);
  });
  await runCloudPdfOmr({ filePath: '/tmp/clefs.pdf', cloudApi: cloud });
  const scans = calls.filter(({ action }) => action === 'scanPage');
  assert.deepEqual(scans.map(({ pageIndex }) => pageIndex), [0, 1, 2, 2]);
  assert.deepEqual(scans.map(({ carryHint }) => carryHint), [undefined, seed, seed, tenor]);
});

test('zero or already-promoted clef evidence does not trigger rescans as seen increases', async () => {
  for (const promoted of [false, true]) {
    const carries = [2, 3, 4, 5, 6].map((seen) => ({
      ...carry0,
      carryKey: { code: 'accidentalSharp', n: 2, clefs: { '4:gggf': { seen, g8: [0, 0, promoted ? seen : 0, 0] } } },
    }));
    const { cloud, calls } = fakeCloud((data) => {
      if (data.action === 'inspect') return { mode: 'scanned', pageCount: carries.length };
      if (data.action === 'merge') return { resultZlibBase64: encoded };
      return pageResponse(data.pageIndex, carries[data.pageIndex]);
    });
    await runCloudPdfOmr({ filePath: '/tmp/clefs.pdf', cloudApi: cloud });
    const scans = calls.filter(({ action }) => action === 'scanPage');
    assert.deepEqual(scans.map(({ pageIndex }) => pageIndex), [0, 1, 2, 3, 4]);
  }
});

test('only page 1 receives the open wedge from page 0', async () => {
  const seed = { ...carry0, openWedges: [null, { type: 'crescendo', sure: true }, null] };
  const { cloud, calls } = fakeCloud((data) => {
    if (data.action === 'inspect') return { mode: 'scanned', pageCount: 5 };
    if (data.action === 'merge') return { resultZlibBase64: encoded };
    return pageResponse(data.pageIndex, data.pageIndex === 0 ? seed : carry0);
  });
  await runCloudPdfOmr({ filePath: '/tmp/wedge.pdf', cloudApi: cloud });
  const scans = calls.filter(({ action }) => action === 'scanPage');
  assert.deepEqual(scans.map(({ pageIndex }) => pageIndex), [0, 1, 2, 3, 4]);
  assert.deepEqual(scans.map(({ carryHint }) => carryHint), [undefined, seed, carry0, carry0, carry0]);
});

test('failed or cancelled merge cleans the manifest and every known input and page', async () => {
  for (const cancel of [false, true]) {
    const signal = { aborted: false };
    let manifestFileID;
    const { cloud, calls, inputID } = fakeCloud((data) => {
      if (data.action === 'inspect') {
        manifestFileID = inputID().replace(/input[.]pdf$/, 'manifest.json');
        return { mode: 'scanned', pageCount: 2, manifestFileID };
      }
      if (data.action === 'merge') {
        if (cancel) {
          signal.aborted = true;
          return { resultZlibBase64: encoded };
        }
        return { ok: false, code: 'OMR_STORAGE_ERROR' };
      }
      return pageResponse(data.pageIndex, carry0);
    });
    await assert.rejects(runCloudPdfOmr({ filePath: '/tmp/score.pdf', cloudApi: cloud, signal }), {
      code: cancel ? 'OMR_CANCELLED' : 'OMR_STORAGE_ERROR',
    });
    assert.equal(calls.at(-1).action, 'cleanup');
    assert.deepEqual(new Set(calls.at(-1).fileIDs), new Set([
      inputID(), manifestFileID, pageResponse(0, carry0).pageFileID, pageResponse(1, carry0).pageFileID,
    ]));
  }
});

test('failed deferred vector recognition cleans its manifest and upload', async () => {
  const { cloud, calls, inputID } = fakeCloud((data) => {
    if (data.action === 'inspect') return { mode: 'vector', pageCount: 2,
      manifestFileID: inputID().replace(/input[.]pdf$/, 'manifest.json') };
    assert.equal(data.action, 'recognizeVector');
    return { ok: false, code: 'OMR_STORAGE_ERROR' };
  });
  await assert.rejects(runCloudPdfOmr({ filePath: '/tmp/score.pdf', cloudApi: cloud }), { code: 'OMR_STORAGE_ERROR' });
  assert.equal(calls.at(-1).action, 'cleanup');
  assert.deepEqual(calls.at(-1).fileIDs, [inputID(), inputID().replace(/input[.]pdf$/, 'manifest.json')]);
});

test('failed unpack cleans the upload, and import falls through to the actual offline PDF index', async () => {
  const host = createWxHost();
  try {
    const { cloud, calls, inputID } = fakeCloud(() => ({ mode: 'vector', resultZlibBase64: 'aW52YWxpZA==' }));
    host.stub.cloud = cloud;
    host.bootApp();
    const page = host.loadPage('pages/import/import.js', { autoLoad: true });
    assert.equal(page.data.cloudAvailable, true);
    assert.deepEqual(calls, []);
    const file = { path: '/tmp/not-a-pdf.pdf', name: 'bad.pdf' };
    host.stub.getFileSystemManager().writeFileSync(file.path, new Uint8Array([1, 2, 3]).buffer);
    await page.readPdf(file);
    assert.equal(page.data.cloudBusy, false);
    assert.equal(page.data.cloudNotice, page.data.i18n.cloudFallback);
    assert.match(page.data.cloudErrorDetail, /invalid zlib data/);
    assert.equal(page.data.errorText, page.data.i18n.pdfNotPdf);
    assert.deepEqual(calls.at(-1).fileIDs, [inputID()]);
    assert.equal(host.lastNav(), null);

    const priorCalls = calls.length;
    page.handleOfflineChange({ detail: { value: true } });
    assert.equal(page.data.cloudErrorDetail, '');
    await page.readPdf(file);
    assert.equal(calls.length, priorCalls);
    assert.equal(page.data.errorText, page.data.i18n.pdfNotPdf);
  } finally {
    host.cleanup();
  }
});

test('import stores a cloud draft and redirects into score preview', async () => {
  const host = createWxHost();
  try {
    const { cloud } = fakeCloud(() => ({ mode: 'vector', resultZlibBase64: encoded }));
    host.stub.cloud = cloud;
    host.bootApp();
    const page = host.loadPage('pages/import/import.js', { autoLoad: true });
    await page.readPdf({ path: '/tmp/score.pdf', name: 'score.pdf' });
    const { url } = host.lastNav();
    assert.match(url, /^\/subpackages\/score\/workbench\/workbench\?mode=view&songId=imp-/);
    assert.equal(host.queryOf(url).get('draft'), '1');
    assert.equal(getSong(host.queryOf(url).get('songId')).meta.reviewStatus, 'draft');
  } finally {
    host.cleanup();
  }
});

test('decodeResult bounds unzlibSync output and rejects decompression bombs and invalid UTF-8', async () => {
  const { decodeResult, MAX_CLOUD_JSON_BYTES } = require('../../miniprogram/subpackages/omr/utils/cloud-omr.js');
  assert.equal(MAX_CLOUD_JSON_BYTES, 16 * 1024 * 1024);

  const bombBytes = Buffer.alloc(64 * 1024, 0x41);
  const bombEncoded = deflateSync(bombBytes).toString('base64');
  assert.throws(() => decodeResult(bombEncoded, 4096), { code: 'OMR_RESULT_INVALID' });

  // 17 MiB real decompression bomb against default 16 MiB cap
  const fullBomb = deflateSync(Buffer.alloc(17 * 1024 * 1024, 0x41)).toString('base64');
  await assert.rejects(unpackCloudResult({ resultZlibBase64: fullBomb }), { code: 'OMR_RESULT_INVALID' });

  const badUtf8 = deflateSync(Buffer.from([0xff, 0xfe, 0xfd])).toString('base64');
  await assert.rejects(unpackCloudResult({ resultZlibBase64: badUtf8 }), { code: 'OMR_RESULT_INVALID' });
});

test('10-page PDF persists checkpoint on interruption, resumes via getJob skipping completed pages, and preserves cross-page carry', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { CLOUD_OMR_CHECKPOINT_KEY, getCloudOmrCheckpoint } = require('../../miniprogram/subpackages/omr/utils/cloud-omr.js');

    let failPage5 = true;
    const scannedOnRun1 = [];
    const scannedOnRun2 = [];
    const serverPages = new Map();
    const deletedFiles = [];
    let activeJobId = '';
    let inputFileID = '';

    const cloud = {
      init() {},
      async uploadFile({ cloudPath }) {
        inputFileID = FILE_ROOT + cloudPath;
        return { fileID: inputFileID };
      },
      async callFunction({ data }) {
        if (data.action === 'initJob') {
          activeJobId = data.jobId;
          return { result: { ok: true, jobId: data.jobId, openid: 'singer', uploadPath: 'omr-tmp/singer/' + data.jobId + '/input.pdf' } };
        }
        if (data.action === 'inspect') {
          return { result: { ok: true, mode: 'scanned', pageCount: 10, manifestFileID: FILE_ROOT + 'omr-tmp/singer/' + activeJobId + '/manifest.json' } };
        }
        if (data.action === 'getJob') {
          return {
            result: {
              ok: true,
              jobId: activeJobId,
              status: 'running',
              mode: 'scanned',
              pageCount: 10,
              inputFileID,
              manifestFileID: FILE_ROOT + 'omr-tmp/singer/' + activeJobId + '/manifest.json',
              completedPages: [...serverPages.values()],
              expired: false,
            },
          };
        }
        if (data.action === 'scanPage') {
          if (failPage5 && data.pageIndex >= 5) {
            return { result: { ok: false, code: 'OMR_CLOUD_FAILED', message: 'network drop' } };
          }
          if (failPage5) scannedOnRun1.push(data.pageIndex);
          else scannedOnRun2.push(data.pageIndex);
          // Page 2 changes carry to carry1 (cross-page tie/meter), triggering rescan on pages 3..9
          const outCarry = data.pageIndex >= 2 ? carry1 : carry0;
          const resp = pageResponse(data.pageIndex, outCarry, data.pageIndex === 2, !failPage5 && data.pageIndex < 5);
          serverPages.set(data.pageIndex, resp);
          return { result: { ok: true, ...resp } };
        }
        if (data.action === 'merge') {
          assert.equal(data.pageFileIDs.length, 10);
          for (let i = 3; i < 10; i++) {
            assert.ok(data.pageFileIDs[i].includes('-replacement') || scannedOnRun2.includes(i), 'page ' + i + ' must reflect carry1');
          }
          return { result: { ok: true, resultZlibBase64: encoded } };
        }
        if (data.action === 'cleanup') {
          deletedFiles.push(...(data.fileIDs || []));
          return { result: { ok: true } };
        }
        return { result: { ok: false, code: 'UNKNOWN' } };
      },
    };

    await assert.rejects(
      runCloudPdfOmr({ filePath: '/tmp/ten-pages.pdf', fileSize: 12345, title: '十页合唱', cloudApi: cloud, retryDelayMs: 0 }),
      { code: 'OMR_CLOUD_FAILED' },
    );

    // Checkpoint must persist in storage, and input/pages 0..4 must NOT be deleted
    const cp = getCloudOmrCheckpoint();
    assert.ok(cp, 'checkpoint must exist in storage');
    assert.equal(host.storage.get(CLOUD_OMR_CHECKPOINT_KEY).jobId, activeJobId);
    assert.equal(cp.pageCount, 10);
    assert.ok(cp.scannedPages['0'] && cp.scannedPages['2'] && cp.scannedPages['4']);
    assert.equal(deletedFiles.includes(inputFileID), false, 'input.pdf must be preserved for resume');

    // Resume after simulated app restart
    failPage5 = false;
    const model = await runCloudPdfOmr({
      filePath: '/tmp/ten-pages.pdf',
      title: '十页合唱',
      resumeCheckpoint: cp,
      cloudApi: cloud,
      retryDelayMs: 0,
    });
    assert.equal(model.xml, demo.xml);
    // Pages 0, 1, 2 were already completed and skipped; pages 5..9 scanned + pages 3..9 rescanned due to page 2 carry1
    assert.equal(scannedOnRun2.includes(0), false);
    assert.equal(scannedOnRun2.includes(1), false);
    assert.equal(scannedOnRun2.includes(2), false);
    assert.ok([3, 4, 5, 6, 7, 8, 9].every((idx) => scannedOnRun2.includes(idx)));
    assert.equal(getCloudOmrCheckpoint(), null, 'checkpoint must be cleared after successful delivery');
  } finally {
    host.cleanup();
  }
});

test('idempotent per-page retry retries transient failures up to 2 times and never retries terminal codes', async () => {
  let page1Attempts = 0;
  const { cloud } = fakeCloud((data) => {
    if (data.action === 'inspect') return { mode: 'scanned', pageCount: 2 };
    if (data.action === 'merge') return { resultZlibBase64: encoded };
    if (data.pageIndex === 1) {
      page1Attempts += 1;
      if (page1Attempts <= 2) return { ok: false, code: 'OMR_CLOUD_FAILED', message: 'transient' };
    }
    return pageResponse(data.pageIndex, carry0);
  });
  const model = await runCloudPdfOmr({ filePath: '/tmp/retry.pdf', cloudApi: cloud, retryDelayMs: 0 });
  assert.equal(page1Attempts, 3);
  assert.equal(model.xml, demo.xml);

  for (const terminalCode of ['OMR_JOB_CANCELLED', 'OMR_ABORTED', 'OMR_QUOTA_EXCEEDED']) {
    let attempts = 0;
    const { cloud: c2 } = fakeCloud((data) => {
      if (data.action === 'inspect') return { mode: 'scanned', pageCount: 2 };
      if (data.pageIndex === 0) {
        attempts += 1;
        return { ok: false, code: terminalCode, message: terminalCode };
      }
      return pageResponse(data.pageIndex, carry0);
    });
    await assert.rejects(runCloudPdfOmr({ filePath: '/tmp/no-retry.pdf', cloudApi: c2, retryDelayMs: 0 }), { code: terminalCode });
    assert.equal(attempts, 1, terminalCode + ' must never be retried');
  }
});

test('resume clears stale checkpoint cleanly when server getJob reports cancelled or expired', async () => {
  const host = createWxHost();
  try {
    host.bootApp();
    const { setCloudOmrCheckpoint, getCloudOmrCheckpoint } = require('../../miniprogram/subpackages/omr/utils/cloud-omr.js');
    for (const status of ['cancelled', 'expired']) {
      const cp = setCloudOmrCheckpoint({
        jobId: 'job-' + status,
        filePath: '/tmp/stale.pdf',
        fileID: FILE_ROOT + 'omr-tmp/singer/job/input.pdf',
        mode: 'scanned',
        pageCount: 10,
        scannedPages: { '0': pageResponse(0, carry0) },
      });
      const cloud = {
        init() {},
        async callFunction({ data }) {
          assert.equal(data.action, 'getJob');
          return {
            result: {
              ok: true,
              jobId: cp.jobId,
              status: status === 'cancelled' ? 'cancelled' : 'running',
              expired: status === 'expired',
              inputFileID: cp.fileID,
            },
          };
        },
      };
      await assert.rejects(
        runCloudPdfOmr({ filePath: '/tmp/stale.pdf', resumeCheckpoint: cp, cloudApi: cloud }),
        { code: status === 'cancelled' ? 'OMR_JOB_CANCELLED' : 'OMR_JOB_EXPIRED' },
      );
      assert.equal(getCloudOmrCheckpoint(), null);
    }
  } finally {
    host.cleanup();
  }
});

test('import page shows resume card on load, resumes checkpoint, and handleCancelCloud calls server cancelJob', async () => {
  const host = createWxHost();
  try {
    const cancelCalls = [];
    const { setCloudOmrCheckpoint, getCloudOmrCheckpoint } = require('../../miniprogram/subpackages/omr/utils/cloud-omr.js');
    const cp = setCloudOmrCheckpoint({
      jobId: 'resume-job-1',
      filePath: '/tmp/resumable.pdf',
      title: '断点测试曲',
      fileID: FILE_ROOT + 'omr-tmp/singer/resume-job-1/input.pdf',
      mode: 'scanned',
      pageCount: 3,
      scannedPages: { '0': pageResponse(0, carry0) },
    });
    const cloud = {
      init() {},
      async uploadFile() { return { fileID: FILE_ROOT + 'unused' }; },
      async downloadFile() { return { fileContent: new Uint8Array(0) }; },
      async callFunction({ data }) {
        if (data.action === 'cancelJob') {
          cancelCalls.push(data.jobId);
          return { result: { ok: true, status: 'cancelled' } };
        }
        if (data.action === 'getJob') {
          return { result: { ok: true, jobId: cp.jobId, status: 'running', mode: 'scanned', pageCount: 3, inputFileID: cp.fileID, completedPages: [cp.scannedPages['0']] } };
        }
        if (data.action === 'scanPage') return { result: { ok: true, ...pageResponse(data.pageIndex, carry0) } };
        if (data.action === 'merge') return { result: { ok: true, resultZlibBase64: encoded } };
        if (data.action === 'cleanup') return { result: { ok: true } };
        return { result: { ok: false, code: 'UNKNOWN' } };
      },
    };
    host.stub.cloud = cloud;
    host.bootApp();
    const page = host.loadPage('pages/import/import.js', { autoLoad: true });
    assert.equal(page.data.resumeCheckpoint.jobId, 'resume-job-1');
    assert.equal(page.data.resumeCheckpoint.doneCount, 1);

    await page.handleResumeCloud();
    assert.equal(page.data.resumeCheckpoint, null);
    assert.match(host.lastNav().url, /^\/subpackages\/score\/workbench\/workbench\?/);

    // Also test handleCancelCloud calls server cancelJob and clears checkpoint
    page.cloudJob = { jobId: 'cancel-job-9', signal: { aborted: false }, file: { path: '/tmp/a.pdf' } };
    setCloudOmrCheckpoint({ jobId: 'cancel-job-9', filePath: '/tmp/a.pdf', fileID: cp.fileID, mode: 'scanned', pageCount: 2, scannedPages: {} });
    page.handleCancelCloud();
    await new Promise(setImmediate);
    assert.ok(cancelCalls.includes('cancel-job-9'));
    assert.equal(getCloudOmrCheckpoint(), null);
  } finally {
    host.cleanup();
  }
});

test('W2-FIX-2: import page hides technical toggles & raw page list by default and provides single-line PDF flow', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const wxml = fs.readFileSync(path.join(__dirname, '../../miniprogram/pages/import/import.wxml'), 'utf8');
  assert.ok(wxml.includes('wx:if="{{showAdvancedImport}}"'));
  const advIdx = wxml.indexOf('wx:if="{{showAdvancedImport}}"');
  assert.ok(advIdx > 0);
  assert.ok(wxml.indexOf('wx:if="{{cloudErrorDetail}}"', advIdx) > advIdx);
  assert.ok(wxml.includes('wx:if="{{showSinglePages || !pdfKey}}"'));
  assert.match(wxml, /handleToggleAdvancedImport/);
  assert.match(wxml, /handleToggleSinglePages/);

  const host = createWxHost();
  try {
    host.bootApp();
    const page = host.loadPage('pages/import/import.js', { autoLoad: true });
    assert.equal(page.data.showAdvancedImport, false);
    assert.equal(page.data.showSinglePages, false);
    assert.equal(page.data.branding.importPage.chooseButton, '上传合唱 PDF 或乐谱文件');
    assert.match(page.data.branding.importPage.hint, /无需工程文件/);

    page.handleToggleAdvancedImport();
    assert.equal(page.data.showAdvancedImport, true);
    page.handleToggleAdvancedImport();
    assert.equal(page.data.showAdvancedImport, false);

    page.handleToggleSinglePages();
    assert.equal(page.data.showSinglePages, true);
    page.handleToggleSinglePages();
    assert.equal(page.data.showSinglePages, false);
  } finally {
    host.cleanup();
  }
});
