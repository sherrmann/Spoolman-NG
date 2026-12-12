import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

export const prerender = false;

export const load: PageLoad = ({ url }) => {
	const target = new URLSearchParams({ view: 'spools', create: 'spool' });
	for (const key of ['filament_id', 'lot_nr', 'article_number', 'spool_type']) {
		const value = url.searchParams.get(key);
		if (value) target.set(key, value);
	}
	redirect(307, resolve(`/?${target}`));
};
