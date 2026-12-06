/**
 * 从上游 FluidR3 全 88 键采样中，按四声部实际音域裁剪出小程序可用的子集。
 *
 * 输入：public/redist/soundfont/acoustic_grand_piano-mp3.js（MIT 项目随包再分发，
 *       FluidR3 GM by Frank Wen，CC BY 3.0，署名见同目录 LICENSE.txt）
 * 输出：miniprogram/subpackages/practice/piano/samples.js（CommonJS，键为音名，值为纯 base64）
 *       miniprogram/subpackages/practice/piano/LICENSE.txt（署名原文副本，随包交付）
 *
 * 采样策略：覆盖 E2(40) ~ C6(84)，每 STEP 个半音取一个键；中间音高由
 * AudioBufferSourceNode.playbackRate = 2^((midi-key)/12) 补足，
 * 最大偏差 STEP/2 个半音，音高仍准确（只是音色略有移调痕迹）。
 *
 * 用法：node scripts/trim-soundfont.mjs [--step 2] [--min 40] [--max 84]
 */
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'public/redist/soundfont/acoustic_grand_piano-mp3.js');
const LICENSE_SRC = join(ROOT, 'public/redist/soundfont/LICENSE.txt');
const OUT_DIR = join(ROOT, 'miniprogram/subpackages/practice/piano');
const OUT = join(OUT_DIR, 'samples.js');
const MARKER = 'MIDI.Soundfont.acoustic_grand_piano = ';
const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? Number(process.argv[i + 1]) : fallback;
}
const STEP = arg('step', 2);
const MIN = arg('min', 40);   // E2
const MAX = arg('max', 84);   // C6

const nameOf = (midi) => `${NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
function midiOf(name) {
  const m = /^([A-G][b]?)(-?\d+)$/.exec(name);
  if (!m) return null;
  const semi = NAMES.indexOf(m[1]);
  return semi < 0 ? null : 12 * (Number(m[2]) + 1) + semi;
}

const text = readFileSync(SRC, 'utf8');
const start = text.indexOf(MARKER);
if (start < 0) throw new Error('未找到采样对象标记，源格式已变化: ' + SRC);
let object = text.slice(start + MARKER.length).trim();
object = object.replace(/;\s*$/, '').replace(/,\s*}/, '}');
const data = JSON.parse(object);

const selected = {};
const keys = [];
for (let midi = MIN; midi <= MAX; midi += STEP) {
  const name = nameOf(midi);
  const url = data[name];
  if (!url) throw new Error('源采样缺少键: ' + name + ' (midi ' + midi + ')');
  const prefix = 'data:audio/mp3;base64,';
  if (!url.startsWith(prefix)) throw new Error('采样不是 MP3 base64: ' + name);
  selected[name] = url.slice(prefix.length);
  keys.push(midi);
}

const header = `/**
 * 裁剪版 FluidR3 三角钢琴采样（本文件由 scripts/trim-soundfont.mjs 生成，勿手改）。
 * 来源：public/redist/soundfont/acoustic_grand_piano-mp3.js（原样再分发，未改编码）
 * 许可：FluidR3 GM by Frank Wen, CC BY 3.0，署名见同目录 LICENSE.txt
 * 音域 ${nameOf(MIN)}~${nameOf(MAX)} (MIDI ${MIN}~${MAX})，步长 ${STEP} 半音，共 ${keys.length} 键；
 * 中间音高用 playbackRate = 2^((midi-key)/12) 补足，最大音高偏差 ${STEP / 2} 半音。
 * 原始文件 sha256: ${createHash('sha256').update(text).digest('hex')}
 */
`;
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT, header + 'module.exports = ' + JSON.stringify(selected) + ';\n', 'utf8');
writeFileSync(join(OUT_DIR, 'LICENSE.txt'), readFileSync(LICENSE_SRC));

const bytes = statSync(OUT).size;
console.log(`采样 ${keys.length} 键 ${nameOf(MIN)}~${nameOf(MAX)}，步长 ${STEP} 半音`);
console.log(`输出 ${OUT} (${(bytes / 1024).toFixed(1)} KiB)`);
console.log(`署名副本 ${join(OUT_DIR, 'LICENSE.txt')}`);
