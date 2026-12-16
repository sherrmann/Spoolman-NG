import { expect, test, type Page, type Request } from "@playwright/test";
import { unique } from "./helpers";

// Wait for the server to acknowledge our subscription before a write.
async function trackOrderSocket(page: Page) {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
        super(...args);
        if (!new URL(this.url).pathname.endsWith("/api/v1/order")) return;
        this.addEventListener("message", ({ data }) => {
          const event = JSON.parse(data);
          if (event.status === "healthy") {
            document.documentElement.dataset.testOrderSocket = "ready";
          } else if (event.resource === "order") {
            document.documentElement.dataset.testOrderEvent = String(event.payload?.id);
          }
        });
        this.addEventListener("open", () => this.send("ping"), { once: true });
      }
    };
  });
}

test("Orders follows remote creation, edits and deletion on one shared socket", async ({
  page,
  request,
  baseURL,
}) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  const orders = `${base}/api/v1/order`;
  const cleanup = new Set<string>();
  const row = (name: string) => page.getByRole("button", { name, exact: true });

  async function create(name: string) {
    // Orders without lines isolate order events from any filament or spool updates.
    const response = await request.post(orders, { data: { order_number: name } });
    await expect(response).toBeOK();
    const url = `${orders}/${(await response.json()).id}`;
    cleanup.add(url);
    return url;
  }

  let sockets = 0;
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname.endsWith("/api/v1/order")) sockets++;
  });
  await trackOrderSocket(page);

  const existing = unique("Existing order");
  const created = unique("Remote order");
  const edited = unique("Updated order");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    await create(existing);
    await page.goto(`${base}/orders`);
    const originalUrl = page.url();
    await expect(row(existing)).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-test-order-socket", "ready");

    const order = await create(created);
    await expect(row(created)).toBeVisible();
    await expect(await request.patch(order, { data: { order_number: edited } })).toBeOK();
    await expect(row(edited)).toBeVisible();
    await expect(row(created)).toHaveCount(0);

    // Hold the next real list snapshot until a newer deletion has removed its row.
    let stale: Request | undefined;
    await page.route(orders, async (route) => {
      if (stale) return route.continue();
      const response = await route.fetch();
      await expect(response).toBeOK();
      stale = route.request();
      await held;
      await route.fulfill({ response });
    });
    await expect(await request.patch(order, { data: { comment: "Awaiting delivery" } })).toBeOK();
    await expect.poll(() => stale !== undefined).toBe(true);
    await expect(await request.delete(order)).toBeOK();
    cleanup.delete(order);
    await expect(row(edited)).toHaveCount(0);
    await expect(row(existing)).toBeVisible();
    release();
    await page.unrouteAll({ behavior: "wait" });
    expect(await stale!.response()).toBeNull();
    await expect(row(edited)).toHaveCount(0);
    await expect(page).toHaveURL(originalUrl);
    expect(sockets).toBe(1);
  } finally {
    release();
    await page.close();
    for (const url of cleanup) await expect(await request.delete(url)).toBeOK();
  }
});

test("a local save clears the refresh queued by its order event", async ({ page, request, baseURL }) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  const orders = `${base}/api/v1/order`;
  const orderNumber = unique("Local save");
  const created = await request.post(orders, { data: { order_number: orderNumber } });
  await expect(created).toBeOK();
  const { id } = (await created.json()) as { id: number };
  const order = `${orders}/${id}`;
  try {
    await trackOrderSocket(page);
    await page.goto(`${base}/orders`);
    await expect(page.locator("html")).toHaveAttribute("data-test-order-socket", "ready");
    await page.getByRole("button", { name: orderNumber, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("textarea").fill("Saved on this page");

    // Deliver the socket event before the successful PATCH reaches the dialog.
    await page.route(order, async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      const response = await route.fetch();
      await expect(response).toBeOK();
      await expect(page.locator("html")).toHaveAttribute("data-test-order-event", String(id));
      await route.fulfill({ response });
    });
    let reads = 0;
    page.on("request", (read) => {
      if (read.method() === "GET" && read.url() === orders) reads++;
    });
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await dialog.getByRole("button", { name: "Save", exact: true }).dispatchEvent("click");
    await expect(dialog).toHaveCount(0);
    await page.clock.runFor(500);
    await page.waitForLoadState("networkidle");
    expect(reads).toBe(1);
  } finally {
    await page.close();
    await expect(await request.delete(order)).toBeOK();
  }
});
