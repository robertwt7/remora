# Security

Report a problem in private, with "Report a vulnerability" under the Security tab of this repository. Please don't open an issue for it.

## What Remora is for

An agent should be able to use your accounts without holding your keys, and shouldn't be able to change things unless you said yes. Remora protects against:

- **A key that leaks**, through an agent's context, its logs, a file it writes, or a page that talks it into sending what it knows.
- **An agent that does too much**, because it misunderstood, or because text on a page told it to.

## How

- **The vault** is one SQLite file. Every address, rule and credential in it is sealed with AES-256-GCM, and the name of the record is part of the seal, so one can't be swapped for another. The key is wrapped with your passphrase through scrypt (N = 2^17). Only the names of your connections, the record of what happened, and the hashes of agent tokens can be read without it.
- **One background process** holds the open vault. Commands talk to it over a socket in a folder that only you can open. On Windows it's a named pipe, and there the process has to prove itself before a command sends anything. It locks after 12 hours without use, or with `remora lock`.
- **No command prints a credential.** There is no "show" and no "export", with or without the passphrase. If a service echoes a key in its answer to `remora call`, it is taken out.
- **A key goes only to its own hosts**, over https, or to this computer. Redirects to another host aren't followed.
- **Reading is allowed, changing asks.** Loosening a rule, saying yes, adding a host and removing a login take the passphrase, which an agent doesn't have. A yes for a click counts only for the page and the element you were shown.
- **Websites** live in a browser profile of their own, apart from your everyday one. A proxy lets it reach only the hosts that the site needed when you signed in, so a page can't send what it shows to just anywhere. Password fields never appear in what an agent gets.
- **`remora run`** makes a new certificate for each run, good only for the hosts of your connections. Its key never leaves memory.
- **Nothing is sent to us.** There is no server, no account and no telemetry.

## What it can't do

Please read this part. Remora makes a mistake much less likely and much less costly. It is not a wall around a hostile program.

- **A program that runs as you can do what you can.** It could replace the `remora` command and wait for you to type the passphrase, or read the memory of the background process. If you don't trust an agent at all, run it as another user, in a container or on another machine, and give it only an agent token.
- **The browser profile isn't sealed by the vault.** Its cookies are protected as well as Chrome protects them on your system. While the browser is open, a program on this computer can reach its debugging port and see the page, and the cookies with it.
- **`--no-passphrase`** keeps the key in a file. Then an agent that runs as you can approve its own requests. It is meant for servers and CI.
- **Reading can change things too.** Some services do things on a GET, and a link on a website can log you out. Set `remora rules <name> --read ask` where that matters.
- **Behind a company proxy,** Remora can't always look up where a website's host is. Then it's the proxy that decides whether a host inside the company can be reached.
- **An MCP server says itself which of its tools only read.** Remora believes it. To be sure, add your own rules.
- **What an agent reads, it knows.** It can repeat it anywhere else it has access to.
- **Answers in `remora run` aren't filtered.** If a service sends your key back, the program sees it.
- **A label isn't proof.** Without a token, the name of an agent in the record is what it says it is. `remora agents require on` changes that.
- **Give keys few rights.** The strongest limit is the one the service keeps itself.

## Versions

Fixes go into the newest version. There is no support for older ones.
