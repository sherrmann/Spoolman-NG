import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

// Classic list bookmarks must override the last library view used on this device.
export const prerender = false;

export const load: PageLoad = () => {
	redirect(307, resolve('/?view=manufacturers'));
};
