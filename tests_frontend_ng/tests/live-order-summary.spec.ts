import { expect, test, type Page } from "@playwright/test";
import { unique } from "./helpers";

async function watchInventorySockets(page: Page) {
  // A ping confirms that the server has registered the subscription.
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
        super(...args);
        const pathname = new URL(this.url).pathname;
        const resource = pathname.match(/\/api\/v1\/(order|spool)$/)?.[1];
        if (!resource) return;
        this.addEventListener("message", ({ data }) => {
          const { status, type, payload } = JSON.parse(data);
          if (status === "healthy") {
            document.documentElement.setAttribute("data-test-" + resource + "-socket", "ready");
          } else if (type === "added" && payload?.id !== undefined) {
            document.documentElement.setAttribute("data-test-" + resource + "-added", String(payload.id));
          }
        });
        this.addEventListener("open", () => this.send("ping"), { once: true });
      }
    };
  });
}

for (const path of ["/home", "/lowstock"]) {
  test(`${path} follows remote order changes without fetching order history`, async ({
    page,
    request,
    baseURL,
  }) => {
    const base = (baseURL ?? "").replace(/\/+$/, "");
    const api = (resource: string) => `${base}/api/v1/${resource}`;
    const name = unique("Live order PLA");
    const filamentResponse = await request.post(api("filament"), {
      data: {
        name,
        material: "PLA",
        density: 1.24,
        diameter: 1.75,
        weight: 1000,
        low_stock_threshold: 150,
      },
    });
    await expect(filamentResponse).toBeOK();
    const { id: filamentId } = (await filamentResponse.json()) as { id: number };
    const orderIds = new Set<number>();
    try {
      await expect(
        await request.post(api("spool"), { data: { filament_id: filamentId, used_weight: 950 } }),
      ).toBeOK();

      let orderSockets = 0;
      let orderHistoryReads = 0;
      const inventoryReads = { spools: 0, vendors: 0 };
      page.on("websocket", (socket) => {
        if (new URL(socket.url()).pathname.endsWith("/api/v1/order")) orderSockets++;
      });
      page.on("request", (read) => {
        if (read.method() !== "GET") return;
        const { pathname } = new URL(read.url());
        if (pathname.endsWith("/api/v1/order")) orderHistoryReads++;
        if (pathname.endsWith("/api/v1/stats/home-spools")) inventoryReads.spools++;
        if (pathname.endsWith("/api/v1/vendor")) inventoryReads.vendors++;
      });
      await watchInventorySockets(page);

      await page.clock.install();
      await page.goto(`${base}${path}`);
      const originalUrl = page.url();
      const row = page.getByRole("listitem").filter({ hasText: name });
      const pill = row.getByRole("link", { name: /Ordered/ });
      const badge = page.locator("nav a", { hasText: "Low Stock" }).first().locator(".badge");
      await expect(row).toBeVisible();
      await expect(pill).toHaveCount(0);
      await expect(badge).toHaveText(/^[1-9]\d*$/);
      const initialCount = Number(await badge.textContent());
      await expect(page.locator("html")).toHaveAttribute("data-test-order-socket", "ready");
      const initialInventoryReads = { ...inventoryReads };

      async function expectBadge(count: number) {
        if (count === 0) await expect(badge).toHaveCount(0);
        else await expect(badge).toHaveText(String(count));
      }

      async function createOrder(quantity: number) {
        const response = await request.post(api("order"), {
          data: { lines: [{ filament_id: filamentId, quantity }] },
        });
        await expect(response).toBeOK();
        const order = (await response.json()) as { id: number; lines: { id: number }[] };
        orderIds.add(order.id);
        return order;
      }

      async function expectOrdered(orderId: number) {
        await expect(pill).toHaveAttribute("href", new RegExp(`/orders\\?highlight=${orderId}$`));
        await expectBadge(initialCount - 1);
      }

      const refreshReads = { filaments: 0, fallback: 0 };
      const isLowStockInput = (url: URL) =>
        !url.search && /\/api\/v1\/(stats\/home-filaments|setting\/low_stock_fallback_g)$/.test(url.pathname);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(isLowStockInput, async (route) => {
        const read = route.request();
        if (read.method() !== "GET") return route.fallback();
        const input = new URL(read.url()).pathname.endsWith("/stats/home-filaments") ? "filaments" : "fallback";
        refreshReads[input]++;
        await held;
        await route.continue();
      });

      let first: Awaited<ReturnType<typeof createOrder>>;
      try {
        first = await createOrder(2);
        await expect.poll(() => Math.min(refreshReads.filaments, refreshReads.fallback)).toBeGreaterThan(0);
        // Let both debounced consumers run while the first batch is still in flight.
        await page.clock.runFor(500);
      } finally {
        release();
      }
      await expectOrdered(first.id);
      expect(refreshReads).toEqual({ filaments: 1, fallback: 1 });
      await page.unroute(isLowStockInput);

      const arrivalUrl = api(`order/${first.id}/arrive`);
      const [summary, partial] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url());
          return response.request().method() === "GET" &&
            url.pathname.endsWith("/api/v1/stats/home-filaments") && !url.search;
        }),
        request.post(arrivalUrl, {
          data: { lines: [{ line_id: first.lines[0].id, quantity: 1 }], create_spools: false },
        }),
      ]);
      await expect(partial).toBeOK();
      expect(summary.ok()).toBe(true);
      await expectOrdered(first.id);

      await expect(await request.post(arrivalUrl, { data: { create_spools: false } })).toBeOK();
      await expect(pill).toHaveCount(0);
      await expectBadge(initialCount);

      const second = await createOrder(1);
      await expectOrdered(second.id);
      await expect(await request.delete(api(`order/${second.id}`))).toBeOK();
      orderIds.delete(second.id);
      await expect(pill).toHaveCount(0);
      await expectBadge(initialCount);
      await expect(page).toHaveURL(originalUrl);
      expect(orderSockets).toBe(1);
      expect(orderHistoryReads).toBe(0);
      if (path === "/home") {
        expect(inventoryReads).toEqual(initialInventoryReads);

        // A receipt that creates inventory publishes a spool event as well as an order event.
        await expect(page.locator("html")).toHaveAttribute("data-test-spool-socket", "ready");
        const spoolCount = page.locator(".kpi-card").first().locator(".kpi-value");
        await expect(spoolCount).toHaveText(/^\d+$/);
        const initialSpools = Number(await spoolCount.textContent());
        const third = await createOrder(1);
        await expectOrdered(third.id);
        await expect(
          await request.post(api(`order/${third.id}/arrive`), { data: { create_spools: true } }),
        ).toBeOK();
        await expect(spoolCount).toHaveText(String(initialSpools + 1));
        await expect(row).toHaveCount(0);
        await expectBadge(initialCount - 1);
      }
    } finally {
      await page.close();
      for (const id of orderIds) {
        await expect(await request.delete(api(`order/${id}`))).toBeOK();
      }
      await expect(await request.delete(api(`filament/${filamentId}?cascade=true`))).toBeOK();
    }
  });
}

for (const { path, queueSpool, retry } of [
  { path: "/home", queueSpool: false, retry: false },
  { path: "/home", queueSpool: true, retry: false },
  { path: "/lowstock", queueSpool: false, retry: true },
]) {
  const scenario = queueSpool ? "with queued inventory" : retry ? "after retrying a failed read" : "after placing an order";
  test(path + " shares one stock read with the badge " + scenario, async ({ page, request, baseURL }) => {
    const base = (baseURL ?? "").replace(/\/+$/, "");
    const api = (resource: string) => base + "/api/v1/" + resource;
    const apiPrefix = new URL(api("")).pathname;
    const name = unique("Local order PLA");
    const filamentResponse = await request.post(api("filament"), {
      data: { name, material: "PLA", density: 1.24, diameter: 1.75, weight: 1000, low_stock_threshold: 150 },
    });
    await expect(filamentResponse).toBeOK();
    const { id: filamentId } = (await filamentResponse.json()) as { id: number };
    const posted = Promise.withResolvers<number>();
    const releasePost = Promise.withResolvers<void>();
    let createdOrderId: number | undefined;
    try {
      const createSpool = () =>
        request.post(api("spool"), { data: { filament_id: filamentId, used_weight: 950 } });
      await expect(await createSpool()).toBeOK();
      await watchInventorySockets(page);
      await page.clock.install();
      await page.goto(base + path);
      const root = page.locator("html");
      await expect(root).toHaveAttribute("data-test-order-socket", "ready");
      await expect(root).toHaveAttribute("data-test-spool-socket", "ready");
      const badge = page.locator("nav a", { hasText: "Low Stock" }).first().locator(".badge");
      await expect(badge).toHaveText(/^[1-9]\d*$/);
      const initialBadge = Number(await badge.textContent());
      const row = page.getByRole("listitem").filter({ hasText: name });
      const spools = page.locator(".kpi-card").first().locator(".kpi-value");
      let initialSpools = 0;
      if (queueSpool) {
        await expect(spools).toHaveText(/^\d+$/);
        initialSpools = Number(await spools.textContent());
      }

      const action = retry ? "Create order" : "Mark as ordered";
      if (retry) {
        await row.getByRole("checkbox", { name, exact: true }).check();
        await page.getByRole("button", { name: action, exact: true }).click();
      } else {
        await row.getByRole("button", { name: action, exact: true }).click();
      }
      const dialog = page.getByRole("dialog");
      const submit = dialog.getByRole("button", { name: action, exact: true });
      await expect(submit).toBeEnabled();

      const reads = new Map<string, number>();
      page.on("request", (read) => {
        if (read.method() !== "GET") return;
        const { pathname } = new URL(read.url());
        if (!pathname.startsWith(apiPrefix)) return;
        const resource = pathname.slice(apiPrefix.length);
        reads.set(resource, (reads.get(resource) ?? 0) + 1);
      });
      const count = (resource: string) => reads.get(resource) ?? 0;
      if (retry) {
        await page.route((url) => url.pathname.endsWith("/api/v1/stats/home-filaments") && !url.search, (route) => {
          if (count("stats/home-filaments") === 1) return route.fulfill({ status: 503 });
          return route.continue();
        });
      }
      await page.route((url) => url.pathname.endsWith("/api/v1/order"), async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const response = await route.fetch();
        if (response.ok()) {
          const { id } = (await response.json()) as { id: number };
          createdOrderId = id;
          posted.resolve(id);
          await releasePost.promise;
        }
        await route.fulfill({ response });
      });

      // Deliver real order and spool events while the local POST response is held.
      const now = await page.evaluate(() => Date.now());
      await page.clock.pauseAt(new Date(now + 1000));
      await submit.click({ force: true });
      const orderId = await posted.promise;
      await expect(root).toHaveAttribute("data-test-order-added", String(orderId));
      if (queueSpool) {
        const response = await createSpool();
        await expect(response).toBeOK();
        const { id } = (await response.json()) as { id: number };
        await expect(root).toHaveAttribute("data-test-spool-added", String(id));
      }
      releasePost.resolve();
      await expect(dialog).toHaveCount(0);

      if (retry) {
        const refresh = page.getByRole("button", { name: "Refresh", exact: true });
        await expect(refresh).toBeVisible();
        await expect(badge).toHaveText(String(initialBadge));
        expect(count("stats/home-filaments")).toBe(1);
        await refresh.click({ force: true });
      }
      await expect(row.getByRole("link", { name: /Ordered/ })).toHaveAttribute(
        "href",
        new RegExp("/orders\\?highlight=" + orderId + "$"),
      );
      if (initialBadge === 1) await expect(badge).toHaveCount(0);
      else await expect(badge).toHaveText(String(initialBadge - 1));
      if (queueSpool) await expect(spools).toHaveText(String(initialSpools + 1));
      await page.clock.runFor(500);
      expect(count("stats/home-filaments")).toBe(retry ? 2 : 1);
      expect(count("filament")).toBe(0);
      expect(count("setting/low_stock_fallback_g")).toBe(retry ? 2 : 1);
      expect(count("stats/home-spools")).toBe(queueSpool ? 1 : 0);
      expect(count("vendor")).toBe(queueSpool ? 1 : 0);
    } finally {
      releasePost.resolve();
      await page.close();
      if (createdOrderId !== undefined) {
        await expect(await request.delete(api("order/" + createdOrderId))).toBeOK();
      }
      await expect(await request.delete(api("filament/" + filamentId + "?cascade=true"))).toBeOK();
    }
  });
}
