# NFC Spool Identification

Spoolman NG can read (and, for some standards, write) NFC filament tags to
identify a spool instantly, look it up in your inventory, and — for an
unrecognized tag — offer to create the spool from the tag's data. Tags are read
by a browser, a connected USB reader, or a remote reader that posts scans to the API.

> Tag lookup and remote scan requests can create inventory when creation is enabled.
> With authentication configured, a remote reader needs a bearer token with write access.
> See [Security & exposure](../README.md#security--exposure).

## What NFC does in Spoolman NG

- **Scan to select** — tap a tag and Spoolman jumps to the matching spool.
- **Auto-create** — tap an unrecognized manufacturer tag and Spoolman offers to
  create the spool (and its filament/vendor) from the decoded tag data.
- **Bind & write** — associate a tag with an existing spool, or encode a spool
  onto a blank tag from the spool's page.
- **External lookup** — `POST /api/v1/nfc/lookup` lets Klipper NFC daemons and
  other clients POST raw tag memory and get back the matching spool.

## How tags are stored

Every binding between a physical tag and a spool — TigerTag, Qidi, or
OpenPrintTag, however it was made — lives in one table, keyed on the tag's
**physical hardware UID** (the same UID `nfc_tag_uid` carries through the API,
and the same table used by `POST /spool/{id}/tag` and the tag-scan-relay
endpoints). Nothing about a tag's *content* — a TigerTag product id, a Qidi
material/color code, an OpenPrintTag instance UUID — is used to key a binding
any more; content is only ever used for the one-time *fuzzy* match that finds
a spool the first time an unbound tag is seen, after which the UID itself is
what gets remembered.

A consequence worth knowing: **a spool can carry several physical tags (e.g.
both sides of a TigerTag pair), but each one has to be scanned and matched (or
explicitly bound) at least once before Spoolman recognizes it on its own** —
scanning one tag no longer teaches Spoolman about a second, different-UID tag
on the same spool automatically.

> **Upgrading from an older Spoolman NG release?** Bindings made before this
> change were stored differently, and only Qidi's could be carried forward
> automatically (a migration converts them on upgrade, since a Qidi binding's
> stored value already *is* its hardware UID). TigerTag and OpenPrintTag
> bindings, and any auto-created spool with no stable tag identity at all,
> could not be — those spools aren't lost or re-created, but Spoolman no
> longer recognizes the tag on its own. **Scan and re-bind (or auto-create
> again, which resolves to the existing spool by its filament/product match)
> each such spool once** and it's remembered by UID from then on.

## Supported tag standards

| Standard | Chip / transport | Read via USB reader | Read in browser (Web NFC) | Write |
|---|---|---|---|---|
| [TigerTag](https://tigertag.io/) | NTAG213 (ISO 14443A, NFC Forum Type 2) | Yes | Yes | Yes (`/api/v1/nfc/write` `tag_format=tigertag`; `/encode` returns the binary) |
| [Qidi](https://wiki.qidi3d.com/en/QIDIBOX/RFID) | MIFARE Classic 1K (ISO 14443A, Crypto-1) | Yes | No | Yes (`/api/v1/nfc/write` `tag_format=qidi`) |
| [OpenPrintTag](https://openprinttag.org/) | ISO 15693 / NFC-V (NDEF + CBOR) | **No** | Yes | No write endpoint |

Notes on the matrix (all derived from the current code):

- **OpenPrintTag** can be scanned in the browser or by a remote NFC-V reader.
  The browser lookup endpoint is `/api/v1/nfc/lookup`. A remote agent can send
  a UID and the base64-encoded NFC-V tag memory in `payload_b64` to
  `POST /api/v1/tag/scan`. When exactly one decoder recognizes the payload,
  the response includes the detected `format` and decoded material alongside
  any matched spool or filament. An explicit `format` always takes priority.
  Unrecognized or ambiguous data still allows a UID lookup. Qidi is never
  inferred. To create and link a spool for a new filament tag, include
  `"create": true` and check `created` in the response. An ordinary scan
  leaves inventory unchanged. The tag’s reported consumed weight is
  informational. The built-in USB driver supports NTAG213 and MIFARE Classic 1K.
- **Qidi is USB-only in practice.** MIFARE Classic tags are not NDEF and are not
  exposed through the browser's Web NFC API, so Qidi tags are read through the USB
  reader, not the in-browser scanner.

## Browser scanning (Web NFC) — requirements

To read a tag with an Android phone, open **QR Code Scanner** and select **Browser NFC**
in Svelte, or select **Browser** in Classic’s scanner. Choose **Scan NFC Tag** and hold
the tag near the phone. Svelte opens Spoolman links and known tags and previews supported
TigerTag data for explicit creation. The phone uses its own reader:

- **Chrome (or a Chromium browser) on Android only.** No other browser or OS
  exposes Web NFC today; on an unsupported browser the scanner's "browser" mode is
  disabled.
- **Secure context (HTTPS) required.** Web NFC is only available over HTTPS (or
  `http://localhost` on the device itself). This is the common gotcha: the default
  Spoolman deployment is plain HTTP on a LAN address such as `http://pi:7912`, and
  Web NFC will **not** work there — the scanner's browser mode stays unavailable
  until you serve Spoolman over HTTPS.

If you only ever use a server-side USB reader, you can ignore this section
entirely.

### Serving Spoolman over HTTPS (reverse-proxy TLS)

Put a TLS-terminating reverse proxy in front of Spoolman. [Caddy](https://caddyserver.com/)
obtains and renews a certificate automatically:

```caddy
# Caddyfile — replace spoolman.example.com with your (DNS-resolvable) hostname
spoolman.example.com {
    reverse_proxy localhost:7912
}
```

Or with nginx and an existing certificate:

```nginx
server {
    listen 443 ssl;
    server_name spoolman.example.com;

    ssl_certificate     /etc/ssl/certs/spoolman.crt;
    ssl_certificate_key /etc/ssl/private/spoolman.key;

    location / {
        proxy_pass http://127.0.0.1:7912;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;      # WebSocket live updates
        proxy_set_header Connection "upgrade";
    }
}
```

Then open Spoolman at `https://spoolman.example.com` on Chrome for Android and the
browser scanner becomes available. A tunnel that provides HTTPS (e.g. Tailscale
Funnel, Cloudflare Tunnel) works too. More recipes — Traefik, sub-paths, IPv6,
Podman quadlets, auth-at-proxy caveats — in
[Reverse proxies & networking](installation.md#reverse-proxies--networking).

## Server-side USB reader

For hands-free scanning at a workstation — or to read Qidi tags — attach a USB NFC
reader to the host and enable server-side NFC. Spoolman uses the
[nfcpy](https://nfcpy.readthedocs.io/) library.

### Reader hardware

The code paths target these reader families:

- **PN532** boards (USB/UART)
- **RC522** modules (USB/UART)
- **ACR122U**-class PC/SC readers

> **Not hardware-verified.** None of these has been confirmed against real hardware
> by the maintainer. They are **expected to work via nfcpy** because that is what
> the reader abstraction is written against — reports of what works (or doesn't)
> are very welcome. See nfcpy's own
> [supported-devices list](https://nfcpy.readthedocs.io/en/latest/overview.html#supported-devices)
> for the authoritative compatibility reference.

### Enabling it

Set the environment variables below (in `.env` for a native install, or under
`environment:` in Docker):

| Variable | Default | Description |
|---|---|---|
| `SPOOLMAN_NFC_ENABLED` | `FALSE` | Enable the server-side USB NFC reader. Accepts `TRUE`/`1` or `FALSE`/`0`. |
| `SPOOLMAN_NFC_READER_TYPE` | `nfcpy` | Reader backend. Only `nfcpy` is implemented today. |
| `SPOOLMAN_NFC_DEVICE` | *(auto-detect)* | nfcpy connection string passed to `ContactlessFrontend`. Unset defaults to `usb` (first USB reader found). Examples: `usb`, `usb:04e6:5591` (VID:PID), `usb:001:005` (bus:device), `tty:USB0:pn532` (a PN532 on a serial adapter). |

The following variables are **separate** — they control TigerTag's external
product-database lookups (used to enrich a scanned TigerTag with catalog data),
not the reader hardware, and are optional:

| Variable | Default | Description |
|---|---|---|
| `SPOOLMAN_TIGERTAG_ENABLED` | `FALSE` | Enable TigerTag external product-database lookups. Accepts `TRUE`/`1` or `FALSE`/`0`. |
| `SPOOLMAN_TIGERTAG_API_URL` | `https://api.tigertag.io/api:tigertag/` | TigerTag API base URL. |
| `SPOOLMAN_TIGERTAG_SYNC_INTERVAL` | `3600` | TigerTag product-table sync interval, in seconds. |

The NFC feature also needs the optional Python **NFC extra** to be installed. The
Docker image already includes it; on a native install add it with
`uv sync --extra nfc`.

In Svelte, open **QR Code Scanner**, select **Server NFC**, and choose **Scan NFC Tag**.
The option appears when Spoolman detects a connected reader and your account can write to inventory.
A matching tag opens its spool and may link the tag to it. For a supported tag with no match,
review the tag data and choose **Create Spool from Tag** if you want to add it.

### Docker: passing the USB device through

The container can only see a USB reader if the device is passed through. The
Docker image already bundles `libusb`, and the entrypoint relaxes
`/dev/bus/usb` permissions when present. Add a `devices:` mapping to your compose
file:

```yaml
services:
  spoolman:
    image: ghcr.io/sherrmann/spoolman-ng:latest
    # ...
    environment:
      - SPOOLMAN_NFC_ENABLED=TRUE
      # - SPOOLMAN_NFC_DEVICE=usb        # optional; auto-detects the first USB reader
    devices:
      # Pass the host USB bus through so nfcpy can reach the reader.
      # Narrow this to a specific device node if you prefer.
      - /dev/bus/usb:/dev/bus/usb
```

### Native install: udev rule for non-root access

Running Spoolman as a non-root user (the usual native setup) means the service
needs permission to open the reader's USB device. Add a udev rule granting your
Spoolman user's group access, then reload. Example for an ACR122U (ACS, VID
`072f`); substitute your reader's VID:

```udev
# /etc/udev/rules.d/99-spoolman-nfc.rules
SUBSYSTEM=="usb", ATTRS{idVendor}=="072f", GROUP="plugdev", MODE="0660"
```

```bash
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Make sure the user running Spoolman is in the group you granted (`plugdev`
above). Find your reader's VID/PID with `lsusb`.

## Troubleshooting

- **Reader not found / status not "connected".** Confirm `SPOOLMAN_NFC_ENABLED=TRUE`
  and the NFC extra is installed. On Docker, confirm the `devices:` mapping and that
  the reader shows up on the host (`lsusb`). On a native install, confirm the udev
  rule and group membership. Try setting `SPOOLMAN_NFC_DEVICE` explicitly (e.g.
  `usb:VID:PID`) if auto-detect picks the wrong device.
- **Tag not detected.** Check the tag standard is supported over the path you're
  using (see the matrix above) — e.g. a Qidi (MIFARE Classic) tag needs the USB
  reader, not the browser. Reposition the tag over the reader's antenna.
- **The browser scan button is missing or its "browser" mode is disabled.** Web NFC
  needs **Chrome on Android over HTTPS**. If you're on plain HTTP (e.g.
  `http://pi:7912`), a desktop browser, or iOS, browser scanning is unavailable —
  set up the HTTPS reverse proxy above, or use a server-side USB reader instead.
- **OpenPrintTag won't read over USB.** This is expected: there is no ISO 15693 /
  NFC-V support in the built-in USB driver. Use Web NFC or a remote NFC-V reader
  that posts the tag memory to the scan endpoint.

## Reference client: SPI/GPIO RFID readers (RC-522 / MFRC522)

The server-side reader uses `nfcpy`, which drives USB/UART readers only — it does
**not** talk to a bare **MFRC522 / RC-522** breakout wired to a Pi's SPI/GPIO
pins. You don't need it to: the same lookup endpoint the Klipper/Moonraker
integrations use accepts externally-read tag data over the network, so a small
reader-side daemon on each printer's Pi can bridge an RC-522 to a central
Spoolman instance.

`POST /api/v1/nfc/lookup` takes the tag data and returns the bound spool:

| Field | Description |
|---|---|
| `raw_data_b64` | Base64 of the raw tag memory. Required unless `id_product` is given; the tag format is auto-detected. |
| `nfc_tag_uid` | Hex-encoded tag UID, used to match a spool bound by UID. It must be a whole number of bytes (an even number of hex digits): a UID with an odd number, usually from a reader that dropped a leading zero, is refused wherever it would create a binding, though it still matches one already stored. |
| `id_product` | A TigerTag product id, as an alternative to sending raw data. |
| `tag_type` | `tigertag` / `openprinttag` / `qidi`, or omit to auto-detect. |
| `auto_create` | Create a spool if none matches (default `false`). |

MIFARE Classic cards — what RC-522 starter kits ship with — are matched by their
UID, so **bind a blank card to a spool once** (from the spool's page), then any
scan of that card resolves to the spool. A minimal reader client
(`pip install mfrc522 requests` on a Raspberry Pi):

```python
import base64
import requests
from mfrc522 import MFRC522

SPOOLMAN = "http://<spoolman-host>:7912"
reader = MFRC522()

def poll_once():
    status, _ = reader.MFRC522_Request(reader.PICC_REQIDL)
    if status != reader.MI_OK:
        return
    status, uid = reader.MFRC522_Anticoll()
    if status != reader.MI_OK:
        return
    uid_bytes = bytes(uid)
    resp = requests.post(
        f"{SPOOLMAN}/api/v1/nfc/lookup",
        json={
            "nfc_tag_uid": uid_bytes.hex(),
            "raw_data_b64": base64.b64encode(uid_bytes).decode(),  # or the full block data you read
        },
        # headers={"Authorization": f"Bearer <token>"},  # if a token or accounts are enabled
    )
    data = resp.json()
    if data.get("success") and data.get("spool"):
        print(f"card {uid_bytes.hex()} -> spool #{data['spool']['id']}")
    else:
        print(f"card {uid_bytes.hex()} is not bound to a spool yet")
```

This is a **reference sketch**, not a shipped daemon — adapt it to how you bound
your cards and wire the matched spool into your printer/Moonraker workflow. The
roadmap tracks shipping or linking a ready-made Moonraker component for this.

## See also

- [Installation & Configuration](installation.md) — full environment-variable reference.
- [README: NFC feature overview](../README.md#features)
