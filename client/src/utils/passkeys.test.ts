import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./authReloadHandler", () => ({ apiFetch: vi.fn() }));
import { canUsePasskeys } from "./passkeys";

const android = "Mozilla/5.0 (Linux; Android 15) Chrome/150.0 Mobile Safari/537.36";

describe("passkey browser support", () => {
  beforeEach(() => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: android, credentials: { create() {}, get() {} } });
    vi.stubGlobal("location", new URL("https://spools.example"));
    vi.stubGlobal(
      "PublicKeyCredential",
      class {
        static parseCreationOptionsFromJSON() {}
        static parseRequestOptionsFromJSON() {}
        toJSON() {}
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("allows ordinary Android Chrome and secure local development", () => {
    expect(canUsePasskeys()).toBe(true);
    vi.stubGlobal("location", new URL("http://localhost:7912/spoolman"));
    expect(canUsePasskeys()).toBe(true);
  });

  it("uses password login in the companion's Android WebView", () => {
    vi.stubGlobal("window", { ReactNativeWebView: { postMessage() {} } });
    expect(canUsePasskeys()).toBe(false);
  });

  it("requires secure context, a supported host, and browser JSON methods", () => {
    vi.stubGlobal("isSecureContext", false);
    expect(canUsePasskeys()).toBe(false);
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("location", new URL("https://127.0.0.1"));
    expect(canUsePasskeys()).toBe(false);
    vi.stubGlobal("location", new URL("https://spools.example"));
    vi.stubGlobal("PublicKeyCredential", class {});
    expect(canUsePasskeys()).toBe(false);
  });
});
