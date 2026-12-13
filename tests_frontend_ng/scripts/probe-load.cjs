// Compare cold loads of production builds, using the same URL, seed data and machine.
// From tests_frontend_ng: npm run probe:load -- http://localhost:8000/ react
const { chromium } = require("@playwright/test");

// December cold Home loads used 2017 / 1244 KiB (total / largest) in Classic
// and 912 / 305 KiB in Svelte after scoping translation imports. Use decoded bytes across compression settings.
const homeBudgets = {
	react: { jsDecodedKiB: 2250, largestJsKiB: 1400 },
	svelte: { jsDecodedKiB: 1050, largestJsKiB: 350 },
};

async function measure(browser, url, client, expectedSpools) {
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
	try {
		await context.addCookies([{ name: "spoolman_ui", value: client, url: url.origin }]);
		const page = await context.newPage();
		await page.addInitScript((expectedSpools) => {
			performance.setResourceTimingBufferSize(2000);
			window.loadProbe = { lcp: null, longTasks: [], homeReadyMs: null };
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) window.loadProbe.lcp = entry.startTime;
			}).observe({ type: "largest-contentful-paint", buffered: true });
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) window.loadProbe.longTasks.push(entry.duration);
			}).observe({ type: "longtask", buffered: true });
			if (expectedSpools !== null) {
				const observer = new MutationObserver(() => {
					const figures = document.querySelectorAll(".kpi-grid .kpi-value");
					if (figures.length === 4 && figures[0].textContent.trim() === String(expectedSpools)) {
						window.loadProbe.homeReadyMs = performance.now();
						observer.disconnect();
					}
				});
				observer.observe(document, { childList: true, characterData: true, subtree: true });
			}
		}, expectedSpools);
		const response = await page.goto(url.href, { waitUntil: "networkidle" });
		if (!response?.ok()) throw new Error("Navigation failed with HTTP " + response?.status());
		if (new URL(page.url()).origin !== url.origin) throw new Error("Navigation left the target origin");
		const root = client === "react" ? "#root .ant-layout" : "body[data-sveltekit-preload-data] nav";
		await page.locator(root).first().waitFor({ state: "attached", timeout: 10000 });
		if (expectedSpools !== null) {
			try {
				await page.waitForFunction(() => window.loadProbe.homeReadyMs !== null, undefined, { timeout: 10000 });
			} catch (error) {
				if (error.name !== "TimeoutError") throw error;
				throw new Error(`Home did not render the expected ${expectedSpools} active spools`);
			}
		}
		return await page.evaluate((expectedSpools) => {
			const [navigation] = performance.getEntriesByType("navigation");
			const resources = performance.getEntriesByType("resource");
			const scripts = resources.filter((entry) => /\.(?:m?js)$/i.test(new URL(entry.name).pathname));
			const { lcp, longTasks, homeReadyMs } = window.loadProbe;
			if (!scripts.length || lcp === null) throw new Error("No JavaScript resources or LCP were observed");
			const metrics = {
				lcpMs: Math.round(lcp),
				domContentLoadedMs: Math.round(navigation.domContentLoadedEventEnd),
				loadMs: Math.round(navigation.loadEventEnd),
				requests: resources.length + 1,
				jsFiles: scripts.length,
				largestJsKiB: Math.ceil(Math.max(...scripts.map((e) => e.decodedBodySize)) / 1024),
				jsEncodedKiB: Math.round(scripts.reduce((total, e) => total + e.encodedBodySize, 0) / 1024),
				jsDecodedKiB: Math.ceil(scripts.reduce((total, e) => total + e.decodedBodySize, 0) / 1024),
				longTasks: longTasks.length,
				longTaskMs: Math.round(longTasks.reduce((sum, ms) => sum + ms, 0)),
			};
			if (expectedSpools === null) return metrics;

			const inventory = resources.filter((entry) => {
				const endpoint = new URL(entry.name);
				return endpoint.origin === location.origin && /\/api\/v1\/(spool|stats\/home-spools)\/?$/.test(endpoint.pathname);
			});
			const successful = inventory.filter((entry) => entry.responseStatus >= 200 && entry.responseStatus < 300);
			if (!successful.length || successful.some((entry) => entry.decodedBodySize === 0)) {
				throw new Error("Home did not receive a successful spool inventory response with measurable bytes");
			}
			return {
				...metrics,
				homeReadyMs: Math.round(homeReadyMs),
				spoolRequests: inventory.length,
				spoolEncodedKiB: Number((successful.reduce((total, entry) => total + entry.encodedBodySize, 0) / 1024).toFixed(1)),
				spoolDecodedKiB: Number((successful.reduce((total, entry) => total + entry.decodedBodySize, 0) / 1024).toFixed(1)),
			};
		}, expectedSpools);
	} finally {
		await context.close();
	}
}

async function main() {
	const [target, ...options] = process.argv.slice(2);
	const client = options[0]?.startsWith("--") ? "react" : (options.shift() ?? "react");
	const spoolOptions = options.filter((option) => /^--expect-spools=[1-9][0-9]*$/.test(option));
	const expectedSpools = spoolOptions.length ? Number(spoolOptions[0].slice("--expect-spools=".length)) : null;
	if (!target || !["react", "svelte"].includes(client) ||
		options.some((option) => option !== "--check-budget" && !spoolOptions.includes(option)) ||
		new Set(options).size !== options.length || spoolOptions.length > 1 ||
		(expectedSpools !== null && !Number.isSafeInteger(expectedSpools))) {
		throw new Error("Usage: npm run probe:load -- <production UI URL> [react|svelte] [--check-budget] [--expect-spools=N]");
	}
	const url = new URL(target);
	const browser = await chromium.launch();
	try {
		console.log("Chromium %s, %s client, %s%s", browser.version(), client, url.origin, url.pathname);
		if (expectedSpools !== null) console.log("Expected active spools: %d", expectedSpools);
		const samples = [];
		for (let i = 0; i < 5; i++) samples.push(await measure(browser, url, client, expectedSpools));
		const median = Object.fromEntries(Object.keys(samples[0]).map((key) => [
			key, samples.map((s) => s[key]).sort((a, b) => a - b)[2],
		]));
		console.table([...samples.map((s, i) => ({ sample: i + 1, ...s })), { sample: "median", ...median }]);
		if (options.includes("--check-budget")) {
			for (const [metric, limit] of Object.entries(homeBudgets[client])) {
				const peak = Math.max(...samples.map((sample) => sample[metric]));
				if (peak > limit) throw new Error(client + " Home " + metric + " reached " + peak + " KiB, limit " + limit + " KiB");
			}
		}
	} finally {
		await browser.close();
	}
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
