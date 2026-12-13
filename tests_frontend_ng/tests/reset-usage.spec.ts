import { expect, test, type Request } from "@playwright/test";
import { post, unique } from "./helpers";
import { expectInViewport } from "./mobile/layout";

test("reset usage requires confirmation and preserves the spool's history", async ({ page, request }) => {
  const { id: filamentId } = await post(request, "/filament", {
    name: unique("Reset usage"),
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
  });
  try {
    const { id } = await post(request, "/spool", { filament_id: filamentId });
    const url = `/api/v1/spool/${id}`;
    const comment = "Print before resetting usage";
    await expect(await request.put(`${url}/use`, { data: { use_weight: 100, comment } })).toBeOK();
    await expect(await request.patch(url, { data: { archived: true } })).toBeOK();
    const before = await (await request.get(url)).json();
    expect(before).toMatchObject({ used_weight: 100, remaining_weight: 900, archived: true });
    expect(before.first_used).toEqual(expect.any(String));
    expect(before.last_used).toEqual(expect.any(String));
    const eventsBefore = await (await request.get(`${url}/events`)).json();
    expect(eventsBefore).toMatchObject([{ event_type: "use", delta: 100, comment }]);

    const writes: Request[] = [];
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (
        (path === url || path.startsWith(`${url}/`)) &&
        ["PATCH", "POST", "PUT", "DELETE"].includes(r.method())
      ) {
        writes.push(r);
      }
    });
    await page.goto(`/?sel=spool:${id}`);
    const inspector = page.locator(".insp");
    await expect(inspector).toBeVisible({ timeout: 15_000 });
    const remaining = inspector.locator(".gauge .big");
    await expect(remaining).toHaveText("900 g");
    await inspector.getByRole("button", { name: "Adjust weight", exact: true }).click();
    const reset = inspector.getByRole("button", { name: "Reset usage", exact: true });
    const dialog = page.getByRole("dialog", { name: "Reset usage", exact: true });

    await reset.press("Enter");
    await expect(dialog).toBeVisible();
    await expectInViewport(page, "the reset usage confirmation", await dialog.boundingBox());
    await dialog.getByRole("button", { name: "Reset usage", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(reset).toBeFocused();
    await reset.press("Enter");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(writes).toHaveLength(0);
    expect(await (await request.get(url)).json()).toEqual(before);

    await reset.click();
    await expect(dialog).toBeVisible();
    await expect(await request.put(`${url}/use`, { data: { use_weight: 10 } })).toBeOK();
    const rejected = page.waitForResponse((res) => new URL(res.url()).pathname === url && res.request().method() === "PATCH");
    await dialog.getByRole("button", { name: "Reset usage", exact: true }).click();
    expect((await rejected).status()).toBe(409);
    await expect(dialog).toBeHidden();
    await expect(inspector.getByRole("alert")).toHaveText(/Usage changed/);
    await expect(remaining).toHaveText("890 g");

    await reset.click();
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) => new URL(res.url()).pathname === url && res.request().method() === "PATCH",
      ),
      dialog.getByRole("button", { name: "Reset usage", exact: true }).click(),
    ]);
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toEqual({ used_weight: 0, first_used: null, last_used: null });
    await expect(dialog).toBeHidden();
    await expect(remaining).toHaveText(/^(1 kg|1000 g)$/);
    const after = await (await request.get(url)).json();
    expect(after).toMatchObject({ used_weight: 0, remaining_weight: 1000, archived: true });
    expect(after).not.toHaveProperty("first_used");
    expect(after).not.toHaveProperty("last_used");
    expect(writes).toHaveLength(2);

    const events = await (await request.get(`${url}/events`)).json();
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ event_type: "update", delta: -110 });
    expect(events[1]).toMatchObject({ event_type: "use", delta: 10 });
    expect(events[2]).toEqual(eventsBefore[0]);
  } finally {
    await page.close();
    await expect(await request.delete(`/api/v1/filament/${filamentId}?cascade=true`)).toBeOK();
  }
});
