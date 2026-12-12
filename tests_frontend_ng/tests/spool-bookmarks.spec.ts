import { expect, test } from "@playwright/test";
import { post, seedFilament, seedSpool, unique } from "./helpers";

test("Classic creation can pick an unstocked filament and cancel without a write", async ({
  page,
  request,
}) => {
  const f = await seedFilament(request, "NoStock");
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes("/api/v1/spool"))
      writes.push(req.url());
  });
  await page.goto(
    `/spool/create?filament_id=${f.id}&lot_nr=AB%2BC&article_number=0007&spool_type=plastic`,
  );
  const modal = page.getByRole("dialog").filter({ hasText: "Add spools" });
  await expect(modal).toContainText(f.name);
  await expect(modal.getByRole("textbox", { name: "Lot Nr" })).toHaveValue(
    "AB+C",
  );
  expect(new URL(page.url()).searchParams.has("filament_id")).toBe(false);
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  await page.reload();
  await expect(page.getByRole("main")).toBeVisible();
  await expect(modal).toBeHidden();
  expect(writes).toEqual([]);
});

test("Classic spool creation with no target or a removed filament starts at search", async ({
  page,
}) => {
  for (const suffix of ["", "?filament_id=99999999"]) {
    await page.goto("/spool/create" + suffix);
    const modal = page.getByRole("dialog").filter({ hasText: "Add spools" });
    await expect(modal).toBeVisible();
    await expect(modal.getByRole("textbox", { name: "Lot Nr" })).toHaveCount(0);
  }
});

test("Classic edit URLs open the matching inline inspector", async ({
  page,
  request,
}) => {
  const s = await seedSpool(request, "Edit", "Bench");
  const vendor = await post(request, "/vendor", { name: unique("EditVendor") });
  for (const [kind, id, name] of [
    ["spool", s.spoolId, s.filamentName],
    ["filament", s.filamentId, s.filamentName],
    ["vendor", vendor.id, vendor.name],
  ] as const) {
    await page.goto(`/${kind}/edit/${id}`);
    await expect(
      page
        .locator(".title")
        .filter({ hasText: name })
        .getByText("#" + id, { exact: true }),
    ).toBeVisible();
  }
});
test("Classic catalog links leave import until the operator confirms", async ({
  page,
}) => {
  const writes: string[] = [];
  page.on("request", (r) => {
    if (
      r.method() === "POST" &&
      /\/api\/v1\/(vendor|filament|spool)\b/.test(r.url())
    )
      writes.push(r.url());
  });
  await page.route("**/api/v1/external/filament?*", (r) =>
    r.fulfill({
      json: [
        {
          id: "sample_pla",
          name: "Sky Blue",
          manufacturer: "Sample",
          material: "PLA",
          diameter: 1.75,
          density: 1.24,
          weight: 1000,
        },
      ],
    }),
  );
  await page.goto("/spool/create?filament_id=sample_pla");
  const modal = page.getByRole("dialog").filter({ hasText: "Add spools" });
  await expect(modal).toContainText("Sky Blue");
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  expect(writes).toEqual([]);
});

test("Read-only accounts do not open a creation dialog from a bookmark", async ({
  page,
}) => {
  await page.route("**/api/v1/auth/me", (r) =>
    r.fulfill({ json: { role: "viewer", username: "reader" } }),
  );
  await Promise.all([
    page.waitForResponse("**/api/v1/auth/me"),
    page.goto("/spool/create"),
  ]);
  await expect(page.getByRole("main")).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.has("create"))
    .toBe(false);
  await expect(
    page.getByRole("dialog").filter({ hasText: "Add spools" }),
  ).toHaveCount(0);
});

test("Choosing a filament after opening a lot-only link keeps the supplied lot", async ({
  page,
  request,
}) => {
  const f = await seedFilament(request, "DelayedChoice");
  await page.goto("/spool/create?lot_nr=0007");
  const modal = page.getByRole("dialog").filter({ hasText: "Add spools" });
  await modal.locator(".search-big").fill(f.name);
  await modal.getByRole("button").filter({ hasText: f.name }).first().click();
  await expect(modal.getByRole("textbox", { name: "Lot Nr" })).toHaveValue("0007");
});
