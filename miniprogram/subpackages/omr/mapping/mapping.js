const app = getApp();
const { loadScoreDoc } = require('../../../vendor/score.js');
const { projectChoir, chordSignature, topNote, midiPitch } = require('../../../vendor/performance.js');
const { suggestBindings } = require('../../../utils/mapping-suggest.js');
const { songFromMusicXml, confirmMapping } = require('../../../utils/songmodel.js');
const { getSong, putSong, removeSong } = require('../../../utils/songstore.js');
const omrstore = require('../../../utils/omrstore.js');
const omrStaff = require('../utils/omr-staff.js');

const ALTER_TEXT = { 1: '#', '-1': 'b', 2: '##', '-2': 'bb' };
const ZH_PICKER_TEXT = { keepNote: '保留', splitRemaining: '，其余', pianoBadge: '钢琴', divisiBadge: '分部' };
const EN_PICKER_TEXT = { keepNote: 'Keep', splitRemaining: ', then ', pianoBadge: 'Piano', divisiBadge: 'Divisi' };

function formatNotePitch(n) {
    if (!n || !n.pitch) return '?';
    const p = n.pitch;
    return p.step + (ALTER_TEXT[p.alter] || '') + p.octave;
}

/** lane → 人类可读标签：part 名 · 谱表 · 声部 · 首音 */
function laneLabel(doc, lane) {
    const song = doc.songs[0];
    const part = song.parts.find((p) => p.id === lane.partId);
    const partName = (part && (part.name || part.id)) || lane.partId;
    let firstNote = '';
    outer:
    for (const m of (part ? part.measures : [])) {
        for (const e of m.elements) {
            if (e.kind === 'chord' && e.staff === lane.staff && e.voice === lane.voice && !e.rest) {
                const top = topNote(e);
                if (top && top.pitch) {
                    firstNote = ' · 首音 ' + formatNotePitch(top);
                }
                break outer;
            }
        }
    }
    return partName + ' · 谱表' + lane.staff + ' · 声部' + lane.voice + firstNote;
}

function sameLane(a, b) {
    return a && b && a.partId === b.partId && a.staff === b.staff && a.voice === b.voice;
}

function cloneValue(val) {
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(cloneValue);
    if (val instanceof Map) {
        const out = new Map();
        for (const [k, v] of val.entries()) out.set(k, cloneValue(v));
        return out;
    }
    if (val instanceof Set) {
        const out = new Set();
        for (const v of val.values()) out.add(cloneValue(v));
        return out;
    }
    const out = {};
    for (const k of Object.keys(val)) {
        out[k] = cloneValue(val[k]);
    }
    return out;
}

const LEGACY_JIANPU_PREFIX = '<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>';
const LEGACY_JIANPU_PARTLIST = '<part-list><score-part id="S"><part-name>S</part-name></score-part><score-part id="A"><part-name>A</part-name></score-part><score-part id="T"><part-name>T</part-name></score-part><score-part id="B"><part-name>B</part-name></score-part></part-list>';

function isLegacyJianpuFixtureXml(xml) {
    if (typeof xml !== 'string' || xml.indexOf('\n') >= 0) return false;
    if (!xml.startsWith(LEGACY_JIANPU_PREFIX)) return false;
    if (!xml.includes(LEGACY_JIANPU_PARTLIST)) return false;
    if (!xml.includes('<divisions>4</divisions><key><fifths>0</fifths></key>')) return false;
    if (/\bid="omr\d+"|<direction\b|<lyric\b|<staff>|<chord\/>/.test(xml)) return false;
    return true;
}

function requiresOmrSidecar(model) {
    if (!model || model.source !== 'omr') return false;
    return !isLegacyJianpuFixtureXml(model.xml || '');
}

function cloudDraftHasAmbiguity(model) {
    return Boolean(model.hasAmbiguity || model.meta.hasAmbiguity || model.meta.lowConfidenceCount > 0
        || model.meta.reviewItems?.some((item) => !item.resolved));
}

Page({
    data: {
        branding: null,
        i18n: null,
        songTitle: '',
        rows: [], // [{role, roleName, laneKey, laneLabel, reason}]
        errorText: '',
        warnText: '',
        hasUnison: false,
        unisonAllowed: false,
        canConfirm: false,
        canQuickConfirm: false,
        canPracticeDraft: false,
        showCloudReviewList: false,
        omrBlocked: false,
        cloudDraft: false,
        cloudProofed: false,
        cloudReviewItems: [],
        excludedInfo: '',
        polyphonyItems: [],
        unassignedItems: [],
        pickerVisible: false,
        pickerRole: '',
        pickerOptions: [],
    },

    onLoad(options) {
        const branding = app.globalData.branding || {};
        let language;
        try { language = wx.getAppBaseInfo?.()?.language; } catch (_) { /* Use the default locale. */ }
        const pickerText = /^en(?:$|[-_])/i.test(language || '') ? EN_PICKER_TEXT : ZH_PICKER_TEXT;
        const i18n = { ...pickerText, ...omrStaff.mergePageText(branding, 'mapping') };
        this.setData({ branding, i18n });
        const model = getSong(options && options.id);
        if (!model) {
            this.setData({ errorText: '曲目不存在或已被删除' });
            return;
        }
        this.model = model;
        this.doc = loadScoreDoc(model.xml);
        this.lanes = model.lanes && model.lanes.length ? model.lanes : [];
        this.noteChoices = new Map(); // role -> Map<'m:e', NoteChoice>

        // 检查 OMR 溯源与修订一致性
        const omrCheck = omrstore.getOmr(model.id, model.revision);
        this.omrStatus = omrCheck;
        const cloudDraft = model.meta?.reviewStatus === 'draft';
        let omrBlocked = false;
        if (omrCheck.status === 'stale') {
            omrBlocked = true;
        } else if (omrCheck.status === 'ok' && (!omrCheck.data.confirmed || omrCheck.data.hasAmbiguity)) {
            omrBlocked = true;
        } else if (omrCheck.status === 'missing' && !cloudDraft && requiresOmrSidecar(model)) {
            omrBlocked = true;
        }
        if (cloudDraft && cloudDraftHasAmbiguity(model)) omrBlocked = true;

        const suggested = suggestBindings(this.doc);
        this.excludedKeys = new Set((suggested.excludedLanes || []).map((l) => this.laneKey(l)));
        this.divisiKeys = new Set((suggested.divisiLanes || []).map((l) => this.laneKey(l)));
        const excludedInfo = (suggested.excludedLanes && suggested.excludedLanes.length)
            ? (i18n.excludedPianoHint || '') + '：' + [...new Set(suggested.excludedLanes.map((l) => l.partId))].join(', ')
            : '';

        this.setData({
            songTitle: model.title,
            omrBlocked,
            excludedInfo,
            cloudDraft,
            cloudReviewItems: cloudDraft ? (model.meta.reviewItems || []).filter((item) => !item.resolved) : [],
        });
        const draftBindings = cloudDraft && model.mapping?.revision === model.revision ? model.mapping.bindings : [];
        this.applyRows(suggested.suggestions.map((suggestion) => {
            const binding = draftBindings?.find((b) => b.role === suggestion.role);
            const lane = binding && this.lanes.find((item) => sameLane(item, binding));
            return lane ? { ...suggestion, lane } : suggestion;
        }));
        try { wx.setNavigationBarTitle({ title: model.title }); } catch (err) { /* 忽略 */ }
    },

    applyRows(suggestions) {
        const parts = (((this.data.branding || {}).select || {}).parts) || [];
        const rows = suggestions.map((s) => {
            const partText = parts.find((p) => p.id === s.role);
            return {
                role: s.role,
                roleName: (partText && partText.name) || s.role,
                lane: s.lane,
                laneKey: s.lane ? this.laneKey(s.lane) : '',
                laneLabel: s.lane ? laneLabel(this.doc, s.lane) : '',
                reason: s.reason,
            };
        });
        this.setData({ rows });
        this.refreshState();
    },

    laneKey(lane) {
        return lane.partId + '|' + lane.staff + '|' + lane.voice;
    },

    buildDraftBindings() {
        const sharedKeys = new Set();
        for (let i = 0; i < this.data.rows.length; i++) {
            for (let j = i + 1; j < this.data.rows.length; j++) {
                if (sameLane(this.data.rows[i].lane, this.data.rows[j].lane)) {
                    sharedKeys.add(this.data.rows[i].laneKey);
                }
            }
        }
        const song = this.doc && this.doc.songs && this.doc.songs[0];
        return this.data.rows.map((r) => {
            const choiceMap = new Map(this.noteChoices && this.noteChoices.get(r.role) ? this.noteChoices.get(r.role) : []);
            const part = song && song.parts && song.parts.find((p) => p.id === r.lane.partId);
            if (part) {
                part.measures.forEach((m, mi) => {
                    m.elements.forEach((e, ei) => {
                        if (e.kind !== 'chord' || e.staff !== r.lane.staff || e.voice !== r.lane.voice || e.rest || !e.notes || e.notes.length <= 1) return;
                        if (choiceMap.has(mi + ':' + ei)) return;
                        let bestIdx = 0;
                        let bestMidi = -Infinity;
                        for (let ni = 0; ni < e.notes.length; ni++) {
                            const p = e.notes[ni] && e.notes[ni].pitch;
                            const mVal = p ? midiPitch(p) : -Infinity;
                            if (mVal > bestMidi) {
                                bestMidi = mVal;
                                bestIdx = ni;
                            }
                        }
                        choiceMap.set(mi + ':' + ei, {
                            measure: mi,
                            entry: ei,
                            signature: chordSignature(e),
                            noteIndex: bestIdx,
                        });
                    });
                });
            }
            const notes = choiceMap.size ? [...choiceMap.values()] : undefined;
            return {
                role: r.role,
                partId: r.lane.partId,
                staff: r.lane.staff,
                voice: r.lane.voice,
                name: r.roleName,
                confirmed: false,
                ...(notes ? { notes } : {}),
                ...(sharedKeys.has(r.laneKey) ? { allowUnison: true } : {}),
            };
        });
    },

    buildBindings() {
        const sharedKeys = new Set();
        for (let i = 0; i < this.data.rows.length; i++) {
            for (let j = i + 1; j < this.data.rows.length; j++) {
                if (sameLane(this.data.rows[i].lane, this.data.rows[j].lane)) {
                    sharedKeys.add(this.data.rows[i].laneKey);
                }
            }
        }
        return this.data.rows.map((r) => {
            const choiceMap = this.noteChoices && this.noteChoices.get(r.role);
            const notes = choiceMap && choiceMap.size ? [...choiceMap.values()] : undefined;
            return {
                role: r.role,
                partId: r.lane.partId,
                staff: r.lane.staff,
                voice: r.lane.voice,
                name: r.roleName,
                confirmed: true,
                ...(notes ? { notes } : {}),
                ...(sharedKeys.has(r.laneKey) ? { allowUnison: true } : {}),
            };
        });
    },

    describeChord(partId, measure, entry) {
        const song = this.doc && this.doc.songs && this.doc.songs[0];
        const part = song && song.parts.find((p) => p.id === partId);
        const m = part && part.measures[measure];
        const e = m && m.elements[entry];
        if (!e || e.kind !== 'chord') return null;
        return {
            chord: e,
            signature: chordSignature(e),
            notes: (e.notes || []).map((n, ni) => ({ noteIndex: ni, label: formatNotePitch(n) })),
        };
    },

    refreshState() {
        const rows = this.data.rows;
        const allSet = rows.length === 4 && rows.every((r) => r.lane);
        let hasUnison = false;
        for (let i = 0; i < rows.length; i++) {
            for (let j = i + 1; j < rows.length; j++) {
                if (sameLane(rows[i].lane, rows[j].lane)) hasUnison = true;
            }
        }
        const text = ((this.data.branding || {}).mapping || {});
        const i18n = this.data.i18n || {};

        let polyphonyItems = [];
        let unassignedItems = [];
        let projValid = false;
        let blockingMsg = '';

        if (this.data.omrBlocked) {
            blockingMsg = this.data.cloudDraft
                ? i18n.cloudReviewBlocked : (i18n.ambiguityOmrBlocked || '五线谱校对歧义未消除或修订已变更');
        } else if (!allSet) {
            blockingMsg = text.missingLane || '';
        } else if (hasUnison && !this.data.unisonAllowed) {
            blockingMsg = text.unisonBlocked || '';
        } else if (this.doc && this.model) {
            const mapping = { version: 1, revision: this.model.revision, bindings: this.buildBindings() };
            const proj = projectChoir(this.doc, mapping, this.model.revision);
            const polyIssues = proj.issues.filter((i) => i.code === 'polyphony');
            const unassIssues = proj.issues.filter((i) => i.code === 'unassigned');
            const otherIssues = proj.issues.filter((i) => i.code !== 'polyphony' && i.code !== 'unassigned');

            polyphonyItems = polyIssues.map((iss) => {
                const row = rows.find((r) => r.role === iss.role);
                const info = row && row.lane ? this.describeChord(row.lane.partId, iss.measure, iss.entry) : null;
                const choiceMap = this.noteChoices && this.noteChoices.get(iss.role);
                const picked = choiceMap && choiceMap.get(iss.measure + ':' + iss.entry);
                return {
                    id: iss.role + ':' + iss.measure + ':' + iss.entry,
                    role: iss.role,
                    partId: row && row.lane ? row.lane.partId : '',
                    measure: iss.measure,
                    entry: iss.entry,
                    chordLabel: '第 ' + (iss.measure + 1) + ' 小节 #' + (iss.entry + 1),
                    notes: info ? info.notes : [],
                    selectedNoteIndex: picked ? picked.noteIndex : -1,
                };
            });

            const seenUnass = new Set();
            for (const iss of unassIssues) {
                // 从绑定了该小节处和弦的轨道里反查 partId
                const candidatePartIds = [...new Set(rows.filter((r) => r.lane).map((r) => r.lane.partId))];
                for (const pid of candidatePartIds) {
                    const info = this.describeChord(pid, iss.measure, iss.entry);
                    if (!info || info.notes.length < 2) continue;
                    const key = pid + ':' + iss.measure + ':' + iss.entry;
                    if (seenUnass.has(key)) continue;
                    seenUnass.add(key);
                    unassignedItems.push({
                        id: key,
                        partId: pid,
                        measure: iss.measure,
                        entry: iss.entry,
                        chordLabel: pid + ' · 第 ' + (iss.measure + 1) + ' 小节 #' + (iss.entry + 1),
                        notes: info.notes,
                    });
                }
            }

            if (proj.doc && proj.issues.length === 0) {
                projValid = true;
            } else if (polyphonyItems.length) {
                blockingMsg = i18n.polyphonyHint || '存在未逐音分配的多音和弦';
            } else if (unassignedItems.length || unassIssues.length) {
                blockingMsg = i18n.unassignedBlocked || '存在未分配的分部和弦音符';
            } else if (otherIssues.length) {
                blockingMsg = (text.invalid || '映射无效') + '：' + otherIssues.map((i) => i.code + (i.role ? '(' + i.role + ')' : '')).join('、');
            }
        }

        const canConfirm = Boolean(!this.data.omrBlocked && allSet && (!hasUnison || this.data.unisonAllowed) && projValid
            && (!this.data.cloudDraft || this.data.cloudProofed));
        const canQuickConfirm = Boolean(canConfirm && !hasUnison && polyphonyItems.length === 0 && unassignedItems.length === 0);
        const canPracticeDraft = Boolean(this.data.cloudDraft && allSet && (this.data.omrBlocked || polyphonyItems.length > 0));
        this.setData({
            hasUnison,
            polyphonyItems,
            unassignedItems,
            errorText: blockingMsg,
            canConfirm,
            canQuickConfirm,
            canPracticeDraft,
        });
    },

    applyLaneForRole(role, index) {
        const lanes = this.lanes;
        if (index === undefined || index < 0 || !lanes[index]) return;
        const lane = lanes[index];
        const label = laneLabel(this.doc, lane);
        if (this.noteChoices) this.noteChoices.delete(role);
        const rows = this.data.rows.map((r) => {
            if (r.role !== role) return r;
            return { ...r, lane, laneKey: this.laneKey(lane), laneLabel: label, reason: '手动选择' };
        });
        this.setData({ rows, pickerVisible: false, pickerRole: '' });
        this.refreshState();
    },

    handleRowTap(event) {
        const role = event.currentTarget.dataset.role;
        const lanes = this.lanes;
        if (!lanes.length) return;
        const labels = lanes.map((l) => laneLabel(this.doc, l));

        if (typeof wx.showActionSheet === 'function' && lanes.length <= 6) {
            wx.showActionSheet({
                itemList: labels,
                success: (res) => this.applyLaneForRole(role, res.tapIndex),
            });
            return;
        }

        // 超过 6 条轨道（如 10–13 条 SATB + Piano + Divisi）打开可滚动页内选择器
        const row = this.data.rows.find((r) => r.role === role);
        const currentKey = row ? row.laneKey : '';
        const pickerOptions = lanes.map((l, idx) => {
            const key = this.laneKey(l);
            return {
                index: idx,
                laneKey: key,
                label: labels[idx],
                isPiano: Boolean(this.excludedKeys && this.excludedKeys.has(key)),
                isDivisi: Boolean(this.divisiKeys && this.divisiKeys.has(key)),
                selected: key === currentKey,
            };
        });
        this.setData({
            pickerVisible: true,
            pickerRole: role,
            pickerOptions,
        });
    },

    handlePickLane(event) {
        const idx = Number(event.currentTarget.dataset.index);
        if (!this.data.pickerRole) return;
        this.applyLaneForRole(this.data.pickerRole, idx);
    },

    handleClosePicker() {
        this.setData({ pickerVisible: false, pickerRole: '' });
    },

    handleSelectChordNote(event) {
        const { role, measure, entry, noteIndex } = event.currentTarget.dataset;
        const row = this.data.rows.find((r) => r.role === role);
        if (!row || !row.lane) return;
        const mi = Number(measure), ei = Number(entry), ni = Number(noteIndex);
        const info = this.describeChord(row.lane.partId, mi, ei);
        if (!info || !info.notes[ni]) return;

        if (!this.noteChoices.has(role)) this.noteChoices.set(role, new Map());
        this.noteChoices.get(role).set(mi + ':' + ei, {
            measure: mi,
            entry: ei,
            signature: info.signature,
            noteIndex: ni,
        });
        this.refreshState();
    },

    async handleSplitDivisiVoice(event) {
        if (this._splitting || this._confirming || !this.doc || !this.model) return;
        const { partId, measure, entry, keepNoteIndex } = event.currentTarget.dataset;
        const mi = Number(measure), ei = Number(entry), keepIdx = Number(keepNoteIndex || 0);
        const origSong = this.doc.songs && this.doc.songs[0];
        const origPart = origSong && origSong.parts.find((p) => p.id === partId);
        const origM = origPart && origPart.measures[mi];
        const origE = origM && origM.elements[ei];
        if (!origSong || !origPart || !origM || !origE || origE.kind !== 'chord' || origE.rest || origE.notes.length < 2) return;

        this._splitting = true;
        try {
            const splitDoc = cloneValue(this.doc);
            const song = splitDoc.songs[0];
            const part = song.parts.find((p) => p.id === partId);
            const m = part.measures[mi];
            const e = m.elements[ei];

            const secondaryVoice = e.voice === 1 ? 2 : e.voice + 1;
            const ends = new Map();
            const origStarts = [];
            for (let i = 0; i < m.elements.length; i++) {
                const el = m.elements[i];
                const k = el.staff + ':' + el.voice;
                const at = el.onset !== undefined ? el.onset : (ends.get(k) || 0);
                origStarts.push(at);
                if (el.kind === 'chord' && !el.grace) ends.set(k, at + el.duration.divisions);
            }
            const targetOnset = origStarts[ei] || 0;
            for (let i = 0; i < m.elements.length; i++) {
                const el = m.elements[i];
                if ((i > ei || (el.staff === e.staff && el.voice === secondaryVoice)) && el.onset === undefined) {
                    el.onset = origStarts[i];
                }
            }

            const kept = e.notes[keepIdx];
            const restNotes = e.notes.filter((_, idx) => idx !== keepIdx);
            if (!kept || !restNotes.length) return;

            let maxId = 0;
            for (const pt of song.parts) {
                for (const ms of pt.measures) {
                    for (const el of ms.elements) if (el.id > maxId) maxId = el.id;
                }
            }
            const splitId = maxId + 1;
            e.notes = [kept];
            m.elements.splice(ei + 1, 0, {
                kind: 'chord',
                id: splitId,
                notes: restNotes.map((n) => ({ ...n, pitch: n.pitch ? { ...n.pitch } : undefined })),
                duration: { ...e.duration },
                voice: secondaryVoice,
                staff: e.staff,
                onset: targetOnset,
            });
            const movedMap = new Map();
            let movedIdx = 0;
            for (let idx = 0; idx < 1 + restNotes.length; idx++) {
                if (idx !== keepIdx) movedMap.set(idx, movedIdx++);
            }
            for (const mk of song.marks || []) {
                if (mk.start === e.id) {
                    const sn = mk.startNote || 0;
                    if (sn === keepIdx) delete mk.startNote;
                    else if (movedMap.has(sn)) {
                        mk.start = splitId;
                        const ni = movedMap.get(sn);
                        if (ni === 0) delete mk.startNote;
                        else mk.startNote = ni;
                    }
                }
                if (mk.end === e.id) {
                    const en = mk.endNote || 0;
                    if (en === keepIdx) delete mk.endNote;
                    else if (movedMap.has(en)) {
                        mk.end = splitId;
                        const ni = movedMap.get(en);
                        if (ni === 0) delete mk.endNote;
                        else mk.endNote = ni;
                    }
                }
            }

            const oldModel = this.model;
            const newXml = await omrStaff.reserializeScoreDoc(splitDoc, { core: this.omrCore });
            const newModel = songFromMusicXml(newXml, {
                source: oldModel.source,
                fallbackTitle: oldModel.title,
            });
            if (this.data.cloudDraft) {
                Object.assign(newModel.meta, {
                    reviewStatus: 'draft',
                    omrEngine: oldModel.meta.omrEngine,
                    pianoPartIds: oldModel.meta.pianoPartIds,
                    reviewItems: oldModel.meta.reviewItems,
                    lowConfidenceCount: oldModel.meta.lowConfidenceCount,
                });
                newModel.hasAmbiguity = oldModel.hasAmbiguity;
            }
            const oldOmr = omrstore.getOmr(oldModel.id, oldModel.revision);
            let songWritten = false;
            let omrWritten = false;
            try {
                putSong(newModel);
                songWritten = true;
                if (oldOmr.valid && oldOmr.data && oldOmr.data.confirmed) {
                    omrstore.putOmr({
                        ...oldOmr.data,
                        songId: newModel.id,
                        revision: newModel.revision,
                        sourcePdfPath: oldModel.id === newModel.id ? oldOmr.data.sourcePdfPath : '',
                        confirmed: true,
                        hasAmbiguity: false,
                        mappingConfirmed: false,
                    });
                    omrWritten = true;
                }
                // 源修订变更后使旧 OMR 溯源失效，并在 ID 变更时清理旧 songstore 孤儿记录
                if (oldModel.id !== newModel.id) {
                    removeSong(oldModel.id);
                    omrstore.removeOmr(oldModel.id);
                } else {
                    omrstore.invalidateIfRevisionChanged(oldModel.id, newModel.revision);
                }
            } catch (persistErr) {
                if (oldModel.id !== newModel.id) {
                    if (omrWritten) {
                        try { omrstore.removeOmr(newModel.id); } catch (e1) { /* 忽略回滚异常 */ }
                    }
                    if (songWritten) {
                        try { removeSong(newModel.id); } catch (e2) { /* 忽略回滚异常 */ }
                    }
                } else if (songWritten) {
                    try { putSong(oldModel); } catch (e3) { /* 忽略回滚异常 */ }
                    if (omrWritten && oldOmr.valid && oldOmr.data) {
                        try { omrstore.putOmr(oldOmr.data); } catch (e4) { /* 忽略回滚异常 */ }
                    }
                }
                throw persistErr;
            }

            this.model = newModel;
            this.doc = loadScoreDoc(newModel.xml);
            this.lanes = newModel.lanes && newModel.lanes.length ? newModel.lanes : [];
            this.noteChoices = new Map();
            this.omrStatus = omrstore.getOmr(newModel.id, newModel.revision);
            if (this.data.cloudDraft) this.setData({ cloudProofed: false });
            this.refreshState();
        } finally {
            this._splitting = false;
        }
    },

    handleUnisonChange(event) {
        this.setData({ unisonAllowed: !!event.detail.value });
        this.refreshState();
    },

    handleCloudProofed(event) {
        this.setData({ cloudProofed: !!event.detail.value });
        this.refreshState();
    },

    handleCloudReimport() {
        app.globalData.pendingImportOptions = { offline: '1' };
        wx.switchTab({ url: '/pages/import/import' });
    },

    handleToggleCloudReviewList() {
        this.setData({ showCloudReviewList: !this.data.showCloudReviewList });
    },

    handlePracticeDraftAsIs() {
        if (this._splitting || this._confirming || !this.data.canPracticeDraft || !this.model) return;
        const i18n = this.data.i18n || {};
        const bindings = this.buildDraftBindings();
        const draftMapping = { version: 1, revision: this.model.revision, bindings };
        const draftModel = {
            ...this.model,
            mapping: draftMapping,
            meta: {
                ...(this.model.meta || {}),
                reviewStatus: 'draft',
            },
        };
        try {
            putSong(draftModel);
        } catch (_) {
            this.setData({ errorText: i18n.cloudSaveFailed || '无法保存草稿声部配置' });
            return;
        }
        this.model = draftModel;
        wx.redirectTo({
            url: '/subpackages/score/workbench/workbench?mode=view&songId=' + encodeURIComponent(draftModel.id) + '&draft=1',
        });
    },

    handleQuickConfirm() {
        if (!this.data.canQuickConfirm) return;
        this.handleConfirm();
    },

    handleConfirm() {
        if (this._splitting || this._confirming || !this.data.canConfirm || this.data.omrBlocked) return;
        this._confirming = true;
        try {
            const text = (this.data.branding || {}).mapping || {};
            const i18n = this.data.i18n || {};

            const omrCheck = omrstore.getOmr(this.model.id, this.model.revision);
            const cloudDraft = this.model.meta?.reviewStatus === 'draft';
            if (
                omrCheck.status === 'stale' ||
                (omrCheck.status === 'ok' && (!omrCheck.data.confirmed || omrCheck.data.hasAmbiguity)) ||
                (omrCheck.status === 'missing' && !cloudDraft && requiresOmrSidecar(this.model)) ||
                (cloudDraft && (!this.data.cloudProofed || cloudDraftHasAmbiguity(this.model)))
            ) {
                this.setData({ errorText: i18n.ambiguityOmrBlocked || '五线谱校对尚未确认或存在歧义', omrBlocked: true, canConfirm: false });
                return;
            }

            const bindings = this.buildBindings();
            const mapping = { version: 1, revision: this.model.revision, bindings };
            const proj = projectChoir(this.doc, mapping, this.model.revision);
            if (!proj.doc || proj.issues.length) {
                const polyphony = proj.issues.find((i) => i.code === 'polyphony');
                const unassigned = proj.issues.find((i) => i.code === 'unassigned');
                const msg = polyphony
                    ? (i18n.polyphonyHint || '存在未分配的多音和弦')
                    : unassigned
                        ? (i18n.unassignedBlocked || '存在未分配的分部和弦音符')
                        : (text.invalid || '映射无效') + '：' + proj.issues.map((i) => i.code + (i.role ? '(' + i.role + ')' : '')).join('、');
                this.setData({ errorText: msg, canConfirm: false });
                return;
            }
            const confirmed = confirmMapping(this.model, bindings);
            if (cloudDraft) {
                try {
                    confirmed.meta = { ...confirmed.meta, reviewStatus: 'confirmed' };
                    putSong(confirmed, {
                        ...omrCheck.data,
                        songId: confirmed.id, revision: confirmed.revision, mode: confirmed.meta.omrEngine,
                        confirmed: true, mappingConfirmed: true,
                    });
                } catch (_) {
                    this.setData({ errorText: i18n.cloudSaveFailed });
                    return;
                }
            } else {
                putSong(confirmed);
                omrstore.markMappingConfirmed(confirmed.id, confirmed.revision, true);
            }
            app.globalData.pendingSelectSongId = confirmed.id;
            wx.switchTab({ url: '/pages/select/select' });
        } finally {
            this._confirming = false;
        }
    },
});
