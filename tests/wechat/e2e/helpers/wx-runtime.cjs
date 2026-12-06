'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { URLSearchParams } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const MP = path.join(ROOT, 'miniprogram');

/**
 * Normalize various data payloads (string / Buffer / Uint8Array / ArrayBuffer) to a Node Buffer.
 */
function toBuffer(data, encoding) {
  if (Buffer.isBuffer(data)) return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === 'string') return Buffer.from(data, encoding === 'base64' ? 'base64' : 'utf8');
  return Buffer.from(String(data || ''), 'utf8');
}

/**
 * Decode a PNG Buffer into { width, height, rgba: Uint8ClampedArray } using node:zlib.
 * Supports 8-bit Grayscale (0), RGB (2), Gray+Alpha (4), RGBA (6) and PNG filter types 0..4.
 */
function decodePngRgba(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) return null;
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length) break;
    if (type === 'IHDR' && len >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }
  if (!width || !height || bitDepth !== 8 || !idatChunks.length) return null;

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (!bpp) return null;

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  for (let y = 0; y < height; y++) {
    const rowIn = y * (1 + stride);
    const filter = raw[rowIn];
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + 1 + x];
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const b = y > 0 ? recon[rowOut - stride + x] : 0;
      const c = (x >= bpp && y > 0) ? recon[rowOut - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paeth(a, b, c)) & 0xff;
      recon[rowOut + x] = out;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * bpp;
    const d = i * 4;
    if (bpp === 4) {
      rgba[d] = recon[s]; rgba[d + 1] = recon[s + 1]; rgba[d + 2] = recon[s + 2]; rgba[d + 3] = recon[s + 3];
    } else if (bpp === 3) {
      rgba[d] = recon[s]; rgba[d + 1] = recon[s + 1]; rgba[d + 2] = recon[s + 2]; rgba[d + 3] = 255;
    } else if (bpp === 2) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = recon[s]; rgba[d + 3] = recon[s + 1];
    } else {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = recon[s]; rgba[d + 3] = 255;
    }
  }
  return { width, height, rgba };
}

/**
 * Encode a small solid PNG (used by canvasToTempFilePath).
 */
function encodeMinimalPng(width, height) {
  const w = Math.max(1, Math.min(width || 32, 256));
  const h = Math.max(1, Math.min(height || 32, 256));
  const stride = 1 + w * 3;
  const raw = Buffer.alloc(stride * h, 255);
  for (let y = 0; y < h; y++) raw[y * stride] = 0;
  const idat = zlib.deflateSync(raw);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (b) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function buildBrandingForLanguage(language) {
  const defaultsPath = path.join(MP, 'config', 'branding.js');
  delete require.cache[require.resolve(defaultsPath)];
  const defaults = require(defaultsPath);
  if (/^en\b/i.test(language || '')) {
    return {
      ...defaults,
      practice: { ...defaults.practice, ...defaults.en.practice },
      scorePage: { ...defaults.scorePage, ...defaults.en.scorePage },
    };
  }
  return defaults;
}

/**
 * Create an opaque-box Proxy-backed WeChat Mini Program runtime host in Node.
 *
 * @param {object} [options]
 */
function createWxHost(options) {
  const opts = options || {};
  const language = opts.language || 'zh_CN';
  const windowWidth = opts.windowWidth !== undefined ? opts.windowWidth : 375;
  const windowHeight = opts.windowHeight !== undefined ? opts.windowHeight : 667;
  const pixelRatio = opts.pixelRatio !== undefined ? opts.pixelRatio : 2;
  const hasCanvas2d = opts.hasCanvas2d !== undefined ? opts.hasCanvas2d : true;
  const hasWebAudio = opts.hasWebAudio !== undefined ? opts.hasWebAudio : true;
  const hasDecodeAudioData = opts.hasDecodeAudioData !== undefined ? opts.hasDecodeAudioData : true;
  const hasRecorder = opts.hasRecorder !== undefined ? opts.hasRecorder : true;
  const hasAuthorize = opts.hasAuthorize !== undefined ? opts.hasAuthorize : 'allow';
  const hasBase64 = opts.hasBase64 !== undefined ? opts.hasBase64 : true;
  const failFsWriteError = opts.failFsWriteError || null;
  const throwOnNetwork = Boolean(opts.throwOnNetwork);

  const prevGlobals = {
    hasWx: 'wx' in global,
    wx: global.wx,
    hasPage: 'Page' in global,
    Page: global.Page,
    hasApp: 'App' in global,
    App: global.App,
    hasGetApp: 'getApp' in global,
    getApp: global.getApp,
    hasFetch: 'fetch' in global,
    fetch: global.fetch,
  };

  const USER_DATA_PATH = '/wx-user';
  const storage = new Map();
  const files = new Map();
  const dirs = new Set(['/', USER_DATA_PATH]);
  const nav = [];
  const navStack = ['/pages/select/select'];
  const titles = [];
  const toasts = [];
  const modals = [];
  const actionSheets = [];
  const openedDocuments = [];
  const networkCalls = [];
  const canvasCalls = [];
  const canvasesBySelector = new Map();

  let actionSheetTapIndex = opts.actionSheetTapIndex !== undefined ? opts.actionSheetTapIndex : 0;
  let modalConfirm = opts.modalConfirm !== undefined ? opts.modalConfirm : true;
  let chooseFilesQueue = Array.isArray(opts.chooseFiles) ? opts.chooseFiles.slice() : [];
  let chooseMediaQueue = Array.isArray(opts.chooseMediaFiles) ? opts.chooseMediaFiles.slice() : [];
  let tempSeq = 0;

  function recordNetwork(api, args) {
    const entry = { api, args };
    networkCalls.push(entry);
    if (throwOnNetwork) {
      const err = new Error(`OFFLINE_PRIVACY_VIOLATION: ${api} is prohibited in offline mode`);
      err.code = 'OFFLINE_PRIVACY_VIOLATION';
      throw err;
    }
  }

  // Virtual FileSystemManager
  function normalizePath(p) {
    const s = String(p || '').replace(/\\/g, '/');
    return s.length > 1 ? s.replace(/\/+$/, '') : s;
  }

  function makeFsError(code, msg) {
    const e = new Error(`${code}: ${msg}`);
    e.code = code;
    e.errMsg = `${code}: ${msg}`;
    return e;
  }

  const fsm = {
    readFileSync(p, encoding) {
      const key = normalizePath(p);
      if (!files.has(key)) throw makeFsError('ENOENT', `no such file or directory, open '${key}'`);
      const buf = files.get(key);
      if (encoding === 'utf8' || encoding === 'utf-8') return buf.toString('utf8');
      if (encoding === 'base64') return buf.toString('base64');
      if (encoding === 'hex') return buf.toString('hex');
      // Return exact ArrayBuffer slice when encoding is omitted
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    writeFileSync(p, data, encoding) {
      if (failFsWriteError) {
        if (failFsWriteError instanceof Error) throw failFsWriteError;
        const msg = typeof failFsWriteError === 'string' ? failFsWriteError : (failFsWriteError.message || 'ENOSPC');
        const code = typeof failFsWriteError === 'string' ? failFsWriteError : (failFsWriteError.code || 'ENOSPC');
        throw makeFsError(code, msg);
      }
      const key = normalizePath(p);
      const parent = key.slice(0, key.lastIndexOf('/')) || '/';
      dirs.add(parent);
      files.set(key, toBuffer(data, encoding));
    },
    mkdirSync(p, recursive) {
      const key = normalizePath(p);
      if (!key) return;
      if (recursive) {
        const parts = key.split('/').filter(Boolean);
        let cur = key.startsWith('/') ? '' : '.';
        for (const part of parts) {
          cur = `${cur}/${part}`;
          dirs.add(cur);
        }
      } else {
        dirs.add(key);
      }
    },
    unlinkSync(p) {
      const key = normalizePath(p);
      if (!files.has(key)) throw makeFsError('ENOENT', `no such file or directory, unlink '${key}'`);
      files.delete(key);
    },
    accessSync(p) {
      const key = normalizePath(p);
      if (!files.has(key) && !dirs.has(key)) {
        throw makeFsError('ENOENT', `no such file or directory, access '${key}'`);
      }
    },
    statSync(p) {
      const key = normalizePath(p);
      if (files.has(key)) {
        const buf = files.get(key);
        return { size: buf.byteLength, isDirectory: () => false, isFile: () => true };
      }
      if (dirs.has(key)) {
        return { size: 0, isDirectory: () => true, isFile: () => false };
      }
      throw makeFsError('ENOENT', `no such file or directory, stat '${key}'`);
    },
    readdirSync(p) {
      const dir = normalizePath(p);
      const prefix = dir === '/' ? '/' : `${dir}/`;
      const names = new Set();
      let foundDir = dirs.has(dir);
      for (const f of files.keys()) {
        if (f.startsWith(prefix)) {
          foundDir = true;
          const rest = f.slice(prefix.length);
          const first = rest.split('/')[0];
          if (first) names.add(first);
        }
      }
      for (const d of dirs) {
        if (d.startsWith(prefix)) {
          foundDir = true;
          const rest = d.slice(prefix.length);
          const first = rest.split('/')[0];
          if (first) names.add(first);
        }
      }
      if (!foundDir) throw makeFsError('ENOENT', `no such file or directory, scandir '${dir}'`);
      return [...names];
    },
  };

  // Canvas 2D spy
  function createCanvasEntry(selector) {
    const calls = [];
    const node = {
      width: windowWidth,
      height: windowHeight,
      _pixels: null,
      _ctx: null,
      createImage() {
        const img = {
          width: 0,
          height: 0,
          _rgba: null,
          onload: null,
          onerror: null,
          _src: '',
          get src() { return this._src; },
          set src(val) {
            this._src = val;
            const key = normalizePath(val);
            let buf = files.get(key);
            if (!buf && fs.existsSync(val)) {
              try { buf = fs.readFileSync(val); } catch { buf = null; }
            }
            if (!buf) {
              const err = new Error(`Image not found: ${val}`);
              if (typeof this.onerror === 'function') this.onerror(err);
              return;
            }
            const decoded = decodePngRgba(buf);
            if (decoded) {
              this.width = decoded.width;
              this.height = decoded.height;
              this._rgba = decoded.rgba;
            } else {
              // Fallback for JPEG or minimal synthetic image buffers
              this.width = 64;
              this.height = 64;
              this._rgba = new Uint8ClampedArray(64 * 64 * 4).fill(255);
            }
            if (typeof this.onload === 'function') {
              this.onload();
            } else {
              queueMicrotask(() => {
                if (typeof this.onload === 'function') this.onload();
              });
            }
          },
        };
        return img;
      },
      getContext(kind) {
        if (kind !== '2d') return null;
        if (node._ctx) return node._ctx;
        const state = {
          fillStyle: '#000000',
          strokeStyle: '#000000',
          lineWidth: 1,
          font: '10px sans-serif',
          textAlign: 'left',
          textBaseline: 'alphabetic',
          globalAlpha: 1,
        };
        const rec = (m, args) => {
          const entry = { selector, m, args };
          calls.push(entry);
          canvasCalls.push(entry);
        };
        const ctx = {
          calls,
          get fillStyle() { return state.fillStyle; },
          set fillStyle(v) { state.fillStyle = v; },
          get strokeStyle() { return state.strokeStyle; },
          set strokeStyle(v) { state.strokeStyle = v; },
          get lineWidth() { return state.lineWidth; },
          set lineWidth(v) { state.lineWidth = v; },
          get font() { return state.font; },
          set font(v) { state.font = v; },
          get textAlign() { return state.textAlign; },
          set textAlign(v) { state.textAlign = v; },
          get textBaseline() { return state.textBaseline; },
          set textBaseline(v) { state.textBaseline = v; },
          get globalAlpha() { return state.globalAlpha; },
          set globalAlpha(v) { state.globalAlpha = v; },
          save(...args) { rec('save', args); },
          restore(...args) { rec('restore', args); },
          clearRect(...args) {
            rec('clearRect', args);
            node._pixels = null;
          },
          translate(...args) { rec('translate', args); },
          scale(...args) { rec('scale', args); },
          rotate(...args) { rec('rotate', args); },
          transform(...args) { rec('transform', args); },
          setTransform(...args) { rec('setTransform', args); },
          beginPath(...args) { rec('beginPath', args); },
          closePath(...args) { rec('closePath', args); },
          moveTo(...args) { rec('moveTo', args); },
          lineTo(...args) { rec('lineTo', args); },
          bezierCurveTo(...args) { rec('bezierCurveTo', args); },
          quadraticCurveTo(...args) { rec('quadraticCurveTo', args); },
          arc(...args) { rec('arc', args); },
          rect(...args) { rec('rect', args); },
          clip(...args) { rec('clip', args); },
          stroke(...args) { rec('stroke', args); },
          fill(...args) { rec('fill', args); },
          fillRect(...args) { rec('fillRect', args); },
          strokeRect(...args) { rec('strokeRect', args); },
          fillText(...args) { rec('fillText', args); },
          strokeText(...args) { rec('strokeText', args); },
          measureText(text) {
            const s = String(text || '');
            return { width: s.length * 8 };
          },
          setFillStyle(v) { state.fillStyle = v; rec('setFillStyle', [v]); },
          setStrokeStyle(v) { state.strokeStyle = v; rec('setStrokeStyle', [v]); },
          setLineWidth(v) { state.lineWidth = v; rec('setLineWidth', [v]); },
          setFontSize(v) { state.font = `${v}px sans-serif`; rec('setFontSize', [v]); },
          setTextAlign(v) { state.textAlign = v; rec('setTextAlign', [v]); },
          setTextBaseline(v) { state.textBaseline = v; rec('setTextBaseline', [v]); },
          drawImage(img, dx = 0, dy = 0, dw, dh) {
            rec('drawImage', [img && img.src, dx, dy, dw, dh]);
            if (img && img._rgba && img.width > 0 && img.height > 0) {
              const cw = Math.max(1, node.width || img.width);
              const ch = Math.max(1, node.height || img.height);
              const tw = Math.max(1, Math.round(dw || img.width));
              const th = Math.max(1, Math.round(dh || img.height));
              const buf = new Uint8ClampedArray(cw * ch * 4).fill(255);
              for (let y = 0; y < th; y++) {
                const oy = Math.round(dy) + y;
                if (oy < 0 || oy >= ch) continue;
                const sy = Math.min(img.height - 1, Math.floor((y * img.height) / th));
                for (let x = 0; x < tw; x++) {
                  const ox = Math.round(dx) + x;
                  if (ox < 0 || ox >= cw) continue;
                  const sx = Math.min(img.width - 1, Math.floor((x * img.width) / tw));
                  const si = (sy * img.width + sx) * 4;
                  const di = (oy * cw + ox) * 4;
                  buf[di] = img._rgba[si];
                  buf[di + 1] = img._rgba[si + 1];
                  buf[di + 2] = img._rgba[si + 2];
                  buf[di + 3] = img._rgba[si + 3];
                }
              }
              node._pixels = { width: cw, height: ch, data: buf };
            }
          },
          putImageData(imageData, dx = 0, dy = 0) {
            rec('putImageData', [dx, dy, imageData && imageData.width, imageData && imageData.height]);
            if (imageData && imageData.data) {
              node._pixels = {
                width: imageData.width,
                height: imageData.height,
                data: new Uint8ClampedArray(imageData.data),
              };
            }
          },
          getImageData(x = 0, y = 0, w = node.width, h = node.height) {
            rec('getImageData', [x, y, w, h]);
            const out = new Uint8ClampedArray(w * h * 4).fill(255);
            if (node._pixels) {
              const src = node._pixels;
              for (let row = 0; row < h; row++) {
                const sy = y + row;
                if (sy < 0 || sy >= src.height) continue;
                for (let col = 0; col < w; col++) {
                  const sx = x + col;
                  if (sx < 0 || sx >= src.width) continue;
                  const si = (sy * src.width + sx) * 4;
                  const di = (row * w + col) * 4;
                  out[di] = src.data[si];
                  out[di + 1] = src.data[si + 1];
                  out[di + 2] = src.data[si + 2];
                  out[di + 3] = src.data[si + 3];
                }
              }
            }
            return { width: w, height: h, data: out };
          },
        };
        node._ctx = ctx;
        return ctx;
      },
    };
    return { selector, node, calls };
  }

  function getCanvasEntry(selector) {
    const key = selector || '#default-canvas';
    if (!canvasesBySelector.has(key)) {
      canvasesBySelector.set(key, createCanvasEntry(key));
    }
    return canvasesBySelector.get(key);
  }

  // WebAudio clock & spy
  const audio = {
    currentTime: 0,
    tones: [],
    buffers: [],
    clicks: [],
    stops: [],
    closed: false,
    closeCount: 0,
    contexts: [],
  };

  function makeAudioParam(initialValue, recorderList) {
    let val = initialValue;
    return {
      get value() { return val; },
      set value(v) { val = v; },
      setValueAtTime(v, t) {
        val = v;
        if (recorderList) recorderList.push({ op: 'setValueAtTime', value: v, time: t });
      },
      exponentialRampToValueAtTime(v, t) {
        val = v;
        if (recorderList) recorderList.push({ op: 'exponentialRampToValueAtTime', value: v, time: t });
      },
      linearRampToValueAtTime(v, t) {
        val = v;
        if (recorderList) recorderList.push({ op: 'linearRampToValueAtTime', value: v, time: t });
      },
    };
  }

  function createWebAudioContextImpl() {
    const ctx = {
      destination: { kind: 'AudioDestinationNode' },
      get currentTime() { return audio.currentTime; },
      createGain() {
        const events = [];
        return {
          _events: events,
          gain: makeAudioParam(1, events),
          connect(dest) { return dest; },
          disconnect() {},
        };
      },
      createOscillator() {
        let gainTarget = null;
        let record = null;
        const osc = {
          type: 'sine',
          frequency: makeAudioParam(440),
          connect(dest) {
            gainTarget = dest;
            return dest;
          },
          disconnect() {},
          start(when) {
            const t = when === undefined ? audio.currentTime : when;
            const freq = osc.frequency.value;
            record = {
              type: osc.type,
              frequency: freq,
              startTime: t,
              stopTime: null,
              gainEvents: gainTarget && gainTarget._events ? gainTarget._events : [],
            };
            if (osc.type === 'square' && (freq === 1320 || freq === 880)) {
              audio.clicks.push({
                at: t,
                accent: freq === 1320,
                frequency: freq,
                stopTime: null,
                _oscRecord: record,
              });
            } else if (osc.type === 'triangle') {
              audio.tones.push(record);
            }
          },
          stop(when) {
            const t = when === undefined ? audio.currentTime : when;
            if (record) record.stopTime = t;
            audio.stops.push({ kind: 'oscillator', frequency: osc.frequency.value, time: t });
          },
        };
        return osc;
      },
      createBufferSource() {
        let gainTarget = null;
        let record = null;
        const src = {
          buffer: null,
          playbackRate: makeAudioParam(1),
          connect(dest) {
            gainTarget = dest;
            return dest;
          },
          disconnect() {},
          start(when, offset, duration) {
            const at = when === undefined ? audio.currentTime : when;
            record = {
              at,
              offset: offset || 0,
              duration,
              rate: src.playbackRate.value,
              buffer: src.buffer,
              gainEvents: gainTarget && gainTarget._events ? gainTarget._events : [],
              stopped: false,
            };
            audio.buffers.push(record);
          },
          stop(when) {
            const t = when === undefined ? audio.currentTime : when;
            if (record) record.stopped = true;
            audio.stops.push({ kind: 'buffer', time: t });
          },
        };
        return src;
      },
      close() {
        audio.closed = true;
        audio.closeCount += 1;
      },
    };
    if (hasDecodeAudioData) {
      ctx.decodeAudioData = function decodeAudioData(arrayBuffer, onSuccess, onError) {
        const len = Math.max(1024, (arrayBuffer && arrayBuffer.byteLength) || 44100);
        const decoded = {
          duration: 2.0,
          length: len,
          numberOfChannels: 1,
          sampleRate: 44100,
          getChannelData() { return new Float32Array(len); },
        };
        if (typeof onSuccess === 'function') {
          onSuccess(decoded);
          return undefined;
        }
        return Promise.resolve(decoded);
      };
    }
    audio.contexts.push(ctx);
    return ctx;
  }

  // Recorder spy
  const recorder = {
    startOptions: [],
    lastStartOptions: null,
    stopped: 0,
    callbacks: { frame: [], error: [], interruption: [], stop: [] },
    emitFrame(pcmBuf, isLastFrame = false) {
      for (const fn of recorder.callbacks.frame) {
        fn({ frameBuffer: pcmBuf, isLastFrame });
      }
    },
    emitInterruptionBegin() {
      for (const fn of recorder.callbacks.interruption) {
        fn();
      }
    },
    emitError(err) {
      for (const fn of recorder.callbacks.error) {
        fn(err);
      }
    },
  };

  function createRecorderManagerImpl() {
    return {
      onFrameRecorded(fn) { if (typeof fn === 'function') recorder.callbacks.frame.push(fn); },
      onError(fn) { if (typeof fn === 'function') recorder.callbacks.error.push(fn); },
      onInterruptionBegin(fn) { if (typeof fn === 'function') recorder.callbacks.interruption.push(fn); },
      onStop(fn) { if (typeof fn === 'function') recorder.callbacks.stop.push(fn); },
      start(startOpts) {
        recorder.startOptions.push(startOpts || {});
        recorder.lastStartOptions = startOpts || {};
      },
      stop() {
        recorder.stopped += 1;
        for (const fn of recorder.callbacks.stop) fn({});
      },
    };
  }

  // Navigation helpers
  function recordNav(type, url, delta) {
    const entry = delta !== undefined ? { type, url, delta } : { type, url };
    nav.push(entry);
    if (type === 'navigate') navStack.push(url);
    else if (type === 'redirect') {
      if (navStack.length) navStack[navStack.length - 1] = url;
      else navStack.push(url);
    } else if (type === 'back') {
      const n = Math.max(1, delta || 1);
      for (let i = 0; i < n && navStack.length > 1; i++) navStack.pop();
    } else if (type === 'switchTab' || type === 'reLaunch') {
      navStack.length = 0;
      navStack.push(url);
    }
  }

  const stub = {
    env: { USER_DATA_PATH },
    getStorageSync(key) {
      return storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : '';
    },
    setStorageSync(key, value) {
      storage.set(key, value === undefined ? '' : JSON.parse(JSON.stringify(value)));
    },
    removeStorageSync(key) {
      storage.delete(key);
    },
    clearStorageSync() {
      storage.clear();
    },
    getStorageInfoSync() {
      let bytes = 0;
      for (const [k, v] of storage.entries()) {
        bytes += Buffer.byteLength(String(k), 'utf8') + Buffer.byteLength(JSON.stringify(v), 'utf8');
      }
      return {
        keys: [...storage.keys()],
        currentSize: Math.ceil(bytes / 1024),
        limitSize: 10240,
      };
    },
    getFileSystemManager() {
      return fsm;
    },
    navigateTo(o) {
      recordNav('navigate', o && o.url);
      if (o && o.success) o.success({ errMsg: 'navigateTo:ok' });
      if (o && o.complete) o.complete({ errMsg: 'navigateTo:ok' });
    },
    redirectTo(o) {
      recordNav('redirect', o && o.url);
      if (o && o.success) o.success({ errMsg: 'redirectTo:ok' });
      if (o && o.complete) o.complete({ errMsg: 'redirectTo:ok' });
    },
    navigateBack(o) {
      const delta = (o && o.delta) || 1;
      recordNav('back', navStack[Math.max(0, navStack.length - 1 - delta)] || '/pages/select/select', delta);
      if (o && o.success) o.success({ errMsg: 'navigateBack:ok' });
      if (o && o.complete) o.complete({ errMsg: 'navigateBack:ok' });
    },
    switchTab(o) {
      recordNav('switchTab', o && o.url);
      if (o && o.success) o.success({ errMsg: 'switchTab:ok' });
      if (o && o.complete) o.complete({ errMsg: 'switchTab:ok' });
    },
    reLaunch(o) {
      recordNav('reLaunch', o && o.url);
      if (o && o.success) o.success({ errMsg: 'reLaunch:ok' });
      if (o && o.complete) o.complete({ errMsg: 'reLaunch:ok' });
    },
    setNavigationBarTitle(o) {
      if (o && o.title !== undefined) titles.push(o.title);
      if (o && o.success) o.success({ errMsg: 'setNavigationBarTitle:ok' });
    },
    showActionSheet(o) {
      actionSheets.push(o);
      if (o && typeof o.success === 'function') {
        o.success({ tapIndex: actionSheetTapIndex, errMsg: 'showActionSheet:ok' });
      }
      if (o && typeof o.complete === 'function') o.complete();
    },
    showModal(o) {
      modals.push(o);
      if (o && typeof o.success === 'function') {
        o.success({ confirm: modalConfirm, cancel: !modalConfirm, errMsg: 'showModal:ok' });
      }
      if (o && typeof o.complete === 'function') o.complete();
    },
    showToast(o) {
      toasts.push(o);
      if (o && typeof o.success === 'function') o.success({ errMsg: 'showToast:ok' });
      if (o && typeof o.complete === 'function') o.complete();
    },
    getDeviceInfo() {
      return { brand: 'Apple', model: 'iPhone', system: 'iOS 18', platform: 'ios' };
    },
    getAppBaseInfo() {
      return { language, SDKVersion: '3.8.0', version: '8.0.50' };
    },
    getWindowInfo() {
      return { windowWidth, windowHeight, pixelRatio, screenWidth: windowWidth, screenHeight: windowHeight };
    },
    setClipboardData(o) {
      if (o && typeof o.success === 'function') o.success({ errMsg: 'setClipboardData:ok' });
    },
    openSetting(o) {
      if (o && typeof o.success === 'function') o.success({ authSetting: {} });
    },
    // Network & Cloud privacy spies
    request(o) {
      recordNetwork('wx.request', [o]);
      if (o && typeof o.fail === 'function') o.fail({ errMsg: 'request:fail offline' });
    },
    uploadFile(o) {
      recordNetwork('wx.uploadFile', [o]);
      if (o && typeof o.fail === 'function') o.fail({ errMsg: 'uploadFile:fail offline' });
    },
    downloadFile(o) {
      recordNetwork('wx.downloadFile', [o]);
      if (o && typeof o.fail === 'function') o.fail({ errMsg: 'downloadFile:fail offline' });
    },
    connectSocket(o) {
      recordNetwork('wx.connectSocket', [o]);
      if (o && typeof o.fail === 'function') o.fail({ errMsg: 'connectSocket:fail offline' });
    },
    cloud: new Proxy({}, {
      get(_target, prop) {
        return (...args) => recordNetwork(`wx.cloud.${String(prop)}`, args);
      },
    }),
  };

  if (hasBase64) {
    stub.base64ToArrayBuffer = (b64) => {
      const buf = Buffer.from(String(b64 || ''), 'base64');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    };
  }

  if (opts.hasChooseMessageFile !== false) {
    stub.chooseMessageFile = (o) => {
      const picked = chooseFilesQueue.length
        ? chooseFilesQueue.shift()
        : [{ name: opts.fileName || 'satb.musicxml', path: `${USER_DATA_PATH}/${opts.fileName || 'satb.musicxml'}`, size: 1024 }];
      const tempFiles = Array.isArray(picked) ? picked : [picked];
      if (o && typeof o.success === 'function') o.success({ tempFiles, errMsg: 'chooseMessageFile:ok' });
      if (o && typeof o.complete === 'function') o.complete();
    };
  }

  if (opts.hasChooseMedia !== false) {
    stub.chooseMedia = (o) => {
      const picked = chooseMediaQueue.length
        ? chooseMediaQueue.shift()
        : [{ tempFilePath: `${USER_DATA_PATH}/score.png`, size: 1024 }];
      const tempFiles = Array.isArray(picked) ? picked : [picked];
      if (o && typeof o.success === 'function') o.success({ tempFiles, errMsg: 'chooseMedia:ok' });
      if (o && typeof o.complete === 'function') o.complete();
    };
  }

  if (opts.hasOpenDocument !== false) {
    stub.openDocument = (o) => {
      openedDocuments.push(o);
      if (o && typeof o.success === 'function') o.success({ errMsg: 'openDocument:ok' });
      if (o && typeof o.complete === 'function') o.complete();
    };
  }

  if (hasCanvas2d) {
    stub.createSelectorQuery = () => {
      let currentSelector = null;
      const q = {
        in() { return q; },
        select(sel) {
          currentSelector = sel;
          return q;
        },
        fields() { return q; },
        exec(cb) {
          const entry = getCanvasEntry(currentSelector);
          if (typeof cb === 'function') {
            cb([{ node: entry.node, width: windowWidth, height: windowHeight }]);
          }
          return q;
        },
      };
      return q;
    };

    if (opts.hasCanvasToTempFilePath !== false) {
      stub.canvasToTempFilePath = (o) => {
        tempSeq += 1;
        const tempFilePath = `${USER_DATA_PATH}/canvas-export-${tempSeq}.png`;
        const png = encodeMinimalPng(o && o.width, o && o.height);
        files.set(tempFilePath, png);
        if (o && typeof o.success === 'function') o.success({ tempFilePath, errMsg: 'canvasToTempFilePath:ok' });
        if (o && typeof o.complete === 'function') o.complete();
      };
    }
  }

  if (hasWebAudio) {
    stub.createWebAudioContext = createWebAudioContextImpl;
  }

  if (hasRecorder) {
    stub.getRecorderManager = createRecorderManagerImpl;
  }

  if (hasAuthorize === 'allow') {
    stub.authorize = (o) => {
      if (o && typeof o.success === 'function') o.success({ errMsg: 'authorize:ok' });
      if (o && typeof o.complete === 'function') o.complete();
    };
  } else if (hasAuthorize === 'deny') {
    stub.authorize = (o) => {
      if (o && typeof o.fail === 'function') o.fail({ errMsg: 'authorize:fail auth deny' });
      if (o && typeof o.complete === 'function') o.complete();
    };
  }

  // Install globals
  global.wx = new Proxy(stub, {
    get(target, prop) {
      return prop in target ? target[prop] : undefined;
    },
  });
  global.fetch = (...args) => {
    recordNetwork('fetch', args);
    return Promise.reject(new Error('OFFLINE_PRIVACY_VIOLATION: fetch prohibited'));
  };

  let appInstance = {
    globalData: {
      appName: buildBrandingForLanguage(language).appName,
      branding: buildBrandingForLanguage(language),
      lastPractice: null,
    },
  };
  global.getApp = () => appInstance;
  global.App = (cfg) => { appInstance = cfg; };
  global.Page = () => {};

  function resolvePageFile(pageRelPath) {
    let rel = String(pageRelPath || '').replace(/^\//, '');
    if (rel.endsWith('.js')) {
      const candidate = path.join(MP, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
    if (!rel.includes('/')) {
      const candidate = path.join(MP, 'pages', rel, `${rel}.js`);
      if (fs.existsSync(candidate)) return candidate;
    }
    const withJs = path.join(MP, rel.endsWith('.js') ? rel : `${rel}.js`);
    if (fs.existsSync(withJs)) return withJs;
    const base = path.basename(rel, '.js');
    const nested = path.join(MP, rel, `${base}.js`);
    if (fs.existsSync(nested)) return nested;
    throw new Error(`Page module not found for '${pageRelPath}'`);
  }

  function bootApp() {
    const polyfillPath = path.join(MP, 'vendor', 'shims', 'polyfill.js');
    const brandingPath = path.join(MP, 'config', 'branding.js');
    const appPath = path.join(MP, 'app.js');
    for (const p of [polyfillPath, brandingPath, appPath]) {
      try { delete require.cache[require.resolve(p)]; } catch { /* ignore */ }
    }
    let capturedApp = null;
    global.App = (cfg) => { capturedApp = cfg; };
    require(appPath);
    if (!capturedApp) throw new Error('miniprogram/app.js did not invoke App()');
    if (!('lastPractice' in capturedApp.globalData)) capturedApp.globalData.lastPractice = null;
    appInstance = capturedApp;
    global.getApp = () => appInstance;
    return appInstance;
  }

  function loadPage(pageRelPath, pageOpts) {
    const file = resolvePageFile(pageRelPath);
    let captured = null;
    global.Page = (cfg) => { captured = cfg; };
    delete require.cache[require.resolve(file)];
    require(file);
    if (!captured) throw new Error(`${pageRelPath} did not invoke Page()`);

    const page = Object.create(captured);
    page.data = JSON.parse(JSON.stringify(captured.data || {}));
    page.setDataFrames = [];
    page.setData = function setData(patch, cb) {
      Object.assign(this.data, patch);
      this.setDataFrames.push(JSON.parse(JSON.stringify(this.data)));
      if (typeof cb === 'function') cb();
    };
    page.show = function show(arg) {
      if (typeof this.onShow === 'function') return this.onShow(arg);
    };
    page.ready = function ready() {
      if (typeof this.onReady === 'function') return this.onReady();
    };
    page.hide = function hide() {
      if (typeof this.onHide === 'function') return this.onHide();
    };
    page.unload = function unload() {
      if (typeof this.onUnload === 'function') return this.onUnload();
    };

    if (pageOpts && (pageOpts.autoLoad || pageOpts.query !== undefined)) {
      if (typeof page.onLoad === 'function') page.onLoad(pageOpts.query || {});
    }
    return page;
  }

  function lastNav() {
    return nav.length ? nav[nav.length - 1] : null;
  }

  function queryOf(url) {
    const target = url !== undefined ? String(url) : (lastNav() ? lastNav().url : '');
    const idx = target.indexOf('?');
    return new URLSearchParams(idx < 0 ? '' : target.slice(idx + 1));
  }

  function cleanup() {
    if (prevGlobals.hasWx) global.wx = prevGlobals.wx;
    else delete global.wx;

    if (prevGlobals.hasPage) global.Page = prevGlobals.Page;
    else delete global.Page;

    if (prevGlobals.hasApp) global.App = prevGlobals.App;
    else delete global.App;

    if (prevGlobals.hasGetApp) global.getApp = prevGlobals.getApp;
    else delete global.getApp;

    if (prevGlobals.hasFetch) global.fetch = prevGlobals.fetch;
    else delete global.fetch;
  }

  return {
    stub,
    storage,
    files,
    nav,
    navStack,
    titles,
    toasts,
    modals,
    actionSheets,
    openedDocuments,
    networkCalls,
    canvasCalls,
    audio,
    recorder,
    lastNav,
    queryOf,
    advanceAudioClock(sec) {
      audio.currentTime += sec;
      return audio.currentTime;
    },
    setActionSheetTap(idx) {
      actionSheetTapIndex = idx;
    },
    setModalConfirm(val) {
      modalConfirm = Boolean(val);
    },
    setChooseFiles(list) {
      chooseFilesQueue = Array.isArray(list) ? list.slice() : [list];
    },
    setChooseMediaFiles(list) {
      chooseMediaQueue = Array.isArray(list) ? list.slice() : [list];
    },
    bootApp,
    loadPage,
    cleanup,
  };
}

/**
 * Create an isolated temporary sandbox copy of miniprogram + scripts + docs/wechat + package.json
 * in os.tmpdir() so verify-wechat.mjs checks never mutate repository files.
 */
function createSandboxCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dolce-choir-e2e-'));
  fs.cpSync(path.join(ROOT, 'miniprogram'), path.join(dir, 'miniprogram'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs', 'wechat'), { recursive: true });
  const docsWechat = path.join(ROOT, 'docs', 'wechat');
  if (fs.existsSync(docsWechat)) {
    fs.cpSync(docsWechat, path.join(dir, 'docs', 'wechat'), { recursive: true });
  }
  const pkg = path.join(ROOT, 'package.json');
  if (fs.existsSync(pkg)) {
    fs.copyFileSync(pkg, path.join(dir, 'package.json'));
  }
  return dir;
}

/**
 * Remove a temporary sandbox directory created by createSandboxCopy().
 */
function cleanupDir(dir) {
  if (!dir) return;
  const resolved = path.resolve(dir);
  const tmpBase = path.resolve(os.tmpdir());
  if (!resolved.startsWith(tmpBase + path.sep)) {
    throw new Error(`Refusing to delete non-temp directory: ${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}

module.exports = {
  ROOT,
  MP,
  createWxHost,
  createSandboxCopy,
  cleanupDir,
  decodePngRgba,
};
