import { expect, test } from "@playwright/test";
import { post, seedFilament, unique } from "./helpers";

test("Classic list bookmarks take precedence over a remembered view", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "spoolman-v2-library-view",
      JSON.stringify({
        group: "location",
        sortKey: "id",
        sortAsc: true,
        pageSize: 50,
        showEmpty: false,
        showLotNumbers: false,
      }),
    );
  });
  for (const [route, view] of [
    ["vendor", "manufacturers"],
    ["filament", "filaments"],
    ["spool", "spools"],
  ]) {
    await page.goto(`/${route}`);
    await expect
      .poll(() => new URL(page.url()).searchParams.get("view"))
      .toBe(view);
    await expect(page.getByRole("main")).toBeVisible();
    expect(new URL(page.url()).searchParams.has("group")).toBe(false);
  }
});

test("Classic manufacturer and calibration bookmarks keep their targets", async ({
  page,
  request,
}) => {
  const name = unique("BookmarkVendor");
  const vendor = await post(request, "/vendor", { name });
  await page.goto(`/vendor/show/${vendor.id}`);
  await expect
    .poll(() => new URL(page.url()).searchParams.get("sel"))
    .toBe(`vendor:${vendor.id}`);
  await expect(
    page.locator(".title").filter({ hasText: name }).getByText(`#${vendor.id}`),
  ).toBeVisible();

  const filament = await seedFilament(request, "Bookmark");
  await page.goto(`/filament/show/${filament.id}?tab=calibration`);
  await expect
    .poll(() => new URL(page.url()).searchParams.get("filament"))
    .toBe(String(filament.id));
  await expect(page).toHaveURL(/\/calibration\?/);
  await page.goto(`/filament/show/${filament.id}`);
  await expect
    .poll(() => new URL(page.url()).searchParams.get("sel"))
    .toBe(`filament:${filament.id}`);
});

test("Classic settings bookmarks and phone shortcuts reach the intended panel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/settings/extra/filament");
  await expect(page).toHaveURL(/settings\?fields=filament#extra-fields$/);
  await expect(page.locator("#extra-fields")).toBeInViewport();
  await page.goto("/settings/import-export");
  await expect(page.locator("#import-export")).toBeInViewport();
  const chooser = page.locator(".section-jump");
  await expect(chooser).toBeVisible();
  await expect(chooser.locator("option:checked")).toHaveText("Settings…");
  await chooser.selectOption({ label: "Tag Scanning" });

  await expect(
    page.locator(".sec-label").filter({ hasText: "Tag Scanning" }),
  ).toBeFocused();
  await expect(
    page.locator(".sec-label").filter({ hasText: "Tag Scanning" }),
  ).toBeInViewport();
  await chooser.selectOption({ label: "Extra Fields" });
  await expect(page.locator("#extra-fields")).toBeFocused();
  await expect(page.locator("#extra-fields")).toBeInViewport();
});
