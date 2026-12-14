import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { roundSec } from "../../shared/timeline.js";
import type { SilenceRange } from "../../shared/types.js";

const MAX_WAV_WAVEFORM_BYTES = 64 * 1024 * 1024; // 64 MiB safety cap for in-memory PCM peak extraction.

export interface SilenceDetectionOptions {
  /** Energy threshold in dBFS below which audio is considered silent (default -34 dB). */
  thresholdDb?: number;
  /** Minimum contiguous silence duration in seconds to report (default 0.45s). */
  minSilenceSec?: number;
  /** Sliding RMS analysis window length in milliseconds (default 20ms). */
  windowMs?: number;
}

/**
 * Pure, zero-dependency sliding-RMS silence detector over normalized mono PCM samples `[-1, 1]`.
 */
export function detectSilencesFromPcm(
  samples: Float32Array,
  sampleRate: number,
  opts?: SilenceDetectionOptions,
): SilenceRange[] {
  if (!samples.length || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return [];
  }

  const thresholdDb =
    typeof opts?.thresholdDb === "number" && Number.isFinite(opts.thresholdDb)
      ? Math.max(-96, Math.min(0, opts.thresholdDb))
      : -34;
  const minSilenceSec =
    typeof opts?.minSilenceSec === "number" &&
    Number.isFinite(opts.minSilenceSec)
      ? Math.max(0.05, opts.minSilenceSec)
      : 0.45;
  const windowMs =
    typeof opts?.windowMs === "number" && Number.isFinite(opts.windowMs)
      ? Math.max(5, Math.min(200, opts.windowMs))
      : 20;

  const windowSamples = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const silences: SilenceRange[] = [];

  let silentStartSample: number | null = null;
  let dbSum = 0;
  let dbCount = 0;

  const flushSilence = (endSample: number) => {
    if (silentStartSample === null) return;
    const startSec = silentStartSample / sampleRate;
    const endSec = endSample / sampleRate;
    const durationSec = endSec - startSec;
    if (durationSec >= minSilenceSec) {
      const avgDb = dbCount > 0 ? dbSum / dbCount : -120;
      silences.push({
        startSec: roundSec(startSec),
        endSec: roundSec(endSec),
        durationSec: roundSec(durationSec),
        avgDb: Math.round(avgDb * 10) / 10,
      });
    }
    silentStartSample = null;
    dbSum = 0;
    dbCount = 0;
  };

  for (let offset = 0; offset < samples.length; offset += windowSamples) {
    const end = Math.min(samples.length, offset + windowSamples);
    const len = end - offset;
    let sumSq = 0;
    for (let i = offset; i < end; i += 1) {
      const s = samples[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / len);
    const db = rms > 1e-6 ? 20 * Math.log10(rms) : -120;

    if (db <= thresholdDb) {
      if (silentStartSample === null) {
        silentStartSample = offset;
      }
      dbSum += db;
      dbCount += 1;
    } else {
      flushSilence(offset);
    }
  }

  flushSilence(samples.length);
  return silences;
}

/**
 * Pure-Node RIFF/WAVE decoder supporting 8/16/24/32-bit PCM and 32-bit IEEE Float WAVs,
 * downmixing multi-channel buffers to normalized mono `Float32Array`.
 */
export function decodeWavPcmToMonoFloat32(buf: Buffer): {
  samples: Float32Array;
  sampleRate: number;
} {
  if (
    buf.length < 44 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("Input buffer is not a valid RIFF/WAVE file");
  }

  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let foundFmt = false;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;

    if (id === "fmt " && payloadStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(payloadStart);
      channels = buf.readUInt16LE(payloadStart + 2);
      sampleRate = buf.readUInt32LE(payloadStart + 4);
      bitsPerSample = buf.readUInt16LE(payloadStart + 14);
      foundFmt = true;
    } else if (id === "data") {
      dataStart = payloadStart;
      dataSize = Math.min(size, buf.length - payloadStart);
      break;
    }

    const padded = size + (size % 2);
    offset = payloadStart + padded;
  }

  if (!foundFmt || dataStart < 0 || dataSize <= 0) {
    throw new Error("WAV file missing valid fmt or data chunk");
  }
  if (channels <= 0 || sampleRate <= 0 || bitsPerSample <= 0) {
    throw new Error("WAV file has invalid channel/sampleRate/bitsPerSample metadata");
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameStride = bytesPerSample * channels;
  const frameCount = Math.floor(dataSize / frameStride);
  const samples = new Float32Array(frameCount);

  for (let f = 0; f < frameCount; f += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) {
      const pos = dataStart + f * frameStride + c * bytesPerSample;
      let val = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        val = buf.readFloatLE(pos);
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        val = buf.readInt16LE(pos) / 32768;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        const b0 = buf[pos];
        const b1 = buf[pos + 1];
        const b2 = buf[pos + 2];
        let v = b0 | (b1 << 8) | (b2 << 16);
        if (v & 0x800000) v |= 0xff000000;
        val = v / 8388608;
      } else if (audioFormat === 1 && bitsPerSample === 32) {
        val = buf.readInt32LE(pos) / 2147483648;
      } else if (audioFormat === 1 && bitsPerSample === 8) {
        val = (buf[pos] - 128) / 128;
      } else {
        throw new Error(
          `Unsupported WAV encoding (format=${audioFormat}, bits=${bitsPerSample})`,
        );
      }
      sum += val;
    }
    samples[f] = Math.max(-1, Math.min(1, sum / channels));
  }

  return { samples, sampleRate };
}

/**
 * Computes normalized peak waveform buckets in `[0, 1]` from mono PCM samples.
 */
export function computeWaveformPeaksFromPcm(
  samples: Float32Array,
  bucketCount = 64,
): number[] {
  const count = Math.max(8, Math.min(256, Math.round(bucketCount)));
  if (!samples.length) {
    return new Array(count).fill(0);
  }
  const raw = new Float32Array(count);
  const step = samples.length / count;
  let maxPeak = 0;

  for (let b = 0; b < count; b += 1) {
    const start = Math.floor(b * step);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((b + 1) * step)));
    const stride = Math.max(1, Math.floor((end - start) / 512));
    let peak = 0;
    for (let i = start; i < end; i += stride) {
      const amp = Math.abs(samples[i]);
      if (amp > peak) peak = amp;
    }
    raw[b] = peak;
    if (peak > maxPeak) maxPeak = peak;
  }

  const norm = maxPeak > 1e-4 ? 1 / maxPeak : 1;
  const peaks: number[] = new Array(count);
  for (let b = 0; b < count; b += 1) {
    peaks[b] = Math.round(Math.min(1, raw[b] * norm) * 1000) / 1000;
  }
  return peaks;
}

/**
 * Pure-Node WAV waveform peak extractor capped at `64 MiB` so large WAV tracks
 * render crisp timeline waveforms immediately without browser full-file decoding.
 */
export async function extractWavWaveformPeaks(
  filePath: string,
  bucketCount = 64,
): Promise<number[] | undefined> {
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile() || fileStat.size < 44 || fileStat.size > MAX_WAV_WAVEFORM_BYTES) {
      return undefined;
    }
    const buf = await readFile(filePath);
    if (!isWavBuffer(buf)) return undefined;
    const decoded = decodeWavPcmToMonoFloat32(buf);
    return computeWaveformPeaksFromPcm(decoded.samples, bucketCount);
  } catch {
    return undefined;
  }
}

function isWavBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WAVE"
  );
}

function convertFileToTempWav(
  inputPath: string,
  outWavPath: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      [
        "-y",
        "-i",
        inputPath,
        "-vn",
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        outWavPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `ffmpeg failed to decode audio (exit ${code}): ${stderr.trim().slice(-240)}`,
          ),
        );
        return;
      }
      resolve();
    });
  });
}

/**
 * Pure-Node WAV silence detector with optional `ffmpeg` fallback for MP4/MOV/MP3/M4A.
 */
export async function detectSilencesInWavFile(
  filePath: string,
  opts?: SilenceDetectionOptions & { ffmpegAvailable?: boolean },
): Promise<SilenceRange[]> {
  const resolved = path.resolve(filePath);
  const raw = await readFile(resolved);

  if (isWavBuffer(raw)) {
    const { samples, sampleRate } = decodeWavPcmToMonoFloat32(raw);
    return detectSilencesFromPcm(samples, sampleRate, opts);
  }

  if (!opts?.ffmpegAvailable) {
    throw new Error(
      "Server-side silence detection supports PCM/Float32 WAV files directly without ffmpeg. For MP4/MOV/MP3 files, use the Video Studio UI 'Remove Dead Air' tool (which decodes audio in-browser with zero ffmpeg) or provide a WAV file.",
    );
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "agy-silence-"));
  try {
    const wavPath = path.join(tmpDir, "audio.wav");
    await convertFileToTempWav(resolved, wavPath);
    const wavBuf = await readFile(wavPath);
    const { samples, sampleRate } = decodeWavPcmToMonoFloat32(wavBuf);
    return detectSilencesFromPcm(samples, sampleRate, opts);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
