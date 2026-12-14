# Video Studio (`agy-video-plugin`)

An agent-driven, CapCut / Instagram Edits-style video editor packaged as an [Antigravity MCP App](https://antigravity.google/docs/mcp-apps) plugin. Self-contained across **macOS and Windows** with zero required external binaries (`ffmpeg`/`ffprobe` not needed).

## Key Features

- **Agent-Driven Co-Editing with Live Sync**: Direct Antigravity to assemble cuts, auto jump-cut dead air, add keyframes & motion presets, drop beat/chapter markers, transcribe speech, generate word-by-word karaoke captions, apply PiP masks/chroma key/blend modes/color grades, undo/redo, or trigger exports — every change pushes immediately to the open Video Studio panel over loopback Server-Sent Events (SSE).
- **shadcn/ui + Tailwind CSS v4 Studio Interface**:
  - Accessible Radix UI primitives (`ui/src/components/ui/*`) in a Studio Dark theme (`#0b0c10` obsidian canvas, `#22d3ee` cyan accents, zero external CDN/font URLs — 100% CSP `default-src 'none'` compliant).
  - **Direct-Manipulation On-Canvas Gizmo**: Click any visual or caption clip on the preview stage to drag position (with center-snap crosshairs), scale via corner handles, and rotate (with `0°`/`±90°`/`±180°` snapping) at 60fps.
  - **Pro Motion, Compositing & Smart Audio**: Per-property eased keyframes (`x`, `y`, `scale`, `rotation`, `opacity`) + 6 motion presets (`ken-burns-in`, `ken-burns-out`, `pan-left`, `pan-right`, `punch-in`, `fade-reveal`), PiP/split-screen masks (`rounded`, `circle`, `split-v`, `split-h`), 6 blend modes, YCbCr chroma key (green/blue screen), automatic speech audio ducking (`duckUnderSpeech`), and one-click dead-air silence removal (auto jump-cut).
  - **Scaled Multi-Track Timeline**: Viewport-virtualized clips and ruler ticks for 200+ clip timelines, DPR-aware `<canvas>` audio waveforms, timeline chapter/beat markers (`M` + automatic audio **Beats** detection), clickable keyframe diamonds on clips, In/Out loop playback (`I` / `O` / `Alt+X`), magnetic snapping, `Shift+Click` multi-clip selection, `Ctrl/Cmd + Wheel` cursor-centered zoom (`10–300 px/s`), `Shift + Wheel` pan, and `J / K / L` shuttle playback.
  - **Karaoke Word-by-Word Captions & Filters**: 6 animated caption presets (`bold-pop`, `minimal`, `pill`, `neon`, `editorial`, `subtitle`) with true word-by-word karaoke highlighting (`wordTimings` + `karaokeMode`) and 6 animations, **8 Color Filter Presets**, and **5 Procedural Generators** (`gradient`, `solid`, `title-card`, `bars`, `beat`) with a seeded 8-second 9:16 starter reel.
  - Projects feed, Activity feed, Media/Files bin (drag-and-drop upload or workspace scan), Voice/Transcribe tab, Exports drawer, and portable `.agyvideo.json` project export/import.
- **Cross-Platform Hardware-Accelerated Speech Transcription & Model Manager**:
  - **macOS Apple Silicon Core AI (`coreai-cohere`)**: Powered by the [`mweinbach/cohere-whisper-coreai`](https://github.com/mweinbach/cohere-whisper-coreai) Swift 6 / Core AI + Metal architecture with on-demand HuggingFace `.aimodel` bundles (`cohere-nano-coreai-lut` ~294 MB at ~179× realtime, `cohere-2b-coreai-lut` ~1.18 GB) delivering 10 ms word-level timestamps.
  - **Windows ML / ONNX Runtime DirectML (`winml-onnx`, Windows 10/11 x64 & ARM64)**: Zero-Python on-demand ONNX Runtime DirectML (`dml`) GPU/NPU acceleration across NVIDIA, AMD, Intel GPUs & NPUs (with automatic CPU fallback) and surgical HuggingFace ONNX Whisper downloads (`winml-whisper-tiny-en`, `winml-whisper-base-en`, `winml-whisper-small-en`, `winml-whisper-turbo` 99-language Q4F16).
  - **Cross-Platform Local Whisper (`local-whisper`, macOS + Windows)**: On-demand GGML models (`whisper-tiny.en`, `whisper-base.en`, `whisper-small.en`, `whisper-tiny`) paired with `whisper-cli` and zero-ffmpeg browser 16 kHz WAV extraction (`OfflineAudioContext`).
  - **Zero-Download Native OS Speech (`native-os`)**: Built-in macOS `SFSpeechRecognizer` (Swift) and Windows `.NET System.Speech` (PowerShell), plus browser **Live Mic Dictation** (`SpeechRecognition`) and optional **OpenAI Whisper** (`OPENAI_API_KEY`).
  - Interactive word-level transcript viewer with clickable playhead jump, inline editing, and one-click **Generate CapCut Captions** with word-by-word karaoke highlighting.
- **Self-Contained Cross-Platform Video Rendering (macOS + Windows)**:
  - Hardware-accelerated frame-by-frame **MP4 (H.264 + AAC, up to 4K)** export via browser **WebCodecs** (`VideoEncoder`/`AudioEncoder`) + `mp4-muxer` + offline `OfflineAudioContext` mixing (including speech ducking), with automatic **MediaRecorder** (`MP4`/`WebM`) fallback.
  - Pure-Node media container probing (`MP4`/`MOV`, `PNG`, `JPEG`, `WebP`, `GIF`, `WAV`), pure-Node WAV silence analysis, and RFC 7233 byte-range loopback streaming (`206 Partial Content`).

## Architecture

```text
agy-video-plugin/
├── plugin.json                    # Antigravity plugin manifest ("Video Studio")
├── mcp_config.json                # Local stdio MCP server registration (scripts/server.mjs)
├── skills/video-editor/           # Co-editor skill teaching agents pacing, jump-cuts, captions & transcription
├── shared/
│   ├── types.ts                   # Canonical v3 project, clip, keyframe, mask, marker, transcript & op types
│   ├── timeline.ts                # Pure v3 timeline ops, keyframe evaluator, migrateProject, 10-model catalog
│   └── engine.ts                  # Shared compositor, PreviewQuality, silence/beat analysis & export contract
├── server/
│   ├── src/
│   │   ├── index.ts               # MCP server (45 tools: 20 model-callable + 25 app-only, dynamic CSP)
│   │   ├── projectStore.ts        # Atomic JSON persistence, v3 migration, corrupt backups, undo/redo
│   │   ├── mediaHttp.ts           # Loopback 127.0.0.1 HTTP server (Range, upload/export/transcribe, SSE)
│   │   ├── mediaProbe.ts          # Zero-dependency Node media header inspector
│   │   ├── audioAnalysis.ts       # Pure-Node sliding-RMS WAV silence detector (optional ffmpeg fallback)
│   │   ├── modelManager.ts        # On-demand Core AI / WinML ONNX / GGML downloader & runtime installer
│   │   └── transcription.ts       # 5-tier cross-platform transcription orchestrator & parsers
│   └── tests/server.test.mjs      # Built-in node:test unit & stdio MCP integration suite (14 tests)
├── scripts/
│   ├── server.mjs                 # Built Node 20 ESM MCP server bundle
│   └── package-plugin.mjs         # Pure-Node cross-platform portable .zip release packager
└── ui/src/
    ├── engine/                    # Keyframe/mask/chroma Canvas2D compositor, ducking WebAudio, analysis, 4K export
    ├── hooks/                     # MCP App bridge + SSE sync + engine playback/quality/loop hooks
    ├── components/ui/             # 14 shadcn/ui + Radix UI primitives styled with Tailwind CSS v4
    └── components/                # PreviewStage (gizmo), virtualized Timeline (markers/loop), Inspector, Modals
```

### Security & CSP

- The embedded HTTP media server binds strictly to `127.0.0.1` on an ephemeral OS-assigned port (`0`) and requires a random per-process 24-byte hex token verified with `crypto.timingSafeEqual` on every non-`OPTIONS` request.
- The MCP UI resource (`ui://agy-video-plugin/app.html`) dynamically allowlists only that single loopback origin in `_meta.ui.csp.resourceDomains` and `_meta.ui.csp.connectDomains`.
- All UI assets are bundled into a single self-contained `dist/index.html` (`< 10 MiB`) with zero external CDN requests; downloaded transcription models and optional runtimes stay outside the plugin bundle under `${PLUGIN_DATA}/models/` and `${PLUGIN_DATA}/runtimes/`.

### Persistent Storage Layout

Projects, uploaded/exported files, and downloaded transcription models live under `--data-dir` / `${PLUGIN_DATA}` (falling back to `<tmpdir>/agy-video-plugin-data`):

```text
<dataDir>/
├── projects/<projectId>/
│   ├── project.json               # Atomically persisted v3 VideoProject (+ markers & transcripts)
│   ├── media/<assetId>-<name>     # Uploaded media assets (local workspace imports stay in-place)
│   └── exports/<exportId>-<name>  # Rendered MP4/WebM exports (unless custom outputPath is set)
├── models/<modelId>/              # On-demand Core AI (.aimodel), WinML ONNX, or Whisper GGML (.bin) models
└── runtimes/                      # Optional local runners (cohere-transcribe, winml-transcribe, whisper-cli)
```

## MCP Tools (45 Total)

### Model-Callable Tools (20)

| Tool | Purpose |
| :--- | :--- |
| `open_editor` | Open or focus the **Video Studio** UI (`aux_pane` or `global` view) and return the active project state. |
| `list_projects` / `get_project` | List all projects or inspect the full timeline, tracks, clips, markers, assets, transcripts, and exports. |
| `create_project` / `delete_project` | Create (`aspectRatio`, `fps`, optional `starterDemo`) or permanently delete a project. |
| `scan_workspace_media` / `import_media` | Recursively discover and register local workspace video, audio, and image files in-place. |
| `apply_edit_plan` / `split_clip` | Atomically apply `EditOperation` plans (`add_clip`, `update_clip`, `delete_clip`, `split_clip`, tracks, canvas, `add_captions_batch`, `add_marker`, `delete_marker`, `apply_motion_preset`, `remove_silences`) or split at a timestamp. |
| `detect_silences` / `auto_jump_cut` | Analyze dead-air silence ranges in an asset/clip and auto jump-cut pauses with ripple gap closing & undo support. |
| `undo_edit` / `redo_edit` | Step backward or forward through per-project revision history (up to 40 snapshots). |
| `list_transcription_models` / `download_transcription_model` / `delete_transcription_model` | Inspect OS transcription capabilities (Core AI, Windows ML DirectML, Whisper GGML, Native OS) and manage all 10 catalog models. |
| `transcribe_media` / `generate_captions_from_transcript` | Transcribe project assets/clips into word-timed transcripts and generate karaoke CapCut captions. |
| `request_export` / `list_exports` | Queue an MP4/WebM render via SSE and list completed exports with disk paths & sizes. |

### App-Only UI Bridge Tools (25)

Exposed with `_meta.ui.visibility = ["app"]` for direct UI-to-server sync: project/timeline CRUD (`app_get_state`, `app_select_project`, `app_create_project`, `app_delete_project`, `app_apply_operations`, `app_save_project`, `app_undo`, `app_redo`, `app_update_asset_metadata`, `app_import_workspace_files`, `app_clear_pending_export`), chunked transfer fallbacks (`app_save_upload_chunk`, `app_save_export_chunk`), transcription & model management (`app_list_models`, `app_download_model`, `app_cancel_model_download`, `app_delete_model`, `app_install_runtime`, `app_transcribe_asset`, `app_save_transcript`, `app_update_transcript`, `app_generate_captions`), audio analysis (`app_detect_silences`), and portable bundles (`app_export_project_json`, `app_import_project_json`).

## Development

Requires **Node.js 20+**.

```bash
# Install dependencies
npm install

# Build both the single-file UI (dist/index.html) and the MCP server (scripts/server.mjs)
npm run build

# Build individually or watch UI during development
npm run build:ui
npm run build:server
npm run dev:ui

# Typecheck TypeScript across shared/, server/, and ui/
npm run typecheck

# Run automated Node unit & stdio MCP integration tests (14/14 passing)
npm test

# Validate plugin manifest, skill, and MCP config against Antigravity's loader
npm run validate

# Build a clean, zero-warning portable .zip release bundle under release/
npm run package
```

## Installing & Distributing

Install directly from GitHub with the Antigravity CLI (macOS & Windows, no `npm install` needed):

```bash
agy plugin install https://github.com/mweinbach/agy-video-plugin
```

Or install from a local checkout:

```bash
npm run build
agy plugin install .
```

Or download a portable ~530 KB cross-platform `.zip` from [GitHub Releases](https://github.com/mweinbach/agy-video-plugin/releases) (or build one locally with `npm run package`; no Git, `npm`, or `node_modules` needed by recipients) — see [`docs/distribution.md`](./docs/distribution.md) for full `.zip`, GitHub URL, team workspace, and Marketplace distribution instructions.

After installing, launch **Video Studio** from:

- **Side panel**: Click **`+`** in the side panel (or **Overview > Plugins**) and select **Video Studio**, or ask the agent to *"Open Video Studio and turn my workspace clips into a 9:16 reel"*.
- **Full page**: Open **Plugins > Video Studio** from the left sidebar.

### Iterating Quickly

- **UI changes**: Run `npm run build:ui` (or `npm run dev:ui`), then close and reopen the panel in Antigravity. To load directly from your repo's `dist/index.html`, set `AGY_VIDEO_APP_HTML` or reinstall with `agy plugin install .`.
- **Server changes**: Run `npm run build:server`, reinstall (`agy plugin install .`) if installed as a copy, and restart the `agy-video-plugin_app` server from **Customizations > Installed > Video Studio > MCP > Restart**.

## Developer Docs

For contributor guidelines, invariants, extension checklists, and deep architectural references:

- [`AGENTS.md`](./AGENTS.md) — Contributor & coding-agent guide (repo map, invariants, commands, and extension playbooks).
- [`docs/architecture.md`](./docs/architecture.md) — System architecture, canonical v3 data model, coordinate spaces, 5-tier transcription matrix, undo/redo, and packaging.
- [`docs/compositor-and-export.md`](./docs/compositor-and-export.md) — Keyframe/mask/chroma/karaoke Canvas2D compositor, ducking WebAudio mixer, silence/beat analysis, WebSpeech, 4K WebCodecs H.264/AAC + `mp4-muxer` pipeline, and MediaRecorder fallback.
- [`docs/mcp-protocol-and-sync.md`](./docs/mcp-protocol-and-sync.md) — All 45 MCP tools (20 model-callable + 25 app-only), loopback HTTP Range/upload/export/transcribe/bundle endpoints, SSE sync, `ModelManager` (Core AI / WinML DirectML / GGML), `transcription.ts`, `audioAnalysis.ts`, `ProjectStore`, `mediaProbe.ts`, and `npm test`.
- [`docs/ui-and-development.md`](./docs/ui-and-development.md) — Tailwind v4 + shadcn/ui component system, on-canvas transform gizmo, pro Inspector, virtualized Timeline (markers/beats/loop/keyframe diamonds), platform-ordered Model Manager & Voice tab, responsive breakpoints, CSP rules, and dev workflows.
- [`docs/distribution.md`](./docs/distribution.md) — Portable `.zip` packaging (`npm run package`), GitHub Releases CI, team workspace sharing, and Antigravity Marketplace publishing.
