/**
 * PCM 分块器测试：任意输入块长都切成 1024 样本块，帧序号连续、由样本位置确立。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { HOP, int16ToFloat32, createPcmBlocker } = require('../../miniprogram/subpackages/practice/utils/pcm.js');

function int16Buffer(values) {
  const buf = new ArrayBuffer(values.length * 2);
  const view = new Int16Array(buf);
  view.set(values);
  return buf;
}

test('Int16 → Float32 归一化', () => {
  const out = int16ToFloat32(int16Buffer([0, 32767, -32768, 16384]));
  assert.ok(Math.abs(out[0]) < 1e-9);
  assert.ok(Math.abs(out[1] - 32767 / 32768) < 1e-9);
  assert.equal(out[2], -1);
  assert.ok(Math.abs(out[3] - 0.5) < 1e-3);
});

test('跨块累积：500+600+988 样本切成整块并保留余量', () => {
  const blocks = [];
  const blocker = createPcmBlocker((block, firstFrame) => blocks.push({ len: block.length, firstFrame }));
  blocker.push(int16Buffer(new Array(500).fill(100)));
  assert.equal(blocks.length, 0);
  blocker.push(int16Buffer(new Array(600).fill(100)));
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0], { len: HOP, firstFrame: 0 });
  blocker.push(int16Buffer(new Array(988).fill(100))); // 余 76 + 988 = 1064 → 1 块余 40
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[1], { len: HOP, firstFrame: HOP });
  assert.equal(blocker.framesDelivered(), 2 * HOP);
});

test('帧序号连续编号，与消息到达时间无关', () => {
  const blocks = [];
  const blocker = createPcmBlocker((block, firstFrame) => blocks.push(firstFrame));
  for (let k = 0; k < 8; k++) blocker.push(int16Buffer(new Array(HOP).fill(1)));
  assert.deepEqual(blocks, [0, 1024, 2048, 3072, 4096, 5120, 6144, 7168]);
});
