# MCP Protocol, Loopback HTTP Media Server, and Live Sync

This guide documents the Node.js backend under `server/src/` and automated tests under `server/tests/`:

- [`server/src/index.ts`](../server/src/index.ts) — MCP server bootstrap, dynamic CSP UI resource, 20 model-callable tools, 25 app-only UI tools (45 total), and chunked fallback uploads.
- [`server/src/mediaHttp.ts`](../server/src/mediaHttp.ts) — Zero-dependency loopback HTTP server (`127.0.0.1:0`) for RFC 7233 byte-range media streaming, binary upload/export/transcription ingestion, project bundle export, and Server-Sent Events (SSE).
- [`server/src/modelManager.ts`](../server/src/modelManager.ts) — Pure-Node on-demand downloader for macOS Apple Silicon Core AI (`.aimodel`), Windows ML DirectML ONNX (`hfFiles`), and cross-platform Whisper GGML models, plus optional runtime installers (`cohere-transcribe`, `winml-transcribe`, `whisper-cli`).
- [`server/src/transcription.ts`](../server/src/transcription.ts) — 5-tier cross-platform transcription orchestrator (`coreai-cohere`, `winml-onnx`, `local-whisper`, `native-os`, `openai-whisper`) and word-level JSON parsers.
- [`server/src/audioAnalysis.ts`](../server/src/audioAnalysis.ts) — Pure-Node sliding-RMS WAV silence detector (`detectSilencesFromPcm`, `decodeWavPcmToMonoFloat32`, `detectSilencesInWavFile`) with optional `ffmpeg` fallback for compressed media.
- [`server/src/projectStore.ts`](../server/src/projectStore.ts) — Cross-platform atomic JSON persistence, v3 schema migration, corrupt-file backup recovery, undo/redo history stacks, transcript CRUD, portable bundles, and workspace media scanner.
- [`server/src/mediaProbe.ts`](../server/src/mediaProbe.ts) — Pure-Node binary container header inspector requiring no `ffmpeg`/`ffprobe`.
- [`server/tests/server.test.mjs`](../server/tests/server.test.mjs) — Automated `node:test` unit and stdio MCP integration suite (`npm test`, 14 tests across 8 suites).

See also [Architecture](./architecture.md), [Compositor & Export Engine](./compositor-and-export.md), [UI & Development Guide](./ui-and-development.md), and [Distribution Guide](./distribution.md).

---

## 1. Server Lifecycle & Dynamic CSP

`mcp_config.json` launches the bundled ESM server (`scripts/server.mjs`, built via `npm run build:server` targeting Node 20) over stdio:

```json
{
  "mcpServers": {
    "app": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/scripts/server.mjs", "--data-dir", "${PLUGIN_DATA}"]
    }
  }
}
```

### Startup Order (`server/src/index.ts`)

1. **Resolve data directory** via `parseDataDirArg(process.argv.slice(2))` (`--data-dir <dir>` or `--data-dir=<dir>`, falling back to `process.env.PLUGIN_DATA`, then `path.join(os.tmpdir(), "agy-video-plugin-data")`).
2. **Initialize `ProjectStore`** (`await store.init()`), sweeping abandoned `tmp/` scratch files, loading and migrating `project.json` files to `schemaVersion: 3` via `migrateProject()`, preserving corrupt backups cleanly, or seeding the 8-second 9:16 starter demo reel (`createStarterDemoProject()`).
3. **Create `ModelManager`** bound to `store.dataDir` with progress, model-update, and runtime-status callbacks wired to SSE broadcasts.
4. **Start `startMediaHttpServer(...)` BEFORE registering MCP resources or connecting stdio** so the ephemeral loopback origin (`http://127.0.0.1:<port>`) and per-process secret `token` are known immediately.
5. **Register the MCP App UI resource** (`ui://agy-video-plugin/app.html`) via `registerAppResource` with `RESOURCE_MIME_TYPE` (`text/html;profile=mcp-app`) and `_meta.ui`:
   ```ts
   const cspMeta = {
     resourceDomains: [mediaServer.origin],
     connectDomains: [mediaServer.origin],
   };
   ```
   `_meta.ui` (`prefersBorder: false`, `csp: cspMeta`) is set on **both** the resource registration metadata (`resources/list`) and every `resources/read` content item. Each `resources/read` re-reads `process.env.AGY_VIDEO_APP_HTML || path.resolve(__dirname, "../dist/index.html")` from disk so UI rebuilds appear immediately upon reopening the panel.
6. **Register all 45 tools & connect `StdioServerTransport`**.
7. **Clean shutdown**: `SIGINT`, `SIGTERM`, `process.stdin` `end`/`close`, and `transport.onclose` call an idempotent `cleanup()` that invokes `mediaServer.close()` to stop heartbeats, destroy SSE clients, and close open sockets.

> **Stdio Invariant**: `stdout` is reserved exclusively for JSON-RPC messages. Never call `console.log` inside `server/src/`; route all diagnostics to `console.error`.

### Model Payload Size Budget

Model-facing `CallToolResult` payloads are persisted in conversation history and must stay strictly under 1 MiB. `server/src/index.ts` uses `stripHeavyAssetFields(project)` (and `compactTranscriptForModel(tr)`) to omit `thumbnailDataUrl`, `waveform`, and per-segment `words[]` arrays on model-facing `open_editor`, `get_project`, `create_project`, and `transcribe_media` `structuredContent`, while app-only `app_get_state` returns the complete `VideoProject` including thumbnails, waveforms, and word-level timestamps for the UI.

---

## 2. Model-Callable MCP Tools (20 Tools)

All 20 model-callable tools return human-readable `content` text plus typed `structuredContent`, and wrap errors cleanly via `toolError(err)` (`{ isError: true, content: [{ type: "text", text: "Error: ..." }] }`). Tools with an optional `projectId` default to the active project via `store.getOrCreateActiveProject()`.

| Tool | Parameters | Returns (`structuredContent`) | SSE Broadcasts |
| :--- | :--- | :--- | :--- |
| `open_editor` | `{ projectId?: string }` *(all optional; registers UI `aux_pane` & `global` entrypoints titled `"Video Studio"` targeting `ui://agy-video-plugin/app.html`)* | `EditorBridgePayload` with heavy asset/word fields stripped (`mediaBaseUrl`, `mediaToken`, `projects`, `activeProject`, `capabilities`, `canUndo`, `canRedo`, `models`, `transcriptionCapabilities`) | None |
| `list_projects` | `{}` | `{ projects: ProjectSummary[] }` | None |
| `get_project` | `{ projectId?: string }` | `{ project: VideoProject, canUndo, canRedo }` (heavy fields stripped) | None |
| `create_project` | `{ name?: string, aspectRatio?: "9:16" \| "16:9" \| "1:1" \| "4:5", fps?: number (12–120), starterDemo?: boolean }` | `{ project: VideoProject, projects: ProjectSummary[] }` (heavy fields stripped) | `projects_changed`, `project_updated` |
| `delete_project` | `{ projectId: string }` | `{ deletedProjectId: string, projects: ProjectSummary[] }` | `projects_changed` |
| `scan_workspace_media` | `{ directory?: string, maxDepth?: number (0–8) }` *(defaults: `process.cwd()`, depth `3`, cap `100` files)* | `{ directory: string, count: number, files: ProbedMediaInfo[] }` | None |
| `import_media` | `{ projectId?: string, filePaths: string[] }` | `{ projectId, imported: MediaAsset[], skipped: { filePath, reason }[], projectSummary }` | `project_updated`, `projects_changed` |
| `apply_edit_plan` | `{ projectId?: string, summary?: string, operations: EditOperation[] }` *(validated by Zod `editOperationSchema` discriminated union on `op`)* | `{ projectId, revision, summary, createdClipIds, projectSummary, canUndo, canRedo }` | `project_updated`, `projects_changed` |
| `split_clip` | `{ projectId?: string, clipId: string, atSec: number }` | `{ projectId, revision, summary, createdClipId, projectSummary, canUndo, canRedo }` | `project_updated` |
| `detect_silences` | `{ projectId?, assetId?, clipId?, filePath?, thresholdDb? (-96..0), minSilenceSec? (0.05..30) }` | `{ projectId, assetId?, clipId?, count, totalSilenceSec, silences: SilenceRange[] }` | None |
| `auto_jump_cut` | `{ projectId?, clipId, thresholdDb?, minSilenceSec?, padSec? (0..1), ripple?, silences?: SilenceRange[] }` | `{ projectId, revision, removedSilences, trimmedSec, keptSegments, createdClipIds, summary, projectSummary, canUndo, canRedo }` | `project_updated`, `projects_changed` |
| `undo_edit` | `{ projectId?: string }` | `{ projectId, changed: boolean, revision, projectSummary, canUndo, canRedo }` | `project_updated` *(only when `changed` is true)* |
| `redo_edit` | `{ projectId?: string }` | `{ projectId, changed: boolean, revision, projectSummary, canUndo, canRedo }` | `project_updated` *(only when `changed` is true)* |
| `request_export` | `{ projectId?: string, format?: "mp4" \| "webm", quality?: "draft" \| "standard" \| "high", outputPath?: string }` | `{ projectId, exportRequest: ExportRequest }` | `export_requested`, `project_updated` |
| `list_exports` | `{ projectId?: string }` | `{ projectId, exports: ExportRecord[] }` | None |
| `list_transcription_models` | `{}` | `{ models: WhisperModelInfo[] (10 items), transcriptionCapabilities: TranscriptionCapabilities }` | None |
| `download_transcription_model` | `{ modelId: WhisperModelId, installRuntime?: boolean, waitForCompletion?: boolean }` | `{ model: WhisperModelInfo, transcriptionCapabilities }` | `model_download_progress`, `models_updated` |
| `delete_transcription_model` | `{ modelId: WhisperModelId }` | `{ deletedModelId: WhisperModelId, models: WhisperModelInfo[] }` | `models_updated` |
| `transcribe_media` | `{ projectId?, assetId?, clipId?, filePath?, backend?, modelId?, language?, autoGenerateCaptions?, captionPreset?, captionAnimation?, maxWordsPerCaption? }` | `{ projectId, transcript (compact), createdClipIds, projectSummary }` | `transcript_updated`, `project_updated`, `projects_changed` |
| `generate_captions_from_transcript` | `{ projectId?, transcriptId, trackId?, offsetSec?, preset?, animation?, maxWordsPerCaption?, yPosition?, replaceExisting?, karaokeMode? }` | `{ projectId, revision, createdClipIds, summary, projectSummary, canUndo, canRedo }` | `project_updated`, `projects_changed` |

### Supported `EditOperation` Variants (14 Ops in `editOperationSchema`)

`apply_edit_plan` and `app_apply_operations` share the exact Zod v4 `z.discriminatedUnion("op", ...)` matching `EditOperation` in `shared/types.ts`:

- `add_clip` — `{ op: "add_clip", clip: AddClipInput }` (supports v3 `keyframes`, `blendMode`, `mask`, `chromaKey`, `duckUnderSpeech`, `text.wordTimings`, `text.karaokeMode`)
- `update_clip` — `{ op: "update_clip", clipId, patch: UpdateClipPatch }` (`transitionIn`, `transitionOut`, `keyframes`, `mask`, `chromaKey` accept `null` to clear)
- `delete_clip` — `{ op: "delete_clip", clipId, ripple?: boolean }`
- `split_clip` — `{ op: "split_clip", clipId, atSec, newClipId?: string }` (slices clip keyframes cleanly across left/right halves)
- `add_track` / `update_track` / `delete_track`
- `set_canvas` / `rename_project`
- `add_captions_batch` — supports per-caption `wordTimings` and `karaokeMode`
- `add_marker` — `{ op: "add_marker", marker: { id?, timeSec, label, color } }`
- `delete_marker` — `{ op: "delete_marker", markerId }`
- `apply_motion_preset` — `{ op: "apply_motion_preset", clipId, preset: "ken-burns-in" | "ken-burns-out" | "pan-left" | "pan-right" | "punch-in" | "fade-reveal" }`
- `remove_silences` — `{ op: "remove_silences", clipId, silences: SilenceRange[], padSec?, ripple?, coordinateSpace?: "clip" | "source" }`

---

## 3. App-Only UI Bridge Tools (25 Tools)

Registered with `registerAppTool` and `_meta: { ui: { visibility: ["app"] } }` so they are hidden from the LLM and callable exclusively by the UI iframe via `app.callServerTool`. Bridge-returning tools include full `EditorBridgePayload` (`models`, `transcriptionCapabilities`, complete asset thumbnails/waveforms, markers, and word-level transcripts).

| Tool | Parameters | Returns (`structuredContent`) | SSE Broadcasts |
| :--- | :--- | :--- | :--- |
| `app_get_state` | `{ projectId?: string }` | Full `BridgeStatePayload` | None |
| `app_select_project` | `{ projectId: string }` | Full `BridgeStatePayload` | None |
| `app_create_project` | `{ name?: string, aspectRatio?: AspectRatio, fps?: number, starterDemo?: boolean }` | Full `BridgeStatePayload` | `projects_changed` |
| `app_delete_project` | `{ projectId: string }` | Full `BridgeStatePayload` *(auto-selects next project or seeds demo)* | `projects_changed` |
| `app_apply_operations` | `{ projectId: string, operations: EditOperation[], summary?: string }` | Full `BridgeStatePayload & { createdClipIds, summary }` | `project_updated`, `projects_changed` |
| `app_save_project` | `{ project: VideoProject, summary?: string }` | Full `BridgeStatePayload` | `project_updated`, `projects_changed` |
| `app_undo` / `app_redo` | `{ projectId: string }` | Full `BridgeStatePayload` | `project_updated` |
| `app_update_asset_metadata` | `{ projectId, assetId, durationSec?, width?, height?, hasAudio?, thumbnailDataUrl?, waveform? }` | `{ asset: MediaAsset, project: VideoProject }` | **None** *(prevents SSE reload feedback loops during playback)* |
| `app_import_workspace_files` | `{ projectId: string, directory?: string, filePaths?: string[] }` | Full `BridgeStatePayload & { imported, skipped, scannedCount }` | `project_updated`, `projects_changed` *(when `imported.length > 0`)* |
| `app_clear_pending_export` | `{ projectId: string, exportRequestId?: string, error?: string }` | Full `BridgeStatePayload` | `project_updated` |
| `app_save_upload_chunk` | `{ projectId, uploadId, chunkIndex, totalChunks (1–2048), dataBase64, fileName?, mimeType? }` | Interim: `{ complete: false, ... }` · Final: `{ complete: true, asset, project, ...BridgeStatePayload }` | On final chunk: `project_updated`, `projects_changed` |
| `app_save_export_chunk` | `{ projectId, uploadId, chunkIndex, totalChunks (1–2048), dataBase64, meta?: ExportMeta }` | Interim: `{ complete: false, ... }` · Final: `{ complete: true, exportRecord, project, ...BridgeStatePayload }` | On final chunk: `project_updated`, `projects_changed` |
| `app_list_models` | `{}` | `{ models: WhisperModelInfo[], transcriptionCapabilities }` | None |
| `app_download_model` | `{ modelId: WhisperModelId, installRuntime?: boolean }` | `{ model, models, transcriptionCapabilities }` *(async start; progress streams via SSE)* | `model_download_progress`, `models_updated` |
| `app_cancel_model_download` | `{ modelId: WhisperModelId }` | `{ model, models, transcriptionCapabilities }` | `model_download_progress`, `models_updated` |
| `app_delete_model` | `{ modelId: WhisperModelId }` | `{ deletedModelId, models, transcriptionCapabilities }` | `models_updated` |
| `app_install_runtime` | `{ runtime: "cohere-transcribe" \| "winml-transcribe" \| "whisper-cli" }` | `{ ok, runtime, binPath?, message, models, transcriptionCapabilities }` | `models_updated` |
| `app_transcribe_asset` | `{ projectId, assetId?, clipId?, sourceName?, backend?, modelId?, language?, autoGenerateCaptions?, captionPreset?, captionAnimation?, maxWordsPerCaption? }` | Full `BridgeStatePayload & { transcript, createdClipIds }` | `transcript_updated`, `project_updated`, `projects_changed` |
| `app_save_transcript` | `{ projectId, transcript: TranscriptRecord }` | Full `BridgeStatePayload & { transcript }` | `transcript_updated`, `project_updated` |
| `app_update_transcript` | `{ projectId, transcriptId, segments: TranscriptSegment[] }` | Full `BridgeStatePayload & { transcript }` | `transcript_updated`, `project_updated` |
| `app_generate_captions` | `{ projectId, transcriptId, trackId?, offsetSec?, preset?, animation?, maxWordsPerCaption?, yPosition?, replaceExisting?, karaokeMode? }` | Full `BridgeStatePayload & { createdClipIds, summary }` | `project_updated`, `projects_changed` |
| `app_detect_silences` | `{ projectId, assetId?, clipId?, thresholdDb?, minSilenceSec? }` | `{ projectId, assetId?, clipId?, count, totalSilenceSec, silences: SilenceRange[] }` | None |
| `app_export_project_json` | `{ projectId }` | `{ fileName, bundle, json }` | None |
| `app_import_project_json` | `{ json: string \| Record<string, unknown> }` | Full `BridgeStatePayload` *(with imported project active)* | `projects_changed`, `project_updated` |

### 512 KB Base64 Chunked Fallback Sessions

When direct loopback HTTP `POST /upload/:projectId` or `POST /export/:projectId` fails or is blocked, `useEditorBridge` slices the binary into `512 * 1024` byte chunks (`CHUNK_SIZE_BYTES`), base64-encodes each slice, and calls `app_save_upload_chunk` or `app_save_export_chunk`. Active sessions are keyed by `${projectId}:${uploadId}`, pruned after `CHUNK_SESSION_TTL_MS` (15 minutes), and capped at `MAX_CHUNKED_UPLOAD_BYTES` (512 MiB) and 2048 chunks.

---

## 4. Loopback HTTP Media Server (`server/src/mediaHttp.ts`)

`startMediaHttpServer(callbacks)` uses strictly Node built-in modules (`node:crypto`, `node:fs`, `node:fs/promises`, `node:http`, `node:path`, `node:url`) with zero external dependencies.

### Binding, Authentication & CORS

- **Loopback binding**: `server.listen(0, "127.0.0.1")` assigns an OS-ephemeral port so multiple Antigravity instances never collide on macOS or Windows.
- **Per-process token**: 24 random bytes encoded as 48 hex chars (`crypto.randomBytes(24).toString("hex")`).
- **Constant-time verification**: Every request except `OPTIONS` must present the token in `X-Plugin-Token` or `?token=<token>` (non-empty `X-Plugin-Token` takes precedence). Buffer lengths are checked first, then verified via `crypto.timingSafeEqual`; invalid tokens return `401 { "error": "Unauthorized" }`.
- **CORS on every response** (`OPTIONS` 204 preflight, errors, SSE, 200, and 206):
  - `Access-Control-Allow-Origin: *`
  - `Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS`
  - `Access-Control-Allow-Headers: Content-Type, Range, X-Plugin-Token, X-File-Name, X-Project-Id, X-Export-Meta, X-Transcribe-Meta`
  - `Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition`

### HTTP Endpoints

| Method & Path | Headers / Query | Behavior |
| :--- | :--- | :--- |
| `OPTIONS *` | *(no token required)* | `204 No Content` with CORS headers + `Access-Control-Max-Age: 86400` |
| `GET` / `HEAD` `/health` | Auth token | `200 { "ok": true }` (`Cache-Control: no-store`) |
| `GET /events` | `?token=<token>` or `X-Plugin-Token` | SSE stream (`text/event-stream; charset=utf-8`), disables socket timeout, sends `: connected\n\n` immediately and `: heartbeat\n\n` every 25s (`SSE_HEARTBEAT_INTERVAL_MS`). |
| `GET` / `HEAD` `/media/:projectId/:assetId` | Auth token; optional `Range` | RFC 7233 `serveFileWithRange` streaming (`206` / `416` / `200`). |
| `GET` / `HEAD` `/exports/:projectId/:exportId` | Auth token; optional `Range`, `?download=1` | RFC 7233 streaming with RFC 6266/5987 `Content-Disposition: attachment` when `?download=1` or `?download=true`. |
| `POST /upload/:projectId` | Auth token, `Content-Type`, URI-encoded `X-File-Name` | Streams raw body up to **512 MiB** (`MAX_BODY_BYTES`), sanitizes filename, calls `callbacks.saveUploadedAsset`, broadcasts `project_updated` + `projects_changed`. |
| `POST /export/:projectId` | Auth token, `Content-Type`, URI-encoded JSON `X-Export-Meta` | Validates `X-Export-Meta` before buffering body up to **512 MiB**, calls `callbacks.saveExportedFile`, broadcasts `project_updated` + `projects_changed`. |
| `POST /transcribe/:projectId` | Auth token, `Content-Type`, URI-encoded JSON `X-Transcribe-Meta` | Validates `X-Transcribe-Meta` before buffering optional WAV body up to **256 MiB** (`MAX_TRANSCRIBE_BODY_BYTES`). Writes WAV to `${PLUGIN_DATA}/tmp/` (removed in `finally`), invokes `transcribeAudioFile`, stores `TranscriptRecord`, optionally generates captions, and broadcasts `transcript_updated` + `project_updated` + `projects_changed`. |
| `GET` / `HEAD` `/projects/:projectId/bundle` | Auth token | Downloads a portable `.agyvideo.json` `ProjectBundlePayload` with `Content-Disposition: attachment`. |

### RFC 7233 Byte-Range Streaming & Windows FD Safety

`parseByteRange(rangeHeader, fileSize)` supports bounded (`bytes=start-end`), open-ended (`bytes=start-`), and suffix (`bytes=-suffix`) ranges, returning `206 Partial Content` with exact `Content-Range` and `Content-Length`, or `416 Range Not Satisfiable` (`Content-Range: bytes */<fileSize>`). `fs.createReadStream` attaches `destroyStream()` to `req` `aborted`/`error` and `res` `close`/`error` (never `req` `close`, which fires early after GET headers on Node 16+) so file descriptors close immediately on Windows. `sanitizeFileName` normalizes `\` → `/`, strips forbidden characters, and prefixes `_` on Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`).

---

## 5. Live SSE Synchronization Flow

| Event Name | Payload Shape | UI Reaction (`useEditorBridge.ts`) |
| :--- | :--- | :--- |
| `project_updated` | `{ projectId, revision, action, summary?, exportRecord? }` | Skips redundant refetch if `projectId === current.id` and `revision <= current.revision`; otherwise calls `refreshState(projectId)`. |
| `projects_changed` | `{ projectId?, deletedProjectId? }` | Passes `data.projectId` to `refreshState(data.projectId)` (or `null` when the active project was deleted), guarded by a monotonic `refreshSeqRef`. |
| `export_requested` | `{ projectId, exportRequest: ExportRequest }` | Awaits `refreshState(targetProjectId)` first so the latest timeline revision is hydrated, then sets `incomingExportRequest` to auto-start `ExportModal`. |
| `model_download_progress` | `{ model: WhisperModelInfo, modelId, status, progress, downloadedBytes, sizeBytes, error? }` | Updates matching entry in `models[]` live for `<Progress />` bars (throttled ~250ms on server). |
| `models_updated` | `{ models?, transcriptionCapabilities?, runtime?, status?, message?, binPath? }` | Updates `models` & `transcriptionCapabilities` or refreshes via `app_list_models`. |
| `transcript_updated` | `{ projectId, transcriptId, revision }` | Calls `refreshState(projectId)` so new or edited transcripts appear immediately in `TranscriptPanel`. |

On `EventSource` `onerror`, `syncMode` drops from `"live"` to `"connected"` and starts a 5-second fallback polling timer whenever `pendingOpsCountRef.current === 0`.

---

## 6. Model Manager (`server/src/modelManager.ts`), Transcription (`server/src/transcription.ts`) & Audio Analysis (`server/src/audioAnalysis.ts`)

### On-Demand Model Storage & Runtime Installers (`modelManager.ts`)

All 10 catalog models and all 3 optional runtimes live strictly under `${PLUGIN_DATA}` (never inside the shipped plugin bundle):

- **Catalog (`WHISPER_MODEL_CATALOG`, 10 models)**:
  - **2 macOS Apple Silicon Core AI bundles (`family: "coreai-cohere"`)**: `cohere-nano-coreai-lut` (~294 MB), `cohere-2b-coreai-lut` (~1.18 GB). Downloaded via HuggingFace recursive tree API with `resolveSafeModelSubpath()` path-traversal validation, `.part` atomic renames, resumable skips, and `.complete.json` completion marker.
  - **4 Windows ML DirectML ONNX models (`family: "winml-onnx"`)**: `winml-whisper-tiny-en` (`fp16`, ~80 MB), `winml-whisper-base-en` (`fp16`, ~150 MB), `winml-whisper-small-en` (`fp16`, ~490 MB), `winml-whisper-turbo` (`q4f16`, ~568 MB, 99 languages). Uses **surgical `hfFiles` downloads** fetching only the tokenizer/config JSONs and the 2 exact ONNX graphs (`encoder_model` + `decoder_model_merged`), skipping redundant quantization variants.
  - **4 cross-platform GGML Whisper models (`family: "whisper-ggml"`)**: `whisper-tiny.en`, `whisper-base.en`, `whisper-small.en`, `whisper-tiny`.
- **On-demand runtimes (`installRuntime`)**:
  - `cohere-transcribe` (macOS Apple Silicon): Resolves `COHERE_TRANSCRIBE_BIN`, `${PLUGIN_DATA}/runtimes/cohere-transcribe/cohere-transcribe`, `PATH`, or Homebrew. `installRuntime("cohere-transcribe")` clones `https://github.com/mweinbach/cohere-whisper-coreai.git` (`--depth 1`) and runs `swift build -c release`.
  - `winml-transcribe` (Windows 10/11 x64 & ARM64): Resolves `WINML_TRANSCRIBE_SCRIPT` or `${PLUGIN_DATA}/runtimes/winml-transcribe/run.mjs` (plus `WINML_NODE_BIN` override). `installRuntime("winml-transcribe")` stages a zero-Python ESM runner (`run.mjs` with pure-JS PCM/Float32 WAV decoding, `--probe`, DirectML `device: "dml"`, and automatic CPU fallback) + `package.json`, then runs `npm install --omit=dev --no-audit --no-fund @huggingface/transformers onnxruntime-node` (`shell: process.platform === "win32"`).
  - `whisper-cli` (macOS + Windows): Resolves `WHISPER_CLI_PATH`, `${PLUGIN_DATA}/runtimes/whisper-cli/`, `PATH`, or `/opt/homebrew/bin/whisper-cli`. On Windows, downloads the official prebuilt Windows x64 zip from `ggml-org/whisper.cpp` GitHub Releases and extracts via PowerShell `Expand-Archive`.

### 5-Tier Transcription Orchestrator (`transcription.ts`)

`transcribeAudioFile(opts, modelManager)` auto-selects the best installed backend when `backend` is omitted (`coreai-cohere` → `winml-onnx` → `local-whisper` → `openai-whisper` → `native-os`):

1. **`coreai-cohere` (macOS Apple Silicon)**: Spawns `cohere-transcribe --bundle <modelDir> --audio <audioPath> --timestamps --json [--language <lang>]` and parses via `parseCohereCoreAiJson()`.
2. **`winml-onnx` (Windows 10/11 DirectML GPU/NPU + CPU fallback)**: Spawns `node <run.mjs> --model-dir <modelDir> --audio <wavPath> --dtype <onnxDtype> [--language <lang>]` (converting non-WAV inputs via optional `ffmpeg` if installed, else accepting browser-extracted 16 kHz WAV) and parses explicit `words[]` or HuggingFace `chunks[]` (handling `null` end timestamps cleanly) via `parseWinMlOnnxJson()`.
3. **`local-whisper` (macOS + Windows)**: Verifies 16 kHz mono PCM WAV via `inspectWavPcm()`, runs `whisper-cli -m <model> -f <wav> -ojf -of <outPrefix> [-l <lang>]`, and merges BPE subwords via `parseWhisperCliJson()`.
4. **`native-os` (Zero-Download)**: macOS Swift `SFSpeechRecognizer` (`requiresOnDeviceRecognition = true` when supported) or Windows PowerShell `.NET System.Speech.Recognition.SpeechRecognitionEngine`, parsed via `parseNativeSpeechJson()`.
5. **`openai-whisper` (Optional Cloud)**: Node 20 `FormData` POST to `whisper-1` (`verbose_json`, word + segment timestamps), parsed via `parseOpenAiVerboseJson()`.

### Pure-Node Silence Analysis (`server/src/audioAnalysis.ts`)

- `decodeWavPcmToMonoFloat32(buf)`: Pure-Node RIFF/WAVE decoder supporting 8/16/24/32-bit PCM and 32-bit IEEE Float WAVs, downmixing multi-channel audio to normalized mono `Float32Array`.
- `detectSilencesFromPcm(samples, sampleRate, opts?)`: Sliding-window RMS analyzer in dBFS (defaults: `thresholdDb = -34`, `minSilenceSec = 0.45`, `windowMs = 20`) returning `SilenceRange[]`.
- `detectSilencesInWavFile(filePath, opts?)`: Reads WAVs directly with zero external binaries, or converts MP4/MOV/MP3 via optional `ffmpeg` when available. Powers `detect_silences`, `auto_jump_cut`, and `app_detect_silences`.

---

## 7. Persistence (`server/src/projectStore.ts`), Media Probing (`server/src/mediaProbe.ts`) & Tests

### Disk Layout under `${PLUGIN_DATA}`

```text
<dataDir>/
├── projects/<projectId>/
│   ├── project.json                   # Atomically written v3 VideoProject JSON (+ markers & transcripts)
│   ├── project.json.corrupt.<ts>      # Preserved automatically if a file is ever corrupt
│   ├── media/<assetId>-<safeName>     # Uploaded media files (workspace imports stay in-place)
│   └── exports/<exportId>-<safeName>  # Default export location when outputPath is omitted
├── models/<modelId>/                  # Downloaded Core AI, WinML ONNX, or Whisper GGML weights
└── runtimes/                          # Optional local runners (cohere-transcribe, winml-transcribe, whisper-cli)
```

- **Schema v3 migration & corrupt recovery**: `loadFromDisk()` upgrades v1/v2 projects to `schemaVersion: 3` via `migrateProject()` and copies corrupt `project.json` files to `project.json.corrupt.<timestamp>` instead of crashing.
- **Windows-safe atomic writes**: `atomicWriteFile()` writes `.<basename>.<pid>-<hex>.tmp` and renames with 30/80/160 ms retries on `EPERM`/`EBUSY`/`EACCES`, serialized per project via `writeChains`.
- **Undo / Redo & portable bundles**: 40-snapshot undo/redo stacks restore timeline `tracks`, `clips`, and `markers` while preserving `assets`, `exports`, `transcripts`, and chronological `feed`. `exportProjectBundle()` / `importProjectBundle()` export/import `.agyvideo.json` backups (deduplicating colliding IDs).
- **Pure-Node Media Probing (`mediaProbe.ts`)**: Inspects 21 extensions (PNG `IHDR`, JPEG `SOF*`, WebP `VP8`/`VP8L`/`VP8X`, GIF, WAV, and ISO BMFF MP4/MOV `mvhd`/`tkhd` with 90°/270° rotation swap + `hdlr` audio detection).

### Automated Node Test Suite (`server/tests/server.test.mjs`)

Run via `npm test` (`node --test server/tests/*.test.mjs`). Transpiles TS modules to a temporary ESM folder via `esbuild` in `before()` so tests run identically on Node 20, 22, and 26 across macOS, Windows, and Linux (**14 tests across 8 suites**):

- `migrateProject` v1/v2 → v3, `apply_motion_preset` / `add_marker` / `delete_marker` / `remove_silences`, and karaoke `generateCaptionsFromTranscript`
- `mediaProbe` synthetic PNG, 16 kHz WAV, and 90°-rotated MP4 parsing
- All 5 transcription JSON parsers (`parseCohereCoreAiJson`, `parseWhisperCliJson`, `parseOpenAiVerboseJson`, `parseNativeSpeechJson`, `parseWinMlOnnxJson`)
- `audioAnalysis` (`detectSilencesFromPcm` + `detectSilencesInWavFile` on synthetic speech + dead-air WAV)
- `ModelManager` 10-model catalog, WinML `hfFiles` path-traversal checks, capabilities, and Core AI / WinML bundle detection
- `ProjectStore` corrupt `project.json` backup recovery, transcript CRUD, and portable bundle round-trip
- `mediaHttp` CORS/auth, `206` Range streaming, `POST /transcribe/:projectId`, `GET /projects/:projectId/bundle`, and SSE broadcast
- Live stdio MCP integration against `scripts/server.mjs` asserting all **45 tools**, dynamic loopback CSP, `detect_silences`, `app_detect_silences`, `auto_jump_cut` + `undo_edit`, word-array stripping, caption generation, and bundle round-trip

---

## 8. Alignment with `skills/video-editor/SKILL.md`

[`skills/video-editor/SKILL.md`](../skills/video-editor/SKILL.md) documents the CapCut-style co-editing, jump-cut, and cross-platform transcription workflow (including `detect_silences`, `auto_jump_cut`, `add_marker`, `delete_marker`, `apply_motion_preset`, `remove_silences`, keyframes, PiP masks, blend modes, chroma key, `duckUnderSpeech`, karaoke captions, and Windows ML DirectML / macOS Core AI / GGML models). Whenever you add or rename a model-callable tool, parameter, or `EditOperation`, update `shared/types.ts`, `shared/timeline.ts`, `server/src/index.ts`, and `skills/video-editor/SKILL.md`, then run `npm run typecheck && npm run build:server && npm test && npm run validate`.
