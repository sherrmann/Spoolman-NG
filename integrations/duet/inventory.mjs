function checkSpoolId(id) {
  if (typeof id === "string" && /^[1-9]\d*$/.test(id)) return;
  if (Number.isSafeInteger(id) && id > 0) return;
  throw new Error("This browser could not read an exact spool ID.");
}

export async function listSpools(address, token, signal) {
  const base = new URL(address.trim());
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("Enter the Spoolman HTTP or HTTPS base URL, including its installation path.");
  }
  const url = base.href.replace(/\/+$/, "");
  const response = await fetch(url + "/api/v1/spool?archived=false&sort=id:asc", {
    headers: token ? { Authorization: "Bearer " + token } : {},
    credentials: "omit",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Spoolman returned HTTP " + response.status);
  const rows = JSON.parse(await response.text(), (key, value, context) => {
    // CockroachDB IDs can exceed JS's exact numeric range. Older browsers without
    // JSON.parse source context leave an unusable ID, which checkSpoolId rejects.
    if (key === "id" && typeof value === "number" && !Number.isSafeInteger(value)) return context?.source;
    return value;
  });
  const spools = rows.map(({ id, filament }) => {
    checkSpoolId(id);
    return { id, label: ["#" + id, filament.vendor?.name, filament.name, filament.material].filter(Boolean).join(" · ") };
  });
  return { url, spools };
}

export async function recordUsage(spool, printer, startedUtc, amount, token, unit = "mm") {
  checkSpoolId(spool.id);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter a positive measured amount.");
  if (unit !== "mm" && unit !== "g") throw new Error("Choose mm or g.");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(startedUtc)) {
    throw new Error("Enter the UTC start date and time of this print.");
  }
  const seconds = startedUtc.length === 16 ? startedUtc + ":00" : startedUtc;
  const date = new Date(seconds + "Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== seconds) {
    throw new Error("Enter a valid UTC start date and time.");
  }
  const timestamp = date.toISOString();
  const headers = token ? { Authorization: "Bearer " + token } : {};
  // Older Spoolman builds can silently ignore the replay header, so verify that
  // the server advertises this contract before making any inventory change.
  const schema = await fetch(spool.url + "/api/v1/openapi.json", {
    headers,
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!schema.ok) throw new Error("Spoolman returned HTTP " + schema.status + " while checking replay support");
  const spec = await schema.json();
  const parameters = spec.paths?.["/spool/{spool_id}/use"]?.put?.parameters;
  if (!Array.isArray(parameters) || !parameters.some(parameter =>
    parameter.in === "header" && parameter.name?.toLowerCase() === "idempotency-key"
  )) {
    throw new Error("This Spoolman server does not advertise idempotent usage updates");
  }
  // The server scopes replay keys per physical spool. Its print start time survives page
  // reloads, printer aliases and reprints of the same filename.
  const response = await fetch(spool.url + "/api/v1/spool/" + spool.id + "/use", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "duet:" + timestamp,
      ...headers,
    },
    body: JSON.stringify({
      ...(unit === "mm" ? { use_length: amount } : { use_weight: amount }),
      comment: "Duet print on " + printer + ", started " + timestamp,
    }),
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Spoolman returned HTTP " + response.status);
}
