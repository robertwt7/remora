const OVERVIEW = `Remora: one login for your AI agents.
Sign in once. Agents use the connection and never see the key.

Sign in
  login <what>         An app from "remora list", a website, or an address of your own
  logout <name>        Forget a login
  list                 The apps it knows by name, and what agents get of each
  status [name]        Your connections, and whether they still work
  check <name>         Try one now

Use
  call <name> <path>   Send a request to an API
  run -- <command>     Run a program, with keys added on the way out
  tools <name>         What an MCP server can do
  use <name> <tool>    Use one of its tools
  web <action> <name>  Use a website: open, read, snapshot, click, fill, ...
  wait <number>        Get the result of something a person had to approve
  mcp [name...]        Be one MCP server for all of it

Decide
  approve              Say yes or no to what agents ask
  done <name>          Give a browser window back to the agent
  rules <name>         What's allowed: reading, changing, exceptions
  rule <name> ...      Add or remove an exception
  hosts <name>         Where an agent may go on a website
  agents               Give an agent a name, a token and limits
  log [name]           What happened

Vault
  setup, unlock, lock, passphrase, settings
  skill [install]      Teach your agents how to use Remora
  doctor, stop, version

More about one: remora help <command>`;

export const HELP: Record<string, string> = {
  setup: `remora setup [--no-passphrase]

Makes the vault. "remora login" does it for you the first time.

  --no-passphrase     Keep the key in a file instead, for a server or CI. Then nothing
                      stops a program that runs as you from changing your rules.
  --passphrase-stdin  Read the passphrase from standard input. Works with every command
                      that asks for it, for example with a password manager.`,
  login: `remora login <what> [options]

  remora login github                 A key, for an app from "remora list"
  remora login linear                 A sign-in page, for its MCP server
  remora login example.com            A website, in a browser window
  remora login acme --api https://api.acme.com --header 'X-Api-Key: {token}'
  remora login acme --mcp https://mcp.acme.com/mcp
  remora login files --command "npx -y some-mcp-server" --env ITS_KEY

  --as <name>         Another name, for a second account
  --api, --mcp        Choose, when an app has both. An API is what an app offers to
                      programs, and an MCP server is what it offers to AI agents
  --oauth, --device   Sign in with an OAuth client of your own (--client-id, --scope)
  --token-stdin       Read the key from standard input
  --read, --write     allow, ask or never. Without them: read allow, write ask
  --no-check          Save it without trying it

Own API:     --header, --query-key <name>, --user <name>, --host <more hosts>,
             --check <path>, --graphql <path>, --env <variables>
Own OAuth:   --authorize <url> --token-url <url> [--device-url <url>]
Website:     --host <more hosts>, --check <page that needs a login>, --headless`,
  logout: `remora logout <name>

Deletes the credential, the rules and, for a website, the browser profile.`,
  status: `remora status [name] [--json]`,
  check: `remora check <name>

Tries the login without changing anything. Ends with 4 when a person has to sign in.`,
  call: `remora call <name> [METHOD] <path> [options]

  remora call github /user
  remora call github POST /repos/me/site/issues -d '{"title": "Broken link"}'

  -X <method>         Or write it before the path
  -d <text>           Contents. @file reads a file, @- reads standard input
  -H 'Name: value'    A header. The credential's own can't be set
  -q name=value       Adds to the address
  -i                  Show the headers
  -o <file>           Write the answer to a file
  --wait <seconds>    How long to wait for a person. 100 without it`,
  run: `remora run [--only github,openai] [--strict] -- <command>

  remora run -- gh pr list
  remora run --only openai -- python script.py

The program gets a proxy and a placeholder instead of a key. The key is added on the
way out, only for the hosts of your connections. The rest passes through unread.

  --only <names>      Only these connections
  --strict            Refuse every other host

Works with programs that follow HTTPS_PROXY and SSL_CERT_FILE or their own version of
it: curl, git, Python, Node 22.21 and later, and Go programs on Linux.`,
  tools: `remora tools <name> [tool] [--json]`,
  use: `remora use <name> <tool> ['{"json": "input"}'] [--wait <seconds>] [--json]

  -d <json>           The input. @file reads a file, @- reads standard input`,
  web: `remora web <action> <name> ...

Look
  open <name> [path]          Go to a page
  read <name>                 Its text
  snapshot <name> [--diff]    Its outline, with a reference for each element: e12
  follow <name> <ref>         Open a link
  scroll <name> [up|down|top|bottom|ref]
  wait-for <name> <text> [--timeout 10]
  screenshot <name> [ref] [--full]
  html <name> <ref>
  back, tabs [number], close

Do (asks a person first, unless you allow it)
  click <name> <ref>
  fill <name> <ref> <text>
  select <name> <ref> <choice>
  press <name> [ref] <key>

Hand over
  handoff <name> --reason "..."   Let a person use the window: a check, a code, a payment
  window <name> --headless | --visible`,
  wait: `remora wait <number> [--wait <seconds>]`,
  approve: `remora approve [number]

Shows what agents are asking, one at a time. Keep it open in a terminal of its own:
  remora approve --watch

  --list              Only show them. With a number: that one in full
  <number> --yes, --no or --while (yes to that connection for 15 minutes)`,
  done: `remora done <name>

Gives a browser window back to the agent after a handover.`,
  rules: `remora rules <name> [--read allow|ask|never] [--write allow|ask|never]`,
  rule: `remora rule <name> <allow|ask|never|remove> <pattern>

  remora rule github allow "POST /repos/me/*/issues"     An API: method and path
  remora rule linear never "delete_*"                    MCP: the name of a tool
  remora rule example.com allow click                    A website: an action

"*" stands for anything up to the next "/", "**" for anything. A "never" always wins.
Otherwise the newest one that fits does.`,
  hosts: `remora hosts <name> [add|remove <host>] [--load]

Where an agent may go on a website. With --load, pages may use the host but the agent
can't visit it.`,
  agents: `remora agents [list]
remora agents add <name> [--only github,linear] [--days 30]
remora agents remove <name>
remora agents require on|off

Prints a token. An agent that has it in REMORA_AGENT_TOKEN can use only those
connections. With "require on", nothing gets in without one.`,
  log: `remora log [name] [-n 50] [--json]

What each agent did in the last 90 days: when, where, and how it went. No contents.`,
  settings: `remora settings [--lock-after 12h|30m|7d|never]`,
  passphrase: `remora passphrase [--remove]

Changes it. Your logins stay.`,
  skill: `remora skill [install] [--dir <folder>]

Prints a short guide for agents, or puts it where Claude Code, Codex and Cursor look.`,
  mcp: `remora mcp [name...]

An MCP server on standard input and output. Add it once to your agent:
  claude mcp add remora -- remora mcp

With names, it passes on the tools of those MCP connections as they are:
  claude mcp add linear -- remora mcp linear`,
  doctor: `remora doctor

What Remora found on this computer.`,
};

export const help = (name?: string) => (name && HELP[name]) || OVERVIEW;
