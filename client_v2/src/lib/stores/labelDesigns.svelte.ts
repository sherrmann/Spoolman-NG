import { SvelteSet } from 'svelte/reactivity';
import { getJson, HttpError } from '$lib/api/http';
import { parseSetting, type SettingResponse } from '$lib/api/settings';
import { getDesignsSetting, saveDesigns, type DesignsSetting } from '$lib/api/labelDesigns';
import { filamentPresetToDesign, importV1Presets, type V1Preset } from '$lib/labels/migrateV1';
import { newDesign, setDesignKind, type LabelKind, type LabelDesign } from '$lib/labels/types';

function uid(): string {
	return typeof crypto !== 'undefined' && crypto.randomUUID
		? crypto.randomUUID()
		: 'd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function classicPresetId(preset: V1Preset): string {
	const legacyId = preset.labelSettings?.printSettings?.id;
	if (typeof legacyId === 'string' && legacyId !== '') {
		const hex = Array.from(new TextEncoder().encode(legacyId), (byte) =>
			byte.toString(16).padStart(2, '0')
		).join('');
		return 'classic-filament-id-' + hex;
	}
	// Older Classic presets have no ID. Hash ordered JSON so reordering object fields
	// doesn't produce another design. This fingerprint works on plain HTTP as well.
	const ordered = JSON.stringify(preset, (_key, value: unknown) => {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
		const record = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(record)
				.sort()
				.map((key) => [key, record[key]])
		);
	});
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(ordered)) {
		hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
	}
	return 'classic-filament-legacy-' + hash.toString(16).padStart(16, '0');
}

export class StaleLabelDesignError extends Error {
	constructor() {
		super('The label designs changed after they were loaded.');
	}
}

export class LabelDesigns {
	designs = $state<LabelDesign[]>([]);
	/** True only once the designs have been read from the server. */
	loaded = $state(false);
	private raw: string | null = null;
	private pending: Promise<void> | null = null;
	private writes = Promise.resolve();

	load(): Promise<void> {
		if (this.pending) return this.pending;
		if (this.loaded) return Promise.resolve();
		this.pending = this.fetch().finally(() => (this.pending = null));
		return this.pending;
	}

	private apply(setting: DesignsSetting) {
		this.designs = setting.designs;
		this.raw = setting.raw;
		this.loaded = true;
	}

	private async fetch(): Promise<void> {
		try {
			const setting = await getDesignsSetting();
			this.apply(setting);
			if (setting.raw !== null) return;
			const imported = await importV1Presets();
			if (imported.length > 0) {
				try {
					await this.persist(imported);
				} catch (error) {
					// Keep a failed first import available to edit if the setting is still unset.
					if (this.raw === null) this.designs = imported;
					console.error('Failed to save the imported label designs', error);
				}
			}
		} catch (e) {
			console.error('Failed to load label designs', e);
		}
	}

	private write<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.writes.then(async () => {
			await this.load();
			if (!this.loaded) throw new Error('Label designs could not be loaded.');
			return operation();
		});
		this.writes = result.then(
			() => undefined,
			() => undefined
		);
		return result;
	}

	refresh(): Promise<void> {
		return this.write(async () => this.apply(await getDesignsSetting()));
	}

	private async persist(designs: LabelDesign[]): Promise<void> {
		const value = JSON.stringify(designs);
		try {
			await saveDesigns(value, this.raw);
		} catch (error) {
			// A lost response can still mean the save succeeded. Refetch the current
			// state so an explicit retry works against the latest saved designs.
			const current = await getDesignsSetting().catch(() => null);
			if (current) {
				this.apply(current);
				if (current.raw === value) return;
			}
			if (error instanceof HttpError && error.status === 409) throw new StaleLabelDesignError();
			throw error;
		}
		this.raw = value;
		this.designs = designs;
	}

	private checkDesign(id: string, expected: string) {
		const current = this.designs.find((design) => design.id === id);
		if (!current || JSON.stringify(current) !== expected) throw new StaleLabelDesignError();
	}

	create(kind: LabelKind = 'spool'): Promise<LabelDesign> {
		return this.write(async () => {
			const design = newDesign(uid());
			setDesignKind(design, kind);
			await this.persist([...this.designs, design]);
			return design;
		});
	}

	save(design: LabelDesign, expected: string): Promise<void> {
		return this.write(async () => {
			this.checkDesign(design.id, expected);
			await this.persist(this.designs.map((item) => (item.id === design.id ? design : item)));
		});
	}

	duplicate(id: string): Promise<LabelDesign | undefined> {
		return this.write(async () => {
			const source = this.designs.find((design) => design.id === id);
			if (!source) return;
			const copy = { ...structuredClone($state.snapshot(source)), id: uid(), name: source.name + ' copy' };
			await this.persist([...this.designs, copy]);
			return copy;
		});
	}

	remove(id: string, expected: string): Promise<void> {
		return this.write(async () => {
			this.checkDesign(id, expected);
			await this.persist(this.designs.filter((design) => design.id !== id));
		});
	}

	importClassicFilament(): Promise<number> {
		return this.write(async () => {
			const setting = await getJson<SettingResponse>('/setting/print_presets_filament');
			if (!setting.is_set) return 0;
			const presets = parseSetting<V1Preset[]>(setting, []);
			if (!Array.isArray(presets)) throw new Error('Classic filament presets must be an array.');
			try {
				return await this.appendClassicFilament(presets);
			} catch (error) {
				if (!(error instanceof StaleLabelDesignError)) throw error;
				// Import only appends unknown IDs, so it can safely retry on the
				// refreshed snapshot without dropping somebody else's edits.
				return this.appendClassicFilament(presets);
			}
		});
	}

	private async appendClassicFilament(presets: V1Preset[]): Promise<number> {
		const existing = new SvelteSet(this.designs.map((design) => design.id));
		const additions: LabelDesign[] = [];
		for (const preset of presets) {
			const id = classicPresetId(preset);
			if (existing.has(id)) continue;
			additions.push(filamentPresetToDesign(preset, id));
			existing.add(id);
		}
		if (additions.length > 0) await this.persist([...this.designs, ...additions]);
		return additions.length;
	}
}

export const labelDesigns = new LabelDesigns();
