import type {
  AspectRatio,
  BlendMode,
  CaptionBatchItem,
  CaptionStylePreset,
  ChromaKeyConfig,
  Clip,
  ClipFilter,
  ClipKeyframe,
  ClipKind,
  ClipMask,
  ClipMaskShape,
  ClipTransform,
  EditOperation,
  ExportRecord,
  FeedActor,
  FeedEvent,
  FilterPreset,
  KeyframeEasing,
  KeyframeProperty,
  MediaAsset,
  MotionPresetId,
  ProjectSummary,
  TextAnimation,
  TextOverlay,
  TimelineMarker,
  Track,
  TrackType,
  TranscriptRecord,
  TranscriptWord,
  VideoProject,
  WhisperModelInfo,
} from "./types.js";

export const CURRENT_SCHEMA_VERSION = 3;
export const MIN_CLIP_DURATION_SEC = 0.05;
export const MAX_FEED_EVENTS = 200;

const ONNX_WHISPER_COMMON_ROOT_FILES = [
  "config.json",
  "generation_config.json",
  "preprocessor_config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "vocab.json",
  "merges.txt",
  "normalizer.json",
  "added_tokens.json",
  "special_tokens_map.json",
];

export const WHISPER_MODEL_CATALOG: readonly WhisperModelInfo[] = [
  {
    id: "cohere-nano-coreai-lut",
    label: "Cohere Transcribe 2.0 Nano (Core AI)",
    description:
      "Apple Silicon Core AI + Metal (450M mixed 4/6-bit LUT). ~179x realtime with 10ms word timestamps.",
    sizeBytes: 294_343_000,
    languages: "14 languages (ar, de, el, en, es, fr, it, ja, ko, nl, pl, pt, vi, zh)",
    family: "coreai-cohere",
    platforms: ["darwin"],
    hfRepo: "mweinbach1/cohere-transcribe-2.0-nano-coreai-lut-mixed",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "cohere-2b-coreai-lut",
    label: "Cohere Transcribe 2.0 (2B Core AI)",
    description:
      "Flagship Apple Silicon Core AI + Metal (2B mixed 4/6-bit LUT). Highest multilingual accuracy + 10ms timestamps.",
    sizeBytes: 1_183_000_000,
    languages: "14 languages (ar, de, el, en, es, fr, it, ja, ko, nl, pl, pt, vi, zh)",
    family: "coreai-cohere",
    platforms: ["darwin"],
    hfRepo: "mweinbach1/cohere-transcribe-2.0-coreai-lut-mixed",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "winml-whisper-tiny-en",
    label: "Whisper Tiny EN (Windows ML / DirectML)",
    description:
      "FP16 ONNX Whisper Tiny accelerated via Windows ML / DirectML across NVIDIA, AMD, Intel GPUs & NPUs.",
    sizeBytes: 80_260_000,
    languages: "English",
    family: "winml-onnx",
    platforms: ["win32"],
    hfRepo: "onnx-community/whisper-tiny.en",
    hfFiles: [
      ...ONNX_WHISPER_COMMON_ROOT_FILES,
      "onnx/encoder_model_fp16.onnx",
      "onnx/decoder_model_merged_fp16.onnx",
    ],
    onnxDtype: "fp16",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "winml-whisper-base-en",
    label: "Whisper Base EN (Windows ML / DirectML)",
    description:
      "Balanced FP16 ONNX Whisper Base with DirectML GPU/NPU acceleration and word-level timestamps on Windows 10/11.",
    sizeBytes: 150_300_000,
    languages: "English",
    family: "winml-onnx",
    platforms: ["win32"],
    hfRepo: "onnx-community/whisper-base.en",
    hfFiles: [
      ...ONNX_WHISPER_COMMON_ROOT_FILES,
      "onnx/encoder_model_fp16.onnx",
      "onnx/decoder_model_merged_fp16.onnx",
    ],
    onnxDtype: "fp16",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "winml-whisper-small-en",
    label: "Whisper Small EN (Windows ML / DirectML)",
    description:
      "High-accuracy FP16 ONNX Whisper Small accelerated via Windows ML / DirectML for crisp punctuation and noisy speech.",
    sizeBytes: 489_500_000,
    languages: "English",
    family: "winml-onnx",
    platforms: ["win32"],
    hfRepo: "onnx-community/whisper-small.en",
    hfFiles: [
      ...ONNX_WHISPER_COMMON_ROOT_FILES,
      "onnx/encoder_model_fp16.onnx",
      "onnx/decoder_model_merged_fp16.onnx",
    ],
    onnxDtype: "fp16",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "winml-whisper-turbo",
    label: "Whisper Large v3 Turbo (Windows ML / DirectML)",
    description:
      "Flagship 99-language Q4F16 ONNX Whisper Large v3 Turbo for fast multilingual GPU/NPU transcription on Windows.",
    sizeBytes: 568_000_000,
    languages: "99 languages",
    family: "winml-onnx",
    platforms: ["win32"],
    hfRepo: "onnx-community/whisper-large-v3-turbo",
    hfFiles: [
      ...ONNX_WHISPER_COMMON_ROOT_FILES,
      "onnx/encoder_model_q4f16.onnx",
      "onnx/decoder_model_merged_q4f16.onnx",
    ],
    onnxDtype: "q4f16",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "whisper-tiny.en",
    label: "Whisper Tiny (English)",
    description:
      "Fastest cross-platform local GGML model for quick English captioning on macOS & Windows.",
    sizeBytes: 77_704_715,
    languages: "English",
    family: "whisper-ggml",
    platforms: ["darwin", "win32", "linux"],
    hfRepo: "ggerganov/whisper.cpp",
    hfFile: "ggml-tiny.en.bin",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "whisper-base.en",
    label: "Whisper Base (English)",
    description:
      "Balanced accuracy and speed for English reels, tutorials, and podcasts on macOS & Windows.",
    sizeBytes: 147_964_211,
    languages: "English",
    family: "whisper-ggml",
    platforms: ["darwin", "win32", "linux"],
    hfRepo: "ggerganov/whisper.cpp",
    hfFile: "ggml-base.en.bin",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "whisper-small.en",
    label: "Whisper Small (English)",
    description:
      "High-accuracy local English GGML model for crisp punctuation and noisy audio.",
    sizeBytes: 487_614_201,
    languages: "English",
    family: "whisper-ggml",
    platforms: ["darwin", "win32", "linux"],
    hfRepo: "ggerganov/whisper.cpp",
    hfFile: "ggml-small.en.bin",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
  {
    id: "whisper-tiny",
    label: "Whisper Tiny (Multilingual)",
    description:
      "Compact 99-language GGML model for cross-platform local transcription on macOS & Windows.",
    sizeBytes: 77_691_713,
    languages: "99 languages",
    family: "whisper-ggml",
    platforms: ["darwin", "win32", "linux"],
    hfRepo: "ggerganov/whisper.cpp",
    hfFile: "ggml-tiny.bin",
    supportsWordTimestamps: true,
    status: "not_installed",
  },
];

export const MOTION_PRESETS: Record<
  MotionPresetId,
  { label: string; description: string }
> = {
  "ken-burns-in": {
    label: "Ken Burns In",
    description: "Smooth cinematic 1.0x to 1.16x slow push-in",
  },
  "ken-burns-out": {
    label: "Ken Burns Out",
    description: "Smooth 1.16x to 1.0x pull-back reveal",
  },
  "pan-left": {
    label: "Pan Left",
    description: "Gentle horizontal drift right-to-left with subtle zoom",
  },
  "pan-right": {
    label: "Pan Right",
    description: "Gentle horizontal drift left-to-right with subtle zoom",
  },
  "punch-in": {
    label: "Punch In",
    description: "Fast 1.2x emphasis zoom punch for hook moments",
  },
  "fade-reveal": {
    label: "Fade Reveal",
    description: "Soft opacity fade-in paired with subtle settle zoom",
  },
};

export const ASPECT_PRESETS: Record<
  AspectRatio,
  { label: string; width: number; height: number; description: string }
> = {
  "9:16": {
    label: "9:16 Vertical",
    width: 1080,
    height: 1920,
    description: "Reels, Shorts, TikTok",
  },
  "16:9": {
    label: "16:9 Landscape",
    width: 1920,
    height: 1080,
    description: "YouTube, Widescreen",
  },
  "1:1": {
    label: "1:1 Square",
    width: 1080,
    height: 1080,
    description: "Square Social Feed",
  },
  "4:5": {
    label: "4:5 Portrait",
    width: 1080,
    height: 1350,
    description: "Instagram Portrait",
  },
};

export const DEFAULT_TRANSFORM: ClipTransform = {
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
  opacity: 1,
  fit: "cover",
};

export const DEFAULT_FILTER: ClipFilter = {
  preset: "none",
  brightness: 1,
  contrast: 1,
  saturation: 1,
  exposure: 0,
  blur: 0,
  vignette: 0,
};

export const FILTER_PRESETS: Record<
  FilterPreset,
  { label: string; filter: ClipFilter }
> = {
  none: {
    label: "Original",
    filter: { ...DEFAULT_FILTER },
  },
  warm: {
    label: "Warm",
    filter: {
      preset: "warm",
      brightness: 1.04,
      contrast: 1.06,
      saturation: 1.18,
      exposure: 0.06,
      blur: 0,
      vignette: 0.12,
    },
  },
  cool: {
    label: "Cool",
    filter: {
      preset: "cool",
      brightness: 1.0,
      contrast: 1.08,
      saturation: 0.92,
      exposure: -0.04,
      blur: 0,
      vignette: 0.14,
    },
  },
  cinematic: {
    label: "Cinematic",
    filter: {
      preset: "cinematic",
      brightness: 0.96,
      contrast: 1.18,
      saturation: 0.88,
      exposure: -0.05,
      blur: 0,
      vignette: 0.34,
    },
  },
  vivid: {
    label: "Vivid",
    filter: {
      preset: "vivid",
      brightness: 1.05,
      contrast: 1.14,
      saturation: 1.32,
      exposure: 0.05,
      blur: 0,
      vignette: 0.08,
    },
  },
  noir: {
    label: "Noir",
    filter: {
      preset: "noir",
      brightness: 0.95,
      contrast: 1.32,
      saturation: 0,
      exposure: -0.06,
      blur: 0,
      vignette: 0.42,
    },
  },
  vintage: {
    label: "Vintage",
    filter: {
      preset: "vintage",
      brightness: 1.02,
      contrast: 0.92,
      saturation: 0.78,
      exposure: 0.04,
      blur: 0,
      vignette: 0.28,
    },
  },
  fade: {
    label: "Matte Fade",
    filter: {
      preset: "fade",
      brightness: 1.08,
      contrast: 0.84,
      saturation: 0.86,
      exposure: 0.08,
      blur: 0,
      vignette: 0.1,
    },
  },
};

export const CAPTION_PRESETS: Record<
  CaptionStylePreset,
  { label: string; style: Omit<TextOverlay, "text"> }
> = {
  "bold-pop": {
    label: "Bold Pop",
    style: {
      preset: "bold-pop",
      fontSize: 68,
      fontWeight: 900,
      color: "#FFFFFF",
      strokeColor: "#09090B",
      strokeWidth: 8,
      align: "center",
      animation: "pop",
    },
  },
  minimal: {
    label: "Minimal",
    style: {
      preset: "minimal",
      fontSize: 48,
      fontWeight: 600,
      color: "#FFFFFF",
      align: "center",
      animation: "fade",
    },
  },
  pill: {
    label: "Pill Badge",
    style: {
      preset: "pill",
      fontSize: 46,
      fontWeight: 700,
      color: "#FFFFFF",
      backgroundColor: "rgba(12, 12, 18, 0.82)",
      align: "center",
      animation: "slide-up",
    },
  },
  neon: {
    label: "Neon Glow",
    style: {
      preset: "neon",
      fontSize: 62,
      fontWeight: 800,
      color: "#7CF6FF",
      strokeColor: "#0B1120",
      strokeWidth: 6,
      align: "center",
      animation: "pop",
    },
  },
  editorial: {
    label: "Editorial",
    style: {
      preset: "editorial",
      fontSize: 54,
      fontWeight: 700,
      color: "#F8FAFC",
      backgroundColor: "rgba(9, 9, 11, 0.56)",
      align: "left",
      animation: "fade",
    },
  },
  subtitle: {
    label: "Subtitle",
    style: {
      preset: "subtitle",
      fontSize: 42,
      fontWeight: 600,
      color: "#FFFBEB",
      backgroundColor: "rgba(0, 0, 0, 0.72)",
      strokeColor: "#000000",
      strokeWidth: 2,
      align: "center",
      animation: "none",
    },
  },
};

const DEFAULT_CLIP_COLORS: Record<ClipKind, string> = {
  video: "#3B82F6",
  image: "#0EA5E9",
  audio: "#10B981",
  text: "#F59E0B",
  generator: "#8B5CF6",
};

let fallbackIdCounter = 0;

export function createId(prefix: string): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return `${prefix}-${cryptoObj.randomUUID().slice(0, 8)}`;
  }
  fallbackIdCounter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${fallbackIdCounter}${rand}`;
}

export function roundSec(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function sanitizeFilter(
  base: ClipFilter,
  patch?: Partial<ClipFilter>,
): ClipFilter {
  if (!patch) {
    return { ...base };
  }
  const presetChanged =
    patch.preset !== undefined && patch.preset !== base.preset;
  const seed: ClipFilter = presetChanged
    ? { ...FILTER_PRESETS[patch.preset!].filter }
    : { ...base };
  return {
    preset: patch.preset ?? seed.preset,
    brightness: clamp(patch.brightness ?? seed.brightness, 0.1, 3),
    contrast: clamp(patch.contrast ?? seed.contrast, 0.1, 3),
    saturation: clamp(patch.saturation ?? seed.saturation, 0, 3),
    exposure: clamp(patch.exposure ?? seed.exposure, -1, 1),
    blur: clamp(patch.blur ?? seed.blur, 0, 40),
    vignette: clamp(patch.vignette ?? seed.vignette, 0, 1),
  };
}

function sanitizeTransform(
  base: ClipTransform,
  patch?: Partial<ClipTransform>,
): ClipTransform {
  if (!patch) {
    return { ...base };
  }
  return {
    x: clamp(patch.x ?? base.x, -2, 2),
    y: clamp(patch.y ?? base.y, -2, 2),
    scale: clamp(patch.scale ?? base.scale, 0.05, 10),
    rotation: Number.isFinite(patch.rotation ?? base.rotation)
      ? (patch.rotation ?? base.rotation)
      : 0,
    opacity: clamp(patch.opacity ?? base.opacity, 0, 1),
    fit: patch.fit ?? base.fit,
  };
}

function sanitizeTextOverlay(
  base: TextOverlay | undefined,
  patch: Partial<TextOverlay>,
): TextOverlay {
  const nextPreset: CaptionStylePreset =
    patch.preset ?? base?.preset ?? "bold-pop";
  const presetChanged = base !== undefined && patch.preset !== undefined && patch.preset !== base.preset;
  const seed: Omit<TextOverlay, "text"> =
    base && !presetChanged
      ? base
      : { ...CAPTION_PRESETS[nextPreset].style };

  const result: TextOverlay = {
    text: patch.text ?? base?.text ?? "",
    preset: nextPreset,
    fontSize: clamp(patch.fontSize ?? seed.fontSize, 12, 240),
    fontWeight: clamp(patch.fontWeight ?? seed.fontWeight, 100, 900),
    color: patch.color ?? seed.color,
    align: patch.align ?? seed.align,
    animation: patch.animation ?? seed.animation,
  };

  const bg =
    patch.backgroundColor !== undefined
      ? patch.backgroundColor
      : seed.backgroundColor;
  if (bg) result.backgroundColor = bg;

  const strokeColor =
    patch.strokeColor !== undefined ? patch.strokeColor : seed.strokeColor;
  if (strokeColor) result.strokeColor = strokeColor;

  const strokeWidth =
    patch.strokeWidth !== undefined ? patch.strokeWidth : seed.strokeWidth;
  if (strokeWidth !== undefined && strokeWidth > 0) {
    result.strokeWidth = clamp(strokeWidth, 0, 32);
  }

  const highlightWord =
    patch.highlightWord !== undefined
      ? patch.highlightWord
      : base?.highlightWord;
  if (highlightWord) result.highlightWord = highlightWord;

  const wordTimings =
    patch.wordTimings !== undefined ? patch.wordTimings : base?.wordTimings;
  if (Array.isArray(wordTimings) && wordTimings.length > 0) {
    result.wordTimings = wordTimings
      .filter(
        (w) =>
          w &&
          typeof w.word === "string" &&
          Number.isFinite(w.startSec) &&
          Number.isFinite(w.endSec),
      )
      .map((w) => ({
        word: w.word,
        startSec: roundSec(Math.max(0, w.startSec)),
        endSec: roundSec(Math.max(w.startSec, w.endSec)),
        ...(typeof w.confidence === "number" && Number.isFinite(w.confidence)
          ? { confidence: clamp(w.confidence, 0, 1) }
          : {}),
      }));
  }

  const karaokeMode =
    patch.karaokeMode !== undefined ? patch.karaokeMode : base?.karaokeMode;
  if (karaokeMode !== undefined) {
    result.karaokeMode = Boolean(karaokeMode);
  }

  return result;
}

const VALID_KEYFRAME_PROPS = new Set<KeyframeProperty>([
  "x",
  "y",
  "scale",
  "rotation",
  "opacity",
]);

const VALID_KEYFRAME_EASINGS = new Set<KeyframeEasing>([
  "linear",
  "ease-in",
  "ease-out",
  "ease-in-out",
]);

const VALID_BLEND_MODES = new Set<BlendMode>([
  "source-over",
  "screen",
  "multiply",
  "overlay",
  "lighten",
  "darken",
]);

const VALID_MASK_SHAPES = new Set<ClipMaskShape>([
  "none",
  "rounded",
  "circle",
  "split-v",
  "split-h",
]);

function sanitizeKeyframes(
  keyframes: ClipKeyframe[] | undefined,
  maxDurationSec: number,
): ClipKeyframe[] | undefined {
  if (!Array.isArray(keyframes) || keyframes.length === 0) return undefined;
  const cleaned: ClipKeyframe[] = [];
  for (const kf of keyframes) {
    if (!kf || typeof kf !== "object") continue;
    if (!VALID_KEYFRAME_PROPS.has(kf.property)) continue;
    if (!Number.isFinite(kf.timeSec) || !Number.isFinite(kf.value)) continue;
    const easing: KeyframeEasing = VALID_KEYFRAME_EASINGS.has(kf.easing)
      ? kf.easing
      : "ease-in-out";
    let value = kf.value;
    if (kf.property === "x" || kf.property === "y") value = clamp(value, -2, 2);
    else if (kf.property === "scale") value = clamp(value, 0.05, 10);
    else if (kf.property === "opacity") value = clamp(value, 0, 1);
    cleaned.push({
      id: typeof kf.id === "string" && kf.id.trim() ? kf.id : createId("kf"),
      timeSec: roundSec(clamp(kf.timeSec, 0, Math.max(MIN_CLIP_DURATION_SEC, maxDurationSec))),
      property: kf.property,
      value: Math.round(value * 10000) / 10000,
      easing,
    });
  }
  if (cleaned.length === 0) return undefined;
  cleaned.sort((a, b) => a.timeSec - b.timeSec);
  return cleaned;
}

function sanitizeBlendMode(mode: unknown): BlendMode | undefined {
  if (typeof mode === "string" && VALID_BLEND_MODES.has(mode as BlendMode)) {
    return mode as BlendMode;
  }
  return undefined;
}

function sanitizeMask(mask: ClipMask | undefined): ClipMask | undefined {
  if (!mask || typeof mask !== "object") return undefined;
  const shape: ClipMaskShape = VALID_MASK_SHAPES.has(mask.shape)
    ? mask.shape
    : "none";
  if (shape === "none") return { shape: "none" };
  return {
    shape,
    ...(typeof mask.radius === "number" && Number.isFinite(mask.radius)
      ? { radius: clamp(mask.radius, 0, 1) }
      : {}),
    ...(mask.invert !== undefined ? { invert: Boolean(mask.invert) } : {}),
  };
}

function sanitizeChromaKey(
  cfg: ChromaKeyConfig | undefined,
): ChromaKeyConfig | undefined {
  if (!cfg || typeof cfg !== "object") return undefined;
  return {
    enabled: Boolean(cfg.enabled),
    color:
      typeof cfg.color === "string" && cfg.color.trim()
        ? cfg.color.trim()
        : "#00FF00",
    similarity: clamp(
      typeof cfg.similarity === "number" ? cfg.similarity : 0.35,
      0,
      1,
    ),
    smoothness: clamp(
      typeof cfg.smoothness === "number" ? cfg.smoothness : 0.12,
      0,
      1,
    ),
  };
}

function applyEasing(t: number, easing: KeyframeEasing): number {
  const c = clamp(t, 0, 1);
  switch (easing) {
    case "linear":
      return c;
    case "ease-in":
      return c * c * c;
    case "ease-out":
      return 1 - Math.pow(1 - c, 3);
    case "ease-in-out":
      return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
  }
}

/**
 * Evaluates a clip's animated spatial transform at `localTimeSec` (`0..clip.durationSec`)
 * using per-property eased keyframe interpolation, falling back cleanly to `clip.transform`.
 */
export function evaluateClipTransformAtTime(
  clip: Clip,
  localTimeSec: number,
): ClipTransform {
  const base = clip.transform;
  const keyframes = clip.keyframes;
  if (!keyframes || keyframes.length === 0) {
    return { ...base };
  }

  const tNow = clamp(localTimeSec, 0, Math.max(0, clip.durationSec));
  const result: ClipTransform = { ...base };

  const props: KeyframeProperty[] = ["x", "y", "scale", "rotation", "opacity"];
  for (const prop of props) {
    const list = keyframes
      .filter((kf) => kf.property === prop)
      .sort((a, b) => a.timeSec - b.timeSec);
    if (list.length === 0) continue;

    let val: number;
    if (tNow <= list[0].timeSec) {
      val = list[0].value;
    } else if (tNow >= list[list.length - 1].timeSec) {
      val = list[list.length - 1].value;
    } else {
      val = list[list.length - 1].value;
      for (let i = 0; i < list.length - 1; i += 1) {
        const k0 = list[i];
        const k1 = list[i + 1];
        if (tNow >= k0.timeSec && tNow <= k1.timeSec) {
          const span = k1.timeSec - k0.timeSec;
          if (span <= 1e-6) {
            val = k1.value;
          } else {
            const eased = applyEasing((tNow - k0.timeSec) / span, k1.easing);
            val = k0.value + (k1.value - k0.value) * eased;
          }
          break;
        }
      }
    }

    if (prop === "opacity") {
      result.opacity = clamp(val, 0, 1);
    } else if (prop === "scale") {
      result.scale = clamp(val, 0.05, 10);
    } else if (prop === "x" || prop === "y") {
      result[prop] = clamp(val, -2, 2);
    } else {
      result.rotation = val;
    }
  }

  return result;
}

/**
 * Generates clean, ready-to-apply keyframes for a CapCut-style motion preset.
 */
export function buildMotionPresetKeyframes(
  preset: MotionPresetId,
  durationSec: number,
  baseTransform?: ClipTransform,
): ClipKeyframe[] {
  const base = baseTransform ?? DEFAULT_TRANSFORM;
  const dur = roundSec(Math.max(MIN_CLIP_DURATION_SEC, durationSec));

  switch (preset) {
    case "ken-burns-in":
      return [
        {
          id: createId("kf"),
          timeSec: 0,
          property: "scale",
          value: base.scale,
          easing: "ease-in-out",
        },
        {
          id: createId("kf"),
          timeSec: dur,
          property: "scale",
          value: Math.round(base.scale * 1.16 * 1000) / 1000,
          easing: "ease-in-out",
        },
      ];

    case "ken-burns-out":
      return [
        {
          id: createId("kf"),
          timeSec: 0,
          property: "scale",
          value: Math.round(base.scale * 1.16 * 1000) / 1000,
          easing: "ease-in-out",
        },
        {
          id: createId("kf"),
          timeSec: dur,
          property: "scale",
          value: base.scale,
          easing: "ease-in-out",
        },
      ];

    case "pan-left": {
      const zoomed = Math.round(base.scale * 1.12 * 1000) / 1000;
      return [
        { id: createId("kf"), timeSec: 0, property: "scale", value: zoomed, easing: "linear" },
        { id: createId("kf"), timeSec: dur, property: "scale", value: zoomed, easing: "linear" },
        { id: createId("kf"), timeSec: 0, property: "x", value: roundSec(base.x + 0.08), easing: "ease-in-out" },
        { id: createId("kf"), timeSec: dur, property: "x", value: roundSec(base.x - 0.08), easing: "ease-in-out" },
      ];
    }

    case "pan-right": {
      const zoomed = Math.round(base.scale * 1.12 * 1000) / 1000;
      return [
        { id: createId("kf"), timeSec: 0, property: "scale", value: zoomed, easing: "linear" },
        { id: createId("kf"), timeSec: dur, property: "scale", value: zoomed, easing: "linear" },
        { id: createId("kf"), timeSec: 0, property: "x", value: roundSec(base.x - 0.08), easing: "ease-in-out" },
        { id: createId("kf"), timeSec: dur, property: "x", value: roundSec(base.x + 0.08), easing: "ease-in-out" },
      ];
    }

    case "punch-in": {
      const punchTime = roundSec(Math.min(0.28, dur * 0.25));
      return [
        { id: createId("kf"), timeSec: 0, property: "scale", value: base.scale, easing: "ease-out" },
        {
          id: createId("kf"),
          timeSec: punchTime,
          property: "scale",
          value: Math.round(base.scale * 1.2 * 1000) / 1000,
          easing: "ease-out",
        },
        {
          id: createId("kf"),
          timeSec: dur,
          property: "scale",
          value: Math.round(base.scale * 1.14 * 1000) / 1000,
          easing: "ease-in-out",
        },
      ];
    }

    case "fade-reveal": {
      const revealTime = roundSec(Math.min(0.6, dur * 0.4));
      return [
        { id: createId("kf"), timeSec: 0, property: "opacity", value: 0, easing: "ease-out" },
        { id: createId("kf"), timeSec: revealTime, property: "opacity", value: base.opacity, easing: "ease-out" },
        {
          id: createId("kf"),
          timeSec: 0,
          property: "scale",
          value: Math.round(base.scale * 1.06 * 1000) / 1000,
          easing: "ease-out",
        },
        { id: createId("kf"), timeSec: revealTime, property: "scale", value: base.scale, easing: "ease-out" },
      ];
    }
  }
}

export function createDefaultTracks(): Track[] {
  return [
    {
      id: "track-text",
      name: "Text & Captions",
      type: "text",
      muted: false,
      hidden: false,
      locked: false,
      volume: 1,
    },
    {
      id: "track-overlay",
      name: "Overlay",
      type: "overlay",
      muted: false,
      hidden: false,
      locked: false,
      volume: 1,
    },
    {
      id: "track-video",
      name: "Main Video",
      type: "video",
      muted: false,
      hidden: false,
      locked: false,
      volume: 1,
    },
    {
      id: "track-audio",
      name: "Audio",
      type: "audio",
      muted: false,
      hidden: false,
      locked: false,
      volume: 1,
    },
  ];
}

export function createDefaultProject(opts?: {
  name?: string;
  description?: string;
  aspectRatio?: AspectRatio;
  fps?: number;
  id?: string;
  backgroundColor?: string;
}): VideoProject {
  const aspectRatio: AspectRatio = opts?.aspectRatio ?? "9:16";
  const preset = ASPECT_PRESETS[aspectRatio];
  const fps = clamp(Math.round(opts?.fps ?? 30), 12, 120);
  const now = new Date().toISOString();
  const id = opts?.id ?? createId("proj");
  const name = opts?.name?.trim() || "Untitled Edit";

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id,
    name,
    description: opts?.description,
    aspectRatio,
    width: preset.width,
    height: preset.height,
    fps,
    backgroundColor: opts?.backgroundColor ?? "#09090B",
    durationSec: 0,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    assets: [],
    tracks: createDefaultTracks(),
    clips: [],
    feed: [
      {
        id: createId("evt"),
        timestamp: now,
        actor: "system",
        action: "create_project",
        summary: `Created ${aspectRatio} project "${name}" (${preset.width}×${preset.height} @ ${fps}fps)`,
      },
    ],
    exports: [],
    transcripts: [],
    markers: [],
    pendingExport: null,
  };
}

/**
 * Builds a ready-to-play 8-second 9:16 starter reel using procedural generators,
 * animated captions, transitions, and a rhythmic beat track so first launch
 * immediately showcases live preview and timeline editing.
 */
export function createStarterDemoProject(id?: string): VideoProject {
  const base = createDefaultProject({
    id: id ?? "proj-starter-demo",
    name: "Launch Reel — Demo",
    description:
      "8-second 9:16 starter reel showcasing transitions, animated captions, and color grades.",
    aspectRatio: "9:16",
    fps: 30,
    backgroundColor: "#09090B",
  });

  const now = base.createdAt;
  const clips: Clip[] = [
    {
      id: "clip-scene-1",
      trackId: "track-video",
      kind: "generator",
      name: "Hook Gradient",
      startSec: 0,
      durationSec: 2.6,
      sourceStartSec: 0,
      speed: 1,
      volume: 1,
      muted: false,
      fadeInSec: 0,
      fadeOutSec: 0,
      transform: { ...DEFAULT_TRANSFORM },
      filter: { ...FILTER_PRESETS.vivid.filter },
      transitionOut: { type: "crossfade", durationSec: 0.35 },
      keyframes: [
        {
          id: "kf-demo-1",
          timeSec: 0,
          property: "scale",
          value: 1,
          easing: "ease-in-out",
        },
        {
          id: "kf-demo-2",
          timeSec: 2.6,
          property: "scale",
          value: 1.12,
          easing: "ease-in-out",
        },
      ],
      generator: {
        kind: "gradient",
        colors: ["#0F172A", "#4F46E5", "#EC4899"],
        angle: 135,
        label: "HOOK",
      },
      color: "#6366F1",
    },
    {
      id: "clip-scene-2",
      trackId: "track-video",
      kind: "generator",
      name: "Studio Workflow Card",
      startSec: 2.6,
      durationSec: 2.8,
      sourceStartSec: 0,
      speed: 1,
      volume: 1,
      muted: false,
      fadeInSec: 0,
      fadeOutSec: 0,
      transform: { ...DEFAULT_TRANSFORM },
      filter: { ...FILTER_PRESETS.cinematic.filter },
      transitionIn: { type: "slide-left", durationSec: 0.35 },
      transitionOut: { type: "zoom-in", durationSec: 0.35 },
      generator: {
        kind: "title-card",
        colors: ["#09090B", "#1E293B", "#06B6D4"],
        angle: 160,
        label: "TIMELINE + AGENT CO-EDIT",
      },
      color: "#0EA5E9",
    },
    {
      id: "clip-scene-3",
      trackId: "track-video",
      kind: "generator",
      name: "Export Finale",
      startSec: 5.4,
      durationSec: 2.6,
      sourceStartSec: 0,
      speed: 1,
      volume: 1,
      muted: false,
      fadeInSec: 0,
      fadeOutSec: 0,
      transform: { ...DEFAULT_TRANSFORM },
      filter: { ...FILTER_PRESETS.warm.filter },
      transitionIn: { type: "crossfade", durationSec: 0.35 },
      transitionOut: { type: "fade-black", durationSec: 0.45 },
      generator: {
        kind: "gradient",
        colors: ["#1E1B4B", "#7C3AED", "#F97316"],
        angle: 120,
        label: "READY TO SHIP",
      },
      color: "#8B5CF6",
    },
    {
      id: "clip-overlay-bars",
      trackId: "track-overlay",
      kind: "generator",
      name: "Beat Visualizer",
      startSec: 0.3,
      durationSec: 7.4,
      sourceStartSec: 0,
      speed: 1,
      volume: 1,
      muted: false,
      fadeInSec: 0,
      fadeOutSec: 0,
      transform: {
        x: 0,
        y: 0.38,
        scale: 0.72,
        rotation: 0,
        opacity: 0.5,
        fit: "contain",
      },
      filter: { ...DEFAULT_FILTER },
      generator: {
        kind: "bars",
        colors: ["#38BDF8", "#A855F7", "#F472B6"],
        bpm: 120,
        label: "120 BPM",
      },
      color: "#EC4899",
    },
    {
      id: "clip-caption-1",
      trackId: "track-text",
      kind: "text",
      name: "Caption: Hook",
      startSec: 0.15,
      durationSec: 2.35,
      sourceStartSec: 0,
      speed: 1,
      volume: 1,
      muted: false,
      fadeInSec: 0,
      fadeOutSec: 0,
      transform: { ...DEFAULT_TRANSFORM, y: -0.06 },
      filter: { ...DEFAULT_FILTER },
      text: {
        ...CAPTION_PRESETS["bold-pop"].style,
        text: "EDIT AT AGENT SPEED",
        highlightWord: "AGENT",
        karaokeMode: true,
        wordTimings: [
          { word: "EDIT", startSec: 0.0, endSec: 0.55 },
          { word: "AT", startSec: 0.55, endSec: 0.9 },
          { word: "AGENT", startSec: 0.9, endSec: 1.6 },
          { word: "SPEED", startSec: 1.6, endSec: 2.3 },
        ],
      },
      color: "#F59E0B",
    },
    {
      id: "clip-caption-2",
      trackId: "track-text",
      kind: "text",
      name: "Caption: Workflow",
      startSec: 2.75,
      durationSec: 2.5,
      sourceStartSec: 0,
      speed: 1,
      volume: 1,
      muted: false,
      fadeInSec: 0,
      fadeOutSec: 0,
      transform: { ...DEFAULT_TRANSFORM, y: 0.14 },
      filter: { ...DEFAULT_FILTER },
      text: {
        ...CAPTION_PRESETS.pill.style,
        text: "Cut beats, style captions & grade",
        highlightWord: "beats,",
      },
      color: "#F59E0B",
    },
    {
      id: "clip-caption-3",
      trackId: "track-text",
      kind: "text",
      name: "Caption: Export",
      startSec: 5.5,
      durationSec: 2.3,
      sourceStartSec: 0,
      speed: 1,
      volume: 1,
      muted: false,
      fadeInSec: 0,
      fadeOutSec: 0,
      transform: { ...DEFAULT_TRANSFORM, y: -0.04 },
      filter: { ...DEFAULT_FILTER },
      text: {
        ...CAPTION_PRESETS.neon.style,
        text: "EXPORT MP4 IN ONE CLICK",
        highlightWord: "MP4",
        animation: "bounce",
      },
      color: "#F59E0B",
    },
    {
      id: "clip-audio-beat",
      trackId: "track-audio",
      kind: "generator",
      name: "120 BPM Studio Beat",
      startSec: 0,
      durationSec: 8,
      sourceStartSec: 0,
      speed: 1,
      volume: 0.65,
      muted: false,
      fadeInSec: 0.2,
      fadeOutSec: 0.6,
      transform: { ...DEFAULT_TRANSFORM },
      filter: { ...DEFAULT_FILTER },
      generator: {
        kind: "beat",
        colors: ["#10B981", "#34D399"],
        bpm: 120,
        label: "120 BPM Pulse",
      },
      color: "#10B981",
    },
  ];

  const project: VideoProject = {
    ...base,
    clips,
    durationSec: 8,
    markers: [
      { id: "marker-hook", timeSec: 0, label: "Hook", color: "#22D3EE" },
      { id: "marker-drop", timeSec: 2.6, label: "Beat Drop", color: "#F59E0B" },
      { id: "marker-cta", timeSec: 5.4, label: "Export CTA", color: "#A855F7" },
    ],
    feed: [
      ...base.feed,
      {
        id: createId("evt"),
        timestamp: now,
        actor: "agent",
        action: "apply_edit_plan",
        summary:
          "Assembled 8.0s starter 9:16 reel with 3 scenes, animated captions, beat pulse, and transitions",
        timecodeSec: 0,
      },
    ],
  };

  project.durationSec = recalculateDuration(project);
  return project;
}

export function recalculateDuration(project: VideoProject): number {
  let maxEnd = 0;
  for (const clip of project.clips) {
    const end = clip.startSec + clip.durationSec;
    if (Number.isFinite(end) && end > maxEnd) {
      maxEnd = end;
    }
  }
  return roundSec(maxEnd);
}

function preferredTrackTypeForClip(
  kind: ClipKind,
  generatorKind?: string,
): TrackType {
  if (kind === "text") return "text";
  if (kind === "audio") return "audio";
  if (kind === "generator" && generatorKind === "beat") return "audio";
  return "video";
}

function resolveOrCreateTrack(
  tracks: Track[],
  requestedTrackId: string | undefined,
  preferredType: TrackType,
): Track {
  if (requestedTrackId) {
    const exact = tracks.find((t) => t.id === requestedTrackId);
    if (exact) return exact;
  }

  const byType = tracks.find((t) => t.type === preferredType);
  if (byType) return byType;

  if (preferredType === "video") {
    const overlay = tracks.find((t) => t.type === "overlay");
    if (overlay) return overlay;
  }

  const labelByType: Record<TrackType, string> = {
    text: "Text & Captions",
    overlay: "Overlay",
    video: "Main Video",
    audio: "Audio",
  };
  const created: Track = {
    id: createId(`track-${preferredType}`),
    name: labelByType[preferredType],
    type: preferredType,
    muted: false,
    hidden: false,
    locked: false,
    volume: 1,
  };
  if (preferredType === "text") {
    tracks.unshift(created);
  } else {
    tracks.push(created);
  }
  return created;
}

function summarizeOperations(ops: EditOperation[]): string {
  if (ops.length === 0) return "No changes";
  if (ops.length === 1) {
    const op = ops[0];
    switch (op.op) {
      case "add_clip":
        return `Added ${op.clip.kind} clip "${op.clip.name || op.clip.text?.text || op.clip.kind}" at ${formatTimecode(op.clip.startSec)}`;
      case "update_clip":
        return `Updated clip ${op.clipId}`;
      case "delete_clip":
        return `${op.ripple ? "Ripple-deleted" : "Deleted"} clip ${op.clipId}`;
      case "split_clip":
        return `Split clip ${op.clipId} at ${formatTimecode(op.atSec)}`;
      case "add_track":
        return `Added ${op.track.type} track "${op.track.name}"`;
      case "update_track":
        return `Updated track ${op.trackId}`;
      case "delete_track":
        return `Deleted track ${op.trackId}`;
      case "set_canvas":
        return `Updated canvas settings${op.aspectRatio ? ` (${op.aspectRatio})` : ""}`;
      case "rename_project":
        return `Renamed project to "${op.name.trim()}"`;
      case "add_captions_batch":
        return `Added ${op.captions.length} caption${op.captions.length === 1 ? "" : "s"}`;
      case "add_marker":
        return `Added marker "${op.marker.label}" at ${formatTimecode(op.marker.timeSec)}`;
      case "delete_marker":
        return `Deleted marker ${op.markerId}`;
      case "apply_motion_preset":
        return `Applied ${MOTION_PRESETS[op.preset]?.label ?? op.preset} motion to ${op.clipId}`;
      case "remove_silences":
        return `Removed ${op.silences.length} silence range${op.silences.length === 1 ? "" : "s"} from ${op.clipId}`;
    }
  }

  const counts = new Map<string, number>();
  for (const op of ops) {
    counts.set(op.op, (counts.get(op.op) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [key, count] of counts) {
    parts.push(`${count}× ${key.replace(/_/g, " ")}`);
  }
  return `Applied ${ops.length} edits (${parts.join(", ")})`;
}

export function applyEditOperations(
  project: VideoProject,
  ops: EditOperation[],
  actor: Extract<FeedActor, "agent" | "user">,
  summary?: string,
): { project: VideoProject; createdClipIds: string[]; summary: string } {
  const next: VideoProject = structuredClone(project);
  const createdClipIds: string[] = [];
  let primaryClipId: string | undefined;
  let primaryTimecodeSec: number | undefined;

  for (const op of ops) {
    switch (op.op) {
      case "add_clip": {
        const input = op.clip;
        const trackType = preferredTrackTypeForClip(
          input.kind,
          input.generator?.kind,
        );
        const track = resolveOrCreateTrack(
          next.tracks,
          input.trackId,
          trackType,
        );
        const startSec = roundSec(Math.max(0, input.startSec));
        const durationSec = roundSec(
          Math.max(MIN_CLIP_DURATION_SEC, input.durationSec),
        );
        const sourceStartSec = roundSec(Math.max(0, input.sourceStartSec ?? 0));
        const speed = clamp(input.speed ?? 1, 0.1, 16);
        const volume = clamp(input.volume ?? 1, 0, 2);
        const fadeInSec = roundSec(clamp(input.fadeInSec ?? 0, 0, durationSec));
        const fadeOutSec = roundSec(
          clamp(input.fadeOutSec ?? 0, 0, durationSec),
        );
        const asset = input.assetId
          ? next.assets.find((a) => a.id === input.assetId)
          : undefined;

        const defaultName =
          input.name?.trim() ||
          (input.text?.text
            ? input.text.text.slice(0, 28)
            : input.generator?.label ||
              asset?.name ||
              `${input.kind[0].toUpperCase()}${input.kind.slice(1)} Clip`);

        const clip: Clip = {
          id: input.id ?? createId("clip"),
          trackId: track.id,
          assetId: input.assetId,
          kind: input.kind,
          name: defaultName,
          startSec,
          durationSec,
          sourceStartSec,
          speed,
          volume,
          muted: Boolean(input.muted ?? false),
          fadeInSec,
          fadeOutSec,
          transform: sanitizeTransform(DEFAULT_TRANSFORM, input.transform),
          filter: sanitizeFilter(DEFAULT_FILTER, input.filter),
          color: input.color ?? DEFAULT_CLIP_COLORS[input.kind],
        };

        if (input.transitionIn) {
          clip.transitionIn = {
            type: input.transitionIn.type,
            durationSec: roundSec(
              clamp(input.transitionIn.durationSec, 0, durationSec),
            ),
          };
        }
        if (input.transitionOut) {
          clip.transitionOut = {
            type: input.transitionOut.type,
            durationSec: roundSec(
              clamp(input.transitionOut.durationSec, 0, durationSec),
            ),
          };
        }
        if (input.keyframes) {
          const kf = sanitizeKeyframes(input.keyframes, durationSec);
          if (kf) clip.keyframes = kf;
        }
        const blendMode = sanitizeBlendMode(input.blendMode);
        if (blendMode && blendMode !== "source-over") {
          clip.blendMode = blendMode;
        }
        if (input.mask) {
          const mask = sanitizeMask(input.mask);
          if (mask) clip.mask = mask;
        }
        if (input.chromaKey) {
          const chromaKey = sanitizeChromaKey(input.chromaKey);
          if (chromaKey) clip.chromaKey = chromaKey;
        }
        if (input.duckUnderSpeech !== undefined) {
          clip.duckUnderSpeech = Boolean(input.duckUnderSpeech);
        }
        if (input.kind === "text" || input.text) {
          clip.text = sanitizeTextOverlay(undefined, input.text ?? { text: defaultName });
        }
        if (input.generator) {
          clip.generator = structuredClone(input.generator);
        }

        next.clips.push(clip);
        createdClipIds.push(clip.id);
        primaryClipId ??= clip.id;
        primaryTimecodeSec ??= clip.startSec;
        break;
      }

      case "update_clip": {
        const idx = next.clips.findIndex((c) => c.id === op.clipId);
        if (idx === -1) {
          throw new Error(`Clip not found: ${op.clipId}`);
        }
        const existing = next.clips[idx];
        const patch = op.patch;

        if (patch.trackId !== undefined) {
          const trackExists = next.tracks.some((t) => t.id === patch.trackId);
          if (!trackExists) {
            throw new Error(`Target track not found: ${patch.trackId}`);
          }
          existing.trackId = patch.trackId;
        }
        if (patch.assetId !== undefined) existing.assetId = patch.assetId;
        if (patch.name !== undefined && patch.name.trim()) {
          existing.name = patch.name.trim();
        }
        if (patch.startSec !== undefined) {
          existing.startSec = roundSec(Math.max(0, patch.startSec));
        }
        if (patch.durationSec !== undefined) {
          existing.durationSec = roundSec(
            Math.max(MIN_CLIP_DURATION_SEC, patch.durationSec),
          );
        }
        if (patch.sourceStartSec !== undefined) {
          existing.sourceStartSec = roundSec(Math.max(0, patch.sourceStartSec));
        }
        if (patch.speed !== undefined) {
          existing.speed = clamp(patch.speed, 0.1, 16);
        }
        if (patch.volume !== undefined) {
          existing.volume = clamp(patch.volume, 0, 2);
        }
        if (patch.muted !== undefined) {
          existing.muted = Boolean(patch.muted);
        }
        if (patch.fadeInSec !== undefined) {
          existing.fadeInSec = roundSec(
            clamp(patch.fadeInSec, 0, existing.durationSec),
          );
        } else if (existing.fadeInSec > existing.durationSec) {
          existing.fadeInSec = existing.durationSec;
        }
        if (patch.fadeOutSec !== undefined) {
          existing.fadeOutSec = roundSec(
            clamp(patch.fadeOutSec, 0, existing.durationSec),
          );
        } else if (existing.fadeOutSec > existing.durationSec) {
          existing.fadeOutSec = existing.durationSec;
        }
        if (patch.transform) {
          existing.transform = sanitizeTransform(
            existing.transform,
            patch.transform,
          );
        }
        if (patch.filter) {
          existing.filter = sanitizeFilter(existing.filter, patch.filter);
        }
        if (patch.transitionIn === null) {
          delete existing.transitionIn;
        } else if (patch.transitionIn !== undefined) {
          existing.transitionIn = {
            type: patch.transitionIn.type,
            durationSec: roundSec(
              clamp(patch.transitionIn.durationSec, 0, existing.durationSec),
            ),
          };
        }
        if (patch.transitionOut === null) {
          delete existing.transitionOut;
        } else if (patch.transitionOut !== undefined) {
          existing.transitionOut = {
            type: patch.transitionOut.type,
            durationSec: roundSec(
              clamp(patch.transitionOut.durationSec, 0, existing.durationSec),
            ),
          };
        }
        if (patch.keyframes === null) {
          delete existing.keyframes;
        } else if (patch.keyframes !== undefined) {
          const kf = sanitizeKeyframes(patch.keyframes, existing.durationSec);
          if (kf) existing.keyframes = kf;
          else delete existing.keyframes;
        }
        if (patch.blendMode !== undefined) {
          const bm = sanitizeBlendMode(patch.blendMode);
          if (bm && bm !== "source-over") existing.blendMode = bm;
          else delete existing.blendMode;
        }
        if (patch.mask === null) {
          delete existing.mask;
        } else if (patch.mask !== undefined) {
          const mask = sanitizeMask(patch.mask);
          if (mask && mask.shape !== "none") existing.mask = mask;
          else delete existing.mask;
        }
        if (patch.chromaKey === null) {
          delete existing.chromaKey;
        } else if (patch.chromaKey !== undefined) {
          existing.chromaKey = sanitizeChromaKey(patch.chromaKey);
        }
        if (patch.duckUnderSpeech !== undefined) {
          existing.duckUnderSpeech = Boolean(patch.duckUnderSpeech);
        }
        if (patch.text) {
          existing.text = sanitizeTextOverlay(existing.text, patch.text);
        }
        if (patch.generator) {
          existing.generator = {
            kind: patch.generator.kind ?? existing.generator?.kind ?? "gradient",
            colors:
              patch.generator.colors ??
              existing.generator?.colors ?? ["#0F172A", "#6366F1"],
            label:
              patch.generator.label !== undefined
                ? patch.generator.label
                : existing.generator?.label,
            angle:
              patch.generator.angle !== undefined
                ? patch.generator.angle
                : existing.generator?.angle,
            bpm:
              patch.generator.bpm !== undefined
                ? patch.generator.bpm
                : existing.generator?.bpm,
          };
        }
        if (patch.color !== undefined) {
          existing.color = patch.color;
        }

        primaryClipId ??= existing.id;
        primaryTimecodeSec ??= existing.startSec;
        break;
      }

      case "delete_clip": {
        const idx = next.clips.findIndex((c) => c.id === op.clipId);
        if (idx === -1) {
          throw new Error(`Clip not found: ${op.clipId}`);
        }
        const [removed] = next.clips.splice(idx, 1);
        primaryClipId ??= removed.id;
        primaryTimecodeSec ??= removed.startSec;

        if (op.ripple) {
          for (const clip of next.clips) {
            if (
              clip.trackId === removed.trackId &&
              clip.startSec > removed.startSec
            ) {
              clip.startSec = roundSec(
                Math.max(removed.startSec, clip.startSec - removed.durationSec),
              );
            }
          }
        }
        break;
      }

      case "split_clip": {
        const idx = next.clips.findIndex((c) => c.id === op.clipId);
        if (idx === -1) {
          throw new Error(`Clip not found: ${op.clipId}`);
        }
        const left = next.clips[idx];
        const splitTime = roundSec(op.atSec);
        const clipEnd = roundSec(left.startSec + left.durationSec);

        if (
          splitTime <= left.startSec + MIN_CLIP_DURATION_SEC - 0.001 ||
          splitTime >= clipEnd - MIN_CLIP_DURATION_SEC + 0.001
        ) {
          throw new Error(
            `Split time ${splitTime}s must fall inside clip "${left.name}" (${left.startSec}s..${clipEnd}s) with at least ${MIN_CLIP_DURATION_SEC}s on each side.`,
          );
        }

        const leftDuration = roundSec(splitTime - left.startSec);
        const rightDuration = roundSec(clipEnd - splitTime);

        const right: Clip = {
          ...structuredClone(left),
          id: op.newClipId ?? createId("clip"),
          startSec: splitTime,
          durationSec: rightDuration,
          sourceStartSec: roundSec(
            left.sourceStartSec + leftDuration * left.speed,
          ),
          fadeInSec: 0,
          fadeOutSec: roundSec(Math.min(left.fadeOutSec, rightDuration)),
        };
        delete right.transitionIn;

        left.durationSec = leftDuration;
        left.fadeInSec = roundSec(Math.min(left.fadeInSec, leftDuration));
        left.fadeOutSec = 0;
        delete left.transitionOut;

        if (left.keyframes && left.keyframes.length > 0) {
          const origKeyframes = left.keyframes;
          const leftKfs = origKeyframes.filter((k) => k.timeSec <= leftDuration + 1e-6);
          const rightKfs = origKeyframes
            .filter((k) => k.timeSec >= leftDuration - 1e-6)
            .map((k) => ({
              ...k,
              id: createId("kf"),
              timeSec: roundSec(Math.max(0, k.timeSec - leftDuration)),
            }));
          if (leftKfs.length > 0) left.keyframes = leftKfs;
          else delete left.keyframes;
          if (rightKfs.length > 0) right.keyframes = rightKfs;
          else delete right.keyframes;
        }

        next.clips.splice(idx + 1, 0, right);
        createdClipIds.push(right.id);
        primaryClipId ??= right.id;
        primaryTimecodeSec ??= splitTime;
        break;
      }

      case "add_track": {
        const track: Track = {
          id: op.track.id ?? createId(`track-${op.track.type}`),
          name: op.track.name.trim() || `${op.track.type} track`,
          type: op.track.type,
          muted: Boolean(op.track.muted ?? false),
          hidden: Boolean(op.track.hidden ?? false),
          locked: Boolean(op.track.locked ?? false),
          volume: clamp(op.track.volume ?? 1, 0, 2),
        };
        if (
          op.insertIndex !== undefined &&
          Number.isFinite(op.insertIndex)
        ) {
          const pos = clamp(Math.round(op.insertIndex), 0, next.tracks.length);
          next.tracks.splice(pos, 0, track);
        } else {
          next.tracks.push(track);
        }
        break;
      }

      case "update_track": {
        const track = next.tracks.find((t) => t.id === op.trackId);
        if (!track) {
          throw new Error(`Track not found: ${op.trackId}`);
        }
        if (op.patch.name !== undefined && op.patch.name.trim()) {
          track.name = op.patch.name.trim();
        }
        if (op.patch.muted !== undefined) track.muted = Boolean(op.patch.muted);
        if (op.patch.hidden !== undefined) {
          track.hidden = Boolean(op.patch.hidden);
        }
        if (op.patch.locked !== undefined) {
          track.locked = Boolean(op.patch.locked);
        }
        if (op.patch.volume !== undefined) {
          track.volume = clamp(op.patch.volume, 0, 2);
        }
        break;
      }

      case "delete_track": {
        const idx = next.tracks.findIndex((t) => t.id === op.trackId);
        if (idx === -1) {
          throw new Error(`Track not found: ${op.trackId}`);
        }
        next.tracks.splice(idx, 1);
        next.clips = next.clips.filter((c) => c.trackId !== op.trackId);
        break;
      }

      case "set_canvas": {
        if (op.aspectRatio) {
          next.aspectRatio = op.aspectRatio;
          const preset = ASPECT_PRESETS[op.aspectRatio];
          next.width = op.width ? Math.round(clamp(op.width, 160, 4096)) : preset.width;
          next.height = op.height ? Math.round(clamp(op.height, 160, 4096)) : preset.height;
        } else {
          if (op.width !== undefined) {
            next.width = Math.round(clamp(op.width, 160, 4096));
          }
          if (op.height !== undefined) {
            next.height = Math.round(clamp(op.height, 160, 4096));
          }
        }
        if (op.fps !== undefined) {
          next.fps = Math.round(clamp(op.fps, 12, 120));
        }
        if (op.backgroundColor !== undefined && op.backgroundColor.trim()) {
          next.backgroundColor = op.backgroundColor.trim();
        }
        break;
      }

      case "rename_project": {
        const trimmed = op.name.trim();
        if (!trimmed) {
          throw new Error("Project name cannot be empty.");
        }
        next.name = trimmed;
        if (op.description !== undefined) {
          next.description = op.description;
        }
        break;
      }

      case "add_captions_batch": {
        const track = resolveOrCreateTrack(next.tracks, op.trackId, "text");
        if (op.replaceExisting) {
          next.clips = next.clips.filter((c) => c.trackId !== track.id);
        }

        const batchPreset: CaptionStylePreset = op.preset ?? "bold-pop";
        const batchY = op.y ?? 0.42;

        for (const item of op.captions) {
          const startSec = roundSec(Math.max(0, item.startSec));
          const durationSec = roundSec(
            Math.max(MIN_CLIP_DURATION_SEC, item.durationSec),
          );
          const itemPreset = item.preset ?? batchPreset;
          const baseStyle = CAPTION_PRESETS[itemPreset].style;
          const textOverlay = sanitizeTextOverlay(undefined, {
            ...baseStyle,
            text: item.text,
            preset: itemPreset,
            animation: item.animation ?? op.animation ?? baseStyle.animation,
            color: item.color ?? baseStyle.color,
            fontSize: item.fontSize ?? baseStyle.fontSize,
            highlightWord: item.highlightWord,
            wordTimings: item.wordTimings,
            karaokeMode: item.karaokeMode,
          });

          const clip: Clip = {
            id: item.id ?? createId("clip"),
            trackId: track.id,
            kind: "text",
            name: item.text.slice(0, 28) || "Caption",
            startSec,
            durationSec,
            sourceStartSec: 0,
            speed: 1,
            volume: 1,
            muted: false,
            fadeInSec: 0,
            fadeOutSec: 0,
            transform: sanitizeTransform(DEFAULT_TRANSFORM, {
              x: item.x ?? 0,
              y: item.y ?? batchY,
            }),
            filter: { ...DEFAULT_FILTER },
            text: textOverlay,
            color: DEFAULT_CLIP_COLORS.text,
          };

          next.clips.push(clip);
          createdClipIds.push(clip.id);
          primaryClipId ??= clip.id;
          primaryTimecodeSec ??= clip.startSec;
        }
        break;
      }

      case "add_marker": {
        if (!Array.isArray(next.markers)) next.markers = [];
        const marker: TimelineMarker = {
          id: op.marker.id ?? createId("marker"),
          timeSec: roundSec(Math.max(0, op.marker.timeSec)),
          label: op.marker.label.trim() || "Marker",
          color: op.marker.color?.trim() || "#22D3EE",
        };
        const existingIdx = next.markers.findIndex((m) => m.id === marker.id);
        if (existingIdx >= 0) {
          next.markers[existingIdx] = marker;
        } else {
          next.markers.push(marker);
        }
        next.markers.sort((a, b) => a.timeSec - b.timeSec);
        primaryTimecodeSec ??= marker.timeSec;
        break;
      }

      case "delete_marker": {
        if (!Array.isArray(next.markers)) next.markers = [];
        const idx = next.markers.findIndex((m) => m.id === op.markerId);
        if (idx === -1) {
          throw new Error(`Marker not found: ${op.markerId}`);
        }
        const [removed] = next.markers.splice(idx, 1);
        primaryTimecodeSec ??= removed.timeSec;
        break;
      }

      case "apply_motion_preset": {
        const clip = next.clips.find((c) => c.id === op.clipId);
        if (!clip) {
          throw new Error(`Clip not found: ${op.clipId}`);
        }
        clip.keyframes = buildMotionPresetKeyframes(
          op.preset,
          clip.durationSec,
          clip.transform,
        );
        primaryClipId ??= clip.id;
        primaryTimecodeSec ??= clip.startSec;
        break;
      }

      case "remove_silences": {
        const idx = next.clips.findIndex((c) => c.id === op.clipId);
        if (idx === -1) {
          throw new Error(`Clip not found: ${op.clipId}`);
        }
        const orig = next.clips[idx];
        const padSec = Math.max(0, op.padSec ?? 0.06);
        const ripple = op.ripple !== false;
        const coordSpace = op.coordinateSpace ?? "clip";

        // Convert silence ranges into clip-local cut intervals shrunk by `padSec`.
        const rawCuts: Array<[number, number]> = [];
        for (const s of op.silences) {
          if (!Number.isFinite(s.startSec) || !Number.isFinite(s.endSec)) continue;
          const localStart =
            coordSpace === "source"
              ? (s.startSec - orig.sourceStartSec) / orig.speed
              : s.startSec;
          const localEnd =
            coordSpace === "source"
              ? (s.endSec - orig.sourceStartSec) / orig.speed
              : s.endSec;
          const cutStart = Math.max(0, localStart + padSec);
          const cutEnd = Math.min(orig.durationSec, localEnd - padSec);
          if (cutEnd - cutStart >= MIN_CLIP_DURATION_SEC) {
            rawCuts.push([cutStart, cutEnd]);
          }
        }

        if (rawCuts.length === 0) {
          primaryClipId ??= orig.id;
          primaryTimecodeSec ??= orig.startSec;
          break;
        }

        // Merge overlapping cut intervals.
        rawCuts.sort((a, b) => a[0] - b[0]);
        const mergedCuts: Array<[number, number]> = [rawCuts[0]];
        for (let i = 1; i < rawCuts.length; i += 1) {
          const prev = mergedCuts[mergedCuts.length - 1];
          const cur = rawCuts[i];
          if (cur[0] <= prev[1] + 1e-4) {
            prev[1] = Math.max(prev[1], cur[1]);
          } else {
            mergedCuts.push(cur);
          }
        }

        // Compute kept speech intervals complementing merged cuts.
        const kept: Array<[number, number]> = [];
        let scan = 0;
        for (const [cStart, cEnd] of mergedCuts) {
          if (cStart - scan >= MIN_CLIP_DURATION_SEC) {
            kept.push([scan, cStart]);
          }
          scan = Math.max(scan, cEnd);
        }
        if (orig.durationSec - scan >= MIN_CLIP_DURATION_SEC) {
          kept.push([scan, orig.durationSec]);
        }

        if (kept.length === 0) {
          // Never destroy an entire clip if silences spanned 100% of it.
          primaryClipId ??= orig.id;
          primaryTimecodeSec ??= orig.startSec;
          break;
        }

        const newSegments: Clip[] = [];
        let cursor = orig.startSec;
        let totalKeptSec = 0;

        kept.forEach(([kStart, kEnd], segIdx) => {
          const segDur = roundSec(Math.max(MIN_CLIP_DURATION_SEC, kEnd - kStart));
          const isFirst = segIdx === 0;
          const isLast = segIdx === kept.length - 1;
          const seg: Clip = {
            ...structuredClone(orig),
            id: isFirst ? orig.id : createId("clip"),
            startSec: ripple ? roundSec(cursor) : roundSec(orig.startSec + kStart),
            durationSec: segDur,
            sourceStartSec: roundSec(orig.sourceStartSec + kStart * orig.speed),
            fadeInSec: isFirst ? roundSec(Math.min(orig.fadeInSec, segDur)) : 0,
            fadeOutSec: isLast ? roundSec(Math.min(orig.fadeOutSec, segDur)) : 0,
          };
          if (!isFirst) {
            delete seg.transitionIn;
            createdClipIds.push(seg.id);
          }
          if (!isLast) {
            delete seg.transitionOut;
          }
          if (orig.keyframes && orig.keyframes.length > 0) {
            const segKfs = orig.keyframes
              .filter((k) => k.timeSec >= kStart - 1e-6 && k.timeSec <= kEnd + 1e-6)
              .map((k) => ({
                ...k,
                id: isFirst ? k.id : createId("kf"),
                timeSec: roundSec(clamp(k.timeSec - kStart, 0, segDur)),
              }));
            if (segKfs.length > 0) seg.keyframes = segKfs;
            else delete seg.keyframes;
          }

          newSegments.push(seg);
          cursor += segDur;
          totalKeptSec += segDur;
        });

        const removedSec = Math.max(0, roundSec(orig.durationSec - totalKeptSec));
        const origEnd = roundSec(orig.startSec + orig.durationSec);
        next.clips.splice(idx, 1, ...newSegments);

        if (ripple && removedSec > 0) {
          const newIdSet = new Set(newSegments.map((s) => s.id));
          for (const clip of next.clips) {
            if (
              clip.trackId === orig.trackId &&
              !newIdSet.has(clip.id) &&
              clip.startSec >= origEnd - 0.001
            ) {
              clip.startSec = roundSec(
                Math.max(orig.startSec + totalKeptSec, clip.startSec - removedSec),
              );
            }
          }
        }

        primaryClipId ??= orig.id;
        primaryTimecodeSec ??= orig.startSec;
        break;
      }
    }
  }

  const now = new Date().toISOString();
  const resolvedSummary = summary?.trim() || summarizeOperations(ops);
  const action = ops.length === 1 ? ops[0].op : "apply_edit_plan";

  next.durationSec = recalculateDuration(next);
  next.revision = project.revision + 1;
  next.updatedAt = now;

  const event: FeedEvent = {
    id: createId("evt"),
    timestamp: now,
    actor,
    action,
    summary: resolvedSummary,
    ...(primaryTimecodeSec !== undefined
      ? { timecodeSec: primaryTimecodeSec }
      : {}),
    ...(primaryClipId !== undefined ? { clipId: primaryClipId } : {}),
  };

  next.feed.push(event);
  if (next.feed.length > MAX_FEED_EVENTS) {
    next.feed = next.feed.slice(next.feed.length - MAX_FEED_EVENTS);
  }

  return {
    project: next,
    createdClipIds,
    summary: resolvedSummary,
  };
}

export function splitClipInProject(
  project: VideoProject,
  clipId: string,
  atSec: number,
  actor: Extract<FeedActor, "agent" | "user"> = "user",
): { project: VideoProject; createdClipId: string; summary: string } {
  const result = applyEditOperations(
    project,
    [{ op: "split_clip", clipId, atSec }],
    actor,
  );
  return {
    project: result.project,
    createdClipId: result.createdClipIds[0],
    summary: result.summary,
  };
}

export function deleteClipInProject(
  project: VideoProject,
  clipId: string,
  ripple = false,
  actor: Extract<FeedActor, "agent" | "user"> = "user",
): { project: VideoProject; summary: string } {
  const result = applyEditOperations(
    project,
    [{ op: "delete_clip", clipId, ripple }],
    actor,
  );
  return {
    project: result.project,
    summary: result.summary,
  };
}

export function summarizeProject(project: VideoProject): ProjectSummary {
  const lastEvent = project.feed[project.feed.length - 1];
  return {
    id: project.id,
    name: project.name,
    aspectRatio: project.aspectRatio,
    width: project.width,
    height: project.height,
    fps: project.fps,
    durationSec: project.durationSec,
    clipCount: project.clips.length,
    assetCount: project.assets.length,
    exportCount: project.exports.length,
    revision: project.revision,
    updatedAt: project.updatedAt,
    ...(lastEvent ? { lastEventSummary: lastEvent.summary } : {}),
  };
}

export function formatTimecode(sec: number, fps = 30): string {
  const safeSec = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  const safeFps = clamp(Math.round(fps || 30), 1, 120);
  const totalFrames = Math.floor(safeSec * safeFps + 1e-6);
  const frames = totalFrames % safeFps;
  const totalSeconds = Math.floor(totalFrames / safeFps);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);

  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}:${pad(frames)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}:${pad(frames)}`;
}

export function formatDurationShort(sec: number): string {
  const safeSec = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  const mins = Math.floor(safeSec / 60);
  const rem = safeSec - mins * 60;
  if (mins > 0) {
    return `${mins}:${String(Math.floor(rem)).padStart(2, "0")}`;
  }
  return `${rem.toFixed(1)}s`;
}

export interface ActiveClipLayer {
  track: Track;
  trackIndex: number;
  clip: Clip;
  /** Elapsed time inside the clip in timeline seconds (0..clip.durationSec). */
  localTimeSec: number;
  /** Corresponding media source timestamp in seconds (accounts for speed). */
  sourceTimeSec: number;
}

/**
 * Returns active clips at `timeSec` ordered bottom-to-top for Canvas2D painting
 * (tracks with larger index render underneath tracks with smaller index).
 */
export function getActiveVisualClipsAtTime(
  project: VideoProject,
  timeSec: number,
): ActiveClipLayer[] {
  const trackMap = new Map<string, { track: Track; index: number }>();
  project.tracks.forEach((track, index) => {
    trackMap.set(track.id, { track, index });
  });

  const active: ActiveClipLayer[] = [];
  for (const clip of project.clips) {
    if (clip.kind === "audio") continue;
    const entry = trackMap.get(clip.trackId);
    if (!entry) continue;
    if (entry.track.hidden || entry.track.type === "audio") continue;
    if (
      timeSec >= clip.startSec - 1e-6 &&
      timeSec < clip.startSec + clip.durationSec - 1e-6
    ) {
      const localTimeSec = Math.max(0, timeSec - clip.startSec);
      active.push({
        track: entry.track,
        trackIndex: entry.index,
        clip,
        localTimeSec,
        sourceTimeSec: clip.sourceStartSec + localTimeSec * clip.speed,
      });
    }
  }

  // Higher trackIndex = lower layer (painted first); tie-break by clip startSec.
  active.sort((a, b) => {
    if (b.trackIndex !== a.trackIndex) return b.trackIndex - a.trackIndex;
    return a.clip.startSec - b.clip.startSec;
  });

  return active;
}

const VALID_ASPECT_RATIOS = new Set<AspectRatio>(["9:16", "16:9", "1:1", "4:5"]);

/**
 * Upgrades v1/v2 (or partial/legacy) persisted project JSON into the canonical
 * current schema (`schemaVersion: 3`) without mutating the input.
 */
export function migrateProject(raw: unknown): VideoProject {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid project payload: expected an object.");
  }

  const input = structuredClone(raw) as Record<string, unknown>;
  const now = new Date().toISOString();

  const rawAspect = typeof input.aspectRatio === "string" ? input.aspectRatio : "9:16";
  const aspectRatio: AspectRatio = VALID_ASPECT_RATIOS.has(rawAspect as AspectRatio)
    ? (rawAspect as AspectRatio)
    : "9:16";
  const aspectPreset = ASPECT_PRESETS[aspectRatio];

  const width =
    typeof input.width === "number" && Number.isFinite(input.width)
      ? Math.round(clamp(input.width, 160, 4096))
      : aspectPreset.width;
  const height =
    typeof input.height === "number" && Number.isFinite(input.height)
      ? Math.round(clamp(input.height, 160, 4096))
      : aspectPreset.height;
  const fps =
    typeof input.fps === "number" && Number.isFinite(input.fps)
      ? Math.round(clamp(input.fps, 12, 120))
      : 30;

  const rawTracks = Array.isArray(input.tracks)
    ? (input.tracks as Track[]).filter(
        (t) => t && typeof t === "object" && typeof t.id === "string",
      )
    : [];
  const tracks: Track[] =
    rawTracks.length > 0
      ? rawTracks.map((t) => ({
          id: t.id,
          name: typeof t.name === "string" && t.name.trim() ? t.name : t.id,
          type:
            t.type === "video" ||
            t.type === "overlay" ||
            t.type === "text" ||
            t.type === "audio"
              ? t.type
              : "video",
          muted: Boolean(t.muted),
          hidden: Boolean(t.hidden),
          locked: Boolean(t.locked),
          volume: clamp(typeof t.volume === "number" ? t.volume : 1, 0, 2),
        }))
      : createDefaultTracks();

  const rawClips = Array.isArray(input.clips)
    ? (input.clips as Clip[]).filter(
        (c) => c && typeof c === "object" && typeof c.id === "string",
      )
    : [];
  const clips: Clip[] = rawClips.map((c) => {
    const durationSec = roundSec(
      Math.max(
        MIN_CLIP_DURATION_SEC,
        typeof c.durationSec === "number" ? c.durationSec : 1,
      ),
    );
    const kind: ClipKind =
      c.kind === "video" ||
      c.kind === "image" ||
      c.kind === "audio" ||
      c.kind === "text" ||
      c.kind === "generator"
        ? c.kind
        : "video";

    const migrated: Clip = {
      id: c.id,
      trackId:
        typeof c.trackId === "string" && c.trackId
          ? c.trackId
          : tracks[0].id,
      ...(typeof c.assetId === "string" ? { assetId: c.assetId } : {}),
      kind,
      name: typeof c.name === "string" && c.name.trim() ? c.name : "Clip",
      startSec: roundSec(Math.max(0, typeof c.startSec === "number" ? c.startSec : 0)),
      durationSec,
      sourceStartSec: roundSec(
        Math.max(0, typeof c.sourceStartSec === "number" ? c.sourceStartSec : 0),
      ),
      speed: clamp(typeof c.speed === "number" ? c.speed : 1, 0.1, 16),
      volume: clamp(typeof c.volume === "number" ? c.volume : 1, 0, 2),
      muted: Boolean(c.muted),
      fadeInSec: roundSec(
        clamp(typeof c.fadeInSec === "number" ? c.fadeInSec : 0, 0, durationSec),
      ),
      fadeOutSec: roundSec(
        clamp(typeof c.fadeOutSec === "number" ? c.fadeOutSec : 0, 0, durationSec),
      ),
      transform: sanitizeTransform(
        DEFAULT_TRANSFORM,
        c.transform as Partial<ClipTransform> | undefined,
      ),
      filter: sanitizeFilter(
        DEFAULT_FILTER,
        c.filter as Partial<ClipFilter> | undefined,
      ),
      color: typeof c.color === "string" ? c.color : DEFAULT_CLIP_COLORS[kind],
    };

    if (c.transitionIn && typeof c.transitionIn === "object") {
      migrated.transitionIn = {
        type: c.transitionIn.type,
        durationSec: roundSec(
          clamp(c.transitionIn.durationSec ?? 0, 0, durationSec),
        ),
      };
    }
    if (c.transitionOut && typeof c.transitionOut === "object") {
      migrated.transitionOut = {
        type: c.transitionOut.type,
        durationSec: roundSec(
          clamp(c.transitionOut.durationSec ?? 0, 0, durationSec),
        ),
      };
    }
    if (Array.isArray(c.keyframes)) {
      const kf = sanitizeKeyframes(c.keyframes, durationSec);
      if (kf) migrated.keyframes = kf;
    }
    const blendMode = sanitizeBlendMode(c.blendMode);
    if (blendMode && blendMode !== "source-over") {
      migrated.blendMode = blendMode;
    }
    if (c.mask && typeof c.mask === "object") {
      const mask = sanitizeMask(c.mask);
      if (mask && mask.shape !== "none") migrated.mask = mask;
    }
    if (c.chromaKey && typeof c.chromaKey === "object") {
      migrated.chromaKey = sanitizeChromaKey(c.chromaKey);
    }
    if (c.duckUnderSpeech !== undefined) {
      migrated.duckUnderSpeech = Boolean(c.duckUnderSpeech);
    }
    if (c.text && typeof c.text === "object") {
      migrated.text = sanitizeTextOverlay(undefined, c.text);
    }
    if (c.generator && typeof c.generator === "object") {
      migrated.generator = structuredClone(c.generator);
    }
    return migrated;
  });

  const assets: MediaAsset[] = Array.isArray(input.assets)
    ? (input.assets as MediaAsset[])
    : [];
  const feed: FeedEvent[] = Array.isArray(input.feed)
    ? (input.feed as FeedEvent[]).slice(-MAX_FEED_EVENTS)
    : [];
  const exportsList: ExportRecord[] = Array.isArray(input.exports)
    ? (input.exports as ExportRecord[])
    : [];
  const transcripts: TranscriptRecord[] = Array.isArray(input.transcripts)
    ? (input.transcripts as TranscriptRecord[])
    : [];
  const markers: TimelineMarker[] = Array.isArray(input.markers)
    ? (input.markers as TimelineMarker[])
        .filter(
          (m) =>
            m &&
            typeof m === "object" &&
            typeof m.timeSec === "number" &&
            Number.isFinite(m.timeSec),
        )
        .map((m) => ({
          id: typeof m.id === "string" && m.id.trim() ? m.id : createId("marker"),
          timeSec: roundSec(Math.max(0, m.timeSec)),
          label: typeof m.label === "string" && m.label.trim() ? m.label.trim() : "Marker",
          color: typeof m.color === "string" && m.color.trim() ? m.color.trim() : "#22D3EE",
        }))
        .sort((a, b) => a.timeSec - b.timeSec)
    : [];

  const project: VideoProject = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id:
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : createId("proj"),
    name:
      typeof input.name === "string" && input.name.trim()
        ? input.name.trim()
        : "Untitled Edit",
    ...(typeof input.description === "string"
      ? { description: input.description }
      : {}),
    aspectRatio,
    width,
    height,
    fps,
    backgroundColor:
      typeof input.backgroundColor === "string" && input.backgroundColor.trim()
        ? input.backgroundColor.trim()
        : "#09090B",
    durationSec: 0,
    revision:
      typeof input.revision === "number" && Number.isFinite(input.revision)
        ? Math.max(1, Math.round(input.revision))
        : 1,
    createdAt: typeof input.createdAt === "string" ? input.createdAt : now,
    updatedAt: typeof input.updatedAt === "string" ? input.updatedAt : now,
    assets,
    tracks,
    clips,
    feed,
    exports: exportsList,
    transcripts,
    markers,
    pendingExport:
      input.pendingExport && typeof input.pendingExport === "object"
        ? (input.pendingExport as VideoProject["pendingExport"])
        : null,
  };

  project.durationSec = recalculateDuration(project);
  return project;
}

export interface GenerateCaptionsOptions {
  trackId?: string;
  /** Timeline offset added to every transcript timestamp (e.g. clip.startSec). */
  offsetSec?: number;
  preset?: CaptionStylePreset;
  animation?: TextAnimation;
  /** Maximum words per caption card (default 4, clamped 1..12). */
  maxWordsPerCaption?: number;
  /** Normalized vertical offset in [-1, 1] (default 0.42 for 9:16 safe lower-middle). */
  yPosition?: number;
  /** When true, clears existing captions on the target text track first. */
  replaceExisting?: boolean;
}

const HIGHLIGHT_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "but",
  "by",
  "for",
  "from",
  "had",
  "has",
  "have",
  "he",
  "her",
  "here",
  "him",
  "his",
  "how",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "like",
  "me",
  "my",
  "no",
  "not",
  "now",
  "of",
  "on",
  "or",
  "our",
  "out",
  "so",
  "some",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "to",
  "too",
  "up",
  "us",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

function pickHighlightWord(words: string[]): string | undefined {
  let best: string | undefined;
  let bestScore = 0;

  for (const raw of words) {
    const cleaned = raw.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
    if (cleaned.length < 3) continue;
    const lower = cleaned.toLowerCase();
    if (HIGHLIGHT_STOPWORDS.has(lower)) continue;
    const hasDigitOrCaps = /[0-9]/.test(cleaned) || /^[A-Z]{2,}$/.test(cleaned);
    const score = cleaned.length + (hasDigitOrCaps ? 4 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = cleaned;
    }
  }
  return best;
}

/**
 * Converts a word-timed or segment-timed `TranscriptRecord` into punchy 3–6 word
 * CapCut-style caption `EditOperation`s with automatic `highlightWord` selection.
 */
export function generateCaptionsFromTranscript(
  transcript: TranscriptRecord,
  opts?: GenerateCaptionsOptions,
): EditOperation[] {
  const offsetSec = Number.isFinite(opts?.offsetSec) ? (opts?.offsetSec ?? 0) : 0;
  const maxWords = Math.round(clamp(opts?.maxWordsPerCaption ?? 4, 1, 12));
  const preset: CaptionStylePreset = opts?.preset ?? "bold-pop";
  const animation: TextAnimation =
    opts?.animation ?? CAPTION_PRESETS[preset].style.animation;
  const yPos = clamp(opts?.yPosition ?? 0.42, -0.9, 0.9);

  const captions: CaptionBatchItem[] = [];

  const pushChunk = (
    words: string[],
    startSec: number,
    endSec: number,
    sourceWords?: TranscriptWord[],
  ) => {
    const text = words.join(" ").trim();
    if (!text) return;
    const clampedStart = roundSec(Math.max(0, startSec + offsetSec));
    const clampedEnd = roundSec(
      Math.max(clampedStart + MIN_CLIP_DURATION_SEC, endSec + offsetSec),
    );
    const durationSec = roundSec(
      Math.max(MIN_CLIP_DURATION_SEC, clampedEnd - clampedStart),
    );
    const highlightWord = pickHighlightWord(words);

    let relativeWordTimings: TranscriptWord[] | undefined;
    if (sourceWords && sourceWords.length > 0) {
      relativeWordTimings = sourceWords.map((w) => {
        const relStart = roundSec(Math.max(0, w.startSec + offsetSec - clampedStart));
        const relEnd = roundSec(
          Math.max(relStart + 0.02, Math.min(durationSec, w.endSec + offsetSec - clampedStart)),
        );
        return {
          word: w.word,
          startSec: relStart,
          endSec: relEnd,
          ...(w.confidence !== undefined ? { confidence: w.confidence } : {}),
        };
      });
    }

    captions.push({
      text,
      startSec: clampedStart,
      durationSec,
      preset,
      animation,
      y: yPos,
      ...(highlightWord ? { highlightWord } : {}),
      ...(relativeWordTimings
        ? { wordTimings: relativeWordTimings, karaokeMode: true }
        : {}),
    });
  };

  for (const seg of transcript.segments) {
    if (seg.words && seg.words.length > 0) {
      let bucket: typeof seg.words = [];
      for (let i = 0; i < seg.words.length; i += 1) {
        const w = seg.words[i];
        const prev = bucket[bucket.length - 1];
        const pauseGap = prev ? w.startSec - prev.endSec : 0;

        if (bucket.length > 0 && (bucket.length >= maxWords || pauseGap > 0.55)) {
          pushChunk(
            bucket.map((item) => item.word),
            bucket[0].startSec,
            bucket[bucket.length - 1].endSec,
            bucket,
          );
          bucket = [];
        }

        bucket.push(w);

        const endsSentence = /[.!?]$/.test(w.word.trim());
        if (endsSentence && bucket.length >= Math.min(2, maxWords)) {
          pushChunk(
            bucket.map((item) => item.word),
            bucket[0].startSec,
            bucket[bucket.length - 1].endSec,
            bucket,
          );
          bucket = [];
        }
      }

      if (bucket.length > 0) {
        pushChunk(
          bucket.map((item) => item.word),
          bucket[0].startSec,
          bucket[bucket.length - 1].endSec,
          bucket,
        );
      }
    } else {
      const tokens = seg.text.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      const segDur = Math.max(MIN_CLIP_DURATION_SEC, seg.endSec - seg.startSec);
      const chunks: string[][] = [];
      for (let i = 0; i < tokens.length; i += maxWords) {
        chunks.push(tokens.slice(i, i + maxWords));
      }
      const totalChars = Math.max(
        1,
        chunks.reduce((sum, ch) => sum + ch.join(" ").length, 0),
      );
      let cursor = seg.startSec;
      for (let i = 0; i < chunks.length; i += 1) {
        const weight = Math.max(1, chunks[i].join(" ").length) / totalChars;
        const dur =
          i === chunks.length - 1
            ? Math.max(MIN_CLIP_DURATION_SEC, seg.endSec - cursor)
            : Math.max(MIN_CLIP_DURATION_SEC, segDur * weight);
        pushChunk(chunks[i], cursor, cursor + dur);
        cursor += dur;
      }
    }
  }

  // Fallback when transcript has flat `text` but no segments.
  if (captions.length === 0 && transcript.text.trim()) {
    const tokens = transcript.text.trim().split(/\s+/).filter(Boolean);
    const totalDur = Math.max(1, transcript.durationSec || tokens.length * 0.4);
    const chunks: string[][] = [];
    for (let i = 0; i < tokens.length; i += maxWords) {
      chunks.push(tokens.slice(i, i + maxWords));
    }
    const perChunk = totalDur / Math.max(1, chunks.length);
    chunks.forEach((ch, idx) => {
      pushChunk(ch, idx * perChunk, (idx + 1) * perChunk);
    });
  }

  if (captions.length === 0) return [];

  return [
    {
      op: "add_captions_batch",
      ...(opts?.trackId ? { trackId: opts.trackId } : {}),
      preset,
      animation,
      y: yPos,
      ...(opts?.replaceExisting ? { replaceExisting: true } : {}),
      captions,
    },
  ];
}
