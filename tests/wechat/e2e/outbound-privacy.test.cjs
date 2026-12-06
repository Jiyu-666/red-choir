'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createWxHost } = require('./helpers/wx-runtime.cjs');
const { createLibraryHost } = require('../../cloud/score-library.node16.test.cjs');
const { BUILTIN_CURATED_SEED } = require('../../../cloudfunctions/score-library');
const { songFromMusicXml, confirmMapping } = require('../../../miniprogram/utils/songmodel.js');
const { putSong } = require('../../../miniprogram/utils/songstore.js');
const { applyInnerAudioOption } = require('../../../miniprogram/utils/audio-option.js');
const { addBookmark, BOOKMARK_STORAGE_KEY } = require('../../../miniprogram/subpackages/score/utils/bookmarks.js');
const { recordPracticeSession, STORAGE_KEY: HISTORY_STORAGE_KEY } = require('../../../miniprogram/subpackages/practice/utils/practice-history.js');
const { runCloudPdfOmr, cancelOmrJob } = require('../../../miniprogram/subpackages/omr/utils/cloud-omr.js');
const cloudLibrary = require('../../../miniprogram/utils/cloud-library.js');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const PRACTICE_DIR = path.join(MP, 'subpackages', 'practice');
const seed = BUILTIN_CURATED_SEED.find((item) => item.slug === 'ode-to-joy');

const FORBIDDEN_AUDIO_KEY = /(?:^|[^a-z0-9])(?:audio|pcm|frameBuffer|recording|recordings|microphone|mic|samples|wav|mp3|m4a|ogg|aac|flac|opus|webm|silk|voiceBuffer|audioBuffer)(?=$|[^a-z0-9])/i;
const FORBIDDEN_AUDIO_STRING = /data\s*:\s*audio\/|audio\/(?:wav|mp3|pcm|mpeg|ogg|aac|flac|webm)|^RIFF[\s\S]{4}WAVE/i;
const FORBIDDEN_BOOKMARK_KEY = /^(?:dolce_bookmarks_v1|bookmarks?|bookmarkId|sourceMeasureId)$/i;
const FORBIDDEN_HISTORY_KEY = /^(?:dolce_practice_history_v1|practiceHistory|practice_history|scorePercent|coveragePercent|meanCents|pitchConclusion|eligibleSeconds|calibratedHeadphone|centsBias|octaveHint|judgedSeconds)$/i;

function makeConfirmedCc0Model(suffix = '', title = '隐私审计测试谱') {
  const xml = seed.xmlInline + suffix;
  const base = songFromMusicXml(xml, { source: 'musicxml', fallbackTitle: title });
  const bindings = ['S', 'A', 'T', 'B'].map((role) => ({
    role,
    partId: role,
    staff: 1,
    voice: 1,
    name: role,
    confirmed: true,
  }));
  const confirmed = confirmMapping({ ...base, title }, bindings);
  return {
    ...confirmed,
    meta: {
      ...confirmed.meta,
      reviewStatus: 'confirmed',
      lowConfidenceCount: 0,
      hasAmbiguity: false,
      pianoPartIds: ['Pno'],
    },
    hasAmbiguity: false,
    rights: {
      licenseSource: 'original_cc0',
      visibility: 'private_local',
      allowForwardAndBackup: true,
      allowVectorPdfExport: true,
      choirId: null,
      ownerOpenId: null,
      contentStatus: 'active',
      rightsConfirmedByUser: true,
    },
  };
}

function makeInt16SineBuffer(freqHz, durationSec, sampleRate = 16000) {
  const count = Math.round(durationSec * sampleRate);
  const buf = new ArrayBuffer(count * 2);
  const view = new Int16Array(buf);
  for (let i = 0; i < count; i++) {
    view[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 16000);
  }
  return buf;
}

function cloneForAudit(value, depth = 0, seen = new WeakSet()) {
  if (depth > 16 || value == null) return value;
  if (typeof value === 'function') return '[Function]';
  if (typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) {
    return {
      __binaryType: value.constructor ? value.constructor.name : 'TypedArray',
      byteLength: value.byteLength,
    };
  }
  if (value instanceof ArrayBuffer) {
    return { __binaryType: 'ArrayBuffer', byteLength: value.byteLength };
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => cloneForAudit(item, depth + 1, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = cloneForAudit(v, depth + 1, seen);
  }
  return out;
}

function attachOutboundSpy(host, handlers = {}) {
  const captured = [];

  function record(api, payload) {
    const stack = new Error().stack || '';
    let fileBytes = null;
    if (payload && typeof payload.filePath === 'string') {
      const norm = payload.filePath.replace(/\\/g, '/');
      if (host.files.has(norm)) {
        fileBytes = Buffer.from(host.files.get(norm));
      } else if (fs.existsSync(payload.filePath)) {
        fileBytes = fs.readFileSync(payload.filePath);
      }
    }
    captured.push({
      api,
      stack,
      payload: cloneForAudit(payload),
      rawPayload: payload,
      fileBytes,
    });
  }

  const spiedCloud = {
    init(...args) {
      return handlers.init ? handlers.init(...args) : undefined;
    },
    async callFunction(args) {
      record('wx.cloud.callFunction', args);
      if (handlers.callFunction) return handlers.callFunction(args);
      throw new Error('Unhandled wx.cloud.callFunction');
    },
    async uploadFile(args) {
      record('wx.cloud.uploadFile', args);
      if (handlers.uploadFile) return handlers.uploadFile(args);
      return { fileID: 'cloud://dolce-d0g4g643258589ae3/' + (args?.cloudPath || 'upload.bin') };
    },
    async downloadFile(args) {
      record('wx.cloud.downloadFile', args);
      if (handlers.downloadFile) return handlers.downloadFile(args);
      throw new Error('Unhandled wx.cloud.downloadFile');
    },
  };

  host.stub.cloud = spiedCloud;
  host.stub.request = (args) => {
    record('wx.request', args);
    if (handlers.request) return handlers.request(args);
    args?.fail?.({ errMsg: 'request:fail offline' });
  };
  host.stub.uploadFile = (args) => {
    record('wx.uploadFile', args);
    if (handlers.uploadFileHttp) return handlers.uploadFileHttp(args);
    args?.fail?.({ errMsg: 'uploadFile:fail offline' });
  };
  host.stub.connectSocket = (args) => {
    record('wx.connectSocket', args);
    args?.fail?.({ errMsg: 'connectSocket:fail offline' });
  };

  return { captured, spiedCloud };
}

function inspectFileBytesForAudio(buf, contextLabel) {
  if (!buf || !buf.length) return;
  const headAscii = buf.subarray(0, 12).toString('ascii');
  assert.ok(!/^RIFF.{4}WAVE/.test(headAscii), `${contextLabel}: uploaded file must not be WAV audio`);
  assert.ok(!/^ID3/.test(headAscii) && !(buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0), `${contextLabel}: uploaded file must not be MP3 audio`);
  assert.ok(!/^(?:OggS|fLaC)/.test(headAscii), `${contextLabel}: uploaded file must not be Ogg/FLAC audio`);
  if (/^\s*</.test(buf.subarray(0, 200).toString('utf8'))) {
    const text = buf.toString('utf8');
    assert.ok(!/<(?:audio|pcm|recording|microphone|samples)\b/i.test(text), `${contextLabel}: uploaded XML must not embed audio tags`);
  }
}

function assertZeroPrivateLeaks(captured, options = {}) {
  const {
    minOutboundCalls = 1,
    canaryStrings = [],
  } = options;

  assert.ok(
    captured.length >= minOutboundCalls,
    `Expected at least ${minOutboundCalls} outbound calls to audit, got ${captured.length}`,
  );

  for (let idx = 0; idx < captured.length; idx++) {
    const entry = captured[idx];
    const ctx = `call[${idx}] ${entry.api}`;

    // Practice subpackage must NEVER initiate any outbound call
    assert.ok(
      !/subpackages[\\/]practice/i.test(entry.stack),
      `${ctx}: outbound network/cloud call originated from subpackages/practice!\n${entry.stack}`,
    );

    if (entry.fileBytes) {
      inspectFileBytesForAudio(entry.fileBytes, ctx);
      const text = entry.fileBytes.toString('utf8');
      for (const canary of canaryStrings) {
        assert.ok(!text.includes(canary), `${ctx}: uploaded file leaked private canary "${canary}"`);
      }
      assert.ok(!text.includes(BOOKMARK_STORAGE_KEY), `${ctx}: uploaded file leaked ${BOOKMARK_STORAGE_KEY}`);
      assert.ok(!text.includes(HISTORY_STORAGE_KEY), `${ctx}: uploaded file leaked ${HISTORY_STORAGE_KEY}`);
    }

    const walk = (node, keyPath, depth) => {
      assert.ok(depth <= 20, `${ctx}: payload exceeded safe depth at ${keyPath}`);
      if (node == null) return;
      if (typeof node === 'string') {
        assert.ok(!FORBIDDEN_AUDIO_STRING.test(node), `${ctx}: audio data URI/header detected at ${keyPath}`);
        assert.ok(!node.includes(BOOKMARK_STORAGE_KEY), `${ctx}: ${BOOKMARK_STORAGE_KEY} leaked at ${keyPath}`);
        assert.ok(!node.includes(HISTORY_STORAGE_KEY), `${ctx}: ${HISTORY_STORAGE_KEY} leaked at ${keyPath}`);
        assert.ok(!node.includes('headphone_calibrated'), `${ctx}: practice history mode leaked at ${keyPath}`);
        for (const canary of canaryStrings) {
          assert.ok(!node.includes(canary), `${ctx}: private canary "${canary}" leaked at ${keyPath}`);
        }
        if (/xmlZlibBase64$/i.test(keyPath)) {
          const xmlText = zlib.inflateSync(Buffer.from(node, 'base64')).toString('utf8');
          assert.match(xmlText, /<score-(?:partwise|timewise)\b/i, `${ctx}: xmlZlibBase64 must inflate to MusicXML`);
          for (const canary of canaryStrings) {
            assert.ok(!xmlText.includes(canary), `${ctx}: compressed XML leaked canary "${canary}"`);
          }
        }
        return;
      }
      if (typeof node !== 'object') return;

      if (node.__binaryType) {
        assert.fail(`${ctx}: raw binary/TypedArray (${node.__binaryType}) forbidden in outbound payload at ${keyPath}`);
      }

      if (Array.isArray(node)) {
        if (node.length >= 4 && node.every((item) => typeof item === 'number')) {
          assert.fail(`${ctx}: numeric sample array (len=${node.length}) forbidden at ${keyPath}`);
        }
        for (let i = 0; i < node.length; i++) {
          walk(node[i], `${keyPath}[${i}]`, depth + 1);
        }
        return;
      }

      for (const [k, v] of Object.entries(node)) {
        const words = k.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
        assert.ok(!FORBIDDEN_AUDIO_KEY.test(words), `${ctx}: forbidden audio/PCM key "${k}" at ${keyPath}`);
        assert.ok(!FORBIDDEN_BOOKMARK_KEY.test(k), `${ctx}: forbidden bookmark key "${k}" at ${keyPath}`);
        assert.ok(!FORBIDDEN_HISTORY_KEY.test(k), `${ctx}: forbidden practice-history key "${k}" at ${keyPath}`);
        walk(v, `${keyPath}.${k}`, depth + 1);
      }
    };

    walk(entry.payload, 'args', 0);
  }
}

function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('Static audit: subpackages/practice contains zero outbound network or cloud API calls', () => {
  const files = collectJsFiles(PRACTICE_DIR);
  assert.ok(files.length >= 5);
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    if (rel.endsWith('piano/samples.js')) continue;
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!/\bwx\.cloud\b/.test(src), `${rel} must never reference wx.cloud`);
    assert.ok(!/\bwx\.(?:request|uploadFile|downloadFile|connectSocket)\b/.test(src), `${rel} must never reference wx network APIs`);
    assert.ok(!/\bfetch\s*\(/.test(src), `${rel} must never call fetch()`);
  }
});

test('Path 1 (Normal calibrated practice + bookmarks + personal cloud backup): zero audio, PCM, bookmark, or history outbound', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);

  const uploadedBlobs = new Map();
  const server = createLibraryHost({ openid: 'singer_path1', files: uploadedBlobs });
  const { captured } = attachOutboundSpy(host, {
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
    async uploadFile({ cloudPath, filePath }) {
      const buf = Buffer.from(host.files.get(filePath.replace(/\\/g, '/')) || '');
      const fileID = `cloud://dolce-d0g4g643258589ae3.bucket/${cloudPath}`;
      uploadedBlobs.set(fileID, buf);
      return { fileID };
    },
  });

  host.bootApp();
  applyInnerAudioOption('headphone');
  host.stub.setStorageSync('dolce_latency_cal_v1', {
    calibrated: true,
    seconds: 0.045,
    ms: 45,
    method: 'loopback',
    updatedAt: Date.now(),
  });

  // 1. Run calibrated practice session in workbench with real Int16Array PCM frames
  const wb = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: 'demo-jasmine-flower', role: 'S' },
  });
  wb.handleAddBookmark({ detail: { label: 'CANARY_BM_PATH1_CHORUS' } });
  const bookmarksAfterAdd = host.storage.get(BOOKMARK_STORAGE_KEY);
  assert.ok(Array.isArray(bookmarksAfterAdd) && bookmarksAfterAdd.length >= 1);

  await wb.handleStart();
  const pcmTone = makeInt16SineBuffer(349.23, 0.256, 16000);
  for (let i = 0; i < 16; i++) {
    host.recorder.emitFrame(pcmTone.slice(0, 2048), false);
    host.audio.currentTime = (wb.planStartClock || 0) + i * 0.25;
    wb.tick();
  }
  wb.finishAttempt();

  // Also ensure a canary practice-history entry exists in local storage
  const canaryHist = recordPracticeSession({
    id: 'CANARY_HIST_PATH1_9981',
    songId: 'demo-jasmine-flower',
    revision: wb.model?.revision || 'rev-jasmine',
    partRole: 'S',
    mode: 'headphone_calibrated',
    pitchConclusion: 0.91,
    coverage: 0.88,
    meanCents: -4.2,
    eligibleSeconds: 12,
    createdAt: Date.now(),
  });
  assert.equal(canaryHist.recorded, true);
  assert.ok(Array.isArray(host.storage.get(HISTORY_STORAGE_KEY)) && host.storage.get(HISTORY_STORAGE_KEY).length >= 1);
  wb.unload();

  // 2. Sync both an inline CC0 score and a >450 KiB CC0 score (exercising reserveUpload + uploadFile + syncUpsertUserScore)
  const smallScore = makeConfirmedCc0Model('', 'Path1 Inline CC0');
  const largePad = `\n<!-- ${'x '.repeat(240 * 1024)}-->`;
  const largeScore = makeConfirmedCc0Model(largePad, 'Path1 Large CC0');
  putSong(smallScore);
  putSong(largeScore);

  await cloudLibrary.syncLocalScoreToCloud(smallScore);
  await cloudLibrary.syncLocalScoreToCloud(largeScore);

  const canaryStrings = [
    'CANARY_BM_PATH1_CHORUS',
    bookmarksAfterAdd[0].id,
    'CANARY_HIST_PATH1_9981',
  ];
  assertZeroPrivateLeaks(captured, { minOutboundCalls: 3, canaryStrings });
  assert.ok(captured.some((c) => c.api === 'wx.cloud.uploadFile'), 'Path 1 must exercise and audit wx.cloud.uploadFile');
});

test('Path 2 (Simulated crash / abort recovery during practice + cloud PDF OMR): zero audio, PCM, bookmark, or history outbound', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);

  const serverPages = new Map();
  let failAtPage1 = true;
  const { captured, spiedCloud } = attachOutboundSpy(host, {
    async uploadFile({ cloudPath }) {
      return { fileID: `cloud://dolce-d0g4g643258589ae3/${cloudPath}` };
    },
    async callFunction({ data }) {
      if (data.action === 'initJob') {
        return {
          result: {
            ok: true,
            jobId: data.jobId,
            openid: 'singer_path2',
            uploadPath: `omr-tmp/singer_path2/${data.jobId}/input.pdf`,
          },
        };
      }
      if (data.action === 'inspect') {
        return {
          result: {
            ok: true,
            mode: 'scanned',
            pageCount: 2,
            manifestFileID: `cloud://dolce-d0g4g643258589ae3/omr-tmp/singer_path2/${data.jobId}/manifest.json`,
          },
        };
      }
      if (data.action === 'scanPage') {
        if (failAtPage1 && data.pageIndex === 1) {
          return { result: { ok: false, code: 'OMR_CLOUD_FAILED', message: 'simulated mid-run crash' } };
        }
        const resp = {
          pageIndex: data.pageIndex,
          pageFileID: `cloud://dolce-d0g4g643258589ae3/omr-tmp/singer_path2/${data.jobId}/page-${data.pageIndex}.json`,
          carryOut: { staffCount: 4, clef: 'G', keyFifths: 0, time: { beats: 4, beatType: 4 }, openWedges: [], seen: true },
        };
        serverPages.set(data.pageIndex, resp);
        return { result: { ok: true, ...resp } };
      }
      if (data.action === 'getJob') {
        return {
          result: {
            ok: true,
            jobId: data.jobId,
            status: 'running',
            mode: 'scanned',
            pageCount: 2,
            inputFileID: `cloud://dolce-d0g4g643258589ae3/omr-tmp/singer_path2/${data.jobId}/input.pdf`,
            manifestFileID: `cloud://dolce-d0g4g643258589ae3/omr-tmp/singer_path2/${data.jobId}/manifest.json`,
            completedPages: [...serverPages.values()],
            expired: false,
          },
        };
      }
      if (data.action === 'cancelJob' || data.action === 'cleanup') {
        return { result: { ok: true } };
      }
      return { result: { ok: false, code: 'UNEXPECTED' } };
    },
  });

  host.bootApp();
  applyInnerAudioOption('headphone');
  host.stub.setStorageSync('dolce_latency_cal_v1', { calibrated: true, seconds: 0.05, ms: 50, updatedAt: Date.now() });

  const canaryHist = recordPracticeSession({
    id: 'CANARY_HIST_PATH2_ABORT',
    songId: 'demo-jasmine-flower',
    revision: 'rev-path2',
    partRole: 'A',
    mode: 'headphone_calibrated',
    pitchConclusion: 0.84,
    eligibleSeconds: 9,
    createdAt: Date.now(),
  });
  assert.equal(canaryHist.recorded, true);

  // 1. Start practice recording and simulate abrupt unexpected stop / hide crash
  const wb = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: 'demo-jasmine-flower', role: 'A' },
  });
  wb.handleAddBookmark({ detail: { label: 'CANARY_BM_PATH2_CRASH' } });
  const bmList = host.storage.get(BOOKMARK_STORAGE_KEY);
  await wb.handleStart();
  const pcmCrashBuf = makeInt16SineBuffer(440, 0.256, 16000);
  host.recorder.emitFrame(pcmCrashBuf.slice(0, 2048), false);
  host.recorder.emitFrame(pcmCrashBuf.slice(2048, 4096), false);
  wb.onHide();
  wb.unload();

  // 2. Start cloud OMR PDF upload, fail mid-run, then cancel + cleanup
  const pdfPath = '/wx-user/path2-cc0-score.pdf';
  host.files.set(pdfPath, Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n', 'utf8'));

  let checkpointJobId = '';
  await assert.rejects(
    runCloudPdfOmr({
      filePath: pdfPath,
      fileSize: 64,
      title: 'Path2 Crash Test',
      cloudApi: spiedCloud,
      retryDelayMs: 0,
      onProgress(evt) {
        if (evt?.jobId) checkpointJobId = evt.jobId;
      },
    }),
  );

  // Abort/cancel recovery using AbortController & cancelOmrJob
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    runCloudPdfOmr({
      filePath: pdfPath,
      fileSize: 64,
      title: 'Path2 Crash Test',
      resumeJobId: checkpointJobId || 'job-path2-fallback',
      signal: ac.signal,
      cloudApi: spiedCloud,
      retryDelayMs: 0,
    }),
    { code: 'OMR_CANCELLED' },
  );
  await cancelOmrJob({ jobId: checkpointJobId || 'job-path2-fallback', cloudApi: spiedCloud });

  assertZeroPrivateLeaks(captured, {
    minOutboundCalls: 4,
    canaryStrings: ['CANARY_BM_PATH2_CRASH', bmList[0].id, 'CANARY_HIST_PATH2_ABORT'],
  });
  assert.ok(captured.some((c) => c.api === 'wx.cloud.uploadFile'), 'Path 2 must audit PDF uploadFile');
});

test('Path 3 (Errata & abuse report submission): zero audio, PCM, bookmark, or history outbound', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);

  const server = createLibraryHost({ openid: 'leader_path3' });
  const { captured } = attachOutboundSpy(host, {
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  });

  host.bootApp();
  const model = makeConfirmedCc0Model('', 'Path3 Errata Score');
  putSong(model);

  // Populate local bookmarks & practice history
  const bm = addBookmark({
    id: 'CANARY_BM_ID_PATH3',
    songId: model.id,
    revision: model.revision,
    sourceMeasureId: 'm-0',
    occurrenceIndex: 0,
    measureIndex0: 0,
    measureNumber: '1',
    partRole: 'S',
    label: 'CANARY_BM_PATH3_ERRATA',
  });
  assert.ok(bm);
  recordPracticeSession({
    id: 'CANARY_HIST_PATH3_ERRATA',
    songId: model.id,
    revision: model.revision,
    partRole: 'S',
    mode: 'headphone_calibrated',
    pitchConclusion: 0.79,
    eligibleSeconds: 10,
    createdAt: Date.now(),
  });

  // Leader creates choir and publishes score
  const choirRes = await cloudLibrary.createChoir({ name: '隐私审计合唱团', alias: '团长' });
  const choirInfo = choirRes.choir || choirRes;
  const pubRes = await cloudLibrary.publishChoirScore(choirInfo.choirId, model, { allowVectorPdfExport: true });

  // Member joins, opens score in workbench, submits errata & abuse report
  server.user('member_path3');
  await cloudLibrary.joinChoir({ inviteCode: choirInfo.inviteCode, alias: '成员甲', role: 'S' });
  const opened = await cloudLibrary.getChoirScore(choirInfo.choirId, pubRes.scoreId);

  const errataPage = host.loadPage('subpackages/choir/errata/errata.js', {
    query: { choirId: choirInfo.choirId, scoreId: pubRes.scoreId, role: 'member', measureNumber: '2', partRole: 'S' },
  });
  await errataPage.pendingLoad;
  errataPage.handleIssueKindTap({ currentTarget: { dataset: { code: 'wrong-pitch' } } });
  errataPage.handleNoteInput({ detail: { value: '第 2 小节第 2 拍音高标注勘误' } });
  const errataRes = await errataPage.handleSubmitErrata();
  assert.ok(errataRes && errataRes.errataId);

  const wb = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'view', songId: opened.id },
  });
  wb.handleReportReasonChange({ detail: { value: 0 } });
  wb.handleReportDetailInput({ detail: { value: '测试违规举报详情仅管理员可见' } });
  const reportRes = await wb.handleSubmitAbuseReport();
  assert.ok(reportRes && reportRes.reportId);
  wb.unload();

  assertZeroPrivateLeaks(captured, {
    minOutboundCalls: 5,
    canaryStrings: ['CANARY_BM_ID_PATH3', 'CANARY_BM_PATH3_ERRATA', 'CANARY_HIST_PATH3_ERRATA'],
  });
});

test('Path 4 (Choir publish & share token lifecycle): zero audio, PCM, bookmark, or history outbound', async (t) => {
  const host = createWxHost();
  t.after(host.cleanup);

  const server = createLibraryHost({ openid: 'leader_path4' });
  const { captured } = attachOutboundSpy(host, {
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  });

  host.bootApp();
  const model = makeConfirmedCc0Model('', 'Path4 Choir & Share CC0');
  putSong(model);

  const bm = addBookmark({
    id: 'CANARY_BM_ID_PATH4',
    songId: model.id,
    revision: model.revision,
    sourceMeasureId: 'm-1',
    occurrenceIndex: 1,
    measureIndex0: 1,
    measureNumber: '2',
    partRole: 'T',
    label: 'CANARY_BM_PATH4_SHARE',
  });
  assert.ok(bm);
  recordPracticeSession({
    id: 'CANARY_HIST_PATH4_SHARE',
    songId: model.id,
    revision: model.revision,
    partRole: 'T',
    mode: 'headphone_calibrated',
    pitchConclusion: 0.95,
    eligibleSeconds: 15,
    createdAt: Date.now(),
  });

  // Leader publishes score to choir workspace
  const ws = host.loadPage('subpackages/choir/workspace/workspace.js', { query: {} });
  ws.handleCreateNameInput({ detail: { value: '第四路径测试团' } });
  ws.handleCreateAliasInput({ detail: { value: '发布者' } });
  await ws.handleCreateChoir();
  ws.handleSelectPublishSong({ currentTarget: { dataset: { id: model.id } } });
  const published = await ws.handlePublishScore();
  assert.equal(published.version, 1);

  // Leader creates share token via select page, peer claims, leader revokes
  const selectPage = host.loadPage('pages/select/select.js', { autoLoad: true });
  selectPage.show();
  const shareRes = await selectPage.handleShareSong({ currentTarget: { dataset: { id: model.id } } });
  assert.ok(shareRes && shareRes.shareToken);

  server.user('recipient_path4');
  const claimed = await cloudLibrary.claimShareToken(shareRes.shareToken);
  assert.ok(claimed && claimed.model);

  server.user('leader_path4');
  await cloudLibrary.revokeShareToken(shareRes.shareToken);

  assertZeroPrivateLeaks(captured, {
    minOutboundCalls: 5,
    canaryStrings: ['CANARY_BM_ID_PATH4', 'CANARY_BM_PATH4_SHARE', 'CANARY_HIST_PATH4_SHARE'],
  });
});

test('Path 5 (Offline-to-online reconnect + subpackages/practice zero-outbound guarantee): zero audio, PCM, bookmark, or history outbound', async (t) => {
  const host = createWxHost({ throwOnNetwork: true });
  t.after(host.cleanup);

  host.stub.cloud = null;
  host.bootApp();
  applyInnerAudioOption('headphone');
  host.stub.setStorageSync('dolce_latency_cal_v1', { calibrated: true, seconds: 0.04, ms: 40, updatedAt: Date.now() });

  // 1. Offline phase: practice with PCM frames, bookmarks, and history
  const wb = host.loadPage('subpackages/score/workbench/workbench.js', {
    query: { mode: 'practice', songId: 'demo-jasmine-flower', role: 'S' },
  });
  wb.handleAddBookmark({ detail: { label: 'CANARY_BM_PATH5_OFFLINE' } });
  const bmList = host.storage.get(BOOKMARK_STORAGE_KEY);
  await wb.handleStart();
  const pcmOffline = makeInt16SineBuffer(392, 0.256, 16000);
  for (let i = 0; i < 8; i++) {
    host.recorder.emitFrame(pcmOffline.slice(0, 2048), false);
    host.audio.currentTime = (wb.planStartClock || 0) + i * 0.25;
    wb.tick();
  }
  wb.finishAttempt();

  recordPracticeSession({
    id: 'CANARY_HIST_PATH5_OFFLINE',
    songId: 'demo-jasmine-flower',
    revision: wb.model?.revision || 'rev-offline',
    partRole: 'S',
    mode: 'headphone_calibrated',
    pitchConclusion: 0.87,
    eligibleSeconds: 11,
    createdAt: Date.now(),
  });
  wb.unload();
  assert.equal(host.networkCalls.length, 0, 'Offline phase must perform zero network calls');

  // 2. Online reconnect phase: restore network, attach spy, refresh cloud library & sync CC0 score
  const server = createLibraryHost({ openid: 'singer_path5' });
  const { captured } = attachOutboundSpy(host, {
    async callFunction({ data }) {
      return { result: await server.handler(data) };
    },
  });

  const selectPage = host.loadPage('pages/select/select.js', { autoLoad: true });
  selectPage.show();
  await selectPage.handleRefreshCloudLibrary();

  const localCc0 = makeConfirmedCc0Model('', 'Path5 Reconnect CC0');
  putSong(localCc0);
  await cloudLibrary.syncLocalScoreToCloud(localCc0);

  assertZeroPrivateLeaks(captured, {
    minOutboundCalls: 3,
    canaryStrings: ['CANARY_BM_PATH5_OFFLINE', bmList[0].id, 'CANARY_HIST_PATH5_OFFLINE'],
  });
});
