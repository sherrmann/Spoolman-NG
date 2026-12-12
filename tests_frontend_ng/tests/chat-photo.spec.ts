import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

for (const client of ["svelte", "classic"]) {
  test(
    client +
      " looks up a label photo and waits for confirmation before creating the filament",
    async ({ page, request }, testInfo) => {
      test.setTimeout(180_000);
      const root = resolve(__dirname, "../..");
      const venv = resolve(
        root,
        ".venv",
        process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
      );
      const python =
        process.env.SPOOLMAN_TEST_PYTHON ||
        (existsSync(venv) ? venv : "python");
      const server = spawn(
        python,
        [
          "-u",
          resolve(__dirname, "../chat_photo_instance.py"),
          testInfo.outputPath("data"),
          client,
        ],
        { cwd: root, stdio: ["pipe", "pipe", "pipe"] },
      );
      let errors = "";
      server.stderr.on(
        "data",
        (chunk) => (errors = (errors + chunk.toString()).slice(-4000)),
      );
      try {
        const lines = createInterface({ input: server.stdout });
        const url = await new Promise<string>((ok, fail) => {
          server.once("error", fail);
          server.once("exit", (code) =>
            fail(new Error("Fixture exited " + code + ": " + errors)),
          );
          lines.on("line", (line) => {
            if (line.startsWith("CHAT_PHOTO_URL="))
              ok(line.slice("CHAT_PHOTO_URL=".length));
          });
        });
        await expect
          .poll(
            async () =>
              (
                await request.get(url + "/api/v1/health").catch(() => null)
              )?.status(),
            { timeout: 75_000 },
          )
          .toBe(200);
        const records = async (resource: string) =>
          (await request.get(url + "/api/v1/" + resource)).json();
        for (const flag of ["chat", "scan_to_spool"]) {
          const resp = await request.post(
            url + "/api/v1/setting/ai_feature_" + flag,
            {
              headers: { "Content-Type": "application/json" },
              data: JSON.stringify("true"),
            },
          );
          expect(resp.ok()).toBe(true);
        }
        await page.goto(url);
        await page.getByRole("button", { name: "Ask the assistant" }).click();
        const drawer = page.getByRole("dialog", { name: "Assistant" });
        const png = await page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = 450;
          canvas.height = 70;
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "white";
          ctx.fillRect(0, 0, 450, 70);
          ctx.fillStyle = "black";
          ctx.font = "18px sans-serif";
          ctx.fillText("Cedar Mill · Quarry Blue · PETG · 750 g", 8, 40);
          return canvas.toDataURL("image/png").split(",")[1];
        });
        const attach = async () => {
          await expect(
            drawer.getByRole("button", {
              name: "Attach a filament label photo",
            }),
          ).toBeVisible();
          await drawer.locator('input[type="file"]').setInputFiles({
            name: "quarry.png",
            mimeType: "image/png",
            buffer: Buffer.from(png, "base64"),
          });
          await expect(
            drawer.getByRole("button", { name: "Remove label" }),
          ).toBeVisible();
          await drawer
            .getByRole("button", { name: "Send", exact: true })
            .click();
          await expect(
            drawer.getByRole("button", { name: "Confirm", exact: true, disabled: false }),
          ).toBeVisible();
          await expect(drawer).toContainText("1.279");
          await expect(drawer).toContainText("2.85");
        };
        await attach();
        expect(await records("filament")).toHaveLength(0);
        await drawer
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
        await expect(drawer.getByRole("textbox")).toBeEnabled();
        expect(await records("filament")).toHaveLength(0);
        expect(await records("vendor")).toHaveLength(0);
        await attach();
        await drawer
          .getByRole("button", { name: "Confirm", exact: true, disabled: false })
          .click();
        await expect
          .poll(async () => (await records("filament")).length)
          .toBe(1);
        expect((await records("filament"))[0]).toMatchObject({
          name: "Quarry Blue",
          vendor: { name: "Cedar Mill" },
          material: "PETG",
          density: 1.279,
          diameter: 2.85,
          weight: 750,
        });
        expect(await records("spool")).toHaveLength(0);
      } catch (error) {
        await testInfo.attach("fixture-log", { body: errors, contentType: "text/plain" });
        throw error;
      } finally {
        server.stdin.end();
      }
    },
  );
}
