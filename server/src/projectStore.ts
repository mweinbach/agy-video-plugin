import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import type { Dirent } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CURRENT_SCHEMA_VERSION,
  MAX_FEED_EVENTS,
  applyEditOperations,
  createDefaultProject,
  createId,
  migrateProject,
  recalculateDuration,
  summarizeProject,
} from "../../shared/timeline.js";
import type {
  AspectRatio,
  EditOperation,
  EditorCapabilities,
  ExportFormat,
  ExportQuality,
  ExportRecord,
  ExportRequest,
  FeedActor,
  FeedEvent,
  MediaAsset,
  MediaAssetSource,
  MediaKind,
  ProbedMediaInfo,
  ProjectSummary,
  TranscriptRecord,
  TranscriptSegment,
  VideoProject,
} from "../../shared/types.js";
import { extractWavWaveformPeaks } from "./audioAnalysis.js";
import { isSupportedMediaFile, probeMediaFile } from "./mediaProbe.js";
import { MediaProxyManager } from "./mediaProxy.js";

const MAX_HISTORY_PER_PROJECT = 40;
const MAX_THUMBNAIL_DATA_URL_LEN = 256 * 1024;
const MAX_WAVEFORM_SAMPLES = 512;
const WINDOWS_RESERVED_BASENAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
]);

export function resolveDataDir(explicitDir?: string): string {
  const candidate =
    explicitDir?.trim() ||
    process.env.PLUGIN_DATA?.trim() ||
    path.join(os.tmpdir(), "agy-video-plugin-data");
  return path.resolve(candidate);
}

function sanitizePathSegment(raw: string, fallback = "item"): string {
  const cleaned = raw
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    ?.replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

function sanitizeFileName(raw: string, fallback: string): string {
  const normalized = raw.replace(/\\/g, "/");
  let base = path.posix.basename(normalized);
  base = path.basename(base);
  base = base
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");

  if (!base) {
    return fallback;
  }

  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  if (WINDOWS_RESERVED_BASENAMES.test(stem)) {
    base = `_${base}`;
  }

  if (base.length > 180) {
    const safeExt = ext.length <= 20 ? ext : "";
    base = `${base.slice(0, 180 - safeExt.length)}${safeExt}`;
  }
  return base || fallback;
}

function inferKindFromMime(mimeType: string): Exclude<MediaKind, "generator"> {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("audio/")) return "audio";
  if (lower.startsWith("image/")) return "image";
  return "video";
}

function detectFfmpegAvailable(): boolean {
  try {
    const result = spawnSync("ffmpeg", ["-version"], {
      stdio: "ignore",
      timeout: 2500,
      windowsHide: true,
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

async function atomicWriteFile(
  targetPath: string,
  content: string | Buffer,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const suffix = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${suffix}.tmp`);

  await writeFile(tmpPath, content);

  const retryDelays = [30, 80, 160];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await rename(tmpPath, targetPath);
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

  await unlink(tmpPath).catch(() => {});
  throw lastErr;
}

function appendFeedEvent(
  project: VideoProject,
  event: Omit<FeedEvent, "id" | "timestamp"> & {
    id?: string;
    timestamp?: string;
  },
): void {
  project.feed.push({
    id: event.id ?? createId("evt"),
    timestamp: event.timestamp ?? new Date().toISOString(),
    actor: event.actor,
    action: event.action,
    summary: event.summary,
    ...(event.timecodeSec !== undefined
      ? { timecodeSec: event.timecodeSec }
      : {}),
    ...(event.clipId !== undefined ? { clipId: event.clipId } : {}),
  });
  if (project.feed.length > MAX_FEED_EVENTS) {
    project.feed = project.feed.slice(project.feed.length - MAX_FEED_EVENTS);
  }
}

function hasTimelineChanged(a: VideoProject, b: VideoProject): boolean {
  if (
    a.name !== b.name ||
    a.description !== b.description ||
    a.aspectRatio !== b.aspectRatio ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.fps !== b.fps ||
    a.backgroundColor !== b.backgroundColor
  ) {
    return true;
  }
  return (
    JSON.stringify(a.tracks) !== JSON.stringify(b.tracks) ||
    JSON.stringify(a.clips) !== JSON.stringify(b.clips) ||
    JSON.stringify(a.markers ?? []) !== JSON.stringify(b.markers ?? [])
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface HistoryResult {
  project: VideoProject;
  canUndo: boolean;
  canRedo: boolean;
}

export interface ProjectBundlePayload {
  bundleVersion: number;
  exportedAt: string;
  pluginVersion: string;
  project: VideoProject;
}

export class ProjectStore {
  readonly dataDir: string;
  readonly projectsDir: string;
  readonly ffmpegAvailable: boolean;
  readonly proxyManager: MediaProxyManager;

  private readonly projects = new Map<string, VideoProject>();
  private readonly undoStacks = new Map<string, VideoProject[]>();
  private readonly redoStacks = new Map<string, VideoProject[]>();
  private readonly writeChains = new Map<string, Promise<void>>();
  private activeProjectId: string | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(explicitDataDir?: string) {
    this.dataDir = resolveDataDir(explicitDataDir);
    this.projectsDir = path.join(this.dataDir, "projects");
    this.ffmpegAvailable = detectFfmpegAvailable();
    this.proxyManager = new MediaProxyManager(
      (projectId) => path.join(this.getProjectDir(projectId), "proxies"),
      { ffmpegAvailable: this.ffmpegAvailable },
    );
  }

  getCapabilities(): EditorCapabilities {
    return {
      ffmpegAvailable: this.ffmpegAvailable,
      platform: process.platform,
    };
  }

  getHistoryState(projectId: string): { canUndo: boolean; canRedo: boolean } {
    return {
      canUndo: (this.undoStacks.get(projectId)?.length ?? 0) > 0,
      canRedo: (this.redoStacks.get(projectId)?.length ?? 0) > 0,
    };
  }

  async init(): Promise<void> {
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.loadFromDisk();
    return this.initPromise;
  }

  private async loadFromDisk(): Promise<void> {
    await mkdir(this.projectsDir, { recursive: true });
    // Sweep abandoned scratch files from previous crashed sessions cleanly.
    await rm(path.join(this.dataDir, "tmp"), {
      recursive: true,
      force: true,
    }).catch(() => {});

    let entries: Dirent[] = [];
    try {
      entries = await readdir(this.projectsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const projectDir = path.join(this.projectsDir, entry.name);
      const jsonPath = path.join(projectDir, "project.json");
      let raw: string;
      try {
        raw = await readFile(jsonPath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        console.error(
          `[agy-video-plugin] Could not read ${jsonPath}:`,
          err instanceof Error ? err.message : err,
        );
        continue;
      }

      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          typeof (parsed as Record<string, unknown>).id !== "string"
        ) {
          throw new Error("Missing project id");
        }
        const migrated = migrateProject(parsed);
        let modifiedOnLoad =
          (parsed as Record<string, unknown>).schemaVersion !==
          CURRENT_SCHEMA_VERSION;
        // Backfill missing server-side WAV waveforms cleanly for existing projects.
        for (const asset of migrated.assets) {
          if (
            asset.filePath &&
            !asset.waveform?.length &&
            (asset.mimeType === "audio/wav" ||
              asset.filePath.toLowerCase().endsWith(".wav"))
          ) {
            const peaks = await extractWavWaveformPeaks(asset.filePath, 64);
            if (peaks && peaks.length > 0) {
              asset.waveform = peaks;
              modifiedOnLoad = true;
            }
          }
        }
        this.projects.set(migrated.id, migrated);
        if (modifiedOnLoad) {
          await this.persistProject(migrated).catch(() => {});
        }
      } catch (err) {
        const backupPath = path.join(
          projectDir,
          `project.json.corrupt.${Date.now()}`,
        );
        await copyFile(jsonPath, backupPath).catch(() => {});
        console.error(
          `[agy-video-plugin] Corrupt project.json in ${projectDir}; preserved backup at ${backupPath}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (this.projects.size === 0) {
      const blank = createDefaultProject({
        name: "Untitled Project",
        aspectRatio: "9:16",
        fps: 30,
      });
      this.projects.set(blank.id, blank);
      this.activeProjectId = blank.id;
      await this.persistProject(blank);
    } else {
      const sorted = this.getSortedProjects();
      this.activeProjectId = sorted[0]?.id ?? null;
    }
  }

  private getSortedProjects(): VideoProject[] {
    return Array.from(this.projects.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  private getProjectDir(projectId: string): string {
    const safeId = sanitizePathSegment(projectId, "project");
    return path.join(this.projectsDir, safeId);
  }

  private async persistProject(project: VideoProject): Promise<void> {
    const projectDir = this.getProjectDir(project.id);
    const jsonPath = path.join(projectDir, "project.json");
    const serialized = `${JSON.stringify(project, null, 2)}\n`;

    const prev = this.writeChains.get(project.id) ?? Promise.resolve();
    const nextWrite = prev
      .catch(() => {})
      .then(() => atomicWriteFile(jsonPath, serialized));
    this.writeChains.set(project.id, nextWrite);
    await nextWrite;
  }

  private pushUndoSnapshot(projectId: string, snapshot: VideoProject): void {
    let stack = this.undoStacks.get(projectId);
    if (!stack) {
      stack = [];
      this.undoStacks.set(projectId, stack);
    }
    stack.push(structuredClone(snapshot));
    if (stack.length > MAX_HISTORY_PER_PROJECT) {
      stack.splice(0, stack.length - MAX_HISTORY_PER_PROJECT);
    }
    this.redoStacks.set(projectId, []);
  }

  async listProjects(): Promise<ProjectSummary[]> {
    await this.init();
    return this.getSortedProjects().map((p) => summarizeProject(p));
  }

  async getProject(id: string): Promise<VideoProject | null> {
    await this.init();
    const project = this.projects.get(id);
    return project ? structuredClone(project) : null;
  }

  async setActiveProject(id: string): Promise<VideoProject> {
    await this.init();
    const project = this.projects.get(id);
    if (!project) {
      throw new Error(`Project not found: ${id}`);
    }
    this.activeProjectId = project.id;
    return structuredClone(project);
  }

  async getOrCreateActiveProject(preferredId?: string): Promise<VideoProject> {
    await this.init();
    if (preferredId && this.projects.has(preferredId)) {
      this.activeProjectId = preferredId;
      return structuredClone(this.projects.get(preferredId)!);
    }
    if (this.activeProjectId && this.projects.has(this.activeProjectId)) {
      return structuredClone(this.projects.get(this.activeProjectId)!);
    }
    const sorted = this.getSortedProjects();
    if (sorted.length > 0) {
      this.activeProjectId = sorted[0].id;
      return structuredClone(sorted[0]);
    }

    const blank = createDefaultProject({
      name: "Untitled Project",
      aspectRatio: "9:16",
      fps: 30,
    });
    this.projects.set(blank.id, blank);
    this.activeProjectId = blank.id;
    await this.persistProject(blank);
    return structuredClone(blank);
  }

  async createProject(opts?: {
    name?: string;
    aspectRatio?: AspectRatio;
    fps?: number;
  }): Promise<VideoProject> {
    await this.init();
    const project = createDefaultProject({
      name: opts?.name,
      aspectRatio: opts?.aspectRatio,
      fps: opts?.fps,
    });

    this.projects.set(project.id, project);
    this.activeProjectId = project.id;
    await this.persistProject(project);
    return structuredClone(project);
  }

  async deleteProject(id: string): Promise<void> {
    await this.init();
    if (!this.projects.has(id)) {
      throw new Error(`Project not found: ${id}`);
    }
    this.projects.delete(id);
    this.undoStacks.delete(id);
    this.redoStacks.delete(id);

    const pendingWrite = this.writeChains.get(id);
    if (pendingWrite) {
      await pendingWrite.catch(() => {});
      this.writeChains.delete(id);
    }

    await rm(this.getProjectDir(id), { recursive: true, force: true });

    if (this.activeProjectId === id) {
      const sorted = this.getSortedProjects();
      this.activeProjectId = sorted[0]?.id ?? null;
    }
  }

  async applyOperations(
    projectId: string,
    ops: EditOperation[],
    actor: Extract<FeedActor, "agent" | "user">,
    summary?: string,
  ): Promise<{
    project: VideoProject;
    createdClipIds: string[];
    summary: string;
    canUndo: boolean;
    canRedo: boolean;
  }> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const result = applyEditOperations(current, ops, actor, summary);
    this.pushUndoSnapshot(projectId, current);
    this.projects.set(projectId, result.project);
    this.activeProjectId = projectId;
    await this.persistProject(result.project);

    return {
      project: structuredClone(result.project),
      createdClipIds: result.createdClipIds,
      summary: result.summary,
      ...this.getHistoryState(projectId),
    };
  }

  async saveProject(
    incoming: VideoProject,
    summary?: string,
  ): Promise<HistoryResult> {
    await this.init();
    const existing = this.projects.get(incoming.id);
    if (!existing) {
      throw new Error(`Project not found: ${incoming.id}`);
    }

    const next: VideoProject = structuredClone(incoming);
    const changed = hasTimelineChanged(existing, next);
    if (changed) {
      this.pushUndoSnapshot(existing.id, existing);
    }

    // Preserve server-managed assets/exports so a concurrent save never drops
    // newly imported files or completed export records.
    const mergedAssets = new Map<string, MediaAsset>();
    for (const a of existing.assets) mergedAssets.set(a.id, a);
    for (const a of next.assets) mergedAssets.set(a.id, a);
    next.assets = Array.from(mergedAssets.values());

    const mergedExports = new Map<string, ExportRecord>();
    for (const e of existing.exports) mergedExports.set(e.id, e);
    for (const e of next.exports) mergedExports.set(e.id, e);
    next.exports = Array.from(mergedExports.values());

    const mergedTranscripts = new Map<string, TranscriptRecord>();
    for (const t of existing.transcripts ?? []) mergedTranscripts.set(t.id, t);
    for (const t of next.transcripts ?? []) mergedTranscripts.set(t.id, t);
    next.transcripts = Array.from(mergedTranscripts.values());
    next.markers = Array.isArray(next.markers)
      ? next.markers
      : structuredClone(existing.markers ?? []);
    next.schemaVersion = CURRENT_SCHEMA_VERSION;

    if (next.pendingExport === undefined) {
      next.pendingExport = existing.pendingExport ?? null;
    }

    // Preserve server feed history and append summary when relevant.
    next.feed = structuredClone(existing.feed);
    const trimmedSummary = summary?.trim();
    if (trimmedSummary) {
      appendFeedEvent(next, {
        actor: "user",
        action: "save_project",
        summary: trimmedSummary,
      });
    } else if (changed) {
      appendFeedEvent(next, {
        actor: "user",
        action: "save_project",
        summary: "Updated timeline in Video Studio",
      });
    }

    next.durationSec = recalculateDuration(next);
    next.revision = Math.max(existing.revision, next.revision) + 1;
    next.updatedAt = new Date().toISOString();

    this.projects.set(next.id, next);
    this.activeProjectId = next.id;
    await this.persistProject(next);

    return {
      project: structuredClone(next),
      ...this.getHistoryState(next.id),
    };
  }

  async undo(projectId: string): Promise<HistoryResult> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const undoStack = this.undoStacks.get(projectId);
    const previous = undoStack?.pop();
    if (!previous) {
      return {
        project: structuredClone(current),
        ...this.getHistoryState(projectId),
      };
    }

    let redoStack = this.redoStacks.get(projectId);
    if (!redoStack) {
      redoStack = [];
      this.redoStacks.set(projectId, redoStack);
    }
    redoStack.push(structuredClone(current));
    if (redoStack.length > MAX_HISTORY_PER_PROJECT) {
      redoStack.splice(0, redoStack.length - MAX_HISTORY_PER_PROJECT);
    }

    const restored: VideoProject = {
      ...structuredClone(previous),
      schemaVersion: CURRENT_SCHEMA_VERSION,
      markers: structuredClone(previous.markers ?? []),
      assets: structuredClone(current.assets),
      exports: structuredClone(current.exports),
      transcripts: structuredClone(current.transcripts ?? []),
      pendingExport: current.pendingExport ?? null,
      feed: structuredClone(current.feed),
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    restored.durationSec = recalculateDuration(restored);
    appendFeedEvent(restored, {
      actor: "user",
      action: "undo",
      summary: `Undid edit (restored rev ${previous.revision})`,
    });

    this.projects.set(projectId, restored);
    this.activeProjectId = projectId;
    await this.persistProject(restored);

    return {
      project: structuredClone(restored),
      ...this.getHistoryState(projectId),
    };
  }

  async redo(projectId: string): Promise<HistoryResult> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const redoStack = this.redoStacks.get(projectId);
    const nextSnapshot = redoStack?.pop();
    if (!nextSnapshot) {
      return {
        project: structuredClone(current),
        ...this.getHistoryState(projectId),
      };
    }

    let undoStack = this.undoStacks.get(projectId);
    if (!undoStack) {
      undoStack = [];
      this.undoStacks.set(projectId, undoStack);
    }
    undoStack.push(structuredClone(current));
    if (undoStack.length > MAX_HISTORY_PER_PROJECT) {
      undoStack.splice(0, undoStack.length - MAX_HISTORY_PER_PROJECT);
    }

    const restored: VideoProject = {
      ...structuredClone(nextSnapshot),
      schemaVersion: CURRENT_SCHEMA_VERSION,
      markers: structuredClone(nextSnapshot.markers ?? []),
      assets: structuredClone(current.assets),
      exports: structuredClone(current.exports),
      transcripts: structuredClone(current.transcripts ?? []),
      pendingExport: current.pendingExport ?? null,
      feed: structuredClone(current.feed),
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    restored.durationSec = recalculateDuration(restored);
    appendFeedEvent(restored, {
      actor: "user",
      action: "redo",
      summary: `Redid edit (restored rev ${nextSnapshot.revision})`,
    });

    this.projects.set(projectId, restored);
    this.activeProjectId = projectId;
    await this.persistProject(restored);

    return {
      project: structuredClone(restored),
      ...this.getHistoryState(projectId),
    };
  }

  async scanDirectoryForMedia(
    dirPath: string,
    maxDepth = 3,
    maxFiles = 100,
  ): Promise<ProbedMediaInfo[]> {
    const rootDir = path.resolve(dirPath);
    const boundedDepth = Math.max(0, Math.min(8, Math.floor(maxDepth)));
    const boundedFiles = Math.max(1, Math.min(500, Math.floor(maxFiles)));
    const results: ProbedMediaInfo[] = [];

    const walk = async (currentDir: string, depth: number): Promise<void> => {
      if (results.length >= boundedFiles) return;
      let entries: Dirent[];
      try {
        entries = await readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (results.length >= boundedFiles) return;
        if (entry.isSymbolicLink()) continue;

        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          if (
            depth < boundedDepth &&
            !entry.name.startsWith(".") &&
            !IGNORED_SCAN_DIRS.has(entry.name)
          ) {
            await walk(fullPath, depth + 1);
          }
          continue;
        }

        if (!entry.isFile() || !isSupportedMediaFile(fullPath)) {
          continue;
        }

        try {
          const info = await probeMediaFile(fullPath);
          results.push(info);
        } catch {
          // Skip unreadable files cleanly.
        }
      }
    };

    await walk(rootDir, 0);
    return results;
  }

  async importLocalFiles(
    projectId: string,
    filePaths: string[],
    opts?: { actor?: Extract<FeedActor, "agent" | "user">; source?: MediaAssetSource },
  ): Promise<{
    imported: MediaAsset[];
    skipped: Array<{ filePath: string; reason: string }>;
    project: VideoProject;
  }> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const next = structuredClone(current);
    const existingByPath = new Map<string, MediaAsset>();
    for (const asset of next.assets) {
      if (asset.filePath) {
        existingByPath.set(path.resolve(asset.filePath), asset);
      }
    }

    const imported: MediaAsset[] = [];
    const skipped: Array<{ filePath: string; reason: string }> = [];
    const now = new Date().toISOString();
    const source: MediaAssetSource = opts?.source ?? "imported";
    const actor = opts?.actor ?? "agent";
    let addedCount = 0;

    for (const rawPath of filePaths) {
      const resolved = path.resolve(rawPath);
      if (!isSupportedMediaFile(resolved)) {
        skipped.push({ filePath: resolved, reason: "Unsupported media extension" });
        continue;
      }

      const already = existingByPath.get(resolved);
      if (already) {
        imported.push(already);
        continue;
      }

      try {
        const info = await probeMediaFile(resolved);
        const waveform =
          info.mimeType === "audio/wav"
            ? await extractWavWaveformPeaks(resolved, 64)
            : undefined;
        const asset: MediaAsset = {
          id: createId("asset"),
          name: info.name,
          kind: info.kind,
          mimeType: info.mimeType,
          filePath: info.filePath,
          sizeBytes: info.sizeBytes,
          durationSec: info.durationSec,
          ...(info.width !== undefined ? { width: info.width } : {}),
          ...(info.height !== undefined ? { height: info.height } : {}),
          ...(info.hasAudio !== undefined ? { hasAudio: info.hasAudio } : {}),
          ...(waveform && waveform.length > 0 ? { waveform } : {}),
          createdAt: now,
          source,
        };
        next.assets.push(asset);
        existingByPath.set(resolved, asset);
        imported.push(asset);
        addedCount += 1;
      } catch (err) {
        skipped.push({
          filePath: resolved,
          reason: err instanceof Error ? err.message : "Failed to inspect file",
        });
      }
    }

    if (addedCount > 0) {
      next.revision = current.revision + 1;
      next.updatedAt = now;
      appendFeedEvent(next, {
        actor,
        action: "import_media",
        summary: `Imported ${addedCount} media file${addedCount === 1 ? "" : "s"} (${imported
          .slice(-addedCount)
          .map((a) => a.name)
          .slice(0, 3)
          .join(", ")}${addedCount > 3 ? ", …" : ""})`,
      });
      this.projects.set(projectId, next);
      this.activeProjectId = projectId;
      await this.persistProject(next);

      // Warm browser compatibility proxies asynchronously for newly imported large video files.
      for (const asset of imported.slice(-addedCount)) {
        if (
          asset.kind === "video" &&
          asset.filePath &&
          (asset.sizeBytes ?? 0) >= 64 * 1024
        ) {
          this.proxyManager.warmInBackground({
            projectId,
            assetId: asset.id,
            filePath: asset.filePath,
            mimeType: asset.mimeType,
            fileName: asset.name,
          });
        }
      }
    }

    return {
      imported: structuredClone(imported),
      skipped,
      project: structuredClone(addedCount > 0 ? next : current),
    };
  }

  async saveUploadedAsset(opts: {
    projectId: string;
    fileName: string;
    mimeType: string;
    data: Buffer;
  }): Promise<{ asset: MediaAsset; project: VideoProject }> {
    await this.init();
    const current = this.projects.get(opts.projectId);
    if (!current) {
      throw new Error(`Project not found: ${opts.projectId}`);
    }

    const assetId = createId("asset");
    const safeName = sanitizeFileName(opts.fileName, "upload.bin");
    const mediaDir = path.join(this.getProjectDir(current.id), "media");
    await mkdir(mediaDir, { recursive: true });
    const destPath = path.join(mediaDir, `${assetId}-${safeName}`);
    await writeFile(destPath, opts.data);

    let kind = inferKindFromMime(opts.mimeType);
    let mimeType = opts.mimeType || "application/octet-stream";
    let durationSec = kind === "image" ? 5 : 10;
    let width: number | undefined;
    let height: number | undefined;
    let hasAudio: boolean | undefined =
      kind === "audio" ? true : kind === "image" ? false : undefined;

    try {
      const probed = await probeMediaFile(destPath);
      if (isSupportedMediaFile(destPath)) {
        kind = probed.kind;
        if (probed.mimeType && probed.mimeType !== "application/octet-stream") {
          mimeType = probed.mimeType;
        }
      }
      durationSec = probed.durationSec;
      width = probed.width;
      height = probed.height;
      hasAudio = probed.hasAudio;
    } catch {
      // Keep MIME-inferred defaults.
    }

    const waveform =
      mimeType === "audio/wav" || safeName.toLowerCase().endsWith(".wav")
        ? await extractWavWaveformPeaks(destPath, 64)
        : undefined;

    const now = new Date().toISOString();
    const asset: MediaAsset = {
      id: assetId,
      name: safeName,
      kind,
      mimeType,
      filePath: destPath,
      sizeBytes: opts.data.length,
      durationSec,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(hasAudio !== undefined ? { hasAudio } : {}),
      ...(waveform && waveform.length > 0 ? { waveform } : {}),
      createdAt: now,
      source: "uploaded",
    };

    const next = structuredClone(current);
    next.assets.push(asset);
    next.revision = current.revision + 1;
    next.updatedAt = now;
    appendFeedEvent(next, {
      actor: "user",
      action: "upload_media",
      summary: `Uploaded ${kind} "${safeName}" (${formatBytes(opts.data.length)})`,
    });

    this.projects.set(current.id, next);
    this.activeProjectId = current.id;
    await this.persistProject(next);

    if (asset.kind === "video" && opts.data.length >= 64 * 1024) {
      this.proxyManager.warmInBackground({
        projectId: current.id,
        assetId: asset.id,
        filePath: destPath,
        mimeType: asset.mimeType,
        fileName: asset.name,
      });
    }

    return {
      asset: structuredClone(asset),
      project: structuredClone(next),
    };
  }

  async updateAssetMetadata(
    projectId: string,
    assetId: string,
    patch: Partial<
      Pick<
        MediaAsset,
        | "durationSec"
        | "width"
        | "height"
        | "hasAudio"
        | "thumbnailDataUrl"
        | "waveform"
      >
    >,
  ): Promise<{ asset: MediaAsset; project: VideoProject }> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const next = structuredClone(current);
    const asset = next.assets.find((a) => a.id === assetId);
    if (!asset) {
      throw new Error(`Asset not found: ${assetId}`);
    }

    if (
      patch.durationSec !== undefined &&
      Number.isFinite(patch.durationSec) &&
      patch.durationSec > 0
    ) {
      asset.durationSec = Math.round(patch.durationSec * 1000) / 1000;
    }
    if (
      patch.width !== undefined &&
      Number.isFinite(patch.width) &&
      patch.width > 0
    ) {
      asset.width = Math.round(patch.width);
    }
    if (
      patch.height !== undefined &&
      Number.isFinite(patch.height) &&
      patch.height > 0
    ) {
      asset.height = Math.round(patch.height);
    }
    if (patch.hasAudio !== undefined) {
      asset.hasAudio = Boolean(patch.hasAudio);
    }
    if (
      typeof patch.thumbnailDataUrl === "string" &&
      patch.thumbnailDataUrl.startsWith("data:image/") &&
      patch.thumbnailDataUrl.length <= MAX_THUMBNAIL_DATA_URL_LEN
    ) {
      asset.thumbnailDataUrl = patch.thumbnailDataUrl;
    }
    if (Array.isArray(patch.waveform)) {
      asset.waveform = patch.waveform
        .slice(0, MAX_WAVEFORM_SAMPLES)
        .map((v) =>
          Number.isFinite(v) ? Math.max(0, Math.min(1, Number(v))) : 0,
        );
    }

    next.updatedAt = new Date().toISOString();
    this.projects.set(projectId, next);
    await this.persistProject(next);

    return {
      asset: structuredClone(asset),
      project: structuredClone(next),
    };
  }

  async saveExportedFile(opts: {
    projectId: string;
    fileName: string;
    format: ExportFormat;
    width: number;
    height: number;
    fps: number;
    durationSec: number;
    outputPath?: string;
    data: Buffer;
  }): Promise<{ exportRecord: ExportRecord; project: VideoProject }> {
    await this.init();
    const current = this.projects.get(opts.projectId);
    if (!current) {
      throw new Error(`Project not found: ${opts.projectId}`);
    }

    const exportId = createId("exp");
    const expectedExt = `.${opts.format}`;
    let safeName = sanitizeFileName(opts.fileName, `export${expectedExt}`);
    if (!safeName.toLowerCase().endsWith(expectedExt)) {
      safeName = `${safeName}${expectedExt}`;
    }

    let destPath: string;
    if (opts.outputPath?.trim()) {
      const resolvedOut = path.resolve(opts.outputPath.trim());
      let isExistingDir = false;
      try {
        const s = await stat(resolvedOut);
        isExistingDir = s.isDirectory();
      } catch {
        isExistingDir = false;
      }
      if (isExistingDir || /[\\/]$/.test(opts.outputPath.trim())) {
        await mkdir(resolvedOut, { recursive: true });
        destPath = path.join(resolvedOut, safeName);
      } else {
        await mkdir(path.dirname(resolvedOut), { recursive: true });
        destPath = resolvedOut;
      }
    } else {
      const exportsDir = path.join(this.getProjectDir(current.id), "exports");
      await mkdir(exportsDir, { recursive: true });
      destPath = path.join(exportsDir, `${exportId}-${safeName}`);
    }

    await atomicWriteFile(destPath, opts.data);

    const now = new Date().toISOString();
    const exportRecord: ExportRecord = {
      id: exportId,
      projectId: current.id,
      fileName: path.basename(destPath),
      filePath: destPath,
      format: opts.format,
      width: Math.round(opts.width),
      height: Math.round(opts.height),
      fps: Math.round(opts.fps),
      durationSec: Math.round(opts.durationSec * 1000) / 1000,
      sizeBytes: opts.data.length,
      createdAt: now,
      status: "completed",
    };

    const next = structuredClone(current);
    next.exports.push(exportRecord);
    next.pendingExport = null;
    next.revision = current.revision + 1;
    next.updatedAt = now;
    appendFeedEvent(next, {
      actor: current.pendingExport?.requestedBy ?? "user",
      action: "export_completed",
      summary: `Exported ${exportRecord.format.toUpperCase()} (${exportRecord.width}×${exportRecord.height} @ ${exportRecord.fps}fps, ${formatBytes(exportRecord.sizeBytes)}) → ${exportRecord.fileName}`,
    });

    this.projects.set(current.id, next);
    this.activeProjectId = current.id;
    await this.persistProject(next);

    return {
      exportRecord: structuredClone(exportRecord),
      project: structuredClone(next),
    };
  }

  async setPendingExport(
    projectId: string,
    opts: {
      format?: ExportFormat;
      quality?: ExportQuality;
      outputPath?: string;
      requestedBy?: "agent" | "user";
    },
  ): Promise<{ exportRequest: ExportRequest; project: VideoProject }> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const now = new Date().toISOString();
    const exportRequest: ExportRequest = {
      id: createId("expreq"),
      projectId: current.id,
      format: opts.format ?? "mp4",
      quality: opts.quality ?? "standard",
      ...(opts.outputPath?.trim()
        ? { outputPath: opts.outputPath.trim() }
        : {}),
      requestedAt: now,
      requestedBy: opts.requestedBy ?? "agent",
    };

    const next = structuredClone(current);
    next.pendingExport = exportRequest;
    next.revision = current.revision + 1;
    next.updatedAt = now;
    appendFeedEvent(next, {
      actor: exportRequest.requestedBy,
      action: "request_export",
      summary: `Requested ${exportRequest.quality} ${exportRequest.format.toUpperCase()} export${exportRequest.outputPath ? ` to ${exportRequest.outputPath}` : ""}`,
    });

    this.projects.set(current.id, next);
    this.activeProjectId = current.id;
    await this.persistProject(next);

    return {
      exportRequest: structuredClone(exportRequest),
      project: structuredClone(next),
    };
  }

  async clearPendingExport(
    projectId: string,
    reqId?: string,
    error?: string,
  ): Promise<VideoProject> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    if (
      reqId &&
      current.pendingExport &&
      current.pendingExport.id !== reqId
    ) {
      return structuredClone(current);
    }

    const next = structuredClone(current);
    next.pendingExport = null;
    next.revision = current.revision + 1;
    next.updatedAt = new Date().toISOString();

    if (error?.trim()) {
      appendFeedEvent(next, {
        actor: "system",
        action: "export_failed",
        summary: `Export failed: ${error.trim()}`,
      });
    }

    this.projects.set(current.id, next);
    await this.persistProject(next);
    return structuredClone(next);
  }

  async resolveAssetPath(
    projectId: string,
    assetId: string,
  ): Promise<{ filePath: string; mimeType: string; fileName: string } | null> {
    await this.init();
    const project = this.projects.get(projectId);
    if (!project) return null;
    const asset = project.assets.find((a) => a.id === assetId);
    if (!asset?.filePath) return null;
    const resolved = await this.proxyManager.resolveForBrowser({
      projectId,
      assetId: asset.id,
      filePath: asset.filePath,
      mimeType: asset.mimeType,
      fileName: asset.name,
    });
    return {
      filePath: resolved.filePath,
      mimeType: resolved.mimeType,
      fileName: resolved.fileName,
    };
  }

  async resolveExportPath(
    projectId: string,
    exportId: string,
  ): Promise<{ filePath: string; mimeType: string; fileName: string } | null> {
    await this.init();
    const project = this.projects.get(projectId);
    if (!project) return null;
    const record = project.exports.find((e) => e.id === exportId);
    if (!record?.filePath) return null;
    return {
      filePath: record.filePath,
      mimeType: record.format === "webm" ? "video/webm" : "video/mp4",
      fileName: record.fileName,
    };
  }

  async addTranscript(
    projectId: string,
    transcript: TranscriptRecord,
    actor: Extract<FeedActor, "agent" | "user"> = "user",
  ): Promise<{ transcript: TranscriptRecord; project: VideoProject }> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const normalized: TranscriptRecord = {
      ...structuredClone(transcript),
      id: transcript.id || createId("tr"),
      projectId: current.id,
      createdAt: transcript.createdAt || new Date().toISOString(),
    };

    const next = structuredClone(current);
    next.transcripts = Array.isArray(next.transcripts) ? next.transcripts : [];
    const existingIdx = next.transcripts.findIndex(
      (t) => t.id === normalized.id,
    );
    if (existingIdx >= 0) {
      next.transcripts[existingIdx] = normalized;
    } else {
      next.transcripts.push(normalized);
    }

    next.revision = current.revision + 1;
    next.updatedAt = new Date().toISOString();
    appendFeedEvent(next, {
      actor,
      action: "transcribe_media",
      summary: `Transcribed "${normalized.sourceName}" (${normalized.segments.length} segments via ${normalized.backend})`,
    });

    this.projects.set(current.id, next);
    this.activeProjectId = current.id;
    await this.persistProject(next);

    return {
      transcript: structuredClone(normalized),
      project: structuredClone(next),
    };
  }

  async updateTranscript(
    projectId: string,
    transcriptId: string,
    segments: TranscriptSegment[],
  ): Promise<{ transcript: TranscriptRecord; project: VideoProject }> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const next = structuredClone(current);
    next.transcripts = Array.isArray(next.transcripts) ? next.transcripts : [];
    const target = next.transcripts.find((t) => t.id === transcriptId);
    if (!target) {
      throw new Error(`Transcript not found: ${transcriptId}`);
    }

    target.segments = structuredClone(segments);
    target.text = target.segments
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join(" ")
      .trim();
    let maxEnd = target.durationSec;
    for (const seg of target.segments) {
      if (seg.endSec > maxEnd) maxEnd = seg.endSec;
    }
    target.durationSec = Math.round(maxEnd * 1000) / 1000;

    next.revision = current.revision + 1;
    next.updatedAt = new Date().toISOString();
    appendFeedEvent(next, {
      actor: "user",
      action: "update_transcript",
      summary: `Edited transcript "${target.sourceName}" (${target.segments.length} segments)`,
    });

    this.projects.set(current.id, next);
    this.activeProjectId = current.id;
    await this.persistProject(next);

    return {
      transcript: structuredClone(target),
      project: structuredClone(next),
    };
  }

  async deleteTranscript(
    projectId: string,
    transcriptId: string,
  ): Promise<VideoProject> {
    await this.init();
    const current = this.projects.get(projectId);
    if (!current) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const next = structuredClone(current);
    const before = (next.transcripts ?? []).length;
    next.transcripts = (next.transcripts ?? []).filter(
      (t) => t.id !== transcriptId,
    );
    if (next.transcripts.length === before) {
      throw new Error(`Transcript not found: ${transcriptId}`);
    }

    next.revision = current.revision + 1;
    next.updatedAt = new Date().toISOString();
    appendFeedEvent(next, {
      actor: "user",
      action: "delete_transcript",
      summary: `Deleted transcript ${transcriptId}`,
    });

    this.projects.set(current.id, next);
    await this.persistProject(next);
    return structuredClone(next);
  }

  async exportProjectBundle(projectId: string): Promise<ProjectBundlePayload> {
    await this.init();
    const project = this.projects.get(projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
    return {
      bundleVersion: CURRENT_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      pluginVersion: "0.1.0",
      project: structuredClone(project),
    };
  }

  async importProjectBundle(raw: unknown): Promise<VideoProject> {
    await this.init();
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error("Invalid project bundle JSON");
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid project bundle payload");
    }

    const container = parsed as Record<string, unknown>;
    const rawProject =
      container.project && typeof container.project === "object"
        ? container.project
        : container;

    const migrated = migrateProject(rawProject);
    if (this.projects.has(migrated.id)) {
      migrated.id = createId("proj");
      migrated.name = `${migrated.name} (Imported)`;
    }
    migrated.pendingExport = null;
    migrated.updatedAt = new Date().toISOString();
    appendFeedEvent(migrated, {
      actor: "user",
      action: "import_project_bundle",
      summary: `Imported portable project "${migrated.name}"`,
    });

    this.projects.set(migrated.id, migrated);
    this.activeProjectId = migrated.id;
    await this.persistProject(migrated);
    return structuredClone(migrated);
  }
}
