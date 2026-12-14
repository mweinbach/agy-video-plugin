# UI Architecture & Developer Workflow

This guide documents the React 19 + Tailwind CSS v4 + shadcn/ui Video Studio interface under `ui/src/`, its MCP App bridge hooks, transcription and model-manager UI, scaled virtualized timeline, responsive side-pane behavior, CSS/CSP constraints, and day-to-day development and verification workflows.

See also [Architecture](./architecture.md), [Compositor & Export Engine](./compositor-and-export.md), [MCP Protocol & Live Sync](./mcp-protocol-and-sync.md), and [Distribution Guide](./distribution.md).

---

## 1. Design System: Tailwind CSS v4 + shadcn/ui + Radix UI

- **Build integration ([`vite.config.ts`](../vite.config.ts))**: Uses `@vitejs/plugin-react`, `@tailwindcss/vite`, and `vite-plugin-singlefile` (`assetsInlineLimit: Number.MAX_SAFE_INTEGER`, `cssCodeSplit: false`) with the `@/*` → `ui/src/*` alias configured in both `vite.config.ts` and `tsconfig.json`.
- **Theme tokens ([`ui/src/styles.css`](../ui/src/styles.css))**: Uses `@import "tailwindcss";` and `@theme inline` mapping shadcn semantic tokens (`--color-background`, `--color-card`, `--color-popover`, `--color-primary`, `--color-secondary`, `--color-muted`, `--color-accent`, `--color-destructive`, `--color-border`, `--color-ring`) onto CapCut / Instagram Edits Studio Dark CSS variables (`--studio-bg: #0b0c10`, `--studio-panel: #12141b`, `--studio-surface: #181b24`, `--studio-accent: #22d3ee`, `--studio-danger: #f43f5e`, `--studio-success: #10b981`, `--studio-warning: #f59e0b`), honoring Antigravity's `--font-sans` host variable with zero external CDN or font URLs.
- **Class utility ([`ui/src/lib/utils.ts`](../ui/src/lib/utils.ts))**: Standard `cn(...inputs: ClassValue[])` built on `clsx` + `tailwind-merge`.
- **14 shadcn/ui primitives (`ui/src/components/ui/`)**:
  - `button.tsx` (`class-variance-authority` variants + sizes), `badge.tsx`, `input.tsx` (`Input` + `Textarea`), `separator.tsx`
  - Radix-backed primitives: `dialog.tsx`, `tabs.tsx`, `slider.tsx`, `select.tsx`, `popover.tsx`, `dropdown-menu.tsx`, `tooltip.tsx`, `switch.tsx`, `progress.tsx`, `scroll-area.tsx`
- **Root tooltip provider ([`ui/src/main.tsx`](../ui/src/main.tsx))**: Wraps `<App />` in `<TooltipProvider delayDuration={250}>`.

---

## 2. Component Tree & Responsibilities

Entry files: [`ui/index.html`](../ui/index.html) → [`ui/src/main.tsx`](../ui/src/main.tsx) → [`ui/src/App.tsx`](../ui/src/App.tsx).

```text
<TooltipProvider>
  <App /> (.studio-shell[data-layout="wide" | "medium" | "compact"])
  ├── <TopBar />                     Header: project menu (+ JSON bundle export/import), aspect ratio,
  │                                  PreviewQuality, Models button, Undo/Redo, sync dot, Export CTA
  ├── .studio-workspace
  │   ├── .drawer-scrim              (compact overlay backdrop when a rail drawer is open)
  │   ├── .rail-slot.is-left         268px docked (or overlay drawer in compact mode)
  │   │   └── <LibraryPanel />       5 tabs: Feed | Media | Voice (TranscriptPanel) | Text | Studio
  │   ├── <main className="studio-center">
  │   │   ├── <PreviewStage />       ResizeObserver aspect-locked <canvas>, on-canvas Transform Gizmo,
  │   │   │                          transport + In/Out loop pill, Agent Co-Editor bar
  │   │   ├── .studio-toast          Auto-dismissing status toast
  │   │   └── .studio-error-banner   Dismissible error alert
  │   └── .rail-slot.is-right        282px docked (or overlay drawer in compact mode)
  │       └── <InspectorPanel />     Canvas settings (idle) or tabbed Clip Inspector (keyframes, masks, chroma key, ducking, jump-cut)
  ├── <Timeline />                   Virtualized multi-track timeline, markers, beat detection, In/Out loop bar, keyframe diamonds & DPR waveforms
  ├── <ExportModal />                Config -> Rendering progress/ETA/cancel -> Done / Error
  └── <ModelManagerModal />          Windows ML (DirectML), Apple Core AI (Cohere 2.0) & Whisper (GGML) models + runtimes
```

### Component Breakdown

| Component | File | Key Responsibilities |
| :--- | :--- | :--- |
| `TopBar` | [`ui/src/components/TopBar.tsx`](../ui/src/components/TopBar.tsx) | Built with shadcn `Button`, `DropdownMenu`, `Popover`, `Tooltip`, `Badge`, `Separator`. Left/right rail toggles, project switcher & inline rename, New Project popover, portable Project JSON export/import menu items, aspect ratio switcher, **Preview Quality** selector (`Auto` / `Half` / `Full`), **Models** button (opening `ModelManagerModal` with downloading badge), Undo/Redo, live sync status indicator (`syncMode`), and Export CTA. |
| `LibraryPanel` | [`ui/src/components/LibraryPanel.tsx`](../ui/src/components/LibraryPanel.tsx) | Built with shadcn `Tabs` + `ScrollArea`. 5 compact tabs (`LibraryTab = "feed" \| "media" \| "transcribe" \| "captions" \| "studio"`): **Feed** (Activity Feed with clickable timecode jumps + Projects list), **Media** (drag-and-drop & file picker upload, Workspace Scan + folder input, thumbnail grid), **Voice** (renders `<TranscriptPanel />`), **Text** (6 caption preset cards), **Studio** (5 procedural generators + Saved Exports list with path copy & Download link). |
| `TranscriptPanel` | [`ui/src/components/TranscriptPanel.tsx`](../ui/src/components/TranscriptPanel.tsx) | Media asset/clip selector, backend selector (`Apple Core AI (Cohere)`, `Windows ML (DirectML GPU/NPU)`, `Local Whisper (GGML)`, `Native OS Speech`, `Live Mic Dictation` via `createLiveTranscriber`, `OpenAI Whisper`), model selector with inline download progress & quick **Manage Models** trigger. Runs zero-ffmpeg in-browser 16 kHz WAV extraction (`engine.extractAudioWav16k`) when needed and POSTs to `/transcribe/:projectId`. Renders stored `project.transcripts[]` with search filter, clickable word pills (jumping playhead & highlighting the active word during playback), inline segment editing (`app_update_transcript`), and one-click **Generate CapCut Captions** (preset, animation, **Word-by-word karaoke highlight** `karaokeMode` toggle defaulting to `true`, replace-existing toggle). |
| `ModelManagerModal` | [`ui/src/components/ModelManagerModal.tsx`](../ui/src/components/ModelManagerModal.tsx) | Built with shadcn `Dialog`, `Progress`, `Badge`, `Button`. Organizes the 10-model `WHISPER_MODEL_CATALOG` into three host-ordered sections (**Windows ML (DirectML GPU/NPU)** first on `win32`, **Apple Core AI (Cohere 2.0)** first on `darwin`, plus **Local Whisper (GGML)**): 4 ONNX models (`winml-whisper-tiny-en`, `winml-whisper-base-en`, `winml-whisper-small-en`, `winml-whisper-turbo`) + `winml-transcribe` runtime, 2 Core AI `.aimodel` bundles (`cohere-nano-coreai-lut`, `cohere-2b-coreai-lut`) + `cohere-transcribe` runtime, and 4 GGML models (`whisper-tiny.en`, `whisper-base.en`, `whisper-small.en`, `whisper-tiny`) + `whisper-cli` runtime. Displays platform badges, **Install Runtime** triggers (`app_install_runtime`), live download progress bars (MB / total MB + %), Cancel, and Delete actions. |
| `PreviewStage` | [`ui/src/components/PreviewStage.tsx`](../ui/src/components/PreviewStage.tsx) | Exact aspect-ratio-locked `<canvas>` via `ResizeObserver`; direct-manipulation **On-Canvas Transform Gizmo** bound to `evaluateClipTransformAtTime(clip, localTime)` (pointer drag moves `transform.x`/`y` with `0.025` center-snap crosshairs, 4 corner scale handles adjust `transform.scale`, top rotate handle snaps to `0°` / `±90°` / `±180°`, live coordinate pill, respects locked tracks, toggled via the **Gizmo** button); Safe-Zones toggle; active **In/Out loop pill** with Clear Loop button; full transport bar (jump start/end, ±1 frame, play/pause, tabular-nums timecode, mute + Radix `Slider` volume); capability-gated **Agent Co-Editor Bar** (shown only when `canSendMessage \|\| canUpdateContext` is true: 4 quick chips `"Add viral captions"`, `"Tighten pacing"`, `"Cinematic grade"`, `"Sync cut at playhead"`, prompt input with active project/playhead/clip/markers/transcripts context, and `"Attach context"`). |
| `InspectorPanel` | [`ui/src/components/InspectorPanel.tsx`](../ui/src/components/InspectorPanel.tsx) | Project canvas settings when idle; context-aware tabbed clip inspector (`Text`/`Generator`, `Timing`, `Motion`, `Color`) built on shadcn `Tabs`, `Slider`, `Select`, `Switch`, `Button`, `Input`: **Text** (word highlighter, 6 caption presets & 6 animations, **Karaoke** `karaokeMode` toggle when `wordTimings` exist), **Generator** (palettes/BPM/angle), **Timing & Smart Audio** (speed/volume/fades, **Auto-Duck Under Speech** `duckUnderSpeech` toggle, one-click **Remove Dead Air (Auto Jump-Cut)** running browser `engine.detectSilences` with `app_detect_silences` server fallback and applying `remove_silences` with `ripple: true`), **Motion & Compositing** (6 one-click `MOTION_PRESETS` chips: `ken-burns-in`, `ken-burns-out`, `pan-left`, `pan-right`, `punch-in`, `fade-reveal`; per-property keyframe diamonds for `x`, `y`, `scale`, `rotation`, `opacity` + easing selector `linear`/`ease-in`/`ease-out`/`ease-in-out`; PiP masks `none`/`rounded`/`circle`/`split-v`/`split-h` with radius/split/invert; 6 blend modes `source-over`/`screen`/`multiply`/`overlay`/`lighten`/`darken`; **Chroma Key** toggle + green/blue/custom color swatch + `similarity`/`smoothness` sliders; transforms & transitions), and **Color** (8 filter presets + manual sliders). |
| `Timeline` | [`ui/src/components/Timeline.tsx`](../ui/src/components/Timeline.tsx) | **Viewport-virtualized** ruler ticks and clip nodes (`[visibleStartSec - 2, visibleEndSec + 2]` tracked via `ResizeObserver` + scroll position) handling 200+ clip timelines smoothly. Renders DPR-aware `<canvas>` audio waveforms (`WaveformCanvas`) on audio/beat clips, clickable amber **keyframe diamonds** along clips with `clip.keyframes`, colored diamond **timeline markers** on the ruler (click jumps playhead, right-click deletes; **`+ Marker`** toolbar popover), a **`Beats`** toolbar action calling `engine.detectBeats(asset, { maxBeats: 64 })` to batch-insert beat markers, and a cyan **In/Out loop highlight bar** on the ruler. Supports cursor-centered `Ctrl/Cmd + Wheel` zoom (`MIN_PX_PER_SEC = 10` to `MAX_PX_PER_SEC = 300`), `Shift + Wheel` horizontal pan, `Shift+Click` multi-clip selection + batch delete, magnetic snapping (to clips, playhead, markers, and loop bounds), drag-to-move, left/right trim handles, and track Mute/Hide/Lock toggles. |
| `ExportModal` | [`ui/src/components/ExportModal.tsx`](../ui/src/components/ExportModal.tsx) | Built with shadcn `Dialog` + `Progress`. 4 phases (`config` \| `rendering` \| `done` \| `error`). Format (`mp4`/`webm`), quality (`draft`/`standard`/`high`), optional custom `outputPath`, WebCodecs/MediaRecorder capability summary, auto-start on agent `request_export`, live frame/progress/EMA ETA/cancel, `${result.width}x${result.height}` filename, server disk save + local download copy, clean state reset on `!open`. |

### Global NLE Keyboard Shortcuts (`ui/src/App.tsx`)

Active whenever modals are closed and focus is not inside `<input>`, `<textarea>`, `<select>`, or `contentEditable`:

| Shortcut | Action |
| :--- | :--- |
| `Space` | Toggle Play / Pause (resets playback rate to `1x`) |
| `J` / `K` / `L` | Pro NLE shuttle playback (`J` slow `0.5x` / step back, `K` pause, `L` forward `1x` → `2x`) |
| `ArrowLeft` / `ArrowRight` | Step ±1 frame (`Shift` = ±10 frames) |
| `S` | Split selected clip (or clip under playhead) at current time |
| `M` | Drop a timeline marker at the current playhead time |
| `I` / `O` / `Alt + X` | Set Loop In (`I`), set Loop Out (`O`), or clear In/Out loop range (`Alt + X`) |
| `Cmd/Ctrl + Z` | Undo (`Shift + Cmd/Ctrl + Z` or `Cmd/Ctrl + Y` = Redo) |
| `Cmd/Ctrl + D` | Duplicate selected clip immediately after it |
| `Backspace` / `Delete` | Delete selected clip(s) (`Shift` = Ripple delete) |

---

## 3. Hooks & State Ownership

### Optimistic Draft & Debounced Persistence (`ui/src/App.tsx`)

- Continuous slider edits (`opts.immediate === false`) apply `applyEditOperations` locally into `liveDraftProject` for 60fps canvas updates and coalesce via `mergeClipPatches` before flushing after `260ms`.
- Discrete actions (`opts.immediate === true`, clip drag/trim release, preset clicks) and structural commands (undo/redo, split, duplicate, delete, project switch) flush pending patches immediately.

### MCP App Bridge Hook (`ui/src/hooks/useEditorBridge.ts`)

`useEditorBridge()` manages server communication, live sync, transcription/model actions, and standalone fallback:

1. **Pre-connect handler registration**: Calls `useApp({ appInfo, capabilities: {}, onAppCreated })` registering `ontoolinput`, `ontoolresult`, and `onerror` before the handshake resolves, and applies host styles via `useHostStyles(app, app?.getHostContext())`.
2. **Strict capability gating**: Reads `app.getHostCapabilities()` into `hostCapabilities` (`canCallServer`, `canSendMessage`, `canUpdateContext`).
3. **Live SSE sync & fallback**: Subscribes `EventSource` to `${mediaBaseUrl}/events?token=...` handling `project_updated`, `projects_changed`, `export_requested` (awaiting `refreshState` before setting `incomingExportRequest`), `model_download_progress` (updating `models[]` live), `models_updated`, and `transcript_updated`, with 5-second fallback polling on `onerror`.
4. **Media uploads, exports & transcription**:
   - Uploads & exports: primary binary `POST /upload/:projectId` and `POST /export/:projectId`, with automatic `512 KB` base64 chunked MCP fallbacks (`app_save_upload_chunk`, `app_save_export_chunk`).
   - Transcription: when browser `extractAudioWav16k` produces a WAV `Blob`, POSTs directly to `POST /transcribe/:projectId` with `X-Plugin-Token` and URI-encoded `X-Transcribe-Meta`; otherwise calls `app_transcribe_asset`.
   - Model, audio analysis & transcript actions: `refreshModels`, `downloadModel`, `cancelModelDownload`, `deleteModel`, `installRuntime` (`"cohere-transcribe" | "winml-transcribe" | "whisper-cli"`), `detectSilencesServer` (calling `app_detect_silences`), `saveTranscript`, `updateTranscript`, `generateCaptionsFromTranscript` (supporting `karaokeMode`), `exportProjectJson`, `importProjectJson`.
5. **Standalone Preview Mode**: Activates automatically when `window.parent === window`, on `appError`, or after a `2800ms` handshake timeout — hydrating a clean blank project via `createDefaultProject({ name: "Untitled Project", aspectRatio: "9:16", fps: 30 })`, all 10 `WHISPER_MODEL_CATALOG` entries, and platform-aware standalone `TranscriptionCapabilities` (including `winMlAvailable` / `coreAiAvailable`) in memory with `URL.createObjectURL` media/export handling (revoked on unmount).

### Video Engine Hook (`ui/src/hooks/useVideoEngine.ts`)

`useVideoEngine()` wraps `createVideoEngine(resolveMediaUrl)` from [`ui/src/engine/index.ts`](../ui/src/engine/index.ts):

- Exposes `setCanvasElement`, `playbackState`, `engineCapabilities`, `previewQuality` (`"auto" | "half" | "full"`), `setPreviewQuality`, `engineStats` (`pooledVideos`, `pooledImages`, `previewScale`), `play`, `pause`, `togglePlay`, `seek`, `stepFrame`, `setPlaybackRate`, `setLoopRange`, `setMasterAudio`, `extractAudioWav16k`, `detectSilences`, `detectBeats`, and `exportProject`.
- Preloads assets on `assetsSignature` changes and lazily generates missing thumbnails and 48-sample waveforms persisted via `app_update_asset_metadata`.

---

## 4. Responsive Layout & CSP Rules

### Container Breakpoints (`ResizeObserver` on `.studio-shell`)

Layout mode (`data-layout`) tracks `.studio-shell`'s actual container width rather than `window.innerWidth`:

| Mode | Container Width | Default Rails | Behavior |
| :--- | :--- | :--- | :--- |
| `wide` | `>= 960px` | Library (`268px`) + Inspector (`282px`) both open | Full 3-column layout, segmented aspect-ratio buttons, sync text label, preview volume slider, full Timeline toolbar labels, `136px` track headers. |
| `medium` | `680px–959px` | Inspector docked open, Library closed | Single-rail mode: opening one rail closes the other; compact aspect `<select>`. |
| `compact` | `< 680px` | Both closed | Rails open as overlay drawers (`.rail-slot.is-overlay`, `width: min(300px, 86vw)`, `z-index: 35`) over `.drawer-scrim` (`z-index: 30`). Selecting a clip opens Inspector and closes Library; tighter toolbars, `212px` timeline height, `96px` track headers, single-column export quality cards. |

### Strict CSP (`default-src 'none'`) Compliance

- `dist/index.html` must remain a single self-contained file well under Antigravity's 10 MiB resource limit (currently ~1,011 KB / ~291 KB gzipped with Tailwind v4, all 14 shadcn/Radix primitives, and the v3 engine/gizmo/keyframe/chroma-key UI).
- Zero `<script src=...>`, zero `<link href=...>`, zero remote fonts or CDN `@import`s. All icons are tree-shaken inline SVGs from `lucide-react`.
- Radix Portals (`Dialog`, `Select`, `Popover`, `DropdownMenu`, `Tooltip`) render into `document.body` inside the iframe with `z-50` layering and crisp focus rings.

---

## 5. Local Development, Debugging & Verification

### Common Commands (`package.json`)

```bash
npm install             # Install dependencies (Node 20+)
npm run typecheck       # tsc --noEmit across shared/, server/src/, ui/src/, vite.config.ts
npm run build           # Build UI (dist/index.html) + Server (scripts/server.mjs)
npm run build:ui        # Vite single-file UI bundle -> dist/index.html
npm run build:server    # esbuild Node 20 ESM bundle -> scripts/server.mjs
npm run dev:ui          # Watch-rebuild dist/index.html on UI edits
npm test                # Run automated Node unit & stdio MCP tests (server/tests/*.test.mjs)
npm run validate        # Strict plugin validation via agy plugin validate --json . (allowing only the root AGENTS.md warning)
npm run package         # Stage minimal 7-file runtime bundle & cross-platform .zip under release/
```

### Fast UI & Server Iteration

- **UI iteration in Antigravity**: Run `npm run dev:ui` and set `AGY_VIDEO_APP_HTML=/abs/path/to/dist/index.html` (or reinstall with `agy plugin install .`). Because `server/src/index.ts` re-reads HTML on every `resources/read`, closing and reopening the panel loads UI edits immediately without restarting the server.
- **Standalone browser preview**: Run `npx vite` (or serve `dist/index.html` over localhost) to test layouts, canvas playback, virtualized timeline, Model Manager UI, Voice/Transcribe UI, and WebCodecs/MediaRecorder export directly in Chrome DevTools.
- **Server iteration in Antigravity**: Run `npm run typecheck && npm run build:server && npm test`, reinstall if copied, and restart `agy-video-plugin_app` from **Customizations > Installed > Video Studio > MCP > Restart**.

### Debugging Checklist

- **Sync dot in `TopBar`**: Green (`Live sync`) = SSE connected; Cyan (`Connected`) = MCP connected with 5s polling fallback; Amber (`Standalone`) = standalone mode.
- **Server logs**: Use `console.error(...)` only; never write to `stdout`.
- **CSP / CORS checks**: Verify `resources/read` returns `_meta.ui.csp` matching `open_editor`'s `mediaBaseUrl`, and verify `<video>`/`<img>` elements set `crossOrigin = "anonymous"` before `.src`.

### Running Full Verification & Packaging

```bash
npm run typecheck
npm run build
npm test
npm run validate
npm run package
```

For release distribution flows (`.zip`, GitHub Releases CI, `.agents/plugins/`, and Marketplace), see [`docs/distribution.md`](./distribution.md).
