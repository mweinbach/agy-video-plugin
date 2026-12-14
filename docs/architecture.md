# System Architecture & Data Model

This document describes the end-to-end architecture, canonical shared data model, coordinate conventions, revision/undo lifecycle, cross-platform design decisions, and plugin packaging rules for **Video Studio** (`agy-video-plugin`).

---

## High-Level System Architecture

Video Studio separates **authoritative project storage & agent orchestration** (Node.js MCP server) from **interactive rendering & video encoding** (browser-side Canvas2D + WebAudio + WebCodecs inside Antigravity's isolated MCP App iframe).

```mermaid
flowchart LR
  subgraph Host["Antigravity Host"]
    Agent["Agent LLM\n(skills/video-editor/SKILL.md)"]
    Iframe["Isolated MCP App Iframe\n(dist/index.html, CSP default-src 'none')"]
  end

  subgraph Server["Node.js Process (scripts/server.mjs)"]
    MCP["Stdio MCP Server\n(server/src/index.ts)"]
    Store["ProjectStore\n(server/src/projectStore.ts)"]
    Probe["Pure-Node Probe & Silence\n(mediaProbe.ts / audioAnalysis.ts)"]
    Models["ModelManager + Transcription\n(modelManager.ts / transcription.ts)"]
    HTTP["Loopback HTTP + SSE\n(server/src/mediaHttp.ts\n127.0.0.1:&lt;port&gt;)"]
  end

  subgraph Shared["Shared Pure Core (shared/)"]
    Types["types.ts / timeline.ts / engine.ts"]
  end

  Disk[("${PLUGIN_DATA}\nprojects/&lt;id&gt;/project.json\nmedia/ · exports/\nmodels/ · runtimes/")]

  Agent <-- "MCP JSON-RPC (stdio)\n20 model tools" --> MCP
  Iframe <-- "MCP App postMessage\n25 app_* tools" --> MCP
  Iframe <-- "HTTP + Token Auth (CSP allowlisted)\nGET /media (206), POST /upload /export /transcribe\nGET /projects/:id/bundle, GET /events (SSE)" --> HTTP
  MCP --> Store
  MCP --> Models
  HTTP --> Store
  HTTP --> Models
  Store --> Probe
  Store <--> Disk
  Models <--> Disk
  MCP -.-> Types
  Iframe -.-> Types
```

### Why Two Channels (MCP `postMessage` + Loopback HTTP)?
- **MCP `postMessage` (`app.callServerTool`)** handles structured control-plane RPCs (state hydration, timeline edits, undo/redo, workspace scans, metadata updates) and provides a `512 KB` base64 chunked fallback (`app_save_upload_chunk`, `app_save_export_chunk`) if HTTP uploads ever fail.
- **Loopback HTTP (`http://127.0.0.1:<port>`)** handles data-plane streaming that cannot cleanly pass through JSON-RPC:
  - RFC 7233 `206 Partial Content` byte-range streaming for `<video>` scrubbing without loading hundreds of megabytes into memory.
  - Raw binary uploads (`POST /upload/:projectId`) and rendered MP4/WebM export saves (`POST /export/:projectId`).
  - Real-time Server-Sent Events (`GET /events`) pushing `project_updated`, `projects_changed`, and `export_requested` directly from agent tool calls to the open UI.

---

## Canonical Data Model (`shared/`)

All files in `shared/` are **100% pure TypeScript** with zero Node built-ins and zero DOM dependencies so both `esbuild` (server) and `vite` (browser) bundle the exact same contract.

### 1. `shared/types.ts`

#### Project Root & Canvas (Schema v3)
- `AspectRatio`: `"9:16" | "16:9" | "1:1" | "4:5"`
- `Resolution`: `{ width, height, fps }`
- `VideoProject`:
  - Metadata: `schemaVersion` (current: `3`, `CURRENT_SCHEMA_VERSION`), `id`, `name`, `description?`, `createdAt`, `updatedAt`, `revision` (monotonic integer)
  - Canvas: `aspectRatio`, `width`, `height`, `fps`, `backgroundColor`, `durationSec`
  - Media & Timeline: `assets: MediaAsset[]`, `tracks: Track[]`, `clips: Clip[]`, `markers: TimelineMarker[]`
  - Collaboration, Transcripts & Output: `feed: FeedEvent[]`, `exports: ExportRecord[]`, `transcripts: TranscriptRecord[]`, `pendingExport?: ExportRequest | null`
- `ProjectSummary`: Lightweight projection (`id`, `name`, `aspectRatio`, `width`, `height`, `fps`, `durationSec`, `clipCount`, `assetCount`, `exportCount`, `revision`, `updatedAt`, `lastEventSummary?`) used in the Projects Feed and compact server lists.

#### Transcription & Model Catalog Types
- `TranscriptionBackend`: `"coreai-cohere" | "winml-onnx" | "local-whisper" | "native-os" | "web-speech" | "openai-whisper"`
- `WhisperModelId`:
  - Apple Core AI (`coreai-cohere`): `"cohere-nano-coreai-lut" | "cohere-2b-coreai-lut"`
  - Windows ML ONNX (`winml-onnx`): `"winml-whisper-tiny-en" | "winml-whisper-base-en" | "winml-whisper-small-en" | "winml-whisper-turbo"`
  - Cross-platform GGML (`whisper-ggml`): `"whisper-tiny.en" | "whisper-base.en" | "whisper-small.en" | "whisper-tiny"`
- `TranscriptionModelFamily`: `"coreai-cohere" | "winml-onnx" | "whisper-ggml"`
- `WhisperModelStatus`: `"not_installed" | "downloading" | "installed" | "error"`
- `WhisperModelInfo`: `{ id, label, description, sizeBytes, languages, family, platforms, hfRepo, hfFile?, hfFiles?, onnxDtype?, supportsWordTimestamps?, status, progress?, downloadedBytes?, localPath?, error? }`
- `TranscriptWord`, `TranscriptSegment`, `TranscriptRecord`: Word-level (`startSec`, `endSec`, `confidence?`) and segment-level persisted transcripts linked to `projectId` and optional `assetId`/`clipId`.
- `TranscriptionCapabilities`: Runtime capability matrix (`platform`, `arch?`, `coreAiAvailable`, `coreAiRuntimeInstalled`, `coreAiNote`, `winMlAvailable?`, `winMlRuntimeInstalled?`, `winMlExecutionProviders?`, `winMlNote?`, `nativeOsAvailable`, `nativeOsEngineName`, `nativeOsNote`, `localWhisperAvailable`, `localWhisperRuntime`, `cloudApiConfigured`, `recommendedBackend`).

#### Assets, Tracks, Markers & Clips
- `MediaKind`: `"video" | "audio" | "image" | "generator"`
- `MediaAsset`: Represents an imported local file (`source: "imported" | "workspace"`), browser upload (`source: "uploaded"`), or generated asset (`source: "generated"`). Holds `mimeType`, optional `filePath`, `sizeBytes`, `durationSec`, `width`, `height`, `hasAudio`, and optional browser-enriched `thumbnailDataUrl` + normalized `waveform` peaks (`[0, 1]`).
- `TrackType`: `"video" | "overlay" | "text" | "audio"`
- `Track`: `{ id, name, type, muted, hidden, locked, volume }` (`volume` in `[0, 2]`).
- `TimelineMarker`: `{ id, timeSec, label, color }` — chapter, beat, or edit markers ordered by `timeSec`.
- `SilenceRange`: `{ startSec, endSec, durationSec, avgDb }` — dead-air interval returned by browser `detectAudioSilences` or pure-Node `detectSilencesInWavFile`.
- `ClipKind`: `"video" | "image" | "audio" | "text" | "generator"`
- `Clip`:
  - Placement & timing: `id`, `trackId`, `assetId?`, `kind`, `name`, `startSec`, `durationSec`, `sourceStartSec`, `speed` (`[0.1, 16]`), `color?`
  - Audio envelope & ducking: `volume` (`[0, 2]`), `muted`, `fadeInSec`, `fadeOutSec`, `duckUnderSpeech?`
  - Visuals & motion: `transform: ClipTransform`, `keyframes?: ClipKeyframe[]`, `filter: ClipFilter`, `blendMode?: BlendMode`, `mask?: ClipMask`, `chromaKey?: ChromaKeyConfig`, `transitionIn?: TransitionSpec`, `transitionOut?: TransitionSpec`
  - Specialized payloads: `text?: TextOverlay` (for `text` clips), `generator?: GeneratorConfig` (for `generator` clips)

#### Visual, Motion & Styling Value Objects
- `ClipTransform`: `{ x, y, scale, rotation, opacity, fit }` where `fit: "cover" | "contain" | "fill"`.
- `KeyframeProperty`: `"x" | "y" | "scale" | "rotation" | "opacity"`; `KeyframeEasing`: `"linear" | "ease-in" | "ease-out" | "ease-in-out"`; `ClipKeyframe`: `{ id, timeSec, property, value, easing }` (`timeSec` relative to clip start).
- `MotionPresetId`: `"ken-burns-in" | "ken-burns-out" | "pan-left" | "pan-right" | "punch-in" | "fade-reveal"`.
- `BlendMode`: `"source-over" | "screen" | "multiply" | "overlay" | "lighten" | "darken"`.
- `ClipMask`: `{ shape: "none" | "rounded" | "circle" | "split-v" | "split-h", radius?, invert? }`.
- `ChromaKeyConfig`: `{ enabled, color, similarity, smoothness }`.
- `FilterPreset`: `"none" | "warm" | "cool" | "cinematic" | "vivid" | "noir" | "vintage" | "fade"`.
- `ClipFilter`: `{ preset, brightness, contrast, saturation, exposure, blur, vignette }`.
- `TransitionType`: `"none" | "crossfade" | "fade-black" | "slide-left" | "slide-up" | "zoom-in" | "wipe"`.
- `TransitionSpec`: `{ type, durationSec }`.
- `CaptionStylePreset`: `"bold-pop" | "minimal" | "pill" | "neon" | "editorial" | "subtitle"`.
- `TextAnimation`: `"none" | "pop" | "fade" | "slide-up" | "typewriter" | "bounce"`.
- `TextOverlay`: `{ text, preset, fontSize, fontWeight, color, backgroundColor?, strokeColor?, strokeWidth?, align, animation, highlightWord?, wordTimings?, karaokeMode? }` (`wordTimings` timestamps are **relative to clip start** `0..clip.durationSec`).
- `GeneratorKind`: `"gradient" | "solid" | "title-card" | "bars" | "beat"`.
- `GeneratorConfig`: `{ kind, colors, label?, angle?, bpm? }`.

#### Atomic Edits & Bridge Payloads
- `EditOperation` (14-variant discriminated union keyed by `op`):
  1. `add_clip` (`clip: AddClipInput` — `trackId` optional; auto-routed by `kind`; supports v3 `keyframes`, `blendMode`, `mask`, `chromaKey`, `duckUnderSpeech`)
  2. `update_clip` (`clipId`, `patch: UpdateClipPatch` — `null` clears `transitionIn`/`transitionOut`/`keyframes`/`mask`/`chromaKey`)
  3. `delete_clip` (`clipId`, `ripple?: boolean`)
  4. `split_clip` (`clipId`, `atSec`, `newClipId?` — slices and shifts `keyframes` across split halves)
  5. `add_track` (`track`, `insertIndex?`)
  6. `update_track` (`trackId`, `patch`)
  7. `delete_track` (`trackId` — also removes clips belonging to that track)
  8. `set_canvas` (`aspectRatio?`, `width?`, `height?`, `fps?`, `backgroundColor?`)
  9. `rename_project` (`name`, `description?`)
  10. `add_captions_batch` (`trackId?`, `preset?`, `animation?`, `y?`, `replaceExisting?`, `captions: CaptionBatchItem[]` incl. optional `wordTimings` & `karaokeMode`)
  11. `add_marker` (`marker: Omit<TimelineMarker, "id"> & { id?: string }`)
  12. `delete_marker` (`markerId`)
  13. `apply_motion_preset` (`clipId`, `preset: MotionPresetId`)
  14. `remove_silences` (`clipId`, `silences: SilenceRange[]`, `padSec?` default `0.06`, `ripple?` default `true`, `coordinateSpace?: "clip" | "source"` — cuts dead air into tight jump-cut segments, preserves clip effects/keyframes, and ripples downstream same-track clips)
- `EditorBridgePayload`: Returned by `open_editor` and `app_get_state`: `{ mediaBaseUrl, mediaToken, projects, activeProject, capabilities: { ffmpegAvailable, platform }, canUndo?, canRedo?, models?, transcriptionCapabilities? }`.
- `ProbedMediaInfo`: Shared return shape of `server/src/mediaProbe.ts`.

### 2. `shared/timeline.ts`

Pure deterministic state transitions and constants:

| Export | Purpose |
| :--- | :--- |
| `ASPECT_PRESETS` | `"9:16"` (`1080×1920`), `"16:9"` (`1920×1080`), `"1:1"` (`1080×1080`), `"4:5"` (`1080×1350`). |
| `FILTER_PRESETS`, `DEFAULT_FILTER` | Canonical base values for all 8 color presets. |
| `CAPTION_PRESETS` | Canonical typography/backdrop/animation defaults for all 6 caption presets. |
| `DEFAULT_TRANSFORM` | Centered identity transform (`x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, fit: "cover"`). |
| `CURRENT_SCHEMA_VERSION`, `migrateProject(raw)` | Schema v3 migration upgrading v1/v2 or partial project JSON safely with valid defaults, normalized clips/tracks/v3 effects, `transcripts: []`, and `markers: []` (paired with `.corrupt.<ts>` backup preservation in `ProjectStore`). |
| `WHISPER_MODEL_CATALOG` | Canonical metadata for all 10 downloadable models (2 Apple Core AI Cohere LUT bundles + 4 Windows ML DirectML ONNX Whisper models with surgical `hfFiles` + 4 cross-platform GGML Whisper models). |
| `MOTION_PRESETS`, `buildMotionPresetKeyframes(...)`, `evaluateClipTransformAtTime(clip, localTimeSec)` | 6 motion presets (`ken-burns-in`, `ken-burns-out`, `pan-left`, `pan-right`, `punch-in`, `fade-reveal`) and cubic/linear eased per-property keyframe evaluator. |
| `generateCaptionsFromTranscript(transcript, opts?)` | Pure converter turning word-level or segment-level `TranscriptRecord`s into punchy 3–6 word `add_captions_batch` operations with relative `wordTimings`, `karaokeMode: true`, pause/punctuation breaks, and stopword-aware `highlightWord` selection. |
| `MIN_CLIP_DURATION_SEC`, `MAX_FEED_EVENTS` | Guardrails: `0.05s` minimum clip/split segment, `200` retained feed events. |
| `createDefaultTracks()` | Seeds 4 standard tracks: `track-text`, `track-overlay`, `track-video`, `track-audio`. |
| `createDefaultProject(opts?)` | Creates an empty project with default tracks and an initial system `FeedEvent`. |
| `createStarterDemoProject(id?)` | Seeds an 8.0s `9:16` demo reel (3 gradient/title-card scenes, beat visualizer overlay, 3 animated captions, 120 BPM beat generator) playable immediately with zero local files. |
| `applyEditOperations(project, ops, actor, summary?)` | Clones via `structuredClone`, applies all ops atomically with validation/clamping, increments `revision`, updates `updatedAt`, recalculates `durationSec`, and appends a `FeedEvent`. |
| `splitClipInProject(...)`, `deleteClipInProject(...)` | Single-operation convenience wrappers around `applyEditOperations`. |
| `recalculateDuration(project)` | Max `clip.startSec + clip.durationSec` rounded to milliseconds (`roundSec`). |
| `getActiveVisualClipsAtTime(project, timeSec)` | Returns active non-audio, non-hidden clips sorted bottom-to-top for Canvas2D compositing. |
| `summarizeProject(project)` | Builds `ProjectSummary` including the latest feed event summary. |
| `formatTimecode(sec, fps?)`, `formatDurationShort(sec)` | Deterministic `MM:SS:FF` (or `HH:MM:SS:FF`) and short duration formatters. |
| `createId(prefix)`, `roundSec(value)` | Cross-environment ID generator (`crypto.randomUUID` with fallback) and millisecond rounder. |

#### Key Behavioral Rules in `applyEditOperations`
- **Automatic track routing**: When `add_clip` omits `trackId` (or passes an unknown ID), `preferredTrackTypeForClip` routes `text -> "text"`, `audio -> "audio"`, `generator(kind: "beat") -> "audio"`, and `video | image | generator -> "video"` (falling back to `"overlay"` or creating the track if absent).
- **Preset-switch merging**: In `update_clip`, changing `patch.filter.preset` seeds numeric sliders from `FILTER_PRESETS[preset]` before applying any explicit slider overrides in the same patch. Likewise, changing `patch.text.preset` seeds typography defaults from `CAPTION_PRESETS[preset]` before applying explicit overrides.
- **Split semantics**: `split_clip` requires at least `MIN_CLIP_DURATION_SEC` (`0.05s`) on each side. The right-hand clip advances `sourceStartSec` by `leftDuration * clip.speed`, retains `transitionOut` and clamped `fadeOutSec`, and clears `transitionIn`/`fadeInSec`; the left-hand clip retains `transitionIn` and clears `transitionOut`/`fadeOutSec`.
- **Ripple delete**: `delete_clip` with `ripple: true` shifts all later clips on the **same track** (`clip.startSec > removed.startSec`) left by `removed.durationSec` without moving past `removed.startSec`.

### 3. `shared/engine.ts`

Defines the browser engine contract (`IVideoEngine`) implemented by `ui/src/engine/videoEngine.ts` and consumed by `ui/src/hooks/useVideoEngine.ts`:
- `MediaUrlResolver`: `(asset: MediaAsset) => string | null`
- `CompositorFrameOptions`: `{ width?, height?, showSafeZones?, selectedClipId?, renderScale?, isPlaying? }`
- `PreviewQuality` (`"auto" | "half" | "full"`), `EngineStats` (`{ pooledVideos, pooledImages, previewScale }`), `extractAudioWav16k(asset, clipRange?)`, `setLoopRange(range)`, `detectSilences(asset, opts?)`, and `detectBeats(asset, opts?)`
- `ExportOptions`, `ExportProgress`, `ExportResult`, `ExportEncoderKind` (`"webcodecs-mp4" | "mediarecorder-mp4" | "mediarecorder-webm"`)
- `EXPORT_QUALITY_PRESETS`: `"draft"` (`0.5×`, 2.5 Mbps), `"standard"` (`1×`, 6 Mbps), `"high"` (`1×`, 12 Mbps)
- `EnginePlaybackState` (incl. `loopRange`), `EngineMediaCapabilities`

---

## 5-Tier Cross-Platform Transcription & On-Demand `ModelManager`

To keep the shipped plugin bundle tiny (`~500 KB` zipped) and free of OS-locked `.node` native addons, all downloadable models and optional native runtimes live strictly outside the plugin bundle under `${PLUGIN_DATA}`:

- `${PLUGIN_DATA}/models/<modelId>/`: downloaded model artifacts (Core AI `.aimodel` directories, WinML ONNX `fp16`/`q4f16` graphs + tokenizer JSONs, or `ggml-*.bin` files) written via `.part` temp files and atomic rename, with `.complete.json` completion markers and throttled SSE `model_download_progress` events.
- `${PLUGIN_DATA}/runtimes/`: optional on-demand CLI runtimes:
  - `cohere-transcribe/` (macOS Apple Silicon): built via `swift build -c release` from `mweinbach/cohere-whisper-coreai`
  - `winml-transcribe/` (Windows 10/11 x64 & ARM64): self-contained zero-Python ESM runner (`run.mjs`) provisioned on demand with `@huggingface/transformers` + `onnxruntime-node` (prebuilt DirectML GPU/NPU bindings + CPU fallback)
  - `whisper-cli/` (macOS + Windows): Homebrew / `PATH` / prebuilt `whisper-cli.exe`

`server/src/transcription.ts` orchestrates 5 tiers (plus browser live dictation via `ui/src/engine/webSpeech.ts`):
1. **`coreai-cohere` (macOS Apple Silicon)**: Invokes `cohere-transcribe --bundle <dir> --audio <file> --timestamps --json` against pre-converted Core AI `.aimodel` LUT bundles (`cohere-nano-coreai-lut` ~294 MB, `cohere-2b-coreai-lut` ~1.18 GB), returning 10 ms word timestamps and decoding WAV/MP4/MOV/M4A/MP3/FLAC natively via `AVFoundation`.
2. **`winml-onnx` (Windows 10/11 — DirectML GPU/NPU)**: Invokes `node <runtimes>/winml-transcribe/run.mjs --model-dir <dir> --audio <wav16k> --dtype <fp16|q4f16>` against surgically downloaded `onnx-community/whisper-*` models (`winml-whisper-tiny-en` ~80 MB, `winml-whisper-base-en` ~150 MB, `winml-whisper-small-en` ~490 MB, `winml-whisper-turbo` ~568 MB 99-lang) accelerated via ONNX Runtime DirectML (`device: "dml"`) with automatic CPU fallback and word-level timestamps (`parseWinMlOnnxJson`).
3. **`local-whisper` (macOS + Windows)**: Invokes `whisper-cli -m <ggml> -f <wav16k> -ojf` against downloaded GGML models (`whisper-tiny.en`, `whisper-base.en`, `whisper-small.en`, `whisper-tiny`), parsing per-token timestamps into `TranscriptWord[]`.
4. **`native-os` (Zero-Download OS Speech)**: macOS Swift `SFSpeechRecognizer` (`requiresOnDeviceRecognition = true` when available) or Windows PowerShell `.NET System.Speech.Recognition.SpeechRecognitionEngine`.
5. **`openai-whisper` (Optional Cloud)**: Uses Node 20 built-in `fetch` + `FormData` when `OPENAI_API_KEY` is configured (`whisper-1`, `verbose_json`, word+segment timestamps).

For formats needing 16 kHz mono WAV on machines without `ffmpeg`, the browser UI calls `engine.extractAudioWav16k()` (`OfflineAudioContext`) and uploads the WAV directly to `POST /transcribe/:projectId`.

---

## Coordinate System, Layering & 9:16 Safe Zones

### Track Stacking Order
`project.tracks` is ordered **top-to-bottom** as displayed in the Timeline UI:
1. `index 0` — `track-text` (`"text"`) — painted **last** (topmost visual layer)
2. `index 1` — `track-overlay` (`"overlay"`)
3. `index 2` — `track-video` (`"video"`) — painted **first** (bottom visual layer)
4. `index 3` — `track-audio` (`"audio"`) — audio-only (excluded from visual compositing)

`getActiveVisualClipsAtTime()` sorts descending by `trackIndex` (tie-breaking by `clip.startSec`) so painters always composite cleanly from bottom layer to top layer.

### Normalized Transform Coordinates
`ClipTransform.x` and `ClipTransform.y` are resolution-independent offsets relative to the canvas center in `[-1, 1]` (clamped to `[-2, 2]` to allow off-canvas placement):

```text
cx = canvasWidth  * 0.5 + transform.x * (canvasWidth  * 0.5)
cy = canvasHeight * 0.5 + transform.y * (canvasHeight * 0.5)
```

- `(0, 0)` = exact canvas center
- `(-1, -1)` = top-left corner; `(+1, +1)` = bottom-right corner
- `y = 0.42` (default `add_captions_batch` vertical anchor) = `71%` down the frame, cleanly above short-form social bottom chrome
- Font sizes and stroke/padding metrics scale proportionally by `Math.min(width, height) / 1080` so `draft` (`540×960`) previews and `1080×1920` exports have identical framing.

### 9:16 Social Safe Zones
Both `ui/src/engine/compositor.ts` (`showSafeZones: true`) and `skills/video-editor/SKILL.md` align on the same vertical framing zones:
- **Top danger zone**: top `14%` of frame (`y < -0.72`)
- **Bottom danger zone**: bottom `22%` of frame (`y > +0.56`)
- **Right action rail** (vertical canvases where `height > width`): right `16%` of frame (`x > +0.68`)

Safe-zone guides are preview-only and are explicitly forced `false` during export.

---

## Revision, Undo/Redo & Live Sync Flow

```mermaid
sequenceDiagram
  participant UI as Studio UI (useEditorBridge)
  participant Server as MCP Server + ProjectStore
  participant SSE as Loopback SSE (/events)
  participant Agent as Antigravity Agent

  Note over UI,Server: User Edit (Inspector / Timeline)
  UI->>UI: Optimistic local applyEditOperations() for 60fps preview
  UI->>Server: app_apply_operations / app_save_project
  Server->>Server: Push previous snapshot to undo stack (max 40), clear redo
  Server->>Server: Atomic temp+rename write to project.json (revision++)
  Server->>SSE: broadcast("project_updated", { projectId, revision })

  Note over Agent,UI: Agent Co-Edit
  Agent->>Server: apply_edit_plan(operations, summary)
  Server->>Server: Push undo snapshot, applyEditOperations(..., "agent"), persist
  Server->>SSE: broadcast("project_updated", { projectId, revision })
  SSE-->>UI: EventSource receives "project_updated"
  UI->>Server: app_get_state({ projectId })
  Server-->>UI: Latest VideoProject + canUndo/canRedo
  UI->>UI: Re-render Canvas2D preview & update Timeline + Activity Feed
```

- **Undo / Redo**: `ProjectStore` keeps up to `40` deep-cloned `VideoProject` snapshots per project in memory (`MAX_HISTORY_PER_PROJECT = 40`). Both user edits (`app_undo`/`app_redo`) and agent edits (`undo_edit`/`redo_edit`) share the same stack, and `saveProject()` preserves server-managed `assets` and `exports` metadata against stale UI overwrites.
- **Per-project serialization**: `ProjectStore` queues writes per project ID so overlapping UI saves, metadata enrichments, and agent tool calls never race on `project.json`.

---

## Cross-Platform Design Decisions

| Concern | Decision |
| :--- | :--- |
| **Zero external media tools** | Video decoding/compositing uses Canvas2D, audio mixing uses WebAudio (`AudioContext` + `OfflineAudioContext`), MP4 export uses WebCodecs + `mp4-muxer` with automatic `MediaRecorder` fallback, and server-side probing uses pure-Node header parsing (`server/src/mediaProbe.ts`). |
| **Runtime launcher** | `mcp_config.json` executes `"command": "node"` with `${PLUGIN_ROOT}/scripts/server.mjs` and `--data-dir ${PLUGIN_DATA}` — works identically on macOS and Windows with no shell wrappers. |
| **Filesystem safety** | Strictly `node:path` joins/resolution; filename sanitization strips path separators, control chars, illegal Windows chars (`<>:"/\|?*`), and prefixes Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`). |
| **Atomic persistence on Windows** | Writes to `.<basename>.<pid>-<hex>.tmp` then renames; retries `EPERM`/`EBUSY`/`EACCES` briefly (`30ms`, `80ms`, `160ms`) to handle Windows antivirus/indexer file locks. |
| **Media stream descriptor hygiene** | `server/src/mediaHttp.ts` destroys `fs.createReadStream` handles immediately on client abort/close so Windows file locks are never leaked. |
| **Ephemeral loopback binding** | HTTP server binds to `127.0.0.1:0` (OS-assigned ephemeral port) with a 24-byte random hex token checked via `crypto.timingSafeEqual`, avoiding port collisions across instances. |

---

## Plugin Packaging Rules

- **`plugin.json`**: Keep only supported Antigravity manifest keys (`$schema`, `name`, `displayName`, `version`, `description`, `logo`, `suggestedPrompts` — up to 3, `license`, `keywords`).
- **Built artifacts & portable packaging**: Both `dist/index.html` (UI) and `scripts/server.mjs` (server) must be built via `npm run build` before running `agy plugin install .` or `npm run package`. Run `npm run package` (`scripts/package-plugin.mjs`) to stage the 7-file runtime bundle and cross-platform `.zip` archive in `release/` (which excludes root `AGENTS.md` and dev files so `agy plugin validate --strict` passes with zero warnings). See **[Distribution & Release Packaging](distribution.md)** for full release workflows.
- **Skill vs Contributor Rules**:
  - `skills/video-editor/SKILL.md` ships inside the plugin to instruct end-user agents on Video Studio MCP tools and editing craft.
  - Root `AGENTS.md` is contributor-only documentation and must **not** be moved into `rules/AGENTS.md` (which would inject contributor instructions into every end-user prompt).
- **Validation**: Run `npm run validate` (executes `agy plugin validate --json .` and fails on any error or any warning other than the expected root `AGENTS.md` notice). Note that raw `agy plugin validate --strict .` exits `1` solely because root `AGENTS.md` is intentionally placed outside `rules/`.
