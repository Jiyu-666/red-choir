const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const FIXTURE = fs.readFileSync(path.join(ROOT, 'tests', 'choir', 'fixtures', 'satb.musicxml'), 'utf8');

const { songFromMusicXml, confirmMapping } = require(path.join(MP, 'utils', 'songmodel.js'));
const {
  listSongs,
  getSong,
  putSong,
  confirmSongRights,
  normalizeSongRights,
  checkSongExportRights,
  canExportVectorPdf,
  canForwardAndBackup,
  STORAGE_LIMIT,
} = require(path.join(MP, 'utils', 'songstore.js'));

function createMockWx() {
  const storage = new Map();
  const files = new Map();
  const navCalls = [];
  const fsMock = {
    mkdirSync() {},
    writeFileSync(p, data) {
      files.set(p, String(data));
    },
    readFileSync(p) {
      if (!files.has(p)) throw new Error('ENOENT: ' + p);
      return files.get(p);
    },
    unlinkSync(p) {
      files.delete(p);
    },
  };
  const wxStub = {
    env: { USER_DATA_PATH: '/mock/user' },
    getStorageSync(key) {
      return storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : '';
    },
    setStorageSync(key, val) {
      storage.set(key, JSON.parse(JSON.stringify(val)));
    },
    removeStorageSync(key) {
      storage.delete(key);
    },
    getFileSystemManager() {
      return fsMock;
    },
    navigateTo(opts) {
      navCalls.push(opts);
    },
  };
  return { storage, files, navCalls, wxStub };
}

function makeConfirmedModel(suffix = '') {
  const model = songFromMusicXml(FIXTURE + suffix, { fallbackTitle: '测试曲' });
  const bindings = ['S', 'A', 'T', 'B'].map((role) => {
    const lane = model.lanes.find((l) => l.partId === role);
    return { ...lane, role, name: role, confirmed: true };
  });
  return confirmMapping(model, bindings);
}

test('pre-v1.0 legacy imp-* songs lacking rights migrate fail-closed on getSong and listSongs', () => {
  const prevWx = global.wx;
  const { storage, files, wxStub } = createMockWx();
  global.wx = wxStub;
  try {
    const inlineModel = makeConfirmedModel();
    const fileModel = makeConfirmedModel('\n<!-- file -->');
    // Simulate pre-v1.0 records written directly without rights
    storage.set('song:' + inlineModel.id, { fileBacked: false, model: inlineModel });
    const filePath = '/mock/user/songs/' + fileModel.id + '.json';
    files.set(filePath, JSON.stringify(fileModel));
    storage.set('song:' + fileModel.id, { fileBacked: true, path: filePath });
    storage.set('songs:index', [inlineModel.id, fileModel.id]);

    const expectedFailClosed = {
      licenseSource: 'user_imported',
      visibility: 'private_local',
      allowForwardAndBackup: false,
      allowVectorPdfExport: false,
      choirId: null,
      ownerOpenId: null,
      contentStatus: 'active',
      rightsConfirmedByUser: false,
    };

    const loadedInline = getSong(inlineModel.id);
    const loadedFile = getSong(fileModel.id);
    assert.deepEqual(loadedInline.rights, expectedFailClosed);
    assert.deepEqual(loadedFile.rights, expectedFailClosed);
    assert.equal(loadedInline.revision, inlineModel.revision);
    assert.deepEqual(loadedInline.mapping, inlineModel.mapping);
    assert.equal(canExportVectorPdf(loadedInline), false);
    assert.equal(canForwardAndBackup(loadedInline), false);

    const all = listSongs();
    assert.equal(all.length, 2);
    for (const song of all) {
      assert.deepEqual(song.rights, expectedFailClosed);
    }
  } finally {
    global.wx = prevWx;
  }
});

test('putSong preserves existing model fields and handles explicit rights & private_rehearsal hard block', () => {
  const prevWx = global.wx;
  const { wxStub } = createMockWx();
  global.wx = wxStub;
  try {
    const base = makeConfirmedModel();
    putSong(base);
    const unconfirmed = getSong(base.id);
    assert.equal(unconfirmed.title, base.title);
    assert.equal(unconfirmed.source, base.source);
    assert.equal(unconfirmed.xml, base.xml);
    assert.equal(unconfirmed.revision, base.revision);
    assert.deepEqual(unconfirmed.lanes, base.lanes);
    assert.deepEqual(unconfirmed.mapping, base.mapping);
    assert.deepEqual(unconfirmed.meta, base.meta);
    assert.equal(unconfirmed.rights.allowForwardAndBackup, false);
    assert.equal(unconfirmed.rights.allowVectorPdfExport, false);
    assert.equal(unconfirmed.rights.rightsConfirmedByUser, false);

    // Explicit rightsConfirmedByUser: true defaults allowForwardAndBackup=false, allowVectorPdfExport=true
    const confirmedImport = makeConfirmedModel('\n<!-- confirmed -->');
    putSong({ ...confirmedImport, rights: { rightsConfirmedByUser: true } });
    const loadedConfirmed = getSong(confirmedImport.id);
    assert.equal(loadedConfirmed.rights.licenseSource, 'user_imported');
    assert.equal(loadedConfirmed.rights.visibility, 'private_local');
    assert.equal(loadedConfirmed.rights.allowForwardAndBackup, false);
    assert.equal(loadedConfirmed.rights.allowVectorPdfExport, true);
    assert.equal(loadedConfirmed.rights.rightsConfirmedByUser, true);
    assert.equal(canExportVectorPdf(loadedConfirmed), true);
    assert.equal(canForwardAndBackup(loadedConfirmed), false);

    // Choir authorized explicit rights are preserved
    const choirSong = makeConfirmedModel('\n<!-- choir -->');
    putSong({
      ...choirSong,
      rights: {
        licenseSource: 'choir_authorized',
        visibility: 'choir_only',
        allowForwardAndBackup: false,
        allowVectorPdfExport: true,
        choirId: 'choir-42',
        ownerOpenId: 'openid-leader',
        contentStatus: 'active',
        rightsConfirmedByUser: true,
      },
    });
    assert.deepEqual(getSong(choirSong.id).rights, {
      licenseSource: 'choir_authorized',
      visibility: 'choir_only',
      allowForwardAndBackup: false,
      allowVectorPdfExport: true,
      choirId: 'choir-42',
      ownerOpenId: 'openid-leader',
      contentStatus: 'active',
      rightsConfirmedByUser: true,
    });

    // private_rehearsal always forces both exits false
    const rehearsal = makeConfirmedModel('\n<!-- rehearsal -->');
    putSong({
      ...rehearsal,
      rights: {
        licenseSource: 'private_rehearsal',
        visibility: 'public_curated',
        allowForwardAndBackup: true,
        allowVectorPdfExport: true,
        rightsConfirmedByUser: true,
      },
    });
    const loadedRehearsal = getSong(rehearsal.id);
    assert.equal(loadedRehearsal.rights.licenseSource, 'private_rehearsal');
    assert.equal(loadedRehearsal.rights.visibility, 'private_local');
    assert.equal(loadedRehearsal.rights.allowForwardAndBackup, false);
    assert.equal(loadedRehearsal.rights.allowVectorPdfExport, false);
    assert.equal(canExportVectorPdf(loadedRehearsal), false);
    assert.equal(canForwardAndBackup(loadedRehearsal), false);
  } finally {
    global.wx = prevWx;
  }
});

test('confirmSongRights updates legacy song rights, preserves large/fileBacked models, and blocks private_rehearsal', () => {
  const prevWx = global.wx;
  const { storage, files, wxStub } = createMockWx();
  global.wx = wxStub;
  try {
    const padding = ' '.repeat(STORAGE_LIMIT + 1024);
    const largeLegacy = makeConfirmedModel('\n<!-- ' + padding + ' -->');
    const filePath = '/mock/user/songs/' + largeLegacy.id + '.json';
    files.set(filePath, JSON.stringify(largeLegacy));
    storage.set('song:' + largeLegacy.id, { fileBacked: true, path: filePath });
    storage.set('songs:index', [largeLegacy.id]);

    assert.equal(getSong(largeLegacy.id).rights.allowVectorPdfExport, false);
    const updated = confirmSongRights(largeLegacy.id, {
      allowForwardAndBackup: true,
      allowVectorPdfExport: true,
    });
    assert.equal(updated.rights.rightsConfirmedByUser, true);
    assert.equal(updated.rights.allowForwardAndBackup, true);
    assert.equal(updated.rights.allowVectorPdfExport, true);
    assert.equal(canExportVectorPdf(updated), true);
    assert.equal(canForwardAndBackup(updated), true);
    assert.equal(getSong(largeLegacy.id).xml, largeLegacy.xml);

    assert.throws(() => confirmSongRights('imp-missing', { allowVectorPdfExport: true }), { code: 'SONG_NOT_FOUND' });

    // Confirming with private_rehearsal stays fail-closed
    const locked = confirmSongRights(largeLegacy.id, {
      licenseSource: 'private_rehearsal',
      allowForwardAndBackup: true,
      allowVectorPdfExport: true,
    });
    assert.equal(locked.rights.allowForwardAndBackup, false);
    assert.equal(locked.rights.allowVectorPdfExport, false);
  } finally {
    global.wx = prevWx;
  }
});

test('normalizeSongRights handles built-in demos and revoked content statuses', () => {
  const jasmine = normalizeSongRights({ id: 'demo-jasmine-flower' });
  assert.equal(jasmine.licenseSource, 'public_domain');
  assert.equal(jasmine.visibility, 'public_curated');
  assert.equal(jasmine.allowForwardAndBackup, true);
  assert.equal(jasmine.allowVectorPdfExport, true);

  const warmup = normalizeSongRights({ id: 'demo-satb-warmup' });
  assert.equal(warmup.licenseSource, 'original_cc0');
  assert.equal(warmup.allowVectorPdfExport, true);

  const revoked = checkSongExportRights({
    id: 'imp-revoked',
    rights: {
      licenseSource: 'user_imported',
      visibility: 'private_local',
      allowForwardAndBackup: true,
      allowVectorPdfExport: true,
      contentStatus: 'takedown',
      rightsConfirmedByUser: true,
    },
  });
  assert.equal(revoked.allowed, false);
  assert.equal(revoked.reason, 'RIGHTS_REVOKED');
});

test('about page shows calibration status, local valid session count, and navigates to calibration page', () => {
  const prevWx = global.wx;
  const prevPage = global.Page;
  const prevGetApp = global.getApp;
  const { storage, navCalls, wxStub } = createMockWx();
  global.wx = wxStub;
  global.getApp = () => ({ globalData: { branding: require(path.join(MP, 'config', 'branding.js')) } });

  let captured = null;
  global.Page = (cfg) => { captured = cfg; };
  try {
    const aboutPath = path.join(MP, 'pages', 'about', 'about.js');
    delete require.cache[require.resolve(aboutPath)];
    require(aboutPath);
    const page = Object.create(captured);
    page.data = JSON.parse(JSON.stringify(captured.data));
    page.setData = function setData(patch) { Object.assign(this.data, patch); };

    page.onLoad();
    assert.equal(page.data.calibrated, false);
    assert.equal(page.data.calibrationStatusText, '未校准');
    assert.equal(page.data.validSessionCount, 0);

    storage.set('dolce_latency_cal_v1', {
      version: 1,
      seconds: 0.042,
      ms: 42,
      calibrated: true,
      method: 'loopback',
      updatedAt: 1733470000000,
    });
    storage.set('dolce_practice_history_v1', [
      { id: 'ph-1', scorePercent: 88 },
      { id: 'ph-2', scorePercent: 93 },
    ]);
    page.onShow();
    assert.equal(page.data.calibrated, true);
    assert.equal(page.data.calibrationStatusText, '已校准 42 ms');
    assert.equal(page.data.validSessionCount, 2);

    page.handleOpenCalibration();
    assert.equal(navCalls.length, 1);
    assert.equal(navCalls[0].url, '/subpackages/practice/calibration/calibration');

    const wxml = fs.readFileSync(path.join(MP, 'pages', 'about', 'about.wxml'), 'utf8');
    assert.match(wxml, /耳机延迟校准/);
    assert.match(wxml, /calibrationStatusText/);
    assert.match(wxml, /validSessionCount/);
  } finally {
    global.wx = prevWx;
    global.Page = prevPage;
    global.getApp = prevGetApp;
  }
});


test('getSong normalized rights are accepted by cloud-library buildSafeUserScorePayload without leaking rights to wire', () => {
  const prevWx = global.wx;
  const { wxStub } = createMockWx();
  global.wx = wxStub;
  try {
    const { buildSafeUserScorePayload } = require(path.join(MP, 'utils', 'cloud-library.js'));
    const model = makeConfirmedModel();
    putSong(model);
    const loaded = getSong(model.id);
    assert.ok(loaded.rights && typeof loaded.rights === 'object');
    const safe = buildSafeUserScorePayload(loaded);
    assert.equal(safe.localId, model.id);
    assert.equal('rights' in safe, false);
  } finally {
    global.wx = prevWx;
  }
});
