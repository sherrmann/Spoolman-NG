# Regional purchase links

In Classic and Svelte, select **Store links** on a low-stock filament or its
detail view. The dialog shows the store's name, plain destination URL and
catalog shipping regions. Check current stock and price on the store's site.
Use **Mark as ordered** separately when you want to record an order.

Integrations can look up shops for a specific filament with
`GET /api/v1/filament/{id}/purchase-options`. The response contains the store name,
plain HTTP or HTTPS URL, and shipping regions. An empty list means the catalog has
no matching offers for the selected regions. Looking up links never contacts the
shops or records an order.

The instance setting `purchase_regions` accepts a list such as `["CH", "DE"]`.
An offer qualifies if any of its `ships_to` labels matches a configured region,
ignoring case. The default empty list shows every matching offer. Region groups
such as `EU` match by their label. To include both `DE` and `EU`, select both.

The settings API takes a JSON-encoded string. For example, these requests select
Switzerland and Germany, then read the available shops for filament 42. Replace
the base URL with your instance's URL and include your usual authorization header
if authentication is enabled.

```sh
curl -X POST http://localhost:7912/api/v1/setting/purchase_regions \
  -H 'Content-Type: application/json' --data '"[\"CH\",\"DE\"]"'
curl http://localhost:7912/api/v1/filament/42/purchase-options
```

## Catalog format

Operators who maintain an external filament catalog can publish an optional
`purchase_options.json` next to `filaments.json` and `materials.json` at
`EXTERNAL_DB_URL`. Spoolman loads it during the normal catalog sync. For example,
a catalog can identify a variant by its packaged spool EAN or by its compiled
filament ID.

```json
[
  {
    "ean": "0012345678905",
    "options": [
      {
        "store": "Example Shop",
        "ships_to": ["CH", "DE"],
        "url": "https://shop.example/spools/0012345678905"
      }
    ]
  }
]
```

Keep EANs as strings to preserve leading zeros. An entry must have an `ean`
(8–14 digits), an `id`, or both. Spoolman checks the filament's article number
for an exact EAN match first. For a linked catalog filament, it then checks the
variant's `eans` and finally its compiled ID. Refill barcodes identify different
packages and do not participate in the packaged-spool lookup.

If an offer sets `"affiliate": true`, it must also provide a plain `url_plain`.
The endpoint serves the plain destination. An unavailable or invalid purchase
catalog yields no offers and leaves the inventory catalog usable.
