// Read only capability booleans from the exact sandbox origin before app login.
const [port, origin] = process.argv.slice(2);
if (!/^\d{1,5}$/.test(port) || new URL(origin).origin !== origin || !origin.startsWith('https://')) {
  throw new Error('Expected an ADB loopback port and exact HTTPS sandbox origin.');
}
const base = `127.0.0.1:${port}`;
const expression = `(async () => {
  const ctor = globalThis.PublicKeyCredential;
  const response = await fetch('/api/v1/auth/status', {credentials: 'omit', redirect: 'error'});
  const status = await response.json();
  return {
    origin: location.origin,
    secureContext: isSecureContext,
    reactNativeBridge: 'ReactNativeWebView' in window,
    androidUserAgent: /android/i.test(navigator.userAgent),
    webviewEngine: navigator.userAgent.match(/Chrome\\/[0-9.]+/)?.[0] ?? null,
    credentialCreate: typeof navigator.credentials?.create === 'function',
    credentialGet: typeof navigator.credentials?.get === 'function',
    publicKeyCredential: typeof ctor === 'function',
    parseCreationOptions: typeof ctor?.parseCreationOptionsFromJSON === 'function',
    parseRequestOptions: typeof ctor?.parseRequestOptionsFromJSON === 'function',
    credentialToJSON: typeof ctor?.prototype?.toJSON === 'function',
    authStatusCode: response.status,
    serverPasskeysEnabled: status.passkeys_enabled === true,
    advertisedAndroidOrigin: status.android_passkeys_origin ?? null
  };
})()`;

const response = await fetch(`http://${base}/json/list`, {signal: AbortSignal.timeout(5000)});
if (!response.ok) throw new Error('The disposable WebView did not return a DevTools page list.');
const pages = (await response.json()).filter(page =>
  page.type === 'page' && typeof page.url === 'string' && new URL(page.url).origin === origin
);
if (pages.length !== 1) throw new Error('Expected one attached WebView at the exact sandbox origin.');
const path = new URL(pages[0].webSocketDebuggerUrl).pathname;
if (!path.startsWith('/devtools/page/')) throw new Error('Unexpected WebView debug endpoint.');

const ws = new WebSocket(`ws://${base}${path}`);
try {
  const capabilities = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('WebView capability read timed out.')), 10000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate', params: {expression, awaitPromise: true, returnByValue: true}
    })), {once: true});
    ws.addEventListener('error', () => {
      clearTimeout(deadline);
      reject(new Error('Local DevTools socket failed.'));
    }, {once: true});
    ws.addEventListener('message', ({data}) => {
      const message = JSON.parse(data);
      if (message.id !== 1) return;
      clearTimeout(deadline);
      if (message.error || message.result?.exceptionDetails) {
        reject(new Error('The WebView could not evaluate the capability probe.'));
      } else {
        resolve(message.result.result.value);
      }
    });
  });
  console.log(JSON.stringify(capabilities));
} finally {
  ws.close();
}
