import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OAuthEntry } from './catalog.ts';
import { fetchOutside } from './outside.ts';
import type { OAuthSecret } from './types.ts';
import { RemoraError } from './types.ts';
import { sameText } from './crypto.ts';

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (title: string, text: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Remora</title>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;
background:#07171f;color:#e9f3f0;font:18px/1.5 system-ui,sans-serif;padding:24px}
h1{font-size:34px;margin:0 0 8px;color:#d4ff4f}p{margin:0;max-width:32em}</style>
<h1>${escape(title)}</h1><p>${escape(text)}</p></html>`;

export interface Callback {
  redirectUri: string;
  state: string;
  /** Resolves with the whole answer, after its state was checked. */
  answer: Promise<URLSearchParams>;
  close(): void;
}

/** Waits on this computer for the browser to come back from a sign-in page. */
export async function waitForCallback(timeoutMs = 10 * 60_000): Promise<Callback> {
  const state = randomBytes(24).toString('base64url');
  const { promise, resolve, reject } = Promise.withResolvers<URLSearchParams>();
  // Nobody may be listening yet when it fails.
  promise.catch(() => {});
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const say = (status: number, title: string, text: string) => {
      response.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      });
      response.end(page(title, text));
    };
    if (url.pathname !== '/callback') return say(404, 'Nothing here', '');
    if (!sameText(url.searchParams.get('state') ?? '', state)) {
      return say(
        400,
        'This is not the sign-in we started',
        'Go back to the terminal and try again.',
      );
    }
    const problem = url.searchParams.get('error');
    if (problem) {
      const why = url.searchParams.get('error_description') ?? problem;
      say(200, 'Not signed in', why);
      reject(new RemoraError('NEEDS_LOGIN', `The sign-in page said: ${why.slice(0, 300)}`));
    } else {
      say(200, 'Signed in', 'You can close this tab and go back to the terminal.');
      resolve(url.searchParams);
    }
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const timer = setTimeout(() => {
    reject(new RemoraError('NEEDS_LOGIN', 'Nobody finished the sign-in within 10 minutes.'));
  }, timeoutMs);
  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeIdleConnections();
    reject(new RemoraError('NEEDS_LOGIN', 'The sign-in was called off.'));
  };
  promise.finally(() => clearTimeout(timer)).catch(() => {});
  const port = (server.address() as AddressInfo).port;
  return { redirectUri: `http://127.0.0.1:${port}/callback`, state, answer: promise, close };
}

interface TokenReply {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
  interval?: number;
}

async function askForToken(
  tokenUrl: string,
  form: Record<string, string>,
): Promise<TokenReply & { status: number }> {
  let response: Response;
  try {
    response = await fetchOutside(tokenUrl, {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: new URLSearchParams(form),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new RemoraError('ERROR', `Couldn't reach ${new URL(tokenUrl).host}.`);
  }
  const reply = (await response.json().catch(() => ({}))) as TokenReply;
  return { ...reply, status: response.status };
}

function toSecret(reply: TokenReply, client: Client, tokenUrl: string, old?: OAuthSecret) {
  const secret: OAuthSecret = {
    access: reply.access_token!,
    tokenUrl,
    clientId: client.id,
  };
  if (client.secret) secret.clientSecret = client.secret;
  const refresh = reply.refresh_token ?? old?.refresh;
  if (refresh) secret.refresh = refresh;
  const scope = reply.scope ?? old?.scope;
  if (scope) secret.scope = scope;
  if (reply.expires_in) secret.expiresAt = Date.now() + reply.expires_in * 1000;
  return secret;
}

export interface Client {
  id: string;
  secret?: string;
}

const withSecret = (client: Client): Record<string, string> =>
  client.secret ? { client_id: client.id, client_secret: client.secret } : { client_id: client.id };

/** The usual sign-in: a page in the browser, and an answer that comes back to this computer. */
export async function signInWithBrowser(
  entry: OAuthEntry,
  client: Client,
  scope: string | undefined,
  show: (url: string) => void,
): Promise<OAuthSecret> {
  const callback = await waitForCallback();
  try {
    const verifier = randomBytes(48).toString('base64url');
    const url = new URL(entry.authorize!);
    const wanted = scope ?? entry.scope;
    const query: Record<string, string> = {
      response_type: 'code',
      client_id: client.id,
      redirect_uri: callback.redirectUri,
      state: callback.state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...(wanted ? { scope: wanted } : {}),
      ...entry.extra,
    };
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    show(url.href);
    const code = (await callback.answer).get('code');
    if (!code) throw new RemoraError('NEEDS_LOGIN', 'The sign-in page sent no code.');
    const reply = await askForToken(entry.token, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: callback.redirectUri,
      code_verifier: verifier,
      ...withSecret(client),
    });
    if (!reply.access_token) throw refused(reply);
    return toSecret(reply, client, entry.token);
  } finally {
    callback.close();
  }
}

const refused = (reply: TokenReply & { status: number }) =>
  new RemoraError(
    'NEEDS_LOGIN',
    `No token was given: ${reply.error_description ?? reply.error ?? `HTTP ${reply.status}`}`,
  );

/** For a computer without a browser: a short code that's typed in somewhere else. */
export async function signInWithCode(
  entry: OAuthEntry,
  client: Client,
  scope: string | undefined,
  show: (url: string, code: string) => void,
  signal: AbortSignal,
): Promise<OAuthSecret> {
  const wanted = scope ?? entry.scope;
  const started = (await askForToken(entry.device!, {
    client_id: client.id,
    ...(wanted ? { scope: wanted } : {}),
  })) as TokenReply & {
    status: number;
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
  };
  if (!started.device_code || !started.user_code || !started.verification_uri)
    throw refused(started);
  show(started.verification_uri, started.user_code);
  const until = Date.now() + Math.min(started.expires_in ?? 900, 900) * 1000;
  let interval = Math.max(started.interval ?? 5, 1);
  while (Date.now() < until) {
    await new Promise((done) => setTimeout(done, interval * 1000));
    if (signal.aborted) throw new RemoraError('NEEDS_LOGIN', 'The sign-in was called off.');
    const reply = await askForToken(entry.token, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: started.device_code,
      ...withSecret(client),
    });
    if (reply.access_token) return toSecret(reply, client, entry.token);
    if (reply.error === 'slow_down') interval += 5;
    else if (reply.error !== 'authorization_pending') throw refused(reply);
  }
  throw new RemoraError('NEEDS_LOGIN', 'The code ran out before anybody used it.');
}

/** A new access token, or nothing when the person has to sign in again. */
export async function refresh(old: OAuthSecret): Promise<OAuthSecret | undefined> {
  if (!old.refresh) return undefined;
  const client: Client = { id: old.clientId };
  if (old.clientSecret) client.secret = old.clientSecret;
  const reply = await askForToken(old.tokenUrl, {
    grant_type: 'refresh_token',
    refresh_token: old.refresh,
    ...withSecret(client),
  });
  if (reply.access_token) return toSecret(reply, client, old.tokenUrl, old);
  if (reply.status >= 500 || reply.status === 429) {
    throw new RemoraError('ERROR', `${new URL(old.tokenUrl).host} has a problem. Try again soon.`);
  }
  return undefined;
}
