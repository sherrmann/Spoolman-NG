import { expect, test, type WebSocketRoute } from "@playwright/test";

test.use({ viewport: { width: 1200, height: 650 }, serviceWorkers: "block" });

// IDs are integer tokens in the API, but the group key remains a string. Emit the
// fixture's large IDs without first rounding them through a JavaScript number.
const apiBody = (value: unknown) => JSON.stringify(value).replace(/("id":)"(\d+)"/g, "$1$2");

test("a 100-group Library loads nearby rows and defers offscreen refreshes", async ({ page, baseURL }) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  const pageSize = 100;
  const filamentIds = Array.from({ length: pageSize - 2 }, (_, index) => String(index + 1));
  filamentIds.push("9007199254740992", "9007199254740993");
  const filaments = filamentIds.map((id, index) => ({
    id,
    name: `Viewport filament ${String(index + 1).padStart(3, "0")}`,
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
  }));
  const first = filaments[0];
  const last = filaments[pageSize - 1];
  const lastSpoolId = "9223372036854775807";
  const filamentsById = new Map(filaments.map((filament) => [filament.id, filament]));
  const summaries: URLSearchParams[] = [];
  const detailReads: URLSearchParams[] = [];
  let socket: WebSocketRoute | undefined;
  let destination = "Original shelf";
  let holdFarRead: Promise<void> | undefined;

  function spoolFor(filament: (typeof filaments)[number]) {
    return {
      id: filament.id === last.id ? lastSpoolId : filament.id,
      filament,
      initial_weight: 1000,
      used_weight: 125,
      remaining_weight: 875,
      location: filament.id === last.id ? destination : "Fixture shelf",
      registered: "2026-01-01T00:00:00Z",
    };
  }

  await page.routeWebSocket((url) => url.pathname.endsWith("/api/v1/spool"), (route) => {
    socket = route;
  });
  await page.route("**/api/v1/stats/low-stock-count", (route) => route.fulfill({ json: { count: 3 } }));
  const isEndpoint = (resource: string, url: URL) => url.pathname.endsWith(`/api/v1/${resource}`);
  const requestedIds = (query: URLSearchParams) => (query.get("filament.id") ?? "").split(",");
  await page.route((url) => isEndpoint("spool/group", url), (route) => {
    summaries.push(new URL(route.request().url()).searchParams);
    return route.fulfill({
      contentType: "application/json",
      headers: { "x-total-count": String(pageSize) },
      body: apiBody(
        filaments.map((filament) => ({
          group_by: "filament",
          key: filament.id,
          filament,
          spool_count: 1,
          in_use_count: 1,
          total_remaining_weight: 875,
        })),
      ),
    });
  });
  await page.route((url) => isEndpoint("spool", url), async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const query = new URL(route.request().url()).searchParams;
    detailReads.push(query);
    const requested = requestedIds(query);
    const spools = requested.flatMap((id) => {
      const filament = filamentsById.get(id);
      return filament ? [spoolFor(filament)] : [];
    });
    if (requested.includes(last.id) && holdFarRead) await holdFarRead;
    return route.fulfill({
      contentType: "application/json",
      headers: { "x-total-count": String(spools.length) },
      body: apiBody(spools),
    });
  });

  await page.goto(`${base}/?group=filament&size=100&sort=filament.name&dir=asc`, { waitUntil: "networkidle" });
  const firstHeader = page.getByRole("link", { name: `Open ${first.name}`, exact: true });
  const lastHeader = page.getByRole("link", { name: `Open ${last.name}`, exact: true });
  const spoolRow = (id: string) => page.locator("a.row").filter({ has: page.getByText(`#${id}`, { exact: true }) });
  const firstRow = spoolRow(first.id);
  const lastRow = spoolRow(lastSpoolId);
  const farReads = () => detailReads.filter((query) => requestedIds(query).includes(last.id));
  const badge = page.locator("nav a", { hasText: "Low Stock" }).first().locator(".badge");

  await expect(firstRow).toBeInViewport();
  await expect(lastHeader).toBeAttached();
  await expect(lastHeader).not.toBeInViewport();
  await expect(lastRow).toHaveCount(0);
  expect(farReads()).toHaveLength(0);
  expect(detailReads.length).toBeLessThan(pageSize);
  expect(detailReads.some((query) => requestedIds(query).includes(first.id) && requestedIds(query).length > 1)).toBe(true);
  expect(summaries).toHaveLength(1);
  expect(Object.fromEntries(summaries[0])).toMatchObject({
    group_by: "filament",
    limit: "100",
    offset: "0",
    sort: "group.title:asc",
  });
  await expect(badge).toHaveText("3");

  const groups = page.locator(".groups.scroll-y");
  const scrollToTop = () => groups.evaluate((element) => {
    element.scrollTop = 0;
  });
  const pendingFarRead = Promise.withResolvers<void>();
  holdFarRead = pendingFarRead.promise;
  try {
    await lastHeader.scrollIntoViewIfNeeded();
    await expect.poll(() => farReads().length).toBe(1);
    await scrollToTop();
    await expect(lastHeader).not.toBeInViewport();
    // Let the observer process the exit while the first read is still pending.
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
  } finally {
    holdFarRead = undefined;
    pendingFarRead.resolve();
  }
  await expect(lastRow).toContainText("Original shelf");
  await lastHeader.scrollIntoViewIfNeeded();
  await expect(lastRow).toHaveAttribute("href", new RegExp(`sel=spool(%3A|:)${lastSpoolId}(&|$)`));
  await lastRow.scrollIntoViewIfNeeded();
  await expect(lastRow).toBeInViewport();
  expect(farReads()).toHaveLength(1);
  const farQuery = farReads()[0];
  const farIds = requestedIds(farQuery);
  expect(farIds).toContain(last.id);
  expect(Object.fromEntries(farQuery)).toMatchObject({
    limit: String(farIds.length > 1 ? farIds.length + 1 : 8),
    offset: "0",
    sort: "filament.name:asc,id:asc",
  });

  await scrollToTop();
  await expect(firstHeader).toBeInViewport();
  await expect(lastRow).not.toBeInViewport();
  await lastHeader.scrollIntoViewIfNeeded();
  await expect(lastRow).toContainText("Original shelf");
  expect(farReads()).toHaveLength(1);

  await scrollToTop();
  await expect(firstHeader).toBeInViewport();
  await expect(lastHeader).not.toBeInViewport();
  await expect.poll(() => Boolean(socket)).toBe(true);
  destination = "Updated shelf";
  const visibleRefresh = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return isEndpoint("spool", url) && requestedIds(url.searchParams).includes(first.id);
  });
  socket!.send(apiBody({ type: "updated", resource: "spool", payload: spoolFor(last) }));
  expect((await visibleRefresh).ok()).toBe(true);
  expect(farReads()).toHaveLength(1);

  await lastHeader.scrollIntoViewIfNeeded();
  await expect(lastRow).toContainText("Updated shelf");
  expect(farReads()).toHaveLength(2);
  await expect(badge).toHaveText("3");
});
