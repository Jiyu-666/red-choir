/**
 * 分包内 MXL 导入入口（subpackages/omr）：
 * 安全流式解压 .mxl → 解析 META-INF/container.xml → 经 XXE 加固后的 songFromMusicXml 转为歌曲模型。
 */
const { readMxlScoreXml } = require('./utils/mxl.js');
const { songFromMusicXml } = require('../../utils/songmodel.js');

function importMxlBytes(bytes, options) {
  const opts = options || {};
  const unpacked = readMxlScoreXml(bytes, opts);
  const model = songFromMusicXml(unpacked.xml, {
    fallbackTitle: opts.fallbackTitle,
    source: 'musicxml',
    allowTempoReview: opts.allowTempoReview !== false,
  });
  return {
    model,
    rootPath: unpacked.rootPath,
    entryCount: unpacked.entryCount,
    totalBytes: unpacked.totalBytes,
  };
}

module.exports = { importMxlBytes, readMxlScoreXml };
