import { useEffect, useState } from "react";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  AudioWaveform,
  Diamond,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  Music,
  RotateCcw,
  Scissors,
  Sliders,
  Sparkles,
  Trash2,
  Type,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type {
  AspectRatio,
  BlendMode,
  CaptionStylePreset,
  Clip,
  ClipFit,
  ClipKeyframe,
  ClipMaskShape,
  FilterPreset,
  GeneratorKind,
  KeyframeEasing,
  KeyframeProperty,
  MediaAsset,
  MotionPresetId,
  SilenceRange,
  TextAlign,
  TextAnimation,
  TransitionType,
  UpdateClipPatch,
  VideoProject,
} from "../../../shared/types";
import {
  ASPECT_PRESETS,
  CAPTION_PRESETS,
  createId,
  DEFAULT_FILTER,
  DEFAULT_TRANSFORM,
  evaluateClipTransformAtTime,
  FILTER_PRESETS,
  formatDurationShort,
  MOTION_PRESETS,
  roundSec,
} from "../../../shared/timeline";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Slider } from "@/components/ui/slider";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

type InspectorTab = "content" | "timing" | "transform" | "color";

const FILTER_PRESET_ORDER: FilterPreset[] = [
  "none",
  "warm",
  "cool",
  "cinematic",
  "vivid",
  "noir",
  "vintage",
  "fade",
];

const CAPTION_PRESET_ORDER: CaptionStylePreset[] = [
  "bold-pop",
  "minimal",
  "pill",
  "neon",
  "editorial",
  "subtitle",
];

const TEXT_ANIMATIONS: Array<{ value: TextAnimation; label: string }> = [
  { value: "none", label: "None" },
  { value: "pop", label: "Pop" },
  { value: "fade", label: "Fade" },
  { value: "slide-up", label: "Slide up" },
  { value: "typewriter", label: "Typewriter" },
  { value: "bounce", label: "Bounce" },
];

const TRANSITION_TYPES: Array<{ value: TransitionType; label: string }> = [
  { value: "none", label: "None" },
  { value: "crossfade", label: "Crossfade" },
  { value: "fade-black", label: "Fade black" },
  { value: "slide-left", label: "Slide left" },
  { value: "slide-up", label: "Slide up" },
  { value: "zoom-in", label: "Zoom in" },
  { value: "wipe", label: "Wipe" },
];

const MOTION_PRESET_ORDER: MotionPresetId[] = [
  "ken-burns-in",
  "ken-burns-out",
  "pan-left",
  "pan-right",
  "punch-in",
  "fade-reveal",
];

const KEYFRAME_EASINGS: Array<{ value: KeyframeEasing; label: string }> = [
  { value: "ease-in-out", label: "Ease In-Out" },
  { value: "ease-out", label: "Ease Out" },
  { value: "ease-in", label: "Ease In" },
  { value: "linear", label: "Linear" },
];

const MASK_SHAPES: Array<{ value: ClipMaskShape; label: string }> = [
  { value: "none", label: "None" },
  { value: "rounded", label: "Rounded" },
  { value: "circle", label: "Circle" },
  { value: "split-v", label: "Split V" },
  { value: "split-h", label: "Split H" },
];

const BLEND_MODES: Array<{ value: BlendMode; label: string }> = [
  { value: "source-over", label: "Normal" },
  { value: "screen", label: "Screen" },
  { value: "multiply", label: "Multiply" },
  { value: "overlay", label: "Overlay" },
  { value: "lighten", label: "Lighten" },
  { value: "darken", label: "Darken" },
];

const TEXT_COLORS = [
  "#FFFFFF",
  "#FEF08A",
  "#7CF6FF",
  "#FDA4AF",
  "#A7F3D0",
  "#09090B",
];

const GENERATOR_PALETTES: Array<{ label: string; colors: string[] }> = [
  { label: "Indigo Rose", colors: ["#0F172A", "#4F46E5", "#EC4899"] },
  { label: "Cyan Night", colors: ["#09090B", "#1E293B", "#06B6D4"] },
  { label: "Sunset Violet", colors: ["#1E1B4B", "#7C3AED", "#F97316"] },
  { label: "Emerald Pulse", colors: ["#052E16", "#059669", "#34D399"] },
  { label: "Obsidian Gold", colors: ["#09090B", "#27272A", "#F59E0B"] },
];

const SPEED_PRESETS = [0.5, 1, 1.5, 2];

export interface InspectorPanelProps {
  project: VideoProject | null;
  clip: Clip | null;
  currentTimeSec: number;
  selectedCount?: number;
  showCloseButton?: boolean;
  onClose?: () => void;
  onUpdateClip: (
    clipId: string,
    patch: UpdateClipPatch,
    opts?: { immediate?: boolean },
  ) => void;
  onApplyMotionPreset: (clipId: string, preset: MotionPresetId) => void;
  onDeleteClip: (clipId: string) => void;
  onUpdateCanvas: (patch: {
    aspectRatio?: AspectRatio;
    fps?: number;
    backgroundColor?: string;
  }) => void;
  onDetectSilences: (
    asset: MediaAsset,
    clipId: string,
    opts: { thresholdDb: number; minSilenceSec: number },
  ) => Promise<SilenceRange[]>;
  onRemoveSilences: (
    clipId: string,
    silences: SilenceRange[],
    padSec?: number,
  ) => Promise<void>;
}

function getFilterPreviewStyle(preset: FilterPreset): string {
  const f = FILTER_PRESETS[preset].filter;
  const b = (f.brightness + f.exposure * 0.45).toFixed(2);
  return `brightness(${b}) contrast(${f.contrast}) saturate(${f.saturation})`;
}

export function InspectorPanel({
  project,
  clip,
  currentTimeSec,
  selectedCount = 0,
  showCloseButton,
  onClose,
  onUpdateClip,
  onApplyMotionPreset,
  onDeleteClip,
  onUpdateCanvas,
  onDetectSilences,
  onRemoveSilences,
}: InspectorPanelProps) {
  const [tab, setTab] = useState<InspectorTab>("timing");
  const [kfEasing, setKfEasing] = useState<KeyframeEasing>("ease-in-out");

  // Smart dead-air silence detection state
  const [silenceThresholdDb, setSilenceThresholdDb] = useState(-34);
  const [minSilenceSec, setMinSilenceSec] = useState(0.45);
  const [isScanningSilence, setIsScanningSilence] = useState(false);
  const [detectedSilences, setDetectedSilences] = useState<SilenceRange[] | null>(
    null,
  );
  const [silenceError, setSilenceError] = useState<string | null>(null);

  useEffect(() => {
    setDetectedSilences(null);
    setSilenceError(null);
    if (!clip) return;
    if (clip.kind === "text" || clip.kind === "generator") {
      setTab("content");
    } else if (clip.kind === "audio") {
      setTab("timing");
    } else if (tab === "content") {
      setTab("timing");
    }
  }, [clip?.id, clip?.kind]);

  if (!project) {
    return (
      <aside
        className="flex h-full w-full flex-col overflow-hidden bg-[#12141b]"
        aria-label="Inspector"
      >
        <div className="flex h-[42px] shrink-0 items-center justify-between border-b border-white/[0.08] px-3">
          <span className="text-[12px] font-semibold text-[#f3f5f8]">
            Inspector
          </span>
          {showCloseButton && onClose && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={onClose}
              aria-label="Close inspector"
            >
              <X size={14} />
            </Button>
          )}
        </div>
        <div className="p-3 text-[12px] text-[#6e7787]">
          No active project loaded.
        </div>
      </aside>
    );
  }

  if (!clip) {
    return (
      <aside
        className="flex h-full w-full flex-col overflow-hidden bg-[#12141b]"
        aria-label="Project canvas settings"
      >
        <div className="flex h-[42px] shrink-0 items-center justify-between border-b border-white/[0.08] px-3">
          <div className="flex items-center gap-1.5 text-[#f3f5f8]">
            <Sliders size={14} />
            <span className="text-[12px] font-semibold">Canvas settings</span>
          </div>
          {showCloseButton && onClose && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={onClose}
              aria-label="Close inspector"
            >
              <X size={14} />
            </Button>
          )}
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-4 p-3">
            <p className="m-0 text-[12px] leading-[1.45] text-[#6e7787]">
              Select a clip on the timeline to adjust timing, keyframes, masks,
              chroma key, color grading, or captions.
            </p>

            <section className="flex flex-col gap-2">
              <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                Aspect ratio
              </h3>
              <div className="flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5">
                {(["9:16", "16:9", "1:1", "4:5"] as AspectRatio[]).map(
                  (ratio) => (
                    <button
                      key={ratio}
                      type="button"
                      className={cn(
                        "h-6 flex-1 rounded-[4px] text-[11px] font-medium tabular-nums transition-colors",
                        project.aspectRatio === ratio
                          ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                          : "text-[#a1aab8] hover:text-[#f3f5f8]",
                      )}
                      onClick={() => onUpdateCanvas({ aspectRatio: ratio })}
                    >
                      {ratio}
                    </button>
                  ),
                )}
              </div>
              <span className="text-[11px] text-[#6e7787] tabular-nums">
                {ASPECT_PRESETS[project.aspectRatio].description} ·{" "}
                {project.width}x{project.height}
              </span>
            </section>

            <Separator />

            <section className="flex flex-col gap-2">
              <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                Frame rate
              </h3>
              <div className="flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5">
                {[24, 30, 60].map((fps) => (
                  <button
                    key={fps}
                    type="button"
                    className={cn(
                      "h-6 flex-1 rounded-[4px] text-[11px] font-medium tabular-nums transition-colors",
                      project.fps === fps
                        ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                        : "text-[#a1aab8] hover:text-[#f3f5f8]",
                    )}
                    onClick={() => onUpdateCanvas({ fps })}
                  >
                    {fps} fps
                  </button>
                ))}
              </div>
            </section>

            <Separator />

            <section className="flex flex-col gap-2">
              <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                Background matte
              </h3>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  className="h-7 w-8 shrink-0 cursor-pointer rounded-[5px] border border-white/15 bg-transparent p-0.5"
                  value={project.backgroundColor}
                  onChange={(e) =>
                    onUpdateCanvas({ backgroundColor: e.target.value })
                  }
                  aria-label="Canvas background color"
                />
                <Input
                  className="tabular-nums"
                  value={project.backgroundColor}
                  onChange={(e) =>
                    onUpdateCanvas({ backgroundColor: e.target.value })
                  }
                />
              </div>
            </section>

            <Separator />

            <section className="flex flex-col gap-2">
              <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                Project summary
              </h3>
              <dl className="m-0 flex flex-col gap-1.5 text-[12px] tabular-nums">
                <div className="flex items-center justify-between">
                  <dt className="text-[#6e7787]">Duration</dt>
                  <dd className="m-0 font-medium text-[#f3f5f8]">
                    {formatDurationShort(project.durationSec)}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-[#6e7787]">Clips</dt>
                  <dd className="m-0 font-medium text-[#f3f5f8]">
                    {project.clips.length}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-[#6e7787]">Markers</dt>
                  <dd className="m-0 font-medium text-[#f3f5f8]">
                    {project.markers?.length ?? 0}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-[#6e7787]">Media assets</dt>
                  <dd className="m-0 font-medium text-[#f3f5f8]">
                    {project.assets.length}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-[#6e7787]">Transcripts</dt>
                  <dd className="m-0 font-medium text-[#f3f5f8]">
                    {project.transcripts?.length ?? 0}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-[#6e7787]">Exports</dt>
                  <dd className="m-0 font-medium text-[#f3f5f8]">
                    {project.exports.length}
                  </dd>
                </div>
              </dl>
            </section>
          </div>
        </ScrollArea>
      </aside>
    );
  }

  const isVisual =
    clip.kind !== "audio" &&
    !(clip.kind === "generator" && clip.generator?.kind === "beat");
  const isAudibleKind =
    clip.kind === "audio" ||
    clip.kind === "video" ||
    (clip.kind === "generator" && clip.generator?.kind === "beat");
  const hasContentTab = clip.kind === "text" || clip.kind === "generator";
  const linkedAsset = clip.assetId
    ? project.assets.find((a) => a.id === clip.assetId)
    : undefined;

  const patchClip = (patch: UpdateClipPatch, immediate = false) => {
    onUpdateClip(clip.id, patch, { immediate });
  };

  // Keyframe helpers at current playhead offset within clip
  const localTimeSec = roundSec(
    Math.min(clip.durationSec, Math.max(0, currentTimeSec - clip.startSec)),
  );
  const evalTransform = evaluateClipTransformAtTime(clip, localTimeSec);
  const keyframes = clip.keyframes ?? [];

  const findKeyframeNear = (prop: KeyframeProperty): ClipKeyframe | undefined =>
    keyframes.find(
      (kf) => kf.property === prop && Math.abs(kf.timeSec - localTimeSec) <= 0.06,
    );

  const hasAnyKeyframeFor = (prop: KeyframeProperty): boolean =>
    keyframes.some((kf) => kf.property === prop);

  const toggleKeyframeFor = (prop: KeyframeProperty, value: number) => {
    const existing = findKeyframeNear(prop);
    if (existing) {
      const remaining = keyframes.filter((kf) => kf.id !== existing.id);
      patchClip({ keyframes: remaining.length > 0 ? remaining : null }, true);
    } else {
      const next: ClipKeyframe[] = [
        ...keyframes,
        {
          id: createId("kf"),
          timeSec: localTimeSec,
          property: prop,
          value,
          easing: kfEasing,
        },
      ].sort((a, b) => a.timeSec - b.timeSec);
      patchClip({ keyframes: next }, true);
    }
  };

  const setTransformValue = (
    prop: KeyframeProperty,
    value: number,
    immediate = false,
  ) => {
    if (hasAnyKeyframeFor(prop)) {
      const existing = findKeyframeNear(prop);
      const nextKfs: ClipKeyframe[] = existing
        ? keyframes.map((kf) => (kf.id === existing.id ? { ...kf, value } : kf))
        : [
            ...keyframes,
            {
              id: createId("kf"),
              timeSec: localTimeSec,
              property: prop,
              value,
              easing: kfEasing,
            },
          ].sort((a, b) => a.timeSec - b.timeSec);
      patchClip({ keyframes: nextKfs, transform: { [prop]: value } }, immediate);
    } else {
      patchClip({ transform: { [prop]: value } }, immediate);
    }
  };

  const renderKfDiamond = (prop: KeyframeProperty, currentVal: number) => {
    const activeHere = Boolean(findKeyframeNear(prop));
    const hasAny = hasAnyKeyframeFor(prop);
    return (
      <button
        type="button"
        onClick={() => toggleKeyframeFor(prop, currentVal)}
        title={
          activeHere
            ? `Remove ${prop} keyframe at ${localTimeSec.toFixed(2)}s`
            : `Add ${prop} keyframe at ${localTimeSec.toFixed(2)}s`
        }
        aria-label={`Toggle ${prop} keyframe`}
        className={cn(
          "inline-flex h-4 w-4 items-center justify-center rounded transition-colors",
          activeHere
            ? "text-amber-400"
            : hasAny
              ? "text-[#22d3ee]/80 hover:text-amber-300"
              : "text-[#6e7787] hover:text-[#f3f5f8]",
        )}
      >
        <Diamond
          size={10}
          fill={activeHere ? "currentColor" : "none"}
          strokeWidth={2.2}
        />
      </button>
    );
  };

  const handleScanSilences = async () => {
    if (!linkedAsset) return;
    setIsScanningSilence(true);
    setSilenceError(null);
    try {
      const found = await onDetectSilences(linkedAsset, clip.id, {
        thresholdDb: silenceThresholdDb,
        minSilenceSec,
      });
      setDetectedSilences(found);
    } catch (err) {
      setSilenceError(
        err instanceof Error ? err.message : "Failed to analyze audio pauses",
      );
    } finally {
      setIsScanningSilence(false);
    }
  };

  const handleCutDeadAir = async () => {
    if (!detectedSilences || detectedSilences.length === 0) return;
    await onRemoveSilences(clip.id, detectedSilences, 0.06);
    setDetectedSilences(null);
  };

  const words =
    clip.text?.text
      .split(/\s+/)
      .map((w) => w.trim())
      .filter(Boolean) ?? [];

  const kindColor =
    clip.kind === "text"
      ? "bg-amber-500/18 text-amber-300"
      : clip.kind === "audio"
        ? "bg-emerald-500/18 text-emerald-300"
        : clip.kind === "image"
          ? "bg-indigo-500/18 text-indigo-300"
          : clip.kind === "generator"
            ? "bg-violet-500/18 text-violet-300"
            : "bg-sky-500/18 text-sky-300";

  const totalSilenceSec = detectedSilences
    ? detectedSilences.reduce((sum, s) => sum + s.durationSec, 0)
    : 0;

  return (
    <aside
      className="flex h-full w-full flex-col overflow-hidden bg-[#12141b]"
      aria-label="Clip inspector"
    >
      <div className="flex h-[42px] shrink-0 items-center justify-between gap-1.5 border-b border-white/[0.08] px-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px]",
              kindColor,
            )}
          >
            {clip.kind === "text" ? (
              <Type size={13} />
            ) : clip.kind === "audio" ? (
              <Music size={13} />
            ) : clip.kind === "image" ? (
              <ImageIcon size={13} />
            ) : clip.kind === "generator" ? (
              clip.generator?.kind === "beat" ? (
                <AudioWaveform size={13} />
              ) : (
                <Sparkles size={13} />
              )
            ) : (
              <Film size={13} />
            )}
          </span>
          <input
            type="text"
            className="min-w-0 flex-1 rounded-[4px] border border-transparent bg-transparent px-1.5 py-0.5 text-[12px] font-semibold text-[#f3f5f8] outline-none hover:border-white/15 hover:bg-[#181b24] focus:border-[#22d3ee] focus:bg-[#181b24]"
            value={clip.name}
            onChange={(e) => patchClip({ name: e.target.value }, false)}
            onBlur={(e) => {
              if (e.target.value.trim()) {
                patchClip({ name: e.target.value.trim() }, true);
              }
            }}
            aria-label="Clip name"
          />
          {selectedCount > 1 && (
            <span className="shrink-0 rounded bg-[#22d3ee]/14 px-1.5 py-0.5 text-[10px] font-semibold text-[#22d3ee] tabular-nums">
              +{selectedCount - 1}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 hover:bg-rose-500/15 hover:text-rose-300"
            onClick={() => onDeleteClip(clip.id)}
            title="Delete clip"
            aria-label="Delete clip"
          >
            <Trash2 size={13} />
          </Button>
          {showCloseButton && onClose && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={onClose}
              aria-label="Close inspector"
            >
              <X size={14} />
            </Button>
          )}
        </div>
      </div>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as InspectorTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="border-b border-white/[0.08] px-2 py-1.5">
          <TabsList className="w-full p-0">
            {hasContentTab && (
              <TabsTrigger value="content">
                {clip.kind === "text" ? "Text" : "Generator"}
              </TabsTrigger>
            )}
            <TabsTrigger value="timing">Timing</TabsTrigger>
            {isVisual && <TabsTrigger value="transform">Motion</TabsTrigger>}
            {isVisual && clip.kind !== "text" && (
              <TabsTrigger value="color">Color</TabsTrigger>
            )}
          </TabsList>
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-3.5 p-3">
            {/* TEXT TAB */}
            {tab === "content" && clip.kind === "text" && clip.text && (
              <>
                <section className="flex flex-col gap-1.5">
                  <label
                    className="text-[11px] font-semibold text-[#a1aab8]"
                    htmlFor="caption-textarea"
                  >
                    Caption text
                  </label>
                  <Textarea
                    id="caption-textarea"
                    rows={3}
                    value={clip.text.text}
                    onChange={(e) =>
                      patchClip(
                        {
                          text: { text: e.target.value },
                          name: e.target.value.slice(0, 28) || clip.name,
                        },
                        false,
                      )
                    }
                  />
                </section>

                {clip.text.wordTimings && clip.text.wordTimings.length > 0 && (
                  <label className="flex cursor-pointer items-center justify-between gap-2 rounded-[6px] border border-[#22d3ee]/25 bg-[#22d3ee]/[0.07] px-2.5 py-2">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[11px] font-semibold text-[#f3f5f8]">
                        Karaoke word highlight
                      </span>
                      <span className="text-[10px] text-[#a1aab8] tabular-nums">
                        {clip.text.wordTimings.length} synced word timings
                      </span>
                    </div>
                    <Switch
                      checked={Boolean(clip.text.karaokeMode)}
                      onCheckedChange={(checked) =>
                        patchClip({ text: { karaokeMode: checked } }, true)
                      }
                    />
                  </label>
                )}

                <Separator />

                <section className="flex flex-col gap-2">
                  <label
                    className="text-[11px] font-semibold text-[#a1aab8]"
                    htmlFor="highlight-word-input"
                  >
                    Highlight word
                  </label>
                  <Input
                    id="highlight-word-input"
                    placeholder="Word to emphasize..."
                    value={clip.text.highlightWord ?? ""}
                    onChange={(e) =>
                      patchClip({ text: { highlightWord: e.target.value } }, false)
                    }
                  />
                  {words.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {words.slice(0, 8).map((word, idx) => {
                        const active = clip.text?.highlightWord === word;
                        return (
                          <button
                            key={`${word}-${idx}`}
                            type="button"
                            className={cn(
                              "rounded-[4px] border px-1.5 py-0.5 text-[11px] transition-colors",
                              active
                                ? "border-[#22d3ee] bg-[#22d3ee]/14 font-semibold text-[#22d3ee]"
                                : "border-white/[0.08] bg-[#181b24] text-[#a1aab8] hover:text-[#f3f5f8]",
                            )}
                            onClick={() =>
                              patchClip(
                                { text: { highlightWord: active ? "" : word } },
                                true,
                              )
                            }
                          >
                            {word}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </section>

                <Separator />

                <section className="flex flex-col gap-2">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Style preset
                  </h3>
                  <div className="grid grid-cols-2 gap-1.5">
                    {CAPTION_PRESET_ORDER.map((presetKey) => (
                      <button
                        key={presetKey}
                        type="button"
                        className={cn(
                          "h-7 rounded-[5px] border px-1.5 text-[11px] font-medium transition-colors",
                          clip.text?.preset === presetKey
                            ? "border-[#22d3ee] bg-[#22d3ee]/14 font-semibold text-[#22d3ee]"
                            : "border-white/[0.08] bg-[#181b24] text-[#a1aab8] hover:border-white/15 hover:text-[#f3f5f8]",
                        )}
                        onClick={() =>
                          patchClip({ text: { preset: presetKey } }, true)
                        }
                      >
                        {CAPTION_PRESETS[presetKey].label}
                      </button>
                    ))}
                  </div>
                </section>

                <Separator />

                <section className="flex flex-col gap-2">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Animation
                  </h3>
                  <div className="grid grid-cols-3 gap-1.5">
                    {TEXT_ANIMATIONS.map((anim) => (
                      <button
                        key={anim.value}
                        type="button"
                        className={cn(
                          "h-7 rounded-[5px] border px-1.5 text-[11px] font-medium transition-colors",
                          clip.text?.animation === anim.value
                            ? "border-[#22d3ee] bg-[#22d3ee]/14 font-semibold text-[#22d3ee]"
                            : "border-white/[0.08] bg-[#181b24] text-[#a1aab8] hover:border-white/15 hover:text-[#f3f5f8]",
                        )}
                        onClick={() =>
                          patchClip({ text: { animation: anim.value } }, true)
                        }
                      >
                        {anim.label}
                      </button>
                    ))}
                  </div>
                </section>

                <Separator />

                <section className="flex flex-col gap-2.5">
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-[#a1aab8]">
                        Font size
                      </span>
                      <span className="text-[#f3f5f8] tabular-nums">
                        {Math.round(clip.text.fontSize)}px
                      </span>
                    </div>
                    <Slider
                      min={20}
                      max={140}
                      step={2}
                      value={[clip.text.fontSize]}
                      onValueChange={([val]) =>
                        patchClip({ text: { fontSize: val } }, false)
                      }
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-[#a1aab8]">
                        Alignment
                      </span>
                      <div className="flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5">
                        {(
                          [
                            { v: "left", icon: AlignLeft },
                            { v: "center", icon: AlignCenter },
                            { v: "right", icon: AlignRight },
                          ] as Array<{ v: TextAlign; icon: typeof AlignLeft }>
                        ).map(({ v, icon: Icon }) => (
                          <button
                            key={v}
                            type="button"
                            className={cn(
                              "flex h-6 flex-1 items-center justify-center rounded-[4px] transition-colors",
                              clip.text?.align === v
                                ? "bg-[#262b3a] text-[#22d3ee]"
                                : "text-[#a1aab8] hover:text-[#f3f5f8]",
                            )}
                            onClick={() => patchClip({ text: { align: v } }, true)}
                            aria-label={`Align ${v}`}
                          >
                            <Icon size={13} />
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-[#a1aab8]">
                        Placement
                      </span>
                      <div className="flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5">
                        {[
                          { label: "Top", y: -0.46 },
                          { label: "Mid", y: 0 },
                          { label: "Low", y: 0.42 },
                        ].map((pos) => (
                          <button
                            key={pos.label}
                            type="button"
                            className={cn(
                              "h-6 flex-1 rounded-[4px] text-[10px] font-medium transition-colors",
                              Math.abs(clip.transform.y - pos.y) < 0.12
                                ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                                : "text-[#a1aab8] hover:text-[#f3f5f8]",
                            )}
                            onClick={() =>
                              patchClip({ transform: { y: pos.y } }, true)
                            }
                          >
                            {pos.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>

                <Separator />

                <section className="flex flex-col gap-2">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Text color
                  </h3>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {TEXT_COLORS.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        className={cn(
                          "h-5.5 w-5.5 rounded-full border-2 p-0 transition-transform hover:scale-110",
                          clip.text?.color.toUpperCase() === hex
                            ? "border-[#22d3ee] ring-2 ring-[#0b0c10]"
                            : "border-white/20",
                        )}
                        style={{ backgroundColor: hex }}
                        onClick={() => patchClip({ text: { color: hex } }, true)}
                        aria-label={`Color ${hex}`}
                      />
                    ))}
                    <input
                      type="color"
                      className="h-6 w-6 cursor-pointer rounded-[4px] border border-white/15 bg-transparent p-0.5"
                      value={clip.text.color}
                      onChange={(e) =>
                        patchClip({ text: { color: e.target.value } }, false)
                      }
                      aria-label="Custom text color"
                    />
                  </div>
                </section>
              </>
            )}

            {/* GENERATOR TAB */}
            {tab === "content" && clip.kind === "generator" && clip.generator && (
              <>
                <section className="flex flex-col gap-2">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Generator type
                  </h3>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        { k: "gradient", label: "Gradient" },
                        { k: "title-card", label: "Title Card" },
                        { k: "bars", label: "Audio Bars" },
                        { k: "beat", label: "Beat Track" },
                        { k: "solid", label: "Solid Matte" },
                      ] as Array<{ k: GeneratorKind; label: string }>
                    ).map((item) => (
                      <button
                        key={item.k}
                        type="button"
                        className={cn(
                          "h-7 rounded-[5px] border px-1.5 text-[11px] font-medium transition-colors",
                          clip.generator?.kind === item.k
                            ? "border-[#22d3ee] bg-[#22d3ee]/14 font-semibold text-[#22d3ee]"
                            : "border-white/[0.08] bg-[#181b24] text-[#a1aab8] hover:border-white/15 hover:text-[#f3f5f8]",
                        )}
                        onClick={() =>
                          patchClip({ generator: { kind: item.k } }, true)
                        }
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </section>

                <Separator />

                <section className="flex flex-col gap-1.5">
                  <label
                    className="text-[11px] font-semibold text-[#a1aab8]"
                    htmlFor="gen-label-input"
                  >
                    Label
                  </label>
                  <Input
                    id="gen-label-input"
                    placeholder="Display title or tag..."
                    value={clip.generator.label ?? ""}
                    onChange={(e) =>
                      patchClip({ generator: { label: e.target.value } }, false)
                    }
                  />
                </section>

                {(clip.generator.kind === "bars" ||
                  clip.generator.kind === "beat") && (
                  <section className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-[#a1aab8]">
                        Tempo (BPM)
                      </span>
                      <span className="text-[#f3f5f8] tabular-nums">
                        {clip.generator.bpm ?? 120} BPM
                      </span>
                    </div>
                    <Slider
                      min={60}
                      max={180}
                      step={1}
                      value={[clip.generator.bpm ?? 120]}
                      onValueChange={([bpm]) =>
                        patchClip({ generator: { bpm } }, false)
                      }
                    />
                  </section>
                )}

                {(clip.generator.kind === "gradient" ||
                  clip.generator.kind === "title-card") && (
                  <section className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-[#a1aab8]">
                        Gradient angle
                      </span>
                      <span className="text-[#f3f5f8] tabular-nums">
                        {Math.round(clip.generator.angle ?? 135)}°
                      </span>
                    </div>
                    <Slider
                      min={0}
                      max={360}
                      step={5}
                      value={[clip.generator.angle ?? 135]}
                      onValueChange={([angle]) =>
                        patchClip({ generator: { angle } }, false)
                      }
                    />
                  </section>
                )}

                <Separator />

                <section className="flex flex-col gap-2">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Color palette
                  </h3>
                  <div className="flex flex-col gap-1.5">
                    {GENERATOR_PALETTES.map((pal) => (
                      <button
                        key={pal.label}
                        type="button"
                        className="flex items-center gap-2 rounded-[5px] border border-white/[0.08] bg-[#181b24] px-2 py-1 text-left transition-colors hover:border-[#22d3ee]"
                        onClick={() =>
                          patchClip(
                            { generator: { colors: [...pal.colors] } },
                            true,
                          )
                        }
                      >
                        <span
                          className="h-4 w-9 shrink-0 rounded-[3px]"
                          style={{
                            background: `linear-gradient(135deg, ${pal.colors.join(", ")})`,
                          }}
                        />
                        <span className="text-[11px] text-[#a1aab8]">
                          {pal.label}
                        </span>
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {(clip.generator.colors.length > 0
                      ? clip.generator.colors
                      : ["#0F172A", "#4F46E5"]
                    ).map((hex, idx) => (
                      <input
                        key={idx}
                        type="color"
                        className="h-7 w-7 cursor-pointer rounded-[5px] border border-white/15 bg-transparent p-0.5"
                        value={hex}
                        onChange={(e) => {
                          const nextColors = [...(clip.generator?.colors ?? [])];
                          nextColors[idx] = e.target.value;
                          patchClip({ generator: { colors: nextColors } }, false);
                        }}
                        aria-label={`Palette color ${idx + 1}`}
                      />
                    ))}
                  </div>
                </section>
              </>
            )}

            {/* TIMING & SMART AUDIO TAB */}
            {tab === "timing" && (
              <>
                <section className="flex flex-col gap-2">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Timeline placement
                  </h3>
                  <div className="grid grid-cols-3 gap-1.5">
                    <label className="flex flex-col gap-1">
                      <span className="text-[10px] text-[#a1aab8]">Start (s)</span>
                      <Input
                        type="number"
                        className="tabular-nums"
                        min={0}
                        step={0.1}
                        value={Number(clip.startSec.toFixed(2))}
                        onChange={(e) =>
                          patchClip(
                            {
                              startSec: Math.max(0, Number(e.target.value) || 0),
                            },
                            false,
                          )
                        }
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[10px] text-[#a1aab8]">
                        Duration (s)
                      </span>
                      <Input
                        type="number"
                        className="tabular-nums"
                        min={0.1}
                        step={0.1}
                        value={Number(clip.durationSec.toFixed(2))}
                        onChange={(e) =>
                          patchClip(
                            {
                              durationSec: Math.max(
                                0.05,
                                Number(e.target.value) || 0.1,
                              ),
                            },
                            false,
                          )
                        }
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[10px] text-[#a1aab8]">
                        Trim in (s)
                      </span>
                      <Input
                        type="number"
                        className="tabular-nums"
                        min={0}
                        step={0.1}
                        value={Number(clip.sourceStartSec.toFixed(2))}
                        onChange={(e) =>
                          patchClip(
                            {
                              sourceStartSec: Math.max(
                                0,
                                Number(e.target.value) || 0,
                              ),
                            },
                            false,
                          )
                        }
                      />
                    </label>
                  </div>
                </section>

                <Separator />

                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-[#a1aab8]">
                      Playback speed
                    </span>
                    <span className="text-[#f3f5f8] tabular-nums">
                      {clip.speed.toFixed(2)}x
                    </span>
                  </div>
                  <Slider
                    min={0.25}
                    max={4}
                    step={0.05}
                    value={[clip.speed]}
                    onValueChange={([speed]) => patchClip({ speed }, false)}
                  />
                  <div className="flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5">
                    {SPEED_PRESETS.map((spd) => (
                      <button
                        key={spd}
                        type="button"
                        className={cn(
                          "h-6 flex-1 rounded-[4px] text-[11px] font-medium tabular-nums transition-colors",
                          Math.abs(clip.speed - spd) < 0.02
                            ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                            : "text-[#a1aab8] hover:text-[#f3f5f8]",
                        )}
                        onClick={() => patchClip({ speed: spd }, true)}
                      >
                        {spd}x
                      </button>
                    ))}
                  </div>
                </section>

                <Separator />

                <section className="flex flex-col gap-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-[#a1aab8]">
                      Audio volume
                    </span>
                    <div className="flex items-center gap-1">
                      <span className="text-[#f3f5f8] tabular-nums">
                        {clip.muted
                          ? "Muted"
                          : `${Math.round(clip.volume * 100)}%`}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className={cn(
                          "h-5.5 w-5.5",
                          clip.muted && "text-[#f43f5e]",
                        )}
                        onClick={() => patchClip({ muted: !clip.muted }, true)}
                        aria-label={clip.muted ? "Unmute clip" : "Mute clip"}
                      >
                        {clip.muted ? (
                          <VolumeX size={12} />
                        ) : (
                          <Volume2 size={12} />
                        )}
                      </Button>
                    </div>
                  </div>
                  <Slider
                    min={0}
                    max={2}
                    step={0.05}
                    value={[clip.muted ? 0 : clip.volume]}
                    onValueChange={([v]) =>
                      patchClip({ volume: v, muted: v === 0 }, false)
                    }
                  />

                  <div className="grid grid-cols-2 gap-2.5 pt-1">
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#a1aab8]">Fade in</span>
                        <span className="text-[#f3f5f8] tabular-nums">
                          {clip.fadeInSec.toFixed(2)}s
                        </span>
                      </div>
                      <Slider
                        min={0}
                        max={Math.max(0.05, Math.min(3, clip.durationSec))}
                        step={0.05}
                        value={[clip.fadeInSec]}
                        onValueChange={([fadeInSec]) =>
                          patchClip({ fadeInSec }, false)
                        }
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#a1aab8]">Fade out</span>
                        <span className="text-[#f3f5f8] tabular-nums">
                          {clip.fadeOutSec.toFixed(2)}s
                        </span>
                      </div>
                      <Slider
                        min={0}
                        max={Math.max(0.05, Math.min(3, clip.durationSec))}
                        step={0.05}
                        value={[clip.fadeOutSec]}
                        onValueChange={([fadeOutSec]) =>
                          patchClip({ fadeOutSec }, false)
                        }
                      />
                    </div>
                  </div>
                </section>

                {/* Smart Audio Tools: Auto-Duck & Dead-Air Jump-Cut */}
                {isAudibleKind && (
                  <>
                    <Separator />
                    <section className="flex flex-col gap-2.5">
                      <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                        Smart audio
                      </h3>

                      <label className="flex cursor-pointer items-center justify-between gap-2 rounded-[6px] border border-white/[0.08] bg-[#181b24] px-2.5 py-2">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[11px] font-semibold text-[#f3f5f8]">
                            Auto-duck under speech
                          </span>
                          <span className="text-[10px] text-[#6e7787]">
                            Lowers volume smoothly during voice & captions
                          </span>
                        </div>
                        <Switch
                          checked={Boolean(clip.duckUnderSpeech)}
                          onCheckedChange={(checked) =>
                            patchClip({ duckUnderSpeech: checked }, true)
                          }
                        />
                      </label>

                      {linkedAsset && (
                        <div className="flex flex-col gap-2 rounded-[8px] border border-white/[0.08] bg-[#181b24] p-2.5">
                          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#f3f5f8]">
                            <Scissors size={12} className="text-[#22d3ee]" />
                            <span>Remove dead air (jump-cut)</span>
                          </div>

                          <div className="grid grid-cols-2 gap-2">
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center justify-between text-[10px]">
                                <span className="text-[#a1aab8]">Threshold</span>
                                <span className="text-[#f3f5f8] tabular-nums">
                                  {silenceThresholdDb} dB
                                </span>
                              </div>
                              <Slider
                                min={-48}
                                max={-16}
                                step={1}
                                value={[silenceThresholdDb]}
                                onValueChange={([v]) => setSilenceThresholdDb(v)}
                              />
                            </div>
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center justify-between text-[10px]">
                                <span className="text-[#a1aab8]">Min pause</span>
                                <span className="text-[#f3f5f8] tabular-nums">
                                  {minSilenceSec.toFixed(2)}s
                                </span>
                              </div>
                              <Slider
                                min={0.2}
                                max={1.5}
                                step={0.05}
                                value={[minSilenceSec]}
                                onValueChange={([v]) => setMinSilenceSec(v)}
                              />
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="secondary"
                              size="xs"
                              className="flex-1"
                              disabled={isScanningSilence}
                              onClick={() => void handleScanSilences()}
                            >
                              {isScanningSilence ? (
                                <Loader2 size={11} className="animate-spin" />
                              ) : (
                                <AudioWaveform size={11} />
                              )}
                              <span>
                                {isScanningSilence
                                  ? "Scanning..."
                                  : "Scan pauses"}
                              </span>
                            </Button>

                            {detectedSilences && detectedSilences.length > 0 && (
                              <Button
                                variant="primary"
                                size="xs"
                                className="flex-1"
                                onClick={() => void handleCutDeadAir()}
                              >
                                <Scissors size={11} />
                                <span>Cut dead air</span>
                              </Button>
                            )}
                          </div>

                          {detectedSilences && (
                            <p className="m-0 text-[11px] text-[#a1aab8] tabular-nums">
                              {detectedSilences.length > 0
                                ? `Found ${detectedSilences.length} pause${detectedSilences.length === 1 ? "" : "s"} (${totalSilenceSec.toFixed(1)}s dead air)`
                                : "No pauses above threshold detected."}
                            </p>
                          )}

                          {silenceError && (
                            <p className="m-0 text-[11px] text-rose-300">
                              {silenceError}
                            </p>
                          )}
                        </div>
                      )}
                    </section>
                  </>
                )}
              </>
            )}

            {/* MOTION / KEYFRAMES / MASKS / BLEND / CHROMA KEY TAB */}
            {tab === "transform" && isVisual && (
              <>
                {/* Motion Presets & Keyframe Easing */}
                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-1">
                    <div className="flex items-center gap-1.5">
                      <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                        Motion presets
                      </h3>
                      {keyframes.length > 0 && (
                        <Badge variant="accent" className="tabular-nums">
                          {keyframes.length} KF
                        </Badge>
                      )}
                    </div>
                    {keyframes.length > 0 && (
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => patchClip({ keyframes: null }, true)}
                      >
                        <RotateCcw size={11} />
                        <span>Clear</span>
                      </Button>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-1.5">
                    {MOTION_PRESET_ORDER.map((presetId) => (
                      <button
                        key={presetId}
                        type="button"
                        className="h-7 rounded-[5px] border border-white/[0.08] bg-[#181b24] px-1.5 text-[11px] font-medium text-[#a1aab8] transition-colors hover:border-[#22d3ee] hover:bg-[#22d3ee]/14 hover:text-[#22d3ee]"
                        onClick={() => onApplyMotionPreset(clip.id, presetId)}
                        title={MOTION_PRESETS[presetId].description}
                      >
                        {MOTION_PRESETS[presetId].label}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <span className="text-[10px] text-[#6e7787] tabular-nums">
                      KF @ {localTimeSec.toFixed(2)}s
                    </span>
                    <Select
                      value={kfEasing}
                      onValueChange={(v) => setKfEasing(v as KeyframeEasing)}
                    >
                      <SelectTrigger className="h-6 w-[116px] text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {KEYFRAME_EASINGS.map((e) => (
                          <SelectItem key={e.value} value={e.value}>
                            {e.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </section>

                <Separator />

                {/* Transform Controls with Keyframe Diamonds */}
                <section className="flex flex-col gap-2.5">
                  <div className="flex items-center justify-between">
                    <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                      Transform
                    </h3>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        patchClip(
                          {
                            transform: { ...DEFAULT_TRANSFORM },
                            keyframes: null,
                          },
                          true,
                        )
                      }
                    >
                      <RotateCcw size={11} />
                      <span>Reset</span>
                    </Button>
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-[#a1aab8]">Fit mode</span>
                    <div className="flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5">
                      {(["cover", "contain", "fill"] as ClipFit[]).map((fit) => (
                        <button
                          key={fit}
                          type="button"
                          className={cn(
                            "h-6 flex-1 rounded-[4px] text-[11px] font-medium transition-colors",
                            clip.transform.fit === fit
                              ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                              : "text-[#a1aab8] hover:text-[#f3f5f8]",
                          )}
                          onClick={() => patchClip({ transform: { fit } }, true)}
                        >
                          {fit[0].toUpperCase() + fit.slice(1)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <div className="flex items-center gap-1">
                        {renderKfDiamond("scale", evalTransform.scale)}
                        <span className="text-[#a1aab8]">Scale</span>
                      </div>
                      <span className="text-[#f3f5f8] tabular-nums">
                        {Math.round(evalTransform.scale * 100)}%
                      </span>
                    </div>
                    <Slider
                      min={0.1}
                      max={3}
                      step={0.02}
                      value={[evalTransform.scale]}
                      onValueChange={([scale]) =>
                        setTransformValue("scale", scale, false)
                      }
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <div className="flex items-center gap-1">
                          {renderKfDiamond("x", evalTransform.x)}
                          <span className="text-[#a1aab8]">Pos X</span>
                        </div>
                        <span className="text-[#f3f5f8] tabular-nums">
                          {Math.round(evalTransform.x * 100)}%
                        </span>
                      </div>
                      <Slider
                        min={-1}
                        max={1}
                        step={0.02}
                        value={[evalTransform.x]}
                        onValueChange={([x]) =>
                          setTransformValue("x", x, false)
                        }
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <div className="flex items-center gap-1">
                          {renderKfDiamond("y", evalTransform.y)}
                          <span className="text-[#a1aab8]">Pos Y</span>
                        </div>
                        <span className="text-[#f3f5f8] tabular-nums">
                          {Math.round(evalTransform.y * 100)}%
                        </span>
                      </div>
                      <Slider
                        min={-1}
                        max={1}
                        step={0.02}
                        value={[evalTransform.y]}
                        onValueChange={([y]) =>
                          setTransformValue("y", y, false)
                        }
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <div className="flex items-center gap-1">
                          {renderKfDiamond("rotation", evalTransform.rotation)}
                          <span className="text-[#a1aab8]">Rotation</span>
                        </div>
                        <span className="text-[#f3f5f8] tabular-nums">
                          {Math.round(evalTransform.rotation)}°
                        </span>
                      </div>
                      <Slider
                        min={-180}
                        max={180}
                        step={1}
                        value={[evalTransform.rotation]}
                        onValueChange={([rotation]) =>
                          setTransformValue("rotation", rotation, false)
                        }
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <div className="flex items-center gap-1">
                          {renderKfDiamond("opacity", evalTransform.opacity)}
                          <span className="text-[#a1aab8]">Opacity</span>
                        </div>
                        <span className="text-[#f3f5f8] tabular-nums">
                          {Math.round(evalTransform.opacity * 100)}%
                        </span>
                      </div>
                      <Slider
                        min={0}
                        max={1}
                        step={0.02}
                        value={[evalTransform.opacity]}
                        onValueChange={([opacity]) =>
                          setTransformValue("opacity", opacity, false)
                        }
                      />
                    </div>
                  </div>
                </section>

                <Separator />

                {/* Mask, Blend Mode & Chroma Key */}
                <section className="flex flex-col gap-2.5">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Compositing & mask
                  </h3>

                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-[#a1aab8]">Blend mode</span>
                    <Select
                      value={clip.blendMode ?? "source-over"}
                      onValueChange={(v) =>
                        patchClip({ blendMode: v as BlendMode }, true)
                      }
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {BLEND_MODES.map((bm) => (
                          <SelectItem key={bm.value} value={bm.value}>
                            {bm.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {clip.kind !== "text" && (
                    <>
                      <div className="flex flex-col gap-1.5">
                        <span className="text-[11px] text-[#a1aab8]">
                          PiP mask
                        </span>
                        <div className="grid grid-cols-3 gap-1">
                          {MASK_SHAPES.map((m) => {
                            const active =
                              (clip.mask?.shape ?? "none") === m.value;
                            return (
                              <button
                                key={m.value}
                                type="button"
                                className={cn(
                                  "h-6.5 rounded-[5px] border px-1.5 text-[11px] font-medium transition-colors",
                                  active
                                    ? "border-[#22d3ee] bg-[#22d3ee]/14 font-semibold text-[#22d3ee]"
                                    : "border-white/[0.08] bg-[#181b24] text-[#a1aab8] hover:text-[#f3f5f8]",
                                )}
                                onClick={() =>
                                  patchClip(
                                    {
                                      mask:
                                        m.value === "none"
                                          ? null
                                          : {
                                              shape: m.value,
                                              radius:
                                                m.value === "rounded"
                                                  ? (clip.mask?.radius ?? 0.12)
                                                  : clip.mask?.radius,
                                              invert: clip.mask?.invert ?? false,
                                            },
                                    },
                                    true,
                                  )
                                }
                              >
                                {m.label}
                              </button>
                            );
                          })}
                        </div>

                        {clip.mask?.shape === "rounded" && (
                          <div className="flex flex-col gap-1 pt-0.5">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-[#a1aab8]">
                                Corner radius
                              </span>
                              <span className="text-[#f3f5f8] tabular-nums">
                                {Math.round((clip.mask.radius ?? 0.12) * 100)}%
                              </span>
                            </div>
                            <Slider
                              min={0.02}
                              max={0.5}
                              step={0.01}
                              value={[clip.mask.radius ?? 0.12]}
                              onValueChange={([radius]) =>
                                patchClip(
                                  { mask: { ...clip.mask!, radius } },
                                  false,
                                )
                              }
                            />
                          </div>
                        )}

                        {(clip.mask?.shape === "split-v" ||
                          clip.mask?.shape === "split-h") && (
                          <label className="flex cursor-pointer items-center justify-between pt-0.5 text-[11px] text-[#a1aab8]">
                            <span>Invert split half</span>
                            <Switch
                              checked={Boolean(clip.mask.invert)}
                              onCheckedChange={(invert) =>
                                patchClip(
                                  { mask: { ...clip.mask!, invert } },
                                  true,
                                )
                              }
                            />
                          </label>
                        )}
                      </div>

                      {/* Chroma Key (Green Screen) */}
                      <div className="flex flex-col gap-2 rounded-[8px] border border-white/[0.08] bg-[#181b24] p-2.5">
                        <label className="flex cursor-pointer items-center justify-between text-[11px] font-semibold text-[#f3f5f8]">
                          <span>Chroma key (green screen)</span>
                          <Switch
                            checked={Boolean(clip.chromaKey?.enabled)}
                            onCheckedChange={(enabled) =>
                              patchClip(
                                {
                                  chromaKey: enabled
                                    ? {
                                        enabled: true,
                                        color: clip.chromaKey?.color ?? "#00FF00",
                                        similarity:
                                          clip.chromaKey?.similarity ?? 0.34,
                                        smoothness:
                                          clip.chromaKey?.smoothness ?? 0.1,
                                      }
                                    : null,
                                },
                                true,
                              )
                            }
                          />
                        </label>

                        {clip.chromaKey?.enabled && (
                          <div className="flex flex-col gap-2 pt-0.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] text-[#a1aab8]">
                                Key color
                              </span>
                              <div className="flex items-center gap-1.5">
                                {[
                                  { label: "Green", hex: "#00FF00" },
                                  { label: "Blue", hex: "#0044FF" },
                                ].map((c) => (
                                  <button
                                    key={c.hex}
                                    type="button"
                                    className={cn(
                                      "h-5 w-5 rounded-full border-2 p-0",
                                      clip.chromaKey?.color.toUpperCase() ===
                                        c.hex
                                        ? "border-[#22d3ee]"
                                        : "border-white/20",
                                    )}
                                    style={{ backgroundColor: c.hex }}
                                    title={c.label}
                                    onClick={() =>
                                      patchClip(
                                        {
                                          chromaKey: {
                                            ...clip.chromaKey!,
                                            color: c.hex,
                                          },
                                        },
                                        true,
                                      )
                                    }
                                  />
                                ))}
                                <input
                                  type="color"
                                  className="h-6 w-6 cursor-pointer rounded border border-white/15 bg-transparent p-0.5"
                                  value={clip.chromaKey.color}
                                  onChange={(e) =>
                                    patchClip(
                                      {
                                        chromaKey: {
                                          ...clip.chromaKey!,
                                          color: e.target.value,
                                        },
                                      },
                                      false,
                                    )
                                  }
                                  aria-label="Custom chroma key color"
                                />
                              </div>
                            </div>

                            <div className="grid grid-cols-2 gap-2">
                              <div className="flex flex-col gap-1">
                                <div className="flex items-center justify-between text-[10px]">
                                  <span className="text-[#a1aab8]">
                                    Similarity
                                  </span>
                                  <span className="text-[#f3f5f8] tabular-nums">
                                    {Math.round(clip.chromaKey.similarity * 100)}%
                                  </span>
                                </div>
                                <Slider
                                  min={0.05}
                                  max={0.8}
                                  step={0.01}
                                  value={[clip.chromaKey.similarity]}
                                  onValueChange={([similarity]) =>
                                    patchClip(
                                      {
                                        chromaKey: {
                                          ...clip.chromaKey!,
                                          similarity,
                                        },
                                      },
                                      false,
                                    )
                                  }
                                />
                              </div>
                              <div className="flex flex-col gap-1">
                                <div className="flex items-center justify-between text-[10px]">
                                  <span className="text-[#a1aab8]">
                                    Smoothness
                                  </span>
                                  <span className="text-[#f3f5f8] tabular-nums">
                                    {Math.round(clip.chromaKey.smoothness * 100)}%
                                  </span>
                                </div>
                                <Slider
                                  min={0.01}
                                  max={0.4}
                                  step={0.01}
                                  value={[clip.chromaKey.smoothness]}
                                  onValueChange={([smoothness]) =>
                                    patchClip(
                                      {
                                        chromaKey: {
                                          ...clip.chromaKey!,
                                          smoothness,
                                        },
                                      },
                                      false,
                                    )
                                  }
                                />
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </section>

                <Separator />

                {/* Transitions */}
                <section className="flex flex-col gap-2.5">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Transitions
                  </h3>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] text-[#a1aab8]">
                      Transition in
                    </span>
                    <Select
                      value={clip.transitionIn?.type ?? "none"}
                      onValueChange={(v) => {
                        const type = v as TransitionType;
                        patchClip(
                          {
                            transitionIn:
                              type === "none"
                                ? null
                                : {
                                    type,
                                    durationSec:
                                      clip.transitionIn?.durationSec ?? 0.35,
                                  },
                          },
                          true,
                        );
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {TRANSITION_TYPES.map((t) => (
                          <SelectItem key={t.value} value={t.value}>
                            {t.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {clip.transitionIn && clip.transitionIn.type !== "none" && (
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-[#a1aab8]">In duration</span>
                          <span className="text-[#f3f5f8] tabular-nums">
                            {clip.transitionIn.durationSec.toFixed(2)}s
                          </span>
                        </div>
                        <Slider
                          min={0.1}
                          max={Math.max(0.15, Math.min(2, clip.durationSec))}
                          step={0.05}
                          value={[clip.transitionIn.durationSec]}
                          onValueChange={([durationSec]) =>
                            patchClip(
                              {
                                transitionIn: {
                                  type: clip.transitionIn!.type,
                                  durationSec,
                                },
                              },
                              false,
                            )
                          }
                        />
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] text-[#a1aab8]">
                      Transition out
                    </span>
                    <Select
                      value={clip.transitionOut?.type ?? "none"}
                      onValueChange={(v) => {
                        const type = v as TransitionType;
                        patchClip(
                          {
                            transitionOut:
                              type === "none"
                                ? null
                                : {
                                    type,
                                    durationSec:
                                      clip.transitionOut?.durationSec ?? 0.35,
                                  },
                          },
                          true,
                        );
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {TRANSITION_TYPES.map((t) => (
                          <SelectItem key={t.value} value={t.value}>
                            {t.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {clip.transitionOut && clip.transitionOut.type !== "none" && (
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-[#a1aab8]">Out duration</span>
                          <span className="text-[#f3f5f8] tabular-nums">
                            {clip.transitionOut.durationSec.toFixed(2)}s
                          </span>
                        </div>
                        <Slider
                          min={0.1}
                          max={Math.max(0.15, Math.min(2, clip.durationSec))}
                          step={0.05}
                          value={[clip.transitionOut.durationSec]}
                          onValueChange={([durationSec]) =>
                            patchClip(
                              {
                                transitionOut: {
                                  type: clip.transitionOut!.type,
                                  durationSec,
                                },
                              },
                              false,
                            )
                          }
                        />
                      </div>
                    )}
                  </div>
                </section>
              </>
            )}

            {/* COLOR TAB */}
            {tab === "color" && isVisual && clip.kind !== "text" && (
              <>
                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                      Filter presets
                    </h3>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        patchClip({ filter: { ...DEFAULT_FILTER } }, true)
                      }
                    >
                      <RotateCcw size={11} />
                      <span>Reset</span>
                    </Button>
                  </div>

                  <div className="grid grid-cols-4 gap-1.5">
                    {FILTER_PRESET_ORDER.map((presetKey) => {
                      const active = clip.filter.preset === presetKey;
                      return (
                        <button
                          key={presetKey}
                          type="button"
                          className={cn(
                            "flex flex-col items-center gap-1 rounded-[5px] border p-1 transition-colors",
                            active
                              ? "border-[#22d3ee] bg-[#22d3ee]/14"
                              : "border-white/[0.08] bg-[#181b24] hover:border-white/15",
                          )}
                          onClick={() =>
                            patchClip(
                              {
                                filter: { ...FILTER_PRESETS[presetKey].filter },
                              },
                              true,
                            )
                          }
                        >
                          <span
                            className="flex aspect-[4/3] w-full items-center justify-center rounded-[3px] bg-[linear-gradient(135deg,#0ea5e9_0%,#f43f5e_52%,#f59e0b_100%)] text-white/85"
                            style={{ filter: getFilterPreviewStyle(presetKey) }}
                          >
                            <Layers size={11} />
                          </span>
                          <span
                            className={cn(
                              "max-w-full truncate text-[10px]",
                              active
                                ? "font-semibold text-[#22d3ee]"
                                : "text-[#a1aab8]",
                            )}
                          >
                            {FILTER_PRESETS[presetKey].label}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>

                <Separator />

                <section className="flex flex-col gap-2.5">
                  <h3 className="m-0 text-[11px] font-semibold text-[#a1aab8]">
                    Adjustments
                  </h3>
                  {[
                    {
                      key: "brightness" as const,
                      label: "Brightness",
                      min: 0.2,
                      max: 2,
                      step: 0.02,
                      format: (v: number) => `${Math.round(v * 100)}%`,
                    },
                    {
                      key: "contrast" as const,
                      label: "Contrast",
                      min: 0.2,
                      max: 2,
                      step: 0.02,
                      format: (v: number) => `${Math.round(v * 100)}%`,
                    },
                    {
                      key: "saturation" as const,
                      label: "Saturation",
                      min: 0,
                      max: 2,
                      step: 0.02,
                      format: (v: number) => `${Math.round(v * 100)}%`,
                    },
                    {
                      key: "exposure" as const,
                      label: "Exposure",
                      min: -1,
                      max: 1,
                      step: 0.02,
                      format: (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}`,
                    },
                    {
                      key: "blur" as const,
                      label: "Blur",
                      min: 0,
                      max: 24,
                      step: 0.5,
                      format: (v: number) => `${v.toFixed(1)}px`,
                    },
                    {
                      key: "vignette" as const,
                      label: "Vignette",
                      min: 0,
                      max: 1,
                      step: 0.02,
                      format: (v: number) => `${Math.round(v * 100)}%`,
                    },
                  ].map((ctrl) => (
                    <div key={ctrl.key} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#a1aab8]">{ctrl.label}</span>
                        <span className="text-[#f3f5f8] tabular-nums">
                          {ctrl.format(clip.filter[ctrl.key])}
                        </span>
                      </div>
                      <Slider
                        min={ctrl.min}
                        max={ctrl.max}
                        step={ctrl.step}
                        value={[clip.filter[ctrl.key]]}
                        onValueChange={([v]) =>
                          patchClip({ filter: { [ctrl.key]: v } }, false)
                        }
                      />
                    </div>
                  ))}
                </section>
              </>
            )}
          </div>
        </ScrollArea>
      </Tabs>
    </aside>
  );
}
