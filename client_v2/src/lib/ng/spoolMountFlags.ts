export const spoolMountParams = {
	unmountedRefill: 'unmounted_refill',
	reusableSpool: 'reusable_spool'
} as const;

export function isSpoolMountFlag(prop: string): prop is keyof typeof spoolMountParams {
	return Object.hasOwn(spoolMountParams, prop);
}
