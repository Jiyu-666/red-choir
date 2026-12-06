/**
 * 音符 → 简谱显示要素（练唱页简谱行与四声部混排谱面共用，纯函数）。
 *
 * 优先使用 MusicXML 解析时按调号算好的 degree。
 */

function midiToJianpu(midi) {
  const semitone = ((midi % 12) + 12) % 12;
  const degree = [0, 2, 4, 5, 7, 9, 11].indexOf(semitone);
  return {
    digit: degree >= 0 ? String(degree + 1) : '?',
    diatonic: degree >= 0,
    octave: Math.floor(midi / 12) - 5,
  };
}

const ACCIDENTAL_TEXT = {
  sharp: '#',
  flat: 'b',
  natural: '♮',
  'double-sharp': '##',
  'double-flat': 'bb',
};

const FIXED_ACCIDENTAL_TEXT = {
  sharp: '♯',
  flat: '♭',
  natural: '♮',
  'double-sharp': '𝄪',
  'double-flat': '𝄫',
};

function noteDisplay(note, solfegeMode) {
  if (note.degree && note.degree.number) {
    const signs = solfegeMode === 'fixed' ? FIXED_ACCIDENTAL_TEXT : ACCIDENTAL_TEXT;
    return {
      digit: String(note.degree.number),
      accidental: signs[note.degree.accidental] || '',
      dotsAbove: Math.max(0, note.degree.octaveShift),
      dotsBelow: Math.max(0, -note.degree.octaveShift),
      dashes: note.shape ? note.shape.sustains : 0,
      beams: note.shape ? note.shape.beams : 0,
      augDot: !!(note.shape && note.shape.dots > 0),
    };
  }
  const jianpu = midiToJianpu(note.pitch);
  return {
    digit: jianpu.digit,
    accidental: jianpu.diatonic ? '' : '#',
    dotsAbove: Math.max(0, jianpu.octave),
    dotsBelow: Math.max(0, -jianpu.octave),
    dashes: note.beats > 1 ? Math.round(note.beats) - 1 : 0,
    beams: 0,
    augDot: false,
  };
}

module.exports = { ACCIDENTAL_TEXT, midiToJianpu, noteDisplay };
