let currentRoute = 'speaker';

function getAudioRoute() { return currentRoute; }

function applyInnerAudioOption(route = currentRoute) {
  currentRoute = route === 'headphone' ? 'headphone' : 'speaker';
  const speakerOn = currentRoute === 'speaker';
  const options = { obeyMuteSwitch: false, mixWithOther: false, success() {}, fail() {} };
  if (typeof wx !== 'undefined' && typeof wx.setInnerAudioOption === 'function') {
    try {
      wx.setInnerAudioOption({ ...options, speakerOn })?.catch?.(() => {});
    } catch (_) {
      try { wx.setInnerAudioOption(options)?.catch?.(() => {}); }
      catch (_) { /* Older hosts may not expose audio session options. */ }
    }
  }
  return { route: currentRoute, speakerOn };
}

module.exports = { applyInnerAudioOption, getAudioRoute };
