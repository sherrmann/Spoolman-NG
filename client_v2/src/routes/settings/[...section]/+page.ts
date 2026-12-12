import { redirect, error } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import { entityFromUrl, extraFieldsHref } from '$lib/settings/params';
import type { PageLoad } from './$types';

export const prerender = false;

const panels = ['ai', 'users', 'swatches', 'import-export', 'printers', 'custom-links', 'spool-links'];

export const load: PageLoad = ({ params }) => {
	const section = params.section;
	if (panels.includes(section)) redirect(307, resolve('/settings') + '#' + section);
	if (section.startsWith('extra/')) {
		const entity = entityFromUrl(new URLSearchParams({ fields: section.slice(6) }));
		if (entity) redirect(307, extraFieldsHref(entity));
	}
	error(404);
};
