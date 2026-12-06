const modules = new Map();

function isWeChat() {
  return typeof wx !== 'undefined' && typeof require.async === 'function';
}

function getSync(cacheKey, segments, baseDir) {
  if (isWeChat()) return modules.get(cacheKey) ?? null;
  const path = module.require('path');
  const resolved = path.resolve(baseDir || path.dirname(__dirname), ...segments);
  return module.require(resolved);
}

function loadAsync(cacheKey, wechatAsyncLoader, segments, baseDir) {
  if (!isWeChat()) return Promise.resolve(getSync(cacheKey, segments, baseDir));
  if (modules.has(cacheKey)) return Promise.resolve(modules.get(cacheKey));
  return Promise.resolve().then(wechatAsyncLoader).then((loaded) => {
    modules.set(cacheKey, loaded);
    return loaded;
  });
}

module.exports = { getSync, loadAsync };
