import { expect, test } from "@playwright/test";
import { post, unique } from "./helpers";
import { expectInViewport } from "./mobile/layout";

test("spool mount flags stay independent and filter expanded group counts", async ({
  page,
  request,
}) => {
  const location = unique("Mount indicator bench");
  const filament = await post(request, "/filament", {
    name: unique("Mount indicator PLA"),
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
  });
  try {
    const body = { filament_id: filament.id, location, used_weight: 100 };
    const refill = await post(request, "/spool", {
      ...body,
      unmounted_refill: true,
      reusable_spool: false,
    });
    const reusable = await post(request, "/spool", {
      ...body,
      unmounted_refill: false,
      reusable_spool: true,
    });
    const both = await post(request, "/spool", {
      ...body,
      unmounted_refill: true,
      reusable_spool: true,
    });
    const unset = await post(request, "/spool", body);
    const spoolUrl = `/api/v1/spool/${refill.id}`;
    const library = `/?group=filament&f=${encodeURIComponent(`location:${location}`)}`;
    const row = (id: number) =>
      page.locator(
        `a.row[href$="sel=spool%3A${id}"], a.row[href$="sel=spool:${id}"]`,
      );
    const group = page
      .locator(".header")
      .filter({ has: page.getByText(filament.name, { exact: true }) });

    await page.setViewportSize({ width: 320, height: 720 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.addInitScript(() => {
      localStorage.setItem("spoolman-v2-theme", "dark");
    });
    await page.goto(library);
    await expect(group.locator(".count")).toHaveText("4 spools");
    await expect(
      row(refill.id).getByRole("img", {
        name: "Unmounted refill",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      row(refill.id).getByRole("img", { name: "Reusable spool", exact: true }),
    ).toHaveCount(0);
    await expect(
      row(both.id).getByRole("img", { name: "Unmounted refill", exact: true }),
    ).toBeVisible();
    await expect(
      row(both.id).getByRole("img", { name: "Reusable spool", exact: true }),
    ).toBeVisible();
    await expect(row(unset.id)).toBeVisible();
    await expect(
      row(unset.id).getByRole("img", {
        name: /^(Unmounted refill|Reusable spool)$/,
      }),
    ).toHaveCount(0);

    await row(refill.id).click();
    const refillControl = page.getByRole("combobox", {
      name: "Unmounted refill",
      exact: true,
    });
    const reusableControl = page.getByRole("combobox", {
      name: "Reusable spool",
      exact: true,
    });
    await expect(refillControl).toHaveValue("true");
    await expect(reusableControl).toHaveValue("false");
    await expect(reusableControl).toHaveCSS("color-scheme", "dark");
    await reusableControl.scrollIntoViewIfNeeded();
    await expectInViewport(
      page,
      "reusable spool selector",
      await reusableControl.boundingBox(),
    );

    const waitForSpoolPatch = () =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === spoolUrl,
      );
    const [setReusable] = await Promise.all([
      waitForSpoolPatch(),
      reusableControl.selectOption("true"),
    ]);
    expect(setReusable.ok()).toBe(true);
    expect(setReusable.request().postDataJSON()).toEqual({
      reusable_spool: true,
    });
    const [clearedRefill] = await Promise.all([
      waitForSpoolPatch(),
      refillControl.selectOption(""),
    ]);
    expect(clearedRefill.ok()).toBe(true);
    expect(clearedRefill.request().postDataJSON()).toEqual({
      unmounted_refill: null,
    });
    expect(await clearedRefill.json()).toMatchObject({ reusable_spool: true });

    await page.goto(library);
    await expect(
      row(refill.id).getByRole("img", { name: "Reusable spool", exact: true }),
    ).toBeVisible();
    await expect(
      row(refill.id).getByRole("img", {
        name: "Unmounted refill",
        exact: true,
      }),
    ).toHaveCount(0);
    async function filterFlag(flag: string, answer: "Yes" | "No") {
      await page.getByRole("button", { name: "Filter", exact: true }).click();
      await page.getByRole("button", { name: flag, exact: true }).click();
      await page
        .getByRole("menuitemradio", { name: answer, exact: true })
        .click();
    }

    await filterFlag("Unmounted refill", "Yes");
    await expect(group.locator(".count")).toHaveText("1 spool");
    await expect(row(both.id)).toBeVisible();
    await expect(row(reusable.id)).toHaveCount(0);
    await filterFlag("Unmounted refill", "No");
    await expect(
      page.getByRole("button", { name: "Unmounted refill: Yes", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Unmounted refill: No", exact: true }),
    ).toBeVisible();
    await expect(group.locator(".count")).toHaveText("1 spool");
    await expect(row(reusable.id)).toBeVisible();
    for (const spool of [refill, both, unset])
      await expect(row(spool.id)).toHaveCount(0);

    await page
      .getByRole("button", { name: "Unmounted refill: No", exact: true })
      .click();
    await filterFlag("Reusable spool", "Yes");
    await expect(group.locator(".count")).toHaveText("3 spools");
    await page.getByRole("button", { name: "show 2 more", exact: true }).click();
    for (const spool of [refill, reusable, both])
      await expect(row(spool.id)).toBeVisible();
    await expect(row(unset.id)).toHaveCount(0);
  } finally {
    await page.close();
    await expect(
      await request.delete(`/api/v1/filament/${filament.id}?cascade=true`),
    ).toBeOK();
  }
});
