import { getSettings, type SettingsMap } from '$lib/api/settings';

let pending: Promise<SettingsMap> | undefined;

/** The app shell and Library toolbar share a pending startup read. */
export function getStartupSettings(): Promise<SettingsMap> {
	return (pending ??= getSettings().finally(() => {
		pending = undefined;
	}));
}
