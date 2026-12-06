function isEnglishLang() {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function') {
      const info = wx.getAppBaseInfo();
      return Boolean(info && info.language && /^en(?:$|[-_])/i.test(info.language));
    }
  } catch (err) { /* ignore */ }
  return false;
}

const FALLBACK_I18N = {
  zh: {
    importPage: {
      pdfAllStaffButton: '全本五线谱识别',
      pdfAllStaffHint: '纯本地离线按页识别扫描版五线谱，对照原谱校对并消除歧义后再进入声部分配。',
      pdfExtracting: '正在索引 PDF 页树…',
      pdfPageCountPrefix: '共 ',
      pdfPageCountSuffix: ' 页',
    },
    omrPage: {
      staffModeTitle: '五线谱识别与原谱校对',
      staffModeHint: '纯本机离线逐页识别，保留源页图与音符框。请逐项核对拍数、声部、速度与歌词，全部歧义处理完毕后才可确认。',
      progressPrefix: '正在识别第 ',
      progressMiddle: ' / ',
      progressSuffix: ' 页…',
      cancelButton: '取消识别',
      cancelledText: '已取消本次识别',
      pageLabel: '原谱第 ',
      pageUnit: ' 页',
      tabSystems: '系统与谱表',
      tabNotes: '小节与音符',
      tabMeta: '谱号/调拍/速度',
      tabLyrics: '歌词',
      tabAmbiguities: '歧义清单',
      ambiguityBlocked: '仍有未解决的识谱歧义，必须逐项处理或确认后才能生成谱面',
      addTempoButton: '添加/更新速度',
      splitDivisiButton: '拆分为声部 2（分部）',
      confirmStaffButton: '确认五线谱并进入声部分配',
      markResolvedButton: '确认已核对',
      pianoHintLabel: '钢琴/伴奏谱',
      vocalHintLabel: '人声谱',
      measureLabel: '第 ',
      measureUnit: ' 小节',
      tempoTip: '如：第 5 小节速度设为 69 BPM',
    },
    mapping: {
      excludedPianoHint: '已自动识别为钢琴/伴奏谱（保留在总谱中，不参与人声练唱）',
      polyphonyTitle: '声部分部 / 和弦音选择',
      polyphonyHint: '所选声部存在同拍多音。请为每一处显式指定演唱音高，或把另一音拆至声部 2（禁止默认取最高音）。',
      resolveChoiceLabel: '本声部唱此音',
      splitVoiceLabel: '拆至声部 2',
      ambiguityOmrBlocked: '该曲目仍有未解决的五线谱校对歧义或修订已过期，请返回校对页确认。',
      lanePickerTitle: '选择声部来源（全部轨道）',
      closePicker: '关闭',
      unassignedBlocked: '所选轨道存在未分配的和弦音符，请先处理分部或拆分声部 2。',
    },
  },
  en: {
    importPage: {
      pdfAllStaffButton: 'Recognize full staff PDF',
      pdfAllStaffHint: 'Pure offline page-by-page scanned staff OMR with source-box proofing before part mapping.',
      pdfExtracting: 'Indexing PDF pages…',
      pdfPageCountPrefix: '',
      pdfPageCountSuffix: ' pages',
    },
    omrPage: {
      staffModeTitle: 'Staff OMR & Source Proofing',
      staffModeHint: 'Offline page-by-page recognition retaining source page images and note boxes. Resolve all ambiguities before confirming.',
      progressPrefix: 'Recognizing page ',
      progressMiddle: ' of ',
      progressSuffix: '…',
      cancelButton: 'Cancel',
      cancelledText: 'Recognition cancelled',
      pageLabel: 'Page ',
      pageUnit: '',
      tabSystems: 'Systems & Staves',
      tabNotes: 'Measures & Notes',
      tabMeta: 'Clef / Key / Time / Tempo',
      tabLyrics: 'Lyrics',
      tabAmbiguities: 'Ambiguities',
      ambiguityBlocked: 'Unresolved OMR ambiguities remain. Review and resolve every item before confirming.',
      addTempoButton: 'Set / Update Tempo',
      splitDivisiButton: 'Split to Voice 2 (Divisi)',
      confirmStaffButton: 'Confirm Score & Map Parts',
      markResolvedButton: 'Mark Resolved',
      pianoHintLabel: 'Piano / Accompaniment',
      vocalHintLabel: 'Vocal',
      measureLabel: 'Measure ',
      measureUnit: '',
      tempoTip: 'e.g. Measure 5 = 69 BPM',
    },
    mapping: {
      excludedPianoHint: 'Detected as Piano/Accompaniment (retained in score, excluded from vocal lanes)',
      polyphonyTitle: 'Divisi / Polyphonic Chord Resolution',
      polyphonyHint: 'Selected lane contains simultaneous chord tones. Explicitly pick the note per chord or split to Voice 2.',
      resolveChoiceLabel: 'Sing this note',
      splitVoiceLabel: 'Split to Voice 2',
      ambiguityOmrBlocked: 'OMR provenance is unconfirmed, ambiguous, or stale for this score revision.',
      lanePickerTitle: 'Select Voice Source (All Lanes)',
      closePicker: 'Close',
      unassignedBlocked: 'Unassigned divisi chord notes remain in a selected lane. Resolve or split to Voice 2 first.',
    },
  },
};

function mergePageText(branding, section) {
  const lang = isEnglishLang() ? 'en' : 'zh';
  const fallback = (FALLBACK_I18N[lang] && FALLBACK_I18N[lang][section]) || FALLBACK_I18N.zh[section] || {};
  const existing = (branding && branding[section]) || {};
  return { ...fallback, ...existing };
}

module.exports = { FALLBACK_I18N, mergePageText };
