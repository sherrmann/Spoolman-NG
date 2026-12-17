import { expect, test, type Page } from "@playwright/test";
import { openOrdersFor, post, seedInventory, seedLowFilament, thresholdOf, unique, type Seeded } from "./helpers";

/**
 * The fork's Low Stock page (client_v2/src/routes/lowstock/).
 *
 * Unlike Home, this page writes: it edits a filament's threshold and places orders. So the
 * assertions here check the API afterwards rather than the DOM alone -- a row can show an
 * "Ordered" pill from optimistic local state while the request that was supposed to create the
 * order silently failed, and only the server knows which happened.
 */

let seeded: Seeded;

test.beforeAll(async ({ playwright, baseURL }) => {
  const api = await playwright.request.newContext({ baseURL });
  seeded = await seedInventory(api);
  await api.dispose();
});

async function openLowStock(page: Page) {
  await page.goto("/lowstock", { waitUntil: "networkidle" });
  await expect(page.getByRole("listitem").first()).toBeVisible();
}

const row = (page: Page, name: string) =>
  page.getByRole("listitem").filter({ hasText: name }).first();

/**
 * The count on the "Low Stock" nav tab, or 0 when no badge is rendered at all.
 *
 * `.first()` because NavTabs is mounted twice -- once for the desktop row of the top bar and
 * once for the mobile one -- and both are in the DOM at every viewport.
 */
async function navBadge(page: Page): Promise<number> {
  const badge = page.locator("nav a", { hasText: "Low Stock" }).first().locator(".badge");
  if ((await badge.count()) === 0) return 0;
  return Number((await badge.textContent())?.trim());
}

test("lists both low-stock sections and marks what is already on order", async ({ page }) => {
  await openLowStock(page);

  await expect(page).toHaveTitle(/Low Stock/);
  // Both routes into "low" are computed by different branches, so both need a row.
  await expect(row(page, seeded.explicitLowName)).toBeVisible();
  await expect(row(page, seeded.fallbackLowName)).toBeVisible();

  await expect(row(page, seeded.orderedName).locator(".pill")).toHaveText(/Ordered/);
  // The un-ordered row must not carry one, or a pill rendered unconditionally would pass above.
  await expect(row(page, seeded.fallbackLowName).locator(".pill")).toHaveCount(0);
});

test("a remote manufacturer rename updates Low Stock and the open order dialog without a vendor list", async ({
  page,
  request,
}) => {
  const vendor = await post(request, "/vendor", { name: unique("Maker") });
  const filamentIds: number[] = [];
  let removedVendor = false;
  try {
    // Empty stock qualifies under an explicit threshold, with no spool events to trigger a refresh.
    const defaults = { material: "PLA", density: 1.24, diameter: 1.75, low_stock_threshold: 100 };
    const linked = await post(request, "/filament", { ...defaults, name: unique("Linked"), vendor_id: vendor.id });
    filamentIds.push(linked.id);
    const vendorless = await post(request, "/filament", { ...defaults, name: unique("Vendorless") });
    filamentIds.push(vendorless.id);

    let vendorReads = 0;
    page.on("request", (read) => {
      if (read.method() === "GET" && new URL(read.url()).pathname.endsWith("/api/v1/vendor")) vendorReads++;
    });
    // Wait for the live subscription before publishing the rename from the other client.
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
          super(...args);
          if (!new URL(this.url).pathname.endsWith("/api/v1/vendor")) return;
          this.addEventListener("message", ({ data }) => {
            if (JSON.parse(data).status === "healthy") document.documentElement.dataset.vendorReady = "yes";
          });
          this.addEventListener("open", () => this.send("ping"), { once: true });
        }
      };
    });

    await openLowStock(page);
    await expect(page.locator("html")).toHaveAttribute("data-vendor-ready", "yes");
    const target = row(page, linked.name);
    const plain = row(page, vendorless.name).locator("a.name");
    const label = (name: string) => `${name} - ${linked.name}`;
    await expect(target.locator("a.name")).toHaveText(label(vendor.name));
    await expect(plain).toHaveText(vendorless.name);
    await target.getByRole("button", { name: /mark as ordered/i }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName(`Mark "${label(vendor.name)}" as ordered`);

    const renamed = unique("Renamed");
    await expect(await request.patch(`/api/v1/vendor/${vendor.id}`, { data: { name: renamed } })).toBeOK();
    await expect(dialog).toHaveAccessibleName(`Mark "${label(renamed)}" as ordered`);
    await expect(target.locator("a.name")).toHaveText(label(renamed));

    // The open dialog keeps the latest name even after its filament loses that manufacturer.
    await expect(await request.patch(`/api/v1/filament/${linked.id}`, { data: { vendor_id: null } })).toBeOK();
    await expect(target.locator("a.name")).toHaveText(linked.name);
    await expect(dialog).toHaveAccessibleName(`Mark "${label(renamed)}" as ordered`);
    const renamedAfterDetach = unique("Detached maker");
    await expect(await request.patch(`/api/v1/vendor/${vendor.id}`, { data: { name: renamedAfterDetach } })).toBeOK();
    await expect(dialog).toHaveAccessibleName(`Mark "${label(renamedAfterDetach)}" as ordered`);
    await expect(await request.delete(`/api/v1/vendor/${vendor.id}`)).toBeOK();
    removedVendor = true;
    await expect(dialog).toHaveAccessibleName(`Mark "${linked.name}" as ordered`);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(plain).toHaveText(vendorless.name);
    expect(vendorReads).toBe(0);
  } finally {
    await page.close();
    for (const id of filamentIds) await expect(await request.delete(`/api/v1/filament/${id}`)).toBeOK();
    if (!removedVendor) await expect(await request.delete(`/api/v1/vendor/${vendor.id}`)).toBeOK();
  }
});

test("editing a threshold persists it to the filament", async ({ page, request }) => {
  const filament = await seedLowFilament(request, "Thr");
  expect(await thresholdOf(request, filament.id)).toBeNull();

  await openLowStock(page);
  const target = row(page, filament.name);
  await target.getByRole("button", { name: /threshold/i }).click();

  // Located at page level, not inside the row: the editor renders through a portal, so it is not
  // a descendant of the row that opened it. It is also a text input with inputmode=decimal
  // rather than a number input, so it is a textbox and not a spinbutton.
  const popover = page.getByRole("dialog", { name: /threshold/i });
  await expect(popover).toBeVisible();
  const input = popover.getByRole("textbox");
  await input.fill("275");
  await input.press("Enter");

  // Polled against the API, not asserted on the button's label: the label would update from
  // local state whether or not the PATCH reached the server.
  await expect
    .poll(() => thresholdOf(request, filament.id), { timeout: 10_000 })
    .toBe(275);
});

test("marking a filament as ordered creates an open order for it", async ({ page, request }) => {
  const filament = await seedLowFilament(request, "Ord");
  expect(await openOrdersFor(request, filament.id)).toHaveLength(0);

  await openLowStock(page);
  const target = row(page, filament.name);
  await target.getByRole("button", { name: /mark as ordered/i }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /mark as ordered/i }).click();

  await expect
    .poll(() => openOrdersFor(request, filament.id).then((o) => o.length), { timeout: 10_000 })
    .toBe(1);

  // And the row reflects it without a manual reload, which is the point of refreshing on success.
  await expect(row(page, filament.name).locator(".pill")).toHaveText(/Ordered/, { timeout: 10_000 });
});

test("the dialog can be dismissed without placing an order", async ({ page, request }) => {
  const filament = await seedLowFilament(request, "Esc");

  await openLowStock(page);
  await row(page, filament.name)
    .getByRole("button", { name: /mark as ordered/i })
    .click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  expect(await openOrdersFor(request, filament.id)).toHaveLength(0);
});

test("the page scrolls inside the app shell rather than overflowing it", async ({ page }) => {
  // The same guard the Home page carries: the shell is height:100dvh and pages scroll within it.
  // A page that grows the document instead puts the bottom of the shell through its own content.
  await page.setViewportSize({ width: 700, height: 800 });
  await openLowStock(page);

  const { docScroll, viewport, pageScrolls } = await page.evaluate(() => {
    const el = document.querySelector(".page") as HTMLElement | null;
    return {
      docScroll: document.documentElement.scrollHeight,
      viewport: window.innerHeight,
      pageScrolls: el ? el.scrollHeight > el.clientHeight : false,
    };
  });

  expect(
    docScroll,
    `the document grew to ${docScroll}px against a ${viewport}px viewport`,
  ).toBeLessThanOrEqual(viewport + 1);
  expect(pageScrolls, "seeded content should overflow the pane at 700x800").toBe(true);
});

/**
 * The nav badge counts low-stock filaments that are NOT already on an order.
 *
 * Every expectation here is relative to the count read first: this suite shares one database and
 * the tests above seed low filaments of their own, so the absolute number depends on run order.
 */
test("the nav badge counts a newly low filament", async ({ page, request }) => {
  await openLowStock(page);
  const before = await navBadge(page);

  const filament = await seedLowFilament(request, "Badge");
  await page.reload({ waitUntil: "networkidle" });

  await expect(row(page, filament.name)).toBeVisible();
  await expect.poll(() => navBadge(page), { timeout: 10_000 }).toBe(before + 1);
});

test("the nav badge drops as soon as a filament is marked ordered", async ({ page, request }) => {
  const filament = await seedLowFilament(request, "BadgeOrd");

  await openLowStock(page);
  const before = await navBadge(page);
  expect(before).toBeGreaterThan(0);

  await row(page, filament.name)
    .getByRole("button", { name: /mark as ordered/i })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /mark as ordered/i }).click();

  // No reload: orders have no live channel, so this only passes if the page tells the badge's
  // shared store to refresh itself after the write succeeds.
  await expect.poll(() => navBadge(page), { timeout: 10_000 }).toBe(before - 1);
});
