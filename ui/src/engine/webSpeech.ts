import type { TranscriptWord } from "../../../shared/types.js";

/**
 * Clean TypeScript wrapper around browser-native SpeechRecognition /
 * webkitSpeechRecognition for zero-download live dictation & captioning.
 */

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
  readonly confidence: number;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike extends Event {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionInstanceLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstanceLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function isWebSpeechSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export interface LiveTranscriberFinalEvent {
  text: string;
  startSec: number;
  endSec: number;
  confidence?: number;
  words: TranscriptWord[];
}

export interface LiveTranscriberOptions {
  lang?: string;
  continuous?: boolean;
  interimResults?: boolean;
  /** Optional initial timeline timestamp offset in seconds (default 0). */
  baseTimeSec?: number;
  onPartial?: (text: string) => void;
  onFinal?: (event: LiveTranscriberFinalEvent) => void;
  onError?: (errorMessage: string) => void;
  onEnd?: () => void;
}

export interface LiveTranscriber {
  readonly isRunning: boolean;
  start(baseTimeSec?: number): void;
  stop(): void;
  abort(): void;
}

function roundSec(v: number): number {
  return Math.round(Math.max(0, v) * 1000) / 1000;
}

function buildEstimatedWords(
  text: string,
  startSec: number,
  endSec: number,
  confidence?: number,
): TranscriptWord[] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalDur = Math.max(0.1, endSec - startSec);
  const totalChars = Math.max(
    1,
    tokens.reduce((sum, w) => sum + w.length, 0),
  );
  let cursor = startSec;
  return tokens.map((word, idx) => {
    const share = Math.max(1, word.length) / totalChars;
    const wordEnd =
      idx === tokens.length - 1 ? endSec : Math.min(endSec, cursor + totalDur * share);
    const entry: TranscriptWord = {
      word,
      startSec: roundSec(cursor),
      endSec: roundSec(Math.max(cursor + 0.04, wordEnd)),
      ...(confidence !== undefined ? { confidence } : {}),
    };
    cursor = entry.endSec;
    return entry;
  });
}

export function createLiveTranscriber(
  options: LiveTranscriberOptions = {},
): LiveTranscriber {
  const Ctor = getSpeechRecognitionCtor();
  let recognition: SpeechRecognitionInstanceLike | null = null;
  let running = false;
  let sessionStartWallMs = 0;
  let segmentStartSec = 0;
  let baseOffsetSec = options.baseTimeSec ?? 0;

  const start = (overrideBaseTimeSec?: number) => {
    if (!Ctor) {
      options.onError?.(
        "Web Speech Recognition is not supported in this browser runtime.",
      );
      return;
    }
    if (running) return;

    if (overrideBaseTimeSec !== undefined && Number.isFinite(overrideBaseTimeSec)) {
      baseOffsetSec = Math.max(0, overrideBaseTimeSec);
    }

    const rec = new Ctor();
    rec.lang = options.lang || "en-US";
    rec.continuous = options.continuous ?? true;
    rec.interimResults = options.interimResults ?? true;
    rec.maxAlternatives = 1;

    sessionStartWallMs = performance.now();
    segmentStartSec = baseOffsetSec;

    rec.onresult = (ev) => {
      const nowTimelineSec =
        baseOffsetSec + (performance.now() - sessionStartWallMs) / 1000;
      let interimText = "";

      for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        const alt = res[0];
        if (!alt) continue;
        const transcript = alt.transcript.trim();
        if (!transcript) continue;

        if (res.isFinal) {
          const endSec = Math.max(segmentStartSec + 0.25, nowTimelineSec);
          const startSec = roundSec(segmentStartSec);
          const roundedEnd = roundSec(endSec);
          const confidence =
            typeof alt.confidence === "number" && alt.confidence > 0
              ? Math.round(alt.confidence * 1000) / 1000
              : undefined;
          options.onFinal?.({
            text: transcript,
            startSec,
            endSec: roundedEnd,
            confidence,
            words: buildEstimatedWords(transcript, startSec, roundedEnd, confidence),
          });
          segmentStartSec = roundedEnd;
        } else {
          interimText = interimText ? `${interimText} ${transcript}` : transcript;
        }
      }

      if (interimText) {
        options.onPartial?.(interimText);
      }
    };

    rec.onerror = (ev) => {
      const detail = ev.message ? `${ev.error}: ${ev.message}` : ev.error;
      options.onError?.(detail || "Speech recognition error");
    };

    rec.onend = () => {
      running = false;
      recognition = null;
      options.onEnd?.();
    };

    recognition = rec;
    running = true;
    try {
      rec.start();
    } catch (err) {
      running = false;
      recognition = null;
      options.onError?.(
        err instanceof Error ? err.message : "Failed to start live speech recognition",
      );
    }
  };

  const stop = () => {
    if (!recognition || !running) return;
    try {
      recognition.stop();
    } catch {
      running = false;
      recognition = null;
    }
  };

  const abort = () => {
    if (!recognition) return;
    running = false;
    try {
      recognition.abort();
    } catch {
      // Ignore abort errors.
    }
    recognition = null;
  };

  return {
    get isRunning() {
      return running;
    },
    start,
    stop,
    abort,
  };
}
