import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type {
  AspectRatio,
  CaptionStylePreset,
  EditOperation,
  EditorBridgePayload,
  EditorCapabilities,
  ExportRecord,
  ExportRequest,
  MediaAsset,
  ProjectSummary,
  SilenceRange,
  TextAnimation,
  TranscriptionBackend,
  TranscriptionCapabilities,
  TranscriptRecord,
  TranscriptSegment,
  VideoProject,
  WhisperModelId,
  WhisperModelInfo,
} from "../../../shared/types";
import type { ExportResult } from "../../../shared/engine";
import {
  applyEditOperations,
  createDefaultProject,
  createId,
  generateCaptionsFromTranscript as buildCaptionOpsFromTranscript,
  migrateProject,
  recalculateDuration,
  summarizeProject,
  WHISPER_MODEL_CATALOG,
  type GenerateCaptionsOptions,
} from "../../../shared/timeline";

export interface BridgeStatePayload extends EditorBridgePayload {
  canUndo?: boolean;
  canRedo?: boolean;
}

export type SyncMode = "connecting" | "live" | "connected" | "standalone";

export interface HostActionCapabilities {
  canCallServer: boolean;
  canSendMessage: boolean;
  canUpdateContext: boolean;
}

export interface SaveExportResponse {
  exportRecord: ExportRecord;
  project?: VideoProject;
}

export interface TranscribeAssetOptions {
  assetId?: string;
  clipId?: string;
  wavBlob?: Blob | null;
  sourceName: string;
  backend?: TranscriptionBackend;
  modelId?: WhisperModelId;
  language?: string;
  autoGenerateCaptions?: boolean;
  captionPreset?: CaptionStylePreset;
  captionAnimation?: TextAnimation;
  maxWordsPerCaption?: number;
}

const MAX_LOCAL_HISTORY = 40;
const CHUNK_SIZE_BYTES = 512 * 1024;

function createStandaloneModels(): WhisperModelInfo[] {
  return WHISPER_MODEL_CATALOG.map((m) => ({ ...m, platforms: [...m.platforms] }));
}

function createStandaloneTranscriptionCaps(): TranscriptionCapabilities {
  const ua =
    typeof navigator !== "undefined"
      ? `${navigator.platform || ""} ${navigator.userAgent || ""}`
      : "";
  const isMac = /mac/i.test(ua);
  const isWin = /win/i.test(ua);
  return {
    platform: isWin ? "win32" : isMac ? "darwin" : "linux",
    arch: isMac ? "arm64" : "x64",
    coreAiAvailable: isMac,
    coreAiRuntimeInstalled: false,
    coreAiNote: isMac
      ? "Connect via Antigravity MCP server to install cohere-transcribe and Core AI models."
      : "Apple Core AI requires macOS Apple Silicon.",
    winMlAvailable: isWin,
    winMlRuntimeInstalled: false,
    winMlExecutionProviders: isWin
      ? ["DirectML (D3D12 GPU/NPU)", "CPU"]
      : [],
    winMlNote: isWin
      ? "Connect via Antigravity MCP server to install Windows ML (ONNX Runtime DirectML)."
      : "Windows ML DirectML acceleration requires Windows 10/11 (x64 or ARM64).",
    nativeOsAvailable: false,
    nativeOsEngineName: isWin ? "Windows Speech" : "Apple Speech",
    nativeOsNote: "Available when running inside Antigravity MCP server.",
    localWhisperAvailable: false,
    localWhisperRuntime: "whisper-cli",
    cloudApiConfigured: false,
    recommendedBackend: "web-speech",
  };
}

function arrayBufferToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function guessMediaKind(file: File): "video" | "audio" | "image" {
  const mime = (file.type || "").toLowerCase();
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("image/")) return "image";
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (["mp4", "mov", "webm", "m4v", "mkv", "avi"].includes(ext)) return "video";
  if (["mp3", "wav", "m4a", "aac", "ogg", "flac"].includes(ext)) return "audio";
  return "image";
}

function isBridgePayload(value: unknown): value is BridgeStatePayload {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    Array.isArray(obj.projects) &&
    typeof obj.mediaBaseUrl === "string" &&
    typeof obj.mediaToken === "string"
  );
}

function extractStructuredPayload(
  result: unknown,
): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const res = result as Record<string, unknown>;
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent as Record<string, unknown>;
  }
  return null;
}

function extractToolErrorMessage(result: unknown, fallback: string): string {
  if (!result || typeof result !== "object") return fallback;
  const res = result as { content?: Array<{ type?: string; text?: string }> };
  const textBlock = res.content?.find(
    (c) => c.type === "text" && typeof c.text === "string",
  );
  return textBlock?.text?.trim() || fallback;
}

export function useEditorBridge() {
  const isStandaloneFrame =
    typeof window !== "undefined" && window.parent === window;

  const [mediaBaseUrl, setMediaBaseUrl] = useState("");
  const [mediaToken, setMediaToken] = useState("");
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProject, setActiveProject] = useState<VideoProject | null>(null);
  const [capabilities, setCapabilities] = useState<EditorCapabilities>({
    ffmpegAvailable: false,
    platform: typeof navigator !== "undefined" ? navigator.platform : "web",
  });
  const [models, setModels] = useState<WhisperModelInfo[]>(createStandaloneModels);
  const [transcriptionCapabilities, setTranscriptionCapabilities] =
    useState<TranscriptionCapabilities | null>(
      isStandaloneFrame ? createStandaloneTranscriptionCaps() : null,
    );
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [syncMode, setSyncMode] = useState<SyncMode>(
    isStandaloneFrame ? "standalone" : "connecting",
  );
  const [isLoading, setIsLoading] = useState(!isStandaloneFrame);
  const [hasHydratedFullState, setHasHydratedFullState] =
    useState(isStandaloneFrame);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [incomingExportRequest, setIncomingExportRequest] =
    useState<ExportRequest | null>(null);

  const activeProjectRef = useRef<VideoProject | null>(null);
  activeProjectRef.current = activeProject;
  const mediaBaseUrlRef = useRef(mediaBaseUrl);
  mediaBaseUrlRef.current = mediaBaseUrl;
  const mediaTokenRef = useRef(mediaToken);
  mediaTokenRef.current = mediaToken;
  const isStandaloneRef = useRef(isStandaloneFrame);
  const localProjectsRef = useRef<Map<string, VideoProject>>(new Map());
  const localUndoRef = useRef<Map<string, VideoProject[]>>(new Map());
  const localRedoRef = useRef<Map<string, VideoProject[]>>(new Map());
  const localBlobUrlsRef = useRef<Map<string, string>>(new Map());
  const handledExportIdsRef = useRef<Set<string>>(new Set());
  const pendingOpsCountRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const hydratedFromServerRef = useRef(false);
  const fullMetadataProjectIdRef = useRef<string | null>(null);
  const fullHydrationRequestedForRef = useRef<string | null>(null);

  const showToast = useCallback((msg: string | null) => {
    setStatusMessage(msg);
  }, []);

  const syncStandaloneDerivedState = useCallback((proj: VideoProject) => {
    localProjectsRef.current.set(proj.id, proj);
    const list = Array.from(localProjectsRef.current.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(summarizeProject);
    setProjects(list);
    setActiveProject(proj);
    setCanUndo((localUndoRef.current.get(proj.id)?.length ?? 0) > 0);
    setCanRedo((localRedoRef.current.get(proj.id)?.length ?? 0) > 0);
  }, []);

  const hydrateStandaloneProject = useCallback(() => {
    isStandaloneRef.current = true;
    setSyncMode("standalone");
    setIsLoading(false);
    setHasHydratedFullState(true);
    setModels((prev) => (prev.length > 0 ? prev : createStandaloneModels()));
    setTranscriptionCapabilities((prev) => prev ?? createStandaloneTranscriptionCaps());
    if (localProjectsRef.current.size === 0) {
      const blank = createDefaultProject({
        name: "Untitled Project",
        aspectRatio: "9:16",
        fps: 30,
      });
      localProjectsRef.current.set(blank.id, blank);
      syncStandaloneDerivedState(blank);
    }
  }, [syncStandaloneDerivedState]);

  const applyBridgePayload = useCallback(
    (
      payload: BridgeStatePayload,
      opts?: { fromModelResult?: boolean },
    ) => {
      hydratedFromServerRef.current = true;
      isStandaloneRef.current = false;
      const isStrippedModelResult = Boolean(opts?.fromModelResult);
      const nextBase = payload.mediaBaseUrl || "";
      const nextToken = payload.mediaToken || "";
      const endpointChanged =
        nextBase !== mediaBaseUrlRef.current ||
        nextToken !== mediaTokenRef.current;
      mediaBaseUrlRef.current = nextBase;
      mediaTokenRef.current = nextToken;
      setMediaBaseUrl(nextBase);
      setMediaToken(nextToken);
      setProjects(payload.projects || []);
      setCapabilities(
        payload.capabilities ?? { ffmpegAvailable: false, platform: "web" },
      );
      if (Array.isArray(payload.models)) {
        setModels(payload.models);
      }
      if (payload.transcriptionCapabilities) {
        setTranscriptionCapabilities(payload.transcriptionCapabilities);
      }
      if (typeof payload.canUndo === "boolean") setCanUndo(payload.canUndo);
      if (typeof payload.canRedo === "boolean") setCanRedo(payload.canRedo);

      const incoming = payload.activeProject ?? null;
      if (incoming) {
        if (!isStrippedModelResult) {
          fullMetadataProjectIdRef.current = incoming.id;
          fullHydrationRequestedForRef.current = incoming.id;
          setHasHydratedFullState(true);
        } else if (
          incoming.assets.length === 0 ||
          fullMetadataProjectIdRef.current === incoming.id
        ) {
          setHasHydratedFullState(true);
        } else {
          setHasHydratedFullState(false);
        }

        const normalized = {
          ...incoming,
          transcripts: Array.isArray(incoming.transcripts)
            ? incoming.transcripts
            : [],
          markers: Array.isArray(incoming.markers) ? incoming.markers : [],
        };
        setActiveProject((prev) => {
          if (
            prev &&
            prev.id === normalized.id &&
            pendingOpsCountRef.current > 0 &&
            prev.revision > normalized.revision
          ) {
            return prev;
          }
          // Preserve already-hydrated thumbnails & waveforms when a compact
          // model-facing ontoolresult (e.g. open_editor) strips heavy fields.
          const mergedAssets =
            isStrippedModelResult && prev && prev.id === normalized.id
              ? normalized.assets.map((asset) => {
                  const prevAsset = prev.assets.find((a) => a.id === asset.id);
                  if (!prevAsset) return asset;
                  return {
                    ...asset,
                    thumbnailDataUrl:
                      asset.thumbnailDataUrl ?? prevAsset.thumbnailDataUrl,
                    waveform: asset.waveform ?? prevAsset.waveform,
                  };
                })
              : normalized.assets;
          const mergedNormalized =
            mergedAssets === normalized.assets
              ? normalized
              : { ...normalized, assets: mergedAssets };

          // Avoid pointless object identity churn (e.g. from fallback polling)
          // when the server returned the exact same project snapshot and media endpoint.
          if (
            !endpointChanged &&
            prev &&
            prev.id === mergedNormalized.id &&
            prev.revision === mergedNormalized.revision &&
            prev.updatedAt === mergedNormalized.updatedAt &&
            prev.assets.length === mergedNormalized.assets.length &&
            prev.clips.length === mergedNormalized.clips.length &&
            prev.exports.length === mergedNormalized.exports.length &&
            prev.transcripts.length === mergedNormalized.transcripts.length &&
            prev.markers.length === mergedNormalized.markers.length &&
            (prev.pendingExport?.id ?? null) ===
              (mergedNormalized.pendingExport?.id ?? null) &&
            prev.assets.every(
              (a, idx) =>
                a.id === mergedNormalized.assets[idx]?.id &&
                a.thumbnailDataUrl ===
                  mergedNormalized.assets[idx]?.thumbnailDataUrl &&
                (a.waveform?.length ?? 0) ===
                  (mergedNormalized.assets[idx]?.waveform?.length ?? 0),
            )
          ) {
            return prev;
          }
          return mergedNormalized;
        });
        if (
          normalized.pendingExport &&
          !handledExportIdsRef.current.has(normalized.pendingExport.id)
        ) {
          handledExportIdsRef.current.add(normalized.pendingExport.id);
          setIncomingExportRequest(normalized.pendingExport);
        }
      } else {
        setActiveProject(null);
        setHasHydratedFullState(true);
      }

      setIsLoading(false);
      setErrorMessage(null);
    },
    [],
  );

  const { app, isConnected, error: appError } = useApp({
    appInfo: { name: "agy-video-plugin", version: "0.1.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = () => {
        if (!hydratedFromServerRef.current) {
          setIsLoading(true);
        }
      };

      createdApp.ontoolresult = (result) => {
        const structured = extractStructuredPayload(result);
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured, { fromModelResult: true });
        }
      };

      createdApp.onerror = (err) => {
        console.error("[Video Studio] MCP App error:", err);
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  const hostCaps: HostActionCapabilities = useMemo(() => {
    if (!isConnected || !app) {
      return {
        canCallServer: false,
        canSendMessage: false,
        canUpdateContext: false,
      };
    }
    const caps = app.getHostCapabilities();
    return {
      canCallServer: Boolean(caps?.serverTools),
      canSendMessage: Boolean(caps?.message),
      canUpdateContext: Boolean(caps?.updateModelContext),
    };
  }, [app, isConnected]);

  const callTool = useCallback(
    async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown> | null> => {
      if (!app || !hostCaps.canCallServer) return null;
      const result = await app.callServerTool({
        name,
        arguments: args,
      });
      if (result.isError) {
        throw new Error(extractToolErrorMessage(result, `Tool ${name} failed`));
      }
      return extractStructuredPayload(result);
    },
    [app, hostCaps.canCallServer],
  );

  const refreshState = useCallback(
    async (projectId?: string | null) => {
      if (isStandaloneRef.current) return;
      if (!app || !hostCaps.canCallServer) return;
      const seq = ++refreshSeqRef.current;
      try {
        const targetId =
          projectId === undefined
            ? activeProjectRef.current?.id
            : projectId || undefined;
        const structured = await callTool(
          "app_get_state",
          targetId ? { projectId: targetId } : {},
        );
        if (seq !== refreshSeqRef.current) return;
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
        }
      } catch (err) {
        if (seq !== refreshSeqRef.current) return;
        const msg =
          err instanceof Error ? err.message : "Failed to sync project state";
        setErrorMessage(msg);
      }
    },
    [app, hostCaps.canCallServer, callTool, applyBridgePayload],
  );

  const refreshModels = useCallback(async () => {
    if (isStandaloneRef.current) return;
    if (!app || !hostCaps.canCallServer) return;
    try {
      const structured = await callTool("app_list_models", {});
      if (structured) {
        if (Array.isArray(structured.models)) {
          setModels(structured.models as WhisperModelInfo[]);
        }
        if (
          structured.capabilities &&
          typeof structured.capabilities === "object"
        ) {
          setTranscriptionCapabilities(
            structured.capabilities as TranscriptionCapabilities,
          );
        } else if (
          structured.transcriptionCapabilities &&
          typeof structured.transcriptionCapabilities === "object"
        ) {
          setTranscriptionCapabilities(
            structured.transcriptionCapabilities as TranscriptionCapabilities,
          );
        }
      }
    } catch {
      // Keep existing model list on transient fetch error.
    }
  }, [app, hostCaps.canCallServer, callTool]);

  // Hydrate standalone project outside Antigravity iframe or if handshake times out.
  useEffect(() => {
    if (isStandaloneFrame) {
      hydrateStandaloneProject();
      return;
    }
    if (appError) {
      hydrateStandaloneProject();
      return;
    }
    if (!isConnected) {
      const timer = window.setTimeout(() => {
        if (!hydratedFromServerRef.current) {
          hydrateStandaloneProject();
        }
      }, 2800);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [isStandaloneFrame, appError, isConnected, hydrateStandaloneProject]);

  useEffect(() => {
    if (!isConnected || !hostCaps.canCallServer) return;
    isStandaloneRef.current = false;
    setSyncMode((prev) => (prev === "live" ? prev : "connected"));
    const curId = activeProject?.id ?? null;
    if (!hydratedFromServerRef.current) {
      void refreshState();
      return;
    }
    // Model-facing open_editor strips persisted thumbnails/waveforms to stay <1 MiB;
    // fetch full asset metadata once via app_get_state so the UI reuses disk cache
    // instead of re-probing large videos/audio files on every launch.
    if (
      curId &&
      !hasHydratedFullState &&
      fullHydrationRequestedForRef.current !== curId
    ) {
      fullHydrationRequestedForRef.current = curId;
      void refreshState(curId);
    }
  }, [
    isConnected,
    hostCaps.canCallServer,
    refreshState,
    activeProject?.id,
    hasHydratedFullState,
  ]);

  const refreshStateRef = useRef(refreshState);
  refreshStateRef.current = refreshState;
  const refreshModelsRef = useRef(refreshModels);
  refreshModelsRef.current = refreshModels;

  // Live SSE sync (projects, edits, exports, model downloads, transcripts) with
  // automatic reconnect when EventSource closes after transient disconnects.
  useEffect(() => {
    if (!mediaBaseUrl || !mediaToken || isStandaloneRef.current) return;

    let es: EventSource | null = null;
    let pollTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let reconnectDelayMs = 1500;
    let disposed = false;

    const startFallbackPolling = () => {
      if (pollTimer !== null || disposed) return;
      pollTimer = window.setInterval(() => {
        if (!disposed && pendingOpsCountRef.current === 0) {
          void refreshStateRef.current();
        }
      }, 5000);
    };

    const stopFallbackPolling = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer !== null) return;
      const delay = reconnectDelayMs;
      reconnectDelayMs = Math.min(12000, Math.round(reconnectDelayMs * 1.8));
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed) {
          connectSse();
        }
      }, delay);
    };

    const connectSse = () => {
      if (disposed) return;
      if (es) {
        es.close();
        es = null;
      }

      try {
        const url = `${mediaBaseUrl}/events?token=${encodeURIComponent(mediaToken)}`;
        const source = new EventSource(url);
        es = source;

        source.onopen = () => {
          if (disposed || es !== source) return;
          reconnectDelayMs = 1500;
          setSyncMode("live");
          stopFallbackPolling();
        };

        source.addEventListener("project_updated", (evt) => {
          if (disposed || es !== source) return;
          try {
            const data = JSON.parse((evt as MessageEvent).data) as {
              projectId?: string;
              revision?: number;
            };
            const current = activeProjectRef.current;
            if (
              data.projectId &&
              current &&
              data.projectId === current.id &&
              typeof data.revision === "number" &&
              data.revision <= current.revision
            ) {
              return;
            }
            void refreshStateRef.current(data.projectId ?? current?.id);
          } catch {
            void refreshStateRef.current();
          }
        });

        source.addEventListener("projects_changed", (evt) => {
          if (disposed || es !== source) return;
          try {
            const data = JSON.parse((evt as MessageEvent).data) as {
              projectId?: string;
              deletedProjectId?: string;
            };
            if (data?.projectId) {
              void refreshStateRef.current(data.projectId);
            } else if (
              data?.deletedProjectId &&
              data.deletedProjectId === activeProjectRef.current?.id
            ) {
              void refreshStateRef.current(null);
            } else {
              void refreshStateRef.current();
            }
          } catch {
            void refreshStateRef.current();
          }
        });

        source.addEventListener("transcript_updated", (evt) => {
          if (disposed || es !== source) return;
          try {
            const data = JSON.parse((evt as MessageEvent).data) as {
              projectId?: string;
            };
            void refreshStateRef.current(
              data.projectId ?? activeProjectRef.current?.id,
            );
          } catch {
            void refreshStateRef.current();
          }
        });

        source.addEventListener("model_download_progress", (evt) => {
          if (disposed || es !== source) return;
          try {
            const data = JSON.parse((evt as MessageEvent).data) as {
              modelId?: WhisperModelId;
              id?: WhisperModelId;
              status?: WhisperModelInfo["status"];
              progress?: number;
              downloadedBytes?: number;
              totalBytes?: number;
              sizeBytes?: number;
              localPath?: string;
              error?: string;
              model?: WhisperModelInfo;
            };
            const incomingId = data.model?.id ?? data.modelId ?? data.id;
            if (!incomingId) return;
            setModels((prev) =>
              prev.map((m) => {
                if (m.id !== incomingId) return m;
                if (data.model) return { ...m, ...data.model };
                return {
                  ...m,
                  ...(data.status ? { status: data.status } : {}),
                  ...(typeof data.progress === "number"
                    ? { progress: data.progress }
                    : {}),
                  ...(typeof data.downloadedBytes === "number"
                    ? { downloadedBytes: data.downloadedBytes }
                    : {}),
                  ...(typeof data.totalBytes === "number" && data.totalBytes > 0
                    ? { sizeBytes: data.totalBytes }
                    : typeof data.sizeBytes === "number" && data.sizeBytes > 0
                      ? { sizeBytes: data.sizeBytes }
                      : {}),
                  ...(data.localPath !== undefined
                    ? { localPath: data.localPath }
                    : {}),
                  error: data.error,
                };
              }),
            );
          } catch {
            // Ignore malformed progress packet.
          }
        });

        source.addEventListener("models_updated", () => {
          if (!disposed && es === source) {
            void refreshModelsRef.current();
          }
        });

        source.addEventListener("export_requested", (evt) => {
          if (disposed || es !== source) return;
          try {
            const data = JSON.parse((evt as MessageEvent).data) as {
              projectId?: string;
              exportRequest?: ExportRequest;
            };
            const targetProjectId = data.projectId ?? activeProjectRef.current?.id;
            void refreshStateRef.current(targetProjectId).then(() => {
              if (
                !disposed &&
                data.exportRequest &&
                !handledExportIdsRef.current.has(data.exportRequest.id)
              ) {
                handledExportIdsRef.current.add(data.exportRequest.id);
                setIncomingExportRequest(data.exportRequest);
              }
            });
          } catch {
            void refreshStateRef.current();
          }
        });

        source.onerror = () => {
          if (disposed || es !== source) return;
          setSyncMode("connected");
          startFallbackPolling();
          // Browser does not auto-reconnect once EventSource reaches CLOSED.
          if (source.readyState === EventSource.CLOSED) {
            source.close();
            if (es === source) es = null;
            scheduleReconnect();
          }
        };

        if (source.readyState === EventSource.OPEN) {
          setSyncMode("live");
          stopFallbackPolling();
        }
      } catch {
        setSyncMode("connected");
        startFallbackPolling();
        scheduleReconnect();
      }
    };

    connectSse();

    return () => {
      disposed = true;
      stopFallbackPolling();
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      es?.close();
      es = null;
    };
  }, [mediaBaseUrl, mediaToken]);

  useEffect(() => {
    return () => {
      for (const url of localBlobUrlsRef.current.values()) {
        URL.revokeObjectURL(url);
      }
      localBlobUrlsRef.current.clear();
    };
  }, []);

  const pushLocalUndo = useCallback((snapshot: VideoProject) => {
    const stack = localUndoRef.current.get(snapshot.id) ?? [];
    stack.push(structuredClone(snapshot));
    if (stack.length > MAX_LOCAL_HISTORY) {
      stack.shift();
    }
    localUndoRef.current.set(snapshot.id, stack);
    localRedoRef.current.set(snapshot.id, []);
  }, []);

  // --- Project CRUD & Editing ---
  const selectProject = useCallback(
    async (projectId: string) => {
      setErrorMessage(null);
      if (isStandaloneRef.current) {
        const target = localProjectsRef.current.get(projectId);
        if (target) syncStandaloneDerivedState(target);
        return;
      }
      try {
        const structured = await callTool("app_select_project", { projectId });
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
        } else {
          await refreshState(projectId);
        }
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to switch project",
        );
      }
    },
    [callTool, applyBridgePayload, refreshState, syncStandaloneDerivedState],
  );

  const createProject = useCallback(
    async (opts?: {
      name?: string;
      aspectRatio?: AspectRatio;
      fps?: number;
    }) => {
      setErrorMessage(null);
      if (isStandaloneRef.current) {
        const created = createDefaultProject({
          name: opts?.name?.trim() || "Untitled Project",
          aspectRatio: opts?.aspectRatio ?? "9:16",
          fps: opts?.fps ?? 30,
        });
        syncStandaloneDerivedState(created);
        showToast(`Created "${created.name}"`);
        return created;
      }
      try {
        const structured = await callTool("app_create_project", {
          ...(opts?.name ? { name: opts.name } : {}),
          ...(opts?.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
          ...(opts?.fps ? { fps: opts.fps } : {}),
        });
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
          showToast(
            structured.activeProject
              ? `Created "${structured.activeProject.name}"`
              : "Created project",
          );
          return structured.activeProject;
        }
        await refreshState();
        return activeProjectRef.current;
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to create project",
        );
        return null;
      }
    },
    [callTool, applyBridgePayload, refreshState, syncStandaloneDerivedState, showToast],
  );

  const deleteProject = useCallback(
    async (projectId: string) => {
      setErrorMessage(null);
      if (isStandaloneRef.current) {
        localProjectsRef.current.delete(projectId);
        localUndoRef.current.delete(projectId);
        localRedoRef.current.delete(projectId);
        if (localProjectsRef.current.size === 0) {
          const fresh = createDefaultProject({ name: "Untitled Project" });
          localProjectsRef.current.set(fresh.id, fresh);
        }
        const next = Array.from(localProjectsRef.current.values())[0];
        syncStandaloneDerivedState(next);
        showToast("Deleted project");
        return;
      }
      try {
        const structured = await callTool("app_delete_project", { projectId });
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
        } else {
          await refreshState();
        }
        showToast("Deleted project");
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to delete project",
        );
      }
    },
    [callTool, applyBridgePayload, refreshState, syncStandaloneDerivedState, showToast],
  );

  const applyOperations = useCallback(
    async (
      operations: EditOperation[],
      summary?: string,
    ): Promise<{ project: VideoProject; createdClipIds: string[] } | null> => {
      const current = activeProjectRef.current;
      if (!current || operations.length === 0) return null;
      setErrorMessage(null);

      let optimisticResult: {
        project: VideoProject;
        createdClipIds: string[];
        summary: string;
      };
      try {
        optimisticResult = applyEditOperations(
          current,
          operations,
          "user",
          summary,
        );
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Invalid edit operation",
        );
        return null;
      }

      if (isStandaloneRef.current) {
        pushLocalUndo(current);
        syncStandaloneDerivedState(optimisticResult.project);
        return {
          project: optimisticResult.project,
          createdClipIds: optimisticResult.createdClipIds,
        };
      }

      setActiveProject(optimisticResult.project);
      pendingOpsCountRef.current += 1;

      try {
        const structured = await callTool("app_apply_operations", {
          projectId: current.id,
          operations,
          ...(summary ? { summary } : {}),
        });
        pendingOpsCountRef.current = Math.max(0, pendingOpsCountRef.current - 1);

        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
          const created = Array.isArray(
            (structured as Record<string, unknown>).createdClipIds,
          )
            ? ((structured as Record<string, unknown>).createdClipIds as string[])
            : optimisticResult.createdClipIds;
          return {
            project: structured.activeProject ?? optimisticResult.project,
            createdClipIds: created,
          };
        }
        return {
          project: optimisticResult.project,
          createdClipIds: optimisticResult.createdClipIds,
        };
      } catch (err) {
        pendingOpsCountRef.current = Math.max(0, pendingOpsCountRef.current - 1);
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to save edit",
        );
        void refreshState(current.id);
        return null;
      }
    },
    [
      callTool,
      applyBridgePayload,
      refreshState,
      pushLocalUndo,
      syncStandaloneDerivedState,
    ],
  );

  const saveProject = useCallback(
    async (project: VideoProject, summary?: string) => {
      const normalized: VideoProject = {
        ...project,
        durationSec: recalculateDuration(project),
        updatedAt: new Date().toISOString(),
      };
      if (isStandaloneRef.current) {
        if (activeProjectRef.current) pushLocalUndo(activeProjectRef.current);
        syncStandaloneDerivedState(normalized);
        return;
      }
      setActiveProject(normalized);
      pendingOpsCountRef.current += 1;
      try {
        const structured = await callTool("app_save_project", {
          project: normalized,
          ...(summary ? { summary } : {}),
        });
        pendingOpsCountRef.current = Math.max(0, pendingOpsCountRef.current - 1);
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
        }
      } catch (err) {
        pendingOpsCountRef.current = Math.max(0, pendingOpsCountRef.current - 1);
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to save project",
        );
      }
    },
    [callTool, applyBridgePayload, pushLocalUndo, syncStandaloneDerivedState],
  );

  const undo = useCallback(async () => {
    const current = activeProjectRef.current;
    if (!current) return;
    setErrorMessage(null);
    if (isStandaloneRef.current) {
      const undoStack = localUndoRef.current.get(current.id) ?? [];
      if (undoStack.length === 0) return;
      const previous = undoStack.pop()!;
      const redoStack = localRedoRef.current.get(current.id) ?? [];
      redoStack.push(structuredClone(current));
      localUndoRef.current.set(current.id, undoStack);
      localRedoRef.current.set(current.id, redoStack);
      syncStandaloneDerivedState(previous);
      showToast("Undid last edit");
      return;
    }
    try {
      const structured = await callTool("app_undo", { projectId: current.id });
      if (isBridgePayload(structured)) {
        applyBridgePayload(structured);
      } else {
        await refreshState(current.id);
      }
      showToast("Undid last edit");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Nothing to undo");
    }
  }, [callTool, applyBridgePayload, refreshState, syncStandaloneDerivedState, showToast]);

  const redo = useCallback(async () => {
    const current = activeProjectRef.current;
    if (!current) return;
    setErrorMessage(null);
    if (isStandaloneRef.current) {
      const redoStack = localRedoRef.current.get(current.id) ?? [];
      if (redoStack.length === 0) return;
      const next = redoStack.pop()!;
      const undoStack = localUndoRef.current.get(current.id) ?? [];
      undoStack.push(structuredClone(current));
      localUndoRef.current.set(current.id, undoStack);
      localRedoRef.current.set(current.id, redoStack);
      syncStandaloneDerivedState(next);
      showToast("Redid edit");
      return;
    }
    try {
      const structured = await callTool("app_redo", { projectId: current.id });
      if (isBridgePayload(structured)) {
        applyBridgePayload(structured);
      } else {
        await refreshState(current.id);
      }
      showToast("Redid edit");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Nothing to redo");
    }
  }, [callTool, applyBridgePayload, refreshState, syncStandaloneDerivedState, showToast]);

  // --- Model Management & Transcription ---
  const downloadModel = useCallback(
    async (modelId: WhisperModelId, installRuntime?: boolean) => {
      setErrorMessage(null);
      if (isStandaloneRef.current) {
        showToast("Model downloads require the Antigravity MCP server");
        return;
      }
      setModels((prev) =>
        prev.map((m) =>
          m.id === modelId
            ? { ...m, status: "downloading", progress: 0, error: undefined }
            : m,
        ),
      );
      try {
        const structured = await callTool("app_download_model", {
          modelId,
          ...(installRuntime !== undefined ? { installRuntime } : {}),
        });
        if (structured && Array.isArray(structured.models)) {
          setModels(structured.models as WhisperModelInfo[]);
        }
        showToast(`Downloading ${modelId}...`);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Failed to start model download";
        setErrorMessage(msg);
        await refreshModels();
      }
    },
    [callTool, refreshModels, showToast],
  );

  const cancelModelDownload = useCallback(
    async (modelId: WhisperModelId) => {
      if (isStandaloneRef.current) return;
      try {
        await callTool("app_cancel_model_download", { modelId });
        await refreshModels();
        showToast("Cancelled model download");
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to cancel download",
        );
      }
    },
    [callTool, refreshModels, showToast],
  );

  const deleteModel = useCallback(
    async (modelId: WhisperModelId) => {
      if (isStandaloneRef.current) return;
      try {
        const structured = await callTool("app_delete_model", { modelId });
        if (structured && Array.isArray(structured.models)) {
          setModels(structured.models as WhisperModelInfo[]);
        } else {
          await refreshModels();
        }
        showToast(`Deleted model ${modelId}`);
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to delete model",
        );
      }
    },
    [callTool, refreshModels, showToast],
  );

  const installRuntime = useCallback(
    async (
      runtime: "cohere-transcribe" | "winml-transcribe" | "whisper-cli",
    ): Promise<boolean> => {
      setErrorMessage(null);
      if (isStandaloneRef.current) {
        showToast("Runtime setup requires the Antigravity MCP server");
        return false;
      }
      try {
        showToast(`Setting up ${runtime}...`);
        const structured = await callTool("app_install_runtime", { runtime });
        if (structured) {
          if (Array.isArray(structured.models)) {
            setModels(structured.models as WhisperModelInfo[]);
          }
          if (
            structured.transcriptionCapabilities &&
            typeof structured.transcriptionCapabilities === "object"
          ) {
            setTranscriptionCapabilities(
              structured.transcriptionCapabilities as TranscriptionCapabilities,
            );
          } else if (
            structured.capabilities &&
            typeof structured.capabilities === "object"
          ) {
            setTranscriptionCapabilities(
              structured.capabilities as TranscriptionCapabilities,
            );
          }
          const msg =
            typeof structured.message === "string" ? structured.message : null;
          if (structured.installed === false) {
            if (msg) setErrorMessage(msg);
            return false;
          }
          showToast(msg || `${runtime} runtime ready`);
          return true;
        }
        await refreshModels();
        showToast(`${runtime} runtime ready`);
        return true;
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : `Failed to set up ${runtime}`,
        );
        return false;
      }
    },
    [callTool, refreshModels, showToast],
  );

  const transcribeAsset = useCallback(
    async (opts: TranscribeAssetOptions): Promise<TranscriptRecord | null> => {
      const current = activeProjectRef.current;
      if (!current) return null;
      setErrorMessage(null);

      if (isStandaloneRef.current) {
        throw new Error(
          "Server transcription requires Antigravity MCP server. Use Live Mic Dictation in standalone mode.",
        );
      }

      const meta = {
        ...(opts.assetId ? { assetId: opts.assetId } : {}),
        ...(opts.clipId ? { clipId: opts.clipId } : {}),
        sourceName: opts.sourceName,
        ...(opts.backend ? { backend: opts.backend } : {}),
        ...(opts.modelId ? { modelId: opts.modelId } : {}),
        ...(opts.language ? { language: opts.language } : {}),
        ...(opts.autoGenerateCaptions !== undefined
          ? { autoGenerateCaptions: opts.autoGenerateCaptions }
          : {}),
        ...(opts.captionPreset ? { captionPreset: opts.captionPreset } : {}),
        ...(opts.captionAnimation
          ? { captionAnimation: opts.captionAnimation }
          : {}),
        ...(opts.maxWordsPerCaption !== undefined
          ? { maxWordsPerCaption: opts.maxWordsPerCaption }
          : {}),
      };

      const base = mediaBaseUrlRef.current;
      const token = mediaTokenRef.current;

      // Primary path when browser extracted 16k WAV: zero-ffmpeg binary POST!
      if (opts.wavBlob && base && token) {
        const resp = await fetch(
          `${base}/transcribe/${encodeURIComponent(current.id)}`,
          {
            method: "POST",
            headers: {
              "X-Plugin-Token": token,
              "X-Transcribe-Meta": encodeURIComponent(JSON.stringify(meta)),
              "Content-Type": "audio/wav",
            },
            body: opts.wavBlob,
          },
        );
        if (!resp.ok) {
          let detail = `Transcription failed (${resp.status})`;
          try {
            const errJson = (await resp.json()) as { error?: string };
            if (errJson.error) detail = errJson.error;
          } catch {
            // Keep HTTP status detail.
          }
          throw new Error(detail);
        }
        const json = (await resp.json()) as {
          transcript?: TranscriptRecord;
          project?: VideoProject;
        };
        if (json.project) {
          setActiveProject(json.project);
        }
        await refreshState(current.id);
        showToast("Transcription complete");
        return json.transcript ?? null;
      }

      // Direct server-side asset transcription (Core AI native AVFoundation or WAV file).
      const structured = await callTool("app_transcribe_asset", {
        projectId: current.id,
        ...meta,
      });
      if (isBridgePayload(structured)) {
        applyBridgePayload(structured);
      } else {
        await refreshState(current.id);
      }
      showToast("Transcription complete");
      return (structured?.transcript as TranscriptRecord | undefined) ?? null;
    },
    [callTool, applyBridgePayload, refreshState, showToast],
  );

  const saveTranscript = useCallback(
    async (transcript: TranscriptRecord): Promise<TranscriptRecord | null> => {
      const current = activeProjectRef.current;
      if (!current) return null;
      setErrorMessage(null);

      if (isStandaloneRef.current) {
        pushLocalUndo(current);
        const existingIdx = current.transcripts.findIndex(
          (t) => t.id === transcript.id,
        );
        const nextTranscripts = [...current.transcripts];
        if (existingIdx >= 0) {
          nextTranscripts[existingIdx] = transcript;
        } else {
          nextTranscripts.unshift(transcript);
        }
        const next: VideoProject = {
          ...current,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
          transcripts: nextTranscripts,
          feed: [
            ...current.feed,
            {
              id: createId("evt"),
              timestamp: new Date().toISOString(),
              actor: "user",
              action: "save_transcript",
              summary: `Saved transcript for "${transcript.sourceName}"`,
            },
          ],
        };
        syncStandaloneDerivedState(next);
        showToast("Transcript saved");
        return transcript;
      }

      const structured = await callTool("app_save_transcript", {
        projectId: current.id,
        transcript,
      });
      if (isBridgePayload(structured)) {
        applyBridgePayload(structured);
      } else {
        await refreshState(current.id);
      }
      showToast("Transcript saved");
      return (structured?.transcript as TranscriptRecord | undefined) ?? transcript;
    },
    [callTool, applyBridgePayload, refreshState, pushLocalUndo, syncStandaloneDerivedState, showToast],
  );

  const updateTranscript = useCallback(
    async (transcriptId: string, segments: TranscriptSegment[]) => {
      const current = activeProjectRef.current;
      if (!current) return;
      setErrorMessage(null);

      if (isStandaloneRef.current) {
        pushLocalUndo(current);
        const nextTranscripts = current.transcripts.map((t) =>
          t.id === transcriptId
            ? {
                ...t,
                segments,
                text: segments
                  .map((s) => s.text.trim())
                  .filter(Boolean)
                  .join(" "),
              }
            : t,
        );
        syncStandaloneDerivedState({
          ...current,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
          transcripts: nextTranscripts,
        });
        showToast("Updated transcript");
        return;
      }

      try {
        const structured = await callTool("app_update_transcript", {
          projectId: current.id,
          transcriptId,
          segments,
        });
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
        } else {
          await refreshState(current.id);
        }
        showToast("Updated transcript");
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to update transcript",
        );
      }
    },
    [callTool, applyBridgePayload, refreshState, pushLocalUndo, syncStandaloneDerivedState, showToast],
  );

  const detectSilencesServer = useCallback(
    async (opts: {
      assetId?: string;
      clipId?: string;
      thresholdDb?: number;
      minSilenceSec?: number;
    }): Promise<SilenceRange[]> => {
      const current = activeProjectRef.current;
      if (!current || isStandaloneRef.current) return [];
      const structured = await callTool("app_detect_silences", {
        projectId: current.id,
        ...(opts.assetId ? { assetId: opts.assetId } : {}),
        ...(opts.clipId ? { clipId: opts.clipId } : {}),
        ...(opts.thresholdDb !== undefined
          ? { thresholdDb: opts.thresholdDb }
          : {}),
        ...(opts.minSilenceSec !== undefined
          ? { minSilenceSec: opts.minSilenceSec }
          : {}),
      });
      if (structured && Array.isArray(structured.silences)) {
        return structured.silences as SilenceRange[];
      }
      return [];
    },
    [callTool],
  );

  const generateCaptionsFromTranscript = useCallback(
    async (
      transcriptId: string,
      opts?: GenerateCaptionsOptions & { karaokeMode?: boolean },
    ) => {
      const current = activeProjectRef.current;
      if (!current) return 0;
      setErrorMessage(null);

      if (isStandaloneRef.current) {
        const transcript = current.transcripts.find((t) => t.id === transcriptId);
        if (!transcript) return 0;
        const ops = buildCaptionOpsFromTranscript(transcript, opts);
        if (ops.length === 0) return 0;
        if (opts?.karaokeMode !== undefined) {
          for (const op of ops) {
            if (op.op === "add_captions_batch") {
              op.captions = op.captions.map((c) => ({
                ...c,
                karaokeMode: opts.karaokeMode,
              }));
            }
          }
        }
        const res = await applyOperations(
          ops,
          `Generated captions from "${transcript.sourceName}"`,
        );
        const count = res?.createdClipIds.length ?? 0;
        showToast(`Generated ${count} synced caption${count === 1 ? "" : "s"}`);
        return count;
      }

      try {
        const structured = await callTool("app_generate_captions", {
          projectId: current.id,
          transcriptId,
          ...(opts?.trackId ? { trackId: opts.trackId } : {}),
          ...(opts?.offsetSec !== undefined ? { offsetSec: opts.offsetSec } : {}),
          ...(opts?.preset ? { preset: opts.preset } : {}),
          ...(opts?.animation ? { animation: opts.animation } : {}),
          ...(opts?.maxWordsPerCaption !== undefined
            ? { maxWordsPerCaption: opts.maxWordsPerCaption }
            : {}),
          ...(opts?.yPosition !== undefined ? { yPosition: opts.yPosition } : {}),
          ...(opts?.replaceExisting !== undefined
            ? { replaceExisting: opts.replaceExisting }
            : {}),
          ...(opts?.karaokeMode !== undefined
            ? { karaokeMode: opts.karaokeMode }
            : {}),
        });
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
        } else {
          await refreshState(current.id);
        }
        const createdIds = Array.isArray(structured?.createdClipIds)
          ? (structured.createdClipIds as string[])
          : [];
        const count = createdIds.length;
        showToast(
          count > 0
            ? `Generated ${count} synced caption${count === 1 ? "" : "s"}`
            : "Generated captions on timeline",
        );
        return count;
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to generate captions",
        );
        return 0;
      }
    },
    [callTool, applyBridgePayload, refreshState, applyOperations, showToast],
  );

  // --- Portable Project JSON Export / Import ---
  const exportProjectJson = useCallback(async (): Promise<string | null> => {
    const current = activeProjectRef.current;
    if (!current) return null;
    setErrorMessage(null);
    try {
      let jsonStr: string | null = null;
      if (!isStandaloneRef.current) {
        const structured = await callTool("app_export_project_json", {
          projectId: current.id,
        });
        if (typeof structured?.json === "string") {
          jsonStr = structured.json;
        } else if (structured?.bundle) {
          jsonStr = JSON.stringify(structured.bundle, null, 2);
        }
      }
      if (!jsonStr) {
        jsonStr = JSON.stringify(current, null, 2);
      }
      const blob = new Blob([jsonStr], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const slug =
        current.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "project";
      a.href = url;
      a.download = `${slug}.agyvideo.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Exported project JSON");
      return jsonStr;
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to export project JSON",
      );
      return null;
    }
  }, [callTool, showToast]);

  const importProjectJson = useCallback(
    async (json: string): Promise<VideoProject | null> => {
      setErrorMessage(null);
      if (isStandaloneRef.current) {
        try {
          const parsed = JSON.parse(json) as Record<string, unknown>;
          const candidate =
            parsed && typeof parsed === "object" && "project" in parsed
              ? parsed.project
              : parsed;
          const migrated = migrateProject(candidate);
          migrated.id = createId("proj");
          syncStandaloneDerivedState(migrated);
          showToast(`Imported "${migrated.name}"`);
          return migrated;
        } catch (err) {
          setErrorMessage(
            err instanceof Error ? err.message : "Invalid project JSON file",
          );
          return null;
        }
      }
      try {
        const structured = await callTool("app_import_project_json", { json });
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
          showToast(
            structured.activeProject
              ? `Imported "${structured.activeProject.name}"`
              : "Imported project",
          );
          return structured.activeProject;
        }
        await refreshState();
        return activeProjectRef.current;
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to import project JSON",
        );
        return null;
      }
    },
    [callTool, applyBridgePayload, refreshState, syncStandaloneDerivedState, showToast],
  );

  // --- Media Upload (HTTP primary + 512 KB chunked MCP fallback + standalone blob fallback) ---
  const uploadSingleFile = useCallback(
    async (projectId: string, file: File): Promise<MediaAsset | null> => {
      if (isStandaloneRef.current) {
        const assetId = createId("asset");
        const kind = guessMediaKind(file);
        const blobUrl = URL.createObjectURL(file);
        localBlobUrlsRef.current.set(assetId, blobUrl);

        let durationSec = kind === "image" ? 4 : 5;
        let width: number | undefined;
        let height: number | undefined;
        let thumbnailDataUrl: string | undefined;

        if (kind === "image") {
          thumbnailDataUrl = blobUrl;
        } else if (kind === "video" || kind === "audio") {
          try {
            const media = document.createElement(kind);
            media.preload = "metadata";
            media.src = blobUrl;
            await new Promise<void>((resolve) => {
              const done = () => resolve();
              media.onloadedmetadata = done;
              media.onerror = done;
              window.setTimeout(done, 2500);
            });
            if (Number.isFinite(media.duration) && media.duration > 0) {
              durationSec = Math.round(media.duration * 100) / 100;
            }
            if (kind === "video") {
              const vid = media as HTMLVideoElement;
              if (vid.videoWidth > 0) width = vid.videoWidth;
              if (vid.videoHeight > 0) height = vid.videoHeight;
            }
          } catch {
            // Keep sensible defaults.
          }
        }

        const asset: MediaAsset = {
          id: assetId,
          name: file.name,
          kind,
          mimeType: file.type || "application/octet-stream",
          sizeBytes: file.size,
          durationSec,
          width,
          height,
          hasAudio: kind !== "image",
          thumbnailDataUrl,
          createdAt: new Date().toISOString(),
          source: "uploaded",
        };

        const current = localProjectsRef.current.get(projectId);
        if (current) {
          pushLocalUndo(current);
          const next: VideoProject = {
            ...current,
            revision: current.revision + 1,
            updatedAt: new Date().toISOString(),
            assets: [...current.assets, asset],
            feed: [
              ...current.feed,
              {
                id: createId("evt"),
                timestamp: new Date().toISOString(),
                actor: "user",
                action: "upload_media",
                summary: `Uploaded ${kind} "${file.name}"`,
              },
            ],
          };
          syncStandaloneDerivedState(next);
        }
        return asset;
      }

      const base = mediaBaseUrlRef.current;
      const token = mediaTokenRef.current;

      if (base && token) {
        try {
          const resp = await fetch(
            `${base}/upload/${encodeURIComponent(projectId)}`,
            {
              method: "POST",
              headers: {
                "X-Plugin-Token": token,
                "X-File-Name": encodeURIComponent(file.name),
                "Content-Type": file.type || "application/octet-stream",
              },
              body: file,
            },
          );
          if (resp.ok) {
            const json = (await resp.json()) as {
              asset?: MediaAsset;
              project?: VideoProject;
            };
            if (json.project) {
              setActiveProject(json.project);
            }
            void refreshState(projectId);
            return json.asset ?? null;
          }
        } catch {
          // Fall through to chunked MCP upload.
        }
      }

      const buffer = new Uint8Array(await file.arrayBuffer());
      const totalChunks = Math.max(1, Math.ceil(buffer.length / CHUNK_SIZE_BYTES));
      const uploadId = createId("upl");
      let finalAsset: MediaAsset | null = null;

      for (let i = 0; i < totalChunks; i += 1) {
        const start = i * CHUNK_SIZE_BYTES;
        const end = Math.min(buffer.length, start + CHUNK_SIZE_BYTES);
        const chunkBytes = buffer.subarray(start, end);
        const structured = await callTool("app_save_upload_chunk", {
          projectId,
          uploadId,
          chunkIndex: i,
          totalChunks,
          dataBase64: arrayBufferToBase64(chunkBytes),
          fileName: file.name,
          mimeType: file.type || "application/octet-stream",
        });
        if (structured?.asset) {
          finalAsset = structured.asset as MediaAsset;
        }
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
        }
      }

      await refreshState(projectId);
      return finalAsset;
    },
    [callTool, applyBridgePayload, refreshState, pushLocalUndo, syncStandaloneDerivedState],
  );

  const uploadFiles = useCallback(
    async (files: FileList | File[]): Promise<MediaAsset[]> => {
      const current = activeProjectRef.current;
      if (!current) return [];
      const list = Array.from(files);
      if (list.length === 0) return [];
      setErrorMessage(null);
      const uploaded: MediaAsset[] = [];
      for (const file of list) {
        try {
          const asset = await uploadSingleFile(current.id, file);
          if (asset) uploaded.push(asset);
        } catch (err) {
          setErrorMessage(
            err instanceof Error
              ? err.message
              : `Failed to upload ${file.name}`,
          );
        }
      }
      if (uploaded.length > 0) {
        showToast(
          `Uploaded ${uploaded.length} file${uploaded.length === 1 ? "" : "s"}`,
        );
      }
      return uploaded;
    },
    [uploadSingleFile, showToast],
  );

  const importWorkspaceFiles = useCallback(
    async (directory?: string, filePaths?: string[]): Promise<number> => {
      const current = activeProjectRef.current;
      if (!current) return 0;
      setErrorMessage(null);
      if (isStandaloneRef.current) {
        showToast("Workspace scanning requires Antigravity MCP server");
        return 0;
      }
      try {
        const structured = await callTool("app_import_workspace_files", {
          projectId: current.id,
          ...(directory?.trim() ? { directory: directory.trim() } : {}),
          ...(filePaths && filePaths.length > 0 ? { filePaths } : {}),
        });
        let addedCount = 0;
        if (structured) {
          if (Array.isArray(structured.imported)) {
            addedCount = structured.imported.length;
          } else if (typeof structured.importedCount === "number") {
            addedCount = structured.importedCount;
          } else if (Array.isArray(structured.importedAssets)) {
            addedCount = structured.importedAssets.length;
          }
          if (isBridgePayload(structured)) {
            applyBridgePayload(structured);
          } else {
            await refreshState(current.id);
          }
        }
        showToast(
          addedCount > 0
            ? `Imported ${addedCount} workspace media file${addedCount === 1 ? "" : "s"}`
            : "Scanned workspace: no new media files found",
        );
        return addedCount;
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Workspace scan failed",
        );
        return 0;
      }
    },
    [callTool, applyBridgePayload, refreshState, showToast],
  );

  const updateAssetMetadata = useCallback(
    async (
      assetId: string,
      patch: Partial<
        Pick<
          MediaAsset,
          | "durationSec"
          | "width"
          | "height"
          | "hasAudio"
          | "thumbnailDataUrl"
          | "waveform"
        >
      >,
    ) => {
      const current = activeProjectRef.current;
      if (!current) return;

      setActiveProject((prev) => {
        if (!prev || prev.id !== current.id) return prev;
        const idx = prev.assets.findIndex((a) => a.id === assetId);
        if (idx === -1) return prev;
        const nextAssets = [...prev.assets];
        nextAssets[idx] = { ...nextAssets[idx], ...patch };
        return { ...prev, assets: nextAssets };
      });

      if (isStandaloneRef.current) {
        const proj = localProjectsRef.current.get(current.id);
        if (proj) {
          const idx = proj.assets.findIndex((a) => a.id === assetId);
          if (idx !== -1) {
            proj.assets[idx] = { ...proj.assets[idx], ...patch };
          }
        }
        return;
      }

      try {
        await callTool("app_update_asset_metadata", {
          projectId: current.id,
          assetId,
          ...patch,
        });
      } catch {
        // Non-critical metadata enrichment failure.
      }
    },
    [callTool],
  );

  const saveExportedVideo = useCallback(
    async (
      result: ExportResult,
      meta: { fileName: string; outputPath?: string },
    ): Promise<SaveExportResponse | null> => {
      const current = activeProjectRef.current;
      if (!current) return null;

      if (isStandaloneRef.current) {
        const record: ExportRecord = {
          id: createId("exp"),
          projectId: current.id,
          fileName: meta.fileName,
          filePath: meta.outputPath || `Downloads/${meta.fileName}`,
          format: result.format,
          width: result.width,
          height: result.height,
          fps: result.fps,
          durationSec: result.durationSec,
          sizeBytes: result.sizeBytes,
          createdAt: new Date().toISOString(),
          status: "completed",
        };
        const blobUrl = URL.createObjectURL(result.blob);
        localBlobUrlsRef.current.set(`export:${record.id}`, blobUrl);
        const next: VideoProject = {
          ...current,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
          pendingExport: null,
          exports: [record, ...current.exports],
          feed: [
            ...current.feed,
            {
              id: createId("evt"),
              timestamp: new Date().toISOString(),
              actor: "user",
              action: "export_video",
              summary: `Exported ${result.format.toUpperCase()} (${result.width}x${result.height})`,
            },
          ],
        };
        syncStandaloneDerivedState(next);
        return { exportRecord: record, project: next };
      }

      const exportMetaPayload = {
        fileName: meta.fileName,
        format: result.format,
        width: result.width,
        height: result.height,
        fps: result.fps,
        durationSec: result.durationSec,
        ...(meta.outputPath?.trim()
          ? { outputPath: meta.outputPath.trim() }
          : {}),
      };

      const base = mediaBaseUrlRef.current;
      const token = mediaTokenRef.current;

      if (base && token) {
        try {
          const resp = await fetch(
            `${base}/export/${encodeURIComponent(current.id)}`,
            {
              method: "POST",
              headers: {
                "X-Plugin-Token": token,
                "X-Export-Meta": encodeURIComponent(
                  JSON.stringify(exportMetaPayload),
                ),
                "Content-Type": result.mimeType || "application/octet-stream",
              },
              body: result.blob,
            },
          );
          if (resp.ok) {
            const json = (await resp.json()) as SaveExportResponse;
            if (json.project) {
              setActiveProject(json.project);
            }
            void refreshState(current.id);
            return json;
          }
        } catch {
          // Fall through to chunked MCP upload.
        }
      }

      const buffer = new Uint8Array(await result.blob.arrayBuffer());
      const totalChunks = Math.max(1, Math.ceil(buffer.length / CHUNK_SIZE_BYTES));
      const uploadId = createId("expupl");
      let savedRecord: ExportRecord | null = null;

      for (let i = 0; i < totalChunks; i += 1) {
        const start = i * CHUNK_SIZE_BYTES;
        const end = Math.min(buffer.length, start + CHUNK_SIZE_BYTES);
        const chunkBytes = buffer.subarray(start, end);
        const structured = await callTool("app_save_export_chunk", {
          projectId: current.id,
          uploadId,
          chunkIndex: i,
          totalChunks,
          dataBase64: arrayBufferToBase64(chunkBytes),
          meta: exportMetaPayload,
        });
        if (structured?.exportRecord) {
          savedRecord = structured.exportRecord as ExportRecord;
        }
        if (isBridgePayload(structured)) {
          applyBridgePayload(structured);
        }
      }

      await refreshState(current.id);
      return savedRecord ? { exportRecord: savedRecord } : null;
    },
    [callTool, applyBridgePayload, refreshState, syncStandaloneDerivedState],
  );

  const clearPendingExport = useCallback(
    async (exportRequestId?: string, error?: string) => {
      setIncomingExportRequest(null);
      const current = activeProjectRef.current;
      if (!current) return;
      if (isStandaloneRef.current) {
        syncStandaloneDerivedState({ ...current, pendingExport: null });
        return;
      }
      try {
        await callTool("app_clear_pending_export", {
          projectId: current.id,
          ...(exportRequestId ? { exportRequestId } : {}),
          ...(error ? { error } : {}),
        });
      } catch {
        // Ignore clear errors.
      }
    },
    [callTool, syncStandaloneDerivedState],
  );

  // --- URL Resolvers ---
  const resolveMediaUrl = useCallback((asset: MediaAsset): string | null => {
    if (isStandaloneRef.current) {
      return localBlobUrlsRef.current.get(asset.id) ?? null;
    }
    const proj = activeProjectRef.current;
    const base = mediaBaseUrlRef.current;
    const token = mediaTokenRef.current;
    if (!proj || !base || !token) return null;
    return `${base}/media/${encodeURIComponent(proj.id)}/${encodeURIComponent(asset.id)}?token=${encodeURIComponent(token)}`;
  }, []);

  const getExportDownloadUrl = useCallback((record: ExportRecord): string | null => {
    if (isStandaloneRef.current) {
      return localBlobUrlsRef.current.get(`export:${record.id}`) ?? null;
    }
    const base = mediaBaseUrlRef.current;
    const token = mediaTokenRef.current;
    if (!base || !token) return null;
    return `${base}/exports/${encodeURIComponent(record.projectId)}/${encodeURIComponent(record.id)}?token=${encodeURIComponent(token)}&download=1`;
  }, []);

  // --- Agent Co-Editing (strictly gated on hostCapabilities) ---
  const sendAgentMessage = useCallback(
    async (text: string): Promise<boolean> => {
      if (!app || !hostCaps.canSendMessage) return false;
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text }],
        });
        if (res.isError) {
          setErrorMessage("Host declined the agent message.");
          return false;
        }
        showToast("Sent instruction to agent");
        return true;
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to message agent",
        );
        return false;
      }
    },
    [app, hostCaps.canSendMessage, showToast],
  );

  const attachModelContext = useCallback(
    async (text: string, label: string): Promise<boolean> => {
      if (!app || !hostCaps.canUpdateContext) return false;
      try {
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text,
              _meta: {
                "com.google.antigravity/ui": { label },
              },
            } as { type: "text"; text: string },
          ],
        });
        showToast("Attached studio context to next message");
        return true;
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to attach context",
        );
        return false;
      }
    },
    [app, hostCaps.canUpdateContext, showToast],
  );

  return {
    mediaBaseUrl,
    mediaToken,
    projects,
    activeProject,
    capabilities,
    models,
    transcriptionCapabilities,
    canUndo,
    canRedo,
    syncMode,
    isLoading,
    hasHydratedFullState,
    statusMessage,
    errorMessage,
    hostCapabilities: hostCaps,
    incomingExportRequest,
    clearIncomingExportRequest: () => setIncomingExportRequest(null),
    clearError: () => setErrorMessage(null),
    showToast,
    refreshState,
    refreshModels,
    selectProject,
    createProject,
    deleteProject,
    applyOperations,
    saveProject,
    undo,
    redo,
    downloadModel,
    cancelModelDownload,
    deleteModel,
    installRuntime,
    detectSilencesServer,
    transcribeAsset,
    saveTranscript,
    updateTranscript,
    generateCaptionsFromTranscript,
    exportProjectJson,
    importProjectJson,
    uploadFiles,
    importWorkspaceFiles,
    updateAssetMetadata,
    saveExportedVideo,
    clearPendingExport,
    resolveMediaUrl,
    getExportDownloadUrl,
    sendAgentMessage,
    attachModelContext,
  };
}
