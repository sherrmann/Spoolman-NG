import { entityId, type EntityId } from '$lib/api/entityId';
import { parseEntityScan, type ScannedEntity } from '$lib/ng/scanCodes';

/** A scanned Spoolman label resolved to this client's entity reference. */
export interface ScannedRef {
	kind: ScannedEntity['kind'];
	id: EntityId;
}

export function parseSpoolCode(raw: string): ScannedRef | null {
	const entity = parseEntityScan(raw);
	return entity ? { kind: entity.kind, id: entityId(entity.id) } : null;
}
