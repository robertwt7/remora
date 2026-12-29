// Asks every service in the catalog with a key that can't work. A good entry says 401 or 403:
// the address exists and reads the credential from where we put it. An MCP server with a sign-in
// page has to let a program it has never seen register. Run by hand; it needs the web.
import { discoverOAuthServerInfo } from '@modelcontextprotocol/client';
import { CATALOG } from '../src/catalog.ts';
import { addAuth } from '../src/http.ts';

const rows = await Promise.all(
  Object.entries(CATALOG).flatMap(([id, entry]) => {
    const jobs: Promise<string>[] = [];
    if (entry.api) {
      const { api } = entry;
      jobs.push(
        (async () => {
          const url = new URL(api.check ?? '/', api.base);
          const headers = new Headers({ 'user-agent': 'remora-check', ...api.headers });
          addAuth(api.auth, { token: 'not-a-real-key', user: 'nobody' }, headers, url);
          const reply = await fetch(url, {
            headers,
            redirect: 'manual',
            signal: AbortSignal.timeout(20_000),
          });
          const text = (await reply.text()).replace(/\s+/g, ' ').slice(0, 90);
          const good =
            [401, 403].includes(reply.status) || /invalid_auth|API key not valid/.test(text);
          return `${good ? 'ok   ' : 'LOOK '} api ${id} ${reply.status} ${good ? '' : text}`;
        })().catch((error: Error) => `LOOK  api ${id} ${error.message}`),
      );
    }
    if (entry.mcp?.url && !entry.mcp.auth) {
      jobs.push(
        discoverOAuthServerInfo(entry.mcp.url)
          .then(({ authorizationServerMetadata: page }) =>
            page?.registration_endpoint
              ? `ok    mcp ${id}`
              : `LOOK  mcp ${id} ${page ? 'new programs cannot register' : 'no sign-in page'}`,
          )
          .catch((error: Error) => `LOOK  mcp ${id} ${error.message}`),
      );
    }
    if (entry.keyPage) {
      jobs.push(
        fetch(entry.keyPage, { redirect: 'follow', signal: AbortSignal.timeout(20_000) })
          .then((r) => `${r.status === 404 ? 'LOOK ' : 'ok   '} page ${id} ${r.status}`)
          .catch((error: Error) => `LOOK  page ${id} ${error.message}`),
      );
    }
    return jobs;
  }),
);
console.log(rows.sort().join('\n'));
