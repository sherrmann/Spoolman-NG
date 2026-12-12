import { afterEach, describe, expect, it, vi } from "vitest";

import { ForwardAuthError } from "../lib/forwardAuth";
import { ApiError, probeServer } from "./spoolman";

// #222: redirect-style forward-auth gateways (nginx auth_request with error_page 302,
// Authentik embedded outpost) answer /info with a redirect that fetch follows to the
// portal's 200 HTML login page. The detector supports that shape (status 200 + off-origin
// finalUrl / portal markers), but the plumbing only fed it ApiError (!ok) failures — a 200
// HTML page surfaced as a raw JSON-parse error instead of the portal flow.

const BASE = "http://spool.local:7912";

function htmlResponse(url: string, body: string): Response {
  return {
    ok: true,
    status: 200,
    url,
    text: async () => body,
    json: async () => JSON.parse(body),
  } as unknown as Response;
}

function jsonResponse(url: string, body: unknown): Response {
  return {
    ok: true,
    status: 200,
    url,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("probeServer forward-auth detection (#222)", () => {
  it("routes a 200 HTML portal page reached via redirect to the ForwardAuthError flow", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => htmlResponse("https://auth.example.com/?rd=http://spool.local:7912", "<html>Sign in</html>")),
    );

    await expect(probeServer(BASE)).rejects.toBeInstanceOf(ForwardAuthError);
  });

  it("routes a same-origin 200 page naming a known portal to the ForwardAuthError flow", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => htmlResponse(`${BASE}/api/v1/info`, "<html><title>Authelia</title></html>")),
    );

    await expect(probeServer(BASE)).rejects.toBeInstanceOf(ForwardAuthError);
  });

  it("surfaces a same-origin non-JSON page without portal signals as a typed ApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => htmlResponse(`${BASE}/api/v1/info`, "<html>this is not spoolman</html>")),
    );

    await expect(probeServer(BASE)).rejects.toBeInstanceOf(ApiError);
  });

  it.each([true, false])("opens the built-in login when /info requires a bearer (accounts=%s)", async (accounts_enabled) => {
    const status = { auth_required: true, accounts_enabled, passkeys_enabled: accounts_enabled };
    const fetch = vi.fn(async (url: string) =>
      url.endsWith("/auth/status")
        ? jsonResponse(url, status)
        : new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }),
    );
    vi.stubGlobal("fetch", fetch);

    expect(await probeServer(BASE + "/spoolman")).toEqual({ info: null, auth: status });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      BASE + "/spoolman/api/v1/info",
      BASE + "/spoolman/api/v1/auth/status",
    ]);
  });

  it("retains the portal sign-in when the gateway also protects /auth/status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('<a href="https://auth.example.com/">login</a>', {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer" },
      })),
    );
    await expect(probeServer(BASE)).rejects.toMatchObject({ authUrl: "https://auth.example.com/" });
  });

  it("still resolves a healthy server", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/auth/status")
          ? jsonResponse(String(url), { auth_required: false, accounts_enabled: false })
          : jsonResponse(String(url), { version: "2026.7.10" }),
      ),
    );

    const result = await probeServer(BASE);
    expect(result).toEqual({ info: { version: "2026.7.10" }, auth: { auth_required: false, accounts_enabled: false } });
  });
});
