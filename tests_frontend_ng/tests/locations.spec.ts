import { expect, test, type Page } from "@playwright/test";
import { post, seedLocation, unique } from "./helpers";

/**
 * The fork's Location ENTITY registry (client_v2/src/routes/locations/) and the detail page a
 * scanned `WEB+SPOOLMAN:L-<id>` label lands on (routes/location/show/[id]/).
 *
 * Deliberately NOT a board test. Grouping spools by location, and dragging them between
 * columns, is upstream's own /dashboard page; this suite covers only the registry rows that
 * carry custom fields and a scannable identity, which /dashboard has no notion of.
 *
 * The registry and a spool's `location` string share no foreign key -- a spool is matched to a
 * row by name equality -- so the detail page's spool list is asserted through that matching
 * rather than through any relation the API would enforce.
 */

const row = (page: Page, text: string) =>
  page.getByRole("listitem").filter({ hasText: text }).first();

async function openLocations(page: Page) {
  await page.goto("/locations", { waitUntil: "networkidle" });
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

/** A location plus a spool actually stored there (matched by name, not by id). */
async function seedOccupied(request: Parameters<typeof seedLocation>[0], prefix: string) {
  const loc = await seedLocation(request, prefix);
  const post = async (path: string, body: unknown) => {
    const res = await request.post(`/api/v1${path}`, {
      headers: { "Content-Type": "application/json" },
      data: JSON.stringify(body),
    });
    if (!res.ok()) throw new Error(`POST ${path} -> ${res.status()} ${await res.text()}`);
    return res.json();
  };
  const vendor = await post("/vendor", { name: unique(`${prefix}Vendor`) });
  const filament = await post("/filament", {
    name: unique(`${prefix}Fil`),
    vendor_id: vendor.id,
    material: "PLA",
    color_hex: "22AA66",
    price: 20,
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
    spool_weight: 190,
  });
  await post("/spool", { filament_id: filament.id, used_weight: 250, location: loc.name });
  return { ...loc, filamentName: filament.name as string };
}

test("lists registry rows with their name and spool count", async ({ page, request }) => {
  const occupied = await seedOccupied(request, "List");
  await openLocations(page);

  const r = row(page, occupied.name);
  await expect(r).toBeVisible();
  await expect(r).toContainText("1");
});

test.describe("loading the Locations registry", () => {
  test.use({ serviceWorkers: "block" });
  const locationsList = (url: URL) => url.pathname.endsWith("/api/v1/locations");
  const locationFields = (url: URL) => url.pathname.endsWith("/api/v1/field/location");

  test("field definitions do not restart a held location list read", async ({ page, request }) => {
    const location = await seedLocation(request, "DelayedFields");
    const releaseFields = Promise.withResolvers<void>();
    const releaseLocations = Promise.withResolvers<void>();
    let reads = 0;

    try {
      await page.route(locationFields, async (route) => {
        await releaseFields.promise;
        await route.fulfill({
          json: [{ key: "zone", entity_type: "location", name: "Zone", field_type: "text", order: 1 }],
        });
      });
      await page.route(locationsList, async (route) => {
        reads++;
        await releaseLocations.promise;
        // The original request may have been cancelled by the field definitions on the baseline.
        await route.continue().catch(() => {});
      });
      await Promise.all([
        page.waitForRequest((read) => locationsList(new URL(read.url()))),
        page.goto("/locations", { waitUntil: "domcontentloaded" }),
      ]);
      await expect(page.getByText("Loading", { exact: true })).toBeVisible();

      const definitions = page.waitForResponse((response) => locationFields(new URL(response.url())));
      releaseFields.resolve();
      await (await definitions).finished();
      releaseLocations.resolve();
      await expect(row(page, location.name).getByRole("button", { name: "Custom fields" })).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(reads).toBe(1);
    } finally {
      releaseFields.resolve();
      releaseLocations.resolve();
      await request.delete(`/api/v1/locations/${location.id}`);
    }
  });

  test("a live spool change keeps the initial location list loading through refresh", async ({ page, request }) => {
    const location = await seedLocation(request, "LocationsLive");
    const releaseFields = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    let reads = 0;
    let filamentId: number | undefined;

    try {
      const filament = await post(request, "/filament", { name: unique("LocationsLive"), density: 1.24, diameter: 1.75 });
      filamentId = filament.id;
      // Isolate the spool-triggered refresh from the independent field definitions request.
      await page.route(locationFields, async (route) => {
        await releaseFields.promise;
        await route.continue();
      });
      await page.route(locationsList, async (route) => {
        if (++reads === 1) {
          await releaseFirst.promise;
          await route.abort().catch(() => {});
        } else {
          await releaseRefresh.promise;
          await route.continue();
        }
      });
      await page.addInitScript(() => {
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = class extends NativeWebSocket {
          constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
            super(...args);
            if (new URL(this.url).pathname.endsWith("/api/v1/spool")) {
              this.addEventListener("open", () => document.documentElement.setAttribute("data-test-spool-socket", "open"), {
                once: true,
              });
            }
          }
        };
      });
      await Promise.all([
        page.waitForRequest((read) => locationsList(new URL(read.url()))),
        page.goto("/locations", { waitUntil: "domcontentloaded" }),
      ]);
      await expect(page.locator("html")).toHaveAttribute("data-test-spool-socket", "open");
      const firstAborted = page.waitForEvent("requestfailed", (read) => locationsList(new URL(read.url())));
      await Promise.all([
        page.waitForRequest((read) => locationsList(new URL(read.url()))),
        post(request, "/spool", { filament_id: filament.id, location: location.name }),
      ]);
      releaseFirst.resolve();
      await firstAborted;

      await expect(page.getByText("Loading", { exact: true })).toBeVisible();
      await expect(page.getByText("No locations yet.", { exact: true })).toHaveCount(0);
      releaseRefresh.resolve();
      await expect(row(page, location.name).getByLabel("Spools stored here")).toHaveText("1");
    } finally {
      releaseFields.resolve();
      releaseFirst.resolve();
      releaseRefresh.resolve();
      if (filamentId !== undefined) await request.delete(`/api/v1/filament/${filamentId}?cascade=true`);
      await request.delete(`/api/v1/locations/${location.id}`);
    }
  });
});

test("clicking anywhere on a row opens that location", async ({ page, request }) => {
  // Same stretched-link guard as orders.spec.ts: the name's ::after covers the whole <li>, and
  // only stays covering it while `.name` itself is unpositioned. Playwright clicks the centre,
  // which is well away from the name text at the row's left edge.
  const loc = await seedLocation(request, "Click");
  await openLocations(page);

  await row(page, loc.name).click();

  await expect(page).toHaveURL(new RegExp(`/location/show/${loc.id}$`));
  await expect(page.getByRole("heading", { name: loc.name })).toBeVisible();
});

test("creating a location rejects a duplicate name before writing", async ({ page, request }) => {
  const existing = await seedLocation(request, "Dupe");
  await openLocations(page);

  await page.getByRole("button", { name: /new location/i }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill(existing.name);
  await dialog.getByRole("button", { name: /create/i }).click();

  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/already exists/i);

  // The backend puts no uniqueness constraint on location.name -- a duplicate POST would have
  // returned 200 and left two rows -- so the guard has to be the client's, and this asserts the
  // server never saw the request rather than that the dialog looked unhappy.
  const rows = (await (await request.get(`/api/v1/locations?name=${encodeURIComponent(existing.name)}`)).json()) as unknown[];
  expect(rows).toHaveLength(1);
});

test("creating a location adds it to the registry", async ({ page, request }) => {
  const name = unique("Fresh");
  await openLocations(page);

  await page.getByRole("button", { name: /new location/i }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill(name);
  await dialog.getByRole("button", { name: /create/i }).click();

  await expect(row(page, name)).toBeVisible();
  const rows = (await (await request.get(`/api/v1/locations?name=${encodeURIComponent(name)}`)).json()) as { name: string }[];
  expect(rows.map((r) => r.name)).toContain(name);
});

test("a location holding spools cannot be deleted", async ({ page, request }) => {
  const occupied = await seedOccupied(request, "Held");
  const empty = await seedLocation(request, "Empty");
  await openLocations(page);

  // Deleting a row that still names spools would orphan their custom-field values, so the
  // control is absent rather than merely disabled.
  await expect(row(page, occupied.name).getByRole("button", { name: /delete/i })).toHaveCount(0);
  await expect(row(page, empty.name).getByRole("button", { name: /delete/i })).toBeVisible();
});

test.describe("location detail inventory", () => {
  test.use({ serviceWorkers: "block" });

  const variants = [
    { label: "punctuation", suffix: ", %_ Shelf" },
    { label: "a quote before a comma", suffix: '\", Shelf' },
    { label: "an empty name", suffix: "" },
  ];

  for (const { label, suffix } of variants) {
    test(`matches a location with ${label} using the embedded filament and manufacturer`, async ({ page, request }) => {
      const prefix = unique("Detail");
      const name = suffix ? prefix + suffix : "";
      const loc = await post(request, "/locations", { name });
      const vendor = await post(request, "/vendor", {
        name: `${prefix} Vendor`,
      });
      const filament = await post(request, "/filament", {
        name: `${prefix} Filament`,
        vendor_id: vendor.id,
        density: 1.24,
        diameter: 1.75,
        weight: 1000,
      });
      const spoolIds: number[] = [];
      const createSpool = async (location: string | null, archived = false) => {
        const spool = await post(request, "/spool", {
          filament_id: filament.id,
          used_weight: 250,
          location,
          archived,
        });
        spoolIds.push(spool.id);
        return spool;
      };
      const reads: URL[] = [];
      page.on("request", (read) => {
        const url = new URL(read.url());
        if (read.method() === "GET" && /\/api\/v1\/(spool|filament|vendor)$/.test(url.pathname)) {
          reads.push(url);
        }
      });
      const linkFor = (id: number) => page.locator(`a[href$="?sel=spool:${id}"]`);

      try {
        const matching = await createSpool(name);
        const secondMatch = name === "" ? await createSpool(null) : undefined;
        const elsewhere = await createSpool(name ? name.toUpperCase() : prefix);
        const archived = await createSpool(name, true);
        await page.goto(`/location/show/${loc.id}`, {
          waitUntil: "networkidle",
        });

        const link = linkFor(matching.id);
        await expect(link).toBeVisible();
        await expect(link).toContainText(`${vendor.name} - ${filament.name}`);
        await expect(link).toContainText(/750(?:\.0)? g/);
        if (secondMatch) await expect(linkFor(secondMatch.id)).toBeVisible();
        await expect(linkFor(elsewhere.id)).toHaveCount(0);
        await expect(linkFor(archived.id)).toHaveCount(0);
        expect(reads.map((url) => url.pathname.split("/").at(-1))).toEqual(["spool"]);
        expect(reads[0]?.searchParams.get("allow_archived")).toBe("false");
        const expectedFilter = suffix.startsWith('"') ? null : name === "" ? "" : `"${name}"`;
        expect(reads[0]?.searchParams.get("location")).toBe(expectedFilter);
      } finally {
        for (const spoolId of spoolIds) await request.delete(`/api/v1/spool/${spoolId}`);
        await request.delete(`/api/v1/filament/${filament.id}`);
        await request.delete(`/api/v1/vendor/${vendor.id}`);
        await request.delete(`/api/v1/locations/${loc.id}`);
      }
    });
  }
});

test.describe("switching location detail IDs", () => {
  test.use({ serviceWorkers: "block" });

  for (const firstReady of [false, true]) {
    test(`keeps the new location loading after switching from a ${firstReady ? "loaded" : "pending"} location`, async ({
      page,
      request,
    }) => {
      const first = await seedLocation(request, "OldLocation");
      const releaseFirst = Promise.withResolvers<void>();
      const releaseNext = Promise.withResolvers<void>();
      let next: Awaited<ReturnType<typeof seedLocation>> | undefined;
      const detailFor = (id: number) => (url: URL) => url.pathname.endsWith(`/api/v1/locations/${id}`);
      const spoolsFor = (name: string) => (url: URL) =>
        url.pathname.endsWith("/api/v1/spool") && url.searchParams.get("location") === `"${name}"`;
      const firstDetail = detailFor(first.id);
      const firstSpools = spoolsFor(first.name);
      const pendingRead = firstReady ? firstSpools : firstDetail;
      const spoolReads: Array<string | null> = [];
      page.on("request", (read) => {
        const url = new URL(read.url());
        if (read.method() === "GET" && url.pathname.endsWith("/api/v1/spool")) {
          spoolReads.push(url.searchParams.get("location"));
        }
      });

      try {
        next = await seedLocation(request, "NextLocation");
        const nextDetail = detailFor(next.id);
        await page.route(pendingRead, async (route) => {
          await releaseFirst.promise;
          // The route change may already have cancelled this held request.
          await route.abort().catch(() => {});
        });
        await page.route(nextDetail, async (route) => {
          await releaseNext.promise;
          await route.continue();
        });

        // Warm the shared field definitions before opening the first detail from the registry.
        await openLocations(page);
        const [detailSocket] = await Promise.all([
          page.waitForEvent("websocket", (socket) => new URL(socket.url()).pathname.endsWith("/api/v1/locations")),
          page.waitForRequest((read) => pendingRead(new URL(read.url()))),
          row(page, first.name).click(),
        ]);
        const firstHeading = page.getByRole("heading", {
          name: first.name,
          exact: true,
        });
        const loading = page.getByText("Loading", { exact: true });
        await expect(firstReady ? firstHeading : loading).toBeVisible();

        const firstAborted = page.waitForEvent("requestfailed", (read) => pendingRead(new URL(read.url())));
        // Follow a saved location link without remounting the detail page.
        await Promise.all([
          page.waitForRequest((read) => nextDetail(new URL(read.url()))),
          page.evaluate((id) => {
            const link = document.createElement("a");
            link.href = `./${id}`;
            document.body.append(link);
            link.click();
            link.remove();
          }, next.id),
        ]);
        await firstAborted;
        releaseFirst.resolve();

        await expect(firstHeading).toHaveCount(0);
        await expect(loading).toBeVisible();
        await expect(page).toHaveTitle("Location | Spoolman");
        expect(spoolReads).toEqual(firstReady ? [`"${first.name}"`] : []);

        const nextSpools = spoolsFor(next.name);
        const nextInventory = page.waitForResponse((response) => response.ok() && nextSpools(new URL(response.url())));
        releaseNext.resolve();
        await nextInventory;
        await expect(page.getByRole("heading", { name: next.name, exact: true })).toBeVisible();
        expect(spoolReads).toEqual(firstReady ? [`"${first.name}"`, `"${next.name}"`] : [`"${next.name}"`]);
        expect(detailSocket.isClosed()).toBe(false);
      } finally {
        releaseFirst.resolve();
        releaseNext.resolve();
        await request.delete(`/api/v1/locations/${first.id}`);
        if (next) await request.delete(`/api/v1/locations/${next.id}`);
      }
    });
  }
});

test("a stale QR label lands on a clear message, not a blank page", async ({ page }) => {
  const spoolReads: string[] = [];
  page.on("request", (read) => {
    if (read.method() === "GET" && new URL(read.url()).pathname.endsWith("/api/v1/spool")) {
      spoolReads.push(read.url());
    }
  });
  await page.goto("/location/show/999999", { waitUntil: "networkidle" });
  await expect(page.getByText(/no longer exists/i)).toBeVisible();
  expect(spoolReads).toEqual([]);
});

test("remote location changes update the registry and an open detail", async ({ page, context, request }) => {
  const name = unique("Live dry box");
  const renamed = `${name} moved`;
  const key = unique("humidity").replaceAll("-", "_");
  const fieldPath = `/api/v1/field/location/${key}`;
  const field = await request.post(fieldPath, { data: { name: "Humidity", field_type: "float", unit: "%" } });
  expect(field.ok()).toBeTruthy();
  const filament = await post(request, "/filament", { name, density: 1.24, diameter: 1.75, weight: 1000 });
  const spool = await post(request, "/spool", { filament_id: filament.id, location: name });
  let locationPath: string | undefined;
  const locationSocket = (tab: Page) =>
    tab.waitForEvent("websocket", (socket) => new URL(socket.url()).pathname.endsWith("/api/v1/locations"));

  try {
    await context.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
          super(...args);
          if (!new URL(this.url).pathname.endsWith("/api/v1/locations")) return;
          this.addEventListener("open", () => this.send("ping"), { once: true });
          this.addEventListener("message", ({ data }) => {
            if (JSON.parse(data).status === "healthy") {
              document.documentElement.setAttribute("data-test-location-socket", "ready");
            }
          });
        }
      };
    });
    await openLocations(page);
    await expect(page.locator("html")).toHaveAttribute("data-test-location-socket", "ready");
    const location = await post(request, "/locations", { name, comment: "Drying", extra: { [key]: "34.5" } });
    locationPath = `/api/v1/locations/${location.id}`;
    await expect(row(page, name)).toBeVisible();

    const detail = await context.newPage();
    const spoolReads: Array<string | null> = [];
    detail.on("request", (read) => {
      const url = new URL(read.url());
      if (read.method() === "GET" && url.pathname.endsWith("/api/v1/spool")) {
        spoolReads.push(url.searchParams.get("location"));
      }
    });
    const [socket] = await Promise.all([
      locationSocket(detail),
      detail.goto(`/location/show/${location.id}`, { waitUntil: "networkidle" }),
    ]);
    await expect(detail.locator("html")).toHaveAttribute("data-test-location-socket", "ready");
    await expect(detail.getByText("34.5 %", { exact: true })).toBeVisible();
    const spoolLink = detail.locator(`a[href$="?sel=spool:${spool.id}"]`);
    await expect(spoolLink).toBeVisible();

    const updateEvent = socket.waitForEvent("framereceived", {
      predicate: ({ payload }) => {
        const event = JSON.parse(String(payload));
        return event.resource === "location" && event.payload?.id === location.id && event.type === "updated";
      },
    });
    const updated = await request.patch(locationPath, { data: { comment: "Ready to print", extra: { [key]: "42.5" } } });
    expect(updated.ok()).toBeTruthy();
    await updateEvent;
    await expect(row(page, name)).toContainText("Ready to print");
    await expect(detail.getByText("42.5 %", { exact: true })).toBeVisible();
    await expect(spoolLink).toBeVisible();
    expect(spoolReads).toEqual([`"${name}"`]);

    expect((await request.patch(locationPath, { data: { name: renamed } })).ok()).toBeTruthy();
    await expect(page.getByRole("link", { name: renamed, exact: true })).toBeVisible();
    await expect(detail.getByRole("heading", { name: renamed, exact: true })).toBeVisible();
    await expect(detail.getByText("No spools are stored at this location.")).toBeVisible();
    await expect(spoolLink).toHaveCount(0);
    expect(spoolReads).toEqual([`"${name}"`, `"${renamed}"`]);

    expect((await request.delete(locationPath)).ok()).toBeTruthy();
    locationPath = undefined;
    await expect(page.getByRole("link", { name: renamed, exact: true })).toHaveCount(0);
    await expect(detail.getByText(/no longer exists/i)).toBeVisible();
    await expect(detail).toHaveTitle("Location | Spoolman");
  } finally {
    await request.delete(`/api/v1/spool/${spool.id}`);
    await request.delete(`/api/v1/filament/${filament.id}`);
    if (locationPath) await request.delete(locationPath);
    await request.delete(fieldPath);
  }
});

test("the page scrolls inside the app shell rather than overflowing it", async ({ page, request }) => {
  await seedLocation(request, "Scroll");
  await page.setViewportSize({ width: 700, height: 800 });
  await openLocations(page);
  const { docScroll, viewport } = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollHeight,
    viewport: window.innerHeight,
  }));
  expect(docScroll, `the document grew to ${docScroll}px`).toBeLessThanOrEqual(viewport + 1);
});
