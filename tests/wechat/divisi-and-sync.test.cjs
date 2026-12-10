const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const MP = path.join(ROOT, "miniprogram");
const { songFromMusicXml } = require(path.join(MP, "utils", "songmodel.js"));
const { buildImportedPlan, roleDivisiInfo } = require(path.join(MP, "utils", "songplan.js"));
const { buildFullScoreSource, buildScoreData } = require(path.join(MP, "subpackages", "score", "utils", "scoredata.js"));
const { layoutFullScore } = require(path.join(MP, "subpackages", "score", "utils", "scorelayout.js"));
const { suggestBindings, isPianoName } = require(path.join(MP, "utils", "mapping-suggest.js"));
const { loadScoreDoc } = require(path.join(MP, "vendor", "score.js"));

const ATTRS = `<attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>`;
const TREBLE = `<attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>`;

function divisiSatbXml() {
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="S"><part-name>Soprano</part-name></score-part>
  <score-part id="A"><part-name>Alto</part-name></score-part>
  <score-part id="T"><part-name>Tenor</part-name></score-part>
  <score-part id="B"><part-name>Bass</part-name></score-part>
</part-list>
<part id="S">
  <measure number="1">${TREBLE}<note><pitch><step>C</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
  <measure number="2"><note><pitch><step>D</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
  <measure number="3"><note><pitch><step>E</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
</part>
<part id="A">
  <measure number="1">${TREBLE}<note><pitch><step>G</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
  <measure number="2"><note><pitch><step>A</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
  <measure number="3"><note><pitch><step>G</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
</part>
<part id="T">
  <measure number="1">${TREBLE}<note><pitch><step>E</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
  <measure number="2"><note><pitch><step>F</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
  <measure number="3"><note><pitch><step>E</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note></measure>
</part>
<part id="B">
  <measure number="1">${ATTRS}
    <note><pitch><step>C</step><octave>3</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>
  </measure>
  <measure number="2">
    <note><pitch><step>B</step><octave>3</octave></pitch><duration>48</duration><voice>1</voice><type>half</type></note>
    <note><pitch><step>A</step><octave>3</octave></pitch><duration>48</duration><voice>1</voice><type>half</type></note>
    <backup><duration>96</duration></backup>
    <forward><duration>48</duration></forward>
    <note><pitch><step>D</step><octave>3</octave></pitch><duration>48</duration><voice>2</voice><type>half</type></note>
  </measure>
  <measure number="3">
    <note><pitch><step>C</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type></note>
    <backup><duration>96</duration></backup>
    <note><pitch><step>G</step><octave>3</octave></pitch><duration>96</duration><voice>2</voice><type>whole</type></note>
    <note><chord/><pitch><step>C</step><octave>3</octave></pitch><duration>96</duration><voice>2</voice><type>whole</type></note>
  </measure>
</part>
</score-partwise>`;
}

test("divisi voice 2 plan falls back to voice 1 on unison/forward gaps and picks lowest note on 3-way split", () => {
  const model = songFromMusicXml(divisiSatbXml(), { fallbackTitle: "Divisi Test" });
  model.mapping = {
    version: 1,
    revision: model.revision,
    bindings: ["S", "A", "T", "B"].map((r) => ({ role: r, name: r, partId: r, staff: 1, voice: 1, confirmed: true })),
  };
  model.meta.reviewStatus = "confirmed";

  const info = roleDivisiInfo(loadScoreDoc(model.xml), model.mapping);
  assert.deepEqual(info, { S: false, A: false, T: false, B: true });

  const planB1 = buildImportedPlan(model, "B", 1, { subVoice: 1 });
  const planB2 = buildImportedPlan(model, "B", 1, { subVoice: 2 });
  assert.equal(planB1.subVoice, 1);
  assert.equal(planB2.subVoice, 2);
  // m1 unison C3(48); m2 first half unison B3(59), second half split A3(57) vs D3(50); m3 split C4(60) vs G3+C3 -> C3(48)
  assert.deepEqual(planB1.notes.map((n) => n.pitch), [48, 59, 57, 60]);
  assert.deepEqual(planB2.notes.map((n) => n.pitch), [48, 59, 50, 48]);

  const full = buildFullScoreSource(model.id, { partScope: "choir" }, model);
  assert.equal(full.hasDivisi, true);
  assert.equal(full.hasExtraParts, true);
  // Visual choirDoc preserves voice 2 notes on Bass staff
  const bassM2 = full.doc.songs[0].parts[3].measures[1];
  assert.ok(bassM2.elements.some((e) => e.kind === "chord" && e.voice === 2), "visual choirDoc must keep voice 2");

  const lay1 = layoutFullScore(full, { view: "mixed", viewportWidth: 360, pageMode: "scroll" });
  const lay2 = layoutFullScore(full, { view: "mixed", viewportWidth: 360, pageMode: "scroll", subVoices: { B: 2 } });
  assert.equal(lay1.violations.length, 0);
  assert.equal(lay1.jianpuOverlaps.length, 0);
  assert.equal(lay2.violations.length, 0);
  assert.equal(lay2.jianpuOverlaps.length, 0);

  const sd2 = buildScoreData(model.id, { subVoices: { B: 2 } }, model);
  assert.deepEqual(sd2.roles[3].notes.map((n) => n.pitch), [48, 59, 50, 48]);
});

test("mapping-suggest excludes single-letter P piano and grand-staff piano with stray watermark lyrics", () => {
  assert.equal(isPianoName("P"), true);
  assert.equal(isPianoName("p."), true);
  assert.equal(isPianoName("P1"), false);

  const lyricBars = (n, text) => Array.from({ length: n }, (_, i) =>
    `<measure number="${i + 1}">${i === 0 ? TREBLE : ""}<note><pitch><step>C</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>whole</type>${text ? `<lyric number="1"><text>${text}</text></lyric>` : ""}</note></measure>`
  ).join("");
  const grandPianoBars = (n) => Array.from({ length: n }, (_, i) =>
    `<measure number="${i + 1}">${i === 0 ? "<attributes><divisions>24</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number=\"1\"><sign>G</sign><line>2</line></clef><clef number=\"2\"><sign>F</sign><line>4</line></clef></attributes>" : ""}`
    + `<note><pitch><step>C</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><staff>1</staff><type>whole</type>${i < 3 ? "<lyric number=\"1\"><text>水印</text></lyric>" : ""}</note>`
    + `<backup><duration>96</duration></backup>`
    + `<note><pitch><step>C</step><octave>3</octave></pitch><duration>96</duration><voice>5</voice><staff>2</staff><type>whole</type></note></measure>`
  ).join("");

  const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0">
<part-list>
  <score-part id="P1"><part-name>P1</part-name></score-part>
  <score-part id="P2"><part-name>P2</part-name></score-part>
  <score-part id="P3"><part-name>P3</part-name></score-part>
  <score-part id="P4"><part-name>P4</part-name></score-part>
  <score-part id="P5"><part-name>P5</part-name></score-part>
</part-list>
<part id="P1">${lyricBars(20, "啊")}</part>
<part id="P2">${lyricBars(20, "啊")}</part>
<part id="P3">${lyricBars(20, "啊")}</part>
<part id="P4">${lyricBars(20, "啊")}</part>
<part id="P5">${grandPianoBars(20)}</part>
</score-partwise>`;

  const res = suggestBindings(loadScoreDoc(xml));
  assert.equal(res.structure, "ok");
  assert.deepEqual(res.pianoPartIds, ["P5"]);
  assert.deepEqual(res.suggestions.map((s) => s.lane?.partId), ["P1", "P2", "P3", "P4"]);
});

test("select page flags stale local choir scores when cloud version or revision advances", () => {
  const branding = require(path.join(MP, "config", "branding.js"));
  const cloudLibrary = require(path.join(MP, "utils", "cloud-library.js"));
  const storage = new Map();
  global.wx = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ""),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    setNavigationBarTitle: () => {},
  };
  global.getApp = () => ({ globalData: { branding } });
  let cfg = null;
  global.Page = (c) => { cfg = c; };
  const file = path.join(MP, "pages", "select", "select.js");
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.create(cfg);
  page.data = JSON.parse(JSON.stringify(cfg.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };

  const choirId = "choir-test";
  const scoreId = "rehearsal-cz";
  const localId = cloudLibrary.choirScoreLocalId(choirId, scoreId);
  const localSongs = [{
    id: localId, title: "七律·长征", revision: "rev-v1", cloudVersion: 1,
    subtitle: "52 小节", isChoir: true, choirId, isCloudOnly: false,
  }];
  const cloudScores = [{
    scoreId, title: "七律·长征", revision: "rev-v2", version: 2,
  }];
  const merged = page.mergeChoirScores(localSongs, { choirId }, cloudScores, branding.select);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].needsSync, true);
  assert.equal(merged[0].cloudVersion, 2);

  const upToDate = page.mergeChoirScores(
    [{ ...localSongs[0], revision: "rev-v2", cloudVersion: 2 }],
    { choirId },
    cloudScores,
    branding.select,
  );
  assert.equal(upToDate[0].needsSync, false);
});

test("bass F-clef vocal part shifts +1 octave in jianpu while piano left hand stays unshifted, and pure jianpu view lays out cleanly", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id="S"><part-name>S</part-name></score-part>
    <score-part id="B"><part-name>B</part-name></score-part>
    <score-part id="Pno"><part-name>P</part-name></score-part>
  </part-list>
  <part id="S"><measure number="1">
    <attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
    <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>
  </measure></part>
  <part id="B"><measure number="1">
    <attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>
    <note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>half</type></note>
    <note><pitch><step>G</step><octave>2</octave></pitch><duration>2</duration><voice>1</voice><type>half</type></note>
    <backup><duration>4</duration></backup>
    <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>whole</type></note>
  </measure></part>
  <part id="Pno"><measure number="1">
    <attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>
    <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type><staff>1</staff></note>
    <backup><duration>4</duration></backup>
    <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
  </measure></part>
</score-partwise>`;
  const doc = loadScoreDoc(xml);
  const bass = doc.songs[0].parts.find((pt) => pt.id === "B");
  const bassNotes = bass.measures[0].elements.filter((e) => e.kind === "chord").flatMap((e) => e.notes);
  assert.deepEqual(
    bassNotes.map((n) => [n.pitch.step + n.pitch.octave, n.degree.number, n.degree.octaveShift]),
    [["C4", 1, 1], ["G2", 5, -1], ["C3", 1, 0]],
  );
  const pno = doc.songs[0].parts.find((pt) => pt.id === "Pno");
  const pnoLh = pno.measures[0].elements.find((e) => e.kind === "chord" && e.staff === 2).notes[0];
  assert.equal(pnoLh.degree.octaveShift, -1, "multi-staff piano left hand stays unshifted");

  const layoutCore = require("../../miniprogram/subpackages/score/layout.js");
  const jp = layoutCore.layoutChoirPages({ doc, view: "jianpu", widthPt: 375, heightPt: null, solfegeMode: "movable" });
  assert.equal(jp.view, "jianpu");
  assert.equal(jp.overlaps.length, 0);
  assert.equal(jp.jianpuOverlaps.length, 0);
  assert.equal(jp.score.parts.length, 2, "pure jianpu hides grand-staff piano");
  assert.ok(jp.noteHitTargets.flat().length >= 4, "pure jianpu emits tappable targets for both voices");
});

test('versioned update announcement pops once per release on select page and can be reopened', () => {
  const changelogPath = path.join(ROOT, 'miniprogram', 'utils', 'changelog.js');
  const selectPath = path.join(ROOT, 'miniprogram', 'pages', 'select', 'select.js');
  const storage = new Map();
  // Simulate a user who already saw old v1.0.0
  storage.set('dolce_changelog_seen_v1', { version: '1.0.0', seenAt: 1000 });

  const prevWx = global.wx;
  const prevPage = global.Page;
  const prevGetApp = global.getApp;
  let capturedDef = null;

  global.wx = {
    getStorageSync: (k) => storage.get(k),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    getAppBaseInfo: () => ({ language: 'zh_CN' }),
    showModal: () => {},
    showToast: () => {},
    navigateTo: () => {},
  };
  global.Page = (def) => { capturedDef = def; };
  global.getApp = () => ({ globalData: { branding: {} } });

  try {
    delete require.cache[require.resolve(changelogPath)];
    delete require.cache[require.resolve(selectPath)];
    const changelog = require(changelogPath);
    assert.equal(changelog.getLatestChangelog().version, '1.1.3');
    assert.equal(changelog.shouldShowChangelog(), true);

    require(selectPath);
    const makePage = () => {
      const page = {
        ...capturedDef,
        data: JSON.parse(JSON.stringify(capturedDef.data)),
        setData(patch) { Object.assign(this.data, patch); },
      };
      return page;
    };

    const p1 = makePage();
    p1.onLoad({});
    p1.onShow();
    assert.equal(p1.data.announcementModalOpen, true);
    assert.equal(p1.data.announcementUnread, true);
    assert.equal(p1.data.announcement.version, '1.1.3');
    assert.ok(p1.data.announcement.highlights.length >= 4);

    p1.handleCloseAnnouncement();
    assert.equal(p1.data.announcementModalOpen, false);
    assert.equal(p1.data.announcementUnread, false);
    assert.equal(storage.get('dolce_changelog_seen_v1').version, '1.1.3');
    assert.equal(changelog.shouldShowChangelog(), false);

    // Fresh page mount after dismissal must NOT auto-open again
    const p2 = makePage();
    p2.onLoad({});
    p2.onShow();
    assert.equal(p2.data.announcementModalOpen, false);
    assert.equal(p2.data.announcementUnread, false);

    // Manual reopen from home footer still works
    p2.handleOpenAnnouncement();
    assert.equal(p2.data.announcementModalOpen, true);
  } finally {
    global.wx = prevWx;
    global.Page = prevPage;
    global.getApp = prevGetApp;
  }
});
