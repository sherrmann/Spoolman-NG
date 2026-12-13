#!/usr/bin/env node
/** Validate and format the fork messages compiled by Paraglide. */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = new URL('../client_v2/project-ng.inlang/settings.json', import.meta.url);
const directory = fileURLToPath(new URL('../client_v2/locales-ng/', import.meta.url));
const { baseLocale, locales } = JSON.parse(readFileSync(project, 'utf8'));
const schema = 'https://inlang.com/schema/inlang-message-format';

const expected = new Set(locales.map((locale) => `${locale}.json`));
const found = new Set(readdirSync(directory).filter((name) => name.endsWith('.json')));
const missing = [...expected].filter((name) => !found.has(name));
const extra = [...found].filter((name) => !expected.has(name));
if (missing.length > 0) throw new Error(`Missing fork catalogues for ${missing.join(', ')}`);
if (extra.length > 0) throw new Error(`Unexpected fork catalogues ${extra.join(', ')}`);

const catalogues = new Map(
	locales.map((locale) => {
		const path = join(directory, `${locale}.json`);
		const content = readFileSync(path, 'utf8');
		const messages = JSON.parse(content);
		if (messages?.$schema !== schema) throw new Error(`${locale} is missing the inlang message-format schema`);
		return [locale, { path, content, messages }];
	})
);

const base = catalogues.get(baseLocale)?.messages;
if (!base || Object.keys(base).length === 1) throw new Error(`Missing base messages for ${baseLocale}`);

const placeholderPattern = /\{\w+\}/g;
const tokenPattern = /\{\w+\}|<\/?\w+>|<\w+\s*\/>/g;
const pluralSuffix = /_(zero|one|two|few|many|other)$/;

function signature(value, label) {
	if (typeof value !== 'string' || value.trim() === '')
		throw new Error(`${label} must be a nonempty message. Omit untranslated keys to use the fallback.`);
	if (/[{}]/.test(value.replace(placeholderPattern, '')))
		throw new Error(`${label} has an invalid placeholder`);
	return (value.match(tokenPattern) ?? []).map((token) => token.replace(/\s+\/>$/, '/>')).sort().join(' ');
}

for (const [locale, { messages }] of catalogues) {
	for (const [key, value] of Object.entries(messages)) {
		if (key === '$schema') continue;
		const label = `${locale} message ${key}`;
		// Some locales need plural categories absent in the base locale.
		const sourceKey = Object.hasOwn(base, key) ? key : key.replace(pluralSuffix, '_other');
		if (!Object.hasOwn(base, sourceKey)) throw new Error(`${label} has no base message`);
		if (signature(value, label) !== signature(base[sourceKey], `${baseLocale} message ${sourceKey}`))
			throw new Error(`${label} has different placeholders or markup from ${baseLocale} message ${sourceKey}`);
	}
}

for (const { path, content, messages } of catalogues.values()) {
	const formatted = JSON.stringify(messages, null, '\t') + '\n';
	if (formatted !== content.replace(/\r\n/g, '\n')) writeFileSync(path, formatted);
}

console.log(`Validated ${Object.keys(base).length - 1} base messages across ${catalogues.size} fork catalogues.`);
