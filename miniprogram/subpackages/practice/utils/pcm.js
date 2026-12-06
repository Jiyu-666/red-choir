/**
 * PCM 分块器：把录音回调送达的 Int16 PCM 块累积成分析步长（1024 样本）块，
 * 并维护以采样帧计数的序号。调用方可显式标记采样缺口。
 * 纯逻辑，不依赖 wx 接口，可在 Node 下测试。
 */

const HOP = 1024;

/** Int16 ArrayBuffer → Float32Array（-1..1）。 */
function int16ToFloat32(buffer) {
  const view = new Int16Array(buffer);
  const out = new Float32Array(view.length);
  for (let i = 0; i < view.length; i++) out[i] = view[i] / 32768;
  return out;
}

/**
 * createPcmBlocker(onBlock)
 * onBlock(block: Float32Array(1024), firstFrame: number)
 * 输入块长度任意；跨块余量内部留存；未标记缺口时帧序号从 0 连续编号。
 */
function createPcmBlocker(onBlock) {
  let carry = new Float32Array(0);
  let nextFrame = 0; // carry[0] 对应的绝对帧序号
  return {
    push(int16Buffer) {
      const incoming = int16ToFloat32(int16Buffer);
      let merged;
      if (carry.length) {
        merged = new Float32Array(carry.length + incoming.length);
        merged.set(carry, 0);
        merged.set(incoming, carry.length);
      } else {
        merged = incoming;
      }
      let offset = 0;
      while (merged.length - offset >= HOP) {
        onBlock(merged.subarray(offset, offset + HOP), nextFrame);
        offset += HOP;
        nextFrame += HOP;
      }
      carry = merged.slice(offset);
    },
    /** 缺口两侧的样本不能拼成同一分析块。 */
    skip(missingFrames) {
      nextFrame += carry.length + missingFrames;
      carry = new Float32Array(0);
    },
    /** 下一块的绝对帧序号（不含 carry 中未成块的余量）。 */
    framesDelivered() { return nextFrame; },
    reset() { carry = new Float32Array(0); nextFrame = 0; },
  };
}

module.exports = { HOP, int16ToFloat32, createPcmBlocker };
