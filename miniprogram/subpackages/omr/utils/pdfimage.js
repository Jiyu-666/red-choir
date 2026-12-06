/**
 * 扫描版 PDF 页图提取（纯逻辑、node 可测、零 wx 依赖）。
 *
 * 目标与边界：
 * - 支持：每页内嵌位图的扫描/拍照版 PDF——DCTDecode（JPEG）原样取出；
 *   FlateDecode 的 8 位灰度 / 8 位 RGB / 1 位灰度按需单页解码或重编码为 PNG。
 * - 内存安全：inspectPdfPages 只索引页树与图像元信息，不解压任何图像流；
 *   decodePagePixels / extractPageImage 只按需解压请求的那一页。
 * - 支持增量更新（同号对象后定义覆盖前定义）与 /Catalog -> /Pages -> /Kids 页序继承；
 *   无页树结构的合成 PDF 自动回退为对象出现顺序。
 * - 不支持并如实报错：加密 PDF、矢量谱面 PDF（无可用图片页）、CCITT/JPX/JBIG2 压缩、
 *   Indexed/CMYK 色彩空间、Predictor、16 位深。
 * - SMask / Mask 引用的图片对象是透明通道，不算页图，自动排除。
 */
const { unzlibSync } = require('../../../vendor/inflate.js');

const MAX_PDF_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_PDF_STREAM_BYTES = 4 * 1024 * 1024;

function boundedUnzlib(slice, maxBytes, overflowError) {
  const cap = Math.max(1, Math.min(MAX_PDF_IMAGE_BYTES, Math.floor(maxBytes)));
  const raw = unzlibSync(slice, { out: new Uint8Array(cap + 1) });
  if (raw.length > cap) {
    throw typeof overflowError === 'function' ? overflowError(raw.length, cap) : pdfError('PDF_NO_IMAGE', '解压数据超出安全上限');
  }
  return raw;
}

/* ---------------- 字节与 latin1 工具 ---------------- */

function toLatin1(bytes) {
  let out = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return out;
}

function pdfError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function asUint8(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/* ---------------- 对象与流跳过索引（后定义覆盖前定义） ---------------- */

function dictNum(dict, key) {
  const m = dict.match(new RegExp('/' + key + '\\s+(-?\\d+)'));
  return m ? Number(m[1]) : null;
}

function directLengthOf(dict) {
  if (/\/Length\s+\d+\s+\d+\s+R\b/.test(dict)) return null;
  const m = dict.match(/\/Length\s+(\d+)\b/);
  return m ? Number(m[1]) : null;
}

/**
 * 扫描单个对象体字典区，跳过 PDF 字面串 (...)、十六进制串 <...>、注释 %... 与名称 /...，
 * 返回真正的 stream 或 endobj 位置。
 */
function scanObjectBodyBoundary(text, bodyStart) {
  let i = bodyStart;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '(') {
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        const c = text[i];
        if (c === '\\') {
          i += 2;
        } else if (c === '(') {
          depth++;
          i++;
        } else if (c === ')') {
          depth--;
          i++;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === '<') {
      if (i + 1 < n && text[i + 1] === '<') {
        i += 2;
        continue;
      }
      i++;
      while (i < n && text[i] !== '>') i++;
      if (i < n) i++;
      continue;
    }
    if (ch === '%') {
      while (i < n && text[i] !== '\r' && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/') {
      i++;
      while (i < n && !/[\s()<>[\]{}/%]/.test(text[i])) i++;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      const prev = i > bodyStart ? text[i - 1] : ' ';
      const isStart = i === bodyStart || /[\s()<>[\]{}/%]/.test(prev);
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(text[j])) j++;
      if (isStart) {
        const word = text.slice(i, j);
        if (word === 'stream') return { streamIndex: i, endobjPos: -1 };
        if (word === 'endobj') return { streamIndex: -1, endobjPos: i };
      }
      i = j;
      continue;
    }
    i++;
  }
  return { streamIndex: -1, endobjPos: -1 };
}

/**
 * 扫描全部 PDF 间接对象，遇到 stream 时跳过整个二进制流区间，
 * 避免图像字节中的伪 "N 0 obj" 污染索引；同号对象按最后一次定义覆盖（支持增量更新）。
 */
function indexObjectsPass(bytes, text, knownLengths) {
  const objMap = new Map();
  const objRe = /(?:^|[\r\n\t ])(\d+)[\x20\t]+(\d+)[\x20\t]+obj\b/g;
  let pos = 0;

  while (pos < text.length) {
    objRe.lastIndex = pos;
    const m = objRe.exec(text);
    if (!m) break;

    const num = Number(m[1]);
    const gen = Number(m[2]);
    const bodyStart = m.index + m[0].length;

    const { streamIndex, endobjPos } = scanObjectBodyBoundary(text, bodyStart);

    if (streamIndex >= 0) {
      const dictEnd = streamIndex;
      const dict = text.slice(bodyStart, dictEnd);
      let dataStart = streamIndex + 6; // 'stream'.length
      if (text[dataStart] === '\r') dataStart += 1;
      if (text[dataStart] === '\n') dataStart += 1;

      let candidateLen = directLengthOf(dict);
      if (candidateLen === null && knownLengths && knownLengths.has(num)) {
        candidateLen = knownLengths.get(num);
      } else if (candidateLen === null) {
        const resolved = resolveLength(objMap, dict);
        if (resolved >= 0) candidateLen = resolved;
      }
      let streamEnd = -1;
      let nextSearchFrom = dataStart;

      if (candidateLen !== null && candidateLen >= 0 && dataStart + candidateLen <= bytes.length) {
        const probeEnd = text.indexOf('endstream', Math.max(dataStart, dataStart + candidateLen - 2));
        if (probeEnd < 0 || probeEnd <= dataStart + candidateLen + 16) {
          streamEnd = dataStart + candidateLen;
          nextSearchFrom = probeEnd >= 0 ? probeEnd + 9 : streamEnd;
        }
      }
      if (streamEnd < 0) {
        let endBySearch = -1;
        let firstEndstream = -1;
        let searchPos = dataStart;
        while (searchPos < text.length) {
          const hit = text.indexOf('endstream', searchPos);
          if (hit < 0) break;
          if (firstEndstream < 0) firstEndstream = hit;
          if (/^[\r\n\t ]*endobj\b/.test(text.slice(hit + 9, hit + 32))) {
            endBySearch = hit;
            break;
          }
          searchPos = hit + 9;
        }
        if (endBySearch < 0) endBySearch = firstEndstream;
        if (endBySearch >= 0) {
          streamEnd = endBySearch;
          while (streamEnd > dataStart && (bytes[streamEnd - 1] === 13 || bytes[streamEnd - 1] === 10 || bytes[streamEnd - 1] === 32)) {
            streamEnd--;
          }
          nextSearchFrom = endBySearch + 9;
        } else {
          streamEnd = bytes.length;
          nextSearchFrom = text.length;
        }
      }

      const endObjAfter = text.indexOf('endobj', nextSearchFrom);
      const bodyEnd = endObjAfter >= 0 ? endObjAfter : nextSearchFrom;
      objMap.set(num, {
        num,
        gen,
        bodyStart,
        bodyEnd,
        dictEnd,
        dict,
        hasStream: true,
        streamStart: dataStart,
        streamEnd,
      });
      pos = endObjAfter >= 0 ? endObjAfter + 6 : nextSearchFrom;
    } else {
      const bodyEnd = endobjPos >= 0 ? endobjPos : text.length;
      const dict = text.slice(bodyStart, bodyEnd);
      objMap.set(num, {
        num,
        gen,
        bodyStart,
        bodyEnd,
        dictEnd: bodyEnd,
        dict,
        hasStream: false,
        streamStart: -1,
        streamEnd: -1,
      });
      pos = endobjPos >= 0 ? endobjPos + 6 : text.length;
    }
  }

  return objMap;
}

function unpackObjStreams(bytes, objMap) {
  const entries = [...objMap.values()].sort((a, b) => a.bodyStart - b.bodyStart);
  for (const entry of entries) {
    if (!entry.hasStream || !/\/Type\s*\/ObjStm(?![A-Za-z0-9_])/.test(entry.dict)) continue;
    const count = dictNum(entry.dict, 'N');
    const first = dictNum(entry.dict, 'First');
    if (!Number.isInteger(count) || count <= 0 || !Number.isInteger(first) || first < 0) continue;
    const end = resolveStreamEnd(bytes, objMap, entry);
    if (end <= entry.streamStart) continue;
    const slice = bytes.subarray(entry.streamStart, end);
    const filter = filterOf(entry.dict);
    let decoded;
    try {
      if (filter === '/FlateDecode') {
        if (hasPredictor(objMap, entry.dict)) continue;
        decoded = boundedUnzlib(slice, MAX_PDF_STREAM_BYTES);
      } else if (!filter) {
        decoded = slice;
      } else {
        continue;
      }
    } catch (err) {
      continue;
    }
    if (first > decoded.length) continue;
    const stmText = toLatin1(decoded);
    const headerTokens = stmText.slice(0, first).trim().split(/\s+/);
    if (headerTokens.length < count * 2) continue;
    const pairs = [];
    let valid = true;
    for (let k = 0; k < count; k++) {
      const objNum = Number(headerTokens[k * 2]);
      const offset = Number(headerTokens[k * 2 + 1]);
      if (!Number.isInteger(objNum) || objNum <= 0 || !Number.isFinite(offset) || offset < 0) {
        valid = false;
        break;
      }
      pairs.push({ objNum, offset });
    }
    if (!valid) continue;
    const byOffset = pairs.slice().sort((a, b) => a.offset - b.offset);
    const rangeByObj = new Map();
    for (let k = 0; k < byOffset.length; k++) {
      const startOff = first + byOffset[k].offset;
      const endOff = k + 1 < byOffset.length ? first + byOffset[k + 1].offset : stmText.length;
      rangeByObj.set(byOffset[k].objNum, [startOff, Math.max(startOff, endOff)]);
    }
    for (const p of pairs) {
      const range = rangeByObj.get(p.objNum);
      if (!range || range[0] >= stmText.length) continue;
      const body = stmText.slice(range[0], Math.min(stmText.length, range[1]));
      const prev = objMap.get(p.objNum);
      if (!prev || entry.bodyStart > prev.bodyStart) {
        objMap.set(p.objNum, {
          num: p.objNum,
          gen: 0,
          bodyStart: entry.bodyStart,
          bodyEnd: entry.bodyEnd,
          dictEnd: entry.bodyEnd,
          dict: body,
          hasStream: false,
          streamStart: -1,
          streamEnd: -1,
          fromObjStm: entry.num,
        });
      }
    }
  }
}

function indexObjects(bytes, text) {
  const firstPass = indexObjectsPass(bytes, text, null);
  const knownLengths = new Map();
  let needsSecondPass = false;
  for (const entry of firstPass.values()) {
    if (!entry.hasStream || directLengthOf(entry.dict) !== null) continue;
    const len = resolveLength(firstPass, entry.dict);
    if (len >= 0 && entry.streamStart + len <= bytes.length) {
      knownLengths.set(entry.num, len);
      if (entry.streamStart + len > entry.streamEnd + 16) {
        needsSecondPass = true;
      }
    }
  }
  const objMap = needsSecondPass ? indexObjectsPass(bytes, text, knownLengths) : firstPass;
  unpackObjStreams(bytes, objMap);
  return objMap;
}

function objectBody(objMap, objNum) {
  const entry = objMap.get(objNum);
  return entry ? entry.dict : null;
}

/** 解析 /Length：直接数值或间接引用（"N 0 R"），失败返回 -1。 */
function resolveLength(objMap, dict) {
  const m = dict.match(/\/Length\s+(\d+)(?:\s+\d+\s+R)?/);
  if (!m) return -1;
  if (!/\/Length\s+\d+\s+\d+\s+R\b/.test(dict)) return Number(m[1]);
  const body = objectBody(objMap, Number(m[1]));
  if (!body) return -1;
  const n = body.match(/-?\d+/);
  return n ? Number(n[0]) : -1;
}

/** 色彩空间 → 分量数（1 灰 / 3 RGB / 4 CMYK / 0 未知或索引色）。 */
function colorComponents(objMap, dict) {
  if (/\/ColorSpace\s*\/DeviceGray\b/.test(dict)) return 1;
  if (/\/ColorSpace\s*\/DeviceRGB\b/.test(dict)) return 3;
  if (/\/ColorSpace\s*\/DeviceCMYK\b/.test(dict)) return 4;
  if (/\/ColorSpace\s*\/CalGray\b/.test(dict)) return 1;
  if (/\/ColorSpace\s*\/CalRGB\b/.test(dict)) return 3;
  const icc = dict.match(/\/ColorSpace\s*\[\s*\/ICCBased\s+(\d+)\s+\d+\s+R\s*\]/);
  if (icc) {
    const body = objectBody(objMap, Number(icc[1]));
    const n = body ? dictNum(body, 'N') : null;
    if (n === 1) return 1;
    if (n === 3) return 3;
    if (n === 4) return 4;
  }
  return 0;
}

/** DecodeParms（内联、间接、数组或嵌套引用）里是否带 Predictor ≥ 2。 */
function hasPredictor(objMap, dict) {
  const MAX_DEPTH = 16;
  const visited = new Set();
  const hasDirectPredictor = (block) => {
    if (!block) return false;
    const m = block.match(/\/Predictor\s+(\d+)/);
    return !!(m && Number(m[1]) >= 2);
  };
  const checkDecodeParmsBlock = (block, depth) => {
    if (!block || depth > MAX_DEPTH) return false;
    if (hasDirectPredictor(block)) return true;
    const refRe = /(\d+)\s+\d+\s+R\b/g;
    let rm;
    while ((rm = refRe.exec(block)) !== null) {
      const refNum = Number(rm[1]);
      if (visited.has(refNum)) continue;
      visited.add(refNum);
      if (checkDecodeParmsBlock(objectBody(objMap, refNum), depth + 1)) return true;
    }
    return false;
  };
  const sub = extractSubDict(dict, 'DecodeParms');
  if (sub) {
    if (sub.inline !== null) {
      if (checkDecodeParmsBlock(sub.inline, 1)) return true;
    } else if (!visited.has(sub.ref)) {
      visited.add(sub.ref);
      if (checkDecodeParmsBlock(objectBody(objMap, sub.ref), 1)) return true;
    }
  }
  const arr = dict.match(/\/DecodeParms\s*\[([\s\S]*?)\]/);
  if (arr && checkDecodeParmsBlock(arr[1], 1)) return true;
  const ref = dict.match(/\/DecodeParms\s+(\d+)\s+\d+\s+R\b/);
  if (ref) {
    const refNum = Number(ref[1]);
    if (!visited.has(refNum)) {
      visited.add(refNum);
      if (checkDecodeParmsBlock(objectBody(objMap, refNum), 1)) return true;
    }
  }
  return hasDirectPredictor(dict);
}

/** /Filter：单个名称返回 '/DCTDecode' 等；数组里 0 或 ≥2 个返回 null。 */
function filterOf(dict) {
  const arr = dict.match(/\/Filter\s*\[([^\]]*)\]/);
  if (arr) {
    const names = arr[1].match(/\/\w+/g) || [];
    return names.length === 1 ? names[0] : null;
  }
  const m = dict.match(/\/Filter\s*(\/\w+)/);
  return m ? m[1] : null;
}

/** 被 /SMask 或 /Mask 引用的对象编号集合（透明通道，不是页图）。 */
function referencedMaskObjects(objMap) {
  const out = new Set();
  const re = /\/(?:SMask|Mask)\s+(\d+)\s+\d+\s+R/g;
  for (const entry of objMap.values()) {
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(entry.dict)) !== null) out.add(Number(m[1]));
  }
  return out;
}

/* ---------------- 字典嵌套与页树解析 ---------------- */

/** 提取 dict 中 /Key << ... >> 的内容（支持一层以上括号嵌套，跳过字面串）。 */
function extractSubDict(dict, key) {
  const keyRe = new RegExp('/' + key + '(?![A-Za-z0-9_])\\s*(?:<<|(\\d+)\\s+\\d+\\s+R)');
  const m = keyRe.exec(dict);
  if (!m) return null;
  if (m[1]) return { ref: Number(m[1]), inline: null };
  const start = dict.indexOf('<<', m.index);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < dict.length - 1; i++) {
    if (dict[i] === '(') {
      let p = 1;
      i++;
      while (i < dict.length && p > 0) {
        if (dict[i] === '\\') i += 2;
        else if (dict[i] === '(') { p++; i++; }
        else if (dict[i] === ')') { p--; i++; }
        else i++;
      }
      i--;
      continue;
    }
    if (dict[i] === '<' && dict[i + 1] === '<') { depth++; i++; }
    else if (dict[i] === '>' && dict[i + 1] === '>') {
      depth--;
      i++;
      if (depth === 0) return { ref: null, inline: dict.slice(start, i + 1) };
    }
  }
  return null;
}

function resolveDictBlock(objMap, dict, key) {
  const sub = extractSubDict(dict, key);
  if (!sub) return null;
  if (sub.inline !== null) return sub.inline;
  return objectBody(objMap, sub.ref);
}

function stripDictOuter(dictText) {
  if (!dictText) return '';
  const trimmed = dictText.trim();
  if (trimmed.startsWith('<<') && trimmed.endsWith('>>')) {
    return trimmed.slice(2, -2).trim();
  }
  return trimmed;
}

function mergeResourceDicts(objMap, parentRes, childRes) {
  if (!parentRes) return childRes;
  if (!childRes) return parentRes;
  const keys = ['XObject', 'Font', 'ColorSpace', 'ExtGState', 'Pattern', 'Shading', 'Properties'];
  const parts = [];
  for (const key of keys) {
    const pSub = resolveDictBlock(objMap, parentRes, key);
    const cSub = resolveDictBlock(objMap, childRes, key);
    if (pSub && cSub) {
      parts.push(`/${key} << ${stripDictOuter(pSub)} ${stripDictOuter(cSub)} >>`);
    } else if (cSub) {
      parts.push(`/${key} << ${stripDictOuter(cSub)} >>`);
    } else if (pSub) {
      parts.push(`/${key} << ${stripDictOuter(pSub)} >>`);
    }
  }
  if (!parts.length) return childRes || parentRes;
  return `<< ${parts.join(' ')} >>`;
}

function parseBox(dict, key) {
  const m = dict.match(new RegExp('/' + key + '\\s*\\[\\s*([^\\]]+)\\]'));
  if (!m) return null;
  const nums = m[1].trim().split(/\s+/).map(Number);
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) return null;
  return nums;
}

function parseRefsInArray(dict, key) {
  const m = dict.match(new RegExp('/' + key + '\\s*\\[([\\s\\S]*?)\\]'));
  if (!m) return [];
  const out = [];
  const re = /(\d+)\s+\d+\s+R/g;
  let hit;
  while ((hit = re.exec(m[1])) !== null) out.push(Number(hit[1]));
  return out;
}

function parseXObjects(objMap, pageDict, inheritedRes) {
  const ownRes = resolveDictBlock(objMap, pageDict, 'Resources');
  const resText = mergeResourceDicts(objMap, inheritedRes, ownRes);
  if (!resText) return [];
  const xobjText = resolveDictBlock(objMap, resText, 'XObject');
  if (!xobjText) return [];
  const byName = new Map();
  const re = /\/([A-Za-z0-9_.\-+]+)\s+(\d+)\s+\d+\s+R/g;
  let m;
  while ((m = re.exec(xobjText)) !== null) {
    byName.set(m[1], Number(m[2]));
  }
  return [...byName.entries()].map(([name, objNum]) => ({ name, objNum }));
}

function matMul(a, b) {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function readContentStreamText(bytes, objMap, entry) {
  if (!entry || !entry.hasStream) return '';
  const end = resolveStreamEnd(bytes, objMap, entry);
  if (end <= entry.streamStart) return '';
  const slice = bytes.subarray(entry.streamStart, end);
  const filter = filterOf(entry.dict);
  try {
    if (filter === '/FlateDecode') return toLatin1(boundedUnzlib(slice, MAX_PDF_STREAM_BYTES));
    if (!filter) return toLatin1(slice);
  } catch (err) {
    return '';
  }
  return '';
}

function extractImageCtm(bytes, objMap, pageDict, xobjName, fallbackW, fallbackH, verify = false) {
  const defaultCtm = [fallbackW, 0, 0, fallbackH, 0, 0];
  if (!xobjName) return verify ? null : defaultCtm;
  const refs = [];
  const single = pageDict.match(/\/Contents\s+(\d+)\s+\d+\s+R\b/);
  if (single) refs.push(Number(single[1]));
  else refs.push(...parseRefsInArray(pageDict, 'Contents'));
  if (!refs.length) return verify ? null : defaultCtm;

  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const tokenPattern = /%[^\r\n]*|<<|>>|\(|<[\s\S]*?(?:>|$)|\/?[^\s\x00()<>[\]{}/%]+|[^\s\x00]/g;
  const numberPattern = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
  const operands = [];
  let drawn = null;

  for (const ref of refs) {
    const entry = objMap.get(ref);
    const content = readContentStreamText(bytes, objMap, entry);
    if (verify && !content) return null;
    if (!content) continue;
    tokenPattern.lastIndex = 0;
    let match;
    while ((match = tokenPattern.exec(content)) !== null) {
      const token = match[0];
      if (token[0] === '%') continue;
      if (token === '(') {
        let depth = 1;
        while (tokenPattern.lastIndex < content.length && depth) {
          const character = content[tokenPattern.lastIndex++];
          if (character === '\\') tokenPattern.lastIndex++;
          else if (character === '(') depth++;
          else if (character === ')') depth--;
        }
      }
      if (token === 'BI') {
        if (verify) return null;
        break;
      }
      if (token === 'q') {
        stack.push(ctm);
      } else if (token === 'Q') {
        ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
      } else if (token === 'Do' && operands.length === 1 && operands[0][0] === '/') {
        const name = operands[0].slice(1);
        if (verify) {
          if (drawn || name !== xobjName) return null;
          drawn = ctm;
        } else if (name === xobjName) return ctm;
      } else if (token === 'cm' && operands.length === 6 && operands.every((value) => numberPattern.test(value))) {
        ctm = matMul(ctm, operands.map(Number));
      } else if (numberPattern.test(token) || token[0] === '/') {
        if (operands.length < 7) operands.push(token);
        continue;
      }
      operands.length = 0;
    }
  }
  return verify ? drawn : defaultCtm;
}

function findRootCatalogNum(text, objMap) {
  const trailerRe = /\/Root\s+(\d+)\s+\d+\s+R/g;
  let m;
  let last = null;
  while ((m = trailerRe.exec(text)) !== null) last = Number(m[1]);
  if (last !== null && objMap.has(last)) return last;
  for (const entry of objMap.values()) {
    if (/\/Type\s*\/Catalog\b/.test(entry.dict)) return entry.num;
  }
  return null;
}

/**
 * 沿 /Catalog -> /Pages -> /Kids 解析真实页序与页面几何；
 * 若无页树结构（合成测试 PDF），返回 null 以回退线性对象序。
 */
function resolvePageTree(text, objMap) {
  const catalogNum = findRootCatalogNum(text, objMap);
  if (catalogNum === null) return null;
  const catalogDict = objectBody(objMap, catalogNum);
  if (!catalogDict) return null;
  const pagesRef = catalogDict.match(/\/Pages\s+(\d+)\s+\d+\s+R\b/);
  if (!pagesRef) return null;

  const pagesRootNum = Number(pagesRef[1]);
  const visited = new Set();
  const leaves = [];

  function walk(nodeNum, inherited) {
    if (visited.has(nodeNum)) return;
    visited.add(nodeNum);
    const dict = objectBody(objMap, nodeNum);
    if (!dict) return;

    const mediaBox = parseBox(dict, 'MediaBox') || inherited.mediaBox;
    const cropBox = parseBox(dict, 'CropBox') || inherited.cropBox;
    const rotRaw = dictNum(dict, 'Rotate');
    const rotate = rotRaw !== null ? rotRaw : inherited.rotate;
    const ownResources = resolveDictBlock(objMap, dict, 'Resources');
    const resources = mergeResourceDicts(objMap, inherited.resources, ownResources);

    const kids = parseRefsInArray(dict, 'Kids');
    const isPagesNode = /\/Type\s*\/Pages\b/.test(dict) || kids.length > 0;
    if (isPagesNode) {
      for (const kid of kids) {
        walk(kid, { mediaBox, cropBox, rotate, resources });
      }
      return;
    }

    if (/\/Type\s*\/Page\b/.test(dict) || mediaBox || resources) {
      leaves.push({
        objNum: nodeNum,
        dict,
        mediaBox,
        cropBox,
        rotate: ((rotate % 360) + 360) % 360,
        resources,
      });
    }
  }

  walk(pagesRootNum, { mediaBox: null, cropBox: null, rotate: 0, resources: null });
  return leaves;
}

/* ---------------- 图像流元信息与按页解码 ---------------- */

function hasEndstreamNear(bytes, pos, streamStart) {
  const from = Math.max(streamStart, pos - 2);
  const to = Math.min(bytes.length - 9, pos + 16);
  for (let i = from; i <= to; i++) {
    if (
      bytes[i] === 101 && bytes[i + 1] === 110 && bytes[i + 2] === 100 &&
      bytes[i + 3] === 115 && bytes[i + 4] === 116 && bytes[i + 5] === 114 &&
      bytes[i + 6] === 101 && bytes[i + 7] === 97 && bytes[i + 8] === 109
    ) {
      return true;
    }
  }
  return false;
}

function resolveStreamEnd(bytes, objMap, entry) {
  const len = resolveLength(objMap, entry.dict);
  if (len >= 0 && entry.streamStart + len <= bytes.length) {
    // 若与预先扫描的 streamEnd 相差不大，或精确长度末尾紧跟 endstream，信任精确 /Length
    if (
      entry.streamEnd < 0 ||
      entry.streamStart + len <= entry.streamEnd + 16 ||
      hasEndstreamNear(bytes, entry.streamStart + len, entry.streamStart)
    ) {
      return entry.streamStart + len;
    }
  }
  return entry.streamEnd;
}

function inspectImageEntry(bytes, objMap, entry, masks) {
  if (!entry || !entry.hasStream) return { ok: false, reason: null };
  const dict = entry.dict;
  if (!/\/Image(?![A-Za-z])/.test(dict)) return { ok: false, reason: null };
  if (masks.has(entry.num)) return { ok: false, reason: null };
  if (/\/ImageMask\s+true\b/.test(dict)) return { ok: false, reason: null };

  const width = dictNum(dict, 'Width');
  const height = dictNum(dict, 'Height');
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { ok: false, reason: '图片缺少尺寸' };
  }

  const streamEnd = resolveStreamEnd(bytes, objMap, entry);
  if (streamEnd <= entry.streamStart) return { ok: false, reason: '图片数据为空' };

  const filter = filterOf(dict);
  if (filter === '/DCTDecode') {
    if (bytes[entry.streamStart] !== 0xff || bytes[entry.streamStart + 1] !== 0xd8) {
      return { ok: false, reason: 'JPEG 数据不完整' };
    }
    return {
      ok: true,
      meta: {
        objNum: entry.num,
        width,
        height,
        comps: 3,
        bpc: 8,
        kind: 'jpeg',
        displayKind: 'jpeg',
        filter,
        streamStart: entry.streamStart,
        streamEnd,
      },
    };
  }

  if (filter === '/FlateDecode') {
    const bpc = dictNum(dict, 'BitsPerComponent') || 8;
    const comps = colorComponents(objMap, dict);
    if (hasPredictor(objMap, dict)) return { ok: false, reason: '图片流带 Predictor' };
    if (comps !== 1 && comps !== 3) return { ok: false, reason: '色彩空间不支持（仅灰度/RGB）' };
    if (bpc !== 1 && bpc !== 8) return { ok: false, reason: '位深不支持（仅 1/8 位）' };
    return {
      ok: true,
      meta: {
        objNum: entry.num,
        width,
        height,
        comps,
        bpc,
        kind: 'png',
        displayKind: 'png',
        filter,
        streamStart: entry.streamStart,
        streamEnd,
      },
    };
  }

  return { ok: false, reason: '压缩方式不支持（仅 JPEG / Flate）' };
}

/* ---------------- PNG 重编码（stored zlib，无需压缩器） ---------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function u32be(n) {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

function u16le(n) {
  return new Uint8Array([n & 255, (n >>> 8) & 255]);
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function pngChunk(type, data) {
  const typeBytes = new Uint8Array([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)]);
  const payload = concatBytes([typeBytes, data]);
  return concatBytes([u32be(data.length), payload, u32be(crc32(payload))]);
}

/** zlib 流（stored 块）：0x78 0x01 + 65535 字节分块的原样数据 + adler32。 */
function zlibStored(data) {
  const parts = [new Uint8Array([0x78, 0x01])];
  if (data.length === 0) parts.push(new Uint8Array([0x01, 0x00, 0x00, 0xff, 0xff]));
  for (let off = 0; off < data.length; off += 65535) {
    const len = Math.min(65535, data.length - off);
    const final = off + len >= data.length ? 1 : 0;
    parts.push(new Uint8Array([final]), u16le(len), u16le(len ^ 0xffff), data.subarray(off, off + len));
  }
  parts.push(u32be(adler32(data)));
  return concatBytes(parts);
}

/**
 * FlateDecode 原始样本 → PNG（8 位输出）。
 * @param comps 1（灰）或 3（RGB）；bpc 输入位深 1 或 8
 */
function encodePng(width, height, comps, bpc, raw, rowBytes) {
  const stride = 1 + width * comps; // 每行：filter 字节 0 + 像素
  const scan = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const src = y * rowBytes;
    const dst = y * stride;
    scan[dst] = 0;
    if (bpc === 8) {
      scan.set(raw.subarray(src, src + width * comps), dst + 1);
    } else {
      for (let x = 0; x < width; x++) {
        const bit = (raw[src + (x >> 3)] >> (7 - (x & 7))) & 1;
        scan[dst + 1 + x] = bit ? 255 : 0;
      }
    }
  }
  const ihdr = concatBytes([
    u32be(width), u32be(height),
    new Uint8Array([8, comps === 1 ? 0 : 2, 0, 0, 0]),
  ]);
  return concatBytes([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlibStored(scan)),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function encodePagePng(decoded) {
  if (!decoded || !decoded.data) throw pdfError('PDF_NO_IMAGE', '缺少像素数据');
  const comps = decoded.comps || 1;
  const bpc = decoded.bpc || 8;
  const rowBytes = decoded.rowBytes || Math.ceil((decoded.width * comps * bpc) / 8);
  return encodePng(decoded.width, decoded.height, comps, bpc, decoded.data, rowBytes);
}

/* ---------------- 公开接口 ---------------- */

function isOffsetInStreams(offset, streamRanges) {
  for (let i = 0; i < streamRanges.length; i++) {
    const r = streamRanges[i];
    if (offset >= r[0] && offset < r[1]) return true;
  }
  return false;
}

function readBalancedDictAt(text, start) {
  let depth = 0;
  for (let i = start; i < text.length - 1; i++) {
    if (text[i] === '<' && text[i + 1] === '<') {
      depth++;
      i++;
    } else if (text[i] === '>' && text[i + 1] === '>') {
      depth--;
      i++;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text.slice(start);
}

function hasEncryptEntry(bytes, text, objMap) {
  const streamRanges = [];
  for (const entry of objMap.values()) {
    if (/\/Type\s*\/XRef\b/.test(entry.dict) && /\/Encrypt(?![A-Za-z0-9_])/.test(entry.dict)) {
      return true;
    }
    if (entry.hasStream && entry.streamStart >= 0) {
      const end = resolveStreamEnd(bytes, objMap, entry);
      if (end > entry.streamStart) streamRanges.push([entry.streamStart, end]);
    }
  }

  const trailerRe = /(?:^|[\r\n\t ])trailer\s*<</g;
  let m;
  while ((m = trailerRe.exec(text)) !== null) {
    if (isOffsetInStreams(m.index, streamRanges)) continue;
    const dictStart = text.indexOf('<<', m.index);
    if (dictStart < 0) continue;
    const dict = readBalancedDictAt(text, dictStart);
    if (/\/Encrypt(?![A-Za-z0-9_])/.test(dict)) return true;
  }
  return false;
}

function preparePdfContext(bytes) {
  const buf = asUint8(bytes);
  if (buf.length === 0) throw pdfError('PDF_NOT_PDF', '空文件');
  const text = toLatin1(buf);
  if (text.slice(0, 1024).indexOf('%PDF-') < 0) {
    throw pdfError('PDF_NOT_PDF', '缺少 %PDF 文件头');
  }
  const objMap = indexObjects(buf, text);
  if (hasEncryptEntry(buf, text, objMap)) {
    throw pdfError('PDF_ENCRYPTED', 'PDF 已加密');
  }
  const masks = referencedMaskObjects(objMap);
  return { buf, text, objMap, masks };
}

function pageGeometry(leaf) {
  const view = leaf.cropBox || leaf.mediaBox || [0, 0, 595, 842];
  const rawW = Math.abs(view[2] - view[0]) || 595;
  const rawH = Math.abs(view[3] - view[1]) || 842;
  const rot = leaf.rotate || 0;
  const pageWidth = rot === 90 || rot === 270 ? rawH : rawW;
  const pageHeight = rot === 90 || rot === 270 ? rawW : rawH;
  return { view, pageWidth, pageHeight, rotate: rot };
}

/** 按文档页树报告每一物理页，包含没有内嵌图的封面。 */
function inspectPdfPageTree(bytes) {
  const { text, objMap } = preparePdfContext(bytes);
  const leaves = resolvePageTree(text, objMap);
  if (!leaves || !leaves.length) throw pdfError('PDF_INVALID', 'PDF 缺少有效页树');
  return leaves.map((leaf, pageIndex) => ({
    ...pageGeometry(leaf),
    pageIndex,
    pageNumber: pageIndex + 1,
  }));
}

/**
 * 轻量索引 PDF 页面与内嵌图片元信息（零图像流解压）。
 * @param {Uint8Array} bytes
 * @returns {{ pageCount: number, pages: Array<object>, skipped: Array<{reason:string, pageNumber?:number}> }}
 */
function inspectPdfPages(bytes, { allImages = false, verifyTransform = false } = {}) {
  const { buf, text, objMap, masks } = preparePdfContext(bytes);
  const leaves = resolvePageTree(text, objMap);
  const pages = [];
  const skipped = [];

  if (leaves !== null) {
    leaves.forEach((leaf, leafIdx) => {
      const xobjs = parseXObjects(objMap, leaf.dict, leaf.resources);
      let best = null;
      let firstSkip = null;
      const hits = [];
      for (const x of xobjs) {
        const res = inspectImageEntry(buf, objMap, objMap.get(x.objNum), masks);
        if (!res.ok) {
          if (res.reason && !firstSkip) firstSkip = res.reason;
          continue;
        }
        const hit = { name: x.name, meta: res.meta, area: res.meta.width * res.meta.height };
        if (allImages) hits.push(hit);
        if (!best || hit.area > best.area) best = hit;
      }
      if (firstSkip && (!best || allImages)) skipped.push({ pageNumber: leafIdx + 1, reason: firstSkip });
      if (!best) return;
      const geometry = pageGeometry(leaf);
      for (const hit of allImages ? hits : [best]) {
        const ctm = extractImageCtm(buf, objMap, leaf.dict, hit.name, geometry.pageWidth, geometry.pageHeight, verifyTransform);
        const pageIndex = allImages ? leafIdx : pages.length;
        pages.push({
          index: pageIndex,
          pageIndex,
          pageNumber: leafIdx + 1,
          pageObjNum: leaf.objNum,
          ...hit.meta,
          ...geometry,
          ctm,
        });
      }
    });
  } else {
    const ordered = [...objMap.values()].sort((a, b) => a.bodyStart - b.bodyStart);
    for (const entry of ordered) {
      const res = inspectImageEntry(buf, objMap, entry, masks);
      if (!res.ok) {
        if (res.reason) skipped.push({ reason: res.reason });
        continue;
      }
      const pageIndex = pages.length;
      const pageWidth = 595;
      const pageHeight = 842;
      pages.push({
        index: pageIndex,
        pageIndex,
        pageNumber: pageIndex + 1,
        ...res.meta,
        pageWidth,
        pageHeight,
        view: [0, 0, pageWidth, pageHeight],
        rotate: 0,
        ctm: [pageWidth, 0, 0, pageHeight, 0, 0],
      });
    }
  }

  if (!pages.length && !allImages) {
    if (skipped.length) {
      throw pdfError('PDF_NO_IMAGE', '没有可提取的图片页：' + skipped[0].reason);
    }
    throw pdfError('PDF_NO_IMAGE', 'PDF 中没有内嵌图片（可能是矢量谱面）');
  }
  return { pageCount: allImages && leaves ? leaves.length : pages.length, pages, skipped };
}

function resolvePageDescriptor(bytes, pageOrIndex) {
  if (pageOrIndex && typeof pageOrIndex === 'object' && typeof pageOrIndex.streamStart === 'number') {
    return pageOrIndex;
  }
  const idx = Number(pageOrIndex);
  const info = inspectPdfPages(bytes);
  const desc = info.pages[idx];
  if (!desc) throw pdfError('PDF_NO_IMAGE', '页索引越界：' + idx);
  return desc;
}

/**
 * 按需解码单页图像流为原始像素（FlateDecode 返回 8-bit 灰度或 RGB；DCTDecode 原样返回 JPEG 字节）。
 * 不提前编码 PNG，也不触碰其它页面。
 */
function decodePagePixels(bytes, pageOrIndex) {
  const buf = asUint8(bytes);
  const desc = resolvePageDescriptor(buf, pageOrIndex);
  if (!Number.isFinite(desc.width) || !Number.isFinite(desc.height) || desc.width <= 0 || desc.height <= 0) {
    throw pdfError('PDF_NO_IMAGE', '图片缺少尺寸');
  }
  const slice = buf.subarray(desc.streamStart, desc.streamEnd);

  if (desc.filter === '/DCTDecode') {
    if (slice[0] !== 0xff || slice[1] !== 0xd8) {
      throw pdfError('PDF_NO_IMAGE', 'JPEG 数据不完整');
    }
    return {
      index: desc.index,
      pageIndex: desc.pageIndex,
      pageNumber: desc.pageNumber,
      kind: 'jpeg',
      displayKind: 'jpeg',
      width: desc.width,
      height: desc.height,
      comps: 3,
      bpc: 8,
      bytes: buf.slice(desc.streamStart, desc.streamEnd),
      pageWidth: desc.pageWidth,
      pageHeight: desc.pageHeight,
      view: desc.view,
      rotate: desc.rotate,
      ctm: desc.ctm,
    };
  }

  if (!Number.isInteger(desc.width) || desc.width <= 0 || !Number.isInteger(desc.height) || desc.height <= 0) {
    throw pdfError('PDF_NO_IMAGE', '页图尺寸无效');
  }
  const rowBytes = Math.ceil((desc.width * desc.comps * desc.bpc) / 8);
  const expectedBytes = desc.height * rowBytes;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_PDF_IMAGE_BYTES) {
    throw pdfError('PDF_IMAGE_TOO_LARGE', '选中的页图过大（超过 20MB），请裁剪后再试');
  }
  const maxAllowed = Math.min(MAX_PDF_IMAGE_BYTES, expectedBytes + 1024);
  let raw;
  try {
    raw = boundedUnzlib(slice, maxAllowed, () => pdfError('PDF_NO_IMAGE', '解压数据超出页图尺寸上限'));
  } catch (err) {
    if (err && err.code) throw err;
    throw pdfError('PDF_NO_IMAGE', '数据解压失败');
  }
  if (raw.length < desc.height * rowBytes) {
    throw pdfError('PDF_NO_IMAGE', '解压后数据长度不符');
  }

  let data;
  if (desc.bpc === 1) {
    data = new Uint8Array(desc.width * desc.height);
    for (let y = 0; y < desc.height; y++) {
      const src = y * rowBytes;
      const dst = y * desc.width;
      for (let x = 0; x < desc.width; x++) {
        const bit = (raw[src + (x >> 3)] >> (7 - (x & 7))) & 1;
        data[dst + x] = bit ? 255 : 0;
      }
    }
  } else if (rowBytes === desc.width * desc.comps) {
    data = raw.length === desc.height * rowBytes ? raw : raw.subarray(0, desc.height * rowBytes);
  } else {
    const pixelRow = desc.width * desc.comps;
    data = new Uint8Array(desc.height * pixelRow);
    for (let y = 0; y < desc.height; y++) {
      data.set(raw.subarray(y * rowBytes, y * rowBytes + pixelRow), y * pixelRow);
    }
  }

  return {
    index: desc.index,
    pageIndex: desc.pageIndex,
    pageNumber: desc.pageNumber,
    kind: 'raw',
    displayKind: 'png',
    width: desc.width,
    height: desc.height,
    comps: desc.comps,
    bpc: 8,
    data,
    pageWidth: desc.pageWidth,
    pageHeight: desc.pageHeight,
    view: desc.view,
    rotate: desc.rotate,
    ctm: desc.ctm,
  };
}

/**
 * 按需提取单页图片（JPEG 原样返回；FlateDecode 编码为 PNG）。
 */
function extractPageImage(bytes, pageOrIndex) {
  const decoded = decodePagePixels(bytes, pageOrIndex);
  if (decoded.kind === 'jpeg') {
    return {
      index: decoded.index,
      pageIndex: decoded.pageIndex,
      pageNumber: decoded.pageNumber,
      kind: 'jpeg',
      width: decoded.width,
      height: decoded.height,
      bytes: decoded.bytes,
      pageWidth: decoded.pageWidth,
      pageHeight: decoded.pageHeight,
      view: decoded.view,
      rotate: decoded.rotate,
      ctm: decoded.ctm,
    };
  }
  return {
    index: decoded.index,
    pageIndex: decoded.pageIndex,
    pageNumber: decoded.pageNumber,
    kind: 'png',
    width: decoded.width,
    height: decoded.height,
    bytes: encodePagePng(decoded),
    pageWidth: decoded.pageWidth,
    pageHeight: decoded.pageHeight,
    view: decoded.view,
    rotate: decoded.rotate,
    ctm: decoded.ctm,
  };
}

function extractVerifiedCropPage(bytes, pageNumber, width, height) {
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || !(width > 0) || !(height > 0)) return null;
  const { pages, skipped } = inspectPdfPages(bytes, { allImages: true, verifyTransform: true });
  const imagesOnPage = pages.filter((page) => page.pageNumber === pageNumber);
  if (imagesOnPage.length !== 1 || skipped.some((page) => page.pageNumber === pageNumber)) return null;
  const [page] = imagesOnPage;
  if (!page.pageObjNum || page.rotate || !page.ctm?.every(Number.isFinite) ||
      Math.abs(page.width / width - 1) > 0.02 || Math.abs(page.height / height - 1) > 0.02) return null;
  const [a, b, c, d, x, y] = page.ctm;
  const [left, bottom, right, top] = page.view;
  if (a <= 0 || d <= 0 || Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6 ||
      Math.abs(x - left) > page.pageWidth * 0.02 || Math.abs(y - bottom) > page.pageHeight * 0.02 ||
      Math.abs(x + a - right) > page.pageWidth * 0.02 || Math.abs(y + d - top) > page.pageHeight * 0.02) return null;
  return extractPageImage(bytes, page);
}

/**
 * 提取 PDF 中的全部内嵌图片（向后兼容接口）。
 * @param {Uint8Array} bytes PDF 文件字节
 * @returns {{ images: Array<{index:number, kind:'jpeg'|'png', width:number, height:number, bytes:Uint8Array}>,
 *            skipped: Array<{reason:string}> }}
 * @throws code: PDF_NOT_PDF / PDF_ENCRYPTED / PDF_NO_IMAGE
 */
function extractImages(bytes) {
  const buf = asUint8(bytes);
  const { pages, skipped } = inspectPdfPages(buf);
  const images = [];
  const allSkipped = skipped.slice();
  for (const desc of pages) {
    try {
      const img = extractPageImage(buf, desc);
      images.push({
        index: images.length,
        kind: img.kind,
        width: img.width,
        height: img.height,
        bytes: img.bytes,
      });
    } catch (err) {
      allSkipped.push({ reason: err && err.message ? err.message : '数据解压失败' });
    }
  }
  if (!images.length) {
    if (allSkipped.length) {
      throw pdfError('PDF_NO_IMAGE', '没有可提取的图片页：' + allSkipped[0].reason);
    }
    throw pdfError('PDF_NO_IMAGE', 'PDF 中没有内嵌图片（可能是矢量谱面）');
  }
  return { images, skipped: allSkipped };
}

module.exports = {
  extractImages,
  inspectPdfPages,
  inspectPdfPageTree,
  decodePagePixels,
  extractPageRaw: decodePagePixels,
  extractPageImage,
  extractVerifiedCropPage,
  encodePagePng,
  MAX_PDF_IMAGE_BYTES,
  MAX_PDF_STREAM_BYTES,
};
