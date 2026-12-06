const CLOUD_ENV_ID = 'dolce-d0g4g643258589ae3';
const TIER_MODE = 'tier1';
const ENABLE_CHOIR_WORKSPACE = true;
const ENABLE_CLOUD_SHARE = true;

function isCloudOmrAvailable() {
  const cloud = typeof wx !== 'undefined' && wx.cloud;
  return !!cloud && ['init', 'callFunction', 'uploadFile', 'downloadFile'].every((key) => typeof cloud[key] === 'function');
}

module.exports = {
  CLOUD_ENV_ID,
  TIER_MODE,
  ENABLE_CHOIR_WORKSPACE,
  ENABLE_CLOUD_SHARE,
  isCloudOmrAvailable,
};
