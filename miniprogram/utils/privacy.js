/**
 * 微信小程序隐私授权流封装（基础库 >= 2.32.3 完整走官方隐私接口，低版本/Node 测试环境安全降级）。
 * 严禁在用户拒绝隐私授权或麦克风权限时强行采集或上传任何音频。
 */

let registeredWx = null;
let customPromptHandler = null;
const pendingResolvers = new Set();

function resolveAllPending(agreed, buttonId) {
  for (const resolve of Array.from(pendingResolvers)) {
    pendingResolvers.delete(resolve);
    try {
      resolve(agreed ? { event: 'agree', buttonId: buttonId || 'privacy-agree-btn' } : { event: 'disagree' });
    } catch (_) {
      /* 忽略已失效的隐私回调 */
    }
  }
}

function bindPrivacyListener(host, onNeedAuthorization, contractName) {
  if (!host || typeof host.onNeedPrivacyAuthorization !== 'function') return false;
  if (registeredWx === host && !onNeedAuthorization) return true;
  registeredWx = host;
  host.onNeedPrivacyAuthorization((resolve, eventInfo) => {
    if (typeof resolve === 'function') pendingResolvers.add(resolve);
    const handler = typeof onNeedAuthorization === 'function' ? onNeedAuthorization : customPromptHandler;
    if (typeof handler === 'function') {
      try {
        handler((agreed, buttonId) => {
          if (typeof resolve === 'function') pendingResolvers.delete(resolve);
          if (typeof resolve === 'function') {
            resolve(agreed ? { event: 'agree', buttonId: buttonId || 'privacy-agree-btn' } : { event: 'disagree' });
          }
        }, eventInfo, contractName || '');
      } catch (_) {
        if (typeof resolve === 'function') pendingResolvers.delete(resolve);
        try { resolve({ event: 'disagree' }); } catch (__) { /* ignore */ }
      }
      return;
    }
    if (typeof host.showModal === 'function') {
      const guideName = contractName || '《小程序隐私保护指引》';
      host.showModal({
        title: '隐私保护提示',
        content: `开启练唱音准识别前，请先阅读并同意${guideName}。录音仅在您的设备本机实时分析，不会上传音频。`,
        confirmText: '同意并继续',
        cancelText: '仅看谱听音',
        success(modalRes) {
          if (typeof resolve === 'function') pendingResolvers.delete(resolve);
          try {
            if (modalRes && modalRes.confirm) {
              resolve({ event: 'agree', buttonId: 'privacy-agree-btn' });
            } else {
              resolve({ event: 'disagree' });
            }
          } catch (_) { /* ignore */ }
        },
        fail() {
          if (typeof resolve === 'function') pendingResolvers.delete(resolve);
          try { resolve({ event: 'disagree' }); } catch (_) { /* ignore */ }
        },
      });
      return;
    }
    if (typeof resolve === 'function') pendingResolvers.delete(resolve);
    try { resolve({ event: 'disagree' }); } catch (_) { /* ignore */ }
  });
  return true;
}

/**
 * 可选：注册自定义隐私弹窗处理器（接收 `(done, eventInfo, contractName)`）。
 */
function setPrivacyAuthorizationHandler(handler) {
  customPromptHandler = typeof handler === 'function' ? handler : null;
  registeredWx = null;
}

/**
 * 主动向微信核验隐私授权状态，并在需要时触发隐私同意流程。
 * 永不抛异常：任何拒绝或接口失败均安全降级为 `{ agreed: false, mode: 'listen_only', reason }`。
 * @returns {Promise<{ agreed: boolean, mode: 'full' | 'listen_only', reason: string, contractName?: string }>}
 */
function ensurePrivacyConsent(options = {}) {
  const host = options.wx || (typeof wx !== 'undefined' ? wx : null);
  if (!host || typeof host.getPrivacySetting !== 'function') {
    return Promise.resolve({ agreed: true, mode: 'full', reason: 'privacy_api_unavailable' });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    try {
      host.getPrivacySetting({
        success(res) {
          const contractName = (res && res.privacyContractName) || '';
          if (!res || res.needAuthorization === false) {
            if (options.checkRecordPermission) {
              checkMicPermission(host, finish, 'already_authorized', contractName);
            } else {
              finish({ agreed: true, mode: 'full', reason: 'already_authorized', contractName });
            }
            return;
          }

          if (typeof host.requirePrivacyAuthorize !== 'function') {
            finish({ agreed: false, mode: 'listen_only', reason: 'require_privacy_unavailable', contractName });
            return;
          }

          bindPrivacyListener(host, options.onNeedAuthorization, contractName);
          try {
            host.requirePrivacyAuthorize({
              success() {
                if (options.checkRecordPermission) {
                  checkMicPermission(host, finish, 'privacy_agreed', contractName);
                } else {
                  finish({ agreed: true, mode: 'full', reason: 'privacy_agreed', contractName });
                }
              },
              fail(err) {
                const msg = String((err && (err.errMsg || err.message)) || '');
                const declined = !msg || /disagree|deny|denied|cancel|not authorized|fail/i.test(msg);
                finish({
                  agreed: false,
                  mode: 'listen_only',
                  reason: declined ? 'privacy_declined' : 'privacy_authorize_failed',
                  contractName,
                });
              },
            });
          } catch (_) {
            finish({ agreed: false, mode: 'listen_only', reason: 'privacy_authorize_failed', contractName });
          }
        },
        fail() {
          finish({ agreed: false, mode: 'listen_only', reason: 'privacy_setting_failed' });
        },
      });
    } catch (_) {
      finish({ agreed: false, mode: 'listen_only', reason: 'privacy_setting_failed' });
    }
  });
}

function checkMicPermission(host, finish, agreedReason, contractName) {
  if (typeof host.authorize !== 'function') {
    finish({ agreed: false, mode: 'listen_only', reason: 'mic_api_unavailable', contractName });
    return;
  }
  try {
    host.authorize({
      scope: 'scope.record',
      success() {
        finish({ agreed: true, mode: 'full', reason: agreedReason, contractName });
      },
      fail() {
        finish({ agreed: false, mode: 'listen_only', reason: 'mic_permission_denied', contractName });
      },
    });
  } catch (_) {
    finish({ agreed: false, mode: 'listen_only', reason: 'mic_permission_denied', contractName });
  }
}

function openPrivacyContract(options = {}) {
  const host = options.wx || (typeof wx !== 'undefined' ? wx : null);
  if (!host || typeof host.openPrivacyContract !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      host.openPrivacyContract({
        success: () => resolve(true),
        fail: () => resolve(false),
      });
    } catch (_) {
      resolve(false);
    }
  });
}

module.exports = {
  ensurePrivacyConsent,
  setPrivacyAuthorizationHandler,
  resolveAllPending,
  openPrivacyContract,
};
