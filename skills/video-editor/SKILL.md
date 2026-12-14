---
name: video-editor
description: Act as a CapCut / Instagram Edits-style co-editor using Video Studio MCP tools to create projects, import workspace footage, assemble multitrack timelines, style animated captions, grade clips, refine cuts, and export MP4/WebM videos.
---

# Video Studio Co-Editor

Use the `agy-video-plugin` MCP tools to build and iterate on video edits live inside Antigravity's **Video Studio** panel. Every timeline mutation syncs immediately to the interactive preview and activity feed so the user can watch, scrub, tweak, and export.

## Core Tools

| Tool | When to use |
| :--- | :--- |
| `open_editor` | Open or focus the Video Studio UI (optionally targeting a specific `projectId`). Call this early so the user sees live progress. |
| `create_project` | Start a fresh project (`name`, `aspectRatio`: `"9:16" \| "16:9" \| "1:1" \| "4:5"`, `fps`, optional `starterDemo`). |
| `scan_workspace_media` | Discover video, image, and audio assets in the user's workspace before importing. |
| `import_media` | Register one or more local media files into the active project's media bin (probing dimensions & duration automatically). |
| `apply_edit_plan` | Apply one or more atomic `EditOperation` steps (`add_clip`, `update_clip`, `delete_clip`, `split_clip`, `add_track`, `update_track`, `delete_track`, `set_canvas`, `rename_project`, `add_captions_batch`, `add_marker`, `delete_marker`, `apply_motion_preset`, `remove_silences`) with a clear `summary`. |
| `split_clip` | Split a clip at an exact timeline timestamp (`atSec`) to trim dead air, insert B-roll, or cut on the beat. |
| `detect_silences` | Detect dead-air silence ranges (`thresholdDb`, `minSilenceSec`) in an asset, clip, or WAV file. |
| `auto_jump_cut` | Automatically remove dead-air silences from a clip (`padSec`, `ripple: true`) with undo support. |
| `undo_edit` | Revert the most recent timeline revision if the user wants to roll back an experiment. |
| `list_transcription_models` | Check OS transcription capabilities (macOS Apple Core AI Cohere, Windows ML ONNX DirectML GPU/NPU, cross-platform Local Whisper GGML, Native OS Speech, OpenAI Whisper) and installed local models. |
| `download_transcription_model` | Download a local model on demand (`cohere-nano-coreai-lut` / `cohere-2b-coreai-lut` on macOS Apple Silicon, `winml-whisper-tiny-en` / `winml-whisper-base-en` / `winml-whisper-small-en` / `winml-whisper-turbo` on Windows DirectML, or `whisper-tiny.en` / `whisper-base.en` / `whisper-small.en` / `whisper-tiny` GGML). |
| `delete_transcription_model` | Remove a downloaded local transcription model from plugin data storage. |
| `transcribe_media` | Transcribe an asset, clip, or local audio/video file into word-timed segments and optionally auto-generate karaoke captions (`autoGenerateCaptions: true`). |
| `generate_captions_from_transcript` | Convert a stored transcript into punchy 3–6 word karaoke CapCut captions (`preset`, `animation`, `maxWordsPerCaption`, `yPosition`, `replaceExisting`, `karaokeMode`). |
| `request_export` | Trigger a client-side MP4/WebM render (`format`, `quality`: `"draft" \| "standard" \| "high"`, optional `outputPath`). |

## Recommended Workflow

1. **Open & orient**: Call `open_editor` first so the Video Studio panel is visible. Inspect the returned `activeProject` (or call `create_project` if the user wants a new cut).
2. **Gather media**: If editing local files, run `scan_workspace_media` and import only the relevant files via `import_media`. If the user has no footage yet, use procedural `generator` clips (`gradient`, `title-card`, `bars`, `solid`, `beat`) to draft a complete playable edit immediately.
3. **Batch edits cleanly**: Group cohesive changes (e.g., assembling the A-roll sequence, adding transitions, and laying down captions with `add_captions_batch`) into a single `apply_edit_plan` call with a concise human-readable `summary`.
4. **Iterate with precision**: Use `split_clip`, `auto_jump_cut` (or `detect_silences` + `remove_silences`) to remove dead air, `apply_motion_preset` / `keyframes` for animated zooms & pans, `mask` / `blendMode` / `chromaKey` for PiP overlays and green-screen compositing, `duckUnderSpeech: true` on music/beat clips, `add_marker` for chapter/beat cues, or `delete_clip` (`ripple: true` to close gaps). Use `undo_edit` when asked to revert.
5. **Transcribe & auto-caption speech**: Call `list_transcription_models` to see which local backend is ready (`coreai-cohere` on Apple Silicon macOS, `winml-onnx` DirectML GPU/NPU on Windows 10/11, `local-whisper` GGML on macOS/Windows, `native-os`, or `openai-whisper`). Download a model on demand with `download_transcription_model` if needed, run `transcribe_media` (`autoGenerateCaptions: true` or follow up with `generate_captions_from_transcript`) to drop word-by-word karaoke CapCut captions directly onto the text track.
6. **Export when ready**: Call `request_export` (`format: "mp4"`, `quality: "standard"` or `"high"`). Remind the user the panel renders and saves the file directly with zero external dependencies.

## 9:16 Vertical Pacing & Safe-Zone Best Practices

- **Hook fast (0.0s–2.0s)**: Open with a high-contrast visual and a 2–5 word hook caption (`preset: "bold-pop"`, `animation: "pop"`, `highlightWord` on the key noun/verb).
- **Cut cadence**: Keep shots moving every **1.5–3.0 seconds** for reels/shorts. Use `crossfade` (`0.25–0.35s`) for smooth flow, `slide-left` / `zoom-in` (`0.25–0.35s`) for energetic topic shifts, and `fade-black` (`0.4s`) for endings.
- **Social safe zones** (`transform.x` and `transform.y` are normalized `-1..1`, where `0` is center):
  - Avoid top `14%` (`y < -0.72`) and bottom `22%` (`y > 0.56`) where Reels/TikTok/Shorts place usernames, captions, and controls, plus the right-edge action rail (`x > 0.65`).
  - Place hero hooks near center (`y: -0.05` to `0.10`) and spoken captions in the safe lower-middle band (`y: 0.32` to `0.46`).
- **Caption legibility**: Keep each caption chunk to **3–6 words** synced tightly to speech or beat hits using `add_captions_batch`. Pair `bold-pop` or `neon` for punchy hooks, `pill` or `subtitle` over busy footage, and `editorial` for clean essays.
- **Audio balance**: Keep voice/dialogue near `volume: 1.0`, duck background music or `beat` generators to `0.25–0.55`, and add short fades (`fadeInSec: 0.15`, `fadeOutSec: 0.5`) to avoid clicks.

## Quick Preset Reference

- **Aspect ratios**: `"9:16"` (1080×1920), `"16:9"` (1920×1080), `"1:1"` (1080×1080), `"4:5"` (1080×1350)
- **Color filter presets**: `"none"`, `"warm"`, `"cool"`, `"cinematic"`, `"vivid"`, `"noir"`, `"vintage"`, `"fade"`
- **Caption presets**: `"bold-pop"`, `"minimal"`, `"pill"`, `"neon"`, `"editorial"`, `"subtitle"`
- **Text animations**: `"none"`, `"pop"`, `"fade"`, `"slide-up"`, `"typewriter"`, `"bounce"`
- **Transitions**: `"none"`, `"crossfade"`, `"fade-black"`, `"slide-left"`, `"slide-up"`, `"zoom-in"`, `"wipe"`
- **Motion presets**: `"ken-burns-in"`, `"ken-burns-out"`, `"pan-left"`, `"pan-right"`, `"punch-in"`, `"fade-reveal"`
- **PiP Masks & Blend Modes**: Masks `"none"`, `"rounded"`, `"circle"`, `"split-v"`, `"split-h"`; Blends `"source-over"`, `"screen"`, `"multiply"`, `"overlay"`, `"lighten"`, `"darken"`; optional `chromaKey` (`color`, `similarity`, `smoothness`) and `duckUnderSpeech: true`
- **Generators**: `"gradient"`, `"solid"`, `"title-card"`, `"bars"`, `"beat"`
