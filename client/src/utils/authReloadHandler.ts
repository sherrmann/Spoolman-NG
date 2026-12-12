import { axiosInstance } from "@refinedev/simple-rest";
import { apiAuthHeader, getApiToken, useApiTokenModal } from "./apiToken";
import { getBasePath, isHaIngress } from "./url";

const RELOAD_FLAG_KEY = "spoolmanAuthReloadedAt";
const RELOAD_COOLDOWN_MS = 30_000;

/**
 * Retire only the worker registered by index.tsx. Multiple apps can share an origin,
 * and getRegistration() may return a parent scope when this installation has no worker.
 * HA ingress never registers one. A switch bypasses the Svelte cleanup worker, so
 * remove our Workbox precache here too. Auth recovery keeps the assets for Classic.
 */
export async function unregisterServiceWorkers({ clearPrecache = false } = {}): Promise<void> {
  if (!("serviceWorker" in navigator) || isHaIngress()) return;
  try {
    const scope = new URL(`${getBasePath()}/`, window.location.origin).href;
    const registration = await navigator.serviceWorker.getRegistration(scope);
    if (!registration || registration.scope !== scope) return;
    const workers = [registration.active, registration.waiting, registration.installing].filter(Boolean);
    if (!workers.length || workers.some((worker) => worker?.scriptURL !== scope + "sw.js")) return;
    await registration.unregister();
    if (clearPrecache) await caches.delete("workbox-precache-v2-" + scope);
  } catch {
    /* best-effort */
  }
}

/**
 * Reloads the page on 401 so a forward-auth proxy can redirect through its
 * login portal and back. Cooldown bounds reload loops if recovery fails. The
 * PWA service worker's NavigationRoute would otherwise serve the precached
 * index.html and prevent the reload from reaching the proxy, so unregister it
 * first (see unregisterServiceWorkers, including the HA-ingress guard).
 */
export async function reloadOnAuthFailure(): Promise<void> {
  let last = 0;
  try {
    last = Number(localStorage.getItem(RELOAD_FLAG_KEY) || "0");
  } catch {
    /* storage unavailable */
  }
  if (Date.now() - last < RELOAD_COOLDOWN_MS) return;
  try {
    localStorage.setItem(RELOAD_FLAG_KEY, String(Date.now()));
  } catch {
    /* storage unavailable */
  }
  await unregisterServiceWorkers();
  window.location.reload();
}

/**
 * fetch() wrapper mirroring the axios 401 handler for the app's bare-fetch reads
 * (settings, fields, external catalog, /info, autocomplete models). On a 401 to an
 * idempotent GET/HEAD it triggers the debounced auth reload so a forward-auth proxy can
 * redirect through its login portal, then returns the response unchanged so callers are
 * unaffected. Issue #47.
 */
export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // Attach the API token (if any); an explicit header in init still wins.
  const headers = { ...apiAuthHeader(), ...((init?.headers as Record<string, string>) ?? {}) };
  const response = await fetch(input, { ...init, headers });
  if (response.status === 401) {
    if ((response.headers.get("www-authenticate") ?? "").toLowerCase().includes("bearer")) {
      // Spoolman's own API token is missing/invalid — prompt for it rather than reloading.
      useApiTokenModal.getState().requireToken();
    } else {
      const method = String(init?.method ?? "get").toLowerCase();
      if (method === "get" || method === "head") void reloadOnAuthFailure();
    }
  }
  return response;
}

/**
 * Recover from a transport that cannot report its own HTTP status — the WebSocket
 * upgrade. A forward-auth proxy that expired the session rejects the upgrade with 401,
 * surfacing as an abnormal close that is indistinguishable from a server restart. Probe
 * the API through apiFetch so a genuine 401 reloads while a network error (server
 * unreachable) is swallowed, matching the axios handler that reacts only to 401 and never
 * to connection failures — otherwise the SPA would reload-loop during an outage. Issue #47.
 */
export async function reloadIfAuthFailed(url: string): Promise<void> {
  try {
    await apiFetch(url, { method: "GET" });
  } catch {
    /* server unreachable — not an auth failure, do not reload */
  }
}

interface AuthError {
  response?: { status?: number; headers?: Record<string, unknown> };
  config?: { method?: string };
}

/**
 * Axios response-error handler: reload on a 401 for idempotent (GET/HEAD) requests
 * only, so unsaved form data on POST/PUT/PATCH/DELETE is preserved — mutation 401s
 * surface through the Refine notification provider instead. Always re-rejects so
 * callers still see the error.
 */
export function handleAuthResponseError(error: AuthError): Promise<never> {
  if (error?.response?.status === 401) {
    const wwwAuth = String(error.response.headers?.["www-authenticate"] ?? "").toLowerCase();
    if (wwwAuth.includes("bearer")) {
      // Spoolman's own API token is missing/invalid — prompt for it rather than reloading.
      useApiTokenModal.getState().requireToken();
    } else {
      const method = String(error.config?.method ?? "get").toLowerCase();
      if (method === "get" || method === "head") void reloadOnAuthFailure();
    }
  }
  return Promise.reject(error);
}

// Guard against double-registration: in dev, Vite/React fast refresh can
// re-evaluate this module, which would otherwise stack duplicate interceptors
// and fire multiple reloads per 401. The flag lives on the shared axios
// instance (not module scope) so it survives module re-evaluation.
const instance = axiosInstance as typeof axiosInstance & {
  __spoolmanAuthReloadInstalled?: boolean;
};

if (!instance.__spoolmanAuthReloadInstalled) {
  instance.__spoolmanAuthReloadInstalled = true;
  // Attach the API token (if any) to every axios request. Reads localStorage per request so a
  // token entered mid-session takes effect without re-instantiating the client. Issue #48.
  axiosInstance.interceptors.request.use((config) => {
    const token = getApiToken();
    if (token) config.headers.Authorization = `Bearer ${token}`;
    return config;
  });
  axiosInstance.interceptors.response.use((response) => response, handleAuthResponseError);
}
