/**
 * 声部映射自动建议：按 part/staff/voice 结构为 S/A/T/B 建议来源 lane，
 * 并识别钢琴伴奏轨（排除于人声候选之外）、分部轨道（divisi）与同拍多音和弦（polyphony）。
 *
 * 规则与边界：
 * - 保留原有 4×1、2×2、1×4 与 3-part unsupported 行为；
 * - 含 5 声部（如 SATB + 2 谱表钢琴）或 10–13 条含分部轨道的合唱谱：
 *   1) 自动识别钢琴/伴奏声部（关键字或 2+ 谱表无歌词伴奏）并移入 excludedLanes；
 *   2) 对剩余 4 个人声声部选取主声部轨道（优先 voice 1 / 出现顺序最前者），其余 voice 记入 divisiLanes；
 *   3) 检测所选人声轨道上的同拍多音和弦，写入 polyphony 供映射页逐音选择或拆分 voice=2（绝不静默挑最高音）。
 */

const { ROLES, chordSignature } = require('../vendor/performance.js');

const ROLE_KEYWORDS = [
  { role: 'S', words: ['soprano', '女高', 'treble', 'descant'] },
  { role: 'A', words: ['alto', '女低', 'contralto'] },
  { role: 'T', words: ['tenor', '男高'] },
  { role: 'B', words: ['bass', '男低'] },
];

const PIANO_KEYWORDS = ['piano', 'pno', 'accomp', 'keyboard', 'organ', '钢琴', '伴奏', '钢伴'];

function roleOfPartName(name) {
  if (!name) return null;
  const lower = String(name).trim().toLowerCase();
  for (const { role, words } of ROLE_KEYWORDS) {
    if (words.some((w) => lower.includes(w))) return role;
  }
  if (/^[satb]$/.test(lower)) return lower.toUpperCase();
  return null;
}

function isPianoName(name) {
  if (!name) return false;
  const lower = String(name).trim().toLowerCase();
  return lower === 'p' || lower === 'p.' || lower === 'pn' || PIANO_KEYWORDS.some((w) => lower.includes(w));
}

function sortLanes(lanes) {
  return lanes.slice().sort((a, b) => (a.staff - b.staff) || (a._order - b._order));
}

function partStats(part) {
  let maxStaff = part.staffCount || 1;
  let lyricCount = 0;
  let hasTreble = false;
  let hasBass = false;
  const pitches = [];
  for (const m of part.measures || []) {
    for (const c of (m.attrs && m.attrs.clefs) || []) {
      if (c.sign === 'G') hasTreble = true;
      if (c.sign === 'F') hasBass = true;
    }
    for (const e of m.elements || []) {
      if (e.kind !== 'chord') continue;
      if (e.staff > maxStaff) maxStaff = e.staff;
      if (e.lyrics && e.lyrics.some((l) => l.text && l.text.length > 0)) lyricCount++;
      if (!e.rest) {
        for (const n of e.notes || []) {
          if (n.pitch) {
            const midi = (n.pitch.octave + 1) * 12 + ({ C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[n.pitch.step] || 0) + (n.pitch.alter || 0);
            pitches.push(midi);
          }
        }
      }
    }
  }
  pitches.sort((a, b) => a - b);
  return {
    maxStaff,
    lyricCount,
    isGrandStaff: maxStaff >= 2 || (hasTreble && hasBass),
    medianMidi: pitches.length ? pitches[pitches.length >> 1] : null,
  };
}

function primaryLaneOfStaffGroup(lanesForStaff) {
  if (!lanesForStaff.length) return null;
  const v1 = lanesForStaff.find((l) => l.voice === 1);
  return v1 || lanesForStaff[0];
}

function scanLanePolyphony(song, lane, role) {
  const part = (song.parts || []).find((p) => p.id === lane.partId);
  if (!part) return [];
  const chords = [];
  (part.measures || []).forEach((m, mi) => {
    (m.elements || []).forEach((e, ei) => {
      if (e.kind !== 'chord' || e.rest) return;
      if (e.staff !== lane.staff || e.voice !== lane.voice) return;
      if ((e.notes || []).length > 1) {
        chords.push({
          role,
          partId: lane.partId,
          measure: mi,
          entry: ei,
          signature: chordSignature(e),
          notes: e.notes.map((n, ni) => ({
            noteIndex: ni,
            pitch: n.pitch || null,
          })),
        });
      }
    });
  });
  return chords;
}

/**
 * @param doc ScoreDoc
 * @returns {{
 *   suggestions: {role: string, lane: object|null, reason: string}[],
 *   structure: string,
 *   excludedLanes: object[],
 *   pianoPartIds: string[],
 *   divisiLanes: object[],
 *   polyphony: object[],
 *   hasAmbiguity: boolean
 * }}
 */
function suggestBindings(doc) {
  const song = doc && doc.songs && doc.songs[0];
  const empty = ROLES.map((role) => ({ role, lane: null, reason: '无法识别的声部结构，请手动选择来源' }));
  if (!song) {
    return {
      suggestions: empty,
      structure: 'unknown',
      excludedLanes: [],
      pianoPartIds: [],
      divisiLanes: [],
      polyphony: [],
      hasAmbiguity: true,
    };
  }

  const lanes = [];
  let order = 0;
  const seen = new Set();
  for (const p of song.parts) {
    for (const m of p.measures) {
      for (const e of m.elements) {
        if (e.kind !== 'chord') continue;
        const key = p.id + '|' + e.staff + '|' + e.voice;
        if (!seen.has(key)) {
          seen.add(key);
          lanes.push({ partId: p.id, staff: e.staff, voice: e.voice, _order: order++ });
        }
      }
    }
  }

  const parts = song.parts;
  const lanesOfPart = (pid) => sortLanes(lanes.filter((l) => l.partId === pid));

  const statsByPart = new Map(parts.map((p) => [p.id, partStats(p)]));
  const singleStaffLyrics = parts
    .map((p) => statsByPart.get(p.id))
    .filter((st) => st && !st.isGrandStaff && st.lyricCount > 0)
    .map((st) => st.lyricCount)
    .sort((a, b) => a - b);
  const medianVocalLyrics = singleStaffLyrics.length ? singleStaffLyrics[singleStaffLyrics.length >> 1] : 0;
  const excludedPartIds = new Set();
  for (const p of parts) {
    const st = statsByPart.get(p.id);
    const strayWatermarkLyrics = medianVocalLyrics >= 15 && st && st.lyricCount <= Math.min(8, Math.floor(medianVocalLyrics * 0.2));
    if (isPianoName(p.name) || isPianoName(p.abbrev) || isPianoName(p.id)) {
      excludedPartIds.add(p.id);
    } else if (parts.length >= 3 && st && st.isGrandStaff && (st.lyricCount === 0 || strayWatermarkLyrics) && !roleOfPartName(p.name)) {
      excludedPartIds.add(p.id);
    }
  }
  const pianoPartIds = [...excludedPartIds];
  let vocalParts = parts.filter((p) => !excludedPartIds.has(p.id));
  if (vocalParts.length === 0) {
    excludedPartIds.clear();
    vocalParts = parts;
  }

  const excludedLanes = lanes.filter((l) => excludedPartIds.has(l.partId));
  const divisiLanes = [];

  const finalize = (map, structureTag) => {
    const used = new Set();
    const out = [];
    const polyphony = [];
    for (const role of ROLES) {
      const lane = map[role] || null;
      if (lane) {
        const key = lane.partId + '|' + lane.staff + '|' + lane.voice;
        if (used.has(key)) {
          return {
            suggestions: empty,
            structure: 'conflict',
            excludedLanes,
            pianoPartIds,
            divisiLanes,
            polyphony: [],
            hasAmbiguity: true,
          };
        }
        used.add(key);
        const chords = scanLanePolyphony(song, lane, role);
        if (chords.length > 0) {
          polyphony.push({ role, lane, count: chords.length, chords });
        }
      }
      out.push({
        role,
        lane,
        reason: lane ? '按谱面声部结构建议' : '未找到可建议的来源，请手动选择',
      });
    }
    for (const vp of vocalParts) {
      for (const l of lanesOfPart(vp.id)) {
        const key = l.partId + '|' + l.staff + '|' + l.voice;
        if (!used.has(key)) divisiLanes.push(l);
      }
    }
    const hasAmbiguity = polyphony.length > 0 || out.some((s) => !s.lane);
    return {
      suggestions: out,
      structure: structureTag || 'ok',
      excludedLanes,
      pianoPartIds,
      divisiLanes,
      polyphony,
      hasAmbiguity,
    };
  };

  if (vocalParts.length === 4 && vocalParts.every((p) => lanesOfPart(p.id).length >= 1)) {
    const primaryOf = (p) => {
      const ls = lanesOfPart(p.id);
      return primaryLaneOfStaffGroup(ls.filter((l) => l.staff === ls[0].staff)) || ls[0];
    };
    const byKeyword = {};
    let keywordHits = 0;
    for (const p of vocalParts) {
      const role = roleOfPartName(p.name) || roleOfPartName(p.id);
      if (role && !byKeyword[role]) {
        byKeyword[role] = primaryOf(p);
        keywordHits++;
      }
    }
    if (keywordHits >= 3) {
      const remaining = vocalParts.map(primaryOf).filter((l) => !Object.values(byKeyword).includes(l));
      const map = { ...byKeyword };
      for (const role of ROLES) {
        if (!map[role] && remaining.length) map[role] = remaining.shift();
      }
      return finalize(map, 'ok');
    }
    const map = {};
    ROLES.forEach((role, i) => { map[role] = primaryOf(vocalParts[i]); });
    return finalize(map, 'ok');
  }

  if (vocalParts.length === 2 && vocalParts.every((p) => lanesOfPart(p.id).length >= 2)) {
    const pickTwo = (p) => {
      const ls = lanesOfPart(p.id);
      const staves = [...new Set(ls.map((l) => l.staff))];
      if (staves.length >= 2) {
        return [
          primaryLaneOfStaffGroup(ls.filter((l) => l.staff === staves[0])),
          primaryLaneOfStaffGroup(ls.filter((l) => l.staff === staves[1])),
        ];
      }
      return [ls[0], ls[1]];
    };
    const [l1, l2] = pickTwo(vocalParts[0]);
    const [l3, l4] = pickTwo(vocalParts[1]);
    return finalize({ S: l1, A: l2, T: l3, B: l4 }, 'ok');
  }

  if (vocalParts.length === 1) {
    const vLanes = lanesOfPart(vocalParts[0].id);
    if (vLanes.length === 4) {
      const [l1, l2, l3, l4] = vLanes;
      return finalize({ S: l1, A: l2, T: l3, B: l4 }, 'ok');
    }
  }

  return {
    suggestions: empty,
    structure: 'unsupported',
    excludedLanes,
    pianoPartIds,
    divisiLanes: [],
    polyphony: [],
    hasAmbiguity: true,
  };
}

module.exports = { suggestBindings, roleOfPartName, isPianoName };
