import { expect, test, type ConsoleMessage, type Page, type Request } from "@playwright/test";
import { apiCounts, orderById, post, seedInventory, unique, type Seeded } from "./helpers";

/**
 * The fork's Home dashboard (client_v2/src/routes/home/).
 *
 * These assertions are chosen from what actually broke, not from what is easy to assert. The
 * page shipped once with a missing `scroll-y` class on its root: svelte-check, eslint, prettier
 * and 344 unit tests all passed, and it was only visible in a browser at a short viewport. The
 * overflow test at the bottom is the guard for that whole class of defect.
 */

let seeded: Seeded;

test.beforeAll(async ({ playwright, baseURL }) => {
  const api = await playwright.request.newContext({ baseURL });
  seeded = await seedInventory(api);
  await api.dispose();
});

/**
 * Fonts are fetched from Google's CDN, which a sandboxed or offline runner cannot reach. That
 * failure says nothing about this page, so it is the one exemption -- everything else, including
 * any 404 from a fork-only endpoint, must fail the test.
 *
 * Matched on the parsed hostname rather than as a substring of the URL. A substring test is
 * satisfied by any URL merely *containing* the text -- "https://example.test/?x=fonts.gstatic.com"
 * among them -- so it would quietly widen this exemption past the two hosts it is meant to cover
 * and could swallow a genuine failure the suite exists to catch.
 */
const FONT_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

function isExternalFont(url: string): boolean {
  try {
    return FONT_HOSTS.has(new URL(url).hostname);
  } catch {
    // Console messages can carry an empty or non-absolute location; those are never the CDN.
    return false;
  }
}

function watchForFailures(page: Page) {
  const problems: string[] = [];
  page.on("console", (m: ConsoleMessage) => {
    if (m.type() === "error" && !isExternalFont(m.location().url)) problems.push(`console: ${m.text()}`);
  });
  page.on("requestfailed", (r: Request) => {
    if (!isExternalFont(r.url())) problems.push(`request failed: ${r.url()}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400 && !isExternalFont(r.url())) problems.push(`HTTP ${r.status()}: ${r.url()}`);
  });
  return problems;
}

async function openHome(page: Page) {
  await page.goto("/home", { waitUntil: "networkidle" });
  await expect(page.locator(".kpi-card").first()).toBeVisible();
}

test("renders the dashboard with counts that match the API", async ({ page, request }) => {
  const problems = watchForFailures(page);
  await openHome(page);

  await expect(page).toHaveTitle(/Home/);
  await expect(page.locator("nav a", { hasText: "Home" }).first()).toBeVisible();

  // Compared against the API rather than asserted non-empty: a card rendering a stale or
  // hardcoded number would still look populated in a screenshot.
  const counts = await apiCounts(request);
  const values = page.locator(".kpi-card .kpi-value");
  await expect(values.nth(0)).toHaveText(String(counts.spools));
  await expect(values.nth(1)).toHaveText(String(counts.filaments));
  await expect(values.nth(2)).toHaveText(String(counts.vendors));

  expect(problems, `page reported: ${problems.join(" | ")}`).toHaveLength(0);
});

test("Home uses the compact inventory and still opens a recently used spool", async ({ page, request }) => {
  const filament = await post(request, "/filament", {
    name: unique("Home compact inventory"),
    material: "PETG",
    density: 1.27,
    diameter: 1.75,
    weight: 1000,
  });
  try {
    const location = unique("Home compact shelf");
    const spool = await post(request, "/spool", {
      filament_id: filament.id,
      location,
      used_weight: 250,
      last_used: new Date().toISOString(),
    });
    const reads: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "GET" && ["/api/v1/stats/home-spools", "/api/v1/spool"].includes(path)) {
        reads.push(path);
      }
    });
    await openHome(page);

    const recent = page.locator(".right-section").filter({
      has: page.getByRole("heading", { name: "Recently Used", exact: true }),
    });
    const link = recent.getByRole("link").filter({ hasText: filament.name });
    await expect(link).toContainText(`PETG · 750 g · ${location}`);
    await expect(link).toHaveAttribute("href", `/?sel=spool:${spool.id}`);
    expect(reads).toEqual(["/api/v1/stats/home-spools"]);

    await link.click();
    await expect(page.locator(".insp .title .idmono")).toHaveText(`#${spool.id}`);
  } finally {
    await page.close();
    await expect(await request.delete(`/api/v1/filament/${filament.id}?cascade=true`)).toBeOK();
  }
});

test("Home keeps exact 64-bit IDs in recent and stale spool links", async ({ page }) => {
  const spoolId = "9223372036854775807";
  const filamentId = "9007199254740993";
  const filamentName = "Exact ID filament";
  // Send integer tokens as the API does, without rounding them through a JS number first.
  await page.route("**/api/v1/stats/home-spools", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: `[{
        "id":${spoolId},"filament_id":${filamentId},"initial_weight":1000,"remaining_weight":750,
        "location":"Exact ID shelf","price":null,"registered":"2024-01-01T00:00:00Z",
        "last_used":"2024-01-02T00:00:00Z"
      }]`,
    }),
  );
  await page.route("**/api/v1/stats/home-filaments", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: `[
        {"id":9007199254740992,"name":"Adjacent ID filament","material":"PLA","remaining_weight":0},
        {"id":${filamentId},"name":"${filamentName}","material":"PETG","remaining_weight":750}
      ]`,
    }),
  );
  await openHome(page);

  for (const name of ["Recently Used", "Gathering Dust"]) {
    const section = page.locator(".right-section").filter({
      has: page.getByRole("heading", { name, exact: true }),
    });
    const link = section.getByRole("link").filter({ hasText: filamentName });
    await expect(link).toContainText("PETG · 750 g · Exact ID shelf");
    await expect(link).toHaveAttribute("href", `/?sel=spool:${spoolId}`);
  }
});

test("low stock lists both sections and marks what is already on order", async ({ page }) => {
  await openHome(page);

  // Scoped to this run's own filaments rather than to ".pill" anywhere on the page: the suite
  // seeds on every run, so a shared instance accumulates rows and any global locator matches
  // whatever earlier runs left behind. Tying each assertion to the name we created keeps it
  // true regardless of what else is in the database.
  // By list-item role, not by an element or class: the row holds a stretched link plus real
  // controls, so it is a <li> whose <a> covers only the name. Roles are also what upstream's own
  // suite selects by -- this repo has no data-testid convention to borrow.
  const lowRow = (name: string) => page.getByRole("listitem").filter({ hasText: name }).first();

  // Both routes into "low" must render: a filament under its own threshold, and one under the
  // global fallback with no threshold of its own. They are computed by different branches.
  await expect(lowRow(seeded.explicitLowName)).toBeVisible();
  await expect(lowRow(seeded.fallbackLowName)).toBeVisible();

  // The ordered one carries the pill; without an open order the row looks identical to one
  // nobody has acted on, so this is the assertion that the order actually reached the page.
  await expect(lowRow(seeded.orderedName).locator(".pill")).toHaveText(/Ordered/);

  // And the un-ordered one must NOT carry it -- otherwise a pill rendered unconditionally
  // would satisfy the check above and mean nothing.
  await expect(lowRow(seeded.fallbackLowName).locator(".pill")).toHaveCount(0);
});

test("Home links to the oldest order with an outstanding quantity", async ({ page, request }) => {
  const filament = await post(request, "/filament", {
    name: unique("Home outstanding order"),
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
    low_stock_threshold: 150,
  });
  const orderIds: number[] = [];
  try {
    const newer = await post(request, "/order", {
      ordered_at: "2026-02-01T00:00:00Z",
      lines: [{ filament_id: filament.id, quantity: 1 }],
    });
    orderIds.push(newer.id);
    const older = await post(request, "/order", {
      ordered_at: "2026-01-01T00:00:00Z",
      lines: [{ filament_id: filament.id, quantity: 2 }],
    });
    orderIds.push(older.id);
    const { lines } = await orderById(request, older.id);
    await expect(
      await request.post(`/api/v1/order/${older.id}/arrive`, {
        data: { lines: [{ line_id: lines[0].id, quantity: 1 }], create_spools: false },
      }),
    ).toBeOK();

    await openHome(page);
    const pill = page
      .getByRole("listitem")
      .filter({ hasText: filament.name })
      .getByRole("link", { name: /Ordered/ });
    await expect(pill).toHaveAttribute("href", `/orders?highlight=${older.id}`);

    await expect(
      await request.post(`/api/v1/order/${older.id}/arrive`, { data: { create_spools: false } }),
    ).toBeOK();
    await openHome(page);
    await expect(pill).toHaveAttribute("href", `/orders?highlight=${newer.id}`);
  } finally {
    await page.close();
    for (const id of orderIds) await expect(await request.delete(`/api/v1/order/${id}`)).toBeOK();
    await expect(await request.delete(`/api/v1/filament/${filament.id}`)).toBeOK();
  }
});

for (const path of ["/home", "/lowstock"]) {
  test(`${path} shares startup reads with the low-stock badge`, async ({ page, request }) => {
    const vendorQueries: Record<string, string>[] = [];
    const reads = {
      "/api/v1/filament": 0,
      "/api/v1/order": 0,
      "/api/v1/setting/": 0,
      "/api/v1/setting/low_stock_fallback_g": 0,
      "/api/v1/setting/unit_scaling": 0,
      "/api/v1/stats/home-filaments": 0,
    };
    page.on("request", (read) => {
      if (read.method() !== "GET") return;
      const url = new URL(read.url());
      if (url.pathname.endsWith("/api/v1/vendor")) vendorQueries.push(Object.fromEntries(url.searchParams));
      for (const endpoint of Object.keys(reads) as (keyof typeof reads)[]) {
        if (url.pathname.endsWith(endpoint)) reads[endpoint]++;
      }
    });

    // Home counts manufacturers even when they have no filaments.
    const unattached = path === "/home" ? await post(request, "/vendor", { name: unique("Unused") }) : undefined;
    try {
      await page.goto(path, { waitUntil: "networkidle" });
      const row = page.getByRole("listitem").filter({ hasText: seeded.fallbackLowName }).first();
      await expect(row).toBeVisible();
      const name = `${seeded.vendorName} - ${seeded.fallbackLowName}`;
      await expect(row.getByRole("link", { name, exact: true })).toBeVisible();
      const badge = page.locator("nav a", { hasText: "Low Stock" }).first().locator(".badge");
      await expect(badge).toHaveText(/^[1-9]\d*$/);
      expect(reads).toEqual({
        "/api/v1/filament": 0,
        "/api/v1/order": 0,
        "/api/v1/setting/": 1,
        "/api/v1/setting/low_stock_fallback_g": 1,
        "/api/v1/setting/unit_scaling": 0,
        "/api/v1/stats/home-filaments": 1,
      });
      expect(vendorQueries).toEqual(path === "/home" ? [{ limit: "1", offset: "0" }] : []);
      if (unattached) {
        const vendors = await request.get("/api/v1/vendor");
        await expect(vendors).toBeOK();
        const total = (await vendors.json()).length;
        const card = page.locator(".kpi-card").filter({ has: page.getByText("Manufacturers", { exact: true }) });
        await expect(card.locator(".kpi-value")).toHaveText(String(total));
        await page.getByRole("tab", { name: "By Manufacturer", exact: true }).click();
        const breakdown = page.getByRole("tabpanel");
        await expect(breakdown.getByText(seeded.vendorName, { exact: true })).toBeVisible();
        await expect(breakdown.getByText(unattached.name, { exact: true })).toHaveCount(0);
      }
    } finally {
      if (unattached) await expect(await request.delete(`/api/v1/vendor/${unattached.id}`)).toBeOK();
    }
  });
}

test("leaving Home during startup lets the low-stock badge finish", async ({ page }) => {
  let releaseFilaments!: () => void;
  const filamentsReady = new Promise<void>((resolve) => { releaseFilaments = resolve; });
  let filamentReads = 0;
  // Hold the compact read while Library loads its own catalog.
  await page.route((url) => url.pathname.endsWith("/api/v1/stats/home-filaments") && !url.search, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    filamentReads++;
    await filamentsReady;
    await route.continue();
  });

  try {
    await page.goto("/home", { waitUntil: "domcontentloaded" });
    await expect.poll(() => filamentReads).toBeGreaterThan(0);
    await page.getByRole("link", { name: "Library", exact: true }).first().click();
    await expect(page).toHaveURL((url) => url.pathname === "/");
  } finally {
    releaseFilaments();
  }

  const badge = page.locator("nav a", { hasText: "Low Stock" }).first().locator(".badge");
  await expect(badge).toHaveText(/^[1-9]\d*$/);
  expect(filamentReads).toBe(1);
});

test("Home retries a failed compact filament read", async ({ page }) => {
  let reads = 0;
  await page.route("**/api/v1/stats/home-filaments", async (route) => {
    if (++reads === 1) await route.fulfill({ status: 503 });
    else await route.continue();
  });

  await page.goto("/home");
  await page.locator(".state.error").getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.getByRole("link", { name: `${seeded.vendorName} - ${seeded.fallbackLowName}`, exact: true }),
  ).toBeVisible();
  expect(reads).toBe(2);
});

test("every tab switches and renders its panel", async ({ page }) => {
  const problems = watchForFailures(page);
  await openHome(page);

  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(5);
  for (let i = 0; i < 5; i++) {
    await tabs.nth(i).click();
    await expect(tabs.nth(i)).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tabpanel")).toBeVisible();
  }

  // The Usage tab is the one backed by a fork-only endpoint (/stats/usage). A 404 there leaves
  // an empty panel that looks deliberate, so the failure watcher matters most here.
  expect(problems, `page reported: ${problems.join(" | ")}`).toHaveLength(0);
});

test.describe("Home Usage buckets", () => {
  test.use({ serviceWorkers: "block" });

  for (const monthReady of [false, true]) {
    test(`keeps Day loading after switching from ${monthReady ? "loaded" : "pending"} Month`, async ({ page }) => {
      const finishMonth = Promise.withResolvers<void>();
      const finishDay = Promise.withResolvers<void>();
      const usagePath = (url: URL) => url.pathname.endsWith("/api/v1/stats/usage");
      const requestFor = (bucket: string) => (request: Request) => {
        const url = new URL(request.url());
        return usagePath(url) && url.searchParams.get("bucket") === bucket;
      };
      await page.route(usagePath, async (route) => {
        if (requestFor("month")(route.request())) {
          if (!monthReady) {
            await finishMonth.promise;
            // Day has already replaced this request. Chromium may have cancelled it first.
            await route.abort().catch(() => {});
            return;
          }
          await route.fulfill({ json: [{ period: "2026-07", consumed_weight: 834, cost: 0 }] });
        } else if (requestFor("day")(route.request())) {
          await finishDay.promise;
          await route.fulfill({ json: [{ period: "2026-07-15", consumed_weight: 215, cost: 0 }] });
        } else {
          await route.fallback();
        }
      });

      try {
        await openHome(page);
        await Promise.all([page.waitForRequest(requestFor("month")), page.getByRole("tab", { name: "Usage" }).click()]);
        const panel = page.getByRole("tabpanel");
        const loading = panel.getByText("Loading...", { exact: true });
        const monthTotal = panel.getByText("834 g", { exact: true });
        const chart = panel.locator(".chart");
        if (monthReady) {
          await expect(monthTotal).toBeVisible();
          await expect(chart).toBeVisible();
        } else {
          await expect(loading).toBeVisible();
        }

        const monthFailed = monthReady ? undefined : page.waitForEvent("requestfailed", requestFor("month"));
        await Promise.all([page.waitForRequest(requestFor("day")), panel.getByRole("button", { name: "Day" }).click()]);
        finishMonth.resolve();
        await monthFailed;

        await expect(loading).toBeVisible();
        await expect(monthTotal).toHaveCount(0);
        await expect(chart).toHaveCount(0);
        await expect(panel.getByText("No filament usage recorded yet.")).toHaveCount(0);
        finishDay.resolve();
        await expect(chart.getByText("07-15", { exact: true })).toBeVisible();
        await expect(panel.getByText("215 g", { exact: true })).toBeVisible();
        await expect(loading).toHaveCount(0);
      } finally {
        finishMonth.resolve();
        finishDay.resolve();
      }
    });
  }
});

test("the page scrolls inside the app shell rather than overflowing it", async ({ page }) => {
  // The regression guard. The layout shell is height:100dvh and every page scrolls *within* it
  // (upstream's pages all carry `scroll-y`). If a page grows the document instead, whatever is
  // fixed at the bottom of the shell (the footer then, the phone layout's bottom bar now) ends
  // up painted across the page's own content -- which is exactly what shipped.
  //
  // Asserted behaviourally, on the document's own height, rather than by checking for a class
  // name: this keeps working if the class is ever renamed, and catches any other way a page
  // might break the same rule.
  await page.setViewportSize({ width: 700, height: 800 });
  await openHome(page);

  const { docScroll, viewport, pageScrolls } = await page.evaluate(() => {
    const el = document.querySelector(".page") as HTMLElement | null;
    return {
      docScroll: document.documentElement.scrollHeight,
      viewport: window.innerHeight,
      pageScrolls: el ? el.scrollHeight > el.clientHeight : false,
    };
  });

  expect(
    docScroll,
    `the document grew to ${docScroll}px against a ${viewport}px viewport, so the page is ` +
      `overflowing the shell instead of scrolling inside it`,
  ).toBeLessThanOrEqual(viewport + 1);

  // And the content really is taller than the pane -- otherwise the check above passes trivially
  // on a page that happens to be short, proving nothing.
  expect(pageScrolls, "seeded content should overflow the pane at 700x800").toBe(true);
});

test("a long spool name stays inside the desktop Home grid", async ({ page, request }) => {
  const vendor = await post(request, "/vendor", { name: unique("WideVendor").padEnd(64, "W") });
  const name = unique("WideFilament").padEnd(64, "M");
  const filament = await post(request, "/filament", {
    vendor_id: vendor.id,
    name,
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
  });
  await post(request, "/spool", {
    filament_id: filament.id,
    used_weight: 250,
    last_used: new Date().toISOString(),
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openHome(page);
  const timeline = page.locator(".right-section").first();
  await expect(timeline).toContainText(name);

  const right = (await timeline.boundingBox())!;
  const grid = (await page.locator(".main").boundingBox())!;
  expect(right.x + right.width, "the Home grid clips the right column").toBeLessThanOrEqual(grid.x + grid.width + 1);
});
