import type {
  ExportFormat,
  ExportQuality,
  MediaAsset,
  SilenceRange,
  VideoProject,
} from "./types.js";

/**
 * Resolves a MediaAsset to a playable HTTP (loopback media server), blob,
 * or data URL usable by HTMLVideoElement / HTMLImageElement / AudioContext.
 */
export type MediaUrlResolver = (asset: MediaAsset) => string | null;

export interface CompositorFrameOptions {
  /** Override output width in pixels (defaults to project.width). */
  width?: number;
  /** Override output height in pixels (defaults to project.height). */
  height?: number;
  /** Draw 9:16 social safe-zone overlay guides (preview only; never on export). */
  showSafeZones?: boolean;
  /** Optional selected clip ID for subtle preview guide feedback. */
  selectedClipId?: string | null;
  /** Scale multiplier for faster preview rendering (e.g., 0.5 during scrubbing, 1 for export). */
  renderScale?: number;
  /** Hint indicating continuous playback rather than static seek. */
  isPlaying?: boolean;
}

export type ExportStage =
  | "preparing"
  | "rendering"
  | "encoding"
  | "muxing"
  | "uploading"
  | "completed"
  | "cancelled"
  | "error";

export interface ExportProgress {
  stage: ExportStage;
  /** Normalized completion progress in [0, 1]. */
  progress: number;
  currentFrame: number;
  totalFrames: number;
  elapsedMs: number;
  estimatedRemainingMs?: number;
  message?: string;
}

export interface ExportOptions {
  format: ExportFormat;
  quality: ExportQuality;
  width?: number;
  height?: number;
  fps?: number;
  includeAudio?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ExportProgress) => void;
}

export type ExportEncoderKind =
  | "webcodecs-mp4"
  | "mediarecorder-mp4"
  | "mediarecorder-webm";

export interface ExportResult {
  blob: Blob;
  mimeType: string;
  format: ExportFormat;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  sizeBytes: number;
  encoder: ExportEncoderKind;
  renderTimeMs: number;
}

export interface EnginePlaybackState {
  isPlaying: boolean;
  currentTimeSec: number;
  durationSec: number;
  playbackRate: number;
  muted: boolean;
  volume: number;
  /** Optional active In/Out playback loop range in timeline seconds. */
  loopRange?: { inSec: number; outSec: number } | null;
}

export type PreviewQuality = "auto" | "half" | "full";

export interface EngineStats {
  pooledVideos: number;
  pooledImages: number;
  previewScale: number;
}

export interface EngineMediaCapabilities {
  webCodecsVideo: boolean;
  webCodecsAudio: boolean;
  mediaRecorder: boolean;
  supportedRecorderMimeTypes: string[];
  preferredExportFormat: ExportFormat;
}

export const EXPORT_QUALITY_PRESETS: Record<
  ExportQuality,
  {
    label: string;
    description: string;
    scale: number;
    videoBitrate: number;
    audioBitrate: number;
  }
> = {
  draft: {
    label: "Draft (Fast)",
    description: "Half resolution, fast preview render",
    scale: 0.5,
    videoBitrate: 2_500_000,
    audioBitrate: 96_000,
  },
  standard: {
    label: "Standard (1080p)",
    description: "Balanced size and crisp social quality",
    scale: 1,
    videoBitrate: 6_000_000,
    audioBitrate: 128_000,
  },
  high: {
    label: "High Quality",
    description: "High bitrate master export",
    scale: 1,
    videoBitrate: 12_000_000,
    audioBitrate: 192_000,
  },
};

/**
 * Contract between the browser compositor/export engine (`ui/src/engine/`)
 * and the React studio UI (`ui/src/`).
 */
export interface IVideoEngine {
  /** Configure how MediaAsset objects map to playable media URLs. */
  setMediaUrlResolver(resolver: MediaUrlResolver): void;

  /** Bind or update the active project state. */
  setProject(project: VideoProject | null): void;

  /** Attach or detach the live preview canvas element. */
  attachCanvas(canvas: HTMLCanvasElement | null): void;

  /** Inspect available browser WebCodecs / MediaRecorder capabilities. */
  getCapabilities(): EngineMediaCapabilities;

  /** Preload media assets referenced by the project for smooth playback. */
  preloadAssets(project: VideoProject): Promise<void>;

  /** Render a single composited frame at `timeSec`. */
  renderFrame(
    project: VideoProject,
    timeSec: number,
    targetCanvas?: HTMLCanvasElement,
    options?: CompositorFrameOptions,
  ): Promise<void>;

  /** Begin realtime playback from `startSec` (or current playhead position). */
  play(startSec?: number): Promise<void>;

  /** Pause realtime playback. */
  pause(): void;

  /** Seek to `timeSec` and immediately render that frame. */
  seek(timeSec: number): Promise<void>;

  /** Configure preview master audio gain (0..1) and mute toggle. */
  setMasterAudio(volume: number, muted: boolean): void;

  /** Return a snapshot of current playback state. */
  getPlaybackState(): EnginePlaybackState;

  /** Subscribe to playback state & timecode updates; returns an unsubscribe fn. */
  onStateChange(listener: (state: EnginePlaybackState) => void): () => void;

  /** Render and encode the project into an MP4 or WebM Blob. */
  exportProject(
    project: VideoProject,
    options: ExportOptions,
  ): Promise<ExportResult>;

  /** Optional helper to capture a small preview thumbnail data URL for an asset. */
  generateThumbnail?(
    asset: MediaAsset,
    atSec?: number,
  ): Promise<string | null>;

  /** Optional helper to extract normalized waveform peaks for an audio/video asset. */
  extractWaveform?(
    asset: MediaAsset,
    bucketCount?: number,
  ): Promise<number[] | null>;

  /** Configure preview resolution scaling ("auto" | "half" | "full") for large timelines. */
  setPreviewQuality?(quality: PreviewQuality): void;

  /** Read current preview resolution scaling mode. */
  getPreviewQuality?(): PreviewQuality;

  /** Inspect engine LRU media pool usage and active preview render scale. */
  getStats?(): EngineStats;

  /**
   * Decode and resample an audio/video asset (or clip sub-range) to a 16 kHz mono
   * 16-bit PCM WAV Blob in the browser for zero-ffmpeg transcription.
   */
  extractAudioWav16k?(
    asset: MediaAsset,
    clipRange?: { startSec?: number; durationSec?: number },
  ): Promise<Blob | null>;

  /** Set or clear an In/Out playback loop range (loops automatically during playback). */
  setLoopRange?(range: { inSec: number; outSec: number } | null): void;

  /** Detect dead-air silence intervals in an audio/video asset via RMS energy analysis. */
  detectSilences?(
    asset: MediaAsset,
    opts?: { thresholdDb?: number; minSilenceSec?: number },
  ): Promise<SilenceRange[]>;

  /** Detect rhythmic beat onset timestamps (seconds) in an audio/video asset. */
  detectBeats?(
    asset: MediaAsset,
    opts?: { maxBeats?: number },
  ): Promise<number[]>;

  /** Release cached HTMLMediaElements, AudioContext, and animation frames. */
  dispose(): void;
}
