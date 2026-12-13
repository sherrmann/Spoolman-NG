import { describe, expect, it } from "vitest";
import {
  exportFilename,
  filenameFromContentDisposition,
  importEntityOf,
  importSucceeded,
  type ImportResult,
} from "./importExport";

describe("importExport helpers", () => {
  it("maps a plural export entity to its singular import entity", () => {
    expect(importEntityOf("vendors")).toBe("vendor");
    expect(importEntityOf("filaments")).toBe("filament");
    expect(importEntityOf("spools")).toBe("spool");
  });

  it("builds a deterministic download filename", () => {
    expect(exportFilename("filaments", "csv")).toBe("spoolman-filaments.csv");
    expect(exportFilename("spools", "json")).toBe("spoolman-spools.json");
  });

  it("treats an import as successful only when there are no errors", () => {
    const base: ImportResult = { created: 1, updated: 0, skipped: 0, dry_run: false, errors: [] };
    expect(importSucceeded(base)).toBe(true);
    expect(importSucceeded({ ...base, errors: ["Row 0: bad"] })).toBe(false);
  });

  it("parses a filename out of a Content-Disposition header", () => {
    expect(filenameFromContentDisposition('attachment; filename="Prusament_Galaxy_Black.ini"')).toBe(
      "Prusament_Galaxy_Black.ini",
    );
    expect(filenameFromContentDisposition("attachment; filename=plain.json")).toBe("plain.json");
    expect(filenameFromContentDisposition("attachment; filename*=UTF-8''%E9%9D%92%E8%89%B2_PETG.ini")).toBe(
      "青色_PETG.ini",
    );
    expect(filenameFromContentDisposition(null)).toBeUndefined();
  });
});
