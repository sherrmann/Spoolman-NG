import { postJson } from '$lib/api/http';

export interface Passkey {
	id: string;
	label: string;
	created: string;
	last_used: string | null;
}

interface Ceremony<T> {
	ceremony_id: string;
	publicKey: T;
}

const path = '/auth/webauthn';

export function canUsePasskeys(): boolean {
	// The Android companion runs WebAuthn in FOR_APP mode, which reports its APK's
	// signing origin. Built-in accounts accept the site's web origin.
	if (
		typeof window === 'undefined' ||
		('ReactNativeWebView' in window && /android/i.test(navigator.userAgent))
	)
		return false;
	return (
		globalThis.isSecureContext &&
		(location.hostname === 'localhost' ||
			(location.protocol === 'https:' &&
				!/^[\d.]+$/.test(location.hostname) &&
				!location.hostname.includes(':'))) &&
		typeof navigator.credentials?.create === 'function' &&
		typeof navigator.credentials?.get === 'function' &&
		typeof PublicKeyCredential !== 'undefined' &&
		typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function' &&
		typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function' &&
		typeof PublicKeyCredential.prototype.toJSON === 'function'
	);
}

export const credentialsPath = path + '/credentials';

export async function registerPasskey(label: string): Promise<void> {
	const options = await postJson<Ceremony<PublicKeyCredentialCreationOptionsJSON>>(
		path + '/register/begin',
		undefined
	);
	const credential = await navigator.credentials.create({
		publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey)
	});
	if (!(credential instanceof PublicKeyCredential))
		throw new DOMException('No credential returned.', 'NotAllowedError');
	await postJson(path + '/register/complete', {
		ceremony_id: options.ceremony_id,
		credential: credential.toJSON(),
		label
	});
}

export async function authenticatePasskey(
	post: <T>(path: string, body?: unknown) => Promise<T>
): Promise<{ access_token: string }> {
	const options = await post<Ceremony<PublicKeyCredentialRequestOptionsJSON>>(path + '/login/begin');
	const credential = await navigator.credentials.get({
		publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey)
	});
	if (!(credential instanceof PublicKeyCredential))
		throw new DOMException('No credential returned.', 'NotAllowedError');
	return post(path + '/login/complete', {
		ceremony_id: options.ceremony_id,
		credential: credential.toJSON()
	});
}
