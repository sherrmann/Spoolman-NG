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
    const body = response.request().postDataJSON();
    expect(body).not.toHaveProperty("lines");
    expect(body).not.toHaveProperty("expected_lines");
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

test("a stale line edit prompts for review before saving", async ({ page, request, baseURL }) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  const api = `${base}/api/v1`;
  const name = unique("Order price PLA");
  const filament = await request.post(`${api}/filament`, {
    data: { name, material: "PLA", density: 1.24, diameter: 1.75, weight: 1000 },
  });
  await expect(filament).toBeOK();
  const { id: filamentId } = await filament.json();
  let orderUrl: string | undefined;

  try {
    const created = await request.post(`${api}/order`, {
      data: { order_number: name, lines: [{ filament_id: filamentId, quantity: 3, price_per_unit: 12 }] },
    });
    await expect(created).toBeOK();
    const order = await created.json();
    const originalLineId = order.lines[0].id;
    orderUrl = `${api}/order/${order.id}`;

    await page.goto(`${base}/orders`);
    const orderLink = page.getByRole("button", { name, exact: true });
    const details = page.getByRole("dialog");
    const price = details.getByRole("textbox", { name: /price \/ spool/i });
    const save = details.getByRole("button", { name: "Save", exact: true });
    await orderLink.click();
    await price.fill("15");

    const receipt = await request.post(`${orderUrl}/arrive`, {
      data: {
        lines: [{ line_id: originalLineId, quantity: 1, expected_quantity: 3 }],
        create_spools: true,
      },
    });
    await expect(receipt).toBeOK();
    const responsePromise = page.waitForResponse(
      (response) => response.url() === orderUrl && response.request().method() === "PATCH",
    );
    await save.click();
    const response = await responsePromise;
    expect(response.status()).toBe(409);
    expect(response.request().postDataJSON().expected_lines).toEqual([
      { line_id: originalLineId, quantity: 3, arrived: false },
    ]);
    await expect(details.getByRole("alert")).toContainText("Close and reopen it");
    await expect(price).toHaveValue("15");
    await expect(save).toBeDisabled();

    await details.getByRole("button", { name: "Cancel", exact: true }).click();
    await orderLink.click();
    await expect(details.getByRole("textbox", { name: /quantity/i })).toHaveValue("2");
    await expect(price).toHaveValue("12");
    await price.fill("15");
    const freshSave = page.waitForResponse(
      (result) => result.url() === orderUrl && result.request().method() === "PATCH",
    );
    await save.click();
    const result = await freshSave;
    expect(result.ok()).toBe(true);
    const { lines } = await result.json();
    expect(lines).toHaveLength(2);
    expect(lines.find((line: { arrived_at?: string }) => !line.arrived_at)).toMatchObject({
      quantity: 2,
      price_per_unit: 15,
    });
    expect(lines.find((line: { arrived_at?: string }) => line.arrived_at)).toMatchObject({
      quantity: 1,
      price_per_unit: 12,
    });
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
