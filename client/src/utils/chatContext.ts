import { createContext, useContext, useEffect } from "react";
import type { RefObject } from "react";
import type { CrudFilter } from "@refinedev/core";
import type { ColorSimilarityValue } from "../components/colorSimilarityFilter";

type InventoryPage = "spool" | "filament" | "vendor";

const INVENTORY_PAGES = {
  spool: "Spools list",
  filament: "Filament catalogue",
  vendor: "Manufacturer catalogue",
} as const;

export interface InventoryChatView {
  page: InventoryPage;
  text: string;
}

export const ActiveInventoryChatContext = createContext<RefObject<InventoryChatView | undefined> | null>(null);

const FILTER_LABELS: Readonly<Record<string, string>> = {
  name: "Name",
  material: "Material",
  "vendor.name": "Manufacturer",
  multi_color_direction: "Color direction",
  "filament.id": "Filament",
  "filament.name": "Filament",
  "filament.combined_name": "Filament",
  "filament.material": "Material",
  "filament.vendor.name": "Manufacturer",
  "filament.multi_color_direction": "Color direction",
  location: "Location",
  lot_nr: "Lot",
  remaining_weight: "Remaining weight range (minimum:under grams)",
};

export function useInventoryChatContext(
  page: InventoryPage,
  filters: CrudFilter[],
  search?: string,
  color?: ColorSimilarityValue,
  archive?: "active" | "archived" | "both",
) {
  const context = useContext(ActiveInventoryChatContext);
  useEffect(() => {
    if (!context) return;
    const parts: string[] = [INVENTORY_PAGES[page]];
    if (archive) parts.push(`Archive scope: ${archive}`);
    if (search) parts.push("Free-text filter active");
    if (color) parts.push(`Color: #${color.colorHex} (similarity threshold ${color.threshold})`);
    for (const filter of filters) {
      if (!("field" in filter) || !Object.hasOwn(FILTER_LABELS, filter.field) || !Array.isArray(filter.value)) continue;
      const values = filter.value
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .slice(0, 4)
        // eslint-disable-next-line no-control-regex -- Exclude control characters from provider context.
        .map((value) => value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 64));
      if (values.length) parts.push(`${FILTER_LABELS[filter.field]}: ${values.join(", ")}`);
    }
    context.current = { page, text: parts.join("; ") };
    return () => {
      context.current = undefined;
    };
  }, [archive, color, context, filters, page, search]);
}
