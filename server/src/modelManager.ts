import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { WHISPER_MODEL_CATALOG } from "../../shared/timeline.js";
import type {
  TranscriptionBackend,
  TranscriptionCapabilities,
  WhisperModelId,
  WhisperModelInfo,
} from "../../shared/types.js";

export type ManagedRuntimeName =
  | "cohere-transcribe"
  | "winml-transcribe"
  | "whisper-cli";

export interface RuntimeInstallEvent {
  runtime: ManagedRuntimeName;
  status: "starting" | "building" | "downloading" | "installed" | "error";
  message: string;
  binPath?: string;
}

export interface RuntimeInstallResult {
  ok: boolean;
  runtime: ManagedRuntimeName;
  binPath?: string;
  message: string;
}

export interface ModelManagerHooks {
  onProgress?: (model: WhisperModelInfo) => void;
  onModelsUpdated?: () => void;
  onRuntimeStatus?: (event: RuntimeInstallEvent) => void;
}

interface ActiveDownload {
  controller: AbortController;
  downloadedBytes: number;
  totalBytes: number;
  progress: number;
  promise: Promise<WhisperModelInfo>;
}

interface HfTreeEntry {
  type: "file" | "directory";
  path: string;
  size?: number;
  lfs?: { size?: number };
}

const PROGRESS_THROTTLE_MS = 250;
const COMPLETE_MARKER_FILE = ".complete.json";
const COHERE_REPO_URL = "https://github.com/mweinbach/cohere-whisper-coreai.git";
const WHISPER_CPP_LATEST_RELEASE_API =
  "https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest";

const WINML_RUNNER_PACKAGE_JSON = JSON.stringify(
  {
    name: "agy-video-winml-runner",
    version: "1.0.0",
    private: true,
    type: "module",
  },
  null,
  2,
);

export const WINML_RUNNER_MJS = `import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const out = { probe: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--probe") out.probe = true;
    else if (a === "--model-dir" && argv[i + 1]) out.modelDir = argv[++i];
    else if (a === "--audio" && argv[i + 1]) out.audio = argv[++i];
    else if (a === "--dtype" && argv[i + 1]) out.dtype = argv[++i];
    else if (a === "--language" && argv[i + 1]) out.language = argv[++i];
  }
  return out;
}

function decodeWavTo16kMonoFloat32(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Input audio must be a RIFF/WAVE PCM or Float32 WAV file");
  }
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    if (id === "fmt " && payloadStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(payloadStart);
      channels = buf.readUInt16LE(payloadStart + 2);
      sampleRate = buf.readUInt32LE(payloadStart + 4);
      bitsPerSample = buf.readUInt16LE(payloadStart + 14);
    } else if (id === "data") {
      dataStart = payloadStart;
      dataSize = Math.min(size, buf.length - payloadStart);
      break;
    }
    offset = payloadStart + size + (size % 2);
  }
  if (dataStart < 0 || dataSize <= 0) {
    throw new Error("WAV file contains no audio data chunk");
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameStride = bytesPerSample * channels;
  const frameCount = Math.floor(dataSize / frameStride);
  const mono = new Float32Array(frameCount);

  for (let f = 0; f < frameCount; f += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) {
      const pos = dataStart + f * frameStride + c * bytesPerSample;
      let sample = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sample = buf.readFloatLE(pos);
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        sample = buf.readInt16LE(pos) / 32768;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        const b0 = buf[pos];
        const b1 = buf[pos + 1];
        const b2 = buf[pos + 2];
        let v = b0 | (b1 << 8) | (b2 << 16);
        if (v & 0x800000) v |= 0xff000000;
        sample = v / 8388608;
      } else if (audioFormat === 1 && bitsPerSample === 32) {
        sample = buf.readInt32LE(pos) / 2147483648;
      } else if (audioFormat === 1 && bitsPerSample === 8) {
        sample = (buf[pos] - 128) / 128;
      } else {
        throw new Error(\`Unsupported WAV format=\${audioFormat} bits=\${bitsPerSample}\`);
      }
      sum += sample;
    }
    mono[f] = Math.max(-1, Math.min(1, sum / channels));
  }

  if (sampleRate === 16000) {
    return mono;
  }
  const ratio = sampleRate / 16000;
  const outLen = Math.max(1, Math.round(frameCount / ratio));
  const resampled = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcIdx = i * ratio;
    const i0 = Math.floor(srcIdx);
    const i1 = Math.min(frameCount - 1, i0 + 1);
    const frac = srcIdx - i0;
    resampled[i] = mono[i0] * (1 - frac) + mono[i1] * frac;
  }
  return resampled;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.probe) {
    await import("onnxruntime-node");
    await import("@huggingface/transformers");
    const executionProviders =
      process.platform === "win32"
        ? ["DirectML (D3D12 GPU/NPU)", "CPU"]
        : ["CPU"];
    console.log(
      JSON.stringify({
        ok: true,
        platform: process.platform,
        arch: process.arch,
        executionProviders,
      }),
    );
    return;
  }

  if (!args.modelDir || !args.audio) {
    throw new Error("Usage: node run.mjs --model-dir <dir> --audio <wavPath> [--dtype fp16|q4f16] [--language en]");
  }

  const { pipeline, env } = await import("@huggingface/transformers");
  const resolvedModelDir = path.resolve(args.modelDir);
  const modelName = path.basename(resolvedModelDir);
  env.allowLocalModels = true;
  env.allowRemoteModels = false;
  env.localModelPath = path.dirname(resolvedModelDir);

  const audio = decodeWavTo16kMonoFloat32(args.audio);
  const dtypeVal = args.dtype || "fp16";
  const dtypeConfig = {
    encoder_model: dtypeVal,
    decoder_model_merged: dtypeVal,
  };

  let executionProvider = process.platform === "win32" ? "DirectML (D3D12 GPU/NPU)" : "CPU";
  let asr;
  const preferredDevice = process.platform === "win32" ? "dml" : "cpu";

  function buildRunOptions(asrPipeline) {
    const genMulti = asrPipeline?.model?.generation_config?.is_multilingual;
    const cfgMulti = asrPipeline?.model?.config?.is_multilingual;
    const isEnglishOnly =
      genMulti === false ||
      cfgMulti === false ||
      (genMulti !== true && cfgMulti !== true && /(?:^|[-.])en$/i.test(modelName));

    return {
      return_timestamps: "word",
      chunk_length_s: 30,
      stride_length_s: 5,
      ...(!isEnglishOnly && args.language && args.language !== "auto"
        ? { language: args.language, task: "transcribe" }
        : {}),
    };
  }

  let result;
  try {
    asr = await pipeline("automatic-speech-recognition", modelName, {
      local_files_only: true,
      device: preferredDevice,
      dtype: dtypeConfig,
    });
    result = await asr(audio, buildRunOptions(asr));
  } catch (err) {
    if (preferredDevice !== "dml") throw err;
    console.error("[winml-transcribe] DirectML failed, retrying on CPU:", err?.message || err);
    executionProvider = "CPU (DirectML fallback)";
    asr = await pipeline("automatic-speech-recognition", modelName, {
      local_files_only: true,
      device: "cpu",
      dtype: dtypeConfig,
    });
    result = await asr(audio, buildRunOptions(asr));
  }

  const chunks = Array.isArray(result?.chunks) ? result.chunks : [];
  const words = chunks
    .map((ch, idx) => {
      const start = Array.isArray(ch.timestamp) && typeof ch.timestamp[0] === "number" ? ch.timestamp[0] : 0;
      const nextStart =
        Array.isArray(chunks[idx + 1]?.timestamp) && typeof chunks[idx + 1].timestamp[0] === "number"
          ? chunks[idx + 1].timestamp[0]
          : start + 0.35;
      const end = Array.isArray(ch.timestamp) && typeof ch.timestamp[1] === "number" ? ch.timestamp[1] : nextStart;
      return {
        text: typeof ch.text === "string" ? ch.text.trim() : "",
        start,
        end: Math.max(start, end),
      };
    })
    .filter((w) => w.text.length > 0);

  console.log(
    JSON.stringify({
      backend: "winml-onnx",
      executionProvider,
      text: typeof result?.text === "string" ? result.text.trim() : "",
      chunks,
      words,
    }),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
`;

async function fileExistsAsFile(target: string): Promise<boolean> {
  try {
    const s = await stat(target);
    return s.isFile();
  } catch {
    return false;
  }
}

async function renameWithRetry(src: string, dst: string): Promise<void> {
  const retryDelays = [30, 80, 160];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await rename(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
        attempt < retryDelays.length
      ) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

function commandExistsSync(cmd: string, args: string[] = ["--version"]): boolean {
  try {
    const res = spawnSync(cmd, args, {
      stdio: "ignore",
      timeout: 2500,
      windowsHide: true,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

async function findExecutableInPath(names: string[]): Promise<string | null> {
  const rawPath = process.env.PATH || "";
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await fileExistsAsFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

async function findFileRecursive(
  rootDir: string,
  targetNames: Set<string>,
  maxDepth = 4,
): Promise<string | null> {
  const walk = async (dir: string, depth: number): Promise<string | null> => {
    let entries: fs.Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && targetNames.has(entry.name.toLowerCase())) {
        return full;
      }
      if (entry.isDirectory() && depth < maxDepth) {
        const nested = await walk(full, depth + 1);
        if (nested) return nested;
      }
    }
    return null;
  };
  return walk(rootDir, 0);
}

async function computeDirectoryBytes(rootDir: string): Promise<number> {
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        try {
          const s = await stat(full);
          total += s.size;
        } catch {
          // Ignore transient files.
        }
      }
    }
  };
  await walk(rootDir);
  return total;
}

/**
 * Validates that a Hugging Face relative file path cannot escape `baseDir`.
 */
export function resolveSafeModelSubpath(
  baseDir: string,
  relativePath: string,
): string {
  if (!relativePath || relativePath.includes("\0") || relativePath.includes("\\")) {
    throw new Error(`Unsafe model relative path: "${relativePath}"`);
  }
  if (path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) {
    throw new Error(`Absolute model path rejected: "${relativePath}"`);
  }
  const parts = relativePath.split("/").filter((seg) => seg.length > 0);
  if (parts.length === 0 || parts.some((seg) => seg === "." || seg === "..")) {
    throw new Error(`Path traversal rejected: "${relativePath}"`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...parts);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)
  ) {
    throw new Error(`Resolved path escapes model directory: "${relativePath}"`);
  }
  return resolvedTarget;
}

function parseNextLinkHeader(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/i.exec(part.trim());
    if (match) return match[1];
  }
  return null;
}

function runCommandAsync(
  command: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; shell?: boolean },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      shell: opts.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
          }, opts.timeoutMs)
        : null;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 512_000) stdout = stdout.slice(-256_000);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 512_000) stderr = stderr.slice(-256_000);
    });

    child.once("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Command timed out: ${command} ${args.join(" ")}`));
        return;
      }
      if (code !== 0) {
        const tail = (stderr || stdout).trim().slice(-600);
        reject(
          new Error(
            `${command} exited with code ${code}${tail ? `: ${tail}` : ""}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function getMacOsMajorVersion(): number | null {
  if (process.platform !== "darwin") return null;
  try {
    const res = spawnSync("sw_vers", ["-productVersion"], {
      encoding: "utf8",
      timeout: 1500,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      const major = Number(res.stdout.trim().split(".")[0]);
      if (Number.isFinite(major)) return major;
    }
  } catch {
    // Fall back to Darwin kernel heuristic.
  }
  return null;
}

export class ModelManager {
  readonly dataDir: string;
  readonly modelsDir: string;
  readonly runtimesDir: string;

  private readonly hooks: ModelManagerHooks;
  private readonly activeDownloads = new Map<WhisperModelId, ActiveDownload>();
  private readonly lastErrors = new Map<WhisperModelId, string>();
  private readonly activeRuntimeInstalls = new Map<
    ManagedRuntimeName,
    Promise<RuntimeInstallResult>
  >();
  private readonly hasSwiftToolchain: boolean;
  private readonly hasPowerShell: boolean;
  private readonly macOsMajorVersion: number | null;

  constructor(dataDir: string, hooks?: ModelManagerHooks) {
    this.dataDir = path.resolve(dataDir);
    this.modelsDir = path.join(this.dataDir, "models");
    this.runtimesDir = path.join(this.dataDir, "runtimes");
    this.hooks = hooks ?? {};
    this.hasSwiftToolchain =
      process.platform === "darwin" &&
      (fs.existsSync("/usr/bin/swift") || commandExistsSync("swift"));
    this.hasPowerShell =
      process.platform === "win32" &&
      commandExistsSync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "exit 0",
      ]);
    this.macOsMajorVersion = getMacOsMajorVersion();
  }

  getCatalogSpec(modelId: WhisperModelId): WhisperModelInfo | undefined {
    return WHISPER_MODEL_CATALOG.find((m) => m.id === modelId);
  }

  async resolveCohereTranscribeBin(): Promise<string | null> {
    if (process.platform !== "darwin") return null;
    const envBin = process.env.COHERE_TRANSCRIBE_BIN?.trim();
    if (envBin && (await fileExistsAsFile(envBin))) {
      return path.resolve(envBin);
    }

    const managed = path.join(
      this.runtimesDir,
      "cohere-transcribe",
      "cohere-transcribe",
    );
    if (await fileExistsAsFile(managed)) {
      return managed;
    }

    const fromPath = await findExecutableInPath(["cohere-transcribe"]);
    if (fromPath) return fromPath;

    for (const candidate of [
      "/opt/homebrew/bin/cohere-transcribe",
      "/usr/local/bin/cohere-transcribe",
    ]) {
      if (await fileExistsAsFile(candidate)) return candidate;
    }
    return null;
  }

  resolveWinMlNodeBin(): string {
    return process.env.WINML_NODE_BIN?.trim() || process.execPath;
  }

  async resolveWinMlTranscribeScript(): Promise<string | null> {
    const envScript = process.env.WINML_TRANSCRIBE_SCRIPT?.trim();
    if (envScript && (await fileExistsAsFile(envScript))) {
      return path.resolve(envScript);
    }

    const managedDir = path.join(this.runtimesDir, "winml-transcribe");
    const scriptPath = path.join(managedDir, "run.mjs");
    const transformersPkg = path.join(
      managedDir,
      "node_modules",
      "@huggingface",
      "transformers",
      "package.json",
    );
    if (
      (await fileExistsAsFile(scriptPath)) &&
      (await fileExistsAsFile(transformersPkg))
    ) {
      return scriptPath;
    }
    return null;
  }

  async resolveWhisperCliBin(): Promise<string | null> {
    const envBin = process.env.WHISPER_CLI_PATH?.trim();
    if (envBin && (await fileExistsAsFile(envBin))) {
      return path.resolve(envBin);
    }

    const exeNames =
      process.platform === "win32"
        ? ["whisper-cli.exe", "whisper-cpp.exe", "main.exe"]
        : ["whisper-cli", "whisper-cpp"];

    const managedDir = path.join(this.runtimesDir, "whisper-cli");
    for (const exe of exeNames) {
      const direct = path.join(managedDir, exe);
      if (await fileExistsAsFile(direct)) return direct;
    }
    const nested = await findFileRecursive(
      managedDir,
      new Set(exeNames.map((n) => n.toLowerCase())),
      3,
    );
    if (nested) return nested;

    const fromPath = await findExecutableInPath(exeNames);
    if (fromPath) return fromPath;

    if (process.platform === "darwin") {
      for (const candidate of [
        "/opt/homebrew/bin/whisper-cli",
        "/usr/local/bin/whisper-cli",
      ]) {
        if (await fileExistsAsFile(candidate)) return candidate;
      }
    }
    return null;
  }

  async getInstalledModelPath(modelId: WhisperModelId): Promise<string | null> {
    const spec = this.getCatalogSpec(modelId);
    if (!spec) return null;
    const modelDir = path.join(this.modelsDir, spec.id);

    if (spec.family === "whisper-ggml") {
      if (!spec.hfFile) return null;
      const modelFile = path.join(modelDir, spec.hfFile);
      if (await fileExistsAsFile(modelFile)) {
        try {
          const s = await stat(modelFile);
          if (s.size > 1024 * 1024) {
            return modelFile;
          }
        } catch {
          return null;
        }
      }
      return null;
    }

    if (spec.family === "winml-onnx") {
      const marker = path.join(modelDir, COMPLETE_MARKER_FILE);
      if (await fileExistsAsFile(marker)) {
        return modelDir;
      }
      // Also support manually placed ONNX Whisper directories with config.json + required ONNX graphs.
      const configPath = path.join(modelDir, "config.json");
      if (await fileExistsAsFile(configPath)) {
        const onnxFiles = (spec.hfFiles ?? []).filter((f) =>
          f.endsWith(".onnx"),
        );
        if (onnxFiles.length > 0) {
          let allPresent = true;
          for (const rel of onnxFiles) {
            const p = resolveSafeModelSubpath(modelDir, rel);
            if (!(await fileExistsAsFile(p))) {
              allPresent = false;
              break;
            }
          }
          if (allPresent) return modelDir;
        }
      }
      return null;
    }

    // Core AI bundle: require marker OR valid config.json + tokenizer/aimodel directory.
    const marker = path.join(modelDir, COMPLETE_MARKER_FILE);
    if (await fileExistsAsFile(marker)) {
      return modelDir;
    }
    // Also support manually placed Cohere Core AI bundles containing config.json + encoder/decoder aimodel.
    const configPath = path.join(modelDir, "config.json");
    if (await fileExistsAsFile(configPath)) {
      try {
        const entries = await readdir(modelDir);
        const hasModelBundle = entries.some(
          (name) =>
            name.endsWith(".aimodel") ||
            name.endsWith(".mlmodelc") ||
            name.endsWith(".mlpackage"),
        );
        if (hasModelBundle) return modelDir;
      } catch {
        return null;
      }
    }
    return null;
  }

  async listModels(): Promise<WhisperModelInfo[]> {
    const result: WhisperModelInfo[] = [];
    for (const spec of WHISPER_MODEL_CATALOG) {
      const active = this.activeDownloads.get(spec.id);
      if (active) {
        result.push({
          ...spec,
          status: "downloading",
          progress: active.progress,
          downloadedBytes: active.downloadedBytes,
          sizeBytes: active.totalBytes || spec.sizeBytes,
        });
        continue;
      }

      const installedPath = await this.getInstalledModelPath(spec.id);
      if (installedPath) {
        let actualBytes = spec.sizeBytes;
        try {
          const s = await stat(installedPath);
          actualBytes = s.isDirectory()
            ? await computeDirectoryBytes(installedPath)
            : s.size;
        } catch {
          // Keep catalog estimate.
        }
        result.push({
          ...spec,
          status: "installed",
          progress: 1,
          downloadedBytes: actualBytes,
          localPath: installedPath,
        });
        continue;
      }

      const err = this.lastErrors.get(spec.id);
      if (err) {
        result.push({
          ...spec,
          status: "error",
          error: err,
        });
        continue;
      }

      result.push({ ...spec, status: "not_installed" });
    }
    return result;
  }

  async getCapabilities(): Promise<TranscriptionCapabilities> {
    const isMacArm64 =
      process.platform === "darwin" && process.arch === "arm64";
    const isWindows = process.platform === "win32";
    const [cohereBin, winMlScript, whisperBin, models] = await Promise.all([
      this.resolveCohereTranscribeBin(),
      this.resolveWinMlTranscribeScript(),
      this.resolveWhisperCliBin(),
      this.listModels(),
    ]);

    const coreAiRuntimeInstalled = Boolean(cohereBin);
    const macSupportsCoreAi =
      isMacArm64 &&
      (coreAiRuntimeInstalled ||
        (this.hasSwiftToolchain &&
          (this.macOsMajorVersion === null || this.macOsMajorVersion >= 26)));

    let coreAiNote: string;
    if (coreAiRuntimeInstalled) {
      coreAiNote = `Apple Silicon Core AI + Metal runtime ready (${cohereBin}).`;
    } else if (macSupportsCoreAi) {
      coreAiNote =
        "Apple Silicon detected — click Install Runtime to build cohere-transcribe once via Swift 6, then download a Cohere Core AI model (~294 MB).";
    } else if (isMacArm64 && this.macOsMajorVersion !== null) {
      coreAiNote = `Apple Core AI Cohere backend requires macOS 26+/27+ Apple Silicon (detected macOS ${this.macOsMajorVersion}); Local Whisper GGML works on all macOS versions.`;
    } else {
      coreAiNote =
        "Requires macOS Apple Silicon (arm64). On Windows, use Windows ML (DirectML GPU/NPU) or Local Whisper (GGML).";
    }

    const winMlRuntimeInstalled = Boolean(winMlScript);
    const winMlAvailable = isWindows || winMlRuntimeInstalled;
    const winMlExecutionProviders = isWindows
      ? ["DirectML (D3D12 GPU/NPU)", "CPU"]
      : winMlRuntimeInstalled
        ? ["CPU"]
        : [];
    let winMlNote: string;
    if (winMlRuntimeInstalled) {
      winMlNote = isWindows
        ? `Windows ML / ONNX Runtime DirectML ready (${winMlScript}) — GPU/NPU accelerated with automatic CPU fallback.`
        : `WinML ONNX runner configured (${winMlScript}).`;
    } else if (isWindows) {
      winMlNote =
        "Windows 10/11 detected — click Install Runtime to set up ONNX Runtime DirectML (zero Python) for GPU/NPU Whisper transcription.";
    } else {
      winMlNote =
        "Hardware-accelerated DirectML GPU/NPU runtime for Windows 10/11 (x64 & ARM64). On macOS, use Apple Core AI (Cohere) or Local Whisper (GGML).";
    }

    let nativeOsAvailable = false;
    let nativeOsEngineName = "Unavailable";
    let nativeOsNote =
      "Use Local Whisper (GGML) or OpenAI Whisper on this platform.";
    if (process.platform === "darwin") {
      nativeOsAvailable = this.hasSwiftToolchain;
      nativeOsEngineName = "Apple Speech (SFSpeechRecognizer)";
      nativeOsNote = this.hasSwiftToolchain
        ? "Zero-download macOS Speech framework via Swift (may require macOS Speech Recognition permission for the host app)."
        : "Requires macOS Swift Command Line Tools (/usr/bin/swift).";
    } else if (isWindows) {
      nativeOsAvailable = this.hasPowerShell;
      nativeOsEngineName = "Windows Speech (System.Speech)";
      nativeOsNote = this.hasPowerShell
        ? "Zero-download Windows .NET System.Speech dictation engine on 16 kHz PCM WAV."
        : "Requires Windows PowerShell with .NET System.Speech.";
    }

    const localWhisperAvailable = Boolean(whisperBin);
    const localWhisperRuntime = whisperBin
      ? `${path.basename(whisperBin)} (${whisperBin})`
      : isWindows
        ? "Not installed — click Install Runtime to download official whisper-cli.exe"
        : process.platform === "darwin"
          ? "Not installed — install via `brew install whisper-cpp`"
          : "Not installed — install `whisper-cli` on PATH or set WHISPER_CLI_PATH";

    const cloudApiConfigured = Boolean(process.env.OPENAI_API_KEY?.trim());

    const hasInstalledCoreAiModel = models.some(
      (m) => m.family === "coreai-cohere" && m.status === "installed",
    );
    const hasInstalledWinMlModel = models.some(
      (m) => m.family === "winml-onnx" && m.status === "installed",
    );
    const hasInstalledGgmlModel = models.some(
      (m) => m.family === "whisper-ggml" && m.status === "installed",
    );

    let recommendedBackend: TranscriptionBackend;
    if (coreAiRuntimeInstalled && hasInstalledCoreAiModel) {
      recommendedBackend = "coreai-cohere";
    } else if (winMlRuntimeInstalled && hasInstalledWinMlModel) {
      recommendedBackend = "winml-onnx";
    } else if (localWhisperAvailable && hasInstalledGgmlModel) {
      recommendedBackend = "local-whisper";
    } else if (macSupportsCoreAi) {
      recommendedBackend = "coreai-cohere";
    } else if (isWindows) {
      recommendedBackend = "winml-onnx";
    } else if (localWhisperAvailable) {
      recommendedBackend = "local-whisper";
    } else if (cloudApiConfigured) {
      recommendedBackend = "openai-whisper";
    } else if (nativeOsAvailable) {
      recommendedBackend = "native-os";
    } else {
      recommendedBackend = "web-speech";
    }

    return {
      platform: process.platform,
      arch: process.arch,
      coreAiAvailable: macSupportsCoreAi,
      coreAiRuntimeInstalled,
      coreAiNote,
      winMlAvailable,
      winMlRuntimeInstalled,
      winMlExecutionProviders,
      winMlNote,
      nativeOsAvailable,
      nativeOsEngineName,
      nativeOsNote,
      localWhisperAvailable,
      localWhisperRuntime,
      cloudApiConfigured,
      recommendedBackend,
    };
  }

  async startDownload(
    modelId: WhisperModelId,
    opts?: { installRuntime?: boolean; waitForCompletion?: boolean },
  ): Promise<WhisperModelInfo> {
    const spec = this.getCatalogSpec(modelId);
    if (!spec) {
      throw new Error(`Unknown transcription model: ${modelId}`);
    }

    const existingInstalled = await this.getInstalledModelPath(modelId);
    if (existingInstalled) {
      if (opts?.installRuntime) {
        const runtime: ManagedRuntimeName =
          spec.family === "coreai-cohere"
            ? "cohere-transcribe"
            : spec.family === "winml-onnx"
              ? "winml-transcribe"
              : "whisper-cli";
        void this.installRuntime(runtime).catch(() => {});
      }
      const models = await this.listModels();
      return models.find((m) => m.id === modelId)!;
    }

    const inFlight = this.activeDownloads.get(modelId);
    if (inFlight) {
      if (opts?.waitForCompletion) {
        return inFlight.promise;
      }
      return {
        ...spec,
        status: "downloading",
        progress: inFlight.progress,
        downloadedBytes: inFlight.downloadedBytes,
        sizeBytes: inFlight.totalBytes || spec.sizeBytes,
      };
    }

    this.lastErrors.delete(modelId);
    const controller = new AbortController();
    const entry: ActiveDownload = {
      controller,
      downloadedBytes: 0,
      totalBytes: spec.sizeBytes,
      progress: 0,
      promise: Promise.resolve({ ...spec }),
    };

    const emitProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
      lastEmitAt = now;
      this.hooks.onProgress?.({
        ...spec,
        status: "downloading",
        progress: entry.progress,
        downloadedBytes: entry.downloadedBytes,
        sizeBytes: entry.totalBytes || spec.sizeBytes,
      });
    };
    let lastEmitAt = 0;

    const runDownload = async (): Promise<WhisperModelInfo> => {
      try {
        emitProgress(true);
        const localPath =
          spec.family === "coreai-cohere"
            ? await this.downloadCoreAiBundle(spec, entry, controller.signal, emitProgress)
            : spec.family === "winml-onnx"
              ? await this.downloadWinMlOnnxModel(spec, entry, controller.signal, emitProgress)
              : await this.downloadGgmlFile(spec, entry, controller.signal, emitProgress);

        this.activeDownloads.delete(modelId);
        const doneInfo: WhisperModelInfo = {
          ...spec,
          status: "installed",
          progress: 1,
          downloadedBytes: entry.downloadedBytes || spec.sizeBytes,
          localPath,
        };
        this.hooks.onProgress?.(doneInfo);
        this.hooks.onModelsUpdated?.();

        if (opts?.installRuntime) {
          const runtime: ManagedRuntimeName =
            spec.family === "coreai-cohere"
              ? "cohere-transcribe"
              : spec.family === "winml-onnx"
                ? "winml-transcribe"
                : "whisper-cli";
          await this.installRuntime(runtime).catch((err) => {
            console.error(
              `[agy-video-plugin] Runtime install (${runtime}) warning:`,
              err,
            );
          });
        }

        return doneInfo;
      } catch (err) {
        this.activeDownloads.delete(modelId);
        const isAbort =
          controller.signal.aborted ||
          (err instanceof Error && err.name === "AbortError");
        if (isAbort) {
          const cancelledInfo: WhisperModelInfo = {
            ...spec,
            status: "not_installed",
            progress: 0,
            downloadedBytes: 0,
          };
          this.hooks.onProgress?.(cancelledInfo);
          this.hooks.onModelsUpdated?.();
          return cancelledInfo;
        }

        const message =
          err instanceof Error ? err.message : "Model download failed";
        this.lastErrors.set(modelId, message);
        const errInfo: WhisperModelInfo = {
          ...spec,
          status: "error",
          error: message,
        };
        this.hooks.onProgress?.(errInfo);
        this.hooks.onModelsUpdated?.();
        throw err;
      }
    };

    entry.promise = runDownload();
    this.activeDownloads.set(modelId, entry);

    if (opts?.waitForCompletion) {
      return entry.promise;
    }

    // Prevent unhandled rejection when running asynchronously in the background.
    entry.promise.catch(() => {});

    return {
      ...spec,
      status: "downloading",
      progress: 0,
      downloadedBytes: 0,
      sizeBytes: spec.sizeBytes,
    };
  }

  async cancelDownload(modelId: WhisperModelId): Promise<WhisperModelInfo> {
    const spec = this.getCatalogSpec(modelId);
    if (!spec) {
      throw new Error(`Unknown transcription model: ${modelId}`);
    }
    const active = this.activeDownloads.get(modelId);
    if (active) {
      active.controller.abort();
      await active.promise.catch(() => {});
    }
    const models = await this.listModels();
    return models.find((m) => m.id === modelId)!;
  }

  async deleteModel(modelId: WhisperModelId): Promise<void> {
    const spec = this.getCatalogSpec(modelId);
    if (!spec) {
      throw new Error(`Unknown transcription model: ${modelId}`);
    }
    const active = this.activeDownloads.get(modelId);
    if (active) {
      active.controller.abort();
      await active.promise.catch(() => {});
    }
    this.lastErrors.delete(modelId);
    const modelDir = path.join(this.modelsDir, spec.id);
    await rm(modelDir, { recursive: true, force: true });
    this.hooks.onModelsUpdated?.();
  }

  async installRuntime(
    runtime: ManagedRuntimeName,
  ): Promise<RuntimeInstallResult> {
    const inFlight = this.activeRuntimeInstalls.get(runtime);
    if (inFlight) return inFlight;

    const task = (async (): Promise<RuntimeInstallResult> => {
      try {
        if (runtime === "cohere-transcribe") {
          return await this.installCohereTranscribeRuntime();
        }
        if (runtime === "winml-transcribe") {
          return await this.installWinMlTranscribeRuntime();
        }
        return await this.installWhisperCliRuntime();
      } finally {
        this.activeRuntimeInstalls.delete(runtime);
      }
    })();

    this.activeRuntimeInstalls.set(runtime, task);
    return task;
  }

  private async installCohereTranscribeRuntime(): Promise<RuntimeInstallResult> {
    const existing = await this.resolveCohereTranscribeBin();
    if (existing) {
      return {
        ok: true,
        runtime: "cohere-transcribe",
        binPath: existing,
        message: `cohere-transcribe already installed at ${existing}`,
      };
    }

    if (process.platform !== "darwin" || process.arch !== "arm64") {
      return {
        ok: false,
        runtime: "cohere-transcribe",
        message:
          "cohere-transcribe requires macOS Apple Silicon (arm64). On Windows or Intel macOS, use whisper-cli + Local Whisper (GGML).",
      };
    }

    if (!commandExistsSync("git") || !this.hasSwiftToolchain) {
      return {
        ok: false,
        runtime: "cohere-transcribe",
        message:
          "Building cohere-transcribe requires git and Xcode / Swift 6 toolchain (`xcode-select --install`).",
      };
    }

    const emit = (
      status: RuntimeInstallEvent["status"],
      message: string,
      binPath?: string,
    ) => {
      this.hooks.onRuntimeStatus?.({
        runtime: "cohere-transcribe",
        status,
        message,
        ...(binPath ? { binPath } : {}),
      });
    };

    const stagingDir = path.join(
      this.runtimesDir,
      `_src-cohere-transcribe-${Date.now()}`,
    );
    const targetDir = path.join(this.runtimesDir, "cohere-transcribe");
    const targetBin = path.join(targetDir, "cohere-transcribe");

    try {
      await mkdir(this.runtimesDir, { recursive: true });
      emit("downloading", "Cloning mweinbach/cohere-whisper-coreai...");
      await runCommandAsync(
        "git",
        ["clone", "--depth", "1", COHERE_REPO_URL, stagingDir],
        { timeoutMs: 120_000 },
      );

      emit(
        "building",
        "Building cohere-transcribe release binary with Swift (first build may take 1–2 minutes)...",
      );
      await runCommandAsync("swift", ["build", "-c", "release"], {
        cwd: stagingDir,
        timeoutMs: 420_000,
      });

      const builtBin = path.join(
        stagingDir,
        ".build",
        "release",
        "cohere-transcribe",
      );
      if (!(await fileExistsAsFile(builtBin))) {
        throw new Error(
          "Swift build completed but `.build/release/cohere-transcribe` was not found.",
        );
      }

      await mkdir(targetDir, { recursive: true });
      const tmpBin = `${targetBin}.part`;
      await copyFile(builtBin, tmpBin);
      await chmod(tmpBin, 0o755);
      await renameWithRetry(tmpBin, targetBin);

      emit("installed", `Installed cohere-transcribe at ${targetBin}`, targetBin);
      this.hooks.onModelsUpdated?.();
      return {
        ok: true,
        runtime: "cohere-transcribe",
        binPath: targetBin,
        message: `Built and installed cohere-transcribe at ${targetBin}`,
      };
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to build cohere-transcribe";
      emit("error", message);
      return {
        ok: false,
        runtime: "cohere-transcribe",
        message: `Could not build cohere-transcribe: ${message}. Note: Core AI requires macOS 27+ Apple Silicon SDK; you can also use Local Whisper (GGML) or set COHERE_TRANSCRIBE_BIN.`,
      };
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async installWinMlTranscribeRuntime(): Promise<RuntimeInstallResult> {
    const existing = await this.resolveWinMlTranscribeScript();
    if (existing) {
      return {
        ok: true,
        runtime: "winml-transcribe",
        binPath: existing,
        message: `Windows ML runtime already installed at ${existing}`,
      };
    }

    const emit = (
      status: RuntimeInstallEvent["status"],
      message: string,
      binPath?: string,
    ) => {
      this.hooks.onRuntimeStatus?.({
        runtime: "winml-transcribe",
        status,
        message,
        ...(binPath ? { binPath } : {}),
      });
    };

    if (
      process.platform !== "win32" &&
      process.env.WINML_ALLOW_NON_WIN32 !== "1"
    ) {
      const msg =
        "Windows ML (ONNX Runtime DirectML) requires Windows 10/11 (x64 or ARM64). On macOS Apple Silicon, use Apple Core AI (Cohere) or Local Whisper (GGML).";
      emit("error", msg);
      return { ok: false, runtime: "winml-transcribe", message: msg };
    }

    const runtimeDir = path.join(this.runtimesDir, "winml-transcribe");
    const pkgPath = path.join(runtimeDir, "package.json");
    const scriptPath = path.join(runtimeDir, "run.mjs");

    try {
      await mkdir(runtimeDir, { recursive: true });
      emit(
        "starting",
        "Staging Windows ML ONNX Runtime DirectML runner...",
      );
      await writeFile(pkgPath, `${WINML_RUNNER_PACKAGE_JSON}\n`, "utf8");
      await writeFile(scriptPath, WINML_RUNNER_MJS, "utf8");

      emit(
        "downloading",
        "Installing @huggingface/transformers and onnxruntime-node (DirectML GPU/NPU)...",
      );
      await runCommandAsync(
        "npm",
        [
          "install",
          "--omit=dev",
          "--no-audit",
          "--no-fund",
          "@huggingface/transformers",
          "onnxruntime-node",
        ],
        {
          cwd: runtimeDir,
          timeoutMs: 360_000,
          shell: process.platform === "win32",
        },
      );

      emit("building", "Verifying ONNX Runtime DirectML bindings...");
      const probe = await runCommandAsync(
        this.resolveWinMlNodeBin(),
        [scriptPath, "--probe"],
        { cwd: runtimeDir, timeoutMs: 30_000 },
      );

      let providersNote = "DirectML / CPU";
      try {
        const parsed = JSON.parse(probe.stdout.trim()) as {
          executionProviders?: string[];
        };
        if (
          Array.isArray(parsed.executionProviders) &&
          parsed.executionProviders.length > 0
        ) {
          providersNote = parsed.executionProviders.join(", ");
        }
      } catch {
        // Keep default note.
      }

      emit(
        "installed",
        `Installed Windows ML runtime (${providersNote}) at ${scriptPath}`,
        scriptPath,
      );
      this.hooks.onModelsUpdated?.();
      return {
        ok: true,
        runtime: "winml-transcribe",
        binPath: scriptPath,
        message: `Installed Windows ML runtime (${providersNote}) at ${scriptPath}`,
      };
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to install Windows ML runtime";
      emit("error", message);
      return {
        ok: false,
        runtime: "winml-transcribe",
        message: `Could not install Windows ML runtime: ${message}. Ensure Node.js/npm has network access, or use Local Whisper (GGML) / Windows System.Speech.`,
      };
    }
  }

  private async installWhisperCliRuntime(): Promise<RuntimeInstallResult> {
    const existing = await this.resolveWhisperCliBin();
    if (existing) {
      return {
        ok: true,
        runtime: "whisper-cli",
        binPath: existing,
        message: `whisper-cli already available at ${existing}`,
      };
    }

    const emit = (
      status: RuntimeInstallEvent["status"],
      message: string,
      binPath?: string,
    ) => {
      this.hooks.onRuntimeStatus?.({
        runtime: "whisper-cli",
        status,
        message,
        ...(binPath ? { binPath } : {}),
      });
    };

    if (process.platform === "darwin") {
      const msg =
        "Install whisper-cli on macOS via Homebrew: `brew install whisper-cpp` (then reopen or refresh Models).";
      emit("error", msg);
      return { ok: false, runtime: "whisper-cli", message: msg };
    }

    if (process.platform !== "win32") {
      const msg =
        "Install `whisper-cli` (from ggml-org/whisper.cpp) on PATH or set WHISPER_CLI_PATH.";
      emit("error", msg);
      return { ok: false, runtime: "whisper-cli", message: msg };
    }

    // Windows: download official prebuilt release zip from ggml-org/whisper.cpp.
    const targetDir = path.join(this.runtimesDir, "whisper-cli");
    const zipTmp = path.join(
      this.runtimesDir,
      `whisper-cli-win-${Date.now()}.zip`,
    );

    try {
      await mkdir(this.runtimesDir, { recursive: true });
      emit("downloading", "Checking latest ggml-org/whisper.cpp Windows release...");

      const releaseResp = await fetch(WHISPER_CPP_LATEST_RELEASE_API, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "agy-video-plugin/0.1.0",
        },
      });
      if (!releaseResp.ok) {
        throw new Error(`GitHub release API returned HTTP ${releaseResp.status}`);
      }
      const release = (await releaseResp.json()) as {
        assets?: Array<{ name: string; browser_download_url: string }>;
      };
      const assets = release.assets ?? [];
      const preferred =
        assets.find((a) => /^whisper-bin-x64\.zip$/i.test(a.name)) ??
        assets.find((a) => /whisper-bin-.*(x64|win64).*\.zip$/i.test(a.name)) ??
        assets.find((a) => /whisper.*win.*\.zip$/i.test(a.name));

      if (!preferred) {
        throw new Error(
          "No prebuilt Windows zip asset found in latest ggml-org/whisper.cpp release.",
        );
      }

      emit("downloading", `Downloading ${preferred.name}...`);
      const dlResp = await fetch(preferred.browser_download_url, {
        headers: { "User-Agent": "agy-video-plugin/0.1.0" },
      });
      if (!dlResp.ok || !dlResp.body) {
        throw new Error(`Download failed with HTTP ${dlResp.status}`);
      }
      await this.streamResponseToFile(dlResp, zipTmp, new AbortController().signal);

      emit("building", "Extracting whisper-cli.exe...");
      await rm(targetDir, { recursive: true, force: true });
      await mkdir(targetDir, { recursive: true });

      await runCommandAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${zipTmp.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`,
        ],
        { timeoutMs: 120_000 },
      );

      const resolved = await this.resolveWhisperCliBin();
      if (!resolved) {
        throw new Error(
          "Extracted archive did not contain whisper-cli.exe or main.exe.",
        );
      }

      emit("installed", `Installed whisper-cli at ${resolved}`, resolved);
      this.hooks.onModelsUpdated?.();
      return {
        ok: true,
        runtime: "whisper-cli",
        binPath: resolved,
        message: `Downloaded and installed whisper-cli at ${resolved}`,
      };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to install whisper-cli";
      emit("error", message);
      return {
        ok: false,
        runtime: "whisper-cli",
        message: `Could not auto-install whisper-cli: ${message}. Download whisper-bin-x64.zip from https://github.com/ggml-org/whisper.cpp/releases and set WHISPER_CLI_PATH or place whisper-cli.exe in ${targetDir}.`,
      };
    } finally {
      await unlink(zipTmp).catch(() => {});
    }
  }

  private async streamResponseToFile(
    resp: Response,
    destPath: string,
    signal: AbortSignal,
    onChunkBytes?: (chunkLen: number) => void,
  ): Promise<number> {
    if (!resp.body) {
      throw new Error("HTTP response has empty body");
    }
    await mkdir(path.dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.part`;
    const ws = fs.createWriteStream(tmpPath);
    let written = 0;

    const reader = resp.body.getReader();
    try {
      while (true) {
        if (signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const buf = Buffer.from(
            value.buffer,
            value.byteOffset,
            value.byteLength,
          );
          if (!ws.write(buf)) {
            await new Promise<void>((resolve, reject) => {
              ws.once("drain", resolve);
              ws.once("error", reject);
            });
          }
          written += buf.byteLength;
          onChunkBytes?.(buf.byteLength);
        }
      }
      await new Promise<void>((resolve, reject) => {
        ws.once("error", reject);
        ws.end(() => resolve());
      });
      await renameWithRetry(tmpPath, destPath);
      return written;
    } catch (err) {
      ws.destroy();
      await reader.cancel().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  private async downloadGgmlFile(
    spec: WhisperModelInfo,
    entry: ActiveDownload,
    signal: AbortSignal,
    emitProgress: (force?: boolean) => void,
  ): Promise<string> {
    if (!spec.hfFile) {
      throw new Error(`GGML model ${spec.id} missing hfFile`);
    }
    const modelDir = path.join(this.modelsDir, spec.id);
    await mkdir(modelDir, { recursive: true });
    const destPath = path.join(modelDir, spec.hfFile);
    const url = `https://huggingface.co/${spec.hfRepo}/resolve/main/${encodeURIComponent(spec.hfFile)}`;

    const resp = await fetch(url, {
      signal,
      redirect: "follow",
      headers: { "User-Agent": "agy-video-plugin/0.1.0" },
    });
    if (!resp.ok || !resp.body) {
      throw new Error(
        `Failed to download ${spec.hfFile} (HTTP ${resp.status})`,
      );
    }

    const contentLen = Number(resp.headers.get("content-length") || "0");
    if (Number.isFinite(contentLen) && contentLen > 0) {
      entry.totalBytes = contentLen;
    }

    await this.streamResponseToFile(resp, destPath, signal, (delta) => {
      entry.downloadedBytes += delta;
      entry.progress =
        entry.totalBytes > 0
          ? Math.min(0.99, entry.downloadedBytes / entry.totalBytes)
          : 0;
      emitProgress(false);
    });

    return destPath;
  }

  private async fetchHuggingFaceTree(
    hfRepo: string,
    signal: AbortSignal,
  ): Promise<HfTreeEntry[]> {
    const files: HfTreeEntry[] = [];
    let nextUrl: string | null =
      `https://huggingface.co/api/models/${hfRepo}/tree/main?recursive=true`;
    let pageCount = 0;

    while (nextUrl && pageCount < 50) {
      pageCount += 1;
      const resp = await fetch(nextUrl, {
        signal,
        headers: {
          Accept: "application/json",
          "User-Agent": "agy-video-plugin/0.1.0",
        },
      });
      if (!resp.ok) {
        throw new Error(
          `HuggingFace tree API failed for ${hfRepo} (HTTP ${resp.status})`,
        );
      }
      const batch = (await resp.json()) as HfTreeEntry[];
      if (Array.isArray(batch)) {
        for (const item of batch) {
          if (item && item.type === "file" && typeof item.path === "string") {
            // Skip git metadata files.
            if (item.path === ".gitattributes") continue;
            files.push(item);
          }
        }
      }
      nextUrl = parseNextLinkHeader(resp.headers.get("link"));
    }

    if (files.length === 0) {
      throw new Error(`No downloadable bundle files found in ${hfRepo}`);
    }
    return files;
  }

  private async downloadCoreAiBundle(
    spec: WhisperModelInfo,
    entry: ActiveDownload,
    signal: AbortSignal,
    emitProgress: (force?: boolean) => void,
  ): Promise<string> {
    const modelDir = path.join(this.modelsDir, spec.id);
    await mkdir(modelDir, { recursive: true });

    const treeFiles = await this.fetchHuggingFaceTree(spec.hfRepo, signal);
    const totalFromTree = treeFiles.reduce(
      (sum, f) => sum + (f.lfs?.size ?? f.size ?? 0),
      0,
    );
    if (totalFromTree > 0) {
      entry.totalBytes = totalFromTree;
    }

    for (const fileEntry of treeFiles) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const destPath = resolveSafeModelSubpath(modelDir, fileEntry.path);
      const expectedSize = fileEntry.lfs?.size ?? fileEntry.size ?? 0;

      // Support resuming partial bundle downloads by skipping verified existing files.
      if (expectedSize > 0 && (await fileExistsAsFile(destPath))) {
        try {
          const existingStat = await stat(destPath);
          if (existingStat.size === expectedSize) {
            entry.downloadedBytes += expectedSize;
            entry.progress =
              entry.totalBytes > 0
                ? Math.min(0.99, entry.downloadedBytes / entry.totalBytes)
                : 0;
            emitProgress(false);
            continue;
          }
        } catch {
          // Re-download on stat error.
        }
      }

      const encodedPath = fileEntry.path
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const url = `https://huggingface.co/${spec.hfRepo}/resolve/main/${encodedPath}`;
      const resp = await fetch(url, {
        signal,
        redirect: "follow",
        headers: { "User-Agent": "agy-video-plugin/0.1.0" },
      });
      if (!resp.ok || !resp.body) {
        throw new Error(
          `Failed to download ${fileEntry.path} from ${spec.hfRepo} (HTTP ${resp.status})`,
        );
      }

      await this.streamResponseToFile(resp, destPath, signal, (delta) => {
        entry.downloadedBytes += delta;
        entry.progress =
          entry.totalBytes > 0
            ? Math.min(0.99, entry.downloadedBytes / entry.totalBytes)
            : 0;
        emitProgress(false);
      });
    }

    const markerPath = path.join(modelDir, COMPLETE_MARKER_FILE);
    const markerTmp = `${markerPath}.part`;
    await writeFile(
      markerTmp,
      JSON.stringify(
        {
          modelId: spec.id,
          hfRepo: spec.hfRepo,
          fileCount: treeFiles.length,
          totalBytes: entry.downloadedBytes,
          completedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    await renameWithRetry(markerTmp, markerPath);
    return modelDir;
  }

  private async downloadWinMlOnnxModel(
    spec: WhisperModelInfo,
    entry: ActiveDownload,
    signal: AbortSignal,
    emitProgress: (force?: boolean) => void,
  ): Promise<string> {
    const hfFiles = spec.hfFiles ?? [];
    if (hfFiles.length === 0) {
      throw new Error(`WinML model ${spec.id} is missing explicit hfFiles list`);
    }

    const modelDir = path.join(this.modelsDir, spec.id);
    await mkdir(modelDir, { recursive: true });

    // Pre-validate every relative path before touching the network.
    const resolvedTargets = hfFiles.map((rel) => ({
      rel,
      destPath: resolveSafeModelSubpath(modelDir, rel),
      required:
        rel.endsWith(".onnx") ||
        rel === "config.json" ||
        rel === "tokenizer.json",
    }));

    let downloadedCount = 0;

    for (const target of resolvedTargets) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      // Resumable download: skip already-present files with non-zero size.
      if (await fileExistsAsFile(target.destPath)) {
        try {
          const existing = await stat(target.destPath);
          if (existing.size > 0) {
            entry.downloadedBytes += existing.size;
            entry.progress =
              entry.totalBytes > 0
                ? Math.min(0.99, entry.downloadedBytes / entry.totalBytes)
                : 0;
            downloadedCount += 1;
            emitProgress(false);
            continue;
          }
        } catch {
          // Fall through to re-download.
        }
      }

      const encodedPath = target.rel
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const url = `https://huggingface.co/${spec.hfRepo}/resolve/main/${encodedPath}`;
      const resp = await fetch(url, {
        signal,
        redirect: "follow",
        headers: { "User-Agent": "agy-video-plugin/0.1.0" },
      });

      if (resp.status === 404 && !target.required) {
        continue;
      }
      if (!resp.ok || !resp.body) {
        throw new Error(
          `Failed to download ${target.rel} from ${spec.hfRepo} (HTTP ${resp.status})`,
        );
      }

      await this.streamResponseToFile(resp, target.destPath, signal, (delta) => {
        entry.downloadedBytes += delta;
        if (entry.downloadedBytes > entry.totalBytes) {
          entry.totalBytes = entry.downloadedBytes;
        }
        entry.progress =
          entry.totalBytes > 0
            ? Math.min(0.99, entry.downloadedBytes / entry.totalBytes)
            : 0;
        emitProgress(false);
      });
      downloadedCount += 1;
    }

    const markerPath = path.join(modelDir, COMPLETE_MARKER_FILE);
    const markerTmp = `${markerPath}.part`;
    await writeFile(
      markerTmp,
      JSON.stringify(
        {
          modelId: spec.id,
          hfRepo: spec.hfRepo,
          onnxDtype: spec.onnxDtype ?? "fp16",
          fileCount: downloadedCount,
          totalBytes: entry.downloadedBytes,
          completedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    await renameWithRetry(markerTmp, markerPath);
    return modelDir;
  }
}
