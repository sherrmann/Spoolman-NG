import assert from "node:assert/strict";
import test from "node:test";
import { listSpools, recordUsage } from "./inventory.mjs";

const url = "https://inventory.example/spoolman";
const spool = { id: 17, url };
const replaySpec = {
  paths: { "/spool/{spool_id}/use": {
    put: { parameters: [{ in: "header", name: "Idempotency-Key" }] },
  } },
};

test("load active spools from a mounted server, sending a bearer only when provided", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json([
    { id: 17, filament: { vendor: { name: "Extruder" }, name: "Blue", material: "PLA" } },
    { id: 23, filament: { material: "PETG" } },
  ]));
  for (const token of ["test-token", ""]) {
    assert.deepEqual(await listSpools(url + "/", token), {
      url,
      spools: [{ id: 17, label: "#17 · Extruder · Blue · PLA" }, { id: 23, label: "#23 · PETG" }],
    });
    const [endpoint, request] = fetch.mock.calls.at(-1).arguments;
    assert.equal(endpoint, url + "/api/v1/spool?archived=false&sort=id:asc");
    assert.deepEqual(request.headers, token ? { Authorization: "Bearer test-token" } : {});
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "error");
  }
});

test("reject URLs with credentials or query strings before sending a bearer", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const address of ["file:///tmp/test", "https://user:pass@example.org", url + "?query=1", url + "#part"]) {
    await assert.rejects(listSpools(address, "test-token"), /base URL/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("retry uses the same per-spool key even with a printer alias or explicitly entered seconds", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    if (endpoint.endsWith("/openapi.json")) return Response.json(replaySpec);
    requests.push([endpoint, options]);
    if (requests.length === 1) throw new TypeError("Connection lost after submitting");
    return Response.json({ id: 17 });
  });
  await assert.rejects(recordUsage(spool, "duet.local", "2026-12-12T18:30", 123.45, "test-token"), /Connection lost/);
  await recordUsage(spool, "duet", "2026-12-12T18:30:00", 123.45, "");
  await recordUsage(spool, "duet", "2026-12-12T19:30:00", 7.5, "", "g");
  const [[endpoint, first], [, replay], [, next]] = requests;
  assert.equal(endpoint, url + "/api/v1/spool/17/use");
  assert.equal(first.method, "PUT");
  assert.deepEqual(JSON.parse(first.body), {
    use_length: 123.45, comment: "Duet print on duet.local, started 2026-12-12T18:30:00.000Z",
  });
  assert.equal(first.headers.Authorization, "Bearer test-token");
  assert.equal(replay.headers.Authorization, undefined);
  assert.equal(first.headers["Idempotency-Key"], replay.headers["Idempotency-Key"]);
  assert.notEqual(next.headers["Idempotency-Key"], first.headers["Idempotency-Key"]);
  assert.ok(first.headers["Idempotency-Key"].length <= 64);
  assert.equal(JSON.parse(next.body).use_weight, 7.5);
  assert.equal(JSON.parse(next.body).use_length, undefined);
});

test("an invalid job or amount cannot submit inventory changes", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const amount of [-1, 0, NaN, Infinity]) {
    await assert.rejects(recordUsage(spool, "duet", "2026-12-12T18:30", amount, ""), /positive measured amount/);
  }
  await assert.rejects(recordUsage(spool, "duet", "2026-12-12T18:30", 4, "", "metres"), /Choose mm or g/);
  await assert.rejects(recordUsage(spool, "duet", "benchy.gcode", 10, ""), /UTC/);
  await assert.rejects(recordUsage(spool, "duet", "2026-02-31T10:00", 10, ""), /UTC/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("keep adjacent 64-bit spool IDs distinct through selection and usage", async (t) => {
  const rows = '[{"id":9007199254740992,"filament":{}},{"id":9007199254740993,"filament":{}}]';
  const fetch = t.mock.method(globalThis, "fetch", async (endpoint) => {
    if (endpoint.endsWith("/openapi.json")) return Response.json(replaySpec);
    return new Response(rows);
  });
  const { spools } = await listSpools(url, "");
  assert.deepEqual(spools.map((row) => row.id), ["9007199254740992", "9007199254740993"]);
  for (const { id } of spools) {
    await recordUsage({ id, url }, "duet", "2026-12-12T18:30", 100, "");
    assert.equal(fetch.mock.calls.at(-1).arguments[0], url + "/api/v1/spool/" + id + "/use");
  }
  await assert.rejects(recordUsage({ id: 2 ** 53, url }, "duet", "2026-12-12T18:30", 100, ""), /exact spool ID/);
  assert.equal(fetch.mock.callCount(), 5);
});

test("refuse usage on a server that cannot guarantee replay safety", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (endpoint, request) => {
    assert.equal(endpoint, url + "/api/v1/openapi.json");
    assert.equal(request.headers.Authorization, "Bearer test-token");
    return Response.json({ paths: {} });
  });
  await assert.rejects(recordUsage(spool, "duet", "2026-12-12T18:30", 123, "test-token"), /idempotent/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("surface unsuccessful list and usage responses", async (t) => {
  t.mock.method(globalThis, "fetch", async (endpoint) =>
    endpoint.endsWith("/openapi.json") ? Response.json(replaySpec) : new Response(null, { status: 401 })
  );
  await assert.rejects(listSpools(url, ""), /HTTP 401/);
  await assert.rejects(recordUsage(spool, "duet", "2026-12-12T18:30", 123, ""), /HTTP 401/);
});
