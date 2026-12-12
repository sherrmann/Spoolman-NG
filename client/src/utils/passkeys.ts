import { apiFetch } from "./authReloadHandler";
import { setApiToken } from "./apiToken";
import { getAPIURL } from "./url";

export interface Passkey {
  id: string;
  label: string;
  created: string;
  last_used: string | null;
}

interface Ceremony<T> {
  ceremony_id: string;
  publicKey: T;
}

const path = "/auth/webauthn";

export function canUsePasskeys(): boolean {
  // The Android companion runs WebAuthn in FOR_APP mode, which reports its APK's
  // signing origin. Built-in accounts accept the site's web origin.
  if (typeof window === "undefined" || ("ReactNativeWebView" in window && /android/i.test(navigator.userAgent)))
    return false;
  return (
    globalThis.isSecureContext &&
    (location.hostname === "localhost" ||
      (location.protocol === "https:" && !/^[\d.]+$/.test(location.hostname) && !location.hostname.includes(":"))) &&
    typeof navigator.credentials?.create === "function" &&
    typeof navigator.credentials?.get === "function" &&
    typeof PublicKeyCredential !== "undefined" &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.prototype.toJSON === "function"
  );
}

async function request(endpoint: string, method: string, body?: unknown): Promise<Response> {
  const res = await apiFetch(getAPIURL() + path + endpoint, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    throw new Error(error.detail || error.message || res.statusText);
  }
  return res;
}

export async function registerPasskey(label: string): Promise<void> {
  const options: Ceremony<PublicKeyCredentialCreationOptionsJSON> = await (
    await request("/register/begin", "POST")
  ).json();
  const credential = await navigator.credentials.create({
    publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey),
  });
  if (!(credential instanceof PublicKeyCredential))
    throw new DOMException("No credential returned.", "NotAllowedError");
  await request("/register/complete", "POST", {
    ceremony_id: options.ceremony_id,
    credential: credential.toJSON(),
    label,
  });
}

export async function loginWithPasskey(): Promise<void> {
  const options: Ceremony<PublicKeyCredentialRequestOptionsJSON> = await (await request("/login/begin", "POST")).json();
  const credential = await navigator.credentials.get({
    publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey),
  });
  if (!(credential instanceof PublicKeyCredential))
    throw new DOMException("No credential returned.", "NotAllowedError");
  const result = await request("/login/complete", "POST", {
    ceremony_id: options.ceremony_id,
    credential: credential.toJSON(),
  });
  setApiToken((await result.json()).access_token);
}

export async function listPasskeys(): Promise<Passkey[]> {
  return (await request("/credentials", "GET")).json();
}

export async function renamePasskey(id: string, label: string): Promise<void> {
  await request(`/credentials/${id}`, "PUT", { label });
}

export async function deletePasskey(id: string): Promise<void> {
  await request(`/credentials/${id}`, "DELETE");
}
