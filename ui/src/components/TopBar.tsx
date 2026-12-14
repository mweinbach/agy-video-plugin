import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Download,
  FileDown,
  FileUp,
  Film,
  Gauge,
  HardDrive,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  Redo2,
  Undo2,
  X,
} from "lucide-react";
import type {
  AspectRatio,
  ProjectSummary,
  VideoProject,
  WhisperModelInfo,
} from "../../../shared/types";
import type { PreviewQuality } from "../../../shared/engine";
import { ASPECT_PRESETS } from "../../../shared/timeline";
import type { SyncMode } from "../hooks/useEditorBridge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const ASPECT_RATIOS: AspectRatio[] = ["9:16", "16:9", "1:1", "4:5"];

const QUALITY_LABELS: Record<PreviewQuality, string> = {
  auto: "Auto",
  half: "1/2",
  full: "Full",
};

export interface TopBarProps {
  project: VideoProject | null;
  projects: ProjectSummary[];
  models: WhisperModelInfo[];
  previewQuality: PreviewQuality;
  canUndo: boolean;
  canRedo: boolean;
  syncMode: SyncMode;
  layoutMode: "wide" | "medium" | "compact";
  libraryOpen: boolean;
  inspectorOpen: boolean;
  hasPendingExport: boolean;
  onToggleLibrary: () => void;
  onToggleInspector: () => void;
  onSelectProject: (projectId: string) => void;
  onCreateProject: (opts: {
    name?: string;
    aspectRatio: AspectRatio;
    starterDemo: boolean;
  }) => void;
  onRenameProject: (name: string) => void;
  onChangeAspectRatio: (ratio: AspectRatio) => void;
  onChangePreviewQuality: (quality: PreviewQuality) => void;
  onExportProjectJson: () => void;
  onImportProjectJson: (jsonText: string) => void;
  onOpenModels: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onOpenExport: () => void;
}

export function TopBar({
  project,
  projects,
  models,
  previewQuality,
  canUndo,
  canRedo,
  syncMode,
  layoutMode,
  libraryOpen,
  inspectorOpen,
  hasPendingExport,
  onToggleLibrary,
  onToggleInspector,
  onSelectProject,
  onCreateProject,
  onRenameProject,
  onChangeAspectRatio,
  onChangePreviewQuality,
  onExportProjectJson,
  onImportProjectJson,
  onOpenModels,
  onUndo,
  onRedo,
  onOpenExport,
}: TopBarProps) {
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [newPopoverOpen, setNewPopoverOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newAspect, setNewAspect] = useState<AspectRatio>("9:16");
  const [newStarterDemo, setNewStarterDemo] = useState(false);

  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const importJsonInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isRenaming) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [isRenaming]);

  const startRename = () => {
    if (!project) return;
    setRenameDraft(project.name);
    setIsRenaming(true);
  };

  const commitRename = () => {
    const trimmed = renameDraft.trim();
    if (trimmed && project && trimmed !== project.name) {
      onRenameProject(trimmed);
    }
    setIsRenaming(false);
  };

  const handleCreateSubmit = (evt: React.FormEvent) => {
    evt.preventDefault();
    onCreateProject({
      name: newName.trim() || undefined,
      aspectRatio: newAspect,
      starterDemo: newStarterDemo,
    });
    setNewName("");
    setNewStarterDemo(false);
    setNewPopoverOpen(false);
  };

  const handleJsonImportChange = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const text = await file.text();
    onImportProjectJson(text);
  };

  const exportCount = project?.exports.length ?? 0;
  const isDownloadingModel = models.some((m) => m.status === "downloading");
  const installedModelCount = models.filter(
    (m) => m.status === "installed",
  ).length;
  const isCompact = layoutMode === "compact";

  const syncLabel =
    syncMode === "live"
      ? "Live sync"
      : syncMode === "connected"
        ? "Connected"
        : syncMode === "standalone"
          ? "Local demo"
          : "Connecting";

  const syncDotClass =
    syncMode === "live"
      ? "bg-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.65)]"
      : syncMode === "connected"
        ? "bg-[#22d3ee]"
        : syncMode === "standalone"
          ? "bg-amber-400"
          : "bg-[#6e7787]";

  return (
    <header
      className={cn(
        "z-20 flex h-[46px] shrink-0 items-center justify-between border-b border-white/[0.08] bg-[#12141b]",
        isCompact ? "gap-1 px-1.5" : "gap-2 px-2.5",
      )}
    >
      <input
        ref={importJsonInputRef}
        type="file"
        accept="application/json,.json,.agyvideo.json"
        hidden
        onChange={(e) => void handleJsonImportChange(e)}
      />

      {/* Left: Library toggle, Brand, Project Menu, New Project */}
      <div
        className={cn(
          "flex min-w-0 items-center",
          isCompact ? "flex-1 gap-1" : "flex-1 gap-1.5",
        )}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className={cn(
                isCompact && "h-6 w-6",
                libraryOpen &&
                  "border-[#22d3ee]/25 bg-[#22d3ee]/14 text-[#22d3ee]",
              )}
              onClick={onToggleLibrary}
              aria-label="Toggle library panel"
            >
              <PanelLeft size={15} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {libraryOpen ? "Hide library panel" : "Show library panel"}
          </TooltipContent>
        </Tooltip>

        {!isCompact && (
          <>
            <div className="inline-flex shrink-0 items-center gap-1.5 px-0.5 text-[14px] font-bold tracking-[-0.02em] text-[#22d3ee]">
              <Film size={15} />
              {layoutMode === "wide" && (
                <span className="text-[#f3f5f8]">Studio</span>
              )}
            </div>
            <Separator orientation="vertical" />
          </>
        )}

        {isRenaming ? (
          <div className="flex items-center gap-1">
            <Input
              ref={renameInputRef}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename();
                if (e.key === "Escape") setIsRenaming(false);
              }}
              className="h-7 w-36"
              aria-label="Project name"
            />
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onMouseDown={(e) => e.preventDefault()}
              onClick={commitRename}
              aria-label="Save name"
            >
              <Check size={13} />
            </Button>
          </div>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="secondary"
                size="sm"
                className={cn(
                  "min-w-0 justify-between gap-1 border-white/10 bg-[#181b24] font-medium",
                  isCompact
                    ? "h-6 max-w-[116px] flex-1 px-1.5 text-[11px]"
                    : "h-7 max-w-[190px] px-2 text-[12px]",
                )}
                aria-label="Project menu"
              >
                <span className="truncate">
                  {project?.name ?? "Loading..."}
                </span>
                <ChevronDown size={12} className="shrink-0 text-[#6e7787]" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuLabel>Switch project</DropdownMenuLabel>
              {projects.map((item) => (
                <DropdownMenuItem
                  key={item.id}
                  onSelect={() => onSelectProject(item.id)}
                  className={cn(
                    item.id === project?.id && "font-semibold text-[#22d3ee]",
                  )}
                >
                  <span className="flex-1 truncate">{item.name}</span>
                  <span className="text-[10px] text-[#6e7787] tabular-nums">
                    {item.aspectRatio}
                  </span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              {project && (
                <DropdownMenuItem onSelect={startRename}>
                  <Pencil size={12} />
                  <span>Rename project</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                disabled={!project}
                onSelect={onExportProjectJson}
              >
                <FileDown size={12} />
                <span>Export project JSON</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => importJsonInputRef.current?.click()}
              >
                <FileUp size={12} />
                <span>Import project JSON...</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        <Popover open={newPopoverOpen} onOpenChange={setNewPopoverOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size={isCompact ? "icon" : "sm"}
              className={cn(isCompact ? "h-6 w-6" : "h-7 px-2")}
              aria-label="New project"
              title="New project"
            >
              <Plus size={14} />
              {!isCompact && <span>New</span>}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start">
            <form className="flex flex-col gap-2.5" onSubmit={handleCreateSubmit}>
              <div className="flex items-center justify-between">
                <span className="text-[13px] font-semibold">New project</span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6"
                  onClick={() => setNewPopoverOpen(false)}
                  aria-label="Close"
                >
                  <X size={13} />
                </Button>
              </div>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-[#a1aab8]">
                  Name
                </span>
                <Input
                  placeholder="Summer Reel"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  autoFocus
                />
              </label>
              <div className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-[#a1aab8]">
                  Aspect ratio
                </span>
                <div className="flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5">
                  {ASPECT_RATIOS.map((ratio) => (
                    <button
                      key={ratio}
                      type="button"
                      className={cn(
                        "h-6 flex-1 rounded-[4px] text-[11px] font-medium transition-colors",
                        newAspect === ratio
                          ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                          : "text-[#a1aab8] hover:text-[#f3f5f8]",
                      )}
                      onClick={() => setNewAspect(ratio)}
                    >
                      {ratio}
                    </button>
                  ))}
                </div>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[#a1aab8]">
                <input
                  type="checkbox"
                  checked={newStarterDemo}
                  onChange={(e) => setNewStarterDemo(e.target.checked)}
                />
                <span>Include 8s starter demo reel</span>
              </label>
              <Button variant="primary" size="sm" type="submit" className="w-full">
                Create project
              </Button>
            </form>
          </PopoverContent>
        </Popover>
      </div>

      {/* Center: Aspect Ratio quick switcher */}
      <div className="flex shrink-0 items-center gap-1.5">
        {project &&
          (layoutMode === "wide" ? (
            <div
              className="inline-flex items-center gap-0.5 rounded-[5px] border border-white/[0.08] bg-[#181b24] p-0.5"
              role="group"
              aria-label="Aspect ratio"
            >
              {ASPECT_RATIOS.map((ratio) => (
                <Tooltip key={ratio}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={cn(
                        "h-6 rounded-[4px] px-2 text-[11px] font-medium tabular-nums transition-colors",
                        project.aspectRatio === ratio
                          ? "bg-[#262b3a] font-semibold text-[#22d3ee]"
                          : "text-[#a1aab8] hover:text-[#f3f5f8]",
                      )}
                      onClick={() => onChangeAspectRatio(ratio)}
                    >
                      {ratio}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {ASPECT_PRESETS[ratio].label} ({ASPECT_PRESETS[ratio].description})
                  </TooltipContent>
                </Tooltip>
              ))}
            </div>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="secondary"
                  size="xs"
                  className="gap-1 border-white/10 px-1.5 tabular-nums"
                  aria-label="Aspect ratio"
                >
                  <span>{project.aspectRatio}</span>
                  <ChevronDown size={11} className="text-[#6e7787]" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" className="min-w-[140px]">
                <DropdownMenuLabel>Aspect ratio</DropdownMenuLabel>
                {ASPECT_RATIOS.map((ratio) => (
                  <DropdownMenuItem
                    key={ratio}
                    onSelect={() => onChangeAspectRatio(ratio)}
                    className={cn(
                      project.aspectRatio === ratio &&
                        "font-semibold text-[#22d3ee]",
                    )}
                  >
                    <span className="tabular-nums">{ratio}</span>
                    <span className="ml-auto text-[10px] text-[#6e7787]">
                      {ASPECT_PRESETS[ratio].description.split(",")[0]}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ))}
      </div>

      {/* Right: Preview Quality, Models, Undo/Redo, Sync, Export, Inspector */}
      <div
        className={cn(
          "flex min-w-0 items-center justify-end",
          isCompact ? "shrink-0 gap-1" : "flex-1 gap-1.5",
        )}
      >
        {!isCompact && (
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="xs"
                    className="gap-1 px-1.5 text-[#a1aab8]"
                    aria-label="Preview quality"
                  >
                    <Gauge size={13} />
                    <span className="tabular-nums">
                      {QUALITY_LABELS[previewQuality]}
                    </span>
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>Preview render resolution</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="min-w-[152px]">
              <DropdownMenuLabel>Preview quality</DropdownMenuLabel>
              {(["auto", "half", "full"] as PreviewQuality[]).map((q) => (
                <DropdownMenuItem
                  key={q}
                  onSelect={() => onChangePreviewQuality(q)}
                  className={cn(
                    previewQuality === q && "font-semibold text-[#22d3ee]",
                  )}
                >
                  <span>
                    {q === "auto"
                      ? "Auto (adaptive)"
                      : q === "half"
                        ? "Half (1/2x fast)"
                        : "Full (1x sharp)"}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size={layoutMode === "wide" ? "xs" : "icon"}
              className={cn(
                "relative",
                isCompact && "h-6 w-6",
                isDownloadingModel && "text-[#22d3ee]",
              )}
              onClick={onOpenModels}
              aria-label="Transcription models"
            >
              <HardDrive size={14} />
              {layoutMode === "wide" && <span>Models</span>}
              {isDownloadingModel && (
                <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[#22d3ee]" />
              )}
              {!isDownloadingModel &&
                layoutMode === "wide" &&
                installedModelCount > 0 && (
                  <span className="text-[10px] text-[#22d3ee] tabular-nums">
                    {installedModelCount}
                  </span>
                )}
            </Button>
          </TooltipTrigger>
          <TooltipContent>Manage local Core AI & Whisper models</TooltipContent>
        </Tooltip>

        <div className="flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(isCompact && "h-6 w-6")}
                onClick={onUndo}
                disabled={!canUndo}
                aria-label="Undo"
              >
                <Undo2 size={14} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Undo (Cmd/Ctrl+Z)</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(isCompact && "h-6 w-6")}
                onClick={onRedo}
                disabled={!canRedo}
                aria-label="Redo"
              >
                <Redo2 size={14} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Redo (Cmd/Ctrl+Shift+Z)</TooltipContent>
          </Tooltip>
        </div>

        <Tooltip>
          <TooltipTrigger asChild>
            <div className="inline-flex items-center gap-1.5 px-1 text-[11px] text-[#a1aab8]">
              <span className={cn("h-[7px] w-[7px] rounded-full", syncDotClass)} />
              {layoutMode === "wide" && <span>{syncLabel}</span>}
            </div>
          </TooltipTrigger>
          <TooltipContent>Agent sync: {syncLabel}</TooltipContent>
        </Tooltip>

        <Button
          variant="primary"
          size={isCompact ? "xs" : "sm"}
          className={cn(
            isCompact ? "h-6.5 px-2 text-[11px]" : "h-[30px] px-3",
            hasPendingExport && "ring-2 ring-[#22d3ee]/50",
          )}
          onClick={onOpenExport}
          disabled={!project}
        >
          <Download size={13} />
          <span>Export</span>
          {exportCount > 0 && (
            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#041318]/25 px-1 text-[10px] font-bold tabular-nums">
              {exportCount}
            </span>
          )}
        </Button>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className={cn(
                isCompact && "h-6 w-6",
                inspectorOpen &&
                  "border-[#22d3ee]/25 bg-[#22d3ee]/14 text-[#22d3ee]",
              )}
              onClick={onToggleInspector}
              aria-label="Toggle inspector"
            >
              <PanelRight size={15} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {inspectorOpen ? "Hide inspector" : "Show inspector"}
          </TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
