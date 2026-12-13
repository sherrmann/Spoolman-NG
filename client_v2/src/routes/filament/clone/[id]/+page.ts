import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

export const prerender = false;

export const load: PageLoad = ({ params }) => {
	const target = new URLSearchParams({ view: 'filaments', create: 'filament', clone: params.id });
	redirect(307, resolve(`/?${target}`));
};
