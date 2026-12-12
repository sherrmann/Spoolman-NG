# Moving from Spoolstock

Spoolman NG can read a Spoolstock CSV export and bring its spools in, with their filaments and
manufacturers (#436).

## Import the file

1. Export your inventory from Spoolstock as CSV. Keep the original file so a spreadsheet cannot
   remove leading zeros from spool IDs or UPCs.
2. In Classic or Svelte, open **Settings → Import / Export → Import from Spoolstock**.
3. Choose the file and select **Preview Spoolstock import**. Check the counts and resolve any
   errors. Previewing writes nothing.
4. Select **Import Spoolstock CSV** to commit the reviewed file.

### Using the API

Send the CSV to `POST /api/v1/import/spoolstock`. Preview it with `dry_run=true` first.

```sh
curl -X POST --data-binary @spoolstock.csv \
     "http://localhost:7912/api/v1/import/spoolstock?dry_run=true"
```

When the counts look right, send the same request without `dry_run`. If `SPOOLMAN_API_TOKEN` is set,
or accounts are enabled, add `-H "Authorization: Bearer <your token>"`; importing needs an account
that may make changes.

The answer lists how many manufacturers, filaments and spools were created, how many filaments you
already had were used, how many spools were skipped, and any errors. The import is all or
nothing: if one row cannot be read, nothing is written and the errors say which rows, numbered as
in a spreadsheet (the header is row 1).

## What goes where

| Spoolstock column | Spoolman NG |
|---|---|
| `filament.brand.name` | Manufacturer (matched by name, ignoring case and leading or trailing spaces; "Unknown" when empty) |
| `filament.name` | Filament name |
| `filament.material.name` | Material |
| `filament.material.density` | Density |
| `diameter`, else `filament.diameter` | Diameter (1.75 mm when neither is given) |
| `size` | Filament weight, and the spool's initial weight (the remaining weight when there is no size) |
| `empty_spool.weight` | Empty spool weight, on the filament and the spool |
| `filament.color_hex_codes` | Colour; several codes make a multi-colour filament |
| `filament.material.low_temp` / `high_temp` | Recommended nozzle temperature range, and the middle of it as the nozzle temperature |
| `filament.material.low_bed_temp` / `high_bed_temp` | Recommended bed temperature range, and the middle of it as the bed temperature |
| `filament.upc` | Article number |
| `filament.notes`, `filament.material.description`, `filament.product_family`, `filament.repurchase_url` | Filament comment. Identical notes and material descriptions are stored once. |
| `remaining_weight` | The spool's used weight is the initial weight minus this |
| `price` | Spool price |
| `depleted` | Archived |
| `notes`, `empty_spool.notes`, `purchase_source`, `purchased_on` | Spool comment, with empty-reel notes identified separately |
| `empty_spool.spool_material` | Spool type for plastic, cardboard or metal. Other values are recorded in the spool comment. |
| `short_id` | Kept in the spool comment as `Spoolstock ID: …` |

Other columns (ratings, favourites, totals Spoolstock calculates) are not imported.

## Things to know

- **Matching filaments.** The importer groups rows by manufacturer, name, material, diameter and
  weight, then compares UPCs and colours. Different UPCs (including leading zeros) identify
  separate products. Without UPCs, different colours or ordered lists of colours also stay
  separate. A supplied UPC requires a matching article number to reuse an existing record.
- **Ambiguous matches.** If several existing filaments fit, or one UPC has conflicting colours
  within a group, the preview reports a row error. Check article numbers and colours in the
  inventory and supply consistent UPC and colour columns for the affected rows. A single
  uncoloured record can be reused unchanged. Set its colour before importing another colour
  variant or adding further coloured spools in a later file.
- **Importing again is safe.** Each spool remembers its Spoolstock id, and a second import of the same
  file skips the spools already brought in. Spools you added in Spoolstock since are created. A
  spool that appears twice in one file is imported once.
- **Implausible values are refused.** A temperature above 1000 °C, a range whose low end is above
  its high end, or a weight, price, density or diameter above a billion makes that row an error.
- **Density.** Spoolman needs a density for every filament. When a row has none, the value from the
  SpoolmanDB catalogue is used if the catalogue has been downloaded (it is, after the first sync on a
  server with internet access); otherwise that row is reported as an error.
- **Multi-colour filaments** are created as side-by-side (coaxial) colours, since Spoolstock does not
  say how the colours run; change it on the filament if the colours run along the strand.
- **Thousands separators** are not guessed at: a weight written as `1,000` is left out, and the row
  imports without it. Spoolstock writes plain numbers, so this only matters for a file edited in a
  spreadsheet.

## Checking older imports

Earlier versions could link different products in the same group to the first filament they
encountered. Compare the original CSV with a Spoolman NG JSON export of **spools**. Match
`short_id` to the `Spoolstock ID:` line in `comment`, then check `filament.article_number`,
`filament.color_hex` and `filament.multi_color_hexes`. If different products share a
`filament.id`, back up your database and verify the affected spools before reassigning them.
Importing the same file again skips existing spool IDs and leaves earlier assignments unchanged.
