import { expect, test, type Locator } from "@playwright/test";
import { post, unique } from "../helpers";
import { expectInViewport, layoutProblems } from "./layout";

const SPOOL_COUNT = 24;
const WIDTHS = [320, 768, 860, 861, 1280] as const;
const columnWidths = {
  id: 64,
  swatch: 40,
  name: 300,
  material: 140,
  location: 280,
  remaining: 130,
  used: 110,
  price: 100,
  lot: 180,
  comment: 240,
};

function columnRects(elements: Element[]) {
  return elements.map((element) => {
    const { x, width } = element.getBoundingClientRect();
    return { column: element.getAttribute("data-col"), x, width };
  });
}

async function expectAlignedColumns(header: Locator, row: Locator) {
  await expect
    .poll(
      async () => {
        const [headings, cells] = await Promise.all([
          header.locator(".hcell[data-col]").evaluateAll(columnRects),
          row.locator(".cell[data-col]").evaluateAll(columnRects),
        ]);
        return headings
          .filter((heading, index) => {
            const cell = cells[index];
            return (
              !cell ||
              cell.column !== heading.column ||
              Math.abs(cell.x - heading.x) > 1 ||
              Math.abs(cell.width - heading.width) > 1
            );
          })
          .map((heading) => heading.column);
      },
      { message: "misaligned library columns" },
    )
    .toEqual([]);
}

test("wide configured columns scroll with their header and the last spool stays reachable", async ({
  page,
  request,
}) => {
  const location = unique("Wide library shelf");
  const filament = await post(request, "/filament", {
    name: unique("Galaxy black long-name filament for the wide table"),
    material: "PLA",
    color_hex: "1A1A2E",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
  });
  try {
    const spoolIds: number[] = [];
    for (let number = 1; number <= SPOOL_COUNT; number++) {
      const spool = await post(request, "/spool", {
        filament_id: filament.id,
        location,
        lot_nr: `LOT-${number}`,
        comment: `Spool ${number} on the wide shelf`,
        used_weight: number * 5,
        price: 25,
      });
      spoolIds.push(spool.id);
    }
    const lastId = spoolIds[spoolIds.length - 1];
    const lastComment = `Spool ${SPOOL_COUNT} on the wide shelf`;
    const columns = {
      order: Object.keys(columnWidths),
      hidden: [],
      widths: columnWidths,
    };
    await page.addInitScript((config) => {
      localStorage.setItem(
        "spoolman-ng-library-columns",
        JSON.stringify(config),
      );
    }, columns);
    const query = new URLSearchParams({
      group: "none",
      sort: "id",
      dir: "asc",
      size: "50",
      f: `location:${location}`,
    });

    for (const width of WIDTHS) {
      await test.step(`${width}px wide`, async () => {
        await page.setViewportSize({ width, height: 700 });
        await page.goto(`/?${query}`);
        const header = page.locator(".ng-col-header");
        const body = page.locator(".ng-col-header + .groups");
        const rows = body.locator("a.cells");
        const lastRow = rows.last();
        const lastCell = lastRow.locator(".cell[data-col='comment']");
        const pager = page.getByRole("combobox", {
          name: "Page size",
          exact: true,
        });
        await expect(rows).toHaveCount(SPOOL_COUNT);
        await expect(header.locator(".hcell[data-col]")).toHaveCount(
          columns.order.length,
        );
        await expect(lastRow.locator(".cell[data-col]")).toHaveCount(
          columns.order.length,
        );
        await expect(pager).toHaveValue("50");
        await expect(lastCell).toHaveText(lastComment);

        // The table is intentionally scrollable in both directions. Check page overflow
        // separately and exercise the table's own scrolling below.
        const pageOverflow = (await layoutProblems(page)).filter(
          (p) => p.kind === "page-scrolls-sideways",
        );
        expect(pageOverflow).toEqual([]);
        await expectInViewport(
          page,
          "library header",
          await header.boundingBox(),
        );
        await expectInViewport(
          page,
          "library scroll container",
          await body.boundingBox(),
        );
        await expectInViewport(
          page,
          "page-size control",
          await pager.boundingBox(),
        );
        const overflow = await body.evaluate((el) => ({
          x: el.scrollWidth - el.clientWidth,
          y: el.scrollHeight - el.clientHeight,
        }));
        expect(
          overflow.x,
          "wide columns have a horizontal scroll range",
        ).toBeGreaterThan(0);
        expect(
          overflow.y,
          "the last row requires vertical scrolling",
        ).toBeGreaterThan(0);
        await expectAlignedColumns(header, rows.first());
        for (const column of ["location", "comment"] as const) {
          const heading = header.locator(`.hcell[data-col='${column}']`);
          expect(
            (await heading.boundingBox())?.width,
            `${column} keeps its saved width`,
          ).toBeCloseTo(columnWidths[column], 0);
        }

        await body.evaluate((el) => {
          el.scrollLeft = el.scrollWidth;
          el.scrollTop = el.scrollHeight;
        });
        // The scroll range can change as fonts and the toolbar finish laying out.
        await expect
          .poll(() =>
            body.evaluate((el) => ({
              right: el.scrollWidth - el.clientWidth - el.scrollLeft,
              bottom: el.scrollHeight - el.clientHeight - el.scrollTop,
            })),
          )
          .toEqual({ right: 0, bottom: 0 });
        await expectAlignedColumns(header, lastRow);
        await expectInViewport(
          page,
          "library header after scrolling",
          await header.boundingBox(),
        );
        await expectInViewport(
          page,
          "the last spool's rightmost cell",
          await lastCell.boundingBox(),
        );
        await lastCell.tap();

        const inspector = page.locator(".insp");
        await expect(inspector).toBeVisible();
        await expect(inspector.locator(".title .idmono")).toHaveText(
          `#${lastId}`,
        );
      });
    }
  } finally {
    await page.close();
    await expect(
      await request.delete(`/api/v1/filament/${filament.id}?cascade=true`),
    ).toBeOK();
  }
});
