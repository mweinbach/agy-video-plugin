import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AudioWaveform,
  BookmarkPlus,
  Copy,
  Eye,
  EyeOff,
  Film,
  Layers,
  Loader2,
  Lock,
  Magnet,
  Maximize2,
  Minus,
  Music,
  Plus,
  Scissors,
  Trash2,
  Type,
  Unlock,
  Volume2,
  VolumeX,
  Wind,
} from "lucide-react";
import type {
  Clip,
  MediaAsset,
  TimelineMarker,
  Track,
  TrackType,
  UpdateClipPatch,
  VideoProject,
} from "../../../shared/types";
import type { EnginePlaybackState } from "../../../shared/engine";
import {
  formatDurationShort,
  formatTimecode,
  MIN_CLIP_DURATION_SEC,
  roundSec,
} from "../../../shared/timeline";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface TimelineProps {
  project: VideoProject | null;
  currentTimeSec: number;
  subscribePlayback?: (
    listener: (state: EnginePlaybackState) => void,
  ) => () => void;
  isPlaying: boolean;
  selectedClipIds: string[];
  loopRange: { inSec: number; outSec: number } | null;
  layoutMode: "wide" | "medium" | "compact";
  onSelectClip: (clipId: string | null, opts?: { additive?: boolean }) => void;
  onSeek: (timeSec: number) => void;
  onPause: () => void;
  onSplitAtPlayhead: () => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: (ripple: boolean) => void;
  onUpdateClip: (
    clipId: string,
    patch: UpdateClipPatch,
    opts?: { immediate?: boolean },
  ) => void;
  onToggleTrackProp: (
    trackId: string,
    prop: "muted" | "hidden" | "locked",
  ) => void;
  onAddTrack: (type: TrackType) => void;
  onAddMarker: (marker: { timeSec: number; label: string; color: string }) => void;
  onDeleteMarker: (markerId: string) => void;
  onDetectBeats: (clip: Clip) => Promise<void>;
}

interface DragState {
  clipId: string;
  mode: "move" | "trim-left" | "trim-right";
  originClientX: number;
  origStartSec: number;
  origDurationSec: number;
  origSourceStartSec: number;
  speed: number;
  previewStartSec: number;
  previewDurationSec: number;
  previewSourceStartSec: number;
  hasMoved: boolean;
}

const MIN_PX_PER_SEC = 10;
const MAX_PX_PER_SEC = 300;
const VIRTUAL_BUFFER_SEC = 2;

const MARKER_COLORS = ["#22D3EE", "#F59E0B", "#EC4899", "#10B981", "#A855F7"];

function pickTickStep(pxPerSec: number): { major: number; minor: number } {
  if (pxPerSec >= 180) return { major: 0.5, minor: 0.1 };
  if (pxPerSec >= 80) return { major: 1, minor: 0.25 };
  if (pxPerSec >= 40) return { major: 2, minor: 0.5 };
  if (pxPerSec >= 20) return { major: 5, minor: 1 };
  return { major: 10, minor: 2 };
}

function formatRulerTime(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  if (Math.abs(rem - Math.round(rem)) > 0.05) {
    return `${mins}:${rem.toFixed(1).padStart(4, "0")}`;
  }
  return `${mins}:${String(Math.round(rem)).padStart(2, "0")}`;
}

function buildBeatGridPeaks(
  bpm: number,
  durationSec: number,
  barCount: number,
): number[] {
  const safeBpm = Math.max(40, Math.min(240, bpm || 120));
  const beatPeriodSec = 60 / safeBpm;
  const totalSec = Math.max(0.1, durationSec);
  const out: number[] = [];
  for (let i = 0; i < barCount; i += 1) {
    const t = (i / Math.max(1, barCount)) * totalSec;
    const beatPos = t / beatPeriodSec;
    const frac = beatPos - Math.floor(beatPos);
    const beatIndex = Math.floor(beatPos);
    if (frac < 0.22) {
      out.push(beatIndex % 4 === 0 ? 0.92 : beatIndex % 2 === 0 ? 0.68 : 0.52);
    } else if (Math.abs(frac - 0.5) < 0.12) {
      out.push(0.32);
    } else {
      out.push(0.14);
    }
  }
  return out;
}

function getClipToneClass(clip: Clip, trackType: TrackType): string {
  if (clip.kind === "text") return "studio-clip-text";
  if (clip.kind === "audio") return "studio-clip-audio";
  if (clip.kind === "generator" && clip.generator?.kind === "beat") {
    return "studio-clip-audio";
  }
  if (clip.kind === "generator") return "studio-clip-generator";
  if (trackType === "overlay") return "studio-clip-overlay";
  return "studio-clip-video";
}

function TrackIcon({ type }: { type: TrackType }) {
  switch (type) {
    case "text":
      return <Type size={12} />;
    case "overlay":
      return <Layers size={12} />;
    case "audio":
      return <Music size={12} />;
    default:
      return <Film size={12} />;
  }
}

const WaveformCanvas = memo(function WaveformCanvas({
  peaks,
  beatBpm,
  durationSec,
  widthPx,
  color,
}: {
  peaks?: number[];
  beatBpm?: number;
  durationSec: number;
  widthPx: number;
  color: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const clampedWidth = Math.min(2400, Math.max(24, Math.round(widthPx)));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = clampedWidth;
    const cssH = 26;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const hasRealPeaks = Boolean(peaks && peaks.length > 0);
    if (!hasRealPeaks && beatBpm === undefined) {
      // Subtle flat baseline until real audio peaks finish extracting.
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.45;
      ctx.fillRect(0, cssH - 3, cssW, 1.5);
      ctx.globalAlpha = 1;
      return;
    }

    const barCount = Math.max(8, Math.min(180, Math.floor(cssW / 4)));
    const source = hasRealPeaks
      ? peaks!
      : buildBeatGridPeaks(beatBpm!, durationSec, barCount);

    const gap = 1.5;
    const barW = Math.max(1.5, (cssW - gap * (barCount - 1)) / barCount);
    ctx.fillStyle = color;

    for (let i = 0; i < barCount; i += 1) {
      const idx = Math.min(
        source.length - 1,
        Math.floor((i / barCount) * source.length),
      );
      const amp = Math.max(0.14, Math.min(1, source[idx] ?? 0.3));
      const h = amp * (cssH - 2);
      const x = i * (barW + gap);
      const y = cssH - h;
      ctx.fillRect(x, y, barW, h);
    }
  }, [peaks, beatBpm, durationSec, clampedWidth, color]);

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none absolute inset-x-1.5 bottom-1 h-[26px] w-[calc(100%-12px)] opacity-35"
      aria-hidden="true"
    />
  );
});

export function Timeline({
  project,
  currentTimeSec,
  subscribePlayback,
  isPlaying,
  selectedClipIds,
  loopRange,
  layoutMode,
  onSelectClip,
  onSeek,
  onPause,
  onSplitAtPlayhead,
  onDuplicateSelected,
  onDeleteSelected,
  onUpdateClip,
  onToggleTrackProp,
  onAddTrack,
  onAddMarker,
  onDeleteMarker,
  onDetectBeats,
}: TimelineProps) {
  const [pxPerSec, setPxPerSec] = useState(84);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [snapGuideSec, setSnapGuideSec] = useState<number | null>(null);
  const [markerPopoverOpen, setMarkerPopoverOpen] = useState(false);
  const [markerLabel, setMarkerLabel] = useState("");
  const [markerColor, setMarkerColor] = useState(MARKER_COLORS[0]);
  const [isDetectingBeats, setIsDetectingBeats] = useState(false);
  const [viewportWindow, setViewportWindow] = useState<{
    scrollLeft: number;
    width: number;
  }>({ scrollLeft: 0, width: 1000 });

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const playheadCapRef = useRef<HTMLDivElement | null>(null);
  const playheadNeedleRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  dragRef.current = dragState;
  const rafScrollRef = useRef<number | null>(null);
  const scrubRafRef = useRef<number | null>(null);
  const pendingScrubSecRef = useRef<number | null>(null);
  const isScrubbingRulerRef = useRef(false);
  const liveTimeRef = useRef(currentTimeSec);

  const isCompact = layoutMode === "compact";
  const trackHeaderWidth = isCompact ? 96 : 136;
  const pxPerSecRef = useRef(pxPerSec);
  pxPerSecRef.current = pxPerSec;
  const trackHeaderWidthRef = useRef(trackHeaderWidth);
  trackHeaderWidthRef.current = trackHeaderWidth;

  const applyPlayheadDom = useCallback((sec: number) => {
    liveTimeRef.current = sec;
    const x = Math.max(0, sec) * pxPerSecRef.current;
    if (playheadCapRef.current) {
      playheadCapRef.current.style.transform = `translate3d(calc(${x}px - 50%), 0, 0)`;
    }
    if (playheadNeedleRef.current) {
      playheadNeedleRef.current.style.transform = `translate3d(${trackHeaderWidthRef.current + x}px, 0, 0)`;
    }
  }, []);

  // Glide playhead smoothly at native 60fps without React re-renders.
  useEffect(() => {
    if (!subscribePlayback) return;
    return subscribePlayback((state) => {
      applyPlayheadDom(state.currentTimeSec);
    });
  }, [subscribePlayback, applyPlayheadDom]);

  // Keep playhead aligned on zoom, resize, or paused seeks without letting a
  // throttled React re-render snap the playhead backwards during playback.
  useLayoutEffect(() => {
    const sec = isPlaying ? liveTimeRef.current : currentTimeSec;
    applyPlayheadDom(sec);
  }, [currentTimeSec, isPlaying, pxPerSec, trackHeaderWidth, applyPlayheadDom]);

  useEffect(() => {
    return () => {
      if (scrubRafRef.current !== null) {
        cancelAnimationFrame(scrubRafRef.current);
        scrubRafRef.current = null;
      }
    };
  }, []);

  const selectedSet = useMemo(() => new Set(selectedClipIds), [selectedClipIds]);
  const primarySelectedId =
    selectedClipIds.length > 0
      ? selectedClipIds[selectedClipIds.length - 1]
      : null;

  const beatTargetClip = useMemo(() => {
    if (!project) return null;
    const primary = primarySelectedId
      ? project.clips.find((c) => c.id === primarySelectedId)
      : null;
    if (
      primary &&
      primary.assetId &&
      (primary.kind === "audio" || primary.kind === "video")
    ) {
      return primary;
    }
    return (
      project.clips.find(
        (c) => c.assetId && (c.kind === "audio" || c.kind === "video"),
      ) ?? null
    );
  }, [project, primarySelectedId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const syncViewport = () => {
      setViewportWindow({
        scrollLeft: el.scrollLeft,
        width: el.clientWidth,
      });
    };

    const onScroll = () => {
      if (rafScrollRef.current !== null) return;
      rafScrollRef.current = requestAnimationFrame(() => {
        rafScrollRef.current = null;
        syncViewport();
      });
    };

    syncViewport();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(syncViewport);
    ro.observe(el);

    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      if (rafScrollRef.current !== null) {
        cancelAnimationFrame(rafScrollRef.current);
        rafScrollRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onWheel = (evt: WheelEvent) => {
      if (evt.ctrlKey || evt.metaKey) {
        evt.preventDefault();
        const rect = el.getBoundingClientRect();
        const cursorInLane = Math.max(
          0,
          evt.clientX - rect.left - trackHeaderWidth,
        );
        const factor = evt.deltaY < 0 ? 1.15 : 1 / 1.15;

        setPxPerSec((prev) => {
          const timeAtCursor = (el.scrollLeft + cursorInLane) / prev;
          const next = Math.max(
            MIN_PX_PER_SEC,
            Math.min(MAX_PX_PER_SEC, Math.round(prev * factor)),
          );
          if (next === prev) return prev;
          requestAnimationFrame(() => {
            el.scrollLeft = Math.max(0, timeAtCursor * next - cursorInLane);
          });
          return next;
        });
        return;
      }

      if (evt.shiftKey && Math.abs(evt.deltaY) > 0) {
        evt.preventDefault();
        el.scrollLeft += evt.deltaY;
      }
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [trackHeaderWidth]);

  const assetMap = useMemo(() => {
    const map = new Map<string, MediaAsset>();
    for (const asset of project?.assets ?? []) {
      map.set(asset.id, asset);
    }
    return map;
  }, [project?.assets]);

  const timelineDurationSec = Math.max(
    12,
    Math.ceil((project?.durationSec ?? 0) + 4),
  );
  const timelineWidthPx = Math.max(
    600,
    Math.round(timelineDurationSec * pxPerSec),
  );

  const visibleLaneWidth = Math.max(
    240,
    viewportWindow.width - trackHeaderWidth,
  );
  const visibleStartSec = Math.max(
    0,
    viewportWindow.scrollLeft / pxPerSec - VIRTUAL_BUFFER_SEC,
  );
  const visibleEndSec = Math.min(
    timelineDurationSec,
    (viewportWindow.scrollLeft + visibleLaneWidth) / pxPerSec +
      VIRTUAL_BUFFER_SEC,
  );

  // Snap targets include 0, playhead, all other clip edges, AND timeline markers (including beats!).
  const collectSnapTargets = useCallback(
    (excludeClipId: string): number[] => {
      const targets = new Set<number>([0, roundSec(currentTimeSec)]);
      for (const clip of project?.clips ?? []) {
        if (clip.id === excludeClipId) continue;
        targets.add(roundSec(clip.startSec));
        targets.add(roundSec(clip.startSec + clip.durationSec));
      }
      for (const marker of project?.markers ?? []) {
        targets.add(roundSec(marker.timeSec));
      }
      if (loopRange) {
        targets.add(roundSec(loopRange.inSec));
        targets.add(roundSec(loopRange.outSec));
      }
      return Array.from(targets);
    },
    [project?.clips, project?.markers, currentTimeSec, loopRange],
  );

  const snapValue = useCallback(
    (
      rawSec: number,
      targets: number[],
    ): { value: number; snappedTo: number | null } => {
      if (!snapEnabled) return { value: rawSec, snappedTo: null };
      const thresholdSec = 8 / pxPerSec;
      let best = rawSec;
      let bestDist = thresholdSec;
      let snappedTo: number | null = null;
      for (const candidate of targets) {
        const dist = Math.abs(rawSec - candidate);
        if (dist <= bestDist) {
          bestDist = dist;
          best = candidate;
          snappedTo = candidate;
        }
      }
      return { value: best, snappedTo };
    },
    [snapEnabled, pxPerSec],
  );

  const clientXToSec = useCallback(
    (clientX: number): number | null => {
      const rulerEl = rulerRef.current;
      if (!rulerEl) return null;
      const rect = rulerEl.getBoundingClientRect();
      const x = Math.max(0, clientX - rect.left);
      const maxSec = project ? Math.max(0, project.durationSec) : Infinity;
      const raw = roundSec(x / pxPerSec);
      return Number.isFinite(maxSec) && maxSec > 0
        ? Math.min(raw, maxSec)
        : raw;
    },
    [pxPerSec, project],
  );

  const scheduleScrubSeek = useCallback(
    (targetSec: number, immediate: boolean) => {
      applyPlayheadDom(targetSec);
      if (immediate) {
        if (scrubRafRef.current !== null) {
          cancelAnimationFrame(scrubRafRef.current);
          scrubRafRef.current = null;
        }
        pendingScrubSecRef.current = null;
        onSeek(targetSec);
        return;
      }
      pendingScrubSecRef.current = targetSec;
      if (scrubRafRef.current === null) {
        scrubRafRef.current = requestAnimationFrame(() => {
          scrubRafRef.current = null;
          const next = pendingScrubSecRef.current;
          pendingScrubSecRef.current = null;
          if (next !== null) {
            onSeek(next);
          }
        });
      }
    },
    [applyPlayheadDom, onSeek],
  );

  const handleRulerPointerDown = (evt: React.PointerEvent<HTMLDivElement>) => {
    if (evt.button !== 0) return;
    if ((evt.target as HTMLElement).closest("[data-timeline-marker]")) return;
    evt.preventDefault();
    // Always pause before scrubbing so playback clock never fights the scrub.
    onPause();
    isScrubbingRulerRef.current = true;
    try {
      evt.currentTarget.setPointerCapture(evt.pointerId);
    } catch {
      // Synthetic or cancelled pointer event; rely on isScrubbingRulerRef.
    }
    const sec = clientXToSec(evt.clientX);
    if (sec !== null) {
      scheduleScrubSeek(sec, true);
    }
  };

  const handleRulerPointerMove = (evt: React.PointerEvent<HTMLDivElement>) => {
    if (!isScrubbingRulerRef.current) return;
    let captured = false;
    try {
      captured = evt.currentTarget.hasPointerCapture(evt.pointerId);
    } catch {
      captured = false;
    }
    if (!captured && evt.buttons === 0) {
      isScrubbingRulerRef.current = false;
      return;
    }
    const sec = clientXToSec(evt.clientX);
    if (sec !== null) {
      scheduleScrubSeek(sec, false);
    }
  };

  const handleRulerPointerUp = (evt: React.PointerEvent<HTMLDivElement>) => {
    isScrubbingRulerRef.current = false;
    try {
      if (evt.currentTarget.hasPointerCapture(evt.pointerId)) {
        evt.currentTarget.releasePointerCapture(evt.pointerId);
      }
    } catch {
      // Ignore release errors on synthetic or already-cancelled pointers.
    }
    if (scrubRafRef.current !== null) {
      cancelAnimationFrame(scrubRafRef.current);
      scrubRafRef.current = null;
    }
    const finalSec = pendingScrubSecRef.current;
    pendingScrubSecRef.current = null;
    if (finalSec !== null) {
      onSeek(finalSec);
    }
  };

  const startClipDrag = (
    evt: React.PointerEvent,
    clip: Clip,
    track: Track,
    mode: DragState["mode"],
  ) => {
    if (evt.button !== 0) return;
    evt.stopPropagation();

    const isAdditive = evt.shiftKey && mode === "move";
    onSelectClip(clip.id, { additive: isAdditive });
    if (track.locked || isAdditive) return;

    const initial: DragState = {
      clipId: clip.id,
      mode,
      originClientX: evt.clientX,
      origStartSec: clip.startSec,
      origDurationSec: clip.durationSec,
      origSourceStartSec: clip.sourceStartSec,
      speed: clip.speed,
      previewStartSec: clip.startSec,
      previewDurationSec: clip.durationSec,
      previewSourceStartSec: clip.sourceStartSec,
      hasMoved: false,
    };
    setDragState(initial);
    setSnapGuideSec(null);

    const targets = collectSnapTargets(clip.id);

    const onMove = (moveEvt: PointerEvent) => {
      const active = dragRef.current;
      if (!active) return;
      const dxPx = moveEvt.clientX - active.originClientX;
      if (!active.hasMoved && Math.abs(dxPx) < 3) return;
      const deltaSec = dxPx / pxPerSec;

      if (active.mode === "move") {
        const rawStart = Math.max(0, active.origStartSec + deltaSec);
        const rawEnd = rawStart + active.origDurationSec;
        const startSnap = snapValue(rawStart, targets);
        const endSnap = snapValue(rawEnd, targets);

        let nextStart = rawStart;
        let guide: number | null = null;

        if (
          startSnap.snappedTo !== null &&
          (endSnap.snappedTo === null ||
            Math.abs(rawStart - startSnap.snappedTo) <=
              Math.abs(rawEnd - endSnap.snappedTo))
        ) {
          nextStart = startSnap.value;
          guide = startSnap.snappedTo;
        } else if (endSnap.snappedTo !== null) {
          nextStart = Math.max(0, endSnap.value - active.origDurationSec);
          guide = endSnap.snappedTo;
        }

        setSnapGuideSec(guide);
        setDragState({
          ...active,
          hasMoved: true,
          previewStartSec: roundSec(Math.max(0, nextStart)),
        });
      } else if (active.mode === "trim-left") {
        const origEnd = active.origStartSec + active.origDurationSec;
        const maxStart = origEnd - MIN_CLIP_DURATION_SEC;
        let rawStart = Math.max(
          0,
          Math.min(maxStart, active.origStartSec + deltaSec),
        );
        const snapped = snapValue(rawStart, targets);
        if (snapped.snappedTo !== null) {
          rawStart = Math.max(0, Math.min(maxStart, snapped.value));
        }
        const appliedDelta = rawStart - active.origStartSec;
        const nextSourceStart = Math.max(
          0,
          active.origSourceStartSec + appliedDelta * active.speed,
        );
        setSnapGuideSec(snapped.snappedTo);
        setDragState({
          ...active,
          hasMoved: true,
          previewStartSec: roundSec(rawStart),
          previewDurationSec: roundSec(origEnd - rawStart),
          previewSourceStartSec: roundSec(nextSourceStart),
        });
      } else if (active.mode === "trim-right") {
        const rawEnd = Math.max(
          active.origStartSec + MIN_CLIP_DURATION_SEC,
          active.origStartSec + active.origDurationSec + deltaSec,
        );
        const snapped = snapValue(rawEnd, targets);
        const finalEnd = Math.max(
          active.origStartSec + MIN_CLIP_DURATION_SEC,
          snapped.value,
        );
        setSnapGuideSec(snapped.snappedTo);
        setDragState({
          ...active,
          hasMoved: true,
          previewDurationSec: roundSec(finalEnd - active.origStartSec),
        });
      }
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);

      const finalDrag = dragRef.current;
      setDragState(null);
      setSnapGuideSec(null);

      if (!finalDrag || !finalDrag.hasMoved) return;

      const patch: UpdateClipPatch = {};
      if (finalDrag.mode === "move") {
        patch.startSec = finalDrag.previewStartSec;
      } else if (finalDrag.mode === "trim-left") {
        patch.startSec = finalDrag.previewStartSec;
        patch.durationSec = finalDrag.previewDurationSec;
        patch.sourceStartSec = finalDrag.previewSourceStartSec;
      } else {
        patch.durationSec = finalDrag.previewDurationSec;
      }
      onUpdateClip(finalDrag.clipId, patch, { immediate: true });
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const handleFitZoom = () => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const availWidth = Math.max(
      240,
      scroller.clientWidth - trackHeaderWidth - 36,
    );
    const targetDur = Math.max(4, (project?.durationSec ?? 8) * 1.12);
    const nextPx = Math.max(
      MIN_PX_PER_SEC,
      Math.min(MAX_PX_PER_SEC, Math.round(availWidth / targetDur)),
    );
    setPxPerSec(nextPx);
  };

  const handleSubmitMarker = (e: React.FormEvent) => {
    e.preventDefault();
    onAddMarker({
      timeSec: roundSec(liveTimeRef.current),
      label: markerLabel.trim() || `Marker`,
      color: markerColor,
    });
    setMarkerLabel("");
    setMarkerPopoverOpen(false);
  };

  const handleDetectBeatsClick = async () => {
    if (!beatTargetClip || isDetectingBeats) return;
    setIsDetectingBeats(true);
    try {
      await onDetectBeats(beatTargetClip);
    } finally {
      setIsDetectingBeats(false);
    }
  };

  const canSplit = useMemo(() => {
    if (!project) return false;
    const selected = primarySelectedId
      ? project.clips.find((c) => c.id === primarySelectedId)
      : null;
    const candidates = selected ? [selected] : project.clips;
    return candidates.some(
      (c) =>
        currentTimeSec > c.startSec + MIN_CLIP_DURATION_SEC &&
        currentTimeSec < c.startSec + c.durationSec - MIN_CLIP_DURATION_SEC,
    );
  }, [project, primarySelectedId, currentTimeSec]);

  const { major, minor } = pickTickStep(pxPerSec);
  const visibleTicks = useMemo(() => {
    const out: Array<{ sec: number; isMajor: boolean; label?: string }> = [];
    const startIdx = Math.max(0, Math.floor(visibleStartSec / minor));
    const endIdx = Math.ceil(visibleEndSec / minor);
    for (let i = startIdx; i <= endIdx; i += 1) {
      const sec = roundSec(i * minor);
      const isMajor = Math.abs(sec / major - Math.round(sec / major)) < 0.001;
      out.push({
        sec,
        isMajor,
        label: isMajor ? formatRulerTime(sec) : undefined,
      });
    }
    return out;
  }, [visibleStartSec, visibleEndSec, major, minor]);

  const visibleMarkers: TimelineMarker[] = useMemo(() => {
    return (project?.markers ?? []).filter(
      (m) => m.timeSec >= visibleStartSec && m.timeSec <= visibleEndSec,
    );
  }, [project?.markers, visibleStartSec, visibleEndSec]);

  const fps = project?.fps ?? 30;

  return (
    <section
      className={cn(
        "z-[18] flex shrink-0 flex-col border-t border-white/15 bg-[#12141b]",
        isCompact ? "h-[212px]" : "h-[242px]",
      )}
      aria-label="Multi-track timeline"
    >
      {/* Timeline Toolbar */}
      <div
        className={cn(
          "flex h-9 shrink-0 items-center justify-between border-b border-white/[0.08] bg-[#101219]",
          isCompact ? "gap-1 px-1.5" : "gap-2 px-2.5",
        )}
      >
        <div className="flex min-w-0 items-center gap-0.5 sm:gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size={isCompact ? "icon" : "xs"}
                className={cn(isCompact && "h-6 w-6")}
                onClick={onSplitAtPlayhead}
                disabled={!canSplit}
                aria-label="Split clip at playhead"
              >
                <Scissors size={13} />
                {!isCompact && <span>Split</span>}
              </Button>
            </TooltipTrigger>
            <TooltipContent>Split clip at playhead (S)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size={isCompact ? "icon" : "xs"}
                className={cn(isCompact && "h-6 w-6")}
                onClick={onDuplicateSelected}
                disabled={!primarySelectedId}
                aria-label="Duplicate clip"
              >
                <Copy size={13} />
                {layoutMode === "wide" && <span>Duplicate</span>}
              </Button>
            </TooltipTrigger>
            <TooltipContent>Duplicate selected clip (Cmd/Ctrl+D)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size={isCompact ? "icon" : "xs"}
                className={cn(isCompact && "h-6 w-6")}
                onClick={() => onDeleteSelected(false)}
                disabled={selectedClipIds.length === 0}
                aria-label="Delete selected"
              >
                <Trash2 size={13} />
                {layoutMode === "wide" && (
                  <span>
                    Delete
                    {selectedClipIds.length > 1
                      ? ` (${selectedClipIds.length})`
                      : ""}
                  </span>
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              Delete selected clip{selectedClipIds.length > 1 ? "s" : ""}{" "}
              (Backspace)
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size={layoutMode === "wide" ? "xs" : "icon"}
                className={cn(isCompact && "h-6 w-6")}
                onClick={() => onDeleteSelected(true)}
                disabled={selectedClipIds.length === 0}
                aria-label="Ripple delete"
              >
                <Wind size={13} />
                {layoutMode === "wide" && <span>Ripple</span>}
              </Button>
            </TooltipTrigger>
            <TooltipContent>Ripple delete (close gap on track)</TooltipContent>
          </Tooltip>

          <Separator orientation="vertical" className="mx-0.5" />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size={layoutMode === "wide" ? "xs" : "icon"}
                className={cn(
                  isCompact && "h-6 w-6",
                  snapEnabled &&
                    "border-[#22d3ee]/30 bg-[#22d3ee]/14 text-[#22d3ee]",
                )}
                onClick={() => setSnapEnabled((v) => !v)}
                aria-label="Toggle magnetic snap"
              >
                <Magnet size={13} />
                {layoutMode === "wide" && <span>Snap</span>}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {snapEnabled ? "Magnetic snap enabled" : "Magnetic snap off"}
            </TooltipContent>
          </Tooltip>

          {/* Add Marker (M) */}
          <Popover
            open={markerPopoverOpen}
            onOpenChange={setMarkerPopoverOpen}
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    size={layoutMode === "wide" ? "xs" : "icon"}
                    className={cn(isCompact && "h-6 w-6")}
                    disabled={!project}
                    aria-label="Add marker"
                  >
                    <BookmarkPlus size={13} />
                    {layoutMode === "wide" && <span>Marker</span>}
                  </Button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent>
                Add timeline marker at playhead (M)
              </TooltipContent>
            </Tooltip>
            <PopoverContent side="top" align="start" className="w-56">
              <form
                className="flex flex-col gap-2"
                onSubmit={handleSubmitMarker}
              >
                <div className="flex items-center justify-between text-[11px] font-semibold">
                  <span>Add marker</span>
                  <span className="text-[#22d3ee] tabular-nums">
                    {formatTimecode(currentTimeSec, fps)}
                  </span>
                </div>
                <Input
                  placeholder="Beat drop, hook, cut..."
                  value={markerLabel}
                  onChange={(e) => setMarkerLabel(e.target.value)}
                  autoFocus
                />
                <div className="flex items-center gap-1.5">
                  {MARKER_COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      className={cn(
                        "h-4.5 w-4.5 rounded-full border-2 p-0",
                        markerColor === hex
                          ? "border-white"
                          : "border-transparent",
                      )}
                      style={{ backgroundColor: hex }}
                      onClick={() => setMarkerColor(hex)}
                      aria-label={`Marker color ${hex}`}
                    />
                  ))}
                </div>
                <Button variant="primary" size="xs" type="submit">
                  Drop marker
                </Button>
              </form>
            </PopoverContent>
          </Popover>

          {/* Beat Detection Markers */}
          {!isCompact && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size={layoutMode === "wide" ? "xs" : "icon"}
                  disabled={!beatTargetClip || isDetectingBeats}
                  onClick={() => void handleDetectBeatsClick()}
                  aria-label="Detect audio beats"
                >
                  {isDetectingBeats ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : (
                    <AudioWaveform size={13} />
                  )}
                  {layoutMode === "wide" && <span>Beats</span>}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {beatTargetClip
                  ? `Detect beats on "${beatTargetClip.name}" and place snap markers`
                  : "Import an audio or video clip to detect beat markers"}
              </TooltipContent>
            </Tooltip>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size={isCompact ? "icon" : "xs"}
                className={cn(isCompact && "h-6 w-6")}
                disabled={!project}
                aria-label="Add track"
              >
                <Plus size={13} />
                {!isCompact && <span>Track</span>}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start">
              {(
                [
                  { type: "text", label: "Text & Captions" },
                  { type: "overlay", label: "Overlay track" },
                  { type: "video", label: "Video track" },
                  { type: "audio", label: "Audio track" },
                ] as Array<{ type: TrackType; label: string }>
              ).map((item) => (
                <DropdownMenuItem
                  key={item.type}
                  onSelect={() => onAddTrack(item.type)}
                >
                  <TrackIcon type={item.type} />
                  <span>{item.label}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {selectedClipIds.length > 1 && layoutMode === "wide" && (
            <Badge variant="accent" className="ml-1 tabular-nums">
              {selectedClipIds.length} selected
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() =>
              setPxPerSec((v) => Math.max(MIN_PX_PER_SEC, Math.round(v * 0.8)))
            }
            title="Zoom out"
            aria-label="Zoom out timeline"
          >
            <Minus size={12} />
          </Button>
          <Slider
            className={cn(isCompact ? "w-11" : "w-20")}
            min={MIN_PX_PER_SEC}
            max={MAX_PX_PER_SEC}
            step={4}
            value={[pxPerSec]}
            onValueChange={([v]) => setPxPerSec(v)}
            aria-label="Timeline zoom"
          />
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() =>
              setPxPerSec((v) =>
                Math.min(MAX_PX_PER_SEC, Math.round(v * 1.25)),
              )
            }
            title="Zoom in"
            aria-label="Zoom in timeline"
          >
            <Plus size={12} />
          </Button>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={handleFitZoom}
                aria-label="Fit timeline to view"
              >
                <Maximize2 size={12} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              Fit timeline (Cmd/Ctrl+Wheel zoom · I/O loop)
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Scrollable Virtualized Multi-Track Grid */}
      <div
        className="relative min-h-0 flex-1 overflow-auto bg-[#0b0c10]"
        ref={scrollRef}
        onClick={(e) => {
          if (
            (e.target as HTMLElement).closest("[data-timeline-clip]") ||
            (e.target as HTMLElement).closest("[data-track-header]") ||
            (e.target as HTMLElement).closest("[data-timeline-marker]")
          ) {
            return;
          }
          onSelectClip(null);
        }}
      >
        <div
          className="relative grid min-h-full content-start"
          style={{
            width: trackHeaderWidth + timelineWidthPx,
            gridTemplateColumns: `${trackHeaderWidth}px ${timelineWidthPx}px`,
          }}
        >
          {/* Sticky Corner */}
          <div className="sticky top-0 left-0 z-[9] flex h-[28px] items-center border-r border-b border-white/[0.08] bg-[#12141b] px-2.5">
            <span className="text-[10px] font-semibold text-[#6e7787]">
              Tracks
            </span>
          </div>

          {/* Sticky Virtualized Time Ruler with Loop Bar & Markers */}
          <div
            className="sticky top-0 z-[7] h-[28px] cursor-ew-resize overflow-hidden border-b border-white/[0.08] bg-[#10121a]"
            ref={rulerRef}
            onPointerDown={handleRulerPointerDown}
            onPointerMove={handleRulerPointerMove}
            onPointerUp={handleRulerPointerUp}
            onPointerCancel={handleRulerPointerUp}
          >
            {/* Active In/Out Loop Range Bar */}
            {loopRange && (
              <div
                className="pointer-events-none absolute top-0 bottom-0 z-[1] border-x-2 border-[#22d3ee] bg-[#22d3ee]/18"
                style={{
                  left: loopRange.inSec * pxPerSec,
                  width: Math.max(
                    4,
                    (loopRange.outSec - loopRange.inSec) * pxPerSec,
                  ),
                }}
                aria-hidden="true"
              />
            )}

            {visibleTicks.map((tick) => (
              <div
                key={tick.sec}
                className={cn(
                  "pointer-events-none absolute bottom-0 w-px",
                  tick.isMajor
                    ? "h-2.5 bg-white/30"
                    : "h-1.5 bg-white/[0.14]",
                )}
                style={{ left: tick.sec * pxPerSec }}
              >
                {tick.label && (
                  <span className="absolute -top-[14px] left-1 whitespace-nowrap text-[10px] text-[#6e7787] tabular-nums">
                    {tick.label}
                  </span>
                )}
              </div>
            ))}

            {/* Timeline Markers (Diamond Flags) */}
            {visibleMarkers.map((marker) => (
              <button
                key={marker.id}
                type="button"
                data-timeline-marker
                className="absolute bottom-1 z-[6] flex h-3 w-3 -translate-x-1/2 items-center justify-center p-0 transition-transform hover:scale-125"
                style={{ left: marker.timeSec * pxPerSec }}
                title={`${marker.label} (${formatTimecode(marker.timeSec, fps)}) · Click to jump · Right-click to remove`}
                aria-label={`Marker ${marker.label}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onPause();
                  onSeek(marker.timeSec);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onDeleteMarker(marker.id);
                }}
              >
                <span
                  className="block h-2 w-2 rotate-45 rounded-[1px] border border-[#090b10] shadow-sm"
                  style={{ backgroundColor: marker.color || "#22D3EE" }}
                />
              </button>
            ))}

            <div
              ref={playheadCapRef}
              className="studio-playhead-cap pointer-events-none absolute top-0 left-0 z-[8] h-3.5 w-[11px] bg-[#22d3ee] will-change-transform"
              aria-hidden="true"
            />
          </div>

          {/* Track Rows */}
          {(project?.tracks ?? []).map((track) => {
            const visibleTrackClips = (project?.clips ?? [])
              .filter((c) => {
                if (c.trackId !== track.id) return false;
                if (dragState?.clipId === c.id) return true;
                const end = c.startSec + c.durationSec;
                return end >= visibleStartSec && c.startSec <= visibleEndSec;
              })
              .sort((a, b) => a.startSec - b.startSec);

            const trackIconColor =
              track.type === "text"
                ? "text-amber-400"
                : track.type === "overlay"
                  ? "text-indigo-400"
                  : track.type === "audio"
                    ? "text-emerald-400"
                    : "text-sky-400";

            return (
              <div key={track.id} className="contents">
                <div
                  data-track-header
                  className={cn(
                    "sticky left-0 z-[6] flex h-11 flex-col justify-center gap-0.5 border-r border-b border-white/[0.08] bg-[#12141b] px-2 py-1",
                    track.hidden && "opacity-55",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={cn("inline-flex shrink-0", trackIconColor)}>
                      <TrackIcon type={track.type} />
                    </span>
                    <span
                      className="truncate text-[11px] font-medium text-[#a1aab8]"
                      title={track.name}
                    >
                      {track.name}
                    </span>
                  </div>
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      className={cn(
                        "inline-flex h-4 w-4.5 items-center justify-center rounded-[3px] border-none bg-transparent text-[#6e7787] hover:bg-[#202430] hover:text-[#f3f5f8]",
                        track.muted && "bg-rose-500/15 text-rose-400",
                      )}
                      onClick={() => onToggleTrackProp(track.id, "muted")}
                      title={track.muted ? "Unmute track" : "Mute track"}
                      aria-label={track.muted ? "Unmute track" : "Mute track"}
                    >
                      {track.muted ? (
                        <VolumeX size={11} />
                      ) : (
                        <Volume2 size={11} />
                      )}
                    </button>
                    {track.type !== "audio" && (
                      <button
                        type="button"
                        className={cn(
                          "inline-flex h-4 w-4.5 items-center justify-center rounded-[3px] border-none bg-transparent text-[#6e7787] hover:bg-[#202430] hover:text-[#f3f5f8]",
                          track.hidden && "bg-rose-500/15 text-rose-400",
                        )}
                        onClick={() => onToggleTrackProp(track.id, "hidden")}
                        title={track.hidden ? "Show track" : "Hide track"}
                        aria-label={track.hidden ? "Show track" : "Hide track"}
                      >
                        {track.hidden ? (
                          <EyeOff size={11} />
                        ) : (
                          <Eye size={11} />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      className={cn(
                        "inline-flex h-4 w-4.5 items-center justify-center rounded-[3px] border-none bg-transparent text-[#6e7787] hover:bg-[#202430] hover:text-[#f3f5f8]",
                        track.locked && "bg-rose-500/15 text-rose-400",
                      )}
                      onClick={() => onToggleTrackProp(track.id, "locked")}
                      title={track.locked ? "Unlock track" : "Lock track"}
                      aria-label={track.locked ? "Unlock track" : "Lock track"}
                    >
                      {track.locked ? (
                        <Lock size={11} />
                      ) : (
                        <Unlock size={11} />
                      )}
                    </button>
                  </div>
                </div>

                <div
                  className={cn(
                    "relative h-11 border-b border-white/[0.08] bg-[#0d0f15]",
                    track.hidden && "opacity-40",
                    track.locked && "studio-track-locked",
                  )}
                  onPointerDown={(evt) => {
                    if (
                      (evt.target as HTMLElement).closest(
                        "[data-timeline-clip]",
                      )
                    ) {
                      return;
                    }
                    const rect = evt.currentTarget.getBoundingClientRect();
                    const x = Math.max(0, evt.clientX - rect.left);
                    onPause();
                    const target = roundSec(x / pxPerSec);
                    const maxSec = project ? Math.max(0, project.durationSec) : target;
                    const clamped = maxSec > 0 ? Math.min(target, maxSec) : target;
                    applyPlayheadDom(clamped);
                    onSeek(clamped);
                  }}
                >
                  {visibleTrackClips.map((clip) => {
                    const isDragged = dragState?.clipId === clip.id;
                    const displayStart = isDragged
                      ? dragState.previewStartSec
                      : clip.startSec;
                    const displayDur = isDragged
                      ? dragState.previewDurationSec
                      : clip.durationSec;
                    const leftPx = displayStart * pxPerSec;
                    const widthPx = Math.max(20, displayDur * pxPerSec);
                    const isSelected = selectedSet.has(clip.id);
                    const asset = clip.assetId
                      ? assetMap.get(clip.assetId)
                      : undefined;
                    const showWaveform =
                      clip.kind === "audio" ||
                      (clip.kind === "generator" &&
                        clip.generator?.kind === "beat") ||
                      (clip.kind === "video" &&
                        Boolean(asset?.waveform && asset.waveform.length > 0));

                    // Unique keyframe timestamp positions for bottom-edge diamond ticks
                    const uniqueKfTimes = clip.keyframes?.length
                      ? Array.from(
                          new Set(
                            clip.keyframes.map((kf) =>
                              Math.round(
                                Math.min(displayDur, Math.max(0, kf.timeSec)) *
                                  50,
                              ) / 50,
                            ),
                          ),
                        )
                      : [];

                    return (
                      <div
                        key={clip.id}
                        data-timeline-clip
                        className={cn(
                          "group absolute top-1 bottom-1 flex cursor-grab items-center gap-1.5 overflow-hidden rounded-[6px] border border-white/[0.14] px-2 transition-[border-color,box-shadow] duration-100 active:cursor-grabbing",
                          getClipToneClass(clip, track.type),
                          isSelected &&
                            "z-[3] border-[#22d3ee] shadow-[0_0_0_1px_#22d3ee]",
                          isDragged &&
                            "z-[4] opacity-90 shadow-[0_8px_22px_rgba(0,0,0,0.55)]",
                          clip.muted && "opacity-55",
                        )}
                        style={{ left: leftPx, width: widthPx }}
                        onPointerDown={(evt) =>
                          startClipDrag(evt, clip, track, "move")
                        }
                        title={`${clip.name} (${formatDurationShort(displayDur)}) · Shift+Click to multi-select`}
                      >
                        {!track.locked && (
                          <div
                            className="absolute top-0 bottom-0 left-0 z-[3] w-2 cursor-ew-resize after:absolute after:top-1/2 after:left-1/2 after:h-3.5 after:w-0.5 after:-translate-x-1/2 after:-translate-y-1/2 after:rounded-full after:bg-white/85 after:opacity-0 after:transition-opacity group-hover:after:opacity-75 hover:after:bg-[#22d3ee] hover:after:opacity-100"
                            onPointerDown={(evt) =>
                              startClipDrag(evt, clip, track, "trim-left")
                            }
                            title="Trim clip start"
                          />
                        )}

                        {clip.transitionIn &&
                          clip.transitionIn.type !== "none" && (
                            <span
                              className="studio-transition-in pointer-events-none absolute top-0 left-0 z-[2] h-0 w-0"
                              title={`Transition in: ${clip.transitionIn.type}`}
                            />
                          )}
                        {clip.transitionOut &&
                          clip.transitionOut.type !== "none" && (
                            <span
                              className="studio-transition-out pointer-events-none absolute top-0 right-0 z-[2] h-0 w-0"
                              title={`Transition out: ${clip.transitionOut.type}`}
                            />
                          )}

                        {asset?.thumbnailDataUrl && widthPx >= 56 && (
                          <img
                            src={asset.thumbnailDataUrl}
                            alt=""
                            className="h-[26px] w-[34px] shrink-0 rounded-[3px] object-cover opacity-90"
                            draggable={false}
                          />
                        )}

                        {showWaveform && widthPx >= 28 && (
                          <WaveformCanvas
                            peaks={asset?.waveform}
                            beatBpm={
                              clip.kind === "generator" &&
                              clip.generator?.kind === "beat"
                                ? (clip.generator.bpm ?? 120)
                                : undefined
                            }
                            durationSec={displayDur}
                            widthPx={widthPx - 12}
                            color={
                              clip.kind === "video" ? "#7dd3fc" : "#6ee7b7"
                            }
                          />
                        )}

                        <div className="relative z-[1] flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-[11px] font-semibold text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.6)]">
                            {clip.kind === "text" && clip.text?.text
                              ? clip.text.text
                              : clip.name}
                          </span>
                          {widthPx >= 76 && (
                            <span className="flex items-center gap-1.5 text-[10px] text-white/75 tabular-nums">
                              {Math.abs(clip.speed - 1) > 0.02 && (
                                <span className="rounded-[3px] bg-black/40 px-1 font-semibold text-[#22d3ee]">
                                  {clip.speed.toFixed(1)}x
                                </span>
                              )}
                              <span>{formatDurationShort(displayDur)}</span>
                            </span>
                          )}
                        </div>

                        {/* Keyframe Diamonds along clip bottom edge */}
                        {uniqueKfTimes.length > 0 && (
                          <div className="pointer-events-none absolute inset-x-0 bottom-0.5 z-[2] h-2">
                            {uniqueKfTimes.map((kfSec) => (
                              <button
                                key={kfSec}
                                type="button"
                                data-clip-keyframe
                                className="pointer-events-auto absolute bottom-0 h-[6px] w-[6px] -translate-x-1/2 rotate-45 rounded-[1px] border border-[#090b10] bg-amber-300 shadow-[0_0_4px_rgba(251,191,36,0.75)] transition-transform hover:scale-125 hover:bg-[#22d3ee]"
                                style={{
                                  left: Math.min(
                                    widthPx - 4,
                                    Math.max(4, kfSec * pxPerSec),
                                  ),
                                }}
                                title={`Keyframe @ +${kfSec.toFixed(2)}s`}
                                aria-label={`Jump to keyframe at ${kfSec.toFixed(2)} seconds`}
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectClip(clip.id);
                                  onPause();
                                  onSeek(roundSec(displayStart + kfSec));
                                }}
                              />
                            ))}
                          </div>
                        )}

                        {!track.locked && (
                          <div
                            className="absolute top-0 right-0 bottom-0 z-[3] w-2 cursor-ew-resize after:absolute after:top-1/2 after:left-1/2 after:h-3.5 after:w-0.5 after:-translate-x-1/2 after:-translate-y-1/2 after:rounded-full after:bg-white/85 after:opacity-0 after:transition-opacity group-hover:after:opacity-75 hover:after:bg-[#22d3ee] hover:after:opacity-100"
                            onPointerDown={(evt) =>
                              startClipDrag(evt, clip, track, "trim-right")
                            }
                            title="Trim clip end"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}

          {/* Full-height Playhead Needle */}
          <div
            ref={playheadNeedleRef}
            className="pointer-events-none absolute top-3 bottom-0 left-0 z-[8] w-[1.5px] bg-[#22d3ee] shadow-[0_0_8px_rgba(34,211,238,0.45)] will-change-transform"
            aria-hidden="true"
          />

          {/* Magnetic Snap Guide */}
          {snapGuideSec !== null && (
            <div
              className="pointer-events-none absolute top-[28px] bottom-0 z-[7] w-px bg-amber-400"
              style={{ left: trackHeaderWidth + snapGuideSec * pxPerSec }}
              aria-hidden="true"
            />
          )}
        </div>
      </div>
    </section>
  );
}
