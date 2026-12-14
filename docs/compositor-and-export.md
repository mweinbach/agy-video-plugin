# Compositor, Audio Mixer & Export Engine (`ui/src/engine/`)

Video Studio's rendering and export pipeline runs completely inside the browser iframe with **zero external binaries** (`ffmpeg`/`ffprobe` are never required). The same deterministic Canvas2D compositor and WebAudio scheduling primitives power both real-time preview and offline MP4/WebM export.

---

## Module Overview

| File | Key Exports | Responsibility |
| :--- | :--- | :--- |
| `ui/src/engine/compositor.ts` | `MediaPool`, `DEFAULT_MAX_POOLED_VIDEOS`, `DEFAULT_MAX_POOLED_IMAGES`, `computeAdaptiveRenderScale`, `renderFrameToCanvas`, `RenderFrameExtraOptions` | LRU-bounded CORS-safe media pooling, adaptive preview scaling, deterministic Canvas2D frame rendering (eased keyframes, blend modes, PiP/split masks, YCbCr chroma key, video, image, generators, karaoke captions, filters, transitions, safe zones). |
| `ui/src/engine/audioMixer.ts` | `AudioBufferCache`, `RealtimeAudioMixer`, `renderMixedAudioBuffer` | Realtime `AudioContext` preview mixer, synthesized rhythmic `beat` generator, automatic speech audio ducking (`duckUnderSpeech`), and `OfflineAudioContext` stereo export mixer. |
| `ui/src/engine/audioExtractor.ts` | `extractAudioWav16k`, `encodeWav16kMono`, `detectAudioSilences`, `detectSilencesFromPcm`, `detectAudioBeats`, `detectBeatsFromPcm` | Zero-ffmpeg cross-platform 16 kHz mono 16-bit PCM WAV extractor plus browser RMS silence detection and bass-weighted energy-flux beat onset detection. |
| `ui/src/engine/webSpeech.ts` | `isWebSpeechSupported`, `createLiveTranscriber` | Browser-native `SpeechRecognition`/`webkitSpeechRecognition` live dictation wrapper with word-level timestamp estimation. |
| `ui/src/engine/exporter.ts` | `detectEngineCapabilities`, `exportVideoProject` | Hardware-preferred WebCodecs H.264 (up to 4K L5.1/5.2)/AAC + `mp4-muxer` exporter with EMA ETA and automatic `MediaRecorder` MP4/WebM fallback. |
| `ui/src/engine/videoEngine.ts` | `VideoEngine`, `createVideoEngine` | `IVideoEngine` implementation orchestrating RAF playback, In/Out `loopRange`, `PreviewQuality`, rapid-scrub settle, `setPlaybackRate`, seek coalescing, thumbnails, waveforms, WAV extraction, and silence/beat analysis. |
| `ui/src/engine/index.ts` | Barrel re-exports | Public entry point imported by `ui/src/hooks/useVideoEngine.ts` and `TranscriptPanel.tsx`. |

---

## Canvas2D Compositor Pipeline (`compositor.ts`)

`renderFrameToCanvas(project, timeSec, canvas, mediaPool, resolveMediaUrl, options?, extra?)` renders a single frame deterministically at `timeSec`.

### Per-Frame Execution Order
1. **Canvas sizing & background clear**:
   - Computes `targetWidth = round((options.width ?? project.width) * renderScale)` and `targetHeight = round((options.height ?? project.height) * renderScale)` (min `16px`).
   - Acquires a `2d` context (`{ alpha: false }`), resets `filter = "none"` and `globalAlpha = 1`, and fills `project.backgroundColor` (default `#09090B`).
2. **Active layer collection**:
   - Calls `getActiveVisualClipsAtTime(project, timeSec)` from `shared/timeline.ts`, returning all visible non-audio clips overlapping `timeSec`, sorted bottom-to-top (highest `trackIndex` first).
3. **Per-layer compositing**:
   - **Keyframes & Motion Curves**: Evaluates `evaluateClipTransformAtTime(clip, localTimeSec)` from `shared/timeline.ts` (per-property `linear`, `ease-in`, `ease-out`, `ease-in-out` interpolation across `x`, `y`, `scale`, `rotation`, `opacity`) identically on live preview and export.
   - **Blend Mode**: Applies `ctx.globalCompositeOperation = clip.blendMode` (`screen`, `multiply`, `overlay`, `lighten`, `darken`) cleanly inside `ctx.save()` / `ctx.restore()`.
   - **Transitions (`computeTransitionEffect`)**: Evaluates `transitionIn` and `transitionOut` (capped at `50%` of `clip.durationSec` each) using `easeOutCubic` on entrance and `easeInOutCubic` on exit:
     - `"crossfade"`: alpha ramp
     - `"fade-black"`: alpha ramp + black canvas overlay dip on `"video"` tracks
     - `"slide-left"`: horizontal translate across `±targetWidth`
     - `"slide-up"`: vertical translate across `±targetHeight`
     - `"zoom-in"`: scale (`1.22 -> 1.0` in, `1.0 -> 1.18` out) combined with alpha
     - `"wipe"`: canvas-space `ctx.rect(...)` + `ctx.clip()` sweep
   - **PiP & Split-Screen Masks (`clip.mask`)**:
     - Canvas-space split masks (`applyCanvasSplitMask`): `"split-v"` (left/right) and `"split-h"` (top/bottom) split at `mask.radius` (default `0.5`) with optional `invert`.
     - Clip-local shape masks (`applyLocalShapeMask`): `"rounded"` (normalized corner radius `0..0.5`, default `0.12`) and `"circle"` (inscribed circle), supporting `"evenodd"` clipping when `mask.invert` is true.
   - **Spatial transform**:
     - Translates to `(cx, cy)` using normalized `-1..1` animated coordinates plus transition offsets, rotates by `animTransform.rotation` degrees, and scales by `animTransform.scale * transition.scale`.
   - **Media / Content draw & Chroma Key**:
     - `video` / `image`: Computes `drawW`/`drawH` via `computeFitDimensions()` (`"cover"`, `"contain"`, or `"fill"`). When `clip.chromaKey?.enabled`, routes through `drawChromaKeyedSource()` using a reusable scratch canvas (`640px` preview cap, `1920px` export cap) performing YCbCr chroma-distance keying (`similarity` + smoothstep `smoothness`) with green/blue edge spill suppression; otherwise draws directly centered at `(-drawW / 2, -drawH / 2)`.
     - `generator`: Applies local shape mask and calls `drawGenerator()`.
     - `text`: Calls `drawTextOverlay()`.
   - **Color filters (`buildCanvasFilterString`)**:
     - Exposure maps multiplicatively: `brightness * 2^(exposure * 0.65)`.
     - Combines `brightness()`, `contrast()`, `saturate()`, preset tinting (`warm` `sepia(0.14)`, `vintage` `sepia(0.32)`, `cool` `hue-rotate(-8deg)`, `cinematic` `sepia(0.08)`), and scaled `blur(blur * scaleFactor)`.
     - Always resets `ctx.filter = "none"` after restoring state.
   - **Vignette (`drawVignette`)**: For non-text clips with `filter.vignette > 0.005`, overlays a canvas-space radial gradient fading to `rgba(0, 0, 0, vignette * 0.85)`.
4. **Video element housekeeping**: During continuous playback (`!exactSeek`), pauses any pooled `<video>` elements not active in the current frame (`mediaPool.pauseInactiveVideos`).
5. **Safe-zone guides (`drawSafeZonesOverlay`)**: Drawn **only** when `options?.showSafeZones === true` (top 14%, bottom 22%, right 16% rail on vertical canvases, plus center crosshair). Export always forces `showSafeZones: false`.

### LRU `MediaPool`, Adaptive `PreviewQuality` & CORS Canvas Safety
- **LRU eviction (`MediaPool`)**: Bounded to `DEFAULT_MAX_POOLED_VIDEOS = 16` video elements and `DEFAULT_MAX_POOLED_IMAGES = 64` image elements using `Map` insertion-order LRU tracking so 30–100+ asset projects never exhaust Chromium's hardware media decoders. Video eviction prefers the least-recently-used *paused* element first and releases resources cleanly (`pause()`, `removeAttribute("src")`, `load()`). `preloadProject()` prioritizes assets referenced earliest on the timeline up to pool caps, and `getStats()` exposes `{ pooledVideos, pooledImages }`.
- **Adaptive `PreviewQuality` (`computeAdaptiveRenderScale`)**:
  - `"auto"`: renders at `0.5×` scale during active playback or rapid scrubbing (`< 180ms` between seeks) whenever `max(project.width, project.height) >= 1080`, then automatically snaps back to `1.0×` when paused or `160ms` after scrubbing settles.
  - `"half"`: constant `0.5×` preview scale; `"full"`: constant `1.0×` preview scale.
  - Exports always pass explicit `renderScale: 1` and never downscale preview quality.
- **CORS safety**: Every pooled `HTMLImageElement` and `HTMLVideoElement` sets `crossOrigin = "anonymous"` **before** setting `.src`. Because `server/src/mediaHttp.ts` returns `Access-Control-Allow-Origin: *` on every response (including `206 Partial Content`), the canvas remains untainted for WebCodecs `VideoFrame(canvas)`, `captureStream()`, and `toDataURL()`.
- **Exact seek vs realtime sync**:
  - **Scrub & Export (`exactSeek = true`)**: Awaits element readiness (with timeout guard: `6s` image / `8s` video) and calls `seekVideoExact()` pausing playback and waiting for the `"seeked"` event whenever `|currentTime - target| > 0.015s` (with a `1500ms` timeout so unusual containers never deadlock export).
  - **Live Playback (`exactSeek = false`)**: Calls `syncVideoPlayback()`, adjusting `playbackRate` (`[0.25, 4]`), re-seeking only on drift `> 0.28s`, and calling `.play()` (automatically falling back to muted autoplay if a browser blocks unmuted play before a user gesture).

### Procedural Generators (`drawGenerator`)
All generators animate deterministically from `localTimeSec` so scrub, preview, and frame-by-frame export produce identical pixels:
- **`"solid"`**: Flat fill with `colors[0]`.
- **`"gradient"`**: Multi-stop linear gradient whose angle oscillates gently (`angle + sin(t * 0.7) * 18°`) overlaid with a drifting soft radial mesh orb.
- **`"title-card"`**: Two-stop editorial backdrop, pulsing accent radial glow, rounded geometric frame, accent bar, and animated uppercase `label`.
- **`"bars"`**: 24 symmetrical rounded equalizer bars reacting to `bpm` (default `120`) and trigonometric harmonics across a horizontal multi-stop gradient.
- **`"beat"`**: Primarily audio-only (filtered out of visual layers when on an `"audio"` track); if placed on a visual track, draws a rhythmic expanding ring pulse synced to `bpm`.

### CapCut-Style Captions (`drawTextOverlay`)
- Uses a 100% CSP-safe system font stack (`FONT_STACK`) scaled by `scaleRef = Math.min(width, height) / 1080`.
- Word-wraps automatically inside `84%` of canvas width (`wrapTextLines`), preserving explicit newlines.
- **Animations** (deterministic from `localTimeSec` and `clip.durationSec`):
  - `"none"`: Static.
  - `"pop"`: Spring overshoot scale (`0.55 -> 1.0` via `easeOutBack` over `0.26s`) + fast fade-in (`0.10s`).
  - `"fade"`: `0.28s` fade-in and `0.22s` fade-out.
  - `"slide-up"`: Rises `48 * scaleRef` px with `easeOutCubic` over `0.30s`.
  - `"typewriter"`: Progressively reveals characters across `min(max(0.35, duration * 0.72), max(0.45, length * 0.045))` seconds.
  - `"bounce"`: Damped sinusoidal bounce over `0.48s` with drop-in offset.
- **Presets**: `"bold-pop"` (heavy stroke + drop shadow), `"minimal"` (clean shadow), `"pill"` (rounded backdrop pill + indigo highlight badge), `"neon"` (colored `shadowBlur` glow), `"editorial"` (dark card + left amber accent bar), `"subtitle"` (per-line translucent caption bars).
- **Karaoke Word-by-Word Highlighting (`karaokeMode` + `wordTimings`)**: When `overlay.karaokeMode` is enabled and relative `overlay.wordTimings` exist, tracks the active spoken word at `localTimeSec` without flickering across brief inter-word gaps, pop-scales the active word (`1.0 -> 1.1×` via `easeOutBack`), renders a vibrant accent fill (`#FACC15` / `#22D3EE`) or active pill backdrop depending on `preset`, and subtly dims upcoming words (`0.76` alpha) while keeping spoken words crisp.
- **`highlightWord` fallback**: When `wordTimings` is absent or `karaokeMode` is off, performs case-insensitive punctuation-stripped matching (`normalizeTokenForMatch`), coloring the matched word in a preset-tuned accent color (and adding an inner highlight pill on `"pill"`).

---

## WebAudio Mixer (`audioMixer.ts`)

Both live playback and offline export share the exact same `BaseAudioContext` scheduling helpers:

- **`getAudibleClips(project)`**: Collects unmuted clips (`volume > 0.001`) on unmuted tracks (`track.volume > 0.001`) of kind `"audio"`, `"video"` (unless `asset.hasAudio === false`), or `"generator"` with `generator.kind === "beat"`.
- **`applyFadeEnvelope(...)`**: Applies linear `fadeInSec` and `fadeOutSec` ramps (each clamped to half the clip duration) starting accurately even when playback begins mid-clip (`timelineOffsetSec > clip.startSec`).
- **`scheduleAudioBufferClip(...)`**: Schedules an `AudioBufferSourceNode` respecting `sourceStartSec`, `speed` (`playbackRate`), `clip.volume * track.volume`, and fade envelopes.
- **`scheduleBeatGenerator(...)`**: Synthesizes a 4/4 studio beat on an 8th-note grid at `bpm` using oscillators, biquad filters, and a deterministic PRNG noise buffer (kick on beats 1 & 3, bandpass snare/clap on 2 & 4, highpass 8th-note hi-hats, and a warm lowpass triangle bass line cycling `A1 -> F1 -> C2 -> G1`).
- **Automatic Speech Audio Ducking (`computeSpeechWindows` + `createDuckingDestination`)**: When any clip sets `duckUnderSpeech: true`, `computeSpeechWindows()` merges active speech intervals (within `0.25s` gap tolerance) from non-ducked audible video/audio clips and persisted `project.transcripts` segments. `createDuckingDestination()` inserts a serial `GainNode` downstream of the clip's fade `GainNode` (preventing `AudioParam` ramp collisions) that smoothly ducks to `0.28×` (`150ms` attack / `250ms` release) across both `RealtimeAudioMixer` preview and offline `renderMixedAudioBuffer()` export.

### Live vs Offline Modes
1. **`AudioBufferCache`**: Fetches CORS loopback URLs, caps decoding at `MAX_DECODE_BYTES = 160 MiB` to avoid OOM on huge raw video files, decodes via `decodeAudioData`, caches results (including `null` for silent/undecodable files), and never throws.
2. **`RealtimeAudioMixer`**:
   - Lazily initializes `AudioContext` + master `GainNode` and exposes `setMasterAudio(volume, muted)`.
   - On `start(project, startTimeSec, resolveUrl)`, schedules cached buffers and procedural beats immediately, and asynchronously decodes uncached clips with wall-clock offset catch-up if still in the same `playSessionId`.
   - Exposes `hasDecodedAudio(url)` so `VideoEngine` mutes pooled `<video>` elements once WebAudio owns their audio, while allowing `<video>` fallback sound if a huge file exceeds the decode cap or is still decoding.
3. **`renderMixedAudioBuffer(project, resolveMediaUrl, sampleRate = 48000, signal?)`**:
   - Uses `OfflineAudioContext(2, Math.ceil(durationSec * sampleRate), sampleRate)` to render a sample-accurate stereo `AudioBuffer` of all audible clips and procedural beats.
   - Returns `null` cleanly if no audible audio was scheduled (so the exporter omits the AAC audio track rather than muxing dead silence).

---

## Cross-Platform Export Pipeline (`exporter.ts`)

```mermaid
flowchart TD
  Start["exportVideoProject(project, resolveUrl, options)"] --> Normalize["Resolve quality preset\nClamp even width/height (H.264)\nMin duration >= 0.5s"]
  Normalize --> CheckFmt{"format === 'mp4'?"}
  CheckFmt -- "Yes" --> ProbeWC["Probe WebCodecs H.264\n(avc1.64002a -> avc1.42E01E)"]
  ProbeWC -- "Supported" --> MixAudio["OfflineAudioContext 48kHz mix\n+ probe AAC (mp4a.40.2)"]
  MixAudio --> LoopWC["Dedicated MediaPool + Offscreen Canvas\nDeterministic frame loop 0..N-1\nVideoFrame -> VideoEncoder (queue <= 8)\nYield UI each frame"]
  LoopWC --> AudioEnc["Encode AudioBuffer in 1024-frame\nf32-planar AudioData chunks"]
  AudioEnc --> Mux["mp4-muxer finalize()\nfastStart: 'in-memory'"]
  Mux --> DoneMP4["ExportResult (webcodecs-mp4)"]

  CheckFmt -- "No (webm)" --> Fallback["exportWithMediaRecorder()"]
  ProbeWC -- "Unsupported" --> Fallback
  Fallback --> MR["canvas.captureStream(fps)\n+ MediaStreamAudioDestination\nBest MIME (mp4 / vp9 / vp8 / webm)\nRealtime recording loop"]
  MR --> DoneMR["ExportResult (mediarecorder-mp4 / -webm)"]
```

### Capabilities & Quality Presets
- **`detectEngineCapabilities()`** reports `webCodecsVideo`, `webCodecsAudio`, `mediaRecorder`, `supportedRecorderMimeTypes`, and `preferredExportFormat` (`"mp4"` when WebCodecs or MP4 `MediaRecorder` is available, else `"webm"`).
- **`EXPORT_QUALITY_PRESETS`** (`shared/engine.ts`):
  - `"draft"`: `0.5×` resolution scale, `2.5 Mbps` video, `96 kbps` audio
  - `"standard"`: `1.0×` resolution scale, `6.0 Mbps` video, `128 kbps` audio
  - `"high"`: `1.0×` resolution scale, `12.0 Mbps` video, `192 kbps` audio
- **Even dimension guarantee**: `ensureEvenDimension()` rounds width and height to even integers in `[16, 4096]` to satisfy H.264 YUV 4:2:0 encoder requirements.

### WebCodecs MP4 Details (`exportWithWebCodecsMp4`)
- Probes codecs in descending profile order: when `width * height > 1920 * 1080` (4K exports), prepends `H264_4K_CODECS` (`avc1.640034` High L5.2, `avc1.640033` High L5.1) ahead of the 1080p/720p ladder (`avc1.64002a`, `avc1.640028`, `avc1.4d0028`, `avc1.420028`, `avc1.42001f`, `avc1.42E01E`), trying `hardwareAcceleration: "prefer-hardware"` first and then default platform fallback.
- Instantiates an isolated `MediaPool` and offscreen `<canvas>` so export seeking never disturbs the live preview canvas.
- Applies encoder backpressure (`waitForEncoderDrain`, pausing briefly when `videoEncoder.encodeQueueSize > 8`), forces keyframes every `2` seconds (`fps * 2`), computes smooth remaining-time ETAs with an exponential moving average (`EMA_ALPHA = 0.18`), closes every `VideoFrame` and `AudioData` immediately inside `try`/`finally`, performs explicit `reset()` + `close()` encoder teardown on abort/error, and yields to the UI (`setTimeout(r, 0)`) every frame so progress updates and the Cancel button remain responsive.
- Muxes with `mp4-muxer` (`Muxer` + `ArrayBufferTarget`, `fastStart: "in-memory"`, `firstTimestampBehavior: "offset"`) so the resulting MP4 plays immediately on macOS QuickTime, Windows Media Player, Chrome, and social platforms.

### MediaRecorder Fallback (`exportWithMediaRecorder`)
- Runs automatically when the user selects `"webm"` or when WebCodecs H.264 is unavailable.
- Picks the best supported MIME via `pickRecorderMimeType()` (`video/mp4` when MP4 requested and supported, else `video/webm;codecs=vp9,opus` -> `vp8,opus` -> `vp9` -> `vp8` -> `video/webm`).
- Captures `exportCanvas.captureStream(fps)`, optionally attaches an `AudioContext` `MediaStreamDestination` playing the offline-mixed `AudioBuffer`, records in real time until `durationSec`, and tears down tracks, `AudioContext`, and listeners on completion or `AbortSignal`.

---

## Zero-FFmpeg Audio Extraction, Silence/Beat Analysis (`audioExtractor.ts`) & Live Dictation (`webSpeech.ts`)

- **`extractAudioWav16k(url, range?, signal?)` (`audioExtractor.ts`)**: Fetches any browser-playable video/audio asset (up to `256 MiB`), decodes via `OfflineAudioContext` (falling back to a short-lived `AudioContext` closed in `finally` to avoid Chromium's 6-context hardware cap), slices an optional `[startSec, startSec + durationSec]` clip range, resamples & downmixes to **16,000 Hz mono** via `OfflineAudioContext(1, targetSamples, 16000)`, and encodes a standard 44-byte RIFF/WAVE 16-bit PCM `Blob` via `encodeWav16kMono()`. Used by `TranscriptPanel` to feed `POST /transcribe/:projectId` with zero `ffmpeg` dependency on macOS and Windows.
- **`detectAudioSilences(url, opts?)` / `detectSilencesFromPcm(...)` (`audioExtractor.ts`)**: Decodes audio in the browser and runs a sliding RMS energy detector in dBFS (`thresholdDb` default `-34 dB`, `minSilenceSec` default `0.45s`, `windowMs` default `20ms`), returning `SilenceRange[]` for one-click dead-air jump cuts (`remove_silences`).
- **`detectAudioBeats(url, opts?)` / `detectBeatsFromPcm(...)` (`audioExtractor.ts`)**: Resamples to 16 kHz mono, computes 10ms-hop bass-emphasized energy flux with an adaptive local mean threshold (`1.6×` over `±0.4s`, `0.26s` minimum peak spacing), and returns chronological beat onset timestamps (`number[]`, capped at `maxBeats`) for snapping cuts and timeline beat markers.
- **`createLiveTranscriber(options)` (`webSpeech.ts`)**: Wraps browser `SpeechRecognition` / `webkitSpeechRecognition` (`isWebSpeechSupported()`), emitting live interim text (`onPartial`) and finalized utterances (`onFinal`) with character-weighted word timestamps (`TranscriptWord[]`) anchored to the active timeline playhead.

---

## Engine Lifecycle & Asset Utilities (`videoEngine.ts`)

`VideoEngine` (constructed via `createVideoEngine(resolver?)`) implements `IVideoEngine`:
- **Playback loop, shuttle & In/Out `loopRange`**: Advances `currentTimeSec` via `requestAnimationFrame` using wall-clock `performance.now()` deltas (clamped to `0.1s` per tick) multiplied by `playbackRate` (`setPlaybackRate(0.25..4)` for `J`/`K`/`L` shuttle), wraps playback and restarts `RealtimeAudioMixer` seamlessly at `loopRange.outSec -> loopRange.inSec` when `setLoopRange({ inSec, outSec })` is active, loops from `0` if `play()` starts at the timeline end, and snaps back to `1.0×` scale on `pause()`.
- **Seek coalescing (`renderSerial`) & rapid scrub**: Rapid playhead scrubbing increments `renderSerial` and switches `"auto"` quality to `0.5×`, settling back to `1.0×` `160ms` after the last seek.
- **Engine stats, audio extraction & analysis**: `setPreviewQuality` / `getPreviewQuality`, `getStats()` (`{ pooledVideos, pooledImages, previewScale }`), `extractAudioWav16k(asset, clipRange?)`, `detectSilences(asset, opts?)`, and `detectBeats(asset, opts?)`.
- **Safe-zone persistence**: Calling `renderFrame(..., targetCanvas, { showSafeZones })` against the attached preview canvas persists `showSafeZones` into `previewOptions` so toggling safe zones remains active across subsequent playback ticks without affecting export.
- **`generateThumbnail(asset, atSec = 0.5)`**: Uses a temporary `crossOrigin = "anonymous"` video or pooled image element to produce a compact JPEG data URL (max `240px` wide, quality `0.72`).
- **`extractWaveform(asset, bucketCount = 64)`**: Decodes audio through a lightweight `OfflineAudioContext(1, 1, 44100)` (avoiding browser hardware `AudioContext` slot limits when enriching multiple clips concurrently) and returns normalized peaks in `[0.05, 1.0]`.

---

## Extending Effects, Generators & Codecs

- **New color filter preset**: Add the literal to `FilterPreset` (`shared/types.ts`), defaults to `FILTER_PRESETS` (`shared/timeline.ts`), Zod enum (`server/src/index.ts`), optional CSS filter flavor in `buildCanvasFilterString()` (`compositor.ts`), and UI preset chip (`InspectorPanel.tsx`).
- **New transition**: Add to `TransitionType` (`shared/types.ts`), Zod enum (`server/src/index.ts`), transition math in `computeTransitionEffect()` (`compositor.ts`), and dropdown option (`InspectorPanel.tsx`).
- **New caption preset or text animation**: Add to `CaptionStylePreset`/`TextAnimation` (`shared/types.ts`), `CAPTION_PRESETS` (`shared/timeline.ts`), Zod enum (`server/src/index.ts`), rendering/animation branch in `drawTextOverlay()` (`compositor.ts`), and preset cards (`LibraryPanel.tsx` / `InspectorPanel.tsx`).
- **New procedural generator**: Add to `GeneratorKind` (`shared/types.ts`), Zod enum (`server/src/index.ts`), visual drawing in `drawGenerator()` (`compositor.ts`), optional audio synthesis in `audioMixer.ts`, and default config in `buildGeneratorDefaults()` (`ui/src/App.tsx`).
- **Adding export codecs (e.g., HEVC / VP9 / AV1 via WebCodecs)**: Extend codec probing in `exporter.ts`, map the `mp4-muxer` `VideoOptions.codec` (`"avc" | "hevc" | "vp9" | "av1"`), and keep H.264 + `MediaRecorder` as the universal fallback for maximum macOS/Windows player compatibility.
