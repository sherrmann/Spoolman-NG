import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { sveltekit } from '@sveltejs/kit/vite';
import { normalizePath, type Plugin, type Rolldown } from 'vite';
import { defineConfig } from 'vitest/config';

const layout = normalizePath(fileURLToPath(new URL('./src/routes/+layout.svelte', import.meta.url)));
function collectAppShell(context: Rolldown.ChunkingContext): Set<string> {
	const shell = new Set<string>();
	const visited = new Set([layout]);
	const pending = [...(context.getModuleInfo(layout)?.importedIds ?? [])];
	while (pending.length) {
		const dependency = pending.pop()!;
		if (visited.has(dependency)) continue;
		visited.add(dependency);
		// The generated message barrels resolve all translations before tree shaking.
		if (/\/src\/lib\/paraglide(?:-ng)?\//.test(dependency)) continue;
		const info = context.getModuleInfo(dependency);
		if (!info || info.isEntry || info.dynamicImporters.length) continue;
		// Keep dynamic importers separate so SvelteKit emits the static JS preloads.
		if (
			isAbsolute(dependency) &&
			!dependency.includes('?') &&
			!info.dynamicallyImportedIds.length &&
			info.code !== null
		) {
			shell.add(dependency);
		}
		pending.push(...info.importedIds);
	}
	return shell;
}

function bundleAppShell(): Plugin {
	let shell: Set<string> | undefined;
	function isInAppShell(id: string, context: Rolldown.ChunkingContext): boolean {
		shell ??= collectAppShell(context);
		return shell.has(id);
	}

	return {
		name: 'spoolman:bundle-app-shell',
		apply: 'build',
		buildStart() {
			if (this.environment.name === 'client') shell = undefined;
		},
		configEnvironment(name) {
			if (name !== 'client') return;
			return {
				build: {
					rolldownOptions: {
						output: {
							codeSplitting: {
								groups: [
									{
										// Split off the shared Svelte runtime before the rest of the shell.
										priority: 1,
										debugName: 'app-shell-runtime',
										name(id, context) {
											return id.includes('/node_modules/svelte/') && isInAppShell(id, context)
												? 'app-shell-runtime'
												: null;
										}
									},
									{
										debugName: 'app-shell',
										name(id, context) {
											return isInAppShell(id, context) ? 'app-shell' : null;
										}
									}
								]
							}
						}
					}
				}
			};
		}
	};
}

export default defineConfig({
	plugins: [
		sveltekit(),
		bundleAppShell(),
		paraglideVitePlugin({
			project: './project.inlang',
			outdir: './src/lib/paraglide',
			strategy: ['localStorage', 'preferredLanguage', 'baseLocale']
		}),
		// Spoolman NG fork addition. This fork's own pages keep their strings in a second
		// inlang project so nothing of ours lands in ./locales, which upstream's Weblate
		// rewrites and `git subtree pull` would then conflict on. Same strategy list as
		// above on purpose: both runtimes read the PARAGLIDE_LOCALE localStorage key, so
		// the language picker in settings switches this fork's pages too.
		paraglideVitePlugin({
			project: './project-ng.inlang',
			outdir: './src/lib/paraglide-ng',
			strategy: ['localStorage', 'preferredLanguage', 'baseLocale']
		})
	],
	server: { port: 5174 },
	test: {
		// Unit tests only. The Playwright a11y audit lives in e2e/ and is run by
		// `npm run audit:a11y`; including it here would make vitest try to execute it.
		include: ['src/**/*.test.ts'],
		environment: 'node',
		// Spoolman NG fork addition. A case that resets the module registry and re-imports a
		// module pays that module graph's transform inside its own budget, and on a busy runner
		// one such case in src/lib/library/params.test.ts has needed more than the 5 s default.
		// The headroom changes nothing for a test that finishes; it only stops a slow machine
		// reading as a failing test.
		testTimeout: 20000
	}
});
