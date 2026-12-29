<p align="center"><img src="brand/remora.svg" alt="" width="180"></p>

# Remora

**One login for your AI agents.** Sign in once to an API, an MCP server or a website. Your agents use the connection and never see the key.

```sh
npm install -g remora-cli
```

```sh
remora login github        # a key, kept in an encrypted vault
remora login linear        # an MCP server, through its sign-in page
remora login example.com   # a website, in a browser window

remora skill install       # tells Claude Code, Codex and Cursor how to use it
```

Then ask your agent for something that needs one of them.

## What an agent does with it

```sh
remora status                                        # what may I use?
remora call github /user                             # ask an API
remora run -- gh pr list                             # run a program that needs a key
remora use linear list_issues '{"limit": 5}'         # use an MCP tool
remora web open example.com /orders                  # open a page behind a login
remora web read example.com                          # read it
```

An agent that prefers MCP can use one server for all of it:

```sh
claude mcp add remora -- remora mcp
```

## What you decide

Reading is allowed, and changing something asks you first. Keep this open in a terminal:

```
$ remora approve --watch

#1  claude-code wants to use github  just now
  POST api.github.com/repos/me/site/issues
  {"title": "Broken link"}
  y yes   n no   w yes to all of github for 15 minutes   q later
```

Change that for each connection:

```sh
remora rules github --write never
remora rule github allow "POST /repos/me/*/issues"
remora rule linear never "delete_*"
remora log                                           # what did they do?
```

Give an agent a name and limits, on a server for example:

```sh
remora agents add ci --only github --days 30
```

## How it keeps a key away from an agent

- Keys are in one SQLite file on your computer, encrypted with your passphrase. No command prints one.
- A small background process adds the key to a request on its way out, and only for the service it belongs to.
- `remora run` gives a program a placeholder. The real key replaces it outside the program.
- A website gets a browser profile of its own, which can reach only what the site needs.
- There's no server and no account, and nothing is sent to us.

It can't protect you from everything. [SECURITY.md](SECURITY.md) says what it can't do, and is worth reading before you connect something important.

## Good to know

- It needs Node 22.13 or later. Websites need Chrome, Edge, Brave or Chromium, and a screen to sign in on.
- Tried on Linux with Chrome, and on Windows 11 with Chrome and Edge. Not yet on macOS.
- It doesn't pretend to be a person. When a site shows a check, it hands the window to you.
- In `remora run`, a program has to follow the proxy settings: curl, git over https, Python, Node 22.21 and later, and Go programs on Linux do. WebSockets don't work there yet. The curl that comes with Windows only trusts Windows, so there it needs `--ssl-no-revoke --cacert "%CURL_CA_BUNDLE%"`.
- Behind a company proxy, it uses `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. If the company checks encrypted traffic, `NODE_EXTRA_CA_CERTS` has to point at its certificate. After changing one of these, run `remora stop`. SOCKS proxies don't work.
- On a server or in CI: `remora setup --no-passphrase`, and `echo "$KEY" | remora login github --token-stdin`.

[Services](docs/SERVICES.md): the ones it knows, and how to add your own. [Design](docs/DESIGN.md): how it works, and why.

## Working on it

```sh
corepack enable
make setup
make dev          # a terminal where `remora` is this code, with a practice vault
make check        # types, format, tests
make              # everything else
```

On Windows, without `make`: `yarn`, `yarn check`, `yarn build`.

The tests use pretend services on your own computer. The browser tests need a Chrome and a screen, and are left out without them. Set `REMORA_CHROME` if yours isn't found.

Apache 2.0.
