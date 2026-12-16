// Checks that an uploaded track is the FLAC the Mac app records (16 kHz, mono,
// 16-bit) before any provider sees it, from its header alone: the fLaC
// marker, a STREAMINFO block first, the metadata blocks within the bytes, and
// a frame sync after them. It decodes no audio.
import { BITS_PER_SAMPLE, CHANNELS, SAMPLE_RATE_HZ } from "./types.ts";

export type FlacErrorCode =
  | "not_flac"
  | "truncated"
  | "no_streaminfo"
  | "unsupported_format"
  | "no_samples"
  | "no_audio_frames";

export class FlacError extends Error {
  readonly code: FlacErrorCode;
  constructor(code: FlacErrorCode) {
    super(`flac_${code}`);
    this.name = "FlacError";
    this.code = code;
  }
}

export interface FlacInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  totalSamples: number;
  /** Whole milliseconds of audio, rounded down. */
  durationMs: number;
  minBlockSize: number;
  maxBlockSize: number;
  /** Byte offset of the first audio frame. */
  audioOffset: number;
}

const MAGIC = [0x66, 0x4c, 0x61, 0x43]; // "fLaC"
const STREAMINFO = 0;
const STREAMINFO_LENGTH = 34;

/** Parses and verifies a FLAC header; throws FlacError on anything else. */
export function parseFlac(bytes: Uint8Array): FlacInfo {
  if (bytes.length < 4 || MAGIC.some((b, i) => bytes[i] !== b))
    throw new FlacError("not_flac");
  let at = 4;
  let info: Omit<FlacInfo, "audioOffset"> | undefined;
  for (let first = true; ; first = false) {
    if (at + 4 > bytes.length) throw new FlacError("truncated");
    const header = bytes[at]!;
    const last = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length =
      (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!;
    at += 4;
    if (at + length > bytes.length) throw new FlacError("truncated");
    if (first) {
      if (type !== STREAMINFO || length !== STREAMINFO_LENGTH)
        throw new FlacError("no_streaminfo");
      info = streamInfo(bytes.subarray(at, at + length));
    }
    at += length;
    if (last) break;
  }
  // A frame starts with the 14-bit sync code 0b11111111111110 (0xFFF8 or 0xFFF9).
  if (
    at + 2 > bytes.length ||
    bytes[at] !== 0xff ||
    (bytes[at + 1]! & 0xfe) !== 0xf8
  )
    throw new FlacError("no_audio_frames");
  return { ...info!, audioOffset: at };
}

function streamInfo(b: Uint8Array): Omit<FlacInfo, "audioOffset"> {
  const minBlockSize = (b[0]! << 8) | b[1]!;
  const maxBlockSize = (b[2]! << 8) | b[3]!;
  // Bytes 10..17: sample rate (20 bits), channels - 1 (3), bits - 1 (5),
  // total samples (36).
  const sampleRate = (b[10]! << 12) | (b[11]! << 4) | (b[12]! >> 4);
  const channels = ((b[12]! >> 1) & 0x07) + 1;
  const bitsPerSample = (((b[12]! & 0x01) << 4) | (b[13]! >> 4)) + 1;
  const totalSamples =
    (b[13]! & 0x0f) * 2 ** 32 +
    ((b[14]! << 24) >>> 0) +
    (b[15]! << 16) +
    (b[16]! << 8) +
    b[17]!;
  if (minBlockSize < 16 || maxBlockSize < minBlockSize)
    throw new FlacError("no_streaminfo");
  if (
    sampleRate !== SAMPLE_RATE_HZ ||
    channels !== CHANNELS ||
    bitsPerSample !== BITS_PER_SAMPLE
  )
    throw new FlacError("unsupported_format");
  if (totalSamples === 0) throw new FlacError("no_samples");
  return {
    sampleRate,
    channels,
    bitsPerSample,
    totalSamples,
    durationMs: Math.floor((totalSamples * 1000) / sampleRate),
    minBlockSize,
    maxBlockSize,
  };
}
