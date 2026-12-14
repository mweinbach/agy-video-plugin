# AGENTS.md — Contributor Guide for `agy-video-plugin`

**Video Studio** (`agy-video-plugin`) is a predominantly agent-driven, CapCut / Instagram Edits-style Antigravity MCP App video editor plugin. It ships a self-contained single-file React 19 + Tailwind CSS v4 + shadcn/ui + Canvas2D/WebAudio/WebCodecs UI (`dist/index.html`) paired with a Node.js stdio MCP server (`scripts/server.mjs`) that embeds a loopback HTTP media/transcribe/SSE server (`127.0.0.1`) and on-demand cross-platform transcription model management.

> **Why this file lives at the repository root:** Antigravity loads `rules/AGENTS.md` into end-user conversations whenever a plugin is enabled. Keeping contributor instructions at root `AGENTS.md` guides agents developing this repository without leaking developer rules into end-user sessions.

---

## Repository Map

| Path | Responsibility |
| :--- | :--- |
| `plugin.json` | Antigravity plugin manifest (`displayName: "Video Studio"`, logo, suggested prompts, keywords). |
| `mcp_config.json` | Launches `node ${PLUGIN_ROOT}/scripts/server.mjs --data-dir ${PLUGIN_DATA}`. |
| `package.json` | Dependencies (`@modelcontextprotocol/server`, `@modelcontextprotocol/ext-apps`, `react` 19, `zod` 4, `mp4-muxer`, `lucide-react`, `tailwindcss` v4 + `@tailwindcss/vite`, 11 `@radix-ui/react-*` primitives, `class-variance-authority`, `clsx`, `tailwind-merge`) and build/test/package/validation scripts. |
| `tsconfig.json` | TypeScript 5.8 strict config covering `shared`, `server/src`, `ui/src`, and `vite.config.ts` with `@/*` -> `./ui/src/*` alias. |
| `vite.config.ts` | Bundles `ui/index.html` with `@tailwindcss/vite` and `@` alias into a single self-contained `dist/index.html` via `vite-plugin-singlefile`. |
| `shared/types.ts` | Canonical JSON-serializable v3 data types (`VideoProject` with `schemaVersion: 3`, `transcripts` & `markers`, `Track`, `Clip` with `keyframes`, `blendMode`, `mask`, `chromaKey`, `duckUnderSpeech`, karaoke `TextOverlay`, `TimelineMarker`, `SilenceRange`, `EditOperation`, `EditorBridgePayload`, `ProbedMediaInfo`, `TranscriptionBackend` incl. `coreai-cohere` & `winml-onnx`, `WhisperModelInfo`, `TranscriptRecord`, `TranscriptionCapabilities`). |
| `shared/timeline.ts` | Pure zero-DOM, zero-Node timeline presets (`ASPECT_PRESETS`, `FILTER_PRESETS`, `CAPTION_PRESETS`, `MOTION_PRESETS`, `WHISPER_MODEL_CATALOG` 10 models), schema migration (`CURRENT_SCHEMA_VERSION = 3`, `migrateProject`), `evaluateClipTransformAtTime`, `buildMotionPresetKeyframes`, `generateCaptionsFromTranscript` (with karaoke `wordTimings`), and immutable operations (`applyEditOperations` incl. `add_marker`, `delete_marker`, `apply_motion_preset`, `remove_silences`, `createStarterDemoProject`, `getActiveVisualClipsAtTime`, `formatTimecode`). |
| `shared/engine.ts` | Shared TypeScript contract (`IVideoEngine`, `CompositorFrameOptions`, `PreviewQuality`, `EngineStats`, `EnginePlaybackState` incl. `loopRange`, `detectSilences`, `detectBeats`, `ExportOptions`, `ExportResult`, `EXPORT_QUALITY_PRESETS`) decoupling `ui/src/engine/` from React components. |
| `server/src/index.ts` | Stdio MCP server registering `ui://agy-video-plugin/app.html` (dynamic loopback CSP), 20 model-callable tools, and 25 app-only (`visibility: ["app"]`) tools (45 tools total). |
| `server/src/projectStore.ts` | Cross-platform persistent project store under `${PLUGIN_DATA}` with atomic writes, v3 `migrateProject` & corrupt-file backup recovery, 40-step undo/redo history, markers/transcript CRUD, portable project bundle import/export, workspace scanning, and export saving. |
| `server/src/mediaHttp.ts` | Loopback `127.0.0.1:0` HTTP server with per-process secret token (`timingSafeEqual`), CORS, RFC 7233 `206` byte-range streaming, binary upload/export/transcribe (`POST /transcribe/:projectId`) & project bundle (`GET /projects/:projectId/bundle`) endpoints, and SSE live sync (`/events`). |
| `server/src/mediaProbe.ts` | Pure-Node (`node:fs/promises`, `node:path`) media header inspector for PNG, JPEG, WebP, GIF, WAV, and MP4/MOV (`moov`/`mvhd`/`tkhd` incl. 90°/270° rotation + `hdlr` audio detection). |
| `server/src/audioAnalysis.ts` | Pure-Node sliding-RMS silence analyzer (`detectSilencesFromPcm`, `decodeWavPcmToMonoFloat32`, `detectSilencesInWavFile`) for dead-air detection and `auto_jump_cut` (with optional `ffmpeg` fallback for compressed media). |
| `server/src/modelManager.ts` | Pure-Node cross-platform on-demand manager for 10 Hugging Face models — Apple Core AI `.aimodel` bundles (`mweinbach/cohere-whisper-coreai`), Windows ML ONNX DirectML models (`onnx-community/whisper-*` via surgical `hfFiles`), and GGML Whisper models — under `${PLUGIN_DATA}/models/`, plus optional runtimes (`cohere-transcribe`, `winml-transcribe`, `whisper-cli`) under `${PLUGIN_DATA}/runtimes/`. |
| `server/src/transcription.ts` | 5-tier cross-platform transcription orchestrator (`coreai-cohere` macOS Apple Silicon, `winml-onnx` Windows DirectML GPU/NPU, `local-whisper` GGML, `native-os` macOS `SFSpeechRecognizer` / Windows `System.Speech`, `openai-whisper`) with word-level timestamp JSON parsers. |
| `server/tests/server.test.mjs` | Automated `node:test` integration/unit suite (14 tests across 8 suites) covering v3 migrations, caption generation, probing, silence analysis, all 5 transcription parsers, `ModelManager`, `ProjectStore`, `mediaHttp`, and stdio MCP E2E. |
| `scripts/server.mjs` | Compiled ESM server bundle built by `npm run build:server` (esbuild, Node 20+). |
| `scripts/package-plugin.mjs` | Pure-Node cross-platform release packager producing minimal runtime `release/agy-video-plugin/`, deterministic `.zip`, `.sha256`, and strict validation. |
| `.github/workflows/ci-release.yml` | CI (`typecheck`, `build`, `test`, `package`) and tagged `v*` GitHub Release workflow. |
| `ui/index.html`, `ui/src/main.tsx` | Single-file MCP App HTML shell and React 19 entry point (`<TooltipProvider>` root). |
| `ui/src/App.tsx`, `ui/src/styles.css` | Top-level Video Studio layout (`wide` / `medium` / `compact` responsive breakpoints), NLE shortcuts (`J`/`K`/`L`, `S`, `M`, `I`/`O`/`Alt+X`, multi-select), and Tailwind v4 + CSP-safe Studio Dark tokens. |
| `ui/src/lib/utils.ts`, `ui/src/components/ui/*` | `cn()` utility and 14 accessible shadcn/ui + Radix primitives (`button`, `dialog`, `tabs`, `select`, `slider`, `popover`, `dropdown-menu`, `tooltip`, `switch`, `progress`, `badge`, `input`, `separator`, `scroll-area`). |
| `ui/src/hooks/useEditorBridge.ts` | MCP App lifecycle (`useApp`, `useHostStyles`), SSE live sync (incl. `model_download_progress`, `models_updated`, `transcript_updated`), loopback HTTP upload/export/transcribe with 512 KB base64 chunked MCP fallbacks, silence detection, and standalone demo hydration. |
| `ui/src/hooks/useVideoEngine.ts` | React lifecycle binding around `createVideoEngine`, adaptive `PreviewQuality`, In/Out `loopRange`, live canvas rendering, `extractAudioWav16k`, `detectSilences`/`detectBeats`, and background thumbnail/waveform enrichment. |
| `ui/src/components/*.tsx` | Studio UI modules: `TopBar`, `LibraryPanel`, `TranscriptPanel`, `ModelManagerModal`, `PreviewStage` (with on-canvas transform gizmo), `InspectorPanel` (motion presets, keyframes, masks, chroma key, ducking, dead-air jump-cut), `Timeline` (virtualized, markers, beat detection, loop bar, keyframe diamonds, canvas waveforms), `ExportModal`. |
| `ui/src/engine/*.ts` | Self-contained browser engine: `compositor.ts` (LRU `MediaPool`, keyframes, blend modes, masks, YCbCr chroma key, karaoke captions), `audioMixer.ts` (speech auto-ducking), `audioExtractor.ts` (WAV extraction + silence/beat detection), `webSpeech.ts`, `exporter.ts` (4K H.264 + fallback), `videoEngine.ts`, `index.ts`. |
| `dist/index.html` | Compiled single-file UI bundle served via `ui://agy-video-plugin/app.html`. |
| `skills/video-editor/SKILL.md` | End-user Antigravity skill teaching agents how to co-edit and transcribe with Video Studio MCP tools and 9:16 pacing/safe-zone practices. |
| `assets/logo.svg` | Plugin icon referenced by `plugin.json`. |
| `docs/*.md` | Deep-dive developer & distribution docs (`architecture`, `compositor-and-export`, `mcp-protocol-and-sync`, `ui-and-development`, `distribution`). |

---

## Core Architectural Invariants

Breaking any of these invariants will break Antigravity hosting, Windows/macOS portability, or browser video export:

1. **Self-contained cross-platform (macOS + Windows) — zero required external binaries or `.node` native addons**:
   - Never require `ffmpeg`, `ffprobe`, Unix shell tools, or OS-locked `.node` native addons in the plugin bundle. `ProjectStore` checks `ffmpeg` availability only as an informational capability flag (`capabilities.ffmpegAvailable`); optional transcription models and native runtimes (`cohere-transcribe`, `winml-transcribe`, `whisper-cli`) are downloaded on demand strictly into `${PLUGIN_DATA}/models/` and `${PLUGIN_DATA}/runtimes/`.
   - Keep `"command": "node"` in `mcp_config.json`.
   - Always use `node:path` for filesystem paths; sanitize filenames for Windows reserved stems (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`) and illegal characters (`<>:"/\|?*`); keep Windows `EPERM`/`EBUSY`/`EACCES` retry logic on atomic temp-file (`<dir>/.<basename>.<pid>-<hex>.tmp`) renames in `server/src/projectStore.ts`.
2. **Strict MCP App CSP (`default-src 'none'`) & Single-File UI**:
   - `dist/index.html` must stay a single self-contained HTML bundle under Antigravity's `10 MiB` resource limit (zero `<script src=...>`, zero `<link href=...>`, zero external CDN fonts or assets).
   - Start `startMediaHttpServer()` *before* registering `ui://agy-video-plugin/app.html` so both the resource metadata and `resources/read` content `_meta.ui.csp` allowlist the live `http://127.0.0.1:<port>` origin in `resourceDomains` and `connectDomains`.
3. **CORS-safe Canvas2D Media Loading**:
   - Always set `crossOrigin = "anonymous"` **before** setting `.src` on any `HTMLVideoElement` or `HTMLImageElement` in `ui/src/engine/` so loopback HTTP media never taints the `<canvas>` (a tainted canvas breaks `new VideoFrame(canvas)`, `canvas.captureStream()`, and `canvas.toDataURL()`).
4. **Keep `stdout` Strictly Clean in `server/`**:
   - `StdioServerTransport` uses `stdout` exclusively for MCP JSON-RPC frames. Never call `console.log` in `server/src/` — log diagnostics only via `console.error`.
5. **Payload Size Hygiene (`< 1 MiB` for Model `CallToolResult`)**:
   - Antigravity drops `CallToolResult` payloads over `1 MiB` from the trajectory step. Model-facing tools (`open_editor`, `get_project`, `apply_edit_plan`, etc.) must keep structured payloads compact (strip large `thumbnailDataUrl` / `waveform` data via `stripHeavyAssetFields`); return full asset payloads only via app-only tools (`app_get_state`, etc.).
6. **Eager Persistence & No Teardown Assumption**:
   - Antigravity does **not** send `ui/resource-teardown`, and iframe browser storage (`localStorage`, `IndexedDB`, cookies) is isolated/ephemeral. Persist every user edit eagerly (or short-debounced) through `app_*` server tools.
7. **MCP App Lifecycle & Surface Capability Gating**:
   - Register `ontoolinput`, `ontoolresult`, and `onerror` inside `onAppCreated` **before** `connect()`.
   - Gate `app.sendMessage()` and `app.updateModelContext()` on `hostCapabilities` (`global` full-page sidebar views have no owning conversation).
   - Keep all arguments to `open_editor` optional — Antigravity entrypoint launches invoke it with `{}`.
8. **Pure, Environment-Agnostic `shared/`**:
   - Files in `shared/` are imported by both Node (`esbuild`) and Browser (`vite`). Never import `node:*` modules or browser DOM globals inside `shared/`.

---

## Build, Typecheck, Validate & Dev Commands

```bash
npm run typecheck           # Strict tsc --noEmit across shared/, server/src/, ui/src/
npm run build               # Builds both dist/index.html and scripts/server.mjs
npm run build:ui            # Vite + Tailwind v4 single-file UI build -> dist/index.html
npm run build:server        # esbuild Node 20 ESM bundle -> scripts/server.mjs
npm run dev:ui              # Watch-rebuild dist/index.html during UI iteration
npm test                    # Runs automated node:test suite (server/tests/*.test.mjs)
npm run package             # Stages portable runtime bundle + cross-platform .zip + .sha256 in release/
npm run validate            # Strict manifest validation via agy plugin validate --json . (allowing only the expected root AGENTS.md warning)
agy plugin validate .       # Non-strict CLI plugin validation (shows warnings without failing)
agy plugin install .        # Install/update this repo as a local Antigravity plugin
```

### Validator Note for Root `AGENTS.md`
Because `AGENTS.md` is intentionally kept at the repository root (not `rules/AGENTS.md`), `agy plugin validate .` passes with one expected warning (`AGENTS.md: never loaded: plugins load rules only from rules/. Move it to rules/AGENTS.md`), while raw `agy plugin validate --strict .` exits `1` on that single warning. `npm run validate` runs `agy plugin validate --json .` and stays strictly non-zero on every error and every warning *other* than that expected root `AGENTS.md` warning.

### Fast UI & Server Iteration
- **Live UI reload without restarting the MCP server**: `server/src/index.ts` re-reads HTML on every `resources/read` from `process.env.AGY_VIDEO_APP_HTML` (falling back to `../dist/index.html`). Run `npm run dev:ui`, point `AGY_VIDEO_APP_HTML` at your built `dist/index.html`, and close/reopen the Video Studio panel.
- **Standalone browser preview**: Open `dist/index.html` (or run Vite dev server) directly in Chrome; when `window.parent === window` and no MCP host responds, `useEditorBridge` automatically hydrates a local `createStarterDemoProject()` in `"standalone"` mode.
- **Reloading server code in Antigravity**: After `npm run build:server`, restart the `agy-video-plugin_app` server in Antigravity's **MCP Servers** settings (or trigger `RefreshMcpServers`).

---

## Extension Playbooks

### 1. Adding a New `EditOperation` or MCP Tool
1. **Types (`shared/types.ts`)**: Add the new variant to the `EditOperation` discriminated union (and any supporting interfaces).
2. **Pure Reducer (`shared/timeline.ts`)**: Handle the variant inside `applyEditOperations()` (immutably on `next`, validating/clamping inputs, updating `createdClipIds` if creating clips, and adding a summary case in `summarizeOperations()`).
3. **Server Schema & Registration (`server/src/index.ts`)**:
   - Mirror the variant in `editOperationSchema` (Zod v4).
   - If adding a dedicated tool, register it with `server.registerTool(...)` (model-callable) or `registerAppTool(..., { _meta: { ui: { visibility: ["app"] } } })` (app-only), broadcast the relevant SSE event (`project_updated` or `projects_changed`), and keep model-facing payloads compact.
4. **Agent Skill (`skills/video-editor/SKILL.md`)**: Document the new tool or operation so end-user agents know how to invoke it.
5. **UI (`ui/src/hooks/useEditorBridge.ts`, `ui/src/App.tsx`, components)**: Wire user actions if directly triggerable from the studio UI.
6. **Verify**: Run `npm run typecheck && npm run build`, then test over stdio MCP (`scripts/server.mjs`).

### 2. Adding a Filter, Caption, Transition, or Generator Preset
1. **Union (`shared/types.ts`)**: Add the literal to `FilterPreset`, `CaptionStylePreset`, `TransitionType`, or `GeneratorKind`.
2. **Defaults (`shared/timeline.ts`)**: Add the preset definition to `FILTER_PRESETS` or `CAPTION_PRESETS` (if applicable).
3. **Server Validation (`server/src/index.ts`)**: Add the literal to the matching Zod enum (`filterPresetSchema`, `captionStylePresetSchema`, `transitionTypeSchema`, or `generatorKindSchema`).
4. **Engine Rendering (`ui/src/engine/compositor.ts` & `audioMixer.ts`)**:
   - Filter: extend `buildCanvasFilterString()`.
   - Caption: extend `drawTextOverlay()` (backdrop, highlight color, glow/shadow).
   - Transition: extend `computeTransitionEffect()`.
   - Generator: extend `drawGenerator()` (and `getAudibleClips()` / `audioMixer.ts` if it generates audio).
5. **UI Controls (`ui/src/components/InspectorPanel.tsx`, `LibraryPanel.tsx`, `ui/src/App.tsx`)**: Expose the preset chip/card and default parameters (`buildGeneratorDefaults` in `App.tsx` for generators).
6. **Skill (`skills/video-editor/SKILL.md`)**: Add the preset name to the Quick Preset Reference list.

### 3. Adding a UI Panel or Inspector Control
1. Add or extend components under `ui/src/components/` using only inline `lucide-react` icons and CSS tokens from `ui/src/styles.css` (with fallback values matching Antigravity host theme variables).
2. Wire clip updates through `App.tsx` (`mergeClipPatches` + debounced `applyOperations`) so live preview updates at 60fps while edits persist eagerly to the server.
3. Verify all three responsive layout modes (`wide >= 960px`, `medium 680–959px`, `compact < 680px`) have zero horizontal clipping or overflow.
4. Run `npm run typecheck && npm run build:ui` and verify `dist/index.html` stays strictly self-contained.

### 4. Adding a Custom `file` Viewer Entrypoint Later
To let Video Studio open directly when a user clicks a video or `.agyvideo` project file in Antigravity:
1. Keep the entrypoint on a tool that declares `_meta.ui.resourceUri: APP_URI` (`ui://agy-video-plugin/app.html`) alongside the existing `aux_pane` and `global` entrypoints in `com.google.antigravity/ui.entrypoints` in `server/src/index.ts`.
2. Keep all tool input arguments optional (accepting an optional file URI/path alongside `projectId`), probe/import or load the target cleanly via `ProjectStore`, and return a compact `EditorBridgePayload` (`< 1 MiB`).
3. Handle the incoming payload inside `useEditorBridge.ts`'s `ontoolresult` handler (already registered before `connect()`).

---

## Developer Docs

- **[System Architecture & Data Model](docs/architecture.md)** — End-to-end architecture diagram, canonical v3 `shared/` types & schema migrations (keyframes, masks, chroma key, karaoke captions, markers, `remove_silences`), 5-tier transcription & `ModelManager` (Apple Core AI + Windows ML DirectML), normalized coordinate & 9:16 safe-zone math, revision/undo flow, cross-platform design, and packaging rules.
- **[Compositor, Audio Mixer & Export Engine](docs/compositor-and-export.md)** — Deep dive into `ui/src/engine/`: Canvas2D rendering pipeline (keyframes, blend modes, PiP masks, YCbCr chroma key, karaoke captions), LRU CORS-safe `MediaPool`, adaptive `PreviewQuality`, realtime & offline speech audio ducking, `audioExtractor.ts` (WAV + silence/beat detection) / `webSpeech.ts`, In/Out loop range, 4K WebCodecs H.264/AAC + `mp4-muxer`, and `MediaRecorder` fallback.
- **[MCP Protocol, Loopback HTTP & Live Sync](docs/mcp-protocol-and-sync.md)** — Complete reference for all 45 MCP tools, loopback HTTP range/upload/export/transcribe/bundle endpoints, auth/CORS, SSE events, `ModelManager`, `transcription.ts`, `audioAnalysis.ts`, `ProjectStore` disk layout, and pure-Node `mediaProbe.ts`.
- **[Studio UI & Local Development](docs/ui-and-development.md)** — Tailwind v4 + shadcn/ui design system, component tree (on-canvas gizmo, pro Inspector, `ModelManagerModal`, `TranscriptPanel`, virtualized `Timeline` with markers & loop bar), `useEditorBridge` & `useVideoEngine` hooks, capability gating, responsive breakpoints, theming/CSP, and debugging/E2E workflows.
- **[Distribution & Release Packaging](docs/distribution.md)** — Cross-platform portable `.zip` packaging (`npm run package`), GitHub Releases CI, team workspace sharing, and Antigravity Marketplace checklist.
