import { open, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { MediaKind, ProbedMediaInfo } from "../../shared/types.js";

export type FileMediaKind = Exclude<MediaKind, "generator">;

interface ExtensionMapping {
  kind: FileMediaKind;
  mimeType: string;
}

const EXTENSION_MAP: Record<string, ExtensionMapping> = {
  ".mp4": { kind: "video", mimeType: "video/mp4" },
  ".m4v": { kind: "video", mimeType: "video/mp4" },
  ".mov": { kind: "video", mimeType: "video/quicktime" },
  ".webm": { kind: "video", mimeType: "video/webm" },
  ".mkv": { kind: "video", mimeType: "video/x-matroska" },
  ".avi": { kind: "video", mimeType: "video/x-msvideo" },
  ".png": { kind: "image", mimeType: "image/png" },
  ".jpg": { kind: "image", mimeType: "image/jpeg" },
  ".jpeg": { kind: "image", mimeType: "image/jpeg" },
  ".webp": { kind: "image", mimeType: "image/webp" },
  ".gif": { kind: "image", mimeType: "image/gif" },
  ".avif": { kind: "image", mimeType: "image/avif" },
  ".bmp": { kind: "image", mimeType: "image/bmp" },
  ".svg": { kind: "image", mimeType: "image/svg+xml" },
  ".wav": { kind: "audio", mimeType: "audio/wav" },
  ".mp3": { kind: "audio", mimeType: "audio/mpeg" },
  ".m4a": { kind: "audio", mimeType: "audio/mp4" },
  ".aac": { kind: "audio", mimeType: "audio/aac" },
  ".ogg": { kind: "audio", mimeType: "audio/ogg" },
  ".opus": { kind: "audio", mimeType: "audio/opus" },
  ".flac": { kind: "audio", mimeType: "audio/flac" },
};

const DEFAULT_IMAGE_DURATION_SEC = 5;
const DEFAULT_AV_DURATION_SEC = 10;
const MAX_MOOV_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_HEADER_BYTES = 256 * 1024;

export function detectMediaMime(filePath: string): ExtensionMapping | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_MAP[ext] ?? null;
}

export function isSupportedMediaFile(filePath: string): boolean {
  return detectMediaMime(filePath) !== null;
}

async function readSlice(
  fh: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await fh.read(buf, 0, length, offset);
  return bytesRead === length ? buf : buf.subarray(0, bytesRead);
}

function parsePngDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width > 0 && height > 0) return { width, height };
  return null;
}

function parseGifDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (buf.length < 10) return null;
  const sig = buf.toString("ascii", 0, 6);
  if (sig !== "GIF87a" && sig !== "GIF89a") return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (width > 0 && height > 0) return { width, height };
  return null;
}

function parseWebpDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (buf.length < 30) return null;
  if (
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return null;
  }
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8 ") {
    if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
  } else if (chunk === "VP8L") {
    if (buf[20] === 0x2f && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    }
  } else if (chunk === "VP8X") {
    const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
    const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

function parseJpegDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;

    // EOI or Start of Scan
    if (marker === 0xd9 || marker === 0xda) break;
    // Standalone markers without length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;

    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2) break;

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
    }

    offset += segLen;
  }
  return null;
}

async function probeWav(
  fh: FileHandle,
  fileSize: number,
): Promise<{ durationSec?: number; hasAudio: boolean }> {
  const header = await readSlice(fh, 0, 12);
  if (
    header.length < 12 ||
    header.toString("ascii", 0, 4) !== "RIFF" ||
    header.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return { hasAudio: true };
  }

  let offset = 12;
  let byteRate = 0;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataSize = 0;

  for (let i = 0; i < 128 && offset + 8 <= fileSize; i += 1) {
    const chunkHdr = await readSlice(fh, offset, 8);
    if (chunkHdr.length < 8) break;
    const id = chunkHdr.toString("ascii", 0, 4);
    const size = chunkHdr.readUInt32LE(4);
    const payloadOffset = offset + 8;

    if (id === "fmt " && size >= 16) {
      const fmt = await readSlice(fh, payloadOffset, 16);
      if (fmt.length >= 16) {
        channels = fmt.readUInt16LE(2);
        sampleRate = fmt.readUInt32LE(4);
        byteRate = fmt.readUInt32LE(8);
        bitsPerSample = fmt.readUInt16LE(14);
      }
    } else if (id === "data") {
      dataSize = size;
    }

    if (dataSize > 0 && (byteRate > 0 || sampleRate > 0)) break;
    const padded = size + (size % 2);
    offset = payloadOffset + padded;
  }

  if (dataSize > 0) {
    const computedByteRate =
      byteRate > 0
        ? byteRate
        : sampleRate > 0 && channels > 0 && bitsPerSample > 0
          ? sampleRate * channels * (bitsPerSample / 8)
          : 0;
    if (computedByteRate > 0) {
      return {
        durationSec: Math.round((dataSize / computedByteRate) * 1000) / 1000,
        hasAudio: true,
      };
    }
  }

  return { hasAudio: true };
}

interface IsoBox {
  type: string;
  start: number;
  payloadStart: number;
  end: number;
}

function iterChildBoxes(buf: Buffer, start: number, end: number): IsoBox[] {
  const boxes: IsoBox[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size32 = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    let boxSize = size32;
    let headerSize = 8;

    if (size32 === 1) {
      if (offset + 16 > end) break;
      boxSize = Number(buf.readBigUInt64BE(offset + 8));
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - offset;
    }

    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;
    const boxEnd = Math.min(end, offset + boxSize);
    boxes.push({
      type,
      start: offset,
      payloadStart: offset + headerSize,
      end: boxEnd,
    });
    offset = boxEnd;
  }
  return boxes;
}

function parseMvhdDuration(
  buf: Buffer,
  payloadStart: number,
  end: number,
): number | undefined {
  if (payloadStart + 20 > end) return undefined;
  const version = buf[payloadStart];
  if (version === 0) {
    const timescale = buf.readUInt32BE(payloadStart + 12);
    const duration = buf.readUInt32BE(payloadStart + 16);
    if (timescale > 0 && duration > 0) {
      return Math.round((duration / timescale) * 1000) / 1000;
    }
  } else if (version === 1 && payloadStart + 32 <= end) {
    const timescale = buf.readUInt32BE(payloadStart + 20);
    const duration = Number(buf.readBigUInt64BE(payloadStart + 24));
    if (timescale > 0 && Number.isFinite(duration) && duration > 0) {
      return Math.round((duration / timescale) * 1000) / 1000;
    }
  }
  return undefined;
}

function parseTkhdDimensions(
  buf: Buffer,
  payloadStart: number,
  end: number,
): { width: number; height: number } | undefined {
  if (payloadStart + 84 > end) return undefined;
  const version = buf[payloadStart];
  let matrixOffset: number;
  let widthOffset: number;

  if (version === 0) {
    matrixOffset = payloadStart + 40;
    widthOffset = payloadStart + 76;
  } else if (version === 1) {
    if (payloadStart + 96 > end) return undefined;
    matrixOffset = payloadStart + 52;
    widthOffset = payloadStart + 88;
  } else {
    return undefined;
  }

  const rawWidth = Math.round(buf.readUInt32BE(widthOffset) / 65536);
  const rawHeight = Math.round(buf.readUInt32BE(widthOffset + 4) / 65536);
  if (rawWidth <= 0 || rawHeight <= 0) return undefined;

  // Detect 90° / 270° rotation matrix (common in vertical mobile recordings).
  const a = buf.readInt32BE(matrixOffset);
  const b = buf.readInt32BE(matrixOffset + 4);
  const c = buf.readInt32BE(matrixOffset + 12);
  const d = buf.readInt32BE(matrixOffset + 16);
  const isQuarterTurn = a === 0 && d === 0 && (b !== 0 || c !== 0);

  return isQuarterTurn
    ? { width: rawHeight, height: rawWidth }
    : { width: rawWidth, height: rawHeight };
}

function parseHdlrType(
  buf: Buffer,
  payloadStart: number,
  end: number,
): string | undefined {
  if (payloadStart + 12 > end) return undefined;
  return buf.toString("ascii", payloadStart + 8, payloadStart + 12);
}

async function probeIsoBmff(
  fh: FileHandle,
  fileSize: number,
): Promise<{
  durationSec?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
}> {
  let offset = 0;
  let moovBuf: Buffer | null = null;

  // Walk top-level boxes without reading mdat into memory (supports faststart & non-faststart MP4/MOV).
  for (let i = 0; i < 256 && offset + 8 <= fileSize; i += 1) {
    const hdr = await readSlice(fh, offset, 16);
    if (hdr.length < 8) break;
    const size32 = hdr.readUInt32BE(0);
    const type = hdr.toString("ascii", 4, 8);
    let boxSize = size32;
    let headerSize = 8;

    if (size32 === 1) {
      if (hdr.length < 16) break;
      boxSize = Number(hdr.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = fileSize - offset;
    }

    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;

    if (type === "moov") {
      const payloadSize = Math.min(boxSize - headerSize, MAX_MOOV_BYTES);
      moovBuf = await readSlice(fh, offset + headerSize, payloadSize);
      break;
    }

    offset += boxSize;
  }

  if (!moovBuf || moovBuf.length < 8) {
    return {};
  }

  let durationSec: number | undefined;
  let videoWidth: number | undefined;
  let videoHeight: number | undefined;
  let fallbackDims: { width: number; height: number } | undefined;
  let hasAudio = false;
  let sawAnyHandler = false;

  const moovChildren = iterChildBoxes(moovBuf, 0, moovBuf.length);
  for (const box of moovChildren) {
    if (box.type === "mvhd" && durationSec === undefined) {
      durationSec = parseMvhdDuration(moovBuf, box.payloadStart, box.end);
    } else if (box.type === "trak") {
      const trakChildren = iterChildBoxes(moovBuf, box.payloadStart, box.end);
      let dims: { width: number; height: number } | undefined;
      let handler: string | undefined;

      for (const child of trakChildren) {
        if (child.type === "tkhd") {
          dims = parseTkhdDimensions(moovBuf, child.payloadStart, child.end);
        } else if (child.type === "mdia") {
          const mdiaChildren = iterChildBoxes(
            moovBuf,
            child.payloadStart,
            child.end,
          );
          for (const mc of mdiaChildren) {
            if (mc.type === "hdlr") {
              handler = parseHdlrType(moovBuf, mc.payloadStart, mc.end);
            }
          }
        }
      }

      if (handler) sawAnyHandler = true;
      if (handler === "soun") {
        hasAudio = true;
      }
      if (dims) {
        fallbackDims ??= dims;
        if (handler === "vide" && videoWidth === undefined) {
          videoWidth = dims.width;
          videoHeight = dims.height;
        }
      }
    }
  }

  const finalWidth = videoWidth ?? fallbackDims?.width;
  const finalHeight = videoHeight ?? fallbackDims?.height;

  return {
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(finalWidth !== undefined ? { width: finalWidth } : {}),
    ...(finalHeight !== undefined ? { height: finalHeight } : {}),
    ...(sawAnyHandler ? { hasAudio } : {}),
  };
}

/**
 * Pure-Node, cross-platform (macOS + Windows) media inspector requiring no
 * external binaries (`ffprobe`/`ffmpeg`). Gracefully falls back to safe
 * defaults if a container header is unrecognized.
 */
export async function probeMediaFile(
  filePath: string,
): Promise<ProbedMediaInfo> {
  const resolvedPath = path.resolve(filePath);
  const fileStat = await stat(resolvedPath);
  if (!fileStat.isFile()) {
    throw new Error(`Media path is not a file: ${resolvedPath}`);
  }

  const detected = detectMediaMime(resolvedPath);
  const kind: FileMediaKind = detected?.kind ?? "video";
  const mimeType = detected?.mimeType ?? "application/octet-stream";
  const name = path.basename(resolvedPath);
  const sizeBytes = fileStat.size;

  let width: number | undefined;
  let height: number | undefined;
  let durationSec =
    kind === "image" ? DEFAULT_IMAGE_DURATION_SEC : DEFAULT_AV_DURATION_SEC;
  let hasAudio: boolean | undefined =
    kind === "audio" ? true : kind === "image" ? false : undefined;

  let fh: FileHandle | undefined;
  try {
    fh = await open(resolvedPath, "r");

    if (kind === "image") {
      const slice = await readSlice(
        fh,
        0,
        Math.min(sizeBytes, MAX_IMAGE_HEADER_BYTES),
      );
      const dims =
        parsePngDimensions(slice) ??
        parseJpegDimensions(slice) ??
        parseWebpDimensions(slice) ??
        parseGifDimensions(slice);
      if (dims) {
        width = dims.width;
        height = dims.height;
      }
    } else if (mimeType === "audio/wav") {
      const wav = await probeWav(fh, sizeBytes);
      if (wav.durationSec !== undefined && wav.durationSec > 0) {
        durationSec = wav.durationSec;
      }
      hasAudio = wav.hasAudio;
    } else if (
      mimeType === "video/mp4" ||
      mimeType === "video/quicktime" ||
      mimeType === "audio/mp4"
    ) {
      const iso = await probeIsoBmff(fh, sizeBytes);
      if (iso.durationSec !== undefined && iso.durationSec > 0) {
        durationSec = iso.durationSec;
      }
      if (iso.width !== undefined && iso.height !== undefined) {
        width = iso.width;
        height = iso.height;
      }
      if (iso.hasAudio !== undefined) {
        hasAudio = iso.hasAudio;
      } else if (kind === "video") {
        hasAudio = true;
      }
    } else if (kind === "video") {
      // Fallback for WebM/MKV/AVI where browser HTMLVideoElement refines metadata on load.
      hasAudio = true;
    }
  } catch {
    // Keep graceful fallback metadata if binary header inspection fails.
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }

  return {
    filePath: resolvedPath,
    name,
    kind,
    mimeType,
    sizeBytes,
    durationSec,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(hasAudio !== undefined ? { hasAudio } : {}),
  };
}
