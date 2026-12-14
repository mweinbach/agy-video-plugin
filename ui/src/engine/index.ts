export {
  computeAdaptiveRenderScale,
  DEFAULT_MAX_POOLED_IMAGES,
  DEFAULT_MAX_POOLED_VIDEOS,
  MediaPool,
  renderFrameSync,
  renderFrameToCanvas,
} from "./compositor.js";
export type {
  MediaPoolOptions,
  RenderFrameExtraOptions,
} from "./compositor.js";

export {
  detectAudioBeats,
  detectAudioSilences,
  detectBeatsFromPcm,
  detectSilencesFromPcm,
  encodeWav16kMono,
  extractAudioWav16k,
} from "./audioExtractor.js";
export type {
  AudioExtractRange,
  DetectBeatsOptions,
  DetectSilencesOptions,
} from "./audioExtractor.js";

export {
  createLiveTranscriber,
  isWebSpeechSupported,
} from "./webSpeech.js";
export type {
  LiveTranscriber,
  LiveTranscriberFinalEvent,
  LiveTranscriberOptions,
} from "./webSpeech.js";

export {
  AudioBufferCache,
  computeRealtimeClipGain,
  computeSpeechWindows,
  RealtimeAudioMixer,
  renderMixedAudioBuffer,
} from "./audioMixer.js";

export {
  detectEngineCapabilities,
  exportVideoProject,
} from "./exporter.js";

export { createVideoEngine, VideoEngine } from "./videoEngine.js";
