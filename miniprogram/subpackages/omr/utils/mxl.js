/**
 * 安全流式 MXL（压缩 MusicXML）解包与 container.xml 解析器（纯 JS、零 wx 依赖、node 可测）。
 *
 * 强制安全边界：
 * - 压缩体与解压总字节上限 <= 10 MiB（在 fflate Unzip.ondata 流式回调内逐块计数，超限立即 terminate()）
 * - ZIP 条目数上限 <= 64（含目录与重复名检测）
 * - 压缩比防炸弹护栏（累计输出 > 512 KiB 后限制压缩比 <= 100x）
 * - 路径穿越防护（拒绝 ..、前导 /、反斜杠 \、控制字符/NUL、Windows 盘符）
 * - 墙钟超时预算（<= 5000 ms）
 * - META-INF/container.xml 与根谱面均经 XXE 加固后的 parseXml / <!ENTITY 校验
 */

const { Unzip, UnzipInflate } = require('../../../vendor/inflate.js');
const { parseXml } = require('../../../vendor/score.js');

const MIB = 1024 * 1024;
const DEFAULT_MAX_COMPRESSED_BYTES = 10 * MIB;
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 10 * MIB;
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_COMPRESSION_RATIO = 100;
const DEFAULT_RATIO_CHECK_MIN_BYTES = 512 * 1024;
const DEFAULT_MAX_DURATION_MS = 5000;
const STREAM_CHUNK_BYTES = 2048;

const MUSICXML_MEDIA_TYPE = 'application/vnd.recordare.musicxml+xml';

function mxlError(code, message, cause) {
  return Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });
}

function asUint8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw mxlError('MXL_INVALID', 'MXL 输入必须是二进制字节数组');
}

function validateEntryPath(rawPath, options) {
  const allowDirectory = Boolean(options && options.allowDirectory);
  if (typeof rawPath !== 'string' || !rawPath) {
    throw mxlError('MXL_UNSAFE_PATH', 'MXL 包含空路径条目');
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw mxlError('MXL_UNSAFE_PATH', 'MXL 包含非法控制字符路径');
  }
  if (rawPath.includes('\\')) {
    throw mxlError('MXL_UNSAFE_PATH', 'MXL 路径不允许反斜杠: ' + rawPath);
  }
  if (rawPath.startsWith('/')) {
    throw mxlError('MXL_UNSAFE_PATH', 'MXL 路径不允许绝对路径: ' + rawPath);
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    throw mxlError('MXL_UNSAFE_PATH', 'MXL 路径不允许盘符前缀: ' + rawPath);
  }
  const isDir = rawPath.endsWith('/');
  if (isDir && !allowDirectory) {
    throw mxlError('MXL_UNSAFE_PATH', 'MXL 根谱面路径不能是目录: ' + rawPath);
  }
  const trimmed = isDir ? rawPath.slice(0, -1) : rawPath;
  if (!trimmed) {
    throw mxlError('MXL_UNSAFE_PATH', 'MXL 包含非法目录路径');
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw mxlError('MXL_UNSAFE_PATH', 'MXL 路径存在非法片段或路径穿越: ' + rawPath);
    }
  }
  return { path: rawPath, isDir };
}

function decodeUtf8Xml(bytes, label) {
  if (!bytes || !bytes.length) {
    throw mxlError('MXL_INVALID_XML', label + ' 内容为空');
  }
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    throw mxlError('MXL_INVALID_XML', label + ' 使用了不支持的 UTF-16 编码，请导出 UTF-8 MXL');
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (err) {
    try {
      text = new TextDecoder().decode(bytes);
    } catch (e2) {
      throw mxlError('MXL_INVALID_XML', label + ' 不是有效的 UTF-8 文本', e2);
    }
  }
  if (text.indexOf('\0') >= 0) {
    throw mxlError('MXL_INVALID_XML', label + ' 包含非法空字符');
  }
  return text;
}

function unzipMxlEntries(inputBytes, options) {
  const opts = options || {};
  const bytes = asUint8(inputBytes);
  const maxCompressedBytes = opts.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES;
  const maxUncompressedBytes = opts.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxRatio = opts.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;
  const ratioMinBytes = opts.ratioCheckMinBytes ?? DEFAULT_RATIO_CHECK_MIN_BYTES;
  const maxDurationMs = opts.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
  const chunkSize = opts.streamChunkBytes ?? STREAM_CHUNK_BYTES;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;

  if (bytes.length < 22) {
    throw mxlError('MXL_INVALID', '不是有效的 MXL/ZIP 文件（文件过短）');
  }
  if (bytes.length > maxCompressedBytes) {
    throw mxlError('MXL_TOO_LARGE', 'MXL 压缩文件超过上限（' + maxCompressedBytes + ' 字节）');
  }
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || (bytes[2] !== 0x03 && bytes[2] !== 0x05)) {
    throw mxlError('MXL_INVALID', '不是有效的 MXL/ZIP 文件（缺少 PK 文件头）');
  }

  const startedAt = now();
  const entries = new Map();
  const seenNames = new Set();
  const pendingFiles = new Set();
  let entryCount = 0;
  let totalUncompressed = 0;
  let compressedConsumed = 0;

  const unzip = new Unzip((file) => {
    entryCount += 1;
    if (entryCount > maxEntries) {
      throw mxlError('MXL_TOO_MANY_ENTRIES', 'MXL 内文件条目过多（超过 ' + maxEntries + ' 个）');
    }

    const { path: entryPath, isDir } = validateEntryPath(file.name, { allowDirectory: true });
    if (seenNames.has(entryPath)) {
      throw mxlError('MXL_DUPLICATE_ENTRY', 'MXL 包含重复文件路径: ' + entryPath);
    }
    seenNames.add(entryPath);

    if (isDir) return;

    if (Number.isFinite(file.originalSize) && file.originalSize > maxUncompressedBytes) {
      throw mxlError('MXL_SIZE_LIMIT', 'MXL 声明的解压大小超过上限（' + maxUncompressedBytes + ' 字节）');
    }

    let entryBytes = 0;
    const chunks = [];
    pendingFiles.add(entryPath);

    file.ondata = (err, chunk, final) => {
      if (err) {
        file.terminate();
        if (err.code) throw err;
        throw mxlError('MXL_CORRUPT', 'MXL 解压失败（' + entryPath + '）: ' + (err.message || err), err);
      }
      if (now() - startedAt > maxDurationMs) {
        file.terminate();
        throw mxlError('MXL_TIMEOUT', 'MXL 解压超时（超过 ' + maxDurationMs + ' ms）');
      }
      if (chunk && chunk.length) {
        entryBytes += chunk.length;
        totalUncompressed += chunk.length;

        if (totalUncompressed > maxUncompressedBytes || entryBytes > maxUncompressedBytes) {
          file.terminate();
          throw mxlError('MXL_SIZE_LIMIT', 'MXL 解压后总大小超过上限（' + maxUncompressedBytes + ' 字节）');
        }
        if (totalUncompressed > ratioMinBytes) {
          const overallRatio = totalUncompressed / Math.max(1, compressedConsumed);
          if (overallRatio > maxRatio) {
            file.terminate();
            throw mxlError('MXL_RATIO_LIMIT', 'MXL 压缩比异常（疑似 Zip 炸弹）');
          }
          if (Number.isFinite(file.size) && file.size > 0 && entryBytes > ratioMinBytes) {
            if ((entryBytes / file.size) > maxRatio) {
              file.terminate();
              throw mxlError('MXL_RATIO_LIMIT', 'MXL 单条目压缩比异常（疑似 Zip 炸弹）');
            }
          }
        }
        chunks.push(chunk);
      }

      if (final) {
        const merged = new Uint8Array(entryBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.length;
        }
        entries.set(entryPath, merged);
        pendingFiles.delete(entryPath);
      }
    };

    file.start();
  });

  unzip.register(UnzipInflate);

  for (let at = 0; at < bytes.length; at += chunkSize) {
    if (now() - startedAt > maxDurationMs) {
      throw mxlError('MXL_TIMEOUT', 'MXL 解压超时（超过 ' + maxDurationMs + ' ms）');
    }
    const end = Math.min(bytes.length, at + chunkSize);
    compressedConsumed = end;
    try {
      unzip.push(bytes.subarray(at, end), end >= bytes.length);
    } catch (err) {
      if (err && err.code) throw err;
      throw mxlError('MXL_CORRUPT', 'MXL 文件损坏或不支持的压缩格式: ' + (err.message || err), err);
    }
  }

  if (pendingFiles.size > 0) {
    throw mxlError('MXL_CORRUPT', 'MXL 文件不完整（存在未结束的条目）');
  }

  return { entries, entryCount, totalBytes: totalUncompressed };
}

function findEntryKey(entries, targetPath) {
  if (entries.has(targetPath)) return targetPath;
  const lower = targetPath.toLowerCase();
  for (const key of entries.keys()) {
    if (key.toLowerCase() === lower) return key;
  }
  return null;
}

function resolveContainerRootPath(containerXml) {
  if (/<!\s*(?:ENTITY|DOCTYPE)\b/i.test(containerXml)) {
    throw mxlError('MXL_XXE_FORBIDDEN', '不安全的 container.xml：禁止使用 <!DOCTYPE> 或 <!ENTITY>');
  }
  let doc;
  try {
    doc = parseXml(containerXml);
  } catch (err) {
    throw mxlError('MXL_INVALID_CONTAINER', 'META-INF/container.xml 解析失败: ' + (err.message || err), err);
  }
  const root = doc.documentElement;
  if (!root || root.tagName !== 'container') {
    throw mxlError('MXL_INVALID_CONTAINER', 'META-INF/container.xml 缺少 <container> 根节点');
  }

  const rootfilesEl = root.children.find((el) => el.tagName === 'rootfiles');
  const rootfileEls = rootfilesEl
    ? rootfilesEl.children.filter((el) => el.tagName === 'rootfile')
    : root.getElementsByTagName('rootfile');

  const candidates = [];
  for (const el of rootfileEls) {
    const fullPath = (el.getAttribute('full-path') || '').trim();
    const mediaType = (el.getAttribute('media-type') || '').trim().toLowerCase();
    if (!fullPath) continue;
    validateEntryPath(fullPath, { allowDirectory: false });
    candidates.push({ fullPath, mediaType });
  }

  if (!candidates.length) {
    throw mxlError('MXL_INVALID_CONTAINER', 'META-INF/container.xml 未声明有效的 <rootfile full-path>');
  }

  const preferred =
    candidates.find((c) => c.mediaType === MUSICXML_MEDIA_TYPE) ||
    candidates.find((c) => (!c.mediaType || c.mediaType === 'application/xml' || c.mediaType === 'text/xml') && /\.(?:musicxml|xml)$/i.test(c.fullPath)) ||
    candidates.find((c) => /\.(?:musicxml|xml)$/i.test(c.fullPath));

  if (!preferred) {
    throw mxlError('MXL_INVALID_CONTAINER', 'META-INF/container.xml 未找到 MusicXML 根文件');
  }
  return preferred.fullPath;
}

function readMxlScoreXml(inputBytes, options) {
  const { entries, entryCount, totalBytes } = unzipMxlEntries(inputBytes, options);
  const containerKey = findEntryKey(entries, 'META-INF/container.xml');
  if (!containerKey) {
    throw mxlError('MXL_NO_CONTAINER', 'MXL 缺少 META-INF/container.xml');
  }
  const containerXml = decodeUtf8Xml(entries.get(containerKey), 'META-INF/container.xml');
  const declaredPath = resolveContainerRootPath(containerXml);
  const rootKey = findEntryKey(entries, declaredPath);
  if (!rootKey) {
    throw mxlError('MXL_MISSING_ROOTFILE', 'MXL 缺少 container.xml 指向的谱面文件: ' + declaredPath);
  }

  const xml = decodeUtf8Xml(entries.get(rootKey), rootKey);
  if (/<!\s*ENTITY\b/i.test(xml)) {
    throw mxlError('MXL_XXE_FORBIDDEN', '不安全的 MusicXML：禁止使用 <!ENTITY> 声明');
  }

  return {
    xml,
    rootPath: rootKey,
    entryCount,
    totalBytes,
  };
}

module.exports = {
  DEFAULT_MAX_COMPRESSED_BYTES,
  DEFAULT_MAX_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_COMPRESSION_RATIO,
  DEFAULT_RATIO_CHECK_MIN_BYTES,
  DEFAULT_MAX_DURATION_MS,
  validateEntryPath,
  unzipMxlEntries,
  resolveContainerRootPath,
  readMxlScoreXml,
};
