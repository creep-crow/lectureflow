/**
 * Slice-based container metadata duration prober and streaming demuxer.
 *
 * Reads only bounded slices (`file.slice(start, end)`) so multi-hour 200 MiB
 * media files never need to be loaded into a contiguous ArrayBuffer.
 */

export type SliceableMediaFile = {
  readonly name: string;
  readonly size: number;
  readonly type?: string;
  slice?: (start?: number, end?: number, contentType?: string) => Blob;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

export type ProbedMediaInfo = {
  durationSeconds?: number;
  /**
   * True when durationSeconds comes from authoritative container metadata
   * (e.g. WAV data size, MP3 Xing/Info/VBRI, MP4 mvhd, FLAC STREAMINFO, Ogg granule, WebM Info).
   * False when durationSeconds is only a heuristic estimate (e.g. MP3 without Xing/VBRI)
   * and must be used for progress estimation only, not pre-decode 2h rejection.
   */
  durationReliable?: boolean;
  sampleRate?: number;
  numberOfChannels?: number;
  container?: "wav" | "mp3" | "mp4" | "flac" | "ogg" | "webm";
};

export type ProbeDurationOptions = {
  signal?: AbortSignal;
  /** Skip HTMLMediaElement fallback (e.g. in workers or tests). */
  disableHtmlAudioFallback?: boolean;
};

export type DemuxedAudioConfig = {
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
  description?: Uint8Array;
  /**
   * When explicitly false, numberOfChannels is a fallback placeholder rather than
   * an authoritative channel count from container/codec metadata (e.g. MP4 AAC with
   * channelConfiguration=0 in-band PCE or an unmapped channelConfiguration), so
   * decoded-memory bounds scanning must not trust it as an upper bound.
   */
  channelCountVerified?: boolean;
};

export type DemuxedAudioPacket = {
  data: Uint8Array;
  timestampUs: number;
  durationUs?: number;
  keyframe: boolean;
};

export type WavStreamInfo = {
  sampleRate: number;
  numberOfChannels: number;
  bitsPerSample: number;
  audioFormat: number; // 1 = PCM, 3 = IEEE float, 0xFFFE = WAVE_FORMAT_EXTENSIBLE
  /** Resolved SubFormat tag (1 = PCM, 3 = IEEE float) when audioFormat === 0xFFFE. */
  subFormat?: number;
  dataOffset: number;
  dataSize: number;
};

const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
// KSDATAFORMAT_SUBTYPE base GUID tail (bytes 2..15 after 16-bit format tag):
// {0000xxxx-0000-0010-8000-00aa00389b71}
const KS_SUBFORMAT_GUID_TAIL = [
  0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00,
  0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
] as const;

export function resolveWavPcmFormat(info: WavStreamInfo): 1 | 3 | null {
  const fmt =
    info.audioFormat === WAVE_FORMAT_EXTENSIBLE
      ? info.subFormat
      : info.audioFormat;
  if (fmt === 1 || fmt === 3) return fmt;
  return null;
}

const READ_BLOCK_BYTES = 256 * 1024; // 256 KiB bounded streaming read window

async function readSlice(
  file: SliceableMediaFile,
  start: number,
  end: number,
): Promise<Uint8Array> {
  const clampedStart = Math.max(0, Math.min(file.size, start));
  const clampedEnd = Math.max(clampedStart, Math.min(file.size, end));
  if (clampedEnd <= clampedStart) return new Uint8Array(0);
  if (typeof file.slice === "function") {
    const blob = file.slice(clampedStart, clampedEnd);
    const buf = await blob.arrayBuffer();
    return new Uint8Array(buf);
  }
  if (typeof file.arrayBuffer === "function") {
    const buf = await file.arrayBuffer();
    return new Uint8Array(buf, clampedStart, Math.min(clampedEnd, buf.byteLength) - clampedStart);
  }
  return new Uint8Array(0);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let s = "";
  const end = Math.min(bytes.length, offset + length);
  for (let i = offset; i < end; i++) {
    s += String.fromCharCode(bytes[i]);
  }
  return s;
}

function u16le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

function u32le(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}

function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function u64be(b: Uint8Array, o: number): number {
  return u32be(b, o) * 4294967296 + u32be(b, o + 4);
}

// ---------------------------------------------------------------------------
// 1. WAV (RIFF / WAVE)
// ---------------------------------------------------------------------------

export async function parseWavHeader(
  file: SliceableMediaFile,
): Promise<WavStreamInfo | null> {
  if (file.size < 44) return null;
  const head = await readSlice(file, 0, Math.min(file.size, 65536));
  if (head.length < 12) return null;
  if (ascii(head, 0, 4) !== "RIFF" || ascii(head, 8, 4) !== "WAVE") {
    return null;
  }

  let audioFormat = 0;
  let subFormat: number | undefined;
  let numberOfChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= file.size) {
    let chunkHeader: Uint8Array;
    if (offset + 8 <= head.length) {
      chunkHeader = head.subarray(offset, offset + 8);
    } else {
      chunkHeader = await readSlice(file, offset, offset + 8);
      if (chunkHeader.length < 8) break;
    }
    const id = ascii(chunkHeader, 0, 4);
    const size = u32le(chunkHeader, 4);
    const bodyOffset = offset + 8;

    if (id === "fmt " && size >= 16) {
      const fmtReadLen = Math.min(size, 40);
      const fmt =
        bodyOffset + fmtReadLen <= head.length
          ? head.subarray(bodyOffset, bodyOffset + fmtReadLen)
          : await readSlice(file, bodyOffset, bodyOffset + fmtReadLen);
      if (fmt.length >= 16) {
        audioFormat = u16le(fmt, 0);
        numberOfChannels = u16le(fmt, 2);
        sampleRate = u32le(fmt, 4);
        bitsPerSample = u16le(fmt, 14);
        subFormat = undefined;
        if (
          audioFormat === WAVE_FORMAT_EXTENSIBLE &&
          fmt.length >= 40 &&
          u16le(fmt, 16) >= 22
        ) {
          let matchesBaseGuid = true;
          for (let i = 0; i < KS_SUBFORMAT_GUID_TAIL.length; i++) {
            if (fmt[26 + i] !== KS_SUBFORMAT_GUID_TAIL[i]) {
              matchesBaseGuid = false;
              break;
            }
          }
          if (matchesBaseGuid) {
            const tag = u16le(fmt, 24);
            if (tag === 1 || tag === 3) {
              subFormat = tag;
            }
          }
        }
      }
    } else if (id === "data") {
      dataOffset = bodyOffset;
      dataSize = Math.min(size, Math.max(0, file.size - bodyOffset));
      break;
    }

    const paddedSize = size + (size & 1);
    if (paddedSize <= 0 && size !== 0) break;
    offset = bodyOffset + paddedSize;
  }

  if (
    dataOffset < 0 ||
    sampleRate <= 0 ||
    numberOfChannels <= 0 ||
    bitsPerSample <= 0
  ) {
    return null;
  }

  return {
    sampleRate,
    numberOfChannels,
    bitsPerSample,
    audioFormat,
    ...(subFormat !== undefined ? { subFormat } : {}),
    dataOffset,
    dataSize,
  };
}

/**
 * Streams PCM WAV data directly to mono Float32 frames in bounded 64 KiB slices
 * without needing WebCodecs AudioDecoder.
 */
export async function* demuxWavMonoFloat32Stream(
  file: SliceableMediaFile,
  info: WavStreamInfo,
  signal?: AbortSignal,
): AsyncGenerator<Float32Array> {
  const effectiveFormat = resolveWavPcmFormat(info);
  const bytesPerSample = info.bitsPerSample / 8;
  const blockAlign = bytesPerSample * info.numberOfChannels;
  if (
    effectiveFormat === null ||
    !Number.isInteger(bytesPerSample) ||
    blockAlign <= 0
  ) {
    throw new Error("UNSUPPORTED_WAV_FORMAT");
  }
  if (
    effectiveFormat === 1 &&
    info.bitsPerSample !== 8 &&
    info.bitsPerSample !== 16 &&
    info.bitsPerSample !== 24 &&
    info.bitsPerSample !== 32
  ) {
    throw new Error("UNSUPPORTED_WAV_FORMAT");
  }
  if (effectiveFormat === 3 && info.bitsPerSample !== 32) {
    throw new Error("UNSUPPORTED_WAV_FORMAT");
  }

  const end = info.dataOffset + info.dataSize;
  const alignedBlock = Math.max(blockAlign, Math.floor(65536 / blockAlign) * blockAlign);
  let pos = info.dataOffset;

  while (pos < end) {
    if (signal?.aborted) return;
    const nextEnd = Math.min(end, pos + alignedBlock);
    const chunk = await readSlice(file, pos, nextEnd);
    if (chunk.length < blockAlign) break;

    const frames = Math.floor(chunk.length / blockAlign);
    const mono = new Float32Array(frames);
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const channels = info.numberOfChannels;
    const invCh = 1 / channels;

    for (let f = 0; f < frames; f++) {
      let sum = 0;
      const frameBase = f * blockAlign;
      for (let c = 0; c < channels; c++) {
        const o = frameBase + c * bytesPerSample;
        if (effectiveFormat === 3) {
          sum += view.getFloat32(o, true);
        } else if (info.bitsPerSample === 16) {
          sum += view.getInt16(o, true) / 32768;
        } else if (info.bitsPerSample === 8) {
          sum += (chunk[o] - 128) / 128;
        } else if (info.bitsPerSample === 24) {
          let val = chunk[o] | (chunk[o + 1] << 8) | (chunk[o + 2] << 16);
          if (val & 0x800000) val |= ~0xffffff;
          sum += val / 8388608;
        } else if (info.bitsPerSample === 32) {
          sum += view.getInt32(o, true) / 2147483648;
        }
      }
      mono[f] = sum * invCh;
    }

    yield mono;
    pos += frames * blockAlign;
  }
}

// ---------------------------------------------------------------------------
// 2. MP3 (MPEG-1 / MPEG-2 / MPEG-2.5 Layer III)
// ---------------------------------------------------------------------------

const MP3_BITRATES_V1_L3 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];
const MP3_BITRATES_V2_L3 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
];
const MP3_SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000], // MPEG 2.5
};

type Mp3FrameHeader = {
  versionBits: number;
  layerBits: number;
  bitrateBps: number;
  sampleRate: number;
  padding: number;
  channels: number;
  samplesPerFrame: number;
  frameLength: number;
};

function parseMp3FrameHeader(
  buf: Uint8Array,
  offset: number,
): Mp3FrameHeader | null {
  if (offset + 4 > buf.length) return null;
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const b3 = buf[offset + 3];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (versionBits === 1 || layerBits !== 1) return null; // Layer III only

  const bitrateIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) return null;

  const srTable = MP3_SAMPLE_RATES[versionBits];
  if (!srTable) return null;
  const sampleRate = srTable[srIdx];
  const bitrateKbps =
    versionBits === 3
      ? MP3_BITRATES_V1_L3[bitrateIdx]
      : MP3_BITRATES_V2_L3[bitrateIdx];
  if (!bitrateKbps) return null;

  const bitrateBps = bitrateKbps * 1000;
  const samplesPerFrame = versionBits === 3 ? 1152 : 576;
  const frameLength =
    Math.floor(((samplesPerFrame / 8) * bitrateBps) / sampleRate) + padding;
  if (frameLength < 4) return null;

  const channelMode = (b3 >> 6) & 0x03;
  const channels = channelMode === 3 ? 1 : 2;

  return {
    versionBits,
    layerBits,
    bitrateBps,
    sampleRate,
    padding,
    channels,
    samplesPerFrame,
    frameLength,
  };
}

function parseId3v2Size(buf: Uint8Array): number {
  if (buf.length < 10) return 0;
  if (buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return 0; // "ID3"
  const flags = buf[5];
  const size =
    ((buf[6] & 0x7f) << 21) |
    ((buf[7] & 0x7f) << 14) |
    ((buf[8] & 0x7f) << 7) |
    (buf[9] & 0x7f);
  const footer = flags & 0x10 ? 10 : 0;
  return 10 + size + footer;
}

function findFirstMp3FrameOffset(buf: Uint8Array, start = 0): number {
  const limit = buf.length - 4;
  for (let i = start; i <= limit; i++) {
    const h = parseMp3FrameHeader(buf, i);
    if (!h) continue;
    // Validate next frame header if inside buffer to avoid false sync matches.
    const next = i + h.frameLength;
    if (next + 4 <= buf.length) {
      const h2 = parseMp3FrameHeader(buf, next);
      if (h2 && h2.sampleRate === h.sampleRate) {
        return i;
      }
    } else if (i === start) {
      return i;
    }
  }
  return -1;
}

async function probeMp3(file: SliceableMediaFile): Promise<ProbedMediaInfo | null> {
  if (file.size < 16) return null;
  const prefix = await readSlice(file, 0, Math.min(file.size, 10));
  const id3Size = parseId3v2Size(prefix);
  if (id3Size >= file.size) return null;

  const probeStart = id3Size;
  const probeWindow = await readSlice(
    file,
    probeStart,
    Math.min(file.size, probeStart + 32768),
  );
  const firstRel = findFirstMp3FrameOffset(probeWindow, 0);
  if (firstRel < 0) return null;

  const first = parseMp3FrameHeader(probeWindow, firstRel);
  if (!first) return null;

  // Check for Xing / Info header inside the first frame
  const sideInfoSize =
    first.versionBits === 3
      ? first.channels === 1
        ? 17
        : 32
      : first.channels === 1
        ? 9
        : 17;
  const xingOffset = firstRel + 4 + sideInfoSize;
  if (xingOffset + 12 <= probeWindow.length) {
    const tag = ascii(probeWindow, xingOffset, 4);
    if (tag === "Xing" || tag === "Info") {
      const flags = u32be(probeWindow, xingOffset + 4);
      if (flags & 0x01) {
        const frameCount = u32be(probeWindow, xingOffset + 8);
        if (frameCount > 0) {
          return {
            container: "mp3",
            sampleRate: first.sampleRate,
            numberOfChannels: first.channels,
            durationSeconds: (frameCount * first.samplesPerFrame) / first.sampleRate,
            durationReliable: true,
          };
        }
      }
    }
  }

  // Check for VBRI header (always at frameStart + 4 + 32)
  const vbriOffset = firstRel + 36;
  if (vbriOffset + 18 <= probeWindow.length && ascii(probeWindow, vbriOffset, 4) === "VBRI") {
    const frameCount = u32be(probeWindow, vbriOffset + 14);
    if (frameCount > 0) {
      return {
        container: "mp3",
        sampleRate: first.sampleRate,
        numberOfChannels: first.channels,
        durationSeconds: (frameCount * first.samplesPerFrame) / first.sampleRate,
        durationReliable: true,
      };
    }
  }

  // Verify whether frames have constant bitrate (CBR). If VBR without Xing/VBRI,
  // leave durationSeconds undefined so streaming duration guard handles it.
  let pos = firstRel;
  let checkedFrames = 0;
  let isCbr = true;
  while (checkedFrames < 8 && pos + 4 <= probeWindow.length) {
    const h = parseMp3FrameHeader(probeWindow, pos);
    if (!h) break;
    if (h.bitrateBps !== first.bitrateBps) {
      isCbr = false;
      break;
    }
    pos += h.frameLength;
    checkedFrames++;
  }

  if (!isCbr || checkedFrames < 2) {
    return {
      container: "mp3",
      sampleRate: first.sampleRate,
      numberOfChannels: first.channels,
    };
  }

  // Check for trailing ID3v1 tag (128 bytes starting with "TAG")
  let audioEnd = file.size;
  if (file.size > 128) {
    const tail = await readSlice(file, file.size - 128, file.size - 125);
    if (ascii(tail, 0, 3) === "TAG") {
      audioEnd -= 128;
    }
  }
  const audioBytes = Math.max(0, audioEnd - (probeStart + firstRel));
  const durationSeconds = (audioBytes * 8) / first.bitrateBps;

  return {
    container: "mp3",
    sampleRate: first.sampleRate,
    numberOfChannels: first.channels,
    durationSeconds,
    // Without Xing/Info/VBRI, matching initial frame sizes does not prove CBR
    // across the entire file; keep this duration as a progress estimate only.
    durationReliable: false,
  };
}

export type Mp3DecodedBoundsResult = {
  durationSeconds: number;
  float32Bytes: number;
  exceeded: "duration" | "memory" | null;
};

/**
 * Scans MP3 frame headers in bounded slices (<= READ_BLOCK_BYTES) to compute
 * actual decoded duration and Float32 PCM byte size without reading the full
 * file or invoking decodeAudioData. Stops as soon as maxDurationSeconds or
 * maxFloat32Bytes is exceeded.
 */
export async function scanMp3DecodedBounds(
  file: SliceableMediaFile,
  options: {
    maxDurationSeconds?: number;
    maxFloat32Bytes?: number;
    outputSampleRate?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Mp3DecodedBoundsResult | null> {
  if (file.size < 16) return null;
  if (options.signal?.aborted) return null;

  const outputSampleRate =
    typeof options.outputSampleRate === "number" &&
    Number.isFinite(options.outputSampleRate) &&
    options.outputSampleRate > 0
      ? options.outputSampleRate
      : undefined;

  const prefix = await readSlice(file, 0, Math.min(file.size, 10));
  const id3Size = parseId3v2Size(prefix);
  if (id3Size >= file.size) return null;

  const probeWindow = await readSlice(
    file,
    id3Size,
    Math.min(file.size, id3Size + 32768),
  );
  const firstRel = findFirstMp3FrameOffset(probeWindow, 0);
  if (firstRel < 0) return null;

  let filePos = id3Size + firstRel;
  let carry: Uint8Array = new Uint8Array(0);
  let durationSeconds = 0;
  let float32Bytes = 0;
  let frameCount = 0;

  while (filePos < file.size || carry.length > 0) {
    if (options.signal?.aborted) return null;

    if (filePos < file.size && carry.length < 16384) {
      const nextEnd = Math.min(file.size, filePos + READ_BLOCK_BYTES);
      const block = await readSlice(file, filePos, nextEnd);
      filePos = nextEnd;
      if (block.length > 0) {
        if (carry.length === 0) {
          carry = block;
        } else {
          const merged = new Uint8Array(carry.length + block.length);
          merged.set(carry, 0);
          merged.set(block, carry.length);
          carry = merged;
        }
      }
    }

    let offset = 0;
    while (offset + 4 <= carry.length) {
      if (options.signal?.aborted) return null;
      const h = parseMp3FrameHeader(carry, offset);
      if (!h) {
        if (ascii(carry, offset, 3) === "TAG" && filePos >= file.size) {
          return { durationSeconds, float32Bytes, exceeded: null };
        }
        offset++;
        continue;
      }
      if (offset + h.frameLength > carry.length) {
        break;
      }
      const frameDurationSeconds = h.samplesPerFrame / h.sampleRate;
      durationSeconds += frameDurationSeconds;
      const sourceFrameBytes = h.samplesPerFrame * h.channels * 4;
      const outputFrameBytes =
        outputSampleRate !== undefined
          ? frameDurationSeconds * outputSampleRate * h.channels * 4
          : sourceFrameBytes;
      float32Bytes += Math.max(sourceFrameBytes, outputFrameBytes);
      frameCount++;
      offset += h.frameLength;

      if (
        options.maxDurationSeconds !== undefined &&
        durationSeconds > options.maxDurationSeconds
      ) {
        return { durationSeconds, float32Bytes, exceeded: "duration" };
      }
      if (
        options.maxFloat32Bytes !== undefined &&
        float32Bytes > options.maxFloat32Bytes
      ) {
        return { durationSeconds, float32Bytes, exceeded: "memory" };
      }
    }

    if (offset > 0) {
      carry = carry.slice(offset);
    } else if (filePos >= file.size) {
      break;
    } else if (carry.length >= READ_BLOCK_BYTES) {
      carry = carry.slice(carry.length - 3);
    }
  }

  if (frameCount === 0) return null;
  return { durationSeconds, float32Bytes, exceeded: null };
}

export async function openMp3Demuxer(
  file: SliceableMediaFile,
): Promise<{
  config: DemuxedAudioConfig;
  packets: (signal?: AbortSignal) => AsyncGenerator<DemuxedAudioPacket>;
} | null> {
  if (file.size < 16) return null;
  const prefix = await readSlice(file, 0, Math.min(file.size, 10));
  const id3Size = parseId3v2Size(prefix);
  const probeWindow = await readSlice(
    file,
    id3Size,
    Math.min(file.size, id3Size + 32768),
  );
  const firstRel = findFirstMp3FrameOffset(probeWindow, 0);
  if (firstRel < 0) return null;
  const first = parseMp3FrameHeader(probeWindow, firstRel);
  if (!first) return null;

  const audioStart = id3Size + firstRel;
  const config: DemuxedAudioConfig = {
    codec: "mp3",
    sampleRate: first.sampleRate,
    numberOfChannels: first.channels,
  };

  async function* packets(signal?: AbortSignal): AsyncGenerator<DemuxedAudioPacket> {
    let filePos = audioStart;
    let carry: Uint8Array = new Uint8Array(0);
    let totalSamples = 0;

    while (filePos < file.size || carry.length > 0) {
      if (signal?.aborted) return;
      if (filePos < file.size && carry.length < 16384) {
        const nextEnd = Math.min(file.size, filePos + READ_BLOCK_BYTES);
        const block = await readSlice(file, filePos, nextEnd);
        filePos = nextEnd;
        if (block.length > 0) {
          if (carry.length === 0) {
            carry = block;
          } else {
            const merged = new Uint8Array(carry.length + block.length);
            merged.set(carry, 0);
            merged.set(block, carry.length);
            carry = merged;
          }
        }
      }

      let offset = 0;
      while (offset + 4 <= carry.length) {
        if (signal?.aborted) return;
        const h = parseMp3FrameHeader(carry, offset);
        if (!h) {
          // Stop at trailing ID3v1 tag
          if (ascii(carry, offset, 3) === "TAG" && filePos >= file.size) {
            return;
          }
          offset++;
          continue;
        }
        if (offset + h.frameLength > carry.length) {
          break;
        }
        const frameData = carry.slice(offset, offset + h.frameLength);
        const timestampUs = Math.round((totalSamples / h.sampleRate) * 1_000_000);
        const durationUs = Math.round((h.samplesPerFrame / h.sampleRate) * 1_000_000);
        totalSamples += h.samplesPerFrame;
        offset += h.frameLength;
        yield {
          data: frameData,
          timestampUs,
          durationUs,
          keyframe: true,
        };
      }

      if (offset > 0) {
        carry = carry.slice(offset);
      } else if (filePos >= file.size) {
        break;
      }
    }
  }

  return { config, packets };
}

// ---------------------------------------------------------------------------
// 3. FLAC
// ---------------------------------------------------------------------------

async function probeFlac(file: SliceableMediaFile): Promise<ProbedMediaInfo | null> {
  if (file.size < 42) return null;
  const head = await readSlice(file, 0, 42);
  if (ascii(head, 0, 4) !== "fLaC") return null;
  const blockType = head[4] & 0x7f;
  const blockLen = (head[5] << 16) | (head[6] << 8) | head[7];
  if (blockType !== 0 || blockLen < 34) return null;

  // STREAMINFO starts at byte 8 (34 bytes)
  const sr = (head[18] << 12) | (head[19] << 4) | ((head[20] >> 4) & 0x0f);
  const channels = ((head[20] >> 1) & 0x07) + 1;
  const totalSamplesHigh = head[21] & 0x0f;
  const totalSamplesLow = u32be(head, 22);
  const totalSamples = totalSamplesHigh * 4294967296 + totalSamplesLow;
  if (sr <= 0) return null;

  return {
    container: "flac",
    sampleRate: sr,
    numberOfChannels: channels,
    durationSeconds: totalSamples > 0 ? totalSamples / sr : undefined,
  };
}

const MAX_FLAC_FRAME_BYTES = 512 * 1024; // 512 KiB strict cap on buffered FLAC frame
const MIN_FLAC_HEADER_BYTES = 6;
const MAX_FLAC_HEADER_BYTES = 16;

const FLAC_CRC8_TABLE = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
    table[i] = crc;
  }
  return table;
})();

const FLAC_CRC16_TABLE = (() => {
  const table = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i << 8;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
    }
    table[i] = crc;
  }
  return table;
})();

function flacCrc8(buf: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc = FLAC_CRC8_TABLE[crc ^ buf[i]];
  }
  return crc;
}

function flacCrc16(buf: Uint8Array, start: number, end: number): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc = ((crc << 8) ^ FLAC_CRC16_TABLE[((crc >> 8) ^ buf[i]) & 0xff]) & 0xffff;
  }
  return crc;
}

function readFlacUtf8Number(
  buf: Uint8Array,
  offset: number,
  maxBytes: number,
): { value: number; length: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if ((first & 0x80) === 0) {
    return { value: first, length: 1 };
  }
  let length = 0;
  let value = 0;
  if ((first & 0xe0) === 0xc0) {
    length = 2;
    value = first & 0x1f;
  } else if ((first & 0xf0) === 0xe0) {
    length = 3;
    value = first & 0x0f;
  } else if ((first & 0xf8) === 0xf0) {
    length = 4;
    value = first & 0x07;
  } else if ((first & 0xfc) === 0xf8) {
    length = 5;
    value = first & 0x03;
  } else if ((first & 0xfe) === 0xfc) {
    length = 6;
    value = first & 0x01;
  } else if (first === 0xfe) {
    length = 7;
    value = 0;
  } else {
    return null;
  }
  if (length > maxBytes || offset + length > buf.length) return null;
  for (let i = 1; i < length; i++) {
    const b = buf[offset + i];
    if ((b & 0xc0) !== 0x80) return null;
    value = value * 64 + (b & 0x3f);
  }
  return { value, length };
}

const FLAC_SAMPLE_RATES = [
  0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000,
];

type FlacFrameHeader = {
  headerSize: number;
  blockSize: number;
  sampleRate: number;
  channels: number;
  blockingStrategy: number;
};

function parseFlacFrameHeader(
  buf: Uint8Array,
  offset: number,
  streamSampleRate: number,
  streamChannels: number,
): FlacFrameHeader | null {
  if (offset + MIN_FLAC_HEADER_BYTES > buf.length) return null;
  if (buf[offset] !== 0xff || (buf[offset + 1] & 0xfe) !== 0xf8) return null;

  const blockingStrategy = buf[offset + 1] & 0x01;
  const blockSizeCode = (buf[offset + 2] >> 4) & 0x0f;
  const sampleRateCode = buf[offset + 2] & 0x0f;
  const channelAssign = (buf[offset + 3] >> 4) & 0x0f;
  const sampleSizeCode = (buf[offset + 3] >> 1) & 0x07;
  const reservedBit = buf[offset + 3] & 0x01;

  if (
    blockSizeCode === 0 ||
    sampleRateCode === 15 ||
    channelAssign > 10 ||
    sampleSizeCode === 3 ||
    reservedBit !== 0
  ) {
    return null;
  }

  const channels = channelAssign <= 7 ? channelAssign + 1 : 2;
  if (streamChannels > 0 && channels !== streamChannels) {
    return null;
  }

  let pos = offset + 4;
  const utf8 = readFlacUtf8Number(buf, pos, blockingStrategy === 1 ? 7 : 6);
  if (!utf8) return null;
  pos += utf8.length;

  let blockSize: number;
  if (blockSizeCode === 1) {
    blockSize = 192;
  } else if (blockSizeCode >= 2 && blockSizeCode <= 5) {
    blockSize = 576 << (blockSizeCode - 2);
  } else if (blockSizeCode === 6) {
    if (pos + 1 > buf.length) return null;
    blockSize = buf[pos] + 1;
    pos += 1;
  } else if (blockSizeCode === 7) {
    if (pos + 2 > buf.length) return null;
    blockSize = u16be(buf, pos) + 1;
    pos += 2;
  } else {
    blockSize = 256 << (blockSizeCode - 8);
  }

  let sampleRate: number;
  if (sampleRateCode === 0) {
    sampleRate = streamSampleRate;
  } else if (sampleRateCode <= 11) {
    sampleRate = FLAC_SAMPLE_RATES[sampleRateCode];
  } else if (sampleRateCode === 12) {
    if (pos + 1 > buf.length) return null;
    sampleRate = buf[pos] * 1000;
    pos += 1;
  } else if (sampleRateCode === 13) {
    if (pos + 2 > buf.length) return null;
    sampleRate = u16be(buf, pos);
    pos += 2;
  } else {
    if (pos + 2 > buf.length) return null;
    sampleRate = u16be(buf, pos) * 10;
    pos += 2;
  }

  if (sampleRate <= 0 || blockSize <= 0) return null;
  if (pos + 1 > buf.length) return null;

  const expectedCrc8 = flacCrc8(buf, offset, pos);
  if (buf[pos] !== expectedCrc8) return null;

  return {
    headerSize: pos + 1 - offset,
    blockSize,
    sampleRate,
    channels,
    blockingStrategy,
  };
}

export async function openFlacDemuxer(
  file: SliceableMediaFile,
): Promise<{
  config: DemuxedAudioConfig;
  packets: (signal?: AbortSignal) => AsyncGenerator<DemuxedAudioPacket>;
} | null> {
  const probed = await probeFlac(file);
  if (!probed || !probed.sampleRate || !probed.numberOfChannels) return null;

  const head = await readSlice(file, 0, 42);
  // WebCodecs FLAC description: "fLaC" + STREAMINFO metadata block with last-block bit set.
  const description = head.slice(0, 42);
  description[4] = 0x80; // isLast = 1, type = 0 (STREAMINFO)

  // Skip all metadata blocks to find first audio frame offset.
  let pos = 4;
  while (pos + 4 <= file.size) {
    const hdr = await readSlice(file, pos, pos + 4);
    if (hdr.length < 4) return null;
    const isLast = (hdr[0] & 0x80) !== 0;
    const len = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
    pos += 4 + len;
    if (isLast) break;
  }

  const audioStart = pos;
  const sampleRate = probed.sampleRate;
  const numberOfChannels = probed.numberOfChannels;
  const config: DemuxedAudioConfig = {
    codec: "flac",
    sampleRate,
    numberOfChannels,
    description,
  };

  async function* packets(signal?: AbortSignal): AsyncGenerator<DemuxedAudioPacket> {
    let filePos = audioStart;
    let carry: Uint8Array = new Uint8Array(0);
    let carryOffset = 0;
    let totalSamples = 0;
    let scanPos = 0;

    const unreadLength = () => carry.length - carryOffset;

    const appendNextBlock = async (): Promise<boolean> => {
      if (filePos >= file.size) return false;
      const unread = unreadLength();
      const remainingCapacity = MAX_FLAC_FRAME_BYTES - unread;
      if (remainingCapacity <= 0) return false;
      const nextEnd = Math.min(
        file.size,
        filePos + Math.min(READ_BLOCK_BYTES, remainingCapacity),
      );
      if (nextEnd <= filePos) return false;
      const block = await readSlice(file, filePos, nextEnd);
      filePos = nextEnd;
      if (block.length === 0) return false;
      if (unread === 0) {
        carry = block;
        carryOffset = 0;
      } else {
        const merged = new Uint8Array(unread + block.length);
        merged.set(carry.subarray(carryOffset), 0);
        merged.set(block, unread);
        carry = merged;
        carryOffset = 0;
      }
      return true;
    };

    while (filePos < file.size || unreadLength() > 0) {
      if (signal?.aborted) return;

      if (filePos < file.size && unreadLength() < 65536) {
        await appendNextBlock();
      }
      if (unreadLength() === 0) break;

      const currentHeader = parseFlacFrameHeader(
        carry,
        carryOffset,
        sampleRate,
        numberOfChannels,
      );
      if (!currentHeader) {
        throw new Error("Invalid FLAC frame header.");
      }

      const unread = unreadLength();
      // A minimal valid FLAC frame needs header + >=1 subframe byte + 2-byte CRC-16.
      const minFrameSize = currentHeader.headerSize + 3;
      const startScan = Math.max(scanPos, minFrameSize);
      const scanLimit =
        filePos >= file.size
          ? unread - MIN_FLAC_HEADER_BYTES
          : unread - MAX_FLAC_HEADER_BYTES;

      let nextSync = -1;
      for (let i = startScan; i <= scanLimit; i++) {
        const absIdx = carryOffset + i;
        if (carry[absIdx] !== 0xff || (carry[absIdx + 1] & 0xfe) !== 0xf8) {
          continue;
        }
        const nextHeader = parseFlacFrameHeader(
          carry,
          absIdx,
          sampleRate,
          numberOfChannels,
        );
        if (!nextHeader) continue;

        const expectedCrc16 = u16be(carry, absIdx - 2);
        if (flacCrc16(carry, carryOffset, absIdx - 2) === expectedCrc16) {
          nextSync = i;
          break;
        }
      }

      if (nextSync > 0) {
        const frame = carry.slice(carryOffset, carryOffset + nextSync);
        carryOffset += nextSync;
        if (carryOffset >= carry.length) {
          carry = new Uint8Array(0);
          carryOffset = 0;
        }
        scanPos = 0;
        const timestampUs = Math.round(
          (totalSamples / currentHeader.sampleRate) * 1_000_000,
        );
        const durationUs = Math.round(
          (currentHeader.blockSize / currentHeader.sampleRate) * 1_000_000,
        );
        totalSamples += currentHeader.blockSize;
        yield {
          data: frame,
          timestampUs,
          durationUs,
          keyframe: true,
        };
      } else if (filePos >= file.size) {
        if (unread < minFrameSize) {
          throw new Error("Truncated FLAC frame at end of file.");
        }
        const expectedCrc16 = u16be(carry, carry.length - 2);
        if (flacCrc16(carry, carryOffset, carry.length - 2) !== expectedCrc16) {
          throw new Error("Invalid FLAC frame CRC-16 at end of file.");
        }
        const timestampUs = Math.round(
          (totalSamples / currentHeader.sampleRate) * 1_000_000,
        );
        const durationUs = Math.round(
          (currentHeader.blockSize / currentHeader.sampleRate) * 1_000_000,
        );
        totalSamples += currentHeader.blockSize;
        const frame = carryOffset > 0 ? carry.slice(carryOffset) : carry;
        carry = new Uint8Array(0);
        carryOffset = 0;
        yield {
          data: frame,
          timestampUs,
          durationUs,
          keyframe: true,
        };
        break;
      } else {
        if (unread >= MAX_FLAC_FRAME_BYTES) {
          throw new Error(
            `FLAC frame exceeds maximum buffered size (${MAX_FLAC_FRAME_BYTES} bytes).`,
          );
        }
        scanPos = Math.max(startScan, scanLimit + 1);
        const appended = await appendNextBlock();
        if (!appended) break;
      }
    }
  }

  return { config, packets };
}

// ---------------------------------------------------------------------------
// 4. MP4 / M4A (ISO BMFF)
// ---------------------------------------------------------------------------

type Mp4BoxHeader = {
  type: string;
  start: number;
  headerSize: number;
  size: number;
};

async function readMp4BoxHeader(
  file: SliceableMediaFile,
  offset: number,
): Promise<Mp4BoxHeader | null> {
  if (offset + 8 > file.size) return null;
  const h = await readSlice(file, offset, Math.min(file.size, offset + 16));
  if (h.length < 8) return null;
  let size = u32be(h, 0);
  const type = ascii(h, 4, 4);
  let headerSize = 8;
  if (size === 1) {
    if (h.length < 16) return null;
    size = u64be(h, 8);
    headerSize = 16;
  } else if (size === 0) {
    size = file.size - offset;
  }
  if (size < headerSize) return null;
  return { type, start: offset, headerSize, size };
}

function findChildBox(
  buf: Uint8Array,
  start: number,
  end: number,
  targetType: string,
): { start: number; headerSize: number; end: number } | null {
  let pos = start;
  while (pos + 8 <= end) {
    let size = u32be(buf, pos);
    const type = ascii(buf, pos + 4, 4);
    let headerSize = 8;
    if (size === 1 && pos + 16 <= end) {
      size = u64be(buf, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    if (type === targetType) {
      return { start: pos, headerSize, end: pos + size };
    }
    pos += size;
  }
  return null;
}

function listChildBoxes(
  buf: Uint8Array,
  start: number,
  end: number,
  targetType: string,
): Array<{ start: number; headerSize: number; end: number }> {
  const result: Array<{ start: number; headerSize: number; end: number }> = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = u32be(buf, pos);
    const type = ascii(buf, pos + 4, 4);
    let headerSize = 8;
    if (size === 1 && pos + 16 <= end) {
      size = u64be(buf, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    if (type === targetType) {
      result.push({ start: pos, headerSize, end: pos + size });
    }
    pos += size;
  }
  return result;
}

async function findMp4MoovBox(file: SliceableMediaFile): Promise<Uint8Array | null> {
  const first = await readMp4BoxHeader(file, 0);
  if (!first) return null;
  if (
    first.type !== "ftyp" &&
    first.type !== "moov" &&
    first.type !== "mdat" &&
    first.type !== "free" &&
    first.type !== "wide"
  ) {
    return null;
  }

  let offset = 0;
  let boxesVisited = 0;
  while (offset + 8 <= file.size && boxesVisited < 128) {
    const box = await readMp4BoxHeader(file, offset);
    if (!box) break;
    if (box.type === "moov") {
      // Cap moov read at 32 MiB to stay safely bounded.
      if (box.size > 32 * 1024 * 1024) return null;
      return readSlice(file, box.start + box.headerSize, box.start + box.size);
    }
    offset += box.size;
    boxesVisited++;
  }
  return null;
}

interface Mp4TrexDefaults {
  defaultSampleDuration: number;
  defaultSampleSize: number;
}

function parseMp4Mvex(moov: Uint8Array): {
  hasMvex: boolean;
  mehdDuration?: number;
  trexByTrackId: Map<number, Mp4TrexDefaults>;
} {
  const mvex = findChildBox(moov, 0, moov.length, "mvex");
  const trexByTrackId = new Map<number, Mp4TrexDefaults>();
  if (!mvex) {
    return { hasMvex: false, trexByTrackId };
  }

  let mehdDuration: number | undefined;
  const mvexStart = mvex.start + mvex.headerSize;
  const mehd = findChildBox(moov, mvexStart, mvex.end, "mehd");
  if (mehd) {
    const mb = mehd.start + mehd.headerSize;
    if (mb < mehd.end) {
      const ver = moov[mb];
      if (ver === 1 && mb + 12 <= mehd.end) {
        const d = u64be(moov, mb + 4);
        if (d > 0) mehdDuration = d;
      } else if (ver === 0 && mb + 8 <= mehd.end) {
        const d = u32be(moov, mb + 4);
        if (d > 0) mehdDuration = d;
      }
    }
  }

  const trexes = listChildBoxes(moov, mvexStart, mvex.end, "trex");
  for (const trex of trexes) {
    const tb = trex.start + trex.headerSize;
    if (tb + 24 <= trex.end) {
      const trackId = u32be(moov, tb + 4);
      const defaultSampleDuration = u32be(moov, tb + 12);
      const defaultSampleSize = u32be(moov, tb + 16);
      trexByTrackId.set(trackId, {
        defaultSampleDuration,
        defaultSampleSize,
      });
    }
  }

  return { hasMvex: true, mehdDuration, trexByTrackId };
}

function findMp4AudioTrackTiming(moov: Uint8Array): {
  trackId?: number;
  timescale: number;
  initialPts: number;
  sampleRate?: number;
  numberOfChannels?: number;
} | null {
  const traks = listChildBoxes(moov, 0, moov.length, "trak");
  for (const trak of traks) {
    const trakStart = trak.start + trak.headerSize;
    const mdia = findChildBox(moov, trakStart, trak.end, "mdia");
    if (!mdia) continue;
    const mdiaStart = mdia.start + mdia.headerSize;
    const hdlr = findChildBox(moov, mdiaStart, mdia.end, "hdlr");
    if (!hdlr) continue;
    const hdlrBody = hdlr.start + hdlr.headerSize;
    if (hdlrBody + 12 > hdlr.end) continue;
    if (ascii(moov, hdlrBody + 8, 4) !== "soun") continue;

    let trackId: number | undefined;
    const tkhd = findChildBox(moov, trakStart, trak.end, "tkhd");
    if (tkhd) {
      const tkhdBody = tkhd.start + tkhd.headerSize;
      if (tkhdBody < tkhd.end) {
        const tkhdVer = moov[tkhdBody];
        if (tkhdVer === 1 && tkhdBody + 24 <= tkhd.end) {
          trackId = u32be(moov, tkhdBody + 20);
        } else if (tkhdVer === 0 && tkhdBody + 16 <= tkhd.end) {
          trackId = u32be(moov, tkhdBody + 12);
        }
      }
    }

    let timescale = 0;
    const mdhd = findChildBox(moov, mdiaStart, mdia.end, "mdhd");
    if (mdhd) {
      const mb = mdhd.start + mdhd.headerSize;
      if (mb < mdhd.end) {
        const ver = moov[mb];
        if (ver === 1 && mb + 24 <= mdhd.end) {
          timescale = u32be(moov, mb + 20);
        } else if (ver === 0 && mb + 16 <= mdhd.end) {
          timescale = u32be(moov, mb + 12);
        }
      }
    }

    let initialPts = 0;
    const minf = findChildBox(moov, mdiaStart, mdia.end, "minf");
    const stbl = minf
      ? findChildBox(moov, minf.start + minf.headerSize, minf.end, "stbl")
      : null;
    const stts = stbl
      ? findChildBox(moov, stbl.start + stbl.headerSize, stbl.end, "stts")
      : null;
    if (stts) {
      const sttsBody = stts.start + stts.headerSize;
      if (sttsBody + 8 <= stts.end) {
        const sttsCount = u32be(moov, sttsBody + 4);
        if (sttsBody + 8 + sttsCount * 8 <= stts.end) {
          for (let i = 0; i < sttsCount; i++) {
            const count = u32be(moov, sttsBody + 8 + i * 8);
            const delta = u32be(moov, sttsBody + 12 + i * 8);
            initialPts += count * delta;
          }
        }
      }
    }

    const audioEntry = stbl
      ? parseMp4AudioSampleEntry(moov, stbl.start + stbl.headerSize, stbl.end, timescale)
      : null;

    return {
      trackId,
      timescale,
      initialPts,
      ...(audioEntry?.verifiedSampleRate !== undefined
        ? { sampleRate: audioEntry.verifiedSampleRate }
        : {}),
      ...(audioEntry?.verifiedNumberOfChannels !== undefined
        ? { numberOfChannels: audioEntry.verifiedNumberOfChannels }
        : {}),
    };
  }
  return null;
}

async function probeMp4(file: SliceableMediaFile): Promise<ProbedMediaInfo | null> {
  const moov = await findMp4MoovBox(file);
  if (!moov) return null;

  const mvhd = findChildBox(moov, 0, moov.length, "mvhd");
  let timescale = 0;
  let duration = 0;
  if (mvhd) {
    const body = mvhd.start + mvhd.headerSize;
    const version = moov[body];
    if (version === 1 && body + 32 <= mvhd.end) {
      timescale = u32be(moov, body + 20);
      duration = u64be(moov, body + 24);
    } else if (version === 0 && body + 20 <= mvhd.end) {
      timescale = u32be(moov, body + 12);
      duration = u32be(moov, body + 16);
    }
  }

  const audioTiming = findMp4AudioTrackTiming(moov);
  const audioMeta: Pick<ProbedMediaInfo, "sampleRate" | "numberOfChannels"> = {
    ...(audioTiming?.sampleRate !== undefined
      ? { sampleRate: audioTiming.sampleRate }
      : {}),
    ...(audioTiming?.numberOfChannels !== undefined
      ? { numberOfChannels: audioTiming.numberOfChannels }
      : {}),
  };

  const { hasMvex, mehdDuration, trexByTrackId } = parseMp4Mvex(moov);
  const hasMoof = await hasMp4MoofBox(file);

  if (!hasMvex && !hasMoof) {
    return {
      container: "mp4",
      ...audioMeta,
      durationSeconds:
        timescale > 0 && duration > 0 ? duration / timescale : undefined,
    };
  }

  if (hasMoof) {
    if (audioTiming && audioTiming.timescale > 0) {
      const audioTrackId = audioTiming.trackId;
      const trexDefaults =
        audioTrackId !== undefined ? trexByTrackId.get(audioTrackId) : undefined;
      let currentPts = audioTiming.initialPts;
      let maxEndPts = audioTiming.initialPts;
      let boxOffset = 0;
      let boxesVisited = 0;
      let moofsVisited = 0;
      let scanComplete = true;
      let sawUnknownFragmentDuration = false;
      const MAX_PROBE_BOXES = 16384;
      const MAX_PROBE_MOOF_BOXES = 4096;

      while (boxOffset + 8 <= file.size) {
        if (boxesVisited >= MAX_PROBE_BOXES || moofsVisited >= MAX_PROBE_MOOF_BOXES) {
          scanComplete = false;
          break;
        }
        const box = await readMp4BoxHeader(file, boxOffset);
        if (!box || box.size <= 0) {
          scanComplete = false;
          break;
        }
        boxesVisited++;
        const nextBoxOffset = boxOffset + box.size;

        if (box.type !== "moof") {
          boxOffset = nextBoxOffset;
          continue;
        }
        moofsVisited++;
        if (box.size > 32 * 1024 * 1024) {
          scanComplete = false;
          break;
        }

        const moof = await readSlice(
          file,
          box.start + box.headerSize,
          box.start + box.size,
        );
        const trafs = listChildBoxes(moof, 0, moof.length, "traf");
        for (const traf of trafs) {
          const trafStart = traf.start + traf.headerSize;
          const tfhd = findChildBox(moof, trafStart, traf.end, "tfhd");
          if (!tfhd) continue;
          const tfhdBody = tfhd.start + tfhd.headerSize;
          if (tfhdBody + 8 > tfhd.end) continue;

          const tfhdFlags =
            (moof[tfhdBody + 1] << 16) |
            (moof[tfhdBody + 2] << 8) |
            moof[tfhdBody + 3];
          const trafTrackId = u32be(moof, tfhdBody + 4);
          if (audioTrackId !== undefined && trafTrackId !== audioTrackId) {
            continue;
          }

          let tfhdPos = tfhdBody + 8;
          let defaultSampleDuration = trexDefaults?.defaultSampleDuration ?? 0;
          if (tfhdFlags & 0x000001) tfhdPos += 8; // base-data-offset
          if (tfhdFlags & 0x000002) tfhdPos += 4; // sample-description-index
          if (tfhdFlags & 0x000008) {
            if (tfhdPos + 4 > tfhd.end) {
              scanComplete = false;
              break;
            }
            defaultSampleDuration = u32be(moof, tfhdPos);
            tfhdPos += 4;
          }

          const tfdt = findChildBox(moof, trafStart, traf.end, "tfdt");
          if (tfdt) {
            const tfdtBody = tfdt.start + tfdt.headerSize;
            if (tfdtBody < tfdt.end) {
              const tfdtVer = moof[tfdtBody];
              if (tfdtVer === 1 && tfdtBody + 12 <= tfdt.end) {
                currentPts = u64be(moof, tfdtBody + 4);
              } else if (tfdtVer === 0 && tfdtBody + 8 <= tfdt.end) {
                currentPts = u32be(moof, tfdtBody + 4);
              }
            }
          }

          const truns = listChildBoxes(moof, trafStart, traf.end, "trun");
          for (const trun of truns) {
            const trunBody = trun.start + trun.headerSize;
            if (trunBody + 8 > trun.end) continue;
            const trunFlags =
              (moof[trunBody + 1] << 16) |
              (moof[trunBody + 2] << 8) |
              moof[trunBody + 3];
            const trunCount = u32be(moof, trunBody + 4);
            let trunPos = trunBody + 8;

            const hasDataOffset = (trunFlags & 0x000001) !== 0;
            const hasFirstSampleFlags = (trunFlags & 0x000004) !== 0;
            const hasSampleDuration = (trunFlags & 0x000100) !== 0;
            const hasSampleSize = (trunFlags & 0x000200) !== 0;
            const hasSampleFlags = (trunFlags & 0x000400) !== 0;
            const hasSampleCto = (trunFlags & 0x000800) !== 0;

            if (hasDataOffset) trunPos += 4;
            if (hasFirstSampleFlags) trunPos += 4;

            const entryStride =
              (hasSampleDuration ? 4 : 0) +
              (hasSampleSize ? 4 : 0) +
              (hasSampleFlags ? 4 : 0) +
              (hasSampleCto ? 4 : 0);
            if (trunPos + trunCount * entryStride > trun.end) {
              scanComplete = false;
              break;
            }

            let trunDuration = 0;
            if (trunCount > 0) {
              if (hasSampleDuration) {
                for (let s = 0; s < trunCount; s++) {
                  trunDuration += u32be(moof, trunPos + s * entryStride);
                }
              } else if (defaultSampleDuration > 0) {
                trunDuration = trunCount * defaultSampleDuration;
              } else {
                sawUnknownFragmentDuration = true;
              }
            }

            currentPts += trunDuration;
            if (currentPts > maxEndPts) {
              maxEndPts = currentPts;
            }
          }
          if (!scanComplete) break;
        }
        if (!scanComplete) break;
        boxOffset = nextBoxOffset;
      }

      if (scanComplete && !sawUnknownFragmentDuration && maxEndPts > 0) {
        return {
          container: "mp4",
          ...audioMeta,
          durationSeconds: maxEndPts / audioTiming.timescale,
        };
      }
    }

    if (mehdDuration !== undefined && timescale > 0) {
      return {
        container: "mp4",
        ...audioMeta,
        durationSeconds: mehdDuration / timescale,
      };
    }
    return { container: "mp4", ...audioMeta, durationSeconds: undefined };
  }

  if (mehdDuration !== undefined && timescale > 0) {
    return {
      container: "mp4",
      ...audioMeta,
      durationSeconds: mehdDuration / timescale,
    };
  }
  return {
    container: "mp4",
    ...audioMeta,
    durationSeconds:
      timescale > 0 && duration > 0 ? duration / timescale : undefined,
  };
}

function i32be(b: Uint8Array, o: number): number {
  return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
}

function buildOpusHeadFromDops(dOps: Uint8Array): Uint8Array | undefined {
  // ISO BMFF dOps payload:
  //   0: Version (0)
  //   1: OutputChannelCount
  //   2..3: PreSkip (u16be)
  //   4..7: InputSampleRate (u32be)
  //   8..9: OutputGain (i16be)
  //   10: ChannelMappingFamily
  //   11..: optional ChannelMappingTable
  if (dOps.length < 11) return undefined;
  const extraLen = dOps.length - 11;
  const head = new Uint8Array(19 + extraLen);
  // "OpusHead" magic
  head[0] = 0x4f;
  head[1] = 0x70;
  head[2] = 0x75;
  head[3] = 0x73;
  head[4] = 0x48;
  head[5] = 0x65;
  head[6] = 0x61;
  head[7] = 0x64;
  // RFC 7845 OpusHead version = 1
  head[8] = 1;
  // OutputChannelCount
  head[9] = dOps[1];
  // PreSkip (BE -> LE)
  const preSkip = u16be(dOps, 2);
  head[10] = preSkip & 0xff;
  head[11] = (preSkip >> 8) & 0xff;
  // InputSampleRate (BE -> LE)
  const inputSampleRate = u32be(dOps, 4);
  head[12] = inputSampleRate & 0xff;
  head[13] = (inputSampleRate >>> 8) & 0xff;
  head[14] = (inputSampleRate >>> 16) & 0xff;
  head[15] = (inputSampleRate >>> 24) & 0xff;
  // OutputGain (BE -> LE)
  const outputGain = u16be(dOps, 8);
  head[16] = outputGain & 0xff;
  head[17] = (outputGain >> 8) & 0xff;
  // ChannelMappingFamily
  head[18] = dOps[10];
  if (extraLen > 0) {
    head.set(dOps.subarray(11), 19);
  }
  return head;
}

async function hasMp4MoofBox(file: SliceableMediaFile): Promise<boolean> {
  let offset = 0;
  let boxesVisited = 0;
  while (offset + 8 <= file.size && boxesVisited < 128) {
    const box = await readMp4BoxHeader(file, offset);
    if (!box) break;
    if (box.type === "moof") return true;
    offset += box.size;
    boxesVisited++;
  }
  return false;
}

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
  16000, 12000, 11025, 8000, 7350,
];
// ISO/IEC 14496-3 Table 1.19 channelConfiguration -> channel count (0 = PCE/reserved)
const AAC_CHANNEL_COUNTS = [0, 1, 2, 3, 4, 5, 6, 8, 0, 0, 0, 7, 8, 0, 8];

function parseAacAudioSpecificConfig(asc: Uint8Array): {
  audioObjectType?: number;
  sampleRate?: number;
  numberOfChannels?: number;
  channelConfiguration?: number;
} {
  if (asc.length < 2) return {};
  let bitPos = 0;
  const totalBits = asc.length * 8;
  const readBits = (count: number): number | undefined => {
    if (bitPos + count > totalBits) return undefined;
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byteIdx = bitPos >> 3;
      const bitShift = 7 - (bitPos & 7);
      value = (value << 1) | ((asc[byteIdx] >>> bitShift) & 1);
      bitPos++;
    }
    return value;
  };

  let audioObjectType = readBits(5);
  if (audioObjectType === undefined) return {};
  if (audioObjectType === 31) {
    const ext = readBits(6);
    if (ext === undefined) return {};
    audioObjectType = 32 + ext;
  }

  const sfIndex = readBits(4);
  if (sfIndex === undefined) return { audioObjectType };
  let sampleRate: number | undefined;
  if (sfIndex === 15) {
    const explicitRate = readBits(24);
    if (explicitRate !== undefined && explicitRate > 0) {
      sampleRate = explicitRate;
    }
  } else if (sfIndex < AAC_SAMPLE_RATES.length) {
    sampleRate = AAC_SAMPLE_RATES[sfIndex];
  }

  const channelConfiguration = readBits(4);
  const mappedChannels =
    channelConfiguration !== undefined &&
    channelConfiguration >= 1 &&
    channelConfiguration < AAC_CHANNEL_COUNTS.length
      ? AAC_CHANNEL_COUNTS[channelConfiguration]
      : 0;
  const numberOfChannels = mappedChannels > 0 ? mappedChannels : undefined;

  return {
    audioObjectType,
    sampleRate,
    numberOfChannels,
    channelConfiguration,
  };
}

function parseEsdsAudioSpecificConfig(
  buf: Uint8Array,
  start: number,
  end: number,
): {
  codec: string;
  description?: Uint8Array;
  sampleRate?: number;
  numberOfChannels?: number;
  channelConfiguration?: number;
} {
  // Skip 4-byte FullBox version/flags
  let pos = start + 4;
  let objectTypeIndication = 0x40;
  let audioSpecificConfig: Uint8Array | undefined;

  const readDescriptorLength = (): number => {
    let len = 0;
    for (let i = 0; i < 4 && pos < end; i++) {
      const byte = buf[pos++];
      len = (len << 7) | (byte & 0x7f);
      if ((byte & 0x80) === 0) break;
    }
    return len;
  };

  while (pos + 2 <= end) {
    const tag = buf[pos++];
    const len = readDescriptorLength();
    if (tag === 0x03) {
      // ES_Descriptor: ES_ID (2) + flags (1) + optional flag-gated fields
      if (pos + 3 > end) break;
      const flags = buf[pos + 2];
      pos += 3;
      if (flags & 0x80) pos += 2; // streamDependenceFlag -> dependsOn_ES_ID
      if (flags & 0x40) {
        // URL_Flag -> URLlength (1) + URLstring (URLlength)
        if (pos >= end) break;
        const urlLen = buf[pos++];
        pos += urlLen;
      }
      if (flags & 0x20) pos += 2; // OCRstreamFlag -> OCR_ES_Id
      continue;
    }
    if (tag === 0x04) {
      // DecoderConfigDescriptor
      if (pos + 13 > end) break;
      objectTypeIndication = buf[pos];
      pos += 13;
      continue;
    }
    if (tag === 0x05) {
      // DecoderSpecificInfo = AudioSpecificConfig
      audioSpecificConfig = buf.slice(pos, Math.min(end, pos + len));
      break;
    }
    pos += len;
  }

  let codec = "mp4a.40.2";
  let sampleRate: number | undefined;
  let numberOfChannels: number | undefined;
  let channelConfiguration: number | undefined;

  if (objectTypeIndication === 0x6b || objectTypeIndication === 0x69) {
    codec = "mp3";
  } else if (audioSpecificConfig && audioSpecificConfig.length >= 1) {
    const asc = parseAacAudioSpecificConfig(audioSpecificConfig);
    const audioObjectType =
      asc.audioObjectType ?? ((audioSpecificConfig[0] >> 3) & 0x1f);
    codec = `mp4a.40.${audioObjectType || 2}`;
    sampleRate = asc.sampleRate;
    numberOfChannels = asc.numberOfChannels;
    channelConfiguration = asc.channelConfiguration;
  }

  return {
    codec,
    description: audioSpecificConfig,
    sampleRate,
    numberOfChannels,
    channelConfiguration,
  };
}

function parseMp4AudioSampleEntry(
  moov: Uint8Array,
  stblStart: number,
  stblEnd: number,
  timescale: number,
): {
  codec: string;
  description?: Uint8Array;
  sampleRate: number;
  numberOfChannels: number;
  verifiedSampleRate?: number;
  verifiedNumberOfChannels?: number;
} | null {
  const stsd = findChildBox(moov, stblStart, stblEnd, "stsd");
  if (!stsd) return null;
  const stsdBody = stsd.start + stsd.headerSize;
  if (stsdBody + 16 > stsd.end) return null;
  const entryStart = stsdBody + 8;
  const entrySize = u32be(moov, entryStart);
  const entryType = ascii(moov, entryStart + 4, 4);
  const entryEnd = Math.min(stsd.end, entryStart + entrySize);
  if (entryStart + 36 > entryEnd) return null;

  const entryVersion = u16be(moov, entryStart + 16);
  const rawChannels = u16be(moov, entryStart + 24);
  const rawSampleRate = u32be(moov, entryStart + 32) >>> 16;
  let verifiedChannels: number | undefined =
    rawChannels > 0 ? rawChannels : undefined;
  let verifiedSampleRate: number | undefined =
    rawSampleRate > 0 ? rawSampleRate : timescale > 0 ? timescale : undefined;
  let numberOfChannels = verifiedChannels ?? 2;
  let sampleRate = verifiedSampleRate ?? 48000;
  let childBoxesStart = entryStart + 36;
  let hasV2SampleRate = false;
  let hasV2Channels = false;

  if (entryVersion === 1) {
    if (entryStart + 52 > entryEnd) return null;
    childBoxesStart = entryStart + 52;
  } else if (entryVersion === 2) {
    if (entryStart + 72 > entryEnd) return null;
    const structSize = u32be(moov, entryStart + 36);
    const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
    const v2SampleRate = view.getFloat64(entryStart + 40, false);
    if (Number.isFinite(v2SampleRate) && v2SampleRate > 0) {
      sampleRate = Math.round(v2SampleRate);
      verifiedSampleRate = sampleRate;
      hasV2SampleRate = true;
    }
    const v2Channels = u32be(moov, entryStart + 48);
    if (v2Channels > 0) {
      numberOfChannels = v2Channels;
      verifiedChannels = v2Channels;
      hasV2Channels = true;
    }
    childBoxesStart =
      structSize >= 72 && entryStart + structSize <= entryEnd
        ? entryStart + structSize
        : entryStart + 72;
  }

  let codec = "mp4a.40.2";
  let description: Uint8Array | undefined;

  if (entryType === "mp4a") {
    let esds = findChildBox(moov, childBoxesStart, entryEnd, "esds");
    if (!esds) {
      const wave = findChildBox(moov, childBoxesStart, entryEnd, "wave");
      if (wave) {
        esds = findChildBox(moov, wave.start + wave.headerSize, wave.end, "esds");
      }
    }
    if (esds) {
      const parsed = parseEsdsAudioSpecificConfig(
        moov,
        esds.start + esds.headerSize,
        esds.end,
      );
      codec = parsed.codec;
      description = parsed.description;
      if (!hasV2SampleRate && parsed.sampleRate !== undefined && parsed.sampleRate > 0) {
        sampleRate = parsed.sampleRate;
        verifiedSampleRate = parsed.sampleRate;
      }
      if (!hasV2Channels && parsed.numberOfChannels !== undefined && parsed.numberOfChannels > 0) {
        numberOfChannels = parsed.numberOfChannels;
        verifiedChannels = parsed.numberOfChannels;
      } else if (parsed.channelConfiguration !== undefined && !hasV2Channels) {
        // Channel layout is defined in an in-band PCE (channelConfiguration === 0)
        // or uses an unmapped MPEG-4 channelConfiguration, so stsd channelcount
        // (often 2) cannot be trusted as an upper bound for multi-channel AAC.
        verifiedChannels = undefined;
      }
    }
  } else if (entryType === "Opus") {
    codec = "opus";
    sampleRate = 48000;
    verifiedSampleRate = 48000;
    const dOps = findChildBox(moov, childBoxesStart, entryEnd, "dOps");
    if (dOps) {
      const dOpsPayload = moov.subarray(dOps.start + dOps.headerSize, dOps.end);
      const opusHead = buildOpusHeadFromDops(dOpsPayload);
      if (opusHead) {
        description = opusHead;
        if (dOpsPayload[1] > 0) {
          numberOfChannels = dOpsPayload[1];
          verifiedChannels = dOpsPayload[1];
        }
      }
    }
  } else if (entryType === "fLaC") {
    codec = "flac";
    const dfLa = findChildBox(moov, childBoxesStart, entryEnd, "dfLa");
    if (dfLa) {
      const dfLaBody = dfLa.start + dfLa.headerSize + 4;
      if (dfLaBody < dfLa.end) {
        const rawBlocks = moov.subarray(dfLaBody, dfLa.end);
        let streamInfoOffset = -1;
        if (rawBlocks.length >= 4 && ascii(rawBlocks, 0, 4) === "fLaC") {
          description = rawBlocks.slice();
          streamInfoOffset = 4;
        } else {
          const desc = new Uint8Array(4 + rawBlocks.length);
          desc[0] = 0x66; // 'f'
          desc[1] = 0x4c; // 'L'
          desc[2] = 0x61; // 'a'
          desc[3] = 0x43; // 'C'
          desc.set(rawBlocks, 4);
          description = desc;
          streamInfoOffset = 0;
        }
        if (
          streamInfoOffset >= 0 &&
          streamInfoOffset + 4 + 34 <= rawBlocks.length &&
          (rawBlocks[streamInfoOffset] & 0x7f) === 0
        ) {
          const si = rawBlocks.subarray(streamInfoOffset + 4, streamInfoOffset + 38);
          const flacRate = (si[10] << 12) | (si[11] << 4) | (si[12] >>> 4);
          const flacChannels = ((si[12] >>> 1) & 0x07) + 1;
          if (flacRate > 0) {
            sampleRate = flacRate;
            verifiedSampleRate = flacRate;
          }
          if (flacChannels > 0) {
            numberOfChannels = flacChannels;
            verifiedChannels = flacChannels;
          }
        }
      }
    }
  } else if (entryType === ".mp3") {
    codec = "mp3";
  } else {
    return null;
  }

  return {
    codec,
    description,
    sampleRate,
    numberOfChannels,
    verifiedSampleRate,
    verifiedNumberOfChannels: verifiedChannels,
  };
}

export async function openMp4Demuxer(
  file: SliceableMediaFile,
): Promise<{
  config: DemuxedAudioConfig;
  packets: (signal?: AbortSignal) => AsyncGenerator<DemuxedAudioPacket>;
} | null> {
  const moov = await findMp4MoovBox(file);
  if (!moov) return null;

  // Parse optional mvex -> trex defaults for fragmented / mixed MP4
  const { hasMvex, trexByTrackId } = parseMp4Mvex(moov);
  const isFragmented = hasMvex || (await hasMp4MoofBox(file));

  const traks = listChildBoxes(moov, 0, moov.length, "trak");
  for (const trak of traks) {
    const trakStart = trak.start + trak.headerSize;
    const mdia = findChildBox(moov, trakStart, trak.end, "mdia");
    if (!mdia) continue;
    const hdlr = findChildBox(moov, mdia.start + mdia.headerSize, mdia.end, "hdlr");
    if (!hdlr) continue;
    const hdlrBody = hdlr.start + hdlr.headerSize;
    if (hdlrBody + 12 > hdlr.end) continue;
    if (ascii(moov, hdlrBody + 8, 4) !== "soun") continue;

    // Extract track_ID from tkhd (needed to match traf/tfhd in fragmented MP4)
    let trackId: number | undefined;
    const tkhd = findChildBox(moov, trakStart, trak.end, "tkhd");
    if (tkhd) {
      const tkhdBody = tkhd.start + tkhd.headerSize;
      if (tkhdBody < tkhd.end) {
        const tkhdVer = moov[tkhdBody];
        if (tkhdVer === 1 && tkhdBody + 24 <= tkhd.end) {
          trackId = u32be(moov, tkhdBody + 20);
        } else if (tkhdVer === 0 && tkhdBody + 16 <= tkhd.end) {
          trackId = u32be(moov, tkhdBody + 12);
        }
      }
    }

    // Found audio track! Parse mdhd timescale
    const mdhd = findChildBox(moov, mdia.start + mdia.headerSize, mdia.end, "mdhd");
    let timescale = 48000;
    if (mdhd) {
      const mb = mdhd.start + mdhd.headerSize;
      const ver = moov[mb];
      timescale = ver === 1 ? u32be(moov, mb + 20) : u32be(moov, mb + 12);
    }

    const minf = findChildBox(moov, mdia.start + mdia.headerSize, mdia.end, "minf");
    if (!minf) continue;
    const stbl = findChildBox(moov, minf.start + minf.headerSize, minf.end, "stbl");
    if (!stbl) continue;
    const stblStart = stbl.start + stbl.headerSize;

    // Parse stsd (supports ISO BMFF / QuickTime AudioSampleEntry v0, v1, and v2)
    const audioEntry = parseMp4AudioSampleEntry(moov, stblStart, stbl.end, timescale);
    if (!audioEntry) continue;

    const {
      codec,
      description,
      sampleRate,
      numberOfChannels,
      verifiedNumberOfChannels,
    } = audioEntry;
    const effectiveTimescale = timescale > 0 ? timescale : sampleRate || 48000;
    const config: DemuxedAudioConfig = {
      codec,
      sampleRate,
      numberOfChannels,
      channelCountVerified: verifiedNumberOfChannels !== undefined,
      ...(description ? { description } : {}),
    };
    const MAX_MP4_SAMPLE_BYTES = 16 * 1024 * 1024;

    // Parse sample tables: stts, stsc, stsz, stco/co64
    const stsz = findChildBox(moov, stblStart, stbl.end, "stsz");
    let uniformSampleSize = 0;
    let sampleCount = 0;
    let stszBody = 0;
    if (stsz) {
      stszBody = stsz.start + stsz.headerSize;
      if (stszBody + 12 <= stsz.end) {
        uniformSampleSize = u32be(moov, stszBody + 4);
        sampleCount = u32be(moov, stszBody + 8);
      }
    }

    const trexDefaults =
      trackId !== undefined ? trexByTrackId.get(trackId) : undefined;
    const audioTrackId = trackId;

    async function* fragmentedPackets(
      initialPts: number,
      signal?: AbortSignal,
    ): AsyncGenerator<DemuxedAudioPacket> {
      let boxOffset = 0;
      let currentPts = initialPts;

      while (boxOffset + 8 <= file.size) {
        if (signal?.aborted) return;
        const box = await readMp4BoxHeader(file, boxOffset);
        if (!box || box.size <= 0) break;
        const nextBoxOffset = boxOffset + box.size;

        if (box.type !== "moof") {
          boxOffset = nextBoxOffset;
          continue;
        }
        if (box.size > 32 * 1024 * 1024) {
          throw new Error("Fragmented MP4 moof box exceeds maximum allowed size.");
        }

        const moofStart = box.start;
        const moof = await readSlice(
          file,
          box.start + box.headerSize,
          box.start + box.size,
        );
        const trafs = listChildBoxes(moof, 0, moof.length, "traf");
        let prevTrafDataEnd = moofStart;

        for (const traf of trafs) {
          if (signal?.aborted) return;
          const trafStart = traf.start + traf.headerSize;
          const tfhd = findChildBox(moof, trafStart, traf.end, "tfhd");
          if (!tfhd) continue;
          const tfhdBody = tfhd.start + tfhd.headerSize;
          if (tfhdBody + 8 > tfhd.end) continue;

          const tfhdFlags =
            (moof[tfhdBody + 1] << 16) |
            (moof[tfhdBody + 2] << 8) |
            moof[tfhdBody + 3];
          const trafTrackId = u32be(moof, tfhdBody + 4);
          const isTargetAudioTraf =
            audioTrackId === undefined || trafTrackId === audioTrackId;
          const trafTrexDefaults = isTargetAudioTraf
            ? trexDefaults
            : trexByTrackId.get(trafTrackId);

          let tfhdPos = tfhdBody + 8;
          const hasBaseDataOffset = (tfhdFlags & 0x000001) !== 0;
          const defaultBaseIsMoof = (tfhdFlags & 0x020000) !== 0;
          // Per ISO/IEC 14496-12 §8.8.7.2: when neither base-data-offset-present (0x01)
          // nor default-base-is-moof (0x020000) is set, the implicit base-data-offset is
          // moofStart for the first traf and the preceding traf's data end for subsequent trafs.
          let baseDataOffset = defaultBaseIsMoof ? moofStart : prevTrafDataEnd;
          let defaultSampleDuration = trafTrexDefaults?.defaultSampleDuration ?? 0;
          let defaultSampleSize = trafTrexDefaults?.defaultSampleSize ?? 0;

          if (hasBaseDataOffset) {
            if (tfhdPos + 8 > tfhd.end) {
              throw new Error("Malformed fragmented MP4 tfhd box.");
            }
            baseDataOffset = u64be(moof, tfhdPos);
            tfhdPos += 8;
          }
          if (tfhdFlags & 0x000002) tfhdPos += 4; // sample-description-index
          if (tfhdFlags & 0x000008) {
            if (tfhdPos + 4 > tfhd.end) {
              throw new Error("Malformed fragmented MP4 tfhd box.");
            }
            defaultSampleDuration = u32be(moof, tfhdPos);
            tfhdPos += 4;
          }
          if (tfhdFlags & 0x000010) {
            if (tfhdPos + 4 > tfhd.end) {
              throw new Error("Malformed fragmented MP4 tfhd box.");
            }
            defaultSampleSize = u32be(moof, tfhdPos);
            tfhdPos += 4;
          }
          if (tfhdFlags & 0x000020) tfhdPos += 4; // default-sample-flags

          if (isTargetAudioTraf) {
            const tfdt = findChildBox(moof, trafStart, traf.end, "tfdt");
            if (tfdt) {
              const tfdtBody = tfdt.start + tfdt.headerSize;
              if (tfdtBody < tfdt.end) {
                const tfdtVer = moof[tfdtBody];
                if (tfdtVer === 1 && tfdtBody + 12 <= tfdt.end) {
                  currentPts = u64be(moof, tfdtBody + 4);
                } else if (tfdtVer === 0 && tfdtBody + 8 <= tfdt.end) {
                  currentPts = u32be(moof, tfdtBody + 4);
                }
              }
            }
          }

          const truns = listChildBoxes(moof, trafStart, traf.end, "trun");
          let trunCursorOffset = baseDataOffset;

          for (const trun of truns) {
            if (signal?.aborted) return;
            const trunBody = trun.start + trun.headerSize;
            if (trunBody + 8 > trun.end) continue;

            const trunFlags =
              (moof[trunBody + 1] << 16) |
              (moof[trunBody + 2] << 8) |
              moof[trunBody + 3];
            const trunCount = u32be(moof, trunBody + 4);
            let trunPos = trunBody + 8;

            const hasDataOffset = (trunFlags & 0x000001) !== 0;
            const hasFirstSampleFlags = (trunFlags & 0x000004) !== 0;
            const hasSampleDuration = (trunFlags & 0x000100) !== 0;
            const hasSampleSize = (trunFlags & 0x000200) !== 0;
            const hasSampleFlags = (trunFlags & 0x000400) !== 0;
            const hasSampleCto = (trunFlags & 0x000800) !== 0;

            let sampleFileOffset = trunCursorOffset;
            if (hasDataOffset) {
              if (trunPos + 4 > trun.end) {
                throw new Error("Malformed fragmented MP4 trun box.");
              }
              const dataOffset = i32be(moof, trunPos);
              trunPos += 4;
              sampleFileOffset = baseDataOffset + dataOffset;
            }
            if (hasFirstSampleFlags) {
              if (trunPos + 4 > trun.end) {
                throw new Error("Malformed fragmented MP4 trun box.");
              }
              trunPos += 4;
            }

            const entryStride =
              (hasSampleDuration ? 4 : 0) +
              (hasSampleSize ? 4 : 0) +
              (hasSampleFlags ? 4 : 0) +
              (hasSampleCto ? 4 : 0);
            if (trunPos + trunCount * entryStride > trun.end) {
              throw new Error("Truncated fragmented MP4 trun sample table.");
            }

            const getTrunSampleSize = (idx: number): number => {
              if (!hasSampleSize) return defaultSampleSize;
              const off =
                trunPos + idx * entryStride + (hasSampleDuration ? 4 : 0);
              return u32be(moof, off);
            };

            if (!isTargetAudioTraf) {
              // Advance implicit base-data-offset cursor past non-audio track data
              // without reading its mdat bytes.
              if (hasSampleSize) {
                for (let s = 0; s < trunCount; s++) {
                  sampleFileOffset += getTrunSampleSize(s);
                }
              } else {
                sampleFileOffset += trunCount * defaultSampleSize;
              }
              trunCursorOffset = sampleFileOffset;
              continue;
            }

            let bufStart = 0;
            let buf: Uint8Array = new Uint8Array(0);

            for (let s = 0; s < trunCount; s++) {
              if (signal?.aborted) return;
              const entryOff = trunPos + s * entryStride;
              const delta = hasSampleDuration
                ? u32be(moof, entryOff)
                : defaultSampleDuration || 1024;
              const sz = getTrunSampleSize(s);

              if (
                !Number.isSafeInteger(sampleFileOffset) ||
                sampleFileOffset < 0 ||
                sampleFileOffset > file.size
              ) {
                throw new Error("Invalid fragmented MP4 sample offset.");
              }
              if (
                !Number.isSafeInteger(sz) ||
                sz < 0 ||
                sz > MAX_MP4_SAMPLE_BYTES
              ) {
                throw new Error("Invalid fragmented MP4 sample size.");
              }
              if (sampleFileOffset + sz > file.size) {
                throw new Error("Fragmented MP4 sample extends past end of file.");
              }

              const timestampUs = Math.round(
                (currentPts / effectiveTimescale) * 1_000_000,
              );
              const durationUs = Math.round(
                (delta / effectiveTimescale) * 1_000_000,
              );
              currentPts += delta;

              if (sz === 0) continue;

              let data: Uint8Array;
              if (sz > READ_BLOCK_BYTES) {
                data = new Uint8Array(sz);
                let written = 0;
                while (written < sz) {
                  if (signal?.aborted) return;
                  const toRead = Math.min(READ_BLOCK_BYTES, sz - written);
                  const part = await readSlice(
                    file,
                    sampleFileOffset + written,
                    sampleFileOffset + written + toRead,
                  );
                  if (part.length !== toRead) {
                    throw new Error(
                      "Unexpected EOF while reading fragmented MP4 sample.",
                    );
                  }
                  data.set(part, written);
                  written += part.length;
                }
              } else {
                if (
                  sampleFileOffset < bufStart ||
                  sampleFileOffset + sz > bufStart + buf.length
                ) {
                  let batchBytes = sz;
                  for (let k = s + 1; k < trunCount; k++) {
                    const nextSz = getTrunSampleSize(k);
                    if (
                      !Number.isSafeInteger(nextSz) ||
                      nextSz < 0 ||
                      batchBytes + nextSz > READ_BLOCK_BYTES ||
                      sampleFileOffset + batchBytes + nextSz > file.size
                    ) {
                      break;
                    }
                    batchBytes += nextSz;
                  }
                  buf = await readSlice(
                    file,
                    sampleFileOffset,
                    sampleFileOffset + batchBytes,
                  );
                  if (buf.length < sz) {
                    throw new Error(
                      "Unexpected EOF while reading fragmented MP4 sample.",
                    );
                  }
                  bufStart = sampleFileOffset;
                }
                const rel = sampleFileOffset - bufStart;
                data = buf.slice(rel, rel + sz);
              }

              sampleFileOffset += sz;
              yield { data, timestampUs, durationUs, keyframe: true };
            }

            trunCursorOffset = sampleFileOffset;
          }

          prevTrafDataEnd = trunCursorOffset;
        }

        boxOffset = nextBoxOffset;
      }
    }

    // Fragmented MP4 (empty_moov: stsz has no initial samples)
    if (sampleCount === 0) {
      if (!isFragmented) continue;
      return {
        config,
        packets: (signal?: AbortSignal) => fragmentedPackets(0, signal),
      };
    }

    const stsc = findChildBox(moov, stblStart, stbl.end, "stsc");
    const stco = findChildBox(moov, stblStart, stbl.end, "stco");
    const co64 = findChildBox(moov, stblStart, stbl.end, "co64");
    const stts = findChildBox(moov, stblStart, stbl.end, "stts");

    if (!stsz || !stsc || (!stco && !co64) || !stts) continue;
    if (uniformSampleSize === 0 && stszBody + 12 + sampleCount * 4 > stsz.end) {
      continue;
    }

    // Chunk offsets
    const chunkOffsets: number[] = [];
    if (stco) {
      const b = stco.start + stco.headerSize;
      if (b + 8 > stco.end) continue;
      const count = u32be(moov, b + 4);
      if (b + 8 + count * 4 > stco.end) continue;
      for (let i = 0; i < count; i++) {
        chunkOffsets.push(u32be(moov, b + 8 + i * 4));
      }
    } else if (co64) {
      const b = co64.start + co64.headerSize;
      if (b + 8 > co64.end) continue;
      const count = u32be(moov, b + 4);
      if (b + 8 + count * 8 > co64.end) continue;
      for (let i = 0; i < count; i++) {
        chunkOffsets.push(u64be(moov, b + 8 + i * 8));
      }
    }
    if (chunkOffsets.length === 0) continue;

    // stsc entries
    const stscBody = stsc.start + stsc.headerSize;
    if (stscBody + 8 > stsc.end) continue;
    const stscCount = u32be(moov, stscBody + 4);
    if (stscCount === 0 || stscBody + 8 + stscCount * 12 > stsc.end) continue;
    const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
    for (let i = 0; i < stscCount; i++) {
      stscEntries.push({
        firstChunk: u32be(moov, stscBody + 8 + i * 12),
        samplesPerChunk: u32be(moov, stscBody + 12 + i * 12),
      });
    }

    // stts entries
    const sttsBody = stts.start + stts.headerSize;
    if (sttsBody + 8 > stts.end) continue;
    const sttsCount = u32be(moov, sttsBody + 4);
    if (sttsBody + 8 + sttsCount * 8 > stts.end) continue;
    const sttsEntries: Array<{ count: number; delta: number }> = [];
    for (let i = 0; i < sttsCount; i++) {
      sttsEntries.push({
        count: u32be(moov, sttsBody + 8 + i * 8),
        delta: u32be(moov, sttsBody + 12 + i * 8),
      });
    }

    const getSampleSize = (idx: number): number =>
      uniformSampleSize !== 0
        ? uniformSampleSize
        : u32be(moov, stszBody + 12 + idx * 4);

    async function* packets(signal?: AbortSignal): AsyncGenerator<DemuxedAudioPacket> {
      let sampleIdx = 0;
      let stscIdx = 0;
      let sttsIdx = 0;
      let sttsRem = sttsEntries[0]?.count ?? 0;
      let currentPts = 0;

      for (let chunkIdx = 0; chunkIdx < chunkOffsets.length && sampleIdx < sampleCount; chunkIdx++) {
        if (signal?.aborted) return;
        const oneBasedChunk = chunkIdx + 1;
        while (
          stscIdx + 1 < stscEntries.length &&
          oneBasedChunk >= stscEntries[stscIdx + 1].firstChunk
        ) {
          stscIdx++;
        }
        const samplesInChunk = Math.min(
          stscEntries[stscIdx]?.samplesPerChunk ?? 0,
          sampleCount - sampleIdx,
        );
        if (samplesInChunk <= 0) continue;

        const chunkStart = chunkOffsets[chunkIdx];
        if (
          !Number.isSafeInteger(chunkStart) ||
          chunkStart < 0 ||
          chunkStart >= file.size
        ) {
          throw new Error("Invalid MP4 chunk offset.");
        }

        let sampleFileOffset = chunkStart;
        let bufStart = 0;
        let buf: Uint8Array = new Uint8Array(0);

        for (let s = 0; s < samplesInChunk; s++) {
          if (signal?.aborted) return;
          const sz = getSampleSize(sampleIdx);
          if (
            !Number.isSafeInteger(sz) ||
            sz < 0 ||
            sz > MAX_MP4_SAMPLE_BYTES
          ) {
            throw new Error("Invalid MP4 sample size.");
          }
          if (sampleFileOffset + sz > file.size) {
            throw new Error("MP4 sample extends past end of file.");
          }

          const delta = sttsEntries[sttsIdx]?.delta ?? 1024;
          const timestampUs = Math.round((currentPts / effectiveTimescale) * 1_000_000);
          const durationUs = Math.round((delta / effectiveTimescale) * 1_000_000);
          currentPts += delta;
          sttsRem--;
          if (sttsRem <= 0 && sttsIdx + 1 < sttsEntries.length) {
            sttsIdx++;
            sttsRem = sttsEntries[sttsIdx].count;
          }
          sampleIdx++;

          if (sz === 0) {
            continue;
          }

          let data: Uint8Array;
          if (sz > READ_BLOCK_BYTES) {
            data = new Uint8Array(sz);
            let written = 0;
            while (written < sz) {
              if (signal?.aborted) return;
              const toRead = Math.min(READ_BLOCK_BYTES, sz - written);
              const part = await readSlice(
                file,
                sampleFileOffset + written,
                sampleFileOffset + written + toRead,
              );
              if (part.length !== toRead) {
                throw new Error("Unexpected EOF while reading MP4 sample.");
              }
              data.set(part, written);
              written += part.length;
            }
          } else {
            if (
              sampleFileOffset < bufStart ||
              sampleFileOffset + sz > bufStart + buf.length
            ) {
              let batchBytes = sz;
              for (let k = s + 1; k < samplesInChunk; k++) {
                const nextSz = getSampleSize(sampleIdx + (k - s - 1));
                if (
                  !Number.isSafeInteger(nextSz) ||
                  nextSz < 0 ||
                  batchBytes + nextSz > READ_BLOCK_BYTES ||
                  sampleFileOffset + batchBytes + nextSz > file.size
                ) {
                  break;
                }
                batchBytes += nextSz;
              }
              buf = await readSlice(
                file,
                sampleFileOffset,
                sampleFileOffset + batchBytes,
              );
              if (buf.length < sz) {
                throw new Error("Unexpected EOF while reading MP4 sample.");
              }
              bufStart = sampleFileOffset;
            }
            const rel = sampleFileOffset - bufStart;
            data = buf.slice(rel, rel + sz);
          }

          sampleFileOffset += sz;
          yield { data, timestampUs, durationUs, keyframe: true };
        }
      }

      if (!signal?.aborted && sampleIdx < sampleCount) {
        throw new Error(
          `Incomplete MP4 sample table: expected ${sampleCount} samples, got ${sampleIdx}.`,
        );
      }

      // Mixed MP4 (initial moov samples followed by moof/mdat fragments)
      if (isFragmented && !signal?.aborted) {
        yield* fragmentedPackets(currentPts, signal);
      }
    }

    return { config, packets };
  }

  return null;
}

// ---------------------------------------------------------------------------
// 5. Ogg (Opus / Vorbis)
// ---------------------------------------------------------------------------

type OggBosAudioTrack = {
  codec: "opus" | "vorbis";
  serial: number;
  sampleRate: number;
  channels: number;
  preSkip: number;
  initialBosSerials: Set<number>;
};

function findOggBosAudioTrack(head: Uint8Array): OggBosAudioTrack | null {
  let offset = 0;
  const initialBosSerials = new Set<number>();
  let found: Omit<OggBosAudioTrack, "initialBosSerials"> | null = null;

  while (offset + 27 <= head.length) {
    if (ascii(head, offset, 4) !== "OggS") break;
    const headerType = head[offset + 5];
    // Per RFC 3533, all BOS pages appear consecutively at the beginning of the stream.
    if ((headerType & 0x02) === 0 && offset > 0) break;
    const nSegs = head[offset + 26];
    if (offset + 27 + nSegs > head.length) break;
    let bodySize = 0;
    for (let i = 0; i < nSegs; i++) {
      bodySize += head[offset + 27 + i];
    }
    const payloadStart = offset + 27 + nSegs;
    const pageEnd = payloadStart + bodySize;
    if (pageEnd > head.length) break;

    const serial = u32le(head, offset + 14);
    initialBosSerials.add(serial);

    if (!found) {
      if (bodySize >= 16 && ascii(head, payloadStart, 8) === "OpusHead") {
        found = {
          codec: "opus",
          serial,
          channels: head[payloadStart + 9] || 2,
          preSkip: u16le(head, payloadStart + 10),
          sampleRate: 48000, // Opus granule position is always at 48 kHz
        };
      } else if (
        bodySize >= 16 &&
        head[payloadStart] === 0x01 &&
        ascii(head, payloadStart + 1, 6) === "vorbis"
      ) {
        const sampleRate = u32le(head, payloadStart + 12);
        if (sampleRate > 0) {
          found = {
            codec: "vorbis",
            serial,
            channels: head[payloadStart + 11] || 2,
            preSkip: 0,
            sampleRate,
          };
        }
      }
    }

    offset = pageEnd;
  }

  return found ? { ...found, initialBosSerials } : null;
}

async function probeOgg(file: SliceableMediaFile): Promise<ProbedMediaInfo | null> {
  if (file.size < 28) return null;
  const head = await readSlice(file, 0, Math.min(file.size, 65536));
  if (ascii(head, 0, 4) !== "OggS") return null;

  const bos = findOggBosAudioTrack(head);
  if (!bos || bos.sampleRate <= 0) return null;

  // Read last 65 KiB to find the last OggS page's granule_position for this audio serial.
  // If any page in the tail belongs to a serial not in initialBosSerials, the file contains
  // chained logical bitstreams whose total duration cannot be derived from a single granule.
  const tailStart = Math.max(0, file.size - 65536);
  const tail = await readSlice(file, tailStart, file.size);
  let lastGranule = -1;
  let hasChainedSerial = false;
  for (let i = tail.length - 27; i >= 0; i--) {
    if (
      tail[i] === 0x4f &&
      tail[i + 1] === 0x67 &&
      tail[i + 2] === 0x67 &&
      tail[i + 3] === 0x53
    ) {
      const serial = u32le(tail, i + 14);
      if (!bos.initialBosSerials.has(serial)) {
        hasChainedSerial = true;
        break;
      }
      if (serial !== bos.serial || lastGranule > 0) continue;
      const granuleLo = u32le(tail, i + 6);
      const granuleHi = u32le(tail, i + 10);
      if (granuleLo === 0xffffffff && granuleHi === 0xffffffff) continue;
      const granule = granuleLo + granuleHi * 4294967296;
      if (Number.isSafeInteger(granule) && granule > 0) {
        lastGranule = granule;
      }
    }
  }

  if (hasChainedSerial) {
    return {
      container: "ogg",
      sampleRate: bos.sampleRate,
      numberOfChannels: bos.channels,
      durationSeconds: undefined,
    };
  }

  const effectiveSamples = Math.max(0, lastGranule - bos.preSkip);
  return {
    container: "ogg",
    sampleRate: bos.sampleRate,
    numberOfChannels: bos.channels,
    durationSeconds:
      lastGranule > 0 ? effectiveSamples / bos.sampleRate : undefined,
  };
}

export async function openOggDemuxer(
  file: SliceableMediaFile,
): Promise<{
  config: DemuxedAudioConfig;
  packets: (signal?: AbortSignal) => AsyncGenerator<DemuxedAudioPacket>;
} | null> {
  if (file.size < 28) return null;
  const head = await readSlice(file, 0, Math.min(file.size, 65536));
  if (ascii(head, 0, 4) !== "OggS") return null;

  const bos = findOggBosAudioTrack(head);
  if (!bos || bos.codec !== "opus") {
    // Vorbis requires Xiph-laced 3-packet CodecPrivate; let Web Audio fallback handle if complex
    return null;
  }

  const initialOpusSerial = bos.serial;
  const config: DemuxedAudioConfig = {
    codec: "opus",
    sampleRate: 48000,
    numberOfChannels: bos.channels,
  };

  async function* packets(signal?: AbortSignal): AsyncGenerator<DemuxedAudioPacket> {
    let filePos = 0;
    let carry = new Uint8Array(0);
    let packetParts: Uint8Array[] = [];
    let activeSerial = initialOpusSerial;
    let opusPacketIndex = 0;
    let packetsEmitted = 0;
    let lastTimestampUs = 0;
    let streamBaseTimestampUs = 0;
    let endedStreamTimestampUs = 0;
    let seenEos = false;
    let pendingChainedNonOpusBos = false;

    while (filePos < file.size || carry.length > 0) {
      if (signal?.aborted) return;
      if (filePos < file.size && carry.length < 65536) {
        const nextEnd = Math.min(file.size, filePos + READ_BLOCK_BYTES);
        const block = await readSlice(file, filePos, nextEnd);
        filePos = nextEnd;
        if (block.length > 0) {
          const merged = new Uint8Array(carry.length + block.length);
          merged.set(carry, 0);
          merged.set(block, carry.length);
          carry = merged;
        }
      }

      let offset = 0;
      while (offset + 27 <= carry.length) {
        if (signal?.aborted) return;
        if (ascii(carry, offset, 4) !== "OggS") {
          offset++;
          continue;
        }
        const nSegs = carry[offset + 26];
        if (offset + 27 + nSegs > carry.length) break;
        let bodySize = 0;
        for (let i = 0; i < nSegs; i++) {
          bodySize += carry[offset + 27 + i];
        }
        const pageSize = 27 + nSegs + bodySize;
        if (offset + pageSize > carry.length) break;

        const headerType = carry[offset + 5];
        const isBos = (headerType & 0x02) !== 0;
        const isEos = (headerType & 0x04) !== 0;
        const serial = u32le(carry, offset + 14);
        const pageDataStart = offset + 27 + nSegs;

        // Distinguish a chained logical stream (new BOS after EOS) from a parallel
        // non-audio multiplexed stream (different serial while active stream has not ended).
        if (seenEos && isBos) {
          if (bodySize >= 16 && ascii(carry, pageDataStart, 8) === "OpusHead") {
            const chainedChannels = carry[pageDataStart + 9] || 2;
            if (chainedChannels !== config.numberOfChannels) {
              throw new Error(
                `Unsupported chained Ogg Opus stream with changing channel count (${config.numberOfChannels} -> ${chainedChannels}).`,
              );
            }
            activeSerial = serial;
            seenEos = false;
            pendingChainedNonOpusBos = false;
            opusPacketIndex = 0;
            packetParts = [];
            streamBaseTimestampUs = endedStreamTimestampUs;
          } else {
            pendingChainedNonOpusBos = true;
            offset += pageSize;
            continue;
          }
        } else if (serial !== activeSerial) {
          if (seenEos && pendingChainedNonOpusBos) {
            throw new Error("Unsupported chained non-Opus Ogg logical stream.");
          }
          // Skip parallel non-Opus multiplexed bitstreams (e.g. Ogg video / skeleton)
          offset += pageSize;
          continue;
        }

        if ((headerType & 0x01) === 0 && packetParts.length > 0) {
          packetParts = [];
        }

        const granuleLo = u32le(carry, offset + 6);
        const granuleHi = u32le(carry, offset + 10);
        const isNoGranule =
          granuleLo === 0xffffffff && granuleHi === 0xffffffff;
        const granule = isNoGranule ? -1 : granuleLo + granuleHi * 4294967296;
        const hasValidGranule =
          !isNoGranule && Number.isSafeInteger(granule) && granule > 0;

        let dataPos = pageDataStart;
        for (let i = 0; i < nSegs; i++) {
          const segLen = carry[offset + 27 + i];
          if (segLen > 0) {
            packetParts.push(carry.slice(dataPos, dataPos + segLen));
            dataPos += segLen;
          }
          if (segLen < 255) {
            // Packet complete
            const totalLen = packetParts.reduce((s, p) => s + p.length, 0);
            const pkt = new Uint8Array(totalLen);
            let pOff = 0;
            for (const part of packetParts) {
              pkt.set(part, pOff);
              pOff += part.length;
            }
            packetParts = [];
            const currentPktIdx = opusPacketIndex++;
            // Skip OpusHead (packet 0) and OpusTags (packet 1, even if multi-page)
            if (
              currentPktIdx >= 2 &&
              ascii(pkt, 0, 8) !== "OpusHead" &&
              ascii(pkt, 0, 8) !== "OpusTags"
            ) {
              let tsUs = hasValidGranule
                ? streamBaseTimestampUs + Math.round((granule / 48000) * 1_000_000)
                : packetsEmitted === 0
                  ? streamBaseTimestampUs
                  : lastTimestampUs + 20_000;
              if (packetsEmitted > 0 && tsUs < lastTimestampUs) {
                tsUs = lastTimestampUs;
              }
              lastTimestampUs = tsUs;
              packetsEmitted++;
              yield { data: pkt, timestampUs: tsUs, keyframe: true };
            }
          }
        }

        if (isEos) {
          seenEos = true;
          endedStreamTimestampUs = hasValidGranule
            ? streamBaseTimestampUs + Math.round((granule / 48000) * 1_000_000)
            : packetsEmitted > 0
              ? lastTimestampUs + 20_000
              : streamBaseTimestampUs;
          packetParts = [];
        }

        offset += pageSize;
      }

      if (offset > 0) {
        carry = carry.slice(offset);
      } else if (filePos >= file.size) {
        break;
      }
    }
  }

  return { config, packets };
}

// ---------------------------------------------------------------------------
// 6. WebM / Matroska (EBML)
// ---------------------------------------------------------------------------

function ebmlVintLength(firstByte: number): number {
  if (firstByte === 0) return 0;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (firstByte & mask) === 0) {
    mask >>= 1;
    length++;
  }
  return length <= 8 ? length : 0;
}

function readEbmlVint(
  buf: Uint8Array,
  offset: number,
  maskLeadingBit: boolean,
): { value: number; length: number; isUnknown: boolean } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  const length = ebmlVintLength(first);
  if (length === 0 || offset + length > buf.length) return null;
  const mask = 0x80 >> (length - 1);
  let value = maskLeadingBit ? first & (mask - 1) : first;
  let allOnes = maskLeadingBit && (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i++) {
    const byte = buf[offset + i];
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  return { value, length, isUnknown: allOnes };
}

function unpackWebmBlockFrames(
  payload: Uint8Array,
  offset: number,
  lacing: number,
): Uint8Array[] {
  if (lacing === 0) {
    return [payload.slice(offset)];
  }
  if (offset >= payload.length) {
    throw new Error("Malformed WebM laced block: missing frame count.");
  }

  const numFrames = payload[offset] + 1;
  let p = offset + 1;

  if (lacing === 2) {
    // Fixed-size lacing: all frames have identical byte length.
    const remaining = payload.length - p;
    if (remaining <= 0 || remaining % numFrames !== 0) {
      throw new Error("Malformed WebM fixed-size laced block.");
    }
    const frameSize = remaining / numFrames;
    const frames: Uint8Array[] = [];
    for (let i = 0; i < numFrames; i++) {
      frames.push(payload.slice(p, p + frameSize));
      p += frameSize;
    }
    return frames;
  }

  if (lacing === 1) {
    // Xiph lacing: 255-continued byte sums for first (numFrames - 1) frames.
    const sizes: number[] = [];
    let totalExplicit = 0;
    for (let i = 0; i < numFrames - 1; i++) {
      let frameSize = 0;
      while (true) {
        if (p >= payload.length) {
          throw new Error("Malformed WebM Xiph laced block: truncated frame size.");
        }
        const b = payload[p++];
        frameSize += b;
        if (b !== 255) break;
      }
      sizes.push(frameSize);
      totalExplicit += frameSize;
    }
    const lastSize = payload.length - p - totalExplicit;
    if (lastSize < 0) {
      throw new Error("Malformed WebM Xiph laced block: frame sizes exceed payload.");
    }
    sizes.push(lastSize);

    const frames: Uint8Array[] = [];
    for (const sz of sizes) {
      frames.push(payload.slice(p, p + sz));
      p += sz;
    }
    return frames;
  }

  if (lacing === 3) {
    // EBML lacing: unsigned VINT for frame 0, signed VINT deltas for frames 1..N-2.
    const sizes: number[] = [];
    let totalExplicit = 0;
    if (numFrames > 1) {
      const firstVint = readEbmlVint(payload, p, true);
      if (!firstVint || firstVint.length > 7) {
        throw new Error("Malformed WebM EBML laced block: invalid initial frame size.");
      }
      p += firstVint.length;
      let prevSize = firstVint.value;
      sizes.push(prevSize);
      totalExplicit += prevSize;

      for (let i = 1; i < numFrames - 1; i++) {
        const deltaVint = readEbmlVint(payload, p, true);
        if (!deltaVint || deltaVint.length > 7) {
          throw new Error("Malformed WebM EBML laced block: invalid frame size delta.");
        }
        p += deltaVint.length;
        const bias = Math.pow(2, 7 * deltaVint.length - 1) - 1;
        const nextSize = prevSize + (deltaVint.value - bias);
        if (nextSize < 0) {
          throw new Error("Malformed WebM EBML laced block: negative frame size.");
        }
        prevSize = nextSize;
        sizes.push(nextSize);
        totalExplicit += nextSize;
      }
    }
    const lastSize = payload.length - p - totalExplicit;
    if (lastSize < 0) {
      throw new Error("Malformed WebM EBML laced block: frame sizes exceed payload.");
    }
    sizes.push(lastSize);

    const frames: Uint8Array[] = [];
    for (const sz of sizes) {
      frames.push(payload.slice(p, p + sz));
      p += sz;
    }
    return frames;
  }

  throw new Error(`Unsupported WebM lacing mode: ${lacing}`);
}

function readEbmlUint(buf: Uint8Array, offset: number, size: number): number {
  let val = 0;
  for (let i = 0; i < size && offset + i < buf.length; i++) {
    val = val * 256 + buf[offset + i];
  }
  return val;
}

function readEbmlFloat(buf: Uint8Array, offset: number, size: number): number {
  const view = new DataView(buf.buffer, buf.byteOffset + offset, size);
  if (size === 4) return view.getFloat32(0, false);
  if (size === 8) return view.getFloat64(0, false);
  return Number.NaN;
}

async function probeWebm(file: SliceableMediaFile): Promise<ProbedMediaInfo | null> {
  if (file.size < 16) return null;
  const head = await readSlice(file, 0, Math.min(file.size, 65536));
  // EBML header ID = 0x1A45DFA3
  if (
    head[0] !== 0x1a ||
    head[1] !== 0x45 ||
    head[2] !== 0xdf ||
    head[3] !== 0xa3
  ) {
    return null;
  }

  // Scan top-level EBML header -> Segment (0x18538067) -> Info (0x1549A966)
  let pos = 0;
  let timestampScale = 1_000_000;
  let durationRaw: number | undefined;

  // Skip EBML header
  const ebmlId = readEbmlVint(head, pos, false);
  if (!ebmlId) return null;
  pos += ebmlId.length;
  const ebmlSize = readEbmlVint(head, pos, true);
  if (!ebmlSize) return null;
  pos += ebmlSize.length + ebmlSize.value;

  // Expect Segment
  const segId = readEbmlVint(head, pos, false);
  if (!segId || segId.value !== 0x18538067) return { container: "webm" };
  pos += segId.length;
  const segSize = readEbmlVint(head, pos, true);
  if (!segSize) return { container: "webm" };
  pos += segSize.length;

  // Scan children of Segment inside head buffer
  while (pos < head.length) {
    const id = readEbmlVint(head, pos, false);
    if (!id) break;
    pos += id.length;
    const sz = readEbmlVint(head, pos, true);
    if (!sz) break;
    pos += sz.length;
    if (id.value === 0x1549a966) {
      // Info element
      const infoEnd = Math.min(head.length, pos + sz.value);
      let ip = pos;
      while (ip < infoEnd) {
        const cid = readEbmlVint(head, ip, false);
        if (!cid) break;
        ip += cid.length;
        const csz = readEbmlVint(head, ip, true);
        if (!csz) break;
        ip += csz.length;
        if (cid.value === 0x2ad7b1) {
          timestampScale = readEbmlUint(head, ip, csz.value) || 1_000_000;
        } else if (cid.value === 0x4489 && (csz.value === 4 || csz.value === 8)) {
          durationRaw = readEbmlFloat(head, ip, csz.value);
        }
        ip += csz.value;
      }
      break;
    }
    if (id.value === 0x1f43b675) {
      // Reached first Cluster without finding Info
      break;
    }
    pos += sz.value;
  }

  const durationSeconds =
    durationRaw !== undefined && Number.isFinite(durationRaw) && durationRaw > 0
      ? (durationRaw * timestampScale) / 1e9
      : undefined;

  return {
    container: "webm",
    durationSeconds,
  };
}

export async function openWebmDemuxer(
  file: SliceableMediaFile,
): Promise<{
  config: DemuxedAudioConfig;
  packets: (signal?: AbortSignal) => AsyncGenerator<DemuxedAudioPacket>;
} | null> {
  if (file.size < 32) return null;
  const head = await readSlice(file, 0, Math.min(file.size, 262144));
  if (
    head[0] !== 0x1a ||
    head[1] !== 0x45 ||
    head[2] !== 0xdf ||
    head[3] !== 0xa3
  ) {
    return null;
  }

  let pos = 0;
  let timestampScale = 1_000_000;
  const ebmlId = readEbmlVint(head, pos, false);
  if (!ebmlId) return null;
  pos += ebmlId.length;
  const ebmlSize = readEbmlVint(head, pos, true);
  if (!ebmlSize) return null;
  pos += ebmlSize.length + ebmlSize.value;

  const segId = readEbmlVint(head, pos, false);
  if (!segId || segId.value !== 0x18538067) return null;
  pos += segId.length;
  const segSize = readEbmlVint(head, pos, true);
  if (!segSize) return null;
  pos += segSize.length;

  let audioTrackNumber = -1;
  let audioDefaultDurationNs = 0;
  let codec = "";
  let sampleRate = 48000;
  let numberOfChannels = 1;
  let description: Uint8Array | undefined;
  let firstClusterOffset = -1;

  while (pos < head.length) {
    const elemStart = pos;
    const id = readEbmlVint(head, pos, false);
    if (!id) break;
    pos += id.length;
    const sz = readEbmlVint(head, pos, true);
    if (!sz) break;
    pos += sz.length;

    if (id.value === 0x1549a966) {
      // Info
      const end = Math.min(head.length, pos + sz.value);
      let ip = pos;
      while (ip < end) {
        const cid = readEbmlVint(head, ip, false);
        if (!cid) break;
        ip += cid.length;
        const csz = readEbmlVint(head, ip, true);
        if (!csz) break;
        ip += csz.length;
        if (cid.value === 0x2ad7b1) {
          timestampScale = readEbmlUint(head, ip, csz.value) || 1_000_000;
        }
        ip += csz.value;
      }
    } else if (id.value === 0x1654ae6b) {
      // Tracks
      const tracksEnd = Math.min(head.length, pos + sz.value);
      let tp = pos;
      while (tp < tracksEnd) {
        const tid = readEbmlVint(head, tp, false);
        if (!tid) break;
        tp += tid.length;
        const tsz = readEbmlVint(head, tp, true);
        if (!tsz) break;
        tp += tsz.length;
        if (tid.value === 0xae) {
          // TrackEntry
          const entryEnd = Math.min(tracksEnd, tp + tsz.value);
          let ep = tp;
          let trackNum = -1;
          let trackType = 0;
          let defaultDurationNs = 0;
          let codecId = "";
          let codecPrivate: Uint8Array | undefined;
          let sr = 48000;
          let ch = 1;
          while (ep < entryEnd) {
            const fid = readEbmlVint(head, ep, false);
            if (!fid) break;
            ep += fid.length;
            const fsz = readEbmlVint(head, ep, true);
            if (!fsz) break;
            ep += fsz.length;
            if (fid.value === 0xd7) {
              trackNum = readEbmlUint(head, ep, fsz.value);
            } else if (fid.value === 0x83) {
              trackType = readEbmlUint(head, ep, fsz.value);
            } else if (fid.value === 0x23e383) {
              defaultDurationNs = readEbmlUint(head, ep, fsz.value);
            } else if (fid.value === 0x86) {
              codecId = ascii(head, ep, fsz.value);
            } else if (fid.value === 0x63a2) {
              codecPrivate = head.slice(ep, Math.min(entryEnd, ep + fsz.value));
            } else if (fid.value === 0xe1) {
              // Audio settings
              const aEnd = Math.min(entryEnd, ep + fsz.value);
              let ap = ep;
              while (ap < aEnd) {
                const aid = readEbmlVint(head, ap, false);
                if (!aid) break;
                ap += aid.length;
                const asz = readEbmlVint(head, ap, true);
                if (!asz) break;
                ap += asz.length;
                if (aid.value === 0xb5 && (asz.value === 4 || asz.value === 8)) {
                  const parsedSr = readEbmlFloat(head, ap, asz.value);
                  if (Number.isFinite(parsedSr) && parsedSr > 0) sr = Math.round(parsedSr);
                } else if (aid.value === 0x9f) {
                  ch = readEbmlUint(head, ap, asz.value) || 1;
                }
                ap += asz.value;
              }
            }
            ep += fsz.value;
          }
          if (trackType === 2 && trackNum >= 0) {
            if (codecId === "A_OPUS") {
              const opusHeadChannels =
                codecPrivate &&
                codecPrivate.length >= 10 &&
                ascii(codecPrivate, 0, 8) === "OpusHead" &&
                codecPrivate[9] > 0
                  ? codecPrivate[9]
                  : undefined;
              audioTrackNumber = trackNum;
              audioDefaultDurationNs = defaultDurationNs;
              codec = "opus";
              sampleRate = 48000;
              numberOfChannels = opusHeadChannels ?? ch;
              description = codecPrivate;
              break;
            } else if (codecId === "A_VORBIS") {
              audioTrackNumber = trackNum;
              audioDefaultDurationNs = defaultDurationNs;
              codec = "vorbis";
              sampleRate = sr;
              numberOfChannels = ch;
              description = codecPrivate;
              break;
            }
          }
        }
        tp += tsz.value;
      }
    } else if (id.value === 0x1f43b675) {
      firstClusterOffset = elemStart;
      break;
    }

    pos += sz.value;
  }

  if (audioTrackNumber < 0 || !codec) return null;
  const startOffset = firstClusterOffset >= 0 ? firstClusterOffset : pos;

  const config: DemuxedAudioConfig = {
    codec,
    sampleRate,
    numberOfChannels,
    ...(description ? { description } : {}),
  };

  async function* packets(signal?: AbortSignal): AsyncGenerator<DemuxedAudioPacket> {
    let filePos = startOffset;
    let carry: Uint8Array = new Uint8Array(0);
    let carryOffset = 0;
    let clusterTimestamp = 0;
    const defaultDurUs =
      audioDefaultDurationNs > 0
        ? Math.round(audioDefaultDurationNs / 1000)
        : undefined;

    const unreadLength = () => carry.length - carryOffset;

    const ensureBytes = async (needed: number): Promise<boolean> => {
      if (needed > unreadLength() + (file.size - filePos)) {
        return false;
      }
      while (unreadLength() < needed && filePos < file.size) {
        if (signal?.aborted) return false;
        const nextEnd = Math.min(file.size, filePos + READ_BLOCK_BYTES);
        const block = await readSlice(file, filePos, nextEnd);
        filePos = nextEnd;
        if (block.length === 0) break;
        const unread = unreadLength();
        if (unread === 0) {
          carry = block;
          carryOffset = 0;
        } else {
          const merged = new Uint8Array(unread + block.length);
          merged.set(carry.subarray(carryOffset), 0);
          merged.set(block, unread);
          carry = merged;
          carryOffset = 0;
        }
      }
      return unreadLength() >= needed;
    };

    const consume = (n: number) => {
      carryOffset += n;
      if (carryOffset >= carry.length) {
        carry = new Uint8Array(0);
        carryOffset = 0;
      }
    };

    while (filePos < file.size || unreadLength() > 0) {
      if (signal?.aborted) return;

      // Parse exact EBML element ID and size VINT header length so legal short
      // terminal elements (e.g. a 9-byte SimpleBlock at EOF) are never dropped.
      if (unreadLength() < 1 && !(await ensureBytes(1))) break;
      const idFirst = carry[carryOffset];
      let idValue: number;
      let idLength: number;
      if ((idFirst & 0x80) !== 0) {
        idValue = idFirst;
        idLength = 1;
      } else {
        idLength = ebmlVintLength(idFirst);
        if (idLength === 0 || idLength > 4) {
          throw new Error("Malformed WebM element ID.");
        }
        if (unreadLength() < idLength && !(await ensureBytes(idLength))) {
          if (signal?.aborted) return;
          throw new Error("Truncated WebM element ID at end of file.");
        }
        const id = readEbmlVint(carry, carryOffset, false);
        if (!id) {
          throw new Error("Malformed WebM element ID.");
        }
        idValue = id.value;
      }

      if (unreadLength() < idLength + 1 && !(await ensureBytes(idLength + 1))) {
        if (signal?.aborted) return;
        throw new Error("Truncated WebM element size at end of file.");
      }
      const szFirst = carry[carryOffset + idLength];
      let szValue: number;
      let szLength: number;
      let szIsUnknown: boolean;
      if ((szFirst & 0x80) !== 0) {
        szLength = 1;
        szValue = szFirst & 0x7f;
        szIsUnknown = szValue === 0x7f;
      } else {
        szLength = ebmlVintLength(szFirst);
        if (szLength === 0) {
          throw new Error("Malformed WebM element size.");
        }
        const hdrLen = idLength + szLength;
        if (unreadLength() < hdrLen && !(await ensureBytes(hdrLen))) {
          if (signal?.aborted) return;
          throw new Error("Truncated WebM element header at end of file.");
        }
        const sz = readEbmlVint(carry, carryOffset + idLength, true);
        if (!sz) {
          throw new Error("Malformed WebM element size.");
        }
        szValue = sz.value;
        szIsUnknown = sz.isUnknown;
      }
      const headerLen = idLength + szLength;

      // Container elements: step into Cluster (0x1F43B675) and BlockGroup (0xA0)
      if (idValue === 0x1f43b675 || idValue === 0xa0) {
        consume(headerLen);
        continue;
      }

      // Skip oversized non-audio elements without buffering them
      const isSimpleBlock = idValue === 0xa3;
      const isBlock = idValue === 0xa1;
      const isClusterTs = idValue === 0xe7;

      if (!isSimpleBlock && !isBlock && !isClusterTs) {
        if (szIsUnknown) break;
        const totalSkip = headerLen + szValue;
        const unread = unreadLength();
        if (totalSkip <= unread) {
          consume(totalSkip);
        } else {
          const skipFromFile = totalSkip - unread;
          carry = new Uint8Array(0);
          carryOffset = 0;
          filePos = Math.min(file.size, filePos + skipFromFile);
        }
        continue;
      }

      if (szIsUnknown) {
        throw new Error("Unsupported unknown-size WebM block element.");
      }

      const elemTotal = headerLen + szValue;
      if (unreadLength() < elemTotal && !(await ensureBytes(elemTotal))) {
        if (signal?.aborted) return;
        throw new Error("Truncated WebM block element at end of file.");
      }

      const payloadStart = carryOffset + headerLen;
      if (isClusterTs) {
        clusterTimestamp = readEbmlUint(carry, payloadStart, szValue);
        consume(elemTotal);
        continue;
      }

      let trackNum = -1;
      let tcOff = 0;
      if (szValue > 0) {
        const trackFirst = carry[payloadStart];
        if ((trackFirst & 0x80) !== 0) {
          trackNum = trackFirst & 0x7f;
          tcOff = 1;
        } else {
          const trackVint = readEbmlVint(carry, payloadStart, true);
          if (trackVint && trackVint.length <= szValue) {
            trackNum = trackVint.value;
            tcOff = trackVint.length;
          }
        }
      }

      if (trackNum === audioTrackNumber) {
        if (tcOff + 3 > szValue) {
          throw new Error("Malformed WebM audio block header.");
        }
        const tcPos = payloadStart + tcOff;
        const relTc = ((carry[tcPos] << 8) | carry[tcPos + 1]) << 16 >> 16;
        const flags = carry[tcPos + 2];
        const lacing = (flags >> 1) & 0x03;

        if (lacing === 0) {
          if (tcOff + 3 < szValue) {
            const frameData = carry.slice(tcPos + 3, payloadStart + szValue);
            const baseTsUs = Math.max(
              0,
              Math.round(((clusterTimestamp + relTc) * timestampScale) / 1000),
            );
            consume(elemTotal);
            if (defaultDurUs !== undefined) {
              yield {
                data: frameData,
                timestampUs: baseTsUs,
                durationUs: defaultDurUs,
                keyframe: true,
              };
            } else {
              yield {
                data: frameData,
                timestampUs: baseTsUs,
                keyframe: true,
              };
            }
            continue;
          }
        } else {
          const payload = carry.subarray(payloadStart, payloadStart + szValue);
          const frames = unpackWebmBlockFrames(payload, tcOff + 3, lacing);
          const baseTsUs = Math.max(
            0,
            Math.round(((clusterTimestamp + relTc) * timestampScale) / 1000),
          );

          consume(elemTotal);
          for (let i = 0; i < frames.length; i++) {
            if (signal?.aborted) return;
            if (defaultDurUs !== undefined) {
              yield {
                data: frames[i],
                timestampUs: baseTsUs + i * defaultDurUs,
                durationUs: defaultDurUs,
                keyframe: true,
              };
            } else {
              yield {
                data: frames[i],
                timestampUs: baseTsUs,
                keyframe: true,
              };
            }
          }
          continue;
        }
      }

      consume(elemTotal);
    }
  }

  return { config, packets };
}

// ---------------------------------------------------------------------------
// Unified Duration Probe & Demuxer Factory
// ---------------------------------------------------------------------------

async function probeDurationViaHtmlAudio(
  file: SliceableMediaFile,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    typeof URL.revokeObjectURL !== "function" ||
    !(file instanceof Blob)
  ) {
    return undefined;
  }
  if (signal?.aborted) return undefined;

  const objectUrl = URL.createObjectURL(file);
  const audio = document.createElement("audio");
  audio.preload = "metadata";

  try {
    return await new Promise<number | undefined>((resolve) => {
      let settled = false;
      const finish = (value: number | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        audio.removeEventListener("loadedmetadata", onLoaded);
        audio.removeEventListener("error", onError);
        resolve(value);
      };
      const onLoaded = () => {
        const d = audio.duration;
        finish(Number.isFinite(d) && d > 0 ? d : undefined);
      };
      const onError = () => finish(undefined);
      const onAbort = () => finish(undefined);
      const timer = setTimeout(() => finish(undefined), 2500);

      audio.addEventListener("loadedmetadata", onLoaded, { once: true });
      audio.addEventListener("error", onError, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
      audio.src = objectUrl;
    });
  } finally {
    audio.removeAttribute("src");
    audio.load?.();
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Probes media duration from container metadata using small header/tail slices
 * without loading the full file into memory.
 */
export async function probeMediaDuration(
  file: SliceableMediaFile,
  options: ProbeDurationOptions = {},
): Promise<ProbedMediaInfo> {
  if (options.signal?.aborted) return {};
  if (!file || !Number.isFinite(file.size) || file.size <= 0) return {};

  const magic = await readSlice(file, 0, Math.min(file.size, 16));
  if (magic.length < 4) return {};

  const tag4 = ascii(magic, 0, 4);
  let info: ProbedMediaInfo | null = null;

  if (tag4 === "RIFF" && magic.length >= 12 && ascii(magic, 8, 4) === "WAVE") {
    const wav = await parseWavHeader(file);
    if (wav) {
      const bytesPerSec =
        wav.sampleRate * wav.numberOfChannels * (wav.bitsPerSample / 8);
      info = {
        container: "wav",
        sampleRate: wav.sampleRate,
        numberOfChannels: wav.numberOfChannels,
        durationSeconds:
          bytesPerSec > 0 ? wav.dataSize / bytesPerSec : undefined,
      };
    }
  } else if (tag4 === "fLaC") {
    info = await probeFlac(file);
  } else if (tag4 === "OggS") {
    info = await probeOgg(file);
  } else if (
    magic[0] === 0x1a &&
    magic[1] === 0x45 &&
    magic[2] === 0xdf &&
    magic[3] === 0xa3
  ) {
    info = await probeWebm(file);
  } else if (
    magic.length >= 8 &&
    (ascii(magic, 4, 4) === "ftyp" ||
      ascii(magic, 4, 4) === "moov" ||
      ascii(magic, 4, 4) === "mdat" ||
      ascii(magic, 4, 4) === "free")
  ) {
    info = await probeMp4(file);
  } else {
    info = await probeMp3(file);
  }

  if (
    (!info || info.durationSeconds === undefined) &&
    !options.disableHtmlAudioFallback
  ) {
    const htmlDuration = await probeDurationViaHtmlAudio(file, options.signal);
    if (htmlDuration !== undefined) {
      return {
        ...info,
        durationSeconds: htmlDuration,
      };
    }
  }

  return info ?? {};
}

export async function openStreamingPacketDemuxer(
  file: SliceableMediaFile,
): Promise<{
  config: DemuxedAudioConfig;
  packets: (signal?: AbortSignal) => AsyncGenerator<DemuxedAudioPacket>;
} | null> {
  if (!file || file.size < 12) return null;
  const magic = await readSlice(file, 0, Math.min(file.size, 16));
  const tag4 = ascii(magic, 0, 4);

  if (tag4 === "fLaC") {
    return openFlacDemuxer(file);
  }
  if (tag4 === "OggS") {
    return openOggDemuxer(file);
  }
  if (
    magic[0] === 0x1a &&
    magic[1] === 0x45 &&
    magic[2] === 0xdf &&
    magic[3] === 0xa3
  ) {
    return openWebmDemuxer(file);
  }
  if (
    magic.length >= 8 &&
    (ascii(magic, 4, 4) === "ftyp" ||
      ascii(magic, 4, 4) === "moov" ||
      ascii(magic, 4, 4) === "mdat" ||
      ascii(magic, 4, 4) === "free")
  ) {
    return openMp4Demuxer(file);
  }
  return openMp3Demuxer(file);
}

/**
 * Parses RFC 6716 Opus packet duration in seconds from the TOC byte and
 * optional frame-count byte (code 3).
 */
function parseOpusPacketDurationSeconds(packet: Uint8Array): number {
  if (packet.length === 0) return 0;
  const toc = packet[0];
  const config = (toc >> 3) & 0x1f;
  let frameDurationMs: number;
  if (config < 12) {
    // SILK-only: 10, 20, 40, 60 ms
    const silkMs = [10, 20, 40, 60];
    frameDurationMs = silkMs[config & 0x03];
  } else if (config < 16) {
    // Hybrid: 10, 20 ms
    frameDurationMs = (config & 0x01) === 0 ? 10 : 20;
  } else {
    // CELT-only: 2.5, 5, 10, 20 ms
    const celtMs = [2.5, 5, 10, 20];
    frameDurationMs = celtMs[config & 0x03];
  }

  const code = toc & 0x03;
  let frameCount: number;
  if (code === 0) {
    frameCount = 1;
  } else if (code === 1 || code === 2) {
    frameCount = 2;
  } else {
    if (packet.length < 2) return 0;
    frameCount = packet[1] & 0x3f;
    if (frameCount <= 0) return 0;
  }
  return (frameDurationMs * frameCount) / 1000;
}

/**
 * Scans container packets in bounded slices (<= READ_BLOCK_BYTES) to establish
 * decoded duration and Float32 PCM memory bounds (accounting for channel count
 * and AudioContext output resampling rate) without reading the full file or
 * invoking decodeAudioData(). Stops early as soon as either limit is exceeded.
 * Returns null if no reliable bound can be established.
 */
export async function scanContainerDecodedBounds(
  file: SliceableMediaFile,
  options: {
    maxDurationSeconds?: number;
    maxFloat32Bytes?: number;
    outputSampleRate?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Mp3DecodedBoundsResult | null> {
  if (!file || !Number.isFinite(file.size) || file.size < 12) return null;
  if (typeof file.slice !== "function") return null;
  if (options.signal?.aborted) return null;

  const outputSampleRate =
    typeof options.outputSampleRate === "number" &&
    Number.isFinite(options.outputSampleRate) &&
    options.outputSampleRate > 0
      ? options.outputSampleRate
      : undefined;

  let demuxer: Awaited<ReturnType<typeof openStreamingPacketDemuxer>>;
  try {
    demuxer = await openStreamingPacketDemuxer(file);
  } catch {
    return null;
  }
  if (!demuxer || options.signal?.aborted) return null;
  if (demuxer.config.channelCountVerified === false) return null;

  const sourceSampleRate =
    Number.isFinite(demuxer.config.sampleRate) && demuxer.config.sampleRate > 0
      ? demuxer.config.sampleRate
      : 48000;
  const effectiveSampleRate =
    outputSampleRate !== undefined
      ? Math.max(sourceSampleRate, outputSampleRate)
      : sourceSampleRate;
  const channels = Math.max(1, demuxer.config.numberOfChannels || 2);
  const bytesPerSecond = effectiveSampleRate * channels * 4;

  let accumulatedDurationSeconds = 0;
  let timelineDurationSeconds = 0;
  let packetCount = 0;

  try {
    for await (const pkt of demuxer.packets(options.signal)) {
      if (options.signal?.aborted) return null;

      let pktDurationSeconds = 0;
      if (
        pkt.durationUs !== undefined &&
        Number.isFinite(pkt.durationUs) &&
        pkt.durationUs > 0
      ) {
        pktDurationSeconds = pkt.durationUs / 1_000_000;
      } else if (demuxer.config.codec === "opus") {
        pktDurationSeconds = parseOpusPacketDurationSeconds(pkt.data);
      }

      accumulatedDurationSeconds += pktDurationSeconds;
      const pktEndSeconds = pkt.timestampUs / 1_000_000 + pktDurationSeconds;
      if (pktEndSeconds > timelineDurationSeconds) {
        timelineDurationSeconds = pktEndSeconds;
      }
      packetCount++;

      const durationSeconds = Math.max(
        accumulatedDurationSeconds,
        timelineDurationSeconds,
      );
      const float32Bytes = durationSeconds * bytesPerSecond;

      if (
        options.maxDurationSeconds !== undefined &&
        durationSeconds > options.maxDurationSeconds
      ) {
        return { durationSeconds, float32Bytes, exceeded: "duration" };
      }
      if (
        options.maxFloat32Bytes !== undefined &&
        float32Bytes > options.maxFloat32Bytes
      ) {
        return { durationSeconds, float32Bytes, exceeded: "memory" };
      }
    }
  } catch {
    return null;
  }

  if (options.signal?.aborted) return null;
  const durationSeconds = Math.max(
    accumulatedDurationSeconds,
    timelineDurationSeconds,
  );
  if (packetCount === 0 || durationSeconds <= 0) return null;

  return {
    durationSeconds,
    float32Bytes: durationSeconds * bytesPerSecond,
    exceeded: null,
  };
}
