import { randomUUID } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";

const seedAdminToken = process.env.SPOOLMAN_AUTH_TOKEN ?? "spoolman-e2e-token";

function accountSettings(home: URL, client: "react" | "svelte") {
  return new URL(client === "react" ? "settings/users" : "settings", home).href;
}

function apiResponse(page: Page, url: URL, method: string) {
  return page.waitForResponse((res) => res.url() === url.href && res.request().method() === method);
}

async function enroll(page: Page, endpoint: URL, label: string): Promise<string> {
  const panel = page.getByRole("region", { name: "My passkeys" });
  await panel.getByRole("textbox", { name: "Passkey name", exact: true }).fill(label);
  const registered = apiResponse(page, endpoint, "POST");
  await panel.getByRole("button", { name: "Add passkey" }).click();
  const response = await registered;
  expect(response.ok()).toBeTruthy();
  await expect(panel.getByText(label, { exact: true })).toBeVisible();
  return (await response.json()).id;
}

async function remove(page: Page, client: "react" | "svelte", label: string) {
  const panel = page.getByRole("region", { name: "My passkeys" });
  const row = panel.getByRole("listitem").filter({ has: page.getByText(label, { exact: true }) });
  await row.getByRole("button", { name: "Delete" }).click();
  const confirm = client === "svelte" ? page.getByRole("dialog") : page.locator(".ant-popconfirm");
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(row).toHaveCount(0);
}

// This exercises the web UI's companion capability check. Native WebView and DAL require a device.
async function checkCompanionControls(browser: Browser, page: Page, settings: string) {
  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (Linux; Android 15; wv) AppleWebKit/537.36 Chrome/151.0 Mobile Safari/537.36",
    storageState: await page.context().storageState(),
  });
  try {
    await context.addInitScript(() => {
      Object.defineProperty(window, "ReactNativeWebView", { value: { postMessage() {} } });
    });
    const companion = await context.newPage();
    await companion.goto(settings);
    const panel = companion.getByRole("region", { name: "My passkeys" });
    await expect(panel.getByText("Renamed device", { exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Rename" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Delete" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Add passkey" })).toHaveCount(0);
    await companion.getByRole("button", { name: "Log out", exact: true }).click();
    const dialog = companion.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Log in", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Sign in with a passkey" })).toHaveCount(0);
  } finally {
    await context.close();
  }
}

// Each client enrolls a credential. The other client then signs in with it on the same hostname.
// Both tests run on the authenticated, migrated account instance used by users-accounts.spec.ts.
for (const client of ["react", "svelte"] as const) {
  const other = client === "react" ? "svelte" : "react";
  const role = client === "react" ? "readonly" : "admin";
  test(`${role} account enrolls in ${client} and signs in with its passkey in ${other}`, async ({
    baseURL,
    browser,
    context,
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const home = new URL(baseURL!);
    // CI binds its disposable instance to IPv4 loopback. Use the WebAuthn localhost RP.
    if (home.hostname === "127.0.0.1") home.hostname = "localhost";
    if (!home.pathname.endsWith("/")) home.pathname += "/";
    const api = (path: string) => new URL(`api/v1/auth/${path}`, home);
    const username = `passkey-${randomUUID()}`;
    const password = "synthetic-browser-account";
    const headers = { Authorization: `Bearer ${seedAdminToken}` };
    // The first user in a fresh DB is always an administrator.
    if (role === "readonly" && !(await (await request.get(api("status").href)).json()).accounts_enabled) {
      const seed = await request.post(api("users").href, {
        headers,
        data: { username: `admin-${randomUUID()}`, password, role: "admin" },
      });
      expect(seed.ok()).toBeTruthy();
    }
    const user = await request.post(api("users").href, { headers, data: { username, password, role } });
    expect(user.ok()).toBeTruthy();
    expect(await user.json()).toMatchObject({ username, role });

    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const addDevice = () =>
      cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
    const firstDevice = await addDevice();
    await context.addCookies([{ url: home.origin, name: "spoolman_ui", value: client }]);
    await page.goto(home.href);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
    await dialog.locator('input:not([type]), input[type="text"]').fill(username);
    await dialog.locator('input[type="password"]').fill(password);
    const initialLogin = apiResponse(page, api("login"), "POST");
    await dialog.getByRole("button", { name: "Log in", exact: true }).click();
    expect((await initialLogin).ok()).toBeTruthy();
    await expect(dialog).toBeHidden();

    await page.goto(accountSettings(home, client));
    const panel = page.getByRole("region", { name: "My passkeys" });
    const enrollment = api("webauthn/register/complete");
    if (client === "react") {
      await enroll(page, enrollment, "Retiring device");
      // Unplug this authenticator locally. Its registered credential must remain on the server.
      await cdp.send("WebAuthn.removeVirtualAuthenticator", firstDevice);
      await addDevice();
    }
    const id = await enroll(page, enrollment, "Test device");
    if (client === "react") {
      await expect(panel.getByText("Retiring device", { exact: true })).toBeVisible();
      await expect(panel.getByRole("listitem")).toHaveCount(2);
      await remove(page, client, "Retiring device");
    }
    await panel.getByRole("button", { name: "Rename" }).click();
    await panel.getByRole("textbox", { name: "New passkey name" }).fill("Renamed device");
    await panel.getByRole("button", { name: "Save", exact: true }).click();
    await expect(panel.getByText("Renamed device", { exact: true })).toBeVisible();
    await checkCompanionControls(browser, page, accountSettings(home, client));

    // Use the application's client switcher, which also clears the previous UI's service worker.
    await page.goto(new URL("settings", home).href);
    if (client === "react") {
      await page.getByRole("radiogroup", { name: "Interface" }).getByText("New", { exact: true }).click();
      await expect(page.getByRole("group", { name: "Interface" })).toBeVisible();
    } else {
      await page.getByRole("group", { name: "Interface" }).getByRole("button", { name: "Classic" }).click();
      await expect(page.locator("#root")).toBeVisible();
    }
    await page.goto(accountSettings(home, other));
    await expect(panel.getByText("Renamed device", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Log out", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("spoolmanApiToken"))).toBeNull();
    const signedIn = apiResponse(page, api("webauthn/login/complete"), "POST");
    await dialog.getByRole("button", { name: "Sign in with a passkey" }).click();
    expect((await signedIn).ok()).toBeTruthy();
    await expect(dialog).toBeHidden();
    const token = await page.evaluate(() => localStorage.getItem("spoolmanApiToken"));
    expect(token).toBeTruthy();
    const session = { headers: { Authorization: `Bearer ${token}` } };
    expect(await (await request.get(api("me").href, session)).json()).toMatchObject({ username, role });
    const credentials = api("webauthn/credentials");
    expect(await (await request.get(credentials.href, session)).json()).toEqual([
      expect.objectContaining({ id, label: "Renamed device", last_used: expect.any(String) }),
    ]);
    await page.goto(accountSettings(home, other));
    await remove(page, other, "Renamed device");
    expect(await (await request.get(credentials.href, session)).json()).toEqual([]);
    // The same server remains usable via ordinary password login from a raw-IP LAN URL.
    if (home.hostname === "localhost") {
      const ip = new URL(home);
      ip.hostname = "127.0.0.1";
      await context.addCookies([{ url: ip.origin, name: "spoolman_ui", value: client }]);
      await page.goto(ip.href);
      await expect(dialog.getByRole("button", { name: "Log in", exact: true })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Sign in with a passkey" })).toHaveCount(0);
    }
  });
}
