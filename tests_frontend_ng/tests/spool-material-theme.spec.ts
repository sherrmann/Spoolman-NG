import { expect, test } from "@playwright/test";
import { post, unique } from "./helpers";

test("spool material selectors follow the app theme and keep the inherited choice", async ({
  browser,
  baseURL,
  request,
}) => {
  const filament = await post(request, "/filament", {
    name: unique("Spool material theme"),
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
    spool_type: "cardboard",
  });
  try {
    const spool = await post(request, "/spool", { filament_id: filament.id });
    for (const [appTheme, systemTheme] of [
      ["dark", "light"],
      ["light", "dark"],
    ] as const) {
      await test.step(`${appTheme} app with ${systemTheme} system`, async () => {
        const context = await browser.newContext({
          baseURL,
          colorScheme: systemTheme,
          locale: "en-US",
          viewport: { width: 320, height: 740 },
        });
        try {
          await context.addInitScript(
            (theme) => localStorage.setItem("spoolman-v2-theme", theme),
            appTheme,
          );
          const page = await context.newPage();
          for (const path of [
            `/?sel=spool%3A${spool.id}`,
            `/spool/clone/${spool.id}`,
          ]) {
            await page.goto(path);
            await expect(page.locator("html")).toHaveAttribute(
              "data-theme",
              appTheme,
            );
            const selector = page.getByRole("combobox", {
              name: "Spool material",
              exact: true,
            });
            await expect(selector).toHaveCSS("color-scheme", appTheme);
            await expect(selector).toHaveValue("");
            await expect(selector.locator("option:checked")).toHaveText(
              "Cardboard · filament default",
            );
          }
        } finally {
          await context.close();
        }
      });
    }
  } finally {
    await expect(
      await request.delete(`/api/v1/filament/${filament.id}?cascade=true`),
    ).toBeOK();
  }
});
