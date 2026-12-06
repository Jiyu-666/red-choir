const { getSync, loadAsync } = require('../../../utils/subpkg.js');

const loaders = {
  audio: ['practice', () => require.async('../../practice/utils/audio.js')],
  'audio-session': ['practice', () => require.async('../../practice/utils/audio-session.js')],
  piano: ['practice', () => require.async('../../practice/utils/piano.js')],
  metronome: ['practice', () => require.async('../../practice/utils/metronome.js')],
  recorder: ['practice', () => require.async('../../practice/utils/recorder.js')],
  pcm: ['practice', () => require.async('../../practice/utils/pcm.js')],
  pitch: ['practice', () => require.async('../../practice/utils/pitch.js')],
  comparison: ['practice', () => require.async('../../practice/utils/comparison.js')],
  'practice-history': ['practice', () => require.async('../../practice/utils/practice-history.js')],
  pdfimage: ['omr', () => require.async('../../omr/utils/pdfimage.js')],
  'omr-microedit': ['omr', () => require.async('../../omr/utils/omr-microedit.js')],
};
const practiceNames = ['audio', 'audio-session', 'piano', 'metronome', 'recorder', 'pcm', 'pitch', 'comparison'];

function getModule(name) {
  return getSync(name, ['subpackages', loaders[name][0], 'utils', name + '.js']);
}

function loadModule(name) {
  const [pkg, loader] = loaders[name];
  return loadAsync(name, loader, ['subpackages', pkg, 'utils', name + '.js']);
}

function practiceModules(values) {
  return Object.fromEntries(practiceNames.map((name, index) => [name, values[index]]));
}

function getPracticeModules() {
  const values = practiceNames.map(getModule);
  return values.every(Boolean) ? practiceModules(values) : null;
}

function loadPracticeModules() {
  return Promise.all(practiceNames.map(loadModule)).then(practiceModules);
}

class WorkbenchAudioBridge {
  constructor({ audio, piano, metronome, 'audio-session': audioSession }) {
    Object.assign(this, audio, piano, metronome);
    this.audioSession = audioSession;
  }
}

class WorkbenchScoringBridge {
  constructor({ recorder, pitch, comparison }) {
    Object.assign(this, recorder, pitch, comparison);
  }
}

module.exports = { getModule, loadModule, getPracticeModules, loadPracticeModules,
  WorkbenchAudioBridge, WorkbenchScoringBridge };
