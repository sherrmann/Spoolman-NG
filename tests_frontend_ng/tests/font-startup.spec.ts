import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("the Library is usable while the Google Fonts stylesheet is pending", async ({ page, baseURL }) => {
  const library = new URL(`${baseURL?.replace(/\/+$/, "")}/`);
  const release = Promise.withResolvers<void>();
  let stylesheet: URL | undefined;

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === library.origin) return route.continue();
    if (url.hostname !== "fonts.googleapis.com" || route.request().resourceType() !== "stylesheet") {
      return route.abort();
    }
    stylesheet = url;
    await release.promise;
    // A marker proves the browser applied the response without fetching any font files.
    return route.fulfill({ contentType: "text/css", body: ":root{--test-font-sheet:loaded}" });
  });

  try {
    // Waiting for the load event here would wait for the very stylesheet we are holding.
    await page.goto(library.href, { waitUntil: "commit" });
    await expect.poll(() => stylesheet?.searchParams.getAll("family")).toEqual(
      expect.arrayContaining([expect.stringMatching(/^IBM Plex Sans:/), expect.stringMatching(/^IBM Plex Mono:/)]),
    );
    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await expect(filter).toBeVisible();
    await filter.click();
    await expect(page.locator(".filter-menu")).toBeVisible();
  } finally {
    release.resolve();
  }
  await expect(page.locator("html")).toHaveCSS("--test-font-sheet", "loaded");
});
