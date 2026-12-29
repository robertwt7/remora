import { fetchOutside } from './outside.ts';
import type { ApiConfig, Auth, Service } from './types.ts';
import { RemoraError } from './types.ts';

export const MAX_BODY = 32 * 1024 * 1024;

export interface Credential {
  token: string;
  user?: string;
}

const fill = (template: string, { token, user }: Credential) =>
  // A function, because a key may hold "$&", which means something in a replacement.
  template.replace(/\{(token|user)\}/g, (_, name) => (name === 'token' ? token : (user ?? '')));

export function addAuth(auth: Auth, credential: Credential, headers: Headers, url: URL): void {
  if (auth.type === 'query') {
    url.searchParams.set(auth.name, credential.token);
  } else if (auth.type === 'basic') {
    const pair = `${fill(auth.user, credential)}:${fill(auth.pass, credential)}`;
    headers.set('authorization', `Basic ${Buffer.from(pair).toString('base64')}`);
  } else {
    headers.set(auth.name, fill(auth.value, credential));
  }
}

/** Every way a credential is written on the wire, so that an echo of it can be removed. */
export function spellings(auth: Auth, credential: Credential): string[] {
  const headers = new Headers();
  addAuth(auth, credential, headers, new URL('https://x.invalid'));
  const sent = [...headers.values()].map((value) => value.split(' ').at(-1)!);
  return [...new Set([credential.token, encodeURIComponent(credential.token), ...sent])].filter(
    (text) => text.length >= 8,
  );
}

export function redact(body: Buffer, secrets: string[]): Buffer {
  let out = body;
  for (const secret of secrets) {
    if (!out.includes(secret)) continue;
    // latin1 keeps every byte as it is, so this is safe for anything that isn't text too.
    const needle = Buffer.from(secret).toString('latin1');
    out = Buffer.from(out.toString('latin1').replaceAll(needle, '[removed by remora]'), 'latin1');
  }
  return out;
}

const NEVER_FROM_AGENT = new Set([
  'authorization',
  'proxy-authorization',
  'proxy-connection',
  'cookie',
  'host',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'transfer-encoding',
  'content-length',
  'expect',
  // A server may take these for the real method or path, which would slip past the rules.
  'x-http-method',
  'x-http-method-override',
  'x-method-override',
  'x-original-url',
  'x-rewrite-url',
]);

/** Headers an agent may set. The credential's own header isn't one of them. */
export function cleanHeaders(
  given: Iterable<readonly [string, string]>,
  api: ApiConfig,
  auth: Auth,
): Headers {
  const headers = new Headers(api.headers);
  const own = auth.type === 'header' ? auth.name.toLowerCase() : undefined;
  for (const [name, value] of given) {
    const lower = name.toLowerCase();
    if (NEVER_FROM_AGENT.has(lower) || lower === own) continue;
    headers.set(name, value);
  }
  return headers;
}

/** Turns what the agent asked for into an address that belongs to this connection, or refuses. */
export function apiUrl(service: Service, target: string, query: [string, string][] = []): URL {
  const api = service.api!;
  let url: URL;
  try {
    if (/^https?:\/\//i.test(target)) {
      url = new URL(target);
    } else {
      // Joined as text, so "//evil.com" stays a path and never becomes a host.
      url = new URL(new URL(api.base).origin + (target.startsWith('/') ? '' : '/') + target);
    }
  } catch {
    throw new RemoraError('USAGE', `This isn't an address: ${target}`);
  }
  const base = new URL(api.base);
  const known = api.hosts.some((one) => one.host === url.host);
  if (!known || url.username || url.password || url.protocol !== base.protocol) {
    const hosts = api.hosts.map((one) => one.host).join(', ');
    throw new RemoraError('REFUSED', `${service.id} is only for ${hosts}, not ${url.host}.`);
  }
  url.hash = '';
  for (const [name, value] of query) url.searchParams.append(name, value);
  return url;
}

export const authFor = (api: ApiConfig, host: string): Auth =>
  api.hosts.find((one) => one.host === host)?.auth ?? api.auth;

export interface ApiReply {
  status: number;
  headers: [string, string][];
  body: Buffer;
}

export async function readBody(response: Response, limit = MAX_BODY): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) {
      throw new RemoraError('ERROR', `The answer is over ${limit / 1024 / 1024} MB.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Sends one request with the credential on it. Follows redirects only within the same host. */
export async function sendApi(
  api: ApiConfig,
  credential: Credential,
  method: string,
  url: URL,
  headers: Headers,
  body: Buffer | undefined,
): Promise<ApiReply> {
  let target = new URL(url);
  for (let hop = 0; ; hop += 1) {
    const auth = authFor(api, target.host);
    const sent = new Headers(headers);
    const address = new URL(target);
    addAuth(auth, credential, sent, address);
    if (!sent.has('user-agent')) sent.set('user-agent', 'remora');
    let response: Response;
    try {
      response = await fetchOutside(address, {
        method,
        headers: sent,
        body: body && body.length > 0 ? new Uint8Array(body) : null,
        redirect: 'manual',
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      const cause = (error as Error).cause as Error | undefined;
      const why = redact(Buffer.from((cause ?? (error as Error)).message), [credential.token]);
      throw new RemoraError('ERROR', `Couldn't reach ${target.host}: ${why.toString()}`);
    }
    const next = response.headers.get('location');
    if (next && [301, 302, 303, 307, 308].includes(response.status) && hop < 5) {
      const to = new URL(next, target);
      if (
        to.host === target.host &&
        to.protocol === target.protocol &&
        /^(GET|HEAD)$/.test(method)
      ) {
        await response.body?.cancel();
        target = to;
        continue;
      }
    }
    const secrets = spellings(auth, credential);
    const clean = (text: string) => redact(Buffer.from(text), secrets).toString();
    return {
      status: response.status,
      headers: [...response.headers]
        .filter(([name]) => !['set-cookie', 'content-encoding', 'content-length'].includes(name))
        .map(([name, value]) => [name, clean(value)]),
      body: redact(await readBody(response), secrets),
    };
  }
}
