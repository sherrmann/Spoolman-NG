import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

export const prerender = false;

// The Svelte inspector edits this record in place.
export const load: PageLoad = ({ params }) => {
	redirect(307, resolve(`/?view=filaments&sel=filament:${encodeURIComponent(params.id)}`));
};
