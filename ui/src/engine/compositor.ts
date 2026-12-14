import {
  evaluateClipTransformAtTime,
  getActiveVisualClipsAtTime,
} from "../../../shared/timeline.js";
import type {
  CompositorFrameOptions,
  MediaUrlResolver,
  PreviewQuality,
} from "../../../shared/engine.js";
import type {
  ChromaKeyConfig,
  Clip,
  ClipFilter,
  ClipMask,
  ClipTransform,
  GeneratorConfig,
  MediaAsset,
  TextOverlay,
  TransitionSpec,
  VideoProject,
} from "../../../shared/types.js";

const FONT_STACK =
  '"Inter", "SF Pro Display", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

interface CachedVideoEntry {
  url: string;
  element: HTMLVideoElement;
  ready: Promise<boolean>;
  cancelReadyTimer: () => void;
  readyWatchers: Set<() => void>;
  detachReadyWatchers: (() => void) | null;
  lastGoodFrame: HTMLCanvasElement | null;
  lastGoodFrameTimeSec: number | null;
  lastNudgedKey: string | null;
  wasActive: boolean;
  activeClipId: string | null;
  lastResyncWallMs: number;
  lastPrewarmTargetSec: number | null;
  autoplayMutedFallback: boolean;
  playPending: boolean;
  playEpoch: number;
}

interface CachedImageEntry {
  url: string;
  element: HTMLImageElement;
  ready: Promise<boolean>;
  readyWatchers: Set<() => void>;
  detachReadyWatchers: (() => void) | null;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function easeOutCubic(t: number): number {
  const c = clamp(t, 0, 1);
  return 1 - Math.pow(1 - c, 3);
}

function easeInOutCubic(t: number): number {
  const c = clamp(t, 0, 1);
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
}

function easeOutBack(t: number): number {
  const c = clamp(t, 0, 1);
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(c - 1, 3) + c1 * Math.pow(c - 1, 2);
}

export const DEFAULT_MAX_POOLED_VIDEOS = 6;
export const DEFAULT_MAX_POOLED_IMAGES = 64;

/**
 * Computes preview render scale based on user-selected `PreviewQuality`.
 * - `"full"`: always `1.0x`.
 * - `"half"`: always `0.5x`.
 * - `"auto"`: full crisp `1.0x` for all standard canvases up to `2160px` max edge
 *   (including 1080×1920, 1920×1080, 1080×1080, 1080×1350, and 1440p) during BOTH
 *   playback and pause so the canvas never blurs or resizes/flashes on play/pause.
 *   Only caps huge >2160px (4K+) canvases to a steady 1920px max edge.
 * Export always passes explicit `renderScale: 1` and never calls this helper.
 */
export function computeAdaptiveRenderScale(
  project: VideoProject,
  quality: PreviewQuality,
  _isActiveMotion = false,
): number {
  if (quality === "full") return 1;
  if (quality === "half") return 0.5;
  const maxDim = Math.max(project.width, project.height);
  if (maxDim > 2160) {
    return Math.round(Math.min(1, 1920 / maxDim) * 1000) / 1000;
  }
  return 1;
}

export interface MediaPoolOptions {
  maxVideos?: number;
  maxImages?: number;
}

/**
 * LRU-bounded pool of CORS-safe (`crossOrigin = "anonymous"`) HTMLVideoElement &
 * HTMLImageElement instances keyed by asset ID. Prevents hardware video decoder
 * exhaustion on large projects and keeps the canvas untainted so WebCodecs
 * `VideoFrame(canvas)` and `captureStream()` always succeed.
 */
// Reusable 4x4 probe canvas used ONLY during paused preview renders to detect
// macOS Electron VideoToolbox GPU surface eviction (where `drawImage(pausedVideo)`
// paints all-black/transparent despite `readyState >= 2`). Never called in 60fps playback.
let videoProbeCanvas: HTMLCanvasElement | null = null;
let videoProbeCtx: CanvasRenderingContext2D | null = null;

function probeVideoFrameHasContent(video: HTMLVideoElement): boolean {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
    return false;
  }
  if (typeof document === "undefined") return true;
  try {
    if (!videoProbeCanvas) {
      const c = document.createElement("canvas");
      c.width = 4;
      c.height = 4;
      videoProbeCanvas = c;
      videoProbeCtx = c.getContext("2d", { willReadFrequently: true });
    }
    if (
      !videoProbeCtx ||
      typeof videoProbeCtx.drawImage !== "function" ||
      typeof videoProbeCtx.getImageData !== "function"
    ) {
      return true;
    }
    videoProbeCtx.clearRect(0, 0, 4, 4);
    videoProbeCtx.drawImage(video, 0, 0, 4, 4);
    const data = videoProbeCtx.getImageData(0, 0, 4, 4).data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0 && (data[i] > 2 || data[i + 1] > 2 || data[i + 2] > 2)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function captureVideoSnapshot(
  entry: CachedVideoEntry,
  maxDim = 1080,
): boolean {
  const vid = entry.element;
  if (
    typeof document === "undefined" ||
    vid.readyState < 2 ||
    vid.videoWidth === 0 ||
    vid.videoHeight === 0 ||
    vid.seeking
  ) {
    return false;
  }
  try {
    const ratio = Math.min(1, maxDim / Math.max(vid.videoWidth, vid.videoHeight));
    const w = Math.max(2, Math.round(vid.videoWidth * ratio));
    const h = Math.max(2, Math.round(vid.videoHeight * ratio));
    let snap = entry.lastGoodFrame;
    if (!snap) {
      snap = document.createElement("canvas");
      entry.lastGoodFrame = snap;
    }
    if (snap.width !== w) snap.width = w;
    if (snap.height !== h) snap.height = h;
    const ctx = snap.getContext("2d");
    if (!ctx || typeof ctx.drawImage !== "function") return false;
    ctx.drawImage(vid, 0, 0, w, h);
    entry.lastGoodFrameTimeSec = Number.isFinite(vid.currentTime)
      ? vid.currentTime
      : null;
    return true;
  } catch {
    return false;
  }
}

/**
 * One-shot silent muted decode nudge (`play -> wait 1 frame -> captureSnapshot -> pause`)
 * for paused videos in Electron/macOS VideoToolbox when a freshly mounted or freshly
 * seeked paused `<video>` stalls at `readyState < 2` or returns a blank GPU surface.
 */
async function nudgePausedVideoDecode(
  entry: CachedVideoEntry,
  targetSec: number,
  shouldAbort?: () => boolean,
): Promise<boolean> {
  if (shouldAbort?.()) return false;
  const video = entry.element;
  const key = `${Math.round(targetSec * 10) / 10}`;
  if (entry.lastNudgedKey === key) return false;
  entry.lastNudgedKey = key;

  if (video.preload !== "auto") {
    video.preload = "auto";
  }

  const prevMuted = video.muted;
  video.muted = true;
  const epochBefore = entry.playEpoch;

  try {
    const playPromise = video.play();
    if (playPromise && typeof playPromise.then === "function") {
      await Promise.race([
        playPromise.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 140)),
      ]);
    }
  } catch {
    video.muted = prevMuted;
    return false;
  }

  if (shouldAbort?.() || entry.playEpoch !== epochBefore) {
    // User started real playback or aborted during nudge — do NOT pause!
    return false;
  }

  // Wait for 1 decoded video frame (via requestVideoFrameCallback if available, else short settle).
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener("loadeddata", onData);
      video.removeEventListener("canplay", onData);
      resolve();
    };
    const onData = () => {
      if (video.readyState >= 2 && video.videoWidth > 0) done();
    };
    const timer = setTimeout(done, 110);
    const rvfc = (
      video as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
      }
    ).requestVideoFrameCallback;
    if (typeof rvfc === "function") {
      try {
        rvfc.call(video, done);
      } catch {
        // Fallback to timer/events.
      }
    }
    video.addEventListener("loadeddata", onData);
    video.addEventListener("canplay", onData);
  });

  if (shouldAbort?.() || entry.playEpoch !== epochBefore) {
    return false;
  }

  const captured =
    video.readyState >= 2 &&
    video.videoWidth > 0 &&
    !video.seeking &&
    probeVideoFrameHasContent(video)
      ? captureVideoSnapshot(entry)
      : false;

  entry.playEpoch += 1;
  entry.playPending = false;
  if (!video.paused) {
    video.pause();
  }
  video.muted = true;
  return captured;
}

export class MediaPool {
  private videos = new Map<string, CachedVideoEntry>();
  private images = new Map<string, CachedImageEntry>();
  private videoHost: HTMLDivElement | null = null;
  private readonly maxVideos: number;
  private readonly maxImages: number;

  constructor(options?: MediaPoolOptions) {
    this.maxVideos = Math.max(2, options?.maxVideos ?? DEFAULT_MAX_POOLED_VIDEOS);
    this.maxImages = Math.max(4, options?.maxImages ?? DEFAULT_MAX_POOLED_IMAGES);
  }

  /**
   * Lazily attaches a tiny viewport-visible hidden DOM container to `document.body`
   * so Electron/macOS `VideoToolbox` never classifies pooled `<video>` elements as
   * detached/offscreen background media and evicts their paused GPU frames.
   */
  private ensureVideoHost(): HTMLDivElement | null {
    if (this.videoHost && this.videoHost.isConnected) {
      return this.videoHost;
    }
    if (
      typeof document === "undefined" ||
      !document.body ||
      typeof document.body.appendChild !== "function"
    ) {
      return null;
    }
    try {
      const host = document.createElement("div");
      host.setAttribute?.("data-agy-media-pool", "video");
      host.setAttribute?.("aria-hidden", "true");
      if (host.style) {
        host.style.position = "fixed";
        host.style.left = "0px";
        host.style.bottom = "0px";
        host.style.width = "2px";
        host.style.height = "2px";
        host.style.overflow = "hidden";
        host.style.opacity = "0.001";
        host.style.pointerEvents = "none";
        host.style.zIndex = "-1";
      }
      document.body.appendChild(host);
      this.videoHost = host;
      return host;
    } catch {
      return null;
    }
  }

  getStats(): { pooledVideos: number; pooledImages: number } {
    return {
      pooledVideos: this.videos.size,
      pooledImages: this.images.size,
    };
  }

  getImage(asset: MediaAsset, url: string): CachedImageEntry {
    const existing = this.images.get(asset.id);
    if (existing && existing.url === url) {
      // Touch for LRU ordering (most-recently-used at tail).
      this.images.delete(asset.id);
      this.images.set(asset.id, existing);
      return existing;
    }

    if (existing) {
      this.images.delete(asset.id);
    } else {
      this.evictImageIfNeeded();
    }

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";

    const ready = new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 6000);
      img.onload = () => {
        clearTimeout(timer);
        done(true);
      };
      img.onerror = () => {
        clearTimeout(timer);
        done(false);
      };
      img.src = url;
      if (img.complete && img.naturalWidth > 0) {
        clearTimeout(timer);
        done(true);
      }
    });

    const entry: CachedImageEntry = {
      url,
      element: img,
      ready,
      readyWatchers: new Set(),
      detachReadyWatchers: null,
    };
    this.images.set(asset.id, entry);
    return entry;
  }

  getVideo(
    asset: MediaAsset,
    url: string,
    preloadMode: "auto" | "metadata" = "auto",
  ): CachedVideoEntry {
    const existing = this.videos.get(asset.id);
    if (existing && existing.url === url) {
      // Touch for LRU ordering (most-recently-used at tail).
      this.videos.delete(asset.id);
      this.videos.set(asset.id, existing);
      if (preloadMode === "auto" && existing.element.preload !== "auto") {
        existing.element.preload = "auto";
      }
      return existing;
    }

    if (existing) {
      this.releaseVideoEntry(existing);
      this.videos.delete(asset.id);
    } else {
      this.evictVideoIfNeeded();
    }

    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.playsInline = true;
    video.preload = preloadMode;
    video.disableRemotePlayback = true;
    if (video.style) {
      video.style.width = "2px";
      video.style.height = "2px";
      video.style.display = "block";
    }
    const host = this.ensureVideoHost();
    if (host && typeof host.appendChild === "function") {
      try {
        host.appendChild(video);
      } catch {
        // Ignore DOM mount errors in headless/mock environments.
      }
    }

    let cancelReadyTimer = () => {};
    const ready = new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener("loadeddata", onLoaded);
        video.removeEventListener("canplay", onLoaded);
        video.removeEventListener("loadedmetadata", onMetadata);
        video.removeEventListener("error", onError);
        resolve(ok);
      };
      const timer = setTimeout(() => done(video.readyState >= 2), 8000);
      cancelReadyTimer = () => done(false);
      const onLoaded = () => done(true);
      const onMetadata = () => {
        if (video.preload === "metadata") {
          done(true);
        }
      };
      const onError = () => done(false);
      video.addEventListener("loadeddata", onLoaded);
      video.addEventListener("canplay", onLoaded);
      video.addEventListener("loadedmetadata", onMetadata);
      video.addEventListener("error", onError);
      video.src = url;
      video.load();
    });

    const entry: CachedVideoEntry = {
      url,
      element: video,
      ready,
      cancelReadyTimer,
      readyWatchers: new Set(),
      detachReadyWatchers: null,
      lastGoodFrame: null,
      lastGoodFrameTimeSec: null,
      lastNudgedKey: null,
      wasActive: false,
      activeClipId: null,
      lastResyncWallMs: -10000,
      lastPrewarmTargetSec: null,
      autoplayMutedFallback: false,
      playPending: false,
      playEpoch: 0,
    };
    this.videos.set(asset.id, entry);
    return entry;
  }

  /**
   * Registers a deduplicated one-shot callback invoked as soon as `entry.element`
   * finishes decoding a paintable frame (`readyState >= 2 && videoWidth > 0 && !seeking`).
   * Prevents a paused canvas from EVER getting stuck black after a slow HTTP 206 seek.
   */
  notifyWhenVideoReady(entry: CachedVideoEntry, callback: () => void): void {
    const video = entry.element;
    if (video.readyState >= 2 && video.videoWidth > 0 && !video.seeking) {
      return;
    }
    entry.readyWatchers.add(callback);
    if (entry.detachReadyWatchers) return;

    const onReady = () => {
      if (video.readyState < 2 || video.videoWidth === 0 || video.seeking) return;
      cleanup();
      const pending = Array.from(entry.readyWatchers);
      entry.readyWatchers.clear();
      for (const cb of pending) {
        try {
          cb();
        } catch {
          // Ignore callback errors.
        }
      }
    };
    const cleanup = () => {
      video.removeEventListener("loadeddata", onReady);
      video.removeEventListener("canplay", onReady);
      video.removeEventListener("canplaythrough", onReady);
      video.removeEventListener("seeked", onReady);
      entry.detachReadyWatchers = null;
    };
    entry.detachReadyWatchers = cleanup;
    video.addEventListener("loadeddata", onReady);
    video.addEventListener("canplay", onReady);
    video.addEventListener("canplaythrough", onReady);
    video.addEventListener("seeked", onReady);
  }

  notifyWhenImageReady(entry: CachedImageEntry, callback: () => void): void {
    const img = entry.element;
    if (img.complete && img.naturalWidth > 0) return;
    entry.readyWatchers.add(callback);
    if (entry.detachReadyWatchers) return;

    const onLoad = () => {
      cleanup();
      const pending = Array.from(entry.readyWatchers);
      entry.readyWatchers.clear();
      for (const cb of pending) {
        try {
          cb();
        } catch {
          // Ignore callback errors.
        }
      }
    };
    const cleanup = () => {
      img.removeEventListener("load", onLoad);
      img.removeEventListener("error", cleanup);
      entry.detachReadyWatchers = null;
    };
    entry.detachReadyWatchers = cleanup;
    img.addEventListener("load", onLoad);
    img.addEventListener("error", cleanup);
  }

  async preloadProject(
    project: VideoProject,
    resolveUrl: MediaUrlResolver,
  ): Promise<void> {
    // Prioritize assets referenced earliest on the timeline, but cap upfront
    // video preloading to at most 2 assets (1st auto, 2nd metadata) so large
    // 16-asset projects never exhaust Chromium's 6-connection HTTP/1.1 per-origin
    // limit (which would starve paused HTTP 206 seeks and SSE `/events`!).
    const earliestUse = new Map<string, number>();
    for (const clip of project.clips) {
      if (!clip.assetId) continue;
      const prev = earliestUse.get(clip.assetId);
      if (prev === undefined || clip.startSec < prev) {
        earliestUse.set(clip.assetId, clip.startSec);
      }
    }

    const orderedAssets = [...project.assets].sort((a, b) => {
      const aTime = earliestUse.get(a.id) ?? Number.POSITIVE_INFINITY;
      const bTime = earliestUse.get(b.id) ?? Number.POSITIVE_INFINITY;
      return aTime - bTime;
    });

    const tasks: Promise<unknown>[] = [];
    let preloadedVideos = 0;
    const maxUpfrontVideos = Math.min(2, this.maxVideos);
    let imageBudget = Math.min(8, this.maxImages);

    for (const asset of orderedAssets) {
      const url = resolveUrl(asset);
      if (!url) continue;
      if (asset.kind === "video" && preloadedVideos < maxUpfrontVideos) {
        const mode: "auto" | "metadata" = preloadedVideos === 0 ? "auto" : "metadata";
        preloadedVideos += 1;
        tasks.push(this.getVideo(asset, url, mode).ready);
      } else if (asset.kind === "image" && imageBudget > 0) {
        imageBudget -= 1;
        tasks.push(this.getImage(asset, url).ready);
      }
    }
    await Promise.allSettled(tasks);
  }

  private evictImageIfNeeded(): void {
    while (this.images.size >= this.maxImages) {
      const oldestKey = this.images.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.images.get(oldestKey);
      if (oldest) {
        oldest.detachReadyWatchers?.();
        oldest.readyWatchers.clear();
        oldest.element.src = "";
      }
      this.images.delete(oldestKey);
    }
  }

  private evictVideoIfNeeded(): void {
    while (this.videos.size >= this.maxVideos) {
      // Prefer evicting the least-recently-used paused video before touching an active playing one.
      let victimKey: string | undefined;
      for (const [key, entry] of this.videos) {
        if (entry.element.paused) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        victimKey = this.videos.keys().next().value;
      }
      if (victimKey === undefined) break;
      const victim = this.videos.get(victimKey);
      if (victim) {
        this.releaseVideoEntry(victim);
      }
      this.videos.delete(victimKey);
    }
  }

  pauseAllVideos(): void {
    for (const entry of this.videos.values()) {
      // Snapshot the live GPU frame BEFORE pausing so macOS Electron VideoToolbox
      // frame eviction on pause can NEVER leave a paused canvas black!
      if (
        entry.element.readyState >= 2 &&
        entry.element.videoWidth > 0 &&
        !entry.element.seeking &&
        (!entry.element.paused || probeVideoFrameHasContent(entry.element))
      ) {
        captureVideoSnapshot(entry);
      }
      entry.playEpoch += 1;
      entry.playPending = false;
      if (!entry.element.paused) {
        entry.element.pause();
      }
      entry.element.muted = true;
      entry.wasActive = false;
      entry.activeClipId = null;
    }
  }

  resetAutoplayFallback(): void {
    for (const entry of this.videos.values()) {
      entry.autoplayMutedFallback = false;
    }
  }

  pauseInactiveVideos(activeAssetIds: Set<string>): void {
    for (const [assetId, entry] of this.videos) {
      if (!activeAssetIds.has(assetId)) {
        entry.playEpoch += 1;
        entry.playPending = false;
        if (!entry.element.paused) {
          entry.element.pause();
        }
        entry.element.muted = true;
        // Stop idle pooled videos from greedily holding HTTP/1.1 read-ahead sockets open.
        if (entry.element.preload === "auto") {
          entry.element.preload = "metadata";
        }
        entry.wasActive = false;
        entry.activeClipId = null;
      }
    }
  }

  /**
   * Pre-warms & pre-seeks the earliest upcoming `<video>` clip starting within
   * `lookaheadSec` ahead of the playhead (strictly skipping any asset currently
   * active so split cuts sharing an `assetId` are never disturbed, and capping
   * to at most 1 upcoming asset at a time to preserve HTTP/1.1 connections).
   */
  prewarmUpcomingVideos(
    project: VideoProject,
    timeSec: number,
    activeAssetIds: Set<string>,
    resolveUrl: MediaUrlResolver,
    lookaheadSec = 1.5,
  ): void {
    const hiddenTracks = new Set<string>();
    for (const t of project.tracks) {
      if (t.hidden || t.type === "audio") hiddenTracks.add(t.id);
    }
    const assetById = new Map<string, MediaAsset>();
    for (const a of project.assets) assetById.set(a.id, a);

    const windowEnd = timeSec + lookaheadSec;
    let nextClip: Clip | null = null;
    for (const clip of project.clips) {
      if (clip.kind !== "video" || !clip.assetId) continue;
      if (hiddenTracks.has(clip.trackId)) continue;
      if (activeAssetIds.has(clip.assetId)) continue;
      if (clip.startSec <= timeSec || clip.startSec > windowEnd) continue;
      if (!nextClip || clip.startSec < nextClip.startSec) {
        nextClip = clip;
      }
    }

    if (!nextClip || !nextClip.assetId) return;
    const asset = assetById.get(nextClip.assetId);
    const url = asset ? resolveUrl(asset) : null;
    if (!asset || !url) return;

    const entry = this.getVideo(asset, url, "auto");
    const video = entry.element;
    if (!video.paused) video.pause();
    video.muted = true;

    const target = Math.max(0, nextClip.sourceStartSec);
    const needsPrewarm =
      entry.lastPrewarmTargetSec === null ||
      Math.abs(entry.lastPrewarmTargetSec - target) > 0.05;
    if (
      needsPrewarm &&
      video.readyState >= 1 &&
      !video.seeking &&
      Math.abs(video.currentTime - target) > 0.15
    ) {
      entry.lastPrewarmTargetSec = target;
      try {
        const dur =
          Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : target + 1;
        video.currentTime = clamp(target, 0, Math.max(0, dur - 0.01));
      } catch {
        // Ignore seek before metadata ready.
      }
    }
  }

  dispose(): void {
    for (const entry of this.videos.values()) {
      this.releaseVideoEntry(entry);
    }
    for (const entry of this.images.values()) {
      entry.detachReadyWatchers?.();
      entry.readyWatchers.clear();
    }
    this.videos.clear();
    this.images.clear();
    if (this.videoHost) {
      try {
        this.videoHost.remove?.();
      } catch {
        // Ignore cleanup errors.
      }
      this.videoHost = null;
    }
  }

  private releaseVideoEntry(entry: CachedVideoEntry): void {
    entry.cancelReadyTimer();
    entry.detachReadyWatchers?.();
    entry.readyWatchers.clear();
    entry.lastGoodFrame = null;
    entry.lastGoodFrameTimeSec = null;
    this.releaseVideoElement(entry.element);
  }

  private releaseVideoElement(video: HTMLVideoElement): void {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove?.();
    } catch {
      // Ignore cleanup errors on detached elements.
    }
  }
}

async function seekVideoExact(
  video: HTMLVideoElement,
  targetSec: number,
  timeoutMs = 4000,
  toleranceSec = 0.015,
  shouldAbort?: () => boolean,
): Promise<void> {
  if (shouldAbort?.()) return;

  if (video.preload !== "auto") {
    video.preload = "auto";
  }

  if (!video.paused) {
    video.pause();
  }

  const deadlineMs = Date.now() + Math.max(150, timeoutMs);

  // Wait for metadata (`readyState >= 1`) before touching `currentTime` so the
  // seek is never silently dropped on a freshly created `<video>` element.
  if (video.readyState < 1) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener("loadedmetadata", onReady);
        video.removeEventListener("loadeddata", onReady);
        video.removeEventListener("canplay", onReady);
        video.removeEventListener("error", cleanup);
        resolve();
      };
      const onReady = () => {
        if (video.readyState >= 1 || shouldAbort?.()) cleanup();
      };
      const timer = setTimeout(cleanup, Math.max(100, deadlineMs - Date.now()));
      video.addEventListener("loadedmetadata", onReady);
      video.addEventListener("loadeddata", onReady);
      video.addEventListener("canplay", onReady);
      video.addEventListener("error", cleanup);
    });
    if (shouldAbort?.() || video.readyState < 1) return;
  }

  const duration =
    Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : targetSec + 1;
  const clamped = clamp(targetSec, 0, Math.max(0, duration - 0.002));

  const isFrameReady = () =>
    !video.seeking && video.readyState >= 2 && video.videoWidth > 0;

  // Already decoded at the right frame within tolerance: preserve GPU frame with zero seek!
  if (isFrameReady() && Math.abs(video.currentTime - clamped) <= toleranceSec) {
    return;
  }

  const needsSeek = Math.abs(video.currentTime - clamped) > toleranceSec;
  const remainingMs = Math.max(150, deadlineMs - Date.now());

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener("seeked", onProgress);
      video.removeEventListener("loadeddata", onProgress);
      video.removeEventListener("canplay", onProgress);
      video.removeEventListener("canplaythrough", onProgress);
      video.removeEventListener("error", finish);
      resolve();
    };
    const onProgress = () => {
      if (shouldAbort?.() || isFrameReady()) {
        finish();
      }
    };
    const timer = setTimeout(finish, remainingMs);
    video.addEventListener("seeked", onProgress);
    video.addEventListener("loadeddata", onProgress);
    video.addEventListener("canplay", onProgress);
    video.addEventListener("canplaythrough", onProgress);
    video.addEventListener("error", finish);

    if (needsSeek) {
      try {
        video.currentTime = clamped;
      } catch {
        finish();
      }
    } else if (
      video.readyState < 2 &&
      !video.seeking &&
      clamped <= 0.002 &&
      video.currentTime <= 0.002 &&
      duration > 0.05
    ) {
      // Nudge freshly loaded videos stuck at `readyState = 1` / `t = 0` so Chromium
      // decodes the very first frame immediately even before Play is ever pressed.
      try {
        video.currentTime = 0.001;
      } catch {
        // Wait for loadeddata/canplay naturally.
      }
    } else if (isFrameReady()) {
      finish();
    }
  });
}

function syncVideoPlayback(
  entry: CachedVideoEntry,
  clipId: string,
  targetSec: number,
  effectiveSpeed: number,
  audioVolume?: number,
): void {
  const video = entry.element;
  if (video.preload !== "auto") {
    video.preload = "auto";
  }

  const duration =
    Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : targetSec + 1;
  const clamped = clamp(targetSec, 0, Math.max(0, duration - 0.005));

  const safeSpeed = clamp(effectiveSpeed, 0.25, 4);
  if (Math.abs(video.playbackRate - safeSpeed) > 0.01) {
    video.playbackRate = safeSpeed;
  }

  if (
    !entry.autoplayMutedFallback &&
    audioVolume !== undefined &&
    audioVolume > 0.001
  ) {
    video.muted = false;
    video.volume = clamp(audioVolume, 0, 1);
  } else {
    video.muted = true;
  }

  // Never seek while a seek is already in flight, and enforce a cooldown so we
  // never enter an infinite seek-cancel loop that freezes video playback.
  // Wait until `readyState >= 1` before marking `wasActive` so initial clip
  // alignment is never skipped on freshly loaded media.
  const nowMs = performance.now();
  if (video.readyState >= 1) {
    const isCutIn = !entry.wasActive || entry.activeClipId !== clipId;
    if (!video.seeking) {
      const drift = Math.abs(video.currentTime - clamped);
      if (isCutIn) {
        if (drift > 0.12) {
          try {
            video.currentTime = clamped;
            entry.lastResyncWallMs = nowMs;
          } catch {
            // Ignore seek before metadata ready.
          }
        }
        entry.wasActive = true;
        entry.activeClipId = clipId;
      } else if (drift > 0.35 && nowMs - entry.lastResyncWallMs >= 650) {
        try {
          video.currentTime = clamped;
          entry.lastResyncWallMs = nowMs;
        } catch {
          // Ignore seek failure.
        }
      }
    }
  }

  entry.lastPrewarmTargetSec = null;
  entry.lastNudgedKey = null;

  // Call `video.play()` immediately (even while `readyState < 2`) so frame 0
  // inside a user click/Spacebar gesture captures browser autoplay activation
  // cleanly instead of waiting for a later rAF callback where audio could be blocked!
  if (
    video.paused &&
    !entry.playPending &&
    !video.error &&
    video.networkState !== 3
  ) {
    entry.playPending = true;
    const epoch = entry.playEpoch;
    video.play().then(
      () => {
        entry.playPending = false;
        if (entry.playEpoch !== epoch) {
          // Paused or deactivated while play() was resolving — prevent ghost audio.
          video.pause();
          video.muted = true;
        }
      },
      (err: unknown) => {
        entry.playPending = false;
        if (entry.playEpoch !== epoch) return;
        const errName =
          err && typeof err === "object" && "name" in err
            ? String((err as { name?: unknown }).name)
            : "";
        // ONLY fall back to muted on an explicit autoplay policy block (`NotAllowedError`).
        // Routine seek/pause interruptions throw `AbortError` and must NEVER mute video audio!
        if (errName !== "NotAllowedError") {
          return;
        }
        entry.autoplayMutedFallback = true;
        video.muted = true;
        entry.playPending = true;
        video.play().then(
          () => {
            entry.playPending = false;
            if (entry.playEpoch !== epoch) {
              video.pause();
              video.muted = true;
            }
          },
          () => {
            entry.playPending = false;
          },
        );
      },
    );
  }
}

function buildCanvasFilterString(
  filter: ClipFilter,
  scaleFactor: number,
): string {
  const parts: string[] = [];
  const exposureGain = Math.pow(2, clamp(filter.exposure, -1, 1) * 0.65);
  const brightness = clamp(filter.brightness * exposureGain, 0.05, 3);
  const contrast = clamp(filter.contrast, 0.1, 3);
  const saturation = clamp(filter.saturation, 0, 3);

  if (Math.abs(brightness - 1) > 0.005) {
    parts.push(`brightness(${brightness.toFixed(3)})`);
  }
  if (Math.abs(contrast - 1) > 0.005) {
    parts.push(`contrast(${contrast.toFixed(3)})`);
  }
  if (Math.abs(saturation - 1) > 0.005) {
    parts.push(`saturate(${saturation.toFixed(3)})`);
  }

  // Subtle stylistic color grading flavor per preset.
  if (filter.preset === "warm") {
    parts.push("sepia(0.14)");
  } else if (filter.preset === "vintage") {
    parts.push("sepia(0.32)");
  } else if (filter.preset === "cool") {
    parts.push("hue-rotate(-8deg)");
  } else if (filter.preset === "cinematic") {
    parts.push("sepia(0.08)");
  }

  if (filter.blur > 0.05) {
    parts.push(`blur(${(filter.blur * scaleFactor).toFixed(2)}px)`);
  }

  return parts.length > 0 ? parts.join(" ") : "none";
}

interface TransitionEffect {
  alpha: number;
  offsetX: number;
  offsetY: number;
  scale: number;
  wipeClip?: { x: number; y: number; w: number; h: number };
  fadeToBlackStrength: number;
}

function computeTransitionEffect(
  clip: Clip,
  localTimeSec: number,
  width: number,
  height: number,
): TransitionEffect {
  const effect: TransitionEffect = {
    alpha: 1,
    offsetX: 0,
    offsetY: 0,
    scale: 1,
    fadeToBlackStrength: 0,
  };

  const applyOne = (spec: TransitionSpec | undefined, isIn: boolean) => {
    if (!spec || spec.type === "none" || spec.durationSec <= 0) return;
    const dur = Math.min(spec.durationSec, clip.durationSec * 0.5);
    if (dur <= 0.001) return;

    let rawT: number;
    if (isIn) {
      if (localTimeSec >= dur) return;
      rawT = clamp(localTimeSec / dur, 0, 1); // 0 -> 1 as clip enters
    } else {
      const rem = clip.durationSec - localTimeSec;
      if (rem >= dur) return;
      rawT = clamp(rem / dur, 0, 1); // 1 -> 0 as clip exits
    }

    const eased = isIn ? easeOutCubic(rawT) : easeInOutCubic(rawT);

    switch (spec.type) {
      case "crossfade":
        effect.alpha *= eased;
        break;
      case "fade-black":
        effect.alpha *= eased;
        effect.fadeToBlackStrength = Math.max(
          effect.fadeToBlackStrength,
          1 - eased,
        );
        break;
      case "slide-left":
        effect.offsetX += isIn ? width * (1 - eased) : -width * (1 - eased);
        break;
      case "slide-up":
        effect.offsetY += isIn ? height * (1 - eased) : -height * (1 - eased);
        break;
      case "zoom-in":
        effect.scale *= isIn ? 1 + (1 - eased) * 0.22 : 1 + (1 - eased) * 0.18;
        effect.alpha *= eased;
        break;
      case "wipe": {
        if (isIn) {
          effect.wipeClip = { x: 0, y: 0, w: width * eased, h: height };
        } else {
          const leftX = width * (1 - eased);
          effect.wipeClip = { x: leftX, y: 0, w: width - leftX, h: height };
        }
        break;
      }
    }
  };

  applyOne(clip.transitionIn, true);
  applyOne(clip.transitionOut, false);
  return effect;
}

function computeFitDimensions(
  srcW: number,
  srcH: number,
  canvasW: number,
  canvasH: number,
  fit: ClipTransform["fit"],
): { drawW: number; drawH: number } {
  if (srcW <= 0 || srcH <= 0) {
    return { drawW: canvasW, drawH: canvasH };
  }
  if (fit === "fill") {
    return { drawW: canvasW, drawH: canvasH };
  }
  const scale =
    fit === "contain"
      ? Math.min(canvasW / srcW, canvasH / srcH)
      : Math.max(canvasW / srcW, canvasH / srcH);
  return { drawW: srcW * scale, drawH: srcH * scale };
}

function drawVignette(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  strength: number,
): void {
  if (strength <= 0.005) return;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const innerRadius = Math.min(width, height) * 0.28;
  const outerRadius = Math.hypot(cx, cy) * 1.05;
  const grad = ctx.createRadialGradient(
    cx,
    cy,
    innerRadius,
    cx,
    cy,
    outerRadius,
  );
  grad.addColorStop(0, "rgba(0, 0, 0, 0)");
  grad.addColorStop(0.65, `rgba(0, 0, 0, ${(strength * 0.25).toFixed(3)})`);
  grad.addColorStop(1, `rgba(0, 0, 0, ${(strength * 0.85).toFixed(3)})`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);
}

function drawGenerator(
  ctx: CanvasRenderingContext2D,
  config: GeneratorConfig,
  width: number,
  height: number,
  localTimeSec: number,
): void {
  const colors =
    config.colors.length > 0 ? config.colors : ["#0F172A", "#6366F1", "#EC4899"];
  const scaleRef = Math.min(width, height) / 1080;

  switch (config.kind) {
    case "solid": {
      ctx.fillStyle = colors[0];
      ctx.fillRect(-width / 2, -height / 2, width, height);
      return;
    }

    case "gradient": {
      const baseAngleDeg = config.angle ?? 135;
      const animatedAngle =
        ((baseAngleDeg + Math.sin(localTimeSec * 0.7) * 18) * Math.PI) / 180;
      const diag = Math.hypot(width, height) * 0.55;
      const x0 = -Math.cos(animatedAngle) * diag;
      const y0 = -Math.sin(animatedAngle) * diag;
      const x1 = Math.cos(animatedAngle) * diag;
      const y1 = Math.sin(animatedAngle) * diag;

      const grad = ctx.createLinearGradient(x0, y0, x1, y1);
      if (colors.length === 1) {
        grad.addColorStop(0, colors[0]);
        grad.addColorStop(1, "#09090B");
      } else {
        colors.forEach((c, idx) => {
          grad.addColorStop(idx / (colors.length - 1), c);
        });
      }
      ctx.fillStyle = grad;
      ctx.fillRect(-width / 2, -height / 2, width, height);

      // Subtle drifting mesh orb for depth.
      const orbX = Math.sin(localTimeSec * 0.85) * width * 0.22;
      const orbY = Math.cos(localTimeSec * 0.65) * height * 0.18;
      const orbRadius = Math.max(width, height) * 0.48;
      const mesh = ctx.createRadialGradient(orbX, orbY, 0, orbX, orbY, orbRadius);
      mesh.addColorStop(0, "rgba(255, 255, 255, 0.16)");
      mesh.addColorStop(0.5, "rgba(255, 255, 255, 0.04)");
      mesh.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = mesh;
      ctx.fillRect(-width / 2, -height / 2, width, height);
      return;
    }

    case "title-card": {
      const c0 = colors[0] ?? "#09090B";
      const c1 = colors[1] ?? "#1E293B";
      const accent = colors[2] ?? colors[1] ?? "#06B6D4";

      const bg = ctx.createLinearGradient(-width / 2, -height / 2, width / 2, height / 2);
      bg.addColorStop(0, c0);
      bg.addColorStop(1, c1);
      ctx.fillStyle = bg;
      ctx.fillRect(-width / 2, -height / 2, width, height);

      // Animated accent radial glow.
      const pulse = 0.85 + Math.sin(localTimeSec * 2.2) * 0.15;
      const glow = ctx.createRadialGradient(
        0,
        -height * 0.12,
        0,
        0,
        -height * 0.12,
        Math.min(width, height) * 0.65 * pulse,
      );
      glow.addColorStop(0, accent);
      glow.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.save();
      ctx.globalAlpha *= 0.24;
      ctx.fillStyle = glow;
      ctx.fillRect(-width / 2, -height / 2, width, height);
      ctx.restore();

      // Subtle grid accents.
      const pad = 64 * scaleRef;
      const frameW = width - pad * 2;
      const frameH = height - pad * 2;
      ctx.save();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
      ctx.lineWidth = Math.max(1.5, 2 * scaleRef);
      roundRectPath(
        ctx,
        -frameW / 2,
        -frameH / 2,
        frameW,
        frameH,
        28 * scaleRef,
      );
      ctx.stroke();

      // Top accent bar.
      const barW = 110 * scaleRef;
      const barH = 6 * scaleRef;
      ctx.fillStyle = accent;
      roundRectPath(
        ctx,
        -barW / 2,
        -height * 0.2,
        barW,
        barH,
        3 * scaleRef,
      );
      ctx.fill();

      if (config.label) {
        const enter = easeOutCubic(clamp(localTimeSec / 0.35, 0, 1));
        ctx.globalAlpha *= enter;
        ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
        ctx.font = `700 ${Math.round(32 * scaleRef)}px ${FONT_STACK}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(
          config.label.toUpperCase(),
          0,
          -height * 0.14 + (1 - enter) * 18 * scaleRef,
          width * 0.8,
        );
      }
      ctx.restore();
      return;
    }

    case "bars": {
      const bpm = clamp(config.bpm ?? 120, 40, 240);
      const beatPhase = (localTimeSec * bpm) / 60;
      const beatImpulse = Math.pow(1 - (beatPhase % 1), 2.4);
      const barCount = 24;
      const areaW = width * 0.78;
      const areaH = height * 0.22;
      const gap = 8 * scaleRef;
      const barW = Math.max(4, (areaW - gap * (barCount - 1)) / barCount);

      const barGrad = ctx.createLinearGradient(-areaW / 2, 0, areaW / 2, 0);
      if (colors.length === 1) {
        barGrad.addColorStop(0, colors[0]);
        barGrad.addColorStop(1, colors[0]);
      } else {
        colors.forEach((c, i) => {
          barGrad.addColorStop(i / (colors.length - 1), c);
        });
      }

      ctx.save();
      ctx.fillStyle = barGrad;
      for (let i = 0; i < barCount; i += 1) {
        const norm = (i / (barCount - 1)) * 2 - 1; // -1..1
        const centerBias = 1 - Math.abs(norm) * 0.52;
        const wave =
          0.5 +
          0.32 * Math.sin(localTimeSec * 7.2 + i * 0.75) +
          0.18 * Math.cos(localTimeSec * 11.4 - i * 1.15);
        const level = clamp(
          (0.18 + wave * 0.52 + beatImpulse * 0.45) * centerBias,
          0.1,
          1,
        );
        const h = Math.max(8 * scaleRef, areaH * level);
        const x = -areaW / 2 + i * (barW + gap);
        const y = -h / 2;
        roundRectPath(ctx, x, y, barW, h, barW * 0.45);
        ctx.fill();
      }
      ctx.restore();
      return;
    }

    case "beat": {
      // Visual pulse ring only if explicitly placed on a visual track.
      const bpm = clamp(config.bpm ?? 120, 40, 240);
      const frac = ((localTimeSec * bpm) / 60) % 1;
      const radius = Math.min(width, height) * (0.12 + frac * 0.25);
      ctx.save();
      ctx.strokeStyle = colors[0] ?? "#10B981";
      ctx.globalAlpha *= (1 - frac) * 0.7;
      ctx.lineWidth = Math.max(2, 6 * scaleRef * (1 - frac));
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return;
    }
  }
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, radius);
  } else {
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
  }
  ctx.closePath();
}

function normalizeTokenForMatch(word: string): string {
  return word.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const paragraphs = text.split(/\r?\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push("");
      continue;
    }
    let current = words[0];
    for (let i = 1; i < words.length; i += 1) {
      const candidate = `${current} ${words[i]}`;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        current = words[i];
      }
    }
    lines.push(current);
  }

  return lines.length > 0 ? lines : [""];
}

function drawTextOverlay(
  ctx: CanvasRenderingContext2D,
  overlay: TextOverlay,
  width: number,
  height: number,
  localTimeSec: number,
  durationSec: number,
): void {
  const rawText = overlay.text;
  if (!rawText) return;

  const scaleRef = Math.min(width, height) / 1080;
  const fontSize = Math.max(12, Math.round(overlay.fontSize * scaleRef));
  const lineHeight = fontSize * 1.24;
  const maxWidth = width * 0.84;

  // Compute deterministic text animation transforms.
  let animAlpha = 1;
  let animScale = 1;
  let animOffsetY = 0;
  let displayText = rawText;

  switch (overlay.animation) {
    case "pop": {
      const t = clamp(localTimeSec / 0.26, 0, 1);
      animScale = 0.55 + 0.45 * easeOutBack(t);
      animAlpha = clamp(localTimeSec / 0.1, 0, 1);
      break;
    }
    case "fade": {
      const fadeIn = clamp(localTimeSec / 0.28, 0, 1);
      const fadeOut = clamp((durationSec - localTimeSec) / 0.22, 0, 1);
      animAlpha = Math.min(fadeIn, fadeOut);
      break;
    }
    case "slide-up": {
      const t = easeOutCubic(clamp(localTimeSec / 0.3, 0, 1));
      animOffsetY = (1 - t) * 48 * scaleRef;
      animAlpha = t;
      break;
    }
    case "bounce": {
      const t = clamp(localTimeSec / 0.48, 0, 1);
      const damped =
        t < 1 ? Math.sin(t * Math.PI * 2.5) * Math.exp(-t * 4.5) * 0.26 : 0;
      animScale = clamp(0.7 + 0.3 * easeOutCubic(t) + damped, 0.2, 1.35);
      animOffsetY = (1 - easeOutCubic(t)) * -36 * scaleRef;
      animAlpha = clamp(localTimeSec / 0.12, 0, 1);
      break;
    }
    case "typewriter": {
      const revealDur = Math.min(
        Math.max(0.35, durationSec * 0.72),
        Math.max(0.45, rawText.length * 0.045),
      );
      const chars = Math.max(
        1,
        Math.floor(clamp(localTimeSec / revealDur, 0, 1) * rawText.length),
      );
      displayText = rawText.slice(0, chars);
      break;
    }
    case "none":
      break;
  }

  ctx.save();
  ctx.globalAlpha *= clamp(animAlpha, 0, 1);
  ctx.translate(0, animOffsetY);
  ctx.scale(animScale, animScale);

  ctx.font = `${overlay.fontWeight} ${fontSize}px ${FONT_STACK}`;
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;

  const lines = wrapTextLines(ctx, displayText, maxWidth);

  const highlightKey = overlay.highlightWord
    ? normalizeTokenForMatch(overlay.highlightWord)
    : "";

  const highlightColorByPreset: Record<TextOverlay["preset"], string> = {
    "bold-pop": "#FFE838",
    minimal: "#38BDF8",
    pill: "#FDE047",
    neon: "#F472B6",
    editorial: "#FBBF24",
    subtitle: "#FDE047",
  };
  const accentColor = highlightColorByPreset[overlay.preset];

  const wordTimings =
    overlay.karaokeMode && overlay.wordTimings && overlay.wordTimings.length > 0
      ? overlay.wordTimings
      : null;

  // Determine active karaoke word index at `localTimeSec` without flickering during short inter-word gaps.
  let activeKaraokeIdx = -1;
  if (wordTimings) {
    for (let i = 0; i < wordTimings.length; i += 1) {
      const wt = wordTimings[i];
      if (localTimeSec >= wt.startSec - 0.02 && localTimeSec <= wt.endSec + 0.04) {
        activeKaraokeIdx = i;
        break;
      }
      if (localTimeSec > wt.endSec) {
        activeKaraokeIdx = i;
      }
    }
  }

  // Reserve guaranteed inter-word clearance accounting for heavy font weights,
  // stroke outlines, active karaoke pop-scale expansion, and highlight pills so
  // adjacent words NEVER collide (e.g. `"the"` + scaled `"HomeView"`).
  const rawSpaceWidth = ctx.measureText(" ").width;
  const strokeClearance =
    overlay.strokeColor && overlay.strokeWidth && overlay.strokeWidth > 0
      ? Math.min(6 * scaleRef, overlay.strokeWidth * scaleRef * 0.35)
      : 0;
  const effectiveSpaceWidth =
    Math.max(rawSpaceWidth, fontSize * 0.28) + strokeClearance;

  interface WordLayout {
    word: string;
    baseW: number;
    slotW: number;
    popScale: number;
    isKaraokeActive: boolean;
    isKaraokeUpcoming: boolean;
    isStaticHighlight: boolean;
    isHighlight: boolean;
    hasHighlightChip: boolean;
  }

  let globalWordIdx = 0;
  const lineLayouts: Array<{ words: WordLayout[]; width: number }> = lines.map(
    (line) => {
      const rawWords = line.split(/\s+/).filter((w) => w.length > 0);
      const laidOutWords: WordLayout[] = [];
      let totalW = 0;

      for (let i = 0; i < rawWords.length; i += 1) {
        const word = rawWords[i];
        const thisWordIdx = globalWordIdx;
        globalWordIdx += 1;

        const baseW = ctx.measureText(word).width;
        const isKaraokeActive =
          wordTimings !== null && thisWordIdx === activeKaraokeIdx;
        const isKaraokeUpcoming =
          wordTimings !== null &&
          activeKaraokeIdx >= 0 &&
          thisWordIdx > activeKaraokeIdx;
        const isStaticHighlight =
          wordTimings === null &&
          Boolean(highlightKey) &&
          normalizeTokenForMatch(word) === highlightKey;
        const isHighlight = isKaraokeActive || isStaticHighlight;

        let popScale = 1;
        if (isKaraokeActive && wordTimings) {
          const wt = wordTimings[thisWordIdx];
          const popT = wt
            ? clamp((localTimeSec - wt.startSec) / 0.14, 0, 1)
            : 1;
          popScale = 1 + 0.08 * easeOutBack(popT);
        }

        const hasHighlightChip =
          (isKaraokeActive &&
            (overlay.preset === "pill" ||
              overlay.preset === "subtitle" ||
              overlay.preset === "editorial")) ||
          (isStaticHighlight && overlay.preset === "pill");

        const slotW =
          baseW * popScale + (hasHighlightChip ? 16 * scaleRef : 0);

        laidOutWords.push({
          word,
          baseW,
          slotW,
          popScale,
          isKaraokeActive,
          isKaraokeUpcoming,
          isStaticHighlight,
          isHighlight,
          hasHighlightChip,
        });
        totalW += slotW + (i < rawWords.length - 1 ? effectiveSpaceWidth : 0);
      }

      return { words: laidOutWords, width: totalW };
    },
  );

  const lineWidths = lineLayouts.map((l) => l.width);
  const blockW = Math.min(
    maxWidth * 1.12,
    Math.max(...lineWidths, fontSize * 1.5),
  );
  const blockH = lines.length * lineHeight;
  const padX = Math.round(28 * scaleRef);
  const padY = Math.round(16 * scaleRef);

  // Draw background card/pill for presets that carry a backgroundColor.
  if (overlay.backgroundColor) {
    ctx.save();
    ctx.fillStyle = overlay.backgroundColor;
    if (overlay.preset === "pill") {
      const pillRadius = Math.round(22 * scaleRef);
      roundRectPath(
        ctx,
        -blockW / 2 - padX,
        -blockH / 2 - padY,
        blockW + padX * 2,
        blockH + padY * 2,
        pillRadius,
      );
      ctx.fill();
    } else if (overlay.preset === "editorial") {
      const cardX = -blockW / 2 - padX;
      const cardY = -blockH / 2 - padY;
      roundRectPath(
        ctx,
        cardX,
        cardY,
        blockW + padX * 2,
        blockH + padY * 2,
        12 * scaleRef,
      );
      ctx.fill();
      // Left editorial accent stripe.
      ctx.fillStyle = "#F59E0B";
      roundRectPath(
        ctx,
        cardX,
        cardY + 6 * scaleRef,
        6 * scaleRef,
        blockH + padY * 2 - 12 * scaleRef,
        3 * scaleRef,
      );
      ctx.fill();
    } else {
      // Subtitle / generic per-line backdrop bars.
      lineLayouts.forEach((layout, idx) => {
        const lw = layout.width;
        const yCenter = -blockH / 2 + idx * lineHeight + lineHeight / 2;
        const xStart =
          overlay.align === "left"
            ? -blockW / 2
            : overlay.align === "right"
              ? blockW / 2 - lw
              : -lw / 2;
        roundRectPath(
          ctx,
          xStart - padX * 0.65,
          yCenter - lineHeight * 0.44,
          lw + padX * 1.3,
          lineHeight * 0.88,
          10 * scaleRef,
        );
        ctx.fill();
      });
    }
    ctx.restore();
  }

  lineLayouts.forEach((lineLayout, lineIdx) => {
    const yCenter = -blockH / 2 + lineIdx * lineHeight + lineHeight / 2;
    const lw = lineLayout.width;
    let cursorX =
      overlay.align === "left"
        ? -blockW / 2
        : overlay.align === "right"
          ? blockW / 2 - lw
          : -lw / 2;

    lineLayout.words.forEach((wl, wordIdx) => {
      const {
        word,
        baseW,
        slotW,
        popScale,
        isKaraokeActive,
        isKaraokeUpcoming,
        isStaticHighlight,
        isHighlight,
        hasHighlightChip,
      } = wl;

      ctx.save();
      ctx.textAlign = "left";

      if (isKaraokeUpcoming) {
        ctx.globalAlpha *= 0.76;
      }

      // Center each word inside its own reserved layout slot so pop-scaling
      // and highlight chips never encroach on neighboring words.
      const slotCenterX = cursorX + slotW * 0.5;
      let drawX: number;
      let drawY: number;
      if (Math.abs(popScale - 1) > 0.001) {
        ctx.translate(slotCenterX, yCenter);
        ctx.scale(popScale, popScale);
        drawX = -baseW * 0.5;
        drawY = 0;
      } else {
        drawX = slotCenterX - baseW * 0.5;
        drawY = yCenter;
      }

      if (hasHighlightChip) {
        ctx.fillStyle = isKaraokeActive
          ? overlay.preset === "pill"
            ? "#22D3EE"
            : "rgba(34, 211, 238, 0.92)"
          : "rgba(99, 102, 241, 0.92)";
        roundRectPath(
          ctx,
          drawX - 8 * scaleRef,
          drawY - fontSize * 0.56,
          baseW + 16 * scaleRef,
          fontSize * 1.12,
          10 * scaleRef,
        );
        ctx.fill();
      }

      // Preset-specific glow / shadow.
      if (overlay.preset === "neon") {
        ctx.shadowColor = isHighlight ? accentColor : overlay.color;
        ctx.shadowBlur = (isKaraokeActive ? 28 : 22) * scaleRef;
      } else if (overlay.preset === "bold-pop" || overlay.preset === "minimal") {
        ctx.shadowColor = isKaraokeActive
          ? "rgba(250, 204, 21, 0.45)"
          : "rgba(0, 0, 0, 0.55)";
        ctx.shadowBlur = (isKaraokeActive ? 18 : 12) * scaleRef;
        ctx.shadowOffsetY = 4 * scaleRef;
      }

      const useDarkKaraokeInk =
        isKaraokeActive &&
        (overlay.preset === "pill" ||
          overlay.preset === "subtitle" ||
          overlay.preset === "editorial");

      if (
        !useDarkKaraokeInk &&
        overlay.strokeColor &&
        overlay.strokeWidth &&
        overlay.strokeWidth > 0
      ) {
        ctx.strokeStyle = overlay.strokeColor;
        ctx.lineWidth = Math.max(1, overlay.strokeWidth * scaleRef);
        ctx.strokeText(word, drawX, drawY);
      }

      ctx.fillStyle = useDarkKaraokeInk
        ? "#09090B"
        : isKaraokeActive
          ? overlay.preset === "neon"
            ? "#22D3EE"
            : "#FACC15"
          : isStaticHighlight
            ? accentColor
            : overlay.color;
      ctx.fillText(word, drawX, drawY);
      ctx.restore();

      cursorX +=
        slotW + (wordIdx < lineLayout.words.length - 1 ? effectiveSpaceWidth : 0);
    });
  });

  ctx.restore();
}

// Reusable scratch canvas for chroma-key pixel processing (zero per-frame allocations).
let chromaScratchCanvas: HTMLCanvasElement | null = null;
let chromaScratchCtx: CanvasRenderingContext2D | null = null;

function parseHexRgb(hex: string): [number, number, number] {
  const cleaned = hex.trim().replace(/^#/, "");
  if (cleaned.length === 3) {
    const r = parseInt(cleaned[0] + cleaned[0], 16);
    const g = parseInt(cleaned[1] + cleaned[1], 16);
    const b = parseInt(cleaned[2] + cleaned[2], 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return [r, g, b];
    }
  } else if (cleaned.length >= 6) {
    const r = parseInt(cleaned.slice(0, 2), 16);
    const g = parseInt(cleaned.slice(2, 4), 16);
    const b = parseInt(cleaned.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return [r, g, b];
    }
  }
  return [0, 255, 0];
}

function rgbToCbCr(r: number, g: number, b: number): [number, number] {
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return [cb, cr];
}

function drawChromaKeyedSource(
  ctx: CanvasRenderingContext2D,
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  srcW: number,
  srcH: number,
  drawW: number,
  drawH: number,
  config: ChromaKeyConfig,
  fastPreview: boolean,
): void {
  if (typeof document === "undefined") {
    ctx.drawImage(source, -drawW / 2, -drawH / 2, drawW, drawH);
    return;
  }

  const maxScratchDim = fastPreview ? 640 : 1920;
  const baseW = Math.max(2, Math.round(Math.min(srcW, Math.max(drawW, 32))));
  const baseH = Math.max(2, Math.round(Math.min(srcH, Math.max(drawH, 32))));
  const scaleDown = Math.min(1, maxScratchDim / Math.max(baseW, baseH));
  const sw = Math.max(2, Math.round(baseW * scaleDown));
  const sh = Math.max(2, Math.round(baseH * scaleDown));

  if (!chromaScratchCanvas) {
    chromaScratchCanvas = document.createElement("canvas");
    chromaScratchCtx = chromaScratchCanvas.getContext("2d", {
      willReadFrequently: true,
    });
  }
  if (!chromaScratchCtx) {
    ctx.drawImage(source, -drawW / 2, -drawH / 2, drawW, drawH);
    return;
  }

  if (chromaScratchCanvas.width !== sw) chromaScratchCanvas.width = sw;
  if (chromaScratchCanvas.height !== sh) chromaScratchCanvas.height = sh;

  chromaScratchCtx.clearRect(0, 0, sw, sh);
  chromaScratchCtx.drawImage(source, 0, 0, sw, sh);

  let imgData: ImageData;
  try {
    imgData = chromaScratchCtx.getImageData(0, 0, sw, sh);
  } catch {
    // Fallback cleanly if source canvas couldn't be read.
    ctx.drawImage(source, -drawW / 2, -drawH / 2, drawW, drawH);
    return;
  }

  const data = imgData.data;
  const [kr, kg, kb] = parseHexRgb(config.color || "#00FF00");
  const [keyCb, keyCr] = rgbToCbCr(kr, kg, kb);
  const sim = clamp(config.similarity, 0.02, 0.85);
  const smooth = clamp(config.smoothness, 0.01, 0.5);
  const invSmooth = 1 / smooth;
  const isGreenKey = kg > kr && kg > kb;
  const isBlueKey = kb > kr && kb > kg;
  const spillCutoff = sim + smooth * 2.2;

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a === 0) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    const dCb = cb - keyCb;
    const dCr = cr - keyCr;
    // Normalize chroma distance into ~[0, 1] (max Euclidean chroma delta ~180).
    const dist = Math.sqrt(dCb * dCb + dCr * dCr) / 180;

    if (dist <= sim) {
      data[i + 3] = 0;
    } else if (dist < sim + smooth) {
      const t = (dist - sim) * invSmooth;
      const alphaFactor = t * t * (3 - 2 * t); // smoothstep
      data[i + 3] = Math.round(a * alphaFactor);
      if (isGreenKey) {
        const rbAvg = (r + b) * 0.5;
        if (g > rbAvg) {
          data[i + 1] = Math.round(rbAvg + (g - rbAvg) * alphaFactor * 0.45);
        }
      } else if (isBlueKey) {
        const rgAvg = (r + g) * 0.5;
        if (b > rgAvg) {
          data[i + 2] = Math.round(rgAvg + (b - rgAvg) * alphaFactor * 0.45);
        }
      }
    } else if (dist < spillCutoff) {
      // Mild edge spill suppression.
      if (isGreenKey) {
        const maxG = Math.max(r, b);
        if (g > maxG) {
          data[i + 1] = Math.round(maxG + (g - maxG) * 0.55);
        }
      } else if (isBlueKey) {
        const maxB = Math.max(r, g);
        if (b > maxB) {
          data[i + 2] = Math.round(maxB + (b - maxB) * 0.55);
        }
      }
    }
  }

  chromaScratchCtx.putImageData(imgData, 0, 0);
  ctx.drawImage(chromaScratchCanvas, -drawW / 2, -drawH / 2, drawW, drawH);
}

function applyCanvasSplitMask(
  ctx: CanvasRenderingContext2D,
  mask: ClipMask | undefined,
  width: number,
  height: number,
): void {
  if (!mask) return;
  if (mask.shape === "split-v") {
    const ratio =
      mask.radius !== undefined && mask.radius > 0.05 && mask.radius < 0.95
        ? mask.radius
        : 0.5;
    const splitX = width * ratio;
    ctx.beginPath();
    if (mask.invert) {
      ctx.rect(splitX, 0, width - splitX, height);
    } else {
      ctx.rect(0, 0, splitX, height);
    }
    ctx.clip();
  } else if (mask.shape === "split-h") {
    const ratio =
      mask.radius !== undefined && mask.radius > 0.05 && mask.radius < 0.95
        ? mask.radius
        : 0.5;
    const splitY = height * ratio;
    ctx.beginPath();
    if (mask.invert) {
      ctx.rect(0, splitY, width, height - splitY);
    } else {
      ctx.rect(0, 0, width, splitY);
    }
    ctx.clip();
  }
}

function applyLocalShapeMask(
  ctx: CanvasRenderingContext2D,
  mask: ClipMask | undefined,
  drawW: number,
  drawH: number,
): void {
  if (!mask || mask.shape === "none" || mask.shape === "split-v" || mask.shape === "split-h") {
    return;
  }
  const minDim = Math.min(drawW, drawH);
  if (mask.shape === "rounded") {
    const r = clamp(mask.radius ?? 0.12, 0, 0.5) * minDim;
    if (mask.invert) {
      ctx.beginPath();
      ctx.rect(-drawW * 2, -drawH * 2, drawW * 4, drawH * 4);
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(-drawW / 2, -drawH / 2, drawW, drawH, r);
      } else {
        ctx.rect(-drawW / 2, -drawH / 2, drawW, drawH);
      }
      ctx.clip("evenodd");
    } else {
      roundRectPath(ctx, -drawW / 2, -drawH / 2, drawW, drawH, r);
      ctx.clip();
    }
  } else if (mask.shape === "circle") {
    const radius = minDim * 0.5;
    if (mask.invert) {
      ctx.beginPath();
      ctx.rect(-drawW * 2, -drawH * 2, drawW * 4, drawH * 4);
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.clip("evenodd");
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();
    }
  }
}

function drawSafeZonesOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  const isVertical = height > width;
  const topH = Math.round(height * 0.14);
  const bottomH = Math.round(height * 0.22);
  const rightRailW = isVertical ? Math.round(width * 0.16) : 0;
  const scaleRef = Math.min(width, height) / 1080;

  ctx.save();
  // Soft danger zone shading.
  ctx.fillStyle = "rgba(239, 68, 68, 0.09)";
  ctx.fillRect(0, 0, width, topH);
  ctx.fillRect(0, height - bottomH, width, bottomH);
  if (rightRailW > 0) {
    ctx.fillRect(
      width - rightRailW,
      topH,
      rightRailW,
      height - topH - bottomH,
    );
  }

  // Dashed guide lines.
  ctx.strokeStyle = "rgba(248, 250, 252, 0.52)";
  ctx.lineWidth = Math.max(1, 2 * scaleRef);
  ctx.setLineDash([Math.max(4, 10 * scaleRef), Math.max(4, 8 * scaleRef)]);

  ctx.beginPath();
  ctx.moveTo(0, topH);
  ctx.lineTo(width, topH);
  ctx.moveTo(0, height - bottomH);
  ctx.lineTo(width, height - bottomH);
  if (rightRailW > 0) {
    ctx.moveTo(width - rightRailW, topH);
    ctx.lineTo(width - rightRailW, height - bottomH);
  }
  ctx.stroke();

  // Center subtle crosshair ticks.
  ctx.setLineDash([]);
  ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
  const tick = Math.max(8, 18 * scaleRef);
  ctx.beginPath();
  ctx.moveTo(width / 2 - tick, height / 2);
  ctx.lineTo(width / 2 + tick, height / 2);
  ctx.moveTo(width / 2, height / 2 - tick);
  ctx.lineTo(width / 2, height / 2 + tick);
  ctx.stroke();

  // Micro labels.
  ctx.fillStyle = "rgba(248, 250, 252, 0.72)";
  ctx.font = `600 ${Math.max(10, Math.round(22 * scaleRef))}px ${FONT_STACK}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText("TOP UI SAFE ZONE", 18 * scaleRef, 14 * scaleRef);
  ctx.textBaseline = "bottom";
  ctx.fillText(
    "CAPTIONS / CONTROLS SAFE ZONE",
    18 * scaleRef,
    height - 14 * scaleRef,
  );
  ctx.restore();
}

export interface RenderFrameExtraOptions {
  /** Use exact frame seeking (scrub/export) instead of continuous realtime video sync. */
  exactSeek?: boolean;
  /** Global playback shuttle rate multiplier (default 1) multiplied with `clip.speed`. */
  playbackRate?: number;
  /** Optional resolver returning real-time streaming `<video>` audio volume (0..1) including fade & ducking. */
  getVideoAudioVolume?: (clip: Clip, track: import("../../../shared/types.js").Track) => number;
  /** Legacy alias for `getVideoAudioVolume`. */
  getFallbackVideoVolume?: (clip: Clip, trackVolume: number) => number;
  /** True when the target canvas already holds a valid painted frame for this project (prevents transient black flashes during 1-2 frame video buffering). */
  preserveOnTransientBuffer?: boolean;
  /** Optional cancellation probe checked before/after async seeks so a stale paused render never interrupts live playback or overwrites a newer frame. */
  shouldAbort?: () => boolean;
  /** Optional exact-seek timeout in ms (defaults to 4000ms for large video seeks). */
  seekTimeoutMs?: number;
  /** Allowed drift in seconds before forcing a paused keyframe seek (default `0.015` for exact scrub/export; pass `0.18` on pause/UI repaints to keep already-decoded GPU frames instant!). */
  seekToleranceSec?: number;
  /** Invoked automatically when a still-loading/seeking active video or image finishes decoding so a paused canvas never stays stuck black. */
  onMediaReady?: () => void;
  /** Reports whether this frame painted with all active video layers ready (used to gate `preserveOnTransientBuffer`). */
  onFrameStatus?: (mediaReady: boolean) => void;
  /** Paint an immediate non-blocking interim frame (captions + lastGoodFrame/overlays) before awaiting slow paused seeks so captions never vanish. */
  immediateInterimPaint?: boolean;
  /** Enable paused black-frame probing + one-shot muted decode nudge for Electron VideoToolbox paused preview (disabled for deterministic offline export). */
  allowDecodeNudge?: boolean;
}

function paintVisualLayers(
  ctx: CanvasRenderingContext2D,
  project: VideoProject,
  layers: ReturnType<typeof getActiveVisualClipsAtTime>,
  assetById: Map<string, MediaAsset>,
  mediaPool: MediaPool,
  resolveMediaUrl: MediaUrlResolver,
  targetWidth: number,
  targetHeight: number,
  scaleFactor: number,
  useFastChroma: boolean,
  showSafeZones: boolean,
  checkPausedBlackFallback = false,
): void {
  // Clear canvas with project background.
  ctx.save();
  ctx.filter = "none";
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = project.backgroundColor || "#09090B";
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.restore();

  for (const layer of layers) {
    const { clip, track, localTimeSec } = layer;
    const animTransform = evaluateClipTransformAtTime(clip, localTimeSec);
    const transition = computeTransitionEffect(
      clip,
      localTimeSec,
      targetWidth,
      targetHeight,
    );
    const effectiveOpacity = clamp(
      animTransform.opacity * transition.alpha,
      0,
      1,
    );
    if (effectiveOpacity <= 0.001) continue;

    ctx.save();

    if (clip.blendMode && clip.blendMode !== "source-over") {
      ctx.globalCompositeOperation = clip.blendMode;
    }

    if (transition.wipeClip) {
      ctx.beginPath();
      ctx.rect(
        transition.wipeClip.x,
        transition.wipeClip.y,
        transition.wipeClip.w,
        transition.wipeClip.h,
      );
      ctx.clip();
    }

    applyCanvasSplitMask(ctx, clip.mask, targetWidth, targetHeight);
    ctx.globalAlpha = effectiveOpacity;

    const cx =
      targetWidth * 0.5 +
      animTransform.x * (targetWidth * 0.5) +
      transition.offsetX;
    const cy =
      targetHeight * 0.5 +
      animTransform.y * (targetHeight * 0.5) +
      transition.offsetY;
    const totalScale = animTransform.scale * transition.scale;

    ctx.translate(cx, cy);
    if (Math.abs(animTransform.rotation) > 0.01) {
      ctx.rotate((animTransform.rotation * Math.PI) / 180);
    }
    if (Math.abs(totalScale - 1) > 0.0005) {
      ctx.scale(totalScale, totalScale);
    }

    if (clip.kind === "video") {
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const url = asset ? resolveMediaUrl(asset) : null;
      if (asset && url) {
        const entry = mediaPool.getVideo(asset, url);
        const vid = entry.element;
        const vidLiveReady =
          vid.readyState >= 2 &&
          vid.videoWidth > 0 &&
          vid.videoHeight > 0 &&
          !vid.seeking;
        const vidHasDrawablePixels =
          vidLiveReady &&
          (!checkPausedBlackFallback ||
            !vid.paused ||
            probeVideoFrameHasContent(vid));

        let sourceEl: HTMLVideoElement | HTMLCanvasElement | null = null;
        let srcW = 0;
        let srcH = 0;

        if (vidHasDrawablePixels) {
          sourceEl = vid;
          srcW = vid.videoWidth;
          srcH = vid.videoHeight;
        } else if (
          entry.lastGoodFrame &&
          entry.lastGoodFrame.width > 0 &&
          entry.lastGoodFrame.height > 0 &&
          (!vidLiveReady ||
            (entry.lastGoodFrameTimeSec !== null &&
              Math.abs(entry.lastGoodFrameTimeSec - layer.sourceTimeSec) <= 0.5))
        ) {
          sourceEl = entry.lastGoodFrame;
          srcW = entry.lastGoodFrame.width;
          srcH = entry.lastGoodFrame.height;
        } else if (vidLiveReady) {
          // Legitimate dark frame when no nearby snapshot overrides it.
          sourceEl = vid;
          srcW = vid.videoWidth;
          srcH = vid.videoHeight;
        }

        if (sourceEl && srcW > 0 && srcH > 0) {
          const { drawW, drawH } = computeFitDimensions(
            srcW,
            srcH,
            targetWidth,
            targetHeight,
            animTransform.fit,
          );
          applyLocalShapeMask(ctx, clip.mask, drawW, drawH);
          ctx.filter = buildCanvasFilterString(clip.filter, scaleFactor);
          if (clip.chromaKey?.enabled) {
            drawChromaKeyedSource(
              ctx,
              sourceEl,
              srcW,
              srcH,
              drawW,
              drawH,
              clip.chromaKey,
              useFastChroma,
            );
          } else {
            ctx.drawImage(sourceEl, -drawW / 2, -drawH / 2, drawW, drawH);
          }
          ctx.filter = "none";
        }
      }
    } else if (clip.kind === "image") {
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const url = asset ? resolveMediaUrl(asset) : null;
      if (asset && url) {
        const entry = mediaPool.getImage(asset, url);
        const img = entry.element;
        if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
          const { drawW, drawH } = computeFitDimensions(
            img.naturalWidth,
            img.naturalHeight,
            targetWidth,
            targetHeight,
            animTransform.fit,
          );
          applyLocalShapeMask(ctx, clip.mask, drawW, drawH);
          ctx.filter = buildCanvasFilterString(clip.filter, scaleFactor);
          if (clip.chromaKey?.enabled) {
            drawChromaKeyedSource(
              ctx,
              img,
              img.naturalWidth,
              img.naturalHeight,
              drawW,
              drawH,
              clip.chromaKey,
              useFastChroma,
            );
          } else {
            ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
          }
          ctx.filter = "none";
        }
      }
    } else if (clip.kind === "generator" && clip.generator) {
      applyLocalShapeMask(ctx, clip.mask, targetWidth, targetHeight);
      ctx.filter = buildCanvasFilterString(clip.filter, scaleFactor);
      drawGenerator(
        ctx,
        clip.generator,
        targetWidth,
        targetHeight,
        localTimeSec,
      );
      ctx.filter = "none";
    } else if (clip.kind === "text" && clip.text) {
      drawTextOverlay(
        ctx,
        clip.text,
        targetWidth,
        targetHeight,
        localTimeSec,
        clip.durationSec,
      );
    }

    ctx.restore();

    if (clip.kind !== "text" && clip.filter.vignette > 0.005) {
      ctx.save();
      ctx.globalAlpha = effectiveOpacity;
      drawVignette(ctx, targetWidth, targetHeight, clip.filter.vignette);
      ctx.restore();
    }

    if (transition.fadeToBlackStrength > 0.01 && track.type === "video") {
      ctx.save();
      ctx.fillStyle = `rgba(0, 0, 0, ${clamp(transition.fadeToBlackStrength * 0.85, 0, 0.95).toFixed(3)})`;
      ctx.fillRect(0, 0, targetWidth, targetHeight);
      ctx.restore();
    }
  }

  if (showSafeZones) {
    drawSafeZonesOverlay(ctx, targetWidth, targetHeight);
  }
}

/**
 * Purely synchronous, zero-`await` Canvas2D frame compositor used by the 60fps
 * real-time playback `requestAnimationFrame` loop. Never blocks on network or
 * seeks, prevents seek-thrashing, pre-warms upcoming `<video>` clips 1.5s ahead,
 * and avoids flashing black if a video element is transiently buffering for 1–2 frames.
 *
 * Returns `true` if a new frame was painted, or `false` if skipped while preserving
 * the previous frame during transient video buffering.
 */
export function renderFrameSync(
  project: VideoProject,
  timeSec: number,
  canvas: HTMLCanvasElement,
  mediaPool: MediaPool,
  resolveMediaUrl: MediaUrlResolver,
  options?: CompositorFrameOptions,
  extra?: RenderFrameExtraOptions,
): boolean {
  const renderScale = clamp(options?.renderScale ?? 1, 0.15, 2);
  const targetWidth = Math.max(
    16,
    Math.round((options?.width ?? project.width) * renderScale),
  );
  const targetHeight = Math.max(
    16,
    Math.round((options?.height ?? project.height) * renderScale),
  );

  const layers = getActiveVisualClipsAtTime(project, timeSec);
  const assetById = new Map<string, MediaAsset>();
  for (const asset of project.assets) {
    assetById.set(asset.id, asset);
  }

  const activeVideoAssets = new Set<string>();
  const globalRate = extra?.playbackRate ?? 1;
  let hasActiveVideo = false;
  let hasReadyVideo = false;
  let hasNonVideoBase = false;

  // Synchronize all active streaming `<video>` elements non-blockingly first.
  for (const layer of layers) {
    const { clip, track, sourceTimeSec } = layer;
    if (clip.kind === "video") {
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const url = asset ? resolveMediaUrl(asset) : null;
      if (asset && url) {
        hasActiveVideo = true;
        activeVideoAssets.add(asset.id);
        const entry = mediaPool.getVideo(asset, url, "auto");
        const vol = extra?.getVideoAudioVolume
          ? extra.getVideoAudioVolume(clip, track)
          : extra?.getFallbackVideoVolume
            ? extra.getFallbackVideoVolume(clip, track.muted ? 0 : track.volume)
            : 0;
        syncVideoPlayback(entry, clip.id, sourceTimeSec, clip.speed * globalRate, vol);
        if (entry.element.readyState >= 2 && entry.element.videoWidth > 0) {
          hasReadyVideo = true;
        } else {
          if (
            entry.lastGoodFrame &&
            entry.lastGoodFrame.width > 0 &&
            entry.lastGoodFrame.height > 0
          ) {
            hasNonVideoBase = true;
          }
          if (extra?.onMediaReady) {
            mediaPool.notifyWhenVideoReady(entry, extra.onMediaReady);
          }
        }
      }
    } else if (clip.kind === "image") {
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const url = asset ? resolveMediaUrl(asset) : null;
      if (asset && url) {
        const entry = mediaPool.getImage(asset, url);
        if (entry.element.complete && entry.element.naturalWidth > 0) {
          hasNonVideoBase = true;
        }
      }
    } else if (clip.kind === "generator") {
      hasNonVideoBase = true;
    }
  }

  mediaPool.pauseInactiveVideos(activeVideoAssets);
  mediaPool.prewarmUpcomingVideos(project, timeSec, activeVideoAssets, resolveMediaUrl, 1.5);

  // If the only visual base layer is a video still decoding its first frame,
  // hold the previous painted frame rather than flashing black!
  if (
    extra?.preserveOnTransientBuffer &&
    hasActiveVideo &&
    !hasReadyVideo &&
    !hasNonVideoBase &&
    canvas.width === targetWidth &&
    canvas.height === targetHeight
  ) {
    return false;
  }

  if (canvas.width !== targetWidth) canvas.width = targetWidth;
  if (canvas.height !== targetHeight) canvas.height = targetHeight;

  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return false;

  const scaleFactor = Math.min(targetWidth, targetHeight) / 1080;
  const useFastChroma = Boolean(options?.isPlaying) || renderScale < 0.99;

  paintVisualLayers(
    ctx,
    project,
    layers,
    assetById,
    mediaPool,
    resolveMediaUrl,
    targetWidth,
    targetHeight,
    scaleFactor,
    useFastChroma,
    Boolean(options?.showSafeZones),
  );
  return true;
}

/**
 * Deterministic Canvas2D compositor used for exact paused seeks, scrubbing,
 * and frame-by-frame WebCodecs/MediaRecorder export.
 */
export async function renderFrameToCanvas(
  project: VideoProject,
  timeSec: number,
  canvas: HTMLCanvasElement,
  mediaPool: MediaPool,
  resolveMediaUrl: MediaUrlResolver,
  options?: CompositorFrameOptions,
  extra?: RenderFrameExtraOptions,
): Promise<void> {
  const exactSeek = extra?.exactSeek ?? !options?.isPlaying;
  if (!exactSeek) {
    renderFrameSync(
      project,
      timeSec,
      canvas,
      mediaPool,
      resolveMediaUrl,
      options,
      extra,
    );
    return;
  }

  const renderScale = clamp(options?.renderScale ?? 1, 0.15, 2);
  const targetWidth = Math.max(
    16,
    Math.round((options?.width ?? project.width) * renderScale),
  );
  const targetHeight = Math.max(
    16,
    Math.round((options?.height ?? project.height) * renderScale),
  );

  const layers = getActiveVisualClipsAtTime(project, timeSec);
  const assetById = new Map<string, MediaAsset>();
  for (const asset of project.assets) {
    assetById.set(asset.id, asset);
  }

  const seekTimeoutMs = extra?.seekTimeoutMs ?? 4000;
  const seekToleranceSec = extra?.seekToleranceSec ?? 0.015;
  const scaleFactor = Math.min(targetWidth, targetHeight) / 1080;
  const useFastChroma = renderScale < 0.99;

  // Check whether any active video layer needs an async load/seek before painting.
  // For interactive preview, paint an IMMEDIATE non-blocking frame right now
  // (using `lastGoodFrame` snapshot if available + ALL captions/overlays/images)
  // so the canvas NEVER goes blank or hides captions while a 4K video seeks!
  if (extra?.immediateInterimPaint) {
    let needsAsyncWait = false;
    for (const layer of layers) {
      if (layer.clip.kind !== "video" || !layer.clip.assetId) continue;
      const asset = assetById.get(layer.clip.assetId);
      const url = asset ? resolveMediaUrl(asset) : null;
      if (!asset || !url) continue;
      const entry = mediaPool.getVideo(asset, url, "auto");
      const v = entry.element;
      const dur =
        Number.isFinite(v.duration) && v.duration > 0
          ? v.duration
          : layer.sourceTimeSec + 1;
      const clamped = clamp(layer.sourceTimeSec, 0, Math.max(0, dur - 0.002));
      const alreadyReady =
        !v.seeking &&
        v.readyState >= 2 &&
        v.videoWidth > 0 &&
        Math.abs(v.currentTime - clamped) <= seekToleranceSec;
      if (!alreadyReady) {
        needsAsyncWait = true;
        break;
      }
    }

    if (needsAsyncWait) {
      if (canvas.width !== targetWidth) canvas.width = targetWidth;
      if (canvas.height !== targetHeight) canvas.height = targetHeight;
      const interimCtx = canvas.getContext("2d", { alpha: false });
      if (interimCtx) {
        paintVisualLayers(
          interimCtx,
          project,
          layers,
          assetById,
          mediaPool,
          resolveMediaUrl,
          targetWidth,
          targetHeight,
          scaleFactor,
          useFastChroma,
          Boolean(options?.showSafeZones),
          Boolean(extra?.allowDecodeNudge),
        );
      }
    }
  }

  let hasActiveVideo = false;
  let hasReadyVideo = false;

  for (const layer of layers) {
    if (extra?.shouldAbort?.()) return;
    const { clip, sourceTimeSec } = layer;
    if (clip.kind === "video") {
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const url = asset ? resolveMediaUrl(asset) : null;
      if (asset && url) {
        hasActiveVideo = true;
        const entry = mediaPool.getVideo(asset, url, "auto");
        await seekVideoExact(
          entry.element,
          sourceTimeSec,
          seekTimeoutMs,
          seekToleranceSec,
          extra?.shouldAbort,
        );
        if (extra?.shouldAbort?.()) return;

        let decodedReady =
          entry.element.readyState >= 2 &&
          entry.element.videoWidth > 0 &&
          !entry.element.seeking;
        let hasContent =
          decodedReady &&
          (!extra?.allowDecodeNudge || probeVideoFrameHasContent(entry.element));

        // If Electron/macOS VideoToolbox stalled at `readyState < 2` or evicted
        // the paused GPU texture (blank pixels), run a silent one-shot 1-frame
        // muted decode nudge to flush a crisp frame into `lastGoodFrame`.
        if (extra?.allowDecodeNudge && (!decodedReady || !hasContent)) {
          const nudged = await nudgePausedVideoDecode(
            entry,
            sourceTimeSec,
            extra?.shouldAbort,
          );
          if (extra?.shouldAbort?.()) return;
          if (nudged) {
            decodedReady = true;
            hasContent = true;
          } else {
            decodedReady =
              entry.element.readyState >= 2 &&
              entry.element.videoWidth > 0 &&
              !entry.element.seeking;
            hasContent = decodedReady && probeVideoFrameHasContent(entry.element);
          }
        }

        if (decodedReady && hasContent) {
          hasReadyVideo = true;
          if (extra?.allowDecodeNudge) {
            captureVideoSnapshot(entry);
          }
        } else if (
          entry.lastGoodFrame &&
          entry.lastGoodFrame.width > 0 &&
          entry.lastGoodFrameTimeSec !== null &&
          Math.abs(entry.lastGoodFrameTimeSec - sourceTimeSec) <= 0.5
        ) {
          hasReadyVideo = true;
        } else if (extra?.onMediaReady) {
          mediaPool.notifyWhenVideoReady(entry, extra.onMediaReady);
        }
      }
    } else if (clip.kind === "image") {
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const url = asset ? resolveMediaUrl(asset) : null;
      if (asset && url) {
        const entry = mediaPool.getImage(asset, url);
        await entry.ready;
        if (extra?.shouldAbort?.()) return;
        if (!entry.element.complete || entry.element.naturalWidth === 0) {
          if (extra?.onMediaReady) {
            mediaPool.notifyWhenImageReady(entry, extra.onMediaReady);
          }
        }
      }
    }
  }

  if (extra?.shouldAbort?.()) return;

  if (canvas.width !== targetWidth) canvas.width = targetWidth;
  if (canvas.height !== targetHeight) canvas.height = targetHeight;

  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return;

  paintVisualLayers(
    ctx,
    project,
    layers,
    assetById,
    mediaPool,
    resolveMediaUrl,
    targetWidth,
    targetHeight,
    scaleFactor,
    useFastChroma,
    Boolean(options?.showSafeZones),
    Boolean(extra?.allowDecodeNudge),
  );
  extra?.onFrameStatus?.(!hasActiveVideo || hasReadyVideo);
}
