import { getJson, patchJson } from './http';
import { parseSetting, type SettingResponse } from './settings';
import { DEFAULT_LAYOUT, type LabelDesign } from '$lib/labels/types';

// Label designs are stored as a JSON array in the `label_designs` server setting
// (registered in spoolman/settings.py), mirroring how v1 stored `print_presets`.

// Designs created before the print layout became per-design lack a `layout`;
// backfill it (and any newly-added layout fields) from the defaults on load.
function normalize(design: LabelDesign): LabelDesign {
	return { ...design, layout: { ...DEFAULT_LAYOUT, ...design.layout } };
}

export interface DesignsSetting {
	designs: LabelDesign[];
	/** Serialized setting value for a conditional save, or null if the row is unset. */
	raw: string | null;
}

export async function getDesignsSetting(): Promise<DesignsSetting> {
	const setting = await getJson<SettingResponse>('/setting/label_designs');
	const designs = parseSetting<LabelDesign[]>(setting, []);
	if (!Array.isArray(designs)) throw new Error('Label designs must be an array.');
	return { designs: designs.map(normalize), raw: setting.is_set ? setting.value : null };
}

export async function saveDesigns(value: string, expected: string | null): Promise<void> {
	await patchJson('/setting/label_designs', { value, expected });
}
