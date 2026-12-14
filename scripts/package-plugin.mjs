#!/usr/bin/env node
/**
 * Cross-platform, zero-dependency Antigravity plugin packager for Video Studio.
 *
 * Stages a minimal runtime bundle under `release/<name>/` and builds a standard
 * cross-platform `.zip` archive (`release/<name>-v<version>.zip`) plus a
 * SHA-256 checksum file using only Node.js built-ins (macOS, Windows, Linux).
 *
 * Usage:
 *   node scripts/package-plugin.mjs [--skip-validate] [--out-dir <dir>]
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const MAX_HTML_BYTES = 10 * 1024 * 1024; // Antigravity MCP App UI resource limit (10 MiB)

/**
 * Exact runtime files shipped in the portable release bundle.
 * Excludes dev-only files (AGENTS.md, ui/, server/, shared/, docs/, node_modules/)
 * so the release bundle stays tiny and passes `agy plugin validate --strict` with 0 warnings.
 */
const RUNTIME_FILES = [
  { relPath: "plugin.json", mode: 0o644 },
  { relPath: "mcp_config.json", mode: 0o644 },
  { relPath: "README.md", mode: 0o644 },
  { relPath: "assets/logo.svg", mode: 0o644 },
  { relPath: "skills/video-editor/SKILL.md", mode: 0o644 },
  { relPath: "dist/index.html", mode: 0o644, buildArtifact: true },
  { relPath: "scripts/server.mjs", mode: 0o755, buildArtifact: true },
];

// --- Pure-Node IEEE 802.3 CRC-32 & Standard ZIP Writer (APPNOTE 6.3 / Info-ZIP POSIX) ---

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * @param {Buffer} buf
 * @returns {number}
 */
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Convert a Date to MS-DOS packed time & date fields (UTC).
 * @param {Date} date
 * @returns {{ dosTime: number, dosDate: number }}
 */
function toDosDateTime(date) {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build a standard ZIP buffer from a list of entries.
 *
 * @param {Array<{
 *   zipPath: string,
 *   data?: Buffer,
 *   isDirectory?: boolean,
 *   mode?: number,
 *   mtime?: Date,
 * }>} entries
 * @returns {Buffer}
 */
function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const normalizedPath = entry.zipPath.replace(/\\/g, "/");
    const nameBuf = Buffer.from(normalizedPath, "utf8");
    const mtime = entry.mtime ?? new Date();
    const { dosTime, dosDate } = toDosDateTime(mtime);
    const isDir = Boolean(entry.isDirectory);
    const rawData = isDir ? Buffer.alloc(0) : entry.data ?? Buffer.alloc(0);

    let payload = rawData;
    let method = 0; // STORE
    if (!isDir && rawData.length > 0) {
      const deflated = deflateRawSync(rawData, { level: 9 });
      if (deflated.length < rawData.length) {
        payload = deflated;
        method = 8; // DEFLATE
      }
    }

    const checksum = isDir ? 0 : crc32(rawData);
    const flags = 0x0800; // UTF-8 filename encoding (General Purpose Bit 11)
    const versionNeeded = 20; // ZIP 2.0 (DEFLATE + directories)
    const versionMadeBy = (3 << 8) | 20; // 3 = UNIX (honors POSIX mode bits), 20 = 2.0

    const posixMode = isDir ? 0o040755 : 0o100000 | ((entry.mode ?? 0o644) & 0o777);
    const dosAttrs = isDir ? 0x10 : 0x00;
    const externalAttrs = (((posixMode << 16) | dosAttrs) >>> 0);

    // Local File Header (30 bytes + name + payload)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(versionNeeded, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, payload);

    // Central Directory File Header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(versionMadeBy, 4);
    centralHeader.writeUInt16LE(versionNeeded, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(externalAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

// --- Helpers ---

function parseArgs(argv) {
  let skipValidate = false;
  let outDir = path.join(REPO_ROOT, "release");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--skip-validate") {
      skipValidate = true;
    } else if (arg === "--out-dir") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--out-dir requires a directory path");
      }
      outDir = path.resolve(process.cwd(), next);
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "Usage: node scripts/package-plugin.mjs [options]",
          "",
          "Options:",
          "  --skip-validate    Skip running `agy plugin validate --strict` (useful in CI)",
          "  --out-dir <dir>    Output directory (default: ./release)",
          "  -h, --help         Show this help",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { skipValidate, outDir };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function runAgyValidateStrict(targetPath) {
  const result = spawnSync("agy", ["plugin", "validate", "--strict", targetPath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    shell: process.platform === "win32",
  });

  if (result.error) {
    if (/** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
      return { available: false, ok: true, output: "" };
    }
    return { available: true, ok: false, output: result.error.message };
  }

  const combined = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  return { available: true, ok: result.status === 0, output: combined };
}

async function main() {
  const { skipValidate, outDir } = parseArgs(process.argv.slice(2));

  // 1. Read plugin.json manifest
  const manifestPath = path.join(REPO_ROOT, "plugin.json");
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch (err) {
    console.error(`Error: failed to read plugin.json at ${manifestPath}: ${err.message}`);
    process.exit(1);
  }

  const pluginName = typeof manifest.name === "string" ? manifest.name.trim() : "";
  const pluginVersion = typeof manifest.version === "string" ? manifest.version.trim() : "";
  if (!pluginName || !pluginVersion) {
    console.error('Error: plugin.json must declare non-empty "name" and "version" fields.');
    process.exit(1);
  }

  // 2. Verify all runtime files (especially built dist/index.html & scripts/server.mjs) exist
  const missingBuildArtifacts = [];
  const missingFiles = [];
  const resolvedFiles = [];

  for (const spec of RUNTIME_FILES) {
    const srcPath = path.join(REPO_ROOT, ...spec.relPath.split("/"));
    try {
      const stat = await fs.stat(srcPath);
      if (!stat.isFile()) {
        missingFiles.push(spec.relPath);
        continue;
      }
      resolvedFiles.push({ ...spec, srcPath, stat });
    } catch {
      if (spec.buildArtifact) {
        missingBuildArtifacts.push(spec.relPath);
      } else {
        missingFiles.push(spec.relPath);
      }
    }
  }

  if (missingBuildArtifacts.length > 0) {
    console.error(
      `Error: missing build artifact(s): ${missingBuildArtifacts.join(", ")}.\n` +
        `Run \`npm run build\` first, then re-run \`node scripts/package-plugin.mjs\`.`,
    );
    process.exit(1);
  }

  if (missingFiles.length > 0) {
    console.error(`Error: missing required plugin file(s): ${missingFiles.join(", ")}.`);
    process.exit(1);
  }

  // Verify built artifacts are non-empty and single-file UI stays under Antigravity's 10 MiB cap
  for (const file of resolvedFiles) {
    if (file.buildArtifact && file.stat.size === 0) {
      console.error(`Error: ${file.relPath} is empty. Run \`npm run build\` first.`);
      process.exit(1);
    }
  }

  const htmlEntry = resolvedFiles.find((f) => f.relPath === "dist/index.html");
  if (htmlEntry && htmlEntry.stat.size >= MAX_HTML_BYTES) {
    console.error(
      `Error: dist/index.html is ${formatBytes(htmlEntry.stat.size)}, which meets or exceeds Antigravity's 10 MiB MCP App resource limit.`,
    );
    process.exit(1);
  }

  // 3. Stage clean runtime directory under release/<name>/
  const stagedDir = path.join(outDir, pluginName);
  const zipFileName = `${pluginName}-v${pluginVersion}.zip`;
  const zipPath = path.join(outDir, zipFileName);
  const shaPath = `${zipPath}.sha256`;

  await fs.mkdir(outDir, { recursive: true });
  await fs.rm(stagedDir, { recursive: true, force: true });
  await fs.mkdir(stagedDir, { recursive: true });

  const fixedEpochEnv = process.env.SOURCE_DATE_EPOCH;
  const fixedDate =
    fixedEpochEnv && /^\d+$/.test(fixedEpochEnv) ? new Date(Number(fixedEpochEnv) * 1000) : null;
  const maxFileMtime = resolvedFiles.reduce(
    (latest, f) => (f.stat.mtimeMs > latest.getTime() ? f.stat.mtime : latest),
    new Date(0),
  );
  const dirMtime = fixedDate ?? (maxFileMtime.getTime() > 0 ? maxFileMtime : new Date());

  /** @type {Set<string>} */
  const zipDirs = new Set([`${pluginName}/`]);
  /** @type {Array<{ zipPath: string, data?: Buffer, isDirectory?: boolean, mode?: number, mtime?: Date }>} */
  const zipEntries = [];

  let totalUnpackedBytes = 0;

  for (const file of resolvedFiles) {
    const destPath = path.join(stagedDir, ...file.relPath.split("/"));
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    const data = await fs.readFile(file.srcPath);
    await fs.writeFile(destPath, data);
    if (process.platform !== "win32") {
      await fs.chmod(destPath, file.mode);
    }

    totalUnpackedBytes += data.length;

    // Collect parent directories inside the ZIP archive
    const segments = file.relPath.split("/");
    let dirPrefix = `${pluginName}/`;
    for (let i = 0; i < segments.length - 1; i++) {
      dirPrefix += `${segments[i]}/`;
      zipDirs.add(dirPrefix);
    }

    zipEntries.push({
      zipPath: `${pluginName}/${file.relPath}`,
      data,
      isDirectory: false,
      mode: file.mode,
      mtime: fixedDate ?? file.stat.mtime,
    });
  }

  // Prepend explicit directory entries in sorted order so every unzipper creates clean folders
  const sortedDirEntries = [...zipDirs].sort().map((dirPath) => ({
    zipPath: dirPath,
    isDirectory: true,
    mode: 0o755,
    mtime: dirMtime,
  }));

  const zipBuffer = createZipBuffer([...sortedDirEntries, ...zipEntries]);
  await fs.writeFile(zipPath, zipBuffer);

  // 4. Write SHA-256 checksum file (GNU/BSD standard format: "<hash>  <filename>\n")
  const sha256 = createHash("sha256").update(zipBuffer).digest("hex");
  await fs.writeFile(shaPath, `${sha256}  ${zipFileName}\n`, "utf8");

  // 5. Print summary
  const relStaged = path.relative(REPO_ROOT, stagedDir) || stagedDir;
  const relZip = path.relative(REPO_ROOT, zipPath) || zipPath;
  const relSha = path.relative(REPO_ROOT, shaPath) || shaPath;
  const ratioPct = totalUnpackedBytes > 0 ? ((zipBuffer.length / totalUnpackedBytes) * 100).toFixed(1) : "0.0";
  const htmlPct = htmlEntry ? ((htmlEntry.stat.size / MAX_HTML_BYTES) * 100).toFixed(1) : "0.0";

  console.log(`\nPackaged ${manifest.displayName ?? pluginName} (${pluginName} v${pluginVersion})`);
  console.log("─".repeat(64));
  for (const file of resolvedFiles) {
    const modeStr = file.mode.toString(8).padStart(4, "0");
    console.log(`  ${modeStr}  ${file.relPath.padEnd(32)} ${formatBytes(file.stat.size).padStart(10)}`);
  }
  console.log("─".repeat(64));
  console.log(`  Unpacked size : ${formatBytes(totalUnpackedBytes)} (${totalUnpackedBytes.toLocaleString("en-US")} bytes)`);
  console.log(`  Zipped size   : ${formatBytes(zipBuffer.length)} (${zipBuffer.length.toLocaleString("en-US")} bytes, ${ratioPct}% of unpacked)`);
  console.log(`  UI HTML cap   : ${formatBytes(htmlEntry?.stat.size ?? 0)} / 10.00 MiB (${htmlPct}%)`);
  console.log(`  SHA-256       : ${sha256}`);
  console.log(`  Staged dir    : ${relStaged}`);
  console.log(`  Zip archive   : ${relZip}`);
  console.log(`  Checksum file : ${relSha}\n`);

  // 6. Optional strict validation with `agy plugin validate --strict`
  if (skipValidate) {
    console.log("Skipping `agy plugin validate --strict` (--skip-validate).");
    return;
  }

  const dirCheck = runAgyValidateStrict(stagedDir);
  if (!dirCheck.available) {
    console.log("Note: `agy` CLI not found on PATH; skipping `agy plugin validate --strict` (pass --skip-validate in CI).");
    return;
  }

  if (!dirCheck.ok) {
    console.error(`Error: \`agy plugin validate --strict ${relStaged}\` failed:\n${dirCheck.output}`);
    process.exit(1);
  }
  console.log(`✔ agy plugin validate --strict ${relStaged}`);

  const zipCheck = runAgyValidateStrict(zipPath);
  if (!zipCheck.ok) {
    console.error(`Error: \`agy plugin validate --strict ${relZip}\` failed:\n${zipCheck.output}`);
    process.exit(1);
  }
  console.log(`✔ agy plugin validate --strict ${relZip}`);
}

main().catch((err) => {
  console.error(`Packaging failed: ${err?.stack || err}`);
  process.exit(1);
});
