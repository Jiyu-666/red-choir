const app = getApp();
const { getDemoSongById } = require('../../data/songs.js');
const { noteDisplay } = require('../../utils/notedisplay.js');
const {
    buildImportedPlan,
    buildAccompanimentPlan,
    pianoPartIdsOf,
    effectiveBpmAt,
    tempoEventsInMeasure,
    TempoClock,
} = require('../../utils/songplan.js');
const { getSong, putSong } = require('../../utils/songstore.js');
const { buildFullScoreSource, isUnconfirmedUnisonDraft } = require('../../utils/scoredata.js');
const { choirFocusPartIndices, getScoreCoreSync, loadScoreCore, layoutFullScore } = require('../../utils/scorelayout.js');
const { renderVisibleFull, findHitMeasureTarget, findHitNoteTarget } = require('../../utils/scorerender.js');
const {
    clampScrollTop, visibleMeasureNumberAt, createScorePan, createScrollViewSync, resolveCanvasTapPoint, queryCanvasTapRect,
} = require('../../utils/scorebrowse.js');
const { WindowedPitchAnalyzer } = require('../../utils/pitch.js');
const { liveComparison, PracticeComparison } = require('../../utils/comparison.js');
const { createAudioEngine } = require('../../utils/audio.js');
const { createPcmRecorder, ensureRecordPermission, hasRecorder, REQUEST_SAMPLE_RATE } = require('../../utils/recorder.js');
const { createPianoPlayer, createPreviewFeed } = require('../../utils/piano.js');
const { RELEASE, schedulePlanNote } = require('../../utils/piano-schedule.js');
const { MIX_MODES, normalizeMixMode, normalizeLoopRange, resolvePlaybackWindow, buildMixSchedule, findMeasureIndexAtSeconds } = require('../../utils/mixer.js');
const defaultBranding = require('../../config/branding.js');
const {
    FEED_INTERVAL_MS,
    LOOKAHEAD_SECONDS,
    BPM_MIN,
    BPM_MAX,
    countInInfo,
    speedForBpm,
    effectiveBpmRange,
    clampPracticeBpm,
    ClickFeed,
} = require('../../utils/metronome.js');

/** 起音时长与间隙，语义同网页版 transport.ts::start：起音 0.6s → 停 300ms → 预备拍。 */
const CUE_SECONDS = 0.6;
const CUE_GAP_SECONDS = 0.3;
const VALID_ROLES = ['S', 'A', 'T', 'B'];

function resolveWindowCuePitch(plan, window) {
    const note = plan.notes.find((note) =>
        note.endSeconds > window.windowStartSeconds && note.startSeconds < window.windowEndSeconds);
    return note?.pitch ?? null;
}

const DEFAULT_PRACTICE_ZH = {
    ...defaultBranding.practice,
    measureSuffix: ' 小节',
    title: '练唱',
    cueButton: '给标准音',
    startButton: '开始练唱',
    stopButton: '停止',
    listening: '正在聆听…',
    micDenied: '需要麦克风权限才能练唱。请在系统设置中允许录音权限后重试。',
    micPreparing: '正在准备麦克风…',
    micUnsupported: '当前环境不支持录音，暂时只能看谱和听起音。请用微信开发者工具或真机打开体验实时音准反馈。',
    audioUnsupported: '当前环境不支持音频播放，起音与预备拍不可用，可直接看谱练唱。',
    followButton: '跟谱练唱（不评分）',
    demoRunning: '跟谱练唱中，本次不评分',
    demoFinished: '跟谱练唱结束，本次未录音',
    statusCorrect: '准',
    statusSharp: '偏高',
    statusFlat: '偏低',
    statusOctaveHigh: '高八度',
    statusOctaveLow: '低八度',
    statusSilent: '未听到歌声',
    statusUncertain: '听不清',
    statusTransition: '换音中',
    statusRest: '请保持安静',
    cueDoneWait: '起音结束，准备唱',
    readyHint: '先点「给标准音」找到音高，再点「开始练唱」；练习中会按谱面逐音给出反馈。',
    leadinLabel: '预备',
    settingsTitle: '练习设置',
    bpmLabel: '速度',
    bpmUnit: 'BPM',
    bpmAssumedHint: '谱面未标速度，按 90 BPM 假定',
    metronomeLabel: '持续节拍器',
    pianoLabel: '钢琴跟唱',
    previewButton: '试听',
    previewing: '试听中…',
    previewPreparing: '正在准备音色…',
    previewRestPrefix: '前奏休止中，第 ',
    previewRestSuffix: ' 小节进入',
    previewRestSoloHint: '（切换「突出本声部」可听钢琴前奏）',
    previewWithSamples: '正在用钢琴采样试听',
    previewFallback: '当前环境不支持采样解码，试听使用合成音（非钢琴音色）',
    pianoUnsupported: '当前环境不支持 MP3 采样解码，钢琴跟唱不可用；节拍器与看谱照常可用。',
    pianoFailed: '钢琴采样加载失败，本次已关闭跟唱。',
    emptyRole: '这个声部在本谱里没有可唱的音符（全为休止），请回选曲页换一个声部。',
    settingsLockedHint: '结束本次练习后可调整设置',
    feedbackLabel: '音准反馈',
    scoreEntry: '总谱',
    measureLabel: '第',
    measureUnit: '小节',
    beatLabel: '拍',
    tempoLabel: '当前速度',
    restIndicator: '休止 / 钢琴间奏',
    introIndicator: '休止',
    songNotFound: '未找到这首曲子，请返回选曲页重新选择。',
    ambiguityBlocked: '这首谱面仍有未解决的识谱或分部歧义，请先完成校对后再进入练唱。',
    invalidRole: '无效的声部参数，请返回选曲页重选声部。',
    planFailed: '无法生成练唱计划',
    noPlayableNotes: '没有可播放的音符',
    metronomeAudioUnavailable: '当前环境不支持音频播放，节拍器仅提供视觉拍点指示。',
    startFromPrefix: '从第 ',
    startFromSuffix: ' 小节开始',
    resetStartMeasure: '回到第 1 小节',
    browseMeasurePrefix: '看谱 ',
    browseMeasureSuffix: ' 小节',
    backToCurrentPrefix: '回到第 ',
    backToCurrentSuffix: ' 小节',
    freeBrowse: '自由看谱',
};

const DEFAULT_PRACTICE_EN = {
    ...defaultBranding.en.practice,
    measureSuffix: '',
    title: 'Practice',
    cueButton: 'Cue pitch',
    startButton: 'Start practice',
    stopButton: 'Stop',
    listening: 'Listening…',
    micDenied: 'Microphone permission is required for pitch feedback. Enable it in system settings and try again.',
    micPreparing: 'Preparing microphone…',
    micUnsupported: 'Audio recording is unavailable here; you can still view the score and play cues.',
    audioUnsupported: 'Audio playback is unavailable here; visual score following remains available.',
    followButton: 'Sing along without scoring',
    demoRunning: 'Singing along without scoring',
    demoFinished: 'Practice finished. No vocals were recorded.',
    statusCorrect: 'In tune',
    statusSharp: 'Sharp',
    statusFlat: 'Flat',
    statusOctaveHigh: 'Octave high',
    statusOctaveLow: 'Octave low',
    statusSilent: 'Silent',
    statusUncertain: 'Unclear',
    statusTransition: 'Transition',
    statusRest: 'Rest (stay quiet)',
    cueDoneWait: 'Cue finished, get ready',
    readyHint: 'Tap Cue pitch first, then Start practice for live note-by-note feedback.',
    leadinLabel: 'Count-in',
    settingsTitle: 'Practice settings',
    bpmLabel: 'Tempo',
    bpmUnit: 'BPM',
    bpmAssumedHint: 'No tempo marked; assumed 90 BPM',
    metronomeLabel: 'Metronome',
    pianoLabel: 'Piano guide',
    previewButton: 'Preview melody',
    previewing: 'Previewing…',
    previewPreparing: 'Preparing sounds…',
    previewRestPrefix: 'Resting intro until m.',
    previewRestSuffix: '',
    previewRestSoloHint: ' (switch to Lead part to hear the piano intro)',
    previewWithSamples: 'Playing piano sample preview',
    previewFallback: 'Sample decoding unavailable; playing synthesized preview tones',
    pianoUnsupported: 'MP3 sample decoding is unavailable; piano guide is disabled while metronome and score remain usable.',
    pianoFailed: 'Failed to load piano samples; piano guide disabled.',
    emptyRole: 'This part has only rests in this score. Choose another part on the selection page.',
    settingsLockedHint: 'End this session to change these settings',
    feedbackLabel: 'Pitch feedback',
    scoreEntry: 'Full score',
    measureLabel: 'M.',
    measureUnit: '',
    beatLabel: 'Beat',
    tempoLabel: 'Tempo',
    restIndicator: 'Rest / Accompaniment',
    introIndicator: 'Rest',
    songNotFound: 'Song not found. Please return to the song list and choose again.',
    ambiguityBlocked: 'This score still has unresolved OMR or voice-assignment ambiguities. Resolve them before practicing.',
    invalidRole: 'Invalid voice part parameter. Please return and choose S, A, T, or B.',
    planFailed: 'Unable to build practice plan',
    noPlayableNotes: 'No playable notes',
    metronomeAudioUnavailable: 'Audio playback is unavailable; metronome runs as visual beat tracking only.',
    startFromPrefix: 'Start from m.',
    startFromSuffix: '',
    resetStartMeasure: 'Back to m.1',
    browseMeasurePrefix: 'View ',
    browseMeasureSuffix: '',
    backToCurrentPrefix: 'Back to m.',
    backToCurrentSuffix: '',
    freeBrowse: 'Free scroll',
};

const DEFAULT_PARTS_EN = [
    { id: 'S', name: 'Soprano S', hint: 'Highest melody part' },
    { id: 'A', name: 'Alto A', hint: 'Lower treble part' },
    { id: 'T', name: 'Tenor T', hint: 'Upper bass/tenor part' },
    { id: 'B', name: 'Bass B', hint: 'Lowest part' },
];

function isEnglishLocale() {
    try {
        const info = typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null;
        return !!(info && /^en(?:$|[-_])/i.test(info.language || ''));
    } catch (err) {
        return false;
    }
}

function resolveBranding() {
    const raw = (app && app.globalData && app.globalData.branding) || {};
    const en = isEnglishLocale();
    const rawPractice = raw.practice || {};
    const rawEnPractice = (raw.en && raw.en.practice) || {};
    const practice = {};
    const keys = Object.keys(DEFAULT_PRACTICE_ZH);
    for (const k of keys) {
        if (en) {
            if (rawEnPractice[k]) {
                practice[k] = rawEnPractice[k];
            } else if (rawPractice[k] && rawPractice[k] !== DEFAULT_PRACTICE_ZH[k]) {
                practice[k] = rawPractice[k];
            } else {
                practice[k] = DEFAULT_PRACTICE_EN[k];
            }
        } else {
            practice[k] = rawPractice[k] || DEFAULT_PRACTICE_ZH[k];
        }
    }
    const rawSelect = raw.select || {};
    const select = {
        ...rawSelect,
        parts: en ? DEFAULT_PARTS_EN : (rawSelect.parts || []),
    };
    return { ...raw, practice, select };
}

function makeRestToken(key, beatsApprox, startSeconds, endSeconds) {
    return {
        key,
        isRest: true,
        digit: '0',
        accidental: '',
        dotsAbove: 0,
        dotsBelow: 0,
        dashes: Math.max(0, Math.round(beatsApprox) - 1),
        beams: 0,
        beamLines: [],
        augDot: false,
        startSeconds,
        endSeconds,
    };
}

function buildScoreRows(plan, solfegeMode) {
    if (!plan || !Array.isArray(plan.notes) || !plan.notes.length) return [];
    const measures = Array.isArray(plan.measures) ? plan.measures : [];
    if (!measures.length) {
        const fallbackRows = [];
        for (const note of plan.notes) {
            const disp = noteDisplay(note, solfegeMode);
            const item = {
                key: note.key,
                isRest: false,
                ...disp,
                beamLines: Array.from({ length: disp.beams || 0 }, (_, k) => k),
            };
            let row = fallbackRows[fallbackRows.length - 1];
            if (!row || row.measure !== note.measure) {
                row = {
                    rowId: 'm-' + fallbackRows.length,
                    measureIndex: fallbackRows.length,
                    measure: note.measure,
                    occurrence: 1,
                    pass: 1,
                    showTimeSig: fallbackRows.length === 0,
                    timeSig: (plan.beatsPerMeasure || 4) + '/' + (plan.beatType || 4),
                    showTempo: fallbackRows.length === 0,
                    tempoBpm: Math.round(effectiveBpmAt(plan.tempos, 0)),
                    isRestMeasure: false,
                    notes: [],
                };
                fallbackRows.push(row);
            }
            row.notes.push(item);
        }
        return fallbackRows;
    }

    const notesByMeasure = measures.map(() => []);
    for (const note of plan.notes) {
        let idx = note.measureIndex;
        if (!Number.isInteger(idx) || idx < 0 || idx >= measures.length) {
            idx = measures.findIndex((m) => m.measure === note.measure);
            if (idx < 0) idx = 0;
        }
        notesByMeasure[idx].push(note);
    }

    const rests = Array.isArray(plan.rests) ? plan.rests : [];
    const rows = [];
    for (let idx = 0; idx < measures.length; idx++) {
        const m = measures[idx];
        const prev = idx > 0 ? measures[idx - 1] : null;
        const beats = m.beats || (m.time && m.time.beats) || plan.beatsPerMeasure || 4;
        const beatType = m.beatType || (m.time && m.time.beatType) || plan.beatType || 4;
        const prevBeats = prev ? (prev.beats || (prev.time && prev.time.beats) || plan.beatsPerMeasure || 4) : beats;
        const prevBeatType = prev ? (prev.beatType || (prev.time && prev.time.beatType) || plan.beatType || 4) : beatType;
        const showTimeSig = idx === 0 || beats !== prevBeats || beatType !== prevBeatType;
        const bpm = effectiveBpmAt(plan.tempos, m.startBeat);
        const tempoChanges = tempoEventsInMeasure(plan.tempos, m.startBeat, m.endBeat);
        const showTempo = idx === 0 || tempoChanges.length > 0;
        const mNotes = notesByMeasure[idx];
        const tokens = [];

        if (mNotes.length === 0) {
            tokens.push(makeRestToken('rest-' + idx + '-0', beats, m.startSeconds, m.endSeconds));
        } else {
            for (const note of mNotes) {
                const disp = noteDisplay(note, solfegeMode);
                tokens.push({
                    key: note.key,
                    isRest: false,
                    ...disp,
                    beamLines: Array.from({ length: disp.beams || 0 }, (_, k) => k),
                    startSeconds: note.startSeconds,
                    endSeconds: note.endSeconds,
                });
            }
            let restSeq = 0;
            for (const r of rests) {
                if (r.endSeconds <= m.startSeconds + 1e-4) continue;
                if (r.startSeconds >= m.endSeconds - 1e-4) break;
                const rStart = Math.max(m.startSeconds, r.startSeconds);
                const rEnd = Math.min(m.endSeconds, r.endSeconds);
                if (rEnd - rStart > 1e-3) {
                    const approxBeats = (rEnd - rStart) * bpm / 60 * (beatType / 4);
                    tokens.push(makeRestToken('rest-' + idx + '-' + restSeq, approxBeats, rStart, rEnd));
                    restSeq += 1;
                }
            }
            tokens.sort((a, b) => a.startSeconds - b.startSeconds);
        }

        rows.push({
            rowId: 'm-' + idx,
            measureIndex: idx,
            measure: m.measure,
            occurrence: m.occurrence || 1,
            pass: m.pass || 1,
            showTimeSig,
            timeSig: beats + '/' + beatType,
            showTempo,
            tempoBpm: Math.round(bpm),
            isRestMeasure: mNotes.length === 0,
            notes: tokens,
        });
    }
    return rows;
}

function findMeasureAtSeconds(measures, seconds) {
    if (!Array.isArray(measures) || !measures.length) return { index: 0, item: null };
    let lo = 0;
    let hi = measures.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (measures[mid].startSeconds <= seconds + 1e-9) lo = mid;
        else hi = mid - 1;
    }
    return { index: lo, item: measures[lo] };
}

function findNoteAtSeconds(notes, seconds) {
    if (!Array.isArray(notes) || !notes.length) return null;
    let lo = 0;
    let hi = notes.length - 1;
    if (seconds < notes[0].startSeconds) return null;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (notes[mid].startSeconds <= seconds) lo = mid;
        else hi = mid - 1;
    }
    for (let i = lo; i >= Math.max(0, lo - 1); i--) {
        const n = notes[i];
        if (n.startSeconds <= seconds && n.endSeconds > seconds) return n;
    }
    return null;
}

function findRestAtSeconds(rests, seconds) {
    if (!Array.isArray(rests) || !rests.length) return null;
    if (seconds < rests[0].startSeconds) return null;
    let lo = 0;
    let hi = rests.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (rests[mid].startSeconds <= seconds) lo = mid;
        else hi = mid - 1;
    }
    const r = rests[lo];
    return (r && r.startSeconds <= seconds && r.endSeconds > seconds) ? r : null;
}

function formatRoleName(branding, role) {
    const parts = (branding && branding.select && branding.select.parts) || [];
    const found = parts.find((p) => p.id === role);
    return (found && found.name) || role;
}

Page({
    data: {
        branding: null,
        songTitle: '',
        roleName: '',
        scoreRows: [],
        scoreViewMode: 'mixed',
        solfegeMode: 'movable',
        displayScope: 'single',
        includePiano: false,
        mixedViewportHeight: 380,
        mixedContentHeight: 0,
        mixedScrollTopPx: 0,
        mixedMaxScrollTop: 0,
        mixedSliderTop: 0,
        mixedBrowseMeasure: 1,
        mixedAutoFollow: true,
        mixedFallback: false,
        tappedNoteHint: '',
        phase: 'ready', // ready | leadin | practicing | finished | denied | unsupported
        phaseText: '',
        currentNoteKey: '',
        activeRestKey: '',
        activeMeasureIndex: 0,
        activeMeasureId: 'm-0',
        currentMeasure: 1,
        currentBeat: 1,
        currentBpm: 90,
        inRest: false,
        startMeasureIndex: 0,
        startMeasureNumber: 1,
        statusText: '',
        statusKind: '', // correct | off | neutral
        centsOffset: 50, // 0..100，50 居中
        progress: 0,
        leadinBeat: 0,
        countinBeats: [1, 2, 3, 4],
        audioAvailable: true,
        micSupported: true,
        demoMode: false,
        notice: '',
        measureCount: 0,
        // 节拍器 / 钢琴（两个开关相互独立，默认均关闭）
        bpm: 90,
        bpmMin: BPM_MIN,
        bpmMax: BPM_MAX,
        bpmAssumed: false,
        metronomeOn: false,
        pianoOn: false,
        pianoAvailable: true,
        settingsLocked: false,
        previewing: false,
        mixMode: 'solo',
        mixOptions: [],
        hasPiano: false,
        loopEnabled: false,
        loopStartIndex: null,
        loopEndIndex: null,
        loopStartMeasure: null,
        loopEndMeasure: null,
        loopCount: 0,
    },

    onLoad(options) {
        this._sessionGen = (this._sessionGen || 0) + 1;
        this._previewGen = (this._previewGen || 0) + 1;
        this._startSeq = this._startSeq || 0;
        this._startToken = 0;
        this._unloaded = false;
        this._pageHidden = false;
        this._starting = false;
        this._handoffResult = false;
        this.mixedScrollTop = 0;
        this._mixedScrollView = createScrollViewSync(this, 'mixedScrollTopPx');
        this._mixedPan = createScorePan({
            pause: () => this.pauseMixedAutoFollow(),
            moveBy: (dy) => this.panMixedScoreBy(dy),
            commit: () => this.syncMixedBrowse(true),
        });
        this._mixedLayoutRevision = 0;
        this._lastCanvasKey = '';
        // 页面渲染所需数据必须最先落地：任何能力探测、数据缺失或提前跳转
        // 都不能导致整页白屏（首版与 M-A5 联调各发现一次同类缺陷）。
        const branding = resolveBranding();
        const practiceText = branding.practice || {};
        this.setData({ branding });

        const rawRole = options && options.role;
        if (rawRole !== undefined && rawRole !== '' && VALID_ROLES.indexOf(rawRole) < 0) {
            this.setData({
                phase: 'unsupported',
                phaseText: practiceText.invalidRole || '',
                notice: practiceText.invalidRole || '',
                roleName: String(rawRole),
            });
            return;
        }
        const role = rawRole || 'S';
        const roleName = formatRoleName(branding, role);
        const micSupported = hasRecorder();
        const songId = options && options.songId;

        const imported = !!songId && songId.indexOf('imp-') === 0;
        const model = imported ? getSong(songId) : getDemoSongById(songId);
        if (!model) {
            this.setData({
                phase: 'unsupported',
                phaseText: practiceText.songNotFound || '',
                notice: practiceText.songNotFound || '',
                roleName,
            });
            return;
        }

        const allowDraft = !!model.mapping && (options?.draft === '1' || model.meta?.reviewStatus === 'draft');
        const unisonDraft = isUnconfirmedUnisonDraft(model);
        this.planOptions = { allowDraft };
        const ambiguous = Boolean(model.hasAmbiguity || (model.meta && model.meta.hasAmbiguity));
        if (ambiguous && !allowDraft && !unisonDraft) {
            this.setData({
                phase: 'unsupported',
                songTitle: model.title || '',
                roleName,
                phaseText: practiceText.ambiguityBlocked || '',
                notice: practiceText.ambiguityBlocked || '',
            });
            return;
        }

        const stale = Boolean(
            model.revision && model.mapping && model.mapping.revision && model.mapping.revision !== model.revision,
        );
        const bindings = model.mapping && Array.isArray(model.mapping.bindings) ? model.mapping.bindings : null;
        const unconfirmed = Boolean(
            model.mapping
            && (!bindings
                || (bindings.length > 0 && bindings.some((b) => !b || b.confirmed !== true))
                || (model.revision && bindings.length !== 4)),
        );
        if (!model.mapping || stale || unisonDraft || (unconfirmed && !allowDraft)) {
            wx.redirectTo({ url: '/pages/mapping/mapping?id=' + encodeURIComponent(model.id || songId) });
            return;
        }

        this.model = model;
        this.songId = model.id;
        this.role = role;

        let basePlan;
        try {
            basePlan = buildImportedPlan(model, role, 1, this.planOptions);
        } catch (err) {
            const msg = (practiceText.planFailed || '') + (err && err.message ? '：' + err.message : '');
            this.setData({
                phase: 'unsupported',
                songTitle: model.title || '',
                roleName,
                phaseText: msg,
                notice: msg,
            });
            return;
        }

        const songTitle = model.title;
        const { bpmDefault, bpmAssumed } = basePlan;
        // 旧版保存的谱首速度可能有误，以共享计划为准回写（WX-01 缺陷 2）。
        if (imported && model.meta && (model.meta.bpmDefault !== bpmDefault || model.meta.bpmAssumed !== bpmAssumed)) {
            this.model = { ...model, meta: { ...model.meta, bpmDefault, bpmAssumed } };
            try { putSong(this.model); } catch (err) { /* 存储失败不影响本次练唱 */ }
        }

        this.bpmDefault = bpmDefault;
        const range = effectiveBpmRange(bpmDefault);
        const rawBpmStr = options && options.bpm !== undefined && options.bpm !== null ? String(options.bpm).trim() : '';
        const rawBpm = rawBpmStr !== '' ? Number(rawBpmStr) : NaN;
        this.bpm = (Number.isFinite(rawBpm) && rawBpm > 0)
            ? clampPracticeBpm(bpmDefault, rawBpm)
            : clampPracticeBpm(bpmDefault, bpmDefault);
        const initialSpeed = speedForBpm(bpmDefault, this.bpm);
        try {
            this.plan = Math.abs(initialSpeed - 1) > 1e-6
                ? buildImportedPlan(this.model, role, initialSpeed, this.planOptions)
                : basePlan;
        } catch (err) {
            this.plan = basePlan;
            this.bpm = clampPracticeBpm(bpmDefault, bpmDefault);
        }

        this.tempoClock = new TempoClock(this.plan.tempos, 1);
        this.beatsPerMeasure = this.plan.beatsPerMeasure;
        this.measureCount = this.plan.measureCount || this.plan.measures.length;
        this.firstPitch = this.plan.firstPitch;
        this.engine = createAudioEngine();
        this.piano = createPianoPlayer(this.engine);
        this.analyzer = new WindowedPitchAnalyzer(REQUEST_SAMPLE_RATE);
        this.recorder = null; // 懒创建：仅在用户点击「开始练唱」后初始化
        this.clicks = this.plan.clicks;
        this.clickFeed = null;
        this.noteIndex = 0;
        this.attempt = 0;
        this.comparison = null;
        this.recordAnchor = null;
        this.countStartClock = null;
        this.planStartClock = null;
        this.startFromSeconds = 0;
        this.countIn = null;
        this.timer = null;
        this.feedTimer = null;
        this.previewTimer = null;

        let startMeasureIndex = 0;
        if (options && options.startMeasureIndex !== undefined && options.startMeasureIndex !== '') {
            const idx = Number(options.startMeasureIndex);
            if (Number.isInteger(idx) && idx >= 0 && idx < this.plan.measures.length) startMeasureIndex = idx;
        } else if (options && options.startMeasure !== undefined && options.startMeasure !== '') {
            const num = Number(options.startMeasure);
            const foundIdx = this.plan.measures.findIndex((m) => m.measure === num);
            if (foundIdx >= 0) startMeasureIndex = foundIdx;
        }
        const loopA = Number(options?.loopA) - 1;
        const loopB = Number(options?.loopB) - 1;
        const measureLength = this.plan.measures.length;
        const hasLoop = [loopA, loopB].every((index) => Number.isInteger(index) && index >= 0 && index < measureLength);
        const loop = normalizeLoopRange(measureLength, loopA, loopB, hasLoop);
        if (loop.enabled) startMeasureIndex = loop.startIndex;
        const hasPiano = pianoPartIdsOf(this.model).length > 0;
        const mixMode = normalizeMixMode(options?.mixMode, hasPiano, hasPiano ? 'lead' : 'solo');
        const startMeasure = this.plan.measures[startMeasureIndex] || null;
        const startSeconds = startMeasure ? startMeasure.startSeconds : 0;
        const startBeat = startMeasure ? startMeasure.startBeat : 0;
        const countInfoStart = countInInfo(this.plan, startSeconds);
        const currentMeasure = startMeasure ? startMeasure.measure : 1;
        const currentBpm = Math.round(effectiveBpmAt(this.plan.tempos, startBeat));
        const inRest = !this.plan.notes.length || !!findRestAtSeconds(this.plan.rests, startSeconds);

        // 录音、音频播放、钢琴采样是三个独立能力，缺失哪项就如实说明哪项
        const notices = [];
        if (!micSupported) notices.push(practiceText.micUnsupported || '');
        if (!this.engine.available) notices.push(practiceText.audioUnsupported || '');
        if (!this.piano.supported()) notices.push(practiceText.pianoUnsupported || '');
        // 识谱导入曲里非旋律声部只有休止：不能让用户面对一张空谱面而无解释
        if (!this.plan.notes.length) notices.push(practiceText.emptyRole || '');
        if (options?.mixMode === 'piano' && !hasPiano) notices.push(practiceText.pianoUnavailable);
        const notice = notices.filter(Boolean).join(' ');
        let windowInfo;
        try { windowInfo = wx.getWindowInfo?.() || wx.getSystemInfoSync?.(); } catch (_) { /* 默认尺寸 */ }
        const windowWidth = windowInfo?.windowWidth || 360;
        this.mixedViewportWidth = windowWidth * (710 / 750);
        this.mixedPixelRatio = Math.min(3, Math.max(1, windowInfo?.pixelRatio || 1));
        const mixedViewportHeight = Math.min(420, Math.max(320, Math.round((windowInfo?.windowHeight || 680) - 270)));
        const solfegeMode = options?.solfegeMode === 'fixed' ? 'fixed' : 'movable';

        this.setData({
            branding,
            songTitle,
            isDraft: allowDraft,
            roleName,
            scoreRows: buildScoreRows(this.plan, solfegeMode),
            mixedViewportHeight,
            solfegeMode,
            displayScope: options?.displayScope === 'all' ? 'all' : 'single',
            includePiano: hasPiano && options?.includePiano === '1',
            measureCount: this.measureCount,
            countinBeats: Array.from({ length: countInfoStart.count }, (v, k) => k + 1),
            audioAvailable: this.engine.available,
            micSupported,
            demoMode: !micSupported,
            notice,
            phaseText: '',
            bpm: this.bpm,
            bpmMin: range.min,
            bpmMax: range.max,
            bpmAssumed,
            pianoAvailable: this.piano.supported(),
            hasPiano,
            mixMode,
            mixOptions: ['Solo', 'Lead', 'Full', 'Piano'].map((key, i) =>
                ({ mode: MIX_MODES[i], label: practiceText['mix' + key] })),
            loopEnabled: loop.enabled,
            loopStartIndex: loop.enabled ? loop.startIndex : null,
            loopEndIndex: loop.enabled ? loop.endIndex : null,
            loopStartMeasure: loop.enabled ? this.plan.measures[loop.startIndex].measure : null,
            loopEndMeasure: loop.enabled ? this.plan.measures[loop.endIndex].measure : null,
            startMeasureIndex,
            startMeasureNumber: currentMeasure,
            activeMeasureIndex: startMeasureIndex,
            activeMeasureId: 'm-' + startMeasureIndex,
            currentMeasure,
            currentBeat: 1,
            currentBpm,
            inRest,
            activeRestKey: '',
        });
        this.relayoutMixedScore();
        try {
            wx.setNavigationBarTitle({ title: songTitle + ' · ' + roleName });
        } catch (err) {
            /* 部分宿主不支持动态标题，沿用 app.json 默认标题 */
        }
    },

    onReady() {
        this._mixedViewReady = true;
        this.initMixedCanvas();
    },

    relayoutMixedScore() {
        this._mixedPan?.cancel();
        if (!this.model || this.data.scoreViewMode !== 'mixed' || this._unloaded) return;
        const { solfegeMode, displayScope, includePiano, mixedViewportHeight } = this.data;
        try {
            if (!this.fullSource) {
                this.fullSource = buildFullScoreSource(this.songId, {
                    solfegeMode, ...this.planOptions,
                }, this.model);
            } else if (this.fullSource.solfegeMode !== solfegeMode) {
                this.fullSource = { ...this.fullSource, solfegeMode };
            }
            if (!getScoreCoreSync()) {
                this.setMixedFallback();
                if (!this._mixedCoreLoad) {
                    this._mixedCoreLoad = loadScoreCore().then(() => {
                        this._mixedCoreLoad = null;
                        this.relayoutMixedScore();
                    }).catch(() => { this._mixedCoreLoad = null; });
                }
                return;
            }
            const layout = layoutFullScore(this.fullSource, {
                view: 'mixed',
                pageMode: 'scroll',
                viewportWidth: this.mixedViewportWidth,
                solfegeMode,
                showPiano: includePiano,
                focusPartIndices: displayScope === 'single'
                    ? choirFocusPartIndices(this.fullSource, this.role) : undefined,
            });
            const page = layout.pages[0];
            if (!page?.widthPt || !Number.isFinite(layout.contentHeight)) throw new Error('Invalid score layout');
            this.fullLayout = layout;
            this._mixedLayoutRevision++;
            const mixedContentHeight = Math.max(mixedViewportHeight,
                Math.ceil(layout.contentHeight * this.mixedViewportWidth / page.widthPt));
            const mixedMaxScrollTop = mixedContentHeight - mixedViewportHeight;
            this.setData({ mixedContentHeight, mixedMaxScrollTop, mixedFallback: false }, () => this.initMixedCanvas());
            this.mixedScrollTop = clampScrollTop(this.mixedScrollTop, mixedMaxScrollTop);
            this.syncMixedScore(this.data.mixedAutoFollow);
            if (!this.data.mixedAutoFollow) this.syncMixedBrowse(true);
        } catch (_) {
            this.setMixedFallback();
        }
    },

    initMixedCanvas() {
        if (!this._mixedViewReady || this.data.scoreViewMode !== 'mixed' || this.data.mixedFallback
            || !this.fullLayout || this._pageHidden || this._unloaded || this.mixedCtx) return;
        const token = (this._mixedCanvasToken || 0) + 1;
        this._mixedCanvasToken = token;
        try {
            wx.createSelectorQuery().in(this).select('#practice-score-canvas')
                .fields({ node: true, size: true }).exec((res) => {
                    if (token !== this._mixedCanvasToken || this._pageHidden || this._unloaded) return;
                    try {
                        const item = res?.[0];
                        const ctx = item?.node?.getContext('2d');
                        if (!(typeof ctx?.setTransform === 'function' || typeof ctx?.scale === 'function') || !(item.width > 0)) {
                            this.setMixedFallback();
                            return;
                        }
                        const widthChanged = this.mixedViewportWidth !== item.width;
                        this.mixedViewportWidth = item.width;
                        const dpr = this.mixedPixelRatio;
                        item.node.width = Math.round(item.width * dpr);
                        item.node.height = Math.round(this.data.mixedViewportHeight * dpr);
                        if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
                        else ctx.scale(dpr, dpr);
                        this.mixedCtx = ctx;
                        this._lastCanvasKey = '';
                        if (widthChanged) this.relayoutMixedScore();
                        else this.drawMixedScore();
                    } catch (_) {
                        this.setMixedFallback();
                    }
                });
        } catch (_) {
            this.setMixedFallback();
        }
    },

    setMixedFallback() {
        this._mixedPan?.cancel();
        this._mixedCanvasToken = (this._mixedCanvasToken || 0) + 1;
        this.mixedCtx = null;
        this.fullLayout = null;
        this.setData({ mixedFallback: true, mixedMaxScrollTop: 0 });
    },

    syncMixedScore(forceFollow = false) {
        if (!this.fullLayout || this.data.scoreViewMode !== 'mixed') return;
        const { activeMeasureIndex, mixedViewportHeight, mixedAutoFollow } = this.data;
        if (forceFollow || (mixedAutoFollow !== false && this._mixedFollowMeasure !== activeMeasureIndex)) {
            // A repeated printed bar has its own index for each playback occurrence.
            const printedIndex = this.plan.measures[activeMeasureIndex]?.measure - 1;
            this._mixedFollowMeasure = activeMeasureIndex;
            const target = this.fullLayout.measureHitTargets[0]?.find((hit) => hit.measureIndex === printedIndex);
            if (target) {
                const y = target.yPt * this.mixedViewportWidth / this.fullLayout.pages[0].widthPt;
                const top = this.mixedScrollTop;
                if (y < top + 24 || y > top + mixedViewportHeight - 90) {
                    return this.scrollMixedScoreTo(Math.round(y - 24));
                }
            }
        }
        this.drawMixedScore();
        if (forceFollow) this.syncMixedBrowse(true);
    },

    scrollMixedScoreTo(next) {
        this.mixedScrollTop = clampScrollTop(next, this.data.mixedMaxScrollTop);
        this.drawMixedScore();
        this.syncMixedBrowse(true);
    },

    syncMixedBrowse(syncScroll = false, throttle = false) {
        if (!this.fullLayout || this.data.mixedFallback) return;
        const now = Date.now();
        if (throttle && now - (this._mixedBrowseUpdatedAt || 0) < 120) return;
        this._mixedBrowseUpdatedAt = now;
        const top = Math.round(this.mixedScrollTop);
        const patch = {
            mixedSliderTop: top,
            mixedBrowseMeasure: visibleMeasureNumberAt(this.fullLayout, this.mixedViewportWidth, top),
        };
        if (syncScroll) this._mixedScrollView.write(top, patch);
        else this.setData(patch);
    },

    drawMixedScore() {
        if (!this.mixedCtx || !this.fullLayout || this._pageHidden || this.data.scoreViewMode !== 'mixed') return;
        const { activeMeasureIndex, loopEnabled, loopStartIndex, loopEndIndex, mixedViewportHeight } = this.data;
        const key = [this._mixedLayoutRevision, activeMeasureIndex, loopEnabled,
            loopStartIndex, loopEndIndex, this.mixedScrollTop].join(':');
        if (key === this._lastCanvasKey) return;
        const measures = this.plan.measures;
        try {
            renderVisibleFull(this.mixedCtx, this.fullLayout, this.mixedScrollTop, mixedViewportHeight, {
                width: this.mixedViewportWidth,
                highlightRole: this.role,
                playingMeasureIndex: measures[activeMeasureIndex]?.measure - 1,
                loopRange: {
                    enabled: loopEnabled,
                    startIndex: measures[loopStartIndex]?.measure - 1,
                    endIndex: measures[loopEndIndex]?.measure - 1,
                    measureIndices: loopEnabled
                        ? new Set(measures.slice(loopStartIndex, loopEndIndex + 1).map((m) => m.measure - 1))
                        : undefined,
                },
            });
            this._lastCanvasKey = key;
        } catch (_) {
            this.setMixedFallback();
        }
    },

    handleMixedScroll(event) {
        if (this.data.scoreViewMode !== 'mixed' || this.data.mixedFallback || this._pageHidden) return;
        const next = clampScrollTop(event?.detail?.scrollTop, this.data.mixedMaxScrollTop);
        if (this._mixedScrollView.isEcho(next) || this._mixedPan.active || next === this.mixedScrollTop) return;
        this.pauseMixedAutoFollow();
        this.mixedScrollTop = next;
        this.drawMixedScore();
        this.syncMixedBrowse();
    },

    pauseMixedAutoFollow() {
        if (this.data.mixedAutoFollow) this.setData({ mixedAutoFollow: false });
    },

    handlePauseMixedFollow() {
        this.pauseMixedAutoFollow();
    },

    handleResumeMixedFollow() {
        this._mixedPan?.cancel();
        this.setData({ mixedAutoFollow: true });
        this.syncMixedScore(true);
    },

    panMixedScoreBy(dy) {
        this.mixedScrollTop = clampScrollTop(this.mixedScrollTop + dy, this.data.mixedMaxScrollTop);
        this.drawMixedScore();
        this.syncMixedBrowse(false, true);
        return dy < 0 ? this.mixedScrollTop === 0 : this.mixedScrollTop >= this.data.mixedMaxScrollTop;
    },

    handleMixedTouchStart(event) {
        if (!this.data.mixedFallback && !this._pageHidden) this._mixedPan.start(event);
    },

    handleMixedTouchMove(event) { this._mixedPan?.move(event); },

    handleMixedTouchEnd() {
        if (this._mixedPan?.end()) this._suppressMixedTapUntil = Date.now() + 350;
    },

    handleMixedSliderChanging(event) {
        this._mixedPan?.cancel();
        this.pauseMixedAutoFollow();
        this.mixedScrollTop = clampScrollTop(event.detail.value, this.data.mixedMaxScrollTop);
        this.drawMixedScore();
        this.syncMixedBrowse(false, true);
    },

    handleMixedSliderChange(event) {
        this.handleMixedSliderChanging(event);
        this.syncMixedBrowse(true);
    },

    handleScoreViewMode(event) {
        const mode = event?.currentTarget?.dataset?.mode;
        if (this.data.settingsLocked || !['mixed', 'jianpu'].includes(mode) || mode === this.data.scoreViewMode) return;
        this._mixedPan.cancel();
        this._mixedScrollView.cancel();
        this.clearTappedNoteHint();
        this._mixedCanvasToken = (this._mixedCanvasToken || 0) + 1;
        this.mixedCtx = null;
        this.mixedScrollTop = 0;
        this.setData({ scoreViewMode: mode, mixedScrollTopPx: 0 });
        if (mode === 'mixed') this.relayoutMixedScore();
    },

    handleMixedSolfege(event) {
        const mode = event?.currentTarget?.dataset?.mode;
        if (this.data.settingsLocked || this.data.scoreViewMode !== 'mixed'
            || !['movable', 'fixed'].includes(mode) || mode === this.data.solfegeMode) return;
        this.setData({ solfegeMode: mode, scoreRows: buildScoreRows(this.plan, mode) });
        this.relayoutMixedScore();
    },

    handleMixedScope(event) {
        const scope = event?.currentTarget?.dataset?.scope;
        if (this.data.settingsLocked || this.data.scoreViewMode !== 'mixed'
            || !['single', 'all'].includes(scope) || scope === this.data.displayScope) return;
        this.setData({ displayScope: scope });
        this.relayoutMixedScore();
    },

    handleMixedPiano() {
        if (this.data.settingsLocked || this.data.scoreViewMode !== 'mixed' || !this.data.hasPiano) return;
        this.setData({ includePiano: !this.data.includePiano });
        this.relayoutMixedScore();
    },

    clearTappedNoteHint() {
        this._mixedTapToken = (this._mixedTapToken || 0) + 1;
        if (this._mixedHintTimer) clearTimeout(this._mixedHintTimer);
        this._mixedHintTimer = null;
        if (this.data.tappedNoteHint) this.setData({ tappedNoteHint: '' });
    },

    async handleMixedScoreTap(event) {
        if (Date.now() < (this._suppressMixedTapUntil || 0)) return;
        const layout = this.fullLayout;
        if (!layout || this.data.scoreViewMode !== 'mixed' || this.data.settingsLocked || this._pageHidden) return;
        this.clearTappedNoteHint();
        const token = this._mixedTapToken;
        const scrollTop = this.mixedScrollTop;
        try {
            const engine = this.engine;
            const ready = !this.data.previewing && !this._starting
                ? Promise.resolve(engine?.ensureReady?.()).catch(() => false) : false;
            const [rect, scrollOffset] = await queryCanvasTapRect(this, '#practice-score-canvas', event);
            if (token !== this._mixedTapToken || layout !== this.fullLayout || this.data.settingsLocked) return;
            const point = resolveCanvasTapPoint(event, rect, this.mixedViewportWidth, this.data.mixedViewportHeight, scrollOffset);
            if (!point || point.xPx < 0 || point.xPx > this.mixedViewportWidth
                || point.yPx < 0 || point.yPx > this.data.mixedViewportHeight) return;
            const view = { pageMode: 'scroll', viewportWidth: this.mixedViewportWidth, scrollTop };
            const measure = findHitMeasureTarget(layout, point, view);
            const note = findHitNoteTarget(layout, point, { ...view, exactOnly: true });
            const printedIndex = measure?.measureIndex ?? note?.measureIndex;
            const index = this.plan.measures.findIndex((m) => m.measure === printedIndex + 1);
            if (index >= 0 && !this.data.previewing) this.setStartMeasure(index);
            if (!Number.isFinite(note?.midi)) return;
            const { movableDo, fixedDo } = this.data.branding.practice;
            this.setData({ tappedNoteHint: note.pitchName + ' · ' + movableDo + ' ' + note.movableLabel
                + ' / ' + fixedDo + ' ' + note.fixedLabel });
            this._mixedHintTimer = setTimeout(() => this.clearTappedNoteHint(), 2400);
            if (engine?.available && this.data.audioAvailable && !this.data.previewing && !this._starting) {
                if (await ready !== false && token === this._mixedTapToken && !this.data.settingsLocked
                    && !this.data.previewing && !this._starting && engine === this.engine) engine.playTone(note.midi, 0.25);
            }
        } catch (_) { /* 查询或音频不可用时保留当前谱面 */ }
    },

    /** 首次开始练唱时才向系统申请录音器实例（并失败可见，而非静默白屏）。 */
    ensureRecorder() {
        if (this.recorder) return this.recorder;
        this.recorder = createPcmRecorder({
            now: () => this.engine.now(),
            onBlock: (block, firstFrame) => this.handleBlock(block, firstFrame),
            onError: () => this.handleMicFailure(),
            onInterruption: () => this.handleInterruption(),
            onUnexpectedStop: () => this.handleUnexpectedStop(),
        });
        return this.recorder;
    },

    onUnload() { this.releaseResources(false); },
    onHide() { this.releaseResources(true); },

    onShow() {
        this._pageHidden = false;
        // 退后台或跳到设置页会关闭音频上下文；回到页面时重建，避免起音永久失效
        if (!this.engine || !this.engine.available) {
            this.engine = createAudioEngine();
            this.piano = createPianoPlayer(this.engine);
        }
        const audioAvailable = !!(this.engine && this.engine.available);
        const pianoAvailable = !!(this.piano && this.piano.supported());
        const patch = { audioAvailable, pianoAvailable };
        if (!pianoAvailable && this.data.pianoOn) patch.pianoOn = false;
        this.setData(patch);
        this._lastCanvasKey = '';
        this.initMixedCanvas();
        this.drawMixedScore();
    },

    releaseResources(isHide) {
        this._pageHidden = true;
        this._mixedPan?.cancel();
        this._mixedScrollView?.cancel();
        this.clearTappedNoteHint();
        this._mixedCanvasToken = (this._mixedCanvasToken || 0) + 1;
        if (!isHide) this.mixedCtx = null;
        this._sessionGen = (this._sessionGen || 0) + 1;
        this._startToken = 0;
        this._starting = false;
        if (!isHide) this._unloaded = true;
        this.clearTimers();
        if (this.recorder) this.recorder.stop();
        if (this.engine) {
            if (isHide && this.engine.pause) this.engine.pause();
            else this.engine.close();
        }
        // The result page consumes the summary after the practice page unloads.
        this.comparison = null;
        this.loopPasses = null;
        this.demo = false;
        if (!this._handoffResult && app && app.globalData) app.globalData.lastPractice = null;
        if (isHide) {
            // 页面仍存在但失去焦点：回到就绪态，避免残留「练习中」假象
            this.setData({
                phase: 'ready',
                phaseText: '',
                statusText: '',
                statusKind: 'neutral',
                progress: 0,
                currentNoteKey: '',
                activeRestKey: '',
                settingsLocked: false,
                previewing: false,
            });
        }
    },

    clearTimers() {
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        if (this.feedTimer) { clearInterval(this.feedTimer); this.feedTimer = null; }
        this.stopPreview();
        if (this.loopTimer) { clearTimeout(this.loopTimer); this.loopTimer = null; }
    },

    /** BPM 变化 → 重建整份计划（时间线、拍秒、节拍点），练唱与节拍器永远同源。 */
    rebuildPlan() {
        if (!this.model || !this.role) return;
        const range = effectiveBpmRange(this.bpmDefault);
        this.bpm = clampPracticeBpm(this.bpmDefault, this.bpm);
        const speed = speedForBpm(this.bpmDefault, this.bpm);
        if (this.plan?.speed !== speed) {
            if (this.plan) this.stopPreview();
            this.plan = buildImportedPlan(this.model, this.role, speed, this.planOptions);
        }
        this.tempoClock = new TempoClock(this.plan.tempos, 1);
        this.firstPitch = this.plan.firstPitch;
        this.beatsPerMeasure = this.plan.beatsPerMeasure;
        this.measureCount = this.plan.measureCount || this.plan.measures.length;
        this.clicks = this.plan.clicks;
        const startIdx = Math.max(0, Math.min(this.data.startMeasureIndex || 0, Math.max(0, this.plan.measures.length - 1)));
        const startM = this.plan.measures[startIdx] || null;
        const startSec = startM ? startM.startSeconds : 0;
        const startBeat = startM ? startM.startBeat : 0;
        const count = countInInfo(this.plan, startSec);
        this.setData({
            scoreRows: buildScoreRows(this.plan, this.data.solfegeMode),
            measureCount: this.measureCount,
            countinBeats: Array.from({ length: count.count }, (v, k) => k + 1),
            bpm: this.bpm,
            bpmMin: range.min,
            bpmMax: range.max,
            startMeasureIndex: startIdx,
            startMeasureNumber: startM ? startM.measure : 1,
            activeMeasureIndex: startIdx,
            activeMeasureId: 'm-' + startIdx,
            currentMeasure: startM ? startM.measure : 1,
            currentBeat: 1,
            currentBpm: Math.round(effectiveBpmAt(this.plan.tempos, startBeat)),
            currentNoteKey: '',
            activeRestKey: '',
            inRest: !this.plan.notes.length || !!findRestAtSeconds(this.plan.rests, startSec),
        });
        this.syncMixedScore();
    },

    setStartMeasure(index) {
        if (this.data.settingsLocked || !this.plan || !this.plan.measures.length) return;
        const idx = Math.max(0, Math.min(Math.trunc(Number(index) || 0), this.plan.measures.length - 1));
        const m = this.plan.measures[idx];
        if (this.data.previewing && (idx !== this.data.startMeasureIndex || idx !== this.data.activeMeasureIndex)) {
            this.stopPreview();
        }
        const count = countInInfo(this.plan, m.startSeconds);
        this._mixedPan?.cancel();
        this.setData({
            mixedAutoFollow: true,
            startMeasureIndex: idx,
            startMeasureNumber: m.measure,
            activeMeasureIndex: idx,
            activeMeasureId: 'm-' + idx,
            currentMeasure: m.measure,
            currentBeat: 1,
            currentBpm: Math.round(effectiveBpmAt(this.plan.tempos, m.startBeat)),
            countinBeats: Array.from({ length: count.count }, (v, k) => k + 1),
            inRest: !this.plan.notes.length || !!findRestAtSeconds(this.plan.rests, m.startSeconds),
        });
        this.syncMixedScore(true);
    },

    handleMeasureTap(e) {
        if (this.data.settingsLocked) return;
        const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.index);
        if (Number.isInteger(idx)) this.setStartMeasure(idx);
    },

    handleResetStartMeasure() {
        this.setStartMeasure(0);
    },

    handleMixChange(event) {
        const mode = event?.currentTarget?.dataset?.mode;
        if (this.data.settingsLocked || !MIX_MODES.includes(mode) || mode === this.data.mixMode) return;
        if (mode === 'piano' && !this.data.hasPiano) {
            this.setData({ notice: this.data.branding.practice.pianoUnavailable });
            return;
        }
        if (this.data.previewing) this.stopPreview();
        this.setData({ mixMode: mode });
    },

    updateLoop(start, end, enabled) {
        if (this.data.settingsLocked || !this.plan?.measures.length) return;
        if (this.data.previewing) this.stopPreview();
        const measures = this.plan.measures;
        const range = normalizeLoopRange(measures.length, start, end, enabled && end != null);
        this.setData({
            loopEnabled: range.enabled,
            loopStartIndex: start == null ? null : range.startIndex,
            loopEndIndex: end == null ? null : range.endIndex,
            loopStartMeasure: start == null ? null : measures[range.startIndex].measure,
            loopEndMeasure: end == null ? null : measures[range.endIndex].measure,
            loopCount: 0,
        });
        this.syncMixedScore();
    },

    handleSetLoopA() {
        const idx = this.data.previewing ? this.data.activeMeasureIndex : this.data.startMeasureIndex;
        const end = this.data.loopEndIndex;
        this.updateLoop(idx, end == null ? null : Math.max(idx, end), this.data.loopEnabled);
    },

    handleSetLoopB() {
        const idx = this.data.previewing ? this.data.activeMeasureIndex : this.data.startMeasureIndex;
        this.updateLoop(this.data.loopStartIndex ?? 0, idx, true);
    },

    handleToggleLoop() {
        const { loopStartIndex, loopEndIndex, loopEnabled } = this.data;
        if (loopStartIndex != null && loopEndIndex != null) this.updateLoop(loopStartIndex, loopEndIndex, !loopEnabled);
    },

    handleClearLoop() {
        this.updateLoop(null, null, false);
    },

    playbackRange() {
        return {
            startMeasureIndex: this.data.startMeasureIndex,
            loop: { enabled: this.data.loopEnabled, startIndex: this.data.loopStartIndex, endIndex: this.data.loopEndIndex },
        };
    },

    mixSchedule(plan, accompanimentPlan, range) {
        const rolePlans = { [this.role]: plan };
        if (this.data.mixMode === 'lead' || this.data.mixMode === 'full') {
            for (const role of VALID_ROLES) {
                if (role !== this.role) rolePlans[role] = buildImportedPlan(this.model, role, plan.speed, this.planOptions);
            }
        }
        return buildMixSchedule({
            rolePlans, accompanimentPlan, activeRole: this.role, mixMode: this.data.mixMode,
            soloAccompaniment: this.data.pianoOn,
            measures: plan.measures, ...range,
            totalDurationSeconds: Math.max(plan.durationSeconds, accompanimentPlan?.durationSeconds ?? 0),
        });
    },

    handleBpmStep(e) {
        if (this.data.settingsLocked) return;
        const delta = Number(e.currentTarget.dataset.delta) || 0;
        this.bpm = clampPracticeBpm(this.bpmDefault, this.bpm + delta);
        this.rebuildPlan();
    },

    handleBpmInput(e) {
        if (this.data.settingsLocked) return;
        const raw = String((e && e.detail && e.detail.value) != null ? e.detail.value : '').trim();
        const value = Number(raw);
        if (raw === '' || !Number.isFinite(value) || value <= 0) {
            this.setData({ bpm: this.bpm });
            return;
        }
        this.bpm = clampPracticeBpm(this.bpmDefault, value);
        this.rebuildPlan();
    },

    toggleMetronome() {
        if (this.data.settingsLocked) return;
        const next = !this.data.metronomeOn;
        const patch = { metronomeOn: next };
        if (next && this.engine && !this.engine.available) {
            const text = (this.data.branding && this.data.branding.practice) || {};
            patch.notice = text.metronomeAudioUnavailable || '';
        }
        this.setData(patch);
        if (this.data.previewing) this.feedPreview();
    },

    togglePiano() {
        if (this.data.settingsLocked) return;
        if (!this.piano || !this.piano.supported()) {
            const text = (this.data.branding && this.data.branding.practice) || {};
            this.setData({ notice: text.pianoUnsupported || '' });
            return;
        }
        if (this.data.previewing) this.stopPreview();
        this.setData({ pianoOn: !this.data.pianoOn });
    },

    stopPreviewFollow() {
        if (this.previewFollowTimer != null) clearInterval(this.previewFollowTimer);
        this.previewFollowTimer = null;
    },

    followPreview(at, window) {
        this.stopPreviewFollow();
        this.previewFollowTimer = setInterval(() => {
            const elapsed = this.engine.now() - at;
            if (elapsed < 0) return;
            const offset = window.looping ? elapsed % window.windowDurationSeconds : elapsed;
            const position = window.windowStartSeconds + offset;
            if (this._previewIntroUntil != null && position >= this._previewIntroUntil) {
                this._previewIntroUntil = null;
                this.setData({ phaseText: this._previewActivePhaseText });
            }
            if (offset < window.windowDurationSeconds) this.updateScorePosition(position);
        }, 100);
    },

    stopPreview() {
        this.previewFeed?.stop();
        this.previewFeed = null;
        this._previewIntroUntil = null;
        this._previewActivePhaseText = '';
        this.stopPreviewFollow();
        this._previewGen = (this._previewGen || 0) + 1;
        if (this.previewTimer) {
            clearTimeout(this.previewTimer);
            this.previewTimer = null;
        }
        if (this.piano) this.piano.stopAll();
        this.engine?.stopTones?.();
        if (!this.data.previewing) return;
        const patch = { previewing: false };
        const fallbackNotice = this.data.branding?.practice?.previewFallback;
        if (fallbackNotice && this.data.notice === fallbackNotice) patch.notice = '';
        const idlePhase = this.data.phase === 'ready' || this.data.phase === 'denied';
        const index = this.data.startMeasureIndex;
        const start = idlePhase ? this.plan?.measures?.[index] : null;
        if (this.data.phase === 'ready') patch.phaseText = '';
        if (start) Object.assign(patch, {
            activeMeasureIndex: index,
            activeMeasureId: 'm-' + index,
            currentMeasure: start.measure,
            currentBeat: 1,
            currentBpm: Math.round(effectiveBpmAt(this.plan.tempos, start.startBeat)),
            inRest: !this.plan.notes.length || !!findRestAtSeconds(this.plan.rests, start.startSeconds),
            currentNoteKey: '',
            activeRestKey: '',
            progress: 0,
        });
        this.setData(patch);
        if (start) this.syncMixedScore(false);
    },

    async handlePreview() {
        const idlePhase = () => this.data.phase === 'ready' || this.data.phase === 'denied';
        if (this._pageHidden || this._unloaded || this.data.previewing || this.data.settingsLocked
            || this._startToken || this._starting || !idlePhase() || !this.plan) return;
        const text = this.data.branding.practice;
        const engine = this.engine;
        const plan = this.plan;
        const sessionGen = this._sessionGen;
        const token = ++this._previewGen;
        const current = () => token === this._previewGen && sessionGen === this._sessionGen
            && !this._pageHidden && !this._unloaded && !this._starting && !this.data.settingsLocked
            && idlePhase() && plan === this.plan && engine === this.engine;
        const showFailure = (error) => {
            if (!current()) return;
            this.stopPreview();
            this.setData({ notice: text.pianoFailed + (error?.message ? '（' + error.message + '）' : '') });
        };

        try {
            const ready = engine.ensureReady?.();
            this.setData({ previewing: true, progress: 0, phaseText: text.previewPreparing });
            if (ready && await ready === false) {
                if (current()) this.stopPreview();
                return;
            }
            if (!current()) return;

            const accompaniment = this.data.hasPiano && (this.data.mixMode !== 'solo' || this.data.pianoOn)
                ? buildAccompanimentPlan(this.model, plan.speed) : null;
            const mix = this.mixSchedule(plan, accompaniment, this.playbackRange());
            const { window } = mix;
            const hasClicks = this.data.metronomeOn && this.clicks.some(({ seconds }) =>
                seconds >= window.windowStartSeconds && seconds < window.windowEndSeconds);
            if (mix.pianoUnavailable || (!mix.hasPlayableNotes && !hasClicks) || !engine.available) {
                this.stopPreview();
                const notice = mix.pianoUnavailable ? text.pianoUnavailable
                    : !mix.hasPlayableNotes ? text.noPlayableNotes : text.audioUnsupported;
                this.setData({ notice });
                return;
            }

            const piano = this.piano;
            let useSynth = mix.hasPlayableNotes && !piano?.supported();
            if (mix.hasPlayableNotes && !useSynth) {
                try {
                    await piano.prepare(mix.events.map(({ note }) => note));
                } catch (error) {
                    if (!current()) return;
                    if (!engine.available) throw error;
                    useSynth = true;
                }
            }
            if (!current() || piano !== this.piano) return;

            const firstEventSec = mix.events[0]?.fromSeconds;
            this._previewActivePhaseText = useSynth || !mix.hasPlayableNotes ? text.previewing : text.previewWithSamples;
            let phaseText = this._previewActivePhaseText;
            if (firstEventSec > window.windowStartSeconds + 2.5) {
                this._previewIntroUntil = firstEventSec;
                const entry = plan.measures[findMeasureIndexAtSeconds(plan.measures, firstEventSec)];
                phaseText = text.previewRestPrefix + (entry?.measure ?? window.startMeasure ?? 1) + text.previewRestSuffix;
                if (this.data.mixMode === 'solo' && this.data.hasPiano && !this.data.pianoOn) {
                    phaseText += text.previewRestSoloHint;
                }
            }

            const at = engine.now() + 0.1;
            this.previewFeed = createPreviewFeed(engine, piano, mix, at, {
                lookaheadSeconds: 1.5, pollMs: FEED_INTERVAL_MS, useSynth, onError: showFailure,
                clicks: this.clicks, metronomeOn: () => this.data.metronomeOn,
            });
            this.previewFeed.start();
            if (!current()) return;
            this.setData({ phaseText, notice: useSynth ? text.previewFallback : '' });
            this.updateScorePosition(window.windowStartSeconds);
            this.followPreview(at, window);
            if (!window.looping) {
                this.previewTimer = setTimeout(() => {
                    if (current()) this.stopPreview();
                }, Math.max(4, (at + window.windowDurationSeconds + RELEASE - engine.now()) * 1000));
            }
        } catch (error) {
            showFailure(error);
        }
    },

    feedPreview() { this.previewFeed?.feed(); },

    /** 从练唱页打开同一首曲子的四声部混排总谱，并高亮当前声部。 */
    handleScore() {
        if (this.data.settingsLocked) return;
        wx.navigateTo({
            url: '/pages/scoreview/scoreview?songId=' + encodeURIComponent(this.songId)
                + '&role=' + encodeURIComponent(this.role)
                + '&fromPractice=1'
                + '&bpm=' + encodeURIComponent(this.bpm)
                + (this.data.isDraft ? '&draft=1' : ''),
        });
    },

    toggleFeedback(event) {
        if (this.data.settingsLocked || !this.data.micSupported) return;
        this.setData({ demoMode: !event.detail.value });
    },

    async handleCue() {
        const engine = this.engine;
        if (!this.plan || !engine || this._pageHidden || this._starting || this.data.settingsLocked
            || this.data.phase === 'leadin' || this.data.phase === 'practicing') return;
        const gen = this._sessionGen;
        try {
            const ready = engine.ensureReady?.();
            if (ready && await ready === false) return;
        } catch (_) { return; }
        if (!engine.available || gen !== this._sessionGen || engine !== this.engine || this._starting) return;
        const window = resolvePlaybackWindow(this.plan.measures, {
            ...this.playbackRange(), durationSeconds: this.plan.durationSeconds,
        });
        const cuePitch = resolveWindowCuePitch(this.plan, window);
        if (cuePitch === null) {
            const text = (this.data.branding && this.data.branding.practice) || {};
            this.setData({ notice: text.noPlayableNotes || text.emptyRole || '' });
            return;
        }
        if (this.data.previewing) this.stopPreview();
        engine.stopTones?.();
        this.piano?.stopSingleNote?.();
        const cue = this.piano?.supported() && this.piano.decodedCount > 0
            && this.piano.scheduleCue(cuePitch, this.engine.now() + 0.05);
        if (!cue) this.engine.playTone(cuePitch, CUE_SECONDS);
    },

    async handleStart() {
        if (
            this._pageHidden ||
            this._unloaded ||
            this._startToken ||
            this._starting ||
            this.data.phase === 'leadin' ||
            this.data.phase === 'practicing' ||
            this.data.phase === 'unsupported'
        ) return;
        this.stopPreview();
        const gen = this._sessionGen || 0;
        const myStart = (this._startSeq = (this._startSeq || 0) + 1);
        const text = (this.data.branding && this.data.branding.practice) || {};
        this._startToken = myStart;
        this._starting = true;
        try {
            try {
                const ready = this.engine.ensureReady?.();
                if (ready && await ready === false) return;
            } catch (_) {
                if (gen !== this._sessionGen || this._unloaded) return;
                this.engine.close();
                this.setData({ audioAvailable: false, pianoAvailable: false, pianoOn: false, notice: text.audioUnsupported });
            }
            if (gen !== this._sessionGen || this._unloaded || this._startToken !== myStart) return;
            if (this.data.demoMode || !this.data.micSupported) {
                // 无录音能力：只走时间线与谱面跟随，不采集、不评分、不产出成绩
                await this.beginAttempt({ demo: true, gen, startToken: myStart });
                return;
            }
            try {
                await ensureRecordPermission();
                if (gen !== (this._sessionGen || 0) || this._unloaded || this._startToken !== myStart) return;
                this.ensureRecorder();
            } catch (err) {
                if (gen !== (this._sessionGen || 0) || this._unloaded || this._startToken !== myStart) return;
                if (err && err.code === 'RECORDER_UNAVAILABLE') {
                    // 宿主没有录音接口（预览环境/低版本基础库）：降级为跟谱演示
                    this.setData({
                        demoMode: true,
                        micSupported: false,
                        notice: text.micUnsupported || '',
                    });
                    await this.beginAttempt({ demo: true, gen, startToken: myStart });
                    return;
                }
                this.setData({ phase: 'denied', phaseText: text.micDenied || '' });
                // 引导到设置页开启录音权限（部分宿主无该接口，忽略失败）
                try {
                    if (typeof wx.openSetting === 'function') wx.openSetting();
                } catch (openErr) {
                    /* 不支持设置页时仅提示 */
                }
                return;
            }
            if (gen !== (this._sessionGen || 0) || this._unloaded || this._startToken !== myStart) return;
            await this.beginAttempt({ gen, startToken: myStart });
        } finally {
            if (this._startToken === myStart) {
                this._startToken = 0;
                this._starting = false;
            }
        }
    },

    async beginAttempt(options) {
        const gen = (options && options.gen !== undefined) ? options.gen : (this._sessionGen || 0);
        const startToken = options && options.startToken;
        if (
            gen !== (this._sessionGen || 0) ||
            this._pageHidden ||
            this._unloaded ||
            (startToken !== undefined && this._startToken !== startToken)
        ) return;
        this._handoffResult = false;
        this.clearTimers();
        if (app && app.globalData) app.globalData.lastPractice = null;

        const demo = !!(options && options.demo);
        this.demo = demo;
        this.attempt += 1;
        this.analyzer = new WindowedPitchAnalyzer(REQUEST_SAMPLE_RATE);

        // 开始即冻结一份计划：本次尝试期间设置不可改，避免新旧数据混入
        const plan = this.plan;
        const range = this.playbackRange();
        const window = resolvePlaybackWindow(plan.measures, { ...range, durationSeconds: plan.durationSeconds });
        const fromSeconds = window.windowStartSeconds;
        this.loopEndSeconds = window.looping && window.windowDurationSeconds > 0 ? window.windowEndSeconds : null;
        this.comparisonPlan = plan;
        if (this.loopEndSeconds != null) {
            const end = this.loopEndSeconds;
            const clip = (notes) => notes.filter((note) =>
                note.startSeconds < end && note.endSeconds > fromSeconds).map((note) => ({
                ...note, startSeconds: Math.max(fromSeconds, note.startSeconds), endSeconds: Math.min(end, note.endSeconds),
            }));
            this.comparisonPlan = { ...plan, notes: clip(plan.notes), rests: clip(plan.rests), durationSeconds: end };
        }
        const cuePitch = resolveWindowCuePitch(plan, window);
        this.loopPasses = this.loopEndSeconds != null && !demo ? new Map() : null;
        this.comparison = demo || this.loopPasses ? null : this.createComparison();
        this.setData({ settingsLocked: true });

        // 钢琴采样需异步解码；失败时如实提示并关闭跟唱，不阻塞练唱本身
        const piano = this.piano;
        this.accompanimentNotes = [];
        this.mixEvents = null;
        if (this.data.pianoOn && piano && piano.supported()) {
            try {
                const accompaniment = buildAccompanimentPlan(this.model, plan.speed);
                const mix = this.data.mixMode === 'solo' ? null : this.mixSchedule(plan, accompaniment, range);
                const notes = mix ? mix.events.map(({ note }) => note) : [...plan.notes, ...(accompaniment?.notes || [])];
                if (mix && cuePitch !== null) notes.push({ pitch: cuePitch });
                await piano.prepare(notes);
                if (gen !== this._sessionGen || this._unloaded
                    || (startToken !== undefined && this._startToken !== startToken) || piano !== this.piano) return;
                if (mix) {
                    this.mixEvents = mix.events;
                    if (mix.pianoUnavailable) this.setData({ notice: this.data.branding.practice.pianoUnavailable });
                } else {
                    this.accompanimentNotes = accompaniment?.notes || [];
                }
            } catch (err) {
                if (
                    gen !== (this._sessionGen || 0) ||
                    this._unloaded ||
                    (startToken !== undefined && this._startToken !== startToken) ||
                    piano !== this.piano
                ) {
                    return;
                }
                const text = (this.data.branding && this.data.branding.practice) || {};
                this.setData({
                    pianoOn: false,
                    notice: (text.pianoFailed || '') + (err && err.message ? '（' + err.message + '）' : ''),
                });
            }
            if (
                gen !== (this._sessionGen || 0) ||
                this._unloaded ||
                (startToken !== undefined && this._startToken !== startToken) ||
                piano !== this.piano
            ) {
                return;
            }
        }

        const startIdx = window.startIndex;
        const startM = plan.measures[startIdx] || null;
        this.startFromSeconds = fromSeconds;

        const t0 = this.engine.now() + 0.05;
        const count = countInInfo(plan, fromSeconds);
        this.countIn = count;
        const countStart = cuePitch !== null ? t0 + CUE_SECONDS + RELEASE + CUE_GAP_SECONDS : t0;
        this.countStartClock = countStart;
        // planStartClock 对应计划 0 秒；从第 k 小节起唱时，预备拍结束时刻对齐计划 fromSeconds
        this.planStartClock = countStart + count.count * count.step - fromSeconds;
        this.initialLoopBase = this.planStartClock;
        this.loopFirstStartClock = this.initialLoopBase + fromSeconds;
        this.loopSpan = this.loopEndSeconds == null ? 0 : window.windowDurationSeconds;
        this.passIndex = 0;
        this.audioPassIndex = 0;

        // 调度起音与预备拍（音频时钟调度，不用消息到达时间推测拍位）
        if (this.engine.available) {
            if (cuePitch !== null) {
                const cue = this.data.pianoOn && piano?.supported() && piano.scheduleCue(cuePitch, t0);
                if (!cue) this.engine.playTone(cuePitch, CUE_SECONDS, t0);
            }
            for (let k = 0; k < count.count; k++) {
                this.engine.playClick(countStart + k * count.step, k === 0);
            }
        }

        // 持续节拍器：40ms 轮询 + 200ms 前瞻，音频时钟为唯一权威
        const clicks = this.loopEndSeconds == null ? this.clicks
            : this.clicks.filter((click) => click.seconds < this.loopEndSeconds - 1e-6);
        this.clickFeed = new ClickFeed(clicks, {
            base: this.planStartClock,
            now: () => this.engine.now(),
            emit: (at, click) => {
                const passEndClock = this.loopEndSeconds == null ? undefined : this.clickFeed.base + this.loopEndSeconds;
                this.engine.playClick(at, click.down, passEndClock);
            },
            lookahead: LOOKAHEAD_SECONDS,
        });
        if (fromSeconds > 0) this.clickFeed.reset(fromSeconds);

        this.resetAudioCursors();
        this.setData({
            phase: 'leadin',
            leadinBeat: 0,
            statusText: '',
            statusKind: 'neutral',
            progress: Math.min(100, Math.max(0, (fromSeconds / Math.max(1e-6, plan.durationSeconds)) * 100)),
            countinBeats: Array.from({ length: count.count }, (v, k) => k + 1),
            activeMeasureIndex: startIdx,
            activeMeasureId: 'm-' + startIdx,
            currentMeasure: startM ? startM.measure : 1,
            currentBeat: 1,
            currentBpm: Math.round(effectiveBpmAt(plan.tempos, startM ? startM.startBeat : 0)),
            loopCount: 0,
        });
        this.syncMixedScore();
        this.timer = setInterval(() => this.tick(), 100);
        this.feedTimer = setInterval(() => this.feedAudio(), FEED_INTERVAL_MS);
        this.armLoopTimer();
        this.feedAudio();
        this.recordAnchor = this.engine.now();
        if (this.recorder && !demo) this.recorder.start();
    },

    createComparison() {
        return new PracticeComparison(
            this.comparisonPlan, this.songId, this.attempt, REQUEST_SAMPLE_RATE,
            { seconds: 0, calibrated: false },
        );
    },

    resetAudioCursors() {
        const start = this.startFromSeconds;
        const notes = this.plan.notes;
        this.noteIndex = notes.findIndex((note) => note.endSeconds > start + 1e-6);
        if (this.noteIndex < 0) this.noteIndex = notes.length;
        this.accompanimentIndex = this.accompanimentNotes.findIndex((note) => note.endSeconds > start + 1e-6);
        if (this.accompanimentIndex < 0) this.accompanimentIndex = this.accompanimentNotes.length;
        this.mixEventIndex = 0;
    },

    loopBase(index) {
        return this.initialLoopBase + index * this.loopSpan;
    },

    loopIndexAt(clock) {
        // Resolve rounding at a seam against the same clock used to schedule audio.
        if (clock < this.loopFirstStartClock) return -1;
        const index = Math.floor((clock - this.loopFirstStartClock) / this.loopSpan);
        if (clock >= this.loopBase(index) + this.loopEndSeconds) return index + 1;
        if (index > 0 && clock < this.loopBase(index - 1) + this.loopEndSeconds) return index - 1;
        return index;
    },

    loopPass(index) {
        let pass = this.loopPasses.get(index);
        if (!pass) {
            const base = this.loopBase(index);
            pass = {
                index, base,
                start: base + this.startFromSeconds,
                end: base + this.loopEndSeconds,
                comparison: this.createComparison(),
            };
            this.loopPasses.set(index, pass);
        }
        return pass;
    },

    armLoopTimer() {
        if (this.loopEndSeconds == null) return;
        if (this.loopTimer) clearTimeout(this.loopTimer);
        const gen = this._sessionGen;
        const base = this.planStartClock;
        const at = base + this.loopEndSeconds;
        this.loopTimer = setTimeout(() => {
            this.loopTimer = null;
            if (gen !== this._sessionGen || base !== this.planStartClock || !this.data.settingsLocked) return;
            if (this.engine.now() >= at) this.tick();
            else this.armLoopTimer();
        }, Math.max(4, (at - this.engine.now()) * 1000));
    },

    /** 前瞻喂拍：持续节拍器与钢琴跟唱各自独立，互不影响。 */
    feedAudio() {
        if (this.data.phase !== 'leadin' && this.data.phase !== 'practicing') return;
        const now = this.engine.now();
        const horizon = now + LOOKAHEAD_SECONDS;
        if (this.loopEndSeconds == null) {
            this.feedAudioPass(this.planStartClock, horizon, -Infinity);
            return;
        }
        const current = Math.max(0, this.loopIndexAt(now));
        const setPass = (index) => {
            this.audioPassIndex = index;
            this.clickFeed.base = this.loopBase(index);
            this.clickFeed.reset(this.startFromSeconds);
            this.resetAudioCursors();
        };
        if (current > this.audioPassIndex) setPass(current);
        // Once the horizon crosses B, the outgoing pass is fully queued.
        // Continue feeding on the next pass's fixed base before its first beat.
        while (true) {
            const base = this.loopBase(this.audioPassIndex);
            this.feedAudioPass(base, horizon, now);
            if (this.loopBase(this.audioPassIndex + 1) + this.startFromSeconds >= horizon) break;
            setPass(this.audioPassIndex + 1);
        }
    },

    feedAudioPass(base, horizon, earliest) {
        if (this.data.metronomeOn && this.clickFeed) this.clickFeed.feed(earliest);
        if (!this.data.pianoOn || !this.piano.supported()) return;
        const start = Math.max(this.startFromSeconds, earliest - base);
        if (this.mixEvents) {
            while (this.mixEventIndex < this.mixEvents.length) {
                const event = this.mixEvents[this.mixEventIndex];
                if (base + event.fromSeconds >= horizon) break;
                const from = Math.max(start, event.fromSeconds);
                if (event.note.endSeconds > from + 1e-6) {
                    this.piano.scheduleNote(event.note, base, event.gain, from, false, false, event.maxEndSeconds);
                }
                this.mixEventIndex += 1;
            }
            return;
        }
        const end = this.loopEndSeconds ?? Infinity;
        while (this.noteIndex < this.plan.notes.length) {
            const note = this.plan.notes[this.noteIndex];
            if (note.startSeconds >= end - 1e-6 || base + note.startSeconds >= horizon) break;
            const from = Math.max(start, note.startSeconds);
            if (base + from >= horizon) break;
            if (note.endSeconds > from + 1e-6) {
                if (this.loopEndSeconds == null && from === note.startSeconds) {
                    schedulePlanNote((n, at) => this.piano.scheduleNote(n, at), note, base);
                } else {
                    this.piano.scheduleNote(note, base, 1, from, false, false, this.loopEndSeconds ?? undefined);
                }
            }
            this.noteIndex += 1;
        }
        while (this.accompanimentIndex < this.accompanimentNotes.length) {
            const note = this.accompanimentNotes[this.accompanimentIndex];
            if (note.startSeconds >= end - 1e-6 || base + note.startSeconds >= horizon) break;
            const from = Math.max(start, note.startSeconds);
            if (base + from >= horizon) break;
            if (note.endSeconds > from + 1e-6) {
                this.piano.scheduleAccompaniment(note, base, from, this.loopEndSeconds ?? undefined);
            }
            this.accompanimentIndex += 1;
        }
    },

    tick() {
        if (!this.plan || (this.data.phase !== 'leadin' && this.data.phase !== 'practicing')) return;
        const now = this.engine.now();
        const fromSec = this.startFromSeconds || 0;
        let seconds = now - this.planStartClock;
        if (seconds < fromSec - 1e-6) {
            const count = this.countIn || countInInfo(this.plan, fromSec);
            const countStart = (this.countStartClock !== undefined && this.countStartClock !== null)
                ? this.countStartClock
                : (this.planStartClock + fromSec - count.count * count.step);
            let leadinBeat = 0;
            if (now >= countStart - 1e-6) {
                const rawBeat = Math.floor((now - countStart) / count.step) + 1;
                leadinBeat = Math.min(count.count, Math.max(1, rawBeat));
            }
            this.setData({
                leadinBeat,
                phase: 'leadin',
            });
            return;
        }
        if (this.data.phase !== 'practicing') {
            const text = (this.data.branding && this.data.branding.practice) || {};
            this.setData({
                phase: 'practicing',
                leadinBeat: 0,
                statusText: this.demo ? (text.demoRunning || '') : '',
                statusKind: 'neutral',
            });
        }
        if (this.loopEndSeconds != null) {
            const index = this.loopIndexAt(now);
            if (index > this.passIndex) {
                this.passIndex = index;
                this.planStartClock = this.loopBase(index);
                seconds = Math.max(fromSec, now - this.planStartClock);
                this.setData({ loopCount: index, statusText: '', statusKind: 'neutral' });
                this.armLoopTimer();
                this.feedAudio();
            }
        } else if (seconds >= this.plan.durationSeconds) {
            this.handleStop();
            return;
        }

        this.updateScorePosition(seconds);
    },

    updateScorePosition(seconds) {
        const note = findNoteAtSeconds(this.plan.notes, seconds);
        const rest = note ? null : findRestAtSeconds(this.plan.rests, seconds);
        const mFound = findMeasureAtSeconds(this.plan.measures, seconds);
        const m = mFound.item;
        const beat = this.tempoClock ? this.tempoClock.beatAt(seconds) : 0;
        let currentBeat = 1;
        if (m) {
            const beatType = m.beatType || (m.time && m.time.beatType) || this.plan.beatType || 4;
            const beats = m.beats || (m.time && m.time.beats) || this.plan.beatsPerMeasure || 4;
            const rel = Math.max(0, beat - m.startBeat) * (beatType / 4);
            currentBeat = Math.min(beats, Math.max(1, Math.floor(rel + 1e-6) + 1));
        }
        const currentBpm = Math.round(effectiveBpmAt(this.plan.tempos, beat));
        const activeMeasureIndex = mFound.index;
        let activeRestKey = '';
        if (!note && rest) {
            const row = this.data.scoreRows && this.data.scoreRows[activeMeasureIndex];
            const restToken = row && Array.isArray(row.notes)
                ? row.notes.find((t) => t.isRest && t.startSeconds <= seconds + 1e-9 && t.endSeconds > seconds)
                : null;
            activeRestKey = restToken ? restToken.key : ('rest-' + activeMeasureIndex + '-0');
        }

        const measureChanged = activeMeasureIndex !== this.data.activeMeasureIndex;
        this.setData({
            currentNoteKey: note ? note.key : '',
            activeRestKey,
            activeMeasureIndex,
            ...(measureChanged ? { activeMeasureId: 'm-' + activeMeasureIndex } : {}),
            currentMeasure: m ? m.measure : 1,
            currentBeat,
            currentBpm,
            inRest: !note && !!rest,
            progress: Math.min(100, Math.max(0, (seconds / this.plan.durationSeconds) * 100)),
        });
        if (measureChanged) this.syncMixedScore();
    },

    handleBlock(block, firstFrame) {
        if (this.data.phase !== 'leadin' && this.data.phase !== 'practicing') return;
        const windowFits = this.loopPasses ? (audioTime) => {
            const clock = this.recordAnchor + audioTime;
            const halfWindow = this.analyzer.windowSeconds / 2;
            const index = this.loopIndexAt(clock);
            const base = this.loopBase(index);
            return index >= 0
                && clock - halfWindow >= base + this.startFromSeconds - 1e-9
                && clock + halfWindow <= base + this.loopEndSeconds + 1e-9;
        } : undefined;
        const pushed = this.analyzer.push(block, firstFrame, windowFits);
        if (this.loopPasses) {
            if (pushed.gap) {
                const from = this.recordAnchor + pushed.gap.from;
                const to = this.recordAnchor + pushed.gap.to;
                for (let index = Math.max(0, this.loopIndexAt(from)); this.loopBase(index) + this.startFromSeconds < to; index++) {
                    const pass = this.loopPass(index);
                    pass.comparison.gap({
                        from: Math.max(from, pass.start) - pass.base,
                        to: Math.min(to, pass.end) - pass.base,
                    });
                }
            }
            for (const frame of pushed.frames) {
                const clock = this.recordAnchor + frame.audioTime;
                const index = this.loopIndexAt(clock);
                if (index < 0) continue;
                const pass = this.loopPass(index);
                const seconds = clock - pass.base;
                pass.comparison.add(frame, seconds, true, this.startFromSeconds);
                if (index === this.passIndex && this.data.phase === 'practicing') this.showLive(frame, seconds);
            }
            return;
        }
        if (pushed.gap && this.comparison) {
            this.comparison.gap({
                from: this.clockOfAudio(pushed.gap.from),
                to: this.clockOfAudio(pushed.gap.to),
            });
        }
        const floor = this.startFromSeconds || 0;
        for (const frame of pushed.frames) {
            const planSeconds = this.clockOfAudio(frame.audioTime);
            const active = this.data.phase === 'practicing' && planSeconds >= floor;
            if (this.comparison) this.comparison.add(frame, planSeconds, active, floor);
            if (active) this.showLive(frame, planSeconds);
        }
    },

    /** 分析帧的采样时间 → 计划时间线（秒）。 */
    clockOfAudio(audioTime) {
        return audioTime + (this.recordAnchor - this.planStartClock);
    },

    showLive(frame, planSeconds) {
        const live = liveComparison(this.plan, frame, planSeconds, REQUEST_SAMPLE_RATE);
        const text = (this.data.branding && this.data.branding.practice) || {};
        const map = {
            correct: { t: text.statusCorrect, k: 'correct' },
            sharp: { t: text.statusSharp, k: 'off' },
            flat: { t: text.statusFlat, k: 'off' },
            'octave-high': { t: text.statusOctaveHigh, k: 'off' },
            'octave-low': { t: text.statusOctaveLow, k: 'off' },
            silent: { t: text.statusSilent, k: 'neutral' },
            uncertain: { t: text.statusUncertain, k: 'neutral' },
            transition: { t: text.statusTransition, k: 'neutral' },
            'rest-voice': { t: text.statusRest, k: 'neutral' },
        };
        const shown = map[live.state] || { t: '', k: 'neutral' };
        const cents = live.cents === undefined ? 0 : Math.max(-100, Math.min(100, live.cents));
        this.setData({
            statusText: shown.t,
            statusKind: shown.k,
            centsOffset: (cents + 100) / 2,
            currentNoteKey: live.key || this.data.currentNoteKey,
        });
    },

    handleMicFailure() {
        if (this.recorder) this.recorder.stop();
        this.comparison = null;
        this.loopPasses = null;
        this.clearTimers();
        const text = (this.data.branding && this.data.branding.practice) || {};
        this.setData({ phase: 'denied', phaseText: text.micDenied || '', settingsLocked: false });
    },

    handleInterruption() {
        // 系统音频中断：停止本次尝试，保留看谱与起音功能
        if (this.recorder) this.recorder.stop();
        this.loopPasses = null;
        this.clearTimers();
        this.setData({
            phase: 'ready',
            phaseText: '',
            statusText: '',
            statusKind: 'neutral',
            settingsLocked: false,
        });
    },

    handleStop() {
        if (this.data.phase !== 'leadin' && this.data.phase !== 'practicing') return;
        if (this.recorder) this.recorder.stop();
        this.finishAttempt();
    },

    handleUnexpectedStop() {
        if (this.data.phase !== 'leadin' && this.data.phase !== 'practicing') return;
        const notice = this.data.branding.practice.recordingEnded;
        this.finishAttempt(notice);
    },

    finishAttempt(notice) {
        const now = this.engine.now();
        this.clearTimers();
        this.setData({ settingsLocked: false });
        if (this.demo) {
            // 跟谱演示不产生任何评分数据，直接回到就绪态并如实说明
            this.demo = false;
            const text = (this.data.branding && this.data.branding.practice) || {};
            this.setData({
                phase: 'ready',
                phaseText: '',
                statusText: '',
                statusKind: 'neutral',
                progress: 0,
                currentNoteKey: '',
                activeRestKey: '',
                notice: text.demoFinished || '',
            });
            return;
        }
        let result = this.comparison?.result() ?? null;
        if (this.loopPasses) {
            const index = this.loopIndexAt(now);
            result = this.loopPasses.get(index)?.comparison.result() ?? null;
            if (!result?.judgedSeconds && !result?.restVoicingSeconds) {
                let completed;
                for (const pass of this.loopPasses.values()) {
                    if (pass.end <= now && (!completed || pass.index > completed.index)) completed = pass;
                }
                if (completed) result = completed.comparison.result();
            }
        }
        this.comparison = null;
        this.loopPasses = null;
        const notifyEnded = notice ? () => wx.showToast?.({ title: notice, icon: 'none' }) : undefined;
        if (notice) {
            this.setData({ phase: 'ready', phaseText: '', statusText: '', statusKind: 'neutral', notice });
            if (result && !result.judgedSeconds && !result.restVoicingSeconds) result = null;
        }
        if (!result) {
            // 没有有效分析数据（如刚点开始就结束）：回到就绪态，不产出空总结
            this.setData({ phase: 'ready', phaseText: '', statusText: '', statusKind: 'neutral', activeRestKey: '' });
            notifyEnded?.();
            return;
        }
        app.globalData.lastPractice = {
            result,
            songTitle: this.data.songTitle,
            roleName: this.data.roleName,
            songId: this.songId,
            role: this.role,
            attempt: this.attempt,
            bpm: this.bpm,
            measureNumbers: (this.plan && this.plan.measures ? this.plan.measures : []).map((m) => m.measure),
        };
        this._handoffResult = true;
        wx.redirectTo({
            url: '/pages/result/result',
            fail: () => {
                this._handoffResult = false;
                if (app && app.globalData) app.globalData.lastPractice = null;
                this.setData({ phase: 'ready', phaseText: '', statusText: '', statusKind: 'neutral', activeRestKey: '' });
            },
            complete: notifyEnded,
        });
    },
});
