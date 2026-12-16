import { expect, test } from "@playwright/test";
import { unique } from "./helpers";

test("a lost receipt response requires reviewing fresh quantities", async ({ page, request, baseURL }) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  const api = `${base}/api/v1`;
  const name = unique("Receipt retry PLA");
  const filament = await request.post(`${api}/filament`, {
    data: { name, material: "PLA", density: 1.24, diameter: 1.75, weight: 1000 },
  });
  await expect(filament).toBeOK();
  const { id: filamentId } = (await filament.json()) as { id: number };
  let orderUrl: string | undefined;

  async function spoolCount() {
    const response = await request.get(`${api}/spool`, { params: { "filament.id": String(filamentId) } });
    await expect(response).toBeOK();
    return (await response.json()).length as number;
  }

  try {
    const created = await request.post(`${api}/order`, {
      data: { order_number: name, lines: [{ filament_id: filamentId, quantity: 3 }] },
    });
    await expect(created).toBeOK();
    const order = (await created.json()) as { id: number; lines: { id: number }[] };
    orderUrl = `${api}/order/${order.id}`;
    const arriveUrl = `${orderUrl}/arrive`;
    const dialog = page.getByRole("dialog", { name: `What arrived from order #${name}?`, exact: true });
    const row = page.getByRole("listitem").filter({ hasText: name });
    const openReceipt = row.getByRole("button", { name: "Arrived…", exact: true });
    const quantity = dialog.getByLabel(`Quantity — ${name}`, { exact: true });
    const submit = dialog.getByRole("button", { name: "Mark arrived", exact: true });

    await page.goto(`${base}/orders`);
    await openReceipt.click();
    await quantity.fill("1");
    await quantity.press("Tab");

    await page.route(
      arriveUrl,
      (route) => route.fulfill({ status: 422, json: { detail: "A definite validation rejection" } }),
      { times: 1 },
    );
    await submit.click();
    await expect(page.getByText("Couldn't mark the order arrived. Please try again.", { exact: true })).toBeVisible();
    await expect(quantity).toHaveValue("1");
    expect(await spoolCount()).toBe(0);

    await page.route(
      arriveUrl,
      async (route) => {
        expect(route.request().postDataJSON().lines).toEqual([
          { line_id: order.lines[0].id, quantity: 1, expected_quantity: 3 },
        ]);
        await expect(await route.fetch()).toBeOK();
        await route.abort("failed");
      },
      { times: 1 },
    );
    let releaseOrders = () => {};
    const ordersHeld = new Promise<void>((resolve) => (releaseOrders = resolve));
    const listPath = new URL(`${api}/order`).pathname;
    await page.route(
      (url) => url.pathname === listPath,
      async (route) => {
        await ordersHeld;
        await route.continue();
      },
    );
    try {
      await submit.click();
      await expect(
        page.getByText("Receipt status could not be confirmed. Review the order before recording more items.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(dialog).toHaveCount(0);
      await expect(openReceipt).toBeDisabled();
      await expect(row.getByRole("button", { name, exact: true })).toBeDisabled();
      expect(await spoolCount()).toBe(1);
    } finally {
      releaseOrders();
    }
    await page.unrouteAll({ behavior: "wait" });

    await openReceipt.click();
    await expect(quantity).toHaveValue("2");
    await quantity.fill("1");
    await quantity.press("Tab");
    const confirmed = page.waitForResponse((response) => response.url() === arriveUrl);
    await submit.click();
    const response = await confirmed;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON().lines).toEqual([
      { line_id: order.lines[0].id, quantity: 1, expected_quantity: 2 },
    ]);
    await expect(dialog).toHaveCount(0);
    expect(await spoolCount()).toBe(2);

    await openReceipt.click();
    await expect(quantity).toHaveValue("1");
    await expect(await request.post(arriveUrl, { data: { create_spools: false } })).toBeOK();
    const stale = page.waitForResponse((received) => received.url() === arriveUrl);
    await submit.click();
    expect((await stale).status()).toBe(409);
    await expect(
      page.getByText("The order changed. Review the current quantities before trying again.", { exact: true }),
    ).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await spoolCount()).toBe(2);
  } finally {
    await page.close();
    if (orderUrl) await expect(await request.delete(orderUrl)).toBeOK();
    await expect(await request.delete(`${api}/filament/${filamentId}?cascade=true`)).toBeOK();
  }
});
