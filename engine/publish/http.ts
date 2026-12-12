// The single HTTP boundary for publishing.
//
// Every request goes through HttpClient: it enforces an https-only host
// allowlist, applies a timeout, and redacts token-shaped text in errors and
// logs. Tests inject a fake fetch; production uses Node's global fetch.
export const INSTAGRAM_HOSTS = ["graph.instagram.com", "rupload.facebook.com"];
/** Hosts for the Instagram API with Facebook Login (a Page access token). */
export const INSTAGRAM_FACEBOOK_LOGIN_HOSTS = ["graph.facebook.com", "rupload.facebook.com"];

/**
 * Which Meta Instagram API the token belongs to. `instagram` is the Instagram
 * API with Instagram Login (graph.instagram.com); `facebook` is the Instagram
 * API with Facebook Login (graph.facebook.com, Page access token).
 */
export type InstagramLogin = "instagram" | "facebook";
export const INSTAGRAM_LOGINS: InstagramLogin[] = ["instagram", "facebook"];

/** The single place the Instagram Graph host is chosen. */
export function instagramGraphHost(login: InstagramLogin = "instagram"): string {
  return login === "facebook" ? "graph.facebook.com" : "graph.instagram.com";
}

/** `https://{host}/{version}` for the given login, used by publish and insights. */
export function instagramGraphBase(apiVersion: string, login: InstagramLogin = "instagram"): string {
  return `https://${instagramGraphHost(login)}/${apiVersion}`;
}

/** The HttpClient allowlist for the given login. */
export function instagramHosts(login: InstagramLogin = "instagram"): string[] {
  return login === "facebook" ? [...INSTAGRAM_FACEBOOK_LOGIN_HOSTS] : [...INSTAGRAM_HOSTS];
}
export const YOUTUBE_HOSTS = [
  "oauth2.googleapis.com",
  "accounts.google.com",
  "www.googleapis.com",
  "youtube.googleapis.com",
];

/** Hosts the OAuth flows need: token/device-code and channels.list only. */
export const YOUTUBE_AUTH_HOSTS = ["oauth2.googleapis.com", "www.googleapis.com"];

export type Log = (line: string) => void;

export class HostNotAllowedError extends Error {
  host: string;
  constructor(host: string, allowed: string[]) {
    super(`host not allowed: ${host} (allowed: ${allowed.join(", ")})`);
    this.name = "HostNotAllowedError";
    this.host = host;
  }
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** Redact literal secrets, token-shaped query/JSON fields and auth headers. */
export function redact(text: string, secrets: string[] = []): string {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join("[REDACTED]");
  }
  out = out.replace(
    /((?:access_token|client_secret|refresh_token|id_token)["']?\s*[:=]\s*["']?)([^&"'\s,}]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(/\b(Bearer|OAuth)\s+[^\s"',}]+/gi, "$1 [REDACTED]");
  return out;
}

/**
 * Redact a caught error for logs/audit: known secrets first, then replace
 * absolute filesystem paths so an error can never carry a local path.
 */
export function scrubError(error: unknown, secrets: string[] = []): string {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = redact(raw, secrets);
  const noQuery = redacted.replace(/(https?:\/\/[^\s?#]+)\?[^\s"'<>]+/g, "$1?[query]");
  return noQuery.replace(/(^|[\s"'(=])((?:\/|[A-Za-z]:\\)[^\s"'),:;]+)/g, "$1[path]");
}

/** Wrap a logger so no line can print a secret. */
export function safeLog(log: Log, secrets: string[] = []): Log {
  return (line: string) => log(redact(line, secrets));
}

export function formEncode(values: Record<string, string | number | boolean | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.toString();
}

export function authHeader(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

export interface HttpClientOptions {
  fetchImpl?: typeof fetch;
  allowedHosts: string[];
  timeoutMs?: number;
  secrets?: string[];
}

export class HttpClient {
  fetchImpl: typeof fetch;
  allowedHosts: Set<string>;
  timeoutMs: number;
  secrets: string[];

  constructor(opts: HttpClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.allowedHosts = new Set(opts.allowedHosts);
    this.timeoutMs = opts.timeoutMs ?? 120000;
    this.secrets = opts.secrets ?? [];
  }

  redact(text: string): string {
    return redact(text, this.secrets);
  }

  /** Parse and enforce https + host allowlist. Never echoes the URL or query. */
  checkUrl(url: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("invalid publish URL (expected an absolute https URL)");
    }
    if (parsed.protocol !== "https:") {
      throw new Error(`publish URL must use https: ${parsed.protocol}//${parsed.hostname}`);
    }
    if (!this.allowedHosts.has(parsed.hostname)) {
      throw new HostNotAllowedError(parsed.hostname, [...this.allowedHosts]);
    }
    return parsed;
  }

  /**
   * Fetch with manual redirects: at most three hops, the allowlist is checked
   * on every hop, Authorization is stripped when the host changes, and a body
   * is replayed only for 307/308. 301/302/303 are followed only for GET/HEAD.
   */
  async request(url: string, init: RequestInit = {}): Promise<Response> {
    let currentUrl = url;
    let currentInit: RequestInit = { ...init, redirect: "manual" };
    let currentHost = this.checkUrl(currentUrl).hostname;
    let hops = 0;

    for (;;) {
      this.checkUrl(currentUrl);
      const signal = this.timeoutMs > 0 ? AbortSignal.timeout(this.timeoutMs) : undefined;
      let response: Response;
      try {
        response = await this.fetchImpl(currentUrl, { ...currentInit, signal });
      } catch (error) {
        throw new Error(scrubError(error, this.secrets));
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;

      const location = response.headers.get("location");
      if (!location) return response;
      if (hops >= 3) throw new Error("too many redirects (maximum 3)");

      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch {
        throw new Error("invalid redirect Location");
      }
      const next = this.checkUrl(nextUrl);
      const method = String(currentInit.method ?? "GET").toUpperCase();
      const nextInit: RequestInit = { ...currentInit, redirect: "manual" };

      if (next.hostname !== currentHost) {
        const headers = new Headers(currentInit.headers ?? {});
        headers.delete("authorization");
        nextInit.headers = headers;
      }

      if (response.status === 301 || response.status === 302 || response.status === 303) {
        if (method !== "GET" && method !== "HEAD") {
          throw new Error(
            `refusing to follow a ${response.status} redirect for ${method}; only GET and HEAD are followed`,
          );
        }
        nextInit.method = method;
        nextInit.body = undefined;
        const headers = new Headers(nextInit.headers ?? {});
        headers.delete("content-type");
        headers.delete("content-length");
        nextInit.headers = headers;
      } else {
        nextInit.method = method;
        nextInit.body = currentInit.body;
      }

      hops += 1;
      currentUrl = nextUrl;
      currentHost = next.hostname;
      currentInit = nextInit;
    }
  }

  /** Request JSON; non-2xx becomes a redacted HttpError that names host+path only. */
  async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await this.request(url, init);
    const text = await response.text();
    const where = `${(init.method ?? "GET").toUpperCase()} ${new URL(url).host}${new URL(url).pathname}`;
    if (!response.ok) {
      throw new HttpError(
        response.status,
        this.redact(`HTTP ${response.status} from ${where}: ${text.slice(0, 1000)}`),
      );
    }
    if (!text.trim()) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HttpError(response.status, this.redact(`non-JSON response from ${where}: ${text.slice(0, 1000)}`));
    }
  }
}
