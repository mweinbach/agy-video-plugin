/**
 * Canonical JSON-serializable data types shared across the MCP server,
 * browser compositor/export engine, and React editor UI.
 */

export type AspectRatio = "9:16" | "16:9" | "1:1" | "4:5";

export interface Resolution {
  width: number;
  height: number;
  fps: number;
}

export type MediaKind = "video" | "audio" | "image" | "generator";

export type MediaAssetSource =
  | "imported"
  | "workspace"
  | "uploaded"
  | "generated";

export interface MediaAsset {
  id: string;
  name: string;
  kind: MediaKind;
  mimeType: string;
  filePath?: string;
  sizeBytes?: number;
  durationSec: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  thumbnailDataUrl?: string;
  /** Normalized peak samples in [0, 1] for timeline waveform rendering. */
  waveform?: number[];
  createdAt: string;
  source: MediaAssetSource;
}

export type TrackType = "video" | "overlay" | "text" | "audio";

export interface Track {
  id: string;
  name: string;
  type: TrackType;
  muted: boolean;
  hidden: boolean;
  locked: boolean;
  /** Gain multiplier in [0, 2], default 1. */
  volume: number;
}

export type FilterPreset =
  | "none"
  | "warm"
  | "cool"
  | "cinematic"
  | "vivid"
  | "noir"
  | "vintage"
  | "fade";

export interface ClipFilter {
  preset: FilterPreset;
  /** Multiplier, default 1 (range ~0.2..2). */
  brightness: number;
  /** Multiplier, default 1 (range ~0.2..2). */
  contrast: number;
  /** Multiplier, default 1 (range 0..2). */
  saturation: number;
  /** Stops/bias offset, default 0 (range -1..1). */
  exposure: number;
  /** Blur radius in canvas pixels, default 0. */
  blur: number;
  /** Vignette strength in [0, 1], default 0. */
  vignette: number;
}

export type ClipFit = "cover" | "contain" | "fill";

/**
 * Normalized spatial transform relative to the project canvas center:
 * - `x`: horizontal offset in [-1, 1] as a fraction of half canvas width (0 = centered)
 * - `y`: vertical offset in [-1, 1] as a fraction of half canvas height (0 = centered, +0.5 = lower third)
 * - `scale`: uniform scale multiplier (default 1)
 * - `rotation`: clockwise rotation in degrees (default 0)
 * - `opacity`: alpha in [0, 1] (default 1)
 */
export interface ClipTransform {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
  fit: ClipFit;
}

export type TransitionType =
  | "none"
  | "crossfade"
  | "fade-black"
  | "slide-left"
  | "slide-up"
  | "zoom-in"
  | "wipe";

export interface TransitionSpec {
  type: TransitionType;
  durationSec: number;
}

export type CaptionStylePreset =
  | "bold-pop"
  | "minimal"
  | "pill"
  | "neon"
  | "editorial"
  | "subtitle";

export type TextAnimation =
  | "none"
  | "pop"
  | "fade"
  | "slide-up"
  | "typewriter"
  | "bounce";

export type TextAlign = "left" | "center" | "right";

export type KeyframeProperty = "x" | "y" | "scale" | "rotation" | "opacity";

export type KeyframeEasing = "linear" | "ease-in" | "ease-out" | "ease-in-out";

export interface ClipKeyframe {
  id: string;
  /** Offset in seconds relative to clip start (`0..clip.durationSec`). */
  timeSec: number;
  property: KeyframeProperty;
  value: number;
  easing: KeyframeEasing;
}

export type MotionPresetId =
  | "ken-burns-in"
  | "ken-burns-out"
  | "pan-left"
  | "pan-right"
  | "punch-in"
  | "fade-reveal";

export type BlendMode =
  | "source-over"
  | "screen"
  | "multiply"
  | "overlay"
  | "lighten"
  | "darken";

export type ClipMaskShape = "none" | "rounded" | "circle" | "split-v" | "split-h";

export interface ClipMask {
  shape: ClipMaskShape;
  /** Corner radius in normalized fraction (0..0.5) for "rounded" or split ratio (0.1..0.9) for split masks. */
  radius?: number;
  invert?: boolean;
}

export interface ChromaKeyConfig {
  enabled: boolean;
  /** Hex target key color (e.g. "#00FF00" green screen or "#0000FF" blue screen). */
  color: string;
  /** Color distance threshold in [0, 1] (typical 0.25..0.45). */
  similarity: number;
  /** Edge feathering smoothness in [0, 1] (typical 0.05..0.2). */
  smoothness: number;
}

export interface TimelineMarker {
  id: string;
  timeSec: number;
  label: string;
  color: string;
}

export interface SilenceRange {
  startSec: number;
  endSec: number;
  durationSec: number;
  avgDb: number;
}

export interface TextOverlay {
  text: string;
  preset: CaptionStylePreset;
  fontSize: number;
  fontWeight: number;
  color: string;
  backgroundColor?: string;
  strokeColor?: string;
  strokeWidth?: number;
  align: TextAlign;
  animation: TextAnimation;
  highlightWord?: string;
  /**
   * Optional per-word timestamps **relative to the caption clip's start** (`0..clip.durationSec`),
   * used for CapCut-style karaoke word-by-word active highlighting.
   */
  wordTimings?: TranscriptWord[];
  /** Enables dynamic word-by-word karaoke active highlight using `wordTimings`. */
  karaokeMode?: boolean;
}

export type GeneratorKind =
  | "gradient"
  | "solid"
  | "title-card"
  | "bars"
  | "beat";

export interface GeneratorConfig {
  kind: GeneratorKind;
  colors: string[];
  label?: string;
  angle?: number;
  bpm?: number;
}

export type ClipKind = "video" | "image" | "audio" | "text" | "generator";

export interface Clip {
  id: string;
  trackId: string;
  assetId?: string;
  kind: ClipKind;
  name: string;
  startSec: number;
  durationSec: number;
  sourceStartSec: number;
  speed: number;
  volume: number;
  muted: boolean;
  fadeInSec: number;
  fadeOutSec: number;
  transform: ClipTransform;
  filter: ClipFilter;
  transitionIn?: TransitionSpec;
  transitionOut?: TransitionSpec;
  /** Optional per-property animation keyframes (timestamps relative to clip start). */
  keyframes?: ClipKeyframe[];
  /** Canvas2D compositing blend mode (default "source-over"). */
  blendMode?: BlendMode;
  /** Optional PiP / split-screen shape mask. */
  mask?: ClipMask;
  /** Optional green/blue-screen chroma key removal config. */
  chromaKey?: ChromaKeyConfig;
  /** Automatically lower this audio/video clip's gain during speech/caption ranges. */
  duckUnderSpeech?: boolean;
  text?: TextOverlay;
  generator?: GeneratorConfig;
  /** Optional timeline pill accent color (CSS hex). */
  color?: string;
}

export type FeedActor = "agent" | "user" | "system";

export interface FeedEvent {
  id: string;
  timestamp: string;
  actor: FeedActor;
  action: string;
  summary: string;
  timecodeSec?: number;
  clipId?: string;
}

export type ExportFormat = "mp4" | "webm";
export type ExportQuality = "draft" | "standard" | "high";
export type ExportStatus = "completed" | "failed";

export interface ExportRecord {
  id: string;
  projectId: string;
  fileName: string;
  filePath: string;
  format: ExportFormat;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  sizeBytes: number;
  createdAt: string;
  status: ExportStatus;
  error?: string;
}

export interface ExportRequest {
  id: string;
  projectId: string;
  format: ExportFormat;
  quality: ExportQuality;
  outputPath?: string;
  requestedAt: string;
  requestedBy: "agent" | "user";
}

export type TranscriptionBackend =
  | "coreai-cohere"
  | "winml-onnx"
  | "local-whisper"
  | "native-os"
  | "web-speech"
  | "openai-whisper";

export type WhisperModelId =
  | "cohere-nano-coreai-lut"
  | "cohere-2b-coreai-lut"
  | "winml-whisper-tiny-en"
  | "winml-whisper-base-en"
  | "winml-whisper-small-en"
  | "winml-whisper-turbo"
  | "whisper-tiny.en"
  | "whisper-base.en"
  | "whisper-small.en"
  | "whisper-tiny";

export type TranscriptionModelFamily =
  | "coreai-cohere"
  | "winml-onnx"
  | "whisper-ggml";

export type WhisperModelStatus =
  | "not_installed"
  | "downloading"
  | "installed"
  | "error";

export interface WhisperModelInfo {
  id: WhisperModelId;
  label: string;
  description: string;
  sizeBytes: number;
  languages: string;
  family: TranscriptionModelFamily;
  platforms: string[];
  hfRepo: string;
  hfFile?: string;
  /** Explicit relative Hugging Face files to download for multi-file ONNX repos (avoids fetching redundant quant variants). */
  hfFiles?: string[];
  /** Preferred ONNX precision for WinML / DirectML inference. */
  onnxDtype?: "fp16" | "q4f16" | "fp32" | "q8";
  supportsWordTimestamps?: boolean;
  status: WhisperModelStatus;
  progress?: number;
  downloadedBytes?: number;
  localPath?: string;
  error?: string;
}

export interface TranscriptWord {
  word: string;
  startSec: number;
  endSec: number;
  confidence?: number;
}

export interface TranscriptSegment {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
  words: TranscriptWord[];
}

export interface TranscriptRecord {
  id: string;
  projectId: string;
  assetId?: string;
  clipId?: string;
  sourceName: string;
  language: string;
  backend: TranscriptionBackend;
  modelId?: WhisperModelId;
  durationSec: number;
  text: string;
  segments: TranscriptSegment[];
  createdAt: string;
}

export interface TranscriptionCapabilities {
  platform: string;
  arch?: string;
  coreAiAvailable: boolean;
  coreAiRuntimeInstalled: boolean;
  coreAiNote: string;
  /** Windows ML (ONNX Runtime DirectML / NPU / GPU) availability on Windows 10/11. */
  winMlAvailable?: boolean;
  winMlRuntimeInstalled?: boolean;
  winMlExecutionProviders?: string[];
  winMlNote?: string;
  nativeOsAvailable: boolean;
  nativeOsEngineName: string;
  nativeOsNote: string;
  localWhisperAvailable: boolean;
  localWhisperRuntime: string;
  cloudApiConfigured: boolean;
  recommendedBackend: TranscriptionBackend;
}

export interface VideoProject {
  /** Monotonic schema version for automatic project migrations (current: 3). */
  schemaVersion: number;
  id: string;
  name: string;
  description?: string;
  aspectRatio: AspectRatio;
  width: number;
  height: number;
  fps: number;
  backgroundColor: string;
  durationSec: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  assets: MediaAsset[];
  /** Ordered top-to-bottom in the UI (index 0 renders on top of higher indices). */
  tracks: Track[];
  clips: Clip[];
  feed: FeedEvent[];
  exports: ExportRecord[];
  transcripts: TranscriptRecord[];
  /** Timeline chapter / beat / edit markers ordered by `timeSec`. */
  markers: TimelineMarker[];
  pendingExport?: ExportRequest | null;
}

export interface ProjectSummary {
  id: string;
  name: string;
  aspectRatio: AspectRatio;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  clipCount: number;
  assetCount: number;
  exportCount: number;
  revision: number;
  updatedAt: string;
  lastEventSummary?: string;
}

export interface AddClipInput {
  id?: string;
  /** Optional; when omitted, automatically placed on a matching track for `kind`. */
  trackId?: string;
  assetId?: string;
  kind: ClipKind;
  name?: string;
  startSec: number;
  durationSec: number;
  sourceStartSec?: number;
  speed?: number;
  volume?: number;
  muted?: boolean;
  fadeInSec?: number;
  fadeOutSec?: number;
  transform?: Partial<ClipTransform>;
  filter?: Partial<ClipFilter>;
  transitionIn?: TransitionSpec;
  transitionOut?: TransitionSpec;
  keyframes?: ClipKeyframe[];
  blendMode?: BlendMode;
  mask?: ClipMask;
  chromaKey?: ChromaKeyConfig;
  duckUnderSpeech?: boolean;
  text?: Partial<TextOverlay> & { text: string };
  generator?: GeneratorConfig;
  color?: string;
}

export interface UpdateClipPatch {
  trackId?: string;
  assetId?: string;
  name?: string;
  startSec?: number;
  durationSec?: number;
  sourceStartSec?: number;
  speed?: number;
  volume?: number;
  muted?: boolean;
  fadeInSec?: number;
  fadeOutSec?: number;
  transform?: Partial<ClipTransform>;
  filter?: Partial<ClipFilter>;
  transitionIn?: TransitionSpec | null;
  transitionOut?: TransitionSpec | null;
  keyframes?: ClipKeyframe[] | null;
  blendMode?: BlendMode;
  mask?: ClipMask | null;
  chromaKey?: ChromaKeyConfig | null;
  duckUnderSpeech?: boolean;
  text?: Partial<TextOverlay>;
  generator?: Partial<GeneratorConfig>;
  color?: string;
}

export interface CaptionBatchItem {
  id?: string;
  text: string;
  startSec: number;
  durationSec: number;
  preset?: CaptionStylePreset;
  animation?: TextAnimation;
  highlightWord?: string;
  /** Per-word timestamps relative to this caption clip's start (`0..durationSec`). */
  wordTimings?: TranscriptWord[];
  karaokeMode?: boolean;
  color?: string;
  fontSize?: number;
  /** Normalized vertical offset in [-1, 1], default inherits batch `y` or 0.42. */
  y?: number;
  /** Normalized horizontal offset in [-1, 1], default 0. */
  x?: number;
}

export type EditOperation =
  | {
      op: "add_clip";
      clip: AddClipInput;
    }
  | {
      op: "update_clip";
      clipId: string;
      patch: UpdateClipPatch;
    }
  | {
      op: "delete_clip";
      clipId: string;
      ripple?: boolean;
    }
  | {
      op: "split_clip";
      clipId: string;
      atSec: number;
      newClipId?: string;
    }
  | {
      op: "add_track";
      track: {
        id?: string;
        name: string;
        type: TrackType;
        muted?: boolean;
        hidden?: boolean;
        locked?: boolean;
        volume?: number;
      };
      insertIndex?: number;
    }
  | {
      op: "update_track";
      trackId: string;
      patch: Partial<Pick<Track, "name" | "muted" | "hidden" | "locked" | "volume">>;
    }
  | {
      op: "delete_track";
      trackId: string;
    }
  | {
      op: "set_canvas";
      aspectRatio?: AspectRatio;
      width?: number;
      height?: number;
      fps?: number;
      backgroundColor?: string;
    }
  | {
      op: "rename_project";
      name: string;
      description?: string;
    }
  | {
      op: "add_captions_batch";
      trackId?: string;
      preset?: CaptionStylePreset;
      animation?: TextAnimation;
      /** Default normalized Y position for captions in this batch (e.g., 0.42). */
      y?: number;
      /** When true, removes existing clips on the target text track before adding. */
      replaceExisting?: boolean;
      captions: CaptionBatchItem[];
    }
  | {
      op: "add_marker";
      marker: Omit<TimelineMarker, "id"> & { id?: string };
    }
  | {
      op: "delete_marker";
      markerId: string;
    }
  | {
      op: "apply_motion_preset";
      clipId: string;
      preset: MotionPresetId;
    }
  | {
      op: "remove_silences";
      clipId: string;
      /** Silence intervals to cut out (in clip-local seconds by default, or asset source seconds if `coordinateSpace === "source"`). */
      silences: SilenceRange[];
      /** Breathing room retained on each side of kept speech (default 0.06s). */
      padSec?: number;
      /** Close gaps left by removed silences and shift later clips on the same track (default true). */
      ripple?: boolean;
      /** Coordinate space of `silences` timestamps: `"clip"` (0..clip.durationSec, default) or `"source"` (asset seconds). */
      coordinateSpace?: "clip" | "source";
    };

export interface EditorCapabilities {
  ffmpegAvailable: boolean;
  platform: string;
}

export interface EditorBridgePayload {
  mediaBaseUrl: string;
  mediaToken: string;
  projects: ProjectSummary[];
  activeProject: VideoProject | null;
  capabilities: EditorCapabilities;
  canUndo?: boolean;
  canRedo?: boolean;
  models?: WhisperModelInfo[];
  transcriptionCapabilities?: TranscriptionCapabilities;
}

export interface ProbedMediaInfo {
  filePath: string;
  name: string;
  kind: Exclude<MediaKind, "generator">;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
}
