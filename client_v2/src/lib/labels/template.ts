import type { Spool, Filament, Vendor } from '$lib/types';
import type { FieldDef, EntityType } from '$lib/api/fields';
// Spoolman NG fork addition: location labels bind to this fork's own entity.
import type { Location } from '$lib/ng/types';
import { ng } from '$lib/ng/i18n';
import type { LabelKind } from './types';
import * as m from '$lib/paraglide/messages';

// Resolves `{placeholder}` templates against a spool and its filament/vendor.
// Ported from v1's renderLabelContents (client/src/pages/printing/printing.tsx)
// but resolving the v2 camelCase domain types instead of the raw API JSON.
//
// Supported syntax:
//   {path}                       → the value, or "?" if missing
//   {prefix{path}suffix}         → whole block dropped when the value is missing
//   {entity.extra.<key>}         → a custom (extra) field value
//   \n                           → line break (honored by Konva.Text)
//   **bold**                     → markers stripped (block-level bold is a text
//                                  element property; inline bold isn't rendered)

export interface LabelBinding {
	/** Absent on filament labels, which have no spool. Spool resolvers then omit. */
	spool?: Spool;
	filament?: Filament;
	vendor?: Vendor;
	/**
	 * Spoolman NG fork addition. Set only on location labels, and then it is the ONLY thing
	 * set: a Location row has no filament and no vendor (`Spool.location` is a plain name
	 * string with no foreign key, so there is nothing to join through), which is why the
	 * location palette group below stands alone rather than adding to the others.
	 */
	location?: Location;
}

/** Sentinel returned for an absent value; drives conditional-block omission. */
const MISSING = '?';

function fmtNum(n: number | undefined | null): string | null {
	if (n === undefined || n === null || Number.isNaN(n)) return null;
	return String(Math.round(n * 100) / 100);
}

/** Curated fixed-field resolvers keyed by placeholder path. */
const RESOLVERS: Record<string, (b: LabelBinding) => string | number | null | undefined> = {
	'spool.id': (b) => b.spool?.id,
	'spool.location': (b) => b.spool?.location,
	'spool.articleNumber': (b) => b.spool && (b.spool.articleNumber ?? b.filament?.articleNumber),
	'spool.spoolType': (b) => b.spool && (b.spool.spoolType ?? b.filament?.ng?.spoolType),
	'spool.lot': (b) => b.spool?.lot,
	'spool.comment': (b) => b.spool?.comment,
	'spool.remaining': (b) => fmtNum(b.spool?.remaining),
	'spool.initial': (b) => fmtNum(b.spool?.initial),
	'spool.used': (b) => (b.spool ? fmtNum(b.spool.initial - b.spool.remaining) : null),
	// Both of these fall back to the filament, the way the spool itself does: a
	// `spool.*` token has to print the figure that actually applies to that spool.
	'spool.price': (b) => fmtNum(b.spool?.price ?? b.filament?.price),
	'spool.spoolWeight': (b) => fmtNum(b.spool?.spoolWeight ?? b.filament?.spoolWeight),
	'spool.registered': (b) => b.spool?.registeredLabel,
	'spool.firstUsed': (b) => b.spool?.firstUsedLabel,
	'spool.lastUsed': (b) => b.spool?.lastUsedLabel,

	'filament.id': (b) => b.filament?.id,
	'filament.name': (b) => b.filament?.name,
	'filament.material': (b) => b.filament?.material,
	'filament.diameter': (b) => fmtNum(b.filament?.diameter),
	'filament.density': (b) => fmtNum(b.filament?.density),
	'filament.weight': (b) => fmtNum(b.filament?.weight),
	'filament.spoolWeight': (b) => fmtNum(b.filament?.spoolWeight),
	'filament.price': (b) => fmtNum(b.filament?.price ?? undefined),
	'filament.nozzleTemp': (b) => fmtNum(b.filament?.nozzleTemp),
	'filament.bedTemp': (b) => fmtNum(b.filament?.bedTemp),
	'filament.color': (b) => b.filament?.colors[0],
	'filament.articleNumber': (b) => b.filament?.articleNumber,
	'filament.comment': (b) => b.filament?.comment,
	'filament.externalId': (b) => b.filament?.externalId,
	'filament.registered': (b) => b.filament?.registeredLabel,
	// Vendor fields are reachable both nested under filament (v1 style) and directly.
	'filament.vendor.name': (b) => b.vendor?.name,

	'vendor.name': (b) => b.vendor?.name,
	'vendor.emptyWeight': (b) => fmtNum(b.vendor?.emptyWeight),
	'vendor.comment': (b) => b.vendor?.comment,
	'vendor.externalId': (b) => b.vendor?.externalId,
	'vendor.registered': (b) => b.vendor?.registeredLabel,

	// Spoolman NG fork addition. `spoolCount` is a server-computed aggregate the list and
	// detail endpoints return; it is absent on a row fetched any other way, and resolves to
	// MISSING then rather than printing a wrong 0.
	'location.id': (b) => b.location?.id,
	'location.name': (b) => b.location?.name,
	'location.comment': (b) => b.location?.comment,
	'location.spoolCount': (b) => b.location?.spoolCount
};

/** Resolve a single placeholder path to a display string, or MISSING. */
const EXTRA_PATH = /^(spool|filament|vendor|location)\.extra\.(.+)$/;

/** Resolve a single placeholder path to a display string, or MISSING. */
function resolvePath(path: string, b: LabelBinding): string {
	// entity.extra.<key>
	const extraMatch = path.match(EXTRA_PATH);
	if (extraMatch) {
		const [, entity, key] = extraMatch;
		const src =
			entity === 'spool'
				? b.spool
				: entity === 'filament'
					? b.filament
					: entity === 'location'
						? b.location
						: b.vendor;
		const raw = src?.extra?.[key];
		if (raw === undefined) return MISSING;
		try {
			const parsed = JSON.parse(raw);
			return parsed === null || parsed === '' ? MISSING : String(parsed);
		} catch {
			return raw || MISSING;
		}
	}

	if (!Object.hasOwn(RESOLVERS, path)) return MISSING;
	const resolver = RESOLVERS[path];
	const value = resolver(b);
	if (value === undefined || value === null || value === '') return MISSING;
	return String(value);
}

/**
 * Render a template to a plain string for the given binding. A bare `{path}`
 * whose value is missing resolves to "?"; only the wrapped `{prefix{path}suffix}`
 * form drops its whole block when the value is missing.
 */
export function resolveTemplate(template: string, b: LabelBinding): string {
	return substituteFields(template, b).replace(/\*\*(.*?)\*\*/gs, '$1');
}

/** Resolve code fields without stripping literal characters or encoding an unresolved value. */
export function resolveCodeTemplate(
	template: string,
	binding: LabelBinding,
	id: string,
	strict = true
): string {
	return substituteFields(template, binding, id, strict);
}

function substituteFields(template: string, b: LabelBinding, codeId?: string, strict = false): string {
	const valueFor = (path: string) => (path === 'id' && codeId !== undefined ? codeId : resolvePath(path, b));
	let unresolved = false;
	const result = template.replace(/{(?:[^}{]|{[^}{]*})*}/gs, (token) => {
		const inner = token.slice(1, -1);
		if (!inner.includes('{')) {
			const value = valueFor(inner);
			if (strict && value === MISSING) unresolved = true;
			return value;
		}
		const wrapped = inner.match(/^([^{}]*){([^{}]*)}([^{}]*)$/s);
		if (!wrapped) return token;
		const [, prefix, path, suffix] = wrapped;
		if (strict && path !== 'id' && !Object.hasOwn(RESOLVERS, path) && !EXTRA_PATH.test(path)) {
			unresolved = true;
		}
		const value = valueFor(path);
		return value === MISSING ? '' : prefix + value + suffix;
	});
	return unresolved ? '' : result;
}

// --- Placeholder catalog (for the designer's field palette) ----------------

export interface PlaceholderItem {
	/** The token inserted into the template, without braces. */
	token: string;
	/** i18n key for a fixed field, or... */
	labelKey?: () => string;
	/** ...a literal label for a user-defined extra field (its own name). */
	label?: string;
}
/**
 * Spoolman NG fork addition. The entity a palette group belongs to. `EntityType` now carries
 * `location` itself (this fork widened the vendored union once the `link` field type forced
 * edits to that file anyway), so the `| 'location'` is redundant; the name is kept because the
 * palette code reads better for it than a bare `EntityType`.
 */
export type PlaceholderEntity = EntityType | 'location';

export interface PlaceholderGroup {
	entity: PlaceholderEntity;
	labelKey: () => string;
	items: PlaceholderItem[];
}

const FIXED_GROUPS: PlaceholderGroup[] = [
	{
		entity: 'spool',
		labelKey: m['library.section.spool'],
		items: [
			{ token: 'spool.id', labelKey: m['spool.fields.id'] },
			{ token: 'spool.location', labelKey: m['spool.fields.location'] },
			{ token: 'spool.articleNumber', labelKey: m['filament.fields.articleNumber'] },
			{ token: 'spool.spoolType', labelKey: ng.filament_fields_spool_type },
			{ token: 'spool.lot', labelKey: m['spool.fields.lotNr'] },
			{ token: 'spool.remaining', labelKey: m['labels.fields.remainingG'] },
			{ token: 'spool.initial', labelKey: m['labels.fields.initialG'] },
			{ token: 'spool.used', labelKey: m['spool.fields.usedWeight'] },
			{ token: 'spool.spoolWeight', labelKey: m['spool.fields.spoolWeight'] },
			{ token: 'spool.price', labelKey: m['spool.fields.price'] },
			{ token: 'spool.registered', labelKey: m['spool.fields.registered'] },
			{ token: 'spool.firstUsed', labelKey: m['spool.fields.firstUsed'] },
			{ token: 'spool.lastUsed', labelKey: m['spool.fields.lastUsed'] },
			{ token: 'spool.comment', labelKey: m['spool.fields.comment'] }
		]
	},
	{
		entity: 'filament',
		labelKey: m['library.section.filament'],
		items: [
			{ token: 'filament.id', labelKey: m['filament.fields.id'] },
			{ token: 'filament.name', labelKey: m['filament.fields.name'] },
			{ token: 'filament.material', labelKey: m['filament.fields.material'] },
			{ token: 'filament.diameter', labelKey: m['labels.fields.diameterMm'] },
			{ token: 'filament.density', labelKey: m['filament.fields.density'] },
			{ token: 'filament.weight', labelKey: m['labels.fields.netWeightG'] },
			{ token: 'filament.price', labelKey: m['filament.fields.price'] },
			{ token: 'filament.nozzleTemp', labelKey: m['library.sort.nozzle'] },
			{ token: 'filament.bedTemp', labelKey: m['labels.fields.bedTemp'] },
			{ token: 'filament.color', labelKey: m['inspector.colorHex'] },
			{ token: 'filament.articleNumber', labelKey: m['filament.fields.articleNumber'] },
			{ token: 'filament.externalId', labelKey: m['filament.fields.externalId'] },
			{ token: 'filament.registered', labelKey: m['filament.fields.registered'] },
			{ token: 'filament.comment', labelKey: m['filament.fields.comment'] }
		]
	},
	{
		entity: 'vendor',
		labelKey: m['labels.fields.groupVendor'],
		items: [
			{ token: 'vendor.name', labelKey: m['vendor.fields.name'] },
			{ token: 'vendor.emptyWeight', labelKey: m['vendor.fields.emptySpoolWeight'] },
			{ token: 'vendor.externalId', labelKey: m['vendor.fields.externalId'] },
			{ token: 'vendor.registered', labelKey: m['vendor.fields.registered'] },
			{ token: 'vendor.comment', labelKey: m['vendor.fields.comment'] }
		]
	},
	// Spoolman NG fork addition. Labels use this fork's own message catalogue, so these keys
	// come from $lib/ng/i18n rather than $lib/paraglide/messages.
	{
		entity: 'location',
		labelKey: ng.locations_location,
		items: [
			{ token: 'location.id', labelKey: ng.spool_fields_id },
			{ token: 'location.name', labelKey: ng.locations_show_name },
			{ token: 'location.spoolCount', labelKey: ng.locations_show_spool_count },
			{ token: 'location.comment', labelKey: ng.locations_show_comment }
		]
	}
];

/**
 * Build the palette groups, merging in extra-field definitions per entity.
 * `extraFields` maps each entity type to its FieldDef list (from the fields store).
 * Fixed items carry an i18n `labelKey`; extra items carry a literal `label` (the
 * user-defined field's own name).
 *
 * `kind` drops the groups that don't apply: a filament label has no spool, so its
 * spool fields are omitted from the palette.
 */
export function getPlaceholderGroups(
	extraFields: Partial<Record<PlaceholderEntity, FieldDef[]>>,
	kind: LabelKind = 'spool'
): PlaceholderGroup[] {
	// Which groups a kind can resolve at all. A location label binds ONLY a Location row --
	// no filament, no vendor, nothing to join through -- so it is the one kind whose palette
	// is a single group, and equally the location group is useless on the other two. Written
	// as an explicit per-kind rule rather than the previous "drop spool unless spool" filter,
	// which read as "everything except" and would have offered location tokens on a spool
	// label that can never fill them.
	const allowed: Record<LabelKind, PlaceholderEntity[]> = {
		spool: ['spool', 'filament', 'vendor'],
		filament: ['filament', 'vendor'],
		location: ['location']
	};
	return FIXED_GROUPS.filter((group) => allowed[kind].includes(group.entity)).map((group) => {
		const extra = (extraFields[group.entity] ?? []).map((f) => ({
			token: `${group.entity}.extra.${f.key}`,
			label: f.name
		}));
		return { ...group, items: [...group.items, ...extra] };
	});
}
