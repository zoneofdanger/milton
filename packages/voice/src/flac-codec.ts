// FLAC to PCM and back, only as far as the voice worker needs: it decodes a
// track the Mac app uploaded (16 kHz mono 16-bit, the only format finalize
// accepts) for the energy gate, the transcription windows and bleed tagging,
// and writes a window of a long track as an uncompressed (verbatim) FLAC for
// the provider. Every frame's CRC-8 and CRC-16 is checked; anything outside
// the format is refused with FlacError, never guessed at.
import { FlacError, parseFlac } from "./flac.ts";
import {
  BITS_PER_SAMPLE,
  MAX_TRACK_BYTES,
  MAX_TRACK_SAMPLES,
  SAMPLE_RATE_HZ,
} from "./types.ts";

/** A bit position rounded up to the next byte. Plain arithmetic: `& ~7`
 * works in 32-bit integers and turns negative from 2^31 bits (256 MiB),
 * which a 4-hour track (up to MAX_TRACK_BYTES, about 484 MB) passes. */
export const alignedBits = (pos: number) => Math.ceil(pos / 8) * 8;

const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c8 = i;
  let c16 = i << 8;
  for (let b = 0; b < 8; b++) {
    c8 = c8 & 0x80 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
    c16 = c16 & 0x8000 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
  }
  CRC8[i] = c8;
  CRC16[i] = c16;
}
const crc8 = (b: Uint8Array, from: number, to: number) => {
  let c = 0;
  for (let i = from; i < to; i++) c = CRC8[c ^ b[i]!]!;
  return c;
};
const crc16 = (b: Uint8Array, from: number, to: number) => {
  let c = 0;
  for (let i = from; i < to; i++)
    c = ((c << 8) & 0xffff) ^ CRC16[(c >> 8) ^ b[i]!]!;
  return c;
};

/** Reads bits MSB first. Positions are plain numbers; `>>> 3` and `& 7`
 * on them are exact below 2^32 bits (512 MiB), which decodeFlac keeps by
 * refusing a file over MAX_TRACK_BYTES (`>>>` is unsigned 32-bit, and `& 7`
 * keeps the low bits whatever the high ones). */
class BitReader {
  pos = 0;
  private readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  get bytePos() {
    return this.pos >>> 3;
  }
  read(n: number): number {
    let value = 0;
    while (n > 0) {
      const byte = this.b[this.pos >>> 3];
      if (byte === undefined) throw new FlacError("truncated");
      const avail = 8 - (this.pos & 7);
      const take = avail < n ? avail : n;
      value =
        value * (1 << take) + ((byte >>> (avail - take)) & ((1 << take) - 1));
      this.pos += take;
      n -= take;
    }
    return value;
  }
  signed(n: number): number {
    if (n === 0) return 0;
    const v = this.read(n);
    return v >= 2 ** (n - 1) ? v - 2 ** n : v;
  }
  /** Zero bits before the next one bit, which is consumed. */
  unary(): number {
    let count = 0;
    for (;;) {
      const byte = this.b[this.pos >>> 3];
      if (byte === undefined) throw new FlacError("truncated");
      const off = this.pos & 7;
      const rest = (byte << off) & 0xff;
      if (rest === 0) {
        count += 8 - off;
        this.pos += 8 - off;
        continue;
      }
      const zeros = Math.clz32(rest) - 24;
      this.pos += zeros + 1;
      return count + zeros;
    }
  }
  align() {
    this.pos = alignedBits(this.pos);
  }
}

function blockSize(code: number): number | "8" | "16" {
  if (code === 1) return 192;
  if (code >= 2 && code <= 5) return 576 << (code - 2);
  if (code === 6) return "8";
  if (code === 7) return "16";
  if (code >= 8) return 256 << (code - 8);
  throw new FlacError("unsupported_format");
}

function residual(
  bits: BitReader,
  out: Int32Array,
  order: number,
  size: number,
) {
  const method = bits.read(2);
  if (method > 1) throw new FlacError("unsupported_format");
  const paramBits = method === 0 ? 4 : 5;
  const escape = method === 0 ? 15 : 31;
  const partitionOrder = bits.read(4);
  const partitions = 1 << partitionOrder;
  const perPartition = size >> partitionOrder;
  if (perPartition << partitionOrder !== size || perPartition < order)
    throw new FlacError("unsupported_format");
  let at = order;
  for (let p = 0; p < partitions; p++) {
    const n = p === 0 ? perPartition - order : perPartition;
    const k = bits.read(paramBits);
    if (k === escape) {
      const raw = bits.read(5);
      for (let i = 0; i < n; i++) out[at++] = bits.signed(raw);
    } else
      for (let i = 0; i < n; i++) {
        const u = bits.unary() * 2 ** k + bits.read(k);
        out[at++] = u % 2 ? -(u + 1) / 2 : u / 2;
      }
  }
}

/** Decodes one subframe of `size` samples into s[0..size) and returns s.
 * `s` and `coefs` are the caller's scratch, reused for every frame: a new
 * array per subframe would be tens of thousands of arrays a track (about
 * 920 MB of garbage over a 4-hour one) for the collector to catch up with. */
function subframe(
  bits: BitReader,
  size: number,
  depth: number,
  s: Int32Array,
  coefs: Int32Array,
): Int32Array {
  if (bits.read(1) !== 0) throw new FlacError("unsupported_format");
  const type = bits.read(6);
  let wasted = 0;
  if (bits.read(1)) wasted = bits.unary() + 1;
  const bps = depth - wasted;
  if (bps <= 0) throw new FlacError("unsupported_format");
  if (type === 0) {
    s.fill(bits.signed(bps), 0, size);
  } else if (type === 1) {
    for (let i = 0; i < size; i++) s[i] = bits.signed(bps);
  } else if (type >= 8 && type <= 12) {
    const order = type - 8;
    if (order > size) throw new FlacError("unsupported_format");
    for (let i = 0; i < order; i++) s[i] = bits.signed(bps);
    residual(bits, s, order, size);
    for (let i = order; i < size; i++) {
      const r = s[i]!;
      s[i] =
        order === 0
          ? r
          : order === 1
            ? r + s[i - 1]!
            : order === 2
              ? r + 2 * s[i - 1]! - s[i - 2]!
              : order === 3
                ? r + 3 * s[i - 1]! - 3 * s[i - 2]! + s[i - 3]!
                : r + 4 * s[i - 1]! - 6 * s[i - 2]! + 4 * s[i - 3]! - s[i - 4]!;
    }
  } else if (type >= 32) {
    const order = type - 31;
    if (order > size) throw new FlacError("unsupported_format");
    for (let i = 0; i < order; i++) s[i] = bits.signed(bps);
    const precision = bits.read(4) + 1;
    if (precision === 16) throw new FlacError("unsupported_format");
    const shift = bits.signed(5);
    if (shift < 0) throw new FlacError("unsupported_format");
    for (let i = 0; i < order; i++) coefs[i] = bits.signed(precision);
    residual(bits, s, order, size);
    const scale = 2 ** shift;
    for (let i = order; i < size; i++) {
      let sum = 0;
      for (let j = 0; j < order; j++) sum += coefs[j]! * s[i - j - 1]!;
      s[i] = s[i]! + Math.floor(sum / scale);
    }
  } else throw new FlacError("unsupported_format");
  if (wasted) for (let i = 0; i < size; i++) s[i] = s[i]! * 2 ** wasted;
  return s;
}

/** Decodes a whole FLAC file the Mac app recorded (16 kHz mono 16-bit, as
 * parseFlac checks) to its samples. */
export function decodeFlac(bytes: Uint8Array): Int16Array {
  // Bit positions stay under 2^32 (BitReader).
  if (bytes.length > MAX_TRACK_BYTES) throw new FlacError("unsupported_format");
  const info = parseFlac(bytes);
  // Refused before the buffer is allocated: a forged STREAMINFO can claim
  // 2^36 samples.
  if (info.totalSamples > MAX_TRACK_SAMPLES)
    throw new FlacError("unsupported_format");
  const pcm = new Int16Array(info.totalSamples);
  // Scratch for every subframe, sized from STREAMINFO's largest block and
  // grown only for a frame that claims more (at most 65,536 samples); LPC
  // orders run to 32.
  let scratch = new Int32Array(info.maxBlockSize);
  const coefs = new Int32Array(32);
  const bits = new BitReader(bytes);
  bits.pos = info.audioOffset * 8;
  let written = 0;
  while (written < info.totalSamples) {
    const start = bits.bytePos;
    if (start + 2 > bytes.length) throw new FlacError("truncated");
    if (bits.read(14) !== 0x3ffe || bits.read(1) !== 0)
      throw new FlacError("no_audio_frames");
    bits.read(1); // blocking strategy: fixed or variable, read the same here
    const sizeCode = bits.read(4);
    const rateCode = bits.read(4);
    const channelCode = bits.read(4);
    const depthCode = bits.read(3);
    if (bits.read(1) !== 0 || channelCode !== 0)
      throw new FlacError("unsupported_format");
    if (depthCode !== 0 && depthCode !== 4)
      throw new FlacError("unsupported_format");
    // The frame or sample number, UTF-8 coded; its value is not needed.
    const first = bits.read(8);
    let extra = 0;
    for (let mask = 0x80; first & mask && mask > 1; mask >>= 1) extra++;
    if (extra === 1 || extra > 7) throw new FlacError("no_audio_frames");
    for (let i = 1; i < extra; i++) bits.read(8);
    const coded = blockSize(sizeCode);
    const size =
      coded === "8"
        ? bits.read(8) + 1
        : coded === "16"
          ? bits.read(16) + 1
          : coded;
    // Every frame must be 16 kHz: inherited from STREAMINFO (0), the 16 kHz
    // code (5), or an explicit 16 kHz in kHz (12), Hz (13) or tens of Hz (14).
    if (rateCode === 12) {
      if (bits.read(8) !== 16) throw new FlacError("unsupported_format");
    } else if (rateCode === 13) {
      if (bits.read(16) !== 16_000) throw new FlacError("unsupported_format");
    } else if (rateCode === 14) {
      if (bits.read(16) !== 1_600) throw new FlacError("unsupported_format");
    } else if (rateCode !== 0 && rateCode !== 5)
      throw new FlacError("unsupported_format");
    const headerEnd = bits.bytePos;
    if (bits.read(8) !== crc8(bytes, start, headerEnd))
      throw new FlacError("no_audio_frames");
    if (size > scratch.length) scratch = new Int32Array(size);
    const samples = subframe(bits, size, BITS_PER_SAMPLE, scratch, coefs);
    bits.align();
    const footer = bits.bytePos;
    if (bits.read(16) !== crc16(bytes, start, footer))
      throw new FlacError("no_audio_frames");
    // A frame past STREAMINFO's count is refused, never cut to fit.
    if (written + size > info.totalSamples)
      throw new FlacError("unsupported_format");
    for (let i = 0; i < size; i++) {
      const v = samples[i]!;
      if (v < -32768 || v > 32767) throw new FlacError("unsupported_format");
      pcm[written + i] = v;
    }
    written += size;
  }
  // Nothing may follow the last frame: trailing frames or bytes are refused.
  if (bits.bytePos !== bytes.length) throw new FlacError("unsupported_format");
  return pcm;
}

const BLOCK = 4096;
/** Bytes of a frame number coded as UTF-8 (at most 4 here: a 4-hour track
 * has 56,250 frames of 4,096 samples). */
const frameNumberBytes = (f: number) =>
  f < 0x80 ? 1 : f < 0x800 ? 2 : f < 0x10000 ? 3 : 4;

/** A FLAC file holding `pcm` uncompressed (verbatim subframes), 16 kHz mono
 * 16-bit, for sending one window of a long track to a provider. The buffer is
 * sized exactly, so it is returned as allocated: a 10-minute window is about
 * 19 MB, and a trimming copy would hold two of them at once. */
export function encodeFlacVerbatim(pcm: Int16Array): Uint8Array {
  if (pcm.length === 0) throw new FlacError("no_samples");
  const frames = Math.ceil(pcm.length / BLOCK);
  // The 42-byte marker and STREAMINFO, then per frame: sync, block size and
  // rate, channels and depth (4 bytes), the frame number, an explicit size
  // for the short last frame (2), CRC-8 (1), the subframe header (1), the
  // samples, CRC-16 (2).
  let size = 42;
  for (let f = 0; f < frames; f++) {
    const n = Math.min(BLOCK, pcm.length - f * BLOCK);
    size += 4 + frameNumberBytes(f) + (n === BLOCK ? 0 : 2) + 2 + n * 2 + 2;
  }
  const out = new Uint8Array(size);
  out.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34], 0);
  const minBlock = Math.max(16, Math.min(BLOCK, pcm.length));
  const info = new Uint8Array(34);
  info.set([minBlock >> 8, minBlock & 0xff, BLOCK >> 8, BLOCK & 0xff], 0);
  const packed =
    (BigInt(SAMPLE_RATE_HZ) << 44n) |
    (0n << 41n) |
    (BigInt(BITS_PER_SAMPLE - 1) << 36n) |
    BigInt(pcm.length);
  for (let i = 0; i < 8; i++)
    info[10 + i] = Number((packed >> BigInt(56 - 8 * i)) & 0xffn);
  out.set(info, 8);
  let at = 42;
  for (let f = 0; f < frames; f++) {
    const start = at;
    const n = Math.min(BLOCK, pcm.length - f * BLOCK);
    out[at++] = 0xff;
    out[at++] = 0xf8;
    out[at++] = ((n === BLOCK ? 12 : 7) << 4) | 5; // 4096 or explicit; 16 kHz
    out[at++] = (0 << 4) | (4 << 1); // mono, 16-bit
    if (f < 0x80) out[at++] = f;
    else if (f < 0x800) {
      out[at++] = 0xc0 | (f >> 6);
      out[at++] = 0x80 | (f & 0x3f);
    } else if (f < 0x10000) {
      out[at++] = 0xe0 | (f >> 12);
      out[at++] = 0x80 | ((f >> 6) & 0x3f);
      out[at++] = 0x80 | (f & 0x3f);
    } else {
      out[at++] = 0xf0 | (f >> 18);
      out[at++] = 0x80 | ((f >> 12) & 0x3f);
      out[at++] = 0x80 | ((f >> 6) & 0x3f);
      out[at++] = 0x80 | (f & 0x3f);
    }
    if (n !== BLOCK) {
      out[at++] = (n - 1) >> 8;
      out[at++] = (n - 1) & 0xff;
    }
    out[at] = crc8(out, start, at);
    at++;
    out[at++] = 0x02; // padding bit, VERBATIM, no wasted bits
    for (let i = 0; i < n; i++) {
      const v = pcm[f * BLOCK + i]! & 0xffff;
      out[at++] = v >> 8;
      out[at++] = v & 0xff;
    }
    const c = crc16(out, start, at);
    out[at++] = c >> 8;
    out[at++] = c & 0xff;
  }
  if (at !== out.length) throw new Error("verbatim FLAC size mismatch");
  return out;
}
