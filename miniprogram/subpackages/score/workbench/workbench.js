const app = getApp();
const {
  buildScoreData, buildFullScoreSource, buildFallbackSystems, buildSourcePlayback, loadScoreRecord,
  assertConfirmedScoreModel, isUnconfirmedUnisonDraft,
} = require('../utils/scoredata.js');
const { MIX_MODES, MIX_CHANNELS, MAX_CHANNEL_GAIN, createChannelMixState, buildMixSchedule,
  normalizeLoopRange, resolveOccurrenceIndex, findMeasureIndexAtSeconds } = require('../utils/mixer.js');
const defaultBranding = require('../../../config/branding.js');
const { getAudioRoute } = require('../../../utils/audio-option.js');
const { getUserProfile } = require('../../../utils/user-profile.js');
const {
  layoutScore,
  getScoreCoreSync,
  loadScoreCore,
  layoutFullScore,
  choirFocusPartIndices,
} = require('../utils/scorelayout.js');
const { renderVisible, renderVisibleFull, findHitNoteTarget, findHitMeasureTarget } = require('../utils/scorerender.js');
const {
  clampScrollTop, visibleMeasureNumberAt, clampPan, createGestureArbitrator, createScrollViewSync, resolveCanvasTapPoint, queryCanvasTapRect,
} = require('../utils/scorebrowse.js');
const {
  getSong,
  putSong,
  normalizeSongRights,
  confirmSongRights,
  checkSongExportRights,
} = require('../../../utils/songstore.js');
const { CLOUD_ENV_ID, ENABLE_CHOIR_WORKSPACE } = require('../../../utils/cloud-config.js');
const { sha256Text } = require('../../../utils/sha256.js');
const { getOmr, savePageTempImage, cleanupPageTempImages, unresolvedItemsOf } = require('../../../utils/omrstore.js');
const { assertPdfExportRights, exportScorePdf } = require('../utils/scorepdf.js');

const { getModule, loadModule, getPracticeModules, loadPracticeModules,
  WorkbenchAudioBridge, WorkbenchScoringBridge } = require('./bridges.js');
const { listBookmarks, addBookmark, removeBookmark, resolveBookmarkForScore,
  sourceMeasureIdOf } = require('../utils/bookmarks.js');

const { getDemoSongById } = require('../../../data/songs.js');
const {
    buildAccompanimentPlan,
    buildImportedPlan,
    sourceDocOf,
    pianoPartIdsOf,
    effectiveBpmAt,
    tempoEventsInMeasure,
    TempoClock,
} = require('../../../utils/songplan.js');
const { RELEASE, schedulePlanNote } = require('../../../utils/piano-schedule.js');

const practiceScoreModules = {
  notedisplay: require('../utils/notedisplay.js'),
  scoredata: require('../utils/scoredata.js'),
  scorelayout: require('../utils/scorelayout.js'),
  scorerender: require('../utils/scorerender.js'),
  scorebrowse: require('../utils/scorebrowse.js'),
  mixer: require('../utils/mixer.js'),
};

/** 起音时长与间隙，语义同网页版 transport.ts::start：起音 0.6s → 停 300ms → 预备拍。 */
const { ensurePrivacyConsent } = require('../../../utils/privacy.js');

function setUpdaterBusy(task, active) {
  const updater = typeof getApp === 'function' ? getApp()?.updater : null;
  if (active) updater?.setBusyTask?.(task);
  else updater?.clearBusyTask?.(task);
}

const CUE_SECONDS = 0.6;
const CUE_GAP_SECONDS = 0.3;
const VALID_ROLES = ['S', 'A', 'T', 'B'];
function resolveDefaultRole(options) {
  const explicit = options && (options.role !== undefined && options.role !== '' ? options.role : options.part);
  if (explicit !== undefined && explicit !== '') return explicit;
  const profilePart = getUserProfile().defaultPart;
  return VALID_ROLES.includes(profilePart) ? profilePart : 'S';
}
const TOOLBAR_HEIGHT = 48;
const CAL_STORAGE_KEY = 'dolce_latency_cal_v1';
const LAST_RESULT_FALLBACK_KEY = 'dolce_last_practice_result_v1';
const SPEAKER_SCORING_ENABLED = false;
const RECORDER_SETTLE_TIMEOUT_MS = 800;
const PLAYBACK_ANCHOR_LEAD_SECONDS = 0.12;

function readStoredCalibration() {
    if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') return null;
    try {
        const raw = wx.getStorageSync(CAL_STORAGE_KEY);
        if (!raw || typeof raw !== 'object') return null;
        const seconds = Number(raw.seconds);
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 0.6) return null;
        return {
            calibrated: Boolean(raw.calibrated),
            seconds,
            ms: Number.isFinite(Number(raw.ms)) ? Math.round(Number(raw.ms)) : Math.round(seconds * 1000),
            invalidatedReason: typeof raw.invalidatedReason === 'string' ? raw.invalidatedReason : '',
        };
    } catch (_) {
        return null;
    }
}

function invalidateStoredCalibration(reason) {
    if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function' || typeof wx.setStorageSync !== 'function') return;
    try {
        const raw = wx.getStorageSync(CAL_STORAGE_KEY);
        if (!raw || typeof raw !== 'object') return;
        if (!raw.calibrated && raw.invalidatedReason === (reason || 'invalidated')) return;
        wx.setStorageSync(CAL_STORAGE_KEY, {
            ...raw,
            calibrated: false,
            invalidatedReason: reason || 'invalidated',
            updatedAt: Date.now(),
        });
    } catch (_) { /* 忽略存储异常 */ }
}

function resolveWindowCuePitch(plan, window) {
    const note = plan.notes.find((note) =>
        note.startSeconds >= window.windowStartSeconds - 1e-6
        && note.startSeconds < window.windowEndSeconds - 1e-6
        && note.endSeconds > window.windowStartSeconds + 1e-6);
    return note?.pitch ?? null;
}

function loopEndpoint(measures, index) {
    const measure = index == null ? null : measures[index];
    const repeated = measure && measures.some((other) => other !== measure && other.measure === measure.measure);
    return { occurrence: measure ? measure.occurrenceIndex ?? index : null,
        pass: repeated ? measure.occurrence ?? measures.slice(0, index + 1).filter((other) => other.measure === measure.measure).length : null };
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
    privacyDeclined: '未同意隐私指引，已切换为只听/跟谱模式，不启用麦克风。',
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
    bpmLabel: defaultBranding.practice.bpmLabel,
    bpmUnit: defaultBranding.practice.bpmUnit,
    bpmAssumedHint: defaultBranding.practice.bpmAssumedHint,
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
    privacyDeclined: 'Privacy consent declined. Switched to listen-only follow-along mode without microphone.',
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
    bpmUnit: defaultBranding.en.practice.bpmUnit,
    bpmAssumedHint: defaultBranding.en.practice.bpmAssumedHint,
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

function buildScoreRows(plan, solfegeMode, noteDisplay) {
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

const SUB_VOICE_ZH = {
    S: ['女高一 S1', '女高二 S2'],
    A: ['女低一 A1', '女低二 A2'],
    T: ['男高一 T1', '男高二 T2'],
    B: ['男低一 B1', '男低二 B2'],
};

function formatRoleName(branding, role) {
    const parts = (branding && branding.select && branding.select.parts) || [];
    const found = parts.find((p) => p.id === role);
    return (found && found.name) || role;
}

function formatSubVoiceRoleName(branding, role, subVoice, hasDivisi) {
    if (!hasDivisi) return formatRoleName(branding, role);
    const vIdx = subVoice === 2 ? 1 : 0;
    const isEn = isEnglishLocale();
    if (!isEn && SUB_VOICE_ZH[role]) return SUB_VOICE_ZH[role][vIdx];
    return `${formatRoleName(branding, role)} ${vIdx + 1}`;
}

function buildPracticePartsList(rolesList, divisiRoles, branding) {
    const out = [];
    for (const role of rolesList) {
        if (divisiRoles && divisiRoles[role]) {
            out.push({ role, subVoice: 1, label: formatSubVoiceRoleName(branding, role, 1, true) });
            out.push({ role, subVoice: 2, label: formatSubVoiceRoleName(branding, role, 2, true) });
        } else {
            out.push({ role, subVoice: 1, label: formatRoleName(branding, role) });
        }
    }
    return out;
}

const practice = {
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
        scaledMixedContentHeight: 0,
        mixedScrollTopPx: 0,
        mixedMaxScrollTop: 0,
        mixedSliderTop: 0,
        mixedBrowseMeasure: 1,
        mixedAutoFollow: true,
        mixedFallback: false,
        tappedNoteHint: '',
        phase: 'ready', // loading | ready | leadin | practicing | finished | denied | unsupported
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
        bpmMin: 40,
        bpmMax: 208,
        bpmAssumed: false,
        metronomeOn: false,
        pianoOn: false,
        pianoAvailable: true,
        settingsLocked: false,
        previewing: false,
        mixMode: 'solo',
        mixOptions: [],
        mixChannelIds: MIX_CHANNELS,
        mixChannels: createChannelMixState(),
        customMixActive: false,
        maxChannelGain: MAX_CHANNEL_GAIN * 100,
        semitoneTranspose: 0,
        audioRoute: 'speaker',
        calibrated: false,
        calibrationMs: 0,
        calibrationLatencySeconds: 0,
        calibrationInvalidated: false,
        speakerScoringEnabled: SPEAKER_SCORING_ENABLED,
        audioSessionNotice: '',
        hasPiano: false,
        loopEnabled: false,
        loopStartIndex: null,
        loopEndIndex: null,
        loopStartMeasure: null,
        loopEndMeasure: null,
        loopStartOccurrence: null,
        loopEndOccurrence: null,
        loopStartPass: null,
        loopEndPass: null,
        loopCount: 0,
    },

    initPractice(options) {
        this._sessionGen = (this._sessionGen || 0) + 1;
        this._previewGen = (this._previewGen || 0) + 1;
        this._startSeq = this._startSeq || 0;
        this._startToken = 0;
        this._starting = false;
        this._handoffResult = false;
        const branding = resolveBranding();
        this.setData({ branding });
        const session = this._sessionGen;
        const finish = (modules) => {
            if (this._unloaded || this.data.mode !== 'practice' || session !== this._sessionGen) return;
            if (this._pageHidden) {
                this._finishPracticeSetup = () => finish(modules);
                return;
            }
            this.practiceAudio = new WorkbenchAudioBridge(modules);
            this.practiceScoring = new WorkbenchScoringBridge(modules);
            this.scoreModules = practiceScoreModules;
            this.setData({ phase: 'ready', settingsLocked: false });
            this.setupPractice(options, branding);
        };
        const cached = getPracticeModules();
        if (cached) return finish(cached);
        this.setData({ phase: 'loading', phaseText: branding.practice.scoreLoading, settingsLocked: true });
        return loadPracticeModules().then(finish, () => {
            if (this._unloaded || session !== this._sessionGen) return;
            this.setData({ phase: 'unsupported', phaseText: branding.practice.planFailed, settingsLocked: false });
        });
    },

    setupPractice(options, branding) {
        this._mixedScrollView = this.scoreModules.scorebrowse.createScrollViewSync(this, 'mixedScrollTopPx');
        this._mixedLayoutRevision = 0;
        this._lastCanvasKey = '';
        const practiceText = branding.practice || {};
        const rawRole = options && (options.role !== undefined && options.role !== '' ? options.role : options.part);
        if (rawRole !== undefined && rawRole !== '' && VALID_ROLES.indexOf(rawRole) < 0) {
            this.setData({
                phase: 'unsupported',
                phaseText: practiceText.invalidRole || '',
                notice: practiceText.invalidRole || '',
                roleName: String(rawRole),
            });
            return;
        }
        const role = rawRole || resolveDefaultRole(options);
        const roleName = formatRoleName(branding, role);
        const micSupported = this.practiceScoring.hasRecorder();
        const songId = options && options.songId;

        const imported = !!songId && songId.indexOf('imp-') === 0;
        const model = (this.model && (this.model.id === songId || (!songId && this.model.id === this.data.songId)))
            ? this.model
            : (this._loadedModel && (this._loadedModel.id === songId || (!songId && this._loadedModel.id === this.data.songId)))
                ? this._loadedModel
                : (imported ? getSong(songId) : getDemoSongById(songId));
        if (!model) {
            this.setData({
                phase: 'unsupported',
                phaseText: practiceText.songNotFound || '',
                notice: practiceText.songNotFound || '',
                roleName,
            });
            return;
        }

        const stale = Boolean(
            model.revision && model.mapping && model.mapping.revision && model.mapping.revision !== model.revision,
        );
        const bindings = model.mapping && Array.isArray(model.mapping.bindings) ? model.mapping.bindings : null;
        const validBindings = Boolean(bindings && bindings.length === 4 && bindings.every(Boolean));
        const unconfirmed = Boolean(
            model.mapping
            && (!bindings
                || (bindings.length > 0 && bindings.some((b) => !b || b.confirmed !== true))
                || (model.revision && bindings.length !== 4)),
        );
        const omrDraftBindings = model.source === 'omr' && !stale && validBindings && unconfirmed;
        const allowDraft = !!model.mapping && !stale && validBindings
            && (options?.draft === '1' || model.meta?.reviewStatus === 'draft' || omrDraftBindings);
        const unisonDraft = this.scoreModules.scoredata.isUnconfirmedUnisonDraft(model);
        this.planOptions = { allowDraft, semitoneTranspose: this.data.semitoneTranspose };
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
        if (!model.mapping || stale || unisonDraft || (unconfirmed && !allowDraft)) {
            wx.redirectTo({ url: '/subpackages/omr/mapping/mapping?id=' + encodeURIComponent(model.id || songId) });
            return;
        }

        this.model = model;
        this.songId = model.id;
        this.role = role;
        this.highlightRole = role;
        const divisiRoles = this.fullSource?.divisiRoles || this.data.divisiRoles || {};
        const reqSubVoice = Number(options?.subVoice) === 2 && divisiRoles[role] ? 2 : 1;
        this.subVoice = reqSubVoice;
        const resolvedRoleName = formatSubVoiceRoleName(branding, role, reqSubVoice, Boolean(divisiRoles[role]));

        let basePlan;
        try {
            basePlan = this.getCachedRolePlan(role, 1, model, reqSubVoice);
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
        const range = this.practiceAudio.effectiveBpmRange(bpmDefault);
        const rawBpmStr = options && options.bpm !== undefined && options.bpm !== null ? String(options.bpm).trim() : '';
        const rawBpm = rawBpmStr !== '' ? Number(rawBpmStr) : NaN;
        this.bpm = (Number.isFinite(rawBpm) && rawBpm > 0)
            ? this.practiceAudio.clampPracticeBpm(bpmDefault, rawBpm)
            : this.practiceAudio.clampPracticeBpm(bpmDefault, bpmDefault);
        const initialSpeed = this.practiceAudio.speedForBpm(bpmDefault, this.bpm);
        try {
            this.plan = Math.abs(initialSpeed - 1) > 1e-6
                ? this.getCachedRolePlan(role, initialSpeed, model, reqSubVoice)
                : basePlan;
        } catch (err) {
            this.plan = basePlan;
            this.bpm = this.practiceAudio.clampPracticeBpm(bpmDefault, bpmDefault);
        }

        this.tempoClock = new TempoClock(this.plan.tempos, 1);
        this.beatsPerMeasure = this.plan.beatsPerMeasure;
        this.measureCount = this.plan.measureCount || this.plan.measures.length;
        this.firstPitch = this.plan.firstPitch;
        if (this._sharedEngine?.available) {
            this.engine = this._sharedEngine;
            this.piano = this._sharedPiano || this.practiceAudio.createPianoPlayer(this.engine);
            this._sharedEngine = null;
            this._sharedPiano = null;
        } else {
            this._sharedEngine?.close?.();
            this._sharedEngine = null;
            this._sharedPiano = null;
            this.engine = this.createSessionEngine(this.practiceAudio, 'practice');
            this.piano = this.practiceAudio.createPianoPlayer(this.engine);
        }
        this.analyzer = new this.practiceScoring.WindowedPitchAnalyzer(this.practiceScoring.REQUEST_SAMPLE_RATE);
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
        const entry = occurrenceEntry(options);
        const entryStart = resolveOccurrenceIndex(this.plan.measures, entry.start);
        if (entryStart >= 0) startMeasureIndex = entryStart;
        const loopA = options?.preserveLoop ? resolveOccurrenceIndex(this.plan.measures, options.loopFromOccurrence)
            : entry.loop ? entryStart : Number(options?.loopA) - 1;
        const loopB = options?.preserveLoop ? resolveOccurrenceIndex(this.plan.measures, options.loopToOccurrence)
            : entry.loop ? resolveOccurrenceIndex(this.plan.measures, entry.end) : Number(options?.loopB) - 1;
        const measureLength = this.plan.measures.length;
        const hasLoop = [loopA, loopB].every((index) => Number.isInteger(index) && index >= 0 && index < measureLength);
        const hasLoopA = loopA >= 0 && loopA < measureLength;
        const loop = normalizeLoopRange(measureLength, loopA, hasLoop ? loopB : null,
            hasLoop && (!options?.preserveLoop || entry.loop));
        const hasLoopB = hasLoop && (loop.enabled || options?.preserveLoop);
        if (loop.enabled) startMeasureIndex = loop.startIndex;
        const hasPiano = pianoPartIdsOf(this.model).length > 0;
        const mixMode = this.scoreModules.mixer.normalizeMixMode(options?.mixMode, hasPiano, hasPiano ? 'lead' : 'solo');
        const startMeasure = this.plan.measures[startMeasureIndex] || null;
        const startSeconds = startMeasure ? startMeasure.startSeconds : 0;
        const startBeat = startMeasure ? startMeasure.startBeat : 0;
        const countInfoStart = this.practiceAudio.countInInfo(this.plan, startSeconds);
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
        this.mixedViewportWidth = this.data.viewportWidth || readViewport().width;
        const mixedViewportHeight = this.data.viewportHeight;
        const solfegeMode = options?.solfegeMode === 'fixed' ? 'fixed' : 'movable';

        this.setData({
            branding,
            songTitle,
            isDraft: allowDraft,
            roleName: resolvedRoleName,
            subVoice: reqSubVoice,
            currentRoleHasDivisi: Boolean(divisiRoles[role]),
            scoreRows: buildScoreRows(this.plan, solfegeMode, this.scoreModules.notedisplay.noteDisplay),
            mixedViewportHeight,
            scoreViewMode: this.data.view,
            fallback: false,
            mixedFallback: this.data.canvasFallback,
            solfegeMode,
            displayScope: options?.displayScope === 'all' ? 'all' : 'single',
            includePiano: hasPiano && options?.includePiano === '1',
            showPiano: hasPiano && options?.includePiano === '1',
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
            ...(this.data.customMixActive ? {} : { mixChannels: this.presetMixChannels(mixMode, role, hasPiano) }),
            mixOptions: ['Solo', 'Lead', 'Full', 'Piano'].map((key, i) =>
                ({ mode: this.scoreModules.mixer.MIX_MODES[i], label: practiceText['mix' + key] })),
            loopEnabled: loop.enabled,
            ...this.loopEndpoints(this.plan.measures, hasLoopA ? loop.startIndex : null, hasLoopB ? loop.endIndex : null),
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
        this.syncCalibrationFromStorage();
        this.refreshBookmarks();
        this.relayoutMixedScore();
        this.schedulePianoPrewarm();
    },

    schedulePianoPrewarm() {
        if (this._prewarmTimer != null) {
            clearTimeout(this._prewarmTimer);
            this._prewarmTimer = null;
        }
        const piano = this.piano;
        const engine = this.engine;
        const plan = this.plan;
        const gen = this._sessionGen;
        if (!piano?.supported?.() || typeof piano.prepare !== 'function' || !engine?.available || !plan?.notes?.length) return;
        this._prewarmTimer = setTimeout(() => {
            this._prewarmTimer = null;
            if (this._unloaded || this._pageHidden || this.data.mode !== 'practice'
                || gen !== this._sessionGen || piano !== this.piano || engine !== this.engine
                || !engine.available || !piano.supported?.()) return;
            const seen = new Set();
            const notes = [];
            for (const n of plan.notes) {
                if (Number.isFinite(n?.pitch) && !seen.has(n.pitch)) {
                    seen.add(n.pitch);
                    notes.push({ pitch: n.pitch });
                }
            }
            const acc = this._planCache?.accompanimentBySpeed?.get(plan.speed);
            if (acc?.notes?.length) {
                for (const n of acc.notes) {
                    if (Number.isFinite(n?.pitch) && !seen.has(n.pitch)) {
                        seen.add(n.pitch);
                        notes.push({ pitch: n.pitch });
                    }
                }
            }
            if (!notes.length) return;
            try {
                Promise.resolve(piano.prepare(notes)).catch(() => {});
            } catch (_) { /* 预热失败静默忽略 */ }
        }, 80);
        this._prewarmTimer?.unref?.();
    },

    relayoutMixedScore() {
        this._mixedPan?.cancel();
        if (this.data.mode !== 'practice' || !this.plan || this.data.scoreViewMode === 'jianpu' || this._unloaded) return;
        const { solfegeMode, displayScope, includePiano, mixedViewportHeight } = this.data;
        try {
            if (!this.fullSource) {
                this.fullSource = this.scoreModules.scoredata.buildFullScoreSource(this.songId, {
                    solfegeMode, ...this.planOptions,
                }, this.model);
            } else if (this.fullSource.solfegeMode !== solfegeMode) {
                this.fullSource = { ...this.fullSource, solfegeMode };
            }
            if (!this.scoreModules.scorelayout.getScoreCoreSync()) {
                this.setMixedFallback(false);
                if (!this._mixedCoreLoad) {
                    this._mixedCoreLoad = this.scoreModules.scorelayout.loadScoreCore().then(() => {
                        this._mixedCoreLoad = null;
                        this.relayoutMixedScore();
                    }).catch(() => { this._mixedCoreLoad = null; });
                }
                return;
            }
            const layout = this.scoreModules.scorelayout.layoutFullScore(this.fullSource, {
                view: this.data.scoreViewMode,
                pageMode: this.data.pageMode,
                pageHeightPt: mixedViewportHeight,
                viewportWidth: this.mixedViewportWidth,
                fontSize: this.data.fontSize,
                solfegeMode,
                subVoices: this.activeSubVoices(this.role, this.subVoice),
                showPiano: includePiano,
                focusPartIndices: displayScope === 'single'
                    ? this.scoreModules.scorelayout.choirFocusPartIndices(this.fullSource, this.role) : undefined,
            });
            const pageIndex = Math.min(this.data.pageIndex, layout.pages.length - 1);
            const page = layout.pages[pageIndex];
            if (!page?.widthPt || !Number.isFinite(layout.contentHeight)) throw new Error('Invalid score layout');
            this.fullLayout = layout;
            this._mixedLayoutRevision++;
            const mixedContentHeight = Math.ceil(page.heightPt * this.mixedViewportWidth / page.widthPt);
            const scaledMixedContentHeight = Math.ceil(mixedContentHeight * this.zoomScale);
            this.setData({ mixedContentHeight, scaledMixedContentHeight, contentHeight: mixedContentHeight,
                scaledContentHeight: scaledMixedContentHeight, pageIndex, pageCount: layout.pages.length,
                mixedFallback: this.data.canvasFallback }, () => this.initMixedCanvas());
            this.clampViewport(false);
            this.syncMixedScore(this.data.mixedAutoFollow);
            if (!this.data.mixedAutoFollow) this.syncMixedBrowse(true);
        } catch (_) {
            this.setMixedFallback(false);
        }
    },

    initMixedCanvas() {
        if (this.data.mode !== 'practice' || !this._mixedViewReady || this.data.scoreViewMode === 'jianpu' || this.data.mixedFallback
            || !this.fullLayout || this._pageHidden || this._unloaded || this.mixedCtx) return;
        const token = (this._mixedCanvasToken || 0) + 1;
        this._mixedCanvasToken = token;
        try {
            wx.createSelectorQuery().in(this).select('#practice-score-canvas')
                .fields({ node: true, size: true, rect: true }).exec((res) => {
                    if (token !== this._mixedCanvasToken || this._pageHidden || this._unloaded) return;
                    try {
                        const item = res?.[0];
                        const ctx = item?.node?.getContext('2d');
                        if (!(typeof ctx?.setTransform === 'function' || typeof ctx?.scale === 'function') || !(item.width > 0)) {
                            this.setMixedFallback();
                            return;
                        }
                        const widthChanged = Math.abs(item.width - (this.mixedViewportWidth || 0)) >= 2;
                        if (widthChanged) this.mixedViewportWidth = item.width;
                        const canvasWidth = widthChanged ? item.width : (this.mixedViewportWidth || item.width);
                        this.scoreCanvas = item.node;
                        this.canvasRect = item;
                        this.resizeCanvasBackingStore(ctx, canvasWidth);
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

    setMixedFallback(canvasFailed = true) {
        this._mixedPan?.cancel();
        this._mixedCanvasToken = (this._mixedCanvasToken || 0) + 1;
        this.releaseCanvas();
        if (!canvasFailed) this.fullLayout = null;
        this.setData({ mixedFallback: true, mixedMaxScrollTop: 0, canvasFallback: canvasFailed });
    },

    syncMixedScore(forceFollow = false) {
        if (!this.fullLayout || this.data.scoreViewMode === 'jianpu') return;
        const { activeMeasureIndex, mixedViewportHeight, mixedAutoFollow } = this.data;
        if (forceFollow || (mixedAutoFollow !== false && this._mixedFollowMeasure !== activeMeasureIndex)) {
            // A repeated printed bar has its own index for each playback occurrence.
            const printedIndex = this.plan.measures[activeMeasureIndex]?.measure - 1;
            this._mixedFollowMeasure = activeMeasureIndex;
            const pageIndex = this.pageOfMeasure(printedIndex);
            if (pageIndex >= 0) {
                if (this.data.pageMode === 'paged' && pageIndex !== this.data.pageIndex) this.setScorePage(pageIndex);
                const target = this.fullLayout.measureHitTargets[pageIndex].find((hit) => hit.measureIndex === printedIndex);
                const y = target.yPt * this.mixedViewportWidth / this.fullLayout.pages[pageIndex].widthPt * this.zoomScale;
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
        this.mixedScrollTop = this.scoreModules.scorebrowse.clampScrollTop(next, this.data.mixedMaxScrollTop);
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
            mixedBrowseMeasure: this.scoreModules.scorebrowse.visibleMeasureNumberAt(this.fullLayout, this.mixedViewportWidth * this.zoomScale, top),
        };
        if (syncScroll) this._mixedScrollView.write(top, patch);
        else this.setData(patch);
    },

    drawMixedScore() {
        if (!this.mixedCtx || !this.fullLayout || this._pageHidden || this.data.scoreViewMode === 'jianpu') return;
        const { activeMeasureIndex, loopEnabled, loopStartIndex, loopEndIndex, mixedViewportHeight } = this.data;
        const key = [this._mixedLayoutRevision, activeMeasureIndex, loopEnabled,
            loopStartIndex, loopEndIndex, this.data.pageIndex, this.mixedScrollTop, this.panX, this.zoomScale].join(':');
        if (key === this._lastCanvasKey) return;
        const measures = this.plan.measures;
        try {
            this.scoreModules.scorerender.renderVisibleFull(this.mixedCtx, this.fullLayout, this.mixedScrollTop, mixedViewportHeight, {
                width: this.mixedViewportWidth,
                pageIndex: this.data.pageIndex,
                zoomScale: this.zoomScale,
                panX: this.panX,
                panY: this.mixedScrollTop,
                uncertainMeasures: this.data.uncertainMeasures,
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
        if (this.data.scoreViewMode === 'jianpu' || this.data.mixedFallback || this._pageHidden) return;
        const next = this.scoreModules.scorebrowse.clampScrollTop(event?.detail?.scrollTop, this.data.mixedMaxScrollTop);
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

    handleMixedTouchStart(event) { this.handleScoreTouchStart(event); },
    handleMixedTouchMove(event) { this.handleScoreTouchMove(event); },
    handleMixedTouchEnd(event) { return this.handleScoreTouchEnd(event); },

    handleMixedSliderChanging(event) {
        this._mixedPan?.cancel();
        this.pauseMixedAutoFollow();
        this.mixedScrollTop = this.scoreModules.scorebrowse.clampScrollTop(event.detail.value, this.data.mixedMaxScrollTop);
        this.drawMixedScore();
        this.syncMixedBrowse(false, true);
    },

    handleMixedSliderChange(event) {
        this.handleMixedSliderChanging(event);
        this.syncMixedBrowse(true);
    },

    handleScoreViewMode(event) {
        const mode = event?.currentTarget?.dataset?.mode;
        if (this.data.settingsLocked || !['staff', 'mixed', 'jianpu'].includes(mode) || mode === this.data.scoreViewMode) return;
        this._mixedPan.cancel();
        this._mixedScrollView.cancel();
        this.clearTappedNoteHint();
        this._mixedCanvasToken = (this._mixedCanvasToken || 0) + 1;
        this.releaseCanvas();
        this.setData({ view: mode, scoreViewMode: mode }, () => this.relayoutMixedScore());
    },

    handleMixedSolfege(event) {
        const mode = event?.currentTarget?.dataset?.mode;
        if (this.data.settingsLocked || !this.plan
            || !['movable', 'fixed'].includes(mode) || mode === this.data.solfegeMode) return;
        this.setData({ solfegeMode: mode, scoreRows: buildScoreRows(this.plan, mode, this.scoreModules.notedisplay.noteDisplay) });
        this.relayoutMixedScore();
    },

    handleMixedScope(event) {
        const scope = event?.currentTarget?.dataset?.scope;
        if (this.data.settingsLocked || this.data.scoreViewMode === 'jianpu'
            || !['single', 'all'].includes(scope) || scope === this.data.displayScope) return;
        this.setData({ displayScope: scope });
        this.relayoutMixedScore();
    },

    handleMixedPiano() {
        if (this.data.settingsLocked || this.data.scoreViewMode === 'jianpu' || !this.data.hasPiano) return;
        this.setData({ includePiano: !this.data.includePiano, showPiano: !this.data.includePiano });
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
        if (!layout || this.data.scoreViewMode === 'jianpu' || this.data.settingsLocked || this._pageHidden) return;
        this.clearTappedNoteHint();
        const token = this._mixedTapToken;
        const transform = this.canvasTransform(this.mixedScrollTop);
        try {
            const engine = this.engine;
            const ready = !this.data.previewing && !this._starting
                ? Promise.resolve(engine?.ensureReady?.()).catch(() => false) : false;
            const [rect, scrollOffset] = await this.scoreModules.scorebrowse.queryCanvasTapRect(this, '#practice-score-canvas', event);
            if (token !== this._mixedTapToken || layout !== this.fullLayout || this.data.settingsLocked) return;
            const point = this.scoreModules.scorebrowse.resolveCanvasTapPoint(event, rect, this.mixedViewportWidth, this.data.mixedViewportHeight, scrollOffset);
            if (!point || point.xPx < 0 || point.xPx > this.mixedViewportWidth
                || point.yPx < 0 || point.yPx > this.data.mixedViewportHeight) return;
            const view = { ...transform, viewportWidth: this.mixedViewportWidth };
            const measure = this.scoreModules.scorerender.findHitMeasureTarget(layout, point, view);
            if (this.openUncertainMeasure(measure)) return;
            const note = this.scoreModules.scorerender.findHitNoteTarget(layout, point, { ...view, exactOnly: true });
            const printedIndex = measure?.measureIndex ?? note?.measureIndex;
            const index = this.occurrenceForPrintedIndex(this.plan.measures, printedIndex, this.data.activeMeasureIndex);
            if (index >= 0) this.setData({ selectedMeasure: { measureIndex: printedIndex,
                measureNumber: this.plan.measures[index].measure, occurrenceIndex: index } });
            if (index >= 0 && !this.data.previewing) this.setStartMeasure(index);
            if (!Number.isFinite(note?.midi)) return;
            const { movableDo, fixedDo } = this.data.branding.practice;
            this.setData({ tappedNoteHint: note.pitchName + ' · ' + movableDo + ' ' + note.movableLabel
                + ' / ' + fixedDo + ' ' + note.fixedLabel });
            this._mixedHintTimer = setTimeout(() => this.clearTappedNoteHint(), 2400);
            if (engine?.available && this.data.audioAvailable && !this.data.previewing && !this._starting) {
                if (await ready !== false && token === this._mixedTapToken && !this.data.settingsLocked
                    && !this.data.previewing && !this._starting && engine === this.engine) {
                    engine.playTone(note.midi + this.data.semitoneTranspose, 0.25);
                }
            }
        } catch (_) { /* 查询或音频不可用时保留当前谱面 */ }
    },

    /** 首次开始练唱时才向系统申请录音器实例（并失败可见，而非静默白屏）。 */
    ensureRecorder() {
        if (this.recorder) return this.recorder;
        this.recorder = this.practiceScoring.createPcmRecorder({
            now: () => this.engine.now(),
            onBlock: (block, firstFrame) => this.handleBlock(block, firstFrame),
            onGap: (gap) => this.handleRecorderGap(gap),
            onError: () => this.handleMicFailure(),
            onInterruption: () => this.handleInterruption(),
            onUnexpectedStop: () => this.handleUnexpectedStop(),
        });
        return this.recorder;
    },

    showPractice() {
        this._pageHidden = false;
        if (!this.scoreModules) return;
        if ((!this.engine || !this.engine.available) && !this.practiceAudio.audioSession.getState().interrupted) {
            this.engine?.close();
            this.engine = this.createSessionEngine(this.practiceAudio, 'practice');
            this.piano = this.practiceAudio.createPianoPlayer(this.engine);
        }
        const audioAvailable = !!this.engine?.available;
        const pianoAvailable = !!this.piano?.supported();
        const patch = { audioAvailable, pianoAvailable };
        if (!pianoAvailable && this.data.pianoOn) patch.pianoOn = false;
        this.setData(patch);
        this._lastCanvasKey = '';
        this.initMixedCanvas();
        this.drawMixedScore();
    },

    releaseResources(isHide, closeAudio = false, sessionPaused = false) {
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
        this._settleCancel?.();
        this.clearTimers();
        if (!sessionPaused) {
            this.stopSessionRecording();
            this.engine?.close();
        }
        if (closeAudio) this.engine = this.piano = null;
        // The result page consumes the summary after the practice page unloads.
        this.comparison = null;
        this.loopPasses = null;
        this.demo = false;
        if (!this._handoffResult && app && app.globalData) {
            app.globalData.lastPractice = null;
            app.globalData.lastPracticeResult = null;
        }
        if (isHide && this.scoreModules) {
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
        if (this._prewarmTimer != null) { clearTimeout(this._prewarmTimer); this._prewarmTimer = null; }
        if (this._settleTimer != null) { clearTimeout(this._settleTimer); this._settleTimer = null; }
        this._waitingSettle = false;
        this._settleCallback = null;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        if (this.feedTimer) { clearInterval(this.feedTimer); this.feedTimer = null; }
        this.stopPreview();
        if (this.loopTimer) { clearTimeout(this.loopTimer); this.loopTimer = null; }
        this.clearRouteTimer();
    },

    ensurePlanCache(model = this.model) {
        if (!model) return null;
        const semitoneTranspose = this.data?.semitoneTranspose || 0;
        const allowDraft = Boolean(this.planOptions?.allowDraft);
        const bindings = model.mapping?.bindings;
        const mappingKey = (model.mapping?.revision || '') + ':' + (Array.isArray(bindings)
            ? bindings.map((b) => (b ? `${b.role}:${b.partId}:${b.staff}:${b.voice}:${b.allowUnison ? 1 : 0}` : '')).join(',')
            : '');
        const revision = model.revision || model.id || '';
        const cache = this._planCache;
        if (cache && cache.model === model && cache.revision === revision
            && cache.mappingKey === mappingKey && cache.semitoneTranspose === semitoneTranspose
            && cache.allowDraft === allowDraft) {
            return cache;
        }
        this._planCache = {
            model,
            revision,
            mappingKey,
            semitoneTranspose,
            allowDraft,
            rolesBySpeed: new Map(),
            accompanimentBySpeed: new Map(),
        };
        return this._planCache;
    },

    activeSubVoices(role = (this.data.mode === 'practice' ? this.role : this.highlightRole), subVoice = this.subVoice) {
        return role && subVoice === 2 ? { [role]: 2 } : undefined;
    },

    getCachedRolePlan(role, speed, model = this.model, subVoice = (role === this.role ? (this.subVoice || 1) : 1)) {
        const cache = this.ensurePlanCache(model);
        const sv = subVoice === 2 ? 2 : 1;
        const key = `${speed}|${role}|v${sv}`;
        if (cache && cache.rolesBySpeed.has(key)) return cache.rolesBySpeed.get(key);
        const plan = buildImportedPlan(model, role, speed, { ...this.planOptions, subVoice: sv });
        if (cache) cache.rolesBySpeed.set(key, plan);
        return plan;
    },

    getCachedAccompanimentPlan(speed, model = this.model) {
        const cache = this.ensurePlanCache(model);
        if (cache && cache.accompanimentBySpeed.has(speed)) return cache.accompanimentBySpeed.get(speed);
        const plan = buildAccompanimentPlan(model, { speed, semitoneTranspose: this.data.semitoneTranspose });
        if (cache) cache.accompanimentBySpeed.set(speed, plan);
        return plan;
    },

    /** BPM 变化 → 重建整份计划（时间线、拍秒、节拍点），练唱与节拍器永远同源。 */
    rebuildPlan() {
        if (!this.model || !this.role) return;
        const range = this.practiceAudio.effectiveBpmRange(this.bpmDefault);
        this.bpm = this.practiceAudio.clampPracticeBpm(this.bpmDefault, this.bpm);
        const speed = this.practiceAudio.speedForBpm(this.bpmDefault, this.bpm);
        const { semitoneTranspose } = this.data;
        const sv = this.subVoice === 2 ? 2 : 1;
        if (this.plan?.role !== this.role || (this.plan?.subVoice || 1) !== sv || this.plan?.speed !== speed || this.plan.semitoneTranspose !== semitoneTranspose) {
            if (this.plan) this.stopPreview();
            this.planOptions = { ...this.planOptions, semitoneTranspose };
            this.plan = this.getCachedRolePlan(this.role, speed, this.model, sv);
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
        const count = this.practiceAudio.countInInfo(this.plan, startSec);
        this.setData({
            scoreRows: buildScoreRows(this.plan, this.data.solfegeMode, this.scoreModules.notedisplay.noteDisplay),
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
        const count = this.practiceAudio.countInInfo(this.plan, m.startSeconds);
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

    resetPracticeStartMeasure() {
        this.setStartMeasure(0);
    },

    updatePracticeLoop(start, end, enabled) {
        if (this.data.settingsLocked || !this.plan?.measures.length) return;
        if (this.data.previewing) this.stopPreview();
        const measures = this.plan.measures;
        const range = this.scoreModules.mixer.normalizeLoopRange(measures.length, start, end, enabled && end != null);
        this.setData({
            loopEnabled: range.enabled,
            ...this.loopEndpoints(measures, start == null ? null : range.startIndex, end == null ? null : range.endIndex),
            loopCount: 0,
        });
        this.syncMixedScore();
    },

    setPracticeLoopA() {
        const idx = this.data.previewing ? this.data.activeMeasureIndex : this.data.startMeasureIndex;
        const end = this.data.loopEndIndex;
        this.updatePracticeLoop(idx, end == null ? null : Math.max(idx, end), this.data.loopEnabled);
    },

    setPracticeLoopB() {
        const idx = this.data.previewing ? this.data.activeMeasureIndex : this.data.startMeasureIndex;
        this.updatePracticeLoop(this.data.loopStartIndex ?? 0, idx, true);
    },

    togglePracticeLoop() {
        const { loopStartIndex, loopEndIndex, loopEnabled } = this.data;
        if (loopStartIndex != null && loopEndIndex != null) this.updatePracticeLoop(loopStartIndex, loopEndIndex, !loopEnabled);
    },

    clearPracticeLoop() {
        this.updatePracticeLoop(null, null, false);
    },

    playbackRange() {
        const { loopEnabled, loopStartOccurrence, loopEndOccurrence, startMeasureIndex } = this.data;
        return {
            startMeasureIndex,
            fromOccurrence: loopEnabled ? loopStartOccurrence : this.plan?.measures[startMeasureIndex]?.occurrenceIndex,
            toOccurrence: loopEnabled ? loopEndOccurrence : undefined,
            loop: { enabled: loopEnabled, startIndex: this.data.loopStartIndex, endIndex: this.data.loopEndIndex },
        };
    },

    mixSchedule(plan, accompanimentPlan, range) {
        const rolePlans = { [this.role]: plan };
        if (this.data.customMixActive || this.data.mixMode === 'lead' || this.data.mixMode === 'full') {
            for (const role of VALID_ROLES) {
                if (role !== this.role) rolePlans[role] = this.getCachedRolePlan(role, plan.speed);
            }
        }
        return this.scoreModules.mixer.buildMixSchedule({
            rolePlans, accompanimentPlan, activeRole: this.role, mixMode: this.data.mixMode,
            soloAccompaniment: this.data.pianoOn,
            channels: this.data.customMixActive ? this.data.mixChannels : undefined,
            measures: plan.measures, ...range,
            totalDurationSeconds: Math.max(plan.durationSeconds, accompanimentPlan?.durationSeconds ?? 0),
        });
    },

    handleBpmStep(e) {
        if (this.data.settingsLocked) return;
        const delta = Number(e.currentTarget.dataset.delta) || 0;
        this.bpm = this.practiceAudio.clampPracticeBpm(this.bpmDefault, this.bpm + delta);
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
        this.bpm = this.practiceAudio.clampPracticeBpm(this.bpmDefault, value);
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
        const pianoOn = !this.data.pianoOn;
        this.setData({ pianoOn });
        if (!this.data.customMixActive) this.setData({ mixChannels: this.presetMixChannels() });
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
            this.setData({ previewing: true, progress: 0, phaseText: text.previewPreparing });
            const ready = engine.ensureReady?.();
            if (ready !== undefined && await ready === false) {
                if (current()) this.stopPreview();
                return;
            }
            if (!current()) return;
            this.setData({ audioSessionNotice: '' });

            const accompaniment = this.data.hasPiano && (this.data.customMixActive || this.data.mixMode !== 'solo' || this.data.pianoOn)
                ? this.getCachedAccompanimentPlan(plan.speed) : null;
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
                const entry = plan.measures[this.scoreModules.mixer.findMeasureIndexAtSeconds(plan.measures, firstEventSec)];
                phaseText = text.previewRestPrefix + (entry?.measure ?? window.startMeasure ?? 1) + text.previewRestSuffix;
                if (!this.data.customMixActive && this.data.mixMode === 'solo' && this.data.hasPiano && !this.data.pianoOn) {
                    phaseText += text.previewRestSoloHint;
                }
            }

            const at = engine.now() + 0.1;
            this.previewFeed = this.practiceAudio.createPreviewFeed(engine, piano, mix, at, {
                lookaheadSeconds: 1.5, pollMs: this.practiceAudio.FEED_INTERVAL_MS, useSynth, onError: showFailure,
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
            if (ready !== undefined && await ready === false) return;
        } catch (_) { return; }
        if (!engine.available || gen !== this._sessionGen || engine !== this.engine || this._starting) return;
        const window = this.scoreModules.mixer.resolvePlaybackWindow(this.plan.measures, {
            ...this.playbackRange(), durationSeconds: this.plan.durationSeconds,
        });
        const cuePitch = resolveWindowCuePitch(this.plan, window);
        if (cuePitch === null) {
            const text = (this.data.branding && this.data.branding.practice) || {};
            this.setData({ notice: text.noPlayableNotes || text.emptyRole || '' });
            return;
        }
        if (this.data.previewing) this.stopPreview();
        this.setData({ audioSessionNotice: '' });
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
            !this.plan ||
            !this.engine ||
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
                if (ready !== undefined && await ready === false) return;
            } catch (_) {
                if (gen !== this._sessionGen || this._unloaded) return;
                this.setData({ audioAvailable: false, pianoAvailable: false, pianoOn: false, notice: text.audioUnsupported });
            }
            if (gen !== this._sessionGen || this._unloaded || this._startToken !== myStart) return;
            this.setData({ audioSessionNotice: '' });
            if (this.data.demoMode || !this.data.micSupported) {
                // 无录音能力：只走时间线与谱面跟随，不采集、不评分、不产出成绩
                await this.beginAttempt({ demo: true, gen, startToken: myStart });
                return;
            }
            try {
                await this.practiceScoring.ensureRecordPermission();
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
                if (err && (err.code === 'PRIVACY_CONSENT_DECLINED' || (err.mode === 'listen_only' && err.code !== 'RECORD_PERMISSION_DENIED'))) {
                    this.setData({
                        demoMode: true,
                        phase: 'ready',
                        phaseText: '',
                        notice: text.privacyDeclined || '',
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
        let attemptStarted = false;
        setUpdaterBusy('recording', true);
        try {
        this._handoffResult = false;
        this.clearTimers();
        if (app && app.globalData) {
            app.globalData.lastPractice = null;
            app.globalData.lastPracticeResult = null;
        }

        const demo = !!(options && options.demo);
        this.demo = demo;
        this.attempt += 1;
        this._attemptStartedAtMs = Date.now();
        this._lastLiveUiAt = 0;
        this._lastRecorderGap = null;
        this.analyzer = new this.practiceScoring.WindowedPitchAnalyzer(this.practiceScoring.REQUEST_SAMPLE_RATE);

        // 开始即冻结一份计划：本次尝试期间设置不可改，避免新旧数据混入
        const plan = this.plan;
        const range = this.playbackRange();
        const window = this.scoreModules.mixer.resolvePlaybackWindow(plan.measures, { ...range, durationSeconds: plan.durationSeconds });
        const fromSeconds = window.windowStartSeconds;
        this.loopEndSeconds = window.looping && window.windowDurationSeconds > 0 ? window.windowEndSeconds : null;
        this.comparisonPlan = plan;
        if (fromSeconds > 0 || this.loopEndSeconds != null) {
            const end = this.loopEndSeconds ?? plan.durationSeconds;
            const clipNotes = (notes) => (Array.isArray(notes) ? notes : [])
                .filter((note) => note.startSeconds >= fromSeconds - 1e-6 && note.startSeconds < end - 1e-6 && note.endSeconds > fromSeconds + 1e-6)
                .map((note) => ({
                    ...note,
                    startSeconds: Math.max(fromSeconds, note.startSeconds),
                    endSeconds: Math.min(end, note.endSeconds),
                }));
            const clipRests = (rests) => (Array.isArray(rests) ? rests : [])
                .filter((rest) => rest.startSeconds < end - 1e-6 && rest.endSeconds > fromSeconds + 1e-6)
                .map((rest) => ({
                    ...rest,
                    startSeconds: Math.max(fromSeconds, rest.startSeconds),
                    endSeconds: Math.min(end, rest.endSeconds),
                }));
            this.comparisonPlan = { ...plan, notes: clipNotes(plan.notes), rests: clipRests(plan.rests), durationSeconds: end };
        }
        const cuePitch = resolveWindowCuePitch(plan, window);
        this.loopPasses = this.loopEndSeconds != null && !demo ? new Map() : null;
        this.comparison = demo || this.loopPasses ? null : this.createComparison();
        this.setData({ settingsLocked: true });

        // 钢琴采样需异步解码；失败时如实提示并关闭跟唱，不阻塞练唱本身
        const piano = this.piano;
        this.accompanimentNotes = [];
        this.mixEvents = null;
        this.mixUsesSynth = false;
        const customMix = this.data.customMixActive;
        if (customMix || (this.data.pianoOn && piano?.supported())) {
            const current = () => gen === this._sessionGen && !this._unloaded && !this._pageHidden
                && (startToken === undefined || this._startToken === startToken) && piano === this.piano;
            try {
                const accompaniment = this.getCachedAccompanimentPlan(plan.speed);
                const mix = !customMix && this.data.mixMode === 'solo' ? null : this.mixSchedule(plan, accompaniment, range);
                const notes = mix ? mix.events.map(({ note }) => note) : [...plan.notes, ...(accompaniment?.notes || [])];
                if (mix && cuePitch !== null) notes.push({ pitch: cuePitch });
                if (piano?.supported()) {
                    try { await piano.prepare(notes); }
                    catch (error) {
                        if (!customMix) throw error;
                        if (!current()) return;
                        this.mixUsesSynth = true;
                    }
                } else this.mixUsesSynth = true;
                if (!current()) return;
                if (mix) {
                    this.mixEvents = mix.events;
                    if (mix.pianoUnavailable) this.setData({ notice: this.data.branding.practice.pianoUnavailable });
                    else if (this.mixUsesSynth && mix.hasPlayableNotes) this.setData({ notice: this.data.branding.practice.previewFallback });
                } else {
                    this.accompanimentNotes = accompaniment?.notes || [];
                }
            } catch (err) {
                if (!current()) return;
                const text = (this.data.branding && this.data.branding.practice) || {};
                this.setData({
                    pianoOn: false,
                    notice: (text.pianoFailed || '') + (err && err.message ? '（' + err.message + '）' : ''),
                });
            }
            if (!current()) return;
        }

        let firstSettleBlock = null;
        if (this.recorder && !demo) {
            const recorder = this.recorder;
            const prepText = (this.data.branding && this.data.branding.practice) || {};
            this.setData({ phase: 'loading', phaseText: prepText.micPreparing || '' });
            const settled = await new Promise((resolve) => {
                let done = false;
                const finishSettle = (status) => {
                    if (done) return;
                    done = true;
                    this._waitingSettle = false;
                    this._settleCallback = null;
                    this._settleCancel = null;
                    if (this._settleTimer != null) {
                        clearTimeout(this._settleTimer);
                        this._settleTimer = null;
                    }
                    resolve(status);
                };
                this._waitingSettle = true;
                this._settleCallback = (block, firstFrame) => {
                    const sr = this.practiceScoring?.REQUEST_SAMPLE_RATE || 16000;
                    firstSettleBlock = {
                        block: new Float32Array(block),
                        firstFrame,
                        captureStartTime: this.engine.now() - (firstFrame + block.length) / sr,
                    };
                    finishSettle(true);
                };
                this._settleCancel = () => finishSettle(false);
                this._settleTimer = setTimeout(() => {
                    this._settleTimer = null;
                    finishSettle(true);
                }, RECORDER_SETTLE_TIMEOUT_MS);
                try {
                    recorder.start();
                } catch (_) {
                    finishSettle('mic_error');
                }
            });
            if (settled === 'mic_error') {
                this.handleMicFailure();
                return;
            }
            if (
                !settled
                || !recorder.running
                || gen !== (this._sessionGen || 0)
                || this._pageHidden
                || this._unloaded
                || (startToken !== undefined && this._startToken !== startToken)
            ) {
                return;
            }
            const audioSession = this.practiceAudio.audioSession;
            audioSession.reapplyRouteOption(this.data.audioRoute);
            if (recorder.running && gen === this._sessionGen && !this._unloaded) {
                this._routeTimer = setTimeout(() => {
                    this._routeTimer = null;
                    if (recorder.running && recorder === this.recorder && gen === this._sessionGen && !this._unloaded) {
                        audioSession.reapplyRouteOption(this.data.audioRoute);
                    }
                }, 150);
                this._routeTimer?.unref?.();
            }
        }

        const startIdx = window.startIndex;
        const startM = plan.measures[startIdx] || null;
        this.startFromSeconds = fromSeconds;

        const leadSeconds = demo ? 0.05 : PLAYBACK_ANCHOR_LEAD_SECONDS;
        const t0 = this.engine.now() + leadSeconds;
        const count = this.practiceAudio.countInInfo(plan, fromSeconds);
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
        this.clickFeed = new this.practiceAudio.ClickFeed(clicks, {
            base: this.planStartClock,
            now: () => this.engine.now(),
            emit: (at, click) => {
                const passEndClock = this.loopEndSeconds == null ? undefined : this.clickFeed.base + this.loopEndSeconds;
                this.engine.playClick(at, click.down, passEndClock);
            },
            lookahead: this.practiceAudio.LOOKAHEAD_SECONDS,
        });
        if (fromSeconds > 0) this.clickFeed.reset(fromSeconds);

        this.resetAudioCursors();
        this.setData({
            phase: 'leadin',
            phaseText: '',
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
        this.feedTimer = setInterval(() => this.feedAudio(), this.practiceAudio.FEED_INTERVAL_MS);
        this.armLoopTimer();
        this.feedAudio();
        this.recordAnchor = firstSettleBlock ? firstSettleBlock.captureStartTime : this.engine.now();
        if (firstSettleBlock) {
            this.handleBlock(firstSettleBlock.block, firstSettleBlock.firstFrame);
        }
        attemptStarted = true;
        } finally {
            if (!attemptStarted) setUpdaterBusy('recording', false);
        }
    },

    createComparison() {
        const calibrated = this.data.audioRoute === 'headphone' && Boolean(this.data.calibrated);
        const latencySeconds = calibrated && Number.isFinite(Number(this.data.calibrationLatencySeconds))
            ? Number(this.data.calibrationLatencySeconds)
            : 0;
        return new this.practiceScoring.PracticeComparison(
            this.comparisonPlan, this.songId, this.attempt, this.practiceScoring.REQUEST_SAMPLE_RATE,
            { seconds: latencySeconds, calibrated },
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
        const horizon = now + this.practiceAudio.LOOKAHEAD_SECONDS;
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
        const start = Math.max(this.startFromSeconds, earliest - base);
        if (this.mixEvents) {
            while (this.mixEventIndex < this.mixEvents.length) {
                const event = this.mixEvents[this.mixEventIndex];
                if (base + event.fromSeconds >= horizon) break;
                const from = Math.max(start, event.fromSeconds);
                if (event.note.endSeconds > from + 1e-6) {
                    if (this.mixUsesSynth) {
                        const end = Math.min(event.note.endSeconds, event.maxEndSeconds);
                        if (end > from) this.engine.playTone(event.note.pitch, end - from, base + from,
                            event.gain * 0.45, base + event.maxEndSeconds, from - event.note.startSeconds);
                    } else this.piano.scheduleNote(event.note, base, event.gain, from, false, false, event.maxEndSeconds);
                }
                this.mixEventIndex += 1;
            }
            return;
        }
        if (!this.data.pianoOn || !this.piano.supported()) return;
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
            const count = this.countIn || this.practiceAudio.countInInfo(this.plan, fromSec);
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
        const rawPct = this.plan.durationSeconds > 0
            ? Math.min(100, Math.max(0, (seconds / this.plan.durationSeconds) * 100))
            : 0;
        const progress = Math.round(rawPct * 2) / 2;
        const next = {
            currentNoteKey: note ? note.key : '',
            activeRestKey,
            activeMeasureIndex,
            ...(measureChanged ? { activeMeasureId: 'm-' + activeMeasureIndex } : {}),
            currentMeasure: m ? m.measure : 1,
            currentBeat,
            currentBpm,
            inRest: !note && !!rest,
            progress,
        };
        const patch = {};
        let changed = false;
        for (const key of Object.keys(next)) {
            if (this.data[key] !== next[key]) {
                patch[key] = next[key];
                changed = true;
            }
        }
        if (changed) this.setData(patch);
        if (measureChanged) this.syncMixedScore();
    },

    recordComparisonGap(gap) {
        if (!gap || !Number.isFinite(gap.from) || !Number.isFinite(gap.to) || gap.to <= gap.from) return;
        if (this.loopPasses) {
            const from = this.recordAnchor + gap.from;
            const to = this.recordAnchor + gap.to;
            for (let index = Math.max(0, this.loopIndexAt(from)); this.loopBase(index) + this.startFromSeconds < to; index++) {
                const pass = this.loopPass(index);
                pass.comparison.gap({
                    from: Math.max(from, pass.start) - pass.base,
                    to: Math.min(to, pass.end) - pass.base,
                });
            }
            return;
        }
        if (this.comparison) {
            this.comparison.gap({
                from: this.clockOfAudio(gap.from),
                to: this.clockOfAudio(gap.to),
            });
        }
    },

    handleRecorderGap(gap) {
        if (this.data.phase !== 'leadin' && this.data.phase !== 'practicing') return;
        if (!gap || !Number.isFinite(gap.from) || !Number.isFinite(gap.to) || gap.to <= gap.from) return;
        this._lastRecorderGap = { from: gap.from, to: gap.to };
        this.recordComparisonGap(gap);
    },

    handleBlock(block, firstFrame) {
        if (this._waitingSettle && this._settleCallback) {
            this._settleCallback(block, firstFrame);
            return;
        }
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
        if (pushed.gap) {
            const matchedRecorderGap = this._lastRecorderGap
                && Math.abs(pushed.gap.from - this._lastRecorderGap.from) < 1e-4
                && Math.abs(pushed.gap.to - this._lastRecorderGap.to) < 1e-4;
            this._lastRecorderGap = null;
            if (!matchedRecorderGap) {
                this.recordComparisonGap(pushed.gap);
            }
        }
        if (this.loopPasses) {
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
        const live = this.practiceScoring.liveComparison(this.plan, frame, planSeconds, this.practiceScoring.REQUEST_SAMPLE_RATE);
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
        const statusKind = shown.k;
        const statusText = shown.t;
        const centsOffset = Math.round((cents + 100) / 2);
        const currentNoteKey = live.key || this.data.currentNoteKey;
        const now = Date.now();
        const kindChanged = statusKind !== this.data.statusKind;
        if (!kindChanged && now - (this._lastLiveUiAt || 0) < 100) return;
        this._lastLiveUiAt = now;
        const patch = {};
        if (this.data.statusText !== statusText) patch.statusText = statusText;
        if (kindChanged) patch.statusKind = statusKind;
        if (this.data.centsOffset !== centsOffset) patch.centsOffset = centsOffset;
        if (this.data.currentNoteKey !== currentNoteKey) patch.currentNoteKey = currentNoteKey;
        if (Object.keys(patch).length) this.setData(patch);
    },

    handleMicFailure() {
        setUpdaterBusy('recording', false);
        this.stopSessionRecording();
        this.comparison = null;
        this.loopPasses = null;
        this.clearTimers();
        const text = (this.data.branding && this.data.branding.practice) || {};
        this.setData({ phase: 'denied', phaseText: text.micDenied || '', settingsLocked: false });
    },

    handleInterruption() {
        setUpdaterBusy('recording', false);
        this.stopSessionRecording();
        this.pauseSession('practice');
        this.engine?.pause();
        this.practiceAudio?.audioSession?.invalidateCalibration('recorder_interruption');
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
        try {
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
        const calibratedHeadphone = this.data.audioRoute === 'headphone' && Boolean(this.data.calibrated);
        const practiceMode = calibratedHeadphone ? 'headphone_calibrated' : 'speaker_follow';
        const enrichedResult = {
            ...result,
            mode: practiceMode,
            calibratedHeadphone,
            songId: this.songId,
            role: this.role,
            problemOccurrences: Array.isArray(result.problemOccurrences) ? result.problemOccurrences : [],
            meanCents: result.meanCents ?? null,
            centsBias: result.centsBias ?? null,
            octaveHint: result.octaveHint ?? null,
            octaveHintText: result.octaveHintText ?? '',
            unratableReason: result.unratableReason ?? null,
        };
        const attemptStartedAtMs = this._attemptStartedAtMs || Date.now();
        const attemptId = `${this.songId}:${this.attempt}:${attemptStartedAtMs}`;
        const payload = {
            attemptId,
            result: enrichedResult,
            songTitle: this.data.songTitle,
            roleName: this.data.roleName,
            songId: this.songId,
            revision: this.model?.revision || '',
            role: this.role,
            attempt: this.attempt,
            bpm: this.bpm,
            mode: practiceMode,
            calibratedHeadphone,
            measureNumbers: (this.plan && this.plan.measures ? this.plan.measures : []).map((m) => m.measure),
            measures: (this.plan && this.plan.measures ? this.plan.measures : []).map((m, idx) => ({
                occurrenceIndex: Number.isInteger(m.occurrenceIndex) ? m.occurrenceIndex : idx,
                sourceMeasureId: m.sourceMeasureId || ('m-' + (Number.isInteger(m.measureIndex0) ? m.measureIndex0 : Math.max(0, (m.measure || 1) - 1))),
                measureIndex0: Number.isInteger(m.measureIndex0) ? m.measureIndex0 : Math.max(0, (m.measure || 1) - 1),
                measureNumber: m.measureNumber != null ? String(m.measureNumber) : String(m.measure || (idx + 1)),
                pass: Number.isInteger(m.pass) ? m.pass : (Number.isInteger(m.occurrence) ? m.occurrence + 1 : 1),
            })),
        };
        if (app && app.globalData) {
            app.globalData.lastPracticeResult = payload;
            app.globalData.lastPractice = payload;
        }
        if (typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
            try { wx.setStorageSync(LAST_RESULT_FALLBACK_KEY, payload); } catch (_) { /* 忽略存储异常 */ }
        }
        const hasPitchConclusion = enrichedResult.pitchConclusion !== null
            && enrichedResult.pitchConclusion !== undefined
            && Number.isFinite(Number(enrichedResult.pitchConclusion));
        if (practiceMode === 'headphone_calibrated' && hasPitchConclusion) {
            const historyEntry = {
                id: attemptId,
                songId: this.songId,
                revision: this.model?.revision || '',
                partRole: this.role || 'S',
                scorePercent: Math.round(Number(enrichedResult.pitchConclusion) * 100),
                coveragePercent: Math.round((enrichedResult.coverage || 0) * 100),
                meanCents: enrichedResult.meanCents ?? null,
                mode: 'headphone_calibrated',
                pitchConclusion: enrichedResult.pitchConclusion,
                eligibleSeconds: enrichedResult.eligibleSeconds !== undefined ? enrichedResult.eligibleSeconds : (enrichedResult.judgedSeconds || 0),
                createdAt: attemptStartedAtMs,
            };
            const historyMod = getModule('practice-history');
            if (historyMod?.recordPracticeSession) {
                historyMod.recordPracticeSession(historyEntry);
            } else {
                loadModule('practice-history').then((mod) => mod?.recordPracticeSession?.(historyEntry)).catch(() => {});
            }
        }
        this._handoffResult = true;
        wx.redirectTo({
            url: '/subpackages/practice/result/result',
            fail: () => {
                this._handoffResult = false;
                if (app && app.globalData) {
                    app.globalData.lastPractice = null;
                    app.globalData.lastPracticeResult = null;
                }
                this.setData({ phase: 'ready', phaseText: '', statusText: '', statusKind: 'neutral', activeRestKey: '' });
            },
            complete: notifyEnded,
        });
        } finally {
            setUpdaterBusy('recording', false);
        }
    },
};

const FONT_MIN = 20;
const FONT_MAX = 48;
const FONT_STEP = 4;

const ZH_UI = {
  ...defaultBranding.scorePage,
  measureSuffix: ' 小节',
  viewModeLabel: '视图',
  viewStaff: '五线谱',
  viewMixed: '混排',
  pageModeLabel: '分页',
  scrollModeLabel: '长谱',
  prevPage: '上一页',
  nextPage: '下一页',
  pageInfoPrefix: '第 ',
  pageInfoSep: ' / ',
  pageInfoSuffix: ' 页',
  exportPdf: '导出 PDF',
  exportingPdf: '正在生成 PDF…',
  exportSuccess: 'PDF 已导出：',
  exportOpened: '已打开导出的 PDF',
  exportShared: '已打开转发面板',
  exportNoFs: '当前环境不支持文件系统，无法保存 PDF',
  exportFailed: 'PDF 导出失败：',
  openPdf: '打开 PDF',
  sharePdf: '转发 PDF',
  partScopeChoir: '合唱四部',
  partScopeSource: '原谱全声部',
  subVoice1: '一声部',
  subVoice2: '二声部',
  unisonDraftNotice: '当前显示原谱。请前往声部确认页设置齐唱或手动选择声部，再开始练唱或导出 PDF。',
  ambiguityBlocked: '这首导入曲仍存在未解决的声部/记谱歧义，请先完成校对确认',
  layoutFallbackWarning: '五线谱全量排版异常，已临时降级为简略视图',
  fallbackRowPrefix: '第 ',
  fallbackRowSuffix: ' 行',
  fallbackPiano: '钢琴伴奏已开启。',
  microEdit: '3 秒速改', microNext: '跳过 / 下一处',
  microReview: '完整校对页', microClose: '关闭', microDone: '谱面问题已核对，可以确认四声部。',
  microNeedsMapping: '谱面问题已核对，请到声部页完成分配。',
  quickConfirm: '确认四声部解锁导出', microUnlocked: '四声部已确认，可以导出 PDF。',
  microLoadFailed: '暂时无法加载快速校对，请进入完整校对页。',
  microFailed: '无法保存这项修改。请核对所选音符，或在完整校对页处理。',
  microPage: '源谱页',
  browseMeasurePrefix: '看谱 ',
  browseMeasureSuffix: ' 小节',
  backToPlayingPrefix: '回到第 ',
  backToPlayingSuffix: ' 小节',
  previewFallback: '钢琴采样无法播放，正在使用合成音试听。',
  exportRightsUnconfirmed: '导出前请先在下方确认作者或已获授权，或设为仅个人离线练习。',
  exportPrivateRehearsalBlocked: '此曲谱为仅个人离线练习谱，禁止转发、云备份与导出 PDF。',
  exportRightsRevoked: '曲谱权限已撤销或内容已下架，无法导出 PDF。',
  exportRightsVersionConflict: '云端曲谱版本已更新，请重新打开曲谱后再导出 PDF。',
  exportShareExpired: '分享链接已过期或已失效，无法导出 PDF。',
  exportVerifyOffline: '需要联网核验云端授权状态后才可导出 PDF，请检查网络后重试。',
  exportRightsBlocked: '当前曲谱权限不允许导出 PDF。',
  exportRecallNotice: '提示：已保存到本地设备的 PDF 文件无法从云端远程撤回。',
  rightsSectionTitle: '授权与导出权限',
  rightsConfirmAction: '我是这首导入曲谱的作者或已获授权，允许导出 PDF / 云备份',
  rightsPrivateAction: '仅个人离线练习（禁止转发与导出）',
  rightsConfirmedNotice: '已确认作者/授权，现已开放导出 PDF 与个人云备份。',
  rightsPrivateNotice: '已锁定为仅个人离线练习，禁止云备份、转发与导出 PDF。',
  rightsActionBlocked: '当前曲谱权限由来源锁定，无法在本地更改。',
  rightsStatusUserUnconfirmed: '未确认授权：请先确认作者/授权，或保持仅个人离线练习',
  rightsStatusUserConfirmed: '已确认本人/已获授权（可导出 PDF 与个人云备份）',
  rightsStatusPrivateRehearsal: '仅个人离线练习（权限已锁定：禁止转发、云备份与导出 PDF）',
  rightsStatusChoirAllowed: '合唱团授权曲谱（权限锁定；联网核验有效后可导出 PDF）',
  rightsStatusChoirLocked: '合唱团授权曲谱（权限锁定：未开放导出 PDF）',
  rightsStatusShareAllowed: '单曲分享只读（权限锁定；联网核验有效后可导出 PDF）',
  rightsStatusShareLocked: '单曲分享只读（权限锁定：禁止转发与导出 PDF）',
  rightsStatusPublicCurated: '内置公版/开源曲谱（可离线导出 PDF）',
  rightsStatusRevoked: '曲谱权限已失效或已下架（禁止导出与转发）',
  errataAction: '反馈/纠错',
  errataChoirDisabled: '当前模式未开启合唱团勘误箱。',
  errataPageUnavailable: '暂时无法打开合唱团纠错页。',
  errataLocalMicroEdit: '已打开本地识谱微调，请核对并保存后重新确认。',
  errataLocalMapping: '已打开本地声部与重校页，可重新检查并确认谱面。',
  errataCuratedGuidance: '官方精选公版谱：可在下方提交谱面反馈或举报违规问题。',
  errataShareGuidance: '他人分享只读谱：谱面错漏请联系分享者重新发送；若涉侵权或违规，可立即提交举报。',
  reportAbuseAction: '举报违规内容',
  reportTitle: '反馈与违规举报',
  reportReasonLabel: '问题类型',
  reportDetailPlaceholder: '选填：说明小节位置或具体问题（最多 200 字）',
  reportSubmit: '提交',
  reportCancel: '取消',
  reportSubmitted: '已收到反馈，感谢协助维护曲库安全。',
  reportOffline: '当前无法连接云端，请联网后再提交举报。',
  reportFailed: '提交失败：',
  reportReasons: [
    { code: 'copyright', label: '版权或授权问题' },
    { code: 'illegal', label: '违法违规内容' },
    { code: 'harassment', label: '骚扰或不当言论' },
    { code: 'pornography', label: '低俗不良信息' },
    { code: 'spam', label: '垃圾广告或误导' },
    { code: 'other', label: '其他谱面或内容问题' },
  ],
};

const EN_UI = {
  ...defaultBranding.en.scorePage,
  measureSuffix: '',
  viewModeLabel: 'View',
  viewStaff: 'Staff',
  viewMixed: 'Mixed',
  pageModeLabel: 'Pages',
  scrollModeLabel: 'Scroll',
  prevPage: 'Prev',
  nextPage: 'Next',
  pageInfoPrefix: 'Page ',
  pageInfoSep: ' / ',
  pageInfoSuffix: '',
  exportPdf: 'Export PDF',
  exportingPdf: 'Exporting PDF…',
  exportSuccess: 'PDF saved: ',
  exportOpened: 'PDF opened',
  exportShared: 'Share sheet opened',
  exportNoFs: 'File system unavailable; cannot save PDF',
  exportFailed: 'PDF export failed: ',
  openPdf: 'Open PDF',
  sharePdf: 'Share PDF',
  partScopeChoir: 'SATB',
  partScopeSource: 'Full Score',
  subVoice1: 'Voice 1',
  subVoice2: 'Voice 2',
  unisonDraftNotice: 'Showing the original score. Set unison or assign parts manually on the Confirm Parts page before practicing or exporting a PDF.',
  ambiguityBlocked: 'Unresolved score ambiguities remain; please complete proofing first.',
  layoutFallbackWarning: 'Full staff layout failed; degraded to fallback view',
  fallbackRowPrefix: 'Row ',
  fallbackRowSuffix: '',
  fallbackPiano: 'Piano accompaniment is on.',
  microEdit: 'Quick score review', microNext: 'Skip / Next',
  microReview: 'Full score review', microClose: 'Close', microDone: 'Score review complete. Confirm the four voice parts to export.',
  microNeedsMapping: 'Score review complete. Finish assigning the voice parts on the mapping page.',
  quickConfirm: 'Confirm SATB and unlock export', microUnlocked: 'SATB confirmed. PDF export is available.',
  microLoadFailed: 'Quick proofing is unavailable. Open the full review page.',
  microFailed: 'Could not save this edit. Check the selected note or use the full review page.',
  microPage: 'Source page',
  browseMeasurePrefix: 'View ',
  browseMeasureSuffix: '',
  backToPlayingPrefix: 'Back to m.',
  backToPlayingSuffix: '',
  previewFallback: 'Piano samples are unavailable. Playing synthesized preview tones.',
  exportRightsUnconfirmed: 'Confirm authorship/permission below before exporting a PDF, or keep it personal offline only.',
  exportPrivateRehearsalBlocked: 'This score is marked personal offline rehearsal only and cannot be exported or shared.',
  exportRightsRevoked: 'Score access was revoked or taken down. PDF export is disabled.',
  exportRightsVersionConflict: 'This score was updated on the server. Reopen it before exporting.',
  exportShareExpired: 'This share link has expired or is no longer active.',
  exportVerifyOffline: 'An online license check is required before exporting this cloud score. Reconnect and try again.',
  exportRightsBlocked: 'PDF export is not permitted for this score.',
  exportRecallNotice: 'Note: PDF files already saved on your device cannot be remotely recalled.',
  rightsSectionTitle: 'Rights & Export Permission',
  rightsConfirmAction: 'I am the author or authorized to export PDF / cloud backup',
  rightsPrivateAction: 'Personal offline rehearsal only (no share or export)',
  rightsConfirmedNotice: 'Rights confirmed. PDF export and personal cloud backup are now enabled.',
  rightsPrivateNotice: 'Locked as personal offline rehearsal only. Export and sharing are disabled.',
  rightsActionBlocked: 'Permissions for this score are locked by its source.',
  rightsStatusUserUnconfirmed: 'Unconfirmed: confirm authorship/authorization below or keep offline rehearsal only',
  rightsStatusUserConfirmed: 'Confirmed by owner (PDF export and personal cloud backup enabled)',
  rightsStatusPrivateRehearsal: 'Personal offline rehearsal only (locked: no share, backup, or PDF export)',
  rightsStatusChoirAllowed: 'Choir-authorized score (locked; requires live check before PDF export)',
  rightsStatusChoirLocked: 'Choir-authorized score (locked: PDF export disabled)',
  rightsStatusShareAllowed: 'Shared read-only score (locked; requires live check before PDF export)',
  rightsStatusShareLocked: 'Shared read-only score (locked: share and PDF export disabled)',
  rightsStatusPublicCurated: 'Public-domain / open-source score (offline PDF export enabled)',
  rightsStatusRevoked: 'Rights revoked or taken down (export and sharing disabled)',
  errataAction: 'Feedback / Errata',
  errataChoirDisabled: 'Choir errata inbox is not enabled in this mode.',
  errataPageUnavailable: 'Could not open the choir errata page.',
  errataLocalMicroEdit: 'Opened local score proofing. Review and confirm when ready.',
  errataLocalMapping: 'Opened local voice-part proofing page.',
  errataCuratedGuidance: 'Curated public score: submit feedback or report an issue below.',
  errataShareGuidance: 'Shared read-only score: ask the sender to fix score errors, or report violations below.',
  reportAbuseAction: 'Report violation',
  reportTitle: 'Feedback / Abuse Report',
  reportReasonLabel: 'Category',
  reportDetailPlaceholder: 'Optional: describe the measure or issue (max 200 chars)',
  reportSubmit: 'Submit',
  reportCancel: 'Cancel',
  reportSubmitted: 'Report submitted. Thank you.',
  reportOffline: 'Unable to reach cloud service. Please reconnect and try again.',
  reportFailed: 'Submission failed: ',
  reportReasons: [
    { code: 'copyright', label: 'Copyright / authorization' },
    { code: 'illegal', label: 'Illegal content' },
    { code: 'harassment', label: 'Harassment' },
    { code: 'pornography', label: 'Inappropriate content' },
    { code: 'spam', label: 'Spam or misleading' },
    { code: 'other', label: 'Other issue' },
  ],
};

function isEnglishBranding(branding) {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function') {
      const info = wx.getAppBaseInfo();
      if (info && /^en(?:$|[-_])/i.test(info.language || '')) return true;
    }
  } catch (err) { /* ignore */ }
  return !!(branding && branding.select && (branding.select.startPractice === 'Practice' || branding.select.startPractice === 'Start Practice'));
}

function buildUiStrings(branding) {
  const overrides = branding?.scorePage || {};
  if (!isEnglishBranding(branding)) return { ...ZH_UI, ...overrides };
  const custom = Object.fromEntries(Object.entries(overrides).filter(([key, value]) =>
    value !== defaultBranding.scorePage[key]));
  return { ...EN_UI, ...custom, ...branding?.en?.scorePage };
}

function readViewport(size) {
  let info = null;
  try {
    if (typeof wx.getWindowInfo === 'function') info = wx.getWindowInfo();
    else if (typeof wx.getSystemInfoSync === 'function') info = wx.getSystemInfoSync();
  } catch (err) {
    info = null;
  }
  return {
    width: Math.round(size?.windowWidth || info?.windowWidth || 360),
    height: Math.max(1, Math.round((size?.windowHeight || info?.windowHeight || 720) - TOOLBAR_HEIGHT)),
    pixelRatio: Math.min(2, Math.max(1, info?.pixelRatio || 1)),
  };
}

function queryIndex(value) {
  if (value == null || String(value).trim() === '') return null;
  const index = Number(value);
  return Number.isInteger(index) && index >= 0 ? index : null;
}

function occurrenceEntry(options) {
  const start = queryIndex(options?.fromOccurrence);
  const end = queryIndex(options?.toOccurrence);
  return { start, end, loop: start != null && end != null && ['1', 'true'].includes(String(options?.autoLoop)) };
}

Page({
  ...practice,
  data: {
    ...practice.data,
    branding: null,
    mode: 'view',
    drawerOpen: false,
    drawerTab: 'view',
    bookmarks: [],
    canvasFallback: false,
    zoomScale: 1,
    panX: 0,
    panY: 0,
    ui: ZH_UI,
    songId: '',
    title: '',
    measureCount: 0,
    practiceParts: [],
    practicePartIndex: 0,
    fromPractice: false,
    view: 'mixed',
    pageMode: 'scroll',
    partScope: 'choir',
    solfegeMode: 'movable',
    displayScope: 'all',
    hasPiano: false,
    showPiano: true,
    selectedNote: null,
    selectedMeasure: null,
    choirReady: false,
    hasExtraParts: false,
    subVoice: 1,
    divisiRoles: {},
    currentRoleHasDivisi: false,
    pageIndex: 0,
    pageCount: 1,
    fontSize: 28,
    fontMin: FONT_MIN,
    fontMax: FONT_MAX,
    viewportWidth: 360,
    viewportHeight: 520,
    contentHeight: 0,
    scaledContentHeight: 0,
    scrollTopPx: 0,
    maxScrollTop: 0,
    sliderTop: 0,
    browseMeasure: '1',
    autoFollow: true,
    systemCount: 0,
    columnCount: 0,
    violations: 0,
    fallback: false,
    fallbackSystems: [],
    notice: '',
    layoutNotice: '',
    visibleInfo: '',
    exporting: false,
    exportedPdfPath: '',
    exportNotice: '',
    rights: null,
    needsRightsConfirm: false,
    rightsLocked: true,
    exportRightsAllowed: false,
    rightsStatusText: '',
    canReportAbuse: false,
    reportSheetOpen: false,
    reportReasonOptions: ZH_UI.reportReasons,
    reportReasonIndex: 0,
    reportDetail: '',
    reportSubmitting: false,
    errataNotice: '',
    isDraft: false,
    draftCount: 0,
    uncertainMeasureCount: 0,
    uncertainMeasures: [],
    canQuickConfirm: false,
    activeMicroEdit: null,
    microNotice: '',
    previewing: false,
    audioNotice: '',
    mixMode: 'lead',
    mixOptions: [],
    startMeasureIndex: 0,
    startMeasureNumber: '1',
    playingMeasureIndex: null,
    playingMeasureNumber: null,
    loopStartIndex: null,
    loopEndIndex: null,
    loopStartMeasure: null,
    loopEndMeasure: null,
    loopEnabled: false,
  },

  onLoad(options) {
    const opts = options || {};
    this.setData({ mode: opts.mode === 'practice' ? 'practice' : 'view' });
    this.zoomScale = 1;
    this.panX = 0;
    this.scrollTop = this.mixedScrollTop = 0;
    this.pixelRatio = readViewport().pixelRatio;
    this._scorePan = this._mixedPan = createGestureArbitrator({
      getView: () => this.gestureView(),
      onChange: (view) => this.applyGestureView(view),
      onGesture: () => {
        this._bookmarkPrintedIndex = null;
        if (this.data.mode === 'practice') this.pauseMixedAutoFollow();
        else this.pauseScoreFollow();
      },
      onCommit: () => this.commitGestureView(),
    });
    this._memoryWarning = (event) => this.handleMemoryWarning(event);
    wx.onMemoryWarning?.(this._memoryWarning);
    this.loadScoreView(opts);
    if (this.data.mode === 'practice') return this.initPractice(opts);
  },

  loadScoreView(options) {
    // 渲染数据必须最先落地：任何能力探测或数据失败都不能导致整页 wx:if 为空
    const branding = app.globalData.branding || {};
    const ui = buildUiStrings(branding);
    const opts = options || {};
    const vp = readViewport();
    this._scrollView = createScrollViewSync(this, 'scrollTopPx');
    this.canvasNotice = '';
    this.fullSource = null;
    this.fullLayout = null;
    if (!this._legacyLayoutAccessorInstalled) {
      this._legacyLayoutAccessorInstalled = true;
      Object.defineProperty(this, 'legacyLayout', {
        configurable: true,
        enumerable: true,
        get() {
          if (!this._legacyLayout && this.scoreData) {
            this._legacyLayout = this.layoutLegacyView(this.scoreData, this.highlightRole);
          }
          return this._legacyLayout || null;
        },
        set(val) {
          this._legacyLayout = val || null;
        },
      });
    }
    this._legacyLayout = null;
    this.lastExportedPdfPath = '';
    this.pdfViewVersion = 0;
    this.pageHidden = false;
    this.cropSession = 'crop-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    this.isEn = isEnglishBranding(branding);
    this.mixModeSelected = false;
    const parsedBpm = opts.bpm !== undefined && opts.bpm !== '' ? Number(opts.bpm) : NaN;
    this.bpm = Number.isFinite(parsedBpm) && parsedBpm > 0 ? parsedBpm : null;
    const initialView = ['staff', 'jianpu'].includes(opts.view) ? opts.view : 'mixed';
    const initialPageMode = opts.pageMode === 'paged' ? 'paged' : 'scroll';

    this.setData({
      branding,
      ui,
      workbench: { ...defaultBranding.workbench, ...branding.workbench, ...(this.isEn && branding.en?.workbench) },
      audioRoute: getAudioRoute(),
      ...(function () {
        const cal = readStoredCalibration();
        return {
          calibrated: Boolean(cal && cal.calibrated),
          calibrationMs: cal ? cal.ms : 0,
          calibrationLatencySeconds: cal && cal.calibrated ? cal.seconds : 0,
          calibrationInvalidated: Boolean(cal && !cal.calibrated && cal.invalidatedReason),
        };
      }()),
      songId: opts.songId || '',
      solfegeMode: opts.solfegeMode === 'fixed' ? 'fixed' : 'movable',
      displayScope: opts.displayScope === 'single' ? 'single' : 'all',
      showPiano: opts.includePiano !== '0',
      isDraft: opts.draft === '1',
      fromPractice: opts.fromPractice === '1',
      view: initialView,
      pageMode: initialPageMode,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    // 页面标题同样走可配置文案（json 里只留缺省值）
    try {
      wx.setNavigationBarTitle({ title: this.data.workbench.title });
    } catch (err) { /* 宿主无该接口时忽略 */ }

    let data = null;
    let loadedModel = null;
    const isPracticeMode = this.data.mode === 'practice';
    try {
      const model = loadScoreRecord(opts.songId);
      loadedModel = model;
      this._loadedModel = model;
      this.unisonDraft = isUnconfirmedUnisonDraft(model);
      const stale = Boolean(
        model.revision && model.mapping && model.mapping.revision && model.mapping.revision !== model.revision,
      );
      const bindings = model.mapping && Array.isArray(model.mapping.bindings) ? model.mapping.bindings : null;
      const validBindings = Boolean(bindings && bindings.length === 4 && bindings.every(Boolean));
      const omrDraftBindings = model.source === 'omr' && !stale && validBindings
        && bindings.some((b) => !b || b.confirmed !== true);
      const isDraft = opts.draft === '1' || model.meta?.reviewStatus === 'draft' || this.unisonDraft || omrDraftBindings;
      this.setData({ isDraft });
      if (isDraft) {
        this.microEdit = getModule('omr-microedit');
        if (this.microEdit) this.updateMicroReview(model);
        else {
          loadModule('omr-microedit').then((microEdit) => {
            if (this.unloaded) return;
            this.microEdit = microEdit;
            this.updateMicroReview(model);
            this.draw();
          }).catch(() => {
            if (!this.unloaded) this.setData({ microNotice: ui.microLoadFailed });
          });
        }
      }
      if (isPracticeMode) {
        this.fullSource = buildFullScoreSource(opts.songId, {
          partScope: this.data.partScope, allowDraft: isDraft, allowUnmappedDraft: true,
          solfegeMode: this.data.solfegeMode,
        }, model);
      } else {
        const initRole = resolveDefaultRole(opts);
        const initSub = Number(opts?.subVoice) === 2 ? 2 : 1;
        data = buildScoreData(opts.songId, {
          allowDraft: isDraft,
          allowUnmappedDraft: true,
          solfegeMode: this.data.solfegeMode,
          subVoices: initSub === 2 ? { [initRole]: 2 } : undefined,
        }, model);
      }
    } catch (err) {
      const detail = err && err.code === 'SCORE_MAPPING_REQUIRED'
        ? ui.pendingMapping
        : err && err.code === 'SCORE_AMBIGUITY_REQUIRED'
          ? (ui.ambiguityBlocked || err.message)
          : (ui.scoreUnavailable || '') + (err ? err.message || String(err) : '');
      this.setData({ fallback: true, title: opts.songId || '', layoutNotice: detail });
      this.refreshNotice();
      return;
    }
    this.scoreData = data;
    const resolvedSongId = data ? data.songId : this.fullSource.songId;
    this.setData({ songId: resolvedSongId });
    if (!isPracticeMode) {
      try {
        this.fullSource = buildFullScoreSource(opts.songId, {
          partScope: this.data.partScope, allowDraft: this.data.isDraft, allowUnmappedDraft: true,
          solfegeMode: this.data.solfegeMode,
        }, loadedModel);
      } catch (err) {
        this.fullSource = null;
      }
    }
    const resolvedRole = resolveDefaultRole(opts);
    const preferredRole = VALID_ROLES.includes(resolvedRole) ? resolvedRole : 'S';
    let practiceParts;
    let measureCount;
    let measureNumbers;
    let title;
    let choirReady;
    let hasPiano;
    const divisiRoles = this.fullSource?.divisiRoles || data?.divisiRoles || {};
    if (data) {
      const availRoles = data.roles
        .filter((part) => part.notes.length || (isPracticeMode && part.role === preferredRole))
        .map(({ role }) => role);
      practiceParts = buildPracticePartsList(availRoles, divisiRoles, branding);
      measureCount = data.measureCount;
      measureNumbers = data.measureNumbers;
      title = data.title;
      choirReady = data.choirReady;
      hasPiano = this.fullSource?.hasPiano ?? data.hasPiano;
    } else {
      const sourceParts = this.fullSource.sourceDoc?.songs?.[0]?.parts || [];
      const rawMeasureCount = loadedModel.meta?.measureCount ?? sourceParts[0]?.measures?.length ?? 0;
      measureNumbers = Array.from({ length: rawMeasureCount }, (_, index) =>
        sourceParts.find((part) => part.measures[index])?.measures[index].number || String(index + 1));
      measureCount = rawMeasureCount;
      title = this.fullSource.title;
      choirReady = this.fullSource.choirReady;
      hasPiano = this.fullSource.hasPiano;
      const derivedParts = choirReady ? (this.fullSource.derivedDoc?.songs?.[0]?.parts || []) : [];
      const availRoles = choirReady
        ? VALID_ROLES.filter((role, idx) => {
          const part = derivedParts[idx];
          const hasNotes = Boolean(part?.measures?.some((m) => m.elements?.some((el) => el.kind === 'chord' && el.notes?.length)));
          return hasNotes || (isPracticeMode && role === preferredRole);
        })
        : [];
      practiceParts = buildPracticePartsList(availRoles, divisiRoles, branding);
    }
    this._measureNumbers = measureNumbers;
    const requestedSubVoice = Number(opts?.subVoice) === 2 ? 2 : 1;
    let practicePartIndex = practiceParts.findIndex((part) => part.role === preferredRole && (part.subVoice || 1) === requestedSubVoice);
    if (practicePartIndex < 0) practicePartIndex = Math.max(0, practiceParts.findIndex((part) => part.role === preferredRole));
    this.highlightRole = practiceParts[practicePartIndex]?.role || '';
    this.subVoice = practiceParts[practicePartIndex]?.subVoice || 1;
    this.setData({
      title,
      measureCount,
      partScope: choirReady ? this.fullSource?.partScope || this.data.partScope : 'source',
      choirReady,
      practiceParts,
      practicePartIndex,
      subVoice: this.subVoice,
      divisiRoles,
      currentRoleHasDivisi: Boolean(divisiRoles[this.highlightRole]),
      hasExtraParts: !!(this.fullSource && this.fullSource.hasExtraParts),
      hasPiano,
      mixMode: MIX_MODES.includes(opts.mixMode) && (opts.mixMode !== 'piano' || hasPiano) ? opts.mixMode : choirReady ? 'lead' : 'full',
      mixOptions: ['Solo', 'Lead', 'Full', 'Piano'].map((key, i) => ({ mode: MIX_MODES[i], label: ui['mix' + key] })),
      startMeasureNumber: measureNumbers[0] || '1',
      reportReasonOptions: ui.reportReasons || ZH_UI.reportReasons,
    });
    this.setData({ mixChannels: this.presetMixChannels() });
    this.refreshRightsState(loadedModel);

    this.refreshBookmarks();
    if (isPracticeMode) return;
    this.applyViewEntry(opts);
    this.relayout();
    if (this.startMeasureChosen) this.followScoreMeasure(this.selectedPrintedIndex(), true);
    this.initCanvas();

    if (this.fullSource && !getScoreCoreSync()) {
      loadScoreCore().then(() => {
        if (this.fullSource && !this.unloaded && this.data.mode === 'view') this.relayout();
      }).catch(() => { /* 保留既有简略画布或文本兜底 */ });
    }
  },

  onReady() {
    this._viewReady = true;
    this._mixedViewReady = true;
    if (this.data.mode === 'practice') return this.initMixedCanvas();
    if (!this.ctx && !this.data.fallback) this.initCanvas();
  },

  refreshNotice() {
    const parts = [];
    if (this.canvasNotice) parts.push(this.canvasNotice);
    if (this.data.layoutNotice) parts.push(this.data.layoutNotice);
    if (this.unisonDraft) parts.push(this.data.ui.unisonDraftNotice);
    this.setData({ notice: parts.join('；') });
  },

  scoreViewOptions(fullSource = this.fullSource, highlightRole = this.highlightRole) {
    const focusPartIndices = this.data.displayScope === 'single'
      ? choirFocusPartIndices(fullSource, highlightRole) : undefined;
    return {
      view: this.data.view,
      fontSize: this.data.fontSize,
      solfegeMode: this.data.solfegeMode,
      subVoices: this.activeSubVoices(highlightRole, this.subVoice),
      pianoPartIds: fullSource?.pianoPartIds,
      showPiano: this.data.showPiano,
      focusPartIndices,
    };
  },

  layoutLegacyView(scoreData, highlightRole) {
    const roles = this.data.displayScope === 'single'
      ? scoreData.roles.filter((part) => part.role === (highlightRole || 'S')) : scoreData.roles;
    return layoutScore(roles, { fontSize: this.data.fontSize, viewportWidth: this.data.viewportWidth });
  },

  layoutFullView(fullSource, highlightRole) {
    return layoutFullScore(fullSource, {
      ...this.scoreViewOptions(fullSource, highlightRole),
      viewportWidth: this.data.viewportWidth,
      pageMode: this.data.pageMode,
      pageHeightPt: this.data.viewportHeight,
    });
  },

  /** 视图/分页/字号变化必须整体重排：从 ScoreDoc 重新排版，不做局部缩放。 */
  relayout(prepared) {
    this._scorePan?.cancel();
    if (!this.scoreData) return;
    this.clearSelectedNote();
    this.pdfViewVersion++;
    this.lastExportedPdfPath = '';
    if (this.data.exportedPdfPath) this.setData({ exportedPdfPath: '', exportNotice: '' });
    const ui = this.data.ui || (this.data.branding && this.data.branding.scorePage) || {};
    const core = getScoreCoreSync();
    const needFallbackPayload = this.data.fallback || this.data.view === 'jianpu';
    let legacy = prepared?.legacy || ((needFallbackPayload || !core || !this.fullSource) ? this.layoutLegacyView(this.scoreData, this.highlightRole) : null);
    this.legacyLayout = legacy;
    this.fullLayout = null;

    let contentHeight = legacy ? Math.ceil(legacy.contentHeight) : 0;
    let systemCount = legacy ? legacy.systems.length : 0;
    let pageCount = 1;
    let pageIndex = 0;
    let scrollTopPx = this.scrollTop;
    let violations = legacy ? legacy.violations.length : 0;
    let fullLayoutError = '';

    if (prepared?.full || (core && this.fullSource)) {
      try {
        const full = prepared?.full || this.layoutFullView(this.fullSource, this.highlightRole);
        this.fullLayout = full;
        const pageWidth = full.pages[0]?.widthPt;
        const scale = pageWidth ? this.data.viewportWidth / pageWidth : 1;
        contentHeight = Math.ceil(full.contentHeight * scale);
        systemCount = full.placed.length;
        pageCount = Math.max(1, full.pageCount);
        pageIndex = Math.max(0, Math.min(pageCount - 1, this.data.pageIndex || 0));
        const activeMeasure = this.data.playingMeasureIndex;
        if (this.data.previewing && this.data.autoFollow && activeMeasure != null) {
          if (this.data.pageMode === 'paged') {
            const activePage = this.pageOfMeasure(activeMeasure);
            if (activePage >= 0) pageIndex = activePage;
          } else {
            const target = full.measureHitTargets[0]?.find((hit) => hit.measureIndex === activeMeasure);
            if (target) {
              const targetTopPx = target.yPt * scale * this.zoomScale;
              const maxScrollTop = Math.max(0, contentHeight * this.zoomScale - this.data.viewportHeight);
              scrollTopPx = Math.max(0, Math.min(maxScrollTop, Math.round(targetTopPx - 24)));
            }
          }
        }
        violations = (full.violations || []).length;
      } catch (err) {
        this.fullLayout = null;
        if (!legacy) {
          legacy = this.layoutLegacyView(this.scoreData, this.highlightRole);
          this.legacyLayout = legacy;
          contentHeight = Math.ceil(legacy.contentHeight);
          systemCount = legacy.systems.length;
          violations = legacy.violations.length;
        }
        fullLayoutError = (ui.layoutFallbackWarning || '五线谱全量排版异常，已临时降级为简略视图')
          + (err && err.message ? '：' + err.message : '');
      }
    }

    const hasNotes = (legacy ? legacy.columns.length > 0 : false)
      || (this.fullLayout ? (this.fullLayout.noteHitTargets?.some((list) => list.length > 0) || !this.data.choirReady) : false);
    const layoutNotice = fullLayoutError
      || (violations
        ? (ui.overlapWarning || '')
        : (hasNotes ? '' : (ui.empty || '')));
    this.scrollTop = scrollTopPx;
    this.setData({
      contentHeight,
      scaledContentHeight: Math.ceil(contentHeight * this.zoomScale),
      systemCount,
      columnCount: legacy ? legacy.columns.length : 0,
      pageCount,
      pageIndex,
      violations,
      fallbackSystems: needFallbackPayload ? buildFallbackSystems(legacy, this.fullSource, this.data.showPiano) : [],
      layoutNotice,
    });
    this.clampViewport(false);
    this.refreshNotice();
    this.draw();
    this.syncScoreBrowse(true);
  },

  initCanvas() {
    if (this.ctx || !this.scoreData || this.pageHidden || this.unloaded || this.data.mode !== 'view' || this.data.view === 'jianpu' || this.data.canvasFallback) return;
    const ui = this.data.ui || (this.data.branding && this.data.branding.scorePage) || {};
    if (typeof wx.createSelectorQuery !== 'function') {
      this.setFallback(ui.canvasFallback || '');
      return;
    }
    const token = (this._canvasQueryToken || 0) + 1;
    this._canvasQueryToken = token;
    try {
      wx.createSelectorQuery().in(this).select('#score-canvas')
        .fields({ node: true, size: true, rect: true })
        .exec((res) => {
          if (token !== this._canvasQueryToken || this.pageHidden) return;
          try {
            const item = res?.[0];
            const canvas = item?.node;
            const ctx = canvas?.getContext?.('2d');
            if (!(typeof ctx?.setTransform === 'function' || typeof ctx?.scale === 'function')) {
              if (this._viewReady) this.setFallback(ui.canvasFallback || '');
              return;
            }
            const widthChanged = Number.isFinite(item.width) && item.width > 0 && item.width !== this.data.viewportWidth;
            const width = widthChanged ? item.width : this.data.viewportWidth;
            this.scoreCanvas = canvas;
            this.canvasRect = item;
            this.resizeCanvasBackingStore(ctx, width);
            this.ctx = ctx;
            this.canvasNotice = '';
            this.setData({ fallback: false, viewportWidth: width });
            this.refreshNotice();
            if (widthChanged) this.relayout();
            else this.draw();
          } catch (_) {
            if (this._viewReady) this.setFallback(ui.canvasFallback || '');
          }
        });
    } catch (err) {
      if (this._viewReady) this.setFallback((ui.canvasFallback || '') + (err ? '：' + (err.message || String(err)) : ''));
    }
  },

  setFallback(reason) {
    this._scorePan?.cancel();
    this.releaseCanvas();
    this.canvasNotice = reason;
    const patch = { fallback: true, canvasFallback: true, mixedFallback: true, visibleInfo: '' };
    if (this.scoreData && (!this.legacyLayout || !this.data.fallbackSystems?.length)) {
      const legacy = this.legacyLayout || this.layoutLegacyView(this.scoreData, this.highlightRole);
      this.legacyLayout = legacy;
      patch.columnCount = legacy.columns.length;
      patch.fallbackSystems = buildFallbackSystems(legacy, this.fullSource, this.data.showPiano);
      if (!this.fullLayout) {
        patch.contentHeight = Math.ceil(legacy.contentHeight);
        patch.scaledContentHeight = Math.ceil(patch.contentHeight * this.zoomScale);
        patch.systemCount = legacy.systems.length;
        patch.violations = legacy.violations.length;
      }
    }
    this.setData(patch);
    this.refreshNotice();
  },

  /** Draw the current page or the visible part of the long score. */
  draw(updateInfo = true) {
    if (!this.ctx || (!this.fullLayout && !this._legacyLayout)) return;
    try {
      if (this.fullLayout) {
        const measures = this.loopIsOccurrence ? this.bookmarkMeasures() : null;
        const printedIndex = (index) => measures ? measures[index]?.measure - 1 : index;
        const stat = renderVisibleFull(
          this.ctx,
          this.fullLayout,
          this.scrollTop,
          this.data.viewportHeight,
          {
            ...this.canvasTransform(this.scrollTop),
            width: this.data.viewportWidth,
            highlightRole: this.highlightRole,
            selectedNote: this.selectedNote,
            uncertainMeasures: this.data.uncertainMeasures,
            playingMeasureIndex: this.data.playingMeasureIndex,
            loopRange: {
              enabled: this.data.loopEnabled, startIndex: printedIndex(this.data.loopStartIndex),
              endIndex: printedIndex(this.data.loopEndIndex),
              measureIndices: this.loopMeasureIndices,
            },
          },
        );
        this._scoreVisibleInfo = `${stat.pageNo}/${stat.pageCount} · ${stat.systemsDrawn || this.data.systemCount}`;
        if (updateInfo && this._scoreVisibleInfo !== this.data.visibleInfo) {
          this.setData({ visibleInfo: this._scoreVisibleInfo });
        }
        return;
      }
      const stat = renderVisible(
        this.ctx,
        this.legacyLayout,
        this.scrollTop,
        this.data.viewportHeight,
        { ...this.canvasTransform(this.scrollTop), width: this.data.viewportWidth, highlightRole: this.highlightRole },
      );
      this._scoreVisibleInfo = stat.drawn + '/' + this.legacyLayout.systems.length;
      if (updateInfo && this._scoreVisibleInfo !== this.data.visibleInfo) {
        this.setData({ visibleInfo: this._scoreVisibleInfo });
      }
    } catch (err) {
      const ui = this.data.ui || (this.data.branding && this.data.branding.scorePage) || {};
      this.setFallback((ui.canvasFallback || '') + '（绘制失败：' + (err.message || String(err)) + '）');
    }
  },

  handleScroll(event) {
    if (this.data.pageMode !== 'scroll' || this.data.fallback || this.pageHidden) return;
    const next = clampScrollTop(event?.detail?.scrollTop, this.data.maxScrollTop);
    if (this._scrollView.isEcho(next) || this._scorePan.active || next === this.scrollTop) return;
    this.pauseScoreFollow();
    this.scrollTop = next;
    this.draw(false);
    this.syncScoreBrowse(false, true);
  },

  syncScoreBrowse(syncScroll = false, throttle = false) {
    if (this.data.fallback) return;
    const now = Date.now();
    if (throttle && now - (this._scoreBrowseUpdatedAt || 0) < 120) return;
    this._scoreBrowseUpdatedAt = now;
    const top = Math.round(this.scrollTop);
    const patch = { sliderTop: top, browseMeasure: visibleMeasureNumberAt(this.fullLayout, this.data.viewportWidth * this.zoomScale,
      top, this.scoreData?.measureNumbers[0] || this._measureNumbers?.[0] || '1') };
    if (this._scoreVisibleInfo !== undefined && this._scoreVisibleInfo !== this.data.visibleInfo) {
      patch.visibleInfo = this._scoreVisibleInfo;
    }
    if (syncScroll) this._scrollView.write(top, patch);
    else this.setData(patch);
  },

  pauseScoreFollow() {
    if (this.data.autoFollow) this.setData({ autoFollow: false });
  },

  handleScoreTouchStart(event) {
    if (this.pageHidden || this.data.canvasFallback || this.data.view === 'jianpu') return;
    this._canvasTouch = true;
    this._suppressScoreTapUntil = this._suppressMixedTapUntil = 0;
    this._scorePan.start(this.localGestureEvent(event));
  },

  handleScoreTouchMove(event) {
    if (!this._canvasTouch) return;
    if (!event?.touches?.length) return this.handleScoreTouchCancel();
    this._scorePan?.move(this.localGestureEvent(event));
  },

  handleScoreTouchEnd(event) {
    const tracked = this._canvasTouch;
    const suppressed = this._scorePan?.end(this.localGestureEvent(event));
    if (event?.touches?.length) return;
    this._canvasTouch = false;
    // The native tap follows touchend. Handle the arbitrated tap once here.
    const result = tracked && !suppressed && event?.changedTouches?.length ? this.handleCanvasTap(event) : undefined;
    if (tracked || suppressed) this._suppressScoreTapUntil = this._suppressMixedTapUntil = Date.now() + 350;
    return result;
  },

  handleScoreTouchCancel() {
    this._canvasTouch = false;
    this._scorePan?.cancel();
    this._suppressScoreTapUntil = this._suppressMixedTapUntil = Date.now() + 350;
    this.commitGestureView();
  },

  handleCanvasTap(event) {
    if (this._canvasTouch) return;
    return this.data.mode === 'practice' ? this.handleMixedScoreTap(event) : this.handleScoreTap(event);
  },

  handleScoreSliderChanging(event) {
    this._scorePan.cancel();
    this.pauseScoreFollow();
    this.scrollTop = clampScrollTop(event.detail.value, this.data.maxScrollTop);
    this.draw(false);
    this.syncScoreBrowse(false, true);
  },

  handleScoreSliderChange(event) {
    this.handleScoreSliderChanging(event);
    this.syncScoreBrowse(true);
  },

  handleJumpToPlaying() {
    this._scorePan.cancel();
    this.setData({ autoFollow: true });
    this.followScoreMeasure(this.data.playingMeasureIndex ?? this.selectedPrintedIndex(), true);
  },

  handleViewChange(event) {
    const requested = event?.currentTarget?.dataset?.view;
    if (this.data.mode === 'practice') return this.handleScoreViewMode({ currentTarget: { dataset: { mode: requested } } });
    const next = ['staff', 'jianpu'].includes(requested) ? requested : 'mixed';
    if (next === this.data.view) return;
    if (next === 'jianpu') this.releaseCanvas();
    this.setData({ view: next, pageIndex: 0 }, () => {
      this.relayout();
      this.initCanvas();
    });
  },

  handlePageModeToggle() {
    const next = this.data.pageMode === 'paged' ? 'scroll' : 'paged';
    this.scrollTop = this.mixedScrollTop = 0;
    this.setData({ pageMode: next, pageIndex: 0, autoFollow: next === 'paged' || this.data.autoFollow });
    if (this.data.mode === 'practice') return this.relayoutMixedScore();
    this.relayout();
  },

  handlePageStep(event) {
    const delta = Number((event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.delta) || 0);
    const maxIdx = Math.max(0, (this.data.pageCount || 1) - 1);
    const next = Math.max(0, Math.min(maxIdx, (this.data.pageIndex || 0) + delta));
    if (next === this.data.pageIndex) return;
    this._bookmarkPrintedIndex = null;
    this.clearSelectedNote();
    this._scorePan.cancel();
    this.setScorePage(next);
    if (this.data.mode === 'practice') this.drawMixedScore();
    else this.draw();
  },

  handlePartScopeToggle() {
    if (this.data.settingsLocked || !this.fullSource?.choirReady) return;
    const next = this.data.partScope === 'source' ? 'choir' : 'source';
    try {
      this.fullSource = buildFullScoreSource(this.data.songId, {
        partScope: next, allowDraft: this.data.isDraft, solfegeMode: this.data.solfegeMode,
      });
      this.setData({ partScope: next, displayScope: 'all', pageIndex: 0 });
      this.relayoutWorkbench();
    } catch (err) { /* ignore */ }
  },

  handleSolfegeChange(event) {
    const mode = event?.currentTarget?.dataset?.mode;
    if (this.data.settingsLocked || (!this.scoreData && this.data.mode !== 'practice') || (mode !== 'movable' && mode !== 'fixed') || mode === this.data.solfegeMode) return;
    if (this.scoreData || this.data.mode !== 'practice') {
      this.scoreData = buildScoreData(this.data.songId, {
        allowDraft: this.data.isDraft, allowUnmappedDraft: true, solfegeMode: mode,
        subVoices: this.activeSubVoices(),
      }, this.model || this._loadedModel);
    }
    if (this.fullSource) this.fullSource = { ...this.fullSource, solfegeMode: mode };
    if (this.data.mode === 'practice') return this.handleMixedSolfege(event);
    this.setData({ solfegeMode: mode });
    this.relayout();
  },

  handleDisplayScopeToggle() {
    if (this.data.settingsLocked || !this.data.choirReady) return;
    const displayScope = this.data.displayScope === 'single' ? 'all' : 'single';
    if (this.data.partScope === 'source') {
      this.fullSource = buildFullScoreSource(this.data.songId, {
        partScope: 'choir', allowDraft: this.data.isDraft, solfegeMode: this.data.solfegeMode,
      });
    }
    this.setData({ displayScope, partScope: 'choir', pageIndex: 0 });
    this.relayoutWorkbench();
  },

  handlePianoToggle() {
    if (this.data.mode === 'practice') return this.handleMixedPiano();
    if (!this.data.hasPiano) return;
    this.setData({ showPiano: !this.data.showPiano, pageIndex: 0 });
    this.relayout();
  },

  handleFontStep(event) {
    if (this.data.settingsLocked) return;
    const delta = Number((event.currentTarget.dataset || {}).delta) || 0;
    const next = Math.min(FONT_MAX, Math.max(FONT_MIN, this.data.fontSize + delta));
    if (next === this.data.fontSize) return;
    this.setData({ fontSize: next });
    this.relayoutWorkbench();
  },

  relayoutWorkbench() {
    if (this.data.mode === 'practice') this.relayoutMixedScore();
    else this.relayout();
  },

  handleSubVoiceChange(event) {
    const voice = Number(event?.currentTarget?.dataset?.voice) === 2 ? 2 : 1;
    if (this.data.settingsLocked || voice === this.subVoice) return;
    const role = this.data.mode === 'practice' ? this.role : this.highlightRole;
    const idx = (this.data.practiceParts || []).findIndex((p) => p.role === role && (p.subVoice || 1) === voice);
    if (idx >= 0) return this.handleRoleChange({ detail: { value: idx } });
  },

  handleRoleChange(event) {
    const index = Number(event.detail.value);
    if (this.data.settingsLocked) return;
    const part = this.data.practiceParts[index];
    if (!part || index === this.data.practicePartIndex) return;
    const prevSubVoice = this.subVoice || 1;
    const prevRole = this.highlightRole;
    const nextSubVoice = part.subVoice === 2 ? 2 : 1;
    const divisiRoles = this.data.divisiRoles || this.fullSource?.divisiRoles || {};
    const subVoiceChanged = prevSubVoice !== nextSubVoice || Boolean(divisiRoles[prevRole]) || Boolean(divisiRoles[part.role]);
    this.highlightRole = part.role;
    this.subVoice = nextSubVoice;
    this.setData({
      practicePartIndex: index,
      subVoice: nextSubVoice,
      currentRoleHasDivisi: Boolean(divisiRoles[part.role]),
    });
    if (!this.data.customMixActive) this.setData({ mixChannels: this.presetMixChannels() });
    if (this.data.mode === 'practice' && this.plan) {
      this.stopPreview();
      this.role = part.role;
      this.plan = null;
      this.setData({ roleName: formatSubVoiceRoleName(this.data.branding, part.role, nextSubVoice, Boolean(divisiRoles[part.role])) });
      this.rebuildPlan();
      if (!subVoiceChanged && this.data.displayScope === 'all' && this.fullLayout && this.data.scoreViewMode !== 'jianpu' && !this.data.mixedFallback) {
        this._lastCanvasKey = '';
        return this.drawMixedScore();
      }
      return this.relayoutMixedScore();
    }
    if (subVoiceChanged && this.scoreData) {
      try {
        this.scoreData = buildScoreData(this.data.songId, {
          allowDraft: this.data.isDraft,
          allowUnmappedDraft: true,
          solfegeMode: this.data.solfegeMode,
          subVoices: this.activeSubVoices(part.role, nextSubVoice),
        }, this.model || this._loadedModel);
      } catch (_) { /* keep existing scoreData */ }
    }
    if (this.data.displayScope === 'single' || subVoiceChanged) this.relayout();
    else this.draw();
    if (this.data.previewing) return this.startReference();
  },

  async handleScoreTap(event) {
    if (Date.now() < (this._suppressScoreTapUntil || 0)) return;
    const layout = this.fullLayout;
    if (!layout || this.pageHidden) return;
    const tapToken = (this.scoreTapToken || 0) + 1;
    this.scoreTapToken = tapToken;
    const { viewportWidth, viewportHeight } = this.data;
    const view = this.canvasTransform(this.scrollTop);
    const detail = event?.detail || event || {};
    let point = detail;
    if (!Number.isFinite(point.xPx) || !Number.isFinite(point.yPx)) {
      try {
        const [rect, scrollOffset] = await queryCanvasTapRect(this, '#score-canvas', event);
        point = resolveCanvasTapPoint(event, rect, viewportWidth, viewportHeight, scrollOffset);
      } catch (_) { return; }
    }
    if (!point) return;
    const { xPx, yPx } = point;
    if (tapToken !== this.scoreTapToken || layout !== this.fullLayout || xPx < 0 || xPx > viewportWidth || yPx < 0 || yPx > viewportHeight) return;
    const measure = findHitMeasureTarget(layout, point, view);
    if (this.openUncertainMeasure(measure)) return;
    const target = findHitNoteTarget(layout, point, { ...view, exactOnly: !!measure });
    const popupTop = yPx > viewportHeight / 2;
    if (!target) {
      this.clearSelectedNote();
      if (measure) this.setData({ selectedMeasure: { ...measure, popupTop, occurrenceIndex: this.selectionOccurrence(measure) } });
      this.draw();
      return;
    }
    const part = this.fullSource.doc.songs[0].parts[target.partIndex];
    this.selectedNote = target;
    this.setData({ selectedMeasure: null, selectedNote: {
      ...target,
      occurrenceIndex: this.selectionOccurrence(target),
      partLabel: target.isPiano ? this.data.ui.pianoName : part?.abbrev || part?.name || target.partId,
      popupTop,
    } });
    this.draw();
    return this.handleReplayNote();
  },

  async handleReplayNote() {
    const target = this.selectedNote;
    if (!target || this.pageHidden) return;
    if (this.data.previewing) this.stopReference();
    const token = (this.noteAudioToken || 0) + 1;
    this.noteAudioToken = token;
    const pitch = target.midi + this.data.semitoneTranspose;
    try {
      let audio = getModule('audio');
      let pianoModule = getModule('piano');
      if (!audio || !pianoModule) [audio, pianoModule] = await Promise.all([loadModule('audio'), loadModule('piano')]);
      if (token !== this.noteAudioToken || this.pageHidden) return;
      this.ensureAudioPlayer(audio, pianoModule);
      const engine = this.referenceEngine;
      const piano = this.referencePiano;
      const ready = engine.ensureReady();
      engine.stopTones?.();
      if (this.data.audioNotice) this.setData({ audioNotice: '' });
      if (await ready === false || token !== this.noteAudioToken) return;
      this.setData({ audioSessionNotice: '' });
      try {
        await piano.prepare([{ pitch }]);
        if (token !== this.noteAudioToken) return;
        if (piano.playSingleNote(pitch)) return;
      } catch (_) {
        if (token !== this.noteAudioToken) return;
      }
      if (!engine.available || !engine.playTone(pitch, 0.45)) {
        this.setData({ audioNotice: this.data.ui.noteAudioUnavailable });
      }
    } catch (_) {
      if (token === this.noteAudioToken) this.setData({ audioNotice: this.data.ui.noteAudioUnavailable });
    }
  },

  clearSelectedNote() {
    this.scoreTapToken = (this.scoreTapToken || 0) + 1;
    this.noteAudioToken = (this.noteAudioToken || 0) + 1;
    this.referencePiano?.stopSingleNote?.();
    if (!this.data.previewing) this.referenceEngine?.stopTones?.();
    this.selectedNote = null;
    if (this.data.selectedNote || this.data.selectedMeasure) this.setData({ selectedNote: null, selectedMeasure: null });
  },

  handleNotePopupTap() {},

  handleCloseNote() {
    this.clearSelectedNote();
    this.draw();
  },

  handleReviewDraft() {
    this.handleCloseMicroEdit();
    const id = this.data.songId;
    if (id && id.startsWith('imp-')) wx.navigateTo({ url: '/subpackages/omr/mapping/mapping?id=' + encodeURIComponent(id) });
  },

  updateMicroReview(model) {
    const stored = getOmr(model.id, model.revision);
    const sidecar = stored.data;
    this.microSidecar = sidecar;
    this.microRevision = model.revision;
    this.microItems = unresolvedItemsOf(model, sidecar);
    this.microSourceDoc = this.data.isDraft ? sourceDocOf(model) : null;
    const uncertainMeasures = this.microEdit.uncertainMeasureIndicesOf(this.microItems, this.microSourceDoc);
    this.setData({
      draftCount: Math.max(this.microItems.length, model.meta?.lowConfidenceCount || 0),
      uncertainMeasures,
      uncertainMeasureCount: uncertainMeasures.length,
      canQuickConfirm: this.data.isDraft && !stored.stale && !this.microItems.length && this.microEdit.canQuickConfirmMapping(model, sidecar),
    });
  },

  handleOpenNextMicroEdit() {
    this.openMicroEdit(0);
  },

  openMicroEdit(index) {
    const item = this.microItems?.[index];
    if (!item || !this.data.isDraft) return;
    this.clearSelectedNote();
    cleanupPageTempImages(this.cropSession);
    const measureIndex = this.microEdit.uncertainMeasureIndicesOf([item], this.microSourceDoc)[0];
    const part = this.microSourceDoc.songs[0].parts.find((value) => value.id === item.partId) ||
      this.microSourceDoc.songs[0].parts[0];
    const described = this.microEdit.describeMicroEditItem({ ...item, measureIndex,
      measureNumber: part?.measures[measureIndex]?.number ?? item.measureNumber }, this.isEn);
    const crop = this.microEdit.computeCropRegion(item, this.microSidecar);
    crop.badge = this.data.ui.microPage + ' ' + (crop.pageIndex + 1) +
      (described.measureNumber ? ' · ' + described.measureNumber : '');
    const token = this.microCropToken = {};
    this.microEditGen = (this.microEditGen || 0) + 1;
    this.microIndex = index;
    this.setData({ activeMicroEdit: { ...described, counter: (index + 1) + ' / ' + this.microItems.length, badge: crop.badge },
      microNotice: '', microEditGen: this.microEditGen }, () => this.drawMicroCrop(crop, token));
  },

  drawMicroCrop(crop, token) {
    if (typeof wx.createSelectorQuery !== 'function') return;
    const current = () => this.microCropToken === token && !this.pageHidden;
    wx.createSelectorQuery().in(this).select('#omr-crop-canvas').fields({ node: true, size: true }).exec((result) => {
      const { node, width, height } = result?.[0] || {};
      if (!current() || typeof node?.getContext !== 'function' || !width || !height) return;
      const ratio = this.pixelRatio;
      node.width = Math.round(width * ratio);
      node.height = Math.round(height * ratio);
      const ctx = node.getContext('2d');
      if (!ctx) return;
      ctx.scale(ratio, ratio);
      this.microEdit.renderCropSnippet(ctx, width, height, crop);
      const path = this.microSidecar?.sourcePdfPath;
      if (!path || !crop.hasCrop || !node.createImage || /^(staffomr|outlineomr)$/.test(this.microSidecar.engine)) return;
      const loadImage = (bytes, { extractVerifiedCropPage }) => {
        if (!current()) return;
        try {
          const page = extractVerifiedCropPage(bytes, crop.pageNumber, crop.pixelWidth, crop.pixelHeight);
          if (!page || page.bytes.length > 15 * 1024 * 1024) return;
          const image = node.createImage();
          image.onload = () => {
            if (current() && Math.abs(image.width / crop.pixelWidth - 1) <= 0.02 &&
                Math.abs(image.height / crop.pixelHeight - 1) <= 0.02) this.microEdit.renderCropSnippet(ctx, width, height, crop, image);
          };
          image.onerror = () => {};
          image.src = savePageTempImage(this.cropSession, crop.pageNumber, page.kind === 'jpeg' ? 'jpg' : 'png', page.bytes);
        } catch (_) { /* 已绘出谱表上下文 */ }
      };
      const readSource = (pdfimage) => {
        if (!current()) return;
        try {
          const fs = wx.getFileSystemManager();
          if (fs.readFile) fs.readFile({ filePath: path, success: ({ data }) => loadImage(data, pdfimage) });
          else loadImage(fs.readFileSync(path), pdfimage);
        } catch (_) { /* 已绘出谱表上下文 */ }
      };
      const pdfimage = getModule('pdfimage');
      if (pdfimage) readSource(pdfimage);
      else loadModule('pdfimage').then(readSource).catch(() => { /* 已绘出谱表上下文 */ });
    });
  },

  handleCloseMicroEdit() {
    this.microCropToken = null;
    if (this.cropSession) cleanupPageTempImages(this.cropSession);
    if (this.data.activeMicroEdit) this.setData({ activeMicroEdit: null });
  },

  handleNextMicroEdit() {
    if (this.data.activeMicroEdit && this.microItems.length) {
      this.openMicroEdit((this.microIndex + 1) % this.microItems.length);
    }
  },

  handleMicroEditAction(event) {
    const id = this.data.activeMicroEdit?.id;
    const { itemId, gen, type, delta, choice, bpm } = event.currentTarget.dataset;
    if (!id || !this.data.isDraft || itemId !== id || Number(gen) !== this.microEditGen || this._applyingMicroEdit) return;
    this._applyingMicroEdit = true;
    try {
      const model = loadScoreRecord(this.data.songId);
      if (model.revision !== this.microRevision) throw new Error('Stale review view');
      const result = this.microEdit.applyMicroEdit(model, this.microSidecar, id, { type, delta: Number(delta), choice, bpm: Number(bpm) });
      const index = this.microIndex;
      this.commitMicroEdit(result);
      if (result.remainingCount) this.openMicroEdit(index % result.remainingCount);
    } catch (error) {
      this.handleMicroEditFailure(error);
    } finally {
      this._applyingMicroEdit = false;
    }
  },

  handleQuickConfirmDraft() {
    if (!this.data.isDraft || !this.microEdit || this._applyingMicroEdit) return;
    this._applyingMicroEdit = true;
    try {
      const model = loadScoreRecord(this.data.songId);
      const sidecar = getOmr(model.id, model.revision);
      const result = sidecar.stale ? null : this.microEdit.applyQuickConfirmMapping(model, sidecar.data);
      if (result?.ok) this.commitMicroEdit(result);
      else this.handleReviewDraft();
    } catch (error) {
      this.handleMicroEditFailure(error);
    } finally {
      this._applyingMicroEdit = false;
    }
  },

  prepareMicroEditView(model, isDraft) {
    const { songId, partScope, solfegeMode } = this.data;
    const options = { partScope, allowDraft: isDraft, allowUnmappedDraft: true, solfegeMode, subVoices: this.activeSubVoices() };
    const scoreData = buildScoreData(songId, options, model);
    const fullSource = buildFullScoreSource(songId, options, model);
    const divisiRoles = fullSource?.divisiRoles || scoreData?.divisiRoles || {};
    const availRoles = scoreData.roles.filter((part) => part.notes.length).map(({ role }) => role);
    const practiceParts = buildPracticePartsList(availRoles, divisiRoles, this.data.branding);
    let practicePartIndex = practiceParts.findIndex((part) => part.role === this.highlightRole && (part.subVoice || 1) === (this.subVoice || 1));
    if (practicePartIndex < 0) practicePartIndex = Math.max(0, practiceParts.findIndex((part) => part.role === this.highlightRole));
    const highlightRole = practiceParts[practicePartIndex]?.role || '';
    const legacy = this.layoutLegacyView(scoreData, highlightRole);
    const full = this.layoutFullView(fullSource, highlightRole);
    return { scoreData, fullSource, practiceParts, practicePartIndex, highlightRole, legacy, full };
  },

  commitMicroEdit(result) {
    const prepared = this.prepareMicroEditView(result.model, !result.unlockedExport);
    putSong(result.model, result.sidecar);
    this.refreshAfterMicroEdit(result, prepared);
  },

  handleMicroEditFailure(error) {
    if (error.code === 'SONG_ROLLBACK_FAILED') {
      this.handleCloseMicroEdit();
      this.clearSelectedNote();
      this.stopReference();
      try {
        const model = loadScoreRecord(this.data.songId);
        const unlockedExport = model.meta?.reviewStatus === 'confirmed' && !isUnconfirmedUnisonDraft(model);
        const remainingCount = unresolvedItemsOf(model, getOmr(model.id, model.revision).data).length;
        this.refreshAfterMicroEdit({ model, unlockedExport, remainingCount }, this.prepareMicroEditView(model, !unlockedExport));
      } catch (_) {
        this.pdfViewVersion++;
        this.scoreData = this.fullSource = this.fullLayout = this.legacyLayout = null;
        this.setData({ isDraft: true, fallback: true, fallbackSystems: [], choirReady: false,
          canQuickConfirm: false, exportedPdfPath: '', layoutNotice: this.data.ui.scoreUnavailable });
        this.refreshNotice();
      }
    }
    this.setData({ microNotice: this.data.ui.microFailed });
  },

  refreshAfterMicroEdit(result, prepared) {
    this.handleCloseMicroEdit();
    this.clearSelectedNote();
    if (this.data.mode === 'practice') this.stopPreview();
    else this.stopReference();
    this.unisonDraft = isUnconfirmedUnisonDraft(result.model);
    const isDraft = !result.unlockedExport;
    const { ui } = this.data;
    this.setData({ isDraft, exportedPdfPath: '', exportNotice: '' });
    this.lastExportedPdfPath = '';
    this.refreshRightsState(result.model, isDraft);
    this.updateMicroReview(result.model);
    this.setData({ microNotice: result.unlockedExport ? ui.microUnlocked
      : result.remainingCount ? '' : this.data.canQuickConfirm ? ui.microDone : ui.microNeedsMapping });
    try {
      this.scoreData = prepared.scoreData;
      this.fullSource = prepared.fullSource;
      const { practiceParts, practicePartIndex } = prepared;
      this.highlightRole = prepared.highlightRole;
      this.setData({ practiceParts, practicePartIndex, choirReady: this.scoreData.choirReady,
        partScope: this.fullSource.partScope, hasExtraParts: this.fullSource.hasExtraParts, hasPiano: this.fullSource.hasPiano });
      if (!this.data.customMixActive) this.setData({ mixChannels: this.presetMixChannels() });
      this.refreshBookmarks();
      this._planCache = null;
      this._loadedModel = result.model;
      if (this.data.mode === 'practice') {
        this.model = result.model;
        this.planOptions = { allowDraft: isDraft, semitoneTranspose: this.data.semitoneTranspose };
        this.plan = null;
        this.rebuildPlan();
        this.relayoutMixedScore();
      } else this.relayout(prepared);
    } catch (_) {
      this.pdfViewVersion++;
      this.scoreData = this.fullSource = this.fullLayout = this.legacyLayout = null;
      this.setData({ fallback: true, fallbackSystems: [], choirReady: false, layoutNotice: ui.scoreUnavailable });
      this.refreshNotice();
    }
  },

  syncCalibrationFromStorage(audioSession = getModule('audio-session') || this.practiceAudio?.audioSession) {
    if (this._unloaded) return;
    const stored = readStoredCalibration();
    const interrupted = Boolean(audioSession?.getState?.().interrupted);
    const calibrated = Boolean(!interrupted && stored && stored.calibrated);
    if (calibrated) audioSession?.setCalibrated?.(true);
    else audioSession?.setCalibrated?.(false);
    const calibrationInvalidated = Boolean(!calibrated && stored && stored.invalidatedReason);
    this.setData({
      calibrated,
      calibrationMs: stored ? stored.ms : 0,
      calibrationLatencySeconds: calibrated && stored ? stored.seconds : 0,
      calibrationInvalidated,
      ...(calibrated && !calibrationInvalidated ? { audioSessionNotice: '' } : {}),
    });
  },

  createSessionEngine(audio, mode) {
    const engine = audio.createAudioEngine();
    const syncCalibration = ({ reason, calibrated }) => {
      if (this._unloaded) return;
      const nextCalibrated = Boolean(calibrated);
      if (!nextCalibrated) {
        invalidateStoredCalibration(reason || 'session_invalidated');
        const wbText = this.data.workbench || {};
        this.setData({
          calibrated: false,
          calibrationLatencySeconds: 0,
          calibrationInvalidated: true,
          audioSessionNotice: this.data.audioSessionNotice || wbText.calibrationInvalidated || '',
        });
      } else {
        this.setData({ calibrated: true, calibrationInvalidated: false });
      }
    };
    engine.onSessionEvent({
      stopRecording: () => { if (this.data.mode === 'practice') this.stopSessionRecording(); },
      onPause: () => this.pauseSession(this.data.mode),
      onInvalidate: syncCalibration,
      onInterruptionEnd: syncCalibration,
    });
    return engine;
  },

  clearRouteTimer() {
    if (this._routeTimer != null) clearTimeout(this._routeTimer);
    this._routeTimer = null;
  },

  stopSessionRecording() {
    this.clearRouteTimer();
    try { this.recorder?.stop(); } catch (_) { /* 系统可能已结束录音。 */ }
  },

  pauseSession(mode) {
    if (this._unloaded || this.data.mode !== mode) return;
    if (mode === 'practice') {
      this._sessionGen = (this._sessionGen || 0) + 1;
      this._startToken = 0;
      this._starting = false;
      this.clearTimers();
      this.clearTappedNoteHint();
      this.comparison = this.loopPasses = null;
      this.demo = false;
      if (this.plan) this.setData({ phase: 'ready', phaseText: '', statusText: '', statusKind: 'neutral',
        currentNoteKey: '', activeRestKey: '', leadinBeat: 0 });
    } else {
      this.stopReference();
      this.clearSelectedNote();
    }
    this.showAudioInterruption();
  },

  showAudioInterruption() {
    if (!this._unloaded) this.setData({
      calibrated: false,
      calibrationLatencySeconds: 0,
      calibrationInvalidated: true,
      settingsLocked: false,
      audioSessionNotice: this.data.workbench.audioInterrupted,
    });
  },

  handleOpenCalibration() {
    if (this.data.settingsLocked) return;
    wx.navigateTo({ url: '/subpackages/practice/calibration/calibration' });
  },

  async handleFollowWithoutMic() {
    if (this._pageHidden || this._unloaded || this._starting || this.data.settingsLocked) return;
    const text = (this.data.branding && this.data.branding.practice) || {};
    this.setData({ demoMode: true, phase: 'ready', phaseText: '', notice: text.demoRunning || '' });
    await this.handleStart();
  },

  async handleAudioRouteChange(event) {
    const route = event?.currentTarget?.dataset?.route;
    if (this.data.settingsLocked || !['speaker', 'headphone'].includes(route)) return;
    const token = (this._routeChangeToken || 0) + 1;
    this._routeChangeToken = token;
    try {
      const audioSession = getModule('audio-session') || await loadModule('audio-session');
      if (this._unloaded || this._pageHidden || token !== this._routeChangeToken || this.data.settingsLocked) return;
      const { speakerOn } = audioSession.reapplyRouteOption(route);
      audioSession.invalidateCalibration('route_change');
      invalidateStoredCalibration('route_change');
      const text = this.data.workbench;
      this.setData({
        audioRoute: route,
        calibrated: false,
        calibrationLatencySeconds: 0,
        calibrationInvalidated: true,
        audioSessionNotice: (speakerOn ? text.speakerReapplied : text.headphoneReapplied) + ' · ' + text.calibrationCleared,
      });
    } catch (_) {
      if (token === this._routeChangeToken && !this._unloaded) this.setData({ audioNotice: this.data.ui.referenceUnavailable });
    }
  },

  ensureAudioPlayer(audio = getModule('audio'), piano = getModule('piano')) {
    if (!this.referenceEngine?.available) {
      this.referenceEngine?.close?.();
      this.referenceEngine = this.createSessionEngine(audio, 'view');
      this.referencePiano = piano.createPianoPlayer(this.referenceEngine);
    }
  },

  handleReference() {
    return this.handlePreviewToggle();
  },

  handleMixChange(event) {
    const mode = event?.currentTarget?.dataset?.mode;
    if (this.data.settingsLocked || !MIX_MODES.includes(mode)) return;
    if (mode === 'piano' && !this.data.hasPiano) {
      this.setData({ audioNotice: this.data.ui.pianoUnavailable });
      return;
    }
    this.mixModeSelected = true;
    if (mode === this.data.mixMode && !this.data.customMixActive) return;
    this.setData({ mixMode: mode, customMixActive: false, mixChannels: this.presetMixChannels(mode), audioNotice: '' });
    return this.applyMixChange();
  },

  presetMixChannels(mixMode = this.data.mixMode, activeRole = this.highlightRole, hasPiano = this.data.hasPiano) {
    return createChannelMixState({ mixMode, activeRole, hasPiano,
      soloAccompaniment: this.data.mode === 'practice' && this.data.pianoOn });
  },

  applyMixChange() {
    if (!this.data.previewing) return;
    if (this.data.mode === 'view') return this.startReference();
    this.stopPreview();
  },

  updateMixChannel(event, changes) {
    const channel = event?.currentTarget?.dataset?.channel;
    if (this.data.settingsLocked || !MIX_CHANNELS.includes(channel) || (channel === 'piano' && !this.data.hasPiano)) return false;
    const settings = this.data.mixChannels[channel];
    this.setData({ customMixActive: true, mixChannels: { ...this.data.mixChannels, [channel]: { ...settings, ...changes(settings) } } });
    return true;
  },

  handleChannelGainChanging(event) {
    const value = Number(event?.detail?.value);
    if (!Number.isFinite(value)) return false;
    const gain = Math.max(0, Math.min(MAX_CHANNEL_GAIN, value / 100));
    return this.updateMixChannel(event, () => ({ gain }));
  },

  handleChannelGainChange(event) {
    if (this.handleChannelGainChanging(event)) return this.applyMixChange();
  },

  handleChannelMuteToggle(event) {
    if (this.updateMixChannel(event, ({ mute }) => ({ mute: !mute }))) return this.applyMixChange();
  },

  handleChannelSoloToggle(event) {
    if (this.updateMixChannel(event, ({ solo }) => ({ solo: !solo }))) return this.applyMixChange();
  },

  handleResetMixChannels() {
    if (this.data.settingsLocked) return;
    this.setData({ customMixActive: false, mixChannels: this.presetMixChannels() });
    return this.applyMixChange();
  },

  handleTransposeStep(event) {
    const delta = Math.sign(Number(event?.currentTarget?.dataset?.delta));
    if (delta) return this.setTranspose(this.data.semitoneTranspose + delta);
  },

  handleResetTranspose() {
    return this.setTranspose(0);
  },

  setTranspose(value) {
    const semitoneTranspose = Math.max(-12, Math.min(12, value));
    if (this.data.settingsLocked || semitoneTranspose === this.data.semitoneTranspose) return;
    this.setData({ semitoneTranspose });
    if (this.data.mode === 'practice') {
      this.clearTappedNoteHint();
      this.engine?.stopTones();
      this.piano?.stopSingleNote();
      return this.rebuildPlan();
    }
    this.noteAudioToken = (this.noteAudioToken || 0) + 1;
    this.referenceEngine?.stopTones();
    this.referencePiano?.stopSingleNote();
    if (this.data.previewing) return this.startReference();
  },

  handlePlayFromSelectedMeasure() {
    const selection = this.data.selectedNote || this.data.selectedMeasure;
    if (!selection) return;
    const startMeasureIndex = selection.occurrenceIndex ?? selection.measureIndex;
    this.startMeasureChosen = true;
    this.startIsOccurrence = selection.occurrenceIndex != null;
    const { loop } = this.referenceRange(this.bookmarkMeasures());
    const inside = this.data.loopEnabled && (this.startIsOccurrence
      ? startMeasureIndex >= loop.startIndex && startMeasureIndex <= loop.endIndex
      : this.loopMeasureIndices?.has(selection.measureIndex));
    this._scorePan.cancel();
    this.setData({ startMeasureIndex, startMeasureNumber: selection.measureNumber, loopEnabled: inside, autoFollow: true });
    return this.startReference(true);
  },

  handleResetStartMeasure() {
    if (this.data.mode === 'practice') return this.resetPracticeStartMeasure();
    this.startMeasureChosen = this.startIsOccurrence = false;
    this._scorePan.cancel();
    this.setData({ startMeasureIndex: 0, startMeasureNumber: this.scoreData.measureNumbers[0] || '1',
      loopEnabled: false, autoFollow: true });
    if (this.data.previewing) return this.startReference();
    this.draw();
  },

  loopEndpoints(measures, startIndex, endIndex, startNumber, endNumber) {
    const start = loopEndpoint(measures, startIndex);
    const end = loopEndpoint(measures, endIndex);
    return { loopStartIndex: startIndex, loopEndIndex: endIndex,
      loopStartMeasure: startNumber ?? measures[startIndex]?.measureNumber ?? measures[startIndex]?.measure ?? null,
      loopEndMeasure: endNumber ?? measures[endIndex]?.measureNumber ?? measures[endIndex]?.measure ?? null,
      loopStartOccurrence: start.occurrence, loopEndOccurrence: end.occurrence,
      loopStartPass: start.pass, loopEndPass: end.pass };
  },

  updateLoop(startIndex, endIndex, enabled, byOccurrence = false) {
    if (this.data.mode === 'practice') return this.updatePracticeLoop(startIndex, endIndex, enabled);
    if (this.data.settingsLocked) return;
    this.loopIsOccurrence = byOccurrence;
    const measures = this.bookmarkMeasures();
    const range = normalizeLoopRange(byOccurrence ? measures.length : this.data.measureCount, startIndex, endIndex, enabled && endIndex != null);
    const numbers = byOccurrence ? measures.map((measure) => this.scoreData.measureNumbers[measure.measure - 1] || measure.measure) : this.scoreData.measureNumbers;
    const a = startIndex == null ? null : range.startIndex;
    const b = endIndex == null ? null : range.endIndex;
    const playback = this.referenceRange(measures, { startIndex: a, endIndex: b });
    this.setData({ ...this.loopEndpoints(measures, playback.loop.startIndex, playback.loop.endIndex, numbers[a], numbers[b]),
      loopEnabled: range.enabled, loopStartIndex: a, loopEndIndex: b });
    this.loopMeasureIndices = range.enabled ? playback.measureIndices : new Set();
    if (this.data.previewing) return this.startReference();
    this.draw();
  },

  handleSetLoopA() {
    if (this.data.mode === 'practice') return this.setPracticeLoopA();
    const selection = this.data.selectedNote || this.data.selectedMeasure;
    if (!selection) return;
    const byOccurrence = this.loopIsOccurrence || selection.occurrenceIndex != null;
    const measures = this.bookmarkMeasures();
    const start = byOccurrence ? selection.occurrenceIndex ?? this.occurrenceForPrintedIndex(measures,
      selection.measureIndex, this.data.loopStartIndex) : selection.measureIndex;
    if (start < 0) return;
    const end = byOccurrence && !this.loopIsOccurrence ? this.referenceRange(measures).loop.endIndex : this.data.loopEndIndex;
    return this.updateLoop(start, end == null || end < 0 ? null : Math.max(start, end), this.data.loopEnabled, byOccurrence);
  },

  handleSetLoopB() {
    if (this.data.mode === 'practice') return this.setPracticeLoopB();
    const selection = this.data.selectedNote || this.data.selectedMeasure;
    if (!selection) return;
    const byOccurrence = this.loopIsOccurrence || selection.occurrenceIndex != null;
    const measures = this.bookmarkMeasures();
    const start = byOccurrence && !this.loopIsOccurrence ? this.referenceRange(measures).loop.startIndex : this.data.loopStartIndex;
    const reachable = byOccurrence ? measures.findIndex((measure, index) =>
      index >= (start ?? 0) && measure.measure === selection.measureIndex + 1) : -1;
    const end = byOccurrence ? selection.occurrenceIndex ?? this.occurrenceForPrintedIndex(measures,
      selection.measureIndex, reachable) : selection.measureIndex;
    if (end < 0) return;
    return this.updateLoop(Math.max(0, start ?? 0), end, true, byOccurrence);
  },

  handleToggleLoop() {
    if (this.data.mode === 'practice') return this.togglePracticeLoop();
    const { loopStartIndex, loopEndIndex, loopEnabled } = this.data;
    if (loopStartIndex == null || loopEndIndex == null) return;
    return this.updateLoop(loopStartIndex, loopEndIndex, !loopEnabled, this.loopIsOccurrence);
  },

  handleClearLoop() {
    if (this.data.mode === 'practice') return this.clearPracticeLoop();
    return this.updateLoop(null, null, false);
  },

  handlePreviewToggle() {
    if (this.data.previewing) return this.stopReference();
    return this.startReference();
  },

  referenceRange(measures, loopIndices) {
    // A printed bar may occur several times. Use the first A and first reachable B.
    const occurrenceOf = (sourceIndex, from = 0) => sourceIndex == null ? -1 : measures.findIndex(
      (measure, index) => index >= from && measure.measure === sourceIndex + 1);
    const startMeasureIndex = this.startIsOccurrence ? this.data.startMeasureIndex
      : this.startMeasureChosen || this.data.startMeasureIndex > 0 ? occurrenceOf(this.data.startMeasureIndex) : 0;
    const a = loopIndices ? loopIndices.startIndex : this.data.loopStartIndex;
    const b = loopIndices ? loopIndices.endIndex : this.data.loopEndIndex;
    const startIndex = this.loopIsOccurrence
      ? a ?? -1 : occurrenceOf(a);
    const endIndex = this.loopIsOccurrence
      ? b ?? -1 : occurrenceOf(b, startIndex);
    const measureIndices = new Set(startIndex >= 0 && endIndex >= 0
      ? measures.slice(startIndex, endIndex + 1).map((measure) => measure.measure - 1) : []);
    return {
      startMeasureIndex, measureIndices,
      loop: { enabled: this.data.loopEnabled, startIndex, endIndex,
        fromOccurrence: measures[startIndex] ? measures[startIndex].occurrenceIndex ?? startIndex : null,
        toOccurrence: measures[endIndex] ? measures[endIndex].occurrenceIndex ?? endIndex : null },
      available: this.data.loopEnabled ? startIndex >= 0 && endIndex >= 0 : !!measures[startMeasureIndex],
    };
  },

  async startReference(fromSelection = false) {
    if (this.pageHidden || this._unloaded || this.data.mode !== 'view' || !this.scoreData) return;
    this.stopReference();
    this.clearSelectedNote();
    const token = this.referenceToken;
    const current = () => token === this.referenceToken && !this.pageHidden;
    this.setData({ previewing: true, audioNotice: '' });
    try {
      let audio = getModule('audio');
      let pianoModule = getModule('piano');
      let metronome = getModule('metronome');
      if (!audio || !pianoModule || !metronome) {
        [audio, pianoModule, metronome] = await Promise.all([loadModule('audio'), loadModule('piano'), loadModule('metronome')]);
      }
      if (!current()) return;
      this.ensureAudioPlayer(audio, pianoModule);
      const engine = this.referenceEngine;
      const piano = this.referencePiano;
      const { speedForBpm, clampPracticeBpm } = metronome;
      const ready = engine.ensureReady();
      const readyResult = await ready;
      if (!current()) return;
      if (readyResult === false) {
        this.stopReference();
        return;
      }
      if (!engine.available) throw new Error('WebAudio unavailable');
      this.setData({ audioSessionNotice: '' });
      const model = loadScoreRecord(this.scoreData.songId);
      const bpmDefault = this.scoreData.bpmDefault ?? model.meta.bpmDefault;
      const speed = this.bpm === null ? 1 : speedForBpm(bpmDefault, clampPracticeBpm(bpmDefault, this.bpm));
      const activeSub = this.activeSubVoices();
      const score = !this.data.choirReady ? buildSourcePlayback(model, speed)
        : (speed === 1 && !activeSub) ? this.scoreData : buildScoreData(model.id, {
          speed, allowDraft: this.data.isDraft, subVoices: activeSub,
        });
      const { semitoneTranspose, customMixActive, mixChannels } = this.data;
      const rolePlans = semitoneTranspose === 0 ? score.roles : score.roles.map((part) => ({
        ...part, notes: part.notes.map((note) => ({ ...note, pitch: note.pitch + semitoneTranspose })),
      }));
      const accompanimentPlan = buildAccompanimentPlan(model, { speed, semitoneTranspose });
      const { measures } = score;
      const range = this.referenceRange(measures);
      this.loopMeasureIndices = range.measureIndices;
      if (!range.available) {
        this.stopReference();
        this.setData({ audioNotice: this.data.ui.playbackRangeUnavailable });
        return;
      }
      const options = {
        rolePlans, accompanimentPlan, mixMode: this.data.mixMode,
        channels: customMixActive && this.data.choirReady ? mixChannels : undefined,
        activeRole: this.highlightRole || score.roles[0]?.role,
        measures, ...range,
        totalDurationSeconds: Math.max(score.durationSeconds, accompanimentPlan?.durationSeconds ?? 0),
      };
      const mix = buildMixSchedule(options);
      if (mix.pianoUnavailable || !mix.hasPlayableNotes) {
        this.stopReference();
        this.setData({ audioNotice: mix.pianoUnavailable ? this.data.ui.pianoUnavailable : this.data.ui.playbackRangeUnavailable });
        return;
      }
      const { window } = mix;
      if (!window.windowDurationSeconds) throw new Error('Empty playback window');
      const selectedIndex = this.startIsOccurrence ? this.data.startMeasureIndex : measures.findIndex((measure, index) => index >= window.startIndex &&
        index <= window.endIndex && measure.measure === this.data.startMeasureIndex + 1);
      const first = fromSelection && window.looping && selectedIndex > window.startIndex
        ? buildMixSchedule({ ...options, loop: { ...range.loop, startIndex: selectedIndex,
          fromOccurrence: measures[selectedIndex]?.occurrenceIndex ?? selectedIndex } })
        : mix;
      let useSynth = !piano?.supported();
      if (!useSynth) {
        try {
          await piano.ensureLoaded(mix.events.map(({ note }) => note));
        } catch (error) {
          if (!current()) return;
          if (!engine.available) throw error;
          useSynth = true;
        }
      }
      if (!current()) return;

      const at = engine.now() + 0.1;
      const firstWindow = first.window;
      const firstEnd = at + firstWindow.windowDurationSeconds;
      this.referenceFeed = pianoModule.createPreviewFeed(engine, piano, mix, at, {
        lookaheadSeconds: 1.5, pollMs: 80, firstEvents: first.events, firstWindow, useSynth,
        onError: () => {
          if (!current()) return;
          this.stopReference();
          this.setData({ audioNotice: this.data.ui.referenceUnavailable });
        },
      });
      this.referenceFeed.start();
      if (!current()) return;
      if (useSynth) this.setData({ audioNotice: this.data.ui.previewFallback });
      const tick = () => {
        if (!current()) return;
        const now = engine.now();
        const seconds = now < firstEnd || !window.looping
          ? firstWindow.windowStartSeconds + Math.max(0, now - at)
          : window.windowStartSeconds + (now - firstEnd) % window.windowDurationSeconds;
        const index = Math.min(window.endIndex, findMeasureIndexAtSeconds(measures, seconds));
        this.showPlayingMeasure(measures[index]?.measure - 1, index);
      };
      tick();
      this.referenceTickTimer = setInterval(tick, 100);
      if (!window.looping) {
        this.referenceTimer = setTimeout(() => {
          if (current()) this.stopReference();
        }, Math.max(4, (firstEnd + RELEASE - engine.now()) * 1000));
      }
    } catch (err) {
      if (!current()) return;
      this.stopReference();
      this.setData({ audioNotice: err.code === 'SCORE_UNSUPPORTED_NAVIGATION'
        ? this.data.ui.unsupportedNavigation : this.data.ui.referenceUnavailable });
    }
  },

  pageOfMeasure(index) {
    return this.fullLayout?.measureHitTargets?.findIndex((targets) =>
      targets.some((target) => target.measureIndex === index)) ?? -1;
  },

  showPlayingMeasure(index, occurrenceIndex) {
    if (!Number.isInteger(index) || (index === this.data.playingMeasureIndex && occurrenceIndex === this.data.playingOccurrenceIndex)) return;
    this.setData({ playingOccurrenceIndex: occurrenceIndex, playingMeasureIndex: index, playingMeasureNumber: this.scoreData.measureNumbers[index] || String(index + 1) });
    if (this.data.autoFollow) this.followScoreMeasure(index);
    else this.draw(!this._scorePan.active);
  },

  followScoreMeasure(index, force = false) {
    let scrollChanged = false;
    const pageIndex = this.pageOfMeasure(index);
    if (pageIndex >= 0) {
      if (pageIndex !== this.data.pageIndex) this.setScorePage(pageIndex);
      const target = this.fullLayout.measureHitTargets[pageIndex].find((hit) => hit.measureIndex === index);
      const scale = this.data.viewportWidth / this.fullLayout.pages[pageIndex].widthPt * this.zoomScale;
      const y = target.yPt * scale;
      if (force || y < this.scrollTop + 24 || y > this.scrollTop + this.data.viewportHeight - 90) {
        const top = clampScrollTop(Math.round(y - 24), this.data.maxScrollTop);
        scrollChanged = this.scrollTop !== top;
        this.scrollTop = top;
      }
      if (force) this.panX = clampScrollTop(target.xPt * scale - 24, this.data.viewportWidth * (this.zoomScale - 1));
    }
    this.draw();
    if (force || scrollChanged) this.syncScoreBrowse(true);
  },

  stopReference() {
    this.referenceToken = (this.referenceToken || 0) + 1;
    this.referenceFeed?.stop();
    this.referenceFeed = null;
    if (this.referenceTimer != null) clearTimeout(this.referenceTimer);
    if (this.referenceTickTimer != null) clearInterval(this.referenceTickTimer);
    this.referenceTimer = null;
    this.referenceTickTimer = null;
    this.referencePiano?.stopAll();
    this.referenceEngine?.stopTones?.();
    if (this.data.previewing || this.data.playingMeasureIndex != null) {
      const patch = { previewing: false, playingOccurrenceIndex: null, playingMeasureIndex: null, playingMeasureNumber: null };
      if (this.data.ui?.previewFallback && this.data.audioNotice === this.data.ui.previewFallback) {
        patch.audioNotice = '';
      }
      this.setData(patch);
      this.draw();
    }
  },

  onHide() {
    setUpdaterBusy('recording', false);
    this.pageHidden = this._pageHidden = true;
    const practicing = this.data.mode === 'practice';
    const engine = practicing ? this.engine : this.referenceEngine;
    if (!practicing || this.data.phase !== 'loading') {
      if (!engine?.notifyPageHide?.()) {
        if (practicing) this.stopSessionRecording();
        this.pauseSession(this.data.mode);
        engine?.pause?.();
      }
      if (practicing && this.practiceAudio) this.releaseResources(true, false, true);
    }
    this._canvasTouch = false;
    this._scorePan?.cancel();
    this._scrollView?.cancel();
    this._canvasQueryToken = (this._canvasQueryToken || 0) + 1;
    this.handleCloseMicroEdit();
    this.handleCloseNote();
  },

  onShow() {
    this.pageHidden = this._pageHidden = false;
    const route = getAudioRoute();
    if (route !== this.data.audioRoute) {
      this.setData({ audioRoute: route, calibrated: false, calibrationLatencySeconds: 0 });
    }
    this.syncCalibrationFromStorage();
    this.refreshBookmarks();
    if (this.data.mode === 'practice') {
      const finish = this._finishPracticeSetup;
      this._finishPracticeSetup = null;
      finish?.();
      if (this.practiceAudio) this.showPractice();
      return;
    }
    if (this.data.fallback) return;
    if (this.ctx) this.draw();
    else if (this._viewReady) this.initCanvas();
  },

  onUnload() {
    setUpdaterBusy('recording', false);
    this._unloaded = true;
    this._finishPracticeSetup = null;
    if (this.practiceAudio) this.releaseResources(false);
    if (this._memoryWarning && typeof wx !== 'undefined') wx.offMemoryWarning?.(this._memoryWarning);
    this.releaseCanvas();
    this.unloaded = true;
    this.pageHidden = true;
    this._scorePan?.cancel();
    this._scrollView?.cancel();
    this._canvasQueryToken = (this._canvasQueryToken || 0) + 1;
    this.handleCloseMicroEdit();
    this.clearSelectedNote();
    this.pdfViewVersion++;
    this.stopReference();
    this.referenceEngine?.close();
    this._sharedEngine?.close?.();
    this._sharedEngine = this._sharedPiano = null;
  },

  getCurrentScoreModel() {
    try {
      return loadScoreRecord(this.data.songId);
    } catch (_) {
      return null;
    }
  },

  resolveCloudLibrary() {
    if (this.cloudLibrary) return this.cloudLibrary;
    try {
      return require('../../../utils/cloud-library.js');
    } catch (_) {
      return null;
    }
  },

  exportOriginOf(model, rights) {
    const r = rights || normalizeSongRights(model);
    if (r.licenseSource === 'choir_authorized' || r.visibility === 'choir_only' || r.choirId || model?.meta?.choirId) {
      return 'choir_authorized';
    }
    if (r.visibility === 'share_readonly' || model?.shareToken || model?.cloud?.shareToken || model?.meta?.shareToken) {
      return 'share_readonly';
    }
    if (r.visibility === 'public_curated' || r.licenseSource === 'public_domain' || r.licenseSource === 'original_cc0') {
      return 'curated_scores';
    }
    if (r.ownerOpenId || model?.cloudBacked === true || model?.meta?.cloudBacked === true ||
        model?.meta?.cloudLocalId || model?.cloud?.origin === 'user_scores' || model?.cloud?.localId) {
      return 'user_scores';
    }
    return 'private_local';
  },

  isCloudLinkedModel(model, rights) {
    if (!model) return false;
    const origin = this.exportOriginOf(model, rights);
    return origin === 'choir_authorized' || origin === 'share_readonly' || origin === 'user_scores';
  },

  rightsStatusLabel(rights, ui) {
    if (!rights) return '';
    if (rights.contentStatus !== 'active') return ui.rightsStatusRevoked || ZH_UI.rightsStatusRevoked;
    if (rights.licenseSource === 'private_rehearsal') return ui.rightsStatusPrivateRehearsal || ZH_UI.rightsStatusPrivateRehearsal;
    if (rights.licenseSource === 'choir_authorized' || rights.visibility === 'choir_only') {
      return rights.allowVectorPdfExport ? (ui.rightsStatusChoirAllowed || ZH_UI.rightsStatusChoirAllowed)
        : (ui.rightsStatusChoirLocked || ZH_UI.rightsStatusChoirLocked);
    }
    if (rights.visibility === 'share_readonly') {
      return rights.allowVectorPdfExport ? (ui.rightsStatusShareAllowed || ZH_UI.rightsStatusShareAllowed)
        : (ui.rightsStatusShareLocked || ZH_UI.rightsStatusShareLocked);
    }
    if (rights.visibility === 'public_curated' || rights.licenseSource === 'public_domain' || rights.licenseSource === 'original_cc0') {
      return ui.rightsStatusPublicCurated || ZH_UI.rightsStatusPublicCurated;
    }
    return rights.allowVectorPdfExport
      ? (ui.rightsStatusUserConfirmed || ZH_UI.rightsStatusUserConfirmed)
      : (ui.rightsStatusUserUnconfirmed || ZH_UI.rightsStatusUserUnconfirmed);
  },

  refreshRightsState(model, isDraftOverride) {
    const ui = this.data.ui || ZH_UI;
    const target = model || this.getCurrentScoreModel() || { id: this.data.songId };
    const rights = normalizeSongRights(target);
    const localCheck = checkSongExportRights(target);
    const isDraft = isDraftOverride !== undefined ? isDraftOverride : this.data.isDraft;
    const isEditableUserImport = !isDraft &&
      rights.licenseSource === 'user_imported' &&
      rights.visibility === 'private_local' &&
      rights.contentStatus === 'active';
    const needsRightsConfirm = isEditableUserImport && rights.allowVectorPdfExport !== true;
    const rightsLocked = !isEditableUserImport;
    const canReportAbuse = rights.licenseSource === 'choir_authorized' ||
      rights.visibility === 'choir_only' ||
      rights.visibility === 'share_readonly' ||
      rights.visibility === 'public_curated';
    this.currentRights = rights;
    this.setData({
      rights,
      needsRightsConfirm,
      rightsLocked,
      exportRightsAllowed: localCheck.allowed === true,
      rightsStatusText: this.rightsStatusLabel(rights, ui),
      canReportAbuse,
    });
    return { rights, localCheck };
  },

  mapExportErrorNotice(err, ui = this.data.ui || ZH_UI) {
    const code = err && err.code;
    if (code === 'SCORE_PDF_NO_FS') return ui.exportNoFs || err.message;
    if (code === 'EXPORT_RIGHTS_UNCONFIRMED') return ui.exportRightsUnconfirmed || err.message;
    if (code === 'PRIVATE_REHEARSAL_BLOCKED') return ui.exportPrivateRehearsalBlocked || err.message;
    if (code === 'RIGHTS_REVOKED' || code === 'LIBRARY_RIGHTS_REVOKED') return ui.exportRightsRevoked || err.message;
    if (code === 'LIBRARY_VERSION_CONFLICT') return ui.exportRightsVersionConflict || err.message;
    if (code === 'LIBRARY_SHARE_EXPIRED') return ui.exportShareExpired || err.message;
    if (code === 'LIBRARY_UNAVAILABLE' || code === 'LIBRARY_EXPORT_OFFLINE_DENIED') return ui.exportVerifyOffline || err.message;
    if (code === 'LIBRARY_RIGHTS_FORBIDDEN' || code === 'LIBRARY_TIER_DISABLED' || code === 'EXPORT_RIGHTS_BLOCKED') {
      return ui.exportRightsBlocked || err.message;
    }
    return (ui.exportFailed || '') + (err ? err.message || String(err) : '');
  },

  async verifyExportRightsForModel(model) {
    assertPdfExportRights(model, checkSongExportRights);
    const rights = normalizeSongRights(model);
    const cloudLib = this.resolveCloudLibrary();
    const cloudLinked = this.isCloudLinkedModel(model, rights);
    if (cloudLib && typeof cloudLib.verifyModelExportRights === 'function') {
      return await cloudLib.verifyModelExportRights(model);
    }
    if (!cloudLinked) {
      return { ok: true, origin: this.exportOriginOf(model, rights) };
    }
    const cloud = typeof wx !== 'undefined' && wx.cloud;
    if (!cloud || typeof cloud.callFunction !== 'function') {
      throw Object.assign(new Error('Cloud export rights verification unavailable offline'), { code: 'LIBRARY_UNAVAILABLE' });
    }
    const origin = this.exportOriginOf(model, rights);
    const payload = { action: 'verifyExportRights', origin };
    if (origin === 'choir_authorized') {
      payload.choirId = rights.choirId || model.meta?.choirId;
      payload.scoreId = model.scoreId || model.cloud?.scoreId || model.meta?.cloudScoreId || model.id;
      payload.revision = model.revision;
    } else if (origin === 'share_readonly') {
      payload.shareToken = model.shareToken || model.cloud?.shareToken || model.meta?.shareToken || '';
    } else if (origin === 'user_scores') {
      payload.localId = model.cloud?.localId || model.meta?.cloudLocalId || model.localId || model.id;
    }
    try {
      if (typeof cloud.init === 'function' && !this._cloudInitialized) {
        await Promise.resolve(cloud.init({ env: CLOUD_ENV_ID, traceUser: true }));
        this._cloudInitialized = true;
      }
      const res = await cloud.callFunction({
        name: 'score-library',
        data: payload,
        config: { env: CLOUD_ENV_ID },
      });
      const result = res && res.result;
      if (!result || result.ok !== true) {
        throw Object.assign(new Error(result?.message || 'Export rights verification failed'), {
          code: result?.code || 'LIBRARY_RIGHTS_REVOKED',
        });
      }
      return result;
    } catch (err) {
      this._cloudInitialized = false;
      if (err && err.code) throw err;
      throw Object.assign(new Error(err?.message || 'Cloud export rights verification failed'), {
        code: 'LIBRARY_UNAVAILABLE',
      });
    }
  },

  blockDraftPdf() {
    const ui = this.data.ui || ZH_UI;
    if (this.data.isDraft !== false || this.fullSource?.isDraft || this.fullSource?.choirReady === false || !this.data.measureCount) {
      this.setData({ exportNotice: !this.data.measureCount ? (ui.empty || ui.draftExportBlocked) : ui.draftExportBlocked });
      return true;
    }
    try {
      const model = loadScoreRecord(this.data.songId);
      assertConfirmedScoreModel(model);
      const sidecar = getOmr(model.id, model.revision);
      if (sidecar.stale || sidecar.data?.hasAmbiguity || unresolvedItemsOf(model, sidecar.data).length) {
        throw new Error(ui.draftExportBlocked);
      }
      if (this.fullSource && (model.revision !== this.fullSource.revision ||
          JSON.stringify(model.mapping) !== JSON.stringify(this.fullSource.mapping))) {
        throw new Error(ui.pendingMapping);
      }
      return false;
    } catch (error) {
      this.setData({ exportNotice: (ui.exportFailed || '') + (error.message || ui.scoreUnavailable || '') });
      return true;
    }
  },

  async handleExportPdf() {
    if (this.blockDraftPdf()) return null;
    if (this.data.exporting) return null;
    const ui = this.data.ui || ZH_UI;
    if (!this.fullSource) {
      this.setData({ exportNotice: (ui.exportFailed || '') + (ui.pendingMapping || '无法读取谱面') });
      return null;
    }
    const model = this.getCurrentScoreModel();
    if (!model) {
      this.setData({ exportNotice: (ui.exportFailed || '') + (ui.scoreUnavailable || '') });
      return null;
    }
    this.refreshRightsState(model);
    try {
      assertPdfExportRights(model, checkSongExportRights);
    } catch (err) {
      this.lastExportedPdfPath = '';
      this.setData({ exportedPdfPath: '', exportNotice: this.mapExportErrorNotice(err, ui) });
      return null;
    }

    this.setData({ exporting: true, exportNotice: ui.exportingPdf || '正在生成 PDF…' });
    const version = this.pdfViewVersion;
    const { solfegeMode, displayScope, showPiano, partScope } = this.data;
    const isCurrentView = () => version === this.pdfViewVersion &&
      solfegeMode === this.data.solfegeMode && displayScope === this.data.displayScope &&
      showPiano === this.data.showPiano && partScope === this.data.partScope;
    let blockedBeforeWrite = false;
    try {
      if (this.isCloudLinkedModel(model) || this.cloudLibrary) {
        await this.verifyExportRightsForModel(model);
        if (!isCurrentView() || this.blockDraftPdf()) {
          this.setData({ exporting: false });
          return null;
        }
      }
      const res = await exportScorePdf(this.fullSource, {
        ...this.scoreViewOptions(),
        model,
        saveToFile: true,
        beforeWrite: () => {
          if (!isCurrentView()) return false;
          blockedBeforeWrite = this.blockDraftPdf();
          return !blockedBeforeWrite;
        },
      });
      if (!isCurrentView()) {
        this.setData({ exporting: false, exportNotice: '' });
        return null;
      }
      if (this.blockDraftPdf()) {
        this.setData({ exporting: false });
        return null;
      }
      this.lastExportedPdfPath = res.filePath || '';
      this.setData({
        exporting: false,
        exportedPdfPath: this.lastExportedPdfPath,
        exportNotice: `${ui.exportSuccess || ''}${this.lastExportedPdfPath} (${res.pageCount})`,
      });
      return res;
    } catch (err) {
      if (blockedBeforeWrite) {
        this.setData({ exporting: false });
        return null;
      }
      if (!isCurrentView()) {
        this.setData({ exporting: false, exportNotice: '' });
        return null;
      }
      if (err && (err.code === 'LIBRARY_RIGHTS_REVOKED' || err.code === 'LIBRARY_SHARE_EXPIRED' ||
          err.code === 'LIBRARY_VERSION_CONFLICT' || err.code === 'LIBRARY_UNAVAILABLE' || err.code === 'LIBRARY_EXPORT_OFFLINE_DENIED' ||
          err.code === 'LIBRARY_RIGHTS_FORBIDDEN' || err.code === 'PRIVATE_REHEARSAL_BLOCKED' ||
          err.code === 'RIGHTS_REVOKED' || err.code === 'EXPORT_RIGHTS_UNCONFIRMED')) {
        this.lastExportedPdfPath = '';
        this.setData({ exportedPdfPath: '' });
      }
      this.setData({ exporting: false, exportNotice: this.mapExportErrorNotice(err, ui) });
      return null;
    }
  },

  handleOpenPdf() {
    if (this.blockDraftPdf()) return null;
    const ui = this.data.ui || ZH_UI;
    const filePath = this.lastExportedPdfPath || this.data.exportedPdfPath;
    if (!filePath) return null;
    const model = this.getCurrentScoreModel();
    if (!model) return null;
    try {
      assertPdfExportRights(model, checkSongExportRights);
    } catch (err) {
      this.lastExportedPdfPath = '';
      this.setData({ exportedPdfPath: '', exportNotice: this.mapExportErrorNotice(err, ui) });
      return null;
    }
    const runOpen = () => {
      if (typeof wx !== 'undefined' && typeof wx.openDocument === 'function') {
        wx.openDocument({
          filePath,
          fileType: 'pdf',
          showMenu: true,
          success: () => { this.setData({ exportNotice: ui.exportOpened || filePath }); },
          fail: (err) => { this.setData({ exportNotice: (ui.exportFailed || '') + (err && err.errMsg ? err.errMsg : '') }); },
        });
      } else {
        this.setData({ exportNotice: `${ui.exportSuccess || ''}${filePath}` });
      }
    };
    if (this.isCloudLinkedModel(model)) {
      return this.verifyExportRightsForModel(model).then(() => {
        runOpen();
        return true;
      }).catch((err) => {
        this.lastExportedPdfPath = '';
        this.setData({ exportedPdfPath: '', exportNotice: this.mapExportErrorNotice(err, ui) });
        return null;
      });
    }
    runOpen();
    return true;
  },

  handleSharePdf() {
    if (this.blockDraftPdf()) return null;
    const ui = this.data.ui || ZH_UI;
    const filePath = this.lastExportedPdfPath || this.data.exportedPdfPath;
    if (!filePath) return null;
    const model = this.getCurrentScoreModel();
    if (!model) return null;
    try {
      assertPdfExportRights(model, checkSongExportRights);
    } catch (err) {
      this.lastExportedPdfPath = '';
      this.setData({ exportedPdfPath: '', exportNotice: this.mapExportErrorNotice(err, ui) });
      return null;
    }
    const runShare = () => {
      if (typeof wx !== 'undefined' && typeof wx.shareFileMessage === 'function') {
        wx.shareFileMessage({
          filePath,
          success: () => { this.setData({ exportNotice: ui.exportShared || filePath }); },
          fail: (err) => { this.setData({ exportNotice: (ui.exportFailed || '') + (err && err.errMsg ? err.errMsg : '') }); },
        });
      } else {
        this.handleOpenPdf();
      }
    };
    if (this.isCloudLinkedModel(model)) {
      return this.verifyExportRightsForModel(model).then(() => {
        runShare();
        return true;
      }).catch((err) => {
        this.lastExportedPdfPath = '';
        this.setData({ exportedPdfPath: '', exportNotice: this.mapExportErrorNotice(err, ui) });
        return null;
      });
    }
    runShare();
    return true;
  },

  handleConfirmExportRights() {
    const ui = this.data.ui || ZH_UI;
    const model = this.getCurrentScoreModel();
    if (!model || this.data.isDraft) {
      this.setData({ exportNotice: ui.rightsActionBlocked || ZH_UI.rightsActionBlocked });
      return null;
    }
    const rights = normalizeSongRights(model);
    if (rights.licenseSource !== 'user_imported' || rights.visibility !== 'private_local' || rights.contentStatus !== 'active') {
      this.setData({ exportNotice: ui.rightsActionBlocked || ZH_UI.rightsActionBlocked });
      return null;
    }
    const updated = confirmSongRights(model.id, {
      allowVectorPdfExport: true,
      allowForwardAndBackup: true,
    });
    this.refreshRightsState(updated, false);
    this.setData({ exportNotice: ui.rightsConfirmedNotice || ZH_UI.rightsConfirmedNotice });
    return updated;
  },

  handleMarkPrivateRehearsal() {
    const ui = this.data.ui || ZH_UI;
    const model = this.getCurrentScoreModel();
    if (!model || this.data.isDraft) {
      this.setData({ exportNotice: ui.rightsActionBlocked || ZH_UI.rightsActionBlocked });
      return null;
    }
    const rights = normalizeSongRights(model);
    if (rights.licenseSource !== 'user_imported' || rights.visibility !== 'private_local' || rights.contentStatus !== 'active') {
      this.setData({ exportNotice: ui.rightsActionBlocked || ZH_UI.rightsActionBlocked });
      return null;
    }
    const updated = confirmSongRights(model.id, {
      licenseSource: 'private_rehearsal',
      visibility: 'private_local',
      allowVectorPdfExport: false,
      allowForwardAndBackup: false,
    });
    this.lastExportedPdfPath = '';
    this.refreshRightsState(updated, false);
    this.setData({
      exportedPdfPath: '',
      exportNotice: ui.rightsPrivateNotice || ZH_UI.rightsPrivateNotice,
    });
    return updated;
  },

  handleOpenSourceErrata() {
    const ui = this.data.ui || ZH_UI;
    const model = this.getCurrentScoreModel();
    const rights = model ? normalizeSongRights(model) : (this.currentRights || normalizeSongRights({ id: this.data.songId }));
    const choirId = rights.choirId || model?.meta?.choirId;
    if ((rights.licenseSource === 'choir_authorized' || rights.visibility === 'choir_only') && choirId) {
      if (!ENABLE_CHOIR_WORKSPACE) {
        this.setData({ errataNotice: ui.errataChoirDisabled || ZH_UI.errataChoirDisabled });
        return { route: 'choir_disabled' };
      }
      const scoreId = model?.scoreId || model?.cloud?.scoreId || model?.meta?.cloudScoreId || model?.id || this.data.songId;
      const url = '/subpackages/choir/errata/errata?choirId=' + encodeURIComponent(choirId) +
        '&scoreId=' + encodeURIComponent(scoreId) +
        '&songId=' + encodeURIComponent(this.data.songId || scoreId);
      wx.navigateTo({
        url,
        fail: () => { this.setData({ errataNotice: ui.errataPageUnavailable || ZH_UI.errataPageUnavailable }); },
      });
      return { route: 'choir_errata', choirId, scoreId, songId: this.data.songId || scoreId, url };
    }
    if (rights.licenseSource === 'user_imported' || rights.visibility === 'private_local') {
      if (this.data.isDraft && this.microItems?.length && this.microEdit) {
        this.setData({ errataNotice: ui.errataLocalMicroEdit || ZH_UI.errataLocalMicroEdit });
        this.handleOpenNextMicroEdit();
        return { route: 'local_microedit' };
      }
      this.setData({ errataNotice: ui.errataLocalMapping || ZH_UI.errataLocalMapping });
      this.handleReviewDraft();
      return { route: 'local_mapping' };
    }
    const isShare = rights.visibility === 'share_readonly';
    this.setData({
      errataNotice: isShare ? (ui.errataShareGuidance || ZH_UI.errataShareGuidance)
        : (ui.errataCuratedGuidance || ZH_UI.errataCuratedGuidance),
      reportSheetOpen: true,
      reportReasonIndex: 0,
      reportDetail: '',
    });
    return { route: isShare ? 'share_report' : 'curated_report' };
  },

  handleOpenAbuseReport() {
    this.setData({
      reportSheetOpen: true,
      reportReasonIndex: 0,
      reportDetail: '',
      errataNotice: '',
    });
  },

  handleCloseReportSheet() {
    this.setData({ reportSheetOpen: false, reportDetail: '' });
  },

  handleReportReasonChange(event) {
    const idx = Number(event?.detail?.value);
    const options = this.data.reportReasonOptions || ZH_UI.reportReasons;
    if (Number.isInteger(idx) && idx >= 0 && idx < options.length) {
      this.setData({ reportReasonIndex: idx });
    }
  },

  handleReportDetailInput(event) {
    const value = typeof event?.detail?.value === 'string' ? event.detail.value.slice(0, 200) : '';
    this.setData({ reportDetail: value });
  },

  async handleSubmitAbuseReport() {
    if (this.data.reportSubmitting) return null;
    const ui = this.data.ui || ZH_UI;
    const model = this.getCurrentScoreModel();
    const rights = model ? normalizeSongRights(model) : (this.currentRights || normalizeSongRights({ id: this.data.songId }));
    const reasons = this.data.reportReasonOptions || ZH_UI.reportReasons;
    const reasonCode = reasons[this.data.reportReasonIndex]?.code || 'other';
    const detail = String(this.data.reportDetail || '').trim().slice(0, 200);
    let targetType = 'curated_score';
    let targetId = model?.meta?.cloudCuratedSlug || model?.slug || model?.cloud?.slug || model?.id || this.data.songId;
    let choirId = null;
    if (rights.licenseSource === 'choir_authorized' || (rights.visibility === 'choir_only' && rights.choirId)) {
      targetType = 'choir_score';
      targetId = model?.scoreId || model?.cloud?.scoreId || model?.meta?.cloudScoreId || model?.id || this.data.songId;
      choirId = rights.choirId || null;
    } else if (rights.visibility === 'share_readonly' || model?.shareToken || model?.cloud?.shareToken) {
      targetType = (model?.shareMode === 'snapshot' || model?.cloud?.mode === 'snapshot') ? 'share_snapshot' : 'share_token';
      targetId = model?.shareToken || model?.cloud?.shareToken || model?.meta?.shareToken || this.data.songId;
    }
    const cloud = typeof wx !== 'undefined' && wx.cloud;
    if (!cloud || typeof cloud.callFunction !== 'function') {
      this.setData({ errataNotice: ui.reportOffline || ZH_UI.reportOffline });
      return null;
    }
    this.setData({ reportSubmitting: true });
    try {
      if (typeof cloud.init === 'function' && !this._cloudInitialized) {
        await Promise.resolve(cloud.init({ env: CLOUD_ENV_ID, traceUser: true }));
        this._cloudInitialized = true;
      }
      const res = await cloud.callFunction({
        name: 'score-library',
        data: {
          action: 'reportAbuse',
          targetType,
          targetId,
          ...(choirId ? { choirId } : {}),
          reasonCode,
          ...(detail ? { detail } : {}),
        },
        config: { env: CLOUD_ENV_ID },
      });
      if (!res?.result?.ok) {
        throw Object.assign(new Error(res?.result?.message || 'Report failed'), { code: res?.result?.code });
      }
      this.setData({
        reportSubmitting: false,
        reportSheetOpen: false,
        reportDetail: '',
        errataNotice: ui.reportSubmitted || ZH_UI.reportSubmitted,
      });
      return res.result;
    } catch (err) {
      this.setData({
        reportSubmitting: false,
        errataNotice: (ui.reportFailed || ZH_UI.reportFailed) + (err?.message || ''),
      });
      return null;
    }
  },

  handleBack() { wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/select/select' }) }); },

  handleDrawerToggle() { this.setData({ drawerOpen: !this.data.drawerOpen }); },

  handleDrawerTab(event) { this.setData({ drawerTab: event.currentTarget.dataset.tab }); },

  handlePrimary() {
    if (this.data.mode === 'view') return this.handlePreviewToggle();
    if (!this.plan || this.data.phase === 'loading') return;
    if (this.data.phase === 'leadin' || this.data.phase === 'practicing') return this.handleStop();
    return this.handleStart();
  },

  handleModeSwitch(event) {
    const mode = typeof event === 'string' ? event : event?.currentTarget?.dataset?.mode;
    if (!['view', 'practice'].includes(mode) || this.data.mode === mode) return;
    if (this.data.settingsLocked && this.data.phase !== 'loading') return;
    this._scorePan?.cancel();
    this.handleCloseMicroEdit();
    this.clearSelectedNote();
    if (mode === 'practice') {
      if (!this.data.choirReady) return;
      const range = this.referenceRange(this.bookmarkMeasures());
      if (!range.available) {
        this.setData({ audioNotice: this.data.ui.playbackRangeUnavailable });
        return;
      }
      const options = this.practiceEntry(range);
      this.stopReference();
      if (this.referenceEngine?.available) {
        this._sharedEngine = this.referenceEngine;
        this._sharedPiano = this.referencePiano;
      } else {
        this.referenceEngine?.close();
      }
      this.referenceEngine = this.referencePiano = null;
      this.mixedScrollTop = this.scrollTop;
      this.releaseCanvas();
      this.setData({ mode, fromPractice: false, mixedAutoFollow: this.data.autoFollow });
      this.syncCalibrationFromStorage();
      return this.initPractice(options);
    }
    this._sessionGen = (this._sessionGen || 0) + 1;
    this._finishPracticeSetup = null;
    if (this.practiceAudio) {
      if (this.engine?.available && (!this.piano || typeof this.piano.ensureLoaded === 'function')) {
        const keptEngine = this.engine;
        const keptPiano = this.piano;
        this.stopSessionRecording();
        this.releaseResources(true, false, true);
        this.referenceEngine = keptEngine;
        this.referencePiano = keptPiano;
        this.engine = this.piano = null;
      } else {
        this.releaseResources(true, true);
      }
    }
    this._pageHidden = false;
    this.scrollTop = this.mixedScrollTop;
    this.releaseCanvas();
    if (!this.scoreData) {
      try {
        this.scoreData = buildScoreData(this.data.songId, {
          allowDraft: this.data.isDraft,
          allowUnmappedDraft: true,
          solfegeMode: this.data.solfegeMode,
          subVoices: this.activeSubVoices(),
        }, this.model || this._loadedModel);
      } catch (_) {
        this.scoreData = null;
      }
    }
    if (this.plan) {
      this.startMeasureChosen = this.data.startMeasureIndex > 0;
      this.startIsOccurrence = this.loopIsOccurrence = true;
      this.loopMeasureIndices = this.referenceRange(this.plan.measures).measureIndices;
    }
    const mixOptions = ['Solo', 'Lead', 'Full', 'Piano'].map((key, i) => ({ mode: MIX_MODES[i], label: this.data.ui['mix' + key] }));
    this.setData({ mode, calibrated: false, phase: 'ready', phaseText: '', settingsLocked: false, autoFollow: this.data.mixedAutoFollow, mixOptions,
      fallback: !!this.data.canvasFallback || !this.scoreData, showPiano: this.plan ? this.data.includePiano : this.data.showPiano }, () => {
      this.relayout();
      this.initCanvas();
    });
  },

  practiceEntry(range, role = this.highlightRole) {
    const measures = this.bookmarkMeasures();
    return {
      songId: this.data.songId,
      role,
      subVoice: this.subVoice || 1,
      bpm: this.bpm,
      draft: this.data.isDraft ? '1' : '0',
      solfegeMode: this.data.solfegeMode,
      displayScope: this.data.displayScope,
      includePiano: this.data.hasPiano && this.data.showPiano ? '1' : '0',
      mixMode: this.data.hasPiano || this.mixModeSelected || this.bpm != null || this.data.startMeasureIndex > 0
        || this.data.loopEnabled || this.data.customMixActive ? this.data.mixMode : undefined,
      fromOccurrence: range.loop.enabled ? range.loop.fromOccurrence
        : measures[range.startMeasureIndex]?.occurrenceIndex ?? range.startMeasureIndex,
      toOccurrence: range.loop.enabled ? range.loop.toOccurrence : undefined,
      autoLoop: range.loop.enabled ? '1' : '0',
      preserveLoop: true,
      loopFromOccurrence: range.loop.fromOccurrence,
      loopToOccurrence: range.loop.toOccurrence,
    };
  },

  applyViewEntry(options) {
    const entry = occurrenceEntry(options);
    const measures = this.bookmarkMeasures();
    let index = entry.start == null ? queryIndex(options.startMeasureIndex) : resolveOccurrenceIndex(measures, entry.start);
    if (index == null && options.startMeasure) index = measures.findIndex((measure) => String(measure.measure) === String(options.startMeasure));
    if (measures[index]) this.setViewStartOccurrence(index, measures[index]);
    if (entry.loop && measures.length) {
      this.updateLoop(index, resolveOccurrenceIndex(measures, entry.end), true, true);
    } else if (queryIndex(options.loopA) > 0 && queryIndex(options.loopB) > 0) {
      this.updateLoop(Number(options.loopA) - 1, Number(options.loopB) - 1, true);
    }
  },

  canvasTransform(scrollTop) {
    return { pageMode: this.data.pageMode, pageIndex: this.data.pageIndex, viewportWidth: this.data.viewportWidth,
      zoomScale: this.zoomScale, panX: this.panX, panY: scrollTop };
  },

  gestureView() {
    const practiceMode = this.data.mode === 'practice';
    const viewportWidth = practiceMode ? this.mixedViewportWidth || this.data.viewportWidth : this.data.viewportWidth;
    const { viewportHeight, pageIndex, contentHeight } = this.data;
    const page = this.fullLayout?.pages[pageIndex];
    return { zoomScale: this.zoomScale, panX: this.panX, panY: practiceMode ? this.mixedScrollTop : this.scrollTop,
      viewportWidth, viewportHeight, contentHeight: page ? page.heightPt * viewportWidth / page.widthPt : contentHeight };
  },

  clampViewport(commit = true) {
    const view = this.gestureView();
    this.applyGestureView({ zoomScale: view.zoomScale, ...clampPan(view) }, false);
    if (commit) this.commitGestureView();
  },

  applyGestureView(view, render = true) {
    const practiceMode = this.data.mode === 'practice';
    this.zoomScale = view.zoomScale;
    this.panX = view.panX;
    if (practiceMode) this.mixedScrollTop = view.panY;
    else this.scrollTop = view.panY;
    const { contentHeight, viewportHeight } = this.gestureView();
    const scaledHeight = Math.ceil(contentHeight * this.zoomScale);
    const maxScrollTop = Math.max(0, scaledHeight - viewportHeight);
    const scaledContentHeight = Math.ceil((this.data.contentHeight || contentHeight) * this.zoomScale);
    const scaledMixedContentHeight = Math.ceil((this.data.mixedContentHeight || contentHeight) * this.zoomScale);
    const patch = { maxScrollTop, mixedMaxScrollTop: maxScrollTop, scaledContentHeight, scaledMixedContentHeight };
    if (
      this.data.maxScrollTop !== maxScrollTop
      || this.data.mixedMaxScrollTop !== maxScrollTop
      || this.data.scaledContentHeight !== scaledContentHeight
      || this.data.scaledMixedContentHeight !== scaledMixedContentHeight
    ) this.setData(patch);
    if (!render) return;
    if (practiceMode) {
      this.drawMixedScore();
      this.syncMixedBrowse(false, true);
    } else {
      this.draw(false);
      this.syncScoreBrowse(false, true);
    }
  },

  commitGestureView() {
    const { zoomScale, panX, panY } = this.gestureView();
    this.setData({ zoomScale, panX, panY });
    if (this.data.mode === 'practice') this.syncMixedBrowse(true);
    else this.syncScoreBrowse(true);
  },

  localGestureEvent(event) {
    if (!event) return event;
    const rect = this.canvasRect;
    const local = (touches) => Array.from(touches || [], (touch) => ({
      x: Number.isFinite(touch.clientX) ? touch.clientX - (rect?.left || 0) : touch.x,
      y: Number.isFinite(touch.clientY) ? touch.clientY - (rect?.top || 0) : touch.y,
    }));
    return { touches: local(event.touches), changedTouches: local(event.changedTouches) };
  },

  resizeCanvasBackingStore(ctx, width = this.data.viewportWidth) {
    const dpr = this.pixelRatio;
    this.scoreCanvas.width = Math.round(width * dpr);
    this.scoreCanvas.height = Math.round(this.data.viewportHeight * dpr);
    if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    else ctx.scale(dpr, dpr);
    this._lastCanvasKey = '';
  },

  releaseCanvas() {
    this._canvasQueryToken = (this._canvasQueryToken || 0) + 1;
    this._mixedCanvasToken = (this._mixedCanvasToken || 0) + 1;
    if (this.scoreCanvas) {
      this.scoreCanvas.width = 0;
      this.scoreCanvas.height = 0;
    }
    this.ctx = this.mixedCtx = this.scoreCanvas = this.canvasRect = null;
  },

  onResize(res) {
    if (this.unloaded) return;
    const vp = readViewport(res?.size);
    const ratio = vp.width / this.data.viewportWidth;
    this._scorePan?.cancel();
    this._canvasTouch = false;
    this.panX *= ratio;
    this.scrollTop *= ratio;
    this.mixedScrollTop *= ratio;
    this.mixedViewportWidth = vp.width;
    this.releaseCanvas();
    this.setData({ viewportWidth: vp.width, viewportHeight: vp.height, mixedViewportHeight: vp.height }, () => {
      if (this.unloaded) return;
      this.relayoutWorkbench();
      if (this.data.mode === 'view') this.initCanvas();
      if (this._bookmarkPrintedIndex != null) this.showBookmarkMeasure(this._bookmarkPrintedIndex);
      this.commitGestureView();
    });
  },

  handleMemoryWarning(event) {
    if (this.unloaded || this.data.canvasFallback) return;
    const { pageMode, pageCount } = this.data;
    const critical = event?.level == null || Number(event.level) >= 10;
    if (critical && this.pixelRatio <= 1 && pageMode === 'paged') {
      if (this._criticalAtMinDpr) return this.setFallback(this.data.ui.canvasFallback);
      this._criticalAtMinDpr = true;
    }
    this.pixelRatio = this.pixelRatio > 1.5 ? 1.5 : 1;
    const ctx = this.ctx || this.mixedCtx;
    if (ctx && this.scoreCanvas) this.resizeCanvasBackingStore(ctx, this.data.mode === 'practice' ? this.mixedViewportWidth : this.data.viewportWidth);
    const isLong = Math.max(pageCount, this.fullLayout?.pages?.length || 0, Math.ceil(this.data.contentHeight / this.data.viewportHeight)) >= 12;
    if (isLong && pageMode !== 'paged') return this.handlePageModeToggle();
    if (this.data.mode === 'practice') this.drawMixedScore();
    else this.draw();
  },

  setScorePage(pageIndex) {
    this.scrollTop = this.mixedScrollTop = 0;
    this.setData({ pageIndex });
    this.clampViewport(false);
  },

  openUncertainMeasure(measure) {
    if (!measure || !this.microEdit || !this.data.uncertainMeasures.includes(measure.measureIndex)) return false;
    const index = this.microItems.findIndex((item) =>
      this.microEdit.uncertainMeasureIndicesOf([item], this.microSourceDoc).includes(measure.measureIndex));
    if (index < 0) return false;
    this.openMicroEdit(index);
    return true;
  },

  bookmarkMeasures() {
    const source = this.fullSource;
    const practiceMeasures = this.data.mode === 'practice' ? this.plan?.measures : null;
    if (source === this._bookmarkSource && (!practiceMeasures || practiceMeasures === this._bookmarkPlan)) {
      return this._bookmarkMeasures;
    }
    if ((!this.scoreData && !practiceMeasures) || !source) return [];
    try {
      const measures = practiceMeasures || this.scoreData?.measures || buildSourcePlayback(loadScoreRecord(source.songId), 1).measures;
      const parts = source.sourceDoc.songs[0].parts;
      const sourceIds = new Map();
      this._bookmarkMeasures = measures.map((measure, occurrenceIndex) => {
        const measureIndex0 = measure.measure - 1;
        if (!sourceIds.has(measureIndex0)) {
          // Positional IDs alone can silently select a different bar after an insertion.
          const content = parts.map((part) => {
            const bar = part.measures[measureIndex0];
            return bar && [part.id, bar.number, bar.elements.map(({ kind, notes, duration, voice, staff }) =>
              [kind, notes?.map((note) => note.pitch), duration, voice, staff])];
          });
          sourceIds.set(measureIndex0, 'bar-' + sha256Text(JSON.stringify(content)));
        }
        return { ...measure, occurrenceIndex: measure.occurrenceIndex ?? occurrenceIndex, measureIndex0,
          sourceMeasureId: sourceIds.get(measureIndex0) || measure.sourceMeasureId };
      });
      this._bookmarkPlan = practiceMeasures;
      this._bookmarkSource = source;
      return this._bookmarkMeasures;
    } catch (_) { return []; }
  },

  occurrenceForPrintedIndex(measures, index, preferred) {
    if (measures[preferred]?.measure === index + 1) return preferred;
    return measures.findIndex((measure) => measure.measure === index + 1);
  },

  selectionOccurrence(target) {
    const preferred = this.data.playingOccurrenceIndex ?? (this.startIsOccurrence ? this.data.startMeasureIndex : null);
    return this.bookmarkMeasures()[preferred]?.measure === target.measureIndex + 1 ? preferred : undefined;
  },

  selectedPrintedIndex() {
    return this.startIsOccurrence ? this.bookmarkMeasures()[this.data.startMeasureIndex]?.measure - 1 : this.data.startMeasureIndex;
  },

  setViewStartOccurrence(index, measure) {
    this.startMeasureChosen = this.startIsOccurrence = true;
    this.setData({ startMeasureIndex: index, startMeasureNumber: this.scoreData.measureNumbers[measure.measure - 1] || measure.measure });
  },

  refreshBookmarks() {
    const { songId, workbench } = this.data;
    if (!songId || !workbench) return;
    const list = listBookmarks(songId);
    if (!list.length) {
      if (this.data.bookmarks.length) this.setData({ bookmarks: [] });
      return;
    }
    const measures = this.bookmarkMeasures();
    const revision = this.fullSource?.revision;
    this.setData({ bookmarks: list.map((bookmark) => {
      const resolved = resolveBookmarkForScore(bookmark, revision, measures);
      return { ...bookmark, stale: resolved.stale, warning: this.isEn && resolved.stale ? workbench.bookmarkStale : resolved.warning };
    }) });
  },

  handleAddBookmark(event) {
    const measures = this.bookmarkMeasures();
    const { mode, selectedNote, selectedMeasure, startMeasureIndex, playingMeasureIndex, activeMeasureIndex,
      playingOccurrenceIndex, workbench } = this.data;
    const selected = selectedNote || selectedMeasure;
    const preferred = mode === 'practice' ? activeMeasureIndex : playingOccurrenceIndex ?? (this.startIsOccurrence ? startMeasureIndex : undefined);
    const printed = selected?.measureIndex ?? (mode === 'practice' ? measures[preferred]?.measure - 1
      : playingMeasureIndex ?? this.selectedPrintedIndex());
    const index = selected?.occurrenceIndex ?? this.occurrenceForPrintedIndex(measures, printed, preferred);
    const measure = measures[index];
    if (!measure) return;
    const measureIndex0 = measure.measure - 1;
    const saved = addBookmark({ songId: this.data.songId, revision: this.fullSource?.revision,
      occurrenceIndex: index, sourceMeasureId: sourceMeasureIdOf(measure, index), measureIndex0,
      measureNumber: this.scoreData?.measureNumbers[measureIndex0] || this._measureNumbers?.[measureIndex0] || measure.measureNumber || measure.measure,
      measureCount: measures.length,
      partRole: mode === 'practice' ? this.role : this.highlightRole, label: event?.detail?.label });
    if (!saved) wx.showToast?.({ title: workbench.bookmarkSaveFailed, icon: 'none' });
    this.refreshBookmarks();
  },

  handleJumpBookmark(event) {
    const id = typeof event === 'string' ? event : event?.currentTarget?.dataset?.id;
    const bookmark = listBookmarks(this.data.songId).find((record) => record.id === id);
    if (!bookmark) return;
    const measures = this.bookmarkMeasures();
    const resolved = resolveBookmarkForScore(bookmark, this.fullSource?.revision, measures);
    if (resolved.stale) {
      this.refreshBookmarks();
      wx.showToast?.({ title: this.isEn ? this.data.workbench.bookmarkStale : resolved.warning, icon: 'none' });
      return;
    }
    this._scorePan.cancel();
    const index = resolved.occurrenceIndex;
    const printed = measures[index].measure - 1;
    this.clearSelectedNote();
    this.setData({ drawerOpen: false, selectedMeasure: null });
    if (this.data.mode === 'practice') {
      if (!this.data.settingsLocked && !this.data.previewing) this.setStartMeasure(index);
      this.pauseMixedAutoFollow();
      this.setData({ activeMeasureId: 'm-' + index });
    } else {
      this.pauseScoreFollow();
      this.setViewStartOccurrence(index, measures[index]);
      this.setData({ fallbackMeasureId: 'bar-' + printed });
    }
    this._bookmarkPrintedIndex = printed;
    this.showBookmarkMeasure(printed);
    this.commitGestureView();
  },

  showBookmarkMeasure(printed) {
    if (this.data.mode === 'practice') {
      const pageIndex = this.pageOfMeasure(printed);
      if (pageIndex >= 0) {
        if (pageIndex !== this.data.pageIndex) this.setScorePage(pageIndex);
        const target = this.fullLayout.measureHitTargets[pageIndex].find((hit) => hit.measureIndex === printed);
        const scale = this.mixedViewportWidth / this.fullLayout.pages[pageIndex].widthPt * this.zoomScale;
        this.panX = clampScrollTop(target.xPt * scale - 24, this.mixedViewportWidth * (this.zoomScale - 1));
        this.scrollMixedScoreTo(Math.round(target.yPt * scale - 24));
      }
    } else {
      this.followScoreMeasure(printed, true);
    }
  },

  handleRemoveBookmark(event) {
    const id = typeof event === 'string' ? event : event?.currentTarget?.dataset?.id;
    if (removeBookmark(this.data.songId, id)) this.refreshBookmarks();
  },

  handlePractice() { return this.handleModeSwitch('practice'); },

  handleScore() { return this.handleModeSwitch('view'); },
});
