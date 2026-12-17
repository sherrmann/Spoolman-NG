import { expect, test } from "@playwright/test";
import { post, unique } from "./helpers";

test("Help loads field labels with the first search and keeps results usable while they arrive", async ({
  page,
  request,
}) => {
  const key = unique("reference").replaceAll("-", "_");
  const label = unique("Manufacturer reference");
  const term = unique("needle");
  const fieldUrl = `/api/v1/field/vendor/${key}`;
  const release = Promise.withResolvers<void>();
  const reads: string[] = [];
  let vendorId: number | undefined;

  await expect(await request.post(fieldUrl, { data: { name: label, field_type: "text" } })).toBeOK();
  try {
    const vendor = await post(request, "/vendor", {
      name: unique("Search supplier"),
      extra: { [key]: JSON.stringify(term) },
    });
    vendorId = vendor.id;
    await page.route(/\/api\/v1\/field\/(spool|filament|vendor)$/, async (route) => {
      const entity = new URL(route.request().url()).pathname.split("/").at(-1)!;
      reads.push(entity);
      if (entity === "vendor") await release.promise;
      await route.continue();
    });

    await page.goto("/help");
    const input = page.locator(".search-desktop input");
    await input.focus();
    await input.press("ArrowDown");
    const panel = page.getByRole("listbox");
    await expect(panel.locator("a.active")).toHaveAttribute("href", /view=filaments/);
    expect(reads).toEqual([]);

    await input.fill(term);
    const result = panel.getByRole("link").filter({ hasText: vendor.name });
    await expect(result).toBeVisible();
    await expect.poll(() => [...reads].sort()).toEqual(["filament", "spool", "vendor"]);
    release.resolve();
    await expect(result.locator(".match")).toHaveText(label);
    await input.press("ArrowDown");
    await expect(result).toHaveClass(/\bactive\b/);
  } finally {
    release.resolve();
    if (vendorId !== undefined) await request.delete(`/api/v1/vendor/${vendorId}`);
    await request.delete(fieldUrl);
  }
});
