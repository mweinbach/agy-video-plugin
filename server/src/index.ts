import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  createId,
  formatDurationShort,
  formatTimecode,
  generateCaptionsFromTranscript,
  roundSec,
  summarizeProject,
} from "../../shared/timeline.js";
import type {
  CaptionStylePreset,
  EditOperation,
  EditorBridgePayload,
  ExportFormat,
  SilenceRange,
  TextAnimation,
  TranscriptionBackend,
  TranscriptRecord,
  TranscriptSegment,
  VideoProject,
  WhisperModelId,
} from "../../shared/types.js";
import { detectSilencesInWavFile } from "./audioAnalysis.js";
import { startMediaHttpServer } from "./mediaHttp.js";
import { ModelManager, type ManagedRuntimeName } from "./modelManager.js";
import { ProjectStore } from "./projectStore.js";
import { transcribeAudioFile } from "./transcription.js";

const PLUGIN_NAME = "agy-video-plugin";
const PLUGIN_VERSION = "0.1.0";
const APP_URI = `ui://${PLUGIN_NAME}/app.html`;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTML_PATH = path.resolve(__dirname, "../dist/index.html");

const MAX_CHUNKED_UPLOAD_BYTES = 512 * 1024 * 1024;
const CHUNK_SESSION_TTL_MS = 15 * 60 * 1000;

function parseDataDirArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
  }
  return process.env.PLUGIN_DATA;
}

async function loadAppHtml(): Promise<string> {
  const htmlPath = process.env.AGY_VIDEO_APP_HTML || DEFAULT_HTML_PATH;
  return readFile(htmlPath, "utf-8");
}

// ---------------------------------------------------------------------------
// Shared Zod Schemas (aligned strictly with shared/types.ts)
// ---------------------------------------------------------------------------

const aspectRatioSchema = z.enum(["9:16", "16:9", "1:1", "4:5"]);
const trackTypeSchema = z.enum(["video", "overlay", "text", "audio"]);
const filterPresetSchema = z.enum([
  "none",
  "warm",
  "cool",
  "cinematic",
  "vivid",
  "noir",
  "vintage",
  "fade",
]);
const clipFitSchema = z.enum(["cover", "contain", "fill"]);
const transitionTypeSchema = z.enum([
  "none",
  "crossfade",
  "fade-black",
  "slide-left",
  "slide-up",
  "zoom-in",
  "wipe",
]);
const captionStylePresetSchema = z.enum([
  "bold-pop",
  "minimal",
  "pill",
  "neon",
  "editorial",
  "subtitle",
]);
const textAnimationSchema = z.enum([
  "none",
  "pop",
  "fade",
  "slide-up",
  "typewriter",
  "bounce",
]);
const textAlignSchema = z.enum(["left", "center", "right"]);
const generatorKindSchema = z.enum([
  "gradient",
  "solid",
  "title-card",
  "bars",
  "beat",
]);
const clipKindSchema = z.enum(["video", "image", "audio", "text", "generator"]);
const exportFormatSchema = z.enum(["mp4", "webm"]);
const exportQualitySchema = z.enum(["draft", "standard", "high"]);
const transcriptionBackendSchema = z.enum([
  "coreai-cohere",
  "winml-onnx",
  "local-whisper",
  "native-os",
  "web-speech",
  "openai-whisper",
]);
const whisperModelIdSchema = z.enum([
  "cohere-nano-coreai-lut",
  "cohere-2b-coreai-lut",
  "winml-whisper-tiny-en",
  "winml-whisper-base-en",
  "winml-whisper-small-en",
  "winml-whisper-turbo",
  "whisper-tiny.en",
  "whisper-base.en",
  "whisper-small.en",
  "whisper-tiny",
]);
const managedRuntimeSchema = z.enum([
  "cohere-transcribe",
  "winml-transcribe",
  "whisper-cli",
]);

const keyframePropertySchema = z.enum([
  "x",
  "y",
  "scale",
  "rotation",
  "opacity",
]);
const keyframeEasingSchema = z.enum([
  "linear",
  "ease-in",
  "ease-out",
  "ease-in-out",
]);
const clipKeyframeSchema = z.object({
  id: z.string().min(1),
  timeSec: z.number().min(0),
  property: keyframePropertySchema,
  value: z.number(),
  easing: keyframeEasingSchema,
});
const motionPresetIdSchema = z.enum([
  "ken-burns-in",
  "ken-burns-out",
  "pan-left",
  "pan-right",
  "punch-in",
  "fade-reveal",
]);
const blendModeSchema = z.enum([
  "source-over",
  "screen",
  "multiply",
  "overlay",
  "lighten",
  "darken",
]);
const clipMaskShapeSchema = z.enum([
  "none",
  "rounded",
  "circle",
  "split-v",
  "split-h",
]);
const clipMaskSchema = z.object({
  shape: clipMaskShapeSchema,
  radius: z.number().min(0).max(1).optional(),
  invert: z.boolean().optional(),
});
const chromaKeyConfigSchema = z.object({
  enabled: z.boolean(),
  color: z.string().min(1),
  similarity: z.number().min(0).max(1),
  smoothness: z.number().min(0).max(1),
});
const silenceRangeSchema = z.object({
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  durationSec: z.number().min(0),
  avgDb: z.number(),
});

const transcriptWordSchema = z.object({
  word: z.string(),
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  confidence: z.number().optional(),
});

const transcriptSegmentSchema = z.object({
  id: z.string().min(1),
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  text: z.string(),
  words: z.array(transcriptWordSchema),
});

const transcriptRecordSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().optional(),
  assetId: z.string().optional(),
  clipId: z.string().optional(),
  sourceName: z.string().min(1),
  language: z.string().default("en"),
  backend: transcriptionBackendSchema,
  modelId: whisperModelIdSchema.optional(),
  durationSec: z.number().min(0),
  text: z.string(),
  segments: z.array(transcriptSegmentSchema),
  createdAt: z.string().optional(),
});

const clipTransformPatchSchema = z.object({
  x: z.number().optional(),
  y: z.number().optional(),
  scale: z.number().optional(),
  rotation: z.number().optional(),
  opacity: z.number().optional(),
  fit: clipFitSchema.optional(),
});

const clipFilterPatchSchema = z.object({
  preset: filterPresetSchema.optional(),
  brightness: z.number().optional(),
  contrast: z.number().optional(),
  saturation: z.number().optional(),
  exposure: z.number().optional(),
  blur: z.number().optional(),
  vignette: z.number().optional(),
});

const transitionSpecSchema = z.object({
  type: transitionTypeSchema,
  durationSec: z.number().min(0),
});

const textOverlayPatchSchema = z.object({
  text: z.string().optional(),
  preset: captionStylePresetSchema.optional(),
  fontSize: z.number().optional(),
  fontWeight: z.number().optional(),
  color: z.string().optional(),
  backgroundColor: z.string().optional(),
  strokeColor: z.string().optional(),
  strokeWidth: z.number().optional(),
  align: textAlignSchema.optional(),
  animation: textAnimationSchema.optional(),
  highlightWord: z.string().optional(),
  wordTimings: z.array(transcriptWordSchema).optional(),
  karaokeMode: z.boolean().optional(),
});

const textOverlayInputSchema = textOverlayPatchSchema.extend({
  text: z.string(),
});

const generatorConfigSchema = z.object({
  kind: generatorKindSchema,
  colors: z.array(z.string()).min(1),
  label: z.string().optional(),
  angle: z.number().optional(),
  bpm: z.number().optional(),
});

const generatorConfigPatchSchema = z.object({
  kind: generatorKindSchema.optional(),
  colors: z.array(z.string()).min(1).optional(),
  label: z.string().optional(),
  angle: z.number().optional(),
  bpm: z.number().optional(),
});

const addClipInputSchema = z.object({
  id: z.string().optional(),
  trackId: z.string().optional(),
  assetId: z.string().optional(),
  kind: clipKindSchema,
  name: z.string().optional(),
  startSec: z.number().min(0),
  durationSec: z.number().positive(),
  sourceStartSec: z.number().min(0).optional(),
  speed: z.number().positive().optional(),
  volume: z.number().min(0).max(2).optional(),
  muted: z.boolean().optional(),
  fadeInSec: z.number().min(0).optional(),
  fadeOutSec: z.number().min(0).optional(),
  transform: clipTransformPatchSchema.optional(),
  filter: clipFilterPatchSchema.optional(),
  transitionIn: transitionSpecSchema.optional(),
  transitionOut: transitionSpecSchema.optional(),
  keyframes: z.array(clipKeyframeSchema).optional(),
  blendMode: blendModeSchema.optional(),
  mask: clipMaskSchema.optional(),
  chromaKey: chromaKeyConfigSchema.optional(),
  duckUnderSpeech: z.boolean().optional(),
  text: textOverlayInputSchema.optional(),
  generator: generatorConfigSchema.optional(),
  color: z.string().optional(),
});

const updateClipPatchSchema = z.object({
  trackId: z.string().optional(),
  assetId: z.string().optional(),
  name: z.string().optional(),
  startSec: z.number().min(0).optional(),
  durationSec: z.number().positive().optional(),
  sourceStartSec: z.number().min(0).optional(),
  speed: z.number().positive().optional(),
  volume: z.number().min(0).max(2).optional(),
  muted: z.boolean().optional(),
  fadeInSec: z.number().min(0).optional(),
  fadeOutSec: z.number().min(0).optional(),
  transform: clipTransformPatchSchema.optional(),
  filter: clipFilterPatchSchema.optional(),
  transitionIn: transitionSpecSchema.nullable().optional(),
  transitionOut: transitionSpecSchema.nullable().optional(),
  keyframes: z.array(clipKeyframeSchema).nullable().optional(),
  blendMode: blendModeSchema.optional(),
  mask: clipMaskSchema.nullable().optional(),
  chromaKey: chromaKeyConfigSchema.nullable().optional(),
  duckUnderSpeech: z.boolean().optional(),
  text: textOverlayPatchSchema.optional(),
  generator: generatorConfigPatchSchema.optional(),
  color: z.string().optional(),
});

const captionBatchItemSchema = z.object({
  id: z.string().optional(),
  text: z.string(),
  startSec: z.number().min(0),
  durationSec: z.number().positive(),
  preset: captionStylePresetSchema.optional(),
  animation: textAnimationSchema.optional(),
  highlightWord: z.string().optional(),
  wordTimings: z.array(transcriptWordSchema).optional(),
  karaokeMode: z.boolean().optional(),
  color: z.string().optional(),
  fontSize: z.number().optional(),
  y: z.number().optional(),
  x: z.number().optional(),
});

const editOperationSchema: z.ZodType<EditOperation> = z.discriminatedUnion(
  "op",
  [
    z.object({
      op: z.literal("add_clip"),
      clip: addClipInputSchema,
    }),
    z.object({
      op: z.literal("update_clip"),
      clipId: z.string().min(1),
      patch: updateClipPatchSchema,
    }),
    z.object({
      op: z.literal("delete_clip"),
      clipId: z.string().min(1),
      ripple: z.boolean().optional(),
    }),
    z.object({
      op: z.literal("split_clip"),
      clipId: z.string().min(1),
      atSec: z.number().min(0),
      newClipId: z.string().optional(),
    }),
    z.object({
      op: z.literal("add_track"),
      track: z.object({
        id: z.string().optional(),
        name: z.string().min(1),
        type: trackTypeSchema,
        muted: z.boolean().optional(),
        hidden: z.boolean().optional(),
        locked: z.boolean().optional(),
        volume: z.number().min(0).max(2).optional(),
      }),
      insertIndex: z.number().int().min(0).optional(),
    }),
    z.object({
      op: z.literal("update_track"),
      trackId: z.string().min(1),
      patch: z.object({
        name: z.string().optional(),
        muted: z.boolean().optional(),
        hidden: z.boolean().optional(),
        locked: z.boolean().optional(),
        volume: z.number().min(0).max(2).optional(),
      }),
    }),
    z.object({
      op: z.literal("delete_track"),
      trackId: z.string().min(1),
    }),
    z.object({
      op: z.literal("set_canvas"),
      aspectRatio: aspectRatioSchema.optional(),
      width: z.number().positive().optional(),
      height: z.number().positive().optional(),
      fps: z.number().min(12).max(120).optional(),
      backgroundColor: z.string().optional(),
    }),
    z.object({
      op: z.literal("rename_project"),
      name: z.string().min(1),
      description: z.string().optional(),
    }),
    z.object({
      op: z.literal("add_captions_batch"),
      trackId: z.string().optional(),
      preset: captionStylePresetSchema.optional(),
      animation: textAnimationSchema.optional(),
      y: z.number().optional(),
      replaceExisting: z.boolean().optional(),
      captions: z.array(captionBatchItemSchema).min(1),
    }),
    z.object({
      op: z.literal("add_marker"),
      marker: z.object({
        id: z.string().optional(),
        timeSec: z.number().min(0),
        label: z.string().min(1),
        color: z.string().min(1),
      }),
    }),
    z.object({
      op: z.literal("delete_marker"),
      markerId: z.string().min(1),
    }),
    z.object({
      op: z.literal("apply_motion_preset"),
      clipId: z.string().min(1),
      preset: motionPresetIdSchema,
    }),
    z.object({
      op: z.literal("remove_silences"),
      clipId: z.string().min(1),
      silences: z.array(silenceRangeSchema),
      padSec: z.number().min(0).max(1).optional(),
      ripple: z.boolean().optional(),
      coordinateSpace: z.enum(["clip", "source"]).optional(),
    }),
  ],
);

const exportMetaSchema = z.object({
  fileName: z.string().min(1),
  format: exportFormatSchema,
  width: z.number().positive(),
  height: z.number().positive(),
  fps: z.number().positive(),
  durationSec: z.number().min(0),
  outputPath: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Helpers for Compact Model Payloads & Chunked Fallback Uploads
// ---------------------------------------------------------------------------

function stripHeavyAssetFields(project: VideoProject): VideoProject {
  return {
    ...project,
    assets: project.assets.map((asset) => {
      const { thumbnailDataUrl: _thumb, waveform: _wave, ...rest } = asset;
      return rest;
    }),
    transcripts: (project.transcripts ?? []).map((tr) => ({
      ...tr,
      segments: tr.segments.map((seg) => ({
        id: seg.id,
        startSec: seg.startSec,
        endSec: seg.endSec,
        text: seg.text,
        words: [],
      })),
    })),
  };
}

function compactTranscriptForModel(tr: TranscriptRecord): TranscriptRecord {
  return {
    ...tr,
    segments: tr.segments.map((seg) => ({
      id: seg.id,
      startSec: seg.startSec,
      endSec: seg.endSec,
      text: seg.text,
      words: [],
    })),
  };
}

function sanitizeBundleSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "video-project";
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatProjectOverview(project: VideoProject): string {
  const lines: string[] = [
    `Project "${project.name}" (${project.id})`,
    `Canvas: ${project.aspectRatio} (${project.width}×${project.height} @ ${project.fps}fps) | Duration: ${formatDurationShort(project.durationSec)} | Rev ${project.revision}`,
    `Tracks (${project.tracks.length}): ${project.tracks.map((t) => `${t.id}[${t.type}] "${t.name}"`).join(", ")}`,
    `Clips (${project.clips.length}):`,
  ];

  const sortedClips = [...project.clips].sort(
    (a, b) => a.startSec - b.startSec,
  );
  for (const c of sortedClips.slice(0, 40)) {
    const startTc = formatTimecode(c.startSec, project.fps);
    const endTc = formatTimecode(c.startSec + c.durationSec, project.fps);
    const detail = c.text
      ? ` text="${c.text.text}" (${c.text.preset}/${c.text.animation})`
      : c.generator
        ? ` generator=${c.generator.kind}`
        : c.assetId
          ? ` asset=${c.assetId}`
          : "";
    lines.push(
      `  - ${c.id} [${c.kind} on ${c.trackId}] "${c.name}" ${startTc}–${endTc} (${c.durationSec}s)${detail}`,
    );
  }
  if (sortedClips.length > 40) {
    lines.push(`  … and ${sortedClips.length - 40} more clips`);
  }

  if (project.assets.length > 0) {
    lines.push(`Assets (${project.assets.length}):`);
    for (const a of project.assets.slice(0, 30)) {
      const dims = a.width && a.height ? ` ${a.width}×${a.height}` : "";
      lines.push(
        `  - ${a.id} [${a.kind}] "${a.name}" ${formatDurationShort(a.durationSec)}${dims} (${a.source})`,
      );
    }
    if (project.assets.length > 30) {
      lines.push(`  … and ${project.assets.length - 30} more assets`);
    }
  }

  if (project.exports.length > 0) {
    lines.push(`Exports (${project.exports.length}):`);
    for (const e of project.exports.slice(-5)) {
      lines.push(
        `  - ${e.id} ${e.fileName} (${e.format.toUpperCase()} ${e.width}×${e.height}, ${formatBytes(e.sizeBytes)}) → ${e.filePath}`,
      );
    }
  }

  if (project.transcripts && project.transcripts.length > 0) {
    lines.push(`Transcripts (${project.transcripts.length}):`);
    for (const t of project.transcripts.slice(-5)) {
      lines.push(
        `  - ${t.id} "${t.sourceName}" [${t.backend}${t.modelId ? `/${t.modelId}` : ""}] ${t.segments.length} segs (${formatDurationShort(t.durationSec)}): "${t.text.slice(0, 80)}${t.text.length > 80 ? "…" : ""}"`,
      );
    }
  }

  if (project.markers && project.markers.length > 0) {
    lines.push(
      `Markers (${project.markers.length}): ${project.markers
        .slice(0, 12)
        .map((m) => `${m.id} "${m.label}" @ ${formatTimecode(m.timeSec, project.fps)}`)
        .join(", ")}`,
    );
  }

  return lines.join("\n");
}

function toolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

interface ChunkSession {
  projectId: string;
  totalChunks: number;
  chunks: Map<number, Buffer>;
  totalBytes: number;
  updatedAt: number;
  fileName?: string;
  mimeType?: string;
  exportMeta?: z.infer<typeof exportMetaSchema>;
}

// ---------------------------------------------------------------------------
// Main Server Bootstrap
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const store = new ProjectStore(dataDir);
  await store.init();

  const uploadChunkSessions = new Map<string, ChunkSession>();
  const exportChunkSessions = new Map<string, ChunkSession>();

  const pruneChunkSessions = (sessions: Map<string, ChunkSession>) => {
    const cutoff = Date.now() - CHUNK_SESSION_TTL_MS;
    for (const [key, session] of sessions) {
      if (session.updatedAt < cutoff) {
        sessions.delete(key);
      }
    }
  };

  let mediaServerRef: Awaited<ReturnType<typeof startMediaHttpServer>> | null =
    null;

  const modelManager = new ModelManager(store.dataDir, {
    onProgress: (model) => {
      mediaServerRef?.broadcast("model_download_progress", {
        model,
        modelId: model.id,
        status: model.status,
        progress: model.progress ?? 0,
        downloadedBytes: model.downloadedBytes ?? 0,
        sizeBytes: model.sizeBytes,
        ...(model.error ? { error: model.error } : {}),
      });
    },
    onModelsUpdated: () => {
      void Promise.all([
        modelManager.listModels(),
        modelManager.getCapabilities(),
      ])
        .then(([models, transcriptionCapabilities]) => {
          mediaServerRef?.broadcast("models_updated", {
            models,
            transcriptionCapabilities,
          });
        })
        .catch(() => {});
    },
    onRuntimeStatus: (evt) => {
      mediaServerRef?.broadcast("models_updated", {
        runtime: evt.runtime,
        status: evt.status,
        message: evt.message,
        ...(evt.binPath ? { binPath: evt.binPath } : {}),
      });
    },
  });

  const executeProjectTranscription = async (opts: {
    projectId: string;
    assetId?: string;
    clipId?: string;
    filePath?: string;
    sourceName?: string;
    backend?: TranscriptionBackend;
    modelId?: WhisperModelId;
    language?: string;
    autoGenerateCaptions?: boolean;
    captionPreset?: CaptionStylePreset;
    captionAnimation?: TextAnimation;
    maxWordsPerCaption?: number;
    wavData?: Buffer;
    actor: "agent" | "user";
  }): Promise<{
    transcript: TranscriptRecord;
    createdClipIds: string[];
    project: VideoProject;
  }> => {
    const project = await store.getProject(opts.projectId);
    if (!project) {
      throw new Error(`Project not found: ${opts.projectId}`);
    }

    let resolvedClip = opts.clipId
      ? project.clips.find((c) => c.id === opts.clipId)
      : undefined;
    let resolvedAssetId = opts.assetId ?? resolvedClip?.assetId;
    const resolvedAsset = resolvedAssetId
      ? project.assets.find((a) => a.id === resolvedAssetId)
      : undefined;

    let audioPath = opts.filePath ? path.resolve(opts.filePath) : undefined;
    let tempWavPath: string | undefined;
    const sourceName =
      opts.sourceName?.trim() ||
      resolvedAsset?.name ||
      resolvedClip?.name ||
      (audioPath ? path.basename(audioPath) : "audio.wav");

    if (opts.wavData && opts.wavData.length > 0) {
      const tmpDir = path.join(store.dataDir, "tmp");
      await mkdir(tmpDir, { recursive: true });
      tempWavPath = path.join(tmpDir, `transcribe-${createId("wav")}.wav`);
      await writeFile(tempWavPath, opts.wavData);
      audioPath = tempWavPath;
    } else if (!audioPath) {
      if (resolvedAsset?.filePath) {
        audioPath = resolvedAsset.filePath;
      } else {
        throw new Error(
          "No audio source specified. Provide wavData, assetId pointing to an imported/uploaded media file, clipId, or filePath.",
        );
      }
    }

    try {
      const record = await transcribeAudioFile(
        {
          projectId: project.id,
          audioPath,
          sourceName,
          assetId: resolvedAsset?.id,
          clipId: resolvedClip?.id,
          backend: opts.backend,
          modelId: opts.modelId,
          language: opts.language,
          ffmpegAvailable: store.ffmpegAvailable,
        },
        modelManager,
      );

      let { transcript, project: updatedProject } = await store.addTranscript(
        project.id,
        record,
        opts.actor,
      );

      let createdClipIds: string[] = [];
      if (opts.autoGenerateCaptions && transcript.segments.length > 0) {
        const ops = generateCaptionsFromTranscript(transcript, {
          offsetSec: resolvedClip?.startSec ?? 0,
          preset: opts.captionPreset ?? "bold-pop",
          animation: opts.captionAnimation,
          maxWordsPerCaption: opts.maxWordsPerCaption ?? 4,
        });
        if (ops.length > 0) {
          const capRes = await store.applyOperations(
            project.id,
            ops,
            opts.actor,
            `Generated captions from "${transcript.sourceName}"`,
          );
          updatedProject = capRes.project;
          createdClipIds = capRes.createdClipIds;
        }
      }

      mediaServerRef?.broadcast("transcript_updated", {
        projectId: updatedProject.id,
        transcriptId: transcript.id,
        revision: updatedProject.revision,
      });
      mediaServerRef?.broadcast("project_updated", {
        projectId: updatedProject.id,
        revision: updatedProject.revision,
        action: "transcribe_media",
      });
      mediaServerRef?.broadcast("projects_changed", {
        projectId: updatedProject.id,
      });

      return { transcript, createdClipIds, project: updatedProject };
    } finally {
      if (tempWavPath) {
        await rm(tempWavPath, { force: true }).catch(() => {});
      }
    }
  };

  const mediaServer = await startMediaHttpServer({
    resolveAssetPath: (projectId, assetId) =>
      store.resolveAssetPath(projectId, assetId),
    resolveExportPath: (projectId, exportId) =>
      store.resolveExportPath(projectId, exportId),
    saveUploadedAsset: async (opts) => {
      const result = await store.saveUploadedAsset(opts);
      mediaServerRef?.broadcast("project_updated", {
        projectId: result.project.id,
        revision: result.project.revision,
        action: "upload_media",
      });
      mediaServerRef?.broadcast("projects_changed", {
        projectId: result.project.id,
      });
      return result;
    },
    saveExportedFile: async (opts) => {
      const result = await store.saveExportedFile(opts);
      mediaServerRef?.broadcast("project_updated", {
        projectId: result.project.id,
        revision: result.project.revision,
        action: "export_completed",
        exportRecord: result.exportRecord,
      });
      mediaServerRef?.broadcast("projects_changed", {
        projectId: result.project.id,
      });
      return result;
    },
    transcribeUploadedAudio: async (opts) => {
      const validBackend = opts.backend
        ? transcriptionBackendSchema.safeParse(opts.backend)
        : null;
      const validModel = opts.modelId
        ? whisperModelIdSchema.safeParse(opts.modelId)
        : null;
      const validPreset = opts.captionPreset
        ? captionStylePresetSchema.safeParse(opts.captionPreset)
        : null;
      const validAnim = opts.captionAnimation
        ? textAnimationSchema.safeParse(opts.captionAnimation)
        : null;

      return executeProjectTranscription({
        projectId: opts.projectId,
        assetId: opts.assetId,
        clipId: opts.clipId,
        sourceName: opts.sourceName,
        backend: validBackend?.success ? validBackend.data : undefined,
        modelId: validModel?.success ? validModel.data : undefined,
        language: opts.language,
        autoGenerateCaptions: opts.autoGenerateCaptions,
        captionPreset: validPreset?.success ? validPreset.data : undefined,
        captionAnimation: validAnim?.success ? validAnim.data : undefined,
        maxWordsPerCaption: opts.maxWordsPerCaption,
        wavData: opts.wavData,
        actor: "user",
      });
    },
    exportProjectBundle: async (projectId) => {
      const project = await store.getProject(projectId);
      if (!project) return null;
      const bundle = await store.exportProjectBundle(projectId);
      return {
        fileName: `${sanitizeBundleSlug(project.name)}.agyvideo.json`,
        bundle,
      };
    },
  });
  mediaServerRef = mediaServer;

  const buildBridgePayload = async (
    activeProject: VideoProject | null,
    opts?: { stripHeavy?: boolean },
  ): Promise<
    EditorBridgePayload & { canUndo: boolean; canRedo: boolean }
  > => {
    const [projects, models, transcriptionCapabilities] = await Promise.all([
      store.listProjects(),
      modelManager.listModels(),
      modelManager.getCapabilities(),
    ]);
    const history = activeProject
      ? store.getHistoryState(activeProject.id)
      : { canUndo: false, canRedo: false };
    const serializedActive =
      activeProject && opts?.stripHeavy
        ? stripHeavyAssetFields(activeProject)
        : activeProject;

    return {
      mediaBaseUrl: mediaServer.origin,
      mediaToken: mediaServer.token,
      projects,
      activeProject: serializedActive,
      capabilities: store.getCapabilities(),
      canUndo: history.canUndo,
      canRedo: history.canRedo,
      models,
      transcriptionCapabilities,
    };
  };

  const resolveTargetProject = async (
    projectId?: string,
  ): Promise<VideoProject> => {
    if (projectId) {
      const found = await store.getProject(projectId);
      if (!found) {
        throw new Error(`Project not found: ${projectId}`);
      }
      return found;
    }
    return store.getOrCreateActiveProject();
  };

  const server = new McpServer({
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
  });

  // -------------------------------------------------------------------------
  // UI App Resource with Dynamic Loopback CSP
  // -------------------------------------------------------------------------

  const cspMeta = {
    resourceDomains: [mediaServer.origin],
    connectDomains: [mediaServer.origin],
  };

  registerAppResource(
    server,
    "Video Studio",
    APP_URI,
    {
      description:
        "Interactive CapCut-style Video Studio MCP App UI for agy-video-plugin.",
      _meta: {
        ui: {
          prefersBorder: false,
          csp: cspMeta,
        },
      },
    },
    async () => {
      const html = await loadAppHtml();
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
                csp: cspMeta,
              },
            },
          },
        ],
      };
    },
  );

  // -------------------------------------------------------------------------
  // Model-Callable MCP Tools
  // -------------------------------------------------------------------------

  registerAppTool(
    server,
    "open_editor",
    {
      title: "Video Studio",
      description:
        "Open or focus the interactive Video Studio editor UI in Antigravity (optionally selecting a specific projectId).",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Optional project ID to open in Video Studio."),
      }),
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Video Studio" },
            { type: "global", title: "Video Studio" },
          ],
        },
      },
    },
    async (args) => {
      try {
        const active = await store.getOrCreateActiveProject(args?.projectId);
        const payload = await buildBridgePayload(active, { stripHeavy: true });
        return {
          content: [
            {
              type: "text",
              text: `Opened Video Studio.\n${formatProjectOverview(active)}`,
            },
          ],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "list_projects",
    {
      title: "List Video Projects",
      description: "List all Video Studio projects with duration, clip counts, and status.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const projects = await store.listProjects();
        const text =
          projects.length === 0
            ? "No projects found."
            : projects
                .map(
                  (p) =>
                    `- ${p.id}: "${p.name}" (${p.aspectRatio} ${p.width}×${p.height} @ ${p.fps}fps, ${formatDurationShort(p.durationSec)}, ${p.clipCount} clips, ${p.assetCount} assets, ${p.exportCount} exports)`,
                )
                .join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { projects } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "get_project",
    {
      title: "Get Video Project",
      description:
        "Inspect the full timeline, tracks, clips, media assets, exports, and recent activity of the active or specified Video Studio project.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Project ID to inspect (defaults to active project)."),
      }),
    },
    async (args) => {
      try {
        const project = await resolveTargetProject(args?.projectId);
        const history = store.getHistoryState(project.id);
        return {
          content: [{ type: "text", text: formatProjectOverview(project) }],
          structuredContent: {
            project: stripHeavyAssetFields(project),
            ...history,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_project",
    {
      title: "Create Video Project",
      description:
        "Create a new Video Studio project with the desired aspect ratio, frame rate, and optional starter demo reel.",
      inputSchema: z.object({
        name: z.string().optional().describe("Display name for the project."),
        aspectRatio: aspectRatioSchema
          .optional()
          .describe('Canvas aspect ratio: "9:16", "16:9", "1:1", or "4:5".'),
        fps: z
          .number()
          .min(12)
          .max(120)
          .optional()
          .describe("Frame rate in fps (default 30)."),
        starterDemo: z
          .boolean()
          .optional()
          .describe("When true, seed the project with the 8-second starter reel."),
      }),
    },
    async (args) => {
      try {
        const project = await store.createProject(args);
        const projects = await store.listProjects();
        mediaServer.broadcast("projects_changed", { projectId: project.id });
        mediaServer.broadcast("project_updated", {
          projectId: project.id,
          revision: project.revision,
          action: "create_project",
        });
        return {
          content: [
            {
              type: "text",
              text: `Created project "${project.name}" (${project.id}) — ${project.aspectRatio} ${project.width}×${project.height} @ ${project.fps}fps.`,
            },
          ],
          structuredContent: {
            project: stripHeavyAssetFields(project),
            projects,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "delete_project",
    {
      title: "Delete Video Project",
      description: "Permanently delete a Video Studio project and its stored files.",
      inputSchema: z.object({
        projectId: z.string().min(1).describe("ID of the project to delete."),
      }),
    },
    async (args) => {
      try {
        await store.deleteProject(args.projectId);
        const projects = await store.listProjects();
        mediaServer.broadcast("projects_changed", {
          deletedProjectId: args.projectId,
        });
        return {
          content: [
            {
              type: "text",
              text: `Deleted project ${args.projectId}. ${projects.length} project(s) remaining.`,
            },
          ],
          structuredContent: {
            deletedProjectId: args.projectId,
            projects,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "scan_workspace_media",
    {
      title: "Scan Workspace Media",
      description:
        "Scan a directory (defaults to current working directory) for supported video, audio, and image files with probed duration and resolution.",
      inputSchema: z.object({
        directory: z
          .string()
          .optional()
          .describe("Directory path to scan (defaults to workspace root)."),
        maxDepth: z
          .number()
          .int()
          .min(0)
          .max(8)
          .optional()
          .describe("Maximum recursion depth (default 3)."),
      }),
    },
    async (args) => {
      try {
        const targetDir = path.resolve(args?.directory?.trim() || process.cwd());
        const files = await store.scanDirectoryForMedia(
          targetDir,
          args?.maxDepth ?? 3,
          100,
        );
        const text =
          files.length === 0
            ? `No supported media files found in ${targetDir}.`
            : `Found ${files.length} media file(s) in ${targetDir}:\n` +
              files
                .slice(0, 50)
                .map((f) => {
                  const dims =
                    f.width && f.height ? ` ${f.width}×${f.height}` : "";
                  return `- [${f.kind}] ${f.filePath} (${formatDurationShort(f.durationSec)}${dims}, ${formatBytes(f.sizeBytes)})`;
                })
                .join("\n") +
              (files.length > 50 ? `\n… and ${files.length - 50} more` : "");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            directory: targetDir,
            count: files.length,
            files,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "import_media",
    {
      title: "Import Local Media",
      description:
        "Register one or more local video, image, or audio files into the active or specified Video Studio project's media bin.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
        filePaths: z
          .array(z.string().min(1))
          .min(1)
          .describe("Local file paths to probe and import."),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args.projectId);
        const result = await store.importLocalFiles(target.id, args.filePaths, {
          actor: "agent",
          source: "imported",
        });
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "import_media",
        });
        mediaServer.broadcast("projects_changed", {
          projectId: result.project.id,
        });

        const lines = [
          `Imported ${result.imported.length} asset(s) into "${result.project.name}" (${result.project.id}):`,
          ...result.imported.map(
            (a) =>
              `- ${a.id} [${a.kind}] "${a.name}" (${formatDurationShort(a.durationSec)}${a.width && a.height ? `, ${a.width}×${a.height}` : ""})`,
          ),
        ];
        if (result.skipped.length > 0) {
          lines.push(
            `Skipped ${result.skipped.length}:`,
            ...result.skipped.map((s) => `- ${s.filePath}: ${s.reason}`),
          );
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            projectId: result.project.id,
            imported: result.imported,
            skipped: result.skipped,
            projectSummary: summarizeProject(result.project),
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "apply_edit_plan",
    {
      title: "Apply Timeline Edit Plan",
      description:
        "Atomically apply one or more timeline EditOperations (add_clip, update_clip, delete_clip, split_clip, add_track, update_track, delete_track, set_canvas, rename_project, add_captions_batch) and sync live to Video Studio.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
        summary: z
          .string()
          .optional()
          .describe("Short human-readable description shown in the Activity Feed."),
        operations: z
          .array(editOperationSchema)
          .min(1)
          .describe("Ordered list of atomic EditOperation steps to apply."),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args.projectId);
        const result = await store.applyOperations(
          target.id,
          args.operations,
          "agent",
          args.summary,
        );
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "apply_edit_plan",
          summary: result.summary,
        });
        mediaServer.broadcast("projects_changed", {
          projectId: result.project.id,
        });

        const projectSummary = summarizeProject(result.project);
        const text = [
          `Applied edit plan to "${result.project.name}" (rev ${result.project.revision}): ${result.summary}`,
          `Duration: ${formatDurationShort(result.project.durationSec)} | Clips: ${projectSummary.clipCount}`,
          ...(result.createdClipIds.length > 0
            ? [`Created clip IDs: ${result.createdClipIds.join(", ")}`]
            : []),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            projectId: result.project.id,
            revision: result.project.revision,
            summary: result.summary,
            createdClipIds: result.createdClipIds,
            projectSummary,
            canUndo: result.canUndo,
            canRedo: result.canRedo,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "split_clip",
    {
      title: "Split Clip",
      description:
        "Split an existing clip into two clips at an exact timeline timestamp (atSec).",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
        clipId: z.string().min(1).describe("ID of the clip to split."),
        atSec: z
          .number()
          .min(0)
          .describe("Timeline timestamp in seconds where the split occurs."),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args.projectId);
        const result = await store.applyOperations(
          target.id,
          [{ op: "split_clip", clipId: args.clipId, atSec: args.atSec }],
          "agent",
        );
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "split_clip",
          summary: result.summary,
        });

        const createdClipId = result.createdClipIds[0];
        return {
          content: [
            {
              type: "text",
              text: `${result.summary}. New right-hand clip ID: ${createdClipId}`,
            },
          ],
          structuredContent: {
            projectId: result.project.id,
            revision: result.project.revision,
            summary: result.summary,
            createdClipId,
            projectSummary: summarizeProject(result.project),
            canUndo: result.canUndo,
            canRedo: result.canRedo,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "undo_edit",
    {
      title: "Undo Edit",
      description: "Revert the most recent timeline edit in the active or specified project.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args?.projectId);
        const beforeRev = target.revision;
        const result = await store.undo(target.id);
        const changed = result.project.revision !== beforeRev;
        if (changed) {
          mediaServer.broadcast("project_updated", {
            projectId: result.project.id,
            revision: result.project.revision,
            action: "undo",
          });
        }
        return {
          content: [
            {
              type: "text",
              text: changed
                ? `Undid last edit on "${result.project.name}" (now rev ${result.project.revision}, ${result.project.clips.length} clips).`
                : `Nothing to undo on "${result.project.name}".`,
            },
          ],
          structuredContent: {
            projectId: result.project.id,
            changed,
            revision: result.project.revision,
            projectSummary: summarizeProject(result.project),
            canUndo: result.canUndo,
            canRedo: result.canRedo,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "redo_edit",
    {
      title: "Redo Edit",
      description: "Re-apply the most recently undone timeline edit.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args?.projectId);
        const beforeRev = target.revision;
        const result = await store.redo(target.id);
        const changed = result.project.revision !== beforeRev;
        if (changed) {
          mediaServer.broadcast("project_updated", {
            projectId: result.project.id,
            revision: result.project.revision,
            action: "redo",
          });
        }
        return {
          content: [
            {
              type: "text",
              text: changed
                ? `Redid edit on "${result.project.name}" (now rev ${result.project.revision}, ${result.project.clips.length} clips).`
                : `Nothing to redo on "${result.project.name}".`,
            },
          ],
          structuredContent: {
            projectId: result.project.id,
            changed,
            revision: result.project.revision,
            projectSummary: summarizeProject(result.project),
            canUndo: result.canUndo,
            canRedo: result.canRedo,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "request_export",
    {
      title: "Request Video Export",
      description:
        "Trigger a self-contained MP4 or WebM video export in the open Video Studio panel and save the rendered file to disk.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
        format: exportFormatSchema
          .optional()
          .describe('Output container format: "mp4" (default) or "webm".'),
        quality: exportQualitySchema
          .optional()
          .describe('Render quality preset: "draft", "standard" (default), or "high".'),
        outputPath: z
          .string()
          .optional()
          .describe("Optional destination file or directory path on disk."),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args?.projectId);
        const { exportRequest, project } = await store.setPendingExport(
          target.id,
          {
            format: args?.format ?? "mp4",
            quality: args?.quality ?? "standard",
            outputPath: args?.outputPath,
            requestedBy: "agent",
          },
        );
        mediaServer.broadcast("export_requested", {
          projectId: project.id,
          exportRequest,
        });
        mediaServer.broadcast("project_updated", {
          projectId: project.id,
          revision: project.revision,
          action: "request_export",
        });

        return {
          content: [
            {
              type: "text",
              text: `Export requested (${exportRequest.id}) for "${project.name}": ${exportRequest.quality} ${exportRequest.format.toUpperCase()}${exportRequest.outputPath ? ` → ${exportRequest.outputPath}` : ""}. The open Video Studio panel will render and save the video automatically; call open_editor if the panel is not yet open, or list_exports once finished.`,
            },
          ],
          structuredContent: {
            projectId: project.id,
            exportRequest,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "list_exports",
    {
      title: "List Project Exports",
      description: "List all completed export files for the active or specified project.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
      }),
    },
    async (args) => {
      try {
        const project = await resolveTargetProject(args?.projectId);
        const text =
          project.exports.length === 0
            ? `No exports yet for "${project.name}" (${project.id}).`
            : `Exports for "${project.name}" (${project.exports.length}):\n` +
              project.exports
                .map(
                  (e) =>
                    `- ${e.id}: ${e.fileName} [${e.format.toUpperCase()} ${e.width}×${e.height} @ ${e.fps}fps, ${formatDurationShort(e.durationSec)}, ${formatBytes(e.sizeBytes)}] → ${e.filePath}`,
                )
                .join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            projectId: project.id,
            exports: project.exports,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "list_transcription_models",
    {
      title: "List Transcription Models",
      description:
        "List all local transcription models (macOS Apple Silicon Core AI Cohere bundles and cross-platform GGML Whisper models) along with installation status and detected OS transcription capabilities.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const [models, capabilities] = await Promise.all([
          modelManager.listModels(),
          modelManager.getCapabilities(),
        ]);
        const lines = [
          `Platform: ${capabilities.platform}/${capabilities.arch ?? "unknown"} | Recommended backend: ${capabilities.recommendedBackend}`,
          `Apple Core AI (Cohere): ${capabilities.coreAiRuntimeInstalled ? "runtime ready" : capabilities.coreAiAvailable ? "supported (runtime not yet built)" : "unavailable"} — ${capabilities.coreAiNote}`,
          `Windows ML (ONNX DirectML): ${capabilities.winMlRuntimeInstalled ? "runtime ready" : capabilities.winMlAvailable ? "supported (install runtime)" : "unavailable"} — ${capabilities.winMlNote ?? ""}`,
          `Local Whisper (GGML): ${capabilities.localWhisperAvailable ? capabilities.localWhisperRuntime : "not installed"}`,
          `Native OS Speech: ${capabilities.nativeOsAvailable ? capabilities.nativeOsEngineName : "unavailable"}`,
          `OpenAI Whisper API: ${capabilities.cloudApiConfigured ? "configured" : "not configured"}`,
          "",
          "Models:",
          ...models.map(
            (m) =>
              `- ${m.id} [${m.family}] (${m.status}, ${formatBytes(m.sizeBytes)}, ${m.platforms.join("/")}): ${m.label}`,
          ),
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            models,
            transcriptionCapabilities: capabilities,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "download_transcription_model",
    {
      title: "Download Transcription Model",
      description:
        "Download a local transcription model on demand into plugin data storage (macOS Core AI Cohere bundle or cross-platform Whisper GGML file).",
      inputSchema: z.object({
        modelId: whisperModelIdSchema.describe("Model ID from list_transcription_models."),
        installRuntime: z
          .boolean()
          .optional()
          .describe("When true, also install/build the matching local runtime if missing."),
        waitForCompletion: z
          .boolean()
          .optional()
          .describe("When true, wait until download completes (default false to stream progress via SSE)."),
      }),
    },
    async (args) => {
      try {
        const model = await modelManager.startDownload(args.modelId, {
          installRuntime: args.installRuntime,
          waitForCompletion: args.waitForCompletion ?? false,
        });
        const capabilities = await modelManager.getCapabilities();
        return {
          content: [
            {
              type: "text",
              text:
                model.status === "installed"
                  ? `Model "${model.id}" is installed at ${model.localPath}.`
                  : `Started downloading "${model.id}" (${formatBytes(model.sizeBytes)}). Live progress is streaming to Video Studio.`,
            },
          ],
          structuredContent: {
            model,
            transcriptionCapabilities: capabilities,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "delete_transcription_model",
    {
      title: "Delete Transcription Model",
      description: "Delete a downloaded local transcription model from plugin data storage.",
      inputSchema: z.object({
        modelId: whisperModelIdSchema.describe("Model ID to remove from disk."),
      }),
    },
    async (args) => {
      try {
        await modelManager.deleteModel(args.modelId);
        const models = await modelManager.listModels();
        return {
          content: [
            {
              type: "text",
              text: `Deleted local transcription model "${args.modelId}".`,
            },
          ],
          structuredContent: {
            deletedModelId: args.modelId,
            models,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "transcribe_media",
    {
      title: "Transcribe Media",
      description:
        "Transcribe a project's video/audio asset, clip, or local file using Apple Core AI (Cohere), Local Whisper (GGML), Native OS Speech, or OpenAI Whisper, storing timed segments on the project and optionally generating synced CapCut captions.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
        assetId: z
          .string()
          .optional()
          .describe("Project media asset ID to transcribe."),
        clipId: z
          .string()
          .optional()
          .describe("Timeline clip ID to transcribe (uses its asset and aligns captions to clip.startSec)."),
        filePath: z
          .string()
          .optional()
          .describe("Optional local audio/video file path if transcribing directly from disk."),
        backend: transcriptionBackendSchema
          .optional()
          .describe('Optional backend override ("coreai-cohere", "local-whisper", "native-os", "openai-whisper"). Auto-selects best installed backend when omitted.'),
        modelId: whisperModelIdSchema
          .optional()
          .describe("Optional local model ID (e.g. cohere-nano-coreai-lut, whisper-base.en)."),
        language: z
          .string()
          .optional()
          .describe('Language code (e.g. "en", "es", "fr") or "auto".'),
        autoGenerateCaptions: z
          .boolean()
          .optional()
          .describe("When true, immediately generate styled CapCut caption clips from the transcript."),
        captionPreset: captionStylePresetSchema.optional(),
        captionAnimation: textAnimationSchema.optional(),
        maxWordsPerCaption: z.number().int().min(1).max(12).optional(),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args.projectId);
        const result = await executeProjectTranscription({
          projectId: target.id,
          assetId: args.assetId,
          clipId: args.clipId,
          filePath: args.filePath,
          backend: args.backend,
          modelId: args.modelId,
          language: args.language,
          autoGenerateCaptions: args.autoGenerateCaptions,
          captionPreset: args.captionPreset,
          captionAnimation: args.captionAnimation,
          maxWordsPerCaption: args.maxWordsPerCaption,
          actor: "agent",
        });

        const previewText =
          result.transcript.text.length > 260
            ? `${result.transcript.text.slice(0, 260)}…`
            : result.transcript.text;

        const lines = [
          `Transcribed "${result.transcript.sourceName}" (transcriptId: ${result.transcript.id}) via ${result.transcript.backend}${result.transcript.modelId ? `/${result.transcript.modelId}` : ""}:`,
          `Segments: ${result.transcript.segments.length} | Duration: ${formatDurationShort(result.transcript.durationSec)} | Language: ${result.transcript.language}`,
          `Preview: "${previewText}"`,
          ...(result.createdClipIds.length > 0
            ? [`Generated ${result.createdClipIds.length} caption clip(s) on timeline.`]
            : []),
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            projectId: result.project.id,
            transcript: compactTranscriptForModel(result.transcript),
            createdClipIds: result.createdClipIds,
            projectSummary: summarizeProject(result.project),
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "generate_captions_from_transcript",
    {
      title: "Generate Captions From Transcript",
      description:
        "Convert a stored TranscriptRecord into punchy 3–6 word synced CapCut captions with automatic highlightWord selection and apply them to the timeline.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
        transcriptId: z
          .string()
          .min(1)
          .describe("Transcript ID from project.transcripts or transcribe_media."),
        trackId: z.string().optional(),
        offsetSec: z.number().optional(),
        preset: captionStylePresetSchema.optional(),
        animation: textAnimationSchema.optional(),
        maxWordsPerCaption: z.number().int().min(1).max(12).optional(),
        yPosition: z.number().min(-0.9).max(0.9).optional(),
        replaceExisting: z.boolean().optional(),
        karaokeMode: z.boolean().optional(),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args.projectId);
        const transcript = (target.transcripts ?? []).find(
          (t) => t.id === args.transcriptId,
        );
        if (!transcript) {
          throw new Error(`Transcript not found: ${args.transcriptId}`);
        }
        const linkedClip = transcript.clipId
          ? target.clips.find((c) => c.id === transcript.clipId)
          : undefined;

        const ops = generateCaptionsFromTranscript(transcript, {
          trackId: args.trackId,
          offsetSec: args.offsetSec ?? linkedClip?.startSec ?? 0,
          preset: args.preset ?? "bold-pop",
          animation: args.animation,
          maxWordsPerCaption: args.maxWordsPerCaption ?? 4,
          yPosition: args.yPosition ?? 0.42,
          replaceExisting: args.replaceExisting,
        });
        if (ops.length === 0) {
          throw new Error("Transcript contains no captionable text.");
        }
        if (args.karaokeMode !== undefined && ops[0].op === "add_captions_batch") {
          for (const item of ops[0].captions) {
            item.karaokeMode = args.karaokeMode;
          }
        }

        const result = await store.applyOperations(
          target.id,
          ops,
          "agent",
          `Generated captions from "${transcript.sourceName}"`,
        );
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "generate_captions_from_transcript",
          summary: result.summary,
        });
        mediaServer.broadcast("projects_changed", {
          projectId: result.project.id,
        });

        return {
          content: [
            {
              type: "text",
              text: `Generated ${result.createdClipIds.length} synced caption clip(s) on "${result.project.name}" (rev ${result.project.revision}).`,
            },
          ],
          structuredContent: {
            projectId: result.project.id,
            revision: result.project.revision,
            createdClipIds: result.createdClipIds,
            summary: result.summary,
            projectSummary: summarizeProject(result.project),
            canUndo: result.canUndo,
            canRedo: result.canRedo,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  const resolveAudioSourceForSilence = (
    project: VideoProject,
    opts: { assetId?: string; clipId?: string; filePath?: string },
  ) => {
    const clip = opts.clipId
      ? project.clips.find((c) => c.id === opts.clipId)
      : undefined;
    if (opts.clipId && !clip) {
      throw new Error(`Clip not found: ${opts.clipId}`);
    }
    const assetId = opts.assetId ?? clip?.assetId;
    const asset = assetId
      ? project.assets.find((a) => a.id === assetId)
      : undefined;
    const filePath = opts.filePath
      ? path.resolve(opts.filePath)
      : asset?.filePath;
    if (!filePath) {
      throw new Error(
        "No local audio/video file found for silence detection. Provide assetId, clipId (linked to an imported/uploaded media file), or filePath.",
      );
    }
    return { clip, asset, filePath };
  };

  server.registerTool(
    "detect_silences",
    {
      title: "Detect Audio Silences",
      description:
        "Analyze a project audio/video asset, clip, or local WAV file to locate dead-air silence intervals (in seconds) ready for jump-cutting.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
        assetId: z.string().optional().describe("Project media asset ID."),
        clipId: z.string().optional().describe("Timeline clip ID."),
        filePath: z
          .string()
          .optional()
          .describe("Optional local audio/video file path."),
        thresholdDb: z
          .number()
          .min(-96)
          .max(0)
          .optional()
          .describe("Silence threshold in dBFS (default -34)."),
        minSilenceSec: z
          .number()
          .min(0.05)
          .max(30)
          .optional()
          .describe("Minimum silence duration in seconds (default 0.45)."),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args.projectId);
        const { clip, asset, filePath } = resolveAudioSourceForSilence(
          target,
          args,
        );
        const silences = await detectSilencesInWavFile(filePath, {
          thresholdDb: args.thresholdDb,
          minSilenceSec: args.minSilenceSec,
          ffmpegAvailable: store.ffmpegAvailable,
        });
        const totalSilenceSec = roundSec(
          silences.reduce((sum, s) => sum + s.durationSec, 0),
        );

        const text =
          silences.length === 0
            ? `No silence intervals found in "${asset?.name ?? path.basename(filePath)}" (threshold ${args.thresholdDb ?? -34} dB, min ${args.minSilenceSec ?? 0.45}s).`
            : `Detected ${silences.length} silence interval(s) totaling ${formatDurationShort(totalSilenceSec)} in "${asset?.name ?? path.basename(filePath)}":\n` +
              silences
                .slice(0, 20)
                .map(
                  (s) =>
                    `- ${s.startSec.toFixed(2)}s–${s.endSec.toFixed(2)}s (${s.durationSec.toFixed(2)}s, ${s.avgDb} dB)`,
                )
                .join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            projectId: target.id,
            ...(asset ? { assetId: asset.id } : {}),
            ...(clip ? { clipId: clip.id } : {}),
            count: silences.length,
            totalSilenceSec,
            silences,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "auto_jump_cut",
    {
      title: "Auto Jump-Cut Dead Air",
      description:
        "Detect dead-air pauses in a timeline clip (or use provided silences) and slice the clip into tight speech segments with automatic ripple gap closing and undo support.",
      inputSchema: z.object({
        projectId: z
          .string()
          .optional()
          .describe("Target project ID (defaults to active project)."),
        clipId: z.string().min(1).describe("Timeline clip ID to jump-cut."),
        thresholdDb: z.number().min(-96).max(0).optional(),
        minSilenceSec: z.number().min(0.05).max(30).optional(),
        padSec: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Breathing room kept on each side of speech (default 0.06s)."),
        ripple: z
          .boolean()
          .optional()
          .describe("Close gaps and shift downstream clips on the same track (default true)."),
        silences: z
          .array(silenceRangeSchema)
          .optional()
          .describe("Optional pre-detected silence ranges; auto-detected when omitted."),
      }),
    },
    async (args) => {
      try {
        const target = await resolveTargetProject(args.projectId);
        const clip = target.clips.find((c) => c.id === args.clipId);
        if (!clip) {
          throw new Error(`Clip not found: ${args.clipId}`);
        }

        let silences: SilenceRange[];
        let coordinateSpace: "clip" | "source";

        if (args.silences && args.silences.length > 0) {
          silences = args.silences;
          coordinateSpace = "clip";
        } else {
          const { filePath } = resolveAudioSourceForSilence(target, {
            clipId: clip.id,
          });
          silences = await detectSilencesInWavFile(filePath, {
            thresholdDb: args.thresholdDb,
            minSilenceSec: args.minSilenceSec,
            ffmpegAvailable: store.ffmpegAvailable,
          });
          coordinateSpace = "source";
        }

        if (silences.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No silences to remove in clip "${clip.name}" (${clip.id}).`,
              },
            ],
            structuredContent: {
              projectId: target.id,
              removedSilences: 0,
              createdClipIds: [],
              projectSummary: summarizeProject(target),
            } as unknown as Record<string, unknown>,
          };
        }

        const beforeDur = target.durationSec;
        const result = await store.applyOperations(
          target.id,
          [
            {
              op: "remove_silences",
              clipId: clip.id,
              silences,
              ...(args.padSec !== undefined ? { padSec: args.padSec } : {}),
              ...(args.ripple !== undefined ? { ripple: args.ripple } : {}),
              coordinateSpace,
            },
          ],
          "agent",
          `Jump-cut ${silences.length} silence(s) from "${clip.name}"`,
        );

        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "auto_jump_cut",
          summary: result.summary,
        });
        mediaServer.broadcast("projects_changed", {
          projectId: result.project.id,
        });

        const savedSec = roundSec(
          Math.max(0, beforeDur - result.project.durationSec),
        );
        const keptSegments =
          result.createdClipIds.length +
          (result.project.clips.some((c) => c.id === clip.id) ? 1 : 0);
        return {
          content: [
            {
              type: "text",
              text: `${result.summary}. Trimmed ${formatDurationShort(savedSec)} (new duration ${formatDurationShort(result.project.durationSec)}, ${keptSegments} kept segment(s)).`,
            },
          ],
          structuredContent: {
            projectId: result.project.id,
            revision: result.project.revision,
            removedSilences: silences.length,
            trimmedSec: savedSec,
            keptSegments,
            createdClipIds: result.createdClipIds,
            summary: result.summary,
            projectSummary: summarizeProject(result.project),
            canUndo: result.canUndo,
            canRedo: result.canRedo,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // App-Only MCP Tools (visible only to the Video Studio UI iframe)
  // -------------------------------------------------------------------------

  const APP_ONLY_META = {
    ui: {
      visibility: ["app"] as ("app" | "model")[],
    },
  };

  registerAppTool(
    server,
    "app_get_state",
    {
      title: "Get Editor State",
      description: "Fetch the full Video Studio bridge state and active project.",
      inputSchema: z.object({
        projectId: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const active = await store.getOrCreateActiveProject(args?.projectId);
        const payload = await buildBridgePayload(active);
        return {
          content: [{ type: "text", text: `State loaded (${active.id}).` }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_select_project",
    {
      title: "Select Project",
      description: "Switch the active project in Video Studio.",
      inputSchema: z.object({
        projectId: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const active = await store.setActiveProject(args.projectId);
        const payload = await buildBridgePayload(active);
        return {
          content: [{ type: "text", text: `Selected project ${active.id}.` }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_create_project",
    {
      title: "Create Project (UI)",
      description: "Create a new project from the Video Studio UI.",
      inputSchema: z.object({
        name: z.string().optional(),
        aspectRatio: aspectRatioSchema.optional(),
        fps: z.number().min(12).max(120).optional(),
        starterDemo: z.boolean().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = await store.createProject(args);
        mediaServer.broadcast("projects_changed", { projectId: project.id });
        const payload = await buildBridgePayload(project);
        return {
          content: [{ type: "text", text: `Created project ${project.id}.` }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_delete_project",
    {
      title: "Delete Project (UI)",
      description: "Delete a project from the Video Studio UI.",
      inputSchema: z.object({
        projectId: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        await store.deleteProject(args.projectId);
        mediaServer.broadcast("projects_changed", {
          deletedProjectId: args.projectId,
        });
        const nextActive = await store.getOrCreateActiveProject();
        const payload = await buildBridgePayload(nextActive);
        return {
          content: [
            { type: "text", text: `Deleted project ${args.projectId}.` },
          ],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_apply_operations",
    {
      title: "Apply Operations (UI)",
      description: "Apply atomic EditOperations initiated from the UI.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        operations: z.array(editOperationSchema).min(1),
        summary: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = await store.applyOperations(
          args.projectId,
          args.operations,
          "user",
          args.summary,
        );
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "apply_operations",
          summary: result.summary,
        });
        mediaServer.broadcast("projects_changed", {
          projectId: result.project.id,
        });
        const payload = await buildBridgePayload(result.project);
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: {
            ...payload,
            createdClipIds: result.createdClipIds,
            summary: result.summary,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_save_project",
    {
      title: "Save Project (UI)",
      description: "Persist an edited VideoProject snapshot from the UI.",
      inputSchema: z.object({
        project: z.any(),
        summary: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const incoming = args.project as VideoProject;
        if (!incoming || typeof incoming.id !== "string") {
          throw new Error("Invalid project payload");
        }
        const result = await store.saveProject(incoming, args.summary);
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "save_project",
        });
        mediaServer.broadcast("projects_changed", {
          projectId: result.project.id,
        });
        const payload = await buildBridgePayload(result.project);
        return {
          content: [
            {
              type: "text",
              text: `Saved project ${result.project.id} (rev ${result.project.revision}).`,
            },
          ],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_undo",
    {
      title: "Undo (UI)",
      description: "Undo the most recent edit for a project.",
      inputSchema: z.object({
        projectId: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = await store.undo(args.projectId);
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "undo",
        });
        const payload = await buildBridgePayload(result.project);
        return {
          content: [
            { type: "text", text: `Undo complete (rev ${result.project.revision}).` },
          ],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_redo",
    {
      title: "Redo (UI)",
      description: "Redo the most recently undone edit for a project.",
      inputSchema: z.object({
        projectId: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = await store.redo(args.projectId);
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "redo",
        });
        const payload = await buildBridgePayload(result.project);
        return {
          content: [
            { type: "text", text: `Redo complete (rev ${result.project.revision}).` },
          ],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_update_asset_metadata",
    {
      title: "Update Asset Metadata (UI)",
      description:
        "Persist browser-probed duration, dimensions, audio flag, thumbnail, and waveform for a media asset.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        assetId: z.string().min(1),
        durationSec: z.number().positive().optional(),
        width: z.number().positive().optional(),
        height: z.number().positive().optional(),
        hasAudio: z.boolean().optional(),
        thumbnailDataUrl: z.string().optional(),
        waveform: z.array(z.number()).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const { projectId, assetId, ...patch } = args;
        const result = await store.updateAssetMetadata(projectId, assetId, patch);
        return {
          content: [{ type: "text", text: `Updated metadata for ${assetId}.` }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_import_workspace_files",
    {
      title: "Import Workspace Files (UI)",
      description:
        "Scan the workspace (or import explicit filePaths) and register supported media files into the project.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        directory: z.string().optional(),
        filePaths: z.array(z.string().min(1)).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        let pathsToImport = args.filePaths ?? [];
        let scannedCount = pathsToImport.length;

        if (pathsToImport.length === 0) {
          const targetDir = path.resolve(
            args.directory?.trim() || process.cwd(),
          );
          const scanned = await store.scanDirectoryForMedia(targetDir, 3, 100);
          scannedCount = scanned.length;
          pathsToImport = scanned.map((f) => f.filePath);
        }

        const result = await store.importLocalFiles(
          args.projectId,
          pathsToImport,
          { actor: "user", source: "workspace" },
        );

        if (result.imported.length > 0) {
          mediaServer.broadcast("project_updated", {
            projectId: result.project.id,
            revision: result.project.revision,
            action: "import_workspace_files",
          });
          mediaServer.broadcast("projects_changed", {
            projectId: result.project.id,
          });
        }

        const payload = await buildBridgePayload(result.project);
        return {
          content: [
            {
              type: "text",
              text: `Imported ${result.imported.length} workspace file(s) (scanned ${scannedCount}).`,
            },
          ],
          structuredContent: {
            ...payload,
            imported: result.imported,
            skipped: result.skipped,
            scannedCount,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_clear_pending_export",
    {
      title: "Clear Pending Export (UI)",
      description:
        "Clear a pending export request (e.g. if cancelled or failed in the UI).",
      inputSchema: z.object({
        projectId: z.string().min(1),
        exportRequestId: z.string().optional(),
        error: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = await store.clearPendingExport(
          args.projectId,
          args.exportRequestId,
          args.error,
        );
        mediaServer.broadcast("project_updated", {
          projectId: project.id,
          revision: project.revision,
          action: "clear_pending_export",
        });
        const payload = await buildBridgePayload(project);
        return {
          content: [{ type: "text", text: "Cleared pending export." }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_save_upload_chunk",
    {
      title: "Save Upload Chunk (UI Fallback)",
      description:
        "Chunked base64 media upload fallback when direct loopback HTTP upload is unavailable.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        uploadId: z.string().min(1),
        chunkIndex: z.number().int().min(0),
        totalChunks: z.number().int().min(1).max(2048),
        dataBase64: z.string(),
        fileName: z.string().optional(),
        mimeType: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        pruneChunkSessions(uploadChunkSessions);
        if (args.chunkIndex >= args.totalChunks) {
          throw new Error("chunkIndex must be less than totalChunks");
        }

        const key = `${args.projectId}:${args.uploadId}`;
        let session = uploadChunkSessions.get(key);
        if (!session) {
          session = {
            projectId: args.projectId,
            totalChunks: args.totalChunks,
            chunks: new Map(),
            totalBytes: 0,
            updatedAt: Date.now(),
          };
          uploadChunkSessions.set(key, session);
        }

        const buf = Buffer.from(args.dataBase64, "base64");
        const prev = session.chunks.get(args.chunkIndex);
        session.totalBytes += buf.length - (prev?.length ?? 0);
        if (session.totalBytes > MAX_CHUNKED_UPLOAD_BYTES) {
          uploadChunkSessions.delete(key);
          throw new Error("Chunked upload exceeds 512 MiB limit");
        }
        session.chunks.set(args.chunkIndex, buf);
        session.updatedAt = Date.now();
        if (args.fileName) session.fileName = args.fileName;
        if (args.mimeType) session.mimeType = args.mimeType;

        if (session.chunks.size < session.totalChunks) {
          return {
            content: [
              {
                type: "text",
                text: `Received chunk ${args.chunkIndex + 1}/${session.totalChunks}.`,
              },
            ],
            structuredContent: {
              complete: false,
              uploadId: args.uploadId,
              receivedChunks: session.chunks.size,
              totalChunks: session.totalChunks,
            },
          };
        }

        const ordered: Buffer[] = [];
        for (let i = 0; i < session.totalChunks; i += 1) {
          const part = session.chunks.get(i);
          if (!part) {
            throw new Error(`Missing upload chunk ${i}`);
          }
          ordered.push(part);
        }
        uploadChunkSessions.delete(key);

        const assembled = Buffer.concat(ordered, session.totalBytes);
        const saved = await store.saveUploadedAsset({
          projectId: args.projectId,
          fileName: session.fileName || "upload.bin",
          mimeType: session.mimeType || "application/octet-stream",
          data: assembled,
        });

        mediaServer.broadcast("project_updated", {
          projectId: saved.project.id,
          revision: saved.project.revision,
          action: "upload_media",
        });
        mediaServer.broadcast("projects_changed", {
          projectId: saved.project.id,
        });

        const payload = await buildBridgePayload(saved.project);
        return {
          content: [
            { type: "text", text: `Uploaded asset "${saved.asset.name}".` },
          ],
          structuredContent: {
            complete: true,
            asset: saved.asset,
            project: saved.project,
            ...payload,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_save_export_chunk",
    {
      title: "Save Export Chunk (UI Fallback)",
      description:
        "Chunked base64 export save fallback when direct loopback HTTP export upload is unavailable.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        uploadId: z.string().min(1),
        chunkIndex: z.number().int().min(0),
        totalChunks: z.number().int().min(1).max(2048),
        dataBase64: z.string(),
        meta: exportMetaSchema.optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        pruneChunkSessions(exportChunkSessions);
        if (args.chunkIndex >= args.totalChunks) {
          throw new Error("chunkIndex must be less than totalChunks");
        }

        const key = `${args.projectId}:${args.uploadId}`;
        let session = exportChunkSessions.get(key);
        if (!session) {
          session = {
            projectId: args.projectId,
            totalChunks: args.totalChunks,
            chunks: new Map(),
            totalBytes: 0,
            updatedAt: Date.now(),
          };
          exportChunkSessions.set(key, session);
        }

        const buf = Buffer.from(args.dataBase64, "base64");
        const prev = session.chunks.get(args.chunkIndex);
        session.totalBytes += buf.length - (prev?.length ?? 0);
        if (session.totalBytes > MAX_CHUNKED_UPLOAD_BYTES) {
          exportChunkSessions.delete(key);
          throw new Error("Chunked export exceeds 512 MiB limit");
        }
        session.chunks.set(args.chunkIndex, buf);
        session.updatedAt = Date.now();
        if (args.meta) session.exportMeta = args.meta;

        if (session.chunks.size < session.totalChunks) {
          return {
            content: [
              {
                type: "text",
                text: `Received export chunk ${args.chunkIndex + 1}/${session.totalChunks}.`,
              },
            ],
            structuredContent: {
              complete: false,
              uploadId: args.uploadId,
              receivedChunks: session.chunks.size,
              totalChunks: session.totalChunks,
            },
          };
        }

        const ordered: Buffer[] = [];
        for (let i = 0; i < session.totalChunks; i += 1) {
          const part = session.chunks.get(i);
          if (!part) {
            throw new Error(`Missing export chunk ${i}`);
          }
          ordered.push(part);
        }
        exportChunkSessions.delete(key);

        if (!session.exportMeta) {
          throw new Error("Missing export metadata in chunked export upload");
        }

        const assembled = Buffer.concat(ordered, session.totalBytes);
        const saved = await store.saveExportedFile({
          projectId: args.projectId,
          fileName: session.exportMeta.fileName,
          format: session.exportMeta.format as ExportFormat,
          width: session.exportMeta.width,
          height: session.exportMeta.height,
          fps: session.exportMeta.fps,
          durationSec: session.exportMeta.durationSec,
          ...(session.exportMeta.outputPath
            ? { outputPath: session.exportMeta.outputPath }
            : {}),
          data: assembled,
        });

        mediaServer.broadcast("project_updated", {
          projectId: saved.project.id,
          revision: saved.project.revision,
          action: "export_completed",
          exportRecord: saved.exportRecord,
        });
        mediaServer.broadcast("projects_changed", {
          projectId: saved.project.id,
        });

        const payload = await buildBridgePayload(saved.project);
        return {
          content: [
            {
              type: "text",
              text: `Saved export "${saved.exportRecord.fileName}" to ${saved.exportRecord.filePath}.`,
            },
          ],
          structuredContent: {
            complete: true,
            exportRecord: saved.exportRecord,
            project: saved.project,
            ...payload,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // --- Transcription, Model Manager & Portable Project Bundle App-Only Tools ---

  registerAppTool(
    server,
    "app_list_models",
    {
      title: "List Transcription Models (UI)",
      description: "Fetch local transcription model catalog, download status, and OS capabilities.",
      inputSchema: z.object({}),
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const [models, transcriptionCapabilities] = await Promise.all([
          modelManager.listModels(),
          modelManager.getCapabilities(),
        ]);
        return {
          content: [{ type: "text", text: `Loaded ${models.length} models.` }],
          structuredContent: {
            models,
            transcriptionCapabilities,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_download_model",
    {
      title: "Download Transcription Model (UI)",
      description: "Start downloading a transcription model asynchronously (progress streams over SSE).",
      inputSchema: z.object({
        modelId: whisperModelIdSchema,
        installRuntime: z.boolean().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const model = await modelManager.startDownload(args.modelId, {
          installRuntime: args.installRuntime,
          waitForCompletion: false,
        });
        const [models, transcriptionCapabilities] = await Promise.all([
          modelManager.listModels(),
          modelManager.getCapabilities(),
        ]);
        return {
          content: [
            { type: "text", text: `Download status for ${args.modelId}: ${model.status}.` },
          ],
          structuredContent: {
            model,
            models,
            transcriptionCapabilities,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_cancel_model_download",
    {
      title: "Cancel Model Download (UI)",
      description: "Cancel an active transcription model download.",
      inputSchema: z.object({
        modelId: whisperModelIdSchema,
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const model = await modelManager.cancelDownload(args.modelId);
        const [models, transcriptionCapabilities] = await Promise.all([
          modelManager.listModels(),
          modelManager.getCapabilities(),
        ]);
        return {
          content: [{ type: "text", text: `Cancelled download for ${args.modelId}.` }],
          structuredContent: {
            model,
            models,
            transcriptionCapabilities,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_delete_model",
    {
      title: "Delete Transcription Model (UI)",
      description: "Remove a downloaded local transcription model from disk.",
      inputSchema: z.object({
        modelId: whisperModelIdSchema,
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        await modelManager.deleteModel(args.modelId);
        const [models, transcriptionCapabilities] = await Promise.all([
          modelManager.listModels(),
          modelManager.getCapabilities(),
        ]);
        return {
          content: [{ type: "text", text: `Deleted model ${args.modelId}.` }],
          structuredContent: {
            deletedModelId: args.modelId,
            models,
            transcriptionCapabilities,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_install_runtime",
    {
      title: "Install Transcription Runtime (UI)",
      description:
        "Install or build a local transcription runtime (cohere-transcribe on macOS Apple Silicon or whisper-cli on Windows).",
      inputSchema: z.object({
        runtime: managedRuntimeSchema,
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = await modelManager.installRuntime(
          args.runtime as ManagedRuntimeName,
        );
        const [models, transcriptionCapabilities] = await Promise.all([
          modelManager.listModels(),
          modelManager.getCapabilities(),
        ]);
        return {
          content: [{ type: "text", text: result.message }],
          structuredContent: {
            ...result,
            models,
            transcriptionCapabilities,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_transcribe_asset",
    {
      title: "Transcribe Asset (UI)",
      description: "Transcribe a project media asset or clip directly on the server.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        assetId: z.string().optional(),
        clipId: z.string().optional(),
        sourceName: z.string().optional(),
        backend: transcriptionBackendSchema.optional(),
        modelId: whisperModelIdSchema.optional(),
        language: z.string().optional(),
        autoGenerateCaptions: z.boolean().optional(),
        captionPreset: captionStylePresetSchema.optional(),
        captionAnimation: textAnimationSchema.optional(),
        maxWordsPerCaption: z.number().int().min(1).max(12).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = await executeProjectTranscription({
          projectId: args.projectId,
          assetId: args.assetId,
          clipId: args.clipId,
          sourceName: args.sourceName,
          backend: args.backend,
          modelId: args.modelId,
          language: args.language,
          autoGenerateCaptions: args.autoGenerateCaptions,
          captionPreset: args.captionPreset,
          captionAnimation: args.captionAnimation,
          maxWordsPerCaption: args.maxWordsPerCaption,
          actor: "user",
        });
        const payload = await buildBridgePayload(result.project);
        return {
          content: [
            {
              type: "text",
              text: `Transcribed "${result.transcript.sourceName}" (${result.transcript.segments.length} segments).`,
            },
          ],
          structuredContent: {
            ...payload,
            transcript: result.transcript,
            createdClipIds: result.createdClipIds,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_save_transcript",
    {
      title: "Save Transcript (UI)",
      description: "Persist a client-captured transcript (e.g. live browser dictation) onto a project.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        transcript: transcriptRecordSchema,
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const record: TranscriptRecord = {
          id: args.transcript.id || createId("tr"),
          projectId: args.projectId,
          ...(args.transcript.assetId ? { assetId: args.transcript.assetId } : {}),
          ...(args.transcript.clipId ? { clipId: args.transcript.clipId } : {}),
          sourceName: args.transcript.sourceName,
          language: args.transcript.language || "en",
          backend: args.transcript.backend,
          ...(args.transcript.modelId ? { modelId: args.transcript.modelId } : {}),
          durationSec: args.transcript.durationSec,
          text: args.transcript.text,
          segments: args.transcript.segments,
          createdAt: args.transcript.createdAt || new Date().toISOString(),
        };
        const saved = await store.addTranscript(args.projectId, record, "user");
        mediaServer.broadcast("transcript_updated", {
          projectId: saved.project.id,
          transcriptId: saved.transcript.id,
          revision: saved.project.revision,
        });
        mediaServer.broadcast("project_updated", {
          projectId: saved.project.id,
          revision: saved.project.revision,
          action: "save_transcript",
        });
        const payload = await buildBridgePayload(saved.project);
        return {
          content: [{ type: "text", text: `Saved transcript "${saved.transcript.sourceName}".` }],
          structuredContent: {
            ...payload,
            transcript: saved.transcript,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_update_transcript",
    {
      title: "Update Transcript (UI)",
      description: "Persist user edits to transcript segment text or timing.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        transcriptId: z.string().min(1),
        segments: z.array(transcriptSegmentSchema),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const saved = await store.updateTranscript(
          args.projectId,
          args.transcriptId,
          args.segments as TranscriptSegment[],
        );
        mediaServer.broadcast("transcript_updated", {
          projectId: saved.project.id,
          transcriptId: saved.transcript.id,
          revision: saved.project.revision,
        });
        mediaServer.broadcast("project_updated", {
          projectId: saved.project.id,
          revision: saved.project.revision,
          action: "update_transcript",
        });
        const payload = await buildBridgePayload(saved.project);
        return {
          content: [{ type: "text", text: `Updated transcript ${args.transcriptId}.` }],
          structuredContent: {
            ...payload,
            transcript: saved.transcript,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_generate_captions",
    {
      title: "Generate Captions From Transcript (UI)",
      description: "Convert a stored transcript into synced CapCut caption clips on the timeline.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        transcriptId: z.string().min(1),
        trackId: z.string().optional(),
        offsetSec: z.number().optional(),
        preset: captionStylePresetSchema.optional(),
        animation: textAnimationSchema.optional(),
        maxWordsPerCaption: z.number().int().min(1).max(12).optional(),
        yPosition: z.number().min(-0.9).max(0.9).optional(),
        replaceExisting: z.boolean().optional(),
        karaokeMode: z.boolean().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = await store.getProject(args.projectId);
        if (!project) {
          throw new Error(`Project not found: ${args.projectId}`);
        }
        const transcript = (project.transcripts ?? []).find(
          (t) => t.id === args.transcriptId,
        );
        if (!transcript) {
          throw new Error(`Transcript not found: ${args.transcriptId}`);
        }
        const linkedClip = transcript.clipId
          ? project.clips.find((c) => c.id === transcript.clipId)
          : undefined;
        const ops = generateCaptionsFromTranscript(transcript, {
          trackId: args.trackId,
          offsetSec: args.offsetSec ?? linkedClip?.startSec ?? 0,
          preset: args.preset ?? "bold-pop",
          animation: args.animation,
          maxWordsPerCaption: args.maxWordsPerCaption ?? 4,
          yPosition: args.yPosition ?? 0.42,
          replaceExisting: args.replaceExisting,
        });
        if (ops.length === 0) {
          throw new Error("Transcript contains no captionable text.");
        }
        if (args.karaokeMode !== undefined && ops[0].op === "add_captions_batch") {
          for (const item of ops[0].captions) {
            item.karaokeMode = args.karaokeMode;
          }
        }
        const result = await store.applyOperations(
          project.id,
          ops,
          "user",
          `Generated captions from "${transcript.sourceName}"`,
        );
        mediaServer.broadcast("project_updated", {
          projectId: result.project.id,
          revision: result.project.revision,
          action: "generate_captions",
          summary: result.summary,
        });
        mediaServer.broadcast("projects_changed", {
          projectId: result.project.id,
        });
        const payload = await buildBridgePayload(result.project);
        return {
          content: [
            {
              type: "text",
              text: `Generated ${result.createdClipIds.length} caption clip(s).`,
            },
          ],
          structuredContent: {
            ...payload,
            createdClipIds: result.createdClipIds,
            summary: result.summary,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_export_project_json",
    {
      title: "Export Project JSON Bundle (UI)",
      description: "Serialize a portable JSON backup bundle for the specified project.",
      inputSchema: z.object({
        projectId: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const bundle = await store.exportProjectBundle(args.projectId);
        const fileName = `${sanitizeBundleSlug(bundle.project.name)}.agyvideo.json`;
        const json = `${JSON.stringify(bundle, null, 2)}\n`;
        return {
          content: [{ type: "text", text: `Exported portable bundle "${fileName}".` }],
          structuredContent: {
            fileName,
            bundle,
            json,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_import_project_json",
    {
      title: "Import Project JSON Bundle (UI)",
      description: "Import and migrate a portable project JSON bundle into Video Studio.",
      inputSchema: z.object({
        json: z.union([z.string().min(2), z.record(z.string(), z.unknown())]),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const imported = await store.importProjectBundle(args.json);
        mediaServer.broadcast("projects_changed", { projectId: imported.id });
        mediaServer.broadcast("project_updated", {
          projectId: imported.id,
          revision: imported.revision,
          action: "import_project_bundle",
        });
        const payload = await buildBridgePayload(imported);
        return {
          content: [
            { type: "text", text: `Imported project "${imported.name}" (${imported.id}).` },
          ],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_detect_silences",
    {
      title: "Detect Silences (UI)",
      description: "Analyze a project media asset or clip on disk for silent dead-air intervals.",
      inputSchema: z.object({
        projectId: z.string().min(1),
        assetId: z.string().optional(),
        clipId: z.string().optional(),
        thresholdDb: z.number().min(-96).max(0).optional(),
        minSilenceSec: z.number().min(0.05).max(30).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = await store.getProject(args.projectId);
        if (!project) {
          throw new Error(`Project not found: ${args.projectId}`);
        }
        const { clip, asset, filePath } = resolveAudioSourceForSilence(
          project,
          args,
        );
        const silences = await detectSilencesInWavFile(filePath, {
          thresholdDb: args.thresholdDb,
          minSilenceSec: args.minSilenceSec,
          ffmpegAvailable: store.ffmpegAvailable,
        });
        const totalSilenceSec = roundSec(
          silences.reduce((sum, s) => sum + s.durationSec, 0),
        );
        return {
          content: [
            {
              type: "text",
              text: `Detected ${silences.length} silence interval(s) (${formatDurationShort(totalSilenceSec)}).`,
            },
          ],
          structuredContent: {
            projectId: project.id,
            ...(asset ? { assetId: asset.id } : {}),
            ...(clip ? { clipId: clip.id } : {}),
            count: silences.length,
            totalSilenceSec,
            silences,
          } as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Lifecycle & Transport Wiring
  // -------------------------------------------------------------------------

  let shuttingDown = false;
  const cleanup = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await mediaServer.close().catch(() => {});
  };

  process.once("SIGINT", () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.stdin.once("end", () => {
    void cleanup();
  });
  process.stdin.once("close", () => {
    void cleanup();
  });

  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void cleanup();
  };

  await server.connect(transport);
}

main().catch((error) => {
  console.error(`[${PLUGIN_NAME}] Fatal server error:`, error);
  process.exit(1);
});
