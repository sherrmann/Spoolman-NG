import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import type { PageLoad } from './$types';

export const prerender = false;

export const load: PageLoad = ({ params }) => {
	redirect(307, resolve(`/?view=manufacturers&sel=vendor:${encodeURIComponent(params.id)}`));
};
