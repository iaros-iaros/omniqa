import type { Protocol } from "devtools-protocol";
import type { Connection } from "./connection.ts";
import { checkContextOptions, emulate, grantPermissions } from "./emulation.ts";
import { withTimeout } from "./errors.ts";
import { launch, type ConnectedBrowser, type LaunchOptions } from "./launch.ts";
import { ContextBase, filterCookies, isFor, type ContextOptions, type Cookie, type CookieParam, type HttpCredentials } from "./model.ts";
import type { Session } from "./connection.ts";
import { Page } from "./page.ts";

export type { ContextOptions, Cookie, CookieParam } from "./model.ts";

/**
 * A site's HTTP sign-in answered for one page. Chrome says that a request is challenged only to a session that pauses every
 * request, so each is paused and let go: one round trip a request, which only a context that has credentials pays. A
 * challenge of the credentials' own origin is answered with them, once a request; a proxy's, another site's, and a second one
 * for the same request (the site did not take the password) are cancelled, and the answer is the 401 itself. Unanswered, a
 * challenge fails the page's navigation and, on a script's request or an image, opens a prompt that holds the tab for good.
 */
function answerSignIn(session: Session, credentials: HttpCredentials): Promise<unknown> {
  const answered = new Set<string>();
  session.on("Fetch.requestPaused", ({ requestId }) => void session.send("Fetch.continueRequest", { requestId }).catch(() => undefined));
  session.on("Fetch.authRequired", ({ requestId, request, authChallenge }) => {
    const provide = authChallenge.source !== "Proxy" && !answered.has(requestId) && isFor(credentials, request.url);
    if (provide) answered.add(requestId);
    else answered.delete(requestId);
    void session.send("Fetch.continueWithAuth", { requestId, authChallengeResponse: provide ? { response: "ProvideCredentials", username: credentials.username, password: credentials.password } : { response: "CancelAuth" } }).catch(() => undefined);
  });
  return session.send("Fetch.enable", { handleAuthRequests: true });
}

/** A browser context over DevTools: its own cookies and storage, pages and init scripts. */
export class BrowserContext extends ContextBase {
  readonly id: string;
  readonly browser: Browser;
  readonly #initScripts: string[] = [];

  constructor(browser: Browser, id: string, options: ContextOptions) {
    super(options);
    this.browser = browser;
    this.id = id;
  }

  async newPage(): Promise<Page> {
    if (this.closed) throw new Error("browserContext.newPage: Target page, context or browser has been closed");
    const connection = this.browser.connection;
    const { targetId } = await connection.send("Target.createTarget", { url: "about:blank", browserContextId: this.id });
    const { sessionId } = await connection.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(this, connection.session(sessionId), targetId);
    this.browser.register(page);
    const { httpCredentials, ignoreHTTPSErrors } = this.options;
    // For the page's own session and again for each out-of-process iframe's: a frame of another site is the context's too.
    await page.init((session, main) => [
      emulate(session, this.options, main),
      // The certificate of a site nobody vouches for is taken by this page's own sessions: no other context's page takes it.
      ...(ignoreHTTPSErrors === true ? [session.send("Security.setIgnoreCertificateErrors", { ignore: true })] : []),
      ...(httpCredentials === undefined ? [] : [answerSignIn(session, httpCredentials)]),
      ...this.#initScripts.map((source) => session.send("Page.addScriptToEvaluateOnNewDocument", { source })),
    ]);
    this.pageOpened(page);
    return page;
  }

  override pages(): Page[] {
    return super.pages() as Page[];
  }

  async addInitScript(script: string | { content?: string } | ((arg: any) => unknown), arg?: unknown): Promise<void> {
    const source = ContextBase.initScriptSource(script, arg);
    this.#initScripts.push(source);
    // To every session of every page; an out-of-process iframe may go before its session answers.
    const add = (session: Session, own: boolean): Promise<unknown> => (own ? session.send("Page.addScriptToEvaluateOnNewDocument", { source }) : session.send("Page.addScriptToEvaluateOnNewDocument", { source }).catch(() => undefined));
    await Promise.all(this.pages().flatMap((p) => p.sessions().map((session) => add(session, session === p.session))));
  }

  async addCookies(cookies: CookieParam[]): Promise<void> {
    await this.browser.connection.send("Storage.setCookies", { browserContextId: this.id, cookies: cookies.map((c) => ({ name: c.name, value: c.value, ...(c.url === undefined ? {} : { url: c.url }), ...(c.domain === undefined ? {} : { domain: c.domain }), ...(c.path === undefined ? {} : { path: c.path }), ...(c.expires === undefined || c.expires < 0 ? {} : { expires: c.expires }), ...(c.httpOnly === undefined ? {} : { httpOnly: c.httpOnly }), ...(c.secure === undefined ? {} : { secure: c.secure }), ...(c.sameSite === undefined ? {} : { sameSite: c.sameSite }) })) });
  }

  async cookies(urls?: string | string[]): Promise<Cookie[]> {
    const { cookies } = await this.browser.connection.send("Storage.getCookies", { browserContextId: this.id });
    return filterCookies(cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.session ? -1 : c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite ?? "Lax" })), urls);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pages()) {
      await this.browser.closeTarget(page.targetId);
      page.didClose();
    }
    await this.browser.connection.send("Target.disposeBrowserContext", { browserContextId: this.id }).catch(() => undefined);
    this.browser.contextClosed(this);
  }
}

/** The browser, launched here or connected to: contexts and their pages over one connection. */
export class Browser {
  readonly connection: Connection;
  readonly version: string;
  readonly #launched: ConnectedBrowser;
  readonly #contexts = new Set<BrowserContext>();
  readonly #pages = new Map<string, Page>();

  constructor(launched: ConnectedBrowser) {
    this.#launched = launched;
    this.connection = launched.connection;
    this.version = launched.version;
    this.connection.on("Target.detachedFromTarget", ({ sessionId, targetId }) => {
      if (targetId !== undefined) this.#pages.get(targetId)?.didClose();
      // Chrome answers nothing more on a session whose target is gone: a command still in flight there (an evaluation the page
      // never finished) would wait for good, and with it a crawl or a session that has no timeout of its own. After the page
      // knows it is closed, so that the command ends with the closed error.
      this.connection.failSession(sessionId, "Target page, context or browser has been closed");
    });
    this.connection.on("Browser.downloadWillBegin", ({ frameId }) => {
      for (const page of this.#pages.values()) page.downloadBegan(frameId);
    });
    // ponytail: a popup one of our pages opens is closed as it appears; a Page for it, with its own session, if a product's flow ever needs the popup itself.
    this.connection.on("Target.targetCreated", ({ targetInfo }) => {
      if (targetInfo.type === "page" && targetInfo.openerId !== undefined && this.#pages.has(targetInfo.openerId)) void this.connection.send("Target.closeTarget", { targetId: targetInfo.targetId }).catch(() => undefined);
    });
  }

  /** Target discovery, for the popups. Within `timeout` ms, as the launch before it: a browser that answered its first command and then nothing held its caller for good. */
  init(timeout = 30_000): Promise<unknown> {
    return withTimeout(this.connection.send("Target.setDiscoverTargets", { discover: true }), timeout, "Target.setDiscoverTargets");
  }

  async newContext(options: ContextOptions = {}): Promise<BrowserContext> {
    checkContextOptions(options);
    const { browserContextId } = await this.connection.send("Target.createBrowserContext", { disposeOnDetach: true });
    // ponytail: downloads are denied; a download directory and a Download object when a product's export needs testing.
    await this.connection.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId, eventsEnabled: true });
    if (options.permissions !== undefined && options.permissions.length > 0) await grantPermissions(this.connection, browserContextId, options.permissions);
    const context = new BrowserContext(this, browserContextId, options);
    this.#contexts.add(context);
    return context;
  }

  /** A page in a context of its own, closed with the page. */
  async newPage(options: ContextOptions = {}): Promise<Page> {
    const context = await this.newContext(options);
    const page = await context.newPage();
    page.ownedContext = context;
    return page;
  }

  contexts(): BrowserContext[] {
    return [...this.#contexts];
  }

  register(page: Page): void {
    this.#pages.set(page.targetId, page);
  }

  contextClosed(context: BrowserContext): void {
    this.#contexts.delete(context);
  }

  async closeTarget(targetId: string): Promise<void> {
    this.#pages.delete(targetId);
    await this.connection.send("Target.closeTarget", { targetId }).catch(() => undefined);
  }

  async close(): Promise<void> {
    for (const page of this.#pages.values()) page.didClose();
    this.#pages.clear();
    this.#contexts.clear();
    await this.#launched.close();
  }
}

/** Launch the pinned Chrome for Testing (or `executablePath`) and wrap it. */
export async function launchBrowser(options: LaunchOptions = {}): Promise<Browser> {
  const browser = new Browser(await launch(options));
  try {
    await browser.init(options.timeout);
  } catch (err) {
    await browser.close();
    throw err;
  }
  return browser;
}

export type { Protocol };
