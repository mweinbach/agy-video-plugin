import type { MediaUrlResolver } from "../../../shared/engine.js";
import type {
  Clip,
  MediaAsset,
  Track,
  VideoProject,
} from "../../../shared/types.js";

const MAX_DECODE_BYTES = 160 * 1024 * 1024; // Avoid OOM decoding giant raw video files.

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function createNoiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(sampleRate * 0.25));
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);
  // Deterministic PRNG so offline exports are repeatable.
  let seed = 0x1337c0de;
  for (let i = 0; i < length; i += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    data[i] = (seed / 0xffffffff) * 2 - 1;
  }
  return buffer;
}

function getAudibleClips(project: VideoProject): Array<{
  clip: Clip;
  track: Track;
  asset?: MediaAsset;
}> {
  const trackMap = new Map<string, Track>();
  for (const t of project.tracks) trackMap.set(t.id, t);

  const assetMap = new Map<string, MediaAsset>();
  for (const a of project.assets) assetMap.set(a.id, a);

  const result: Array<{ clip: Clip; track: Track; asset?: MediaAsset }> = [];
  for (const clip of project.clips) {
    if (clip.muted || clip.volume <= 0.001) continue;
    const track = trackMap.get(clip.trackId);
    if (!track || track.muted || track.volume <= 0.001) continue;

    if (clip.kind === "generator" && clip.generator?.kind === "beat") {
      result.push({ clip, track });
    } else if (clip.kind === "audio") {
      const asset = clip.assetId ? assetMap.get(clip.assetId) : undefined;
      if (asset) result.push({ clip, track, asset });
    } else if (clip.kind === "video") {
      const asset = clip.assetId ? assetMap.get(clip.assetId) : undefined;
      if (asset && asset.hasAudio !== false) {
        result.push({ clip, track, asset });
      }
    }
  }
  return result;
}

const DUCK_GAIN_RATIO = 0.28;
const DUCK_ATTACK_SEC = 0.15;
const DUCK_RELEASE_SEC = 0.25;

/**
 * Computes merged timeline `[startSec, endSec]` intervals containing spoken dialogue
 * (non-ducked audible voice/video clips and/or persisted transcript segments) so
 * music/beat clips with `duckUnderSpeech: true` smoothly dip underneath speech.
 */
export function computeSpeechWindows(
  project: VideoProject,
  audible?: Array<{ clip: Clip; track: Track; asset?: MediaAsset }>,
): Array<[number, number]> {
  const list = audible ?? getAudibleClips(project);
  const hasDuckedClip = list.some((item) => Boolean(item.clip.duckUnderSpeech));
  if (!hasDuckedClip) return [];

  const raw: Array<[number, number]> = [];

  // 1. Persisted transcript segments (offset by linked clip startSec when available).
  if (Array.isArray(project.transcripts)) {
    for (const tr of project.transcripts) {
      const linkedClip = tr.clipId
        ? project.clips.find((c) => c.id === tr.clipId)
        : tr.assetId
          ? project.clips.find((c) => c.assetId === tr.assetId && !c.duckUnderSpeech)
          : undefined;
      const offset = linkedClip ? linkedClip.startSec : 0;
      for (const seg of tr.segments) {
        if (seg.endSec > seg.startSec + 0.02) {
          raw.push([Math.max(0, seg.startSec + offset), Math.max(0, seg.endSec + offset)]);
        }
      }
    }
  }

  // 2. Audible video/audio clips NOT marked `duckUnderSpeech` (voiceover / dialogue A-roll).
  for (const { clip } of list) {
    if (clip.duckUnderSpeech) continue;
    if (clip.kind === "video" || clip.kind === "audio") {
      raw.push([clip.startSec, clip.startSec + clip.durationSec]);
    }
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [raw[0]];
  for (let i = 1; i < raw.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = raw[i];
    if (cur[0] <= prev[1] + 0.25) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

/**
 * Evaluates exact real-time linear gain in [0, 1] for a streaming `<video>` or
 * `<audio>` element at `timelineSec`, applying master mute/volume, clip & track
 * volume, linear fade-in/out envelopes, and smooth speech auto-ducking.
 */
export function computeRealtimeClipGain(
  clip: Clip,
  track: Track,
  timelineSec: number,
  masterVolume: number,
  masterMuted: boolean,
  speechWindows: Array<[number, number]>,
): number {
  if (masterMuted || clip.muted || track.muted) return 0;
  const base = clamp(clip.volume * track.volume * masterVolume, 0, 1);
  if (base <= 0.001) return 0;

  const localT = clamp(timelineSec - clip.startSec, 0, clip.durationSec);
  const safeFadeIn = clamp(clip.fadeInSec, 0, clip.durationSec * 0.5);
  const safeFadeOut = clamp(clip.fadeOutSec, 0, clip.durationSec * 0.5);

  let fadeMult = 1;
  if (safeFadeIn > 0.001 && localT < safeFadeIn) {
    fadeMult *= clamp(localT / safeFadeIn, 0, 1);
  }
  const rem = clip.durationSec - localT;
  if (safeFadeOut > 0.001 && rem < safeFadeOut) {
    fadeMult *= clamp(rem / safeFadeOut, 0, 1);
  }

  let duckMult = 1;
  if (clip.duckUnderSpeech && speechWindows.length > 0) {
    for (const [sStart, sEnd] of speechWindows) {
      if (timelineSec >= sStart && timelineSec <= sEnd) {
        duckMult = DUCK_GAIN_RATIO;
        break;
      }
      if (timelineSec >= sStart - DUCK_ATTACK_SEC && timelineSec < sStart) {
        const t = (timelineSec - (sStart - DUCK_ATTACK_SEC)) / DUCK_ATTACK_SEC;
        duckMult = Math.min(duckMult, 1 - t * (1 - DUCK_GAIN_RATIO));
      } else if (timelineSec > sEnd && timelineSec <= sEnd + DUCK_RELEASE_SEC) {
        const t = (timelineSec - sEnd) / DUCK_RELEASE_SEC;
        duckMult = Math.min(duckMult, DUCK_GAIN_RATIO + t * (1 - DUCK_GAIN_RATIO));
      }
    }
  }

  return clamp(base * fadeMult * duckMult, 0, 1);
}

/**
 * Wraps `destination` with a serial `GainNode` applying smooth attack/release
 * ducking ramps (`1.0 -> 0.28x -> 1.0`) across active speech windows without
 * colliding with clip fade-in/out GainNode automation.
 */
function createDuckingDestination(
  ctx: BaseAudioContext,
  destination: AudioNode,
  clip: Clip,
  ctxBaseTime: number,
  timelineOffsetSec: number,
  speechWindows: Array<[number, number]>,
  scheduledNodes: AudioNode[],
): AudioNode {
  if (!clip.duckUnderSpeech || speechWindows.length === 0) {
    return destination;
  }

  const clipEnd = clip.startSec + clip.durationSec;
  const playStart = Math.max(clip.startSec, timelineOffsetSec);
  if (clipEnd <= playStart + 0.005) return destination;

  const duckNode = ctx.createGain();
  const whenStart = ctxBaseTime + Math.max(0, clip.startSec - timelineOffsetSec);

  const startsInsideSpeech = speechWindows.some(
    ([s, e]) => playStart >= s && playStart <= e,
  );
  duckNode.gain.setValueAtTime(startsInsideSpeech ? DUCK_GAIN_RATIO : 1, whenStart);

  let lastScheduledTime = whenStart;
  for (const [sStart, sEnd] of speechWindows) {
    if (sEnd <= playStart || sStart >= clipEnd) continue;

    const attackStartTimeline = Math.max(playStart, sStart - DUCK_ATTACK_SEC);
    const attackEndTimeline = Math.max(playStart, sStart);
    const releaseStartTimeline = Math.min(clipEnd, sEnd);
    const releaseEndTimeline = Math.min(clipEnd, sEnd + DUCK_RELEASE_SEC);

    const tAttackStart = Math.max(
      lastScheduledTime,
      ctxBaseTime + (attackStartTimeline - timelineOffsetSec),
    );
    const tAttackEnd = Math.max(
      tAttackStart,
      ctxBaseTime + (attackEndTimeline - timelineOffsetSec),
    );
    const tReleaseStart = Math.max(
      tAttackEnd,
      ctxBaseTime + (releaseStartTimeline - timelineOffsetSec),
    );
    const tReleaseEnd = Math.max(
      tReleaseStart,
      ctxBaseTime + (releaseEndTimeline - timelineOffsetSec),
    );

    if (tAttackEnd > tAttackStart + 0.002) {
      duckNode.gain.setValueAtTime(1, tAttackStart);
      duckNode.gain.linearRampToValueAtTime(DUCK_GAIN_RATIO, tAttackEnd);
    } else {
      duckNode.gain.setValueAtTime(DUCK_GAIN_RATIO, tAttackEnd);
    }

    duckNode.gain.setValueAtTime(DUCK_GAIN_RATIO, tReleaseStart);
    if (tReleaseEnd > tReleaseStart + 0.002) {
      duckNode.gain.linearRampToValueAtTime(1, tReleaseEnd);
    }
    lastScheduledTime = tReleaseEnd;
  }

  duckNode.connect(destination);
  scheduledNodes.push(duckNode);
  return duckNode;
}

function applyFadeEnvelope(
  gainParam: AudioParam,
  ctxStartTime: number,
  clipStartSec: number,
  clipDurationSec: number,
  timelineOffsetSec: number,
  targetGain: number,
  fadeInSec: number,
  fadeOutSec: number,
): void {
  const clipEndSec = clipStartSec + clipDurationSec;
  const playStartTimeline = Math.max(clipStartSec, timelineOffsetSec);
  const remainingDur = clipEndSec - playStartTimeline;
  if (remainingDur <= 0.001) return;

  const whenStart = ctxStartTime + Math.max(0, clipStartSec - timelineOffsetSec);
  const whenEnd = whenStart + remainingDur;

  const localStart = playStartTimeline - clipStartSec;
  const safeFadeIn = clamp(fadeInSec, 0, clipDurationSec * 0.5);
  const safeFadeOut = clamp(fadeOutSec, 0, clipDurationSec * 0.5);

  const gainAtLocal = (localT: number): number => {
    let g = targetGain;
    if (safeFadeIn > 0.001 && localT < safeFadeIn) {
      g *= clamp(localT / safeFadeIn, 0, 1);
    }
    const rem = clipDurationSec - localT;
    if (safeFadeOut > 0.001 && rem < safeFadeOut) {
      g *= clamp(rem / safeFadeOut, 0, 1);
    }
    return Math.max(0.0001, g);
  };

  gainParam.setValueAtTime(gainAtLocal(localStart), whenStart);

  if (safeFadeIn > 0.001 && localStart < safeFadeIn) {
    const fadeInEndTime = whenStart + (safeFadeIn - localStart);
    gainParam.linearRampToValueAtTime(targetGain, Math.min(fadeInEndTime, whenEnd));
  }

  const fadeOutLocalStart = clipDurationSec - safeFadeOut;
  if (safeFadeOut > 0.001 && fadeOutLocalStart > localStart) {
    const fadeOutStartTime = whenStart + (fadeOutLocalStart - localStart);
    gainParam.setValueAtTime(targetGain, Math.min(fadeOutStartTime, whenEnd));
    gainParam.linearRampToValueAtTime(0.0001, whenEnd);
  } else if (safeFadeOut > 0.001) {
    gainParam.linearRampToValueAtTime(0.0001, whenEnd);
  }
}

/**
 * Schedules a sleek procedural 120-BPM-style synth beat (kick, crisp hi-hat,
 * snare accent, and warm sub bass) onto either live AudioContext or
 * OfflineAudioContext.
 */
function scheduleBeatGenerator(
  ctx: BaseAudioContext,
  destination: AudioNode,
  noiseBuffer: AudioBuffer,
  clip: Clip,
  trackVolume: number,
  ctxBaseTime: number,
  timelineOffsetSec: number,
  scheduledNodes: AudioNode[],
): void {
  const clipEnd = clip.startSec + clip.durationSec;
  if (clipEnd <= timelineOffsetSec + 0.005) return;

  const bpm = clamp(clip.generator?.bpm ?? 120, 40, 240);
  const stepSec = 60 / bpm / 2; // 8th-note grid
  const effectiveGain = clamp(clip.volume * trackVolume, 0, 2) * 0.48;

  const clipGain = ctx.createGain();
  clipGain.connect(destination);
  scheduledNodes.push(clipGain);

  applyFadeEnvelope(
    clipGain.gain,
    ctxBaseTime,
    clip.startSec,
    clip.durationSec,
    timelineOffsetSec,
    effectiveGain,
    clip.fadeInSec,
    clip.fadeOutSec,
  );

  // Subtle bass progression (A1, F1, C2, G1).
  const bassNotes = [55.0, 43.65, 65.41, 49.0];

  const firstVisibleLocal = Math.max(0, timelineOffsetSec - clip.startSec);
  const startStep = Math.ceil(firstVisibleLocal / stepSec - 1e-6);
  const totalSteps = Math.floor(clip.durationSec / stepSec);

  for (let step = startStep; step < totalSteps; step += 1) {
    const localTime = step * stepSec;
    const timelineTime = clip.startSec + localTime;
    const when = ctxBaseTime + (timelineTime - timelineOffsetSec);
    if (when < ctxBaseTime - 0.005) continue;

    const beatInBar = step % 8; // 8 eighth-notes per 4/4 bar
    const barIndex = Math.floor(step / 8);

    // Kick on beats 1 and 3 (steps 0 and 4).
    if (beatInBar === 0 || beatInBar === 4) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(132, when);
      osc.frequency.exponentialRampToValueAtTime(42, when + 0.11);
      gain.gain.setValueAtTime(0.85, when);
      gain.gain.exponentialRampToValueAtTime(0.001, when + 0.17);
      osc.connect(gain);
      gain.connect(clipGain);
      osc.start(when);
      osc.stop(when + 0.19);
      scheduledNodes.push(osc);
    }

    // Soft snare/clap on beats 2 and 4 (steps 2 and 6).
    if (beatInBar === 2 || beatInBar === 6) {
      const noise = ctx.createBufferSource();
      noise.buffer = noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.setValueAtTime(1500, when);
      filter.Q.setValueAtTime(1.2, when);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.28, when);
      gain.gain.exponentialRampToValueAtTime(0.001, when + 0.09);
      noise.connect(filter);
      filter.connect(gain);
      gain.connect(clipGain);
      noise.start(when);
      noise.stop(when + 0.1);
      scheduledNodes.push(noise);
    }

    // Crisp hi-hat on every 8th note (subtle offbeat lift).
    {
      const hat = ctx.createBufferSource();
      hat.buffer = noiseBuffer;
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.setValueAtTime(7800, when);
      const gain = ctx.createGain();
      const amp = beatInBar % 2 === 1 ? 0.14 : 0.07;
      gain.gain.setValueAtTime(amp, when);
      gain.gain.exponentialRampToValueAtTime(0.001, when + 0.035);
      hat.connect(hp);
      hp.connect(gain);
      gain.connect(clipGain);
      hat.start(when);
      hat.stop(when + 0.04);
      scheduledNodes.push(hat);
    }

    // Warm bass pulse on bar downbeat and syncopated 3.5.
    if (beatInBar === 0 || beatInBar === 5) {
      const freq = bassNotes[barIndex % bassNotes.length];
      const osc = ctx.createOscillator();
      const lp = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, when);
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(240, when);
      const noteDur = Math.min(stepSec * 1.85, clip.durationSec - localTime);
      if (noteDur > 0.04) {
        gain.gain.setValueAtTime(0.001, when);
        gain.gain.linearRampToValueAtTime(0.32, when + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, when + noteDur);
        osc.connect(lp);
        lp.connect(gain);
        gain.connect(clipGain);
        osc.start(when);
        osc.stop(when + noteDur + 0.02);
        scheduledNodes.push(osc);
      }
    }
  }
}

function scheduleAudioBufferClip(
  ctx: BaseAudioContext,
  destination: AudioNode,
  buffer: AudioBuffer,
  clip: Clip,
  trackVolume: number,
  ctxBaseTime: number,
  timelineOffsetSec: number,
  scheduledNodes: AudioNode[],
): void {
  const clipEnd = clip.startSec + clip.durationSec;
  if (clipEnd <= timelineOffsetSec + 0.005) return;

  const playStartTimeline = Math.max(clip.startSec, timelineOffsetSec);
  const localSkip = playStartTimeline - clip.startSec;
  const remainingTimelineDur = clipEnd - playStartTimeline;
  if (remainingTimelineDur <= 0.005) return;

  const speed = clamp(clip.speed, 0.1, 16);
  const sourceOffset = clip.sourceStartSec + localSkip * speed;
  if (sourceOffset >= buffer.duration - 0.005) return;

  const maxSourceDur = Math.max(0, buffer.duration - sourceOffset);
  const sourcePlayDur = Math.min(remainingTimelineDur * speed, maxSourceDur);
  if (sourcePlayDur <= 0.005) return;

  const when = ctxBaseTime + Math.max(0, clip.startSec - timelineOffsetSec);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.setValueAtTime(speed, when);

  const gainNode = ctx.createGain();
  const targetGain = clamp(clip.volume * trackVolume, 0, 2);
  applyFadeEnvelope(
    gainNode.gain,
    ctxBaseTime,
    clip.startSec,
    clip.durationSec,
    timelineOffsetSec,
    targetGain,
    clip.fadeInSec,
    clip.fadeOutSec,
  );

  source.connect(gainNode);
  gainNode.connect(destination);
  source.start(when, sourceOffset, sourcePlayDur);
  scheduledNodes.push(source, gainNode);
}

/**
 * Shared decoded AudioBuffer cache avoiding repeated fetches/decodes.
 */
export class AudioBufferCache {
  private decoded = new Map<string, AudioBuffer | null>();
  private inflight = new Map<string, Promise<AudioBuffer | null>>();

  getCached(url: string): AudioBuffer | null | undefined {
    return this.decoded.get(url);
  }

  async load(
    url: string,
    ctx: BaseAudioContext,
    signal?: AbortSignal,
  ): Promise<AudioBuffer | null> {
    if (this.decoded.has(url)) {
      return this.decoded.get(url) ?? null;
    }
    const existing = this.inflight.get(url);
    if (existing) return existing;

    const promise = (async (): Promise<AudioBuffer | null> => {
      try {
        const res = await fetch(url, { mode: "cors", signal });
        if (!res.ok) return null;
        const lenHeader = res.headers.get("content-length");
        if (lenHeader && Number(lenHeader) > MAX_DECODE_BYTES) {
          return null;
        }
        const arrayBuf = await res.arrayBuffer();
        if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_DECODE_BYTES) {
          return null;
        }
        const audioBuffer = await ctx.decodeAudioData(arrayBuf.slice(0));
        this.decoded.set(url, audioBuffer);
        return audioBuffer;
      } catch {
        this.decoded.set(url, null);
        return null;
      } finally {
        this.inflight.delete(url);
      }
    })();

    this.inflight.set(url, promise);
    return promise;
  }

  clear(): void {
    this.decoded.clear();
    this.inflight.clear();
  }
}

interface CachedAudioStreamEntry {
  url: string;
  element: HTMLAudioElement;
  wasActive: boolean;
  activeClipId: string | null;
  lastResyncWallMs: number;
  playPending: boolean;
  playEpoch: number;
}

const MAX_POOLED_AUDIO_STREAMS = 6;

/**
 * Real-time preview audio mixer synchronized with VideoEngine playback.
 *
 * - **Video clips**: streamed & played natively by the pooled `HTMLVideoElement`
 *   (HTTP 206 byte ranges, zero full-file `decodeAudioData` stalls, zero double audio!).
 * - **Audio-only clips**: streamed natively via lightweight pooled `HTMLAudioElement`s
 *   with smooth per-frame fade/ducking volume & drift-guarded sync.
 * - **Procedural `"beat"` generators**: synthesized sample-accurately via WebAudio.
 */
export class RealtimeAudioMixer {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private activeNodes: AudioNode[] = [];
  private audioStreams = new Map<string, CachedAudioStreamEntry>();
  private audioHost: HTMLDivElement | null = null;
  private volume = 1;
  private muted = false;
  private playSessionId = 0;
  readonly cache = new AudioBufferCache();

  private ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return null;

    if (!this.ctx || this.ctx.state === "closed") {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.volume;
      this.masterGain.connect(this.ctx.destination);
      this.noiseBuffer = createNoiseBuffer(this.ctx);
    }
    return this.ctx;
  }

  private ensureAudioHost(): HTMLDivElement | null {
    if (this.audioHost && this.audioHost.isConnected) {
      return this.audioHost;
    }
    if (
      typeof document === "undefined" ||
      !document.body ||
      typeof document.body.appendChild !== "function"
    ) {
      return null;
    }
    try {
      const host = document.createElement("div");
      host.setAttribute?.("data-agy-media-pool", "audio");
      host.setAttribute?.("aria-hidden", "true");
      if (host.style) {
        host.style.position = "fixed";
        host.style.left = "0px";
        host.style.bottom = "0px";
        host.style.width = "1px";
        host.style.height = "1px";
        host.style.overflow = "hidden";
        host.style.opacity = "0.001";
        host.style.pointerEvents = "none";
        host.style.zIndex = "-1";
      }
      document.body.appendChild(host);
      this.audioHost = host;
      return host;
    } catch {
      return null;
    }
  }

  private getAudioStream(
    assetId: string,
    url: string,
    preloadMode: "auto" | "metadata" = "auto",
  ): CachedAudioStreamEntry | null {
    if (typeof document === "undefined") return null;
    const existing = this.audioStreams.get(assetId);
    if (existing && existing.url === url) {
      this.audioStreams.delete(assetId);
      this.audioStreams.set(assetId, existing);
      if (preloadMode === "auto" && existing.element.preload !== "auto") {
        existing.element.preload = "auto";
      }
      return existing;
    }
    if (existing) {
      this.releaseAudioElement(existing.element);
      this.audioStreams.delete(assetId);
    } else {
      while (this.audioStreams.size >= MAX_POOLED_AUDIO_STREAMS) {
        let victimKey: string | undefined;
        for (const [k, entry] of this.audioStreams) {
          if (entry.element.paused) {
            victimKey = k;
            break;
          }
        }
        if (victimKey === undefined) victimKey = this.audioStreams.keys().next().value;
        if (victimKey === undefined) break;
        const victim = this.audioStreams.get(victimKey);
        if (victim) this.releaseAudioElement(victim.element);
        this.audioStreams.delete(victimKey);
      }
    }

    const audio = document.createElement("audio");
    audio.crossOrigin = "anonymous";
    audio.preload = preloadMode;
    audio.muted = true;
    const host = this.ensureAudioHost();
    if (host && typeof host.appendChild === "function") {
      try {
        host.appendChild(audio);
      } catch {
        // Ignore DOM mount errors in headless/mock environments.
      }
    }
    audio.src = url;
    audio.load();

    const entry: CachedAudioStreamEntry = {
      url,
      element: audio,
      wasActive: false,
      activeClipId: null,
      lastResyncWallMs: -10000,
      playPending: false,
      playEpoch: 0,
    };
    this.audioStreams.set(assetId, entry);
    return entry;
  }

  private releaseAudioElement(audio: HTMLAudioElement): void {
    try {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audio.remove?.();
    } catch {
      // Ignore cleanup errors.
    }
  }

  setMasterAudio(volume: number, muted: boolean): void {
    this.volume = clamp(volume, 0, 1);
    this.muted = Boolean(muted);
    if (this.masterGain && this.ctx) {
      const target = this.muted ? 0 : this.volume;
      this.masterGain.gain.setValueAtTime(target, this.ctx.currentTime);
    }
    if (this.muted) {
      for (const entry of this.audioStreams.values()) {
        entry.element.muted = true;
      }
    }
  }

  getMasterAudio(): { volume: number; muted: boolean } {
    return { volume: this.volume, muted: this.muted };
  }

  /**
   * Video clips always stream audio directly via their pooled `HTMLVideoElement`
   * during realtime preview, so this returns `false` to prevent double audio.
   */
  hasDecodedAudio(_url: string): boolean {
    return false;
  }

  /**
   * Lightweight preload for streaming audio-only clips (never downloads or runs
   * `decodeAudioData` on full MP4/video files during preview!).
   */
  async preloadProjectAudio(
    project: VideoProject,
    resolveMediaUrl: MediaUrlResolver,
  ): Promise<void> {
    // Cap upfront audio metadata preload to 2 earliest assets so audio elements
    // never compete with video range requests or SSE `/events` on HTTP/1.1.
    let budget = 2;
    for (const asset of project.assets) {
      if (asset.kind !== "audio" || budget <= 0) continue;
      const url = resolveMediaUrl(asset);
      if (!url) continue;
      budget -= 1;
      this.getAudioStream(asset.id, url, "metadata");
    }
  }

  /**
   * Starts procedural `"beat"` generator synthesis (if any beat clips exist).
   * Streaming audio-only clips are driven smoothly each tick by `syncStreamingAudio()`.
   */
  async start(
    project: VideoProject,
    startTimeSec: number,
    _resolveMediaUrl: MediaUrlResolver,
  ): Promise<void> {
    this.stopBeatsOnly();
    const audible = getAudibleClips(project);
    const beatClips = audible.filter(
      ({ clip }) => clip.kind === "generator" && clip.generator?.kind === "beat",
    );
    if (beatClips.length === 0) return;

    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain || !this.noiseBuffer) return;

    const sessionId = ++this.playSessionId;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }
    if (sessionId !== this.playSessionId) return;

    const speechWindows = computeSpeechWindows(project, audible);
    const baseTime = ctx.currentTime + 0.015;

    for (const { clip, track } of beatClips) {
      const dest = createDuckingDestination(
        ctx,
        this.masterGain,
        clip,
        baseTime,
        startTimeSec,
        speechWindows,
        this.activeNodes,
      );
      scheduleBeatGenerator(
        ctx,
        dest,
        this.noiseBuffer,
        clip,
        track.volume,
        baseTime,
        startTimeSec,
        this.activeNodes,
      );
    }
  }

  /**
   * Synchronous per-frame sync for streaming `kind === "audio"` clips during
   * live playback (zero `await`s, drift-guarded, smooth fade & speech ducking).
   */
  syncStreamingAudio(
    project: VideoProject,
    timeSec: number,
    playbackRate: number,
    resolveMediaUrl: MediaUrlResolver,
    speechWindows: Array<[number, number]>,
  ): void {
    const trackMap = new Map<string, Track>();
    for (const t of project.tracks) trackMap.set(t.id, t);

    const assetMap = new Map<string, MediaAsset>();
    for (const a of project.assets) assetMap.set(a.id, a);

    const activeAssetIds = new Set<string>();
    const nowMs = performance.now();

    for (const clip of project.clips) {
      if (clip.kind !== "audio" || !clip.assetId) continue;
      if (timeSec < clip.startSec - 1e-6 || timeSec >= clip.startSec + clip.durationSec - 1e-6) {
        continue;
      }
      const track = trackMap.get(clip.trackId);
      const asset = assetMap.get(clip.assetId);
      if (!track || !asset) continue;
      const url = resolveMediaUrl(asset);
      if (!url) continue;

      const entry = this.getAudioStream(asset.id, url, "auto");
      if (!entry) continue;
      activeAssetIds.add(asset.id);

      const audio = entry.element;
      const localTimeSec = Math.max(0, timeSec - clip.startSec);
      const targetSec = clip.sourceStartSec + localTimeSec * clip.speed;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : targetSec + 1;
      const clamped = clamp(targetSec, 0, Math.max(0, dur - 0.01));

      const gain = computeRealtimeClipGain(
        clip,
        track,
        timeSec,
        this.volume,
        this.muted,
        speechWindows,
      );
      if (gain > 0.001) {
        audio.muted = false;
        audio.volume = gain;
      } else {
        audio.muted = true;
      }

      const rate = clamp(clip.speed * playbackRate, 0.25, 4);
      if (Math.abs(audio.playbackRate - rate) > 0.01) {
        audio.playbackRate = rate;
      }

      if (audio.readyState >= 1) {
        const isCutIn = !entry.wasActive || entry.activeClipId !== clip.id;
        if (!audio.seeking) {
          const drift = Math.abs(audio.currentTime - clamped);
          if (isCutIn) {
            if (drift > 0.12) {
              try {
                audio.currentTime = clamped;
                entry.lastResyncWallMs = nowMs;
              } catch {
                // Ignore seek before metadata ready.
              }
            }
            entry.wasActive = true;
            entry.activeClipId = clip.id;
          } else if (drift > 0.35 && nowMs - entry.lastResyncWallMs >= 650) {
            try {
              audio.currentTime = clamped;
              entry.lastResyncWallMs = nowMs;
            } catch {
              // Ignore seek failure.
            }
          }
        }
      }

      // Trigger `audio.play()` immediately (even while `readyState < 2`) so frame 0
      // inside a user click/Spacebar gesture unlocks autoplay audio cleanly!
      if (
        audio.paused &&
        !entry.playPending &&
        !audio.error &&
        audio.networkState !== 3
      ) {
        entry.playPending = true;
        const epoch = entry.playEpoch;
        audio.play().then(
          () => {
            entry.playPending = false;
            if (entry.playEpoch !== epoch) {
              audio.pause();
              audio.muted = true;
            }
          },
          () => {
            entry.playPending = false;
          },
        );
      }
    }

    for (const [assetId, entry] of this.audioStreams) {
      if (!activeAssetIds.has(assetId)) {
        entry.playEpoch += 1;
        entry.playPending = false;
        if (!entry.element.paused) entry.element.pause();
        entry.element.muted = true;
        entry.wasActive = false;
        entry.activeClipId = null;
      }
    }
  }

  private stopBeatsOnly(): void {
    this.playSessionId += 1;
    for (const node of this.activeNodes) {
      try {
        if ("stop" in node && typeof (node as AudioScheduledSourceNode).stop === "function") {
          (node as AudioScheduledSourceNode).stop();
        }
      } catch {
        // Ignore already-stopped nodes.
      }
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    this.activeNodes = [];
  }

  stop(): void {
    this.stopBeatsOnly();
    for (const entry of this.audioStreams.values()) {
      entry.playEpoch += 1;
      entry.playPending = false;
      if (!entry.element.paused) {
        entry.element.pause();
      }
      entry.element.muted = true;
      entry.wasActive = false;
      entry.activeClipId = null;
    }
  }

  dispose(): void {
    this.stop();
    for (const entry of this.audioStreams.values()) {
      this.releaseAudioElement(entry.element);
    }
    this.audioStreams.clear();
    if (this.audioHost) {
      try {
        this.audioHost.remove?.();
      } catch {
        // Ignore cleanup errors.
      }
      this.audioHost = null;
    }
    this.cache.clear();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
      this.masterGain = null;
      this.noiseBuffer = null;
    }
  }
}

/**
 * Offline WebAudio renderer producing a stereo mixed AudioBuffer containing all
 * active audio clips, video audio tracks, and procedural beat generators for
 * MP4/WebM export. Returns `null` if the project has no audible audio.
 */
export async function renderMixedAudioBuffer(
  project: VideoProject,
  resolveMediaUrl: MediaUrlResolver,
  sampleRate = 48000,
  signal?: AbortSignal,
): Promise<AudioBuffer | null> {
  if (typeof OfflineAudioContext === "undefined") return null;
  const durationSec = project.durationSec;
  if (!Number.isFinite(durationSec) || durationSec <= 0.01) return null;

  const audible = getAudibleClips(project);
  if (audible.length === 0) return null;

  const totalSamples = Math.max(1, Math.ceil(durationSec * sampleRate));
  const offlineCtx = new OfflineAudioContext(2, totalSamples, sampleRate);
  const noiseBuffer = createNoiseBuffer(offlineCtx);
  const tempCache = new AudioBufferCache();

  // Pre-decode all referenced media assets gracefully.
  const decodedByUrl = new Map<string, AudioBuffer | null>();
  for (const item of audible) {
    if (signal?.aborted) {
      throw new DOMException("Export cancelled", "AbortError");
    }
    if (!item.asset) continue;
    const url = resolveMediaUrl(item.asset);
    if (!url || decodedByUrl.has(url)) continue;
    const buf = await tempCache.load(url, offlineCtx, signal);
    decodedByUrl.set(url, buf);
  }

  const speechWindows = computeSpeechWindows(project, audible);
  const scheduledNodes: AudioNode[] = [];
  let scheduledCount = 0;

  for (const { clip, track, asset } of audible) {
    if (clip.kind === "generator" && clip.generator?.kind === "beat") {
      const dest = createDuckingDestination(
        offlineCtx,
        offlineCtx.destination,
        clip,
        0,
        0,
        speechWindows,
        scheduledNodes,
      );
      scheduleBeatGenerator(
        offlineCtx,
        dest,
        noiseBuffer,
        clip,
        track.volume,
        0,
        0,
        scheduledNodes,
      );
      scheduledCount += 1;
    } else if (asset) {
      const url = resolveMediaUrl(asset);
      const buf = url ? decodedByUrl.get(url) : null;
      if (buf) {
        const dest = createDuckingDestination(
          offlineCtx,
          offlineCtx.destination,
          clip,
          0,
          0,
          speechWindows,
          scheduledNodes,
        );
        scheduleAudioBufferClip(
          offlineCtx,
          dest,
          buf,
          clip,
          track.volume,
          0,
          0,
          scheduledNodes,
        );
        scheduledCount += 1;
      }
    }
  }

  if (scheduledCount === 0) return null;
  if (signal?.aborted) {
    throw new DOMException("Export cancelled", "AbortError");
  }

  return offlineCtx.startRendering();
}
