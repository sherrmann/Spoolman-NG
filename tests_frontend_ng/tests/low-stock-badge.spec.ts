import { expect, test, type Page, type Request } from "@playwright/test";
import { unique } from "./helpers";

// The server's ping reply confirms the real order subscription is ready before we mutate.
async function trackOrderSocket(page: Page) {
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
}

test("/help refreshes just the badge count and supersedes a late startup read", async ({ page, request, baseURL }) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  const api = (resource: string) => `${base}/api/v1/${resource}`;
  async function create(resource: string, data: Record<string, unknown>): Promise<{ id: number }> {
    const response = await request.post(api(resource), { data });
    await expect(response).toBeOK();
    return response.json();
  }

  const filament = await create("filament", {
    name: unique("Help badge PLA"),
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
    low_stock_threshold: 150,
  });
  let orderId: number | undefined;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    // No active spools means zero grams. The open order initially excludes this filament.
    orderId = (await create("order", {
      lines: [{ filament_id: filament.id, quantity: 1 }],
    })).id;
    await trackOrderSocket(page);
    const inventoryReads: string[] = [];
    page.on("request", (read) => {
      const { pathname } = new URL(read.url());
      if (read.method() === "GET" && /\/api\/v1\/(filament|stats\/home-filaments|setting\/low_stock_fallback_g)$/.test(pathname)) {
        inventoryReads.push(pathname);
      }
    });
    let countReads = 0;
    let startup: Request | undefined;
    let original: number | undefined;
    await page.route("**/api/v1/stats/low-stock-count", async (route) => {
      expect(route.request().method()).toBe("GET");
      if (++countReads !== 1) return route.continue();
      startup = route.request();
      const response = await route.fetch();
      await expect(response).toBeOK();
      original = (await response.json()).count;
      await held;
      await route.fulfill({ response });
    });
    await page.goto(`${base}/help`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("html")).toHaveAttribute("data-test-order-socket", "ready");
    await expect.poll(() => original).toBeDefined();
    await expect(await request.delete(api(`order/${orderId}`))).toBeOK();
    orderId = undefined;

    const badge = page.locator("nav a", { hasText: "Low Stock" }).first().locator(".badge");
    const current = String(original! + 1);
    await expect(badge).toHaveText(current);
    release();
    await page.unrouteAll({ behavior: "wait" });
    // Wait for the browser to finish handling the superseded request before rechecking the UI.
    expect(await startup!.response()).toBeNull();
    await expect(badge).toHaveText(current);
    expect(countReads).toBe(2);
    expect(inventoryReads).toEqual([]);
  } finally {
    release();
    await page.close();
    if (orderId !== undefined) await expect(await request.delete(api(`order/${orderId}`))).toBeOK();
    await expect(await request.delete(api(`filament/${filament.id}?cascade=true`))).toBeOK();
  }
});
