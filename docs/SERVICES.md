# Services

`remora list` shows the services Remora knows by name, and whether your agents get the API or the MCP server of each. For any other, give the address yourself.

## A key

`remora login github` shows the page where you make a key, and asks for it. Give the key as few rights as the work needs. A few services want a name as well, and Remora asks for that too.

## A sign-in page

An MCP server with a sign-in page needs nothing else: `remora login linear`.

For an API, services want to know which app is asking, so you need an OAuth client of your own. You make one once:

| Service | Where                                                      | Kind                                   |
| ------- | ---------------------------------------------------------- | -------------------------------------- |
| Google  | console.cloud.google.com, "APIs & Services", "Credentials" | Desktop app. Turn on the APIs you need |
| GitHub  | github.com/settings/developers, "New OAuth App"            | Turn on the device flow                |
| GitLab  | gitlab.com/-/user_settings/applications                    | Not confidential                       |
| Slack   | api.slack.com/apps                                         | A bot token is easier                  |

The callback address is `http://127.0.0.1/callback`. Remora uses a free port, which the rules for desktop apps allow. A service that wants a fixed port can't sign in this way. Use `--device` or a key there.

```sh
remora login google --client-id 1234.apps.googleusercontent.com --scope "https://www.googleapis.com/auth/gmail.readonly"
remora login github --device --client-id Iv1.1234
```

## An API of your own

```sh
remora login acme --api https://api.acme.com --check /me
remora login acme --api https://api.acme.com --header 'X-Api-Key: {token}'
remora login acme --api https://api.acme.com --query-key api_key
remora login acme --api https://api.acme.com --user me@example.com
```

- `--check` is a path that works only with a good key. Remora tries it when you sign in.
- `--graphql /graphql` lets Remora see whether a request reads or changes.
- `--env ACME_KEY,ACME_TOKEN` are the variables that programs look for in `remora run`.

## An MCP server of your own

```sh
remora login acme --mcp https://mcp.acme.com/mcp
remora login acme --mcp https://mcp.acme.com/mcp --key
remora login files --command "npx -y some-mcp-server" --env ITS_KEY
```

## A website

`remora login example.com` opens a window. Sign in as you always do, and close it.

Remora writes down which hosts the site used while you signed in, and lets it use only those afterwards. When a page needs another one, `remora status example.com` shows what was refused, and `remora hosts example.com add <host>` allows it.

Some sites don't allow programs in their terms, and some close accounts over it. Remora says so for the ones it knows. It doesn't disguise itself and doesn't solve checks. When a site wants to see a person, it hands the window to you.

## Adding one to the list

Each service is one entry in `src/catalog.ts`. `yarn check-services` asks every one of them, with a made-up key, whether the entry is still right.
