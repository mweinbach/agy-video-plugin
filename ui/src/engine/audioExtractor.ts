import type { SilenceRange } from "../../../shared/types.js";

/**
 * Cross-platform (macOS + Windows) zero-ffmpeg browser audio extraction & analysis:
 * - decodes any browser-playable video/audio asset, slices an optional range,
 *   resamples to 16 kHz mono via OfflineAudioContext, and encodes a standard
 *   16-bit PCM RIFF/WAVE Blob suitable for Whisper / Core AI / WinML / OS Speech.
 * - provides pure-PCM silence detection (dBFS RMS) and spectral/energy-flux beat
 *   onset detection for automatic dead-air jump cuts and beat markers.
 */

const MAX_AUDIO_EXTRACT_BYTES = 256 * 1024 * 1024;
const TARGET_SAMPLE_RATE = 16000;

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i) & 0xff);
  }
}

/**
 * Encodes a mono floating-point PCM sample buffer into a valid 44-byte header
 * RIFF/WAVE 16-bit signed little-endian PCM Blob (`audio/wav`).
 */
export function encodeWav16kMono(
  samples: Float32Array,
  sampleRate = TARGET_SAMPLE_RATE,
): Blob {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const dataByteLength = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, "WAVE");

  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true); // ByteRate
  view.setUint16(32, numChannels * bytesPerSample, true); // BlockAlign
  view.setUint16(34, bitsPerSample, true);

  writeAscii(view, 36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 =
      clamped < 0
        ? Math.round(clamped * 0x8000)
        : Math.round(clamped * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

async function decodeMediaAudio(arrayBuffer: ArrayBuffer): Promise<AudioBuffer | null> {
  // Prefer OfflineAudioContext so decoding never consumes one of Chromium's
  // limited hardware AudioContext instances.
  if (typeof OfflineAudioContext !== "undefined") {
    try {
      const decodeCtx = new OfflineAudioContext(1, 1, TARGET_SAMPLE_RATE);
      return await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
    } catch {
      // Fall through to AudioContext fallback below.
    }
  }

  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext
      : undefined;
  if (!AudioCtx) return null;

  const ctx = new AudioCtx();
  try {
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } catch {
    return null;
  } finally {
    await ctx.close().catch(() => {});
  }
}

export interface AudioExtractRange {
  startSec?: number;
  durationSec?: number;
}

/**
 * Fetches `url`, decodes its audio stream, slices an optional time range,
 * resamples to 16,000 Hz mono via `OfflineAudioContext`, and returns a PCM WAV
 * `Blob` (or `null` if the media has no decodable audio track).
 */
export async function extractAudioWav16k(
  url: string,
  range?: AudioExtractRange,
  signal?: AbortSignal,
): Promise<Blob | null> {
  if (!url || typeof OfflineAudioContext === "undefined") {
    return null;
  }

  let response: Response;
  try {
    response = await fetch(url, { mode: "cors", signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    return null;
  }

  if (!response.ok) return null;

  const lenHeader = response.headers.get("content-length");
  if (lenHeader && Number(lenHeader) > MAX_AUDIO_EXTRACT_BYTES) {
    return null;
  }

  const rawBuffer = await response.arrayBuffer();
  if (signal?.aborted) {
    throw new DOMException("Audio extraction cancelled", "AbortError");
  }
  if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_AUDIO_EXTRACT_BYTES) {
    return null;
  }

  const decoded = await decodeMediaAudio(rawBuffer);
  if (signal?.aborted) {
    throw new DOMException("Audio extraction cancelled", "AbortError");
  }
  if (!decoded || decoded.duration <= 0.01 || decoded.length === 0) {
    return null;
  }

  const startSec = Math.max(0, Math.min(decoded.duration, range?.startSec ?? 0));
  const maxAvailable = Math.max(0, decoded.duration - startSec);
  const durationSec =
    range?.durationSec !== undefined && Number.isFinite(range.durationSec)
      ? Math.max(0, Math.min(maxAvailable, range.durationSec))
      : maxAvailable;

  if (durationSec <= 0.01) {
    return null;
  }

  const targetSamples = Math.max(1, Math.ceil(durationSec * TARGET_SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, targetSamples, TARGET_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0, startSec, durationSec);

  const rendered = await offline.startRendering();
  if (signal?.aborted) {
    throw new DOMException("Audio extraction cancelled", "AbortError");
  }

  const monoSamples = rendered.getChannelData(0);
  return encodeWav16kMono(monoSamples, TARGET_SAMPLE_RATE);
}

function roundSec(v: number): number {
  return Math.round(Math.max(0, v) * 1000) / 1000;
}

function mixAudioBufferToMono(buffer: AudioBuffer): Float32Array {
  if (buffer.numberOfChannels <= 1) {
    return buffer.getChannelData(0);
  }
  const len = buffer.length;
  const mono = new Float32Array(len);
  const scale = 1 / buffer.numberOfChannels;
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    const chData = buffer.getChannelData(ch);
    for (let i = 0; i < len; i += 1) {
      mono[i] += chData[i] * scale;
    }
  }
  return mono;
}

export interface DetectSilencesOptions {
  /** RMS threshold in dBFS below which audio is considered silent (default -34 dB). */
  thresholdDb?: number;
  /** Minimum contiguous silent duration in seconds to report (default 0.45s). */
  minSilenceSec?: number;
  /** Analysis window duration in milliseconds (default 20ms). */
  windowMs?: number;
  signal?: AbortSignal;
}

/**
 * Pure PCM sliding-RMS silence detector operating on mono float samples in [-1, 1].
 */
export function detectSilencesFromPcm(
  samples: Float32Array,
  sampleRate: number,
  opts?: Omit<DetectSilencesOptions, "signal">,
): SilenceRange[] {
  if (!samples || samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return [];
  }

  const thresholdDb = Number.isFinite(opts?.thresholdDb)
    ? (opts?.thresholdDb as number)
    : -34;
  const minSilenceSec = Math.max(0.05, opts?.minSilenceSec ?? 0.45);
  const windowMs = Math.max(5, Math.min(200, opts?.windowMs ?? 20));
  const winSamples = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const totalSec = samples.length / sampleRate;

  const silences: SilenceRange[] = [];
  let inSilence = false;
  let silenceStartSec = 0;
  let dbSum = 0;
  let dbCount = 0;

  for (let offset = 0; offset < samples.length; offset += winSamples) {
    const end = Math.min(samples.length, offset + winSamples);
    let sumSq = 0;
    for (let i = offset; i < end; i += 1) {
      const s = samples[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - offset));
    const db = rms > 1e-7 ? 20 * Math.log10(rms) : -120;
    const winStartSec = offset / sampleRate;

    if (db < thresholdDb) {
      if (!inSilence) {
        inSilence = true;
        silenceStartSec = winStartSec;
        dbSum = db;
        dbCount = 1;
      } else {
        dbSum += db;
        dbCount += 1;
      }
    } else if (inSilence) {
      const silenceEndSec = winStartSec;
      const dur = silenceEndSec - silenceStartSec;
      if (dur >= minSilenceSec) {
        silences.push({
          startSec: roundSec(silenceStartSec),
          endSec: roundSec(silenceEndSec),
          durationSec: roundSec(dur),
          avgDb: Math.round((dbSum / Math.max(1, dbCount)) * 10) / 10,
        });
      }
      inSilence = false;
      dbSum = 0;
      dbCount = 0;
    }
  }

  if (inSilence) {
    const dur = totalSec - silenceStartSec;
    if (dur >= minSilenceSec) {
      silences.push({
        startSec: roundSec(silenceStartSec),
        endSec: roundSec(totalSec),
        durationSec: roundSec(dur),
        avgDb: Math.round((dbSum / Math.max(1, dbCount)) * 10) / 10,
      });
    }
  }

  return silences;
}

/**
 * Decodes `url` in the browser (zero ffmpeg) and returns contiguous dead-air
 * silence ranges below `thresholdDb` lasting at least `minSilenceSec`.
 */
export async function detectAudioSilences(
  url: string,
  opts?: DetectSilencesOptions,
): Promise<SilenceRange[]> {
  if (!url) return [];

  let response: Response;
  try {
    response = await fetch(url, { mode: "cors", signal: opts?.signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    return [];
  }
  if (!response.ok) return [];

  const lenHeader = response.headers.get("content-length");
  if (lenHeader && Number(lenHeader) > MAX_AUDIO_EXTRACT_BYTES) {
    return [];
  }

  const rawBuffer = await response.arrayBuffer();
  if (opts?.signal?.aborted) {
    throw new DOMException("Silence detection cancelled", "AbortError");
  }
  if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_AUDIO_EXTRACT_BYTES) {
    return [];
  }

  const decoded = await decodeMediaAudio(rawBuffer);
  if (opts?.signal?.aborted) {
    throw new DOMException("Silence detection cancelled", "AbortError");
  }
  if (!decoded || decoded.length === 0) return [];

  const mono = mixAudioBufferToMono(decoded);
  return detectSilencesFromPcm(mono, decoded.sampleRate, opts);
}

export interface DetectBeatsOptions {
  /** Maximum number of beat onset timestamps to return (default 120). */
  maxBeats?: number;
  /** Minimum spacing in seconds between consecutive detected beats (default 0.26s). */
  minIntervalSec?: number;
  signal?: AbortSignal;
}

/**
 * Lightweight positive energy-flux onset detector on mono PCM audio returning
 * beat timestamps in seconds suitable for timeline beat markers & snap cuts.
 */
export function detectBeatsFromPcm(
  samples: Float32Array,
  sampleRate: number,
  opts?: Omit<DetectBeatsOptions, "signal">,
): number[] {
  if (!samples || samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return [];
  }

  const maxBeats = Math.max(1, Math.min(500, Math.round(opts?.maxBeats ?? 120)));
  const minIntervalSec = Math.max(0.12, opts?.minIntervalSec ?? 0.26);

  // 10ms hop, 25ms energy frame.
  const hopSamples = Math.max(1, Math.round(sampleRate * 0.01));
  const winSamples = Math.max(hopSamples, Math.round(sampleRate * 0.025));
  const frameCount = Math.floor((samples.length - winSamples) / hopSamples);
  if (frameCount < 4) return [];

  // Mild bass-emphasis 1-pole low-pass + full-band energy blend highlights kicks & snares cleanly.
  const energies = new Float32Array(frameCount);
  const lpAlpha = 0.12;
  let lpState = 0;

  for (let f = 0; f < frameCount; f += 1) {
    const start = f * hopSamples;
    let sumSq = 0;
    let lowSq = 0;
    for (let i = 0; i < winSamples; i += 1) {
      const s = samples[start + i];
      lpState += lpAlpha * (s - lpState);
      sumSq += s * s;
      lowSq += lpState * lpState;
    }
    const rms = Math.sqrt(sumSq / winSamples);
    const lowRms = Math.sqrt(lowSq / winSamples);
    energies[f] = rms * 0.45 + lowRms * 0.55;
  }

  // Positive onset flux (half-wave rectified first difference).
  const flux = new Float32Array(frameCount);
  let maxFlux = 0;
  for (let f = 1; f < frameCount; f += 1) {
    const diff = energies[f] - energies[f - 1];
    if (diff > 0) {
      flux[f] = diff;
      if (diff > maxFlux) maxFlux = diff;
    }
  }
  if (maxFlux < 1e-4) return [];

  // Adaptive local threshold over +/- 40 frames (~0.4s window).
  const halfLocal = 40;
  const minFrameGap = Math.max(1, Math.round((minIntervalSec * sampleRate) / hopSamples));
  const noiseFloor = maxFlux * 0.08;
  const candidates: Array<{ timeSec: number; strength: number }> = [];
  let lastPeakFrame = -minFrameGap;

  for (let f = 2; f < frameCount - 2; f += 1) {
    const val = flux[f];
    if (val < noiseFloor) continue;
    // Strict local peak over 5-frame neighborhood.
    if (
      val < flux[f - 1] ||
      val < flux[f + 1] ||
      val < flux[f - 2] ||
      val < flux[f + 2]
    ) {
      continue;
    }

    const lo = Math.max(0, f - halfLocal);
    const hi = Math.min(frameCount - 1, f + halfLocal);
    let localSum = 0;
    for (let k = lo; k <= hi; k += 1) {
      localSum += flux[k];
    }
    const localMean = localSum / Math.max(1, hi - lo + 1);
    const threshold = Math.max(noiseFloor, localMean * 1.6);

    if (val >= threshold && f - lastPeakFrame >= minFrameGap) {
      lastPeakFrame = f;
      candidates.push({
        timeSec: roundSec((f * hopSamples) / sampleRate),
        strength: val,
      });
    }
  }

  if (candidates.length <= maxBeats) {
    return candidates.map((c) => c.timeSec);
  }

  // Keep the strongest `maxBeats` peaks in chronological order.
  return candidates
    .sort((a, b) => b.strength - a.strength)
    .slice(0, maxBeats)
    .sort((a, b) => a.timeSec - b.timeSec)
    .map((c) => c.timeSec);
}

/**
 * Decodes `url` to 16 kHz mono in the browser and returns detected rhythmic beat
 * onset timestamps in seconds for snapping edits and timeline beat markers.
 */
export async function detectAudioBeats(
  url: string,
  opts?: DetectBeatsOptions,
): Promise<number[]> {
  if (!url || typeof OfflineAudioContext === "undefined") return [];

  let response: Response;
  try {
    response = await fetch(url, { mode: "cors", signal: opts?.signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    return [];
  }
  if (!response.ok) return [];

  const lenHeader = response.headers.get("content-length");
  if (lenHeader && Number(lenHeader) > MAX_AUDIO_EXTRACT_BYTES) {
    return [];
  }

  const rawBuffer = await response.arrayBuffer();
  if (opts?.signal?.aborted) {
    throw new DOMException("Beat detection cancelled", "AbortError");
  }
  if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_AUDIO_EXTRACT_BYTES) {
    return [];
  }

  const decoded = await decodeMediaAudio(rawBuffer);
  if (opts?.signal?.aborted) {
    throw new DOMException("Beat detection cancelled", "AbortError");
  }
  if (!decoded || decoded.duration <= 0.1 || decoded.length === 0) return [];

  // Resample to 16 kHz mono for consistent, fast onset detection.
  const targetSamples = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, targetSamples, TARGET_SAMPLE_RATE);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);

  const rendered = await offline.startRendering();
  if (opts?.signal?.aborted) {
    throw new DOMException("Beat detection cancelled", "AbortError");
  }

  return detectBeatsFromPcm(rendered.getChannelData(0), TARGET_SAMPLE_RATE, opts);
}
