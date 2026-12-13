// Companion navigation for camera and NFC scans. The payload grammar is
// shared with Svelte through scripts/sync-shared.mjs.

import {
  isClearScan,
  looksLikeRetailBarcode,
  parseEntityScan,
  type ScannedEntity,
} from "../shared/scan";

export interface ScanTarget {
  resource: ScannedEntity["kind"];
  id: string;
  path: string;
}

function scanTarget(entity: ScannedEntity): ScanTarget {
  return { resource: entity.kind, id: entity.id, path: `/${entity.kind}/show/${entity.id}` };
}

export type ScanAction =
  | { kind: "navigate"; target: ScanTarget }
  | { kind: "clear" }
  | { kind: "retail"; code: string }
  | { kind: "unknown"; raw: string };

export function decideScanAction(raw: string): ScanAction {
  const value = raw.trim();
  if (isClearScan(value)) {
    return { kind: "clear" };
  }
  const entity = parseEntityScan(value);
  if (entity) {
    return { kind: "navigate", target: scanTarget(entity) };
  }
  if (looksLikeRetailBarcode(value)) {
    return { kind: "retail", code: value };
  }
  return { kind: "unknown", raw: value };
}

// NFC text/URI payloads written by third parties are messier than printed QR
// codes (extra query strings, unanchored fragments). Preserve those spool
// formats after trying the shared QR grammar.
const LENIENT_SPOOL_SCHEME = /web\+spoolman:s-(\d+)/i;
const LENIENT_SPOOL_URL = /\/spool\/show\/(\d+)/i;

export function parseNdefCandidate(raw: string): ScanTarget | null {
  const value = raw.trim();
  const strict = parseEntityScan(value);
  if (strict) {
    return scanTarget(strict);
  }
  const match = value.match(LENIENT_SPOOL_SCHEME) ?? value.match(LENIENT_SPOOL_URL);
  if (match) {
    const entity = parseEntityScan(`WEB+SPOOLMAN:S-${match[1]}`);
    if (entity) return scanTarget(entity);
  }
  return null;
}
