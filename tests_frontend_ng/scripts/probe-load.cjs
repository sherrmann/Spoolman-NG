// Compare cold loads of production builds, using the same URL, seed data and machine.
// From tests_frontend_ng: npm run probe:load -- http://localhost:8000/ react
const { chromium } = require("@playwright/test");

async function measure(browser, url, client) {
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
	try {
		await context.addCookies([{ name: "spoolman_ui", value: client, url: url.origin }]);
		const page = await context.newPage();
		await page.addInitScript(() => {
			performance.setResourceTimingBufferSize(2000);
			window.loadProbe = { lcp: null, longTasks: [] };
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) window.loadProbe.lcp = entry.startTime;
			}).observe({ type: "largest-contentful-paint", buffered: true });
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) window.loadProbe.longTasks.push(entry.duration);
			}).observe({ type: "longtask", buffered: true });
		});
		const response = await page.goto(url.href, { waitUntil: "networkidle" });
		if (!response?.ok()) throw new Error("Navigation failed with HTTP " + response?.status());
		if (new URL(page.url()).origin !== url.origin) throw new Error("Navigation left the target origin");
		const root = client === "react" ? "#root" : "body[data-sveltekit-preload-data]";
		if (!(await page.locator(root).count())) throw new Error("The server did not serve the requested client");
		return await page.evaluate(() => {
			const [navigation] = performance.getEntriesByType("navigation");
			const resources = performance.getEntriesByType("resource");
			const scripts = resources.filter((entry) => /\.(?:m?js)$/i.test(new URL(entry.name).pathname));
			const { lcp, longTasks } = window.loadProbe;
			if (!scripts.length || lcp === null) throw new Error("No JavaScript resources or LCP were observed");
			return {
				lcpMs: Math.round(lcp),
				domContentLoadedMs: Math.round(navigation.domContentLoadedEventEnd),
				loadMs: Math.round(navigation.loadEventEnd),
				requests: resources.length + 1,
				jsFiles: scripts.length,
				jsEncodedKiB: Math.round(scripts.reduce((total, e) => total + e.encodedBodySize, 0) / 1024),
				jsDecodedKiB: Math.round(scripts.reduce((total, e) => total + e.decodedBodySize, 0) / 1024),
				longTasks: longTasks.length,
				longTaskMs: Math.round(longTasks.reduce((sum, ms) => sum + ms, 0)),
			};
		});
	} finally {
		await context.close();
	}
}

async function main() {
	const [target, client = "react"] = process.argv.slice(2);
	if (!target || !["react", "svelte"].includes(client)) {
		throw new Error("Usage: npm run probe:load -- <production UI URL> [react|svelte]");
	}
	const url = new URL(target);
	const browser = await chromium.launch();
	try {
		console.log("Chromium %s, %s client, %s%s", browser.version(), client, url.origin, url.pathname);
		const samples = [];
		for (let i = 0; i < 5; i++) samples.push(await measure(browser, url, client));
		const median = Object.fromEntries(Object.keys(samples[0]).map((key) => [
			key, samples.map((s) => s[key]).sort((a, b) => a - b)[2],
		]));
		console.table([...samples.map((s, i) => ({ sample: i + 1, ...s })), { sample: "median", ...median }]);
	} finally {
		await browser.close();
	}
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
