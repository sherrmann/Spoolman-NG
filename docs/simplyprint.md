# SimplyPrint export

Spoolman NG can write your spools as a file that SimplyPrint's Filament Manager imports (#312).
It is a **one-way, one-off copy**: it puts today's spools into SimplyPrint, and nothing flows
back or stays in sync.

The format follows SimplyPrint's own exporter,
[`spoolman-export.py`](https://cdn.simplyprint.io/downloads/tools/spoolman-export.py), which is
the reference for the field names and their order. The code in Spoolman NG is written
independently; only the format is shared.

## Download the file

`GET /api/v1/export/simplyprint` returns a JSON array and offers it as a download named
`spoolman-export.json`. Any signed-in user may call it, including read-only ones.

```sh
curl -o spoolman-export.json http://localhost:7912/api/v1/export/simplyprint
```

If `SPOOLMAN_API_TOKEN` is set, or accounts are enabled, send the token as a bearer header:

```sh
curl -H "Authorization: Bearer <your token>" \
     -o spoolman-export.json http://localhost:7912/api/v1/export/simplyprint
```

Then upload `spoolman-export.json` in SimplyPrint's Filament Manager import. According to
[SimplyPrint's help article](https://help.simplyprint.io/en/article/how-to-export-your-filament-spools-from-spoolman-import-into-simplyprint-e61m3y/),
the filament import is part of its Pro plan.

## Fields

Each spool becomes one object with these keys, in this order:

| Key | Taken from |
|---|---|
| `spoolman_spool_id` | The spool's ID |
| `brand` | The manufacturer's name; an empty string when the filament has none |
| `material` | The filament's material |
| `filament_name` | The filament's name |
| `color_hex` | The filament's colour as 6 or 8 hex digits, without `#`; empty when it has no single colour |
| `width` | The spool's measured diameter if it has one, otherwise the filament's diameter (mm); 1.75 when neither is known |
| `total_weight_grams` | The spool's initial weight, otherwise the filament's weight; null when neither is set |
| `remaining_weight_grams` | The total minus the used weight, never below 0; null when the total is unknown |
| `location_name` | The spool's location |
| `cost` | The spool's price |
| `lot_nr` | The spool's lot number |
| `custom_note` | The spool's comment |
| `bought_at` | When the spool was registered, as an ISO 8601 UTC time |

Empty text fields are written as an empty string, as SimplyPrint's own exporter writes them; only
`total_weight_grams`, `remaining_weight_grams` and `cost` can be null. `remaining_weight_grams` is
the same figure the API shows as the spool's `remaining_weight`.

## What is left out

- **Archived spools.** Only active spools are exported.
- **Multi-colour filaments.** Only `color_hex` is written, so a filament defined by a colour list
  alone has an empty colour. The colour list and direction are not exported.
- **Extra fields and tags**, including NFC tags.
- Everything else Spoolman tracks that has no key above: temperatures, density, article
  number, printer assignment, usage history and so on.

## Alternative: upload a database backup

[SimplyPrint's help article](https://help.simplyprint.io/en/article/how-to-export-your-filament-spools-from-spoolman-import-into-simplyprint-e61m3y/)
also describes uploading a Spoolman SQLite database instead of the JSON file; follow it for the
details of what SimplyPrint reads from it. Upload a backup, not the live database file, which may
be mid-write: `POST /api/v1/backup` writes a fresh backup into the backups folder (see
[the installation guide](installation.md)) and answers with its path.

## Live sync

Spoolman NG exports a snapshot. It does not send subsequent changes to
SimplyPrint. If you import another snapshot, check for duplicates and use
`spoolman_spool_id` to help reconcile them.

[SimplyPrint's filament API](https://apidocs.simplyprint.io/#create-or-update-existing-filament)
documents an update operation. With the `create_filament` permission,
`POST /{id}/filament/Create?fid=…` updates an existing record identified
by its **SimplyPrint** filament ID. Omitting `fid` requests a new record.
The body requires `length_used`, total length and length types, amount,
material, brand, color, diameter, density and slicing settings. The exported
JSON lacks some of these fields and cannot be sent as an update.

Before enabling automated usage updates, test the following in a disposable
account with individual spool tracking.

1. Map each Spoolman instance and spool ID to an explicitly verified SimplyPrint
   `fid`. Confirm the mapping survives re-imports and spool replacement.
2. Read the destination record and preserve its required metadata. Verify
   length units and conversion against a known spool. Stop if the diameter,
   density or tracking mode makes conversion ambiguous.
3. Choose which service owns usage for that printer. Avoid counting the same
   print in both systems. After a timeout, read back the record before
   retrying. Halt on conflicting edits or a missing mapping.

The documented endpoint establishes a possible write path. Account access,
field compatibility and retry behavior still need a live trial.
