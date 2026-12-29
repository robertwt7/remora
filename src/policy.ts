import type { ApiConfig, Decision, Permissions } from './types.ts';

/** `*` stands for anything within a part of a path, `**` for anything at all. */
export function matches(pattern: string, subject: string): boolean {
  const source = pattern
    .split(/(\*\*|\*)/)
    .map((part) =>
      part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('');
  return new RegExp(`^${source}$`, 's').test(subject);
}

/**
 * A `never` always wins, then the newest rule that matches, then the setting.
 * `strict` is for a subject that can be read in two ways: rules that loosen don't apply to it.
 */
export function decide(
  permissions: Permissions,
  subjects: string[],
  reads: boolean,
  strict = false,
): Decision {
  const hits = permissions.rules.filter((rule) => subjects.some((s) => matches(rule.pattern, s)));
  if (hits.some((rule) => rule.effect === 'never')) return 'never';
  const usual = reads ? permissions.read : permissions.write;
  const newest = hits.at(-1);
  if (!newest) return usual;
  if (strict && newest.effect === 'allow') return usual;
  return newest.effect;
}

export interface ApiSubject {
  subjects: string[];
  reads: boolean;
  strict: boolean;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** What a request is to the rules. `body` is only needed for GraphQL. */
export function describeRequest(
  api: ApiConfig,
  method: string,
  url: URL,
  body: Uint8Array | undefined,
): ApiSubject {
  const upper = method.toUpperCase();
  const path = url.pathname;
  const subjects = [`${upper} ${path}`];
  // "/a%2Fb" may mean "/a/b" to the server. Check both, and let neither loosen anything.
  const strict = /%(2f|5c|2e|25|00)|\/\//i.test(path);
  if (strict) {
    try {
      subjects.push(`${upper} ${decodeURIComponent(path).replace(/[\\/]+/g, '/')}`);
    } catch {
      // Not valid encoding. The raw path is all there is.
    }
  }
  const listed = (api.reads ?? []).some((pattern) => matches(pattern, subjects[0]!));
  let reads = listed || (READ_METHODS.has(upper) && !api.onlyListedReads);
  if (api.graphql && path === api.graphql) reads = graphqlReads(url, body);
  return { subjects, reads: reads && !(strict && api.onlyListedReads), strict };
}

/** True only when every operation is plainly a query. */
export function graphqlReads(url: URL, body: Uint8Array | undefined): boolean {
  const documents: unknown[] = url.searchParams.getAll('query');
  if (body && body.length > 0) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(body).toString('utf8'));
      for (const one of Array.isArray(parsed) ? parsed : [parsed]) {
        documents.push((one as { query?: unknown } | null)?.query);
      }
    } catch {
      return false;
    }
  }
  return documents.length > 0 && documents.every((d) => typeof d === 'string' && isQuery(d));
}

function isQuery(document: string): boolean {
  const bare = document
    .replace(/"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n\r])*"|#[^\n\r]*/g, (found) =>
      found.startsWith('#') ? '' : '""',
    )
    .trim();
  let depth = 0;
  let operations = 0;
  // Words outside every bracket are what each definition starts with.
  for (const [token] of bare.matchAll(/[{}()[\]]|[A-Za-z_]\w*/g)) {
    if ('{(['.includes(token)) {
      if (token === '{' && depth === 0) operations += 1;
      depth += 1;
    } else if ('})]'.includes(token)) {
      depth -= 1;
      if (depth < 0) return false;
    } else if (depth === 0 && (token === 'mutation' || token === 'subscription')) {
      return false;
    }
  }
  return depth === 0 && operations > 0;
}
