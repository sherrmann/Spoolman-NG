import { expect, test } from "@playwright/test";

test("global search supports keyboard selection and closes when Tab leaves the suggestions", async ({ page }) => {
  await page.goto("/");
  const search = page.locator("header .search-box input").first();
  await search.focus();
  const panel = page.getByRole("listbox", { name: "Search" });
  await expect(panel).toBeVisible();
  await search.press("ArrowDown");
  await expect(panel.locator("a.active")).toBeVisible();
  const lastSuggestion = panel.getByRole("link").last();
  await lastSuggestion.focus();
  await expect(panel).toBeVisible();
  await lastSuggestion.press("Tab");
  await expect(panel).toBeHidden();
});

test("the new filament form keeps keyboard focus inside Add spools until Escape", async ({
  page,
}) => {
  await page.goto("/");
  const opener = page
    .locator("header")
    .getByRole("button", { name: "Add spools" })
    .filter({ visible: true })
    .first();
  await opener.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Add spools" });
  await dialog
    .getByRole("button", { name: /^Create a new filament/ })
    .press("Enter");
  await expect(
    dialog.getByPlaceholder("e.g. PolyTerra Matte Sage"),
  ).toBeFocused();
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  await close.press("Shift+Tab");
  await expect
    .poll(() =>
      dialog.evaluate((element) => element.contains(document.activeElement)),
    )
    .toBe(true);
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test("the QR scanner wraps keyboard focus and returns it on Escape", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException("Camera permission denied", "NotAllowedError");
    };
  });
  // Keep the camera and move modes independent of the server's optional features.
  await page.route("**/api/v1/setting/", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/nfc/status", (route) =>
    route.fulfill({ json: { enabled: false, status: "disabled" } }),
  );

  await page.goto("/home");
  const opener = page
    .locator("header")
    .getByRole("button", { name: "QR Code Scanner", exact: true })
    .filter({ visible: true })
    .first();
  await opener.press("Enter");

  const dialog = page.getByRole("dialog", { name: "QR Code Scanner", exact: true });
  await expect(dialog.getByText("You have not allowed access to the camera.")).toBeVisible();
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const move = dialog.getByRole("button", { name: "Move spool", exact: true });
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(move).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();

  // A control that disappears or becomes disabled can leave focus on the document body.
  await close.blur();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await close.blur();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test.describe("when Add spools is loading for the first time", () => {
  test.use({ serviceWorkers: "block" });

  test("the loading dialog blocks the scanner and Escape returns focus", async ({ page }) => {
    await page.goto("/home", { waitUntil: "networkidle" });
    const header = page.locator("header");
    const opener = header.getByRole("button", { name: "Add spools", exact: true }).filter({ visible: true }).first();
    const scanner = header.getByRole("button", { name: "QR Code Scanner", exact: true }).first();
    const scannerBounds = await scanner.boundingBox();
    if (!scannerBounds) throw new Error("Scanner opener is missing");

    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      (url) => url.pathname.includes("/_app/immutable/") && url.pathname.endsWith(".js"),
      async (route) => {
        await held;
        await route.continue();
      },
    );

    try {
      await opener.press("Enter");
      const pending = page.getByRole("dialog", { name: "Loading", exact: true });
      await expect(pending.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
      await page.mouse.click(scannerBounds.x + scannerBounds.width / 2, scannerBounds.y + scannerBounds.height / 2);
      await expect(page.getByRole("dialog", { name: "QR Code Scanner", exact: true })).toHaveCount(0);
      await expect(pending).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(pending).toHaveCount(0);
      await expect(opener).toBeFocused();
      release();
      await opener.press("Enter");
      const form = page.getByRole("dialog", { name: "Add spools", exact: true });
      await expect(form.locator("input.search-big")).toBeFocused();
    } finally {
      release();
    }
  });
});

test.describe("when the scanner is loading for the first time", () => {
  test.use({ serviceWorkers: "block" });

  test("cancelling the scanner download restores focus and leaves the camera idle", async ({ page }) => {
    await page.addInitScript(() => {
      let requests = 0;
      navigator.mediaDevices.getUserMedia = async () => {
        document.documentElement.dataset.testCameraRequests = String(++requests);
        throw new DOMException("Camera permission denied", "NotAllowedError");
      };
    });
    await page.goto("/home", { waitUntil: "networkidle" });
    const opener = page
      .locator("header")
      .getByRole("button", { name: "QR Code Scanner", exact: true })
      .filter({ visible: true })
      .first();
    const pending = page.getByRole("dialog", { name: "Loading", exact: true });
    const cancel = pending.getByRole("button", { name: "Cancel", exact: true });
    const scanner = page.getByRole("dialog", { name: "QR Code Scanner", exact: true });
    const cameraRequests = () => page.locator("html").getAttribute("data-test-camera-requests").then(Number);

    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const scripts = new Set<string>();
    await page.route(
      (url) => url.pathname.includes("/_app/immutable/") && url.pathname.endsWith(".js"),
      async (route) => {
        scripts.add(route.request().url());
        await held;
        await route.continue();
      },
    );

    try {
      await opener.press("Enter");
      await expect(pending.and(page.locator("dialog:modal"))).toBeVisible();
      await expect(cancel).toBeFocused();
      await expect.poll(() => scripts.size).toBeGreaterThan(0);
      await page.keyboard.press("Escape");
      await expect(pending).toHaveCount(0);
      await expect(opener).toBeFocused();

      await opener.press("Enter");
      await expect(cancel).toBeFocused();
      await cancel.press("Enter");
      await expect(pending).toHaveCount(0);
      await expect(opener).toBeFocused();

      release();
      // Wait for the same browser modules and a render before checking for a late open.
      await page.evaluate(async (urls) => {
        await Promise.all(urls.map((url) => import(url)));
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      }, [...scripts]);
      await expect(scanner).toHaveCount(0);
      await expect(opener).toBeFocused();
      expect(await cameraRequests()).toBe(0);

      await opener.press("Enter");
      await expect(scanner).toBeVisible();
      await expect(scanner).toContainText("You have not allowed access to the camera.");
      expect(await cameraRequests()).toBeGreaterThan(0);
    } finally {
      release();
    }
  });
});
