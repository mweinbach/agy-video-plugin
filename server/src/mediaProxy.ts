import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_MOOV_BYTES = 16 * 1024 * 1024;
const MAX_INSPECT_CACHE = 256;
const MAX_FAILED_CACHE = 128;
const FFMPEG_PROXY_TIMEOUT_MS = 180_000;
const SWIFT_PROXY_TIMEOUT_MS = 180_000;

const H264_CODECS = new Set(["avc1", "avc3"]);
const BROWSER_SAFE_VIDEO_CODECS = new Set([
  "avc1",
  "avc3",
  "vp09",
  "vp08",
  "av01",
]);
const UNSUPPORTED_AUDIO_CODECS = new Set([
  "apac", // Apple Spatial Audio (iPhone 16+ Audio Mix)
  "ac-3",
  "ec-3",
  "alac",
  "lpcm",
  "twos",
  "sowt",
  "ipcm",
  "in24",
  "in32",
  "fl32",
  "fl64",
  "raw ",
  "ulaw",
  "alaw",
]);
const METADATA_HANDLERS = new Set(["meta", "tmcd", "text", "sbtl"]);
const METADATA_CODECS = new Set(["mebx", "tmcd", "camm"]);

const ISO_VIDEO_EXTENSIONS = new Set([".mov", ".mp4", ".m4v", ".3gp", ".3g2"]);

export interface IsoBmffCompatSummary {
  majorBrand?: string;
  moovOffset?: number;
  mdatOffset?: number;
  moovAfterMdat: boolean;
  videoCodec?: string;
  audioCodecs: string[];
  preferredAudioStreamIndex: number;
  hasMetadataTracks: boolean;
  hasUnsupportedAudio: boolean;
  hasNonH264Video: boolean;
  isQuickTimeBrand: boolean;
}

export interface VideoCompatibilityInfo extends IsoBmffCompatSummary {
  filePath: string;
  extension: string;
  mimeType: string;
  isQuickTime: boolean;
  needsProxy: boolean;
  reasons: string[];
}

export interface MediaProxyManagerOptions {
  ffmpegAvailable?: boolean;
  ffmpegBin?: string;
  enableSwiftFallback?: boolean;
}

export interface ResolveBrowserMediaInput {
  projectId: string;
  assetId: string;
  filePath: string;
  mimeType: string;
  fileName: string;
}

export interface ResolvedBrowserMedia {
  filePath: string;
  mimeType: string;
  fileName: string;
  proxied: boolean;
  reasons?: string[];
}

interface BoxSlice {
  type: string;
  start: number;
  payloadStart: number;
  end: number;
}

function iterChildBoxes(buf: Buffer, start: number, end: number): BoxSlice[] {
  const boxes: BoxSlice[] = [];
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
    const boxEnd = offset + boxSize;
    if (boxEnd > end) break;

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

function parseHdlrType(
  buf: Buffer,
  payloadStart: number,
  end: number,
): string | undefined {
  if (payloadStart + 12 > end) return undefined;
  return buf.toString("ascii", payloadStart + 8, payloadStart + 12);
}

function parseStsdFirstCodec(
  buf: Buffer,
  payloadStart: number,
  end: number,
): string | undefined {
  // FullBox: 4B version/flags + 4B entry_count + first SampleEntry (4B size + 4B 4CC)
  if (payloadStart + 16 > end) return undefined;
  const entryCount = buf.readUInt32BE(payloadStart + 4);
  if (entryCount < 1) return undefined;
  return buf.toString("ascii", payloadStart + 12, payloadStart + 16);
}

function parseMoovTracks(moovBuf: Buffer): {
  videoCodec?: string;
  audioCodecs: string[];
  hasMetadataTracks: boolean;
} {
  let videoCodec: string | undefined;
  const audioCodecs: string[] = [];
  let hasMetadataTracks = false;

  const moovChildren = iterChildBoxes(moovBuf, 0, moovBuf.length);
  for (const box of moovChildren) {
    if (box.type !== "trak") continue;
    const trakChildren = iterChildBoxes(moovBuf, box.payloadStart, box.end);
    let handler: string | undefined;
    let codec: string | undefined;

    for (const child of trakChildren) {
      if (child.type !== "mdia") continue;
      const mdiaChildren = iterChildBoxes(
        moovBuf,
        child.payloadStart,
        child.end,
      );
      for (const mc of mdiaChildren) {
        if (mc.type === "hdlr") {
          handler = parseHdlrType(moovBuf, mc.payloadStart, mc.end);
        } else if (mc.type === "minf") {
          const minfChildren = iterChildBoxes(
            moovBuf,
            mc.payloadStart,
            mc.end,
          );
          for (const minfBox of minfChildren) {
            if (minfBox.type !== "stbl") continue;
            const stblChildren = iterChildBoxes(
              moovBuf,
              minfBox.payloadStart,
              minfBox.end,
            );
            for (const stblBox of stblChildren) {
              if (stblBox.type === "stsd") {
                codec = parseStsdFirstCodec(
                  moovBuf,
                  stblBox.payloadStart,
                  stblBox.end,
                );
              }
            }
          }
        }
      }
    }

    const lowerHandler = handler?.toLowerCase();
    const lowerCodec = codec?.toLowerCase();

    if (lowerHandler === "vide") {
      if (!videoCodec && codec) {
        videoCodec = codec;
      }
    } else if (lowerHandler === "soun") {
      if (codec) {
        audioCodecs.push(codec);
      }
    } else if (
      (lowerHandler && METADATA_HANDLERS.has(lowerHandler)) ||
      (lowerCodec && METADATA_CODECS.has(lowerCodec))
    ) {
      hasMetadataTracks = true;
    }
  }

  return { videoCodec, audioCodecs, hasMetadataTracks };
}

function summarizeIsoBmffCompat(params: {
  majorBrand?: string;
  moovOffset?: number;
  mdatOffset?: number;
  videoCodec?: string;
  audioCodecs: string[];
  hasMetadataTracks: boolean;
}): IsoBmffCompatSummary {
  const { majorBrand, moovOffset, mdatOffset, videoCodec, audioCodecs, hasMetadataTracks } =
    params;

  const moovAfterMdat =
    moovOffset !== undefined &&
    mdatOffset !== undefined &&
    moovOffset > mdatOffset;

  const hasUnsupportedAudio = audioCodecs.some((c) =>
    UNSUPPORTED_AUDIO_CODECS.has(c.toLowerCase()),
  );

  let preferredAudioStreamIndex = -1;
  if (audioCodecs.length > 0) {
    const safeIdx = audioCodecs.findIndex(
      (c) => !UNSUPPORTED_AUDIO_CODECS.has(c.toLowerCase()),
    );
    preferredAudioStreamIndex = safeIdx >= 0 ? safeIdx : 0;
  }

  const hasNonH264Video = Boolean(
    videoCodec && !BROWSER_SAFE_VIDEO_CODECS.has(videoCodec.toLowerCase()),
  );
  const isQuickTimeBrand = majorBrand === "qt  ";

  return {
    ...(majorBrand !== undefined ? { majorBrand } : {}),
    ...(moovOffset !== undefined ? { moovOffset } : {}),
    ...(mdatOffset !== undefined ? { mdatOffset } : {}),
    moovAfterMdat,
    ...(videoCodec !== undefined ? { videoCodec } : {}),
    audioCodecs,
    preferredAudioStreamIndex,
    hasMetadataTracks,
    hasUnsupportedAudio,
    hasNonH264Video,
    isQuickTimeBrand,
  };
}

/**
 * Pure in-memory ISO BMFF (`ftyp` + `moov` + `mdat`) compatibility inspector.
 * Used both for small buffers and unit tests.
 */
export function inspectIsoBmffBuffer(buf: Buffer): IsoBmffCompatSummary {
  const topBoxes = iterChildBoxes(buf, 0, buf.length);
  let majorBrand: string | undefined;
  let moovOffset: number | undefined;
  let mdatOffset: number | undefined;
  let moovBuf: Buffer | null = null;

  for (const box of topBoxes) {
    if (box.type === "ftyp" && box.payloadStart + 4 <= box.end) {
      majorBrand = buf.toString("ascii", box.payloadStart, box.payloadStart + 4);
    } else if (box.type === "moov" && moovOffset === undefined) {
      moovOffset = box.start;
      moovBuf = buf.subarray(box.payloadStart, box.end);
    } else if (box.type === "mdat" && mdatOffset === undefined) {
      mdatOffset = box.start;
    }
  }

  const tracks = moovBuf
    ? parseMoovTracks(moovBuf)
    : { videoCodec: undefined, audioCodecs: [], hasMetadataTracks: false };

  return summarizeIsoBmffCompat({
    majorBrand,
    moovOffset,
    mdatOffset,
    ...tracks,
  });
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

/**
 * Pure-Node evaluation deciding whether a probed video asset requires a
 * browser/Electron compatibility proxy and enumerating the exact reasons.
 */
export function needsCompatibilityProxy(
  info: Pick<
    VideoCompatibilityInfo,
    | "isQuickTime"
    | "hasUnsupportedAudio"
    | "hasMetadataTracks"
    | "hasNonH264Video"
    | "moovAfterMdat"
    | "videoCodec"
    | "audioCodecs"
  >,
): { needsProxy: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (info.isQuickTime) {
    reasons.push("quicktime-container");
  }
  if (info.hasUnsupportedAudio) {
    const bad = info.audioCodecs.filter((c) =>
      UNSUPPORTED_AUDIO_CODECS.has(c.toLowerCase()),
    );
    reasons.push(
      bad.some((c) => c.toLowerCase() === "apac")
        ? "apple-apac-audio"
        : `unsupported-audio:${bad.join(",") || "unknown"}`,
    );
  }
  if (info.hasMetadataTracks) {
    reasons.push("mebx-metadata");
  }
  if (info.hasNonH264Video) {
    const vc = info.videoCodec?.toLowerCase() ?? "unknown";
    reasons.push(
      vc === "hvc1" || vc === "hev1" || vc === "dvh1" || vc === "dvhe"
        ? "hevc-video"
        : `non-h264-video:${vc}`,
    );
  }
  if (info.moovAfterMdat) {
    reasons.push("moov-after-mdat");
  }

  return {
    needsProxy: reasons.length > 0,
    reasons,
  };
}

/**
 * Pure-Node container inspection reading ONLY top-level atom headers and `moov`
 * (never reading `mdat`), safely handling multi-hundred-MB 4K `.MOV`/`.MP4` files.
 */
export async function inspectVideoCompatibility(
  filePath: string,
  mimeTypeHint?: string,
): Promise<VideoCompatibilityInfo> {
  const resolved = path.resolve(filePath);
  const extension = path.extname(resolved).toLowerCase();
  const mimeType =
    mimeTypeHint?.trim() ||
    (extension === ".mov"
      ? "video/quicktime"
      : extension === ".webm"
        ? "video/webm"
        : "video/mp4");

  const isIsoCandidate =
    ISO_VIDEO_EXTENSIONS.has(extension) ||
    mimeType === "video/quicktime" ||
    mimeType === "video/mp4";

  let summary: IsoBmffCompatSummary = {
    moovAfterMdat: false,
    audioCodecs: [],
    preferredAudioStreamIndex: -1,
    hasMetadataTracks: false,
    hasUnsupportedAudio: false,
    hasNonH264Video: false,
    isQuickTimeBrand: false,
  };

  if (isIsoCandidate) {
    let fh: FileHandle | undefined;
    try {
      const fileStat = await stat(resolved);
      const fileSize = fileStat.size;
      fh = await open(resolved, "r");

      let offset = 0;
      let majorBrand: string | undefined;
      let moovOffset: number | undefined;
      let mdatOffset: number | undefined;
      let moovBuf: Buffer | null = null;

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

        if (type === "ftyp" && majorBrand === undefined && boxSize >= headerSize + 4) {
          const brandSlice = await readSlice(fh, offset + headerSize, 4);
          if (brandSlice.length === 4) {
            majorBrand = brandSlice.toString("ascii", 0, 4);
          }
        } else if (type === "moov" && moovOffset === undefined) {
          moovOffset = offset;
          const payloadSize = Math.min(boxSize - headerSize, MAX_MOOV_BYTES);
          moovBuf = await readSlice(fh, offset + headerSize, payloadSize);
        } else if (type === "mdat" && mdatOffset === undefined) {
          mdatOffset = offset;
        }

        // Stop early once we have ftyp, moov, and mdat positions.
        if (
          majorBrand !== undefined &&
          moovOffset !== undefined &&
          mdatOffset !== undefined
        ) {
          break;
        }

        offset += boxSize;
      }

      const tracks = moovBuf
        ? parseMoovTracks(moovBuf)
        : { videoCodec: undefined, audioCodecs: [], hasMetadataTracks: false };

      summary = summarizeIsoBmffCompat({
        majorBrand,
        moovOffset,
        mdatOffset,
        ...tracks,
      });
    } catch {
      // Keep safe defaults if header read fails.
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
    }
  }

  const isQuickTime =
    extension === ".mov" ||
    mimeType === "video/quicktime" ||
    summary.isQuickTimeBrand;

  const evaluated = needsCompatibilityProxy({
    ...summary,
    isQuickTime,
  });

  return {
    filePath: resolved,
    extension,
    mimeType,
    ...summary,
    isQuickTime,
    needsProxy: evaluated.needsProxy,
    reasons: evaluated.reasons,
  };
}

function sanitizeSegment(raw: string, fallback = "asset"): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return cleaned.slice(0, 80) || fallback;
}

function replaceExtension(fileName: string, newExt: string): string {
  const ext = path.extname(fileName);
  if (!ext) return `${fileName}${newExt}`;
  return `${fileName.slice(0, -ext.length)}${newExt}`;
}

async function renameWithRetry(src: string, dst: string): Promise<void> {
  const delays = [30, 80, 160];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await rename(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
        attempt < delays.length
      ) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

function runSubprocess(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 32_000) stderr = stderr.slice(-16_000);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${command} timed out after ${timeoutMs}ms`));
        return;
      }
      resolve({ exitCode: code ?? 1, stderr: stderr.trim() });
    });
  });
}

function detectFfmpegSync(bin: string): boolean {
  try {
    const res = spawnSync(bin, ["-version"], {
      stdio: "ignore",
      timeout: 2500,
      windowsHide: true,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

const MACOS_AVFOUNDATION_EXPORT_SWIFT = `import Foundation
import AVFoundation

let args = CommandLine.arguments
guard args.count >= 4 else {
  fputs("Usage: export.swift <input> <output> <passthrough|transcode>\\n", stderr)
  exit(2)
}

let inputURL = URL(fileURLWithPath: args[1])
let outputURL = URL(fileURLWithPath: args[2])
let mode = args[3]

try? FileManager.default.removeItem(at: outputURL)

let asset = AVURLAsset(url: inputURL)
let preset = (mode == "passthrough")
  ? AVAssetExportPresetPassthrough
  : AVAssetExportPresetHighestQuality

guard let session = AVAssetExportSession(asset: asset, presetName: preset) else {
  fputs("Failed to create AVAssetExportSession\\n", stderr)
  exit(1)
}

session.outputURL = outputURL
session.outputFileType = .mp4
session.shouldOptimizeForNetworkUse = true

let sema = DispatchSemaphore(value: 0)
session.exportAsynchronously {
  sema.signal()
}
sema.wait()

if session.status == .completed {
  exit(0)
} else {
  fputs("AVAssetExportSession failed: \\(session.error?.localizedDescription ?? "unknown")\\n", stderr)
  exit(1)
}
`;

export class MediaProxyManager {
  private readonly getProxiesDir: (projectId: string) => string;
  private readonly ffmpegBin: string;
  private readonly ffmpegAvailable: boolean;
  private readonly enableSwiftFallback: boolean;
  private readonly hasSwift: boolean;

  private readonly inspectCache = new Map<string, VideoCompatibilityInfo>();
  private readonly inFlight = new Map<string, Promise<ResolvedBrowserMedia>>();
  private readonly failedKeys = new Set<string>();

  constructor(
    getProxiesDir: (projectId: string) => string,
    opts?: MediaProxyManagerOptions,
  ) {
    this.getProxiesDir = getProxiesDir;
    this.ffmpegBin = opts?.ffmpegBin ?? "ffmpeg";
    this.ffmpegAvailable =
      opts?.ffmpegAvailable !== undefined
        ? opts.ffmpegAvailable
        : detectFfmpegSync(this.ffmpegBin);
    this.enableSwiftFallback = opts?.enableSwiftFallback ?? true;
    this.hasSwift =
      process.platform === "darwin" && fs.existsSync("/usr/bin/swift");
  }

  private cacheInspection(key: string, info: VideoCompatibilityInfo): void {
    if (this.inspectCache.size >= MAX_INSPECT_CACHE) {
      const oldest = this.inspectCache.keys().next().value;
      if (oldest) this.inspectCache.delete(oldest);
    }
    this.inspectCache.set(key, info);
  }

  private markFailed(key: string): void {
    if (this.failedKeys.size >= MAX_FAILED_CACHE) {
      const oldest = this.failedKeys.values().next().value;
      if (oldest) this.failedKeys.delete(oldest);
    }
    this.failedKeys.add(key);
  }

  private fallbackOriginal(
    input: ResolveBrowserMediaInput,
    info: VideoCompatibilityInfo,
  ): ResolvedBrowserMedia {
    const isH264QuickTime =
      info.isQuickTime &&
      Boolean(info.videoCodec && H264_CODECS.has(info.videoCodec.toLowerCase()));
    return {
      filePath: input.filePath,
      mimeType: isH264QuickTime ? "video/mp4" : input.mimeType,
      fileName: input.fileName,
      proxied: false,
      reasons: info.reasons,
    };
  }

  /**
   * Resolves the best browser/Electron-compatible media path for HTTP streaming.
   * Non-destructive: never modifies the user's original file.
   * Transparently caches normalized faststart `.mp4` proxies under `${projectDir}/proxies/`
   * and deduplicates concurrent HTTP Range requests via an in-flight Promise map.
   */
  async resolveForBrowser(
    input: ResolveBrowserMediaInput,
  ): Promise<ResolvedBrowserMedia> {
    const ext = path.extname(input.filePath).toLowerCase();
    const mime = (input.mimeType || "").toLowerCase();

    // Only inspect video containers (skip images, audio, and native WebM).
    const isVideoCandidate =
      mime.startsWith("video/") || ISO_VIDEO_EXTENSIONS.has(ext);
    if (!isVideoCandidate || ext === ".webm" || mime === "video/webm") {
      return {
        filePath: input.filePath,
        mimeType: input.mimeType,
        fileName: input.fileName,
        proxied: false,
      };
    }

    let fileStat: fs.Stats;
    try {
      fileStat = await stat(input.filePath);
      if (!fileStat.isFile() || fileStat.size <= 0) {
        return {
          filePath: input.filePath,
          mimeType: input.mimeType,
          fileName: input.fileName,
          proxied: false,
        };
      }
    } catch {
      return {
        filePath: input.filePath,
        mimeType: input.mimeType,
        fileName: input.fileName,
        proxied: false,
      };
    }

    const fingerprint = `${Math.trunc(fileStat.mtimeMs)}-${fileStat.size}`;
    const inspectKey = `${path.resolve(input.filePath)}|${fingerprint}`;
    let info = this.inspectCache.get(inspectKey);
    if (!info) {
      info = await inspectVideoCompatibility(input.filePath, input.mimeType);
      this.cacheInspection(inspectKey, info);
    }

    if (!info.needsProxy) {
      return {
        filePath: input.filePath,
        mimeType: input.mimeType,
        fileName: input.fileName,
        proxied: false,
      };
    }

    const proxiesDir = this.getProxiesDir(input.projectId);
    const safeAsset = sanitizeSegment(input.assetId, "asset");
    const proxyName = `${safeAsset}-${fingerprint}.mp4`;
    const proxyPath = path.join(proxiesDir, proxyName);
    const proxyFileName = replaceExtension(input.fileName, ".mp4");
    const cacheKey = `${input.projectId}|${proxyName}`;

    // Fast path: proxy already built and cached on disk.
    try {
      const proxyStat = await stat(proxyPath);
      if (proxyStat.isFile() && proxyStat.size > 0) {
        return {
          filePath: proxyPath,
          mimeType: "video/mp4",
          fileName: proxyFileName,
          proxied: true,
          reasons: info.reasons,
        };
      }
    } catch {
      // Cache miss — continue below.
    }

    if (this.failedKeys.has(cacheKey)) {
      return this.fallbackOriginal(input, info);
    }

    const existingPromise = this.inFlight.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const buildPromise = this.buildProxyAndFinalize(
      input,
      info,
      proxiesDir,
      proxyPath,
      proxyFileName,
      cacheKey,
    ).finally(() => {
      this.inFlight.delete(cacheKey);
    });

    this.inFlight.set(cacheKey, buildPromise);
    return buildPromise;
  }

  /**
   * Non-blocking background warming helper invoked after importing/uploading
   * video assets so proxies are ready before the user even presses Play.
   */
  warmInBackground(input: ResolveBrowserMediaInput): void {
    void this.resolveForBrowser(input).catch(() => {});
  }

  private async buildProxyAndFinalize(
    input: ResolveBrowserMediaInput,
    info: VideoCompatibilityInfo,
    proxiesDir: string,
    proxyPath: string,
    proxyFileName: string,
    cacheKey: string,
  ): Promise<ResolvedBrowserMedia> {
    const tmpSuffix = `${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
    const tmpPath = path.join(
      proxiesDir,
      `.${path.basename(proxyPath)}.${tmpSuffix}.part.mp4`,
    );

    try {
      await mkdir(proxiesDir, { recursive: true });

      let built = false;
      if (this.ffmpegAvailable) {
        built = await this.buildWithFfmpeg(input.filePath, tmpPath, info);
      }

      if (!built && this.enableSwiftFallback && this.hasSwift) {
        built = await this.buildWithMacOsSwift(input.filePath, tmpPath, info);
      }

      if (!built) {
        await unlink(tmpPath).catch(() => {});
        this.markFailed(cacheKey);
        return this.fallbackOriginal(input, info);
      }

      const outStat = await stat(tmpPath).catch(() => null);
      if (!outStat || !outStat.isFile() || outStat.size <= 0) {
        await unlink(tmpPath).catch(() => {});
        this.markFailed(cacheKey);
        return this.fallbackOriginal(input, info);
      }

      await renameWithRetry(tmpPath, proxyPath);
      return {
        filePath: proxyPath,
        mimeType: "video/mp4",
        fileName: proxyFileName,
        proxied: true,
        reasons: info.reasons,
      };
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      console.error(
        `[agy-video-plugin] Browser proxy build failed for ${input.fileName}:`,
        err instanceof Error ? err.message : err,
      );
      this.markFailed(cacheKey);
      return this.fallbackOriginal(input, info);
    }
  }

  private async buildWithFfmpeg(
    inputPath: string,
    tmpOutputPath: string,
    info: VideoCompatibilityInfo,
  ): Promise<boolean> {
    const isH264 = Boolean(
      info.videoCodec && H264_CODECS.has(info.videoCodec.toLowerCase()),
    );
    const hasAudio = info.audioCodecs.length > 0;
    const audioIdx =
      info.preferredAudioStreamIndex >= 0 ? info.preferredAudioStreamIndex : 0;

    const videoPlans: string[][] = isH264
      ? [["-c:v", "copy"]]
      : process.platform === "darwin"
        ? [
            ["-c:v", "h264_videotoolbox", "-b:v", "12M", "-pix_fmt", "yuv420p"],
            [
              "-c:v",
              "libx264",
              "-preset",
              "veryfast",
              "-crf",
              "20",
              "-pix_fmt",
              "yuv420p",
            ],
          ]
        : [
            [
              "-c:v",
              "libx264",
              "-preset",
              "veryfast",
              "-crf",
              "20",
              "-pix_fmt",
              "yuv420p",
            ],
          ];

    // Prefer Opus audio so even open-source Electron builds without proprietary AAC
    // decode crystal-clear stereo audio; fall back to AAC if libopus is unavailable.
    const audioPlans: string[][] = hasAudio
      ? [
          [
            "-map",
            `0:a:${audioIdx}?`,
            "-c:a",
            "libopus",
            "-b:a",
            "160k",
            "-ac",
            "2",
            "-ar",
            "48000",
          ],
          [
            "-map",
            `0:a:${audioIdx}?`,
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ac",
            "2",
            "-ar",
            "48000",
          ],
        ]
      : [["-an"]];

    for (const vArgs of videoPlans) {
      for (const aArgs of audioPlans) {
        const args = [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          inputPath,
          "-map",
          "0:v:0",
          ...aArgs,
          ...vArgs,
          "-movflags",
          "+faststart",
          "-f",
          "mp4",
          tmpOutputPath,
        ];
        try {
          const res = await runSubprocess(
            this.ffmpegBin,
            args,
            FFMPEG_PROXY_TIMEOUT_MS,
          );
          if (res.exitCode === 0) {
            return true;
          }
          console.error(
            `[agy-video-plugin] ffmpeg proxy attempt failed (exit ${res.exitCode}): ${res.stderr.slice(0, 300)}`,
          );
        } catch (err) {
          console.error(
            "[agy-video-plugin] ffmpeg proxy spawn error:",
            err instanceof Error ? err.message : err,
          );
        }
        await unlink(tmpOutputPath).catch(() => {});
      }
    }

    return false;
  }

  private async buildWithMacOsSwift(
    inputPath: string,
    tmpOutputPath: string,
    info: VideoCompatibilityInfo,
  ): Promise<boolean> {
    const isH264 = Boolean(
      info.videoCodec && H264_CODECS.has(info.videoCodec.toLowerCase()),
    );
    const modes = isH264 ? ["passthrough", "transcode"] : ["transcode"];
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "agy-avexport-"));
    try {
      const swiftScript = path.join(tempDir, "export.swift");
      await writeFile(swiftScript, MACOS_AVFOUNDATION_EXPORT_SWIFT, "utf8");
      for (const mode of modes) {
        const res = await runSubprocess(
          "/usr/bin/swift",
          [swiftScript, inputPath, tmpOutputPath, mode],
          SWIFT_PROXY_TIMEOUT_MS,
        );
        if (res.exitCode === 0) {
          return true;
        }
        console.error(
          `[agy-video-plugin] macOS AVFoundation proxy (${mode}) failed (exit ${res.exitCode}): ${res.stderr.slice(0, 300)}`,
        );
        await unlink(tmpOutputPath).catch(() => {});
      }
      return false;
    } catch {
      return false;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
