import { expect, test } from "@playwright/test";
import { unique } from "./helpers";

test("saving an order comment preserves a concurrent receipt", async ({ page, request, baseURL }) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  const api = `${base}/api/v1`;
  const name = unique("Order note PLA");
  const filament = await request.post(`${api}/filament`, {
    data: { name, material: "PLA", density: 1.24, diameter: 1.75, weight: 1000 },
  });
  await expect(filament).toBeOK();
  const { id: filamentId } = (await filament.json()) as { id: number };
  let orderUrl: string | undefined;

  try {
    const created = await request.post(`${api}/order`, {
      data: { order_number: name, lines: [{ filament_id: filamentId, quantity: 3, price_per_unit: 0.0000001 }] },
    });
    await expect(created).toBeOK();
    const order = (await created.json()) as { id: number; lines: { id: number }[] };
    orderUrl = `${api}/order/${order.id}`;

    await page.goto(`${base}/orders`);
    await page.getByRole("button", { name, exact: true }).click();
    const details = page.getByRole("dialog");
    const comment = "Shipment arrived while editing this note";
    await details.locator("textarea").fill(comment);

    const receipt = await request.post(`${orderUrl}/arrive`, {
      data: {
        lines: [{ line_id: order.lines[0].id, quantity: 1, expected_quantity: 3 }],
        create_spools: true,
      },
    });
    await expect(receipt).toBeOK();
    const beforeSave = await request.get(orderUrl);
    await expect(beforeSave).toBeOK();
    const { lines } = await beforeSave.json();
    expect(lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: order.lines[0].id, quantity: 2 }),
      expect.objectContaining({ quantity: 1, arrived_at: expect.any(String) }),
    ]));
    expect(lines).toHaveLength(2);

    const saved = page.waitForResponse((response) => response.url() === orderUrl && response.request().method() === "PATCH");
    await details.getByRole("button", { name: "Save", exact: true }).click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).not.toHaveProperty("lines");
    const edited = await response.json();
    expect(edited.comment).toBe(comment);
    expect(edited.lines).toEqual(expect.arrayContaining(lines));
    expect(edited.lines).toHaveLength(lines.length);
    await expect(details).toHaveCount(0);

    const spools = await request.get(`${api}/spool`, { params: { "filament.id": String(filamentId) } });
    await expect(spools).toBeOK();
    expect(await spools.json()).toHaveLength(1);
  } finally {
    await page.close();
    if (orderUrl) await expect(await request.delete(orderUrl)).toBeOK();
    await expect(await request.delete(`${api}/filament/${filamentId}?cascade=true`)).toBeOK();
  }
});
