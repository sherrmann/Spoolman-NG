/*
 * Self-destructing service worker — the upgrade path off the legacy React client.
 *
 * The legacy client registered a vite-plugin-pwa worker at the deploy root.
 * Older versions answer navigations from a precached shell. Current Classic
 * disables navigateFallback but still precaches assets. Answer worker update
 * checks at the same URL so both versions can retire the old registration.
 *
 * Keep this file for as long as anyone might still be upgrading from a version
 * that shipped the legacy PWA. It is deliberately dependency-free and lives in
 * `static/`, which adapter-static copies to the build root, so it is reachable at
 * `sw.js` relative to the deploy base path — the exact URL the old registration
 * polls, base path or not.
 *
 * Covered by tests_frontend_v2/tests/legacy-sw.spec.ts.
 */

self.addEventListener('install', () => {
	// Don't queue up behind the outgoing worker in "waiting" — that state only
	// clears when every tab is closed, which is precisely the user who is stuck.
	self.skipWaiting();
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			// Cache Storage spans the whole origin, including other Spoolman installs.
			// Classic uses Workbox's default precache name with the full scope URL
			// (including its trailing slash) and configures no runtime caching.
			try {
				await caches.delete('workbox-precache-v2-' + self.registration.scope);
			} catch {
				// Storage can be unavailable. Still release the pages to the network.
			}

			await self.registration.unregister();

			// unregister() doesn't touch pages that are already open — they stay
			// controlled, still showing whatever the old worker handed them. Reload
			// them so they come back uncontrolled, straight from the server.
			const windows = await self.clients.matchAll({ type: 'window' });
			await Promise.all(
				windows.map((client) =>
					// navigate() rejects for clients this worker doesn't control; that's a
					// page we can't help anyway, and the registration is already gone.
					Promise.resolve(client.navigate(client.url)).catch(() => {})
				)
			);
		})()
	);
});
