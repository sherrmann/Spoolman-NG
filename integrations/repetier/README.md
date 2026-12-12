# Record a Repetier-Server print in Spoolman NG

Use [report_usage.py](report_usage.py) with Python 3.10 or newer to transfer the filament length for one **finished, single-spool print**. The script uses the standard library and runs on a computer that can reach both services. Repetier-Server 2.0.2 reports one length for the entire run. Choose the spool that supplied the entire print. A tool change or spool swap that consumed multiple spools needs a separate allocation.

1. Identify the printer slug, its completed history ID, and the matching Spoolman spool ID. The printer name and filename can repeat. Repetier’s `historyList` returns the ID, filename, completion status and filament length for each run. The browser’s History page uses these same rows. [Repetier history API](https://prgdoc.repetier-server.com/v1/docs/en/web-api/websocket/jobs.md)
2. Set `REPETIER_API_KEY` to an API key that can read this printer’s history. If Spoolman requires authentication, set `SPOOLMAN_TOKEN` to a token with spool-write access. Supply the installation base URLs, including their deployment path if applicable. [Repetier authentication](https://prgdoc.repetier-server.com/v1/docs/en/web-api/direct.md)
   To see the ten most recent history IDs for printer slug mk3, run this on a shell with curl.

   ```sh
   curl --fail --silent --show-error --get --header "x-api-key: $REPETIER_API_KEY" \
     --data-urlencode 'a=historyList' \
     --data-urlencode 'data={"uuid":"","start":0,"limit":10,"slug":"mk3","allPrinter":false}' \
     http://repetier.local:3344/printer/api/mk3
   ```

3. Preview the transfer. The output identifies the source run, its start time in UTC, the length in millimetres and the destination filament and spool.

```sh
python report_usage.py --repetier http://repetier.local:3344 --printer mk3 --run 42 \
  --spoolman http://spoolman.local:8000 --spool 17
```

4. Check the run and loaded spool, then repeat the command with `--record-single-spool` to record the length through Spoolman’s usual usage endpoint.

```sh
python report_usage.py --repetier http://repetier.local:3344 --printer mk3 --run 42 \
  --spoolman http://spoolman.local:8000 --spool 17 --record-single-spool
```

If the connection drops, retry with the **same source, printer, run, Spoolman installation and spool**. Spoolman stores a stable key for the run on that spool. The script checks that the server advertises this support before writing. Selecting a different spool for a retry would create a separate usage event. Use Spoolman’s adjustment workflow for corrections.

The connector reads at most 50 history items per request and checks the selected run’s terminal status. It leaves ongoing and aborted prints for manual review. In the 2.0.2 virtual printer, two runs of the same file had different IDs. A 37.5 mm job reported 18.75 mm at 50% flow. This is the server’s reported extrusion length. Spoolman converts it to mass using the chosen filament’s diameter and density. [Repetier API bridge](https://prgdoc.repetier-server.com/v1/docs/en/web-api/bridge.md) · [Tested Repetier release](https://github.com/repetier/Repetier-Server/releases/tag/v2.0.2)
