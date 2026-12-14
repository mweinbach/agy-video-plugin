import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, X } from "lucide-react";
import type {
  AspectRatio,
  CaptionStylePreset,
  Clip,
  EditOperation,
  FeedEvent,
  GeneratorConfig,
  GeneratorKind,
  MediaAsset,
  MotionPresetId,
  SilenceRange,
  TrackType,
  UpdateClipPatch,
  VideoProject,
} from "../../shared/types";
import {
  applyEditOperations,
  CAPTION_PRESETS,
  formatTimecode,
  MIN_CLIP_DURATION_SEC,
  roundSec,
} from "../../shared/timeline";
import { useEditorBridge } from "./hooks/useEditorBridge";
import { useVideoEngine } from "./hooks/useVideoEngine";
import { TopBar } from "./components/TopBar";
import { LibraryPanel, type LibraryTab } from "./components/LibraryPanel";
import { PreviewStage } from "./components/PreviewStage";
import { InspectorPanel } from "./components/InspectorPanel";
import { Timeline } from "./components/Timeline";
import { ExportModal } from "./components/ExportModal";
import { ModelManagerModal } from "./components/ModelManagerModal";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type LayoutMode = "wide" | "medium" | "compact";

function mergeClipPatches(
  base: UpdateClipPatch,
  next: UpdateClipPatch,
): UpdateClipPatch {
  return {
    ...base,
    ...next,
    ...(base.transform || next.transform
      ? { transform: { ...base.transform, ...next.transform } }
      : {}),
    ...(base.filter || next.filter
      ? { filter: { ...base.filter, ...next.filter } }
      : {}),
    ...(base.text || next.text
      ? { text: { ...base.text, ...next.text } }
      : {}),
    ...(base.generator || next.generator
      ? { generator: { ...base.generator, ...next.generator } }
      : {}),
  };
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

function buildGeneratorDefaults(kind: GeneratorKind): {
  name: string;
  durationSec: number;
  generator: GeneratorConfig;
} {
  switch (kind) {
    case "gradient":
      return {
        name: "Motion Gradient",
        durationSec: 3,
        generator: {
          kind: "gradient",
          colors: ["#0F172A", "#4F46E5", "#EC4899"],
          angle: 135,
          label: "SCENE",
        },
      };
    case "title-card":
      return {
        name: "Title Card",
        durationSec: 3,
        generator: {
          kind: "title-card",
          colors: ["#09090B", "#1E293B", "#06B6D4"],
          angle: 155,
          label: "NEW CHAPTER",
        },
      };
    case "bars":
      return {
        name: "Audio Bars",
        durationSec: 4,
        generator: {
          kind: "bars",
          colors: ["#38BDF8", "#A855F7", "#F472B6"],
          bpm: 120,
          label: "120 BPM",
        },
      };
    case "beat":
      return {
        name: "120 BPM Beat",
        durationSec: 6,
        generator: {
          kind: "beat",
          colors: ["#059669", "#34D399"],
          bpm: 120,
          label: "Studio Beat",
        },
      };
    case "solid":
      return {
        name: "Solid Matte",
        durationSec: 2.5,
        generator: {
          kind: "solid",
          colors: ["#11131A"],
        },
      };
  }
}

export function App() {
  const bridge = useEditorBridge();

  const shellRef = useRef<HTMLDivElement | null>(null);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>("wide");
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [libraryTab, setLibraryTab] = useState<LibraryTab>("feed");
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);
  const [showSafeZones, setShowSafeZones] = useState(false);
  const [loopRange, setLoopRangeState] = useState<{
    inSec: number;
    outSec: number;
  } | null>(null);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [modelModalOpen, setModelModalOpen] = useState(false);

  const [liveDraftProject, setLiveDraftProject] = useState<VideoProject | null>(
    null,
  );
  const debounceTimerRef = useRef<number | null>(null);
  const pendingPatchRef = useRef<{
    clipId: string;
    patch: UpdateClipPatch;
  } | null>(null);

  const effectiveProject = liveDraftProject ?? bridge.activeProject;
  const primarySelectedClipId =
    selectedClipIds.length > 0
      ? selectedClipIds[selectedClipIds.length - 1]
      : null;

  useEffect(() => {
    if (!pendingPatchRef.current) {
      setLiveDraftProject(null);
    }
  }, [bridge.activeProject]);

  useEffect(() => {
    if (!effectiveProject) {
      setSelectedClipIds([]);
      return;
    }
    setSelectedClipIds((prev) => {
      if (prev.length === 0) return prev;
      const validIds = new Set(effectiveProject.clips.map((c) => c.id));
      const filtered = prev.filter((id) => validIds.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [effectiveProject]);

  // Clear loop range when switching projects.
  useEffect(() => {
    setLoopRangeState(null);
  }, [bridge.activeProject?.id]);

  // Container-width responsive layout (`wide >= 960`, `medium 680-959`, `compact < 680`).
  useEffect(() => {
    const el = shellRef.current;
    if (!el) return;

    const updateLayout = (width: number) => {
      const nextMode: LayoutMode =
        width >= 960 ? "wide" : width >= 680 ? "medium" : "compact";
      setLayoutMode((prev) => {
        if (prev === nextMode) return prev;
        if (nextMode === "compact") {
          setLibraryOpen(false);
          setInspectorOpen(false);
        } else if (nextMode === "medium") {
          setLibraryOpen(false);
          setInspectorOpen(true);
        } else {
          setLibraryOpen(true);
          setInspectorOpen(true);
        }
        return nextMode;
      });
    };

    updateLayout(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      updateLayout(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (bridge.incomingExportRequest) {
      setExportModalOpen(true);
    }
  }, [bridge.incomingExportRequest]);

  useEffect(() => {
    if (!bridge.statusMessage) return;
    const t = window.setTimeout(() => bridge.showToast(null), 2600);
    return () => window.clearTimeout(t);
  }, [bridge.statusMessage, bridge.showToast]);

  const engine = useVideoEngine({
    project: effectiveProject,
    resolveMediaUrl: bridge.resolveMediaUrl,
    selectedClipId: primarySelectedClipId,
    showSafeZones,
    hasHydratedFullState: bridge.hasHydratedFullState,
    onAssetMetadataEnriched: bridge.updateAssetMetadata,
  });

  // Sync loopRange into the playback engine.
  useEffect(() => {
    engine.setLoopRange(loopRange);
  }, [loopRange, engine.setLoopRange]);

  const selectedClip: Clip | null = useMemo(() => {
    if (!effectiveProject || !primarySelectedClipId) return null;
    return (
      effectiveProject.clips.find((c) => c.id === primarySelectedClipId) ?? null
    );
  }, [effectiveProject, primarySelectedClipId]);

  const flushPendingPatch = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const pending = pendingPatchRef.current;
    pendingPatchRef.current = null;
    if (!pending) return;
    void bridge
      .applyOperations([
        {
          op: "update_clip",
          clipId: pending.clipId,
          patch: pending.patch,
        },
      ])
      .finally(() => {
        if (!pendingPatchRef.current) {
          setLiveDraftProject(null);
        }
      });
  }, [bridge]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  const handleSelectClip = useCallback(
    (clipId: string | null, opts?: { additive?: boolean }) => {
      if (!clipId) {
        setSelectedClipIds([]);
        return;
      }
      if (opts?.additive) {
        setSelectedClipIds((prev) =>
          prev.includes(clipId)
            ? prev.filter((id) => id !== clipId)
            : [...prev, clipId],
        );
      } else {
        setSelectedClipIds([clipId]);
      }
      setInspectorOpen(true);
      if (layoutMode !== "wide") {
        setLibraryOpen(false);
      }
    },
    [layoutMode],
  );

  const handleToggleLibrary = useCallback(() => {
    setLibraryOpen((open) => {
      const next = !open;
      if (next && layoutMode !== "wide") {
        setInspectorOpen(false);
      }
      return next;
    });
  }, [layoutMode]);

  const handleToggleInspector = useCallback(() => {
    setInspectorOpen((open) => {
      const next = !open;
      if (next && layoutMode !== "wide") {
        setLibraryOpen(false);
      }
      return next;
    });
  }, [layoutMode]);

  const handleUpdateClip = useCallback(
    (
      clipId: string,
      patch: UpdateClipPatch,
      opts?: { immediate?: boolean },
    ) => {
      const base = liveDraftProject ?? bridge.activeProject;
      if (!base) return;

      if (opts?.immediate) {
        if (pendingPatchRef.current && pendingPatchRef.current.clipId !== clipId) {
          flushPendingPatch();
        }
        const merged =
          pendingPatchRef.current && pendingPatchRef.current.clipId === clipId
            ? mergeClipPatches(pendingPatchRef.current.patch, patch)
            : patch;
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        pendingPatchRef.current = null;
        setLiveDraftProject(null);
        void bridge.applyOperations([
          { op: "update_clip", clipId, patch: merged },
        ]);
        return;
      }

      try {
        const preview = applyEditOperations(
          base,
          [{ op: "update_clip", clipId, patch }],
          "user",
        );
        setLiveDraftProject(preview.project);
      } catch {
        return;
      }

      if (pendingPatchRef.current && pendingPatchRef.current.clipId !== clipId) {
        flushPendingPatch();
      }
      pendingPatchRef.current = {
        clipId,
        patch: pendingPatchRef.current
          ? mergeClipPatches(pendingPatchRef.current.patch, patch)
          : patch,
      };

      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(flushPendingPatch, 260);
    },
    [liveDraftProject, bridge, flushPendingPatch],
  );

  const handleApplyMotionPreset = useCallback(
    (clipId: string, preset: MotionPresetId) => {
      flushPendingPatch();
      void bridge.applyOperations([
        { op: "apply_motion_preset", clipId, preset },
      ]);
      bridge.showToast(`Applied ${preset.replace(/-/g, " ")} motion`);
    },
    [flushPendingPatch, bridge],
  );

  const handleDetectSilences = useCallback(
    async (
      asset: MediaAsset,
      clipId: string,
      opts: { thresholdDb: number; minSilenceSec: number },
    ): Promise<SilenceRange[]> => {
      const browserResult = await engine.detectSilences(asset, opts);
      if (browserResult.length > 0) return browserResult;
      try {
        return await bridge.detectSilencesServer({
          assetId: asset.id,
          clipId,
          thresholdDb: opts.thresholdDb,
          minSilenceSec: opts.minSilenceSec,
        });
      } catch {
        return browserResult;
      }
    },
    [engine, bridge],
  );

  const handleRemoveSilences = useCallback(
    async (clipId: string, silences: SilenceRange[], padSec = 0.06) => {
      flushPendingPatch();
      const res = await bridge.applyOperations(
        [
          {
            op: "remove_silences",
            clipId,
            silences,
            padSec,
            ripple: true,
            coordinateSpace: "source",
          },
        ],
        `Removed ${silences.length} silent pause${silences.length === 1 ? "" : "s"}`,
      );
      if (res) {
        bridge.showToast(
          `Cut ${silences.length} pause${silences.length === 1 ? "" : "s"} (ripple closed)`,
        );
      }
    },
    [flushPendingPatch, bridge],
  );

  const handleAddMarker = useCallback(
    (marker: { timeSec: number; label: string; color: string }) => {
      void bridge.applyOperations([{ op: "add_marker", marker }]);
      bridge.showToast(`Added marker "${marker.label}"`);
    },
    [bridge],
  );

  const handleDeleteMarker = useCallback(
    (markerId: string) => {
      void bridge.applyOperations([{ op: "delete_marker", markerId }]);
    },
    [bridge],
  );

  const handleDetectBeats = useCallback(
    async (clip: Clip) => {
      if (!effectiveProject || !clip.assetId) return;
      const asset = effectiveProject.assets.find((a) => a.id === clip.assetId);
      if (!asset) return;
      bridge.showToast(`Detecting beats on "${clip.name}"...`);
      try {
        const beatSecs = await engine.detectBeats(asset, { maxBeats: 64 });
        const timelineBeats = beatSecs
          .map((srcSec) => {
            const localSec = (srcSec - clip.sourceStartSec) / clip.speed;
            return roundSec(clip.startSec + localSec);
          })
          .filter(
            (t) =>
              t >= clip.startSec - 0.01 &&
              t <= clip.startSec + clip.durationSec + 0.01,
          );
        if (timelineBeats.length === 0) {
          bridge.showToast("No distinct beat peaks detected");
          return;
        }
        const ops: EditOperation[] = timelineBeats.map((timeSec, idx) => ({
          op: "add_marker",
          marker: {
            timeSec,
            label: `Beat ${idx + 1}`,
            color: "#10B981",
          },
        }));
        await bridge.applyOperations(
          ops,
          `Added ${timelineBeats.length} beat markers from "${clip.name}"`,
        );
        bridge.showToast(`Added ${timelineBeats.length} snap beat markers`);
      } catch (err) {
        bridge.showToast(
          err instanceof Error ? err.message : "Beat detection failed",
        );
      }
    },
    [effectiveProject, engine, bridge],
  );

  const handleRenameProject = useCallback(
    (name: string) => {
      void bridge.applyOperations([{ op: "rename_project", name }]);
    },
    [bridge],
  );

  const handleUpdateCanvas = useCallback(
    (patch: {
      aspectRatio?: AspectRatio;
      fps?: number;
      backgroundColor?: string;
    }) => {
      void bridge.applyOperations([{ op: "set_canvas", ...patch }]);
    },
    [bridge],
  );

  const handleAddAssetToTimeline = useCallback(
    async (asset: MediaAsset) => {
      const startSec = roundSec(engine.getCurrentTimeSec());
      const durationSec = roundSec(
        Math.max(0.5, asset.durationSec || (asset.kind === "image" ? 4 : 5)),
      );
      const kind = asset.kind === "generator" ? "video" : asset.kind;
      const result = await bridge.applyOperations([
        {
          op: "add_clip",
          clip: {
            assetId: asset.id,
            kind,
            name: asset.name,
            startSec,
            durationSec,
          },
        },
      ]);
      if (result?.createdClipIds[0]) {
        handleSelectClip(result.createdClipIds[0]);
      }
    },
    [engine.getCurrentTimeSec, bridge, handleSelectClip],
  );

  const handleAddCaptionPreset = useCallback(
    async (preset: CaptionStylePreset) => {
      const startSec = roundSec(engine.getCurrentTimeSec());
      const style = CAPTION_PRESETS[preset].style;
      const sampleText =
        preset === "bold-pop"
          ? "WATCH THIS MOMENT"
          : preset === "neon"
            ? "NEXT LEVEL EDIT"
            : preset === "subtitle"
              ? "Add your subtitle line here"
              : "Your caption text";

      const result = await bridge.applyOperations([
        {
          op: "add_clip",
          clip: {
            kind: "text",
            name: sampleText.slice(0, 24),
            startSec,
            durationSec: 2.5,
            transform: { y: 0.42 },
            text: {
              ...style,
              text: sampleText,
            },
          },
        },
      ]);
      if (result?.createdClipIds[0]) {
        handleSelectClip(result.createdClipIds[0]);
      }
    },
    [engine.getCurrentTimeSec, bridge, handleSelectClip],
  );

  const handleAddGenerator = useCallback(
    async (kind: GeneratorKind) => {
      const startSec = roundSec(engine.getCurrentTimeSec());
      const def = buildGeneratorDefaults(kind);
      const overlayTrack =
        kind === "bars"
          ? effectiveProject?.tracks.find((t) => t.type === "overlay")?.id
          : undefined;

      const result = await bridge.applyOperations([
        {
          op: "add_clip",
          clip: {
            kind: "generator",
            trackId: overlayTrack,
            name: def.name,
            startSec,
            durationSec: def.durationSec,
            generator: def.generator,
            transform:
              kind === "bars"
                ? { y: 0.36, scale: 0.72, opacity: 0.65, fit: "contain" }
                : undefined,
          },
        },
      ]);
      if (result?.createdClipIds[0]) {
        handleSelectClip(result.createdClipIds[0]);
      }
    },
    [
      engine.getCurrentTimeSec,
      effectiveProject?.tracks,
      bridge,
      handleSelectClip,
    ],
  );

  const handleSplitAtPlayhead = useCallback(async () => {
    if (!effectiveProject) return;
    flushPendingPatch();
    const t = engine.getCurrentTimeSec();
    const selected = primarySelectedClipId
      ? effectiveProject.clips.find((c) => c.id === primarySelectedClipId)
      : null;

    const target =
      selected &&
      t > selected.startSec + MIN_CLIP_DURATION_SEC &&
      t < selected.startSec + selected.durationSec - MIN_CLIP_DURATION_SEC
        ? selected
        : effectiveProject.clips.find(
            (c) =>
              t > c.startSec + MIN_CLIP_DURATION_SEC &&
              t < c.startSec + c.durationSec - MIN_CLIP_DURATION_SEC,
          );

    if (!target) return;
    const res = await bridge.applyOperations([
      { op: "split_clip", clipId: target.id, atSec: roundSec(t) },
    ]);
    if (res?.createdClipIds[0]) {
      setSelectedClipIds([res.createdClipIds[0]]);
    }
  }, [
    effectiveProject,
    flushPendingPatch,
    engine.getCurrentTimeSec,
    primarySelectedClipId,
    bridge,
  ]);

  const handleDuplicateSelected = useCallback(async () => {
    if (!effectiveProject || !selectedClip) return;
    flushPendingPatch();
    const res = await bridge.applyOperations([
      {
        op: "add_clip",
        clip: {
          trackId: selectedClip.trackId,
          assetId: selectedClip.assetId,
          kind: selectedClip.kind,
          name: `${selectedClip.name} copy`,
          startSec: roundSec(selectedClip.startSec + selectedClip.durationSec),
          durationSec: selectedClip.durationSec,
          sourceStartSec: selectedClip.sourceStartSec,
          speed: selectedClip.speed,
          volume: selectedClip.volume,
          muted: selectedClip.muted,
          fadeInSec: selectedClip.fadeInSec,
          fadeOutSec: selectedClip.fadeOutSec,
          transform: { ...selectedClip.transform },
          filter: { ...selectedClip.filter },
          transitionIn: selectedClip.transitionIn
            ? { ...selectedClip.transitionIn }
            : undefined,
          transitionOut: selectedClip.transitionOut
            ? { ...selectedClip.transitionOut }
            : undefined,
          keyframes: selectedClip.keyframes
            ? selectedClip.keyframes.map((kf) => ({ ...kf }))
            : undefined,
          blendMode: selectedClip.blendMode,
          mask: selectedClip.mask ? { ...selectedClip.mask } : undefined,
          chromaKey: selectedClip.chromaKey
            ? { ...selectedClip.chromaKey }
            : undefined,
          duckUnderSpeech: selectedClip.duckUnderSpeech,
          text: selectedClip.text ? { ...selectedClip.text } : undefined,
          generator: selectedClip.generator
            ? {
                ...selectedClip.generator,
                colors: [...selectedClip.generator.colors],
              }
            : undefined,
          color: selectedClip.color,
        },
      },
    ]);
    if (res?.createdClipIds[0]) {
      setSelectedClipIds([res.createdClipIds[0]]);
    }
  }, [effectiveProject, selectedClip, flushPendingPatch, bridge]);

  const handleDeleteClips = useCallback(
    async (clipIds: string[], ripple = false) => {
      if (clipIds.length === 0) return;
      flushPendingPatch();
      const ops: EditOperation[] = clipIds.map((clipId) => ({
        op: "delete_clip",
        clipId,
        ripple,
      }));
      await bridge.applyOperations(
        ops,
        clipIds.length > 1 ? `Deleted ${clipIds.length} clips` : undefined,
      );
      setSelectedClipIds((prev) => prev.filter((id) => !clipIds.includes(id)));
    },
    [flushPendingPatch, bridge],
  );

  const handleToggleTrackProp = useCallback(
    (trackId: string, prop: "muted" | "hidden" | "locked") => {
      const track = effectiveProject?.tracks.find((t) => t.id === trackId);
      if (!track) return;
      void bridge.applyOperations([
        { op: "update_track", trackId, patch: { [prop]: !track[prop] } },
      ]);
    },
    [effectiveProject?.tracks, bridge],
  );

  const handleAddTrack = useCallback(
    (type: TrackType) => {
      const count =
        (effectiveProject?.tracks.filter((t) => t.type === type).length ?? 0) +
        1;
      const names: Record<TrackType, string> = {
        text: `Captions ${count}`,
        overlay: `Overlay ${count}`,
        video: `Video ${count}`,
        audio: `Audio ${count}`,
      };
      void bridge.applyOperations([
        {
          op: "add_track",
          track: { name: names[type], type },
          insertIndex: type === "text" ? 0 : undefined,
        },
      ]);
    },
    [effectiveProject?.tracks, bridge],
  );

  const handleJumpToFeedEvent = useCallback(
    (event: FeedEvent) => {
      if (event.timecodeSec !== undefined) {
        engine.pause();
        void engine.seek(event.timecodeSec);
      }
      if (
        event.clipId &&
        effectiveProject?.clips.some((c) => c.id === event.clipId)
      ) {
        handleSelectClip(event.clipId);
      }
      if (layoutMode === "compact") {
        setLibraryOpen(false);
      }
    },
    [engine, effectiveProject?.clips, handleSelectClip, layoutMode],
  );

  const buildStudioContextText = useCallback((): string => {
    if (!effectiveProject) return "";
    const curSec = engine.getCurrentTimeSec();
    const tc = formatTimecode(curSec, effectiveProject.fps);
    const lines = [
      `Video Studio Context`,
      `- Project: "${effectiveProject.name}" (projectId: ${effectiveProject.id})`,
      `- Canvas: ${effectiveProject.aspectRatio} (${effectiveProject.width}x${effectiveProject.height} @ ${effectiveProject.fps}fps), Duration: ${effectiveProject.durationSec.toFixed(2)}s`,
      `- Playhead: ${tc} (${curSec.toFixed(2)}s)`,
      `- Clips: ${effectiveProject.clips.length}, Assets: ${effectiveProject.assets.length}, Markers: ${effectiveProject.markers?.length ?? 0}, Transcripts: ${effectiveProject.transcripts?.length ?? 0}`,
    ];
    if (selectedClip) {
      lines.push(
        `- Selected clip: "${selectedClip.name}" (clipId: ${selectedClip.id}, kind: ${selectedClip.kind}, trackId: ${selectedClip.trackId}, range: ${selectedClip.startSec.toFixed(2)}s..${(selectedClip.startSec + selectedClip.durationSec).toFixed(2)}s)`,
      );
    }
    return lines.join("\n");
  }, [effectiveProject, engine.getCurrentTimeSec, selectedClip]);

  const handleSendAgentPrompt = useCallback(
    async (prompt: string): Promise<boolean> => {
      const ctx = buildStudioContextText();
      const message = ctx ? `${prompt}\n\n${ctx}` : prompt;
      return bridge.sendAgentMessage(message);
    },
    [buildStudioContextText, bridge],
  );

  const handleAttachContext = useCallback(async (): Promise<boolean> => {
    if (!effectiveProject) return false;
    const tc = formatTimecode(
      engine.getCurrentTimeSec(),
      effectiveProject.fps,
    );
    const label = `Video Studio · ${effectiveProject.name} @ ${tc}`;
    return bridge.attachModelContext(buildStudioContextText(), label);
  }, [
    effectiveProject,
    engine.getCurrentTimeSec,
    bridge,
    buildStudioContextText,
  ]);

  // Global NLE keyboard shortcuts: Space, J/K/L shuttle, Arrows, S split, M marker, I/O/Alt+X loop, Undo/Redo, Delete.
  useEffect(() => {
    const onKeyDown = (evt: KeyboardEvent) => {
      if (exportModalOpen || modelModalOpen) return;
      if (isEditableElement(evt.target)) return;

      const meta = evt.metaKey || evt.ctrlKey;
      const key = evt.key.toLowerCase();

      if (meta && key === "z") {
        evt.preventDefault();
        flushPendingPatch();
        if (evt.shiftKey) {
          void bridge.redo();
        } else {
          void bridge.undo();
        }
        return;
      }

      if (meta && key === "y") {
        evt.preventDefault();
        flushPendingPatch();
        void bridge.redo();
        return;
      }

      if (meta && key === "d" && primarySelectedClipId) {
        evt.preventDefault();
        void handleDuplicateSelected();
        return;
      }

      if (evt.code === "Space") {
        evt.preventDefault();
        engine.setPlaybackRate(1);
        engine.togglePlay();
        return;
      }

      // Loop In / Out / Clear shortcuts (`I`, `O`, `Alt+X`)
      if (evt.altKey && key === "x") {
        evt.preventDefault();
        setLoopRangeState(null);
        bridge.showToast("Cleared loop range");
        return;
      }

      if (!meta && !evt.altKey && key === "i" && effectiveProject) {
        evt.preventDefault();
        const t = roundSec(engine.getCurrentTimeSec());
        const dur = Math.max(effectiveProject.durationSec, t + 1);
        setLoopRangeState((prev) => {
          const outSec = prev && prev.outSec > t + 0.1 ? prev.outSec : roundSec(dur);
          return { inSec: t, outSec };
        });
        bridge.showToast(
          `Loop In set @ ${formatTimecode(t, effectiveProject.fps)}`,
        );
        return;
      }

      if (!meta && !evt.altKey && key === "o" && effectiveProject) {
        evt.preventDefault();
        const t = roundSec(engine.getCurrentTimeSec());
        setLoopRangeState((prev) => {
          const inSec = prev && prev.inSec < t - 0.1 ? prev.inSec : 0;
          if (t <= inSec + 0.05) return prev;
          return { inSec, outSec: t };
        });
        bridge.showToast(
          `Loop Out set @ ${formatTimecode(t, effectiveProject.fps)}`,
        );
        return;
      }

      // Instant Marker drop (`M`)
      if (!meta && !evt.altKey && key === "m" && effectiveProject) {
        evt.preventDefault();
        const t = roundSec(engine.getCurrentTimeSec());
        handleAddMarker({
          timeSec: t,
          label: `Marker ${(effectiveProject.markers?.length ?? 0) + 1}`,
          color: "#22D3EE",
        });
        return;
      }

      // J / K / L shuttle playback
      if (!meta && key === "k") {
        evt.preventDefault();
        engine.pause();
        engine.setPlaybackRate(1);
        return;
      }

      if (!meta && key === "l") {
        evt.preventDefault();
        const live = engine.getPlaybackState();
        if (!live.isPlaying) {
          engine.setPlaybackRate(1);
          void engine.play();
        } else {
          const cur = live.playbackRate;
          const next = cur < 1 ? 1 : cur < 2 ? 2 : 4;
          engine.setPlaybackRate(next);
        }
        return;
      }

      if (!meta && key === "j") {
        evt.preventDefault();
        const live = engine.getPlaybackState();
        if (live.isPlaying) {
          const cur = live.playbackRate;
          if (cur > 0.5) {
            engine.setPlaybackRate(cur > 1 ? 1 : 0.5);
          } else {
            engine.pause();
            engine.stepFrame(-10);
          }
        } else {
          engine.stepFrame(-10);
        }
        return;
      }

      if (evt.key === "ArrowLeft") {
        evt.preventDefault();
        engine.stepFrame(evt.shiftKey ? -10 : -1);
        return;
      }

      if (evt.key === "ArrowRight") {
        evt.preventDefault();
        engine.stepFrame(evt.shiftKey ? 10 : 1);
        return;
      }

      if (!meta && key === "s") {
        evt.preventDefault();
        void handleSplitAtPlayhead();
        return;
      }

      if (
        (evt.key === "Backspace" || evt.key === "Delete") &&
        selectedClipIds.length > 0
      ) {
        evt.preventDefault();
        void handleDeleteClips(selectedClipIds, evt.shiftKey);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    exportModalOpen,
    modelModalOpen,
    flushPendingPatch,
    bridge,
    effectiveProject,
    primarySelectedClipId,
    selectedClipIds,
    engine.setPlaybackRate,
    engine.togglePlay,
    engine.getCurrentTimeSec,
    engine.getPlaybackState,
    engine.pause,
    engine.play,
    engine.stepFrame,
    handleAddMarker,
    handleSplitAtPlayhead,
    handleDuplicateSelected,
    handleDeleteClips,
  ]);

  const isDrawerOverlay = layoutMode === "compact";

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden bg-[#0b0c10]"
      ref={shellRef}
      data-layout={layoutMode}
    >
      <TopBar
        project={effectiveProject}
        projects={bridge.projects}
        models={bridge.models}
        previewQuality={engine.previewQuality}
        canUndo={bridge.canUndo}
        canRedo={bridge.canRedo}
        syncMode={bridge.syncMode}
        layoutMode={layoutMode}
        libraryOpen={libraryOpen}
        inspectorOpen={inspectorOpen}
        hasPendingExport={Boolean(
          bridge.incomingExportRequest || effectiveProject?.pendingExport,
        )}
        onToggleLibrary={handleToggleLibrary}
        onToggleInspector={handleToggleInspector}
        onSelectProject={(id) => {
          flushPendingPatch();
          engine.pause();
          void bridge.selectProject(id);
        }}
        onCreateProject={(opts) => {
          flushPendingPatch();
          engine.pause();
          void bridge.createProject(opts);
        }}
        onRenameProject={handleRenameProject}
        onChangeAspectRatio={(aspectRatio) =>
          handleUpdateCanvas({ aspectRatio })
        }
        onChangePreviewQuality={engine.setPreviewQuality}
        onExportProjectJson={() => void bridge.exportProjectJson()}
        onImportProjectJson={(json) => void bridge.importProjectJson(json)}
        onOpenModels={() => setModelModalOpen(true)}
        onUndo={() => {
          flushPendingPatch();
          void bridge.undo();
        }}
        onRedo={() => {
          flushPendingPatch();
          void bridge.redo();
        }}
        onOpenExport={() => setExportModalOpen(true)}
      />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {isDrawerOverlay && (libraryOpen || inspectorOpen) && (
          <div
            className="absolute inset-0 z-30 bg-[#06080c]/65"
            onClick={() => {
              setLibraryOpen(false);
              setInspectorOpen(false);
            }}
          />
        )}

        {libraryOpen && (
          <div
            className={cn(
              "flex h-full shrink-0 border-r border-white/[0.08]",
              isDrawerOverlay
                ? "absolute top-0 bottom-0 left-0 z-35 w-[min(304px,86vw)] shadow-[0_12px_42px_rgba(0,0,0,0.65)]"
                : "z-15 w-[274px]",
            )}
          >
            <LibraryPanel
              project={effectiveProject}
              projects={bridge.projects}
              currentTimeSec={engine.playbackState.currentTimeSec}
              models={bridge.models}
              transcriptionCapabilities={bridge.transcriptionCapabilities}
              activeTab={libraryTab}
              onTabChange={setLibraryTab}
              showCloseButton={layoutMode !== "wide"}
              onClose={() => setLibraryOpen(false)}
              onSelectProject={(id) => {
                flushPendingPatch();
                engine.pause();
                void bridge.selectProject(id);
                if (isDrawerOverlay) setLibraryOpen(false);
              }}
              onCreateProject={() => {
                flushPendingPatch();
                void bridge.createProject({ aspectRatio: "9:16" });
              }}
              onDeleteProject={(id) => void bridge.deleteProject(id)}
              onJumpToFeedEvent={handleJumpToFeedEvent}
              onJumpToTime={(sec) => {
                engine.pause();
                void engine.seek(sec);
                if (isDrawerOverlay) setLibraryOpen(false);
              }}
              onUploadFiles={async (files) => {
                await bridge.uploadFiles(files);
              }}
              onScanWorkspace={async (dir) => {
                await bridge.importWorkspaceFiles(dir);
              }}
              onAddAssetToTimeline={(asset) => {
                void handleAddAssetToTimeline(asset);
                if (isDrawerOverlay) setLibraryOpen(false);
              }}
              onAddCaptionPreset={(preset) => {
                void handleAddCaptionPreset(preset);
                if (isDrawerOverlay) setLibraryOpen(false);
              }}
              onAddGenerator={(kind) => {
                void handleAddGenerator(kind);
                if (isDrawerOverlay) setLibraryOpen(false);
              }}
              onOpenModelManager={() => setModelModalOpen(true)}
              extractAudioWav16k={engine.extractAudioWav16k}
              onTranscribeAsset={bridge.transcribeAsset}
              onSaveTranscript={bridge.saveTranscript}
              onUpdateTranscript={bridge.updateTranscript}
              onGenerateCaptions={bridge.generateCaptionsFromTranscript}
              resolveMediaUrl={bridge.resolveMediaUrl}
              getExportDownloadUrl={bridge.getExportDownloadUrl}
            />
          </div>
        )}

        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-[#0b0c10]">
          <PreviewStage
            project={effectiveProject}
            selectedClip={selectedClip}
            playbackState={engine.playbackState}
            subscribePlayback={engine.subscribePlayback}
            loopRange={loopRange}
            showSafeZones={showSafeZones}
            layoutMode={layoutMode}
            hostCapabilities={bridge.hostCapabilities}
            setCanvasElement={engine.setCanvasElement}
            onTogglePlay={engine.togglePlay}
            onSeek={(t) => void engine.seek(t)}
            onStepFrame={engine.stepFrame}
            onSetMasterAudio={engine.setMasterAudio}
            onToggleSafeZones={() => setShowSafeZones((v) => !v)}
            onClearLoopRange={() => setLoopRangeState(null)}
            onUpdateClip={handleUpdateClip}
            onSendAgentPrompt={handleSendAgentPrompt}
            onAttachContext={handleAttachContext}
          />

          {bridge.statusMessage && (
            <div
              className="pointer-events-none absolute top-3 left-1/2 z-40 -translate-x-1/2 rounded-full border border-[#22d3ee]/35 bg-[#12161f]/95 px-3 py-1.5 text-[11px] font-medium text-[#f3f5f8] shadow-[0_8px_24px_rgba(0,0,0,0.5)]"
              role="status"
            >
              {bridge.statusMessage}
            </div>
          )}

          {bridge.errorMessage && (
            <div
              className="absolute top-3 left-1/2 z-[42] inline-flex max-w-[min(460px,90%)] -translate-x-1/2 items-center gap-2 rounded-[8px] border border-rose-500/45 bg-[#220e14]/95 py-1.5 pr-2 pl-3 text-[11px] text-rose-200"
              role="alert"
            >
              <AlertCircle size={14} className="shrink-0" />
              <span>{bridge.errorMessage}</span>
              <Button
                variant="ghost"
                size="icon"
                className="h-5 w-5"
                onClick={bridge.clearError}
                aria-label="Dismiss error"
              >
                <X size={12} />
              </Button>
            </div>
          )}
        </main>

        {inspectorOpen && (
          <div
            className={cn(
              "flex h-full shrink-0 border-l border-white/[0.08]",
              isDrawerOverlay
                ? "absolute top-0 right-0 bottom-0 z-35 w-[min(304px,86vw)] shadow-[0_12px_42px_rgba(0,0,0,0.65)]"
                : "z-15 w-[284px]",
            )}
          >
            <InspectorPanel
              project={effectiveProject}
              clip={selectedClip}
              currentTimeSec={engine.playbackState.currentTimeSec}
              selectedCount={selectedClipIds.length}
              showCloseButton={layoutMode !== "wide"}
              onClose={() => setInspectorOpen(false)}
              onUpdateClip={handleUpdateClip}
              onApplyMotionPreset={handleApplyMotionPreset}
              onDeleteClip={(id) => void handleDeleteClips([id], false)}
              onUpdateCanvas={handleUpdateCanvas}
              onDetectSilences={handleDetectSilences}
              onRemoveSilences={handleRemoveSilences}
            />
          </div>
        )}
      </div>

      <Timeline
        project={effectiveProject}
        currentTimeSec={engine.playbackState.currentTimeSec}
        subscribePlayback={engine.subscribePlayback}
        isPlaying={engine.playbackState.isPlaying}
        selectedClipIds={selectedClipIds}
        loopRange={loopRange}
        layoutMode={layoutMode}
        onSelectClip={handleSelectClip}
        onSeek={(t) => void engine.seek(t)}
        onPause={engine.pause}
        onSplitAtPlayhead={() => void handleSplitAtPlayhead()}
        onDuplicateSelected={() => void handleDuplicateSelected()}
        onDeleteSelected={(ripple) => {
          if (selectedClipIds.length > 0) {
            void handleDeleteClips(selectedClipIds, ripple);
          }
        }}
        onUpdateClip={handleUpdateClip}
        onToggleTrackProp={handleToggleTrackProp}
        onAddTrack={handleAddTrack}
        onAddMarker={handleAddMarker}
        onDeleteMarker={handleDeleteMarker}
        onDetectBeats={handleDetectBeats}
      />

      {effectiveProject && (
        <ExportModal
          open={exportModalOpen}
          project={effectiveProject}
          engineCapabilities={engine.engineCapabilities}
          autoStartRequest={bridge.incomingExportRequest}
          onClose={() => {
            setExportModalOpen(false);
            bridge.clearIncomingExportRequest();
          }}
          onExportProject={engine.exportProject}
          onSaveExport={bridge.saveExportedVideo}
          onClearPendingExport={bridge.clearPendingExport}
        />
      )}

      <ModelManagerModal
        open={modelModalOpen}
        models={bridge.models}
        capabilities={bridge.transcriptionCapabilities}
        onClose={() => setModelModalOpen(false)}
        onRefreshModels={bridge.refreshModels}
        onDownloadModel={bridge.downloadModel}
        onCancelDownload={bridge.cancelModelDownload}
        onDeleteModel={bridge.deleteModel}
        onInstallRuntime={bridge.installRuntime}
      />
    </div>
  );
}
