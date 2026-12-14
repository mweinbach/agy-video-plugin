import { useRef, useState } from "react";
import {
  Activity,
  AudioWaveform,
  Bot,
  Check,
  Copy,
  Cpu,
  Download,
  Film,
  FolderOpen,
  FolderSearch,
  Image as ImageIcon,
  Layers,
  Music,
  Plus,
  Sparkles,
  Subtitles,
  Trash2,
  Type,
  Upload,
  User,
  X,
} from "lucide-react";
import type {
  CaptionStylePreset,
  ExportRecord,
  FeedEvent,
  GeneratorKind,
  MediaAsset,
  ProjectSummary,
  TranscriptionCapabilities,
  TranscriptRecord,
  TranscriptSegment,
  VideoProject,
  WhisperModelInfo,
} from "../../../shared/types";
import {
  CAPTION_PRESETS,
  formatDurationShort,
  formatTimecode,
  type GenerateCaptionsOptions,
} from "../../../shared/timeline";
import type { TranscribeAssetOptions } from "../hooks/useEditorBridge";
import { TranscriptPanel } from "./TranscriptPanel";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export type LibraryTab = "feed" | "media" | "transcribe" | "captions" | "studio";

export interface LibraryPanelProps {
  project: VideoProject | null;
  projects: ProjectSummary[];
  currentTimeSec: number;
  models: WhisperModelInfo[];
  transcriptionCapabilities: TranscriptionCapabilities | null;
  activeTab: LibraryTab;
  onTabChange: (tab: LibraryTab) => void;
  onClose?: () => void;
  showCloseButton?: boolean;
  onSelectProject: (projectId: string) => void;
  onCreateProject: () => void;
  onDeleteProject: (projectId: string) => void;
  onJumpToFeedEvent: (event: FeedEvent) => void;
  onJumpToTime: (sec: number) => void;
  onUploadFiles: (files: FileList | File[]) => Promise<void>;
  onScanWorkspace: (directory?: string) => Promise<void>;
  onAddAssetToTimeline: (asset: MediaAsset) => void;
  onAddCaptionPreset: (preset: CaptionStylePreset) => void;
  onAddGenerator: (kind: GeneratorKind) => void;
  onOpenModelManager: () => void;
  extractAudioWav16k: (
    asset: MediaAsset,
    clipRange?: { startSec?: number; durationSec?: number },
  ) => Promise<Blob | null>;
  onTranscribeAsset: (
    opts: TranscribeAssetOptions,
  ) => Promise<TranscriptRecord | null>;
  onSaveTranscript: (
    transcript: TranscriptRecord,
  ) => Promise<TranscriptRecord | null>;
  onUpdateTranscript: (
    transcriptId: string,
    segments: TranscriptSegment[],
  ) => Promise<void>;
  onGenerateCaptions: (
    transcriptId: string,
    opts?: GenerateCaptionsOptions & { karaokeMode?: boolean },
  ) => Promise<number>;
  resolveMediaUrl: (asset: MediaAsset) => string | null;
  getExportDownloadUrl: (record: ExportRecord) => string | null;
}

const CAPTION_PRESET_ORDER: CaptionStylePreset[] = [
  "bold-pop",
  "minimal",
  "pill",
  "neon",
  "editorial",
  "subtitle",
];

const GENERATOR_ITEMS: Array<{
  kind: GeneratorKind;
  name: string;
  subtitle: string;
  swatch: string;
}> = [
  {
    kind: "gradient",
    name: "Motion Gradient",
    subtitle: "Animated multi-stop backdrop",
    swatch: "linear-gradient(135deg, #0f172a, #4f46e5, #ec4899)",
  },
  {
    kind: "title-card",
    name: "Title Card",
    subtitle: "Framed chapter card with glow",
    swatch: "linear-gradient(150deg, #09090b, #1e293b, #06b6d4)",
  },
  {
    kind: "bars",
    name: "Audio Bars",
    subtitle: "Beat-synced equalizer overlay",
    swatch: "linear-gradient(135deg, #0ea5e9, #a855f7, #f472b6)",
  },
  {
    kind: "beat",
    name: "Beat Track",
    subtitle: "Synthesized 120 BPM rhythm",
    swatch: "linear-gradient(135deg, #064e3b, #10b981)",
  },
  {
    kind: "solid",
    name: "Matte Color",
    subtitle: "Clean solid color card",
    swatch: "linear-gradient(135deg, #18181b, #27272a)",
  },
];

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function LibraryPanel({
  project,
  projects,
  currentTimeSec,
  models,
  transcriptionCapabilities,
  activeTab,
  onTabChange,
  onClose,
  showCloseButton,
  onSelectProject,
  onCreateProject,
  onDeleteProject,
  onJumpToFeedEvent,
  onJumpToTime,
  onUploadFiles,
  onScanWorkspace,
  onAddAssetToTimeline,
  onAddCaptionPreset,
  onAddGenerator,
  onOpenModelManager,
  extractAudioWav16k,
  onTranscribeAsset,
  onSaveTranscript,
  onUpdateTranscript,
  onGenerateCaptions,
  resolveMediaUrl,
  getExportDownloadUrl,
}: LibraryPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scanDirOpen, setScanDirOpen] = useState(false);
  const [scanDir, setScanDir] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleFilePick = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    setIsUploading(true);
    try {
      await onUploadFiles(files);
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleScanClick = async () => {
    setIsScanning(true);
    try {
      await onScanWorkspace(scanDir.trim() || undefined);
    } finally {
      setIsScanning(false);
    }
  };

  const handleCopyPath = async (id: string, filePath: string) => {
    try {
      await navigator.clipboard.writeText(filePath);
      setCopiedId(id);
      window.setTimeout(
        () => setCopiedId((prev) => (prev === id ? null : prev)),
        1500,
      );
    } catch {
      // Clipboard unavailable.
    }
  };

  const feedEvents = project ? [...project.feed].reverse() : [];
  const fps = project?.fps ?? 30;

  return (
    <aside
      className="flex h-full w-full flex-col overflow-hidden bg-[#12141b]"
      aria-label="Library and feed"
    >
      <Tabs
        value={activeTab}
        onValueChange={(val) => onTabChange(val as LibraryTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex h-[42px] shrink-0 items-center justify-between gap-1 border-b border-white/[0.08] px-1.5">
          <TabsList className="grid w-full flex-1 grid-cols-5 gap-0.5 p-0">
            <TabsTrigger
              value="feed"
              className="flex-col gap-0.5 px-1 py-1 text-[10px]"
            >
              <Activity size={13} />
              <span>Feed</span>
            </TabsTrigger>
            <TabsTrigger
              value="media"
              className="flex-col gap-0.5 px-1 py-1 text-[10px]"
            >
              <FolderOpen size={13} />
              <span>Media</span>
            </TabsTrigger>
            <TabsTrigger
              value="transcribe"
              className="flex-col gap-0.5 px-1 py-1 text-[10px]"
            >
              <Subtitles size={13} />
              <span>Voice</span>
            </TabsTrigger>
            <TabsTrigger
              value="captions"
              className="flex-col gap-0.5 px-1 py-1 text-[10px]"
            >
              <Type size={13} />
              <span>Text</span>
            </TabsTrigger>
            <TabsTrigger
              value="studio"
              className="flex-col gap-0.5 px-1 py-1 text-[10px]"
            >
              <Sparkles size={13} />
              <span>Studio</span>
            </TabsTrigger>
          </TabsList>

          {showCloseButton && onClose && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0"
              onClick={onClose}
              aria-label="Close library"
            >
              <X size={14} />
            </Button>
          )}
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="p-3">
            <TabsContent value="feed" className="mt-0 flex flex-col gap-4">
              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h2 className="m-0 text-[12px] font-semibold text-[#f3f5f8]">
                    Activity feed
                  </h2>
                  <span className="text-[11px] text-[#6e7787] tabular-nums">
                    {feedEvents.length}
                  </span>
                </div>

                {feedEvents.length === 0 ? (
                  <p className="text-[12px] text-[#6e7787]">
                    Agent and manual edits appear here as you work.
                  </p>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-px overflow-hidden rounded-[8px] border border-white/[0.08] bg-white/[0.08] p-0">
                    {feedEvents.slice(0, 30).map((evt) => (
                      <li
                        key={evt.id}
                        className="flex flex-col gap-1 bg-[#181b24] px-2.5 py-2"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 text-[11px] font-semibold",
                              evt.actor === "agent"
                                ? "text-[#22d3ee]"
                                : evt.actor === "user"
                                  ? "text-[#f3f5f8]"
                                  : "text-[#6e7787]",
                            )}
                          >
                            {evt.actor === "agent" ? (
                              <Bot size={11} />
                            ) : evt.actor === "user" ? (
                              <User size={11} />
                            ) : (
                              <Cpu size={11} />
                            )}
                            <span>
                              {evt.actor === "agent"
                                ? "Agent"
                                : evt.actor === "user"
                                  ? "You"
                                  : "System"}
                            </span>
                          </span>
                          <span className="text-[10px] text-[#6e7787]">
                            {formatRelativeTime(evt.timestamp)}
                          </span>
                        </div>
                        <p className="m-0 break-words text-[12px] leading-[1.38] text-[#a1aab8]">
                          {evt.summary}
                        </p>
                        {(evt.timecodeSec !== undefined || evt.clipId) && (
                          <button
                            type="button"
                            className="mt-0.5 self-start rounded-[4px] border border-[#22d3ee]/25 bg-[#22d3ee]/14 px-1.5 py-0.5 text-[11px] font-semibold text-[#22d3ee] tabular-nums transition-colors hover:bg-[#22d3ee]/24"
                            onClick={() => onJumpToFeedEvent(evt)}
                            title="Jump playhead to this edit"
                          >
                            {formatTimecode(evt.timecodeSec ?? 0, fps)}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h2 className="m-0 text-[12px] font-semibold text-[#f3f5f8]">
                    Projects
                  </h2>
                  <Button variant="ghost" size="xs" onClick={onCreateProject}>
                    <Plus size={12} />
                    <span>New</span>
                  </Button>
                </div>

                <div className="flex flex-col gap-1.5">
                  {projects.map((item) => {
                    const isActive = item.id === project?.id;
                    return (
                      <div
                        key={item.id}
                        className={cn(
                          "group flex items-center gap-1 rounded-[8px] border p-0.5 pr-1 transition-colors",
                          isActive
                            ? "border-[#22d3ee]/45 bg-[#22d3ee]/[0.08]"
                            : "border-white/[0.08] bg-[#181b24] hover:border-white/15 hover:bg-[#202430]",
                        )}
                      >
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 flex-col gap-0.5 px-2.5 py-1.5 text-left"
                          onClick={() => onSelectProject(item.id)}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-[12px] font-semibold text-[#f3f5f8]">
                              {item.name}
                            </span>
                            <span className="shrink-0 text-[11px] text-[#a1aab8] tabular-nums">
                              {item.aspectRatio}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 text-[11px] text-[#6e7787] tabular-nums">
                            <span>{formatDurationShort(item.durationSec)}</span>
                            <span>·</span>
                            <span>
                              {item.clipCount} clip
                              {item.clipCount === 1 ? "" : "s"}
                            </span>
                            {item.exportCount > 0 && (
                              <>
                                <span>·</span>
                                <span>{item.exportCount} export</span>
                              </>
                            )}
                          </div>
                        </button>
                        {projects.length > 1 && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 opacity-55 hover:bg-rose-500/15 hover:text-rose-300 group-hover:opacity-100"
                            onClick={() => onDeleteProject(item.id)}
                            aria-label={`Delete ${item.name}`}
                          >
                            <Trash2 size={12} />
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            </TabsContent>

            <TabsContent value="media" className="mt-0 flex flex-col gap-3.5">
              <div
                className={cn(
                  "flex cursor-pointer items-center gap-2.5 rounded-[8px] border border-dashed p-3 transition-colors",
                  isDraggingFiles
                    ? "border-[#22d3ee] bg-[#22d3ee]/14"
                    : "border-white/15 bg-[#181b24] hover:border-[#22d3ee] hover:bg-[#22d3ee]/10",
                )}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingFiles(true);
                }}
                onDragLeave={() => setIsDraggingFiles(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingFiles(false);
                  void handleFilePick(e.dataTransfer.files);
                }}
                onClick={() => fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="video/*,audio/*,image/*"
                  multiple
                  hidden
                  onChange={(e) => void handleFilePick(e.target.files)}
                />
                <Upload size={17} className="shrink-0 text-[#22d3ee]" />
                <div className="flex flex-col gap-0.5">
                  <span className="text-[12px] font-semibold text-[#f3f5f8]">
                    {isUploading
                      ? "Uploading media..."
                      : "Import files or drop here"}
                  </span>
                  <span className="text-[11px] text-[#6e7787]">
                    Video, audio, and images
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  className="flex-1"
                  onClick={() => void handleScanClick()}
                  disabled={isScanning || !project}
                >
                  <FolderSearch size={13} />
                  <span>
                    {isScanning ? "Scanning workspace..." : "Scan workspace"}
                  </span>
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn(
                    scanDirOpen && "bg-[#22d3ee]/14 text-[#22d3ee]",
                  )}
                  onClick={() => setScanDirOpen((v) => !v)}
                  title="Specify folder path"
                  aria-label="Specify folder path"
                >
                  <FolderOpen size={14} />
                </Button>
              </div>

              {scanDirOpen && (
                <Input
                  placeholder="Optional folder path..."
                  value={scanDir}
                  onChange={(e) => setScanDir(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleScanClick();
                  }}
                />
              )}

              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h2 className="m-0 text-[12px] font-semibold text-[#f3f5f8]">
                    Project files
                  </h2>
                  <span className="text-[11px] text-[#6e7787] tabular-nums">
                    {project?.assets.length ?? 0}
                  </span>
                </div>

                {!project || project.assets.length === 0 ? (
                  <p className="text-[12px] text-[#6e7787]">
                    No media files imported yet. Drop footage above or scan your
                    workspace.
                  </p>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    {project.assets.map((asset) => {
                      const imgThumb =
                        asset.thumbnailDataUrl ||
                        (asset.kind === "image"
                          ? resolveMediaUrl(asset)
                          : null);
                      return (
                        <div
                          key={asset.id}
                          className="flex min-w-0 flex-col gap-1"
                        >
                          <button
                            type="button"
                            className="group relative aspect-[16/10] w-full overflow-hidden rounded-[5px] border border-white/[0.08] bg-[#0b0c10] p-0 transition-colors hover:border-[#22d3ee]"
                            onClick={() => onAddAssetToTimeline(asset)}
                            title={`Add "${asset.name}" at playhead`}
                          >
                            {imgThumb ? (
                              <img
                                src={imgThumb}
                                alt={asset.name}
                                className="block h-full w-full object-cover"
                                loading="lazy"
                              />
                            ) : (
                              <div
                                className={cn(
                                  "flex h-full w-full items-center justify-center",
                                  asset.kind === "audio"
                                    ? "bg-gradient-to-br from-[#0b241d] to-[#13392e] text-emerald-400"
                                    : asset.kind === "image"
                                      ? "bg-gradient-to-br from-[#151c2e] to-[#242b44] text-sky-400"
                                      : "bg-gradient-to-br from-[#10192b] to-[#1e293b] text-[#a1aab8]",
                                )}
                              >
                                {asset.kind === "audio" ? (
                                  <Music size={18} />
                                ) : asset.kind === "image" ? (
                                  <ImageIcon size={18} />
                                ) : (
                                  <Film size={18} />
                                )}
                              </div>
                            )}
                            <span className="absolute right-1 bottom-1 rounded-[3px] bg-[#090b10]/85 px-1 py-0.5 text-[10px] font-semibold text-[#f3f5f8] tabular-nums">
                              {formatDurationShort(asset.durationSec)}
                            </span>
                            <span
                              className="absolute top-1 right-1 flex h-5 w-5 scale-90 items-center justify-center rounded-full bg-[#22d3ee] text-[#041318] opacity-0 transition-[opacity,transform] duration-150 group-hover:scale-100 group-hover:opacity-100"
                              aria-hidden="true"
                            >
                              <Plus size={13} />
                            </span>
                          </button>
                          <div className="flex items-center justify-between gap-1">
                            <span
                              className="truncate text-[11px] text-[#f3f5f8]"
                              title={asset.name}
                            >
                              {asset.name}
                            </span>
                            <span className="shrink-0 text-[10px] text-[#6e7787]">
                              {asset.kind}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </TabsContent>

            <TabsContent value="transcribe" className="mt-0">
              <TranscriptPanel
                project={project}
                currentTimeSec={currentTimeSec}
                models={models}
                capabilities={transcriptionCapabilities}
                extractAudioWav16k={extractAudioWav16k}
                onOpenModelManager={onOpenModelManager}
                onTranscribeAsset={onTranscribeAsset}
                onSaveTranscript={onSaveTranscript}
                onUpdateTranscript={onUpdateTranscript}
                onGenerateCaptions={onGenerateCaptions}
                onJumpToTime={onJumpToTime}
                onSwitchToMediaTab={() => onTabChange("media")}
              />
            </TabsContent>

            <TabsContent value="captions" className="mt-0 flex flex-col gap-2.5">
              <h2 className="m-0 text-[12px] font-semibold text-[#f3f5f8]">
                Caption presets
              </h2>
              <p className="m-0 text-[12px] text-[#6e7787]">
                Click a style to drop an animated caption at the playhead.
              </p>

              <div className="grid grid-cols-2 gap-2">
                {CAPTION_PRESET_ORDER.map((presetKey) => {
                  const preset = CAPTION_PRESETS[presetKey];
                  return (
                    <button
                      key={presetKey}
                      type="button"
                      disabled={!project}
                      onClick={() => onAddCaptionPreset(presetKey)}
                      className="flex flex-col gap-1.5 rounded-[8px] border border-white/[0.08] bg-[#181b24] p-1.5 text-left transition-colors hover:border-[#22d3ee] hover:bg-[#202430] disabled:opacity-40"
                    >
                      <div className="flex h-11 items-center justify-center overflow-hidden rounded-[5px] bg-[radial-gradient(circle_at_30%_25%,#232838,#0c0e14)] p-1">
                        <span
                          className={cn(
                            "rounded-[4px] px-1.5 py-0.5 text-[11px] leading-tight",
                            presetKey === "bold-pop" &&
                              "uppercase tracking-tight [text-shadow:0_2px_0_#09090b]",
                            presetKey === "neon" &&
                              "[text-shadow:0_0_10px_rgba(124,246,255,0.7)]",
                          )}
                          style={{
                            color: preset.style.color,
                            fontWeight: preset.style.fontWeight,
                            backgroundColor: preset.style.backgroundColor,
                          }}
                        >
                          {preset.label}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[11px] font-semibold text-[#f3f5f8]">
                          {preset.label}
                        </span>
                        <span className="text-[10px] text-[#6e7787]">
                          {preset.style.animation}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </TabsContent>

            <TabsContent value="studio" className="mt-0 flex flex-col gap-4">
              <section className="flex flex-col gap-2">
                <h2 className="m-0 text-[12px] font-semibold text-[#f3f5f8]">
                  Generators
                </h2>
                <div className="flex flex-col gap-1.5">
                  {GENERATOR_ITEMS.map((item) => (
                    <button
                      key={item.kind}
                      type="button"
                      disabled={!project}
                      onClick={() => onAddGenerator(item.kind)}
                      className="flex w-full items-center gap-2.5 rounded-[8px] border border-white/[0.08] bg-[#181b24] p-2 text-left transition-colors hover:border-[#22d3ee] hover:bg-[#202430] disabled:opacity-40"
                    >
                      <span
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] text-white"
                        style={{ background: item.swatch }}
                      >
                        {item.kind === "beat" ? (
                          <AudioWaveform size={14} />
                        ) : (
                          <Layers size={14} />
                        )}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="text-[12px] font-semibold text-[#f3f5f8]">
                          {item.name}
                        </span>
                        <span className="text-[11px] text-[#6e7787]">
                          {item.subtitle}
                        </span>
                      </span>
                      <Plus size={14} className="shrink-0 text-[#6e7787]" />
                    </button>
                  ))}
                </div>
              </section>

              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h2 className="m-0 text-[12px] font-semibold text-[#f3f5f8]">
                    Saved exports
                  </h2>
                  <span className="text-[11px] text-[#6e7787] tabular-nums">
                    {project?.exports.length ?? 0}
                  </span>
                </div>

                {!project || project.exports.length === 0 ? (
                  <p className="text-[12px] text-[#6e7787]">
                    Rendered MP4 and WebM files appear here with direct download
                    links.
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {project.exports.map((rec) => {
                      const dlUrl = getExportDownloadUrl(rec);
                      return (
                        <div
                          key={rec.id}
                          className="flex flex-col gap-1.5 rounded-[8px] border border-white/[0.08] bg-[#181b24] p-2.5"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span
                              className="truncate text-[12px] font-semibold text-[#f3f5f8]"
                              title={rec.fileName}
                            >
                              {rec.fileName}
                            </span>
                            <Badge variant="accent">
                              {rec.format.toUpperCase()}
                            </Badge>
                          </div>
                          <div className="flex items-center gap-1.5 text-[11px] text-[#6e7787] tabular-nums">
                            <span>
                              {rec.width}x{rec.height}
                            </span>
                            <span>·</span>
                            <span>{formatDurationShort(rec.durationSec)}</span>
                            <span>·</span>
                            <span>{formatBytes(rec.sizeBytes)}</span>
                          </div>
                          {rec.filePath && (
                            <div className="flex items-center gap-1">
                              <span
                                className="min-w-0 flex-1 truncate text-[10px] text-[#6e7787]"
                                title={rec.filePath}
                              >
                                {rec.filePath}
                              </span>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-5 w-5"
                                onClick={() =>
                                  void handleCopyPath(rec.id, rec.filePath)
                                }
                                title="Copy file path"
                              >
                                {copiedId === rec.id ? (
                                  <Check size={11} />
                                ) : (
                                  <Copy size={11} />
                                )}
                              </Button>
                            </div>
                          )}
                          {dlUrl && (
                            <a
                              href={dlUrl}
                              download={rec.fileName}
                              className="inline-flex h-6 items-center gap-1 self-start rounded-[5px] border border-white/15 bg-[#202430] px-2 text-[11px] font-medium text-[#f3f5f8] no-underline transition-colors hover:bg-[#262b3a]"
                            >
                              <Download size={11} />
                              <span>Download</span>
                            </a>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </TabsContent>
          </div>
        </ScrollArea>
      </Tabs>
    </aside>
  );
}
