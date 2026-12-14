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

export function useVideoEngine({
  project,
  resolveMediaUrl,
  selectedClipId,
  showSafeZones,
  onAssetMetadataEnriched,
}: UseVideoEngineParams) {
  const engineRef = useRef<IVideoEngine | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const projectRef = useRef<VideoProject | null>(project);
  projectRef.current = project;
  const showSafeZonesRef = useRef(showSafeZones);
  showSafeZonesRef.current = showSafeZones;
  const selectedClipIdRef = useRef(selectedClipId);
  selectedClipIdRef.current = selectedClipId;
  const enrichedAssetsRef = useRef<Set<string>>(new Set());

  const [playbackState, setPlaybackState] = useState<EnginePlaybackState>(
    DEFAULT_PLAYBACK_STATE,
  );
  const [engineCapabilities, setEngineCapabilities] =
    useState<EngineMediaCapabilities>(DEFAULT_CAPABILITIES);
  const [previewQuality, setPreviewQualityState] =
    useState<PreviewQuality>("auto");
  const [engineStats, setEngineStats] = useState<EngineStats>(DEFAULT_STATS);

  useEffect(() => {
    const engine = createVideoEngine(resolveMediaUrl);
    engineRef.current = engine;
    setEngineCapabilities(engine.getCapabilities());
    setPlaybackState(engine.getPlaybackState());
    if (engine.getPreviewQuality) {
      setPreviewQualityState(engine.getPreviewQuality());
    }
    if (engine.getStats) {
      setEngineStats(engine.getStats());
    }

    if (canvasRef.current) {
      engine.attachCanvas(canvasRef.current);
    }
    if (projectRef.current) {
      engine.setProject(projectRef.current);
    }

    const unsubscribe = engine.onStateChange((state) => {
      setPlaybackState(state);
      if (engine.getStats) {
        setEngineStats(engine.getStats());
      }
    });

    return () => {
      unsubscribe();
      engine.dispose();
      engineRef.current = null;
    };
  }, [resolveMediaUrl]);

  const setCanvasElement = useCallback((el: HTMLCanvasElement | null) => {
    canvasRef.current = el;
    const engine = engineRef.current;
    if (!engine) return;
    engine.attachCanvas(el);
    const current = projectRef.current;
    if (el && current) {
      const time = engine.getPlaybackState().currentTimeSec;
      void engine.renderFrame(current, time, el, {
        showSafeZones: showSafeZonesRef.current,
        selectedClipId: selectedClipIdRef.current,
      });
    }
  }, []);

  const setPreviewQuality = useCallback((quality: PreviewQuality) => {
    setPreviewQualityState(quality);
    const engine = engineRef.current;
    if (!engine) return;
    engine.setPreviewQuality?.(quality);
    if (engine.getStats) {
      setEngineStats(engine.getStats());
    }
  }, []);

  const setPlaybackRate = useCallback((rate: number) => {
    const engine = engineRef.current as VideoEngine | null;
    if (engine && typeof engine.setPlaybackRate === "function") {
      engine.setPlaybackRate(rate);
    }
  }, []);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setProject(project);
    if (!project) return;

    const state = engine.getPlaybackState();
    const clampedTime =
      project.durationSec > 0
        ? Math.min(state.currentTimeSec, project.durationSec)
        : 0;

    if (canvasRef.current) {
      void engine.renderFrame(project, clampedTime, canvasRef.current, {
        showSafeZones,
        selectedClipId,
        isPlaying: state.isPlaying,
      });
    }
  }, [project, showSafeZones, selectedClipId]);

  const assetsSignature = project
    ? `${project.id}:${project.assets.map((a) => a.id).join(",")}`
    : "";

  useEffect(() => {
    const engine = engineRef.current;
    const current = projectRef.current;
    if (!engine || !current) return;

    let cancelled = false;

    void engine.preloadAssets(current).then(async () => {
      if (cancelled) return;
      if (engine.getStats) {
        setEngineStats(engine.getStats());
      }
      const state = engine.getPlaybackState();
      if (!state.isPlaying && canvasRef.current) {
        await engine.renderFrame(current, state.currentTimeSec, canvasRef.current, {
          showSafeZones: showSafeZonesRef.current,
          selectedClipId: selectedClipIdRef.current,
        });
      }

      if (!onAssetMetadataEnriched) return;
      for (const asset of current.assets) {
        if (cancelled) break;
        const key = `${current.id}:${asset.id}`;
        if (enrichedAssetsRef.current.has(key)) continue;

        const needsThumb =
          !asset.thumbnailDataUrl &&
          (asset.kind === "video" || asset.kind === "image") &&
          typeof engine.generateThumbnail === "function";
        const needsWave =
          (!asset.waveform || asset.waveform.length === 0) &&
          (asset.kind === "audio" ||
            (asset.kind === "video" && asset.hasAudio !== false)) &&
          typeof engine.extractWaveform === "function";

        if (!needsThumb && !needsWave) continue;
        enrichedAssetsRef.current.add(key);

        const patch: Partial<Pick<MediaAsset, "thumbnailDataUrl" | "waveform">> =
          {};
        if (needsThumb && engine.generateThumbnail) {
          try {
            const thumb = await engine.generateThumbnail(
              asset,
              Math.min(0.4, asset.durationSec * 0.25),
            );
            if (thumb) patch.thumbnailDataUrl = thumb;
          } catch {
            // Skip thumbnail error.
          }
        }
        if (needsWave && engine.extractWaveform) {
          try {
            const wave = await engine.extractWaveform(asset, 64);
            if (wave && wave.length > 0) patch.waveform = wave;
          } catch {
            // Skip waveform error.
          }
        }
        if (!cancelled && (patch.thumbnailDataUrl || patch.waveform)) {
          onAssetMetadataEnriched(asset.id, patch);
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [assetsSignature, onAssetMetadataEnriched]);

  useEffect(() => {
    const engine = engineRef.current;
    const current = projectRef.current;
    if (!engine || !current || !canvasRef.current) return;
    if (!playbackState.isPlaying && showSafeZones) {
      void engine.renderFrame(
        current,
        playbackState.currentTimeSec,
        canvasRef.current,
        {
          showSafeZones: true,
          selectedClipId: selectedClipIdRef.current,
        },
      );
    }
  }, [playbackState.isPlaying, playbackState.currentTimeSec, showSafeZones]);

  const play = useCallback(async (startSec?: number) => {
    const engine = engineRef.current;
    const current = projectRef.current;
    if (!engine || !current) return;
    const state = engine.getPlaybackState();
    const target =
      startSec !== undefined
        ? startSec
        : current.durationSec > 0 &&
            state.currentTimeSec >= current.durationSec - 0.04
          ? 0
          : state.currentTimeSec;
    await engine.play(target);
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
    const clamped = Math.max(
      0,
      current
        ? Math.min(timeSec, Math.max(current.durationSec, timeSec))
        : timeSec,
    );
    await engine.seek(clamped);
    if (current && canvasRef.current && showSafeZonesRef.current) {
      await engine.renderFrame(current, clamped, canvasRef.current, {
        showSafeZones: true,
        selectedClipId: selectedClipIdRef.current,
      });
    }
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
