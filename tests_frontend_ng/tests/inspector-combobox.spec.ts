import { expect, test, type Request } from "@playwright/test";
import { seedSpool } from "./helpers";

for (const { entity, field, label, initial } of [
  { entity: "filament", field: "material", label: "Material", initial: "PLA" },
  { entity: "spool", field: "location", label: "Location", initial: "Shelf A" },
]) {
  test(`a live update preserves the focused ${label.toLowerCase()} draft`, async ({ page, request }) => {
    const { spoolId, filamentId } = await seedSpool(request, "Draft", "Shelf A");
    const id = entity === "filament" ? filamentId : spoolId;
    const url = `/api/v1/${entity}/${id}`;
    await page.goto(`/?sel=${entity}:${id}`);
    const input = page.locator(".insp").getByRole("combobox", { name: label, exact: true });
    await expect(input).toHaveValue(initial);

    // Hold the first autosave while another client changes the comment. Its live event
    // contains the old material/location and must update the comment without replacing the draft.
    let resumeSave!: () => void;
    const pause = new Promise<void>((resolve) => {
      resumeSave = resolve;
    });
    await page.route(`**${url}`, async (route) => {
      if (route.request().method() === "PATCH") await pause;
      await route.fallback();
    });
    const isSave = (r: Request) => new URL(r.url()).pathname === url && r.method() === "PATCH";
    const firstRequest = page.waitForRequest(isSave);
    await input.fill("Custom");
    await firstRequest;
    const firstResponse = page.waitForResponse((r) => isSave(r.request()));
    try {
      const comment = "Updated from a second client";
      await expect(await request.patch(url, { data: { comment } })).toBeOK();
      await expect(page.locator(".insp").getByRole("textbox", { name: "Comment", exact: true })).toHaveValue(comment);
      await expect(input).toHaveValue("Custom");
    } finally {
      resumeSave();
      await firstResponse;
    }

    const lastResponse = page.waitForResponse(
      (r) => isSave(r.request()) && r.request().postDataJSON()[field] === "Custom Plus",
    );
    await input.pressSequentially(" Plus");
    await input.blur();
    expect((await lastResponse).ok()).toBe(true);
    await page.reload();
    await expect(input).toHaveValue("Custom Plus");
  });
}
