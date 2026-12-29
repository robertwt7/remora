import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { underHost } from './catalog.ts';
import { hasDisplay, startChrome, type Chrome } from './chrome.ts';
import { Fence } from './fence.ts';
import { freePort } from './net.ts';
import { readable, signs, type PageSigns } from './page.ts';
import { privateDir, profileDir, shotDir } from './paths.ts';
import { fromStranger, oneLine } from './text.ts';
import type { Service, WebConfig } from './types.ts';
import { RemoraError } from './types.ts';

const IDLE_MS = 10 * 60_000;
const PACE_MS = 1000;
const ACT_MS = 10_000;
/** The first picture takes long on a computer without a graphics card. */
const PICTURE_MS = 30_000;
const MAX_TEXT = 40_000;
/**
 * Chrome writes logins down every half minute. Asked to stop by a signal, it doesn't write the
 * latest ones. Windows has a way to ask that does, and so does closing the window by hand.
 */
export const SAVE_MS = process.platform === 'win32' ? 0 : 31_000;

interface Session {
  id: string;
  chrome: Chrome;
  fence: Fence;
  port: number;
  headless: boolean;
  started: number;
  browser?: Browser | undefined;
  page?: Page | undefined;
  /** The last page outline the agent got, to say what changed. */
  outline: string;
  /** What the references in it stood for, and on which page. */
  seen?: { page: Page; turn: number; lines: Map<string, string> } | undefined;
  notes: string[];
  lastOpen: number;
  idle?: NodeJS.Timeout;
}

/** What a person is asked about. It has to be the same thing when they say yes. */
export interface Target {
  page: Page;
  turn: number;
  ref: string;
  what: string;
}

/** Why a sign-in ends when nobody waits for it any more. */
export const GAVE_UP = 'gave up';

export type Health = 'ok' | 'needs_login' | 'blocked' | 'unsure';

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const LOGIN_PATH =
  /(^|[/_.-])(log-?in|sign-?in|signin|auth|sso|session\/new|authenticate)([/_.?-]|$)/i;
const CHECK_TITLE =
  /^(just a moment|attention required|access denied|verify you are human|are you a robot|robot check|security check|pardon our interruption|human verification)/i;
const CHECK_FRAME =
  /challenges\.cloudflare\.com|captcha-delivery\.com|hcaptcha\.com|recaptcha\/(api2|enterprise)\/bframe|arkoselabs|px-cloud|perimeterx/i;

/** Reads the signs a page gives. Exported for tests. */
export function judge(
  url: URL,
  title: string,
  status: number | undefined,
  { password, frames, text }: PageSigns,
): Health {
  const stopped = status !== undefined && [401, 403, 429, 503].includes(status);
  if (CHECK_TITLE.test(title.trim())) return 'blocked';
  if (stopped && (frames.some((src) => CHECK_FRAME.test(src)) || text.trim().length < 300)) {
    return status === 401 ? 'needs_login' : 'blocked';
  }
  if (password || LOGIN_PATH.test(url.pathname)) return 'needs_login';
  // A page for strangers often has nothing but a link to sign in to show for it.
  if (/(^|\n)\s*(log ?in|sign ?in)\s*(\n|$)/i.test(text)) return 'unsure';
  return 'ok';
}

export function localTarget(web: WebConfig): string | undefined {
  const { hostname, port, protocol } = new URL(web.start);
  const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  return local ? `${hostname}:${port || (protocol === 'https:' ? 443 : 80)}` : undefined;
}

/** One browser for each site, started when it's needed and closed when it's idle. */
export class Browsers {
  readonly #sessions = new Map<string, Session>();
  readonly #queues = new Map<string, Promise<unknown>>();
  /** How often a tab went to another page. References only mean something on the page they're from. */
  readonly #turns = new WeakMap<Page, number>();

  /** One thing at a time in each browser. Two agents in one tab would trip over each other. */
  run<T>(id: string, work: () => Promise<T>): Promise<T> {
    const before = this.#queues.get(id) ?? Promise.resolve();
    const now = before.then(work, work);
    this.#queues.set(
      id,
      now.catch(() => {}),
    );
    return now;
  }

  isOpen(id: string): boolean {
    return this.#sessions.has(id);
  }

  refused(id: string): string[] {
    return [...(this.#sessions.get(id)?.fence.refused ?? [])];
  }

  /**
   * Opens a plain window for a person to sign in, with nothing attached to it. Ends when they
   * close it, or when `finish` says so. Returns the hosts that the site used.
   */
  async signIn(service: Service, finish: AbortSignal): Promise<string[]> {
    await this.close(service.id);
    const web = service.web!;
    const profile = this.#profile(service.id);
    await this.#closeLeftover(profile);
    await keepLogins(profile);
    const fence = new Fence({
      learning: true,
      hosts: web.hosts,
      loads: web.loads,
      local: localTarget(web),
    });
    await fence.start();
    try {
      const chrome = startChrome({ profile, proxyPort: fence.port, url: web.start });
      const stop = async () => {
        // Someone who gave up has nothing to save.
        if (finish.reason !== GAVE_UP) await Promise.race([sleep(SAVE_MS), chrome.exited]);
        if (chrome.process.exitCode !== null) return;
        quit(chrome);
        // Edge can live on without a window, and then nobody hears the question.
        const late = setTimeout(() => chrome.process.kill('SIGKILL'), 10_000);
        await chrome.exited;
        clearTimeout(late);
      };
      if (finish.aborted) void stop();
      else finish.addEventListener('abort', () => void stop(), { once: true });
      const started = Date.now();
      const code = await chrome.exited;
      if (code === 21 || (code !== 0 && code !== null && Date.now() - started < 3000)) {
        throw new RemoraError('ERROR', `The browser didn't start (exit ${code}). ${START_HELP}`);
      }
      return [...fence.learned].filter((host) => !web.hosts.some((one) => underHost(host, one)));
    } finally {
      fence.stop();
    }
  }

  #profile(id: string): string {
    privateDir(dirname(profileDir(id)));
    return privateDir(profileDir(id));
  }

  /** A browser that outlived the daemon has no fence any more. Closing it properly keeps its tabs. */
  async #closeLeftover(profile: string): Promise<void> {
    const note = join(profile, 'remora.json');
    let left: { port: number; pid: number };
    try {
      left = JSON.parse(readFileSync(note, 'utf8')) as typeof left;
    } catch {
      return;
    }
    rmSync(note, { force: true });
    try {
      process.kill(left.pid, 0);
    } catch {
      return;
    }
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${left.port}`, {
        noDefaults: true,
        timeout: 5000,
      });
      const session = await browser.newBrowserCDPSession();
      await session.send('Browser.close').catch(() => {});
    } catch {
      return; // Something else has that number or that port now.
    }
    for (let i = 0; i < 50 && alive(left.pid); i += 1) await sleep(100);
  }

  async #session(service: Service, headed = false): Promise<Session> {
    const web = service.web!;
    const headless = headed ? false : web.headless || !hasDisplay();
    let session = this.#sessions.get(service.id);
    if (session && (session.chrome.process.exitCode !== null || (headed && session.headless))) {
      await this.close(service.id);
      session = undefined;
    }
    if (!session) {
      const profile = this.#profile(service.id);
      await this.#closeLeftover(profile);
      const fence = new Fence({
        learning: false,
        hosts: web.hosts,
        loads: web.loads,
        local: localTarget(web),
      });
      await fence.start();
      const port = await freePort();
      let chrome: Chrome;
      try {
        chrome = startChrome({ profile, proxyPort: fence.port, debugPort: port, headless });
      } catch (error) {
        fence.stop();
        throw error;
      }
      session = {
        id: service.id,
        chrome,
        fence,
        port,
        headless,
        started: Date.now(),
        outline: '',
        notes: [],
        lastOpen: 0,
      };
      this.#sessions.set(service.id, session);
      const mine = session;
      void chrome.exited.then(() => {
        fence.stop();
        if (this.#sessions.get(service.id) === mine) this.#sessions.delete(service.id);
      });
      writeFileSync(
        join(profile, 'remora.json'),
        JSON.stringify({ port, pid: chrome.process.pid }),
        {
          mode: 0o600,
        },
      );
    }
    session.fence.rules.learning = false;
    session.fence.rules.hosts = web.hosts;
    session.fence.rules.loads = web.loads;
    if (!session.browser?.isConnected()) await this.#attach(session);
    clearTimeout(session.idle);
    session.idle = setTimeout(() => void this.close(service.id), IDLE_MS);
    session.idle.unref();
    return session;
  }

  async #attach(session: Session): Promise<void> {
    const until = Date.now() + 30_000;
    for (;;) {
      if (session.chrome.process.exitCode !== null) {
        throw new RemoraError(
          'ERROR',
          `The browser didn't start (exit ${session.chrome.process.exitCode}). ${START_HELP}`,
        );
      }
      const up = await fetch(`http://127.0.0.1:${session.port}/json/version`).catch(
        () => undefined,
      );
      if (up?.ok) break;
      if (Date.now() > until) throw new RemoraError('ERROR', 'The browser took too long to start.');
      await sleep(100);
    }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${session.port}`, {
      noDefaults: true,
    });
    const context = browser.contexts()[0]!;
    context.setDefaultTimeout(ACT_MS);
    const control = await browser.newBrowserCDPSession();
    // A page must not put files on this computer.
    await control.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
    const watch = (page: Page) => {
      this.#turns.set(page, 0);
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) this.#turns.set(page, (this.#turns.get(page) ?? 0) + 1);
      });
      page.on('dialog', (dialog) => {
        session.notes.push(`The page said: ${oneLine(dialog.message())} (dismissed)`);
        dialog.dismiss().catch(() => {});
      });
    };
    context.pages().forEach(watch);
    context.on('page', (page) => {
      watch(page);
      // A tab this early is one from last time, which Chrome opens again by itself.
      if (Date.now() - session.started < 3000) return;
      session.page = page;
      session.notes.push('A new tab opened, and is now the one in use.');
    });
    session.browser = browser;
    const pages = context.pages();
    const empty = (page: Page) => /^(about|chrome|edge|brave)(-\w+)?:/.test(page.url());
    session.page =
      (await inFront(pages.filter((page) => !empty(page)))) ??
      (await inFront(pages)) ??
      (await context.newPage());
    session.notes = [];
  }

  async close(id: string): Promise<void> {
    const session = this.#sessions.get(id);
    if (!session) return;
    this.#sessions.delete(id);
    clearTimeout(session.idle);
    try {
      if (!session.browser?.isConnected()) await this.#attach(session);
      const control = await session.browser!.newBrowserCDPSession();
      // Asking nicely matters: a killed browser forgets a login from the last half minute.
      await control.send('Browser.close').catch(() => {});
    } catch {
      session.chrome.process.kill('SIGTERM');
    }
    const late = setTimeout(() => session.chrome.process.kill('SIGKILL'), 10_000);
    await session.chrome.exited;
    clearTimeout(late);
    session.fence.stop();
    rmSync(join(profileDir(id), 'remora.json'), { force: true });
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#sessions.keys()].map((id) => this.close(id)));
  }

  async forget(id: string): Promise<void> {
    await this.close(id);
    rmSync(profileDir(id), { recursive: true, force: true, maxRetries: 5 });
  }

  async #page(session: Session): Promise<Page> {
    if (!session.page || session.page.isClosed()) {
      const context = session.browser!.contexts()[0]!;
      session.page = context.pages().at(-1) ?? (await context.newPage());
    }
    return session.page;
  }

  /** Nothing is read from, or done on, a page outside the site. */
  #onSite(service: Service, page: Page): void {
    const web = service.web!;
    const address = page.url();
    if (address === 'about:blank' || address.startsWith('chrome')) {
      throw new RemoraError('USAGE', `No page is open. Run: remora web open ${service.id}`);
    }
    if (visitable(web, address)) return;
    const host = new URL(address).host || address.slice(0, 40);
    if (LOGIN_PATH.test(address) || /^(login|auth|accounts|sso|id)\./i.test(host)) {
      throw needsLogin(service, `it went to ${host}`);
    }
    throw new RemoraError(
      'REFUSED',
      `The page went to ${host}, which isn't part of ${service.id}.\n` +
        `If it should be, a person can run: remora hosts ${service.id} add ${host}`,
    );
  }

  async #settle(page: Page): Promise<void> {
    await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    await page.waitForLoadState('load', { timeout: 4000 }).catch(() => {});
    // Many pages draw themselves after they load. Wait until the text stops growing.
    let before = -1;
    for (let i = 0; i < 12; i += 1) {
      const now = await page.evaluate(() => document.body?.innerText.length ?? 0).catch(() => -1);
      if (now === before && now > 0) return;
      before = now;
      await sleep(200);
    }
  }

  async #summary(session: Session, page: Page): Promise<string> {
    const title = oneLine(await page.title().catch(() => ''), 120);
    const lines = [`OK ${page.url()}`, ...(title ? [`Title: ${title}`] : [])];
    for (const note of session.notes.splice(0)) lines.push(`Note: ${note}`);
    return lines.join('\n');
  }

  async #assess(service: Service, page: Page, status?: number): Promise<Health> {
    this.#onSite(service, page);
    const found = await page
      .evaluate(signs)
      .catch(() => ({ password: false, frames: [], text: '' }));
    const url = new URL(page.url());
    const health = judge(url, await page.title().catch(() => ''), status, found);
    if (health === 'blocked') {
      throw new RemoraError(
        'BLOCKED',
        `${url.host} wants to check that a person is there. Remora doesn't get around that.\n` +
          `Hand the window over: remora web handoff ${service.id} --reason "The site shows a check"`,
      );
    }
    return health;
  }

  async open(
    service: Service,
    target: string | undefined,
  ): Promise<{ text: string; health: Health }> {
    const web = service.web!;
    const url = webUrl(service, target);
    const session = await this.#session(service);
    const page = await this.#page(session);
    await sleep(Math.max(0, session.lastOpen + PACE_MS - Date.now()));
    session.lastOpen = Date.now();
    let status: number | undefined;
    try {
      const response = await page.goto(url.href, {
        waitUntil: 'domcontentloaded',
        timeout: 45_000,
      });
      status = response?.status();
    } catch (error) {
      const why = oneLine((error as Error).message.split('\n')[0]!);
      if (!visitable(web, page.url())) this.#onSite(service, page);
      throw new RemoraError('ERROR', `Couldn't open ${url.href}: ${why}`);
    }
    await this.#settle(page);
    const health = await this.#assess(service, page, status);
    if (health === 'needs_login') throw needsLogin(service, 'the site shows its sign-in page');
    const lines = [await this.#summary(session, page)];
    if (status && status >= 400) lines.push(`Note: the site answered with ${status}.`);
    return { text: lines.join('\n'), health };
  }

  async #ready(service: Service): Promise<{ session: Session; page: Page }> {
    if (!this.#sessions.has(service.id)) {
      throw new RemoraError('USAGE', `No page is open. Run: remora web open ${service.id}`);
    }
    const session = await this.#session(service);
    const page = await this.#page(session);
    this.#onSite(service, page);
    return { session, page };
  }

  async read(service: Service): Promise<string> {
    const { session, page } = await this.#ready(service);
    const text = await page.evaluate(readable);
    return this.#give(session, page, text || '(This page has no text. Try a snapshot.)');
  }

  async #give(session: Session, page: Page, text: string): Promise<string> {
    const cut =
      text.length > MAX_TEXT
        ? `${text.slice(0, MAX_TEXT)}\n\n(${text.length - MAX_TEXT} more characters were left out)`
        : text;
    return `${await this.#summary(session, page)}\n${fromStranger(page.url(), cut)}`;
  }

  async snapshot(service: Service, diff: boolean): Promise<string> {
    const { session, page } = await this.#ready(service);
    const before = session.outline;
    const turn = this.#turns.get(page) ?? 0;
    session.outline = await outline(page);
    session.seen = { page, turn, lines: references(session.outline) };
    if (!diff || !before) return this.#give(session, page, session.outline);
    const had = new Set(before.split('\n'));
    const added = session.outline.split('\n').filter((line) => !had.has(line));
    return this.#give(session, page, added.length > 0 ? added.join('\n') : '(Nothing changed)');
  }

  /** What a reference stands for, in the words of the page, for a person who has to say yes. */
  target(service: Service, ref: string): Target {
    const session = this.#sessions.get(service.id);
    if (!session?.page) {
      throw new RemoraError('USAGE', `No page is open. Run: remora web open ${service.id}`);
    }
    const { page, seen } = session;
    const turn = this.#turns.get(page) ?? 0;
    if (!ref) return { page, turn, ref, what: 'whatever has the focus' };
    if (!/^(f\d+)?e\d+$/.test(ref)) {
      throw new RemoraError(
        'USAGE',
        `"${oneLine(ref, 30)}" isn't a reference. They look like e12.`,
      );
    }
    const what = seen?.page === page && seen.turn === turn ? seen.lines.get(ref) : undefined;
    if (what === undefined) throw gone(ref);
    return { page, turn, ref, what };
  }

  #element(service: Service, ref: string): Locator {
    return this.target(service, ref).page.locator(`aria-ref=${ref}`);
  }

  /** Someone may have said yes a while ago. The page has to be the one they said yes to. */
  async #same(
    session: Session,
    page: Page,
    { page: then, turn, ref, what }: Target,
  ): Promise<void> {
    const same = page === then && this.#turns.get(page) === turn;
    if (same && (!ref || references(await outline(page)).get(ref) === what)) return;
    session.seen = undefined;
    throw new RemoraError(
      'ERROR',
      'The page changed since you asked, so nothing was done. Take a new snapshot and ask again.',
    );
  }

  address(service: Service): string {
    return this.#sessions.get(service.id)?.page?.url() ?? '';
  }

  async follow(service: Service, ref: string) {
    await this.#ready(service);
    const href = await this.#found(
      this.#element(service, ref).evaluate(
        (el) => (el.closest('a[href]') as HTMLAnchorElement | null)?.href ?? '',
      ),
      ref,
    );
    if (!/^https?:/.test(href)) {
      throw new RemoraError('USAGE', `${ref} isn't a link. Pressing it is: remora web click`);
    }
    return this.open(service, href);
  }

  async #found<T>(work: Promise<T>, ref: string): Promise<T> {
    try {
      return await work;
    } catch (error) {
      const why = (error as Error).message;
      if (/aria-ref|No element|not found|detached|Timeout/i.test(why)) {
        throw gone(ref);
      }
      throw new RemoraError('ERROR', oneLine(why.split('\n')[0]!));
    }
  }

  async act(service: Service, action: string, target: Target, value: string): Promise<string> {
    const { session, page } = await this.#ready(service);
    await this.#same(session, page, target);
    const { ref } = target;
    if (action === 'press' && !ref) {
      await page.keyboard.press(value);
    } else {
      const element = page.locator(`aria-ref=${ref}`);
      const options = { timeout: ACT_MS };
      await this.#found(
        action === 'click'
          ? element.click(options)
          : action === 'fill'
            ? element.fill(value, options)
            : action === 'select'
              ? element.selectOption(value, options).then(() => {})
              : element.press(value, options),
        ref,
      );
    }
    await sleep(150);
    const now = await this.#page(session);
    await this.#settle(now);
    await this.#assess(service, now);
    return this.#summary(session, now);
  }

  async scroll(service: Service, where: string): Promise<string> {
    const { session, page } = await this.#ready(service);
    if (/^(f\d+)?e\d+$/.test(where)) {
      await this.#found(this.#element(service, where).scrollIntoViewIfNeeded(), where);
    } else {
      await page.evaluate((to) => {
        const step = innerHeight * 0.85;
        if (to === 'top') scrollTo(0, 0);
        else if (to === 'bottom') scrollTo(0, document.documentElement.scrollHeight);
        else scrollBy(0, to === 'up' ? -step : step);
      }, where);
    }
    await this.#settle(page);
    return this.#summary(session, page);
  }

  async waitFor(service: Service, text: string, seconds: number): Promise<string> {
    const { session, page } = await this.#ready(service);
    try {
      await page
        .getByText(text)
        .first()
        .waitFor({ timeout: seconds * 1000 });
    } catch {
      throw new RemoraError(
        'ERROR',
        `"${oneLine(text, 80)}" didn't appear within ${seconds} seconds.`,
      );
    }
    return this.#summary(session, page);
  }

  async back(service: Service): Promise<string> {
    const { session, page } = await this.#ready(service);
    await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await this.#settle(page);
    this.#onSite(service, page);
    return this.#summary(session, page);
  }

  async tabs(service: Service, choose: number | undefined): Promise<string> {
    const session = await this.#session(service);
    const pages = session.browser!.contexts()[0]!.pages();
    if (choose !== undefined) {
      const page = pages[choose - 1];
      if (!page) throw new RemoraError('USAGE', `There is no tab ${choose}.`);
      session.page = page;
    }
    const current = await this.#page(session);
    return pages
      .map((page, i) => {
        const url = page.url();
        const shown = visitable(service.web!, url) ? url : '(another site)';
        return `${page === current ? '*' : ' '} ${i + 1} ${shown}`;
      })
      .join('\n');
  }

  async screenshot(service: Service, ref: string | undefined, full: boolean): Promise<string> {
    const { page } = await this.#ready(service);
    const dir = privateDir(shotDir());
    for (const name of readdirSync(dir)) {
      const old = join(dir, name);
      if (statSync(old).mtimeMs < Date.now() - 86_400_000) rmSync(old, { force: true });
    }
    const path = join(dir, `${service.id}-${Date.now()}.png`);
    const image = ref
      ? await this.#found(this.#element(service, ref).screenshot({ timeout: PICTURE_MS }), ref)
      : await page.screenshot({ fullPage: full, timeout: ACT_MS }).catch(async () => {
          // Now and then Chrome doesn't draw a page until it's asked to show it.
          await page.bringToFront();
          return page.screenshot({ fullPage: full, timeout: PICTURE_MS }).catch(() => {
            throw new RemoraError('ERROR', "Chrome didn't draw the page in time. Try again.");
          });
        });
    writeFileSync(path, image, { mode: 0o600 });
    return path;
  }

  async html(service: Service, ref: string): Promise<string> {
    const { session, page } = await this.#ready(service);
    const html = await this.#found(
      this.#element(service, ref).evaluate((el) => {
        const copy = el.cloneNode(true) as Element;
        // What someone typed into a password field, and hidden tokens, are nobody's business.
        for (const input of [copy, ...copy.querySelectorAll('input')]) {
          if (/^(password|hidden)$/i.test(input.getAttribute('type') ?? '')) {
            input.removeAttribute('value');
          }
        }
        copy.querySelectorAll('script, style').forEach((one) => one.remove());
        return copy.outerHTML;
      }),
      ref,
    );
    return this.#give(session, page, html);
  }

  /** Lets go of the browser and brings its window up, so that a person has it to themselves. */
  async handOver(service: Service): Promise<void> {
    const before = this.#sessions.get(service.id)?.page?.url();
    const session = await this.#session(service, true);
    const page = await this.#page(session);
    // A window that had to be opened anew has the same tabs, but maybe another one in front.
    const wanted = before && visitable(service.web!, before) ? before : service.web!.start;
    if (page.url() !== wanted) await page.goto(wanted).catch(() => {});
    await page.bringToFront().catch(() => {});
    session.fence.rules.learning = true;
    clearTimeout(session.idle);
    await session.browser!.close();
    session.browser = undefined;
  }

  /** The person didn't finish. Their window stays for a while, inside the fence again. */
  letGo(id: string): void {
    const session = this.#sessions.get(id);
    if (!session) return;
    session.fence.rules.learning = false;
    clearTimeout(session.idle);
    session.idle = setTimeout(() => void this.close(id), IDLE_MS);
    session.idle.unref();
  }

  async takeBack(service: Service): Promise<string> {
    const session = await this.#session(service);
    const page = await this.#page(session);
    await this.#settle(page);
    const health = await this.#assess(service, page);
    if (health === 'needs_login')
      throw needsLogin(service, 'the site still shows its sign-in page');
    return this.#summary(session, page);
  }
}

/**
 * Turns on "Continue where you left off" in a new profile. Without it, Chrome on Windows forgets
 * every login that a site didn't put a date on as soon as the window closes. It has to be done in
 * Chrome's own settings: they are signed there, and a file from outside is ignored. This happens
 * before anyone signs in, in a browser that can't reach any site.
 */
async function keepLogins(profile: string): Promise<void> {
  const done = ['Preferences', 'Secure Preferences'].some((name) => {
    try {
      const file = readFileSync(join(profile, 'Default', name), 'utf8');
      const { session } = JSON.parse(file) as { session?: { restore_on_startup?: number } };
      return session?.restore_on_startup === 1;
    } catch {
      return false;
    }
  });
  if (done) return;
  const fence = new Fence({ learning: false, hosts: [], loads: [] });
  await fence.start();
  try {
    const port = await freePort();
    const chrome = startChrome({ profile, proxyPort: fence.port, debugPort: port, headless: true });
    const late = setTimeout(() => chrome.process.kill('SIGKILL'), 20_000);
    try {
      const address = `http://127.0.0.1:${port}`;
      while (!(await fetch(`${address}/json/version`).catch(() => undefined))?.ok) {
        if (chrome.process.exitCode !== null || chrome.process.signalCode !== null) return;
        await sleep(100);
      }
      const browser = await chromium.connectOverCDP(address, { noDefaults: true });
      const page = await browser.contexts()[0]!.newPage();
      await page.goto('chrome://settings/onStartup');
      await page.waitForFunction('globalThis.chrome?.settingsPrivate', null, { timeout: 5000 });
      await page.evaluate(
        "new Promise((done) => chrome.settingsPrivate.setPref('session.restore_on_startup', 1, '', done))",
      );
      const control = await browser.newBrowserCDPSession();
      // Tabs that are open at the end would be there again when the person signs in.
      for (const tab of browser.contexts()[0]!.pages()) await tab.close().catch(() => {});
      await control.send('Browser.close').catch(() => {});
    } catch {
      // Signing in still works. Some sites will only ask again sooner.
      chrome.process.kill('SIGKILL');
    }
    await chrome.exited;
    clearTimeout(late);
  } finally {
    fence.stop();
  }
}

/** Asks a browser that nothing controls to close. */
function quit(chrome: Chrome): void {
  // On Windows a signal kills. Without "/f", taskkill asks.
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(chrome.process.pid)], {
      stdio: 'ignore',
      windowsHide: true,
    }).on('error', () => {});
  } else chrome.process.kill('SIGTERM');
}

/** The tab that a person would be looking at. */
async function inFront(pages: Page[]): Promise<Page | undefined> {
  const seen = await Promise.all(
    pages.map((page) =>
      page.evaluate(() => document.visibilityState === 'visible').catch(() => false),
    ),
  );
  return pages.findLast((_page, i) => seen[i]) ?? pages.at(-1);
}

const gone = (ref: string) =>
  new RemoraError(
    'ERROR',
    `${ref} can't be used: it's gone, hidden or covered. Take a new snapshot.`,
  );

const SECRET_FIELDS =
  'input[type=password], input[autocomplete*=password], input[autocomplete=one-time-code], input[autocomplete=cc-number], input[autocomplete=cc-csc]';

/** The outline of a page, without what someone typed into a field for secrets. */
async function outline(page: Page): Promise<string> {
  const found = await Promise.all(
    page.frames().map((frame) =>
      frame
        .locator(SECRET_FIELDS)
        .evaluateAll((all) => all.map((one) => (one as HTMLInputElement).value))
        .catch(() => []),
    ),
  );
  const secrets = found.flat().filter(Boolean);
  const text = await page.ariaSnapshot({ mode: 'ai' });
  if (secrets.length === 0) return text;
  return text
    .split('\n')
    .map((line) => {
      const at = line.lastIndexOf(']: ');
      if (at < 0) return line;
      const value = line.slice(at + 3);
      const has = secrets.some(
        (one) => value.includes(one) || value.includes(JSON.stringify(one).slice(1, -1)),
      );
      return has ? `${line.slice(0, at)}]: (hidden by remora)` : line;
    })
    .join('\n');
}

/** Each reference with its role and name. A value or a focus may change without it being another. */
export function references(text: string): Map<string, string> {
  const all = new Map<string, string>();
  for (const line of text.split('\n')) {
    const ref = /\[ref=(\w+)\]/.exec(line)?.[1];
    if (!ref) continue;
    const what = line.slice(0, line.indexOf(`[ref=${ref}]`)).replace(/ \[active\]/, '');
    all.set(ref, oneLine(what.replace(/^\s*- '?/, '')));
  }
  return all;
}

const START_HELP =
  'Another window may still use this login. Close it and try again, or run: remora doctor';

const needsLogin = (service: Service, why: string) =>
  new RemoraError(
    'NEEDS_LOGIN',
    `The login for ${service.id} doesn't work any more: ${why}. A person has to run: remora login ${service.id}`,
  );

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether an address is part of the site. */
export function visitable(web: WebConfig, address: string): boolean {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  const local = localTarget(web);
  if (local) {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    if (`${url.hostname}:${port}` === local) return url.protocol === new URL(web.start).protocol;
  }
  return url.protocol === 'https:' && web.hosts.some((host) => underHost(url.hostname, host));
}

export function webUrl(service: Service, target: string | undefined): URL {
  const web = service.web!;
  if (!target) return new URL(web.start);
  const url = /^[a-z][a-z0-9+.-]*:/i.test(target)
    ? URL.canParse(target)
      ? new URL(target)
      : undefined
    : new URL(new URL(web.start).origin + (target.startsWith('/') ? '' : '/') + target);
  if (!url || !visitable(web, url.href)) {
    throw new RemoraError(
      'REFUSED',
      `${service.id} is only for ${web.hosts.join(', ')}, not ${oneLine(target, 100)}.`,
    );
  }
  return url;
}
