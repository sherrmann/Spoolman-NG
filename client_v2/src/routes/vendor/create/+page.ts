import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

export const prerender = false;

// Classic creation bookmarks land in the catalog and open its creation dialog once.
export const load: PageLoad = () => {
	redirect(307, resolve('/?view=manufacturers&create=vendor'));
};
