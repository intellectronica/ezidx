import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decodeF16LE,
  dotProductF16,
  encodeF16LE,
  l2Normalize,
} from "../src/storage/f16.ts";

describe("f16 encoding and vector math", () => {
  it("encodes 1.0 as IEEE-754 little-endian binary16 (0x00, 0x3c)", () => {
    const bytes = encodeF16LE([1.0, 0.0, -1.0]);
    assert.equal(bytes.byteLength, 6);
    assert.equal(bytes[0], 0x00);
    assert.equal(bytes[1], 0x3c);
    assert.equal(bytes[2], 0x00);
    assert.equal(bytes[3], 0x00);
    assert.equal(bytes[4], 0x00);
    assert.equal(bytes[5], 0xbc);
  });

  it("round-trips normalized vectors within binary16 precision and handles unaligned buffers", () => {
    const raw = new Float32Array(1536);
    for (let i = 0; i < raw.length; i++) raw[i] = Math.sin(i * 0.13);
    const norm = l2Normalize(raw);
    const blob = encodeF16LE(norm);
    const decoded = decodeF16LE(blob);
    assert.equal(decoded.length, 1536);

    const selfDot = dotProductF16(blob, norm);
    assert.ok(Math.abs(selfDot - 1.0) < 1e-3, `expected ~1.0, got ${selfDot}`);

    // Unaligned slice (byteOffset = 1)
    const padded = new Uint8Array(blob.byteLength + 1);
    padded.set(blob, 1);
    const unaligned = padded.subarray(1);
    assert.equal(unaligned.byteOffset % 2, 1);
    const unalignedDot = dotProductF16(unaligned, norm);
    assert.ok(Math.abs(unalignedDot - 1.0) < 1e-3);
  });
});
