// HTTP plumbing shared by the portal routes: JSON/text responses, the secure
// response headers, body limits, range parsing and constant-time token checks.
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

export const MAX_JSON_BODY_BYTES = 64 * 1024;

/** Request failure with an HTTP status and a machine-readable error code. */
export class HttpError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

/** Headers applied to every response: API data is never cached, never sniffed. */
export function applyBaseHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  applyBaseHeaders(res);
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(body);
}

export function sendText(res: ServerResponse, status: number, text: string): void {
  applyBaseHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(text));
  res.end(text);
}

/**
 * Compare a presented token to the session token in constant time. Both sides
 * are hashed first so the comparison is length-safe: a wrong-length token
 * cannot be distinguished by timing from a same-length wrong token.
 */
export function tokenMatches(provided: string, token: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

/**
 * Read a JSON object body, enforcing the 64KB limit and a JSON content type.
 * An empty body is treated as {} so approve/publish may be called with none.
 */
export async function readJsonBody(req: IncomingMessage, limit = MAX_JSON_BODY_BYTES): Promise<Record<string, unknown>> {
  const contentType = String(req.headers["content-type"] ?? "").trim();
  if (!/^application\/json\b/i.test(contentType)) {
    throw new HttpError(415, "unsupported_media_type", "POST bodies must be application/json");
  }

  const declared = Number(req.headers["content-length"] ?? "NaN");
  if (Number.isFinite(declared) && declared > limit) {
    throw new HttpError(413, "body_too_large", `Request bodies are limited to ${limit} bytes`);
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > limit) {
      throw new HttpError(413, "body_too_large", `Request bodies are limited to ${limit} bytes`);
    }
    chunks.push(buffer);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "bad_json", "Request body is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "bad_json", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export type ParsedRange =
  | { kind: "none" }
  | { kind: "range"; start: number; end: number }
  | { kind: "unsatisfiable" };

function isDigits(value: string): boolean {
  return /^\d+$/.test(value);
}

/**
 * Parse a single `Range: bytes=...` header against a known size.
 * Multiple ranges and malformed values are ignored (full 200 response);
 * syntactically valid but unsatisfiable ranges report 416.
 */
export function parseRangeHeader(header: string | undefined, size: number): ParsedRange {
  if (!header) return { kind: "none" };
  const value = header.trim();
  if (!/^bytes=/i.test(value)) return { kind: "none" };

  const spec = value.slice(value.indexOf("=") + 1).trim();
  if (!spec || spec.includes(",")) return { kind: "none" };

  const dash = spec.indexOf("-");
  if (dash < 0) return { kind: "none" };
  const startText = spec.slice(0, dash).trim();
  const endText = spec.slice(dash + 1).trim();
  if (startText === "" && endText === "") return { kind: "none" };

  if (startText === "") {
    // Suffix range: bytes=-N (the last N bytes).
    if (!isDigits(endText)) return { kind: "none" };
    const suffix = Number(endText);
    if (suffix <= 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
  }

  if (!isDigits(startText)) return { kind: "none" };
  const start = Number(startText);
  if (start >= size) return { kind: "unsatisfiable" };

  let end = size - 1;
  if (endText !== "") {
    if (!isDigits(endText)) return { kind: "none" };
    const requestedEnd = Number(endText);
    if (requestedEnd < start) return { kind: "unsatisfiable" };
    end = Math.min(requestedEnd, size - 1);
  }
  return { kind: "range", start, end };
}

export interface FilePayload {
  path: string;
  name: string;
  size: number;
}

/** Stream a media file, honouring a single byte range (206/416) when present. */
export function sendFileRange(
  req: IncomingMessage,
  res: ServerResponse,
  file: FilePayload,
  contentType: string,
): void {
  applyBaseHeaders(res);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", contentType);

  const size = file.size;
  const range = parseRangeHeader(req.headers.range, size);

  if (range.kind === "unsatisfiable") {
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${size}`);
    res.setHeader("Content-Length", 0);
    res.end();
    return;
  }

  if (size === 0) {
    res.statusCode = 200;
    res.setHeader("Content-Length", 0);
    res.end();
    return;
  }

  const start = range.kind === "range" ? range.start : 0;
  const end = range.kind === "range" ? range.end : size - 1;
  res.statusCode = range.kind === "range" ? 206 : 200;
  if (range.kind === "range") res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  res.setHeader("Content-Length", end - start + 1);

  const stream = createReadStream(file.path, { start, end });
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}
