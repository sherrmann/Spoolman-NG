# Spoolman NG for Duet Web Control 3.7

Open **Plugins → Spoolman NG** in DWC to select the spool loaded on a connected printer. After a print you can enter its start time and the length consumed from that spool. This plugin talks directly to Spoolman NG and can send a bearer token. Automatic reporting from RepRapFirmware for this plugin is tracked in [issue #313](https://github.com/sherrmann/Spoolman-NG/issues/313).

For DWC 3.6, the [community Spoolman plugin and bridge v0.5.0](https://github.com/EmilVitus/Spoolman-DuetWebControl/tree/v0.5.0) uses a separate service to poll RRF and report positive extrusion deltas against each tool's assigned spool, including while the browser is closed. Its [Spoolman client](https://github.com/EmilVitus/Spoolman-DuetWebControl/blob/v0.5.0/server/src/lib/spoolman-client.js) sends usage without a bearer token or replay key. Use a single accounting method for each print so the same filament is charged once.

## Build and install

The plugin uses the DWC 3.7 plugin API. From a checkout of [Duet Web Control v3.7.1](https://github.com/Duet3D/DuetWebControl/tree/v3.7.1), build the installable ZIP with the official packager:

```sh
npm ci
npm run build-plugin-pkg -- /absolute/path/to/Spoolman-NG/integrations/duet
```

In DWC's **Settings → Plugins**, install the resulting `SpoolmanNG-0.1.0.zip` from the plugin directory and start it. To run the transport tests from the Spoolman NG repository:

```sh
node --test integrations/duet/inventory.test.mjs
```

## Select a spool

1. Enter your Spoolman NG base URL, including any installation prefix such as `https://inventory.example/spoolman`. Use HTTPS for Spoolman when DWC is served over HTTPS.
2. If Spoolman and DWC have different origins, add DWC's exact browser origin (scheme, host and port) to [`SPOOLMAN_CORS_ORIGIN`](../../docs/installation.md).
3. If authentication is enabled, enter a Spoolman bearer token. The plugin holds it in memory while this page is open. Changing the URL or connected printer clears the token.
4. Select **Load spools**, then choose a non-archived spool. DWC saves the server URL and spool ID under the connected printer's hostname in its plugin settings. DWC's settings storage determines whether this selection is local to the browser or saved to the board. The selection sets the target for this plugin's usage form. **Clear** removes it.

## Record a print

Select the spool that actually supplied the filament. Enter the print's **actual start date and time in UTC**, including seconds, and the length used from this spool in **millimetres**. Select **Record usage**. For a multi-spool print, record each spool's own length separately. A reprint of the same file has its own start time.

The plugin sends `PUT /api/v1/spool/{id}/use` with `use_length`. Spoolman NG stores the UTC start time in a per-spool `Idempotency-Key`. If the request times out or the page is reloaded, retry with the **same spool and start time**. Only the first submission is applied. For corrections, use Spoolman's adjustment screen.

The RepRapFirmware [object model](https://github.com/Duet3D/RepRapFirmware/wiki/Object-Model-Documentation#jobrawextrusion) exposes `job.rawExtrusion` as a running total in millimetres before extrusion factors. A completed-job reporter needs to capture a final reading, match it to the spool used during the job, and handle simulations, spool changes and a disconnected browser. The manual form accepts an operator-confirmed measurement.
