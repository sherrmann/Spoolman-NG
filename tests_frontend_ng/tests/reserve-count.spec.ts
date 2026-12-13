import { expect, test, type Request } from "@playwright/test";
import { post, unique } from "./helpers";
import { expectCleanLayout, expectInViewport } from "./mobile/layout";

const RESERVE_LABEL = "Unopened Reserve Spools";
const FILAMENTS = "/api/v1/filament";

test("reserve counts distinguish zero from unset without adding spools", async ({ page, request }) => {
  const vendor = await post(request, "/vendor", { name: unique("Reserve maker") });
  const created: number[] = [];

  async function createFilament(reserve: 0 | undefined) {
    await page.goto("/?view=filaments");
    await page.getByRole("button", { name: "New filament", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New filament" });
    await dialog.locator('[data-field="vendor"] input').fill(vendor.name);
    await dialog.locator('[data-field="name"] input').fill(unique("Reserve filament"));
    await dialog.locator('[data-field="material"] input').fill("PLA");
    await dialog.getByRole("button", { name: /^Advanced specs/ }).click();
    await dialog.locator('[data-field="density"] input').fill("1.24");

    const reserveField = dialog
      .locator('[data-field="reserveCount"]')
      .getByRole("textbox", { name: RESERVE_LABEL, exact: true });
    await expect(reserveField).toHaveValue("");
    if (reserve === 0) await reserveField.fill("0");

    const [saved] = await Promise.all([
      page.waitForResponse(
        (res) => new URL(res.url()).pathname === FILAMENTS && res.request().method() === "POST",
      ),
      dialog.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    expect(saved.ok()).toBe(true);
    const filament = await saved.json();
    created.push(filament.id);
    if (reserve === 0) {
      expect(saved.request().postDataJSON()).toHaveProperty("reserve_count", 0);
      expect(filament.reserve_count).toBe(0);
    } else {
      expect(saved.request().postDataJSON()).not.toHaveProperty("reserve_count");
      expect(filament).not.toHaveProperty("reserve_count");
    }
    await expect(dialog).toBeHidden();
    return filament.id as number;
  }

  try {
    const id = await createFilament(0);
    const url = `${FILAMENTS}/${id}`;
    await page.goto(`/?view=filaments&sel=filament:${id}`);
    const inspector = page.locator(".insp");
    const reserve = inspector.getByRole("textbox", { name: RESERVE_LABEL, exact: true });
    await expect(reserve).toHaveValue("0");
    await reserve.scrollIntoViewIfNeeded();
    await expectInViewport(page, RESERVE_LABEL, await reserve.boundingBox());
    await expectCleanLayout(page, "the filament reserve count");

    const patches: Request[] = [];
    const isPatch = (r: Request) => r.method() === "PATCH" && new URL(r.url()).pathname === url;
    page.on("request", (r) => {
      if (isPatch(r)) patches.push(r);
    });
    async function edit(value: string, count: number | null) {
      const response = page.waitForResponse((r) => isPatch(r.request()));
      await reserve.fill(value);
      await reserve.blur();
      const saved = await response;
      expect(saved.ok()).toBe(true);
      expect(saved.request().postDataJSON()).toEqual({ reserve_count: count });
      expect((await saved.json()).reserve_count ?? null).toBe(count);
    }

    await edit("4", 4);
    expect(await (await request.get(url)).json()).toMatchObject({
      reserve_count: 4,
      spool_count: 0,
      remaining_weight: 0,
    });
    await reserve.fill("42");
    await reserve.fill("4");
    await reserve.blur();
    await expect(await request.patch(url, { data: { reserve_count: 5 } })).toBeOK();
    await expect(reserve).toHaveValue("5");
    await edit("4", 4);

    await page.getByRole("button", { name: "Duplicate", exact: true }).click();
    const duplicate = page.getByRole("dialog");
    await expect(duplicate.getByRole("textbox", { name: RESERVE_LABEL, exact: true })).toHaveValue("");
    await duplicate.getByRole("button", { name: "Close", exact: true }).click();

    const beforeInvalid = patches.length;
    for (const invalid of ["1.5", "-1", "2147483648"]) {
      await reserve.fill(invalid);
      await reserve.blur();
      await expect(reserve).toHaveAttribute("aria-invalid", "true");
      const error = inspector.getByRole("alert");
      await expect(error).toBeVisible();
      await expect(reserve).toHaveAccessibleDescription(await error.innerText());
      expect(patches).toHaveLength(beforeInvalid);
    }
    expect((await (await request.get(url)).json()).reserve_count).toBe(4);

    await page.route(`**${url}`, (route) =>
      isPatch(route.request()) ? route.fulfill({ status: 503, json: { message: "Unavailable" } }) : route.fallback(),
    );
    const refused = page.waitForResponse((res) => isPatch(res.request()));
    await reserve.fill("0");
    await reserve.blur();
    expect((await refused).status()).toBe(503);
    await expect(reserve).toHaveValue("4");
    await page.unroute(`**${url}`);

    await edit("0", 0);
    await edit("", null);
    await page.reload();
    await expect(reserve).toHaveValue("");

    await createFilament(undefined);
    for (const filamentId of created) {
      const spools = await request.get("/api/v1/spool", { params: { "filament.id": filamentId } });
      await expect(spools).toBeOK();
      expect(await spools.json()).toEqual([]);
    }
  } finally {
    await page.close();
    for (const id of created) {
      await expect(await request.delete(`${FILAMENTS}/${id}?cascade=true`)).toBeOK();
    }
    await expect(await request.delete(`/api/v1/vendor/${vendor.id}`)).toBeOK();
  }
});
