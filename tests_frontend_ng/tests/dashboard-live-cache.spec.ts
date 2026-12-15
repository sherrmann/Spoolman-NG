import { expect, test } from "@playwright/test";
import { post, unique } from "./helpers";

test("the dashboard reflects live manufacturer edits, spool moves and archives", async ({
  page,
  request,
}) => {
  const vendor = await post(request, "/vendor", { name: unique("Dashboard maker") });
  const vendorUrl = `/api/v1/vendor/${vendor.id}`;
  let filamentId: number | undefined;

  try {
    const filament = await post(request, "/filament", {
      name: unique("Dashboard PLA"),
      vendor_id: vendor.id,
      material: "PLA",
      density: 1.24,
      diameter: 1.75,
      weight: 1000,
    });
    filamentId = filament.id;
    const from = unique("Dashboard shelf A");
    const to = unique("Dashboard shelf B");
    const spool = await post(request, "/spool", { filament_id: filament.id, location: from });
    const anchor = await post(request, "/spool", { filament_id: filament.id, location: to });
    const spoolUrl = `/api/v1/spool/${spool.id}`;

    // Discovered groups are saved automatically. Keep the test shelves out of the shared layout.
    await page.route("**/api/v1/setting/dashboard_groups", (route) =>
      route.request().method() === "POST" ? route.fulfill({ json: {} }) : route.continue(),
    );
    // Observe the real socket's handshake before using the API to trigger live messages.
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
          super(...args);
          if (new URL(this.url).pathname.endsWith("/api/v1/spool")) {
            this.addEventListener(
              "open",
              () => {
                document.documentElement.setAttribute("data-test-spool-socket", "open");
              },
              { once: true },
            );
          }
        }
      };
    });

    await page.goto("/dashboard?by=location");
    const shelfHeading = (name: string) => page.getByRole("button", { name, exact: true });
    const shelf = (name: string) => page.locator(".card").filter({ has: shelfHeading(name) });
    const chipSelector = (id: number) => `a.chip[href$="?sel=spool:${id}"]`;
    const originChip = shelf(from).locator(chipSelector(spool.id));
    const destinationChip = shelf(to).locator(chipSelector(spool.id));
    const anchorChip = shelf(to).locator(chipSelector(anchor.id));
    const title = (vendorName: string) => `#${spool.id} ${vendorName} - ${filament.name}`;

    // Load both bucket pages before mutating the source. The destination already has one spool.
    await shelfHeading(from).scrollIntoViewIfNeeded();
    await expect(originChip.locator(".chip-title")).toHaveText(title(vendor.name));
    await shelfHeading(to).scrollIntoViewIfNeeded();
    await expect(anchorChip).toBeVisible();
    await expect(destinationChip).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("data-test-spool-socket", "open");

    const renamed = unique("Renamed dashboard maker");
    await expect(await request.patch(vendorUrl, { data: { name: renamed } })).toBeOK();
    await expect(originChip.locator(".chip-title")).toHaveText(title(renamed));

    await expect(await request.patch(spoolUrl, { data: { location: to, used_weight: 750 } })).toBeOK();
    await expect(originChip).toHaveCount(0);
    await expect(destinationChip.locator(".chip-title")).toHaveText(title(renamed));
    await expect(destinationChip.getByText("250 g", { exact: true })).toBeVisible();
    await expect(shelf(to).locator(".card-meta")).toHaveText("2 spools");

    await expect(await request.patch(spoolUrl, { data: { archived: true } })).toBeOK();
    await expect(page.locator(chipSelector(spool.id))).toHaveCount(0);
    await expect(anchorChip).toBeVisible();
    await expect(shelf(to).locator(".card-meta")).toHaveText("1 spool");
    await expect(page).toHaveURL(/\/dashboard\?by=location$/);
  } finally {
    await page.close();
    if (filamentId !== undefined) {
      await expect(await request.delete(`/api/v1/filament/${filamentId}?cascade=true`)).toBeOK();
    }
    await expect(await request.delete(vendorUrl)).toBeOK();
  }
});
