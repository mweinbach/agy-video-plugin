import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Film,
  Loader2,
  X,
} from "lucide-react";
import type {
  ExportFormat,
  ExportQuality,
  ExportRecord,
  ExportRequest,
  VideoProject,
} from "../../../shared/types";
import {
  EXPORT_QUALITY_PRESETS,
  type EngineMediaCapabilities,
  type ExportOptions,
  type ExportProgress,
  type ExportResult,
} from "../../../shared/engine";
import { formatDurationShort } from "../../../shared/timeline";
import type { SaveExportResponse } from "../hooks/useEditorBridge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";

export interface ExportModalProps {
  open: boolean;
  project: VideoProject;
  engineCapabilities: EngineMediaCapabilities;
  autoStartRequest: ExportRequest | null;
  onClose: () => void;
  onExportProject: (
    project: VideoProject,
    options: ExportOptions,
  ) => Promise<ExportResult>;
  onSaveExport: (
    result: ExportResult,
    meta: { fileName: string; outputPath?: string },
  ) => Promise<SaveExportResponse | null>;
  onClearPendingExport: (
    exportRequestId?: string,
    error?: string,
  ) => Promise<void>;
}

type ModalPhase = "config" | "rendering" | "done" | "error";

const STAGE_LABELS: Record<ExportProgress["stage"], string> = {
  preparing: "Preparing media and audio mix",
  rendering: "Rendering video frames",
  encoding: "Encoding video stream",
  muxing: "Muxing container",
  uploading: "Saving rendered file to disk",
  completed: "Export complete",
  cancelled: "Export cancelled",
  error: "Export failed",
};

function sanitizeSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "video-edit";
}

function formatMs(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function ExportModal({
  open,
  project,
  engineCapabilities,
  autoStartRequest,
  onClose,
  onExportProject,
  onSaveExport,
  onClearPendingExport,
}: ExportModalProps) {
  const [format, setFormat] = useState<ExportFormat>(
    engineCapabilities.preferredExportFormat || "mp4",
  );
  const [quality, setQuality] = useState<ExportQuality>("standard");
  const [outputPath, setOutputPath] = useState("");
  const [phase, setPhase] = useState<ModalPhase>("config");
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [savedRecord, setSavedRecord] = useState<ExportRecord | null>(null);
  const [localDownloadUrl, setLocalDownloadUrl] = useState<string | null>(null);
  const [downloadFileName, setDownloadFileName] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const autoStartedIdRef = useRef<string | null>(null);
  const prevOpenRef = useRef(false);

  useEffect(() => {
    return () => {
      if (localDownloadUrl) URL.revokeObjectURL(localDownloadUrl);
    };
  }, [localDownloadUrl]);

  // Preserve verified #14 + #16 fixes: reset state on close & only on false->true manual open.
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setPhase("config");
      setProgress(null);
      setErrorText(null);
      setExportResult(null);
      setSavedRecord(null);
      setLocalDownloadUrl(null);
      setCopiedPath(false);
      return;
    }

    if (!wasOpen && !autoStartRequest) {
      setPhase("config");
      setProgress(null);
      setErrorText(null);
      setExportResult(null);
      setSavedRecord(null);
      setFormat(engineCapabilities.preferredExportFormat || "mp4");
      setQuality("standard");
      setOutputPath("");
    }
  }, [open, autoStartRequest, engineCapabilities.preferredExportFormat]);

  const startRender = async (opts: {
    fmt: ExportFormat;
    qual: ExportQuality;
    customPath?: string;
    requestId?: string;
  }) => {
    if (project.durationSec <= 0) {
      setErrorText("Timeline is empty. Add at least one clip before exporting.");
      setPhase("error");
      if (opts.requestId) {
        await onClearPendingExport(opts.requestId, "Timeline is empty");
      }
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;

    setPhase("rendering");
    setErrorText(null);
    setExportResult(null);
    setSavedRecord(null);
    if (localDownloadUrl) {
      URL.revokeObjectURL(localDownloadUrl);
      setLocalDownloadUrl(null);
    }

    const preset = EXPORT_QUALITY_PRESETS[opts.qual];
    const targetWidth = Math.max(
      2,
      Math.round((project.width * preset.scale) / 2) * 2,
    );
    const targetHeight = Math.max(
      2,
      Math.round((project.height * preset.scale) / 2) * 2,
    );
    const totalFrames = Math.max(1, Math.ceil(project.durationSec * project.fps));

    setProgress({
      stage: "preparing",
      progress: 0.02,
      currentFrame: 0,
      totalFrames,
      elapsedMs: 0,
    });

    try {
      const result = await onExportProject(project, {
        format: opts.fmt,
        quality: opts.qual,
        width: targetWidth,
        height: targetHeight,
        fps: project.fps,
        includeAudio: true,
        signal: controller.signal,
        onProgress: (p) => setProgress(p),
      });

      if (controller.signal.aborted) {
        throw new Error("Export cancelled");
      }

      const ext = result.format;
      const fileName = `${sanitizeSlug(project.name)}-${result.width}x${result.height}.${ext}`;
      setDownloadFileName(fileName);
      setExportResult(result);
      setLocalDownloadUrl(URL.createObjectURL(result.blob));

      setProgress({
        stage: "uploading",
        progress: 0.96,
        currentFrame: totalFrames,
        totalFrames,
        elapsedMs: result.renderTimeMs,
        message: "Saving rendered file to disk",
      });

      const saved = await onSaveExport(result, {
        fileName,
        outputPath: opts.customPath?.trim() || undefined,
      });

      if (saved?.exportRecord) {
        setSavedRecord(saved.exportRecord);
      }

      setProgress({
        stage: "completed",
        progress: 1,
        currentFrame: totalFrames,
        totalFrames,
        elapsedMs: result.renderTimeMs,
      });
      setPhase("done");
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to render video";
      setErrorText(message);
      setPhase("error");
      if (opts.requestId) {
        await onClearPendingExport(opts.requestId, message);
      }
    } finally {
      abortRef.current = null;
    }
  };

  useEffect(() => {
    if (!open || !autoStartRequest) return;
    if (autoStartedIdRef.current === autoStartRequest.id) return;
    autoStartedIdRef.current = autoStartRequest.id;

    setFormat(autoStartRequest.format);
    setQuality(autoStartRequest.quality);
    setOutputPath(autoStartRequest.outputPath ?? "");

    void startRender({
      fmt: autoStartRequest.format,
      qual: autoStartRequest.quality,
      customPath: autoStartRequest.outputPath,
      requestId: autoStartRequest.id,
    });
  }, [open, autoStartRequest]);

  const estimatedDims = useMemo(() => {
    const scale = EXPORT_QUALITY_PRESETS[quality].scale;
    return {
      width: Math.max(2, Math.round((project.width * scale) / 2) * 2),
      height: Math.max(2, Math.round((project.height * scale) / 2) * 2),
    };
  }, [project.width, project.height, quality]);

  const encoderSummary = engineCapabilities.webCodecsVideo
    ? "WebCodecs hardware H.264 MP4 available (zero external binaries)"
    : engineCapabilities.mediaRecorder
      ? "Browser MediaRecorder active (WebCodecs unavailable in this runtime)"
      : "Limited browser video encoding support detected";

  const pct = Math.min(
    100,
    Math.max(0, Math.round((progress?.progress ?? 0) * 100)),
  );

  const handleCopySavedPath = async () => {
    if (!savedRecord?.filePath) return;
    try {
      await navigator.clipboard.writeText(savedRecord.filePath);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1600);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && phase !== "rendering") onClose();
      }}
    >
      <DialogContent
        onEscapeKeyDown={(e) => {
          if (phase === "rendering") e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (phase === "rendering") e.preventDefault();
        }}
      >
        <DialogHeader>
          <div className="flex items-center gap-2 text-[#22d3ee]">
            <Film size={16} />
            <div>
              <DialogTitle>Export video</DialogTitle>
              <DialogDescription className="sr-only">
                Configure format and quality to render and save your video
              </DialogDescription>
            </div>
          </div>
          {phase !== "rendering" && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={onClose}
              aria-label="Close export dialog"
            >
              <X size={15} />
            </Button>
          )}
        </DialogHeader>

        <div className="p-4">
          {phase === "config" && (
            <div className="flex flex-col gap-3.5">
              <div className="flex items-center justify-between gap-2 rounded-[8px] border border-white/[0.08] bg-[#181b24] px-3 py-2 text-[12px] font-semibold tabular-nums">
                <span className="truncate">{project.name}</span>
                <span className="shrink-0 text-[11px] font-medium text-[#a1aab8]">
                  {estimatedDims.width}x{estimatedDims.height} · {project.fps}fps
                  {" · "}
                  {formatDurationShort(project.durationSec)}
                </span>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium text-[#a1aab8]">
                  Format
                </span>
                <div className="flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5">
                  <button
                    type="button"
                    className={cn(
                      "h-6.5 flex-1 rounded-[4px] text-[11px] font-medium transition-colors",
                      format === "mp4"
                        ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                        : "text-[#a1aab8] hover:text-[#f3f5f8]",
                    )}
                    onClick={() => setFormat("mp4")}
                  >
                    MP4 (H.264)
                  </button>
                  <button
                    type="button"
                    className={cn(
                      "h-6.5 flex-1 rounded-[4px] text-[11px] font-medium transition-colors",
                      format === "webm"
                        ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                        : "text-[#a1aab8] hover:text-[#f3f5f8]",
                    )}
                    onClick={() => setFormat("webm")}
                  >
                    WebM
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium text-[#a1aab8]">
                  Quality
                </span>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                  {(["draft", "standard", "high"] as ExportQuality[]).map(
                    (qKey) => {
                      const q = EXPORT_QUALITY_PRESETS[qKey];
                      const w = Math.max(
                        2,
                        Math.round((project.width * q.scale) / 2) * 2,
                      );
                      const h = Math.max(
                        2,
                        Math.round((project.height * q.scale) / 2) * 2,
                      );
                      return (
                        <button
                          key={qKey}
                          type="button"
                          className={cn(
                            "flex flex-col gap-0.5 rounded-[8px] border p-2 text-left transition-colors",
                            quality === qKey
                              ? "border-[#22d3ee] bg-[#22d3ee]/14"
                              : "border-white/[0.08] bg-[#181b24] hover:border-white/15",
                          )}
                          onClick={() => setQuality(qKey)}
                        >
                          <span className="text-[11px] font-semibold text-[#f3f5f8]">
                            {q.label}
                          </span>
                          <span className="text-[10px] text-[#22d3ee] tabular-nums">
                            {w}x{h} · {(q.videoBitrate / 1_000_000).toFixed(1)}{" "}
                            Mbps
                          </span>
                          <span className="text-[10px] leading-[1.3] text-[#6e7787]">
                            {q.description}
                          </span>
                        </button>
                      );
                    },
                  )}
                </div>
              </div>

              <label className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium text-[#a1aab8]">
                  Custom output path (optional)
                </span>
                <Input
                  placeholder="Leave blank to save in plugin exports folder"
                  value={outputPath}
                  onChange={(e) => setOutputPath(e.target.value)}
                />
              </label>

              <p className="m-0 text-[11px] text-[#6e7787]">{encoderSummary}</p>

              <div className="flex items-center justify-end gap-2 pt-0.5">
                <Button variant="secondary" onClick={onClose}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  onClick={() =>
                    void startRender({
                      fmt: format,
                      qual: quality,
                      customPath: outputPath,
                    })
                  }
                >
                  <Download size={14} />
                  <span>Start export</span>
                </Button>
              </div>
            </div>
          )}

          {phase === "rendering" && (
            <div className="flex flex-col gap-3.5">
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <span className="inline-flex items-center gap-2 font-medium">
                  <Loader2 size={14} className="animate-spin text-[#22d3ee]" />
                  <span>
                    {progress?.message ||
                      STAGE_LABELS[progress?.stage ?? "preparing"]}
                  </span>
                </span>
                <span className="font-bold text-[#22d3ee] tabular-nums">
                  {pct}%
                </span>
              </div>

              <Progress value={pct} />

              <div className="flex items-center justify-between text-[11px] text-[#a1aab8] tabular-nums">
                <span>
                  Frame {progress?.currentFrame ?? 0} /{" "}
                  {progress?.totalFrames ?? 0}
                </span>
                <span>
                  Elapsed {formatMs(progress?.elapsedMs ?? 0)}
                  {progress?.estimatedRemainingMs !== undefined &&
                  progress.estimatedRemainingMs > 500
                    ? ` · ETA ${formatMs(progress.estimatedRemainingMs)}`
                    : ""}
                </span>
              </div>

              <div className="flex items-center justify-end gap-2">
                <Button
                  variant="secondary"
                  onClick={() => abortRef.current?.abort()}
                >
                  Cancel render
                </Button>
              </div>
            </div>
          )}

          {phase === "done" && exportResult && (
            <div className="flex flex-col gap-3.5">
              <div className="flex items-start gap-2.5 rounded-[8px] border border-emerald-400/35 bg-emerald-500/10 p-3">
                <CheckCircle2
                  size={19}
                  className="mt-0.5 shrink-0 text-emerald-400"
                />
                <div>
                  <div className="text-[13px] font-semibold">Video exported</div>
                  <div className="mt-0.5 text-[11px] text-[#a1aab8] tabular-nums">
                    {exportResult.format.toUpperCase()} · {exportResult.width}x
                    {exportResult.height} · {formatBytes(exportResult.sizeBytes)}
                    {" · "}
                    {formatMs(exportResult.renderTimeMs)} ({exportResult.encoder})
                  </div>
                </div>
              </div>

              {savedRecord?.filePath && (
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-[#a1aab8]">
                    Saved on disk
                  </span>
                  <div className="flex items-center gap-1.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] px-2.5 py-1.5">
                    <code className="min-w-0 flex-1 truncate text-[11px] text-[#a1aab8]">
                      {savedRecord.filePath}
                    </code>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6"
                      onClick={() => void handleCopySavedPath()}
                      title="Copy path"
                    >
                      {copiedPath ? <Check size={12} /> : <Copy size={12} />}
                    </Button>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                {localDownloadUrl && (
                  <a
                    href={localDownloadUrl}
                    download={downloadFileName || `export.${exportResult.format}`}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-white/15 bg-[#181b24] px-3 text-[12px] font-medium text-[#f3f5f8] no-underline transition-colors hover:bg-[#262b3a]"
                  >
                    <Download size={13} />
                    <span>Download copy</span>
                  </a>
                )}
                <Button variant="primary" onClick={onClose}>
                  Done
                </Button>
              </div>
            </div>
          )}

          {phase === "error" && (
            <div className="flex flex-col gap-3.5">
              <div className="flex items-start gap-2 rounded-[8px] border border-rose-400/35 bg-rose-500/14 p-3 text-[12px] text-rose-200">
                <AlertCircle size={17} className="mt-0.5 shrink-0" />
                <span>{errorText || "An unexpected export error occurred."}</span>
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button variant="secondary" onClick={onClose}>
                  Close
                </Button>
                <Button variant="primary" onClick={() => setPhase("config")}>
                  Try again
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
