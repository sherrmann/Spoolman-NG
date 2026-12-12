# Import a Bambu LAN AMS snapshot

Run this connector on a computer that can reach your printer and Spoolman NG. It listens for one fresh status report and displays the occupied and empty trays. Add `--apply` to save that reading on an existing Spoolman printer. The Spoolman server needs no MQTT package, printer password or background service.

The importer supports up to four standard four-slot AMS units. Each slot has a stable zero-based `unit/tray` address within a printer serial. For example, `0/1` is the second tray on the first unit. An occupied slot can report a material, a filament profile ID, an RGBA color and a tray UUID. The saved time is the time the connector received the reading.

## Setup

1. On a model and firmware that offer LAN Developer Mode, enable it on the printer. Obtain its address, serial number and LAN access code from the printer. Bambu describes Developer Mode as an operator-enabled interface for custom clients and does not offer technical support for the protocol. [Bambu's Developer Mode announcement](https://blog.bambulab.com/updates-and-third-party-integration-with-bambu-connect/)
2. Obtain a trusted PEM certificate authority for the printer. Bambu Studio publishes a printer CA bundle. Set `tls_name` to the printer's authenticated certificate name when connecting by an IP address. The importer checks both the chain and the name before sending the access code. Firmware with an incompatible certificate cannot be used with this connector. [Bambu Studio printer CA](https://github.com/bambulab/BambuStudio/blob/58a36385bf78ae1583071c22d962dd5bc1c915c7/resources/cert/printer.cer)
3. Choose or create a printer in Spoolman NG and note its numeric ID. Saving requires a server whose API docs list `PUT /api/v1/printer/{printer_id}/extra/{key}`. Once per installation, define the **printer** text extra field `bambu_ams_snapshot`. In the API docs use `POST /api/v1/field/printer/bambu_ams_snapshot` with `{"name":"Last AMS snapshot","field_type":"text"}`. The connector uses normal Spoolman bearer authentication when configured.
4. In the repository root, use a separate Python 3.10+ environment for the connector. Install its runtime packages with `python -m pip install -r integrations/bambu_ams/requirements-lan.txt`.

Save a local configuration such as `printer.json`. Replace the example addresses, serial, certificate name and Spoolman printer ID. Paths to CA files are relative to this file. If the printer's CA is already trusted by Python, omit `ca_file`. MQTT defaults to TLS on port 8883.

```json
{
  "host": "printer.example",
  "serial": "EXAMPLE000001",
  "tls_name": "EXAMPLE000001",
  "ca_file": "printer-ca.pem",
  "spoolman_url": "https://inventory.example/spoolman",
  "printer_id": 3,
  "spools_by_uuid": {}
}
```

## Preview and save

From the repository root run the following command. Enter the printer's LAN access code at the prompt, or supply it through `BAMBU_ACCESS_CODE`. On an authenticated Spoolman installation, set `SPOOLMAN_API_TOKEN` in the connector's environment. Use an HTTPS Spoolman URL when sending this credential over a network.

```sh
python -m integrations.bambu_ams printer.json
```

Review the slot addresses and the reported UUIDs. To recognize a known physical spool across restarts or slot moves, add its nonzero, 32-digit tray UUID and existing Spoolman spool ID to `spools_by_uuid`, for example `{"00112233445566778899AABBCCDDEEFF": 42}`. A unique match in a subsequent report references spool 42. A duplicated or unknown UUID, an untagged roll, and a material or color match alone leave the slot unassociated.

For an ambiguous slot, check the physical roll and supply its spool ID for **that reading**. This example saves a fresh report and associates spool 17 with the second tray of unit 0. A later reading needs fresh confirmation for an unidentifiable roll. Every referenced spool must exist and be active.

```sh
python -m integrations.bambu_ams printer.json --assign 0/1=17 --apply
```

Read the result with `GET /api/v1/printer/3`. The `extra.bambu_ams_snapshot` value is a Spoolman text field containing JSON with `serial`, `observed_at` and `trays`. The connector updates that field in one conditional write. If another import changes the field while it waits, Spoolman returns 409. Run again for a new reading. Select the intended Spoolman printer if its saved serial differs. Spool IDs in the snapshot refer to inventory at observation time. Filament records, spool locations, printer assignments, weights and usage history are untouched.

## Report coverage

The only subscription is `device/<serial>/report`, using the normal `bblp` login. The connector accepts a fresh report whose `print.command` is `push_status` with a full-message marker of zero or a LAN report without that marker. Both hexadecimal occupancy masks, explicit unit IDs and all four explicit tray IDs on each attached unit must agree. A report with an RFID read in progress is skipped. Empty slots can retain old material settings, so the occupancy bit decides whether those settings count. A full report with zero masks and an empty unit list records an empty snapshot. [Upstream LAN MQTT client](https://github.com/greghesp/ha-bambulab/blob/566555b116eaddb27f338f3622319fe474ca0a06/custom_components/bambu_lab/pybambu/bambu_client.py#L618-L650) · [Bambu Studio full and differential reports](https://github.com/bambulab/BambuStudio/blob/58a36385bf78ae1583071c22d962dd5bc1c915c7/src/slic3r/GUI/DeviceManager.cpp#L2788-L2826) · [Bambu Studio occupancy and tray parsing](https://github.com/bambulab/BambuStudio/blob/58a36385bf78ae1583071c22d962dd5bc1c915c7/src/slic3r/GUI/DeviceCore/DevFilaSystem.cpp#L1636-L1712)

If the printer sends only deltas, an incomplete layout, or a mixed layout containing an AMS HT, the wait expires and the previous snapshot stays available. Increase `--timeout` if complete reports are infrequent. Virtual or external spool holders are outside the standard AMS inventory. The connector publishes no printer commands, including requests for a fresh report. It uses no Bambu Cloud account and makes no consumption estimate. The community bridges offer separate automatic usage workflows. [Community bridge setup and authentication limits](../../README.md#bambu-lab-ams) · [Upstream request](https://github.com/Donkie/Spoolman/issues/217) · [Fork issue #56](https://github.com/sherrmann/Spoolman-NG/issues/56)

## Verification

From the repository root, `uv sync --locked` provides the server and backend test environment in `.venv`. Run `uv run pytest -q tests/test_bambu_ams_snapshot.py tests/integration/test_printer_extra_value.py`. In a **separate** Python environment (tested on 3.10 and 3.13), install `integrations/bambu_ams/test-requirements.txt` and run `python -m pytest -q integrations/bambu_ams`. The latter starts a disposable password-authenticated MQTT broker with a generated TLS certificate and the locked Spoolman API with migrated SQLite. Only loopback connections and synthetic tray reports are needed. Physical AMS models, firmware cadence and Cloud have not been verified.
