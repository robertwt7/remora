# Services

Remora knows [these apps](#the-apps-it-knows) by name. `remora list` shows them too. For [any other API](#an-api-of-your-own), [MCP server](#an-mcp-server-of-your-own) or [website](#a-website), give the address yourself.

## The apps it knows

An API is what an app offers to programs, and an MCP server is what it offers to AI agents. Where an app has both, the last column is what to add for the other one: `remora login linear --api`.

| You type                    | App                                           | Agents use its | You sign in with                                                          | Or      |
| --------------------------- | --------------------------------------------- | -------------- | ------------------------------------------------------------------------- | ------- |
| `remora login airtable`     | Airtable                                      | API            | [a key](https://airtable.com/create/tokens)                               | `--mcp` |
| `remora login anthropic`    | Anthropic                                     | API            | [a key](https://platform.claude.com/settings/keys)                        |         |
| `remora login asana`        | Asana                                         | API            | [a key](https://app.asana.com/0/my-apps)                                  |         |
| `remora login brave`        | Brave Search                                  | API            | [a key](https://api-dashboard.search.brave.com/app/keys)                  |         |
| `remora login canva`        | Canva                                         | MCP server     | its sign-in page                                                          |         |
| `remora login circleci`     | CircleCI                                      | API            | [a key](https://app.circleci.com/settings/user/tokens)                    |         |
| `remora login cloudflare`   | Cloudflare                                    | API            | [a key](https://dash.cloudflare.com/profile/api-tokens)                   | `--mcp` |
| `remora login digitalocean` | DigitalOcean                                  | API            | [a key](https://cloud.digitalocean.com/account/api/tokens)                |         |
| `remora login discord`      | Discord bot                                   | API            | [a key](https://discord.com/developers/applications)                      |         |
| `remora login elevenlabs`   | ElevenLabs                                    | API            | [a key](https://elevenlabs.io/app/settings/api-keys)                      |         |
| `remora login exa`          | Exa                                           | API            | [a key](https://dashboard.exa.ai/api-keys)                                |         |
| `remora login figma`        | Figma                                         | API            | [a key](https://www.figma.com/settings)                                   |         |
| `remora login gemini`       | Gemini                                        | API            | [a key](https://aistudio.google.com/apikey)                               |         |
| `remora login github`       | GitHub                                        | API            | [a key](https://github.com/settings/personal-access-tokens)               |         |
| `remora login gitlab`       | GitLab                                        | API            | [a key](https://gitlab.com/-/user_settings/personal_access_tokens)        |         |
| `remora login google`       | Google (Gmail, Calendar, Drive, Docs, Sheets) | API            | an OAuth client you make                                                  |         |
| `remora login groq`         | Groq                                          | API            | [a key](https://console.groq.com/keys)                                    |         |
| `remora login hubspot`      | HubSpot                                       | API            | a key                                                                     |         |
| `remora login huggingface`  | Hugging Face                                  | API            | [a key](https://huggingface.co/settings/tokens)                           | `--mcp` |
| `remora login intercom`     | Intercom                                      | API            | a key                                                                     | `--mcp` |
| `remora login linear`       | Linear                                        | MCP server     | its sign-in page                                                          | `--api` |
| `remora login mistral`      | Mistral                                       | API            | [a key](https://console.mistral.ai/api-keys)                              |         |
| `remora login monday`       | monday.com                                    | MCP server     | its sign-in page                                                          |         |
| `remora login neon`         | Neon                                          | API            | [a key](https://console.neon.tech/app/settings/api-keys)                  | `--mcp` |
| `remora login netlify`      | Netlify                                       | API            | [a key](https://app.netlify.com/user/applications#personal-access-tokens) |         |
| `remora login notion`       | Notion                                        | MCP server     | its sign-in page                                                          | `--api` |
| `remora login openai`       | OpenAI                                        | API            | [a key](https://platform.openai.com/api-keys)                             |         |
| `remora login openrouter`   | OpenRouter                                    | API            | [a key](https://openrouter.ai/settings/keys)                              |         |
| `remora login paypal`       | PayPal                                        | MCP server     | its sign-in page                                                          |         |
| `remora login posthog`      | PostHog                                       | MCP server     | its sign-in page                                                          |         |
| `remora login render`       | Render                                        | API            | [a key](https://dashboard.render.com/u/settings#api-keys)                 |         |
| `remora login replicate`    | Replicate                                     | API            | [a key](https://replicate.com/account/api-tokens)                         |         |
| `remora login resend`       | Resend                                        | API            | [a key](https://resend.com/api-keys)                                      |         |
| `remora login sentry`       | Sentry                                        | MCP server     | its sign-in page                                                          | `--api` |
| `remora login slack`        | Slack                                         | API            | [a key](https://api.slack.com/apps)                                       |         |
| `remora login stripe`       | Stripe                                        | API            | [a key](https://dashboard.stripe.com/apikeys)                             | `--mcp` |
| `remora login supabase`     | Supabase                                      | API            | [a key](https://supabase.com/dashboard/account/tokens)                    | `--mcp` |
| `remora login tavily`       | Tavily                                        | API            | [a key](https://app.tavily.com/home)                                      |         |
| `remora login todoist`      | Todoist                                       | API            | [a key](https://app.todoist.com/app/settings/integrations/developer)      |         |
| `remora login twilio`       | Twilio                                        | API            | [a key](https://console.twilio.com)                                       |         |
| `remora login vercel`       | Vercel                                        | API            | [a key](https://vercel.com/account/settings/tokens)                       | `--mcp` |
| `remora login webflow`      | Webflow                                       | MCP server     | its sign-in page                                                          |         |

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
