import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Download,
  HardDrive,
  Loader2,
  Mic,
  Pencil,
  Search,
  Sparkles,
  Square,
  Subtitles,
  X,
} from "lucide-react";
import type {
  CaptionStylePreset,
  MediaAsset,
  TextAnimation,
  TranscriptionBackend,
  TranscriptionCapabilities,
  TranscriptRecord,
  TranscriptSegment,
  VideoProject,
  WhisperModelId,
  WhisperModelInfo,
} from "../../../shared/types";
import {
  CAPTION_PRESETS,
  createId,
  formatTimecode,
  type GenerateCaptionsOptions,
} from "../../../shared/timeline";
import {
  createLiveTranscriber,
  isWebSpeechSupported,
  type LiveTranscriber,
} from "../engine";
import type { TranscribeAssetOptions } from "../hooks/useEditorBridge";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Textarea } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface TranscriptPanelProps {
  project: VideoProject | null;
  currentTimeSec: number;
  models: WhisperModelInfo[];
  capabilities: TranscriptionCapabilities | null;
  extractAudioWav16k: (
    asset: MediaAsset,
    clipRange?: { startSec?: number; durationSec?: number },
  ) => Promise<Blob | null>;
  onOpenModelManager: () => void;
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
  onJumpToTime: (sec: number) => void;
  onSwitchToMediaTab: () => void;
}

const CAPTION_PRESET_KEYS: CaptionStylePreset[] = [
  "bold-pop",
  "pill",
  "neon",
  "minimal",
  "editorial",
  "subtitle",
];

const ANIMATION_OPTIONS: Array<{ value: TextAnimation; label: string }> = [
  { value: "pop", label: "Pop" },
  { value: "slide-up", label: "Slide up" },
  { value: "fade", label: "Fade" },
  { value: "bounce", label: "Bounce" },
  { value: "typewriter", label: "Typewriter" },
  { value: "none", label: "None" },
];

export function TranscriptPanel({
  project,
  currentTimeSec,
  models,
  capabilities,
  extractAudioWav16k,
  onOpenModelManager,
  onTranscribeAsset,
  onSaveTranscript,
  onUpdateTranscript,
  onGenerateCaptions,
  onJumpToTime,
  onSwitchToMediaTab,
}: TranscriptPanelProps) {
  const webSpeechAvailable = useMemo(() => isWebSpeechSupported(), []);

  const audioVideoAssets = useMemo(
    () =>
      (project?.assets ?? []).filter(
        (a) =>
          a.kind === "audio" || (a.kind === "video" && a.hasAudio !== false),
      ),
    [project?.assets],
  );

  const [selectedAssetId, setSelectedAssetId] = useState<string>("");
  const [backend, setBackend] = useState<TranscriptionBackend>(
    capabilities?.recommendedBackend ??
      (webSpeechAvailable ? "web-speech" : "local-whisper"),
  );
  const [selectedModelId, setSelectedModelId] = useState<WhisperModelId>(
    "cohere-nano-coreai-lut",
  );
  const [statusPhase, setStatusPhase] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [isTranscribing, setIsTranscribing] = useState(false);

  // Live WebSpeech dictation state
  const [isDictating, setIsDictating] = useState(false);
  const [livePartial, setLivePartial] = useState("");
  const [dictatedSegments, setDictatedSegments] = useState<TranscriptSegment[]>(
    [],
  );
  const transcriberRef = useRef<LiveTranscriber | null>(null);
  const dictatedSegmentsRef = useRef<TranscriptSegment[]>([]);
  dictatedSegmentsRef.current = dictatedSegments;

  // Stored transcript viewer & caption generation state
  const [activeTranscriptId, setActiveTranscriptId] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [editingSegId, setEditingSegId] = useState<string | null>(null);
  const [editingSegText, setEditingSegText] = useState("");
  const [captionPreset, setCaptionPreset] =
    useState<CaptionStylePreset>("bold-pop");
  const [captionAnim, setCaptionAnim] = useState<TextAnimation>("pop");
  const [replaceExisting, setReplaceExisting] = useState(true);
  const [karaokeMode, setKaraokeMode] = useState(true);
  const [isGeneratingCaptions, setIsGeneratingCaptions] = useState(false);

  // Keep selected asset & active transcript synced cleanly.
  useEffect(() => {
    if (
      audioVideoAssets.length > 0 &&
      !audioVideoAssets.some((a) => a.id === selectedAssetId)
    ) {
      setSelectedAssetId(audioVideoAssets[0].id);
    } else if (audioVideoAssets.length === 0) {
      setSelectedAssetId("");
    }
  }, [audioVideoAssets, selectedAssetId]);

  useEffect(() => {
    if (capabilities?.recommendedBackend) {
      setBackend((prev) => {
        if (prev === "web-speech" && !webSpeechAvailable) {
          return capabilities.recommendedBackend;
        }
        return prev;
      });
    }
  }, [capabilities?.recommendedBackend, webSpeechAvailable]);

  const familyModels = useMemo(() => {
    if (backend === "coreai-cohere") {
      return models.filter((m) => m.family === "coreai-cohere");
    }
    if (backend === "winml-onnx") {
      return models.filter((m) => m.family === "winml-onnx");
    }
    if (backend === "local-whisper") {
      return models.filter((m) => m.family === "whisper-ggml");
    }
    return [];
  }, [models, backend]);

  useEffect(() => {
    if (familyModels.length === 0) return;
    if (!familyModels.some((m) => m.id === selectedModelId)) {
      const installed = familyModels.find((m) => m.status === "installed");
      setSelectedModelId((installed ?? familyModels[0]).id);
    }
  }, [familyModels, selectedModelId]);

  const transcripts = project?.transcripts ?? [];
  useEffect(() => {
    if (
      transcripts.length > 0 &&
      !transcripts.some((t) => t.id === activeTranscriptId)
    ) {
      setActiveTranscriptId(transcripts[0].id);
    } else if (transcripts.length === 0) {
      setActiveTranscriptId("");
    }
  }, [transcripts, activeTranscriptId]);

  useEffect(() => {
    return () => {
      transcriberRef.current?.abort();
      transcriberRef.current = null;
    };
  }, []);

  const downloadingModel = models.find((m) => m.status === "downloading");
  const activeTranscript =
    transcripts.find((t) => t.id === activeTranscriptId) ??
    transcripts[0] ??
    null;

  const filteredSegments = useMemo(() => {
    if (!activeTranscript) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return activeTranscript.segments;
    return activeTranscript.segments.filter((seg) =>
      seg.text.toLowerCase().includes(q),
    );
  }, [activeTranscript, searchQuery]);

  const handleRunTranscribe = async () => {
    if (!project) return;
    const asset = audioVideoAssets.find((a) => a.id === selectedAssetId);
    if (!asset) {
      setLocalError("Import a video or audio file first.");
      return;
    }

    setLocalError(null);
    setIsTranscribing(true);

    try {
      let wavBlob: Blob | null = null;
      const needsWav =
        backend === "winml-onnx" ||
        backend === "local-whisper" ||
        backend === "native-os" ||
        (backend === "coreai-cohere" && !asset.filePath);

      if (needsWav) {
        setStatusPhase("Extracting 16 kHz audio...");
        wavBlob = await extractAudioWav16k(asset);
        if (!wavBlob && backend !== "coreai-cohere") {
          throw new Error(
            "Could not extract audio track from this file in browser.",
          );
        }
      }

      setStatusPhase("Transcribing audio...");
      const created = await onTranscribeAsset({
        assetId: asset.id,
        wavBlob,
        sourceName: asset.name,
        backend,
        modelId:
          backend === "coreai-cohere" ||
          backend === "winml-onnx" ||
          backend === "local-whisper"
            ? selectedModelId
            : undefined,
      });
      if (created?.id) {
        setActiveTranscriptId(created.id);
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : "Transcription failed",
      );
    } finally {
      setIsTranscribing(false);
      setStatusPhase(null);
    }
  };

  const handleToggleDictation = () => {
    if (!project) return;
    if (isDictating) {
      transcriberRef.current?.stop();
      return;
    }

    setLocalError(null);
    setLivePartial("");
    setDictatedSegments([]);
    dictatedSegmentsRef.current = [];

    const startTime = Math.max(0, currentTimeSec);
    const live = createLiveTranscriber({
      lang: "en-US",
      continuous: true,
      interimResults: true,
      baseTimeSec: startTime,
      onPartial: (text) => setLivePartial(text),
      onFinal: (evt) => {
        setLivePartial("");
        const seg: TranscriptSegment = {
          id: createId("seg"),
          startSec: evt.startSec,
          endSec: evt.endSec,
          text: evt.text,
          words: evt.words,
        };
        setDictatedSegments((prev) => {
          const next = [...prev, seg];
          dictatedSegmentsRef.current = next;
          return next;
        });
      },
      onError: (msg) => {
        setLocalError(msg);
      },
      onEnd: () => {
        setIsDictating(false);
        setLivePartial("");
        const captured = dictatedSegmentsRef.current;
        if (captured.length > 0 && project) {
          const fullText = captured.map((s) => s.text).join(" ").trim();
          const lastEnd = captured[captured.length - 1]?.endSec ?? startTime;
          const record: TranscriptRecord = {
            id: createId("tr"),
            projectId: project.id,
            sourceName: `Live dictation @ ${formatTimecode(startTime, project.fps)}`,
            language: "en",
            backend: "web-speech",
            durationSec: Math.max(0.2, lastEnd - startTime),
            text: fullText,
            segments: captured,
            createdAt: new Date().toISOString(),
          };
          void onSaveTranscript(record).then((saved) => {
            if (saved?.id) setActiveTranscriptId(saved.id);
          });
        }
      },
    });

    transcriberRef.current = live;
    setIsDictating(true);
    live.start(startTime);
  };

  const handleSaveSegmentEdit = async (segId: string) => {
    if (!activeTranscript) return;
    const trimmed = editingSegText.trim();
    if (!trimmed) {
      setEditingSegId(null);
      return;
    }
    const nextSegments = activeTranscript.segments.map((seg) => {
      if (seg.id !== segId) return seg;
      const tokens = trimmed.split(/\s+/).filter(Boolean);
      const totalDur = Math.max(0.1, seg.endSec - seg.startSec);
      const totalChars = Math.max(
        1,
        tokens.reduce((sum, t) => sum + t.length, 0),
      );
      let cursor = seg.startSec;
      const words = tokens.map((word, idx) => {
        const share = Math.max(1, word.length) / totalChars;
        const end =
          idx === tokens.length - 1
            ? seg.endSec
            : Math.min(seg.endSec, cursor + totalDur * share);
        const out = {
          word,
          startSec: Math.round(cursor * 1000) / 1000,
          endSec: Math.round(Math.max(cursor + 0.04, end) * 1000) / 1000,
        };
        cursor = out.endSec;
        return out;
      });
      return { ...seg, text: trimmed, words };
    });

    setEditingSegId(null);
    await onUpdateTranscript(activeTranscript.id, nextSegments);
  };

  const handleGenerateCaptionsClick = async () => {
    if (!activeTranscript || isGeneratingCaptions) return;
    setIsGeneratingCaptions(true);
    try {
      await onGenerateCaptions(activeTranscript.id, {
        preset: captionPreset,
        animation: captionAnim,
        replaceExisting,
        karaokeMode,
      });
    } finally {
      setIsGeneratingCaptions(false);
    }
  };

  const fps = project?.fps ?? 30;
  const selectedModel = familyModels.find((m) => m.id === selectedModelId);

  return (
    <div className="flex flex-col gap-3.5">
      {/* Inline downloading indicator */}
      {downloadingModel && (
        <div className="flex flex-col gap-1.5 rounded-[8px] border border-[#22d3ee]/30 bg-[#22d3ee]/10 p-2.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="truncate font-semibold text-[#f3f5f8]">
              Downloading {downloadingModel.label}
            </span>
            <span className="shrink-0 font-semibold text-[#22d3ee] tabular-nums">
              {Math.round((downloadingModel.progress ?? 0) * 100)}%
            </span>
          </div>
          <Progress value={Math.round((downloadingModel.progress ?? 0) * 100)} />
        </div>
      )}

      {/* Engine & Source setup */}
      <section className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[12px] font-semibold text-[#f3f5f8]">
            Auto-transcribe
          </h2>
          <Button variant="ghost" size="xs" onClick={onOpenModelManager}>
            <HardDrive size={12} />
            <span>Models</span>
          </Button>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-[#a1aab8]">Engine</span>
          <Select
            value={backend}
            onValueChange={(v) => {
              setBackend(v as TranscriptionBackend);
              setLocalError(null);
            }}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {capabilities?.coreAiAvailable && (
                <SelectItem value="coreai-cohere">
                  Apple Core AI (Cohere)
                  {capabilities.recommendedBackend === "coreai-cohere"
                    ? " · Recommended"
                    : ""}
                </SelectItem>
              )}
              {(capabilities?.winMlAvailable ||
                capabilities?.platform === "win32") && (
                <SelectItem value="winml-onnx">
                  Windows ML (DirectML GPU/NPU)
                  {capabilities?.recommendedBackend === "winml-onnx"
                    ? " · Recommended"
                    : ""}
                </SelectItem>
              )}
              {!capabilities?.winMlAvailable &&
                capabilities?.platform !== "win32" && (
                  <SelectItem value="winml-onnx">
                    Windows ML (DirectML · Win10/11)
                  </SelectItem>
                )}
              <SelectItem value="local-whisper">
                Local Whisper (GGML)
              </SelectItem>
              <SelectItem value="native-os">
                {capabilities?.nativeOsEngineName || "Native OS Speech"}
              </SelectItem>
              {webSpeechAvailable && (
                <SelectItem value="web-speech">Live Mic Dictation</SelectItem>
              )}
              {capabilities?.cloudApiConfigured && (
                <SelectItem value="openai-whisper">OpenAI Whisper</SelectItem>
              )}
            </SelectContent>
          </Select>
        </div>

        {familyModels.length > 0 && (
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[#a1aab8]">
                Model
              </span>
              {selectedModel && (
                <Badge
                  variant={
                    selectedModel.status === "installed" ? "success" : "default"
                  }
                >
                  {selectedModel.status === "installed"
                    ? "Ready"
                    : selectedModel.status === "downloading"
                      ? "Downloading"
                      : "Not installed"}
                </Badge>
              )}
            </div>
            <Select
              value={selectedModelId}
              onValueChange={(v) => setSelectedModelId(v as WhisperModelId)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {familyModels.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selectedModel && selectedModel.status !== "installed" && (
              <Button
                variant="secondary"
                size="xs"
                className="w-full"
                onClick={onOpenModelManager}
              >
                <Download size={12} />
                <span>Download model in Manager</span>
              </Button>
            )}
          </div>
        )}

        {backend === "web-speech" ? (
          <div className="flex flex-col gap-2">
            <Button
              variant={isDictating ? "destructive" : "primary"}
              size="sm"
              className="w-full"
              disabled={!project}
              onClick={handleToggleDictation}
            >
              {isDictating ? <Square size={12} /> : <Mic size={13} />}
              <span>
                {isDictating ? "Stop & save dictation" : "Start live dictation"}
              </span>
            </Button>
            {isDictating && (
              <div className="rounded-[6px] border border-[#22d3ee]/30 bg-[#181b24] p-2 text-[11px] text-[#a1aab8]">
                <span className="text-[#22d3ee]">Listening... </span>
                {livePartial ||
                  (dictatedSegments.length > 0
                    ? `${dictatedSegments.length} phrase(s) captured`
                    : "Speak into your microphone")}
              </div>
            )}
          </div>
        ) : audioVideoAssets.length === 0 ? (
          <div className="flex flex-col gap-2 rounded-[8px] border border-dashed border-white/15 bg-[#181b24] p-3 text-center">
            <p className="text-[11px] text-[#a1aab8]">
              Import a video or audio clip to transcribe speech into synced
              captions.
            </p>
            <Button
              variant="secondary"
              size="xs"
              className="mx-auto"
              onClick={onSwitchToMediaTab}
            >
              Go to Media
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-[#a1aab8]">
                Source media
              </span>
              <Select
                value={selectedAssetId}
                onValueChange={setSelectedAssetId}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Choose video or audio" />
                </SelectTrigger>
                <SelectContent>
                  {audioVideoAssets.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <Button
              variant="primary"
              size="sm"
              className="w-full"
              disabled={isTranscribing || !selectedAssetId || !project}
              onClick={() => void handleRunTranscribe()}
            >
              {isTranscribing ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <Sparkles size={13} />
              )}
              <span>{statusPhase || "Transcribe audio"}</span>
            </Button>
          </div>
        )}

        {localError && (
          <div className="flex items-start gap-1.5 rounded-[6px] border border-rose-500/35 bg-rose-500/12 p-2 text-[11px] text-rose-200">
            <AlertCircle size={13} className="mt-0.5 shrink-0" />
            <span className="break-words">{localError}</span>
          </div>
        )}
      </section>

      <Separator />

      {/* Stored Transcript Viewer & CapCut Caption Generator */}
      <section className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[12px] font-semibold text-[#f3f5f8]">
            Transcripts
          </h2>
          <span className="text-[11px] text-[#6e7787] tabular-nums">
            {transcripts.length}
          </span>
        </div>

        {transcripts.length === 0 ? (
          <p className="text-[12px] text-[#6e7787]">
            Transcribed speech with clickable word timestamps will appear here.
          </p>
        ) : (
          <>
            {transcripts.length > 1 && (
              <Select
                value={activeTranscript?.id ?? ""}
                onValueChange={setActiveTranscriptId}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {transcripts.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.sourceName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            {activeTranscript && (
              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-1 text-[10px] text-[#6e7787]">
                  <span className="truncate font-medium text-[#a1aab8]">
                    {activeTranscript.sourceName}
                  </span>
                  <Badge variant="default">{activeTranscript.backend}</Badge>
                </div>

                {/* Search transcript */}
                <div className="relative">
                  <Search
                    size={12}
                    className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-[#6e7787]"
                  />
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search words..."
                    className="pl-7"
                  />
                </div>

                {/* Segment & clickable word list */}
                <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto pr-0.5">
                  {filteredSegments.length === 0 ? (
                    <p className="py-2 text-center text-[11px] text-[#6e7787]">
                      No matching phrases.
                    </p>
                  ) : (
                    filteredSegments.map((seg) => {
                      const isEditing = editingSegId === seg.id;
                      const isActiveSeg =
                        currentTimeSec >= seg.startSec &&
                        currentTimeSec <= seg.endSec;

                      return (
                        <div
                          key={seg.id}
                          className={`flex flex-col gap-1.5 rounded-[6px] border p-2 ${
                            isActiveSeg
                              ? "border-[#22d3ee]/45 bg-[#22d3ee]/[0.07]"
                              : "border-white/[0.08] bg-[#181b24]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <button
                              type="button"
                              className="rounded-[3px] bg-[#22d3ee]/14 px-1.5 py-0.5 text-[10px] font-semibold text-[#22d3ee] tabular-nums hover:bg-[#22d3ee]/24"
                              onClick={() => onJumpToTime(seg.startSec)}
                            >
                              {formatTimecode(seg.startSec, fps)}
                            </button>
                            {!isEditing && (
                              <button
                                type="button"
                                className="rounded p-1 text-[#6e7787] hover:bg-[#202430] hover:text-[#f3f5f8]"
                                onClick={() => {
                                  setEditingSegId(seg.id);
                                  setEditingSegText(seg.text);
                                }}
                                title="Edit segment text"
                                aria-label="Edit segment text"
                              >
                                <Pencil size={11} />
                              </button>
                            )}
                          </div>

                          {isEditing ? (
                            <div className="flex flex-col gap-1.5">
                              <Textarea
                                value={editingSegText}
                                onChange={(e) => setEditingSegText(e.target.value)}
                                rows={2}
                                className="min-h-[46px]"
                              />
                              <div className="flex justify-end gap-1">
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => setEditingSegId(null)}
                                >
                                  <X size={11} />
                                  <span>Cancel</span>
                                </Button>
                                <Button
                                  variant="primary"
                                  size="xs"
                                  onClick={() => void handleSaveSegmentEdit(seg.id)}
                                >
                                  <Check size={11} />
                                  <span>Save</span>
                                </Button>
                              </div>
                            </div>
                          ) : seg.words.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {seg.words.map((w, idx) => {
                                const isWordActive =
                                  currentTimeSec >= w.startSec - 0.04 &&
                                  currentTimeSec <= w.endSec + 0.04;
                                return (
                                  <button
                                    key={`${seg.id}-w-${idx}`}
                                    type="button"
                                    onClick={() => onJumpToTime(w.startSec)}
                                    className={`rounded-[4px] px-1 py-0.5 text-[11px] leading-tight transition-colors duration-100 ${
                                      isWordActive
                                        ? "bg-[#22d3ee] font-semibold text-[#041318]"
                                        : "bg-white/[0.04] text-[#f3f5f8] hover:bg-[#22d3ee]/20 hover:text-[#22d3ee]"
                                    }`}
                                    title={`Jump to ${formatTimecode(w.startSec, fps)}`}
                                  >
                                    {w.word}
                                  </button>
                                );
                              })}
                            </div>
                          ) : (
                            <p className="text-[12px] text-[#a1aab8]">
                              {seg.text}
                            </p>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {/* CapCut Caption Generation */}
                <div className="flex flex-col gap-2 rounded-[8px] border border-white/[0.08] bg-[#181b24] p-2.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#f3f5f8]">
                    <Subtitles size={13} className="text-[#22d3ee]" />
                    <span>Generate CapCut captions</span>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5">
                    <Select
                      value={captionPreset}
                      onValueChange={(v) =>
                        setCaptionPreset(v as CaptionStylePreset)
                      }
                    >
                      <SelectTrigger className="h-6 text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {CAPTION_PRESET_KEYS.map((key) => (
                          <SelectItem key={key} value={key}>
                            {CAPTION_PRESETS[key].label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    <Select
                      value={captionAnim}
                      onValueChange={(v) => setCaptionAnim(v as TextAnimation)}
                    >
                      <SelectTrigger className="h-6 text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {ANIMATION_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <label className="flex cursor-pointer items-center justify-between text-[11px] text-[#a1aab8]">
                    <span>Word-by-word karaoke highlight</span>
                    <Switch
                      checked={karaokeMode}
                      onCheckedChange={setKaraokeMode}
                    />
                  </label>

                  <label className="flex cursor-pointer items-center justify-between text-[11px] text-[#a1aab8]">
                    <span>Replace existing captions</span>
                    <Switch
                      checked={replaceExisting}
                      onCheckedChange={setReplaceExisting}
                    />
                  </label>

                  <Button
                    variant="primary"
                    size="sm"
                    className="w-full"
                    disabled={isGeneratingCaptions}
                    onClick={() => void handleGenerateCaptionsClick()}
                  >
                    {isGeneratingCaptions ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <Sparkles size={12} />
                    )}
                    <span>Generate CapCut Captions</span>
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
