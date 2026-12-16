import { expect, test, type Request } from "@playwright/test";
import { unique } from "./helpers";
import { expectCleanLayout, expectInViewport } from "./mobile/layout";

test("Add Spools can receive the last unit of an outstanding order", async ({ page, request, baseURL }) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  const api = `${base}/api/v1`;
  const filamentName = unique("Receipt PETG");
  const filamentResponse = await request.post(`${api}/filament`, {
    data: { name: filamentName, material: "PETG", density: 1.27, diameter: 1.75, weight: 1000 },
  });
  await expect(filamentResponse).toBeOK();
  const { id: filamentId } = (await filamentResponse.json()) as { id: number };
  let orderUrl: string | undefined;

  async function spoolsForFilament() {
    const response = await request.get(`${api}/spool`, {
      params: { "filament.id": String(filamentId), allow_archived: "true" },
    });
    await expect(response).toBeOK();
    return (await response.json()) as { id: number; filament: { id: number } }[];
  }

  try {
    const orderNumber = unique("Incoming PETG");
    const orderResponse = await request.post(`${api}/order`, {
      data: { order_number: orderNumber, lines: [{ filament_id: filamentId, quantity: 3 }] },
    });
    await expect(orderResponse).toBeOK();
    const order = (await orderResponse.json()) as { id: number; lines: { id: number }[] };
    orderUrl = `${api}/order/${order.id}`;
    const arriveUrl = `${orderUrl}/arrive`;
    const partial = await request.post(arriveUrl, {
      data: { lines: [{ line_id: order.lines[0].id, quantity: 1 }], create_spools: false },
    });
    await expect(partial).toBeOK();

    const writes: string[] = [];
    page.on("request", (outgoing) => {
      const method = outgoing.method();
      if (outgoing.url().startsWith(`${api}/`) && ["POST", "PATCH", "PUT", "DELETE"].includes(method)) {
        writes.push(`${method} ${outgoing.url()}`);
      }
    });
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
          super(...args);
          if (!new URL(this.url).pathname.endsWith("/api/v1/order")) return;
          this.addEventListener("message", ({ data }) => {
            if (JSON.parse(data).status === "healthy") document.documentElement.dataset.testReceiptSocket = "ready";
          });
          this.addEventListener("open", () => this.send("ping"), { once: true });
        }
      };
    });
    await page.goto(`${base}/spool/create?filament_id=${filamentId}`);
    const addSpools = page.getByRole("dialog", { name: "Add spools", exact: true });
    const banner = addSpools.getByText(`This filament is on order (order #${order.id}) — mark its line arrived?`, {
      exact: true,
    });
    const openReceipt = addSpools.getByRole("button", { name: "Mark arrived", exact: true });
    const receipt = page.getByRole("dialog", { name: `What arrived from order #${orderNumber}?`, exact: true });
    const lot = addSpools.getByRole("textbox", { name: "Lot Nr", exact: true });

    await expect(addSpools).toContainText(filamentName);
    await expect(banner).toBeVisible();
    const draftLot = "Draft lot 123";
    await lot.fill(draftLot);

    // A remote partial receipt must invalidate the open request even when the order ID stays the same.
    await expect(page.locator("html")).toHaveAttribute("data-test-receipt-socket", "ready");
    let stale: Request | undefined;
    let releaseSnapshot = () => {};
    const snapshotHeld = new Promise<void>((resolve) => (releaseSnapshot = resolve));
    await page.route(orderUrl, async (route) => {
      const snapshot = await route.fetch();
      stale = route.request();
      await snapshotHeld;
      await route.fulfill({ response: snapshot });
    }, { times: 1 });
    try {
      await openReceipt.click();
      await expect.poll(() => stale !== undefined).toBe(true);
      await expect(
        await request.post(arriveUrl, {
          data: { lines: [{ line_id: order.lines[0].id, quantity: 1 }], create_spools: false },
        }),
      ).toBeOK();
      await expect(openReceipt).toBeEnabled();
    } finally {
      releaseSnapshot();
    }
    await page.unrouteAll({ behavior: "wait" });
    expect(await stale!.response()).toBeNull();
    await expect(receipt).toHaveCount(0);

    await openReceipt.click();
    await expect(receipt).toBeFocused();
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 320, height: 700 });
    await expectCleanLayout(page, "Add Spools receipt");
    await expectInViewport(
      page,
      "Mark arrived",
      await receipt.getByRole("button", { name: "Mark arrived", exact: true }).boundingBox(),
    );
    await page.setViewportSize(desktop);
    await page.keyboard.press("Shift+Tab");
    await expect(receipt.getByRole("button", { name: "Mark arrived", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(receipt.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(receipt).toBeHidden();
    await expect(addSpools).toBeVisible();
    await expect(lot).toHaveValue(draftLot);
    await expect(openReceipt).toBeFocused();
    expect(writes).toEqual([]);
    expect(await spoolsForFilament()).toHaveLength(0);

    await openReceipt.click();
    await expect(receipt.getByRole("checkbox", { name: "Create spools for the delivered items" })).toBeChecked();
    const [received] = await Promise.all([
      page.waitForResponse((response) => response.url() === arriveUrl && response.request().method() === "POST"),
      receipt.getByRole("button", { name: "Mark arrived", exact: true }).click(),
    ]);
    expect(received.ok()).toBe(true);
    await expect(receipt).toBeHidden();
    await expect(addSpools).toBeVisible();
    await expect(banner).toHaveCount(0);
    await expect(openReceipt).toHaveCount(0);

    const spools = await spoolsForFilament();
    expect(spools).toHaveLength(1);
    expect(spools[0].filament.id).toBe(filamentId);
    const completed = await request.get(orderUrl);
    await expect(completed).toBeOK();
    expect(await completed.json()).toMatchObject({ state: "arrived" });
    expect(writes).toEqual([`POST ${arriveUrl}`]);
  } finally {
    await page.close();
    if (orderUrl) await expect(await request.delete(orderUrl)).toBeOK();
    await expect(await request.delete(`${api}/filament/${filamentId}?cascade=true`)).toBeOK();
  }
});
