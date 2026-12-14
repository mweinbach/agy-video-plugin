import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ROOT_DIR = path.resolve(import.meta.dirname, "../..");

let compiledDir;
let timelineMod;
let mediaProbeMod;
let mediaProxyMod;
let mediaHttpMod;
let modelManagerMod;
let transcriptionMod;
let audioAnalysisMod;
let projectStoreMod;

before(async () => {
  // Compile TS modules into a temporary ESM directory so `npm test` runs cleanly
  // on Node 20, 22, and 26 across macOS, Windows, and Linux without experimental flags.
  compiledDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-video-unit-"));
  await esbuild({
    entryPoints: {
      timeline: path.join(ROOT_DIR, "shared/timeline.ts"),
      mediaProbe: path.join(ROOT_DIR, "server/src/mediaProbe.ts"),
      mediaProxy: path.join(ROOT_DIR, "server/src/mediaProxy.ts"),
      mediaHttp: path.join(ROOT_DIR, "server/src/mediaHttp.ts"),
      modelManager: path.join(ROOT_DIR, "server/src/modelManager.ts"),
      transcription: path.join(ROOT_DIR, "server/src/transcription.ts"),
      audioAnalysis: path.join(ROOT_DIR, "server/src/audioAnalysis.ts"),
      projectStore: path.join(ROOT_DIR, "server/src/projectStore.ts"),
    },
    outdir: compiledDir,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outExtension: { ".js": ".mjs" },
  });

  const load = (name) =>
    import(pathToFileURL(path.join(compiledDir, `${name}.mjs`)).href);

  [
    timelineMod,
    mediaProbeMod,
    mediaProxyMod,
    mediaHttpMod,
    modelManagerMod,
    transcriptionMod,
    audioAnalysisMod,
    projectStoreMod,
  ] = await Promise.all([
    load("timeline"),
    load("mediaProbe"),
    load("mediaProxy"),
    load("mediaHttp"),
    load("modelManager"),
    load("transcription"),
    load("audioAnalysis"),
    load("projectStore"),
  ]);
});

after(async () => {
  if (compiledDir) {
    await fs.rm(compiledDir, { recursive: true, force: true });
  }
});

describe("shared/timeline v3 migrations, keyframes, silences & karaoke captions", () => {
  it("migrates legacy v1/v2 project JSON cleanly to schemaVersion 3", () => {
    const legacy = {
      id: "proj-v1",
      name: "Legacy Reel",
      aspectRatio: "9:16",
      width: 1080,
      height: 1920,
      fps: 30,
      backgroundColor: "#000000",
      revision: 3,
      tracks: [{ id: "t1", name: "Main", type: "video", muted: false, hidden: false, locked: false, volume: 1 }],
      clips: [
        {
          id: "c1",
          trackId: "t1",
          kind: "generator",
          name: "Intro",
          startSec: 0,
          durationSec: 4,
          sourceStartSec: 0,
          speed: 1,
          volume: 1,
          muted: false,
          fadeInSec: 0,
          fadeOutSec: 0,
        },
      ],
    };

    const migrated = timelineMod.migrateProject(legacy);
    assert.equal(migrated.schemaVersion, 3);
    assert.equal(migrated.id, "proj-v1");
    assert.equal(migrated.durationSec, 4);
    assert.deepEqual(migrated.transcripts, []);
    assert.deepEqual(migrated.markers, []);
    assert.deepEqual(migrated.exports, []);
    assert.equal(migrated.clips[0].transform.fit, "cover");
    assert.equal(migrated.clips[0].filter.preset, "none");

    assert.throws(() => timelineMod.migrateProject(null), /Invalid project/);
  });

  it("applies motion presets, markers, and remove_silences cleanly", () => {
    const proj = timelineMod.createDefaultProject({ name: "V3 Ops" });
    const added = timelineMod.applyEditOperations(
      proj,
      [
        {
          op: "add_clip",
          clip: {
            id: "talk-1",
            kind: "video",
            name: "Talking Head",
            startSec: 0,
            durationSec: 6,
          },
        },
        {
          op: "add_marker",
          marker: { id: "m-1", timeSec: 1.5, label: "Hook Beat", color: "#22d3ee" },
        },
        {
          op: "apply_motion_preset",
          clipId: "talk-1",
          preset: "ken-burns-in",
        },
      ],
      "agent",
    );

    assert.equal(added.project.markers.length, 1);
    const clip = added.project.clips.find((c) => c.id === "talk-1");
    assert.ok(clip.keyframes && clip.keyframes.length >= 2);
    const t0 = timelineMod.evaluateClipTransformAtTime(clip, 0);
    const tEnd = timelineMod.evaluateClipTransformAtTime(clip, 6);
    assert.ok(tEnd.scale > t0.scale, "Expected ken-burns-in to zoom in over time");

    const cut = timelineMod.applyEditOperations(
      added.project,
      [
        {
          op: "remove_silences",
          clipId: "talk-1",
          silences: [{ startSec: 2.0, endSec: 4.0, durationSec: 2.0, avgDb: -60 }],
          padSec: 0.05,
          ripple: true,
        },
        { op: "delete_marker", markerId: "m-1" },
      ],
      "agent",
    );
    assert.equal(cut.project.markers.length, 0);
    assert.equal(cut.project.clips.length, 2);
    assert.ok(cut.project.durationSec < 4.5, `Expected trimmed duration < 4.5s, got ${cut.project.durationSec}`);
  });

  it("generates synced word-level karaoke CapCut captions from transcript", () => {
    const transcript = {
      id: "tr-1",
      projectId: "proj-1",
      sourceName: "voiceover.wav",
      language: "en",
      backend: "coreai-cohere",
      modelId: "cohere-nano-coreai-lut",
      durationSec: 4.0,
      text: "Build amazing videos in Antigravity studio today!",
      segments: [
        {
          id: "seg-1",
          startSec: 0.2,
          endSec: 3.8,
          text: "Build amazing videos in Antigravity studio today!",
          words: [
            { word: "Build", startSec: 0.2, endSec: 0.6 },
            { word: "amazing", startSec: 0.65, endSec: 1.1 },
            { word: "videos", startSec: 1.15, endSec: 1.6 },
            { word: "in", startSec: 2.3, endSec: 2.45 },
            { word: "Antigravity", startSec: 2.5, endSec: 3.1 },
            { word: "studio", startSec: 3.15, endSec: 3.45 },
            { word: "today!", startSec: 3.5, endSec: 3.8 },
          ],
        },
      ],
      createdAt: new Date().toISOString(),
    };

    const ops = timelineMod.generateCaptionsFromTranscript(transcript, {
      offsetSec: 1.0,
      preset: "bold-pop",
      maxWordsPerCaption: 4,
      replaceExisting: true,
    });
    assert.equal(ops.length, 1);
    assert.equal(ops[0].op, "add_captions_batch");
    assert.equal(ops[0].replaceExisting, true);
    // Pause gap between 1.6 and 2.3 (> 0.55s) splits into 2 caption cards.
    assert.equal(ops[0].captions.length, 2);
    assert.equal(ops[0].captions[0].text, "Build amazing videos");
    assert.equal(ops[0].captions[0].startSec, 1.2);
    assert.equal(ops[0].captions[0].highlightWord, "amazing");
    assert.equal(ops[0].captions[0].karaokeMode, true);
    assert.equal(ops[0].captions[0].wordTimings.length, 3);
    assert.equal(ops[0].captions[0].wordTimings[0].startSec, 0);
    assert.equal(ops[0].captions[1].text, "in Antigravity studio today!");
    assert.equal(ops[0].captions[1].highlightWord, "Antigravity");
  });
});

describe("server/src/mediaProbe pure-Node header inspection", () => {
  it("extracts dimensions/duration from PNG, WAV, and rotated MP4", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-probe-"));
    try {
      // 1x1 PNG
      const pngPath = path.join(tmpDir, "dot.png");
      await fs.writeFile(
        pngPath,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      const pngInfo = await mediaProbeMod.probeMediaFile(pngPath);
      assert.equal(pngInfo.kind, "image");
      assert.equal(pngInfo.width, 1);
      assert.equal(pngInfo.height, 1);
      assert.equal(pngInfo.hasAudio, false);

      // 1-second 16 kHz mono 16-bit PCM WAV (32000 data bytes)
      const wavPath = path.join(tmpDir, "tone.wav");
      const wavHdr = Buffer.alloc(44);
      wavHdr.write("RIFF", 0, "ascii");
      wavHdr.writeUInt32LE(36 + 32000, 4);
      wavHdr.write("WAVE", 8, "ascii");
      wavHdr.write("fmt ", 12, "ascii");
      wavHdr.writeUInt32LE(16, 16);
      wavHdr.writeUInt16LE(1, 20); // PCM
      wavHdr.writeUInt16LE(1, 22); // mono
      wavHdr.writeUInt32LE(16000, 24); // 16 kHz
      wavHdr.writeUInt32LE(32000, 28); // byteRate
      wavHdr.writeUInt16LE(2, 32); // blockAlign
      wavHdr.writeUInt16LE(16, 34); // bitsPerSample
      wavHdr.write("data", 36, "ascii");
      wavHdr.writeUInt32LE(32000, 40);
      await fs.writeFile(wavPath, Buffer.concat([wavHdr, Buffer.alloc(32000)]));

      const wavInfo = await mediaProbeMod.probeMediaFile(wavPath);
      assert.equal(wavInfo.kind, "audio");
      assert.equal(wavInfo.durationSec, 1);
      assert.equal(wavInfo.hasAudio, true);

      // Synthetic MP4 with moov -> mvhd (2.5s) + video trak (1920x1080 rotated 90° -> 1080x1920) + audio trak
      const box = (type, payload) => {
        const hdr = Buffer.alloc(8);
        hdr.writeUInt32BE(8 + payload.length, 0);
        hdr.write(type, 4, "ascii");
        return Buffer.concat([hdr, payload]);
      };
      const mvhdPayload = Buffer.alloc(100);
      mvhdPayload.writeUInt32BE(1000, 12); // timescale
      mvhdPayload.writeUInt32BE(2500, 16); // duration = 2.5s
      const tkhdPayload = Buffer.alloc(84);
      // 90° rotation matrix at offset 40: a=0, b=0x00010000, c=-0x00010000, d=0
      tkhdPayload.writeInt32BE(0, 40);
      tkhdPayload.writeInt32BE(0x00010000, 44);
      tkhdPayload.writeInt32BE(-0x00010000, 52);
      tkhdPayload.writeInt32BE(0, 56);
      tkhdPayload.writeUInt32BE(1920 * 65536, 76);
      tkhdPayload.writeUInt32BE(1080 * 65536, 80);

      const makeHdlr = (handler) => {
        const p = Buffer.alloc(24);
        p.write(handler, 8, "ascii");
        return box("hdlr", p);
      };
      const videoTrak = box(
        "trak",
        Buffer.concat([box("tkhd", tkhdPayload), box("mdia", makeHdlr("vide"))]),
      );
      const audioTrak = box("trak", box("mdia", makeHdlr("soun")));
      const moov = box("moov", Buffer.concat([box("mvhd", mvhdPayload), videoTrak, audioTrak]));
      const mp4Path = path.join(tmpDir, "vertical.mp4");
      await fs.writeFile(mp4Path, Buffer.concat([box("ftyp", Buffer.alloc(12)), moov]));

      const mp4Info = await mediaProbeMod.probeMediaFile(mp4Path);
      assert.equal(mp4Info.kind, "video");
      assert.equal(mp4Info.durationSec, 2.5);
      assert.equal(mp4Info.width, 1080);
      assert.equal(mp4Info.height, 1920);
      assert.equal(mp4Info.hasAudio, true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("server/src/transcription parsers", () => {
  const baseMeta = {
    projectId: "proj-1",
    sourceName: "clip.wav",
    language: "en",
  };

  it("parses Cohere Core AI JSON (cohere-whisper-coreai format) with 10ms words", () => {
    const sample = {
      bundle: "cohere-nano-coreai-lut",
      text: "Hello world. Welcome to Video Studio!",
      words: [
        { text: "Hello", start: 0.12, end: 0.45 },
        { text: "world.", start: 0.48, end: 0.89 },
        { text: "Welcome", start: 1.8, end: 2.2 },
        { text: "to", start: 2.22, end: 2.35 },
        { text: "Video", start: 2.38, end: 2.75 },
        { text: "Studio!", start: 2.78, end: 3.25 },
      ],
      metrics: { audioDurationSec: 3.5 },
    };

    const rec = transcriptionMod.parseCohereCoreAiJson(sample, {
      ...baseMeta,
      backend: "coreai-cohere",
      modelId: "cohere-nano-coreai-lut",
    });
    assert.equal(rec.backend, "coreai-cohere");
    assert.equal(rec.modelId, "cohere-nano-coreai-lut");
    assert.equal(rec.durationSec, 3.5);
    assert.equal(rec.segments.length, 2);
    assert.equal(rec.segments[0].text, "Hello world.");
    assert.equal(rec.segments[0].words.length, 2);
    assert.equal(rec.segments[1].text, "Welcome to Video Studio!");
    assert.equal(rec.segments[1].words[0].startSec, 1.8);
  });

  it("parses whisper-cli -ojf JSON merging BPE subwords and skipping special tokens", () => {
    const sample = {
      result: { language: "en" },
      transcription: [
        {
          offsets: { from: 0, to: 2200 },
          text: " Editing fast.",
          tokens: [
            { text: "[_BEG_]", offsets: { from: 0, to: 0 }, p: 1 },
            { text: " Edit", offsets: { from: 100, to: 450 }, p: 0.9 },
            { text: "ing", offsets: { from: 450, to: 700 }, p: 0.96 },
            { text: " fast", offsets: { from: 800, to: 1400 }, p: 0.95 },
            { text: ".", offsets: { from: 1400, to: 1500 }, p: 0.99 },
            { text: "[_TT_110]", offsets: { from: 2200, to: 2200 }, p: 1 },
          ],
        },
        {
          offsets: { from: 2200, to: 3000 },
          text: "[BLANK_AUDIO]",
          tokens: [],
        },
      ],
    };

    const rec = transcriptionMod.parseWhisperCliJson(sample, {
      ...baseMeta,
      backend: "local-whisper",
      modelId: "whisper-base.en",
    });
    assert.equal(rec.segments.length, 1);
    assert.equal(rec.segments[0].text, "Editing fast.");
    assert.equal(rec.segments[0].words.length, 2);
    assert.equal(rec.segments[0].words[0].word, "Editing");
    assert.equal(rec.segments[0].words[0].startSec, 0.1);
    assert.equal(rec.segments[0].words[0].endSec, 0.7);
    assert.equal(rec.segments[0].words[1].word, "fast.");
  });

  it("parses OpenAI Whisper verbose_json with word-to-segment alignment", () => {
    const sample = {
      text: "Cut on the beat. Ship it.",
      language: "english",
      duration: 3.1,
      segments: [
        { start: 0.0, end: 1.6, text: " Cut on the beat." },
        { start: 1.8, end: 3.0, text: " Ship it." },
      ],
      words: [
        { word: "Cut", start: 0.05, end: 0.35 },
        { word: "on", start: 0.4, end: 0.55 },
        { word: "the", start: 0.6, end: 0.75 },
        { word: "beat.", start: 0.8, end: 1.5 },
        { word: "Ship", start: 1.85, end: 2.3 },
        { word: "it.", start: 2.35, end: 2.9 },
      ],
    };

    const rec = transcriptionMod.parseOpenAiVerboseJson(sample, {
      ...baseMeta,
      backend: "openai-whisper",
    });
    assert.equal(rec.durationSec, 3.1);
    assert.equal(rec.segments.length, 2);
    assert.equal(rec.segments[0].words.length, 4);
    assert.equal(rec.segments[1].words.length, 2);
    assert.equal(rec.segments[1].words[0].word, "Ship");
  });

  it("parses native OS speech JSON (macOS words & Windows segments)", () => {
    const mac = transcriptionMod.parseNativeSpeechJson(
      {
        text: "Hello Mac",
        language: "en-US",
        words: [
          { word: "Hello", startSec: 0.1, endSec: 0.5, confidence: 0.92 },
          { word: "Mac", startSec: 0.55, endSec: 0.9, confidence: 0.88 },
        ],
      },
      { ...baseMeta, backend: "native-os" },
    );
    assert.equal(mac.segments.length, 1);
    assert.equal(mac.segments[0].words.length, 2);

    const win = transcriptionMod.parseNativeSpeechJson(
      {
        text: "Hello Windows",
        language: "en",
        segments: [
          {
            text: "Hello Windows",
            startSec: 0.2,
            endSec: 1.2,
            words: [
              { word: "Hello", startSec: 0.2, endSec: 0.7, confidence: 0.9 },
              { word: "Windows", startSec: 0.7, endSec: 1.2, confidence: 0.9 },
            ],
          },
        ],
      },
      { ...baseMeta, backend: "native-os" },
    );
    assert.equal(win.segments.length, 1);
    assert.equal(win.text, "Hello Windows");
  });

  it("parses Windows ML ONNX JSON (both explicit words[] and HF chunks[] with null end)", () => {
    const withWords = transcriptionMod.parseWinMlOnnxJson(
      {
        backend: "winml-onnx",
        executionProvider: "DirectML (D3D12 GPU/NPU)",
        text: "DirectML runs fast!",
        words: [
          { text: "DirectML", start: 0.1, end: 0.55 },
          { text: "runs", start: 0.6, end: 0.9 },
          { text: "fast!", start: 0.95, end: 1.4 },
        ],
      },
      { ...baseMeta, backend: "winml-onnx", modelId: "winml-whisper-base-en" },
    );
    assert.equal(withWords.backend, "winml-onnx");
    assert.equal(withWords.modelId, "winml-whisper-base-en");
    assert.equal(withWords.segments.length, 1);
    assert.equal(withWords.segments[0].words.length, 3);

    const withChunks = transcriptionMod.parseWinMlOnnxJson(
      {
        text: "GPU accelerated speech",
        chunks: [
          { text: " GPU", timestamp: [0.2, 0.6] },
          { text: " accelerated", timestamp: [0.65, null] },
          { text: " speech", timestamp: [1.2, null] },
        ],
      },
      { ...baseMeta, backend: "winml-onnx", modelId: "winml-whisper-turbo" },
    );
    assert.equal(withChunks.segments.length, 1);
    assert.equal(withChunks.segments[0].words.length, 3);
    assert.equal(withChunks.segments[0].words[1].endSec, 1.2);
    assert.ok(withChunks.segments[0].words[2].endSec > 1.2);
  });
});

describe("server/src/audioAnalysis pure-Node silence detection", () => {
  it("detects dead-air silence ranges from PCM samples and synthetic WAV file", async () => {
    const sampleRate = 16000;
    const totalSamples = sampleRate * 4; // 4 seconds: 0-1s tone, 1-2.5s silence, 2.5-4s tone
    const samples = new Float32Array(totalSamples);
    for (let i = 0; i < sampleRate; i += 1) {
      samples[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    }
    for (let i = Math.floor(sampleRate * 2.5); i < totalSamples; i += 1) {
      samples[i] = 0.5 * Math.sin((2 * Math.PI * 520 * i) / sampleRate);
    }

    const pcmSilences = audioAnalysisMod.detectSilencesFromPcm(samples, sampleRate, {
      thresholdDb: -34,
      minSilenceSec: 0.45,
    });
    assert.equal(pcmSilences.length, 1);
    assert.ok(pcmSilences[0].startSec >= 0.98 && pcmSilences[0].startSec <= 1.05);
    assert.ok(pcmSilences[0].endSec >= 2.45 && pcmSilences[0].endSec <= 2.55);

    // Encode as PCM16 WAV and test detectSilencesInWavFile
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-sil-"));
    try {
      const dataBytes = totalSamples * 2;
      const wav = Buffer.alloc(44 + dataBytes);
      wav.write("RIFF", 0, "ascii");
      wav.writeUInt32LE(36 + dataBytes, 4);
      wav.write("WAVE", 8, "ascii");
      wav.write("fmt ", 12, "ascii");
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(sampleRate, 24);
      wav.writeUInt32LE(sampleRate * 2, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write("data", 36, "ascii");
      wav.writeUInt32LE(dataBytes, 40);
      for (let i = 0; i < totalSamples; i += 1) {
        wav.writeInt16LE(Math.round(samples[i] * 32767), 44 + i * 2);
      }
      const wavPath = path.join(tmpDir, "speech-pause.wav");
      await fs.writeFile(wavPath, wav);

      const fileSilences = await audioAnalysisMod.detectSilencesInWavFile(wavPath, {
        thresholdDb: -34,
        minSilenceSec: 0.45,
      });
      assert.equal(fileSilences.length, 1);
      assert.ok(fileSilences[0].durationSec >= 1.4 && fileSilences[0].durationSec <= 1.6);

      // Pure-Node 64-bucket WAV waveform peak extraction
      const peaks = await audioAnalysisMod.extractWavWaveformPeaks(wavPath, 64);
      assert.ok(Array.isArray(peaks) && peaks.length === 64);
      assert.ok(peaks[4] >= 0.9, `Expected strong peak in tone section, got ${peaks[4]}`);
      assert.equal(peaks[28], 0, `Expected silent bucket in dead-air section, got ${peaks[28]}`);
      assert.ok(peaks[56] >= 0.9, `Expected strong peak in second tone section, got ${peaks[56]}`);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("server/src/mediaProxy container compatibility inspection & proxy manager", () => {
  function makeIsoBox(type, payload) {
    const out = Buffer.alloc(8 + payload.length);
    out.writeUInt32BE(out.length, 0);
    out.write(type, 4, "ascii");
    payload.copy(out, 8);
    return out;
  }

  function makeTrackBox(handler4cc, codec4cc) {
    const hdlrPayload = Buffer.alloc(24);
    hdlrPayload.write(handler4cc, 8, "ascii");
    const sampleEntry = Buffer.alloc(16);
    sampleEntry.writeUInt32BE(16, 0);
    sampleEntry.write(codec4cc, 4, "ascii");
    const stsdPayload = Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
      sampleEntry,
    ]);
    const stbl = makeIsoBox("stbl", makeIsoBox("stsd", stsdPayload));
    const minf = makeIsoBox("minf", stbl);
    const mdia = makeIsoBox("mdia", Buffer.concat([makeIsoBox("hdlr", hdlrPayload), minf]));
    return makeIsoBox("trak", mdia);
  }

  it("detects .mov, apple_apac, mebx, hvc1, and moov-after-mdat vs clean faststart MP4", () => {
    const ftypMp4 = makeIsoBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isomavc1", "latin1"));
    const ftypQt = makeIsoBox("ftyp", Buffer.from("qt  \x20\x05\x03\x00qt  ", "latin1"));
    const mdat = makeIsoBox("mdat", Buffer.alloc(32));

    // Clean faststart H.264 + Opus MP4 -> needsProxy: false
    const cleanMoov = makeIsoBox(
      "moov",
      Buffer.concat([makeTrackBox("vide", "avc1"), makeTrackBox("soun", "Opus")]),
    );
    const cleanSummary = mediaProxyMod.inspectIsoBmffBuffer(
      Buffer.concat([ftypMp4, cleanMoov, mdat]),
    );
    const cleanEval = mediaProxyMod.needsCompatibilityProxy({
      ...cleanSummary,
      isQuickTime: cleanSummary.isQuickTimeBrand,
    });
    assert.equal(cleanEval.needsProxy, false);
    assert.equal(cleanSummary.videoCodec, "avc1");
    assert.equal(cleanSummary.preferredAudioStreamIndex, 0);

    // iPhone .MOV with apac before mp4a + mebx -> needsProxy: true, prefers mp4a (index 1)
    const iphoneMoov = makeIsoBox(
      "moov",
      Buffer.concat([
        makeTrackBox("soun", "apac"),
        makeTrackBox("soun", "mp4a"),
        makeTrackBox("vide", "avc1"),
        makeTrackBox("meta", "mebx"),
      ]),
    );
    const iphoneSummary = mediaProxyMod.inspectIsoBmffBuffer(
      Buffer.concat([ftypQt, iphoneMoov, mdat]),
    );
    const iphoneEval = mediaProxyMod.needsCompatibilityProxy({
      ...iphoneSummary,
      isQuickTime: true,
    });
    assert.equal(iphoneEval.needsProxy, true);
    assert.ok(iphoneEval.reasons.includes("quicktime-container"));
    assert.ok(iphoneEval.reasons.includes("apple-apac-audio"));
    assert.ok(iphoneEval.reasons.includes("mebx-metadata"));
    assert.equal(iphoneSummary.preferredAudioStreamIndex, 1);

    // HEVC (hvc1) MP4 -> needsProxy: true
    const hevcMoov = makeIsoBox(
      "moov",
      Buffer.concat([makeTrackBox("vide", "hvc1"), makeTrackBox("soun", "mp4a")]),
    );
    const hevcSummary = mediaProxyMod.inspectIsoBmffBuffer(
      Buffer.concat([ftypMp4, hevcMoov, mdat]),
    );
    const hevcEval = mediaProxyMod.needsCompatibilityProxy({
      ...hevcSummary,
      isQuickTime: false,
    });
    assert.equal(hevcEval.needsProxy, true);
    assert.ok(hevcEval.reasons.includes("hevc-video"));

    // Non-faststart moov-after-mdat MP4 -> needsProxy: true
    const nonFaststartSummary = mediaProxyMod.inspectIsoBmffBuffer(
      Buffer.concat([ftypMp4, mdat, cleanMoov]),
    );
    const nonFaststartEval = mediaProxyMod.needsCompatibilityProxy({
      ...nonFaststartSummary,
      isQuickTime: false,
    });
    assert.equal(nonFaststartEval.needsProxy, true);
    assert.ok(nonFaststartEval.reasons.includes("moov-after-mdat"));
  });

  it("handles MediaProxyManager disk caching, concurrent deduplication, and bare fallback", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-proxy-"));
    try {
      const ftypQt = makeIsoBox("ftyp", Buffer.from("qt  \x20\x05\x03\x00qt  ", "latin1"));
      const moov = makeIsoBox(
        "moov",
        Buffer.concat([
          makeTrackBox("soun", "mp4a"),
          makeTrackBox("soun", "apac"),
          makeTrackBox("vide", "avc1"),
          makeTrackBox("meta", "mebx"),
        ]),
      );
      const mdat = makeIsoBox("mdat", Buffer.alloc(64));
      const movPath = path.join(tmpDir, "IMG_TEST.MOV");
      await fs.writeFile(movPath, Buffer.concat([ftypQt, moov, mdat]));
      const movStat = await fs.stat(movPath);

      const proxiesDir = path.join(tmpDir, "proxies");

      // 1) Bare fallback (no ffmpeg, no Swift): serves original file with video/mp4 Content-Type for H.264 .MOV
      const bareMgr = new mediaProxyMod.MediaProxyManager(() => proxiesDir, {
        ffmpegAvailable: false,
        enableSwiftFallback: false,
      });
      const fallback = await bareMgr.resolveForBrowser({
        projectId: "proj-1",
        assetId: "asset-1",
        filePath: movPath,
        mimeType: "video/quicktime",
        fileName: "IMG_TEST.MOV",
      });
      assert.equal(fallback.proxied, false);
      assert.equal(fallback.filePath, movPath);
      assert.equal(fallback.mimeType, "video/mp4");

      // 2) Disk cache hit returns cached .mp4 immediately without spawning anything
      await fs.mkdir(proxiesDir, { recursive: true });
      const expectedCache = path.join(
        proxiesDir,
        `asset-1-${Math.trunc(movStat.mtimeMs)}-${movStat.size}.mp4`,
      );
      await fs.writeFile(expectedCache, Buffer.from("cached-mp4-data"));
      const cached = await bareMgr.resolveForBrowser({
        projectId: "proj-1",
        assetId: "asset-1",
        filePath: movPath,
        mimeType: "video/quicktime",
        fileName: "IMG_TEST.MOV",
      });
      assert.equal(cached.proxied, true);
      assert.equal(cached.filePath, expectedCache);
      assert.equal(cached.mimeType, "video/mp4");
      assert.equal(cached.fileName, "IMG_TEST.mp4");

      // 3) Concurrent in-flight deduplication (POSIX fake ffmpeg script counts invocations)
      if (process.platform !== "win32") {
        const countFile = path.join(tmpDir, "spawn-count.txt");
        const fakeFfmpeg = path.join(tmpDir, "fake-ffmpeg.mjs");
        await fs.writeFile(
          fakeFfmpeg,
          `#!${process.execPath}
import fs from "node:fs";
const outPath = process.argv[process.argv.length - 1];
fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
await new Promise((r) => setTimeout(r, 80));
fs.writeFileSync(outPath, "proxied-opus-mp4");
`,
        );
        await fs.chmod(fakeFfmpeg, 0o755);

        const dedupeProxiesDir = path.join(tmpDir, "proxies-dedupe");
        const dedupeMgr = new mediaProxyMod.MediaProxyManager(
          () => dedupeProxiesDir,
          { ffmpegAvailable: true, ffmpegBin: fakeFfmpeg, enableSwiftFallback: false },
        );

        const [r1, r2, r3] = await Promise.all([
          dedupeMgr.resolveForBrowser({
            projectId: "proj-2",
            assetId: "asset-dedupe",
            filePath: movPath,
            mimeType: "video/quicktime",
            fileName: "IMG_TEST.MOV",
          }),
          dedupeMgr.resolveForBrowser({
            projectId: "proj-2",
            assetId: "asset-dedupe",
            filePath: movPath,
            mimeType: "video/quicktime",
            fileName: "IMG_TEST.MOV",
          }),
          dedupeMgr.resolveForBrowser({
            projectId: "proj-2",
            assetId: "asset-dedupe",
            filePath: movPath,
            mimeType: "video/quicktime",
            fileName: "IMG_TEST.MOV",
          }),
        ]);
        assert.equal(r1.proxied, true);
        assert.equal(r1.filePath, r2.filePath);
        assert.equal(r2.filePath, r3.filePath);
        const spawns = (await fs.readFile(countFile, "utf8")).trim().split("\n");
        assert.equal(spawns.length, 1, `Expected exactly 1 ffmpeg build, got ${spawns.length}`);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("server/src/modelManager catalog, WinML hfFiles safety & capabilities", () => {
  it("lists all 10 catalog models, validates safe subpaths, and detects Core AI & WinML bundles", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-models-"));
    try {
      const mm = new modelManagerMod.ModelManager(tmpDir);
      const models = await mm.listModels();
      assert.equal(models.length, 10);
      assert.ok(models.some((m) => m.id === "cohere-nano-coreai-lut" && m.family === "coreai-cohere"));
      assert.ok(models.some((m) => m.id === "winml-whisper-base-en" && m.family === "winml-onnx"));
      assert.ok(models.some((m) => m.id === "winml-whisper-turbo" && m.onnxDtype === "q4f16"));
      assert.ok(models.some((m) => m.id === "whisper-base.en" && m.family === "whisper-ggml"));

      // Validate all WinML catalog hfFiles stay strictly inside modelDir
      for (const m of models.filter((x) => x.family === "winml-onnx")) {
        assert.ok(Array.isArray(m.hfFiles) && m.hfFiles.length >= 2);
        for (const rel of m.hfFiles) {
          const p = modelManagerMod.resolveSafeModelSubpath(tmpDir, rel);
          assert.ok(p.startsWith(path.resolve(tmpDir) + path.sep));
        }
      }

      const caps = await mm.getCapabilities();
      assert.equal(caps.platform, process.platform);
      assert.equal(typeof caps.winMlAvailable, "boolean");
      assert.equal(typeof caps.winMlRuntimeInstalled, "boolean");
      assert.ok(Array.isArray(caps.winMlExecutionProviders));
      assert.ok(typeof caps.winMlNote === "string");
      assert.ok(typeof caps.recommendedBackend === "string");
      assert.ok(typeof caps.nativeOsEngineName === "string");

      // Path traversal protection for HF tree & hfFiles downloads
      assert.throws(() => modelManagerMod.resolveSafeModelSubpath(tmpDir, "../escape.bin"));
      assert.throws(() => modelManagerMod.resolveSafeModelSubpath(tmpDir, "/etc/passwd"));
      assert.throws(() => modelManagerMod.resolveSafeModelSubpath(tmpDir, "a\\b.bin"));
      const safe = modelManagerMod.resolveSafeModelSubpath(tmpDir, "encoder.aimodel/weights.bin");
      assert.ok(safe.startsWith(path.resolve(tmpDir) + path.sep));

      // Simulate installed Core AI bundle via .complete.json marker
      const coreDir = path.join(tmpDir, "models", "cohere-nano-coreai-lut");
      await fs.mkdir(coreDir, { recursive: true });
      await fs.writeFile(path.join(coreDir, ".complete.json"), JSON.stringify({ ok: true }));
      const resolvedPath = await mm.getInstalledModelPath("cohere-nano-coreai-lut");
      assert.equal(resolvedPath, coreDir);

      // Verify WINML_RUNNER_MJS avoids raw Windows drive-letter model_id and guards English-only models
      assert.match(modelManagerMod.WINML_RUNNER_MJS, /import path from "node:path"/);
      assert.match(modelManagerMod.WINML_RUNNER_MJS, /env\.localModelPath\s*=\s*path\.dirname\(resolvedModelDir\)/);
      assert.match(modelManagerMod.WINML_RUNNER_MJS, /pipeline\("automatic-speech-recognition",\s*modelName,/);
      assert.match(modelManagerMod.WINML_RUNNER_MJS, /is_multilingual/);

      // Simulate installed WinML ONNX models (English-only & multilingual) + mock runner script
      const winMlDir = path.join(tmpDir, "models", "winml-whisper-tiny-en");
      await fs.mkdir(path.join(winMlDir, "onnx"), { recursive: true });
      await fs.writeFile(path.join(winMlDir, "config.json"), "{}");
      await fs.writeFile(path.join(winMlDir, "onnx", "encoder_model_fp16.onnx"), "stub");
      await fs.writeFile(path.join(winMlDir, "onnx", "decoder_model_merged_fp16.onnx"), "stub");
      assert.equal(await mm.getInstalledModelPath("winml-whisper-tiny-en"), winMlDir);

      const winMlTurboDir = path.join(tmpDir, "models", "winml-whisper-turbo");
      await fs.mkdir(path.join(winMlTurboDir, "onnx"), { recursive: true });
      await fs.writeFile(path.join(winMlTurboDir, "config.json"), "{}");
      await fs.writeFile(path.join(winMlTurboDir, "onnx", "encoder_model_q4f16.onnx"), "stub");
      await fs.writeFile(path.join(winMlTurboDir, "onnx", "decoder_model_merged_q4f16.onnx"), "stub");
      assert.equal(await mm.getInstalledModelPath("winml-whisper-turbo"), winMlTurboDir);

      // End-to-end WinML CLI invocation test: .en omits --language, multilingual turbo passes --language & q4f16
      const mockRunner = path.join(tmpDir, "mock-winml-runner.mjs");
      const capturedArgsFile = path.join(tmpDir, "captured-args.json");
      await fs.writeFile(
        mockRunner,
        `import fs from "node:fs";
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(argv));
console.log(JSON.stringify({
  backend: "winml-onnx",
  text: "hello directml",
  words: [{ text: "hello", start: 0, end: 0.2 }, { text: "directml", start: 0.25, end: 0.6 }]
}));`,
      );
      const sampleWav = path.join(tmpDir, "tiny.wav");
      const wavBuf = Buffer.alloc(44 + 320);
      wavBuf.write("RIFF", 0, "ascii");
      wavBuf.writeUInt32LE(36 + 320, 4);
      wavBuf.write("WAVE", 8, "ascii");
      wavBuf.write("fmt ", 12, "ascii");
      wavBuf.writeUInt32LE(16, 16);
      wavBuf.writeUInt16LE(1, 20);
      wavBuf.writeUInt16LE(1, 22);
      wavBuf.writeUInt32LE(16000, 24);
      wavBuf.writeUInt32LE(32000, 28);
      wavBuf.writeUInt16LE(2, 32);
      wavBuf.writeUInt16LE(16, 34);
      wavBuf.write("data", 36, "ascii");
      wavBuf.writeUInt32LE(320, 40);
      await fs.writeFile(sampleWav, wavBuf);

      const prevWinMlScript = process.env.WINML_TRANSCRIBE_SCRIPT;
      process.env.WINML_TRANSCRIBE_SCRIPT = mockRunner;
      try {
        const enRec = await transcriptionMod.transcribeAudioFile(
          {
            projectId: "proj-winml",
            audioPath: sampleWav,
            sourceName: "tiny.wav",
            backend: "winml-onnx",
            modelId: "winml-whisper-tiny-en",
            language: "en",
          },
          mm,
        );
        const enArgv = JSON.parse(await fs.readFile(capturedArgsFile, "utf8"));
        assert.equal(enRec.backend, "winml-onnx");
        assert.equal(enRec.language, "en");
        assert.ok(!enArgv.includes("--language"), `Expected English-only model to omit --language, got: ${enArgv.join(" ")}`);
        assert.equal(enArgv[enArgv.indexOf("--dtype") + 1], "fp16");

        const esRec = await transcriptionMod.transcribeAudioFile(
          {
            projectId: "proj-winml",
            audioPath: sampleWav,
            sourceName: "tiny.wav",
            backend: "winml-onnx",
            modelId: "winml-whisper-turbo",
            language: "es",
          },
          mm,
        );
        const esArgv = JSON.parse(await fs.readFile(capturedArgsFile, "utf8"));
        assert.equal(esRec.language, "es");
        assert.equal(esArgv[esArgv.indexOf("--language") + 1], "es");
        assert.equal(esArgv[esArgv.indexOf("--dtype") + 1], "q4f16");
      } finally {
        if (prevWinMlScript === undefined) {
          delete process.env.WINML_TRANSCRIBE_SCRIPT;
        } else {
          process.env.WINML_TRANSCRIBE_SCRIPT = prevWinMlScript;
        }
      }

      const afterInstall = await mm.listModels();
      assert.equal(
        afterInstall.find((m) => m.id === "cohere-nano-coreai-lut")?.status,
        "installed",
      );
      assert.equal(
        afterInstall.find((m) => m.id === "winml-whisper-tiny-en")?.status,
        "installed",
      );

      await mm.deleteModel("cohere-nano-coreai-lut");
      await mm.deleteModel("winml-whisper-tiny-en");
      await mm.deleteModel("winml-whisper-turbo");
      assert.equal(await mm.getInstalledModelPath("cohere-nano-coreai-lut"), null);
      assert.equal(await mm.getInstalledModelPath("winml-whisper-tiny-en"), null);
      assert.equal(await mm.getInstalledModelPath("winml-whisper-turbo"), null);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("server/src/projectStore persistence, transcripts, bundles & corrupt recovery", () => {
  it("recovers corrupt project.json with backup and supports transcript CRUD + portable bundles", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-store-"));
    try {
      const corruptDir = path.join(tmpDir, "projects", "broken-proj");
      await fs.mkdir(corruptDir, { recursive: true });
      await fs.writeFile(path.join(corruptDir, "project.json"), "{ invalid json !!!");

      const store = new projectStoreMod.ProjectStore(tmpDir);
      await store.init();

      // Corrupt backup preserved, and clean blank project initialized automatically!
      const corruptEntries = await fs.readdir(corruptDir);
      assert.ok(
        corruptEntries.some((f) => f.startsWith("project.json.corrupt.")),
        `Expected corrupt backup in ${JSON.stringify(corruptEntries)}`,
      );

      const active = await store.getOrCreateActiveProject();
      assert.equal(active.schemaVersion, 3);
      assert.equal(active.name, "Untitled Project");
      assert.equal(active.clips.length, 0);
      assert.equal(active.markers.length, 0);
      assert.equal(active.assets.length, 0);
      assert.equal(active.feed.length, 0);
      assert.equal(active.durationSec, 0);

      // Transcript CRUD
      const { transcript } = await store.addTranscript(
        active.id,
        {
          id: "tr-test",
          projectId: active.id,
          sourceName: "intro.wav",
          language: "en",
          backend: "local-whisper",
          durationSec: 2.0,
          text: "Hello studio",
          segments: [
            {
              id: "seg-1",
              startSec: 0,
              endSec: 2,
              text: "Hello studio",
              words: [
                { word: "Hello", startSec: 0, endSec: 0.9 },
                { word: "studio", startSec: 1.0, endSec: 2.0 },
              ],
            },
          ],
          createdAt: new Date().toISOString(),
        },
        "user",
      );
      assert.equal(transcript.id, "tr-test");

      const updated = await store.updateTranscript(active.id, "tr-test", [
        {
          id: "seg-1",
          startSec: 0,
          endSec: 2.2,
          text: "Hello Video Studio",
          words: [],
        },
      ]);
      assert.equal(updated.transcript.text, "Hello Video Studio");

      // Portable bundle export & re-import (deduplicates project ID)
      const bundle = await store.exportProjectBundle(active.id);
      assert.equal(bundle.bundleVersion, 3);
      assert.equal(bundle.project.transcripts.length, 1);

      const imported = await store.importProjectBundle(JSON.stringify(bundle));
      assert.notEqual(imported.id, active.id);
      assert.match(imported.name, /\(Imported\)$/);
      assert.equal(imported.transcripts.length, 1);

      await store.deleteTranscript(active.id, "tr-test");
      const reloaded = await store.getProject(active.id);
      assert.equal(reloaded.transcripts.length, 0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("server/src/mediaHttp auth, 206 Range, SSE, transcribe & bundle endpoints", () => {
  it("handles token auth, 206 streaming, POST /transcribe, GET /projects/:id/bundle, and SSE", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-http-"));
    const mediaPath = path.join(tmpDir, "clip.mp4");
    const sampleBytes = Buffer.from("0123456789ABCDEFGHIJ");
    await fs.writeFile(mediaPath, sampleBytes);

    let lastTranscribe = null;
    const srv = await mediaHttpMod.startMediaHttpServer({
      async resolveAssetPath(pid, aid) {
        if (pid === "p1" && aid === "a1") {
          return { filePath: mediaPath, mimeType: "video/mp4", fileName: "clip.mp4" };
        }
        return null;
      },
      async saveUploadedAsset(opts) {
        return { ok: true, size: opts.data.length };
      },
      async saveExportedFile(opts) {
        return { ok: true, size: opts.data.length };
      },
      async resolveExportPath() {
        return null;
      },
      async transcribeUploadedAudio(opts) {
        lastTranscribe = opts;
        return { ok: true, sourceName: opts.sourceName, bytes: opts.wavData?.length ?? 0 };
      },
      async exportProjectBundle(pid) {
        if (pid !== "p1") return null;
        return { fileName: "project.agyvideo.json", bundle: { bundleVersion: 2, project: { id: "p1" } } };
      },
    });

    try {
      // OPTIONS CORS includes X-Transcribe-Meta + Private Network Access & CORP headers
      const optRes = await fetch(`${srv.origin}/transcribe/p1`, { method: "OPTIONS" });
      assert.equal(optRes.status, 204);
      assert.match(optRes.headers.get("access-control-allow-headers") || "", /X-Transcribe-Meta/);
      assert.equal(optRes.headers.get("access-control-allow-private-network"), "true");
      assert.equal(optRes.headers.get("cross-origin-resource-policy"), "cross-origin");

      // 401 without token
      const unauth = await fetch(`${srv.origin}/health`);
      assert.equal(unauth.status, 401);

      // 206 byte range includes PNA & CORP headers
      const r206 = await fetch(`${srv.origin}/media/p1/a1?token=${srv.token}`, {
        headers: { Range: "bytes=0-9" },
      });
      assert.equal(r206.status, 206);
      assert.equal(r206.headers.get("content-range"), "bytes 0-9/20");
      assert.equal(r206.headers.get("access-control-allow-private-network"), "true");
      assert.equal(r206.headers.get("cross-origin-resource-policy"), "cross-origin");
      assert.equal(await r206.text(), "0123456789");

      // POST /transcribe/:projectId
      const wavPayload = Buffer.from("RIFF-TEST-WAV");
      const trRes = await fetch(`${srv.origin}/transcribe/p1`, {
        method: "POST",
        headers: {
          "X-Plugin-Token": srv.token,
          "Content-Type": "audio/wav",
          "X-Transcribe-Meta": encodeURIComponent(
            JSON.stringify({
              assetId: "a1",
              sourceName: "voice.wav",
              backend: "local-whisper",
              autoGenerateCaptions: true,
              captionPreset: "bold-pop",
            }),
          ),
        },
        body: wavPayload,
      });
      assert.equal(trRes.status, 200);
      const trJson = await trRes.json();
      assert.equal(trJson.bytes, wavPayload.length);
      assert.equal(lastTranscribe.assetId, "a1");
      assert.equal(lastTranscribe.autoGenerateCaptions, true);

      // GET /projects/:projectId/bundle
      const bundleRes = await fetch(`${srv.origin}/projects/p1/bundle?token=${srv.token}`);
      assert.equal(bundleRes.status, 200);
      assert.match(bundleRes.headers.get("content-disposition") || "", /project\.agyvideo\.json/);
      const bundleJson = await bundleRes.json();
      assert.equal(bundleJson.bundleVersion, 2);

      // SSE broadcast + PNA/CORP headers
      const sseFrame = await new Promise((resolve, reject) => {
        const req = http.get(`${srv.origin}/events?token=${srv.token}`, (res) => {
          assert.equal(res.headers["access-control-allow-private-network"], "true");
          assert.equal(res.headers["cross-origin-resource-policy"], "cross-origin");
          res.setEncoding("utf8");
          let buf = "";
          let sent = false;
          res.on("data", (chunk) => {
            buf += chunk;
            if (!sent && buf.includes(": connected\n\n")) {
              sent = true;
              srv.broadcast("model_download_progress", { modelId: "whisper-tiny.en", progress: 0.5 });
            }
            if (buf.includes("event: model_download_progress")) {
              req.destroy();
              resolve(buf);
            }
          });
          res.on("error", reject);
        });
        req.on("error", (err) => {
          if (err.code !== "ECONNRESET") reject(err);
        });
      });
      assert.ok(sseFrame.includes("event: model_download_progress"));
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("scripts/server.mjs stdio MCP integration", () => {
  it("lists all 45 tools, serves loopback CSP, and runs v3 transcription, silence jump-cut & bundle flows", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mcp-e2e-"));
    const transport = new StdioClientTransport({
      command: "node",
      args: [path.join(ROOT_DIR, "scripts/server.mjs"), "--data-dir", tmpDir],
    });
    const client = new Client({ name: "server-test", version: "1.0.0" });

    try {
      await client.connect(transport);

      const listed = await client.listTools();
      const names = new Set(listed.tools.map((t) => t.name));
      assert.equal(names.size, 45, `Expected 45 MCP tools, got ${names.size}`);

      for (const expected of [
        "open_editor",
        "detect_silences",
        "auto_jump_cut",
        "list_transcription_models",
        "download_transcription_model",
        "delete_transcription_model",
        "transcribe_media",
        "generate_captions_from_transcript",
        "app_detect_silences",
        "app_list_models",
        "app_download_model",
        "app_cancel_model_download",
        "app_delete_model",
        "app_install_runtime",
        "app_transcribe_asset",
        "app_save_transcript",
        "app_update_transcript",
        "app_generate_captions",
        "app_export_project_json",
        "app_import_project_json",
      ]) {
        assert.ok(names.has(expected), `Missing tool: ${expected}`);
      }

      // Dynamic loopback CSP matches open_editor origin
      const readRes = await client.readResource({ uri: "ui://agy-video-plugin/app.html" });
      const cspOrigin = readRes.contents[0]._meta?.ui?.csp?.resourceDomains?.[0];
      assert.match(cspOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);

      const openRes = await client.callTool({ name: "open_editor", arguments: {} });
      assert.ok(!openRes.isError);
      assert.equal(openRes.structuredContent.mediaBaseUrl, cspOrigin);
      assert.equal(openRes.structuredContent.models.length, 10);
      assert.ok(openRes.structuredContent.transcriptionCapabilities);
      assert.equal(typeof openRes.structuredContent.transcriptionCapabilities.winMlAvailable, "boolean");
      const activeProj = openRes.structuredContent.activeProject;
      assert.equal(activeProj.name, "Untitled Project");
      assert.equal(activeProj.clips.length, 0);
      assert.equal(activeProj.markers.length, 0);
      assert.equal(activeProj.feed.length, 0);
      assert.equal(activeProj.durationSec, 0);
      const pid = activeProj.id;

      // list_transcription_models + app_list_models
      const listModelsRes = await client.callTool({
        name: "list_transcription_models",
        arguments: {},
      });
      assert.ok(!listModelsRes.isError);
      assert.equal(listModelsRes.structuredContent.models.length, 10);

      // Synthetic 4s WAV with dead air (1.0s-2.5s) -> import, detect_silences, app_detect_silences, auto_jump_cut, undo
      const sr = 16000;
      const n = sr * 4;
      const wavBuf = Buffer.alloc(44 + n * 2);
      wavBuf.write("RIFF", 0, "ascii");
      wavBuf.writeUInt32LE(36 + n * 2, 4);
      wavBuf.write("WAVE", 8, "ascii");
      wavBuf.write("fmt ", 12, "ascii");
      wavBuf.writeUInt32LE(16, 16);
      wavBuf.writeUInt16LE(1, 20);
      wavBuf.writeUInt16LE(1, 22);
      wavBuf.writeUInt32LE(sr, 24);
      wavBuf.writeUInt32LE(sr * 2, 28);
      wavBuf.writeUInt16LE(2, 32);
      wavBuf.writeUInt16LE(16, 34);
      wavBuf.write("data", 36, "ascii");
      wavBuf.writeUInt32LE(n * 2, 40);
      for (let i = 0; i < sr; i += 1) {
        wavBuf.writeInt16LE(Math.round(0.45 * 32767 * Math.sin((2 * Math.PI * 440 * i) / sr)), 44 + i * 2);
      }
      for (let i = Math.floor(sr * 2.5); i < n; i += 1) {
        wavBuf.writeInt16LE(Math.round(0.45 * 32767 * Math.sin((2 * Math.PI * 520 * i) / sr)), 44 + i * 2);
      }
      const wavPath = path.join(tmpDir, "vo-sample.wav");
      await fs.writeFile(wavPath, wavBuf);

      const impWav = await client.callTool({
        name: "import_media",
        arguments: { projectId: pid, filePaths: [wavPath] },
      });
      assert.ok(!impWav.isError);
      const wavAssetId = impWav.structuredContent.imported[0].id;

      const addClipRes = await client.callTool({
        name: "apply_edit_plan",
        arguments: {
          projectId: pid,
          operations: [
            {
              op: "add_clip",
              clip: {
                id: "clip-vo",
                kind: "audio",
                assetId: wavAssetId,
                name: "Voiceover",
                startSec: 0,
                durationSec: 4,
              },
            },
            {
              op: "add_marker",
              marker: { timeSec: 1.0, label: "Pause Start", color: "#f59e0b" },
            },
          ],
        },
      });
      assert.ok(!addClipRes.isError);

      const detRes = await client.callTool({
        name: "detect_silences",
        arguments: { projectId: pid, clipId: "clip-vo" },
      });
      assert.ok(!detRes.isError);
      assert.equal(detRes.structuredContent.count, 1);

      const appDetRes = await client.callTool({
        name: "app_detect_silences",
        arguments: { projectId: pid, assetId: wavAssetId },
      });
      assert.ok(!appDetRes.isError);
      assert.equal(appDetRes.structuredContent.count, 1);

      const jcRes = await client.callTool({
        name: "auto_jump_cut",
        arguments: { projectId: pid, clipId: "clip-vo", padSec: 0.05, ripple: true },
      });
      assert.ok(!jcRes.isError, `auto_jump_cut failed: ${JSON.stringify(jcRes)}`);
      assert.equal(jcRes.structuredContent.removedSilences, 1);
      assert.equal(jcRes.structuredContent.keptSegments, 2);
      assert.equal(jcRes.structuredContent.createdClipIds.length, 1);

      const undoJc = await client.callTool({ name: "undo_edit", arguments: { projectId: pid } });
      assert.ok(!undoJc.isError);
      assert.equal(undoJc.structuredContent.changed, true);

      // Save transcript -> verify model-facing get_project strips heavy words[] while app_get_state keeps them
      const saveTrRes = await client.callTool({
        name: "app_save_transcript",
        arguments: {
          projectId: pid,
          transcript: {
            sourceName: "mic-dictation.wav",
            language: "en",
            backend: "web-speech",
            durationSec: 2.5,
            text: "Create punchy viral captions",
            segments: [
              {
                id: "s1",
                startSec: 0.1,
                endSec: 2.4,
                text: "Create punchy viral captions",
                words: [
                  { word: "Create", startSec: 0.1, endSec: 0.6 },
                  { word: "punchy", startSec: 0.65, endSec: 1.2 },
                  { word: "viral", startSec: 1.25, endSec: 1.8 },
                  { word: "captions", startSec: 1.85, endSec: 2.4 },
                ],
              },
            ],
          },
        },
      });
      assert.ok(!saveTrRes.isError);
      const trId = saveTrRes.structuredContent.transcript.id;

      const appState = await client.callTool({
        name: "app_get_state",
        arguments: { projectId: pid },
      });
      assert.equal(appState.structuredContent.activeProject.transcripts[0].segments[0].words.length, 4);

      const modelProj = await client.callTool({
        name: "get_project",
        arguments: { projectId: pid },
      });
      assert.equal(modelProj.structuredContent.project.transcripts[0].segments[0].words.length, 0);

      // generate_captions_from_transcript
      const capRes = await client.callTool({
        name: "generate_captions_from_transcript",
        arguments: {
          projectId: pid,
          transcriptId: trId,
          preset: "neon",
          maxWordsPerCaption: 4,
        },
      });
      assert.ok(!capRes.isError);
      assert.equal(capRes.structuredContent.createdClipIds.length, 1);

      // app_export_project_json + app_import_project_json + HTTP bundle download
      const expBundle = await client.callTool({
        name: "app_export_project_json",
        arguments: { projectId: pid },
      });
      assert.ok(!expBundle.isError);
      assert.ok(expBundle.structuredContent.json.includes(pid));

      const impBundle = await client.callTool({
        name: "app_import_project_json",
        arguments: { json: expBundle.structuredContent.json },
      });
      assert.ok(!impBundle.isError);
      assert.notEqual(impBundle.structuredContent.activeProject.id, pid);

      const httpBundle = await fetch(
        `${openRes.structuredContent.mediaBaseUrl}/projects/${pid}/bundle?token=${openRes.structuredContent.mediaToken}`,
      );
      assert.equal(httpBundle.status, 200);
      const httpBundleJson = await httpBundle.json();
      assert.equal(httpBundleJson.project.id, pid);
    } finally {
      await client.close().catch(() => {});
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
