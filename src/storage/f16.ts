// Pure-TS IEEE-754 binary16 (little-endian) encoding, decoding & dot product.
// Uses native Float16Array when available (Node 26+, Bun 1.5+), with a pure-TS
// LUT fallback for older runtimes (e.g. Node 22/24).

const HAS_FLOAT16: boolean = typeof (globalThis as { Float16Array?: unknown }).Float16Array === "function";

type Float16ArrayConstructor = new (input: ArrayBufferLike | ArrayLike<number>, byteOffset?: number, length?: number) => {
  readonly length: number;
  readonly buffer: ArrayBufferLike;
  readonly byteOffset: number;
  readonly byteLength: number;
  [index: number]: number;
};

function getNativeFloat16Ctor(): Float16ArrayConstructor | undefined {
  return HAS_FLOAT16
    ? (globalThis as unknown as { Float16Array: Float16ArrayConstructor }).Float16Array
    : undefined;
}

function halfToFloat32Scalar(h: number): number {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 0x1f) {
    return f ? Number.NaN : (s ? -1 : 1) * Number.POSITIVE_INFINITY;
  }
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

let cachedLut: Float32Array | undefined;

export function getFloat16Lut(): Float32Array {
  if (!cachedLut) {
    cachedLut = new Float32Array(65_536);
    for (let i = 0; i < 65_536; i++) {
      cachedLut[i] = halfToFloat32Scalar(i);
    }
  }
  return cachedLut;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

export function float32ToHalfBits(value: number): number {
  f32Scratch[0] = value;
  const x = u32Scratch[0] ?? 0;
  const sign = (x >> 16) & 0x8000;
  const exp = ((x >> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;

  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >> (1 - exp);
    if ((mant & 0x00001000) !== 0) mant += 0x00002000;
    return sign | (mant >> 13);
  }
  if (exp === 0xff - (127 - 15)) {
    if (mant === 0) return sign | 0x7c00;
    const nanMant = mant >> 13;
    return sign | 0x7c00 | (nanMant === 0 ? 1 : nanMant);
  }
  if (exp >= 31) return sign | 0x7c00;
  if ((mant & 0x00001000) !== 0) {
    mant += 0x00002000;
    if ((mant & 0x00800000) !== 0) {
      mant = 0;
      const newExp = exp + 1;
      if (newExp >= 31) return sign | 0x7c00;
      return sign | (newExp << 10);
    }
  }
  return sign | (exp << 10) | (mant >> 13);
}

export function encodeF16LE(vec: Float32Array | readonly number[]): Uint8Array {
  const n = vec.length;
  const out = new Uint8Array(n * 2);
  const view = new DataView(out.buffer);
  const NativeF16 = getNativeFloat16Ctor();
  if (NativeF16 && isLittleEndianHost()) {
    const f16 = new NativeF16(out.buffer, 0, n);
    for (let i = 0; i < n; i++) {
      f16[i] = vec[i] ?? 0;
    }
    return out;
  }
  for (let i = 0; i < n; i++) {
    view.setUint16(i * 2, float32ToHalfBits(vec[i] ?? 0), true);
  }
  return out;
}

export function decodeF16LE(blob: Uint8Array): Float32Array {
  const n = Math.floor(blob.byteLength / 2);
  const out = new Float32Array(n);
  const NativeF16 = getNativeFloat16Ctor();
  if (NativeF16 && isLittleEndianHost() && blob.byteOffset % 2 === 0) {
    const f16 = new NativeF16(blob.buffer, blob.byteOffset, n);
    for (let i = 0; i < n; i++) {
      out[i] = f16[i] ?? 0;
    }
    return out;
  }
  const lut = getFloat16Lut();
  const view = new DataView(blob.buffer, blob.byteOffset, n * 2);
  for (let i = 0; i < n; i++) {
    out[i] = lut[view.getUint16(i * 2, true)] ?? 0;
  }
  return out;
}

export function encodeF32LE(vec: Float32Array | readonly number[]): Uint8Array {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  if (isLittleEndianHost()) {
    return new Uint8Array(f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength));
  }
  const out = new Uint8Array(f32.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < f32.length; i++) {
    view.setFloat32(i * 4, f32[i] ?? 0, true);
  }
  return out;
}

export function decodeF32LE(blob: Uint8Array): Float32Array {
  const n = Math.floor(blob.byteLength / 4);
  if (isLittleEndianHost() && blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, n);
  }
  const copy = new Uint8Array(n * 4);
  copy.set(blob.subarray(0, n * 4));
  if (isLittleEndianHost()) {
    return new Float32Array(copy.buffer, 0, n);
  }
  const view = new DataView(copy.buffer);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

export function dotProductF16(blob: Uint8Array, query: Float32Array): number {
  const dims = query.length;
  if (blob.byteLength < dims * 2) return Number.NEGATIVE_INFINITY;
  const NativeF16 = getNativeFloat16Ctor();
  if (NativeF16 && isLittleEndianHost() && blob.byteOffset % 2 === 0) {
    const f16 = new NativeF16(blob.buffer, blob.byteOffset, dims);
    let sum = 0;
    for (let i = 0; i < dims; i++) {
      sum += (f16[i] ?? 0) * (query[i] ?? 0);
    }
    return sum;
  }
  const lut = getFloat16Lut();
  if (isLittleEndianHost() && blob.byteOffset % 2 === 0) {
    const u16 = new Uint16Array(blob.buffer, blob.byteOffset, dims);
    let sum = 0;
    for (let i = 0; i < dims; i++) {
      sum += (lut[u16[i] ?? 0] ?? 0) * (query[i] ?? 0);
    }
    return sum;
  }
  const view = new DataView(blob.buffer, blob.byteOffset, dims * 2);
  let sum = 0;
  for (let i = 0; i < dims; i++) {
    sum += (lut[view.getUint16(i * 2, true)] ?? 0) * (query[i] ?? 0);
  }
  return sum;
}

export function dotProductF32(blob: Uint8Array, query: Float32Array): number {
  const dims = query.length;
  if (blob.byteLength < dims * 4) return Number.NEGATIVE_INFINITY;
  const f32 = decodeF32LE(blob);
  let sum = 0;
  for (let i = 0; i < dims; i++) {
    sum += (f32[i] ?? 0) * (query[i] ?? 0);
  }
  return sum;
}

export function l2Normalize(vec: Float32Array | readonly number[]): Float32Array {
  const out = vec instanceof Float32Array ? vec.slice() : Float32Array.from(vec);
  let normSq = 0;
  for (let i = 0; i < out.length; i++) {
    const v = out[i] ?? 0;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0 || Math.abs(norm - 1) <= 1e-4) return out;
  const inv = 1 / norm;
  for (let i = 0; i < out.length; i++) {
    out[i] = (out[i] ?? 0) * inv;
  }
  return out;
}

export function vectorToJsonArray(vec: Float32Array): string {
  const parts: string[] = [];
  for (let i = 0; i < vec.length; i++) {
    parts.push(String(vec[i] ?? 0));
  }
  return `[${parts.join(",")}]`;
}

let cachedLE: boolean | undefined;

function isLittleEndianHost(): boolean {
  if (cachedLE === undefined) {
    const buf = new ArrayBuffer(2);
    new Uint8Array(buf)[0] = 0x01;
    cachedLE = new Uint16Array(buf)[0] === 0x0001;
  }
  return cachedLE;
}
