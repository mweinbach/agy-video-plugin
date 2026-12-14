import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import {
  EXPORT_QUALITY_PRESETS,
  type EngineMediaCapabilities,
  type ExportEncoderKind,
  type ExportOptions,
  type ExportProgress,
  type ExportResult,
  type MediaUrlResolver,
} from "../../../shared/engine.js";
import type { ExportFormat, VideoProject } from "../../../shared/types.js";
import { renderMixedAudioBuffer } from "./audioMixer.js";
import { MediaPool, renderFrameToCanvas } from "./compositor.js";

const H264_4K_CODECS = [
  "avc1.640034", // High Profile L5.2 (4K60)
  "avc1.640033", // High Profile L5.1 (4K30)
];

const H264_CANDIDATE_CODECS = [
  "avc1.64002a", // High Profile L4.2 (1080p60)
  "avc1.640028", // High Profile L4.0 (1080p30)
  "avc1.4d0028", // Main Profile L4.0
  "avc1.420028", // Baseline Profile L4.0
  "avc1.42001f", // Baseline Profile L3.1 (720p)
  "avc1.42E01E", // Constrained Baseline L3.0
];

const RECORDER_CANDIDATE_MIMES = [
  "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
  "video/mp4",
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];

function ensureEvenDimension(value: number): number {
  const clamped = Math.max(16, Math.min(4096, Math.round(value)));
  return clamped % 2 === 0 ? clamped : clamped + 1;
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Export cancelled", "AbortError");
  }
}

export function detectEngineCapabilities(): EngineMediaCapabilities {
  const webCodecsVideo =
    typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
  const webCodecsAudio =
    typeof AudioEncoder !== "undefined" && typeof AudioData !== "undefined";
  const mediaRecorder = typeof MediaRecorder !== "undefined";

  const supportedRecorderMimeTypes: string[] = [];
  if (mediaRecorder && typeof MediaRecorder.isTypeSupported === "function") {
    for (const mime of RECORDER_CANDIDATE_MIMES) {
      try {
        if (MediaRecorder.isTypeSupported(mime)) {
          supportedRecorderMimeTypes.push(mime);
        }
      } catch {
        // Ignore unsupported query error.
      }
    }
  }

  const hasMp4Recorder = supportedRecorderMimeTypes.some((m) =>
    m.startsWith("video/mp4"),
  );
  const preferredExportFormat: ExportFormat =
    webCodecsVideo || hasMp4Recorder ? "mp4" : "webm";

  return {
    webCodecsVideo,
    webCodecsAudio,
    mediaRecorder,
    supportedRecorderMimeTypes,
    preferredExportFormat,
  };
}

async function findSupportedVideoConfig(
  width: number,
  height: number,
  fps: number,
  bitrate: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === "undefined") return null;

  const isAbove1080p = width * height > 1920 * 1080;
  const codecs = isAbove1080p
    ? [...H264_4K_CODECS, ...H264_CANDIDATE_CODECS]
    : H264_CANDIDATE_CODECS;

  for (const codec of codecs) {
    const configs: VideoEncoderConfig[] = [
      {
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration: "prefer-hardware",
      },
      {
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
      },
    ];

    for (const config of configs) {
      try {
        const support = await VideoEncoder.isConfigSupported(config);
        if (support.supported) {
          return support.config ?? config;
        }
      } catch {
        // Try next candidate.
      }
    }
  }
  return null;
}

async function findSupportedAudioConfig(
  numberOfChannels: number,
  sampleRate: number,
  bitrate: number,
): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
    return null;
  }

  const candidates: AudioEncoderConfig[] = [
    {
      codec: "mp4a.40.2",
      numberOfChannels,
      sampleRate,
      bitrate,
    },
    {
      codec: "mp4a.40.2",
      numberOfChannels: 2,
      sampleRate: 48000,
      bitrate: 128_000,
    },
  ];

  for (const config of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(config);
      if (support.supported) {
        return support.config ?? config;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

async function waitForEncoderDrain(
  encoder: VideoEncoder,
  maxQueue = 8,
): Promise<void> {
  while (encoder.encodeQueueSize > maxQueue && encoder.state === "configured") {
    await new Promise<void>((resolve) => setTimeout(resolve, 6));
  }
}

async function exportWithWebCodecsMp4(
  project: VideoProject,
  resolveMediaUrl: MediaUrlResolver,
  width: number,
  height: number,
  fps: number,
  durationSec: number,
  videoBitrate: number,
  audioBitrate: number,
  includeAudio: boolean,
  signal: AbortSignal | undefined,
  report: (update: Partial<ExportProgress>) => void,
): Promise<ExportResult | null> {
  const startWall = performance.now();
  const totalFrames = Math.max(1, Math.ceil(durationSec * fps));

  report({
    stage: "preparing",
    progress: 0.02,
    currentFrame: 0,
    totalFrames,
    message: "Checking hardware H.264 WebCodecs encoder...",
  });

  const videoConfig = await findSupportedVideoConfig(
    width,
    height,
    fps,
    videoBitrate,
  );
  if (!videoConfig) {
    return null; // Caller will automatically use MediaRecorder fallback.
  }

  throwIfAborted(signal);

  // Render mixed offline audio track first (if any audible audio exists).
  let audioBuffer: AudioBuffer | null = null;
  let audioConfig: AudioEncoderConfig | null = null;
  if (includeAudio) {
    report({
      stage: "preparing",
      progress: 0.05,
      message: "Mixing audio tracks...",
    });
    try {
      audioBuffer = await renderMixedAudioBuffer(
        project,
        resolveMediaUrl,
        48000,
        signal,
      );
      if (audioBuffer) {
        const candidate = await findSupportedAudioConfig(
          audioBuffer.numberOfChannels,
          audioBuffer.sampleRate,
          audioBitrate,
        );
        if (
          candidate &&
          candidate.numberOfChannels === audioBuffer.numberOfChannels &&
          candidate.sampleRate === audioBuffer.sampleRate
        ) {
          audioConfig = candidate;
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      audioBuffer = null;
      audioConfig = null;
    }
  }

  throwIfAborted(signal);

  const exportPool = new MediaPool();
  const exportCanvas = document.createElement("canvas");
  exportCanvas.width = width;
  exportCanvas.height = height;

  let videoEncoder: VideoEncoder | null = null;
  let audioEncoder: AudioEncoder | null = null;
  let encoderError: Error | null = null;

  try {
    report({
      stage: "preparing",
      progress: 0.08,
      message: "Preloading project media...",
    });
    await exportPool.preloadProject(project, resolveMediaUrl);
    throwIfAborted(signal);

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: {
        codec: "avc",
        width,
        height,
        frameRate: fps,
      },
      ...(audioConfig
        ? {
            audio: {
              codec: "aac",
              numberOfChannels: audioConfig.numberOfChannels,
              sampleRate: audioConfig.sampleRate,
            },
          }
        : {}),
      fastStart: "in-memory",
      firstTimestampBehavior: "offset",
    });

    videoEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        muxer.addVideoChunk(chunk, meta);
      },
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });
    videoEncoder.configure(videoConfig);

    const frameDurationUs = Math.round(1_000_000 / fps);
    const keyFrameInterval = Math.max(1, Math.round(fps * 2));
    const EMA_ALPHA = 0.18;
    let emaFrameMs: number | null = null;

    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
      throwIfAborted(signal);
      if (encoderError) throw encoderError;

      const frameStartWall = performance.now();
      const timeSec = frameIdx / fps;
      await renderFrameToCanvas(
        project,
        timeSec,
        exportCanvas,
        exportPool,
        resolveMediaUrl,
        {
          width,
          height,
          renderScale: 1,
          showSafeZones: false,
          isPlaying: false,
        },
        { exactSeek: true },
      );

      await waitForEncoderDrain(videoEncoder, 8);
      throwIfAborted(signal);
      if (encoderError) throw encoderError;

      const timestampUs = Math.round((frameIdx * 1_000_000) / fps);
      const frame = new VideoFrame(exportCanvas, {
        timestamp: timestampUs,
        duration: frameDurationUs,
      });

      try {
        videoEncoder.encode(frame, {
          keyFrame: frameIdx % keyFrameInterval === 0,
        });
      } finally {
        frame.close();
      }

      const frameMs = Math.max(0.5, performance.now() - frameStartWall);
      emaFrameMs =
        emaFrameMs === null
          ? frameMs
          : emaFrameMs * (1 - EMA_ALPHA) + frameMs * EMA_ALPHA;

      const elapsedMs = Math.round(performance.now() - startWall);
      const remainingFrames = Math.max(0, totalFrames - (frameIdx + 1));
      const fraction = (frameIdx + 1) / totalFrames;
      const estimatedRemainingMs =
        frameIdx >= 1
          ? Math.max(0, Math.round(emaFrameMs * remainingFrames))
          : undefined;

      report({
        stage: "rendering",
        progress: 0.1 + fraction * (audioConfig ? 0.72 : 0.84),
        currentFrame: frameIdx + 1,
        totalFrames,
        elapsedMs,
        estimatedRemainingMs,
        message: `Rendering frame ${frameIdx + 1} / ${totalFrames}`,
      });

      await yieldToUi();
    }

    report({
      stage: "encoding",
      progress: audioConfig ? 0.84 : 0.94,
      message: "Flushing video encoder...",
    });
    await videoEncoder.flush();
    if (encoderError) throw encoderError;

    // Encode offline mixed AudioBuffer to AAC if available.
    if (audioBuffer && audioConfig) {
      throwIfAborted(signal);
      report({
        stage: "encoding",
        progress: 0.88,
        message: "Encoding AAC audio track...",
      });

      audioEncoder = new AudioEncoder({
        output: (chunk, meta) => {
          muxer.addAudioChunk(chunk, meta);
        },
        error: (err) => {
          encoderError = err instanceof Error ? err : new Error(String(err));
        },
      });
      audioEncoder.configure(audioConfig);

      const channels = audioBuffer.numberOfChannels;
      const sampleRate = audioBuffer.sampleRate;
      const totalSamples = audioBuffer.length;
      const chunkFrames = 1024;

      for (let offset = 0; offset < totalSamples; offset += chunkFrames) {
        throwIfAborted(signal);
        if (encoderError) throw encoderError;

        const frames = Math.min(chunkFrames, totalSamples - offset);
        const planar = new Float32Array(frames * channels);
        for (let ch = 0; ch < channels; ch += 1) {
          const chData = audioBuffer.getChannelData(ch);
          planar.set(chData.subarray(offset, offset + frames), ch * frames);
        }

        const audioData = new AudioData({
          format: "f32-planar",
          sampleRate,
          numberOfFrames: frames,
          numberOfChannels: channels,
          timestamp: Math.round((offset / sampleRate) * 1_000_000),
          data: planar,
        });

        try {
          audioEncoder.encode(audioData);
        } finally {
          audioData.close();
        }
      }

      await audioEncoder.flush();
      if (encoderError) throw encoderError;
    }

    report({
      stage: "muxing",
      progress: 0.96,
      message: "Finalizing MP4 container...",
    });
    muxer.finalize();

    const blob = new Blob([target.buffer], { type: "video/mp4" });
    const renderTimeMs = Math.round(performance.now() - startWall);

    report({
      stage: "completed",
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      elapsedMs: renderTimeMs,
      estimatedRemainingMs: 0,
      message: "MP4 export ready",
    });

    return {
      blob,
      mimeType: "video/mp4",
      format: "mp4",
      width,
      height,
      fps,
      durationSec,
      sizeBytes: blob.size,
      encoder: "webcodecs-mp4",
      renderTimeMs,
    };
  } finally {
    exportPool.dispose();
    if (videoEncoder && videoEncoder.state !== "closed") {
      try {
        if (videoEncoder.state === "configured") {
          videoEncoder.reset();
        }
        videoEncoder.close();
      } catch {
        // Ignore close errors.
      }
    }
    if (audioEncoder && audioEncoder.state !== "closed") {
      try {
        if (audioEncoder.state === "configured") {
          audioEncoder.reset();
        }
        audioEncoder.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function pickRecorderMimeType(requestedFormat: ExportFormat): {
  mimeType: string;
  resolvedFormat: ExportFormat;
  encoder: ExportEncoderKind;
} {
  const caps = detectEngineCapabilities();
  if (requestedFormat === "mp4") {
    const mp4 = caps.supportedRecorderMimeTypes.find((m) =>
      m.startsWith("video/mp4"),
    );
    if (mp4) {
      return {
        mimeType: mp4,
        resolvedFormat: "mp4",
        encoder: "mediarecorder-mp4",
      };
    }
  }
  const webm = caps.supportedRecorderMimeTypes.find((m) =>
    m.startsWith("video/webm"),
  );
  if (webm) {
    return {
      mimeType: webm,
      resolvedFormat: "webm",
      encoder: "mediarecorder-webm",
    };
  }
  const fallback = caps.supportedRecorderMimeTypes[0] ?? "video/webm";
  const isMp4 = fallback.startsWith("video/mp4");
  return {
    mimeType: fallback,
    resolvedFormat: isMp4 ? "mp4" : "webm",
    encoder: isMp4 ? "mediarecorder-mp4" : "mediarecorder-webm",
  };
}

async function exportWithMediaRecorder(
  project: VideoProject,
  resolveMediaUrl: MediaUrlResolver,
  requestedFormat: ExportFormat,
  width: number,
  height: number,
  fps: number,
  durationSec: number,
  videoBitrate: number,
  audioBitrate: number,
  includeAudio: boolean,
  signal: AbortSignal | undefined,
  report: (update: Partial<ExportProgress>) => void,
): Promise<ExportResult> {
  if (typeof MediaRecorder === "undefined") {
    throw new Error(
      "Neither WebCodecs VideoEncoder nor MediaRecorder is available in this runtime.",
    );
  }

  const startWall = performance.now();
  const totalFrames = Math.max(1, Math.ceil(durationSec * fps));
  const { mimeType, resolvedFormat, encoder } =
    pickRecorderMimeType(requestedFormat);

  report({
    stage: "preparing",
    progress: 0.05,
    currentFrame: 0,
    totalFrames,
    message: `Preparing ${resolvedFormat.toUpperCase()} recorder...`,
  });

  const exportPool = new MediaPool();
  const exportCanvas = document.createElement("canvas");
  exportCanvas.width = width;
  exportCanvas.height = height;

  let audioCtx: AudioContext | null = null;
  let audioSource: AudioBufferSourceNode | null = null;

  try {
    await exportPool.preloadProject(project, resolveMediaUrl);
    throwIfAborted(signal);

    // Paint initial frame before starting MediaRecorder stream.
    await renderFrameToCanvas(
      project,
      0,
      exportCanvas,
      exportPool,
      resolveMediaUrl,
      { width, height, renderScale: 1, showSafeZones: false, isPlaying: false },
      { exactSeek: true },
    );

    const stream = exportCanvas.captureStream(fps);

    if (includeAudio) {
      try {
        const audioBuffer = await renderMixedAudioBuffer(
          project,
          resolveMediaUrl,
          48000,
          signal,
        );
        if (audioBuffer && typeof AudioContext !== "undefined") {
          audioCtx = new AudioContext();
          if (audioCtx.state === "suspended") {
            await audioCtx.resume().catch(() => {});
          }
          const dest = audioCtx.createMediaStreamDestination();
          audioSource = audioCtx.createBufferSource();
          audioSource.buffer = audioBuffer;
          audioSource.connect(dest);
          for (const track of dest.stream.getAudioTracks()) {
            stream.addTrack(track);
          }
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
      }
    }

    throwIfAborted(signal);

    const chunks: BlobPart[] = [];
    const recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: videoBitrate,
      audioBitsPerSecond: audioBitrate,
    });

    const stoppedPromise = new Promise<void>((resolve, reject) => {
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = () => resolve();
      recorder.onerror = (ev) => {
        reject(
          new Error(
            (ev as unknown as { error?: Error }).error?.message ||
              "MediaRecorder failed during export",
          ),
        );
      };
    });

    const onAbort = () => {
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // Ignore stop errors.
        }
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    recorder.start(250);
    if (audioSource) {
      audioSource.start(0);
    }

    const recordStart = performance.now();
    const frameIntervalMs = 1000 / fps;

    try {
      while (true) {
        throwIfAborted(signal);
        const elapsedSec = (performance.now() - recordStart) / 1000;
        if (elapsedSec >= durationSec) break;

        await renderFrameToCanvas(
          project,
          elapsedSec,
          exportCanvas,
          exportPool,
          resolveMediaUrl,
          {
            width,
            height,
            renderScale: 1,
            showSafeZones: false,
            isPlaying: true,
          },
          { exactSeek: false },
        );

        const currentFrame = Math.min(
          totalFrames,
          Math.max(1, Math.floor(elapsedSec * fps)),
        );
        const fraction = Math.min(1, elapsedSec / durationSec);
        report({
          stage: "rendering",
          progress: 0.1 + fraction * 0.85,
          currentFrame,
          totalFrames,
          elapsedMs: Math.round(performance.now() - startWall),
          estimatedRemainingMs: Math.max(
            0,
            Math.round((durationSec - elapsedSec) * 1000),
          ),
          message: `Recording ${resolvedFormat.toUpperCase()} (${Math.round(fraction * 100)}%)`,
        });

        await new Promise((r) => setTimeout(r, Math.max(8, frameIntervalMs * 0.75)));
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (audioSource) {
        try {
          audioSource.stop();
        } catch {
          // Ignore stop errors.
        }
      }
      if (recorder.state !== "inactive") {
        recorder.stop();
      }
      for (const track of stream.getTracks()) {
        track.stop();
      }
    }

    await stoppedPromise;
    throwIfAborted(signal);

    const blobType = mimeType.split(";")[0] || `video/${resolvedFormat}`;
    const blob = new Blob(chunks, { type: blobType });
    const renderTimeMs = Math.round(performance.now() - startWall);

    report({
      stage: "completed",
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      elapsedMs: renderTimeMs,
      estimatedRemainingMs: 0,
      message: `${resolvedFormat.toUpperCase()} export ready`,
    });

    return {
      blob,
      mimeType: blobType,
      format: resolvedFormat,
      width,
      height,
      fps,
      durationSec,
      sizeBytes: blob.size,
      encoder,
      renderTimeMs,
    };
  } finally {
    exportPool.dispose();
    if (audioCtx) {
      audioCtx.close().catch(() => {});
    }
  }
}

/**
 * Self-contained cross-platform exporter:
 * - Uses WebCodecs H.264 + AAC + `mp4-muxer` when MP4 is requested and supported
 * - Automatically falls back to MediaRecorder (MP4 or WebM) otherwise.
 */
export async function exportVideoProject(
  project: VideoProject,
  resolveMediaUrl: MediaUrlResolver,
  options: ExportOptions,
): Promise<ExportResult> {
  const qualityPreset = EXPORT_QUALITY_PRESETS[options.quality ?? "standard"];
  const width = ensureEvenDimension(
    options.width ?? Math.round(project.width * qualityPreset.scale),
  );
  const height = ensureEvenDimension(
    options.height ?? Math.round(project.height * qualityPreset.scale),
  );
  const fps = Math.max(12, Math.min(60, Math.round(options.fps ?? project.fps ?? 30)));
  const durationSec = Math.max(0.5, project.durationSec > 0 ? project.durationSec : 1);
  const totalFrames = Math.max(1, Math.ceil(durationSec * fps));
  const includeAudio = options.includeAudio !== false;
  const startWall = performance.now();

  const report = (update: Partial<ExportProgress>) => {
    options.onProgress?.({
      stage: update.stage ?? "rendering",
      progress: update.progress ?? 0,
      currentFrame: update.currentFrame ?? 0,
      totalFrames: update.totalFrames ?? totalFrames,
      elapsedMs: update.elapsedMs ?? Math.round(performance.now() - startWall),
      estimatedRemainingMs: update.estimatedRemainingMs,
      message: update.message,
    });
  };

  try {
    throwIfAborted(options.signal);

    if (options.format === "mp4") {
      const mp4Result = await exportWithWebCodecsMp4(
        project,
        resolveMediaUrl,
        width,
        height,
        fps,
        durationSec,
        qualityPreset.videoBitrate,
        qualityPreset.audioBitrate,
        includeAudio,
        options.signal,
        report,
      );
      if (mp4Result) {
        return mp4Result;
      }
    }

    return await exportWithMediaRecorder(
      project,
      resolveMediaUrl,
      options.format,
      width,
      height,
      fps,
      durationSec,
      qualityPreset.videoBitrate,
      qualityPreset.audioBitrate,
      includeAudio,
      options.signal,
      report,
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      report({ stage: "cancelled", message: "Export cancelled" });
    } else {
      report({
        stage: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }
}
