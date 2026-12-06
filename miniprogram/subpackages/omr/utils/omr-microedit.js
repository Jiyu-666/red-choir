/** Original-page review geometry and targeted MusicXML edits. */
const { h, loadScoreDoc, parseXml, serializeXml, surfaceOf, tempoCandidatesOfDoc, tempoConflictsOfDoc } = require('../../../vendor/score.js');
const { chordSignature, midiPitch, projectChoir } = require('../../../vendor/performance.js');
const { initialBpm, DEFAULT_ASSUMED_BPM } = require('../../../utils/songmodel.js');
const { sha256Text } = require('../../../utils/sha256.js');

const { reviewItemsOf, unresolvedItemsOf } = require('../../../utils/omrstore.js');

function measureIndexOf(item, part) {
  if (Number.isInteger(item.measureIndex)) return item.measureIndex;
  const number = item.measureNumber ?? item.measure;
  if (typeof number === 'string') return part
    ? part.measures.findIndex((measure) => measure.number === number)
    : /^[1-9][0-9]*$/.test(number) ? Number(number) - 1 : -1;
  if (!Number.isInteger(number)) return -1;
  // Older recognizer records used zero-based indices, identified by their generated IDs.
  const nativeId = /^(?:bar:(?:\d+:\d+:\d+|edited:[^:]+:\d+)|poly:[^:]+:\d+:\d+|mark:\d+|tempo:(?:initial|conflict(?::\d+)?))$/;
  if (number === 0 || nativeId.test(item.id)) return number;
  return number - 1;
}

function uncertainMeasureIndicesOf(items, scoreDoc) {
  const parts = scoreDoc?.songs?.[0]?.parts || [];
  const indices = new Set();
  for (const item of items) {
    if (item.resolved) continue;
    const candidates = item.partId ? parts.filter((part) => part.id === item.partId) : parts;
    for (const part of candidates) {
      const index = measureIndexOf(item, part);
      if (index >= 0 && index < part.measures.length) indices.add(index);
    }
  }
  return [...indices].sort((a, b) => a - b);
}

function describeMicroEditItem(item, isEn) {
  const labels = {
    'bar-duration': ['核对拍数', 'Check bar duration'],
    'unknown-symbol': ['核对未识别符号', 'Check unrecognized symbols'],
    'mark-conflict': ['核对连线', 'Check conflicting marks'],
    'chord-polyphony': ['选择同拍音', 'Choose a chord tone'],
    'tempo-review': ['核对速度', 'Check tempo'],
    'tempo-conflict': ['处理速度冲突', 'Resolve conflicting tempos'],
    'unassigned-staff': ['核对未分配谱表', 'Check unassigned staff'],
    'edit-dropped': ['核对未保留的修改', 'Check unapplied edit'],
  };
  const measureIndex = measureIndexOf(item);
  const measureNumber = item.measureNumber ?? (typeof item.measure === 'string' ? item.measure : measureIndex >= 0 ? String(measureIndex + 1) : '');
  const [zh, en] = labels[item.kind] || ['核对音符', 'Check note'];
  const actions = item.kind === 'tempo-conflict' ? [] : [{ type: 'confirm-as-is', label: isEn ? 'Confirm as-is' : '确认原样正确' }];
  if (!['bar-duration', 'tempo-conflict'].includes(item.kind) && (['unknown-symbol', 'mark-conflict'].includes(item.kind) ||
      item.pitched || item.noteId || item.noteIds?.length === 1 || (item.noteBox?.step && !item.noteBox.rest))) {
    actions.push(
      { type: 'shift-semitone', delta: 1, label: isEn ? 'Raise semitone (+1)' : '升半音 (+1)' },
      { type: 'shift-semitone', delta: -1, label: isEn ? 'Lower semitone (-1)' : '降半音 (-1)' },
    );
  }
  if (item.kind === 'chord-polyphony') {
    actions.push(
      { type: 'pick-chord-tone', choice: 'highest', label: isEn ? 'Keep highest note' : '保留最高音' },
      { type: 'pick-chord-tone', choice: 'lowest', label: isEn ? 'Keep lowest note' : '保留最低音' },
    );
  }
  if (item.kind === 'tempo-review' || item.kind === 'tempo-conflict') {
    for (const bpm of [...new Set([item.bpm, 72, 90, 108])].filter((value) => Number.isFinite(value) && value > 0)) {
      actions.push({ type: 'set-tempo', bpm, label: bpm + ' BPM' });
    }
  }
  const title = isEn ? en : zh;
  return {
    id: item.id, kind: item.kind,
    title: measureNumber ? (isEn ? 'Measure ' + measureNumber : '第 ' + measureNumber + ' 小节') + ' · ' + title : title,
    detail: (!isEn && item.message) || (isEn ? 'Compare with the original score, then confirm or correct this item.'
      : '请对照原谱，再确认或修正此处。'),
    measureIndex, measureNumber, partId: item.partId || '', pageIndex: item.page ?? 0, actions,
  };
}

function computeCropRegion(item, sidecar) {
  const entries = [
    ...Object.entries(sidecar?.noteBoxes || {}).map(([id, box]) => ({ ...box, id, note: true })),
    ...Object.entries(sidecar?.markBoxes || {}).map(([id, box]) => ({ ...box, id, note: false })),
  ].map((entry) => ({ ...entry, box: entry.box || entry }))
    .filter(({ box }) => [box.left, box.top, box.right, box.bottom].every(Number.isFinite)
      && box.right > box.left && box.bottom > box.top);
  const measure = (entry) => item.partId && entry.partId === item.partId &&
    ((item.measureIndex !== undefined && item.measureIndex === entry.measureIndex) ||
      (item.measure !== undefined && String(item.measure) === String(entry.measure)) ||
      (item.measureNumber !== undefined && String(item.measureNumber) === String(entry.measureNumber)));
  const exact = entries.filter((entry) => {
    if (entry.note) return item.noteIds?.includes(entry.id) || item.noteId === entry.id ||
      (item.entry !== undefined && (measure(entry) && entry.entry === item.entry ||
        (typeof item.entry === 'string' && entry.id === item.entry) ||
        (!entry.partId && (entry.entry === item.entry || entry.id === String(item.entry)) &&
          (item.page === undefined || item.page === entry.page))));
    return item.markIds?.includes(entry.id) || (item.markIndex !== undefined &&
      (entry.id === String(item.markIndex) || entry.markIndex === item.markIndex));
  });
  const marks = exact.filter((entry) => !entry.note);
  const located = marks.length ? marks : exact.length ? exact : entries.filter(measure);
  const pageIndex = item.page ?? located[0]?.page ?? 0;
  const onPage = entries.filter((entry) => (entry.page ?? entry.pageIndex ?? pageIndex) === pageIndex);
  const focus = onPage.filter((entry) => located.includes(entry));
  const fallback = { hasCrop: false, pageIndex, focusBoxes: [], contextBoxes: [] };
  if (!onPage.length || (!located.length && item.page === undefined)) return fallback;
  const targets = focus.length ? focus : onPage;
  const page = sidecar?.pageMetas?.find((meta) => meta.pageIndex === pageIndex);
  const edge = (list, key, reducer) => reducer(...list.map((entry) => entry.box[key]));
  const coordWidth = page?.width || page?.pageWidth;
  const coordHeight = page?.height || page?.pageHeight;
  const pageWidth = coordWidth > 0 ? coordWidth : edge(onPage, 'right', Math.max);
  const pageHeight = coordHeight > 0 ? coordHeight : edge(onPage, 'bottom', Math.max);
  const left = edge(targets, 'left', Math.min), right = edge(targets, 'right', Math.max);
  const top = edge(targets, 'top', Math.min), bottom = edge(targets, 'bottom', Math.max);
  // Leave space for adjacent beats and staff lines, including for a single small symbol.
  const padX = Math.max((right - left) * 0.28, pageWidth * 0.035);
  const padY = Math.max((bottom - top) * 0.28, pageHeight * 0.025);
  const cropBox = { left: Math.max(0, left - padX), top: Math.max(0, top - padY),
    right: Math.min(pageWidth, right + padX), bottom: Math.min(pageHeight, bottom + padY) };
  const w = cropBox.right - cropBox.left, height = cropBox.bottom - cropBox.top;
  if (!(w > 0 && height > 0)) return fallback;
  const rectangle = ({ box }) => ({ left: box.left, top: box.top, right: box.right, bottom: box.bottom });
  return {
    hasCrop: true, pageIndex, pageNumber: page?.pageNumber, pixelWidth: page?.width, pixelHeight: page?.height,
    pageWidth, pageHeight, cropBox,
    normCrop: { x: cropBox.left / pageWidth, y: cropBox.top / pageHeight, w: w / pageWidth, h: height / pageHeight },
    focusBoxes: focus.map(rectangle),
    contextBoxes: onPage.filter(({ box }) => box.right >= cropBox.left && box.left <= cropBox.right &&
      box.bottom >= cropBox.top && box.top <= cropBox.bottom).map(rectangle),
  };
}

function renderCropSnippet(ctx, widthPx, heightPx, region, pageImage) {
  ctx.save();
  const { cropBox, normCrop } = region;
  const useImage = region.hasCrop && pageImage?.width > 0 && pageImage?.height > 0;
  ctx.fillStyle = '#fff8e8';
  ctx.fillRect(0, 0, widthPx, heightPx);
  if (useImage) {
    ctx.drawImage(pageImage, normCrop.x * pageImage.width, normCrop.y * pageImage.height,
      normCrop.w * pageImage.width, normCrop.h * pageImage.height, 0, 0, widthPx, heightPx);
  } else {
    ctx.fillStyle = '#c9c6bb';
    for (let line = 0; line < 5; line++) ctx.fillRect(12, heightPx * (0.34 + line * 0.08), widthPx - 24, 1);
  }
  if (region.hasCrop) {
    const scaleX = widthPx / (cropBox.right - cropBox.left);
    const scaleY = heightPx / (cropBox.bottom - cropBox.top);
    const outline = (box) => ctx.strokeRect((box.left - cropBox.left) * scaleX, (box.top - cropBox.top) * scaleY,
      (box.right - box.left) * scaleX, (box.bottom - box.top) * scaleY);
    if (!useImage) {
      ctx.strokeStyle = '#64748b';
      for (const box of region.contextBoxes) outline(box);
      ctx.setLineDash?.([5, 3]);
    }
    ctx.strokeStyle = '#c52222';
    ctx.lineWidth = 2;
    for (const box of region.focusBoxes) outline(box);
  }
  if (!useImage) {
    ctx.fillStyle = '#ebe2ce';
    ctx.fillRect(8, 6, Math.min(widthPx - 16, 132), 22);
    ctx.fillStyle = '#4b5563';
    ctx.font = '12px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(region.badge || 'p. ' + (region.pageIndex + 1), 14, 17);
  }
  ctx.restore();
}

function validatedDoc(model) {
  const count = model?.meta?.lowConfidenceCount ?? 0;
  if (typeof model?.id !== 'string' || !model.id || typeof model.xml !== 'string' || !model.revision ||
      sha256Text(model.xml) !== model.revision || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('Invalid score revision');
  }
  const doc = loadScoreDoc(model.xml);
  if (!doc.songs[0]?.parts.length) throw new Error('Empty score');
  return doc;
}

function allBindingsConfirmed(mapping) {
  return Array.isArray(mapping?.bindings) && mapping.bindings.length === 4 &&
    mapping.bindings.every((binding) => binding?.confirmed === true);
}

function checkProjection(model, doc, mapping) {
  if (!mapping || mapping.revision !== model.revision) return { ok: false, issues: [{ code: 'stale-revision' }] };
  try {
    const projection = projectChoir(doc, mapping, model.revision, { draftPreview: false });
    if (!projection.doc || projection.issues.length) return { ok: false, issues: projection.issues };
    if (tempoConflictsOfDoc(doc.songs[0]).length) return { ok: false, issues: [{ code: 'tempo-conflict' }] };
    return { ok: true, issues: projection.issues };
  } catch (_) {
    return { ok: false, issues: [{ code: 'invalid-mapping' }] };
  }
}

function pitchSlot(item, song, allowChord) {
  const part = item.partId ? song.parts.find((candidate) => candidate.id === item.partId) :
    song.parts.length === 1 ? song.parts[0] : null;
  const index = measureIndexOf(item, part);
  const measure = part?.measures[index];
  const noteId = item.noteId || (typeof item.entry === 'string' ? item.entry : undefined);
  const matches = (measure?.elements || []).filter((element, entry) => element.kind === 'chord' && !element.rest &&
    (typeof item.entry !== 'number' || item.entry === entry) &&
    (typeof item.markIndex !== 'number' || song.marks[item.markIndex]?.start === element.id) &&
    element.notes.some((note) => note.pitch && (!noteId || surfaceOf(note)?.getAttribute('id') === noteId)));
  if (matches.length !== 1) throw new Error('Ambiguous note locator');
  const slot = matches[0];
  const notes = slot.notes.filter((note, i) => note.pitch && (item.noteIndex === undefined || item.noteIndex === i) &&
    (!noteId || surfaceOf(note)?.getAttribute('id') === noteId));
  if (!allowChord && notes.length !== 1) throw new Error('Select one pitched note');
  return { part, index, entry: measure.elements.indexOf(slot), slot, note: notes[0] };
}

const PITCHES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const childrenOf = (node, tag) => node.children.filter((child) => child.tagName === tag);
const textOf = (node, tag) => childrenOf(node, tag)[0]?.textContent.trim();
const staffOf = (node) => textOf(node, 'staff') || '1';
const voiceOf = (node) => textOf(node, 'voice') || '1';
const notation = (node, tag) => childrenOf(node, 'notations').flatMap((element) => childrenOf(element, tag));

function originalNodes(tree) {
  const byStart = new Map();
  const stack = [tree.documentElement];
  while (stack.length) {
    const node = stack.pop();
    byStart.set(node.start, node);
    for (const child of node.children) stack.push(child);
  }
  return (value) => {
    const source = surfaceOf(value);
    const node = byStart.get(source?.start);
    const timewiseMeasure = source?.tagName === 'measure' && node?.tagName === 'part' &&
      node.parentElement?.tagName === 'measure' && tree.documentElement.tagName === 'score-timewise';
    if (!node || (node.tagName !== source.tagName && !timewiseMeasure)) throw new Error('Missing original XML source');
    return node;
  };
}

function spliceEditedMeasures(xml, editedNodes) {
  const slices = new Set();
  for (let node of editedNodes) {
    while (node && node.tagName !== 'measure' &&
        !(node.tagName === 'part' && node.parentElement?.tagName === 'measure')) node = node.parentElement;
    if (!node || node.start < 0 || node.end <= node.start) throw new Error('Missing original XML measure');
    slices.add(node);
  }
  let cursor = 0;
  const chunks = [];
  for (const node of [...slices].sort((left, right) => left.start - right.start)) {
    chunks.push(xml.slice(cursor, node.start), serializeXml(node));
    cursor = node.end;
  }
  chunks.push(xml.slice(cursor));
  return chunks.join('');
}

function tieTypes(node) {
  const types = new Map();
  for (const [family, marks] of [['tie', childrenOf(node, 'tie')], ['tied', notation(node, 'tied')]]) {
    for (const mark of marks) {
      const type = mark.getAttribute('type');
      if (!['start', 'stop', 'continue'].includes(type)) throw new Error('Unsupported tie: use full proofing');
      const key = family + ':' + (mark.getAttribute('number') || '1');
      const ends = types.get(key) || new Set();
      for (const end of type === 'continue' ? ['stop', 'start'] : [type]) {
        if (ends.has(end) || (mark.hasAttribute('time-only'))) throw new Error('Ambiguous tie: use full proofing');
        ends.add(end);
      }
      types.set(key, ends);
    }
  }
  return types;
}

function tiedNotes(target, part, original) {
  const lanes = new Map();
  const locations = new Map();
  for (const measure of part.measures) {
    for (const slot of measure.elements) {
      if (slot.kind !== 'chord') continue;
      const perLane = new Map();
      const notes = slot.notes.length ? slot.notes : [slot];
      for (const note of notes) {
        const node = original(note);
        const lane = JSON.stringify([staffOf(node), voiceOf(node)]);
        if (!perLane.has(lane)) perLane.set(lane, []);
        perLane.get(lane).push(note);
      }
      for (const [lane, group] of perLane) {
        if (!lanes.has(lane)) lanes.set(lane, []);
        const events = lanes.get(lane);
        for (const note of group) locations.set(note, { events, at: events.length });
        events.push(group);
      }
    }
  }
  const pitchKey = ({ pitch }) => pitch && JSON.stringify([pitch.step, pitch.alter || 0, pitch.octave]);
  const { events: targetLane, at: targetIndex } = locations.get(target);
  const targetTies = tieTypes(original(target));
  for (const predecessor of targetLane[targetIndex - 1] || []) {
    if (pitchKey(predecessor) !== pitchKey(target)) continue;
    for (const [key, ends] of tieTypes(original(predecessor))) {
      if (ends.has('start') && !targetTies.get(key)?.has('stop')) {
        throw Object.assign(new Error('Broken incoming tie: use full proofing'), { code: 'broken-tie-chain' });
      }
    }
  }
  if (!targetTies.size) return [target];
  const found = new Set([target]);
  for (const note of found) {
    const { events, at } = locations.get(note);
    if (events[at].filter((candidate) => pitchKey(candidate) === pitchKey(note)).length !== 1) {
      throw new Error('Ambiguous tied pitch: use full proofing');
    }
    const neighbors = new Map();
    for (const [key, ends] of tieTypes(original(note))) {
      for (const end of ends) {
        const forward = end === 'start';
        const adjacent = events[at + (forward ? 1 : -1)] || [];
        const matches = adjacent.filter((candidate) => pitchKey(candidate) === pitchKey(note) &&
          tieTypes(original(candidate)).get(key)?.has(forward ? 'stop' : 'start'));
        if (matches.length !== 1 || (neighbors.has(end) && neighbors.get(end) !== matches[0])) {
          throw new Error('Ambiguous or broken tie: use full proofing');
        }
        neighbors.set(end, matches[0]);
        found.add(matches[0]);
      }
    }
  }
  return [...found];
}

function shiftNote(note, node, delta) {
  const pitch = midiPitch(note.pitch) + delta;
  const octave = Math.floor(pitch / 12) - 1;
  if (!Number.isInteger(pitch) || octave < 0 || octave > 9) throw new Error('Pitch out of range');
  const [step, sharp] = PITCHES[pitch % 12];
  const original = node?.children.find((child) => child.tagName === 'pitch');
  if (!original) throw new Error('Missing pitch source');
  node.insertBefore(h('pitch', {}, h('step', {}, step), ...(sharp ? [h('alter', {}, '1')] : []), h('octave', {}, String(octave))), original);
  original.remove();
  const accidental = node.children.find((child) => child.tagName === 'accidental');
  const position = accidental || node.children.find((child) =>
    ['time-modification', 'stem', 'notehead', 'notehead-text', 'staff', 'beam', 'notations', 'lyric', 'play', 'listen'].includes(child.tagName));
  node.insertBefore(h('accidental', {}, sharp ? 'sharp' : 'natural'), position || null);
  accidental?.remove();
}

const eventChildren = ['duration', 'type', 'dot', 'time-modification', 'stem', 'beam'];
const eventNotations = ['articulations', 'ornaments', 'fermata', 'dynamics', 'slur', 'tuplet'];
const noteOrder = ['grace', 'cue', 'chord', 'pitch', 'unpitched', 'rest', 'duration', 'tie', 'instrument',
  'footnote', 'level', 'voice', 'type', 'dot', 'accidental', 'time-modification', 'stem', 'notehead', 'notehead-text',
  'staff', 'beam', 'notations', 'lyric', 'play', 'listen'];

function keepChordTone(slot, choice, original) {
  if (slot.notes.length < 2 || slot.notes.some((note) => !note.pitch)) throw new Error('Missing pitched chord');
  const direction = choice === 'highest' ? 1 : -1;
  const chosen = slot.notes.reduce((best, note) => direction * (midiPitch(note.pitch) - midiPitch(best.pitch)) > 0 ? note : best);
  const nodes = slot.notes.map(original);
  const anchor = nodes[0];
  const target = original(chosen);
  if (nodes.some((node) => staffOf(node) !== staffOf(anchor) || voiceOf(node) !== voiceOf(anchor) ||
      node.parentElement !== anchor.parentElement || (node !== target && tieTypes(node).size) ||
      (node !== anchor && node !== target && notation(node, 'slur').length)) ||
      (target !== anchor && notation(anchor, 'slur').length && notation(target, 'slur').length)) {
    throw new Error('Ambiguous chord notation ownership: use full proofing');
  }
  if (anchor !== target) {
    if (textOf(target, 'duration') !== undefined && textOf(anchor, 'duration') !== textOf(target, 'duration')) {
      throw new Error('Chord durations differ: use full proofing');
    }
    const insert = (node) => {
      const position = noteOrder.indexOf(node.tagName);
      const after = target.children.find((child) => noteOrder.indexOf(child.tagName) > position);
      target.insertBefore(node, after || null);
    };
    for (const { name, value } of anchor.attributes) {
      if (name !== 'id' || !target.hasAttribute('id')) target.setAttribute(name, value);
    }
    for (const tag of eventChildren) {
      const fromAnchor = childrenOf(anchor, tag);
      if (!fromAnchor.length) continue;
      for (const child of childrenOf(target, tag)) child.remove();
      for (const child of fromAnchor) insert(child);
    }
    const anchorLyrics = childrenOf(anchor, 'lyric');
    const verseOf = (lyric) => lyric.getAttribute('number') || '1';
    const anchorVerses = new Set(anchorLyrics.map(verseOf));
    const retainedLyrics = childrenOf(target, 'lyric').filter((lyric) => !anchorVerses.has(verseOf(lyric)));
    for (const lyric of childrenOf(target, 'lyric')) lyric.remove();
    for (const lyric of [...anchorLyrics, ...retainedLyrics]) insert(lyric);
    for (const from of childrenOf(anchor, 'notations')) {
      const event = from.children.filter((child) => eventNotations.includes(child.tagName));
      if (!event.length) continue;
      let container = childrenOf(target, 'notations')[0];
      if (!container) {
        container = h('notations', Object.fromEntries(from.attributes.map(({ name, value }) => [name, value])));
        insert(container);
      }
      for (const child of event) container.appendChild(child);
    }
    childrenOf(target, 'chord')[0]?.remove();
  }
  for (const node of nodes) if (node !== target) node.remove();
  return midiPitch(chosen.pitch);
}

const BEAT_UNITS = Object.freeze({ maxima: 32, long: 16, breve: 8, whole: 4, half: 2, quarter: 1,
  eighth: 0.5, '16th': 0.25, '32nd': 0.125, '64th': 0.0625, '128th': 0.03125, '256th': 0.015625 });

function setTempo(song, item, bpm, original, editedNodes) {
  const part = item.partId ? song.parts.find((candidate) => candidate.id === item.partId) : song.parts[0];
  const index = measureIndexOf(item, part);
  const measure = part?.measures[index] && original(part.measures[index]);
  if (!measure) throw new Error('Missing tempo measure');
  const beat = item.beat ?? (item.kind === 'tempo-conflict'
    ? tempoConflictsOfDoc(song).find((group) => group[0].measure === index)?.[0].beat ?? 0 : 0);
  const candidates = tempoCandidatesOfDoc(song).filter((candidate) => candidate.measure === index && candidate.beat === beat);
  if (candidates.length) {
    for (const node of new Set(candidates.map((candidate) => original(candidate.direction)))) {
      editedNodes.add(node);
      const sound = node.tagName === 'sound' ? node : node.children.find((child) => child.tagName === 'sound');
      if (sound) sound.setAttribute('tempo', String(bpm));
      else node.appendChild(h('sound', { tempo: String(bpm) }));
      for (const metronome of node.getElementsByTagName('metronome')) {
        const beatUnit = textOf(metronome, 'beat-unit');
        const perMinute = childrenOf(metronome, 'per-minute')[0];
        if (!perMinute) continue;
        if (!Object.hasOwn(BEAT_UNITS, beatUnit)) throw new Error('Unsupported metronome unit: use full proofing');
        const dots = childrenOf(metronome, 'beat-unit-dot').length;
        const quarterNotes = BEAT_UNITS[beatUnit] * (2 - 0.5 ** dots);
        const attrs = Object.fromEntries(perMinute.attributes.map(({ name, value }) => [name, value]));
        metronome.insertBefore(h('per-minute', attrs, String(Math.round((bpm / quarterNotes) * 100) / 100)), perMinute);
        perMinute.remove();
      }
    }
  } else {
    if (beat !== 0) throw new Error('Missing tempo beat');
    const firstTimed = measure.children.find((child) => !['print', 'attributes', 'direction'].includes(child.tagName));
    measure.insertBefore(h('sound', { tempo: String(bpm) }), firstTimed || null);
    editedNodes.add(measure);
  }
}

function finish(model, sidecar, doc, nextItems, xml, mapping, initialTempo) {
  const revision = xml === model.xml ? model.revision : sha256Text(xml);
  const nextMapping = mapping && { ...mapping, revision };
  const remainingCount = nextItems.filter((item) => !item.resolved).length;
  const bindingsConfirmed = allBindingsConfirmed(nextMapping);
  const next = { ...model, xml, revision, mapping: nextMapping, hasAmbiguity: remainingCount > 0 };
  const unlockedExport = remainingCount === 0 && bindingsConfirmed && checkProjection(next, doc, nextMapping).ok;
  next.meta = { ...model.meta, ...(initialTempo ? { bpmDefault: initialTempo.bpm, bpmAssumed: initialTempo.assumed } : {}),
    hasAmbiguity: next.hasAmbiguity, reviewStatus: unlockedExport ? 'confirmed' : 'draft',
    lowConfidenceCount: remainingCount, reviewItems: nextItems };
  const nextSidecar = sidecar && { ...sidecar, revision, ambiguities: nextItems,
    hasAmbiguity: next.hasAmbiguity, confirmed: remainingCount === 0, mappingConfirmed: bindingsConfirmed };
  return { model: next, sidecar: nextSidecar, remainingCount, unlockedExport, changedXml: xml !== model.xml };
}

function applyMicroEdit(model, sidecar, itemId, action) {
  const doc = validatedDoc(model);
  if (sidecar && (sidecar.revision !== model.revision || (sidecar.songId && sidecar.songId !== model.id))) {
    throw new Error('Stale review provenance');
  }
  if (model.mapping && model.mapping.revision !== model.revision) throw new Error('Stale voice mapping');
  const items = reviewItemsOf(model, sidecar);
  const item = items.find((value) => value.id === itemId && !value.resolved);
  if (!item || model.meta?.lowConfidenceCount > items.filter((value) => !value.resolved).length) {
    throw new Error('Missing review item');
  }
  if (item.kind === 'tempo-conflict' && action?.type !== 'set-tempo') {
    throw new Error('Set the tempo to resolve this conflict');
  }
  const song = doc.songs[0];
  let mapping = model.mapping;
  let initialTempo;
  let xml = model.xml;
  let nextDoc = doc;
  if (action?.type !== 'confirm-as-is') {
    const tree = parseXml(model.xml);
    const original = originalNodes(tree);
    const editedNodes = new Set();
    if (action?.type === 'shift-semitone' && item.kind !== 'bar-duration' && (action.delta === 1 || action.delta === -1) ||
        action?.type === 'pick-chord-tone' && item.kind === 'chord-polyphony' && ['highest', 'lowest'].includes(action.choice)) {
      const pick = action.type === 'pick-chord-tone';
      const { part, index, entry, slot, note } = pitchSlot(item, song, pick);
      let expectedPitch;
      let chain = [];
      if (pick) {
        editedNodes.add(original(part.measures[index]));
        expectedPitch = keepChordTone(slot, action.choice, original);
      } else {
        expectedPitch = midiPitch(note.pitch) + action.delta;
        chain = tiedNotes(note, part, original);
        for (const member of chain) {
          const node = original(member);
          shiftNote(member, node, action.delta);
          editedNodes.add(node);
        }
      }
      xml = spliceEditedMeasures(xml, editedNodes);
      nextDoc = loadScoreDoc(xml);
      const nextPart = nextDoc.songs[0].parts.find((candidate) => candidate.id === part.id);
      const nextSlot = nextPart.measures[index].elements[entry];
      if (nextSlot?.kind !== 'chord' || nextSlot.staff !== slot.staff || nextSlot.voice !== slot.voice ||
          nextSlot.notes.length !== (pick ? 1 : slot.notes.length)) throw new Error('Invalid note edit');
      if (midiPitch(nextSlot.notes[pick ? 0 : slot.notes.indexOf(note)].pitch) !== expectedPitch) throw new Error('Invalid written pitch');
      if (chain.length > 1 && tiedNotes(nextSlot.notes[slot.notes.indexOf(note)], nextPart, surfaceOf).length !== chain.length) {
        throw new Error('Invalid tie chain: use full proofing');
      }
      if (pick) tiedNotes(nextSlot.notes[0], nextPart, surfaceOf);
      const partSlots = new Map(nextPart.measures.flatMap((measure) => measure.elements).map((element) => [element.id, element]));
      for (const mark of nextDoc.songs[0].marks) {
        if (mark.type !== 'tied' || !partSlots.has(mark.start) || !partSlots.has(mark.end)) continue;
        const from = partSlots.get(mark.start).notes?.[mark.startNote ?? 0]?.pitch;
        const to = partSlots.get(mark.end).notes?.[mark.endNote ?? 0]?.pitch;
        if (!from || !to || midiPitch(from) !== midiPitch(to)) throw new Error('Broken pitch tie: use full proofing');
      }
      if (mapping) {
        const changedNotes = new Set(chain);
        mapping = { ...mapping, bindings: mapping.bindings.map((binding) => {
          if (binding.partId !== part.id || !binding.notes) return binding;
          return { ...binding, notes: binding.notes.flatMap((choice) => {
            const oldSlot = part.measures[choice.measure]?.elements[choice.entry];
            if (oldSlot?.kind !== 'chord' || binding.staff !== oldSlot.staff || binding.voice !== oldSlot.voice ||
                choice.signature !== chordSignature(oldSlot)) return [choice];
            if (pick) return oldSlot === slot ? [] : [choice];
            if (!oldSlot.notes.some((member) => changedNotes.has(member))) return [choice];
            const replacement = nextPart.measures[choice.measure].elements[choice.entry];
            return [{ ...choice, signature: chordSignature(replacement) }];
          }) };
        }) };
      }
    } else if (action?.type === 'set-tempo' && ['tempo-review', 'tempo-conflict'].includes(item.kind) &&
        Number.isFinite(action.bpm) && action.bpm > 0) {
      const bpm = Math.max(30, Math.min(240, action.bpm));
      setTempo(song, item, bpm, original, editedNodes);
      xml = spliceEditedMeasures(xml, editedNodes);
      nextDoc = loadScoreDoc(xml);
      const conflicts = tempoConflictsOfDoc(nextDoc.songs[0]);
      if (conflicts.length) {
        const starting = tempoCandidatesOfDoc(nextDoc.songs[0]).find(({ measure, beat }) => measure === 0 && beat === 0);
        initialTempo = !starting || conflicts.some(([{ measure, beat }]) => measure === 0 && beat === 0)
          ? { bpm: DEFAULT_ASSUMED_BPM, assumed: true } : { bpm: starting.bpm, assumed: false };
      } else initialTempo = initialBpm(nextDoc);
    } else {
      throw new Error('Unsupported review action');
    }
  }
  const nextItems = items.map((value) => value === item ? { ...value, resolved: true } : value);
  return finish(model, sidecar, nextDoc, nextItems, xml, mapping, initialTempo);
}

function applyQuickConfirmMapping(model, sidecar) {
  const incomplete = { ok: false, issues: [{ code: 'review-incomplete' }] };
  if ((sidecar && (sidecar.revision !== model?.revision || (sidecar.songId && sidecar.songId !== model.id))) ||
      unresolvedItemsOf(model, sidecar).length || (model?.meta?.lowConfidenceCount ?? 0) !== 0 ||
      model?.hasAmbiguity || model?.meta?.hasAmbiguity || sidecar?.hasAmbiguity) return incomplete;
  if (!Array.isArray(model?.mapping?.bindings) || model.mapping.bindings.length !== 4 ||
      !model.mapping.bindings.every(Boolean)) return { ok: false, issues: [{ code: 'missing-bindings' }] };
  const lanes = new Set(model.mapping.bindings.map(({ partId, staff, voice }) => JSON.stringify([partId, staff, voice])));
  if ((model.mapping.allowUnison === true || lanes.size !== 4) && !allBindingsConfirmed(model.mapping)) {
    return { ok: false, reason: 'unison-requires-consent', issues: [{ code: 'unison-requires-consent' }] };
  }
  let doc;
  try { doc = validatedDoc(model); } catch (_) { return { ok: false, issues: [{ code: 'invalid-score' }] }; }
  const mapping = { ...model.mapping, bindings: model.mapping.bindings.map((binding) => ({ ...binding, confirmed: true })) };
  const checked = checkProjection(model, doc, mapping);
  if (!checked.ok) return checked;
  return { ...finish(model, sidecar, doc, reviewItemsOf(model, sidecar), model.xml, mapping), ...checked };
}

function canQuickConfirmMapping(model, sidecar) {
  return applyQuickConfirmMapping(model, sidecar).ok;
}

module.exports = {
  reviewItemsOf, measureIndexOf, unresolvedItemsOf, uncertainMeasureIndicesOf, describeMicroEditItem, computeCropRegion, renderCropSnippet,
  applyMicroEdit, canQuickConfirmMapping, applyQuickConfirmMapping,
};
