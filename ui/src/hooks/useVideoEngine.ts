import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaAsset, SilenceRange, VideoProject } from "../../../shared/types";
import type {
  EngineMediaCapabilities,
  EnginePlaybackState,
  EngineStats,
  ExportOptions,
  ExportResult,
  IVideoEngine,
  MediaUrlResolver,
  PreviewQuality,
} from "../../../shared/engine";
import { createVideoEngine, type VideoEngine } from "../engine";

export interface UseVideoEngineParams {
  project: VideoProject | null;
  resolveMediaUrl: MediaUrlResolver;
  selectedClipId: string | null;
  showSafeZones: boolean;
  /** True once full persisted asset metadata (thumbnails/waveforms) has loaded. */
  hasHydratedFullState?: boolean;
  onAssetMetadataEnriched?: (
    assetId: string,
    patch: Partial<Pick<MediaAsset, "thumbnailDataUrl" | "waveform">>,
  ) => void;
}

const DEFAULT_PLAYBACK_STATE: EnginePlaybackState = {
  isPlaying: false,
  currentTimeSec: 0,
  durationSec: 0,
  playbackRate: 1,
  muted: false,
  volume: 1,
};

const DEFAULT_CAPABILITIES: EngineMediaCapabilities = {
  webCodecsVideo: false,
  webCodecsAudio: false,
  mediaRecorder: false,
  supportedRecorderMimeTypes: [],
  preferredExportFormat: "webm",
};

const DEFAULT_STATS: EngineStats = {
  pooledVideos: 0,
  pooledImages: 0,
  previewScale: 1,
};

/**
 * Throttle continuous playback React state commits to ~12.5 Hz so top-level
 * panels don't re-render 60 times/sec while 60fps subscribers keep the timeline
 * playhead needle and timecode readout silky smooth.
 */
const PLAYBACK_REACT_THROTTLE_MS = 80;

function hasDiscreteStateChange(
  prev: EnginePlaybackState,
  next: EnginePlaybackState,
): boolean {
  if (
    prev.isPlaying !== next.isPlaying ||
    prev.durationSec !== next.durationSec ||
    prev.playbackRate !== next.playbackRate ||
    prev.muted !== next.muted ||
    prev.volume !== next.volume
  ) {
    return true;
  }
  const prevLoop = prev.loopRange ?? null;
  const nextLoop = next.loopRange ?? null;
  if (prevLoop === null && nextLoop === null) return false;
  if (prevLoop === null || nextLoop === null) return true;
  return prevLoop.inSec !== nextLoop.inSec || prevLoop.outSec !== nextLoop.outSec;
}

function statsEqual(a: EngineStats, b: EngineStats): boolean {
  return (
    a.pooledVideos === b.pooledVideos &&
    a.pooledImages === b.pooledImages &&
    a.previewScale === b.previewScale
  );
}

export function useVideoEngine({
  project,
  resolveMediaUrl,
  selectedClipId,
  showSafeZones,
  hasHydratedFullState = true,
  onAssetMetadataEnriched,
}: UseVideoEngineParams) {
  const engineRef = useRef<IVideoEngine | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const projectRef = useRef<VideoProject | null>(project);
  projectRef.current = project;
  const lastAppliedProjectRef = useRef<VideoProject | null>(null);
  const showSafeZonesRef = useRef(showSafeZones);
  showSafeZonesRef.current = showSafeZones;
  const selectedClipIdRef = useRef(selectedClipId);
  selectedClipIdRef.current = selectedClipId;
  const enrichedAssetsRef = useRef<Set<string>>(new Set());
  const pendingEnrichmentsRef = useRef<
    Map<
      string,
      {
        projectId: string;
        patch: Partial<Pick<MediaAsset, "thumbnailDataUrl" | "waveform">>;
      }
    >
  >(new Map());

  const liveStateRef = useRef<EnginePlaybackState>(DEFAULT_PLAYBACK_STATE);
  const lastCommittedStateRef = useRef<EnginePlaybackState>(DEFAULT_PLAYBACK_STATE);
  const lastCommitWallMsRef = useRef(0);
  const throttleTimerRef = useRef<number | null>(null);
  const playbackSubscribersRef = useRef<
    Set<(state: EnginePlaybackState) => void>
  >(new Set());

  const [playbackState, setPlaybackState] = useState<EnginePlaybackState>(
    DEFAULT_PLAYBACK_STATE,
  );
  const [engineCapabilities, setEngineCapabilities] =
    useState<EngineMediaCapabilities>(DEFAULT_CAPABILITIES);
  const [previewQuality, setPreviewQualityState] =
    useState<PreviewQuality>("auto");
  const [engineStats, setEngineStats] = useState<EngineStats>(DEFAULT_STATS);

  const commitStatsIfChanged = useCallback((engine: IVideoEngine | null) => {
    if (!engine?.getStats) return;
    const next = engine.getStats();
    setEngineStats((prev) => (statsEqual(prev, next) ? prev : next));
  }, []);

  const subscribePlayback = useCallback(
    (listener: (state: EnginePlaybackState) => void): (() => void) => {
      playbackSubscribersRef.current.add(listener);
      return () => {
        playbackSubscribersRef.current.delete(listener);
      };
    },
    [],
  );

  const getCurrentTimeSec = useCallback((): number => {
    return (
      engineRef.current?.getPlaybackState().currentTimeSec ??
      liveStateRef.current.currentTimeSec
    );
  }, []);

  const getPlaybackState = useCallback((): EnginePlaybackState => {
    return engineRef.current?.getPlaybackState() ?? liveStateRef.current;
  }, []);

  useEffect(() => {
    const engine = createVideoEngine(resolveMediaUrl);
    engineRef.current = engine;
    setEngineCapabilities(engine.getCapabilities());

    const initialState = engine.getPlaybackState();
    liveStateRef.current = initialState;
    lastCommittedStateRef.current = initialState;
    setPlaybackState(initialState);

    if (engine.getPreviewQuality) {
      setPreviewQualityState(engine.getPreviewQuality());
    }
    commitStatsIfChanged(engine);

    const typedEngine = engine as VideoEngine;
    if (typeof typedEngine.setPreviewOptions === "function") {
      typedEngine.setPreviewOptions({
        showSafeZones: showSafeZonesRef.current,
        selectedClipId: selectedClipIdRef.current,
      });
    }

    if (canvasRef.current) {
      engine.attachCanvas(canvasRef.current);
    }
    if (projectRef.current) {
      lastAppliedProjectRef.current = projectRef.current;
      engine.setProject(projectRef.current);
    }

    const unsubscribe = engine.onStateChange((state) => {
      liveStateRef.current = state;

      // Immediate 60fps fan-out for direct DOM subscribers (playhead needle & timecode).
      for (const listener of playbackSubscribersRef.current) {
        try {
          listener(state);
        } catch {
          // Ignore subscriber errors.
        }
      }

      const discreteChanged = hasDiscreteStateChange(
        lastCommittedStateRef.current,
        state,
      );

      // Discrete transitions and paused seeks commit to React immediately.
      if (discreteChanged || !state.isPlaying) {
        if (throttleTimerRef.current !== null) {
          window.clearTimeout(throttleTimerRef.current);
          throttleTimerRef.current = null;
        }
        lastCommitWallMsRef.current = performance.now();
        lastCommittedStateRef.current = state;
        setPlaybackState(state);
        if (discreteChanged) {
          commitStatsIfChanged(engine);
        }
        return;
      }

      // During continuous playback, throttle React tree commits to ~12.5 Hz.
      const now = performance.now();
      const elapsed = now - lastCommitWallMsRef.current;
      if (elapsed >= PLAYBACK_REACT_THROTTLE_MS) {
        if (throttleTimerRef.current !== null) {
          window.clearTimeout(throttleTimerRef.current);
          throttleTimerRef.current = null;
        }
        lastCommitWallMsRef.current = now;
        lastCommittedStateRef.current = state;
        setPlaybackState(state);
      } else if (throttleTimerRef.current === null) {
        throttleTimerRef.current = window.setTimeout(() => {
          throttleTimerRef.current = null;
          const latest = liveStateRef.current;
          lastCommitWallMsRef.current = performance.now();
          lastCommittedStateRef.current = latest;
          setPlaybackState(latest);
        }, PLAYBACK_REACT_THROTTLE_MS - elapsed);
      }
    });

    return () => {
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      unsubscribe();
      engine.dispose();
      engineRef.current = null;
      lastAppliedProjectRef.current = null;
    };
  }, [resolveMediaUrl, commitStatsIfChanged]);

  const setCanvasElement = useCallback((el: HTMLCanvasElement | null) => {
    canvasRef.current = el;
    const engine = engineRef.current;
    if (!engine) return;
    // VideoEngine.attachCanvas already renders the current frame when paused
    // without colliding with active playback.
    engine.attachCanvas(el);
  }, []);

  const setPreviewQuality = useCallback(
    (quality: PreviewQuality) => {
      setPreviewQualityState(quality);
      const engine = engineRef.current;
      if (!engine) return;
      engine.setPreviewQuality?.(quality);
      commitStatsIfChanged(engine);
    },
    [commitStatsIfChanged],
  );

  const setPlaybackRate = useCallback((rate: number) => {
    const engine = engineRef.current as VideoEngine | null;
    if (engine && typeof engine.setPlaybackRate === "function") {
      engine.setPlaybackRate(rate);
    }
  }, []);

  // Push project updates to engine only when project reference actually changes.
  // Never fire an extra renderFrame here: setProject renders when paused and lets
  // the engine's single-flight rAF loop pick up changes smoothly during playback.
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (lastAppliedProjectRef.current === project) return;
    lastAppliedProjectRef.current = project;
    engine.setProject(project);
  }, [project]);

  // Sync preview overlay options cleanly without ever calling setProject or
  // colliding with active playback rendering.
  useEffect(() => {
    const engine = engineRef.current as VideoEngine | null;
    if (!engine) return;
    if (typeof engine.setPreviewOptions === "function") {
      engine.setPreviewOptions({ showSafeZones, selectedClipId });
      return;
    }
    const current = projectRef.current;
    if (current && canvasRef.current && !engine.getPlaybackState().isPlaying) {
      void engine.renderFrame(
        current,
        engine.getPlaybackState().currentTimeSec,
        canvasRef.current,
        {
          showSafeZones,
          selectedClipId,
          isPlaying: false,
        },
      );
    }
  }, [showSafeZones, selectedClipId]);

  const assetsSignature = project
    ? `${project.id}:${project.assets.map((a) => a.id).join(",")}`
    : "";

  // Preload newly added assets without disturbing active playback or aborting
  // an in-flight paused seek (VideoEngine.setProject + onMediaReady already
  // repaint automatically once media frames decode).
  useEffect(() => {
    const engine = engineRef.current;
    const current = projectRef.current;
    if (!engine || !current || current.assets.length === 0) return;

    let cancelled = false;
    void engine.preloadAssets(current).then(() => {
      if (cancelled) return;
      commitStatsIfChanged(engine);
    });

    return () => {
      cancelled = true;
    };
  }, [assetsSignature, commitStatsIfChanged]);

  // Defer thumbnail & waveform enrichment strictly outside active playback,
  // ONLY after full persisted metadata has hydrated via app_get_state, and keep
  // the loopback HTTP/1.1 connection pool free for the active preview <video>:
  // - Wait 2000ms after mount/pause so initial paused video frame decodes first.
  // - Skip automatic full-file waveform decoding on large audio (>10 MiB or >90s)
  //   and large video (>25 MiB or >60s) files so multi-minute assets never saturate
  //   loopback I/O or decodeAudioData.
  // - Yield briefly between assets so user scrubs/play preempt immediately.
  useEffect(() => {
    if (playbackState.isPlaying || !hasHydratedFullState) return;
    const engine = engineRef.current;
    const current = projectRef.current;
    if (!engine || !current || !onAssetMetadataEnriched) return;

    // Flush any enrichment results that completed while playback was running.
    if (pendingEnrichmentsRef.current.size > 0) {
      for (const [assetId, entry] of pendingEnrichmentsRef.current.entries()) {
        if (entry.projectId === current.id) {
          onAssetMetadataEnriched(assetId, entry.patch);
        }
      }
      pendingEnrichmentsRef.current.clear();
    }

    if (current.assets.length === 0) return;

    let cancelled = false;
    const yieldBriefly = () =>
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, 200);
      });

    const MAX_AUTO_AUDIO_WAVEFORM_BYTES = 10 * 1024 * 1024;
    const MAX_AUTO_AUDIO_WAVEFORM_SEC = 90;
    const MAX_AUTO_VIDEO_WAVEFORM_BYTES = 25 * 1024 * 1024;
    const MAX_AUTO_VIDEO_WAVEFORM_SEC = 60;

    const timer = window.setTimeout(() => {
      void (async () => {
        // Pass 1: lightweight thumbnails first (fast single-frame grabs).
        for (const asset of current.assets) {
          if (cancelled || engine.getPlaybackState().isPlaying) break;
          const thumbKey = `${current.id}:${asset.id}:thumb`;
          const needsThumb =
            !enrichedAssetsRef.current.has(thumbKey) &&
            !asset.thumbnailDataUrl &&
            (asset.kind === "video" || asset.kind === "image") &&
            typeof engine.generateThumbnail === "function";
          if (!needsThumb) continue;

          enrichedAssetsRef.current.add(thumbKey);
          try {
            const thumb = await engine.generateThumbnail!(
              asset,
              Math.min(0.4, asset.durationSec * 0.25),
            );
            if (thumb) {
              const patch = { thumbnailDataUrl: thumb };
              if (cancelled || engine.getPlaybackState().isPlaying) {
                const existing = pendingEnrichmentsRef.current.get(asset.id);
                pendingEnrichmentsRef.current.set(asset.id, {
                  projectId: current.id,
                  patch: { ...(existing?.patch ?? {}), ...patch },
                });
              } else {
                onAssetMetadataEnriched(asset.id, patch);
              }
            }
          } catch {
            // Marked in enrichedAssetsRef so failed thumbnails never retry in a loop.
          }

          if (!cancelled && !engine.getPlaybackState().isPlaying) {
            await yieldBriefly();
          }
        }

        // Pass 2: audio waveforms (only for reasonably sized audio & short video clips).
        for (const asset of current.assets) {
          if (cancelled || engine.getPlaybackState().isPlaying) break;
          const waveKey = `${current.id}:${asset.id}:wave`;
          const isLargeAudio =
            asset.kind === "audio" &&
            ((asset.sizeBytes ?? 0) > MAX_AUTO_AUDIO_WAVEFORM_BYTES ||
              asset.durationSec > MAX_AUTO_AUDIO_WAVEFORM_SEC);
          const isLargeVideo =
            asset.kind === "video" &&
            ((asset.sizeBytes ?? 0) > MAX_AUTO_VIDEO_WAVEFORM_BYTES ||
              asset.durationSec > MAX_AUTO_VIDEO_WAVEFORM_SEC);
          const needsWave =
            !isLargeAudio &&
            !isLargeVideo &&
            !enrichedAssetsRef.current.has(waveKey) &&
            (!asset.waveform || asset.waveform.length === 0) &&
            (asset.kind === "audio" ||
              (asset.kind === "video" && asset.hasAudio !== false)) &&
            typeof engine.extractWaveform === "function";
          if (!needsWave) continue;

          enrichedAssetsRef.current.add(waveKey);
          try {
            const wave = await engine.extractWaveform!(asset, 64);
            if (wave && wave.length > 0) {
              const patch = { waveform: wave };
              if (cancelled || engine.getPlaybackState().isPlaying) {
                const existing = pendingEnrichmentsRef.current.get(asset.id);
                pendingEnrichmentsRef.current.set(asset.id, {
                  projectId: current.id,
                  patch: { ...(existing?.patch ?? {}), ...patch },
                });
              } else {
                onAssetMetadataEnriched(asset.id, patch);
              }
            }
          } catch {
            // Marked in enrichedAssetsRef so failed waveforms never retry in a loop.
          }

          if (!cancelled && !engine.getPlaybackState().isPlaying) {
            await yieldBriefly();
          }
        }
      })();
    }, 2000);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    assetsSignature,
    playbackState.isPlaying,
    hasHydratedFullState,
    onAssetMetadataEnriched,
  ]);

  const play = useCallback(async (startSec?: number) => {
    const engine = engineRef.current;
    const current = projectRef.current;
    if (!engine || !current) return;
    await engine.play(startSec);
  }, []);

  const pause = useCallback(() => {
    engineRef.current?.pause();
  }, []);

  const togglePlay = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (engine.getPlaybackState().isPlaying) {
      engine.pause();
    } else {
      void play();
    }
  }, [play]);

  const seek = useCallback(async (timeSec: number) => {
    const engine = engineRef.current;
    const current = projectRef.current;
    if (!engine) return;
    const maxSec = current ? Math.max(0, current.durationSec) : Math.max(0, timeSec);
    const clamped = Math.max(0, Math.min(timeSec, maxSec));
    await engine.seek(clamped);
  }, []);

  const stepFrame = useCallback(
    (deltaFrames: number) => {
      const engine = engineRef.current;
      const current = projectRef.current;
      if (!engine || !current) return;
      engine.pause();
      const fps = current.fps || 30;
      const nextTime = Math.max(
        0,
        Math.min(
          Math.max(current.durationSec, 0),
          engine.getPlaybackState().currentTimeSec + deltaFrames / fps,
        ),
      );
      void seek(nextTime);
    },
    [seek],
  );

  const setMasterAudio = useCallback((volume: number, muted: boolean) => {
    engineRef.current?.setMasterAudio(volume, muted);
  }, []);

  const extractAudioWav16k = useCallback(
    async (
      asset: MediaAsset,
      clipRange?: { startSec?: number; durationSec?: number },
    ): Promise<Blob | null> => {
      const engine = engineRef.current;
      if (!engine?.extractAudioWav16k) return null;
      return engine.extractAudioWav16k(asset, clipRange);
    },
    [],
  );

  const setLoopRange = useCallback(
    (range: { inSec: number; outSec: number } | null) => {
      engineRef.current?.setLoopRange?.(range);
    },
    [],
  );

  const detectSilences = useCallback(
    async (
      asset: MediaAsset,
      opts?: { thresholdDb?: number; minSilenceSec?: number },
    ): Promise<SilenceRange[]> => {
      const engine = engineRef.current;
      if (!engine?.detectSilences) return [];
      return engine.detectSilences(asset, opts);
    },
    [],
  );

  const detectBeats = useCallback(
    async (
      asset: MediaAsset,
      opts?: { maxBeats?: number },
    ): Promise<number[]> => {
      const engine = engineRef.current;
      if (!engine?.detectBeats) return [];
      return engine.detectBeats(asset, opts);
    },
    [],
  );

  const exportProject = useCallback(
    async (
      targetProject: VideoProject,
      options: ExportOptions,
    ): Promise<ExportResult> => {
      const engine = engineRef.current;
      if (!engine) {
        throw new Error("Video engine is not initialized.");
      }
      engine.pause();
      return engine.exportProject(targetProject, options);
    },
    [],
  );

  return {
    setCanvasElement,
    playbackState,
    subscribePlayback,
    getCurrentTimeSec,
    getPlaybackState,
    engineCapabilities,
    previewQuality,
    setPreviewQuality,
    engineStats,
    setPlaybackRate,
    setLoopRange,
    detectSilences,
    detectBeats,
    extractAudioWav16k,
    play,
    pause,
    togglePlay,
    seek,
    stepFrame,
    setMasterAudio,
    exportProject,
  };
}
