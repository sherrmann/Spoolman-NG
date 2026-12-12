// Thin typed client for the handful of Spoolman NG endpoints the shell calls
// natively. The hosted web UI does everything else through its own transport.

import { ForwardAuthError, extractAuthUrl, looksLikeForwardAuth } from "../lib/forwardAuth";
import { apiUrl } from "../lib/serverProfile";

export interface ServerInfo {
  version: string;
  git_commit?: string | null;
  build_date?: string | null;
}

export interface AuthStatus {
  auth_required: boolean;
  accounts_enabled: boolean;
  android_passkeys_origin?: string | null;
}

/** Mirrors NfcLookupResponse in spoolman/api/v1/nfc.py. */
export interface NfcLookupResult {
  success: boolean;
  spool_id: number | null;
  tag_format: string | null;
  message: string;
}

export interface NfcLookupRequest {
  raw_data_b64?: string;
  nfc_tag_uid?: string;
  auto_create?: boolean;
}

async function request<T>(
  url: string,
  token: string | null,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 10000);
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(url, {
      method: init.method ?? "GET",
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new ApiError(
        response.status,
        await safeText(response),
        response.url,
        response.headers.get("www-authenticate"),
      );
    }
    // Read as text and parse ourselves: a redirect-style forward-auth gateway answers with
    // a 200 HTML portal page, and probeServer needs the body + final URL to recognize it
    // (#222). A raw response.json() would throw a context-free SyntaxError instead.
    const text = await response.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError(response.status, text.slice(0, 300), response.url);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return "";
  }
}

export class ApiError extends Error {
  status: number;
  body: string;
  url: string;
  challenge: string | null;

  constructor(status: number, body: string, url = "", challenge: string | null = null) {
    super(`HTTP ${status}${body ? `: ${body}` : ""}`);
    this.status = status;
    this.body = body;
    this.url = url;
    this.challenge = challenge;
  }
}

/** Older upstream versions have no account-status route. */
async function readAuthStatus(baseUrl: string): Promise<AuthStatus | null> {
  try {
    const status = await request<AuthStatus | null>(apiUrl(baseUrl, "/auth/status"), null, { timeoutMs: 8000 });
    return typeof status?.auth_required === "boolean" && typeof status.accounts_enabled === "boolean"
      ? status
      : null;
  } catch {
    return null;
  }
}

/** Identify a server, including one that protects its version information behind built-in login. */
export async function probeServer(
  baseUrl: string,
): Promise<{ info: ServerInfo | null; auth: AuthStatus | null }> {
  let info: ServerInfo;
  try {
    info = await request<ServerInfo>(apiUrl(baseUrl, "/info"), null, { timeoutMs: 8000 });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && /^Bearer(?:\s|$)/i.test(e.challenge ?? "")) {
      const auth = await readAuthStatus(baseUrl);
      if (auth?.auth_required) return { info: null, auth };
    }
    if (
      e instanceof ApiError &&
      looksLikeForwardAuth({ status: e.status, body: e.body, finalUrl: e.url, baseUrl })
    ) {
      throw new ForwardAuthError(extractAuthUrl(e.body));
    }
    throw e;
  }
  return { info, auth: await readAuthStatus(baseUrl) };
}

/** POST raw tag memory to the server, exactly like a Klipper NFC daemon. */
export async function nfcLookup(
  baseUrl: string,
  token: string | null,
  body: NfcLookupRequest,
): Promise<NfcLookupResult> {
  return request<NfcLookupResult>(apiUrl(baseUrl, "/nfc/lookup"), token, {
    method: "POST",
    body,
    timeoutMs: 15000,
  });
}
