import { expect, it, vi } from 'vitest';
import { getSettings } from '$lib/api/settings';
import { getStartupSettings } from './startupSettings';

vi.mock('$lib/api/settings', () => ({ getSettings: vi.fn() }));

it('shares only a pending startup read and forgets both successes and failures', async () => {
	const read = vi.mocked(getSettings);
	const snapshot = { ai_feature_nl_search: { value: 'true', is_set: true, type: 'boolean' } };
	read.mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({});

	const startup = getStartupSettings();
	expect(getStartupSettings()).toBe(startup);
	await expect(startup).resolves.toBe(snapshot);
	expect(read).toHaveBeenCalledTimes(1);

	const failed = getStartupSettings();
	expect(getStartupSettings()).toBe(failed);
	await expect(failed).rejects.toThrow('Offline');
	await expect(getStartupSettings()).resolves.toEqual({});
	expect(read).toHaveBeenCalledTimes(3);
});
