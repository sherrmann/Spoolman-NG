import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import { zipArtifacts } from "./artifactArchive";
import { defaultConfig } from "./config";
import { buildPlan } from "./plan";

it("downloads every artifact under its generated filename with its exact content", () => {
  const { artifacts } = buildPlan({ ...defaultConfig, platform: "native", klipper: true });
  const files = unzipSync(zipArtifacts(artifacts));
  expect(Object.keys(files).sort()).toEqual([".env", "moonraker-spoolman.ini", "moonraker-update-manager.ini"]);
  for (const { filename, content } of artifacts) {
    expect(strFromU8(files[filename])).toBe(content);
  }
});
