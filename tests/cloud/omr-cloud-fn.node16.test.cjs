"use strict";

const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { randomBytes, createHash } = require("node:crypto");
const { access, mkdtemp, readFile, rm, mkdir, readdir, copyFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { performance } = require("node:perf_hooks");
const { gunzipSync, inflateSync } = require("node:zlib");
const { serialize, deserialize } = require("node:v8");
let PDFDocument, PDFHexString, concatTransformationMatrix, drawObject, popGraphicsState, pushGraphicsState, rgb;
let opentype, fontkit, unzlibSync, loadScoreDoc, projectChoir;

function loadDeploymentDependencies() {
  ({ PDFDocument, PDFHexString, concatTransformationMatrix, drawObject, popGraphicsState, pushGraphicsState, rgb } = require("pdf-lib"));
  opentype = require("opentype.js");
  fontkit = require("@pdf-lib/fontkit");
  ({ unzlibSync } = require("../../miniprogram/vendor/inflate.js"));
  ({ loadScoreDoc } = require("../../miniprogram/vendor/score.js"));
  ({ projectChoir } = require("../../miniprogram/vendor/performance.js"));
}

const ROOT = join(__dirname, "../..");
const CLOUD_ROOT = "cloud://local-test.bucket/";
const OPENID = "test-singer";
const APPID = "wx9142fc0ff112bdba";
const DAY = 24 * 60 * 60 * 1000;
const SCANNED = "testdata/choir/身骑白马 SATB 总谱 武汉理工大学星光合唱团_扫描版 (1).pdf";

async function copyDeployFiles(from, to) {
  await mkdir(to, { recursive: true });
  for (const file of await readdir(from, { withFileTypes: true })) {
    if (file.name === "node_modules") continue;
    const source = join(from, file.name);
    const dest = join(to, file.name);
    if (file.isDirectory()) await copyDeployFiles(source, dest);
    else await copyFile(source, dest);
  }
}

const clone = (value) => deserialize(serialize(value));
const scalar = (value) => value instanceof Date ? +value : value;
const at = (record, path) => path.split(".").reduce((value, key) => value?.[key], record);
const same = (a, b) => scalar(a) === scalar(b) || (a == null && b == null);

function createDatabase() {
  const jobs = new Map();
  let collectionExists = false;
  let createCalls = 0;
  let transactionTail = Promise.resolve();
  const command = Object.fromEntries(["gt", "gte", "lt", "lte", "in", "addToSet", "push", "set"]
    .map((name) => [name, (value) => ({ command: name, value })]));
  const predicates = {
    gt: (a, b) => a > b,
    gte: (a, b) => a >= b,
    lt: (a, b) => a < b,
    lte: (a, b) => a <= b,
    in: (a, b) => b.some((value) => same(value, a)),
  };
  function matches(record, filter) {
    return Object.entries(filter).every(([key, comparison]) => {
      const value = at(record, key);
      return comparison?.command
        ? predicates[comparison.command](scalar(value), scalar(comparison.value))
        : same(value, comparison);
    });
  }

  function apply(record, data) {
    for (const [path, change] of Object.entries(data)) {
      const keys = path.split(".");
      const key = keys.pop();
      const target = keys.reduce((current, segment) => (current[segment] ??= {}), record);
      if (change?.command === "push" || change?.command === "addToSet") {
        const items = change.value?.$each ?? (change.command === "push" && Array.isArray(change.value) ? change.value : [change.value]);
        const combined = [...(target[key] || []), ...items];
        target[key] = clone(change.command === "addToSet" ? [...new Set(combined)] : combined);
      } else {
        target[key] = clone(change?.command === "set" ? change.value : change);
      }
    }
  }

  function collection(records, name) {
    assert.equal(name, "omr_jobs");
    const requireCollection = () => {
      if (!collectionExists) throw Object.assign(new Error("missing collection"), { errCode: -502005 });
    };
    function query(filter, max = Infinity, sort) {
      function select() {
        requireCollection();
        const selected = [...records.values()].filter((record) => matches(record, filter));
        if (sort) {
          const [key, direction] = sort;
          selected.sort((a, b) => Math.sign(scalar(at(a, key)) - scalar(at(b, key))) * (direction === "desc" ? -1 : 1));
        }
        return selected.slice(0, max);
      }
      return {
        limit: (value) => query(filter, value, sort),
        orderBy: (...fields) => query(filter, max, fields),
        async get() { return { data: clone(select()) }; },
        async count() { return { total: select().length }; },
        async update({ data }) {
          const selected = select();
          selected.forEach((record) => apply(record, data));
          return { stats: { updated: selected.length } };
        },
        async remove() {
          const selected = select();
          selected.forEach(({ _id }) => records.delete(_id));
          return { stats: { removed: selected.length } };
        },
      };
    }
    return {
      doc(id) {
        return {
          async get() {
            requireCollection();
            if (!records.has(id)) throw new Error(`document with _id ${id} does not exist`);
            return { data: clone(records.get(id)) };
          },
          async set({ data }) {
            requireCollection();
            records.set(id, { ...clone(data), _id: id });
          },
          update: (options) => query({ _id: id }).update(options),
          remove: () => query({ _id: id }).remove(),
        };
      },
      where: (filter) => query(filter),
    };
  }
  const db = {
    command,
    collection: (name) => collection(jobs, name),
    async createCollection(name) {
      assert.equal(name, "omr_jobs");
      createCalls++;
      collectionExists = true;
    },
    runTransaction(run) {
      const transaction = transactionTail.then(async () => {
        const initial = clone(jobs);
        const snapshot = clone(initial);
        const result = await run({ collection: (name) => collection(snapshot, name) });
        // Publish only documents changed in this transaction.
        for (const [id, record] of snapshot) {
          if (!initial.has(id) || !serialize(record).equals(serialize(initial.get(id)))) jobs.set(id, record);
        }
        return result;
      });
      transactionTail = transaction.catch(() => undefined);
      return transaction;
    },
  };
  return { db, jobs, createCalls: () => createCalls };
}

function createStorage() {
  const { db, jobs, createCalls } = createDatabase();
  const files = new Map();
  const blockedDeletes = new Set();
  const blockedUploads = new Set();
  const deleteCalls = [];
  const uploadCalls = [];
  const downloadCalls = [];
  const moderationCalls = [];
  const context = { OPENID, APPID, ENV: "local-test" };
  const hooks = {};
  const fileID = (path) => CLOUD_ROOT + path;
  function putInput(jobId, bytes, openid = OPENID) {
    const id = fileID(`omr-tmp/${openid}/${jobId}/input.pdf`);
    files.set(id, Buffer.from(bytes));
    return id;
  }
  const cloud = {
    getWXContext: () => context,
    database: () => db,
    openapi: { security: {
      async msgSecCheck(request) {
        moderationCalls.push(request);
        if (request.content === "sdk error") {
          throw Object.assign(new TypeError("v2 schema rejected"), { errCode: 47001, errMsg: "invalid schema" });
        }
        if (request.content === "risky") return { errcode: 0, errmsg: "ok", result: { suggest: "risky", label: 100 } };
        return { errCode: 0, errMsg: "ok", result: { suggest: "pass", label: 100 } };
      },
    } },
    async downloadFile({ fileID: id }) {
      downloadCalls.push(id);
      if (!files.has(id)) throw Object.assign(new Error("Missing fixture upload: " + id), { errCode: -503003 });
      return { fileContent: Buffer.from(files.get(id)) };
    },
    async uploadFile({ cloudPath, fileContent }) {
      const id = fileID(cloudPath);
      uploadCalls.push(id);
      if (hooks.beforeUpload) await hooks.beforeUpload(id);
      if (blockedUploads.has(id)) return {};
      assert.ok(Buffer.isBuffer(fileContent));
      files.set(id, Buffer.from(fileContent));
      return { fileID: id };
    },
    async deleteFile({ fileList }) {
      deleteCalls.push([...fileList]);
      return { fileList: fileList.map((id) => {
        if (blockedDeletes.has(id)) return { fileID: id, status: -1 };
        return { fileID: id, status: files.delete(id) ? 0 : -503003 };
      }) };
    },
  };
  return {
    cloud, context, db, jobs, createCalls, files, putInput, blockedDeletes, blockedUploads,
    deleteCalls, downloadCalls, uploadCalls, moderationCalls, hooks,
  };
}

async function call(handler, event, code) {
  const response = await handler(event);
  assert.equal(response.ok, code === undefined, `${event.action}: ${response.code ?? ""} ${response.message ?? ""}`);
  assert.ok(Number.isFinite(response.elapsedMs) && response.elapsedMs >= 0);
  if (code) {
    assert.equal(response.code, code);
    assert.ok(response.message);
  }
  return response;
}

function inlineResult(response) {
  assert.equal(response.resultFileID, undefined);
  assert.ok(response.resultZlibBase64);
  assert.ok(Buffer.byteLength(response.resultZlibBase64) <= 700_000);
  const bytes = unzlibSync(Buffer.from(response.resultZlibBase64, "base64"));
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
}

function assertDraft(result, mode, partCount, measureCount) {
  assert.equal(result.mode, mode);
  assert.match(result.xml, /<score-partwise[ >]/);
  const { draftMapping, reviewMeta, noteBoxes, xml } = result;
  const doc = loadScoreDoc(xml);
  const parts = doc.songs[0].parts;
  assert.equal(parts.length, partCount);
  if (measureCount !== undefined) {
    assert.deepEqual(parts.map((part) => part.measures.length), Array(partCount).fill(measureCount));
  }
  assert.ok(parts.every((part) => part.measures.some((measure) => measure.elements.length > 0)));
  assert.ok(result.stats.notes > 0);
  assert.ok(Object.keys(noteBoxes).length > 0);
  assert.equal(reviewMeta.status, "draft");
  assert.equal(draftMapping.version, 1);
  assert.equal(draftMapping.revision, createHash("sha256").update(xml).digest("hex"));
  assert.deepEqual(draftMapping.bindings.map(({ role }) => role), ["S", "A", "T", "B"]);
  assert.ok(draftMapping.bindings.every(({ confirmed }) => confirmed === false));
  const projection = projectChoir(doc, draftMapping, draftMapping.revision);
  assert.equal(projection.doc, null);
  assert.ok(projection.issues.some(({ code }) => code === "unconfirmed"));
  assert.ok(projection.issues.every(({ code }) => code === "unconfirmed" || code === "unassigned"),
    JSON.stringify(projection.issues));
}

async function pdfWithStaff(mode) {
  const doc = await PDFDocument.create();
  doc.addPage();
  const page = doc.addPage();
  let font;
  let headOutline;
  if (mode === "vector") {
    const data = await readFile(join(ROOT, "public/redist/Bravura.otf"));
    const bravura = opentype.parse(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    const glyph = (name, unicode, code) => {
      const original = bravura.charToGlyph(String.fromCharCode(code));
      return new opentype.Glyph({ name, unicode, advanceWidth: original.advanceWidth, path: original.path });
    };
    const maestro = new opentype.Font({
      familyName: "MaestroFixture", styleName: "Regular", unitsPerEm: bravura.unitsPerEm,
      ascender: bravura.ascender, descender: bravura.descender,
      glyphs: [
        new opentype.Glyph({ name: ".notdef", advanceWidth: 0, path: new opentype.Path() }),
        glyph("head", 0x153, 0xe0a4), glyph("clef", 0x26, 0xe050),
      ],
    });
    doc.registerFontkit(fontkit);
    font = await doc.embedFont(maestro.toArrayBuffer(), { customName: "MaestroFixture" });
    page.drawText("&", { font, size: 24, x: 45, y: 656 });
  } else {
    const { classes } = require("../../src/staffomr/glyphmap.json");
    const outline = (code) => classes.find((entry) => entry.family === "Maestro" && entry.smufl === code).d;
    headOutline = outline("noteheadBlack");
    page.drawSvgPath(outline("gClef"), { x: 45, y: 656, scale: 24, color: rgb(0, 0, 0) });
  }
  for (let i = 0; i < 5; i++) {
    const y = 650 + i * 6;
    page.drawLine({ start: { x: 44, y }, end: { x: 560, y }, thickness: 0.7 });
  }
  for (let bar = 0; bar <= 13; bar++) {
    const x = 44 + bar * 39.6;
    page.drawLine({ start: { x, y: 650 }, end: { x, y: 674 }, thickness: 0.7 });
  }
  for (let i = 0; i < 52; i++) {
    const x = 52 + i * 9.9;
    const y = 650 + i % 5 * 6;
    if (font) page.drawText("œ", { font, size: 24, x, y });
    else page.drawSvgPath(headOutline, { x, y, scale: 24, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: x + 3.5, y }, end: { x: x + 3.5, y: y + 18 }, thickness: 0.7 });
  }
  return doc.save();
}

async function ccittPdf() {
  // 400 × 160 合成谱表，TIFF Group 4 的单条原始压缩数据。
  const encoded = Buffer.from(
    "JqBoC///////8hkhlD//5BSHyGWP////5DLH8hlj///////kMsf8hlj/////////5DLH/yGWP/5A8Ez///Q///1/8hoNirkcFBxEcMsjhlkcMsjmRw2EcFc0DYcRHBCOCEcMsjhlkcMsjhs+h/+0h//+v/tL////5DLHH///IbM//8jz//aQ//a0P/9pf/a1/+IiIiIiIiI+RwZTQNhxEcMsjmRw2EcMsjgeZHM0DYcRHDLI4ZZHDZ9pD/9pD/9pf/aX/x//H//IbM//IbM/9pD/2kP/aX/aX+IiIiIiPkcDwbTQyOGDiI4ZZHA8yOC0aBsOIjhs+1oftIf7WvtL+P+P/5DZn/+0h7X+0u18RERHyOB4E5HBtNAPMjgeBP/a/9r/x//////iI8f///////////////////////////4AIAI=",
    "base64",
  );
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 160]);
  const stream = doc.context.stream(encoded, {
    Type: "XObject", Subtype: "Image", Width: 400, Height: 160, ImageMask: true, BitsPerComponent: 1,
    Filter: "CCITTFaxDecode", DecodeParms: { K: -1, Columns: 400, Rows: 160 },
  });
  const name = page.node.newXObject("Ccitt", doc.context.register(stream));
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(400, 0, 0, 160, 0, 0), drawObject(name), popGraphicsState());
  return doc.save();
}

async function testDeployment(dir) {
  const load = createRequire(join(dir, "index.js"));
  for (const name of ["sharp", "pdfjs-dist", "wx-server-sdk"]) {
    assert.throws(() => load.resolve(name), { code: "MODULE_NOT_FOUND" });
  }
  const { createHandler } = load("./index.js");
  const { cloud, files, putInput, blockedDeletes, blockedUploads, deleteCalls } = createStorage();
  const handler = createHandler({ cloud });

  const ping = await call(handler, { action: "ping" });
  assert.equal(ping.runtime, "omr-pdf");
  assert.equal(ping.nodeVersion, process.version);
  assert.ok(ping.memoryLimitMB > 0);
  assert.equal(ping.coreReady, true);
  assert.equal(ping.wasmReady, true);
  assert.equal(load("./lib/pdfjs-bundle.cjs").version, require("pdfjs-dist/package.json").version);
  console.log(`ping ${ping.nodeVersion}: ${ping.elapsedMs} ms, coreReady=${ping.coreReady}, wasmReady=${ping.wasmReady}`);

  if (await exists(join(ROOT, SCANNED))) {
    const jobId = "scan";
    const initialized = await call(handler, { action: "initJob", jobId });
    assert.deepEqual(
      { jobId: initialized.jobId, openid: initialized.openid, uploadPath: initialized.uploadPath },
      { jobId, openid: OPENID, uploadPath: `omr-tmp/${OPENID}/${jobId}/input.pdf` },
    );
    assert.equal((await call(handler, { action: "ping" })).env, "local-test");
    assert.equal(files.size, 0);
    await call(handler, { action: "initJob", jobId: "../foreign" }, "OMR_BAD_REQUEST");
    await call(createHandler({ cloud: { getWXContext: () => ({}) } }),
      { action: "initJob", jobId }, "OMR_UNAUTHENTICATED");
    console.log("initJob: authenticated upload path, invalid job ID and missing identity verified");
    const original = await readFile(join(ROOT, SCANNED));
    const fileID = putInput(jobId, original);
    const route = await call(handler, { action: "inspect", jobId, fileID, runVectorImmediately: true });
    assert.equal(route.mode, "scanned");
    assert.equal(route.pageCount, 11);
    assert.deepEqual(route.pages.map(({ pageIndex }) => pageIndex), Array.from({ length: 11 }, (_, i) => i));
    assert.ok(files.has(fileID));
    const manifestFileID = fileID.replace(/input[.]pdf$/, 'manifest.json');
    assert.equal(route.manifestFileID, manifestFileID);
    const manifest = files.get(manifestFileID);
    assert.deepEqual(JSON.parse(manifest), {
      jobId, mode: 'scanned', pageCount: 11, inputFileID: fileID, inputSha256: createHash('sha256').update(original).digest('hex'),
    });
    const otherInput = fileID.replace('input.pdf', 'other.pdf');
    files.set(otherInput, original);
    await call(handler, { action: 'scanPage', jobId, fileID: otherInput, pageIndex: 0 }, 'PDF_INPUT_MISMATCH');
    await call(handler, { action: 'scanPage', jobId, fileID, pageIndex: 11 }, 'PDF_PAGE_OUT_OF_RANGE');
    files.set(fileID, Buffer.from('changed bytes at the same cloud ID'));
    await call(handler, { action: 'scanPage', jobId, fileID, pageIndex: 0 }, 'PDF_INPUT_MISMATCH');
    files.set(fileID, original);
    const fullPdf = await PDFDocument.load(original);
    const twoPages = await PDFDocument.create();
    for (const page of await twoPages.copyPages(fullPdf, [0, 1])) twoPages.addPage(page);
    const subsetJob = 'scan-two';
    await call(handler, { action: 'initJob', jobId: subsetJob });
    const subsetID = putInput(subsetJob, await twoPages.save());
    const subsetRoute = await call(handler, { action: 'inspect', jobId: subsetJob, fileID: subsetID });
    assert.equal(subsetRoute.mode, 'scanned');
    assert.equal(subsetRoute.pageCount, 2);
    const subsetHash = createHash('sha256').update(files.get(subsetID)).digest('hex');
    const pageFileIDs = [];
    let carryHint;
    for (let pageIndex = 0; pageIndex < 2; pageIndex++) {
      const page = await call(handler, { action: "scanPage", jobId: subsetJob, fileID: subsetID, pageIndex, carryHint });
      assert.equal(page.pageIndex, pageIndex);
      assert.equal(page.pageFileID, `${CLOUD_ROOT}omr-tmp/${OPENID}/${subsetJob}/page-${pageIndex}-${subsetHash}.bin.gz`);
      assert.equal(page.stats.hasStaff, true);
      assert.ok(page.stats.notes > 0);
      assert.equal(typeof page.carryChanged, "boolean");
      assert.equal(page.carryOut.wantHeader, false);
      assert.equal(page.bytes, files.get(page.pageFileID).length);
      assert.ok(gunzipSync(files.get(page.pageFileID)).length > page.bytes);
      pageFileIDs.unshift(page.pageFileID);
      carryHint = page.carryOut;
      console.log(`scanPage(${pageIndex}): ${page.elapsedMs} ms, ${page.bytes} gzip bytes`);
    }
    // 只改变物理页覆盖，保持这些测试的任务路径和原件哈希有效。
    const originalHash = JSON.parse(manifest).inputSha256;
    const partialIDs = pageFileIDs.map((id) => id.replace('/scan-two/', '/scan/').replace(subsetHash, originalHash));
    partialIDs.forEach((id, i) => files.set(id, files.get(pageFileIDs[i])));
    const incomplete = { action: 'merge', jobId, pageFileIDs: partialIDs, inputFileID: fileID };
    const retained = [fileID, manifestFileID, ...partialIDs];
    const before = retained.map((id) => files.get(id));
    const deletionCount = deleteCalls.length;
    await call(handler, incomplete, 'PDF_INCOMPLETE_PAGES');
    assert.deepEqual(retained.map((id) => files.get(id)), before);
    files.set(manifestFileID, Buffer.from(JSON.stringify({ ...JSON.parse(manifest), pageCount: 2 })));
    await call(handler, incomplete, 'PDF_INCOMPLETE_PAGES');
    files.delete(manifestFileID);
    await call(handler, incomplete, 'PDF_INCOMPLETE_PAGES');
    assert.deepEqual([fileID, ...partialIDs].map((id) => files.get(id)), [original, ...before.slice(2)]);
    assert.equal(deleteCalls.length, deletionCount);
    await call(handler, { action: 'cancelJob', jobId, extraFileIDs: [otherInput, ...partialIDs] });
    console.log('11-page PDF with 2 artifacts: PDF_INCOMPLETE_PAGES with and without the manifest, zero deletes');

    const mergeRequest = { action: 'merge', jobId: subsetJob, pageFileIDs, inputFileID: subsetID, title: '身骑白马' };
    const missing = pageFileIDs[0];
    const missingBytes = files.get(missing);
    files.delete(missing);
    const beforeMissing = [...files];
    const deletesBeforeMissing = deleteCalls.length;
    await call(handler, mergeRequest, 'PDF_INCOMPLETE_PAGES');
    assert.deepEqual([...files], beforeMissing);
    assert.equal(deleteCalls.length, deletesBeforeMissing);
    files.set(missing, missingBytes);
    const externalMergeID = `${CLOUD_ROOT}omr-results/${OPENID}/${subsetJob}/result.json`;
    blockedUploads.add(externalMergeID);
    const largeMerge = createHandler({ cloud, core: { ...load('./lib/omr-core.cjs'), mergeScannedPages: () => ({
      pageCount: 2, mode: 'scanned', payload: randomBytes(560_000).toString('base64'),
    }) } });
    const filesBeforeFailure = [...files];
    const deletesBeforeFailure = deleteCalls.length;
    await call(largeMerge, mergeRequest, 'OMR_STORAGE_ERROR');
    assert.deepEqual([...files], filesBeforeFailure);
    assert.equal(deleteCalls.length, deletesBeforeFailure);
    const merged = await call(handler, mergeRequest);
    assert.equal(merged.pageCount, 2);
    const scanned = inlineResult(merged);
    assertDraft(scanned, "scanned", 5, 20);
    assert.deepEqual(scanned.parts.filter(({ isPiano }) => isPiano).map(({ partId, staffCount }) => [partId, staffCount]), [["P5", 2]]);
    assert.deepEqual(scanned.draftMapping.pianoPartIds, ["P5"]);
    assert.deepEqual(scanned.reviewMeta.pianoPartIds, ["P5"]);
    assert.equal(files.size, 0);
    assert.ok(deleteCalls.at(-1).includes(subsetRoute.manifestFileID));
    console.log(`inspect(scan): ${route.elapsedMs} ms; merge: ${merged.elapsedMs} ms, ${merged.resultZlibBase64.length} base64 bytes, 5 parts × 20 measures`);
  } else {
    console.log("SKIP choir scan checks (optional SCANNED fixture absent)");
  }

  const ccittBytes = await ccittPdf();
  await call(handler, { action: "initJob", jobId: "ccitt" });
  const ccittID = putInput("ccitt", ccittBytes);
  const fs = require("node:fs/promises");
  let readJbig2 = false;
  fs.readFile = (path, ...args) => {
    if (path === join(dir, "lib/wasm/jbig2.wasm")) readJbig2 = true;
    return readFile(path, ...args);
  };
  try {
    const page = await call(handler, { action: "scanPage", jobId: "ccitt", fileID: ccittID, pageIndex: 0 });
    assert.ok(readJbig2, "CCITT 页应从部署包读取 jbig2.wasm");
    assert.equal(page.stats.hasStaff, true);
    console.log(`CCITT G4 scan: ${page.elapsedMs} ms, jbig2.wasm loaded locally`);

    // 同一 jobId 开始新任务时，上轮清单已经清理，但旧扫描页仍在云存储。
    const ccittRoute = await call(handler, { action: "inspect", jobId: "ccitt", fileID: ccittID });
    await call(handler, { action: "cleanup", fileIDs: [ccittRoute.manifestFileID] });
    const replacement = await PDFDocument.load(ccittBytes);
    const [repeated] = await replacement.copyPages(await PDFDocument.load(ccittBytes), [0]);
    replacement.addPage(repeated);
    assert.equal(putInput("ccitt", await replacement.save()), ccittID);
    const current = await call(handler, { action: "inspect", jobId: "ccitt", fileID: ccittID });
    assert.equal(current.pageCount, 2);
    const nextPage = await call(handler, { action: "scanPage", jobId: "ccitt", fileID: ccittID, pageIndex: 1 });
    const beforeStale = [...files];
    const deletesBeforeStale = deleteCalls.length;
    await call(handler, { action: "merge", jobId: "ccitt", inputFileID: ccittID,
      pageFileIDs: [page.pageFileID, nextPage.pageFileID] }, "PDF_STALE_PAGE");
    assert.deepEqual([...files], beforeStale);
    assert.equal(deleteCalls.length, deletesBeforeStale);
    await call(handler, { action: "cancelJob", jobId: "ccitt" });
    console.log("same jobId with old/new PDF pages: PDF_STALE_PAGE, zero deletes");
  } finally {
    fs.readFile = readFile;
  }

  let vectorResult;
  for (const mode of ["vector", "outlined"]) {
    await call(handler, { action: "initJob", jobId: mode });
    const bytes = await pdfWithStaff(mode);
    const input = putInput(mode, bytes);
    const request = { jobId: mode, fileID: input, title: "Cloud OMR fixture" };
    const lazy = await call(handler, { action: "inspect", ...request });
    assert.equal(lazy.mode, mode);
    assert.equal(lazy.pageCount, 2);
    assert.equal(lazy.resultZlibBase64, undefined);
    const inlineJob = mode + "-inline";
    await call(handler, { action: "initJob", jobId: inlineJob });
    const inlineInput = putInput(inlineJob, bytes);
    const inline = await call(handler, {
      action: "inspect", ...request, jobId: inlineJob, fileID: inlineInput, runVectorImmediately: true, keepInput: true,
    });
    assert.ok(files.has(inlineInput));
    await call(handler, { action: "cleanup", fileIDs: [inlineInput] });
    const deferred = await call(handler, { action: "recognizeVector", ...request, mode });
    assert.equal(files.has(input), false);
    vectorResult = inlineResult(inline);
    assertDraft(vectorResult, mode, 1, 13);
    assert.deepEqual(inlineResult(deferred), vectorResult);
    assert.ok(Object.values(vectorResult.noteBoxes).every(({ page }) => page === 1));
    console.log(`${mode}: inspect ${lazy.elapsedMs} ms, inline ${inline.elapsedMs} ms, deferred ${deferred.elapsedMs} ms`);
  }

  const largeResult = { ...vectorResult, payload: randomBytes(560_000).toString("base64") };
  const largeInline = createHandler({ cloud, core: { inspectAndRoutePdf: async () => ({
    mode: "vector", pageCount: 2, result: { ...largeResult, mode: "vector" },
  }) } });
  await call(handler, { action: "initJob", jobId: "large-inline" });
  const inlineID = putInput("large-inline", await pdfWithStaff("vector"));
  blockedUploads.add(`${CLOUD_ROOT}omr-results/${OPENID}/large-inline/result.json`);
  const beforeInlineFailure = [...files];
  const deletesBeforeInlineFailure = deleteCalls.length;
  await call(largeInline, { action: "inspect", jobId: "large-inline", fileID: inlineID,
    runVectorImmediately: true }, "OMR_STORAGE_ERROR");
  assert.equal(files.has(inlineID.replace(/input[.]pdf$/, "manifest.json")), false);
  assert.deepEqual([...files], beforeInlineFailure);
  assert.equal(deleteCalls.length, deletesBeforeInlineFailure);
  await call(handler, { action: "cancelJob", jobId: "large-inline" });
  console.log("immediate vector upload failure: OMR_STORAGE_ERROR, no manifest persisted");

  const large = createHandler({ cloud, core: { recognizeVectorPdf: async () => largeResult } });
  await call(handler, { action: "initJob", jobId: "large" });
  const largeID = putInput("large", Buffer.from("fixture input"));
  blockedDeletes.add(largeID);
  const external = await call(large, { action: "recognizeVector", jobId: "large", fileID: largeID });
  assert.equal(external.resultZlibBase64, undefined);
  assert.equal(external.resultFileID, `${CLOUD_ROOT}omr-results/${OPENID}/large/result.json`);
  assert.deepEqual(JSON.parse(files.get(external.resultFileID)), largeResult);
  assert.deepEqual(external.cleanupPendingFileIDs, [largeID]);
  await call(handler, { action: "cleanup", fileIDs: [largeID] }, "OMR_CLEANUP_FAILED");
  blockedDeletes.clear();
  await call(handler, { action: "cleanup", fileIDs: [largeID] });
  assert.equal(files.has(largeID), false);

  await call(handler, { action: "initJob", jobId: "errors" });
  const notPdfID = putInput("errors", Buffer.from("not a PDF"));
  const request = { jobId: "errors", fileID: notPdfID };
  files.set(notPdfID, Buffer.alloc(50 * 1024 * 1024 + 1));
  await call(handler, { action: 'inspect', ...request }, 'PDF_FILE_TOO_LARGE');
  assert.equal(files.get(notPdfID).length, 50 * 1024 * 1024 + 1);
  files.set(notPdfID, Buffer.from('not a PDF'));
  await call(handler, { action: "inspect", ...request }, "PDF_NOT_PDF");
  files.set(notPdfID, Buffer.from("%PDF-1.7\n%%EOF"));
  await call(handler, { action: "inspect", ...request }, "PDF_INVALID");
  const small = await PDFDocument.create();
  small.addPage();
  files.set(notPdfID, Buffer.from(await small.save()));
  await call(handler, { action: "scanPage", ...request, pageIndex: 1 }, "PDF_PAGE_OUT_OF_RANGE");
  small.context.trailerInfo.Encrypt = small.context.register(small.context.obj({
    Filter: "Standard", V: 1, R: 2, P: -4,
    O: PDFHexString.of("F0".repeat(32)), U: PDFHexString.of("A0".repeat(32)),
  }));
  small.context.trailerInfo.ID = small.context.obj([PDFHexString.of("AB".repeat(16)), PDFHexString.of("AB".repeat(16))]);
  files.set(notPdfID, Buffer.from(await small.save({ useObjectStreams: false })));
  await call(handler, { action: "inspect", ...request }, "PDF_ENCRYPTED");

  for (const unsafe of [
    external.resultFileID,
    `${CLOUD_ROOT}unrelated/omr-tmp/${OPENID}/errors/input.pdf`,
    `${CLOUD_ROOT}omr-tmp/other-singer/errors/input.pdf`,
    `${CLOUD_ROOT}omr-tmp/${OPENID}/errors/../input.pdf`,
    `cloud://other-env.bucket/omr-tmp/${OPENID}/errors/input.pdf`,
  ]) {
    await call(handler, { action: "cleanup", fileIDs: [notPdfID, unsafe] }, "OMR_UNSAFE_FILE_ID");
    assert.ok(files.has(notPdfID));
  }
  await call(handler, { action: "cleanup", fileIDs: [notPdfID] });
  assert.deepEqual([...files.keys()], [external.resultFileID]);
  await call(handler, {
    action: "cleanup", jobId: "different-job", fileIDs: [], resultFileID: external.resultFileID,
  }, "OMR_UNSAFE_FILE_ID");
  await call(handler, { action: "cleanup", jobId: "large", fileIDs: [], resultFileID: external.resultFileID });
  assert.equal(files.size, 0);
  console.log("large result, cleanup retry, error codes and path validation passed");
}

function gate() {
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  return { enter, entered, release, released };
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function testConfiguration() {
  const rules = JSON.parse(await readFile(join(ROOT, "docs/wechat/cloudbase-security-rules.json"), "utf8"));
  assert.deepEqual(rules.database.omr_jobs, { read: false, write: false });
  assert.equal(rules.storage.read, String.raw`auth != null && (/^user-scores\//.test(resource.path) || /^omr-tmp\//.test(resource.path)) && resource.openid == auth.openid`);
  const canRead = new Function("auth", "resource", "return " + rules.storage.read);
  const canWrite = new Function("auth", "resource", "return " + rules.storage.write);
  assert.equal(canRead({ openid: "u1" }, { path: "omr-results/u1/j1/result.json", openid: "u1" }), false);
  assert.equal(canWrite({ openid: "u1" }, { path: "omr-results/u1/j1/result.json", openid: "u1" }), false);
  assert.equal(canRead({ openid: "u1" }, { path: "omr-tmp/u1/j1/input.pdf", openid: "u1" }), true);
  assert.equal(canRead({ openid: "u1" }, { path: "omr-tmp/u1/j1/input.pdf", openid: "u2" }), false);
  assert.equal(canWrite({ openid: "u1" }, { path: "omr-tmp/u1/j1/input.pdf", openid: "u1" }), true);
  assert.equal(canWrite({ openid: "u1" }, { path: "omr-tmp/u1/j1/input.pdf", openid: "u2" }), false);
  const config = JSON.parse(await readFile(join(ROOT, "cloudfunctions/omr-pdf/config.json"), "utf8"));
  assert.deepEqual(config, {
    permissions: { openapi: ["security.msgSecCheck"] }, runtime: "Nodejs16.13", memorySize: 3072, timeout: 60,
    triggers: [{ name: "sweepExpired", type: "timer", config: "0 0 * * * * *" }],
  });
}

async function testJobLifecycle() {
  const { createHandler } = require("../../cloudfunctions/omr-pdf");
  function setup(core, now) {
    const storage = createStorage();
    const { cloud } = storage;
    return { ...storage, handler: createHandler({ cloud, core, now }) };
  }
  const init = (handler, jobId) => call(handler, { action: "initJob", jobId });
  const cancel = (handler, jobId, extraFileIDs) => call(handler, { action: "cancelJob", jobId, extraFileIDs });
  const get = (handler, jobId) => call(handler, { action: "getJob", jobId });
  const vectorResult = { mode: "vector", pageCount: 1, xml: "<score-partwise/>" };
  {
    const { cloud, createCalls, context, handler, jobs } = setup({});
    context.APPID = "wx-foreign";
    await call(handler, { action: "initJob", jobId: "context" }, "OMR_FORBIDDEN_APP");
    context.APPID = APPID;
    await call(createHandler({ cloud, expectedEnv: "different" }), { action: "initJob", jobId: "context" }, "OMR_FORBIDDEN_ENV");
    await call(createHandler({ cloud: { ...cloud, database: () => null } }),
      { action: "initJob", jobId: "context" }, "OMR_DB_UNAVAILABLE");
    const start = await init(createHandler({ cloud, expectedEnv: context.ENV }), "context");
    assert.equal(start.activeCount, 1);
    assert.equal(start.uploadPath, `omr-tmp/${OPENID}/context/input.pdf`);
    assert.equal(createCalls(), 1);
    assert.ok(jobs.get("context").createdAt instanceof Date);
    assert.ok(jobs.get("context").expireAt instanceof Date);
    assert.equal(+jobs.get("context").expireAt, +jobs.get("context").expiresAt + DAY);
    assert.equal(start.expiresAt, jobs.get("context").expiresAt.toISOString());
    const reused = await init(handler, "context");
    assert.equal(reused.expiresAt, start.expiresAt);
    assert.equal(reused.reused, true);
    assert.equal(reused.activeCount, 1);
    await call(handler, { action: "getJob", jobId: "missing" }, "OMR_JOB_NOT_FOUND");
    delete context.OPENID;
    await call(handler, { action: "sweepExpired" }, "OMR_UNAUTHENTICATED");
    await init(createHandler({ cloud: { getWXContext: () => ({ OPENID, APPID }) } }), "memory");
  }
  {
    const { handler, cloud, putInput } = setup({ recognizeVectorPdf: async () => vectorResult });
    await init(handler, "active-0");
    const alternate = createHandler({ cloud });
    const attempts = await Promise.all([1, 2, 3].map((i) =>
      (i % 2 ? alternate : handler)({ action: "initJob", jobId: `active-${i}` })));
    assert.equal(attempts.filter(({ ok }) => ok).length, 2);
    assert.deepEqual(attempts.filter(({ ok }) => !ok).map(({ code }) => code), ["OMR_QUOTA_EXCEEDED"]);
    assert.equal((await init(handler, "active-0")).reused, true);
    await cancel(handler, "active-0");
    await call(handler, { action: "initJob", jobId: "active-0" }, "OMR_JOB_CANCELLED");
    await init(handler, "after-cancel");
    const fileID = putInput("after-cancel", "input");
    await call(handler, { action: "recognizeVector", jobId: "after-cancel", fileID });
    assert.equal((await get(handler, "after-cancel")).status, "completed");
    assert.equal((await get(handler, "after-cancel")).resultFileID, null);
    await call(handler, { action: "initJob", jobId: "after-cancel" }, "OMR_JOB_CONFLICT");
    assert.equal((await init(handler, "after-complete")).activeCount, 3);
  }
  {
    let now = Date.UTC(2026, 0, 1);
    const { handler } = setup({}, () => now);
    for (let i = 0; i < 20; i++) {
      const jobId = `daily-${i}`;
      await init(handler, jobId);
      await cancel(handler, jobId);
    }
    await call(handler, { action: "initJob", jobId: "daily-over" }, "OMR_QUOTA_EXCEEDED");
    now += DAY;
    await init(handler, "daily-over");
  }
  {
    const scanning = gate();
    const core = {
      inspectAndRoutePdf: async () => ({ mode: "scanned", pageCount: 2 }),
      async recognizeScannedPage(_input, pageIndex) {
        if (pageIndex === 1) {
          scanning.enter();
          await scanning.released;
        }
        return { pageIndex, pageBuffer: Buffer.from("page"), carryOut: { time: 4 }, carryChanged: true, wantHeaderNext: false };
      },
    };
    const { context, handler, files, downloadCalls, uploadCalls, putInput, jobs } = setup(core);
    const jobId = "resume";
    await init(handler, jobId);
    const fileID = putInput(jobId, "input");
    const { manifestFileID } = await call(handler, { action: "inspect", jobId, fileID });
    const page = await call(handler, { action: "scanPage", jobId, fileID, pageIndex: 0 });
    const resumed = await get(handler, jobId);
    assert.equal(resumed.mode, "scanned");
    assert.equal(resumed.pageCount, 2);
    assert.equal(resumed.inputFileID, fileID);
    assert.equal(resumed.manifestFileID, manifestFileID);
    assert.deepEqual(resumed.completedPageIndices, [0]);
    assert.deepEqual(resumed.completedPages, [{
      pageIndex: 0, pageFileID: page.pageFileID, bytes: page.bytes, carryOut: page.carryOut,
      carryChanged: true, updatedAt: jobs.get(jobId).completedPages["0"].updatedAt,
    }]);
    assert.deepEqual(new Set(resumed.fileIDs), new Set([fileID, manifestFileID, page.pageFileID]));
    const downloadsBefore = downloadCalls.length;
    context.OPENID = "other-singer";
    for (const action of ["initJob", "inspect", "recognizeVector", "scanPage", "merge", "getJob", "getResult", "cancelJob"]) {
      await call(handler, { action, jobId, fileID, pageIndex: 1, pageFileIDs: [page.pageFileID] }, "OMR_FORBIDDEN_JOB");
    }
    await call(handler, { action: "cleanup", fileIDs: [fileID] }, "OMR_UNSAFE_FILE_ID");
    await call(handler, { action: "cleanup", jobId, fileIDs: [], resultFileID: `${CLOUD_ROOT}omr-results/${OPENID}/${jobId}/result.json` }, "OMR_UNSAFE_FILE_ID");
    assert.equal(downloadCalls.length, downloadsBefore);
    context.OPENID = OPENID;
    const extra = `${CLOUD_ROOT}omr-tmp/${OPENID}/${jobId}/manual.tmp`;
    files.set(extra, Buffer.from("temporary"));
    await call(handler, { action: "cancelJob", jobId, extraFileIDs: [extra.replace("/resume/", "/foreign/")] }, "OMR_UNSAFE_FILE_ID");
    const late = call(handler, { action: "scanPage", jobId, fileID, pageIndex: 1 }, "OMR_JOB_CANCELLED");
    await scanning.entered;
    const uploadsBefore = uploadCalls.length;
    const cancelled = await cancel(handler, jobId, [extra, fileID]);
    assert.equal(cancelled.deletedFileCount, 4);
    assert.deepEqual(cancelled.cleanupPendingFileIDs, []);
    const cancelledRecord = clone(jobs.get(jobId));
    scanning.release();
    await late;
    assert.equal(uploadCalls.length, uploadsBefore);
    assert.deepEqual(jobs.get(jobId), cancelledRecord);
    assert.equal(files.size, 0);
    await call(handler, { action: "merge", jobId, pageFileIDs: [page.pageFileID] }, "OMR_JOB_CANCELLED");
    await call(handler, { action: "getResult", jobId }, "OMR_JOB_CANCELLED");
  }
  {
    const core = {
      inspectAndRoutePdf: async () => ({ mode: "scanned", pageCount: 3 }),
      async recognizeScannedPage(_input, pageIndex) {
        await new Promise(setImmediate);
        return { pageIndex, pageBuffer: Buffer.from("page"), carryOut: {}, carryChanged: false, wantHeaderNext: false };
      },
    };
    const { handler, putInput } = setup(core);
    const jobId = "parallel";
    await init(handler, jobId);
    const fileID = putInput(jobId, "input");
    await call(handler, { action: "inspect", jobId, fileID });
    const pages = await Promise.all([2, 0, 1].map((pageIndex) => call(handler, { action: "scanPage", jobId, fileID, pageIndex })));
    const resumed = await get(handler, jobId);
    assert.deepEqual(resumed.completedPageIndices, [0, 1, 2]);
    assert.ok(pages.every(({ pageFileID }) => resumed.fileIDs.includes(pageFileID)));
  }
  {
    const oversized = { ...vectorResult, payload: randomBytes(560_000).toString("base64") };
    const { context, files, handler, hooks, jobs, putInput } = setup({ recognizeVectorPdf: async () => oversized });
    const jobId = "late-result";
    await init(handler, jobId);
    const fileID = putInput(jobId, "input");
    const uploading = gate();
    hooks.beforeUpload = async () => {
      uploading.enter();
      await uploading.released;
    };
    const late = call(handler, { action: "recognizeVector", jobId, fileID }, "OMR_JOB_CANCELLED");
    await uploading.entered;
    await cancel(handler, jobId);
    const cancelled = clone(jobs.get(jobId));
    uploading.release();
    await late;
    assert.deepEqual(jobs.get(jobId), cancelled);
    assert.equal(files.size, 0);

    hooks.beforeUpload = undefined;
    const resultJob = "result";
    await init(handler, resultJob);
    const input = putInput(resultJob, "input");
    const { resultFileID } = await call(handler, { action: "recognizeVector", jobId: resultJob, fileID: input });
    assert.ok(resultFileID);
    assert.equal((await get(handler, resultJob)).resultFileID, resultFileID);
    context.OPENID = "other-singer";
    await call(handler, { action: "getResult", jobId: resultJob, resultFileID }, "OMR_FORBIDDEN_JOB");
    context.OPENID = OPENID;
    await call(handler, { action: "getResult", jobId: resultJob, resultFileID: resultFileID.replace("/result/", "/foreign/") }, "OMR_UNSAFE_FILE_ID");
    await call(handler, { action: "getResult", jobId: resultJob, resultFileID: resultFileID.replace(".bucket", ".other") }, "OMR_UNSAFE_FILE_ID");
    const first = await call(handler, { action: "getResult", jobId: resultJob });
    assert.equal(first.resultFileID, resultFileID);
    assert.equal(first.chunked, true);
    assert.equal(first.chunkIndex, 0);
    assert.ok(first.resultZlibBase64.length <= 700_000);

    // The transport also supports single-chunk responses and arbitrary base64 slice boundaries.
    files.set(resultFileID, Buffer.from(JSON.stringify(vectorResult)));
    const single = await call(handler, { action: "getResult", jobId: resultJob, resultFileID });
    assert.equal(single.chunked, false);
    assert.equal(single.totalChunks, 1);
    assert.deepEqual(JSON.parse(inflateSync(Buffer.from(single.resultZlibBase64, "base64"))), vectorResult);
    const request = { action: "getResult", jobId: resultJob, resultFileID, chunkSize: 17 };
    const part = await call(handler, request);
    assert.ok(part.totalChunks > 1);
    assert.equal(part.chunked, true);
    const chunks = [part.resultZlibBase64];
    for (let chunkIndex = 1; chunkIndex < part.totalChunks; chunkIndex++) {
      const next = await call(handler, { ...request, chunkIndex });
      assert.equal(next.chunkIndex, chunkIndex);
      assert.equal(next.totalChunks, part.totalChunks);
      chunks.push(next.resultZlibBase64);
    }
    const encoded = chunks.join("");
    assert.equal(encoded.length, part.totalLength);
    assert.deepEqual(JSON.parse(inflateSync(Buffer.from(encoded, "base64"))), vectorResult);
    await call(handler, { ...request, chunkIndex: part.totalChunks }, "OMR_BAD_REQUEST");
    await cancel(handler, resultJob);
    assert.equal(files.size, 0);
  }
  {
    // Late merge writeback (both inline and oversized omr-results upload) must be rejected after cancelJob.
    const merging = gate();
    let pauseOnMerge = true;
    const core = {
      inspectAndRoutePdf: async () => ({ mode: "scanned", pageCount: 1 }),
      scannedPdfPageCount: async () => {
        if (pauseOnMerge) {
          merging.enter();
          await merging.released;
        }
        return 1;
      },
      recognizeScannedPage: async (_input, pageIndex) => ({
        pageIndex, pageBuffer: Buffer.from("page"), carryOut: {}, carryChanged: false, wantHeaderNext: false,
      }),
      mergeScannedPages: (_pages, { title }) => ({
        mode: "scanned", pageCount: 1, title, payload: "ok",
      }),
    };
    const { handler, files, jobs, hooks, putInput, blockedDeletes } = setup(core);
    const inlineJob = "late-merge-inline";
    await init(handler, inlineJob);
    const inlineInput = putInput(inlineJob, "input");
    await call(handler, { action: "inspect", jobId: inlineJob, fileID: inlineInput });
    const p0 = await call(handler, { action: "scanPage", jobId: inlineJob, fileID: inlineInput, pageIndex: 0 });
    const lateInlineMerge = call(handler, { action: "merge", jobId: inlineJob, inputFileID: inlineInput, pageFileIDs: [p0.pageFileID], title: "inline" }, "OMR_JOB_CANCELLED");
    await merging.entered;
    await cancel(handler, inlineJob);
    const inlineCancelled = clone(jobs.get(inlineJob));
    merging.release();
    await lateInlineMerge;
    assert.deepEqual(jobs.get(inlineJob), inlineCancelled);
    assert.equal(files.size, 0);

    // Oversized merge upload race: cancelJob during result.json upload cleans up uploaded blob.
    pauseOnMerge = false;
    const mergingLarge = gate();
    core.mergeScannedPages = () => ({ mode: "scanned", pageCount: 1, payload: randomBytes(560_000).toString("base64") });
    hooks.beforeUpload = async (id) => {
      if (id.includes("/omr-results/")) {
        mergingLarge.enter();
        await mergingLarge.released;
      }
    };
    const largeMergeJob = "late-merge-result";
    await init(handler, largeMergeJob);
    const largeInput = putInput(largeMergeJob, "input");
    await call(handler, { action: "inspect", jobId: largeMergeJob, fileID: largeInput });
    const pLarge = await call(handler, { action: "scanPage", jobId: largeMergeJob, fileID: largeInput, pageIndex: 0 });
    const lateLargeMerge = call(handler, { action: "merge", jobId: largeMergeJob, inputFileID: largeInput, pageFileIDs: [pLarge.pageFileID] }, "OMR_JOB_CANCELLED");
    await mergingLarge.entered;
    const expectedResultID = `${CLOUD_ROOT}omr-results/${OPENID}/${largeMergeJob}/result.json`;
    blockedDeletes.add(expectedResultID);
    await cancel(handler, largeMergeJob);
    mergingLarge.release();
    await lateLargeMerge;
    assert.equal(jobs.get(largeMergeJob).status, "cancelled");
    assert.ok(jobs.get(largeMergeJob).pendingDeletes.includes(expectedResultID));
    assert.ok(files.has(expectedResultID));
    blockedDeletes.clear();
    await cancel(handler, largeMergeJob);
    assert.equal(files.has(expectedResultID), false);
    assert.deepEqual(jobs.get(largeMergeJob).pendingDeletes, []);
  }
  {
    let now = Date.UTC(2026, 0, 1);
    const { cloud, handler, context, putInput, files, jobs, blockedDeletes } = setup({
      inspectAndRoutePdf: async () => ({ mode: "scanned", pageCount: 1 }),
      recognizeVectorPdf: async () => ({ mode: "vector", pageCount: 1, payload: randomBytes(560_000).toString("base64") }),
    }, () => now);
    const add = async (jobId, openid) => {
      context.OPENID = openid;
      await init(handler, jobId);
      const input = putInput(jobId, "input", openid);
      const { manifestFileID } = await call(handler, { action: "inspect", jobId, fileID: input });
      return [input, manifestFileID];
    };
    const mine = await add("expired", OPENID);
    const theirs = await add("timer", "other-singer");
    now += DAY;
    const active = await add("active", OPENID);
    await call(handler, { action: "inspect", jobId: "expired", fileID: mine[0] }, "OMR_JOB_EXPIRED");
    assert.equal((await get(handler, "expired")).expired, true);
    const dryRun = await call(handler, { action: "sweepExpired", dryRun: true });
    assert.equal(dryRun.sweptJobs, 1);
    assert.equal(dryRun.deletedFiles, 0);
    assert.ok(mine.every((id) => files.has(id)));
    blockedDeletes.add(mine[0]);
    const failed = await call(handler, { action: "sweepExpired" });
    assert.equal(failed.failedJobs, 1);
    assert.deepEqual(failed.pendingDeletes, [mine[0]]);
    assert.deepEqual(jobs.get("expired").pendingDeletes, [mine[0]]);
    blockedDeletes.clear();
    const manual = await call(handler, { action: "sweepExpired" });
    assert.equal(manual.sweptJobs, 1);
    assert.ok(!jobs.has("expired") && jobs.has("timer"));
    assert.ok(theirs.every((id) => files.has(id)));
    // A caller-supplied timer event cannot trigger a global sweep from a user's context.
    await call(handler, { Type: "Timer" });
    assert.ok(jobs.has("timer"));
    delete context.OPENID;
    delete context.APPID;
    const timer = await call(handler, { Type: "Timer", TriggerName: "sweepExpired" });
    assert.equal(timer.sweptJobs, 1);
    assert.equal(timer.deletedFiles, 2);
    assert.ok(!jobs.has("timer") && jobs.has("active"));
    assert.deepEqual([...files.keys()], active);

    // Completed job with both omr-tmp/ (some already missing) and omr-results/ blobs swept idempotently.
    context.OPENID = OPENID;
    context.APPID = APPID;
    await init(handler, "completed-result");
    const completedInput = putInput("completed-result", "input");
    const { resultFileID } = await call(handler, { action: "recognizeVector", jobId: "completed-result", fileID: completedInput });
    assert.ok(resultFileID && resultFileID.includes("/omr-results/"));
    assert.ok(files.has(resultFileID));
    const orphanTmp = `${CLOUD_ROOT}omr-tmp/${OPENID}/completed-result/orphan.tmp`;
    files.set(orphanTmp, Buffer.from("orphan"));
    jobs.get("completed-result").fileIDs.push(orphanTmp);
    // Simulate missing inputFileID and non-existent STORAGE_FILE_NONEXIST response.
    const origDelete = cloud.deleteFile;
    cloud.deleteFile = async ({ fileList }) => {
      const res = await origDelete({ fileList });
      return {
        fileList: res.fileList.map((entry) => entry.fileID === completedInput
          ? { fileID: entry.fileID, status: -1, errMsg: "STORAGE_FILE_NONEXIST" }
          : entry),
      };
    };
    now += DAY;
    const sweptCompleted = await call(handler, { action: "sweepExpired" });
    assert.equal(sweptCompleted.sweptJobs, 2); // "active" + "completed-result"
    assert.equal(sweptCompleted.failedJobs, 0);
    assert.equal(files.has(resultFileID), false);
    assert.equal(files.has(orphanTmp), false);
    assert.equal(jobs.has("completed-result"), false);
  }
  {
    const { handler, moderationCalls } = setup({});
    const action = "probeMsgSecCheck";
    const pass = await call(handler, { action, content: "hello", openid: "untrusted" });
    assert.deepEqual([pass.errCode, pass.errMsg, pass.suggest, pass.label], [0, "ok", "pass", 100]);
    assert.deepEqual(pass.raw, { errCode: 0, errMsg: "ok", result: { suggest: "pass", label: 100 } });
    assert.deepEqual(moderationCalls[0], { openid: OPENID, version: 2, scene: 2, content: "hello" });
    const risky = await call(handler, { action, scene: 3, content: "risky" });
    assert.deepEqual([risky.errCode, risky.errMsg, risky.suggest, risky.label], [0, "ok", "risky", 100]);
    assert.equal(moderationCalls[1].scene, 3);
    const error = await call(handler, { action, content: "sdk error" }, "OMR_MODERATION_PROBE_ERROR");
    assert.deepEqual([error.errCode, error.errMsg, error.message], [47001, "invalid schema", "invalid schema"]);
    assert.deepEqual(error.rawError, { name: "TypeError", message: "v2 schema rejected", errCode: 47001, errMsg: "invalid schema" });
    await call(handler, { action, content: " " }, "OMR_BAD_REQUEST");
    assert.equal(moderationCalls.length, 3);
  }
  console.log("Job lifecycle, ownership, quotas, cancellation, result chunks, sweeps and moderation passed");
}

async function run() {
  if (process.argv.includes("--require-node16") || process.versions.node.startsWith("16.")) {
    assert.equal(process.version, "v16.13.2");
  }
  const start = performance.now();
  await testConfiguration();
  await testJobLifecycle();
  const deployDir = join(ROOT, "cloudfunctions/omr-pdf");
  if (!await exists(join(deployDir, "lib/omr-core.cjs")) || !await exists(join(deployDir, "lib/pdfjs-bundle.cjs"))) {
    console.log("SKIP deployment integration checks (generated OMR bundles absent)");
    return;
  }
  loadDeploymentDependencies();
  const temp = await mkdtemp(join(tmpdir(), "omr-cloud-node16-"));
  try {
    await copyDeployFiles(deployDir, temp);
    await testDeployment(temp);
    console.log(`PASS: ${(performance.now() - start).toFixed(1)} ms; peak RSS ${process.resourceUsage().maxRSS} KiB`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error.stack);
  process.exitCode = 1;
});
