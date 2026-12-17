import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { APP_BASE_URL } from "../constants";
import { expect, test } from "../fixtures";

// Axe scan of the key screens, gated to serious/critical WCAG A/AA violations so the
// suite fails on real regressions without drowning in advisory noise. Pre-existing debt
// goes in KNOWN_ISSUES with a reason — any new rule failing still fails the run.
const KNOWN_ISSUES: Record<string, string> = {
  "aria-required-children": "The narrow dashboard can render an empty antd tablist while tabs overflow.",
  "color-contrast": "Some dashboard, table and low-stock text still falls below 4.5:1.",
  // Screen-specific antd-internal or multi-site debt (baseline 2026-07-22):
  "aria-allowed-attr": "antd Select sets unsupported ARIA attrs on its focus wrapper (.ant-select-focused)",
  label:
    "4 antd InputNumber group-wrapper inputs on the create forms lack a programmatic label; " +
    "needs per-field aria-labels wired through i18n",
  "nested-interactive": "antd PageHeader nests its back button inside an interactive header",
  "scrollable-region-focusable": "antd Table's scroll body is not keyboard-focusable",
};

async function seriousViolations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  return results.violations
    .filter((v) => (v.impact === "serious" || v.impact === "critical") && !(v.id in KNOWN_ISSUES))
    .map((v) => `${v.id} (${v.impact}): ${v.help} — ${v.nodes.length} node(s), e.g. ${v.nodes[0]?.target}`);
}

const SCREENS: Array<[name: string, route: string]> = [
  ["home", "/"],
  ["spool list", "/spool"],
  ["new spool form", "/spool/create"],
  ["settings", "/settings"],
  ["help", "/help"],
];

test.describe("accessibility (axe, serious+critical)", () => {
  for (const [name, route] of SCREENS) {
    test(`${name} has no serious violations`, async ({ page }) => {
      await page.goto(`${APP_BASE_URL}${route}`);
      // The app shell (sidebar) proves the SPA booted; networkidle settles data loads.
      await expect(page.locator(".ant-layout").first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await seriousViolations(page)).toEqual([]);
    });
  }
});

async function checkStockContrast(page: Page, scope: string, text: Locator) {
  await expect(text).toBeVisible();
  await text.scrollIntoViewIfNeeded();
  const result = await new AxeBuilder({ page })
    .include(scope)
    .options({ runOnly: ["color-contrast"], resultTypes: ["violations", "passes"] })
    .analyze();
  expect(result.violations.map((rule) => rule.nodes.map((node) => node.failureSummary))).toEqual([]);
  // A clipped or unreadable label can be skipped or marked incomplete by axe.
  const passed = result.passes.flatMap((rule) =>
    rule.nodes.flatMap((node) => node.target.filter((s) => typeof s === "string")),
  );
  expect(passed.length).toBeGreaterThan(0);
  await expect(text.and(page.locator(passed.join(", ")))).toHaveCount(1);
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`packaged build revision is readable in the ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    const buildDate = "2026-12-01T00:00:00Z";
    await page.route("**/api/v1/info", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), git_commit: "c0ffee1", build_date: buildDate },
      });
    });
    await page.goto(`${APP_BASE_URL}/`);
    const scope = `.spoolman-header-meta [title="${buildDate}"]`;
    await expect(page.locator(scope)).toContainText("(c0ffee1)");
    const result = await new AxeBuilder({ page })
      .include(scope)
      .options({ runOnly: ["color-contrast"] })
      .analyze();
    expect(result.violations).toHaveLength(0);
    expect(result.passes.some((rule) => rule.id === "color-contrast")).toBe(true);
  });

  test(`stock labels are readable in the ${colorScheme} theme`, async ({ page, request }) => {
    await page.emulateMedia({ colorScheme });
    const name = `Contrast ${colorScheme} ${Date.now()}`;
    const filament = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
      data: { name, material: "PLA", density: 1.24, diameter: 1.75, weight: 1000, low_stock_threshold: 200 },
    });
    expect(filament.ok()).toBeTruthy();
    const filamentId = (await filament.json()).id;
    const spool = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: filamentId, used_weight: 900 },
    });
    expect(spool.ok()).toBeTruthy();

    await page.goto(`${APP_BASE_URL}/`);
    await page.getByRole("tab", { name: "Low Stock" }).click();
    await checkStockContrast(
      page,
      ".dash-create-label, .kpi-grid, .dash-section-subhead, .low-stock-info, .low-stock-weight, .dash-empty",
      page.locator(".low-stock-item", { hasText: name }).locator(".low-stock-weight.actionable"),
    );

    const order = await request.post(`${APP_BASE_URL}/api/v1/order`, {
      data: { lines: [{ filament_id: filamentId, quantity: 1 }] },
    });
    expect(order.ok()).toBeTruthy();
    await page.goto(`${APP_BASE_URL}/lowstock`);
    await checkStockContrast(
      page,
      ".lowstock-section-subhead, .lowstock-columns-header, .lowstock-material, .lowstock-weight",
      page.locator(".lowstock-row", { hasText: name }).locator(".lowstock-weight.on-order"),
    );
  });
}

test.describe("empty Home contrast", () => {
  // Intercept the first inventory read in a fresh context, independent of the populated dashboard.
  test.use({ serviceWorkers: "block" });

  for (const colorScheme of ["light", "dark"] as const) {
    test(`the help link is readable in the ${colorScheme} theme`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      const spools = /\/api\/v1\/spool\/?(?:\?.*)?$/;
      await page.route(spools, (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        return route.fulfill({ json: [], headers: { "x-total-count": "0", "x-test-inventory": "empty" } });
      });
      const inventory = page.waitForResponse(spools);
      await page.goto(`${APP_BASE_URL}/`);
      const response = await inventory;
      expect(response.request().method()).toBe("GET");
      expect(response.headers()["x-test-inventory"]).toBe("empty");
      expect(await response.json()).toEqual([]);

      const help = page.locator(".empty-hero-desc").getByRole("link", { name: "Help page" });
      await expect(help).toHaveAttribute("href", "/help");
      await checkStockContrast(page, ".empty-hero-desc", help);
    });
  }
});
