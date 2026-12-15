import { expect, test } from "@playwright/test";
import { seedFilament, unique } from "./helpers";

test("a collapsed unused pile identifies its manufacturer outside a manufacturer group", async ({ page, request }) => {
  const filament = await seedFilament(request, "Pile");
  const location = unique("PileShelf");
  for (let i = 0; i < 2; i++) {
    const res = await request.post("/api/v1/spool", { data: { filament_id: filament.id, location } });
    expect(res.ok()).toBeTruthy();
  }
  await page.goto(`/?group=location&f=location%3A${encodeURIComponent(location)}`);
  const pile = page.getByRole("button", { name: new RegExp(filament.vendorName + " " + filament.name) });
  await expect(pile).toHaveAttribute("aria-expanded", "false");
  await pile.click();
  await expect(pile).toHaveAttribute("aria-expanded", "true");
});

test("phone inspector fields keep their units and three-digit opacity visible", async ({ page, request }) => {
  const filament = await seedFilament(request, "InspectorWidth");
  const res = await request.post("/api/v1/spool", { data: { filament_id: filament.id } });
  const spool = await res.json();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/?sel=spool:${spool.id}`);
  for (const label of ["Weight", "Spool Weight", "Price"]) {
    const field = page.getByRole("textbox", { name: label, exact: true });
    await expect(field).toBeVisible();
    const right = await field.evaluate((el) => el.closest(".ni")!.getBoundingClientRect().right);
    expect(right, label).toBeLessThanOrEqual(390);
  }
  await page.goto(`/?sel=filament:${filament.id}`);
  const opacity = page.getByRole("textbox", { name: "Opacity", exact: true });
  await expect(opacity).toHaveValue("100");
  const visible = await opacity.evaluate((el: HTMLInputElement) => el.clientWidth >= el.scrollWidth);
  expect(visible).toBeTruthy();
});

test("Korean label print sort buttons stay on one line at phone width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("PARAGLIDE_LOCALE", "ko"));
  await page.route("**/api/v1/setting/label_designs", (route) =>
    route.fulfill({
      json: {
        value: JSON.stringify([{ id: "print-test", name: "Label", kind: "spool", label: { w: 50, h: 25 }, elements: [] }]),
        type: "string",
        is_set: true,
      },
    }),
  );
  await page.goto("/labels?spools=1");
  const button = page.locator(".seg.sort button").first();
  await expect(button).toHaveText("최신순");
  const lines = await button.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getClientRects().length;
  });
  expect(lines).toBe(1);
});

test("the labels design picker uses the app theme for native styling", async ({ page }) => {
  await page.route("**/api/v1/setting/label_designs", (route) =>
    route.fulfill({ json: {
      is_set: true,
      type: "array",
      value: JSON.stringify([{
        id: "picker-theme",
        name: "Workshop labels",
        kind: "filament",
        label: { w: 50, h: 25 },
        elements: [],
      }]),
    } }),
  );
  await page.addInitScript(() => {
    const theme = new URLSearchParams(location.search).get("theme") ?? "light";
    localStorage.setItem("spoolman-v2-theme", theme);
  });
  const picker = page.getByLabel("Select label design");
  for (const [theme, system] of [["dark", "light"], ["light", "dark"]] as const) {
    await page.emulateMedia({ colorScheme: system });
    await page.goto("/labels?theme=" + theme);
    await expect(picker).toHaveValue("picker-theme");
    await expect(picker).toHaveCSS("color-scheme", theme);
  }
});
