# Remora: the design

A remora is the fish that rides along with a shark. An agent rides along on your login: it goes where you may go, and never holds the key.

**In one line:** sign in once to an API, an MCP server or a website, and any AI agent on your computer can use that connection, within rules you set, without seeing the credential.

## Who it's for

Anyone who runs a coding agent or another AI agent on their own computer: Claude Code, Codex, Cursor, or a script. One person per vault.

## What it must do

1. **One command signs in to anything.** `remora login github`, `remora login linear`, `remora login someshop.com`.
2. **The agent never gets the credential.** Not in output, not in its environment, not in a file it's told about.
3. **The same rules everywhere.** Reading is allowed and changing something asks you, for an API, an MCP tool and a web page alike.
4. **Clear answers.** `LOCKED`, `NEEDS_LOGIN`, `WAITING`, `REFUSED`, `BLOCKED`: each with its own exit code and the one thing to do next.
5. **A record** of what each agent did.

## What it must not do

- Disguise the browser, solve a CAPTCHA or imitate a person. When a site wants a person, the person gets the window.
- Send a credential or a cookie to any server but the one it belongs to. No cloud, no tracking, no update check.
- Promise more than it does. An agent that runs as you on your own computer is never fully contained, and the documents say so.

## Three kinds of connection

| Kind    | How you sign in                               | How the agent uses it                                                                                  |
| ------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **API** | Paste a key, or OAuth with your own client id | `remora call github /user`, or `remora run -- gh pr list`                                              |
| **MCP** | OAuth in your browser, or a key               | `remora tools linear`, `remora use linear list_issues`, or as one MCP server that holds all the others |
| **Web** | By hand, in a real Chrome window              | `remora web open someshop /orders`, then `read`, `snapshot`, `click`                                   |

A website's cookies stay in a Chrome profile of its own, on this computer. They are never copied out, because some sites tie a login to the device, and because a copied cookie is a copied login.

## The parts

```
person ─ remora login, approve ─┐
agent ── remora call, run, web ─┼─ local socket ─ daemon ─┬─ vault (SQLite, encrypted)
agent ── remora mcp ────────────┘                         ├─ API and MCP servers
                                                          └─ Chrome ─ fence ─ the site
```

- **CLI:** short-lived, holds nothing.
- **Daemon:** one background process per person. The only one that opens the vault. It adds credentials on the way out.
- **Socket:** in a folder only you can open. A named pipe on Windows, where anyone could take its name. So the daemon first proves that it can read a file only you can open.
- **Vault:** see below.
- **Fence:** a local proxy that the browser is started with. It knows which hosts a site needs, and refuses the rest.

## The database

SQLite, through the module built into Node, so there is nothing to install and nothing to compile. One file.

Three tables: `meta`, `sealed` and `events`. Everything that matters is in `sealed`: each connection is one encrypted record with its credential, **its address and its rules together**. If the address were readable and writable, a program could point "github" at its own server and be handed the key. Sealed together, a changed record doesn't open.

- Records: AES-256-GCM with a random data key. The record's name is part of what is authenticated, so two can't be swapped.
- The data key is wrapped by a key made from the passphrase with scrypt (N = 2^17, r = 8, p = 1).
- Without a passphrase, for a server or CI, the wrapping key is a file that only you can read. That is weaker, and setup says so.
- `events` isn't encrypted and holds no contents: time, agent, connection, action, result.

Postgres is for a web app, if there is one later: accounts, teams, shared rules. Browser logins stay on the person's computer whatever happens.

## Rules

Each connection has two settings and a list of exceptions.

|           | Default |
| --------- | ------- |
| **read**  | `allow` |
| **write** | `ask`   |

Each can be `allow`, `ask` or `never`. An exception is a pattern: `remora rule github allow "POST /repos/me/*/issues"`. A `never` always wins. Otherwise the newest match does.

**What counts as reading.** API: `GET` and `HEAD`. GraphQL is read by looking for a mutation. Services that change things through `GET` list their reading calls instead. MCP: a tool whose server marks it read-only. Web: opening, following a link, reading. Anything unsure is a write.

**Asking.** The request waits in the daemon with everything it will do. You answer in `remora approve`: yes, no, or yes for 15 minutes. The agent gets `WAITING` with a number, and `remora wait <number>` brings the result. What you approve is exactly what is sent. On a website, a yes counts only for the element and the page you were shown: if the page changed while you decided, nothing is done.

**Who may answer.** Anything that loosens a rule needs the passphrase, because the agent doesn't know it.

## Agents

An agent may have a name and a token of its own: `remora agents add ci --only github --days 30`. It then sees only those connections, and the record says who did what. `remora agents require on` refuses anything without a token.

## The browser

- The Chrome, Edge, Brave or Chromium that is already installed. Nothing is downloaded or patched.
- Signing in happens in a window with no automation attached.
- One profile per site, so a page that tricks the agent reaches one login.
- The fence learns which hosts a site loads while you sign in. The agent may only go to the site itself.
- Page text is handed over marked as coming from a stranger. What is typed into a password or card field is left out.
- While a person has the window, the agent can't use it.
- A visible window unless you say otherwise. A site that shows a check returns `BLOCKED`, and the window is yours.
- Known rules about automation are shown when you sign in.

## The look

Deep sea at night: ink blue, foam white, and one signal colour, the yellow-green of a deep-sea lamp. The remora itself: a slim fish with the ridged plate on its head that holds on. The plate doubles as a barcode and as a key's teeth. `scripts/draw-logo.ts` draws it into `brand/`: the whole fish, and only the head for small sizes.

The page at sharkware.dev/remora is in the Sharkware repository. There the signal colour is only ever the key, and the plate that holds on.

## Later, not now

A web app, teams, syncing, Windows Hello, other languages. Nothing on the page mentions them.
