<p align="center"><img src="brand/remora.svg" alt="" width="180"></p>

# Remora

**One login for your AI agents.** Sign in once to an API, an MCP server or a website. Your agents use the connection and never see the key.

```sh
npm install -g @sharkware/remora
```

```sh
remora login github        # GitHub's API, with a key
remora login linear        # Linear's MCP server, through its sign-in page
remora login example.com   # a website, in a browser window

remora skill install       # tells Claude Code, Codex and Cursor how to use it
```

Then ask your agent for something that needs one of them.

## What you can sign in to

**An app it knows by name.** `github` and `linear` are names from a list inside Remora, with the address of each app and how it wants the key. Your agents don't use the app's website. They use one of these:

- **Its API**, which is what an app offers to programs. You make a key on the app's site, and Remora shows you where.
- **Its MCP server**, which is what an app offers to AI agents. You agree on its sign-in page, and there is no key to copy.

| Your agents use | Apps                                                                                                                                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Its API         | Airtable, Anthropic, Asana, Brave Search, CircleCI, Cloudflare, DigitalOcean, Discord, ElevenLabs, Exa, Figma, Gemini, GitHub, GitLab, Google, Groq, HubSpot, Hugging Face, Intercom, Mistral, Neon, Netlify, OpenAI, OpenRouter, Render, Replicate, Resend, Slack, Stripe, Supabase, Tavily, Todoist, Twilio, Vercel |
| Its MCP server  | Canva, Linear, monday.com, Notion, PayPal, PostHog, Sentry, Webflow                                                                                                                                                                                                                                                   |

Some have both, and `--api` or `--mcp` chooses. [The whole list](docs/SERVICES.md#the-apps-it-knows) says what to type for each. Google is the only one that needs [an OAuth client you make yourself](docs/SERVICES.md#a-sign-in-page).

**Any other API or MCP server**, if you give its address:

```sh
remora login acme --api https://api.acme.com
remora login acme --mcp https://mcp.acme.com/mcp
```

**A website**, by its address. You sign in as you always do, and your agents read and click in that browser. Not every site works this way: some stop programs, and some forbid them. Remora warns you about the ones it knows. When an app has an API or an MCP server, that works better than its website.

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

[Services](docs/SERVICES.md): every app it knows, what to type for it, and how to add your own. [Design](docs/DESIGN.md): how it works, and why.

## Working on it

```sh
corepack enable    # Node 25 and later: npm install -g corepack, first
make setup
make dev          # a terminal where `remora` is this code, with a practice vault
make check        # types, format, tests
make              # everything else
```

On Windows, without `make`: `yarn`, `yarn check`, `yarn build`.

The tests use pretend services on your own computer. The browser tests need a Chrome and a screen, and are left out without them. Set `REMORA_CHROME` if yours isn't found.

Apache 2.0.
