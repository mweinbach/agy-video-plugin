import type {
  CompositorFrameOptions,
  EngineMediaCapabilities,
  EnginePlaybackState,
  EngineStats,
  ExportOptions,
  ExportResult,
  IVideoEngine,
  MediaUrlResolver,
  PreviewQuality,
} from "../../../shared/engine.js";
import type {
  MediaAsset,
  SilenceRange,
  VideoProject,
} from "../../../shared/types.js";
import {
  detectAudioBeats as detectBeatsFromUrl,
  detectAudioSilences as detectSilencesFromUrl,
  extractAudioWav16k as extractWav16kFromUrl,
} from "./audioExtractor.js";
import { RealtimeAudioMixer } from "./audioMixer.js";
import {
  computeAdaptiveRenderScale,
  MediaPool,
  renderFrameToCanvas,
} from "./compositor.js";
import { detectEngineCapabilities, exportVideoProject } from "./exporter.js";

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

export class VideoEngine implements IVideoEngine {
  private resolveMediaUrl: MediaUrlResolver;
  private project: VideoProject | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private previewOptions: CompositorFrameOptions = {};

  private readonly mediaPool = new MediaPool();
  private readonly audioMixer = new RealtimeAudioMixer();
  private readonly listeners = new Set<(state: EnginePlaybackState) => void>();

  private state: EnginePlaybackState = {
    isPlaying: false,
    currentTimeSec: 0,
    durationSec: 0,
    playbackRate: 1,
    muted: false,
    volume: 1,
    loopRange: null,
  };

  private rafId: number | null = null;
  private lastTickWallMs = 0;
  private renderInFlight = false;
  private renderSerial = 0;
  private disposed = false;
  private previewQuality: PreviewQuality = "auto";
  private lastPreviewScale = 1;
  private isScrubbing = false;
  private lastSeekWallMs = 0;
  private scrubSettleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(resolver?: MediaUrlResolver) {
    this.resolveMediaUrl = resolver ?? (() => null);
  }

  setMediaUrlResolver(resolver: MediaUrlResolver): void {
    this.resolveMediaUrl = resolver;
  }

  setProject(project: VideoProject | null): void {
    const prevProjectId = this.project?.id;
    this.project = project;

    const nextDuration = project ? Math.max(0, project.durationSec) : 0;
    this.state.durationSec = nextDuration;

    if (prevProjectId !== project?.id) {
      this.pause();
      this.state.currentTimeSec = 0;
      this.state.loopRange = null;
    } else if (nextDuration > 0 && this.state.currentTimeSec > nextDuration) {
      this.state.currentTimeSec = nextDuration;
    }

    this.emitState();

    if (project && this.canvas && !this.state.isPlaying) {
      void this.renderCurrentFrame(true);
    }
  }

  attachCanvas(canvas: HTMLCanvasElement | null): void {
    this.canvas = canvas;
    if (canvas && this.project && !this.state.isPlaying) {
      void this.renderCurrentFrame(true);
    }
  }

  /** Optional helper for UI preview toggles (e.g. safe-zones or preview scale). */
  setPreviewOptions(options: CompositorFrameOptions): void {
    this.previewOptions = { ...options };
    if (this.project && this.canvas && !this.state.isPlaying) {
      void this.renderCurrentFrame(true);
    }
  }

  setPreviewQuality(quality: PreviewQuality): void {
    if (this.previewQuality === quality) return;
    this.previewQuality = quality;
    if (this.project && this.canvas && !this.state.isPlaying) {
      void this.renderCurrentFrame(true);
    }
  }

  getPreviewQuality(): PreviewQuality {
    return this.previewQuality;
  }

  getStats(): EngineStats {
    const pool = this.mediaPool.getStats();
    return {
      pooledVideos: pool.pooledVideos,
      pooledImages: pool.pooledImages,
      previewScale: this.lastPreviewScale,
    };
  }

  setPlaybackRate(rate: number): void {
    const clamped = clamp(rate, 0.25, 4);
    if (Math.abs(this.state.playbackRate - clamped) < 0.001) return;
    this.state.playbackRate = clamped;
    this.emitState();
  }

  async extractAudioWav16k(
    asset: MediaAsset,
    clipRange?: { startSec?: number; durationSec?: number },
  ): Promise<Blob | null> {
    if (asset.kind !== "audio" && asset.kind !== "video") return null;
    if (asset.kind === "video" && asset.hasAudio === false) return null;
    const url = this.resolveMediaUrl(asset);
    if (!url) return null;
    return extractWav16kFromUrl(url, clipRange);
  }

  setLoopRange(range: { inSec: number; outSec: number } | null): void {
    if (!range) {
      if (this.state.loopRange === null) return;
      this.state.loopRange = null;
      this.emitState();
      return;
    }
    const maxDur = Math.max(0, this.project?.durationSec ?? this.state.durationSec);
    const inSec = clamp(range.inSec, 0, maxDur);
    const outSec = clamp(range.outSec, 0, maxDur);
    if (outSec <= inSec + 0.05) {
      this.state.loopRange = null;
    } else {
      this.state.loopRange = {
        inSec: Math.round(inSec * 1000) / 1000,
        outSec: Math.round(outSec * 1000) / 1000,
      };
    }
    this.emitState();
  }

  async detectSilences(
    asset: MediaAsset,
    opts?: { thresholdDb?: number; minSilenceSec?: number },
  ): Promise<SilenceRange[]> {
    if (asset.kind !== "audio" && asset.kind !== "video") return [];
    if (asset.kind === "video" && asset.hasAudio === false) return [];
    const url = this.resolveMediaUrl(asset);
    if (!url) return [];
    return detectSilencesFromUrl(url, opts);
  }

  async detectBeats(
    asset: MediaAsset,
    opts?: { maxBeats?: number },
  ): Promise<number[]> {
    if (asset.kind !== "audio" && asset.kind !== "video") return [];
    if (asset.kind === "video" && asset.hasAudio === false) return [];
    const url = this.resolveMediaUrl(asset);
    if (!url) return [];
    return detectBeatsFromUrl(url, opts);
  }

  getCapabilities(): EngineMediaCapabilities {
    return detectEngineCapabilities();
  }

  async preloadAssets(project: VideoProject): Promise<void> {
    await Promise.allSettled([
      this.mediaPool.preloadProject(project, this.resolveMediaUrl),
      this.audioMixer.preloadProjectAudio(project, this.resolveMediaUrl),
    ]);
  }

  async renderFrame(
    project: VideoProject,
    timeSec: number,
    targetCanvas?: HTMLCanvasElement,
    options?: CompositorFrameOptions,
  ): Promise<void> {
    const canvas = targetCanvas ?? this.canvas;
    if (!canvas) return;
    const isAttachedPreview = !targetCanvas || targetCanvas === this.canvas;
    if (isAttachedPreview && options?.showSafeZones !== undefined) {
      this.previewOptions = {
        ...this.previewOptions,
        showSafeZones: options.showSafeZones,
      };
    }
    const isPlaying = Boolean(options?.isPlaying ?? this.previewOptions.isPlaying);
    const adaptiveScale =
      options?.renderScale ??
      (isAttachedPreview
        ? computeAdaptiveRenderScale(
            project,
            this.previewQuality,
            isPlaying || this.isScrubbing,
          )
        : 1);
    if (isAttachedPreview) {
      this.lastPreviewScale = adaptiveScale;
    }
    const mergedOptions: CompositorFrameOptions = {
      ...this.previewOptions,
      ...options,
      renderScale: adaptiveScale,
    };
    await renderFrameToCanvas(
      project,
      Math.max(0, timeSec),
      canvas,
      this.mediaPool,
      this.resolveMediaUrl,
      mergedOptions,
      {
        exactSeek: !isPlaying,
        getFallbackVideoVolume: isPlaying
          ? (clip, trackVolume) => {
              if (this.state.muted || clip.muted) return 0;
              const asset = clip.assetId
                ? project.assets.find((a) => a.id === clip.assetId)
                : undefined;
              const url = asset ? this.resolveMediaUrl(asset) : null;
              if (url && this.audioMixer.hasDecodedAudio(url)) {
                return 0; // Already played sample-accurately by WebAudio mixer.
              }
              return clamp(
                clip.volume * trackVolume * this.state.volume,
                0,
                1,
              );
            }
          : undefined,
      },
    );
  }

  async play(startSec?: number): Promise<void> {
    if (this.disposed || !this.project) return;
    const duration = this.project.durationSec;
    if (duration <= 0) {
      this.pause();
      return;
    }

    const activeLoop = this.state.loopRange;
    if (startSec !== undefined && Number.isFinite(startSec)) {
      this.state.currentTimeSec = clamp(startSec, 0, duration);
    } else if (
      activeLoop &&
      activeLoop.outSec > activeLoop.inSec + 0.05 &&
      (this.state.currentTimeSec < activeLoop.inSec ||
        this.state.currentTimeSec >= activeLoop.outSec - 0.03)
    ) {
      this.state.currentTimeSec = clamp(activeLoop.inSec, 0, duration);
    } else if (this.state.currentTimeSec >= duration - 0.03) {
      this.state.currentTimeSec = 0;
    }

    this.state.isPlaying = true;
    this.lastTickWallMs = performance.now();
    this.emitState();

    await this.audioMixer.start(
      this.project,
      this.state.currentTimeSec,
      this.resolveMediaUrl,
    );

    if (!this.state.isPlaying || this.disposed) return;
    this.scheduleNextTick();
  }

  pause(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    const wasPlaying = this.state.isPlaying;
    this.state.isPlaying = false;
    this.mediaPool.pauseAllVideos();
    this.audioMixer.stop();
    if (wasPlaying) {
      this.emitState();
      if (this.project && this.canvas && !this.disposed) {
        void this.renderCurrentFrame(true);
      }
    }
  }

  async seek(timeSec: number): Promise<void> {
    if (this.disposed) return;
    const duration = this.project?.durationSec ?? 0;
    const nextTime = clamp(timeSec, 0, Math.max(0, duration));
    this.state.currentTimeSec = nextTime;
    this.emitState();

    if (!this.project) return;

    if (this.state.isPlaying) {
      this.lastTickWallMs = performance.now();
      await this.audioMixer.start(this.project, nextTime, this.resolveMediaUrl);
      await this.renderCurrentFrame(false);
    } else {
      const now = performance.now();
      const rapidScrub = now - this.lastSeekWallMs < 180;
      this.lastSeekWallMs = now;
      this.isScrubbing = rapidScrub;

      if (this.scrubSettleTimer !== null) {
        clearTimeout(this.scrubSettleTimer);
        this.scrubSettleTimer = null;
      }
      if (rapidScrub) {
        this.scrubSettleTimer = setTimeout(() => {
          this.scrubSettleTimer = null;
          if (!this.disposed && !this.state.isPlaying && this.isScrubbing) {
            this.isScrubbing = false;
            void this.renderCurrentFrame(true);
          }
        }, 160);
      }

      this.mediaPool.pauseAllVideos();
      await this.renderCurrentFrame(true);
    }
  }

  setMasterAudio(volume: number, muted: boolean): void {
    this.state.volume = clamp(volume, 0, 1);
    this.state.muted = Boolean(muted);
    this.audioMixer.setMasterAudio(this.state.volume, this.state.muted);
    this.emitState();
  }

  getPlaybackState(): EnginePlaybackState {
    return { ...this.state };
  }

  onStateChange(listener: (state: EnginePlaybackState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async exportProject(
    project: VideoProject,
    options: ExportOptions,
  ): Promise<ExportResult> {
    const wasPlaying = this.state.isPlaying;
    if (wasPlaying) {
      this.pause();
    }
    return exportVideoProject(project, this.resolveMediaUrl, options);
  }

  async generateThumbnail(
    asset: MediaAsset,
    atSec = 0.5,
  ): Promise<string | null> {
    if (asset.kind !== "video" && asset.kind !== "image") return null;
    const url = this.resolveMediaUrl(asset);
    if (!url) return null;

    const thumbCanvas = document.createElement("canvas");
    const maxW = 240;

    if (asset.kind === "image") {
      const entry = this.mediaPool.getImage(asset, url);
      const ok = await entry.ready;
      if (!ok || entry.element.naturalWidth === 0) return null;
      const ratio = Math.min(1, maxW / entry.element.naturalWidth);
      thumbCanvas.width = Math.max(2, Math.round(entry.element.naturalWidth * ratio));
      thumbCanvas.height = Math.max(2, Math.round(entry.element.naturalHeight * ratio));
      const ctx = thumbCanvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(entry.element, 0, 0, thumbCanvas.width, thumbCanvas.height);
      try {
        return thumbCanvas.toDataURL("image/jpeg", 0.72);
      } catch {
        return null;
      }
    }

    // Video thumbnail via temporary CORS-safe video element.
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";

    try {
      const loaded = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 6000);
        video.onloadeddata = () => {
          clearTimeout(timer);
          resolve(true);
        };
        video.onerror = () => {
          clearTimeout(timer);
          resolve(false);
        };
        video.src = url;
        video.load();
      });
      if (!loaded || video.videoWidth === 0) return null;

      const targetSec = clamp(
        atSec,
        0,
        Math.max(0, (Number.isFinite(video.duration) ? video.duration : 1) - 0.1),
      );
      if (targetSec > 0.02) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          video.onseeked = () => {
            clearTimeout(timer);
            resolve();
          };
          try {
            video.currentTime = targetSec;
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
      }

      const ratio = Math.min(1, maxW / video.videoWidth);
      thumbCanvas.width = Math.max(2, Math.round(video.videoWidth * ratio));
      thumbCanvas.height = Math.max(2, Math.round(video.videoHeight * ratio));
      const ctx = thumbCanvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(video, 0, 0, thumbCanvas.width, thumbCanvas.height);
      return thumbCanvas.toDataURL("image/jpeg", 0.72);
    } catch {
      return null;
    } finally {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  async extractWaveform(
    asset: MediaAsset,
    bucketCount = 64,
  ): Promise<number[] | null> {
    if (asset.kind !== "audio" && asset.kind !== "video") return null;
    if (asset.kind === "video" && asset.hasAudio === false) return null;
    const url = this.resolveMediaUrl(asset);
    if (!url || typeof OfflineAudioContext === "undefined") return null;

    const buckets = clamp(Math.round(bucketCount), 8, 256);
    const decodeCtx = new OfflineAudioContext(1, 1, 44100);
    try {
      const buffer = await this.audioMixer.cache.load(url, decodeCtx);
      if (!buffer || buffer.length === 0) return null;

      const ch0 = buffer.getChannelData(0);
      const step = Math.max(1, Math.floor(ch0.length / buckets));
      const peaks: number[] = [];
      let globalMax = 0.001;

      for (let i = 0; i < buckets; i += 1) {
        const start = i * step;
        const end = Math.min(ch0.length, start + step);
        let peak = 0;
        const stride = Math.max(1, Math.floor((end - start) / 256));
        for (let j = start; j < end; j += stride) {
          const abs = Math.abs(ch0[j]);
          if (abs > peak) peak = abs;
        }
        peaks.push(peak);
        if (peak > globalMax) globalMax = peak;
      }

      return peaks.map((p) =>
        Math.round(clamp(p / globalMax, 0.05, 1) * 1000) / 1000,
      );
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.scrubSettleTimer !== null) {
      clearTimeout(this.scrubSettleTimer);
      this.scrubSettleTimer = null;
    }
    this.pause();
    this.mediaPool.dispose();
    this.audioMixer.dispose();
    this.listeners.clear();
    this.canvas = null;
    this.project = null;
  }

  private scheduleNextTick(): void {
    if (!this.state.isPlaying || this.disposed) return;
    this.rafId = requestAnimationFrame((nowMs) => {
      if (!this.state.isPlaying || !this.project || this.disposed) return;

      const dtSec = Math.min(0.1, Math.max(0, (nowMs - this.lastTickWallMs) / 1000));
      this.lastTickWallMs = nowMs;

      const nextTime = this.state.currentTimeSec + dtSec * this.state.playbackRate;
      const duration = this.project.durationSec;
      const activeLoop = this.state.loopRange;

      if (
        activeLoop &&
        activeLoop.outSec > activeLoop.inSec + 0.05 &&
        nextTime >= Math.min(duration, activeLoop.outSec)
      ) {
        const loopIn = clamp(activeLoop.inSec, 0, duration);
        this.state.currentTimeSec = loopIn;
        this.emitState();
        void this.audioMixer.start(this.project, loopIn, this.resolveMediaUrl);
        if (!this.renderInFlight) {
          this.renderInFlight = true;
          void this.renderCurrentFrame(false).finally(() => {
            this.renderInFlight = false;
          });
        }
        this.scheduleNextTick();
        return;
      }

      if (nextTime >= duration) {
        this.state.currentTimeSec = duration;
        this.pause();
        this.emitState();
        void this.renderCurrentFrame(true);
        return;
      }

      this.state.currentTimeSec = nextTime;
      this.emitState();

      if (!this.renderInFlight) {
        this.renderInFlight = true;
        void this.renderCurrentFrame(false).finally(() => {
          this.renderInFlight = false;
        });
      }

      this.scheduleNextTick();
    });
  }

  private async renderCurrentFrame(exactSeek: boolean): Promise<void> {
    if (!this.project || !this.canvas || this.disposed) return;
    const serial = ++this.renderSerial;
    const projectSnap = this.project;
    const timeSnap = this.state.currentTimeSec;

    await this.renderFrame(projectSnap, timeSnap, this.canvas, {
      ...this.previewOptions,
      isPlaying: !exactSeek,
    });

    // If a newer seek arrived while we were awaiting a video frame, render latest immediately.
    if (
      exactSeek &&
      serial !== this.renderSerial &&
      !this.state.isPlaying &&
      this.project &&
      this.canvas &&
      !this.disposed
    ) {
      await this.renderFrame(
        this.project,
        this.state.currentTimeSec,
        this.canvas,
        {
          ...this.previewOptions,
          isPlaying: false,
        },
      );
    }
  }

  private emitState(): void {
    const snapshot = this.getPlaybackState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }
}

export function createVideoEngine(resolver?: MediaUrlResolver): IVideoEngine {
  return new VideoEngine(resolver);
}
