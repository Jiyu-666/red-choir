const CLOUD_ENV_ID = 'dolce-d0g4g643258589ae3';

function isCloudOmrAvailable() {
  const cloud = typeof wx !== 'undefined' && wx.cloud;
  return !!cloud && ['init', 'callFunction', 'uploadFile', 'downloadFile'].every((key) => typeof cloud[key] === 'function');
}

module.exports = { CLOUD_ENV_ID, isCloudOmrAvailable };
