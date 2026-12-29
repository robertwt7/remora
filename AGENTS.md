# Remora

A command, `remora`, that signs in once to APIs, MCP servers and websites, so that any AI agent on the computer can use them without seeing the key. On npm it is `@sharkware/remora`. `README.md` says how to use it.

`skill/SKILL.md` is part of the product: it teaches other people's agents to use Remora. This file is for working on the code.

## Decided

| Question                 | Answer                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Who it's for             | Everyone with an AI agent on their own computer. One person per vault                                        |
| Language                 | TypeScript everywhere, scripts and tests too. Node runs the source by removing the types, without building   |
| Storage                  | One SQLite file, through the module built into Node. Nothing to install or compile                           |
| Browser                  | The Chrome, Edge, Brave or Chromium that is already there, never patched or disguised                        |
| Its web page             | sharkware.dev/remora, in the repository `../sharkware`, under `apps/web/app/remora`                          |
| Name on npm              | `@sharkware/remora`. npm refuses `remora-cli`, as too close to `remark-cli`, and `remora` is somebody else's |
| License                  | Apache 2.0                                                                                                   |
| Later, if the owner asks | A web app for people's logins, on Postgres. Nothing mentions it until then                                   |

## Rules that must hold

- **No command prints a credential**, with or without the passphrase, and no error or log line holds one.
- **A key goes only to the hosts of its own connection**, over https or to this computer. A connection's address, rules and key are sealed in one record, so nobody can point a key somewhere else.
- **Only the daemon opens the vault.** Commands ask it over the socket, after it proved itself.
- **Loosening anything takes the passphrase**: a rule, a yes, a host. An agent doesn't know it.
- **What isn't clearly reading is a write**, and a write asks the person.
- **What was approved is exactly what is sent.** On a website, a yes counts for that element on that page only.
- **Words from outside are marked and cleaned** with `fromStranger` and `plain` in `src/text.ts` before anyone sees them.
- **When a site wants a person, the person gets the window.** Remora never solves a check or acts like a human.
- **Every request to a service leaves through `src/outside.ts`.** It follows the company's proxy, which a bare `fetch` ignores.
- **Nothing is sent to us**: no server, no tracking, no update check.
- **Old vaults keep opening.** People can't get their logins back from anywhere else.
- **The exit codes and what `--json` prints are a contract.** Agents depend on them.

## Good to know

- Source has to run with its types simply removed: no enums, no parameter properties, and imports end in `.ts`.
- The daemon keeps running the code it started with. After a change, `remora stop`, or what you see is the old one.
- By hand, always use `make dev`. A bare `remora` or `node dist/cli.js` opens the person's real vault.
- Chrome saves cookies about every 30 seconds. `SAVE_MS` in `src/web.ts` waits for that when a sign-in ends. It looks like a pointless delay, but logins are lost without it.
- The tests start the real command against pretend services, each in a folder of its own. `test/helpers.ts` has what they share.
- The browser test needs a Chrome and a screen, and skips itself without them. Look for `skipped` before saying it passed. `make` finds Playwright's Chrome when there is no other.
- A socket's path may be about 100 bytes long, so test folders have short names.
- Windows is supported: programs start through `cross-spawn`, and the socket there is a named pipe.

## Checks

`make check` before every commit. Besides that:

| Changed                              | Also                                                                             |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| Dependencies, `files` or the build   | `make pack`                                                                      |
| `src/catalog.ts`                     | `docs/SERVICES.md`, the README and `make check-services`                         |
| Questions or colours in the terminal | Look at them in `make dev`                                                       |
| A command or an option               | `src/help.ts`, `README.md`, and `skill/SKILL.md` if agents use it                |
| What Remora protects, or doesn't     | `SECURITY.md`. It promises no more than the code does                            |
| What it does or where it was tried   | The page in `../sharkware`, which may claim only what the published version does |

Say which systems and browsers something was really tried on. The README has the list.

## Releases

The owner runs these. They publish, so an agent doesn't.

1. `make release VERSION=0.2.0` checks everything, commits the version, tags it and pushes, after asking.
2. GitHub checks the tag on Linux, macOS and Windows, then makes the release with the package attached (`.github/workflows/release.yml`).
3. `make publish` puts it on npm. A version can never be replaced there.

The release notes are the subjects of the commits since the last tag, so write them for the people who use Remora.

## Working with the owner

- Commit at every checkpoint without asking. Add files by name. Messages say why, in the imperative, and carry no co-author or AI credit.
- Leave pushing, remotes, releases and npm to the owner.
- Everything people read uses plain words and short sentences, and claims only what Remora does.
- When a decision here changes, change this file in the same commit.

## Read before you change

- `docs/DESIGN.md`: the parts, the vault, the rules and the browser, and why each is that way. Before changing how any of them works.
- `SECURITY.md`: before touching the vault, the socket, approvals or `remora run`.
- `docs/SERVICES.md`: before adding a service.
