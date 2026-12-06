/**
 * 小程序热更新管理：安全封装 wx.getUpdateManager()，在录音、校准、导入、校对期间延迟重启提示，
 * 待所有忙碌任务结束后再通过 wx.showModal 询问用户是否立即更新，避免打断练唱或识谱。
 */

const activeBusyTasks = new Set();
let pendingUpdate = false;
let promptInFlight = false;
let boundManager = null;
let boundHost = null;
let customPrompt = null;

function resolveHost(options) {
  if (options && options.wx) return options.wx;
  if (boundHost) return boundHost;
  return typeof wx !== 'undefined' ? wx : null;
}

function isBusy() {
  return activeBusyTasks.size > 0;
}

function getBusyTasks() {
  return Array.from(activeBusyTasks);
}

function setBusyTask(name) {
  if (typeof name !== 'string' || !name.trim()) return false;
  activeBusyTasks.add(name.trim());
  return true;
}

function maybeApplyDeferredUpdate(options = {}) {
  if (!pendingUpdate || isBusy() || promptInFlight) return false;
  const manager = boundManager;
  if (!manager || typeof manager.applyUpdate !== 'function') return false;

  const host = resolveHost(options);
  const promptFn = typeof options.onPrompt === 'function' ? options.onPrompt : customPrompt;

  if (typeof promptFn === 'function') {
    promptInFlight = true;
    try {
      const result = promptFn((confirmed) => {
        promptInFlight = false;
        pendingUpdate = false;
        if (confirmed) {
          manager.applyUpdate();
        }
      });
      if (result && typeof result.then === 'function') {
        result.then((confirmed) => {
          if (!promptInFlight) return;
          promptInFlight = false;
          pendingUpdate = false;
          if (confirmed) manager.applyUpdate();
        }).catch(() => {
          promptInFlight = false;
        });
      }
      return true;
    } catch (_) {
      promptInFlight = false;
      return false;
    }
  }

  if (!host || typeof host.showModal !== 'function') {
    return false;
  }

  promptInFlight = true;
  try {
    host.showModal({
      title: '发现新版本',
      content: '新版本已准备好，是否立即重启更新？',
      confirmText: '立即更新',
      cancelText: '稍后再说',
      success(res) {
        promptInFlight = false;
        pendingUpdate = false;
        if (res && res.confirm) {
          manager.applyUpdate();
        }
      },
      fail() {
        promptInFlight = false;
      },
    });
    return true;
  } catch (_) {
    promptInFlight = false;
    return false;
  }
}

function clearBusyTask(name, options = {}) {
  if (typeof name === 'string' && name.trim()) {
    activeBusyTasks.delete(name.trim());
  }
  if (!isBusy() && pendingUpdate) {
    maybeApplyDeferredUpdate(options);
  }
  return !isBusy();
}

function initUpdater(options = {}) {
  const host = options && options.wx ? options.wx : (typeof wx !== 'undefined' ? wx : null);
  boundHost = host;
  if (typeof options.onPrompt === 'function') {
    customPrompt = options.onPrompt;
  }

  if (!host || typeof host.getUpdateManager !== 'function') {
    return null;
  }

  let manager = null;
  try {
    manager = host.getUpdateManager();
  } catch (_) {
    return null;
  }
  if (!manager) return null;
  if (manager === boundManager) return manager;

  boundManager = manager;

  if (typeof manager.onCheckForUpdate === 'function') {
    try {
      manager.onCheckForUpdate(() => {});
    } catch (_) {
      /* 忽略更新检查回调注册异常 */
    }
  }

  if (typeof manager.onUpdateReady === 'function') {
    try {
      manager.onUpdateReady(() => {
        pendingUpdate = true;
        maybeApplyDeferredUpdate({ wx: host, onPrompt: customPrompt });
      });
    } catch (_) {
      /* 忽略更新就绪回调注册异常 */
    }
  }

  if (typeof manager.onUpdateFailed === 'function') {
    try {
      manager.onUpdateFailed(() => {});
    } catch (_) {
      /* 更新失败保持静默，不弹出打断提示 */
    }
  }

  return manager;
}

function getUpdaterState() {
  return {
    initialized: !!boundManager,
    pendingUpdate,
    promptInFlight,
    busy: isBusy(),
    busyTasks: getBusyTasks(),
  };
}

function resetUpdaterForTests() {
  activeBusyTasks.clear();
  pendingUpdate = false;
  promptInFlight = false;
  boundManager = null;
  boundHost = null;
  customPrompt = null;
}

module.exports = {
  initUpdater,
  setBusyTask,
  clearBusyTask,
  isBusy,
  getBusyTasks,
  maybeApplyDeferredUpdate,
  getUpdaterState,
  resetUpdaterForTests,
};
