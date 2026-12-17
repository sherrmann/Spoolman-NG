import type { Locator } from "@playwright/test";
import dayjs from "dayjs";
import localizedFormat from "dayjs/plugin/localizedFormat.js";
import { APP_BASE_URL } from "../constants";
import { expect, test } from "../fixtures";

// #298 orders/low-stock redesign journeys: the merged per-filament Low Stock dashboard tab + full
// page + always-visible nav (Tasks 8-9), US1 mark-as-ordered (Task 10), US2 bulk order (Task 10),
// and US3 split arrival + the spool-create banner (Task 11). Follows print-dialog.spec.ts's
// conventions: seed state via `request` against the real backend, click antd controls by their
// visible text, and never touch the real Print pipeline (not applicable here).

dayjs.extend(localizedFormat);

type APIRequestContext = import("@playwright/test").APIRequestContext;

async function seedFilament(
  request: APIRequestContext,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<number> {
  const fil = await (
    await request.post(`${APP_BASE_URL}/api/v1/filament`, {
      data: { name, density: 1.24, diameter: 1.75, weight: 1000, ...extra },
    })
  ).json();
  return fil.id as number;
}

async function seedSpool(request: APIRequestContext, filamentId: number, usedWeight: number): Promise<number> {
  const spool = await (
    await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: filamentId, used_weight: usedWeight },
    })
  ).json();
  return spool.id as number;
}

async function seedOrder(
  request: APIRequestContext,
  lines: { filament_id: number; quantity: number }[],
  extra: Record<string, unknown> = {},
): Promise<{ id: number; lines: { id: number; quantity: number }[] }> {
  return await (await request.post(`${APP_BASE_URL}/api/v1/order`, { data: { lines, ...extra } })).json();
}

test.describe("Home order dialog", () => {
  test.use({ serviceWorkers: "block" });

  test("loads on demand and stays closed when Escape cancels a pending open", async ({ page, request }) => {
    const name = `Deferred order ${Date.now()}`;
    const id = await seedFilament(request, name, { low_stock_threshold: 500 });
    const chunk = "**/assets/markOrderedDialog-*.js";
    const reads: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (/\/assets\/markOrderedDialog-.*\.js$|\/api\/v1\/shop$/.test(path)) reads.push(path);
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    try {
      await seedSpool(request, id, 700);
      await page.goto(APP_BASE_URL, { waitUntil: "networkidle" });
      const row = page.locator(".low-stock-item", { hasText: name });
      const opener = row.getByRole("button", { name: "Mark as ordered" });
      await expect(opener).toBeVisible();
      expect(reads).toEqual([]);

      await page.route(chunk, async (route) => {
        await held;
        await route.continue();
      });
      const pending = page.waitForRequest(chunk);
      await opener.press("Enter");
      await pending;
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("Loading");
      // Ant transfers focus at the end of its opening animation.
      await expect(dialog.locator(":focus")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();

      const lateResponse = page.waitForResponse(chunk);
      release();
      await (await lateResponse).finished();
      await page.waitForLoadState("networkidle");
      await expect(dialog).toHaveCount(0);
      expect(reads).not.toContain("/api/v1/shop");

      await opener.press("Enter");
      await expect(dialog).toContainText(`Mark "${name}" as ordered`);
      await expect(dialog.getByRole("combobox", { name: "Shop" })).toBeVisible();
      await expect(dialog.locator(".ant-picker input")).toHaveValue(dayjs().format("L"));
      await expect(dialog.locator(":focus")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(opener).toBeFocused();
    } finally {
      release();
      await expect(await request.delete(`${APP_BASE_URL}/api/v1/filament/${id}?cascade=true`)).toBeOK();
    }
  });
});

test.describe("orders and low-stock journeys", () => {
  test("administrators can edit store links and restore visibility from General settings", async ({
    page,
    request,
  }) => {
    const name = `Regional store links ${Date.now()}`;
    const filamentId = await seedFilament(request, name);
    const keys = ["purchase_links_enabled", "purchase_regions"];
    const endpoint = (key: string) => `${APP_BASE_URL}/api/v1/setting/${key}`;
    const read = async (key: string) => (await request.get(endpoint(key))).json();
    const before = await Promise.all(keys.map(read));
    const visible = page.getByRole("checkbox", { name: "Show store links" });
    const input = page.getByRole("textbox", { name: "Shipping regions" });
    const save = page.getByRole("button", { name: "Save", exact: true });
    const action = page.getByRole("button", { name: "Store links", exact: true });
    try {
      await page.goto(`${APP_BASE_URL}/settings`);
      await expect(visible).toBeChecked();
      await input.fill(" ch, de,, CH, EU ");
      await visible.uncheck();
      await save.click();
      await expect(input).toHaveValue("CH, DE, EU");
      await page.goto(`${APP_BASE_URL}/filament/show/${filamentId}`);
      await expect(page.getByText(name).first()).toBeVisible();
      await expect(action).toHaveCount(0);

      await page.goto(`${APP_BASE_URL}/settings`);
      await expect(input).toHaveValue("CH, DE, EU");
      await expect(visible).not.toBeChecked();
      await visible.check();
      await save.click();
      await expect.poll(async () => (await read(keys[0])).value).toBe("true");
      await page.goto(`${APP_BASE_URL}/filament/show/${filamentId}`);
      await action.click();
      await expect(page.getByRole("dialog")).toContainText("Region filter: CH, DE, EU");
    } finally {
      for (const [i, key] of keys.entries()) {
        const response = await request.post(endpoint(key), {
          headers: { "Content-Type": "application/json" },
          data: JSON.stringify(before[i].is_set ? before[i].value : "null"),
        });
        expect(response.ok()).toBeTruthy();
      }
    }
  });

  test("looks up store links on demand from Home, Low Stock and filament details", async ({
    page,
    request,
    context,
  }) => {
    const name = `Store links ${Date.now()}`;
    const filamentId = await seedFilament(request, name, { low_stock_threshold: 500 });
    await seedSpool(request, filamentId, 700);

    const plainUrl = "https://shop.example/filament/00127";
    const lookups: string[] = [];
    const storeVisits: string[] = [];
    const writes: string[] = [];
    page.on("request", (req) => {
      if (req.url().startsWith(`${APP_BASE_URL}/api/v1/`) && !["GET", "HEAD", "OPTIONS"].includes(req.method())) {
        writes.push(`${req.method()} ${req.url()}`);
      }
    });
    await context.route("https://shop.example/**", (route) => {
      storeVisits.push(route.request().url());
      return route.abort();
    });
    let result: "offers" | "error" | "empty" = "offers";
    await page.route("**/api/v1/setting/purchase_regions", (route) => route.fulfill({ json: { value: '["CH"]' } }));
    await page.route("**/api/v1/filament/*/purchase-options", (route) => {
      lookups.push(`${route.request().method()} ${route.request().url()}`);
      if (result === "error") return route.abort("failed");
      return route.fulfill({
        json: result === "empty" ? [] : [{ store: "Example", ships_to: ["CH", "DE"], url: plainUrl }],
      });
    });
    const lookupUrl = `${APP_BASE_URL}/api/v1/filament/${filamentId}/purchase-options`;
    const dialog = page.getByRole("dialog", { name: `Store links for ${name}` });
    const homeRow = page.locator(".low-stock-item", { hasText: name });
    const lowStockRow = page.locator(".lowstock-list .ant-card", { hasText: name });
    const action = { name: "Store links", exact: true };
    async function verifyOffers(trigger: Locator, priorLookups: number) {
      await expect(trigger).toBeVisible();
      expect(lookups).toHaveLength(priorLookups);
      await trigger.press("Enter");
      await expect(dialog.getByText("Region filter: CH")).toBeVisible();
      await expect(dialog.getByText("Ships to CH, DE")).toBeVisible();
      await expect(dialog.getByRole("link", { name: plainUrl })).toHaveAttribute("href", plainUrl);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
    }

    await page.goto(`${APP_BASE_URL}/`);
    await page.getByRole("tab", { name: "Low Stock" }).click();
    await verifyOffers(homeRow.getByRole("button", action), 0);

    await page.getByRole("link", { name: "Low Stock", exact: true }).click();
    await verifyOffers(lowStockRow.getByRole("button", action), 1);

    await lowStockRow.getByText(name, { exact: true }).click();
    await expect(page).toHaveURL(`${APP_BASE_URL}/filament/show/${filamentId}`);
    await expect(lowStockRow).toBeHidden();
    const trigger = page.getByRole("button", action);
    await verifyOffers(trigger, 2);
    result = "error";
    await trigger.press("Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Could not load store links.");
    await expect(dialog.getByRole("link")).toHaveCount(0);
    await expect(dialog.locator(":focus")).toHaveCount(1);
    result = "offers";
    await dialog.getByRole("button", { name: "Refresh" }).press("Enter");
    await expect(dialog.getByRole("link", { name: plainUrl })).toHaveAttribute("href", plainUrl);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();

    result = "empty";
    await trigger.press("Enter");
    await expect(dialog.getByText("No matching store links were returned for this filament.")).toBeVisible();
    await expect(dialog.getByRole("link")).toHaveCount(0);
    expect(lookups).toEqual(Array(6).fill(`GET ${lookupUrl}`));
    expect(storeVisits).toEqual([]);
    expect(writes).toEqual([]);
    const response = await request.get(`${APP_BASE_URL}/api/v1/filament/${filamentId}`);
    expect(response.ok()).toBeTruthy();
    const filament = await response.json();
    expect(filament.id).toBe(filamentId);
    expect(filament.on_order).toBeFalsy();
  });

  test("merged low-stock sections + nav: a single Low Stock tab, no Shopping List tab, both nav items always visible", async ({
    page,
    request,
  }) => {
    const ts = Date.now();
    // Below its own threshold (300 remaining <= 500 explicit) — lands in the "explicit" section.
    const explicitId = await seedFilament(request, `LSExplicit ${ts}`, { low_stock_threshold: 500 });
    await seedSpool(request, explicitId, 700);
    // No threshold, but below the 200 g global fallback (100 remaining) — the "fallback" section.
    const fallbackId = await seedFilament(request, `LSFallback ${ts}`);
    await seedSpool(request, fallbackId, 900);

    await page.goto(`${APP_BASE_URL}/`);
    // Force the tab active regardless of which query (spools vs. filaments) settles first — the
    // dashboard's Tabs only reads hasLowStock for its *initial* defaultActiveKey (#298 known race).
    await page.getByRole("tab", { name: "Low Stock" }).click();

    await expect(page.getByRole("tab", { name: "Low Stock" })).toHaveCount(1);
    await expect(page.getByRole("tab", { name: "Shopping List" })).toHaveCount(0);
    await expect(page.getByText("Below your set threshold")).toBeVisible();
    await expect(page.getByText("Below the 200 g default")).toBeVisible();

    // Always-visible nav (US5 amended) — present with or without any low-stock filament. Exact
    // names disambiguate from the KPI cards (e.g. the "Total Stock" card's "N LOW STOCK" footer).
    await expect(page.getByRole("link", { name: "Low Stock", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Orders", exact: true })).toBeVisible();
  });

  test("mark-as-ordered (US1): fills shop + quantity/price, defaults the order date to today, and shows the Ordered pill", async ({
    page,
    request,
  }) => {
    const ts = Date.now();
    const name = `MarkOrdered ${ts}`;
    const filamentId = await seedFilament(request, name, { low_stock_threshold: 500 });
    await seedSpool(request, filamentId, 700); // remaining 300 <= 500

    await page.goto(`${APP_BASE_URL}/lowstock`);
    const row = page.locator(".lowstock-list .ant-card", { hasText: name });
    await row.getByRole("button", { name: "Mark as ordered" }).click();

    const modal = page.locator(".ant-modal-content").last();
    const dialogTitle = `Mark "${name}" as ordered`;
    await expect(modal.getByText(dialogTitle)).toBeVisible();

    // Shop AutoComplete: typing a brand-new name creates it inline on submit. Its placeholder is a
    // decorative span rather than a native `placeholder` attribute, so target it by role instead.
    await modal.getByRole("combobox", { name: "Shop" }).fill("Acme Filaments");

    // Order-date DatePicker defaults to today (spec amendment de57697), backdatable but untouched here.
    const todayLabel = dayjs().format("L");
    await expect(modal.locator(".ant-picker input")).toHaveValue(todayLabel);

    await modal.locator(".ant-form-item", { hasText: "Quantity" }).getByRole("spinbutton").fill("2");
    await modal.locator(".ant-form-item", { hasText: "Price / spool" }).getByRole("spinbutton").fill("19.99");

    await modal.getByRole("button", { name: "Mark as ordered" }).click();
    await expect(page.getByText(dialogTitle)).toBeHidden();

    // The calm blue "Ordered · today · <shop>" pill replaces the per-row action button.
    await expect(row.getByText(/Ordered.*Acme Filaments/)).toBeVisible();
    await expect(row.getByRole("button", { name: "Mark as ordered" })).toHaveCount(0);

    const filResp = await (await request.get(`${APP_BASE_URL}/api/v1/filament/${filamentId}`)).json();
    expect(filResp.on_order?.order_id).toBeGreaterThan(0);
  });

  test("bulk order (US2): multi-select two rows, create one order, and both rows get the Ordered pill", async ({
    page,
    request,
  }) => {
    const ts = Date.now();
    const nameA = `BulkA ${ts}`;
    const nameB = `BulkB ${ts}`;
    const filA = await seedFilament(request, nameA, { low_stock_threshold: 500 });
    await seedSpool(request, filA, 700); // remaining 300
    const filB = await seedFilament(request, nameB);
    await seedSpool(request, filB, 900); // remaining 100 (fallback)

    await page.goto(`${APP_BASE_URL}/lowstock`);
    await page.getByLabel(nameA).click();
    await page.getByLabel(nameB).click();

    await page.getByRole("button", { name: "Create order" }).click();

    const modal = page.locator(".ant-modal-content").last();
    const dialogTitle = "Create order — 2 selected";
    await expect(modal.getByText(dialogTitle)).toBeVisible();

    const shopName = `Bulk Shop ${ts}`;
    await modal.getByRole("combobox", { name: "Shop" }).fill(shopName);
    await modal.locator("tr", { hasText: nameA }).getByRole("spinbutton").fill("3");
    await modal.locator("tr", { hasText: nameB }).getByRole("spinbutton").fill("2");

    await modal.getByRole("button", { name: "Create order" }).click();
    await expect(page.getByText(dialogTitle)).toBeHidden();

    // The Orders page is always in the nav (US5) and lists the new order summarising both filaments.
    await page.goto(`${APP_BASE_URL}/orders`);
    const orderRow = page.locator("tr.ant-table-row", { hasText: shopName });
    await expect(orderRow.getByText("2 filaments")).toBeVisible();
    await expect(orderRow.getByText("Open — 5 outstanding")).toBeVisible();

    await page.goto(`${APP_BASE_URL}/lowstock`);
    await expect(page.locator(".lowstock-list .ant-card", { hasText: nameA }).getByText(/Ordered/)).toBeVisible();
    await expect(page.locator(".lowstock-list .ant-card", { hasText: nameB }).getByText(/Ordered/)).toBeVisible();
  });

  test("split arrival (US3): a partial delivery keeps the order Open, and the spool-create banner offers to finish it", async ({
    page,
    request,
  }) => {
    const ts = Date.now();
    const name = `SplitArrive ${ts}`;
    const filamentId = await seedFilament(request, name);
    const order = await seedOrder(request, [{ filament_id: filamentId, quantity: 4 }]);
    const orderId = order.id;
    // No order_number set — exercises the numberless-order fallback (Task 11 review carry-over:
    // arriveModal's orderLabel must render a single "#", not "##").
    const numberLabel = `#${orderId}`;

    await page.goto(`${APP_BASE_URL}/orders`);
    const orderRow = page.locator("tr.ant-table-row").filter({ has: page.getByText(numberLabel, { exact: true }) });
    await page.setViewportSize({ width: 320, height: 720 });
    await orderRow.scrollIntoViewIfNeeded();
    const arrival = orderRow.getByRole("button", { name: "Arrived…" });
    await expect(arrival).toBeInViewport({ ratio: 1 });
    await expect(orderRow.locator(".order-state")).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 1280, height: 800 });
    await orderRow.getByRole("button", { name: "Arrived…" }).click();

    const modal = page.locator(".ant-modal-content").last();
    const dialogTitle = `What arrived from order ${numberLabel}?`;
    await expect(modal.getByText(dialogTitle)).toBeVisible();
    await expect(modal.getByText(`What arrived from order #${numberLabel}?`)).toHaveCount(0);

    // Deliver 2 of the 4 ordered — splits the line; create_spools stays on (default).
    await modal.getByRole("spinbutton").fill("2");
    await expect(modal.getByText("2 will arrive, 2 stay on order")).toBeVisible();

    await modal.getByRole("button", { name: "Mark arrived" }).click();
    await expect(page.getByText(dialogTitle)).toBeHidden();

    const spoolsResp = await (await request.get(`${APP_BASE_URL}/api/v1/spool?filament_id=${filamentId}`)).json();
    expect(spoolsResp.length).toBe(2);

    const refreshedRow = page.locator("tr.ant-table-row").filter({ has: page.getByText(numberLabel, { exact: true }) });
    await expect(refreshedRow.getByText("2 of 4 arrived")).toBeVisible();
    await expect(refreshedRow.getByText("Open — 2 outstanding")).toBeVisible();

    // The spool-create banner offers to finish the still-outstanding line from here.
    await page.goto(`${APP_BASE_URL}/spool/create?filament_id=${filamentId}`);
    await expect(page.getByText(`This filament is on order (order ${numberLabel})`)).toBeVisible();
  });

  test("order details modal (gate-feedback item #5): the row expander is gone, clicking the order # opens an editable modal (not a new tab), and editing a line's quantity updates the lines summary; delete is API-asserted", async ({
    page,
    request,
  }) => {
    const ts = Date.now();
    const nameA = `DetailsA ${ts}`;
    const nameB = `DetailsB ${ts}`;
    const filA = await seedFilament(request, nameA);
    const filB = await seedFilament(request, nameB);
    const orderUrl = "https://example.com/orders/4711";
    const order = await seedOrder(
      request,
      [
        { filament_id: filA, quantity: 2 },
        { filament_id: filB, quantity: 3 },
      ],
      { order_number: "4711", url: orderUrl },
    );
    // The seeded order has its own order_number, so the cell shows that instead of the "#id"
    // fallback (that fallback is exercised by the split-arrival test above).
    const numberLabel = "4711";

    await page.goto(`${APP_BASE_URL}/orders`);
    const orderRow = page.locator("tr.ant-table-row").filter({ has: page.getByText(numberLabel, { exact: true }) });
    // Gate-feedback item #4: the antd Table "+" row expander is gone entirely.
    await expect(orderRow.locator(".ant-table-row-expand-icon")).toHaveCount(0);
    await expect(orderRow.getByText("0 of 5 arrived")).toBeVisible();

    // Gate-feedback (order-link click conflict): the order # cell used to also be an
    // `<a target="_blank">` when the order carried a URL, so clicking it opened a new tab *and*
    // the details modal. It's plain text now — clicking it opens only the modal, and no second
    // page/tab appears in the browser context.
    await orderRow.getByText(numberLabel, { exact: true }).click();
    expect(page.context().pages()).toHaveLength(1);

    const modal = page.locator(".ant-modal-content").last();
    const dialogTitle = `Order ${numberLabel}`;
    await expect(modal.getByText(dialogTitle)).toBeVisible();

    // The modal is the one place the order's URL is a link now.
    const modalLink = modal.locator(".order-details-link a");
    await expect(modalLink).toHaveAttribute("href", orderUrl);
    await expect(modalLink).toHaveText(orderUrl);

    // Both lines are still outstanding, so both show editable quantity/price inputs. Bump the
    // first line's (nameA, quantity 2) delivered count up to 6 — the arrived line case is covered
    // by the split-arrival test above (buildEditedLines's read-only path is unit-tested directly).
    await modal.locator(".order-details-line", { hasText: nameA }).getByRole("spinbutton").first().fill("6");
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText(dialogTitle)).toBeHidden();

    // 6 (edited) + 3 (untouched) = 9 total, still nothing arrived.
    const refreshedRow = page.locator("tr.ant-table-row").filter({ has: page.getByText(numberLabel, { exact: true }) });
    await expect(refreshedRow.getByText("0 of 9 arrived")).toBeVisible();

    // Delete + its lines-cascade is asserted directly against the API rather than through the
    // confirm-dialog UI, per the gate feedback.
    const deleteResp = await request.delete(`${APP_BASE_URL}/api/v1/order/${order.id}`);
    expect(deleteResp.ok()).toBeTruthy();
    const remainingOrders: { id: number }[] = await (await request.get(`${APP_BASE_URL}/api/v1/order`)).json();
    expect(remainingOrders.some((o) => o.id === order.id)).toBe(false);
  });
});
