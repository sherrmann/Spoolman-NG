import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import { labelSearch } from '$lib/ng/printBookmark';
import type { PageLoad } from './$types';

export const prerender = false;

export const load: PageLoad = ({ url }) => {
	redirect(307, resolve(`/labels?${labelSearch('location', url.searchParams)}`));
};
