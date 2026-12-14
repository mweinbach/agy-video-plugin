import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createId, roundSec } from "../../shared/timeline.js";
import type {
  TranscriptionBackend,
  TranscriptRecord,
  TranscriptSegment,
  TranscriptWord,
  WhisperModelId,
} from "../../shared/types.js";
import type { ModelManager } from "./modelManager.js";

export interface TranscriptMetaContext {
  projectId: string;
  assetId?: string;
  clipId?: string;
  sourceName: string;
  language?: string;
  backend: TranscriptionBackend;
  modelId?: WhisperModelId;
}

export interface TranscribeAudioOptions {
  projectId: string;
  audioPath: string;
  sourceName: string;
  assetId?: string;
  clipId?: string;
  backend?: TranscriptionBackend;
  modelId?: WhisperModelId;
  language?: string;
  ffmpegAvailable?: boolean;
}

function normalizeLanguageCode(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "auto") return undefined;
  // Normalize BCP-47 like "en-us" -> "en" for Cohere/Whisper CLI flags.
  return trimmed.split(/[-_]/)[0];
}

function extractLastJsonObject(output: string): unknown {
  const trimmed = output.trim();
  if (!trimmed) {
    throw new Error("Transcription engine returned empty output");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLIs print banner/progress lines before the final JSON payload.
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error(
      `Failed to parse JSON from transcription output: ${trimmed.slice(0, 240)}`,
    );
  }
}

export function groupWordsIntoSegments(
  words: TranscriptWord[],
  opts?: { maxPauseSec?: number; maxWordsPerSegment?: number },
): TranscriptSegment[] {
  const maxPauseSec = opts?.maxPauseSec ?? 0.75;
  const maxWords = opts?.maxWordsPerSegment ?? 14;
  const segments: TranscriptSegment[] = [];
  let bucket: TranscriptWord[] = [];

  const flush = () => {
    if (bucket.length === 0) return;
    const startSec = roundSec(bucket[0].startSec);
    const endSec = roundSec(
      Math.max(startSec + 0.05, bucket[bucket.length - 1].endSec),
    );
    segments.push({
      id: createId("seg"),
      startSec,
      endSec,
      text: bucket.map((w) => w.word).join(" ").trim(),
      words: bucket,
    });
    bucket = [];
  };

  for (const w of words) {
    const cleanWord = w.word.trim();
    if (!cleanWord) continue;
    const normalized: TranscriptWord = {
      word: cleanWord,
      startSec: roundSec(Math.max(0, w.startSec)),
      endSec: roundSec(Math.max(w.startSec, w.endSec)),
      ...(w.confidence !== undefined && Number.isFinite(w.confidence)
        ? { confidence: Math.max(0, Math.min(1, w.confidence)) }
        : {}),
    };

    const prev = bucket[bucket.length - 1];
    if (
      prev &&
      (normalized.startSec - prev.endSec > maxPauseSec ||
        bucket.length >= maxWords)
    ) {
      flush();
    }

    bucket.push(normalized);

    if (/[.!?]$/.test(cleanWord) && bucket.length >= 3) {
      flush();
    }
  }
  flush();
  return segments;
}

function finalizeRecord(
  meta: TranscriptMetaContext,
  segments: TranscriptSegment[],
  fallbackText: string,
  explicitDurationSec?: number,
  detectedLanguage?: string,
): TranscriptRecord {
  const text =
    fallbackText.trim() ||
    segments
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join(" ")
      .trim();

  let durationSec =
    explicitDurationSec !== undefined &&
    Number.isFinite(explicitDurationSec) &&
    explicitDurationSec > 0
      ? roundSec(explicitDurationSec)
      : 0;

  for (const seg of segments) {
    if (seg.endSec > durationSec) durationSec = roundSec(seg.endSec);
  }

  return {
    id: createId("tr"),
    projectId: meta.projectId,
    ...(meta.assetId ? { assetId: meta.assetId } : {}),
    ...(meta.clipId ? { clipId: meta.clipId } : {}),
    sourceName: meta.sourceName,
    language: detectedLanguage || meta.language || "en",
    backend: meta.backend,
    ...(meta.modelId ? { modelId: meta.modelId } : {}),
    durationSec,
    text,
    segments,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Parses JSON output from `cohere-transcribe --timestamps --json`
 * (`mweinbach/cohere-whisper-coreai`):
 * `{ bundle, text, words: [{ text, start, end }], metrics }`.
 */
export function parseCohereCoreAiJson(
  raw: unknown,
  meta: TranscriptMetaContext,
): TranscriptRecord {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid Cohere Core AI JSON payload");
  }
  const obj = raw as {
    text?: unknown;
    language?: unknown;
    words?: Array<{
      text?: unknown;
      word?: unknown;
      start?: unknown;
      end?: unknown;
      confidence?: unknown;
    }>;
    metrics?: { audioDurationSec?: unknown; audio_duration_sec?: unknown };
  };

  const words: TranscriptWord[] = [];
  if (Array.isArray(obj.words)) {
    for (const item of obj.words) {
      const label =
        typeof item.text === "string"
          ? item.text.trim()
          : typeof item.word === "string"
            ? item.word.trim()
            : "";
      const start = Number(item.start);
      const end = Number(item.end);
      if (!label || !Number.isFinite(start)) continue;
      const safeEnd =
        Number.isFinite(end) && end >= start ? end : start + 0.05;
      const conf =
        typeof item.confidence === "number" && Number.isFinite(item.confidence)
          ? item.confidence
          : undefined;
      words.push({
        word: label,
        startSec: roundSec(Math.max(0, start)),
        endSec: roundSec(Math.max(0, safeEnd)),
        ...(conf !== undefined ? { confidence: conf } : {}),
      });
    }
  }

  const rawText = typeof obj.text === "string" ? obj.text.trim() : "";
  const durationHint = Number(
    obj.metrics?.audioDurationSec ?? obj.metrics?.audio_duration_sec,
  );
  let segments = groupWordsIntoSegments(words);

  if (segments.length === 0 && rawText) {
    const dur =
      Number.isFinite(durationHint) && durationHint > 0 ? durationHint : 5;
    segments = [
      {
        id: createId("seg"),
        startSec: 0,
        endSec: roundSec(dur),
        text: rawText,
        words: [],
      },
    ];
  }

  const detectedLang =
    typeof obj.language === "string" && obj.language.trim()
      ? obj.language.trim()
      : undefined;

  return finalizeRecord(
    meta,
    segments,
    rawText,
    Number.isFinite(durationHint) ? durationHint : undefined,
    detectedLang,
  );
}

/**
 * Parses JSON output from the Windows ML (`winml-onnx`) runner
 * (`@huggingface/transformers` + `onnxruntime-node` DirectML / CPU):
 * supports `{ text, words: [{ text, start, end }], chunks: [{ text, timestamp: [start, end] }] }`.
 */
export function parseWinMlOnnxJson(
  raw: unknown,
  meta: TranscriptMetaContext,
): TranscriptRecord {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid Windows ML ONNX JSON payload");
  }
  const obj = raw as {
    text?: unknown;
    language?: unknown;
    words?: Array<{
      text?: unknown;
      word?: unknown;
      start?: unknown;
      end?: unknown;
      confidence?: unknown;
    }>;
    chunks?: Array<{
      text?: unknown;
      timestamp?: [unknown, unknown];
      start?: unknown;
      end?: unknown;
    }>;
  };

  const words: TranscriptWord[] = [];
  if (Array.isArray(obj.words) && obj.words.length > 0) {
    for (const item of obj.words) {
      const label =
        typeof item.text === "string"
          ? item.text.trim()
          : typeof item.word === "string"
            ? item.word.trim()
            : "";
      const start = Number(item.start);
      const end = Number(item.end);
      if (!label || !Number.isFinite(start)) continue;
      const safeEnd =
        Number.isFinite(end) && end >= start ? end : start + 0.1;
      const conf =
        typeof item.confidence === "number" && Number.isFinite(item.confidence)
          ? item.confidence
          : undefined;
      words.push({
        word: label,
        startSec: roundSec(Math.max(0, start)),
        endSec: roundSec(Math.max(0, safeEnd)),
        ...(conf !== undefined ? { confidence: conf } : {}),
      });
    }
  } else if (Array.isArray(obj.chunks) && obj.chunks.length > 0) {
    for (let i = 0; i < obj.chunks.length; i += 1) {
      const ch = obj.chunks[i];
      const label = typeof ch.text === "string" ? ch.text.trim() : "";
      if (!label) continue;
      const rawStart = Array.isArray(ch.timestamp)
        ? ch.timestamp[0]
        : ch.start;
      const rawEnd = Array.isArray(ch.timestamp) ? ch.timestamp[1] : ch.end;
      const start = Number(rawStart);
      if (!Number.isFinite(start)) continue;

      let end = Number(rawEnd);
      if (!Number.isFinite(end) || end < start) {
        const next = obj.chunks[i + 1];
        const nextStart = Array.isArray(next?.timestamp)
          ? Number(next.timestamp[0])
          : Number(next?.start);
        end =
          Number.isFinite(nextStart) && nextStart > start
            ? nextStart
            : start + 0.35;
      }

      // If a chunk contains multiple words, distribute timing across tokens cleanly.
      const subTokens = label.split(/\s+/).filter(Boolean);
      if (subTokens.length <= 1) {
        words.push({
          word: label,
          startSec: roundSec(Math.max(0, start)),
          endSec: roundSec(Math.max(start, end)),
        });
      } else {
        const span = Math.max(0.05, end - start);
        const step = span / subTokens.length;
        for (let t = 0; t < subTokens.length; t += 1) {
          const ws = start + t * step;
          const we = start + (t + 1) * step;
          words.push({
            word: subTokens[t],
            startSec: roundSec(Math.max(0, ws)),
            endSec: roundSec(Math.max(ws, we)),
          });
        }
      }
    }
  }

  const rawText = typeof obj.text === "string" ? obj.text.trim() : "";
  let segments = groupWordsIntoSegments(words);
  if (segments.length === 0 && rawText) {
    segments = [
      {
        id: createId("seg"),
        startSec: 0,
        endSec: 5,
        text: rawText,
        words: [],
      },
    ];
  }

  const detectedLang =
    typeof obj.language === "string" && obj.language.trim()
      ? obj.language.trim()
      : undefined;

  return finalizeRecord(meta, segments, rawText, undefined, detectedLang);
}

/**
 * Parses `whisper-cli -ojf` JSON output (merging BPE subword tokens into
 * clean whole words with millisecond-accurate timestamps).
 */
export function parseWhisperCliJson(
  raw: unknown,
  meta: TranscriptMetaContext,
): TranscriptRecord {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid whisper-cli JSON payload");
  }
  const obj = raw as {
    result?: { language?: string };
    transcription?: Array<{
      text?: string;
      offsets?: { from?: number; to?: number };
      tokens?: Array<{
        text?: string;
        offsets?: { from?: number; to?: number };
        p?: number;
      }>;
    }>;
  };

  const segments: TranscriptSegment[] = [];
  const entries = Array.isArray(obj.transcription) ? obj.transcription : [];

  for (const seg of entries) {
    const segText = (seg.text ?? "").trim();
    if (!segText || segText === "[BLANK_AUDIO]") continue;

    const segStart = roundSec(Math.max(0, Number(seg.offsets?.from ?? 0) / 1000));
    const segEnd = roundSec(
      Math.max(segStart + 0.05, Number(seg.offsets?.to ?? 0) / 1000),
    );

    const words: TranscriptWord[] = [];
    if (Array.isArray(seg.tokens) && seg.tokens.length > 0) {
      let currentWord: {
        word: string;
        startSec: number;
        endSec: number;
        probs: number[];
      } | null = null;

      const pushCurrent = () => {
        if (!currentWord) return;
        const cleaned = currentWord.word.trim();
        if (cleaned) {
          const avgConf =
            currentWord.probs.length > 0
              ? currentWord.probs.reduce((a, b) => a + b, 0) /
                currentWord.probs.length
              : undefined;
          words.push({
            word: cleaned,
            startSec: roundSec(currentWord.startSec),
            endSec: roundSec(
              Math.max(currentWord.startSec + 0.02, currentWord.endSec),
            ),
            ...(avgConf !== undefined
              ? { confidence: Math.round(avgConf * 1000) / 1000 }
              : {}),
          });
        }
        currentWord = null;
      };

      for (const tok of seg.tokens) {
        const rawTok = typeof tok.text === "string" ? tok.text : "";
        if (!rawTok) continue;
        // Skip whisper.cpp special control tokens like [_BEG_], [_TT_123], [_EOT_].
        if (/^\[_[^\]]+\]$/.test(rawTok.trim()) || rawTok.trim() === "[BLANK_AUDIO]") {
          continue;
        }
        const tStart = Number.isFinite(tok.offsets?.from)
          ? Math.max(0, Number(tok.offsets!.from) / 1000)
          : segStart;
        const tEnd = Number.isFinite(tok.offsets?.to)
          ? Math.max(tStart, Number(tok.offsets!.to) / 1000)
          : segEnd;
        const prob =
          typeof tok.p === "number" && Number.isFinite(tok.p) ? tok.p : undefined;

        const startsNewWord = /^\s/.test(rawTok);
        const trimmedTok = rawTok.trim();
        if (!trimmedTok) continue;

        if (!currentWord || startsNewWord) {
          pushCurrent();
          currentWord = {
            word: trimmedTok,
            startSec: tStart,
            endSec: tEnd,
            probs: prob !== undefined ? [prob] : [],
          };
        } else {
          currentWord.word += trimmedTok;
          currentWord.endSec = Math.max(currentWord.endSec, tEnd);
          if (prob !== undefined) currentWord.probs.push(prob);
        }
      }
      pushCurrent();
    }

    segments.push({
      id: createId("seg"),
      startSec: segStart,
      endSec: segEnd,
      text: segText,
      words,
    });
  }

  const detectedLang =
    typeof obj.result?.language === "string" && obj.result.language.trim()
      ? obj.result.language.trim()
      : undefined;

  return finalizeRecord(meta, segments, "", undefined, detectedLang);
}

/**
 * Parses OpenAI Whisper API (`whisper-1`, `response_format: "verbose_json"`)
 * with word and segment timestamp granularities.
 */
export function parseOpenAiVerboseJson(
  raw: unknown,
  meta: TranscriptMetaContext,
): TranscriptRecord {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid OpenAI Whisper JSON payload");
  }
  const obj = raw as {
    text?: string;
    language?: string;
    duration?: number;
    words?: Array<{ word?: string; start?: number; end?: number }>;
    segments?: Array<{ start?: number; end?: number; text?: string }>;
  };

  const allWords: TranscriptWord[] = [];
  if (Array.isArray(obj.words)) {
    for (const w of obj.words) {
      const label = typeof w.word === "string" ? w.word.trim() : "";
      const start = Number(w.start);
      const end = Number(w.end);
      if (!label || !Number.isFinite(start)) continue;
      allWords.push({
        word: label,
        startSec: roundSec(Math.max(0, start)),
        endSec: roundSec(
          Math.max(start, Number.isFinite(end) ? end : start + 0.05),
        ),
      });
    }
  }

  let segments: TranscriptSegment[] = [];
  if (Array.isArray(obj.segments) && obj.segments.length > 0) {
    let wordCursor = 0;
    for (const seg of obj.segments) {
      const segText = (seg.text ?? "").trim();
      const startSec = roundSec(Math.max(0, Number(seg.start ?? 0)));
      const endSec = roundSec(
        Math.max(startSec + 0.05, Number(seg.end ?? startSec + 0.5)),
      );
      const segWords: TranscriptWord[] = [];
      while (wordCursor < allWords.length) {
        const w = allWords[wordCursor];
        const mid = (w.startSec + w.endSec) / 2;
        if (mid > endSec + 0.08) break;
        if (mid >= startSec - 0.15) {
          segWords.push(w);
        }
        wordCursor += 1;
      }
      if (segText || segWords.length > 0) {
        segments.push({
          id: createId("seg"),
          startSec,
          endSec,
          text: segText || segWords.map((w) => w.word).join(" "),
          words: segWords,
        });
      }
    }
  } else if (allWords.length > 0) {
    segments = groupWordsIntoSegments(allWords);
  }

  return finalizeRecord(
    meta,
    segments,
    typeof obj.text === "string" ? obj.text : "",
    typeof obj.duration === "number" ? obj.duration : undefined,
    typeof obj.language === "string" ? obj.language : undefined,
  );
}

/**
 * Parses normalized JSON produced by our macOS Swift `SFSpeechRecognizer` or
 * Windows PowerShell `System.Speech` helpers.
 */
export function parseNativeSpeechJson(
  raw: unknown,
  meta: TranscriptMetaContext,
): TranscriptRecord {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid native OS speech JSON payload");
  }
  const obj = raw as {
    text?: string;
    language?: string;
    durationSec?: number;
    words?: Array<{
      word?: string;
      startSec?: number;
      endSec?: number;
      confidence?: number;
    }>;
    segments?: Array<{
      text?: string;
      startSec?: number;
      endSec?: number;
      words?: Array<{
        word?: string;
        startSec?: number;
        endSec?: number;
        confidence?: number;
      }>;
    }>;
  };

  let segments: TranscriptSegment[] = [];
  if (Array.isArray(obj.segments) && obj.segments.length > 0) {
    for (const seg of obj.segments) {
      const text = (seg.text ?? "").trim();
      const startSec = roundSec(Math.max(0, Number(seg.startSec ?? 0)));
      const endSec = roundSec(
        Math.max(startSec + 0.05, Number(seg.endSec ?? startSec + 0.5)),
      );
      const words: TranscriptWord[] = Array.isArray(seg.words)
        ? seg.words
            .filter((w) => typeof w.word === "string" && w.word.trim())
            .map((w) => ({
              word: w.word!.trim(),
              startSec: roundSec(Math.max(0, Number(w.startSec ?? startSec))),
              endSec: roundSec(
                Math.max(
                  Number(w.startSec ?? startSec),
                  Number(w.endSec ?? endSec),
                ),
              ),
              ...(typeof w.confidence === "number" &&
              Number.isFinite(w.confidence)
                ? { confidence: Math.max(0, Math.min(1, w.confidence)) }
                : {}),
            }))
        : [];
      if (text || words.length > 0) {
        segments.push({
          id: createId("seg"),
          startSec,
          endSec,
          text: text || words.map((w) => w.word).join(" "),
          words,
        });
      }
    }
  } else if (Array.isArray(obj.words) && obj.words.length > 0) {
    const words: TranscriptWord[] = obj.words
      .filter((w) => typeof w.word === "string" && w.word.trim())
      .map((w) => ({
        word: w.word!.trim(),
        startSec: roundSec(Math.max(0, Number(w.startSec ?? 0))),
        endSec: roundSec(
          Math.max(Number(w.startSec ?? 0), Number(w.endSec ?? 0)),
        ),
        ...(typeof w.confidence === "number" && Number.isFinite(w.confidence)
          ? { confidence: Math.max(0, Math.min(1, w.confidence)) }
          : {}),
      }));
    segments = groupWordsIntoSegments(words);
  }

  return finalizeRecord(
    meta,
    segments,
    typeof obj.text === "string" ? obj.text : "",
    typeof obj.durationSec === "number" ? obj.durationSec : undefined,
    typeof obj.language === "string" ? obj.language : undefined,
  );
}

/**
 * Pure-Node RIFF/WAVE header check for 16 kHz mono 16-bit PCM WAV.
 */
async function inspectWavPcm(filePath: string): Promise<{
  isWav: boolean;
  is16kMonoPcm: boolean;
}> {
  let fh;
  try {
    fh = await open(filePath, "r");
    const buf = Buffer.alloc(64);
    const { bytesRead } = await fh.read(buf, 0, 64, 0);
    if (bytesRead < 36) return { isWav: false, is16kMonoPcm: false };
    if (
      buf.toString("ascii", 0, 4) !== "RIFF" ||
      buf.toString("ascii", 8, 12) !== "WAVE"
    ) {
      return { isWav: false, is16kMonoPcm: false };
    }
    // Locate `fmt ` chunk within header bytes.
    let offset = 12;
    while (offset + 8 <= bytesRead) {
      const id = buf.toString("ascii", offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      if (id === "fmt " && offset + 24 <= bytesRead) {
        const audioFormat = buf.readUInt16LE(offset + 8);
        const channels = buf.readUInt16LE(offset + 10);
        const sampleRate = buf.readUInt32LE(offset + 12);
        const bitsPerSample = buf.readUInt16LE(offset + 22);
        return {
          isWav: true,
          is16kMonoPcm:
            audioFormat === 1 &&
            channels === 1 &&
            sampleRate === 16000 &&
            bitsPerSample === 16,
        };
      }
      offset += 8 + size + (size % 2);
    }
    return { isWav: true, is16kMonoPcm: false };
  } catch {
    return { isWav: false, is16kMonoPcm: false };
  } finally {
    await fh?.close().catch(() => {});
  }
}

function execProcess(
  command: string,
  args: string[],
  timeoutMs = 300_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 256_000) stderr = stderr.slice(-128_000);
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Transcription timed out after ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}

async function convertToWav16kWithFfmpeg(
  inputPath: string,
  tempDir: string,
): Promise<string> {
  const outWav = path.join(tempDir, "audio-16k.wav");
  const res = await execProcess(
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
      outWav,
    ],
    180_000,
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `ffmpeg audio conversion failed: ${res.stderr.trim().slice(-300)}`,
    );
  }
  return outWav;
}

const MACOS_SPEECH_SWIFT_SCRIPT = `
import Foundation
import Speech

let args = CommandLine.arguments
guard args.count >= 2 else {
  fputs("Usage: swift speech.swift <audioPath> [locale]\\n", stderr)
  exit(2)
}

let audioURL = URL(fileURLWithPath: args[1])
let localeId = args.count >= 3 && !args[2].isEmpty ? args[2] : "en-US"

let authSem = DispatchSemaphore(value: 0)
var authStatus: SFSpeechRecognizerAuthorizationStatus = .notDetermined
SFSpeechRecognizer.requestAuthorization { status in
  authStatus = status
  authSem.signal()
}
_ = authSem.wait(timeout: .now() + 15)

if authStatus != .authorized {
  fputs("MACOS_SPEECH_TCC_DENIED: Speech Recognition permission not granted (status=\\(authStatus.rawValue)).\\n", stderr)
  exit(3)
}

guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)) ?? SFSpeechRecognizer() else {
  fputs("MACOS_SPEECH_UNAVAILABLE: SFSpeechRecognizer unavailable for locale \\(localeId).\\n", stderr)
  exit(4)
}

if !recognizer.isAvailable {
  fputs("MACOS_SPEECH_UNAVAILABLE: Speech recognizer is currently unavailable.\\n", stderr)
  exit(4)
}

let req = SFSpeechURLRecognitionRequest(url: audioURL)
req.shouldReportPartialResults = false
if recognizer.supportsOnDeviceRecognition {
  req.requiresOnDeviceRecognition = true
}

let doneSem = DispatchSemaphore(value: 0)
var finalText = ""
var wordsOut: [[String: Any]] = []
var recError: String? = nil

let task = recognizer.recognitionTask(with: req) { result, error in
  if let error = error {
    recError = error.localizedDescription
    doneSem.signal()
    return
  }
  if let result = result, result.isFinal {
    finalText = result.bestTranscription.formattedString
    for seg in result.bestTranscription.segments {
      wordsOut.append([
        "word": seg.substring,
        "startSec": seg.timestamp,
        "endSec": seg.timestamp + max(0.05, seg.duration),
        "confidence": Double(seg.confidence)
      ])
    }
    doneSem.signal()
  }
}

let waitRes = doneSem.wait(timeout: .now() + 240)
if waitRes == .timedOut {
  task.cancel()
  fputs("MACOS_SPEECH_TIMEOUT: Recognition timed out.\\n", stderr)
  exit(5)
}

if let recError = recError {
  fputs("MACOS_SPEECH_ERROR: \\(recError)\\n", stderr)
  exit(6)
}

let payload: [String: Any] = [
  "text": finalText,
  "language": localeId,
  "words": wordsOut
]
let jsonData = try JSONSerialization.data(withJSONObject: payload, options: [])
if let jsonStr = String(data: jsonData, encoding: .utf8) {
  print(jsonStr)
}
`;

const WINDOWS_SPEECH_PS1_SCRIPT = `
param([Parameter(Mandatory=$true)][string]$AudioPath)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
$grammar = New-Object System.Speech.Recognition.DictationGrammar
$engine.LoadGrammar($grammar)
$engine.SetInputToWaveFile($AudioPath)

$segments = @()
while ($true) {
  $res = $engine.Recognize()
  if ($null -eq $res) { break }
  $startSec = 0.0
  $durSec = 0.5
  if ($null -ne $res.Audio) {
    $startSec = [Math]::Round($res.Audio.AudioPosition.TotalSeconds, 3)
    $durSec = [Math]::Round([Math]::Max(0.05, $res.Audio.Duration.TotalSeconds), 3)
  }
  $words = @()
  if ($res.Words -and $res.Words.Count -gt 0) {
    $perWord = $durSec / [Math]::Max(1, $res.Words.Count)
    $idx = 0
    foreach ($w in $res.Words) {
      $ws = [Math]::Round($startSec + ($idx * $perWord), 3)
      $we = [Math]::Round($ws + $perWord, 3)
      $words += [PSCustomObject]@{
        word = $w.Text
        startSec = $ws
        endSec = $we
        confidence = [Math]::Round([double]$w.Confidence, 3)
      }
      $idx++
    }
  }
  $segments += [PSCustomObject]@{
    text = $res.Text
    startSec = $startSec
    endSec = [Math]::Round($startSec + $durSec, 3)
    words = $words
  }
}

$engine.Dispose()
$fullText = ($segments | ForEach-Object { $_.text }) -join " "
$out = [PSCustomObject]@{
  text = $fullText
  language = "en"
  segments = $segments
}
$out | ConvertTo-Json -Depth 6 -Compress
`;

async function runCoreAiCohere(
  opts: TranscribeAudioOptions,
  modelManager: ModelManager,
  modelId: WhisperModelId,
): Promise<TranscriptRecord> {
  const binPath = await modelManager.resolveCohereTranscribeBin();
  if (!binPath) {
    throw new Error(
      'Apple Core AI runtime "cohere-transcribe" is not installed yet. Click Install Runtime in Manage Models (or run app_install_runtime with runtime="cohere-transcribe"), or set COHERE_TRANSCRIBE_BIN.',
    );
  }
  const bundleDir = await modelManager.getInstalledModelPath(modelId);
  if (!bundleDir) {
    throw new Error(
      `Core AI model "${modelId}" is not downloaded yet. Download it first via Manage Models or download_transcription_model.`,
    );
  }

  const lang = normalizeLanguageCode(opts.language);
  const args = [
    "--bundle",
    bundleDir,
    "--audio",
    opts.audioPath,
    "--timestamps",
    "--json",
    ...(lang ? ["--language", lang] : []),
  ];

  const res = await execProcess(binPath, args, 300_000);
  if (res.exitCode !== 0) {
    throw new Error(
      `cohere-transcribe failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(-400)}`,
    );
  }

  const parsed = extractLastJsonObject(res.stdout);
  return parseCohereCoreAiJson(parsed, {
    projectId: opts.projectId,
    assetId: opts.assetId,
    clipId: opts.clipId,
    sourceName: opts.sourceName,
    language: lang ?? "en",
    backend: "coreai-cohere",
    modelId,
  });
}

async function runWinMlOnnx(
  opts: TranscribeAudioOptions,
  modelManager: ModelManager,
  modelId: WhisperModelId,
): Promise<TranscriptRecord> {
  const scriptPath = await modelManager.resolveWinMlTranscribeScript();
  if (!scriptPath) {
    throw new Error(
      'Windows ML runtime ("winml-transcribe") is not installed yet. Click Install Runtime in Manage Models (or run app_install_runtime with runtime="winml-transcribe"), or set WINML_TRANSCRIBE_SCRIPT.',
    );
  }
  const modelDir = await modelManager.getInstalledModelPath(modelId);
  if (!modelDir) {
    throw new Error(
      `Windows ML model "${modelId}" is not downloaded yet. Download it first via Manage Models or download_transcription_model.`,
    );
  }

  const spec = modelManager.getCatalogSpec(modelId);
  const dtype = spec?.onnxDtype ?? "fp16";
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "agy-winml-"));
  try {
    let wavPath = opts.audioPath;
    const wavInfo = await inspectWavPcm(opts.audioPath);
    if (!wavInfo.isWav) {
      if (opts.ffmpegAvailable) {
        wavPath = await convertToWav16kWithFfmpeg(opts.audioPath, tempDir);
      } else {
        throw new Error(
          "Windows ML (winml-onnx) requires PCM/Float32 WAV audio when ffmpeg is not installed. Use the Video Studio UI Transcribe button (which extracts 16 kHz WAV automatically in-browser) or provide a WAV file.",
        );
      }
    }

    const lang = normalizeLanguageCode(opts.language);
    const isEnglishOnlyModel =
      modelId.endsWith("-en") ||
      modelId.endsWith(".en") ||
      spec?.languages.trim().toLowerCase() === "english";
    const args = [
      scriptPath,
      "--model-dir",
      modelDir,
      "--audio",
      wavPath,
      "--dtype",
      dtype,
      ...(lang && !isEnglishOnlyModel ? ["--language", lang] : []),
    ];

    const res = await execProcess(
      modelManager.resolveWinMlNodeBin(),
      args,
      360_000,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `winml-transcribe failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(-400)}`,
      );
    }

    const parsed = extractLastJsonObject(res.stdout);
    return parseWinMlOnnxJson(parsed, {
      projectId: opts.projectId,
      assetId: opts.assetId,
      clipId: opts.clipId,
      sourceName: opts.sourceName,
      language: isEnglishOnlyModel ? "en" : (lang ?? "en"),
      backend: "winml-onnx",
      modelId,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runLocalWhisper(
  opts: TranscribeAudioOptions,
  modelManager: ModelManager,
  modelId: WhisperModelId,
): Promise<TranscriptRecord> {
  const binPath = await modelManager.resolveWhisperCliBin();
  if (!binPath) {
    throw new Error(
      process.platform === "win32"
        ? 'Local Whisper runtime "whisper-cli.exe" is not installed. Click Install Runtime in Manage Models or set WHISPER_CLI_PATH.'
        : 'Local Whisper runtime "whisper-cli" is not installed. Run `brew install whisper-cpp` on macOS or set WHISPER_CLI_PATH.',
    );
  }
  const modelPath = await modelManager.getInstalledModelPath(modelId);
  if (!modelPath) {
    throw new Error(
      `Whisper GGML model "${modelId}" is not downloaded yet. Download it via Manage Models or download_transcription_model.`,
    );
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "agy-whisper-"));
  try {
    let wavPath = opts.audioPath;
    const wavInfo = await inspectWavPcm(opts.audioPath);
    if (!wavInfo.is16kMonoPcm) {
      if (opts.ffmpegAvailable) {
        wavPath = await convertToWav16kWithFfmpeg(opts.audioPath, tempDir);
      } else {
        throw new Error(
          "Local Whisper (whisper-cli) requires 16 kHz mono PCM WAV input when ffmpeg is not installed. Use the Video Studio UI Transcribe button (which extracts 16 kHz WAV automatically in-browser) or provide a 16 kHz WAV file.",
        );
      }
    }

    const outPrefix = path.join(tempDir, "out");
    const lang = normalizeLanguageCode(opts.language);
    const args = [
      "-m",
      modelPath,
      "-f",
      wavPath,
      "-ojf",
      "-of",
      outPrefix,
      ...(lang ? ["-l", lang] : []),
    ];

    const res = await execProcess(binPath, args, 300_000);
    if (res.exitCode !== 0) {
      throw new Error(
        `whisper-cli failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(-400)}`,
      );
    }

    const jsonText = await readFile(`${outPrefix}.json`, "utf8");
    return parseWhisperCliJson(JSON.parse(jsonText), {
      projectId: opts.projectId,
      assetId: opts.assetId,
      clipId: opts.clipId,
      sourceName: opts.sourceName,
      language: lang ?? "en",
      backend: "local-whisper",
      modelId,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runNativeOsSpeech(
  opts: TranscribeAudioOptions,
): Promise<TranscriptRecord> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "agy-native-speech-"));
  try {
    if (process.platform === "darwin") {
      const scriptPath = path.join(tempDir, "speech.swift");
      await writeFile(scriptPath, MACOS_SPEECH_SWIFT_SCRIPT, "utf8");
      const locale =
        opts.language && opts.language !== "auto" ? opts.language : "en-US";
      const res = await execProcess(
        "/usr/bin/swift",
        [scriptPath, opts.audioPath, locale],
        260_000,
      );
      if (res.exitCode !== 0) {
        const detail = (res.stderr || res.stdout).trim();
        if (detail.includes("MACOS_SPEECH_TCC_DENIED")) {
          throw new Error(
            "macOS Speech Recognition permission is not granted for this process (TCC). Grant Speech Recognition access in System Settings > Privacy & Security, or switch to Apple Core AI (Cohere) or Local Whisper (GGML) which run 100% locally without TCC prompts.",
          );
        }
        throw new Error(
          `macOS Apple Speech failed: ${detail.slice(-360)}. Tip: Apple Core AI (Cohere) or Local Whisper (GGML) provide faster offline transcription with 10ms word timestamps.`,
        );
      }
      const parsed = extractLastJsonObject(res.stdout);
      return parseNativeSpeechJson(parsed, {
        projectId: opts.projectId,
        assetId: opts.assetId,
        clipId: opts.clipId,
        sourceName: opts.sourceName,
        language: normalizeLanguageCode(locale) ?? "en",
        backend: "native-os",
      });
    }

    if (process.platform === "win32") {
      let wavPath = opts.audioPath;
      const wavInfo = await inspectWavPcm(opts.audioPath);
      if (!wavInfo.isWav) {
        if (opts.ffmpegAvailable) {
          wavPath = await convertToWav16kWithFfmpeg(opts.audioPath, tempDir);
        } else {
          throw new Error(
            "Windows System.Speech requires a PCM WAV file. Use the Video Studio UI Transcribe button (which extracts 16 kHz WAV automatically in-browser) or provide a WAV file.",
          );
        }
      }

      const scriptPath = path.join(tempDir, "speech.ps1");
      await writeFile(scriptPath, WINDOWS_SPEECH_PS1_SCRIPT, "utf8");
      const res = await execProcess(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          wavPath,
        ],
        240_000,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `Windows System.Speech failed: ${(res.stderr || res.stdout).trim().slice(-360)}. For higher accuracy, download a Local Whisper (GGML) model in Manage Models.`,
        );
      }
      const parsed = extractLastJsonObject(res.stdout);
      return parseNativeSpeechJson(parsed, {
        projectId: opts.projectId,
        assetId: opts.assetId,
        clipId: opts.clipId,
        sourceName: opts.sourceName,
        language: normalizeLanguageCode(opts.language) ?? "en",
        backend: "native-os",
      });
    }

    throw new Error(
      `Native OS speech recognition is not supported on platform "${process.platform}". Use Local Whisper (GGML) or OpenAI Whisper.`,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runOpenAiWhisper(
  opts: TranscribeAudioOptions,
): Promise<TranscriptRecord> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is not set in the server environment. Configure OPENAI_API_KEY or choose a local transcription backend.",
    );
  }

  const fileBytes = await readFile(opts.audioPath);
  const ext = path.extname(opts.sourceName || opts.audioPath) || ".wav";
  const uploadName = path.basename(opts.sourceName || `audio${ext}`);
  const form = new FormData();
  form.append(
    "file",
    new Blob([fileBytes], { type: "application/octet-stream" }),
    uploadName,
  );
  form.append("model", "whisper-1");
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "word");
  form.append("timestamp_granularities[]", "segment");
  const lang = normalizeLanguageCode(opts.language);
  if (lang) {
    form.append("language", lang);
  }

  const resp = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(
      `OpenAI Whisper API returned HTTP ${resp.status}: ${errText.slice(0, 300)}`,
    );
  }

  const json = await resp.json();
  return parseOpenAiVerboseJson(json, {
    projectId: opts.projectId,
    assetId: opts.assetId,
    clipId: opts.clipId,
    sourceName: opts.sourceName,
    language: lang ?? "en",
    backend: "openai-whisper",
  });
}

/**
 * Cross-platform 5-tier audio transcription orchestrator:
 * 1. `coreai-cohere` (macOS Apple Silicon Core AI + Metal, 10ms word timestamps)
 * 2. `winml-onnx` (Windows 10/11 ONNX Runtime DirectML GPU/NPU + CPU fallback)
 * 3. `local-whisper` (macOS + Windows whisper.cpp GGML models)
 * 4. `native-os` (macOS Apple Speech / Windows System.Speech)
 * 5. `openai-whisper` (optional cloud API via OPENAI_API_KEY)
 */
export async function transcribeAudioFile(
  opts: TranscribeAudioOptions,
  modelManager: ModelManager,
): Promise<TranscriptRecord> {
  const [caps, models] = await Promise.all([
    modelManager.getCapabilities(),
    modelManager.listModels(),
  ]);

  const installedCoreAi = models.find(
    (m) => m.family === "coreai-cohere" && m.status === "installed",
  );
  const installedWinMl =
    models.find((m) => m.id === "winml-whisper-base-en" && m.status === "installed") ??
    models.find((m) => m.family === "winml-onnx" && m.status === "installed");
  const installedGgml =
    models.find((m) => m.id === "whisper-base.en" && m.status === "installed") ??
    models.find((m) => m.family === "whisper-ggml" && m.status === "installed");

  let backend: TranscriptionBackend | undefined = opts.backend;
  if (!backend) {
    if (opts.modelId) {
      const spec = modelManager.getCatalogSpec(opts.modelId);
      if (spec?.family === "coreai-cohere") backend = "coreai-cohere";
      else if (spec?.family === "winml-onnx") backend = "winml-onnx";
      else if (spec?.family === "whisper-ggml") backend = "local-whisper";
    }
  }

  if (!backend) {
    if (caps.coreAiRuntimeInstalled && installedCoreAi) {
      backend = "coreai-cohere";
    } else if (caps.winMlRuntimeInstalled && installedWinMl) {
      backend = "winml-onnx";
    } else if (caps.localWhisperAvailable && installedGgml) {
      backend = "local-whisper";
    } else if (caps.cloudApiConfigured) {
      backend = "openai-whisper";
    } else if (caps.nativeOsAvailable) {
      backend = "native-os";
    } else {
      throw new Error(
        "No transcription backend is ready yet. Download a local model via Manage Models (cohere-nano-coreai-lut on macOS Apple Silicon, winml-whisper-base-en on Windows DirectML, or whisper-base.en GGML) or set OPENAI_API_KEY.",
      );
    }
  }

  if (backend === "web-speech") {
    throw new Error(
      'The "web-speech" backend runs directly inside the browser UI (Live Mic Dictation). Use "coreai-cohere", "winml-onnx", "local-whisper", "native-os", or "openai-whisper" for file transcription.',
    );
  }

  if (backend === "coreai-cohere") {
    const modelId: WhisperModelId =
      opts.modelId ?? installedCoreAi?.id ?? "cohere-nano-coreai-lut";
    return runCoreAiCohere(opts, modelManager, modelId);
  }

  if (backend === "winml-onnx") {
    const modelId: WhisperModelId =
      opts.modelId ?? installedWinMl?.id ?? "winml-whisper-base-en";
    return runWinMlOnnx(opts, modelManager, modelId);
  }

  if (backend === "local-whisper") {
    const modelId: WhisperModelId =
      opts.modelId ?? installedGgml?.id ?? "whisper-base.en";
    return runLocalWhisper(opts, modelManager, modelId);
  }

  if (backend === "openai-whisper") {
    return runOpenAiWhisper(opts);
  }

  return runNativeOsSpeech(opts);
}
