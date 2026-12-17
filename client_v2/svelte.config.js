import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	preprocess: vitePreprocess(),
	kit: {
		// Spoolman serves the built frontend as a static SPA, so we prerender a
		// fallback and let client-side routing take over.
		adapter: adapter({
			fallback: '200.html'
		}),
		// Inline the smallest styles to cut blocking requests on a cold start.
		inlineStyleThreshold: 2048,
		paths: {
			relative: true
		},
		alias: {
			$components: 'src/lib/components'
		}
	}
};

export default config;
