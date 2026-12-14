import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  Loader2,
  Monitor,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import type {
  TranscriptionCapabilities,
  WhisperModelId,
  WhisperModelInfo,
} from "../../../shared/types";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";

export type ManagedRuntimeKind =
  | "cohere-transcribe"
  | "winml-transcribe"
  | "whisper-cli";

export interface ModelManagerModalProps {
  open: boolean;
  models: WhisperModelInfo[];
  capabilities: TranscriptionCapabilities | null;
  onClose: () => void;
  onRefreshModels: () => Promise<void>;
  onDownloadModel: (
    modelId: WhisperModelId,
    installRuntime?: boolean,
  ) => Promise<void>;
  onCancelDownload: (modelId: WhisperModelId) => Promise<void>;
  onDeleteModel: (modelId: WhisperModelId) => Promise<void>;
  onInstallRuntime: (runtime: ManagedRuntimeKind) => Promise<boolean>;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  return `${Math.round(bytes / 1_000_000)} MB`;
}

export function ModelManagerModal({
  open,
  models,
  capabilities,
  onClose,
  onRefreshModels,
  onDownloadModel,
  onCancelDownload,
  onDeleteModel,
  onInstallRuntime,
}: ModelManagerModalProps) {
  const [installingRuntime, setInstallingRuntime] =
    useState<ManagedRuntimeKind | null>(null);

  useEffect(() => {
    if (open) {
      void onRefreshModels();
    }
  }, [open, onRefreshModels]);

  const coreAiModels = models.filter((m) => m.family === "coreai-cohere");
  const winMlModels = models.filter((m) => m.family === "winml-onnx");
  const ggmlModels = models.filter((m) => m.family === "whisper-ggml");

  const isMacArm =
    capabilities?.coreAiAvailable ??
    (capabilities?.platform === "darwin" && capabilities?.arch === "arm64");
  const isWin32 =
    capabilities?.winMlAvailable ?? capabilities?.platform === "win32";

  const handleInstallRuntime = async (runtime: ManagedRuntimeKind) => {
    setInstallingRuntime(runtime);
    try {
      await onInstallRuntime(runtime);
    } finally {
      setInstallingRuntime(null);
    }
  };

  const renderModelCard = (
    model: WhisperModelInfo,
    platformSupported: boolean,
    unsupportedTitle: string,
  ) => {
    const isDownloading = model.status === "downloading";
    const isInstalled = model.status === "installed";
    const pct = Math.min(
      100,
      Math.max(0, Math.round((model.progress ?? 0) * 100)),
    );

    const platformTag =
      model.family === "coreai-cohere"
        ? "macOS Apple Silicon"
        : model.family === "winml-onnx"
          ? `Windows 10/11 · ONNX ${model.onnxDtype?.toUpperCase() ?? "DirectML"}`
          : "macOS + Windows";

    return (
      <div
        key={model.id}
        className="flex flex-col gap-2 rounded-[8px] border border-white/[0.08] bg-[#181b24] p-3"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[12px] font-semibold text-[#f3f5f8]">
                {model.label}
              </span>
              {isInstalled && (
                <Badge variant="success">
                  <CheckCircle2 size={10} />
                  <span>Installed</span>
                </Badge>
              )}
              {isDownloading && (
                <Badge variant="accent">
                  <Loader2 size={10} className="animate-spin" />
                  <span className="tabular-nums">{pct}%</span>
                </Badge>
              )}
              {model.status === "error" && (
                <Badge variant="destructive">Error</Badge>
              )}
            </div>
            <p className="mt-1 text-[11px] leading-[1.4] text-[#a1aab8]">
              {model.description}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {isDownloading ? (
              <Button
                variant="secondary"
                size="xs"
                onClick={() => void onCancelDownload(model.id)}
              >
                <X size={12} />
                <span>Cancel</span>
              </Button>
            ) : isInstalled ? (
              <Button
                variant="destructive"
                size="xs"
                onClick={() => void onDeleteModel(model.id)}
                title={`Delete ${model.label}`}
              >
                <Trash2 size={12} />
                <span>Remove</span>
              </Button>
            ) : (
              <Button
                variant="primary"
                size="xs"
                disabled={!platformSupported}
                onClick={() => void onDownloadModel(model.id)}
                title={
                  platformSupported
                    ? `Download ${model.label}`
                    : unsupportedTitle
                }
              >
                <Download size={12} />
                <span>Download</span>
              </Button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[10px] text-[#6e7787] tabular-nums">
          <span>{formatBytes(model.sizeBytes)}</span>
          <span>·</span>
          <span>{model.languages}</span>
          <span>·</span>
          <span>{platformTag}</span>
        </div>

        {isDownloading && (
          <div className="flex flex-col gap-1 pt-0.5">
            <Progress value={pct} />
            <div className="flex items-center justify-between text-[10px] text-[#a1aab8] tabular-nums">
              <span>
                {formatBytes(model.downloadedBytes ?? 0)} /{" "}
                {formatBytes(model.sizeBytes)}
              </span>
              <span>{pct}%</span>
            </div>
          </div>
        )}

        {model.status === "error" && model.error && (
          <div className="flex items-start gap-1.5 rounded-[5px] border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-200">
            <AlertCircle size={13} className="mt-0.5 shrink-0" />
            <span className="break-words">{model.error}</span>
          </div>
        )}
      </div>
    );
  };

  const coreAiSection = (
    <section key="coreai" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Sparkles size={14} className="text-[#22d3ee]" />
          <h3 className="text-[12px] font-semibold text-[#f3f5f8]">
            Apple Core AI (Cohere 2.0)
          </h3>
          <Badge variant={isMacArm ? "accent" : "default"}>
            macOS Apple Silicon
          </Badge>
        </div>

        {capabilities?.coreAiRuntimeInstalled ? (
          <Badge variant="success">cohere-transcribe ready</Badge>
        ) : (
          <Button
            variant="secondary"
            size="xs"
            disabled={!isMacArm || installingRuntime !== null}
            onClick={() => void handleInstallRuntime("cohere-transcribe")}
          >
            {installingRuntime === "cohere-transcribe" ? (
              <Loader2 size={11} className="animate-spin" />
            ) : (
              <Wrench size={11} />
            )}
            <span>
              {installingRuntime === "cohere-transcribe"
                ? "Building runtime..."
                : "Install runtime"}
            </span>
          </Button>
        )}
      </div>

      {capabilities?.coreAiNote && (
        <p className="text-[11px] text-[#6e7787]">{capabilities.coreAiNote}</p>
      )}

      <div className="flex flex-col gap-2">
        {coreAiModels.map((model) =>
          renderModelCard(model, isMacArm, "Requires macOS Apple Silicon"),
        )}
      </div>
    </section>
  );

  const winMlProviders = capabilities?.winMlExecutionProviders ?? [];
  const winMlSection = (
    <section key="winml" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Monitor size={14} className="text-[#22d3ee]" />
          <h3 className="text-[12px] font-semibold text-[#f3f5f8]">
            Windows ML (DirectML GPU/NPU)
          </h3>
          <Badge variant={isWin32 ? "accent" : "default"}>
            Windows 10/11 · DirectML GPU/NPU
          </Badge>
        </div>

        {capabilities?.winMlRuntimeInstalled ? (
          <Badge variant="success">
            {winMlProviders[0] || "winml-transcribe ready"}
          </Badge>
        ) : (
          <Button
            variant="secondary"
            size="xs"
            disabled={!isWin32 || installingRuntime !== null}
            onClick={() => void handleInstallRuntime("winml-transcribe")}
            title={
              isWin32
                ? "Install on-demand ONNX Runtime DirectML runner"
                : "Windows ML DirectML requires Windows 10/11"
            }
          >
            {installingRuntime === "winml-transcribe" ? (
              <Loader2 size={11} className="animate-spin" />
            ) : (
              <Wrench size={11} />
            )}
            <span>
              {installingRuntime === "winml-transcribe"
                ? "Installing DirectML..."
                : "Install runtime"}
            </span>
          </Button>
        )}
      </div>

      {winMlProviders.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {winMlProviders.map((ep) => (
            <Badge key={ep} variant="default">
              {ep}
            </Badge>
          ))}
        </div>
      )}

      {capabilities?.winMlNote && (
        <p className="text-[11px] text-[#6e7787]">{capabilities.winMlNote}</p>
      )}

      <div className="flex flex-col gap-2">
        {winMlModels.map((model) =>
          renderModelCard(
            model,
            isWin32,
            "Requires Windows 10/11 (DirectML GPU/NPU)",
          ),
        )}
      </div>
    </section>
  );

  const ggmlSection = (
    <section key="ggml" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Cpu size={14} className="text-[#a1aab8]" />
          <h3 className="text-[12px] font-semibold text-[#f3f5f8]">
            Local Whisper (GGML)
          </h3>
          <Badge variant="default">macOS + Windows</Badge>
        </div>

        {capabilities?.localWhisperAvailable ? (
          <Badge variant="success">
            {capabilities.localWhisperRuntime || "whisper-cli"} ready
          </Badge>
        ) : (
          <Button
            variant="secondary"
            size="xs"
            disabled={installingRuntime !== null}
            onClick={() => void handleInstallRuntime("whisper-cli")}
          >
            {installingRuntime === "whisper-cli" ? (
              <Loader2 size={11} className="animate-spin" />
            ) : (
              <Wrench size={11} />
            )}
            <span>
              {installingRuntime === "whisper-cli"
                ? "Installing..."
                : "Install whisper-cli"}
            </span>
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-2">
        {ggmlModels.map((model) => renderModelCard(model, true, ""))}
      </div>
    </section>
  );

  const orderedSections = isWin32
    ? [winMlSection, ggmlSection, coreAiSection]
    : [coreAiSection, winMlSection, ggmlSection];

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="w-[min(94vw,580px)]">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <HardDrive size={16} className="text-[#22d3ee]" />
            <div>
              <DialogTitle>Transcription models</DialogTitle>
              <DialogDescription className="text-[11px]">
                On-demand local models saved under plugin data. Zero native
                binaries shipped in the bundle.
              </DialogDescription>
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close model manager"
          >
            <X size={15} />
          </Button>
        </DialogHeader>

        <ScrollArea className="max-h-[74vh]">
          <div className="flex flex-col gap-4 p-4">
            {orderedSections.map((section, idx) => (
              <div key={idx} className="flex flex-col gap-4">
                {idx > 0 && <Separator />}
                {section}
              </div>
            ))}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
