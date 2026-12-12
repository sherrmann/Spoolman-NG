import { strToU8, zipSync } from "fflate";
import type { Artifact } from "./types";

export function zipArtifacts(artifacts: readonly Artifact[]): Uint8Array<ArrayBuffer> {
  return zipSync(Object.fromEntries(artifacts.map(({ filename, content }) => [filename, strToU8(content)])));
}
