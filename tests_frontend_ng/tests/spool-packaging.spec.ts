import { test, expect } from "@playwright/test";
import { seedFilament } from "./helpers";

test("package fields override one spool and clear back to the filament defaults", async ({ page, request }) => {
  const filament = await seedFilament(request, "Package");
  const defaults = await request.patch(`/api/v1/filament/${filament.id}`, {
    data: { article_number: "DEFAULT-1000", spool_type: "plastic" },
  });
  expect(defaults.ok()).toBeTruthy();

  await page.goto("/");
  await page.locator("header").getByRole("button", { name: "Add spools" }).filter({ visible: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").first().fill(filament.name);
  await dialog.getByRole("button", { name: filament.name }).first().click();

  const article = dialog.getByRole("textbox", { name: "Package article number" });
  await expect(article).toHaveAttribute("placeholder", "DEFAULT-1000");
  await article.fill("0250");
  await dialog.getByRole("combobox", { name: "Spool material", exact: true }).selectOption("metal");

  const [created] = await Promise.all([
    page.waitForResponse((res) => res.url().endsWith("/api/v1/spool") && res.request().method() === "POST"),
    dialog.getByRole("button", { name: "Add 1 spool", exact: true }).click(),
  ]);
  expect(created.ok()).toBeTruthy();
  const spool = await created.json();
  expect(spool).toMatchObject({ article_number: "0250", spool_type: "metal" });

  await page.goto(`/?sel=spool:${spool.id}`);
  const inspectorArticle = page.getByRole("textbox", { name: "Package article number" });
  await expect(inspectorArticle).toHaveValue("0250");
  await inspectorArticle.fill("");
  await page.getByRole("combobox", { name: "Spool material", exact: true }).selectOption("");
  await expect.poll(async () => {
    const saved = await (await request.get(`/api/v1/spool/${spool.id}`)).json();
    return [saved.article_number, saved.spool_type];
  }).toEqual([undefined, undefined]);
  await expect(inspectorArticle).toHaveAttribute("placeholder", "DEFAULT-1000");
});
