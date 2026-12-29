import {
  auth,
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type OAuthClientProvider,
  type Tool,
} from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { waitForCallback } from './oauth.ts';
import { addAuth } from './http.ts';
import { fetchOutside } from './outside.ts';
import type { Service } from './types.ts';
import { RemoraError } from './types.ts';
import { VERSION } from './version.ts';

const IDLE_MS = 5 * 60_000;

interface Kept {
  client?: Awaited<ReturnType<OAuthClientProvider['clientInformation']>>;
  tokens?: Awaited<ReturnType<OAuthClientProvider['tokens']>>;
  discovery?: unknown;
}

interface SignIn {
  redirectUri: string;
  state: string;
  show: (url: string) => void;
}

/** Keeps what the MCP library learns while signing in, inside the connection's own record. */
class Provider implements OAuthClientProvider {
  readonly #service: Service;
  readonly #save: (service: Service) => void;
  readonly #signIn: SignIn | undefined;
  readonly #scope: string | undefined;
  #verifier = '';
  sdkLogger = {};

  constructor(service: Service, save: (s: Service) => void, signIn?: SignIn, scope?: string) {
    this.#service = service;
    this.#save = save;
    this.#signIn = signIn;
    this.#scope = scope;
  }

  get #kept(): Kept {
    return (this.#service.secret.mcp ??= {}) as Kept;
  }

  get redirectUrl() {
    return this.#signIn?.redirectUri ?? 'http://127.0.0.1/callback';
  }

  get clientMetadata() {
    return {
      client_name: 'Remora',
      client_uri: 'https://sharkware.dev/remora',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(this.#scope ? { scope: this.#scope } : {}),
    };
  }

  state() {
    return this.#signIn?.state ?? '';
  }

  clientInformation() {
    return this.#kept.client;
  }

  saveClientInformation(client: NonNullable<Kept['client']>) {
    this.#kept.client = client;
    this.#save(this.#service);
  }

  tokens() {
    return this.#kept.tokens;
  }

  saveTokens(tokens: NonNullable<Kept['tokens']>) {
    this.#kept.tokens = tokens;
    this.#save(this.#service);
  }

  redirectToAuthorization(url: URL) {
    if (!this.#signIn) throw needsLogin(this.#service);
    this.#signIn.show(url.href);
  }

  saveCodeVerifier(verifier: string) {
    this.#verifier = verifier;
  }

  codeVerifier() {
    return this.#verifier;
  }

  discoveryState() {
    return this.#kept.discovery as never;
  }

  saveDiscoveryState(state: unknown) {
    this.#kept.discovery = state;
    this.#save(this.#service);
  }

  invalidateCredentials(what: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    const kept = this.#kept;
    if (what === 'all' || what === 'client') delete kept.client;
    if (what === 'all' || what === 'tokens') delete kept.tokens;
    if (what === 'all' || what === 'discovery') delete kept.discovery;
    this.#save(this.#service);
  }
}

const needsLogin = (service: Service) =>
  new RemoraError(
    'NEEDS_LOGIN',
    `The login for ${service.id} has expired. Run: remora login ${service.id}`,
  );

interface Connection {
  client: Client;
  tools?: { at: number; list: Tool[] };
  timer?: NodeJS.Timeout;
}

/** Connections to MCP servers. They stay open for a few minutes, because starting one is slow. */
export class McpServers {
  readonly #open = new Map<string, Promise<Connection>>();
  readonly #save: (service: Service) => void;

  constructor(save: (service: Service) => void) {
    this.#save = save;
  }

  #transport(service: Service) {
    const { url, auth: how, command, args, env } = service.mcp!;
    const { token, user } = service.secret;
    if (command) {
      return new StdioClientTransport({
        command,
        args: args ?? [],
        env: { ...getDefaultEnvironment(), ...(env && token ? { [env]: token } : {}) },
        stderr: 'ignore',
      });
    }
    const address = new URL(url!);
    if (how && token) {
      const headers = new Headers();
      addAuth(how, user ? { token, user } : { token }, headers, address);
      return new StreamableHTTPClientTransport(address, {
        fetch: fetchOutside,
        requestInit: { headers: Object.fromEntries(headers) },
        redirectPolicy: 'same-origin',
      });
    }
    return new StreamableHTTPClientTransport(address, {
      fetch: fetchOutside,
      redirectPolicy: 'same-origin',
      // A server that never asked for a login has nothing saved, and needs no provider.
      ...(service.secret.mcp ? { authProvider: new Provider(service, this.#save) } : {}),
    });
  }

  async #connect(service: Service): Promise<Connection> {
    const client = new Client(
      { name: 'remora', version: VERSION },
      { capabilities: {}, versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(this.#transport(service), { timeout: 60_000 });
    const connection: Connection = { client };
    client.onclose = () => void this.#open.delete(service.id);
    return connection;
  }

  async #use<T>(service: Service, work: (connection: Connection) => Promise<T>): Promise<T> {
    let pending = this.#open.get(service.id);
    if (!pending) {
      pending = this.#connect(service);
      this.#open.set(service.id, pending);
    }
    try {
      const connection = await pending;
      clearTimeout(connection.timer);
      try {
        return await work(connection);
      } finally {
        clearTimeout(connection.timer);
        connection.timer = setTimeout(() => void this.close(service.id), IDLE_MS);
        connection.timer.unref();
      }
    } catch (error) {
      await this.close(service.id);
      if (error instanceof RemoraError) throw error;
      const status = (error as { status?: number; code?: unknown }).status;
      if (error instanceof UnauthorizedError || status === 401) throw needsLogin(service);
      throw new RemoraError('ERROR', `${service.id}: ${(error as Error).message.slice(0, 500)}`);
    }
  }

  async tools(service: Service): Promise<Tool[]> {
    return this.#use(service, async (connection) => {
      const known = connection.tools;
      if (known && Date.now() - known.at < 60_000) return known.list;
      const list: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await connection.client.listTools(cursor ? { cursor } : {});
        list.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor && list.length < 2000);
      connection.tools = { at: Date.now(), list };
      return list;
    });
  }

  async call(service: Service, name: string, args: Record<string, unknown>) {
    return this.#use(
      service,
      ({ client }) =>
        client.callTool(
          { name, arguments: args },
          { timeout: 5 * 60_000 },
        ) as Promise<CallToolResult>,
    );
  }

  async close(id: string): Promise<void> {
    const pending = this.#open.get(id);
    this.#open.delete(id);
    const connection = await pending?.catch(() => undefined);
    clearTimeout(connection?.timer);
    await connection?.client.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#open.keys()].map((id) => this.close(id)));
  }
}

/** Signs in to an MCP server in the person's browser. Fills in the connection's secret. */
export async function signInToMcp(
  service: Service,
  scope: string | undefined,
  show: (url: string) => void,
): Promise<void> {
  const callback = await waitForCallback();
  try {
    // The address to come back to is new each time, so the registration has to be too.
    service.secret.mcp = {};
    const signIn = { redirectUri: callback.redirectUri, state: callback.state, show };
    const provider = new Provider(service, () => {}, signIn, scope);
    const options = {
      serverUrl: service.mcp!.url!,
      fetchFn: fetchOutside,
      ...(scope ? { scope } : {}),
    };
    let result = await auth(provider, options);
    if (result === 'REDIRECT') {
      const answer = await callback.answer;
      const code = answer.get('code');
      if (!code) throw new RemoraError('NEEDS_LOGIN', 'The sign-in page sent no code.');
      const iss = answer.get('iss');
      result = await auth(provider, {
        ...options,
        authorizationCode: code,
        ...(iss ? { iss } : {}),
      });
    }
    if (result !== 'AUTHORIZED')
      throw new RemoraError('NEEDS_LOGIN', 'The sign-in did not finish.');
  } catch (error) {
    if (error instanceof RemoraError) throw error;
    throw new RemoraError(
      'NEEDS_LOGIN',
      `Couldn't sign in: ${(error as Error).message.slice(0, 400)}`,
    );
  } finally {
    callback.close();
  }
}

/** Whether a server answers without any login. */
export async function isOpen(service: Service): Promise<boolean> {
  const servers = new McpServers(() => {});
  try {
    await servers.tools(service);
    return true;
  } catch {
    return false;
  } finally {
    await servers.closeAll();
  }
}
