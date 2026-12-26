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
  audioFormat: number; // 1 = PCM, 3 = IEEE float
  dataOffset: number;
  dataSize: number;
};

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

function u64le(b: Uint8Array, o: number): number {
  return u32le(b, o) + u32le(b, o + 4) * 4294967296;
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
      const fmt =
        bodyOffset + 16 <= head.length
          ? head.subarray(bodyOffset, bodyOffset + 16)
          : await readSlice(file, bodyOffset, bodyOffset + 16);
      if (fmt.length >= 16) {
        audioFormat = u16le(fmt, 0);
        numberOfChannels = u16le(fmt, 2);
        sampleRate = u32le(fmt, 4);
        bitsPerSample = u16le(fmt, 14);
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
  const bytesPerSample = info.bitsPerSample / 8;
  const blockAlign = bytesPerSample * info.numberOfChannels;
  if (
    (info.audioFormat !== 1 && info.audioFormat !== 3) ||
    !Number.isInteger(bytesPerSample) ||
    blockAlign <= 0
  ) {
    throw new Error("UNSUPPORTED_WAV_FORMAT");
  }
  if (
    info.audioFormat === 1 &&
    info.bitsPerSample !== 8 &&
    info.bitsPerSample !== 16 &&
    info.bitsPerSample !== 24 &&
    info.bitsPerSample !== 32
  ) {
    throw new Error("UNSUPPORTED_WAV_FORMAT");
  }
  if (info.audioFormat === 3 && info.bitsPerSample !== 32) {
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
        if (info.audioFormat === 3) {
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

async function probeMp4(file: SliceableMediaFile): Promise<ProbedMediaInfo | null> {
  const moov = await findMp4MoovBox(file);
  if (!moov) return null;

  const mvhd = findChildBox(moov, 0, moov.length, "mvhd");
  if (!mvhd) return { container: "mp4" };

  const body = mvhd.start + mvhd.headerSize;
  const version = moov[body];
  let timescale = 0;
  let duration = 0;
  if (version === 1 && body + 32 <= mvhd.end) {
    timescale = u32be(moov, body + 20);
    duration = u64be(moov, body + 24);
  } else if (version === 0 && body + 20 <= mvhd.end) {
    timescale = u32be(moov, body + 12);
    duration = u32be(moov, body + 16);
  }

  return {
    container: "mp4",
    durationSeconds:
      timescale > 0 && duration > 0 ? duration / timescale : undefined,
  };
}

function parseEsdsAudioSpecificConfig(
  buf: Uint8Array,
  start: number,
  end: number,
): { codec: string; description?: Uint8Array } {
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
      // ES_Descriptor: skip ES_ID (2) + flags (1)
      pos += 3;
      continue;
    }
    if (tag === 0x04) {
      // DecoderConfigDescriptor
      if (pos < end) objectTypeIndication = buf[pos];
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
  if (objectTypeIndication === 0x6b || objectTypeIndication === 0x69) {
    codec = "mp3";
  } else if (audioSpecificConfig && audioSpecificConfig.length >= 1) {
    const audioObjectType = (audioSpecificConfig[0] >> 3) & 0x1f;
    codec = `mp4a.40.${audioObjectType || 2}`;
  }

  return { codec, description: audioSpecificConfig };
}

export async function openMp4Demuxer(
  file: SliceableMediaFile,
): Promise<{
  config: DemuxedAudioConfig;
  packets: (signal?: AbortSignal) => AsyncGenerator<DemuxedAudioPacket>;
} | null> {
  const moov = await findMp4MoovBox(file);
  if (!moov) return null;

  const traks = listChildBoxes(moov, 0, moov.length, "trak");
  for (const trak of traks) {
    const mdia = findChildBox(moov, trak.start + trak.headerSize, trak.end, "mdia");
    if (!mdia) continue;
    const hdlr = findChildBox(moov, mdia.start + mdia.headerSize, mdia.end, "hdlr");
    if (!hdlr) continue;
    const hdlrBody = hdlr.start + hdlr.headerSize;
    if (hdlrBody + 12 > hdlr.end) continue;
    if (ascii(moov, hdlrBody + 8, 4) !== "soun") continue;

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

    // Parse stsd
    const stsd = findChildBox(moov, stblStart, stbl.end, "stsd");
    if (!stsd) continue;
    const stsdBody = stsd.start + stsd.headerSize;
    if (stsdBody + 16 > stsd.end) continue;
    const entryStart = stsdBody + 8;
    const entrySize = u32be(moov, entryStart);
    const entryType = ascii(moov, entryStart + 4, 4);
    const entryEnd = Math.min(stsd.end, entryStart + entrySize);
    if (entryStart + 36 > entryEnd) continue;

    const numberOfChannels = u16be(moov, entryStart + 24) || 2;
    const sampleRate = (u32be(moov, entryStart + 32) >>> 16) || timescale || 48000;

    let codec = "mp4a.40.2";
    let description: Uint8Array | undefined;

    if (entryType === "mp4a") {
      const esds = findChildBox(moov, entryStart + 36, entryEnd, "esds");
      if (esds) {
        const parsed = parseEsdsAudioSpecificConfig(
          moov,
          esds.start + esds.headerSize,
          esds.end,
        );
        codec = parsed.codec;
        description = parsed.description;
      }
    } else if (entryType === "Opus") {
      codec = "opus";
      const dOps = findChildBox(moov, entryStart + 36, entryEnd, "dOps");
      if (dOps) {
        description = moov.slice(dOps.start + dOps.headerSize, dOps.end);
      }
    } else if (entryType === "fLaC") {
      codec = "flac";
      const dfLa = findChildBox(moov, entryStart + 36, entryEnd, "dfLa");
      if (dfLa) {
        description = moov.slice(dfLa.start + dfLa.headerSize + 4, dfLa.end);
      }
    } else if (entryType === ".mp3") {
      codec = "mp3";
    } else {
      continue;
    }

    // Parse sample tables: stts, stsc, stsz, stco/co64
    const stsz = findChildBox(moov, stblStart, stbl.end, "stsz");
    const stsc = findChildBox(moov, stblStart, stbl.end, "stsc");
    const stco = findChildBox(moov, stblStart, stbl.end, "stco");
    const co64 = findChildBox(moov, stblStart, stbl.end, "co64");
    const stts = findChildBox(moov, stblStart, stbl.end, "stts");

    if (!stsz || !stsc || (!stco && !co64) || !stts) continue;

    const stszBody = stsz.start + stsz.headerSize;
    if (stszBody + 12 > stsz.end) continue;
    const uniformSampleSize = u32be(moov, stszBody + 4);
    const sampleCount = u32be(moov, stszBody + 8);
    if (sampleCount === 0) continue;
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

    const effectiveTimescale = timescale > 0 ? timescale : sampleRate || 48000;
    const config: DemuxedAudioConfig = {
      codec,
      sampleRate,
      numberOfChannels,
      ...(description ? { description } : {}),
    };

    const getSampleSize = (idx: number): number =>
      uniformSampleSize !== 0
        ? uniformSampleSize
        : u32be(moov, stszBody + 12 + idx * 4);

    const MAX_MP4_SAMPLE_BYTES = 16 * 1024 * 1024;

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
    }

    return { config, packets };
  }

  return null;
}

// ---------------------------------------------------------------------------
// 5. Ogg (Opus / Vorbis)
// ---------------------------------------------------------------------------

async function probeOgg(file: SliceableMediaFile): Promise<ProbedMediaInfo | null> {
  if (file.size < 28) return null;
  const head = await readSlice(file, 0, Math.min(file.size, 4096));
  if (ascii(head, 0, 4) !== "OggS") return null;

  const segCount = head[26];
  const payloadStart = 27 + segCount;
  if (payloadStart + 16 > head.length) return null;

  let sampleRate = 0;
  let channels = 0;
  let preSkip = 0;

  if (ascii(head, payloadStart, 8) === "OpusHead") {
    channels = head[payloadStart + 9] || 2;
    preSkip = u16le(head, payloadStart + 10);
    sampleRate = 48000; // Opus granule position is always at 48 kHz
  } else if (
    head[payloadStart] === 0x01 &&
    ascii(head, payloadStart + 1, 6) === "vorbis"
  ) {
    channels = head[payloadStart + 11] || 2;
    sampleRate = u32le(head, payloadStart + 12);
  } else {
    return null;
  }

  if (sampleRate <= 0) return null;

  // Read last 65 KiB to find the last OggS page's granule_position
  const tailStart = Math.max(0, file.size - 65536);
  const tail = await readSlice(file, tailStart, file.size);
  let lastGranule = -1;
  for (let i = tail.length - 14; i >= 0; i--) {
    if (
      tail[i] === 0x4f &&
      tail[i + 1] === 0x67 &&
      tail[i + 2] === 0x67 &&
      tail[i + 3] === 0x53
    ) {
      const granule = u64le(tail, i + 6);
      if (Number.isFinite(granule) && granule > 0 && granule < Number.MAX_SAFE_INTEGER) {
        lastGranule = granule;
        break;
      }
    }
  }

  const effectiveSamples = Math.max(0, lastGranule - preSkip);
  return {
    container: "ogg",
    sampleRate,
    numberOfChannels: channels,
    durationSeconds:
      lastGranule > 0 ? effectiveSamples / sampleRate : undefined,
  };
}

export async function openOggDemuxer(
  file: SliceableMediaFile,
): Promise<{
  config: DemuxedAudioConfig;
  packets: (signal?: AbortSignal) => AsyncGenerator<DemuxedAudioPacket>;
} | null> {
  const probed = await probeOgg(file);
  if (!probed || !probed.sampleRate || !probed.numberOfChannels) return null;

  const head = await readSlice(file, 0, Math.min(file.size, 65536));
  const segCount = head[26];
  const payloadStart = 27 + segCount;
  const isOpus = ascii(head, payloadStart, 8) === "OpusHead";

  if (!isOpus) {
    // Vorbis requires Xiph-laced 3-packet CodecPrivate; let Web Audio fallback handle if complex
    return null;
  }

  const config: DemuxedAudioConfig = {
    codec: "opus",
    sampleRate: 48000,
    numberOfChannels: probed.numberOfChannels,
  };

  async function* packets(signal?: AbortSignal): AsyncGenerator<DemuxedAudioPacket> {
    let filePos = 0;
    let carry = new Uint8Array(0);
    let packetParts: Uint8Array[] = [];
    let packetsEmitted = 0;
    let pageIndex = 0;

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

        const granule = u64le(carry, offset + 6);
        let dataPos = offset + 27 + nSegs;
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
            // Skip OpusHead and OpusTags header packets
            if (pageIndex >= 2 || (ascii(pkt, 0, 8) !== "OpusHead" && ascii(pkt, 0, 8) !== "OpusTags")) {
              const tsUs =
                granule > 0
                  ? Math.round((granule / 48000) * 1_000_000)
                  : packetsEmitted * 20_000;
              packetsEmitted++;
              yield { data: pkt, timestampUs: tsUs, keyframe: true };
            }
          }
        }
        pageIndex++;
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
  let numberOfChannels = 2;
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
          let ch = 2;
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
                  ch = readEbmlUint(head, ap, asz.value) || 2;
                }
                ap += asz.value;
              }
            }
            ep += fsz.value;
          }
          if (trackType === 2 && trackNum >= 0) {
            if (codecId === "A_OPUS") {
              audioTrackNumber = trackNum;
              audioDefaultDurationNs = defaultDurationNs;
              codec = "opus";
              sampleRate = 48000;
              numberOfChannels = ch;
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
      if (!(await ensureBytes(1))) break;
      const idLen = ebmlVintLength(carry[carryOffset]);
      if (idLen === 0 || idLen > 4) {
        throw new Error("Malformed WebM element ID.");
      }
      if (!(await ensureBytes(idLen))) {
        if (signal?.aborted) return;
        throw new Error("Truncated WebM element ID at end of file.");
      }
      const id = readEbmlVint(carry, carryOffset, false);
      if (!id) {
        throw new Error("Malformed WebM element ID.");
      }

      if (!(await ensureBytes(id.length + 1))) {
        if (signal?.aborted) return;
        throw new Error("Truncated WebM element size at end of file.");
      }
      const szLen = ebmlVintLength(carry[carryOffset + id.length]);
      if (szLen === 0) {
        throw new Error("Malformed WebM element size.");
      }
      const headerLen = id.length + szLen;
      if (!(await ensureBytes(headerLen))) {
        if (signal?.aborted) return;
        throw new Error("Truncated WebM element header at end of file.");
      }
      const sz = readEbmlVint(carry, carryOffset + id.length, true);
      if (!sz) {
        throw new Error("Malformed WebM element size.");
      }

      // Container elements: step into Cluster (0x1F43B675) and BlockGroup (0xA0)
      if (id.value === 0x1f43b675 || id.value === 0xa0) {
        consume(headerLen);
        continue;
      }

      // Skip oversized non-audio elements without buffering them
      const isSimpleBlock = id.value === 0xa3;
      const isBlock = id.value === 0xa1;
      const isClusterTs = id.value === 0xe7;

      if (!isSimpleBlock && !isBlock && !isClusterTs) {
        if (sz.isUnknown) break;
        const totalSkip = headerLen + sz.value;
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

      if (sz.isUnknown) {
        throw new Error("Unsupported unknown-size WebM block element.");
      }

      if (!(await ensureBytes(headerLen + sz.value))) {
        if (signal?.aborted) return;
        throw new Error("Truncated WebM block element at end of file.");
      }
      const payload = carry.subarray(
        carryOffset + headerLen,
        carryOffset + headerLen + sz.value,
      );

      if (isClusterTs) {
        clusterTimestamp = readEbmlUint(payload, 0, payload.length);
        consume(headerLen + sz.value);
        continue;
      }

      const trackVint = readEbmlVint(payload, 0, true);
      if (trackVint && trackVint.value === audioTrackNumber) {
        const tcOff = trackVint.length;
        if (tcOff + 3 > payload.length) {
          throw new Error("Malformed WebM audio block header.");
        }
        const relTc =
          ((payload[tcOff] << 8) | payload[tcOff + 1]) << 16 >> 16;
        const flags = payload[tcOff + 2];
        const lacing = (flags >> 1) & 0x03;

        if (lacing !== 0 || tcOff + 3 < payload.length) {
          const frames = unpackWebmBlockFrames(payload, tcOff + 3, lacing);
          const baseTsUs = Math.max(
            0,
            Math.round(((clusterTimestamp + relTc) * timestampScale) / 1000),
          );
          const defaultDurUs =
            audioDefaultDurationNs > 0
              ? Math.round(audioDefaultDurationNs / 1000)
              : undefined;

          consume(headerLen + sz.value);
          for (let i = 0; i < frames.length; i++) {
            if (signal?.aborted) return;
            const frameTsUs =
              defaultDurUs !== undefined ? baseTsUs + i * defaultDurUs : baseTsUs;
            yield {
              data: frames[i],
              timestampUs: frameTsUs,
              ...(defaultDurUs !== undefined ? { durationUs: defaultDurUs } : {}),
              keyframe: true,
            };
          }
          continue;
        }
      }

      consume(headerLen + sz.value);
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
