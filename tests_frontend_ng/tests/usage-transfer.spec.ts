import { expect, test, type Locator } from "@playwright/test";
import { post, unique } from "./helpers";
import { expectCleanLayout, expectInViewport } from "./mobile/layout";

for (const width of [320, 393, 1280]) {
  test(`moves usage from the spool inspector at ${width}px`, async ({ page, request }, info) => {
    const activate = (control: Locator) => (info.project.use.hasTouch ? control.tap() : control.click());
    const filament = await post(request, "/filament", {
      name: unique("Usage correction"),
      density: 1.24,
      diameter: 1.75,
      weight: 1000,
    });
    const source = await post(request, "/spool", { filament_id: filament.id, used_weight: 80 });
    const target = await post(request, "/spool", { filament_id: filament.id, used_weight: 20 });
    try {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/?sel=spool:${source.id}`);
      await activate(page.getByRole("button", { name: "Adjust weight" }));
      await activate(page.getByRole("button", { name: "Move usage", exact: true }));

      const destination = page.getByRole("textbox", { name: "Destination spool ID" });
      const weight = page.getByRole("textbox", { name: "Usage to move" });
      const apply = page.getByRole("button", { name: "Apply", exact: true });
      await weight.fill("35");
      await destination.fill("92233720368547758070");
      await activate(apply);
      await expect(page.getByRole("alert").filter({ hasText: "Enter a different spool ID" })).toBeVisible();
      await expect(destination).toHaveValue("92233720368547758070");
      await destination.fill(String(target.id));
      await expect(page.getByRole("alert").filter({ hasText: "Enter a different spool ID" })).toHaveCount(0);
      await apply.scrollIntoViewIfNeeded();
      await expectCleanLayout(page, "usage transfer controls");
      await expectInViewport(page, "Apply usage transfer", await apply.boundingBox());
      if (info.project.use.hasTouch) {
        for (const control of [destination, weight, apply]) {
          expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        }
      }
      const screenshot = info.outputPath(`usage-transfer-${width}.png`);
      await page.screenshot({ path: screenshot });
      await info.attach(`usage-transfer-${width}`, { path: screenshot, contentType: "image/png" });

      if (width === 320) {
        // The server commits the move, but the browser loses the response.
        await page.route(
          "**/transfer-usage",
          async (route) => {
            await route.fetch();
            await route.abort("failed");
          },
          { times: 1 },
        );
        await activate(apply);
        await expect(page.locator(".adj-error")).toBeVisible();
        await weight.fill("035.0");
      }

      const [response] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().endsWith("/transfer-usage") && res.request().method() === "POST",
        ),
        activate(apply),
      ]);
      expect(response.status(), "transfer response status").toBe(200);
      expect(response.request().postDataJSON()).toEqual({ target_id: String(target.id), weight: "35" });
      if (width === 320) expect(response.headers()["idempotency-replayed"]).toBe("true");
      await expect(destination).toHaveCount(0);
      const read = async (id: number) => (await request.get(`/api/v1/spool/${id}`)).json();
      expect((await read(source.id)).used_weight).toBe(45);
      expect((await read(target.id)).used_weight).toBe(55);
    } finally {
      await page.close();
      await request.delete(`/api/v1/spool/${source.id}`);
      await request.delete(`/api/v1/spool/${target.id}`);
      await request.delete(`/api/v1/filament/${filament.id}`);
    }
  });
}
