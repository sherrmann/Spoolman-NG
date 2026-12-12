import { scanParams } from '$lib/ng/filamentBookmark';
import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

export const prerender = false;

// Classic creation bookmarks land in the catalog and open its creation dialog once.
export const load: PageLoad = ({ url }) => {
	const target = scanParams(url.searchParams);
	target.set('view', 'filaments');
	target.set('create', 'filament');
	redirect(307, resolve(`/?${target}`));
};
