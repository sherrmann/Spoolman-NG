import { expect, test, type Page } from "@playwright/test";
import { openOrdersFor, seedInventory, seedLowFilament, thresholdOf, type Seeded } from "./helpers";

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

test("looks up plain store links on demand from Low Stock and filament details", async ({ page, request }) => {
  const filament = await seedLowFilament(request, "StoreLinks");
  const url = "https://shop.example.test/catalog/spools/00123456";
  let lookups = 0;
  let writes = 0;
  let externalRequests = 0;
  page.on("request", (req) => {
    if (req.url().includes("/api/v1/") && !["GET", "HEAD"].includes(req.method())) writes++;
    if (req.url().startsWith("https://shop.example.test/")) externalRequests++;
  });
  await page.route("**/api/v1/setting/purchase_regions", (route) =>
    route.fulfill({ json: { value: JSON.stringify(["CH", "EU"]) } })
  );
  await page.route(`**/api/v1/filament/${filament.id}/purchase-options`, async (route) => {
    expect(route.request().method()).toBe("GET");
    lookups++;
    if (lookups === 2) return route.fulfill({ status: 503 });
    return route.fulfill({
      json: lookups === 1 ? [{ store: "Fixture Shop", url, ships_to: ["CH"] }] : [],
    });
  });
  await openLowStock(page);
  const target = row(page, filament.name);
  const button = target.getByRole("button", { name: "Store links", exact: true });
  await expect(button).toBeVisible();
  expect(lookups).toBe(0);
  await button.click();
  const dialog = page.getByRole("dialog", { name: new RegExp(filament.name) });
  await expect(dialog.getByText("Fixture Shop")).toBeVisible();
  await expect(dialog.getByRole("link", { name: url })).toHaveAttribute("href", url);
  await expect(dialog.getByText("Ships to CH")).toBeVisible();
  await expect(dialog.getByText("Region filter: CH, EU")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();

  await target.getByRole("link", { name: new RegExp(filament.name) }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("sel") === `filament:${filament.id}`);
  await expect(button).toHaveCount(0);
  const inspectorButton = page.getByRole("button", { name: "Store links", exact: true });
  await expect(inspectorButton).toBeVisible();
  expect(lookups).toBe(1);
  await inspectorButton.click();
  await expect(dialog.getByRole("alert")).toHaveText("Could not load store links.");
  await dialog.getByRole("button", { name: /refresh/i }).click();
  await expect(dialog.getByText("No matching store links were returned for this filament.")).toBeVisible();
  await expect(dialog.getByRole("link")).toHaveCount(0);
  expect(lookups).toBe(3);
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.goto("/home");
  const homeButton = row(page, filament.name).getByRole("button", { name: "Store links", exact: true });
  await expect(homeButton).toBeVisible();
  expect(lookups).toBe(3);
  await homeButton.click();
  await expect(dialog.getByText("No matching store links were returned for this filament.")).toBeVisible();
  expect(lookups).toBe(4);
  expect(writes).toBe(0);
  expect(externalRequests).toBe(0);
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
