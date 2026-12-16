import { expect, test } from "@playwright/test";
import { unique } from "./helpers";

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
      page.on("websocket", (socket) => {
        if (new URL(socket.url()).pathname.endsWith("/api/v1/order")) orderSockets++;
      });
      page.on("request", (read) => {
        if (read.method() === "GET" && new URL(read.url()).pathname.endsWith("/api/v1/order")) {
          orderHistoryReads++;
        }
      });
      // The server's ping reply confirms the real order subscription is ready before we mutate.
      await page.addInitScript(() => {
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = class extends NativeWebSocket {
          constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
            super(...args);
            if (!new URL(this.url).pathname.endsWith("/api/v1/order")) return;
            this.addEventListener("message", ({ data }) => {
              if (JSON.parse(data).status === "healthy") {
                document.documentElement.setAttribute("data-test-order-socket", "ready");
              }
            });
            this.addEventListener("open", () => this.send("ping"), { once: true });
          }
        };
      });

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
        !url.search && /\/api\/v1\/(filament|setting\/low_stock_fallback_g)$/.test(url.pathname);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(isLowStockInput, async (route) => {
        const read = route.request();
        if (read.method() !== "GET") return route.fallback();
        const input = new URL(read.url()).pathname.endsWith("/filament") ? "filaments" : "fallback";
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
            url.pathname.endsWith("/api/v1/filament") && !url.search;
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
    } finally {
      await page.close();
      for (const id of orderIds) {
        await expect(await request.delete(api(`order/${id}`))).toBeOK();
      }
      await expect(await request.delete(api(`filament/${filamentId}?cascade=true`))).toBeOK();
    }
  });
}
