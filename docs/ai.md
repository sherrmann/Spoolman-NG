# AI features — provider setup

Spoolman NG's AI features all talk to a single
**OpenAI-compatible endpoint that you configure**. Spoolman never runs models
itself and ships none: it is only ever an HTTP client of an endpoint you point it
at — an Ollama server on your network, or a cloud provider of your choice.

**Nothing is sent anywhere, and nothing AI-related appears anywhere in the
interface, until you configure an endpoint and enable a feature** under
**Settings → AI**. A stock install is byte-identical to one without any AI code.

## Configuration

Two layers, environment variables winning over the UI:

| Environment variable | Settings → AI field | Purpose |
|---|---|---|
| `SPOOLMAN_AI_BASE_URL` | Base URL | The OpenAI-compatible endpoint, e.g. `http://gaming-pc:11434/v1` |
| `SPOOLMAN_AI_API_KEY` | API key | Bearer token for the endpoint (Ollama and LM Studio need none) |
| `SPOOLMAN_AI_MODEL` | Chat model | Model used for chat/tool features |
| `SPOOLMAN_AI_VISION_MODEL` | Vision model | Model used for image features; falls back to the chat model |
| `SPOOLMAN_AI_STT_BASE_URL` | STT base URL | Speech-to-text endpoint for voice input, e.g. `http://whisper:8000/v1` |
| `SPOOLMAN_AI_STT_API_KEY` | STT API key | Bearer token for the transcription endpoint (local whisper needs none) |
| `SPOOLMAN_AI_STT_MODEL` | STT model | Transcription model, e.g. `whisper-1` |

A field set via environment variable is shown locked in the UI. Fields edited in
the UI are stored in the database like other settings — except the API key:

- **The API key is write-only.** It is stored outside the regular settings
  registry, no API endpoint ever returns it, and the UI only shows whether a key
  is set. Replace it by typing a new value; remove it with "Clear stored key".
- **A stored key only goes to the base URL it was saved with.** Change the base
  URL and the stored key counts as not set: enter the key for the new endpoint
  (or clear the old one). Switching back to the original URL uses it again. This
  holds for the chat, speech-to-text and decision-model keys alike, and the
  connection tests follow it too: testing a different URL sends no saved key
  unless you type one. Keys stored by an earlier version are tied to the base URL
  in effect the first time the new version starts; one stored while its endpoint
  had no base URL could never be used, and has to be entered again. Save the base
  URL before the key: `POST /api/v1/ai/config` refuses a key (409) for an
  endpoint with no base URL.
- A key set by environment variable (`SPOOLMAN_AI_API_KEY`,
  `SPOOLMAN_AI_STT_API_KEY`) is used with whatever base URL is in effect,
  including one entered in Settings, so anyone who can change that URL can send
  the key elsewhere. If that matters, set the URL by environment variable as
  well, which locks it. The decision-model key is stricter; see below.
- Setting or clearing the key (and running connection tests) requires an
  administrator account once user accounts exist. On a default no-auth install,
  anyone with network access to Spoolman can change settings — the same trust
  model as the rest of the API (see "Security & exposure" in the README).

## Providers

Everything that speaks the OpenAI-compatible chat-completions API works. The
preset dropdown fills in the base URL for common choices:

| Provider | Base URL | Key needed |
|---|---|---|
| [Ollama](https://ollama.com/) | `http://<host>:11434/v1` | no |
| LM Studio | `http://<host>:1234/v1` | no |
| [OpenAI](https://platform.openai.com/) | `https://api.openai.com/v1` | yes |
| [Anthropic](https://platform.claude.com/docs/en/api/openai-sdk) | `https://api.anthropic.com/v1` | yes |
| [OpenRouter](https://openrouter.ai/) | `https://openrouter.ai/api/v1` | yes |
| [Requesty](https://www.requesty.ai/) | `https://router.requesty.ai/v1` | yes |
| [Groq](https://groq.com/) | `https://api.groq.com/openai/v1` | yes |
| [Mistral](https://mistral.ai/) | `https://api.mistral.ai/v1` | yes |
| [Gemini](https://ai.google.dev/) | `https://generativelanguage.googleapis.com/v1beta/openai` | yes |
| Anything else | any OpenAI-compatible URL | depends |

Local-first works well: the Spoolman host itself is often a Raspberry Pi, but an
Ollama on any machine on your network (a desktop PC, a NAS) is one URL away.

## Running a model locally

You don't have to bring your own endpoint — Spoolman can set up a local
[Ollama](https://ollama.com/) runtime for you so everything stays on your own
hardware. Spoolman **manages models, never the runtime**: once Ollama is running,
the model shortlist and downloads live in **Settings → AI**.

Local AI wants a 64-bit OS (amd64 or arm64) and ideally 8 GB+ RAM or a GPU. It is
unavailable on 32-bit ARM (armv7), where Ollama ships no build — point
`SPOOLMAN_AI_BASE_URL` at an Ollama on another machine instead.

- **Docker Compose.** The [setup wizard](../guide) has a *Local AI assistant*
  option that adds an `ollama` service to your generated `docker-compose.yml`, a
  named volume for the model weights, and
  `SPOOLMAN_AI_BASE_URL=http://ollama:11434/v1` on the Spoolman service. Bring the
  stack up and the endpoint is already wired.
- **Native install.** Run the installer with `--with-ai`
  (`bash scripts/install.sh --with-ai`): it installs the Ollama runtime, enables
  its service, and sets `SPOOLMAN_AI_BASE_URL` in your `.env`. The
  [KIAUH extension](../integrations/kiauh) offers the same as a *Also set up local
  AI (Ollama)?* prompt during install. No models are downloaded by the installer.

**Pulling a model.** However Ollama got there, open **Settings → AI**. When the
endpoint is an Ollama server, an **Ollama models** panel lists a curated shortlist
(small and standard chat models plus vision models) with installed status and
download size, and pulls the one you pick with a live progress bar — no shell
required.

## The connection test

**Test connection** checks the endpoint and reports per capability:

- **Reachable** — the endpoint answered `/v1/models` (latency and model count shown).
- **Chat / Tool calls / Vision** — reported as *supported*, *not supported*, or
  *not verified*. Ollama endpoints are enriched through Ollama's own API, which
  knows each local model's real capabilities (including "model not pulled").
  Generic endpoints cannot be queried for capabilities, so those honestly report
  *not verified* instead of guessing.

A feature that definitely cannot work with the configured endpoint (for example
Scan-to-Spool with a model that has no vision support) cannot be enabled, with the
reason shown inline.

## Scan-to-Spool

Turn on **Scan-to-Spool** under Settings → AI (it needs a vision-capable model —
`qwen2.5vl:7b`, `llama3.2-vision`, `gpt-4o-mini`, Claude, ... — set as the vision or
chat model). The scan dialog on the Spools page then gains a **Photo** tab next to
QR and barcode scanning; in the new interface, the QR scanner gains a **Photo** button
instead, and the choice you make at the end opens the usual **Add spools** dialog
(#418).

For a local setup, **`qwen2.5vl:7b` is the one to use**: measured on real label photos it
read every one, and it was the only local model that never put a wrong value in the
fields that decide which filament a scan matches (`name`, `vendor`, `material`,
`weight_g`) — it leaves them blank instead, which you can correct, rather than
confidently filling in the colour name as the vendor. Expect roughly 20-30 s per photo on
a GPU and longer on CPU; the request timeout allows for that. Set it as the **vision
model** and keep a separate chat model — no local model that does both jobs did either of
them well enough (#380).

The flow:

1. **Photograph the label** (or the box). On phones this opens the camera
   directly. The photo is downscaled in your browser before upload.
2. **The model reads the label** and returns the structured fields it could see:
   vendor, name, material, weight, diameter, temperatures, lot number, article
   number — never guessing at what it can't.
3. **Spoolman matches, your library first.** If the filament already exists in
   your library, the top suggestion just adds a spool to it. Otherwise close
   matches from the [SpoolmanDB](https://github.com/Donkie/SpoolmanDB) catalog are
   offered — picking one creates the filament and the spool in a single save. The
   raw extracted values are always available as a fallback that prefills a blank
   filament form.
4. **Review and continue.** Nothing is created until you land on the normal
   create form, prefilled, with every value still editable.

The photo is processed in memory and discarded after extraction — it is not
saved on the server or in the browser. The lot number, if the label has one,
is carried onto the spool so the physical label stays scannable later.

**Attach a label in chat.** Enable the chat assistant and Scan-to-Spool. In the assistant
drawer, choose **Attach a filament label photo**. The configured vision model reads the
label. Check the product shown, then type a request or use **Send** to propose a new
filament. You can remove the attachment before sending it. Chat receives the extracted
fields and looks up catalog specifications. Review the proposed change and choose
**Confirm** or **Cancel**. Only the extracted fields travel with the chat transcript.

**Pasted product listings.** With Scan-to-Spool enabled, open **Add spools** in the Svelte
client or **Create filament** in Classic. Choose **Paste product listing**, paste a shop or
manufacturer's title and specifications, and select **Preview filament**. Spoolman sends up
to 8,000 characters to your configured chat model through `/ai/spool-intake/listing`. A
local model keeps the request local. A hosted provider receives the text under its own
data-handling terms. Spoolman reads the text you supplied and does not retrieve seller pages.

Check the manufacturer, material, net weight and other suggestions in the editable form.
Save to create the filament and any new manufacturer. Cancelling the preview leaves inventory
untouched. A saved listing creates a filament with zero spools, with no SpoolmanDB association.

Extraction and matching are separate API steps (`/ai/spool-intake/extract` and
`/ai/spool-intake/match`): the match stage accepts extraction JSON with no image
attached, so a future mobile app that runs a vision model on the device itself can
use the same matching without any photo leaving the phone.

## Chat assistant

Turn on **Chat assistant** under Settings → AI. A second floating button (above the
scan button) then opens a chat drawer on every page. Ask about your inventory in plain
language:

- *"How much black PETG do I have left?"* — answers with per-spool numbers and a total,
  plus a **View in Spools list** link that applies the equivalent filter.
- *"What should I reorder?"* / *"Which of my filaments survive outdoors?"* — advisory
  answers from your low-stock, reserve, and on-order data combined with general
  3D-printing knowledge.

The assistant reads and writes your data through a small **curated tool layer** — the same
set of read/write actions a person has in the web UI, nothing more. It can reach spools and
filaments, usage statistics and spend, orders and their arrival, locations and vendors, and
the SpoolmanDB catalog. It never runs raw queries.

**Changes are never silent.** When the assistant wants to create, update, consume, or
delete something, it renders a **confirm-card** showing the before/after values with
**Confirm** / **Cancel** buttons — nothing happens until you confirm. After a change runs,
a one-click **Undo** restores the previous state — with three exceptions. Deletes cannot be
undone in one click and require an explicit request; deleting a filament also deletes its
spools and their usage history, and the confirm-card states exactly how many. Marking an
order arrived also cannot be undone in one click: it can create a spool per unit in the same
step, and because that splits order lines there is no clean single call that reverses it, so
its confirm-card spells out exactly what will be created before you confirm. Undoing a
**creation** is also refused, rather than destroying what came after it: a filament creation
whose filament has since gained spools, or a spool creation whose spool has since recorded
usage, tells you how many and leaves everything in place — delete it explicitly (with its own
confirm-card) if that is really what you want. A **read-only** account can use the assistant to
ask questions but is offered no write actions at all.

When creating a filament also creates its vendor — the confirm-card says so — undoing that
creation removes the vendor as well, so nothing is left behind. The one exception is a vendor
you have since filed other filaments under: those would lose their vendor link, so the vendor
is kept and only the filament is removed.

When updating a filament or a spool, an omitted field is left unchanged and an explicit
`null` clears it — except a filament's density and diameter, which can never be null and
are rejected with an error rather than cleared, since a spool's weight math depends on
both. Everywhere else, "clear the comment" and a request that just doesn't mention the
comment behave differently, as they should, and undoing an edit can restore a field that
was previously empty. The assistant never invents a filament's density or diameter in the
first place — it looks them up in the SpoolmanDB catalog or asks you.

The assistant replies in the interface language and never uses emoji. Each turn sends the
current conversation and a short note of which page you are on to the configured endpoint;
as always, with a local endpoint nothing leaves your network.

In the new interface (#381) the answer appears as the model writes it, and **Stop** ends a
reply early, keeping what was already written. What the assistant looked up is shown as a
small card under the step that found it: spools and filaments with their colour and the
amount left, linked to their page, and orders, locations, vendors and catalogue matches,
up to five rows with a count of the rest; usage statistics appear as bars. The cards show
only what the lookup returned, so a number on a card is never one the model made up. On an
empty chat, a few starter questions are offered.

The conversation is kept in this browser, so it is still there after a reload or when the
drawer is reopened, until you press **Clear chat** or log out. A change that was waiting for
**Confirm** when the page closed comes back cancelled, and **Undo** buttons do not come back:
an undo puts the earlier values back, which is only safe straight after the change. On a
shared computer without accounts, use **Clear chat** when you are done.

Replies stream from any OpenAI-compatible endpoint. One that does not support streaming, or
refuses it for a model, is detected on the first request and asked without it from then on.

## Natural-language search

Turn on **Natural-language search** under Settings → AI. An **AI** button then appears
next to the search box on the Spools page. Type a request like *"matte black PETG in
shelf B"* and it is translated into the **normal, editable filter chips** — material,
vendor, location, lot number, colour, and sort — that you could have set by hand. Nothing
is a black box: the filters are shown and fully correctable, and you can clear or tweak
any of them.

The translation is **grounded on your actual data**: the model is given the real list of
materials, vendors, and locations in your database and may only choose from them. Anything
it can't map to a real value is dropped rather than invented, and if a request can't be
translated at all it falls back to the ordinary free-text search — the AI button never
blocks the normal path. It works well with a small local model.

## Voice input

For the genuine hands-dirty-at-the-printer case — *"log twenty grams on the orange
Prusament"* — the chat assistant can take voice. It needs a **separate speech-to-text
endpoint**: chat providers like Ollama have no transcription, so voice points at its own
OpenAI-compatible `/v1/audio/transcriptions` server (a
[whisper.cpp](https://github.com/ggml-org/whisper.cpp) server,
[Speaches](https://github.com/speaches-ai/speaches), Groq whisper, ...). Set its **STT base
URL**, **model**, and (if needed) **API key** under Settings → AI, then enable **Voice
input** — the toggle stays greyed until a transcription endpoint is configured.

A **mic button** then appears in the chat input. **Hold to talk**, release to transcribe;
drag off the button to cancel. By default the recognised text lands **editable in the input
box** so you can fix it before sending — speech-to-text mangles vendor names ("Sunlu" →
"sun blue"), so review is the default. Tick **Send voice transcripts automatically** under
Settings → AI to skip the review step. Sent transcripts run through the normal chat flow,
confirm-cards and all — a spoken "archive spool 12" still asks you to confirm.

A **Speak replies** switch in the drawer header reads answers aloud using your browser's
built-in speech synthesis (no server needed). The audio clip is sent only to your
configured STT endpoint and is never stored by Spoolman.

## MCP server

Turn on **MCP server** under Settings → AI. Spoolman then serves a
[Model Context Protocol](https://modelcontextprotocol.io/) endpoint over streamable HTTP at
**`/mcp`**, so any MCP client — Claude Desktop, claude.ai, ChatGPT — can query and update
your inventory directly. Unlike the other features it needs **no LLM provider of its own**;
the toggle is all it requires (the *client* brings the model), and the endpoint answers 404
until you enable it.

Settings → AI shows a ready-to-paste config once it's on:

```json
{
  "mcpServers": {
    "spoolman": {
      "url": "https://your-spoolman-host/mcp"
    }
  }
}
```

**Auth reuses your API token.** On a token-less install anyone with network access can
connect (the same trust model as the rest of the API). When `SPOOLMAN_API_TOKEN` is set — or
user accounts exist — the client must send it as a bearer token; add it under `headers`:

```json
"spoolman": {
  "url": "https://your-spoolman-host/mcp",
  "headers": { "Authorization": "Bearer <your token>" }
}
```

A **read-only** account (or read-only user token) is offered the query tools only — no
mutating tools appear at all.

What the client gets:

- **Tools** — the same curated set the in-app chat assistant uses (one tool surface, two
  consumers): search spools, list filaments with low-stock/on-order status, usage statistics
  and spend, orders, locations, vendors, and SpoolmanDB catalog lookup — and, for a writer,
  create a spool, log usage, edit a spool, create or edit a filament, record an order, mark
  an order arrived, and create a location or vendor. It is a curated layer, not raw database
  access; deletes are not exposed over MCP. Marking an order arrived has no undo and no
  confirm-card here, so it is the one write flagged `destructive` in its tool annotation —
  a client can use that to prompt its own user before running it.
- A **low-stock resource** the client can read for the current reorder picture.
- A **restock-advisor prompt** that turns that data into "what should I reorder?".

This is the batteries-included, version-guaranteed path: the tools always match the running
Spoolman. For full CRUD you can still point the external
[Disane87/spoolman-mcp](https://github.com/Disane87/spoolman-mcp) at your instance — the two
coexist.

Voice and vision come for free here: talking to Spoolman through claude.ai or ChatGPT voice
mode is an audio interface Spoolman never has to build.

## Tool-selection eval (maintainers)

Growing the tool surface trades reach for tool-selection accuracy on small local models, and
Spoolman's whole premise is "point it at your own Ollama". `poe ai-eval` turns that trade into
a number: it sends a fixed set of fixture prompts through the real tool schemas to a live
OpenAI-compatible endpoint and checks which tool the model reached for, then reports overall
and per-tool accuracy plus a confusion table.

```bash
SPOOLMAN_AI_BASE_URL=http://localhost:11434/v1 SPOOLMAN_AI_MODEL=<model> uv run poe ai-eval
```

It needs a live endpoint, so it is **not part of CI** — run it before a release and whenever
the tool set changes. The harness's own system prompt is built from the same
`_system_prompt` the in-app chat agent actually sends (writer posture, English locale, no page
context), so the eval measures the configuration Spoolman ships, not a thinner stand-in.

The report shows how many requests the model completed, how many it completed directly
and how many matched the expected arguments. A fixture can allow a specific lookup
before the write. For example, `find_vendors` can check for duplicates before
`create_vendor`. The evaluator supplies a synthetic response and scores the next turn.

For `create_order`, a lookup must find a requested filament ID in the simulated stock.
An empty search, unrelated filter or extra write earns no retry. A completed order must
match every requested line, quantity, unit price and order detail. Line order may vary.
An omitted price means unknown, so entering zero would incorrectly record a free spool.
Invented shops, dates, comments and order numbers also fail the completion check.

The following measurements predate the stricter order checks.

Measured on 55 fixture prompts against the 19-tool set, on one machine (RTX 3050 Laptop,
4 GB VRAM), Ollama 0.32.5:

| Model | Completed | Directly | With args |
|---|---|---|---|
| `qwen3:4b-instruct` | — | 50/55 (91%) | 47/55 (85%) |
| `granite4.1:3b` | — | 47-48/55 (85-87%) | 43/55 (78%) |
| `gemma4:e2b` | 45/55 (82%) | 43/55 (78%) | 43/55 (78%) |

Treat these as one machine's numbers, not a guarantee for whatever endpoint you point
Spoolman at, and expect drift between runs — re-running `granite4.1:3b` back to back gave
47 then 48, so roughly ±1 case is normal.

> Avoid community Modelfiles that hand-roll the tool-calling template. This section
> previously quoted 89-91% for `hhao/qwen2.5-coder-tools`; on Ollama 0.32.5 that model now
> scores an effective **zero** — not because it got worse, but because it emits a perfectly
> correct tool call as ordinary text that Ollama no longer parses into `tool_calls`. There
> is no error and nothing in the logs; the assistant just quietly stops being able to look
> anything up. Prefer official library models whose `capabilities` include `tools`.

## Scan-to-Spool eval (maintainers)

```bash
SPOOLMAN_AI_BASE_URL=http://localhost:11434/v1 SPOOLMAN_AI_MODEL=<vision model> uv run poe ai-eval-vision
```

Runs label photos through the same `spoolintake.extract` the feature uses. Only a synthetic
label ships with the repo — a deliberate *floor* test: flat, perfectly framed, high
contrast, so a model that fails it cannot read a real spool either (one measured model
completed every photo and still scored 0/10 on it). Real photos are the harder and more
informative half; point the harness at your own directory with `--photos DIR`, containing a
`cases.json` in the same shape as `scripts/ai_eval_vision_cases/cases.json`.

It reports field accuracy twice: overall, and for the four fields that actually decide
whether a scan finds the right filament — `name`, `vendor`, `material`, `weight_g`, which
are the only ones `score_candidate` weights. A wrong value in those is worse than a blank
one, because it drags the match toward the wrong record.

## Decision model for Scan-to-Spool matching (prototype)

Scan-to-Spool's matching stays plain fuzzy search — the library first, then the
SpoolmanDB catalog, scored by `score_candidate` (name, vendor, material, weight)
as described above. Optionally, a **decision model** such as TypeSafe's Jev can
then reorder the shortlist fuzzy search already picked: it never adds or removes
a candidate, and it never touches the library-vs-catalog choice. The first entry
in the reordered list is what the review screen preselects. `match_percent`
still shows the fuzzy score, unchanged by the reorder — only the order of the
list reflects the decision model's opinion. If the model answers that none of
the shortlisted filaments is the product on the label, the fuzzy order is kept.

This is separate from the chat/tool-calling AI configured above. A decision
model answers typed questions with probabilities rather than generating text, so
it needs its own wire format and its own configuration. Set it under
**Settings → AI → Decision model**: pick a preset or enter the base URL, the
API key and the model, save, and use **Test** to ask the endpoint one small
question. The key is write-only and tied to its base URL, like the other AI
keys (see Configuration above). The same values can be set by environment variables, which win field by
field and lock the matching input in Settings. `SPOOLMAN_AI_DECISION_API_KEY`
is only used together with `SPOOLMAN_AI_DECISION_BASE_URL`, for the same
reason:

| Environment variable | Purpose |
|---|---|
| `SPOOLMAN_AI_DECISION_BASE_URL` | The decision endpoint; required to enable reranking |
| `SPOOLMAN_AI_DECISION_API_KEY` | Bearer token for the endpoint |
| `SPOOLMAN_AI_DECISION_MODEL` | Model name (default `jev-latest`) |

Reranking runs whenever a base URL is set; it has no separate feature toggle,
because it only changes the order of a list Scan-to-Spool shows anyway.
`poe match-rerank-eval` reads the environment variables only, not Settings.

Two endpoints work today:

| Provider | Base URL | Model |
|---|---|---|
| TypeSafe | `https://api.typesafe.ai` | `jev-latest` |
| OpenRouter | `https://openrouter.ai/api` | `jev-1.13` |

Requesty and other routers that only offer an OpenAI-style
`/chat/completions` endpoint cannot be used here: a decision model answers
typed Choice questions over the System One API (`POST {base_url}/v1/systemone`),
and there is no chat-completions equivalent to route through. Local models
such as Ollama don't work either, for the same reason.

**What is sent.** One request per scan carries the label's vendor, name,
material and nominal weight (`weight_g`), plus a plain-text description of each
shortlisted filament (vendor, name, and material and weight where set) — never the photo, which has already been discarded
by this point, and never temperatures, lot numbers or article numbers.

**Failure is silent to the user.** The request gets 5 seconds; a slow or
unreachable endpoint, or any unexpected response, falls back to the fuzzy
order with a warning logged, never an error the user sees.

**Evaluating it.** `poe match-rerank-eval` measures whether reranking actually
helps: for a set of realistic label/shortlist fixtures it computes the fuzzy
baseline order the same way the product does, reranks it, and reports top-1
accuracy for both, the cases where they disagree, and how often the model
answers "none of these", both when that is right and when it is not. A case
whose request fails makes the run fail.

```bash
SPOOLMAN_AI_DECISION_BASE_URL=https://api.typesafe.ai SPOOLMAN_AI_DECISION_API_KEY=... uv run poe match-rerank-eval
```

It needs a live decision endpoint, so it is **not part of CI**.

### Measuring it against the real catalog

The fixture cases above use hand-picked candidate lists. To measure what a scan would really
offer, the eval can let the product build the shortlist itself from a SpoolmanDB catalog. It
reports three numbers per set:

- how often the right product is on the fuzzy shortlist at all (reranking only reorders that
  list, so this is the ceiling for both orders);
- top-1 accuracy in the fuzzy order;
- top-1 accuracy after reranking.

It also breaks the generated results down by noise operator, shows how many fuzzy top-1 results were
decided by the catalog's file order (the top two tied on score and only one was right), and lists
photos that produced no extraction at all.

Download the catalog once:

```bash
curl -o filaments.json https://sherrmann.github.io/SpoolmanDB/filaments.json
```

**Generated readings.** These need no photos. `--generated 300` samples catalog entries and adds
label-style noise from a fixed list: a missing vendor, the material folded into the name, a
dropped word, an OCR-style character swap, and so on (see `scripts/match_eval_noise.py`). The
sample gives every manufacturer an equal share rather than one proportional to its catalog size:
with 59 makers in the current catalog and `--generated 300`, each gets about 5 cases, so a large
maker such as Polymaker (15% of the catalog) is under-represented relative to its catalog share.
`--baseline-only` prints the fuzzy numbers without a decision endpoint:

```bash
uv run python scripts/match_rerank_eval.py --catalog filaments.json --generated 300 --seed 1 --baseline-only
```

**Your own photos.** Keep them in a folder of your own; they don't belong in the repository.

1. List the photos in `cases.json` in that folder, in the same format as
   `scripts/ai_eval_vision_cases/cases.json`.
2. Read them with your vision model and save what it extracted:

   ```bash
   uv run python scripts/ai_eval_vision.py --photos ~/spool-photos --dump-extractions ~/spool-photos/extractions.jsonl
   ```

3. Label each photo with the SpoolmanDB id it shows, as `"catalog_id"` in its `cases.json`
   entry, or `null` if the spool isn't in the catalog. `--suggest` lists the closest rows for
   each photo. `--find` searches by id, maker and name, for when the right row is not among
   them: SpoolmanDB renames products, and the fuzzy score can miss the new name entirely.

   ```bash
   uv run python scripts/match_rerank_eval.py --catalog filaments.json --photos ~/spool-photos --suggest
   uv run python scripts/match_rerank_eval.py --catalog filaments.json --find "polyterra charcoal"
   ```

4. Run it, with or without a decision endpoint:

   ```bash
   uv run python scripts/match_rerank_eval.py --catalog filaments.json --photos ~/spool-photos --generated 300
   ```

A pick counts as right when it is the same product as the labelled row: same maker, name,
material and weight, and the same diameter only when the label shows one. SpoolmanDB lists
one product once per diameter, spool type and spool size.

`--flip-diameter` swaps 1.75mm and 2.85mm/3.0mm readings, to see how much a misread diameter
alone costs (meant for `--generated`; it also applies to photo readings when both are given, since
it acts on whatever readings are in play). `--dump-results FILE` writes one JSON line per case
with its shortlisted/top-1 verdicts, so two runs -- before and after a scoring change -- can be
compared case by case with `--compare OLD.jsonl NEW.jsonl`, which needs neither a catalog nor a
decision endpoint.

## Duplicate check (manufacturers and filaments)

When you create a manufacturer, or type a new one's name while adding a filament,
Spoolman checks whether it already exists and says so under the name field.
Where the name is typed as part of a filament, a button uses the existing
manufacturer instead. It never blocks saving.

- **Exact matches are always checked**, with no AI involved: names that are equal
  once case, spacing, punctuation and full-width or other compatibility forms are
  ignored ("eSUN", "e-Sun" and "E SUN").
- **Other spellings need the decision model.** Turn on *Duplicate check* under
  Settings → AI → Features; it needs a decision model endpoint (see
  above). On each pause in typing, the typed name and up to 50 of your
  manufacturers' names (the closest spellings, when you have more) go to that
  endpoint as one Choice question, and it answers which existing manufacturer
  this is, or none. "Bambu" and "Bambu Lab" are the kind of case this catches.
  The answer is shown only when the model gives it a probability of at least 0.6.
  A failed or slow request shows nothing.

The check is `POST /api/v1/vendor/similar` (`{name, exclude_id}`), so an
integration can use it too. It never creates anything.

**Filaments** get the same two tiers while a new filament is being entered:

- **Exact, always on:** the same manufacturer, the same name (compared as for
  manufacturers), the same material ("PLA" and "pla"), the same filament size
  (1.75 mm or 2.85/3 mm; an unknown size matches either) and the same colour.
  Colours count as the same when every colour of the filament is within a CIE94
  difference of 3, which is a little above what the eye separates side by side;
  a multi-colour filament must match colour by colour, in the same order. When
  neither side has a colour, colour does not decide. Nothing is flagged until a
  name is typed, so choosing the material first does not match every unnamed
  filament of that material.
- **With the decision model:** Spoolman shortlists up to five of your filaments
  whose manufacturer, name, material and size score as close (the same scoring
  Scan-to-Spool uses), drops every one whose colour is known to differ or that is
  the other filament size, and asks
  the model which remaining one, if any, is the same product. The request
  carries the typed manufacturer, name, material and size, and the shortlisted
  filaments' names with "same colour" or "colour unknown"; colour values never
  leave Spoolman. The same 0.6 threshold applies.

The filament check is `POST /api/v1/filament/similar` (`{vendor_id` or
`vendor_name, name, material, color_hex, multi_color_hexes, diameter,
exclude_id}`).

**Evaluating it.** `poe duplicate-eval` scores the exact check alone, and the
exact check plus the model at several probability thresholds: on handwritten
manufacturer cases of real brands, and with `--filaments --catalog
filaments.json` on filament cases built from SpoolmanDB, where the same product
in another colour is the false warning that matters most:

```bash
uv run poe duplicate-eval -- --baseline-only        # the exact check alone
SPOOLMAN_AI_DECISION_BASE_URL=https://api.typesafe.ai SPOOLMAN_AI_DECISION_API_KEY=... uv run poe duplicate-eval
```

## Privacy

- With a **local endpoint** (Ollama, LM Studio, llama.cpp, vLLM on your own
  hardware), nothing ever leaves your network.
- With a **cloud provider**, whatever a feature sends (chat messages, photos for
  Scan-to-Spool) goes to that provider under their terms. You chose the endpoint;
  Spoolman adds no telemetry and no middleman.
- The **decision model** for Scan-to-Spool matching (prototype, above) is a
  separate cloud endpoint. When configured, it receives the label's text fields
  and the shortlisted filaments' descriptions, never the photo. With the
  duplicate check on, it also receives the manufacturer or filament you are
  typing and the names of similar manufacturers or filaments (which can contain
  a colour word, such as "Charcoal Black"), never a colour value.
- Feature toggles are all **off by default** and independent, so you can, for
  example, enable natural-language search against a local model and leave photo
  features off entirely.
