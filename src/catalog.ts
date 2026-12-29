import type { ApiConfig, Auth, McpConfig } from './types.ts';

export interface OAuthEntry {
  authorize?: string;
  device?: string;
  token: string;
  scope?: string;
  /** Extra things the sign-in page wants. */
  extra?: Record<string, string>;
}

export interface CatalogEntry {
  label: string;
  api?: ApiConfig;
  /** Where a person makes a key. */
  keyPage?: string;
  /** What to call the key when asking for it. */
  keyName?: string;
  /** Asked for as well, for services that want a name and a key. */
  userName?: string;
  oauth?: OAuthEntry;
  mcp?: McpConfig;
  /** What `remora login <name>` does when no kind is given. */
  prefer?: 'api' | 'mcp';
}

const bearer: Auth = { type: 'header', name: 'Authorization', value: 'Bearer {token}' };
const header = (name: string, value = '{token}'): Auth => ({ type: 'header', name, value });

function api(base: string, more: Partial<ApiConfig> = {}): ApiConfig {
  return { base, hosts: [{ host: new URL(base).host }], auth: bearer, ...more };
}

export const CATALOG: Record<string, CatalogEntry> = {
  airtable: {
    label: 'Airtable',
    api: api('https://api.airtable.com', { check: '/v0/meta/whoami', env: ['AIRTABLE_API_KEY'] }),
    keyPage: 'https://airtable.com/create/tokens',
    mcp: { url: 'https://mcp.airtable.com/mcp' },
  },
  anthropic: {
    label: 'Anthropic',
    api: api('https://api.anthropic.com', {
      auth: header('x-api-key'),
      headers: { 'anthropic-version': '2023-06-01' },
      reads: ['POST /v1/messages', 'POST /v1/messages/count_tokens'],
      check: '/v1/models',
      env: ['ANTHROPIC_API_KEY'],
    }),
    keyPage: 'https://platform.claude.com/settings/keys',
  },
  asana: {
    label: 'Asana',
    api: api('https://app.asana.com', { check: '/api/1.0/users/me', env: ['ASANA_ACCESS_TOKEN'] }),
    keyPage: 'https://app.asana.com/0/my-apps',
  },
  brave: {
    label: 'Brave Search',
    api: api('https://api.search.brave.com', {
      auth: header('X-Subscription-Token'),
      check: '/res/v1/web/search?q=remora&count=1',
      env: ['BRAVE_API_KEY'],
    }),
    keyPage: 'https://api-dashboard.search.brave.com/app/keys',
  },
  canva: { label: 'Canva', mcp: { url: 'https://mcp.canva.com/mcp' } },
  circleci: {
    label: 'CircleCI',
    api: api('https://circleci.com', {
      auth: header('Circle-Token'),
      check: '/api/v2/me',
      env: ['CIRCLE_TOKEN'],
    }),
    keyPage: 'https://app.circleci.com/settings/user/tokens',
  },
  cloudflare: {
    label: 'Cloudflare',
    api: api('https://api.cloudflare.com', {
      graphql: '/client/v4/graphql',
      check: '/client/v4/user/tokens/verify',
      env: ['CLOUDFLARE_API_TOKEN'],
    }),
    keyPage: 'https://dash.cloudflare.com/profile/api-tokens',
    mcp: { url: 'https://mcp.cloudflare.com/mcp' },
  },
  digitalocean: {
    label: 'DigitalOcean',
    api: api('https://api.digitalocean.com', {
      check: '/v2/account',
      env: ['DIGITALOCEAN_ACCESS_TOKEN', 'DIGITALOCEAN_TOKEN'],
    }),
    keyPage: 'https://cloud.digitalocean.com/account/api/tokens',
  },
  discord: {
    label: 'Discord bot',
    api: api('https://discord.com', {
      auth: header('Authorization', 'Bot {token}'),
      check: '/api/v10/users/@me',
      env: ['DISCORD_TOKEN'],
    }),
    keyName: 'bot token',
    keyPage: 'https://discord.com/developers/applications',
  },
  elevenlabs: {
    label: 'ElevenLabs',
    api: api('https://api.elevenlabs.io', {
      auth: header('xi-api-key'),
      check: '/v1/user',
      env: ['ELEVENLABS_API_KEY'],
    }),
    keyPage: 'https://elevenlabs.io/app/settings/api-keys',
  },
  exa: {
    label: 'Exa',
    api: api('https://api.exa.ai', {
      auth: header('x-api-key'),
      reads: ['POST /search', 'POST /contents', 'POST /findSimilar', 'POST /answer'],
      env: ['EXA_API_KEY'],
    }),
    keyPage: 'https://dashboard.exa.ai/api-keys',
  },
  figma: {
    label: 'Figma',
    api: api('https://api.figma.com', {
      auth: header('X-Figma-Token'),
      check: '/v1/me',
      env: ['FIGMA_TOKEN'],
    }),
    keyPage: 'https://www.figma.com/settings',
  },
  gemini: {
    label: 'Gemini',
    api: api('https://generativelanguage.googleapis.com', {
      auth: header('x-goog-api-key'),
      reads: ['POST /*/models/*:generateContent', 'POST /*/models/*:streamGenerateContent'],
      check: '/v1beta/models',
      env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    }),
    keyPage: 'https://aistudio.google.com/apikey',
  },
  github: {
    label: 'GitHub',
    api: {
      base: 'https://api.github.com',
      hosts: [
        { host: 'api.github.com' },
        { host: 'uploads.github.com' },
        // Git itself signs in with a name and a password.
        { host: 'github.com', auth: { type: 'basic', user: 'x-access-token', pass: '{token}' } },
      ],
      auth: bearer,
      headers: { 'x-github-api-version': '2022-11-28' },
      graphql: '/graphql',
      reads: ['POST /*/*/git-upload-pack', 'POST /markdown'],
      check: '/user',
      env: ['GH_TOKEN', 'GITHUB_TOKEN'],
    },
    keyPage: 'https://github.com/settings/personal-access-tokens',
    oauth: {
      authorize: 'https://github.com/login/oauth/authorize',
      device: 'https://github.com/login/device/code',
      token: 'https://github.com/login/oauth/access_token',
      scope: 'repo read:org',
    },
  },
  gitlab: {
    label: 'GitLab',
    api: {
      ...api('https://gitlab.com', {
        graphql: '/api/graphql',
        reads: ['POST /**/git-upload-pack'],
        check: '/api/v4/user',
        env: ['GITLAB_TOKEN'],
      }),
    },
    keyPage: 'https://gitlab.com/-/user_settings/personal_access_tokens',
    oauth: {
      authorize: 'https://gitlab.com/oauth/authorize',
      device: 'https://gitlab.com/oauth/authorize_device',
      token: 'https://gitlab.com/oauth/token',
      scope: 'api',
    },
  },
  google: {
    label: 'Google (Gmail, Calendar, Drive, Docs, Sheets)',
    api: {
      ...api('https://www.googleapis.com', { check: '/oauth2/v3/userinfo' }),
      hosts: [
        'www.googleapis.com',
        'gmail.googleapis.com',
        'docs.googleapis.com',
        'sheets.googleapis.com',
        'slides.googleapis.com',
        'people.googleapis.com',
        'tasks.googleapis.com',
      ].map((host) => ({ host })),
    },
    oauth: {
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
      scope:
        'openid email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/gmail.readonly',
      extra: { access_type: 'offline', prompt: 'consent' },
    },
  },
  groq: {
    label: 'Groq',
    api: api('https://api.groq.com', {
      reads: ['POST /openai/v1/chat/completions', 'POST /openai/v1/audio/transcriptions'],
      check: '/openai/v1/models',
      env: ['GROQ_API_KEY'],
    }),
    keyPage: 'https://console.groq.com/keys',
  },
  hubspot: {
    label: 'HubSpot',
    api: api('https://api.hubapi.com', {
      reads: ['POST /crm/v3/objects/*/search'],
      check: '/crm/v3/objects/contacts?limit=1',
      env: ['HUBSPOT_ACCESS_TOKEN'],
    }),
    keyName: 'private app token',
  },
  huggingface: {
    label: 'Hugging Face',
    api: api('https://huggingface.co', {
      check: '/api/whoami-v2',
      env: ['HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN'],
    }),
    keyPage: 'https://huggingface.co/settings/tokens',
    mcp: { url: 'https://huggingface.co/mcp', auth: bearer },
  },
  intercom: {
    label: 'Intercom',
    api: api('https://api.intercom.io', {
      reads: ['POST /*/search'],
      check: '/me',
      env: ['INTERCOM_ACCESS_TOKEN'],
    }),
    mcp: { url: 'https://mcp.intercom.com/mcp' },
  },
  linear: {
    label: 'Linear',
    api: api('https://api.linear.app', {
      auth: header('Authorization'),
      headers: { 'content-type': 'application/json' },
      graphql: '/graphql',
      check: '/graphql?query=%7Bviewer%7Bid%7D%7D',
      env: ['LINEAR_API_KEY'],
    }),
    keyPage: 'https://linear.app/settings/account/security',
    mcp: { url: 'https://mcp.linear.app/mcp' },
    prefer: 'mcp',
  },
  mistral: {
    label: 'Mistral',
    api: api('https://api.mistral.ai', {
      reads: ['POST /v1/chat/completions', 'POST /v1/embeddings'],
      check: '/v1/models',
      env: ['MISTRAL_API_KEY'],
    }),
    keyPage: 'https://console.mistral.ai/api-keys',
  },
  monday: { label: 'monday.com', mcp: { url: 'https://mcp.monday.com/mcp' } },
  neon: {
    label: 'Neon',
    api: api('https://console.neon.tech', { check: '/api/v2/users/me', env: ['NEON_API_KEY'] }),
    keyPage: 'https://console.neon.tech/app/settings/api-keys',
    mcp: { url: 'https://mcp.neon.tech/mcp' },
  },
  netlify: {
    label: 'Netlify',
    api: api('https://api.netlify.com', { check: '/api/v1/user', env: ['NETLIFY_AUTH_TOKEN'] }),
    keyPage: 'https://app.netlify.com/user/applications#personal-access-tokens',
  },
  notion: {
    label: 'Notion',
    api: api('https://api.notion.com', {
      headers: { 'notion-version': '2022-06-28' },
      reads: ['POST /v1/search', 'POST /v1/databases/*/query'],
      check: '/v1/users/me',
      env: ['NOTION_API_KEY', 'NOTION_TOKEN'],
    }),
    keyPage: 'https://www.notion.so/profile/integrations',
    mcp: { url: 'https://mcp.notion.com/mcp' },
    prefer: 'mcp',
  },
  openai: {
    label: 'OpenAI',
    api: api('https://api.openai.com', {
      reads: ['POST /v1/responses', 'POST /v1/chat/completions', 'POST /v1/embeddings'],
      check: '/v1/models',
      env: ['OPENAI_API_KEY'],
    }),
    keyPage: 'https://platform.openai.com/api-keys',
  },
  openrouter: {
    label: 'OpenRouter',
    api: api('https://openrouter.ai', {
      reads: ['POST /api/v1/chat/completions'],
      check: '/api/v1/key',
      env: ['OPENROUTER_API_KEY'],
    }),
    keyPage: 'https://openrouter.ai/settings/keys',
  },
  paypal: { label: 'PayPal', mcp: { url: 'https://mcp.paypal.com/mcp' } },
  posthog: { label: 'PostHog', mcp: { url: 'https://mcp.posthog.com/mcp' } },
  render: {
    label: 'Render',
    api: api('https://api.render.com', { check: '/v1/users', env: ['RENDER_API_KEY'] }),
    keyPage: 'https://dashboard.render.com/u/settings#api-keys',
  },
  replicate: {
    label: 'Replicate',
    api: api('https://api.replicate.com', { check: '/v1/account', env: ['REPLICATE_API_TOKEN'] }),
    keyPage: 'https://replicate.com/account/api-tokens',
  },
  resend: {
    label: 'Resend',
    api: api('https://api.resend.com', { check: '/domains', env: ['RESEND_API_KEY'] }),
    keyPage: 'https://resend.com/api-keys',
  },
  sentry: {
    label: 'Sentry',
    api: api('https://sentry.io', { check: '/api/0/organizations/', env: ['SENTRY_AUTH_TOKEN'] }),
    keyPage: 'https://sentry.io/settings/account/api/auth-tokens/',
    mcp: { url: 'https://mcp.sentry.dev/mcp' },
    prefer: 'mcp',
  },
  slack: {
    label: 'Slack',
    api: api('https://slack.com', {
      // Slack answers to GET even when a message is sent, so its reading calls are listed.
      onlyListedReads: true,
      reads: [
        '* /api/*.list',
        '* /api/*.info',
        '* /api/*.history',
        '* /api/*.replies',
        '* /api/*.members',
        '* /api/users.lookupByEmail',
        '* /api/users.conversations',
        '* /api/users.getPresence',
        '* /api/users.profile.get',
        '* /api/reactions.get',
        '* /api/chat.getPermalink',
        '* /api/search.*',
        '* /api/auth.test',
      ],
      check: '/api/auth.test',
      env: ['SLACK_BOT_TOKEN', 'SLACK_TOKEN'],
    }),
    keyName: 'bot or user token',
    keyPage: 'https://api.slack.com/apps',
  },
  stripe: {
    label: 'Stripe',
    api: api('https://api.stripe.com', { check: '/v1/balance', env: ['STRIPE_API_KEY'] }),
    keyName: 'restricted key',
    keyPage: 'https://dashboard.stripe.com/apikeys',
    mcp: { url: 'https://mcp.stripe.com' },
  },
  supabase: {
    label: 'Supabase',
    api: api('https://api.supabase.com', { check: '/v1/projects', env: ['SUPABASE_ACCESS_TOKEN'] }),
    keyPage: 'https://supabase.com/dashboard/account/tokens',
    mcp: { url: 'https://mcp.supabase.com/mcp' },
  },
  tavily: {
    label: 'Tavily',
    api: api('https://api.tavily.com', {
      reads: ['POST /search', 'POST /extract', 'POST /crawl', 'POST /map'],
      check: '/usage',
      env: ['TAVILY_API_KEY'],
    }),
    keyPage: 'https://app.tavily.com/home',
  },
  todoist: {
    label: 'Todoist',
    api: api('https://api.todoist.com', { check: '/api/v1/projects', env: ['TODOIST_API_TOKEN'] }),
    keyPage: 'https://app.todoist.com/app/settings/integrations/developer',
  },
  twilio: {
    label: 'Twilio',
    api: api('https://api.twilio.com', {
      auth: { type: 'basic', user: '{user}', pass: '{token}' },
      check: '/2010-04-01/Accounts.json',
    }),
    userName: 'Account SID',
    keyName: 'auth token',
    keyPage: 'https://console.twilio.com',
  },
  vercel: {
    label: 'Vercel',
    api: api('https://api.vercel.com', { check: '/v2/user', env: ['VERCEL_TOKEN'] }),
    keyPage: 'https://vercel.com/account/settings/tokens',
    mcp: { url: 'https://mcp.vercel.com' },
  },
  webflow: { label: 'Webflow', mcp: { url: 'https://mcp.webflow.com/mcp' } },
};

/** What agents use of an app, how a person signs in to that, and what else there is. */
export function ways(entry: CatalogEntry) {
  const kind = entry.prefer ?? (entry.api ? 'api' : 'mcp');
  const other = kind === 'api' ? 'mcp' : 'api';
  const page = kind === 'mcp' && !entry.mcp!.auth;
  const own = kind === 'api' && entry.oauth && !entry.keyPage;
  return {
    kind,
    signIn: page ? 'its sign-in page' : own ? 'an OAuth client you make' : 'a key',
    other: entry[other] ? other : undefined,
  } as const;
}

/** Sites whose own rules say something about automation, or where a login opens other doors. */
export interface SiteNote {
  hosts: string[];
  note: string;
  link?: string;
}

export const SITE_NOTES: SiteNote[] = [
  {
    hosts: ['linkedin.com'],
    note: 'LinkedIn forbids AI agents and tools that automate activity, even on your own account. It may restrict the account.',
    link: 'https://www.linkedin.com/help/linkedin/answer/a1341387',
  },
  {
    hosts: ['x.com', 'twitter.com'],
    note: 'X says that automating its website leads to permanent suspension. It has an API for this.',
    link: 'https://docs.x.com/developer-guidelines.md',
  },
  {
    hosts: ['facebook.com', 'instagram.com', 'threads.net', 'threads.com', 'messenger.com'],
    note: 'Meta forbids automated access without permission, even while you are signed in.',
    link: 'https://developers.facebook.com/docs/development/terms-and-policies/automated-data-collection/',
  },
  {
    hosts: ['youtube.com'],
    note: 'YouTube forbids automated access, and breaking its terms can cost you the whole Google account.',
    link: 'https://www.youtube.com/static?template=terms',
  },
  {
    hosts: ['reddit.com'],
    note: 'Reddit forbids scraping without written consent. It has an API for this.',
    link: 'https://redditinc.com/policies/user-agreement',
  },
  {
    hosts: ['amazon.com'],
    note: 'Amazon wants agents to say that they are agents, and not to act like a person. Remora does not announce itself, so this may break its terms.',
  },
  {
    hosts: ['google.com', 'gmail.com'],
    note: 'Google may refuse a sign-in from an automated browser, and this account opens many others. `remora login google` uses its official API instead.',
    link: 'https://support.google.com/accounts/answer/7675428',
  },
  {
    hosts: [
      'outlook.com',
      'live.com',
      'proton.me',
      'fastmail.com',
      'icloud.com',
      'paypal.com',
      '1password.com',
      'bitwarden.com',
      'lastpass.com',
      'coinbase.com',
      'binance.com',
      'kraken.com',
    ],
    note: 'Mail, money and passwords: whoever controls this login can take over a lot more. A page that tricks the agent would have it too.',
  },
];

export const underHost = (host: string, parent: string) =>
  host === parent || host.endsWith(`.${parent}`);

export const siteNote = (host: string) =>
  SITE_NOTES.find((note) => note.hosts.some((one) => underHost(host, one)));
