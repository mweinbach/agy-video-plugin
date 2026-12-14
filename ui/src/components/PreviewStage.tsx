import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Frame,
  Move,
  Paperclip,
  Pause,
  Play,
  Repeat,
  RotateCw,
  SendHorizontal,
  SkipBack,
  SkipForward,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type {
  Clip,
  UpdateClipPatch,
  VideoProject,
} from "../../../shared/types";
import type { EnginePlaybackState } from "../../../shared/engine";
import {
  evaluateClipTransformAtTime,
  formatTimecode,
} from "../../../shared/timeline";
import type { HostActionCapabilities } from "../hooks/useEditorBridge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const QUICK_AGENT_PROMPTS = [
  "Add viral captions",
  "Tighten pacing",
  "Cinematic grade",
  "Sync cut at playhead",
];

const CENTER_SNAP_THRESHOLD = 0.025;
const ROTATION_SNAP_ANGLES = [-180, -90, 0, 90, 180];

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

export interface PreviewStageProps {
  project: VideoProject | null;
  selectedClip: Clip | null;
  playbackState: EnginePlaybackState;
  subscribePlayback?: (
    listener: (state: EnginePlaybackState) => void,
  ) => () => void;
  loopRange: { inSec: number; outSec: number } | null;
  showSafeZones: boolean;
  layoutMode: "wide" | "medium" | "compact";
  hostCapabilities: HostActionCapabilities;
  setCanvasElement: (el: HTMLCanvasElement | null) => void;
  onTogglePlay: () => void;
  onSeek: (timeSec: number) => void;
  onStepFrame: (delta: number) => void;
  onSetMasterAudio: (volume: number, muted: boolean) => void;
  onToggleSafeZones: () => void;
  onClearLoopRange: () => void;
  onUpdateClip: (
    clipId: string,
    patch: UpdateClipPatch,
    opts?: { immediate?: boolean },
  ) => void;
  onSendAgentPrompt: (prompt: string) => Promise<boolean>;
  onAttachContext: () => Promise<boolean>;
}

interface GizmoDragInfo {
  mode: "move" | "scale" | "rotate";
  snapX: boolean;
  snapY: boolean;
  readout: string;
}

export function PreviewStage({
  project,
  selectedClip,
  playbackState,
  subscribePlayback,
  loopRange,
  showSafeZones,
  layoutMode,
  hostCapabilities,
  setCanvasElement,
  onTogglePlay,
  onSeek,
  onStepFrame,
  onSetMasterAudio,
  onToggleSafeZones,
  onClearLoopRange,
  onUpdateClip,
  onSendAgentPrompt,
  onAttachContext,
}: PreviewStageProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const timecodeSpanRef = useRef<HTMLSpanElement | null>(null);
  const liveTimeRef = useRef(playbackState.currentTimeSec);
  const [frameBox, setFrameBox] = useState<{ width: number; height: number }>({
    width: 240,
    height: 426,
  });
  const [showGizmo, setShowGizmo] = useState(true);
  const [gizmoDrag, setGizmoDrag] = useState<GizmoDragInfo | null>(null);
  const [promptInput, setPromptInput] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [attachedJustNow, setAttachedJustNow] = useState(false);

  const aspectW = project?.width ?? 1080;
  const aspectH = project?.height ?? 1920;
  const isCompact = layoutMode === "compact";

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const recompute = () => {
      const pad = isCompact ? 14 : 26;
      const availW = Math.max(80, el.clientWidth - pad * 2);
      const availH = Math.max(80, el.clientHeight - pad * 2);
      const ratio = aspectW / Math.max(1, aspectH);

      let w = availW;
      let h = w / ratio;
      if (h > availH) {
        h = availH;
        w = h * ratio;
      }
      const nextW = Math.max(64, Math.floor(w));
      const nextH = Math.max(64, Math.floor(h));
      setFrameBox((prev) =>
        prev.width === nextW && prev.height === nextH
          ? prev
          : { width: nextW, height: nextH },
      );
    };

    recompute();
    const ro = new ResizeObserver(recompute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [aspectW, aspectH, isCompact]);

  const fps = project?.fps ?? 30;
  const duration = Math.max(project?.durationSec ?? 0, playbackState.durationSec);

  // Update live timecode at full engine cadence without forcing React re-renders
  // or letting a throttled React render snap the displayed timecode backwards.
  useEffect(() => {
    if (!subscribePlayback) return;
    return subscribePlayback((state) => {
      liveTimeRef.current = state.currentTimeSec;
      if (timecodeSpanRef.current) {
        timecodeSpanRef.current.textContent = formatTimecode(
          state.currentTimeSec,
          fps,
        );
      }
    });
  }, [subscribePlayback, fps]);

  useLayoutEffect(() => {
    const sec = playbackState.isPlaying
      ? liveTimeRef.current
      : playbackState.currentTimeSec;
    liveTimeRef.current = sec;
    if (timecodeSpanRef.current) {
      timecodeSpanRef.current.textContent = formatTimecode(sec, fps);
    }
  }, [playbackState.currentTimeSec, playbackState.isPlaying, fps]);

  const showAgentBar =
    hostCapabilities.canSendMessage || hostCapabilities.canUpdateContext;
  const showRateBadge = Math.abs(playbackState.playbackRate - 1) > 0.02;

  const selectedTrack = selectedClip
    ? project?.tracks.find((t) => t.id === selectedClip.trackId)
    : undefined;
  const isTrackLocked = Boolean(selectedTrack?.locked);

  const isVisualSelected = Boolean(
    selectedClip &&
      selectedClip.kind !== "audio" &&
      !(
        selectedClip.kind === "generator" &&
        selectedClip.generator?.kind === "beat"
      ),
  );

  const isClipVisibleAtPlayhead = Boolean(
    selectedClip &&
      playbackState.currentTimeSec >= selectedClip.startSec - 0.01 &&
      playbackState.currentTimeSec <=
        selectedClip.startSec + selectedClip.durationSec + 0.01,
  );

  const renderGizmo =
    showGizmo &&
    !playbackState.isPlaying &&
    isVisualSelected &&
    isClipVisibleAtPlayhead &&
    selectedClip !== null;

  const localTimeSec =
    renderGizmo && selectedClip
      ? Math.max(0, playbackState.currentTimeSec - selectedClip.startSec)
      : 0;
  const liveTransform =
    renderGizmo && selectedClip
      ? evaluateClipTransformAtTime(selectedClip, localTimeSec)
      : null;

  const gizmoGeometry =
    renderGizmo && selectedClip && liveTransform
      ? (() => {
          const cx = frameBox.width * (0.5 + liveTransform.x * 0.5);
          const cy = frameBox.height * (0.5 + liveTransform.y * 0.5);
          const baseW =
            selectedClip.kind === "text"
              ? frameBox.width * 0.78
              : frameBox.width * 0.94;
          const baseH =
            selectedClip.kind === "text"
              ? Math.max(36, frameBox.height * 0.14)
              : frameBox.height * 0.94;
          const boxW = Math.max(36, Math.min(frameBox.width * 2.2, baseW * liveTransform.scale));
          const boxH = Math.max(26, Math.min(frameBox.height * 2.2, baseH * liveTransform.scale));
          return { cx, cy, boxW, boxH, rotation: liveTransform.rotation };
        })()
      : null;

  const startGizmoInteraction = (
    evt: React.PointerEvent,
    mode: "move" | "scale" | "rotate",
  ) => {
    if (evt.button !== 0 || !selectedClip || !liveTransform || isTrackLocked) {
      return;
    }
    evt.stopPropagation();
    evt.preventDefault();

    const frameRect = frameRef.current?.getBoundingClientRect();
    if (!frameRect) return;

    const clipId = selectedClip.id;
    const origX = liveTransform.x;
    const origY = liveTransform.y;
    const origScale = liveTransform.scale;
    const origRot = liveTransform.rotation;

    const startClientX = evt.clientX;
    const startClientY = evt.clientY;
    const centerClientX = frameRect.left + frameRect.width * (0.5 + origX * 0.5);
    const centerClientY = frameRect.top + frameRect.height * (0.5 + origY * 0.5);
    const startDist = Math.max(
      14,
      Math.hypot(startClientX - centerClientX, startClientY - centerClientY),
    );
    const startAngleDeg =
      (Math.atan2(startClientY - centerClientY, startClientX - centerClientX) *
        180) /
      Math.PI;

    let lastPatch: UpdateClipPatch | null = null;
    let moved = false;

    const onMove = (moveEvt: PointerEvent) => {
      const dx = moveEvt.clientX - startClientX;
      const dy = moveEvt.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) < 2) return;
      moved = true;

      if (mode === "move") {
        let nextX = clamp(origX + dx / Math.max(1, frameRect.width * 0.5), -1.8, 1.8);
        let nextY = clamp(origY + dy / Math.max(1, frameRect.height * 0.5), -1.8, 1.8);
        let snapX = false;
        let snapY = false;
        if (Math.abs(nextX) <= CENTER_SNAP_THRESHOLD) {
          nextX = 0;
          snapX = true;
        }
        if (Math.abs(nextY) <= CENTER_SNAP_THRESHOLD) {
          nextY = 0;
          snapY = true;
        }
        const rx = round3(nextX);
        const ry = round3(nextY);
        lastPatch = { transform: { x: rx, y: ry } };
        setGizmoDrag({
          mode: "move",
          snapX,
          snapY,
          readout: `X ${Math.round(rx * 100)}% · Y ${Math.round(ry * 100)}%`,
        });
        onUpdateClip(clipId, lastPatch, { immediate: false });
      } else if (mode === "scale") {
        const curDist = Math.max(
          8,
          Math.hypot(
            moveEvt.clientX - centerClientX,
            moveEvt.clientY - centerClientY,
          ),
        );
        const nextScale = round3(clamp(origScale * (curDist / startDist), 0.1, 4));
        lastPatch = { transform: { scale: nextScale } };
        setGizmoDrag({
          mode: "scale",
          snapX: false,
          snapY: false,
          readout: `Scale ${Math.round(nextScale * 100)}%`,
        });
        onUpdateClip(clipId, lastPatch, { immediate: false });
      } else {
        const curAngleDeg =
          (Math.atan2(
            moveEvt.clientY - centerClientY,
            moveEvt.clientX - centerClientX,
          ) *
            180) /
          Math.PI;
        let nextRot = origRot + (curAngleDeg - startAngleDeg);
        // Normalize to [-180, 180]
        while (nextRot > 180) nextRot -= 360;
        while (nextRot < -180) nextRot += 360;
        for (const snapDeg of ROTATION_SNAP_ANGLES) {
          if (Math.abs(nextRot - snapDeg) <= 5) {
            nextRot = snapDeg;
            break;
          }
        }
        const roundedRot = Math.round(nextRot);
        lastPatch = { transform: { rotation: roundedRot } };
        setGizmoDrag({
          mode: "rotate",
          snapX: false,
          snapY: false,
          readout: `${roundedRot}°`,
        });
        onUpdateClip(clipId, lastPatch, { immediate: false });
      }
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setGizmoDrag(null);
      if (moved && lastPatch) {
        onUpdateClip(clipId, lastPatch, { immediate: true });
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const triggerPrompt = async (raw: string) => {
    const text = raw.trim();
    if (!text || isSending) return;
    setIsSending(true);
    try {
      const ok = await onSendAgentPrompt(text);
      if (ok) setPromptInput("");
    } finally {
      setIsSending(false);
    }
  };

  const handleAttach = async () => {
    const ok = await onAttachContext();
    if (ok) {
      setAttachedJustNow(true);
      window.setTimeout(() => setAttachedJustNow(false), 1800);
    }
  };

  return (
    <section
      className="flex min-h-0 flex-1 flex-col"
      aria-label="Video preview"
    >
      <div
        className="studio-stage-backdrop flex min-h-0 flex-1 items-center justify-center overflow-hidden"
        ref={viewportRef}
      >
        <div
          ref={frameRef}
          className="relative cursor-pointer overflow-hidden rounded-[8px] border border-white/[0.11] bg-[#050608] shadow-[0_20px_48px_rgba(0,0,0,0.65),0_0_0_1px_rgba(0,0,0,0.6)]"
          style={{ width: frameBox.width, height: frameBox.height }}
          onClick={onTogglePlay}
          role="button"
          tabIndex={0}
          aria-label={
            playbackState.isPlaying ? "Pause preview" : "Play preview"
          }
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onTogglePlay();
            }
          }}
        >
          <canvas
            ref={setCanvasElement}
            className="block h-full w-full"
          />

          {/* Center Alignment Snap Crosshairs while dragging */}
          {gizmoDrag?.snapX && (
            <div
              className="pointer-events-none absolute top-0 bottom-0 left-1/2 z-10 w-px -translate-x-1/2 bg-[#22d3ee]/85 shadow-[0_0_6px_rgba(34,211,238,0.65)]"
              aria-hidden="true"
            />
          )}
          {gizmoDrag?.snapY && (
            <div
              className="pointer-events-none absolute right-0 left-0 top-1/2 z-10 h-px -translate-y-1/2 bg-[#22d3ee]/85 shadow-[0_0_6px_rgba(34,211,238,0.65)]"
              aria-hidden="true"
            />
          )}

          {/* Direct-Manipulation On-Canvas Transform Gizmo */}
          {gizmoGeometry && (
            <div
              data-canvas-gizmo
              className={cn(
                "absolute z-10 select-none rounded-[4px] border border-dashed",
                isTrackLocked
                  ? "pointer-events-none border-white/30"
                  : "cursor-move border-[#22d3ee]/85 bg-[#22d3ee]/[0.03] shadow-[0_0_0_1px_rgba(4,19,24,0.6)]",
              )}
              style={{
                left: gizmoGeometry.cx,
                top: gizmoGeometry.cy,
                width: gizmoGeometry.boxW,
                height: gizmoGeometry.boxH,
                transform: `translate(-50%, -50%) rotate(${gizmoGeometry.rotation}deg)`,
              }}
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => startGizmoInteraction(e, "move")}
              title={
                isTrackLocked
                  ? "Track is locked"
                  : "Drag to reposition · Drag corners to scale"
              }
            >
              {!isTrackLocked && (
                <>
                  {/* Rotate Stem & Handle */}
                  <div
                    className="absolute -top-6 left-1/2 flex -translate-x-1/2 flex-col items-center"
                    onPointerDown={(e) => startGizmoInteraction(e, "rotate")}
                  >
                    <button
                      type="button"
                      className="flex h-4.5 w-4.5 cursor-grab items-center justify-center rounded-full border border-[#041318] bg-[#22d3ee] text-[#041318] shadow-sm active:cursor-grabbing"
                      aria-label="Rotate clip"
                      title="Drag to rotate (snaps to 0° / 90°)"
                    >
                      <RotateCw size={10} />
                    </button>
                    <span className="h-2 w-px bg-[#22d3ee]/80" />
                  </div>

                  {/* 4 Corner Scale Handles */}
                  {[
                    "-top-1.5 -left-1.5 cursor-nwse-resize",
                    "-top-1.5 -right-1.5 cursor-nesw-resize",
                    "-bottom-1.5 -left-1.5 cursor-nesw-resize",
                    "-bottom-1.5 -right-1.5 cursor-nwse-resize",
                  ].map((posCls, idx) => (
                    <div
                      key={idx}
                      className={cn(
                        "absolute h-3 w-3 rounded-[2px] border border-[#041318] bg-[#f3f5f8] shadow-sm hover:bg-[#22d3ee]",
                        posCls,
                      )}
                      onPointerDown={(e) => startGizmoInteraction(e, "scale")}
                      title="Drag to scale"
                    />
                  ))}
                </>
              )}
            </div>
          )}

          {/* Live Drag Coordinate Readout */}
          {gizmoDrag && (
            <div className="pointer-events-none absolute top-2 left-1/2 z-20 -translate-x-1/2 rounded-full border border-[#22d3ee]/45 bg-[#090b10]/90 px-2 py-0.5 text-[10px] font-semibold text-[#22d3ee] tabular-nums">
              {gizmoDrag.readout}
            </div>
          )}

          {project && project.clips.length === 0 && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 p-5 text-center">
              <span className="text-[12px] font-semibold tracking-[-0.01em] text-[#a1aab8]">
                Empty timeline
              </span>
              <span className="max-w-[200px] text-[11px] leading-[1.4] font-normal text-[#6e7787]">
                Import media or ask the agent to start editing
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Transport Bar */}
      <div
        className={cn(
          "flex h-11 shrink-0 items-center justify-between border-t border-white/[0.08] bg-[#12141b]",
          isCompact ? "gap-1 px-1.5" : "gap-2 px-3",
        )}
      >
        <div
          className={cn(
            "flex min-w-0 items-center gap-1",
            isCompact ? "shrink-0" : "flex-1",
          )}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size={isCompact ? "icon" : "xs"}
                className={cn(
                  isCompact && "h-6 w-6",
                  showSafeZones && "bg-[#22d3ee]/14 text-[#22d3ee]",
                )}
                onClick={onToggleSafeZones}
                aria-label="Toggle social safe zones"
              >
                <Frame size={13} />
                {!isCompact && <span>Safe</span>}
              </Button>
            </TooltipTrigger>
            <TooltipContent>Toggle 9:16 social safe-zone guides</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(
                  "h-6 w-6",
                  showGizmo && "bg-[#22d3ee]/14 text-[#22d3ee]",
                )}
                onClick={() => setShowGizmo((v) => !v)}
                aria-label="Toggle on-canvas transform gizmo"
              >
                <Move size={13} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {showGizmo
                ? "Hide on-canvas transform handles"
                : "Show on-canvas transform handles"}
            </TooltipContent>
          </Tooltip>

          {loopRange && (
            <div className="inline-flex items-center gap-1 rounded-[4px] border border-[#22d3ee]/30 bg-[#22d3ee]/14 px-1.5 py-0.5 text-[10px] font-semibold text-[#22d3ee] tabular-nums">
              <Repeat size={10} />
              {layoutMode === "wide" && (
                <span>
                  {formatTimecode(loopRange.inSec, fps)}-
                  {formatTimecode(loopRange.outSec, fps)}
                </span>
              )}
              <button
                type="button"
                className="inline-flex h-3.5 w-3.5 items-center justify-center rounded hover:bg-[#22d3ee]/25"
                onClick={onClearLoopRange}
                title="Clear In/Out loop (Alt+X)"
                aria-label="Clear loop range"
              >
                <X size={10} />
              </button>
            </div>
          )}

          {project && layoutMode === "wide" && !loopRange && (
            <span className="truncate text-[11px] text-[#6e7787] tabular-nums">
              {project.width}x{project.height} · {project.fps}fps
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(isCompact && "h-6 w-6")}
                onClick={() => onSeek(loopRange ? loopRange.inSec : 0)}
                aria-label="Jump to start"
              >
                <SkipBack size={13} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {loopRange ? "Jump to Loop In" : "Jump to start"}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(isCompact && "h-6 w-6")}
                onClick={() => onStepFrame(-1)}
                aria-label="Previous frame"
              >
                <ChevronLeft size={15} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Previous frame (Left arrow)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onTogglePlay}
                aria-label={playbackState.isPlaying ? "Pause" : "Play"}
                className={cn(
                  "inline-flex items-center justify-center rounded-full border-none bg-[#f3f5f8] text-[#090a0e] transition-[background-color,transform] duration-150 hover:bg-[#22d3ee] active:scale-95",
                  isCompact ? "h-7 w-7" : "h-8 w-8",
                )}
              >
                {playbackState.isPlaying ? (
                  <Pause size={14} />
                ) : (
                  <Play size={14} className="ml-0.5" />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent>
              {playbackState.isPlaying
                ? "Pause (Space / K)"
                : "Play (Space / L)"}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(isCompact && "h-6 w-6")}
                onClick={() => onStepFrame(1)}
                aria-label="Next frame"
              >
                <ChevronRight size={15} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Next frame (Right arrow)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(isCompact && "h-6 w-6")}
                onClick={() => onSeek(loopRange ? loopRange.outSec : duration)}
                aria-label="Jump to end"
              >
                <SkipForward size={13} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {loopRange ? "Jump to Loop Out" : "Jump to end"}
            </TooltipContent>
          </Tooltip>
        </div>

        <div
          className={cn(
            "flex min-w-0 items-center justify-end gap-1.5",
            isCompact ? "shrink-0 gap-1" : "flex-1",
          )}
        >
          {showRateBadge && (
            <Badge variant="accent" className="tabular-nums">
              {playbackState.playbackRate.toFixed(1)}x
            </Badge>
          )}

          <div
            className={cn(
              "inline-flex items-center gap-1 whitespace-nowrap font-semibold tabular-nums",
              isCompact ? "text-[11px]" : "text-[12px]",
            )}
            aria-label="Timecode"
          >
            <span ref={timecodeSpanRef} className="text-[#f3f5f8]" />
            <span className="font-medium text-[#6e7787]">/</span>
            <span className="font-medium text-[#6e7787]">
              {formatTimecode(duration, fps)}
            </span>
          </div>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(
                  isCompact && "h-6 w-6",
                  playbackState.muted && "text-[#f43f5e]",
                )}
                onClick={() =>
                  onSetMasterAudio(playbackState.volume, !playbackState.muted)
                }
                aria-label={playbackState.muted ? "Unmute" : "Mute"}
              >
                {playbackState.muted || playbackState.volume === 0 ? (
                  <VolumeX size={14} />
                ) : (
                  <Volume2 size={14} />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {playbackState.muted ? "Unmute preview" : "Mute preview"}
            </TooltipContent>
          </Tooltip>

          {layoutMode === "wide" && (
            <Slider
              className="w-[68px]"
              min={0}
              max={1}
              step={0.05}
              value={[playbackState.muted ? 0 : playbackState.volume]}
              onValueChange={([vol]) => onSetMasterAudio(vol, vol === 0)}
              aria-label="Preview volume"
            />
          )}
        </div>
      </div>

      {/* Agent Co-Editor Bar (strictly gated on hostCapabilities) */}
      {showAgentBar && (
        <div className="flex shrink-0 flex-col gap-1.5 border-t border-white/[0.08] bg-[#0f1219] px-3 py-2">
          {hostCapabilities.canSendMessage && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {QUICK_AGENT_PROMPTS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={isSending || !project}
                  onClick={() => void triggerPrompt(chip)}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-white/15 bg-[#181b24] px-2.5 text-[11px] text-[#a1aab8] whitespace-nowrap transition-colors hover:border-[#22d3ee] hover:bg-[#22d3ee]/14 hover:text-[#22d3ee] disabled:opacity-40"
                >
                  <Sparkles size={11} />
                  <span>{chip}</span>
                </button>
              ))}
            </div>
          )}

          <div className="flex items-center gap-1.5">
            {hostCapabilities.canSendMessage && (
              <form
                className="flex min-w-0 flex-1 items-center gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void triggerPrompt(promptInput);
                }}
              >
                <Input
                  placeholder={
                    selectedClip
                      ? `Ask agent to edit "${selectedClip.name}"...`
                      : "Direct agent to cut, grade, or caption this edit..."
                  }
                  value={promptInput}
                  onChange={(e) => setPromptInput(e.target.value)}
                  disabled={isSending || !project}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={isSending || !promptInput.trim() || !project}
                  title="Send edit instruction to agent"
                >
                  <SendHorizontal size={13} />
                  {!isCompact && <span>Ask agent</span>}
                </Button>
              </form>
            )}

            {hostCapabilities.canUpdateContext && (
              <Button
                variant="secondary"
                size="sm"
                className={cn(
                  attachedJustNow && "border-emerald-400 text-emerald-300",
                )}
                onClick={() => void handleAttach()}
                disabled={!project}
                title="Attach project timeline and playhead context to your next chat message"
              >
                {attachedJustNow ? <Check size={13} /> : <Paperclip size={13} />}
                <span>{attachedJustNow ? "Attached" : "Attach context"}</span>
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
