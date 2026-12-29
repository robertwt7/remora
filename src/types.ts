/** What may happen to a request: it goes out, a person is asked, or it's refused. */
export type Decision = 'allow' | 'ask' | 'never';
export type Kind = 'api' | 'mcp' | 'web';

export interface Rule {
  effect: Decision;
  /** `POST /repos/*` for an API, a tool's name for MCP, an action such as `click` for the web. */
  pattern: string;
}

export interface Permissions {
  read: Decision;
  write: Decision;
  rules: Rule[];
}

/** How a credential is put on a request. `{token}` and `{user}` are filled in by the daemon. */
export type Auth =
  | { type: 'header'; name: string; value: string }
  | { type: 'basic'; user: string; pass: string }
  | { type: 'query'; name: string };

export interface ApiHost {
  host: string;
  /** Only when it differs from the connection's own. */
  auth?: Auth;
}

export interface ApiConfig {
  /** Where paths without a host go. */
  base: string;
  hosts: ApiHost[];
  auth: Auth;
  /** Sent with every request, for example a version. */
  headers?: Record<string, string>;
  /** Path of a GraphQL endpoint, whose queries count as reading. */
  graphql?: string;
  /** `METHOD /path` patterns that read although they aren't GET. */
  reads?: string[];
  /** For services that change things through GET: only `reads` count as reading. */
  onlyListedReads?: boolean;
  /** Variables that tools look for. `remora run` sets them to a placeholder. */
  env?: string[];
  /** A call that works only with a good credential. */
  check?: string;
  /** Where to sign in, for an API that isn't in the catalog. */
  oauth?: { authorize?: string; device?: string; token: string };
}

export interface McpConfig {
  url?: string;
  /** For a server that authenticates with a key instead of OAuth. */
  auth?: Auth;
  command?: string;
  args?: string[];
  /** The variable a local server reads its key from. */
  env?: string;
}

export interface WebConfig {
  start: string;
  /** Hosts the agent may visit, with their subdomains. */
  hosts: string[];
  /** Hosts the site loaded while the person signed in. Pages may use them, the agent can't visit them. */
  loads: string[];
  /** A page that only opens when signed in. */
  check?: string;
  headless: boolean;
}

export interface OAuthSecret {
  access: string;
  refresh?: string;
  expiresAt?: number;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scope?: string;
}

export interface Secret {
  token?: string;
  user?: string;
  oauth?: OAuthSecret;
  /** What the MCP library needs to keep: registration, tokens, where to refresh. */
  mcp?: Record<string, unknown>;
}

export interface Service {
  id: string;
  kind: Kind;
  label: string;
  permissions: Permissions;
  api?: ApiConfig;
  mcp?: McpConfig;
  web?: WebConfig;
  secret: Secret;
  createdAt: number;
  /** The last time it was seen to work, and whether it did. */
  checkedAt?: number;
  state: 'ok' | 'needs_login' | 'unsure';
}

export interface Agent {
  id: string;
  tokenHash: string;
  /** Connections it may use. All of them when missing. */
  only?: string[];
  expiresAt?: number;
  createdAt: number;
}

export interface Settings {
  requireAgent: boolean;
  /** Locks after this long without use. 0 never locks. */
  lockAfterMs: number;
}

export interface LogEvent {
  at: number;
  agent: string;
  service: string;
  action: string;
  result: string;
}

/** Everything that can go wrong in a way an agent or a person should act on. */
export type Problem =
  | 'ERROR'
  | 'USAGE'
  | 'LOCKED'
  | 'NEEDS_LOGIN'
  | 'REFUSED'
  | 'WAITING'
  | 'BLOCKED';

export const EXIT: Record<Problem, number> = {
  ERROR: 1,
  USAGE: 2,
  LOCKED: 3,
  NEEDS_LOGIN: 4,
  REFUSED: 5,
  WAITING: 6,
  BLOCKED: 7,
};

export class RemoraError extends Error {
  readonly problem: Problem;
  constructor(problem: Problem, message: string) {
    super(message);
    this.problem = problem;
  }
}

export const DEFAULT_PERMISSIONS: Permissions = { read: 'allow', write: 'ask', rules: [] };
export const DEFAULT_SETTINGS: Settings = { requireAgent: false, lockAfterMs: 12 * 3600_000 };
