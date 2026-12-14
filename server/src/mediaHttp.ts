import crypto from "node:crypto";
import fs from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { URL } from "node:url";

export interface TranscribeUploadOpts {
  projectId: string;
  assetId?: string;
  clipId?: string;
  sourceName: string;
  backend?: string;
  modelId?: string;
  language?: string;
  autoGenerateCaptions?: boolean;
  captionPreset?: string;
  captionAnimation?: string;
  maxWordsPerCaption?: number;
  wavData?: Buffer;
  mimeType: string;
}

export interface MediaHttpCallbacks {
  resolveAssetPath: (
    projectId: string,
    assetId: string,
  ) => Promise<{ filePath: string; mimeType: string; fileName: string } | null>;
  saveUploadedAsset: (opts: {
    projectId: string;
    fileName: string;
    mimeType: string;
    data: Buffer;
  }) => Promise<unknown>;
  saveExportedFile: (opts: {
    projectId: string;
    fileName: string;
    format: "mp4" | "webm";
    width: number;
    height: number;
    fps: number;
    durationSec: number;
    outputPath?: string;
    data: Buffer;
  }) => Promise<unknown>;
  resolveExportPath: (
    projectId: string,
    exportId: string,
  ) => Promise<{ filePath: string; mimeType: string; fileName: string } | null>;
  transcribeUploadedAudio?: (opts: TranscribeUploadOpts) => Promise<unknown>;
  exportProjectBundle?: (
    projectId: string,
  ) => Promise<{ fileName: string; bundle: unknown } | null>;
}

export interface MediaHttpServer {
  origin: string;
  port: number;
  token: string;
  broadcast: (event: string, payload: unknown) => void;
  close: () => Promise<void>;
}

interface ExportMeta {
  fileName: string;
  format: "mp4" | "webm";
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  outputPath?: string;
}

interface TranscribeMetaHeader {
  assetId?: string;
  clipId?: string;
  sourceName: string;
  backend?: string;
  modelId?: string;
  language?: string;
  autoGenerateCaptions?: boolean;
  captionPreset?: string;
  captionAnimation?: string;
  maxWordsPerCaption?: number;
}

type ByteRangeResult =
  | { kind: "none" }
  | { kind: "range"; start: number; end: number }
  | { kind: "unsatisfiable" };

const MAX_BODY_BYTES = 512 * 1024 * 1024; // 512 MiB
const MAX_TRANSCRIBE_BODY_BYTES = 256 * 1024 * 1024; // 256 MiB
const SSE_HEARTBEAT_INTERVAL_MS = 25_000;
const WINDOWS_RESERVED_BASENAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Range, X-Plugin-Token, X-File-Name, X-Project-Id, X-Export-Meta, X-Transcribe-Meta",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition",
  "Access-Control-Allow-Private-Network": "true",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

class HttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
  }
}

function getSingleHeader(
  req: http.IncomingMessage,
  name: string,
): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0];
  }
  return undefined;
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function sanitizeFileName(raw: string | undefined, fallback: string): string {
  if (!raw) {
    return fallback;
  }

  // Normalize Windows backslashes to forward slashes before taking basename so
  // POSIX hosts strip Windows-style directory prefixes too.
  const normalized = raw.replace(/\\/g, "/");
  let base = path.posix.basename(normalized);
  base = path.basename(base);

  // Strip ASCII control characters and cross-platform forbidden filename chars.
  base = base
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .trim();

  // Remove leading/trailing dots and spaces (prevents ".", "..", and Windows trailing-dot issues).
  base = base.replace(/^[.\s]+|[.\s]+$/g, "");

  if (!base) {
    return fallback;
  }

  // Guard against Windows reserved device names (e.g. CON, NUL.mp4).
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  if (WINDOWS_RESERVED_BASENAMES.test(stem)) {
    base = `_${base}`;
  }

  // Bound filename length while preserving extension.
  if (base.length > 200) {
    const safeExt = ext.length <= 20 ? ext : "";
    const maxStemLen = 200 - safeExt.length;
    base = `${base.slice(0, maxStemLen)}${safeExt}`;
  }

  return base || fallback;
}

function buildContentDisposition(fileName: string): string {
  const safeName = sanitizeFileName(fileName, "export.bin");
  const asciiFallback = safeName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  if (asciiFallback === safeName) {
    return `attachment; filename="${safeName}"`;
  }
  const encoded = encodeURIComponent(safeName).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function parseByteRange(
  rangeHeader: string | undefined,
  fileSize: number,
): ByteRangeResult {
  if (!rangeHeader) {
    return { kind: "none" };
  }

  const trimmed = rangeHeader.trim();
  if (!trimmed) {
    return { kind: "none" };
  }

  const unitMatch = /^bytes=(.+)$/i.exec(trimmed);
  if (!unitMatch) {
    // Per RFC 7233 Section 3.1, ignore unknown range units and serve full representation.
    return { kind: "none" };
  }

  const rangeSet = unitMatch[1].trim();
  if (!rangeSet) {
    return { kind: "unsatisfiable" };
  }

  // Per RFC 7233, servers may ignore multi-range requests and return the full 200 response.
  if (rangeSet.includes(",")) {
    return { kind: "none" };
  }

  if (fileSize <= 0) {
    return { kind: "unsatisfiable" };
  }

  const specMatch = /^(\d*)-(\d*)$/.exec(rangeSet);
  if (!specMatch) {
    return { kind: "unsatisfiable" };
  }

  const [, startStr, endStr] = specMatch;
  if (!startStr && !endStr) {
    return { kind: "unsatisfiable" };
  }

  // Suffix-byte-range-spec: bytes=-<suffix>
  if (!startStr && endStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, fileSize - suffix);
    return { kind: "range", start, end: fileSize - 1 };
  }

  // Open-ended byte-range-spec: bytes=<start>-
  if (startStr && !endStr) {
    const start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
      return { kind: "unsatisfiable" };
    }
    return { kind: "range", start, end: fileSize - 1 };
  }

  // Bounded byte-range-spec: bytes=<start>-<end>
  const start = Number(startStr);
  const rawEnd = Number(endStr);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(rawEnd) ||
    start < 0 ||
    start > rawEnd ||
    start >= fileSize
  ) {
    return { kind: "unsatisfiable" };
  }

  const end = Math.min(rawEnd, fileSize - 1);
  return { kind: "range", start, end };
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.destroyed) {
    return;
  }
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(json, "utf8")),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(json);
}

function readRequestBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const contentLengthHeader = getSingleHeader(req, "content-length");
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return Promise.reject(
        new HttpError(413, `Payload exceeds maximum size of ${maxBytes} bytes`),
      );
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(
          new HttpError(
            413,
            `Payload exceeds maximum size of ${maxBytes} bytes`,
          ),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onAborted = () => {
      fail(new HttpError(400, "Client aborted upload"));
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(new HttpError(400, "Client disconnected before upload completed"));
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

function parseExportMetaHeader(rawHeader: string | undefined): ExportMeta {
  if (!rawHeader) {
    throw new HttpError(400, "Missing X-Export-Meta header");
  }

  const decoded = safeDecodeURIComponent(rawHeader) ?? rawHeader;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw new HttpError(400, "Invalid JSON in X-Export-Meta header");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "X-Export-Meta must be a JSON object");
  }

  const obj = parsed as Record<string, unknown>;
  const format = obj.format;
  if (format !== "mp4" && format !== "webm") {
    throw new HttpError(400, 'X-Export-Meta "format" must be "mp4" or "webm"');
  }

  if (typeof obj.fileName !== "string" || !obj.fileName.trim()) {
    throw new HttpError(
      400,
      'X-Export-Meta "fileName" must be a non-empty string',
    );
  }

  const width = obj.width;
  const height = obj.height;
  const fps = obj.fps;
  const durationSec = obj.durationSec;

  if (typeof width !== "number" || !Number.isFinite(width) || width <= 0) {
    throw new HttpError(400, 'X-Export-Meta "width" must be a positive number');
  }
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) {
    throw new HttpError(
      400,
      'X-Export-Meta "height" must be a positive number',
    );
  }
  if (typeof fps !== "number" || !Number.isFinite(fps) || fps <= 0) {
    throw new HttpError(400, 'X-Export-Meta "fps" must be a positive number');
  }
  if (
    typeof durationSec !== "number" ||
    !Number.isFinite(durationSec) ||
    durationSec < 0
  ) {
    throw new HttpError(
      400,
      'X-Export-Meta "durationSec" must be a non-negative number',
    );
  }

  let outputPath: string | undefined;
  if (obj.outputPath !== undefined && obj.outputPath !== null) {
    if (typeof obj.outputPath !== "string") {
      throw new HttpError(400, 'X-Export-Meta "outputPath" must be a string');
    }
    const trimmed = obj.outputPath.trim();
    if (trimmed) {
      outputPath = trimmed;
    }
  }

  return {
    fileName: sanitizeFileName(obj.fileName, `export.${format}`),
    format,
    width,
    height,
    fps,
    durationSec,
    ...(outputPath !== undefined ? { outputPath } : {}),
  };
}

function parseTranscribeMetaHeader(
  rawHeader: string | undefined,
): TranscribeMetaHeader {
  if (!rawHeader) {
    throw new HttpError(400, "Missing X-Transcribe-Meta header");
  }
  const decoded = safeDecodeURIComponent(rawHeader) ?? rawHeader;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw new HttpError(400, "Invalid JSON in X-Transcribe-Meta header");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "X-Transcribe-Meta must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const sourceName =
    typeof obj.sourceName === "string" && obj.sourceName.trim()
      ? sanitizeFileName(obj.sourceName.trim(), "audio.wav")
      : "audio.wav";

  return {
    sourceName,
    ...(typeof obj.assetId === "string" && obj.assetId.trim()
      ? { assetId: obj.assetId.trim() }
      : {}),
    ...(typeof obj.clipId === "string" && obj.clipId.trim()
      ? { clipId: obj.clipId.trim() }
      : {}),
    ...(typeof obj.backend === "string" && obj.backend.trim()
      ? { backend: obj.backend.trim() }
      : {}),
    ...(typeof obj.modelId === "string" && obj.modelId.trim()
      ? { modelId: obj.modelId.trim() }
      : {}),
    ...(typeof obj.language === "string" && obj.language.trim()
      ? { language: obj.language.trim() }
      : {}),
    ...(typeof obj.autoGenerateCaptions === "boolean"
      ? { autoGenerateCaptions: obj.autoGenerateCaptions }
      : {}),
    ...(typeof obj.captionPreset === "string" && obj.captionPreset.trim()
      ? { captionPreset: obj.captionPreset.trim() }
      : {}),
    ...(typeof obj.captionAnimation === "string" && obj.captionAnimation.trim()
      ? { captionAnimation: obj.captionAnimation.trim() }
      : {}),
    ...(typeof obj.maxWordsPerCaption === "number" &&
    Number.isFinite(obj.maxWordsPerCaption)
      ? { maxWordsPerCaption: obj.maxWordsPerCaption }
      : {}),
  };
}

async function serveFileWithRange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  resolved: { filePath: string; mimeType: string; fileName: string },
  opts: { asAttachment: boolean },
): Promise<void> {
  let fileStat: fs.Stats;
  try {
    fileStat = await stat(resolved.filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      sendJson(res, 404, { error: "File not found" });
      return;
    }
    sendJson(res, 500, { error: "Failed to stat media file" });
    return;
  }

  if (!fileStat.isFile()) {
    sendJson(res, 404, { error: "Target is not a regular file" });
    return;
  }

  const fileSize = fileStat.size;
  const rangeResult = parseByteRange(getSingleHeader(req, "range"), fileSize);
  const isHead = req.method === "HEAD";

  if (rangeResult.kind === "unsatisfiable") {
    if (isHead) {
      res.writeHead(416, {
        ...CORS_HEADERS,
        "Content-Range": `bytes */${fileSize}`,
        "Accept-Ranges": "bytes",
        "Content-Length": "0",
      });
      res.end();
      return;
    }
    sendJson(
      res,
      416,
      { error: "Range Not Satisfiable" },
      {
        "Content-Range": `bytes */${fileSize}`,
        "Accept-Ranges": "bytes",
      },
    );
    return;
  }

  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    "Content-Type": resolved.mimeType || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
  };

  if (opts.asAttachment) {
    headers["Content-Disposition"] = buildContentDisposition(resolved.fileName);
  }

  let statusCode = 200;
  let streamOpts: { start?: number; end?: number } = {};

  if (rangeResult.kind === "range") {
    statusCode = 206;
    const chunkSize = rangeResult.end - rangeResult.start + 1;
    headers["Content-Range"] =
      `bytes ${rangeResult.start}-${rangeResult.end}/${fileSize}`;
    headers["Content-Length"] = String(chunkSize);
    streamOpts = { start: rangeResult.start, end: rangeResult.end };
  } else {
    headers["Content-Length"] = String(fileSize);
  }

  if (isHead || fileSize === 0) {
    res.writeHead(statusCode, headers);
    res.end();
    return;
  }

  const stream = fs.createReadStream(resolved.filePath, streamOpts);
  let headersSent = false;

  const destroyStream = () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  };

  // Destroy file read stream on early client disconnect or response errors so
  // file descriptors are released immediately (critical on Windows).
  req.on("aborted", destroyStream);
  req.on("error", destroyStream);
  res.on("close", destroyStream);
  res.on("error", destroyStream);

  stream.on("open", () => {
    if (res.destroyed || res.closed || res.writableEnded) {
      destroyStream();
      return;
    }
    headersSent = true;
    res.writeHead(statusCode, headers);
    stream.pipe(res);
  });

  stream.on("error", (err) => {
    destroyStream();
    if (!headersSent && !res.headersSent) {
      const code = (err as NodeJS.ErrnoException).code;
      const status = code === "ENOENT" ? 404 : 500;
      sendJson(res, status, {
        error: status === 404 ? "File not found" : "Failed to stream media file",
      });
    } else if (!res.writableEnded && !res.destroyed) {
      res.destroy(err);
    }
  });
}

export async function startMediaHttpServer(
  callbacks: MediaHttpCallbacks,
): Promise<MediaHttpServer> {
  const token = crypto.randomBytes(24).toString("hex");
  const expectedTokenBuf = Buffer.from(token, "utf8");

  const sseClients = new Set<http.ServerResponse>();
  const openSockets = new Set<http.IncomingMessage["socket"]>();
  let origin = "http://127.0.0.1:0";
  let closing: Promise<void> | null = null;

  const isAuthorized = (req: http.IncomingMessage, url: URL): boolean => {
    const headerToken = getSingleHeader(req, "x-plugin-token");
    const queryToken = url.searchParams.get("token");
    const candidate =
      headerToken !== undefined && headerToken.length > 0
        ? headerToken
        : queryToken;

    if (!candidate) {
      return false;
    }

    const candidateBuf = Buffer.from(candidate, "utf8");
    if (candidateBuf.length !== expectedTokenBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(candidateBuf, expectedTokenBuf);
  };

  const removeSseClient = (client: http.ServerResponse) => {
    sseClients.delete(client);
  };

  const writeSseFrame = (client: http.ServerResponse, frame: string) => {
    if (client.destroyed || client.writableEnded) {
      removeSseClient(client);
      return;
    }
    try {
      client.write(frame);
    } catch {
      removeSseClient(client);
      if (!client.destroyed) {
        client.destroy();
      }
    }
  };

  const broadcast = (event: string, payload: unknown): void => {
    const safeEvent = event.replace(/[\r\n]+/g, " ").trim() || "message";
    let serialized: string;
    try {
      serialized = JSON.stringify(payload ?? null);
    } catch {
      serialized = JSON.stringify({ error: "Unserializable event payload" });
    }
    const frame = `event: ${safeEvent}\ndata: ${serialized}\n\n`;
    for (const client of Array.from(sseClients)) {
      writeSseFrame(client, frame);
    }
  };

  const heartbeatTimer = setInterval(() => {
    for (const client of Array.from(sseClients)) {
      writeSseFrame(client, ": heartbeat\n\n");
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const method = req.method ?? "GET";

    // CORS preflight does not require auth token.
    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...CORS_HEADERS,
        "Access-Control-Max-Age": "86400",
        "Content-Length": "0",
      });
      res.end();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", origin);
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    if (!isAuthorized(req, url)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const rawSegments = url.pathname.split("/").filter(Boolean);
    const segments: string[] = [];
    for (const seg of rawSegments) {
      const decoded = safeDecodeURIComponent(seg);
      if (decoded === null || decoded.includes("\0")) {
        sendJson(res, 400, { error: "Invalid path encoding" });
        return;
      }
      segments.push(decoded);
    }

    // GET /health
    if (segments.length === 1 && segments[0] === "health") {
      if (method === "HEAD") {
        res.writeHead(200, {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // GET /events (Server-Sent Events)
    if (segments.length === 1 && segments[0] === "events") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }

      req.socket.setTimeout(0);
      req.socket.setNoDelay(true);
      req.socket.setKeepAlive(true);

      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();

      sseClients.add(res);
      const cleanupClient = () => removeSseClient(res);
      res.on("close", cleanupClient);
      res.on("error", cleanupClient);
      req.on("aborted", cleanupClient);

      writeSseFrame(res, "retry: 2000\n: connected\n\n");
      return;
    }

    // GET|HEAD /media/:projectId/:assetId
    if (segments.length === 3 && segments[0] === "media") {
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }
      const [, projectId, assetId] = segments;
      const resolved = await callbacks.resolveAssetPath(projectId, assetId);
      if (!resolved) {
        sendJson(res, 404, { error: "Asset not found" });
        return;
      }
      await serveFileWithRange(req, res, resolved, { asAttachment: false });
      return;
    }

    // GET|HEAD /exports/:projectId/:exportId
    if (segments.length === 3 && segments[0] === "exports") {
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }
      const [, projectId, exportId] = segments;
      const resolved = await callbacks.resolveExportPath(projectId, exportId);
      if (!resolved) {
        sendJson(res, 404, { error: "Export not found" });
        return;
      }
      const downloadParam = url.searchParams.get("download");
      const asAttachment = downloadParam === "1" || downloadParam === "true";
      await serveFileWithRange(req, res, resolved, { asAttachment });
      return;
    }

    // POST /upload/:projectId
    if (segments.length === 2 && segments[0] === "upload") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }
      const [, projectId] = segments;
      const rawFileNameHeader = getSingleHeader(req, "x-file-name");
      const decodedFileName =
        rawFileNameHeader !== undefined
          ? (safeDecodeURIComponent(rawFileNameHeader) ?? rawFileNameHeader)
          : undefined;
      const fileName = sanitizeFileName(decodedFileName, "upload.bin");
      const rawContentType = getSingleHeader(req, "content-type") ?? "";
      const mimeType =
        rawContentType.split(";")[0]?.trim() || "application/octet-stream";

      const data = await readRequestBody(req, MAX_BODY_BYTES);
      const result = await callbacks.saveUploadedAsset({
        projectId,
        fileName,
        mimeType,
        data,
      });
      sendJson(res, 200, result === undefined ? { ok: true } : result);
      return;
    }

    // POST /export/:projectId
    if (segments.length === 2 && segments[0] === "export") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }
      const [, projectId] = segments;
      const meta = parseExportMetaHeader(getSingleHeader(req, "x-export-meta"));
      const data = await readRequestBody(req, MAX_BODY_BYTES);

      const result = await callbacks.saveExportedFile({
        projectId,
        fileName: meta.fileName,
        format: meta.format,
        width: meta.width,
        height: meta.height,
        fps: meta.fps,
        durationSec: meta.durationSec,
        ...(meta.outputPath !== undefined
          ? { outputPath: meta.outputPath }
          : {}),
        data,
      });
      sendJson(res, 200, result === undefined ? { ok: true } : result);
      return;
    }

    // POST /transcribe/:projectId
    if (segments.length === 2 && segments[0] === "transcribe") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }
      if (!callbacks.transcribeUploadedAudio) {
        sendJson(res, 501, { error: "Transcription endpoint not configured" });
        return;
      }
      const [, projectId] = segments;
      const meta = parseTranscribeMetaHeader(
        getSingleHeader(req, "x-transcribe-meta"),
      );
      const rawContentType = getSingleHeader(req, "content-type") ?? "";
      const mimeType =
        rawContentType.split(";")[0]?.trim() || "audio/wav";
      const data = await readRequestBody(req, MAX_TRANSCRIBE_BODY_BYTES);

      const result = await callbacks.transcribeUploadedAudio({
        projectId,
        ...meta,
        ...(data.length > 0 ? { wavData: data } : {}),
        mimeType,
      });
      sendJson(res, 200, result === undefined ? { ok: true } : result);
      return;
    }

    // GET /projects/:projectId/bundle
    if (
      segments.length === 3 &&
      segments[0] === "projects" &&
      segments[2] === "bundle"
    ) {
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }
      if (!callbacks.exportProjectBundle) {
        sendJson(res, 501, { error: "Project bundle export not configured" });
        return;
      }
      const [, projectId] = segments;
      const exported = await callbacks.exportProjectBundle(projectId);
      if (!exported) {
        sendJson(res, 404, { error: "Project not found" });
        return;
      }
      const json = `${JSON.stringify(exported.bundle, null, 2)}\n`;
      const headers: Record<string, string> = {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(json, "utf8")),
        "Content-Disposition": buildContentDisposition(exported.fileName),
        "Cache-Control": "no-store",
      };
      res.writeHead(200, headers);
      res.end(method === "HEAD" ? undefined : json);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) {
        const extraHeaders =
          err.statusCode === 413 ? { Connection: "close" } : undefined;
        sendJson(res, err.statusCode, { error: err.message }, extraHeaders);
        return;
      }
      const message =
        err instanceof Error ? err.message : "Internal server error";
      sendJson(res, 500, { error: message });
    });
  });

  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => {
      openSockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      clearInterval(heartbeatTimer);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const address = server.address();
  if (!address || typeof address === "string" || typeof address.port !== "number") {
    clearInterval(heartbeatTimer);
    server.close();
    throw new Error("Failed to determine bound loopback port");
  }

  const port = address.port;
  origin = `http://127.0.0.1:${port}`;

  const close = (): Promise<void> => {
    if (closing) {
      return closing;
    }
    closing = new Promise<void>((resolve, reject) => {
      clearInterval(heartbeatTimer);

      for (const client of Array.from(sseClients)) {
        try {
          client.end();
        } catch {
          // Ignore errors when shutting down stale SSE sockets.
        }
        if (!client.destroyed) {
          client.destroy();
        }
      }
      sseClients.clear();

      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });

      server.closeAllConnections?.();
      for (const socket of Array.from(openSockets)) {
        if (!socket.destroyed) {
          socket.destroy();
        }
      }
      openSockets.clear();
    });
    return closing;
  };

  return {
    origin,
    port,
    token,
    broadcast,
    close,
  };
}
