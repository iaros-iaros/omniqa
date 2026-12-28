import type { APIRequestContext } from "@omniqa/browser";
import type { BrowserLike, ContextOptions } from "./driver.ts";
import type { Engine } from "@omniqa/core";
import { expectLogin, fillCode, fillWho, layerOver, SIGNED_UP, type LoginOptions } from "./crawl.ts";
import { createWebEngine } from "./engine.ts";
import { pageApi } from "./page-api.ts";
import { contextOptionsFor, seedContext, type ContextSeed } from "./seed.ts";

export interface SessionOptions {
  testIdAttribute: string;
  /** Upload paths in recordings are relative to this directory. */
  rootDir: string;
  /** product.yaml accounts, resolved. */
  accounts: Record<string, Record<string, string>>;
  /** Where the login form lives (product.yaml crawl.login_path). */
  loginPath: string;
  /** What a signed-in visitor alone sees (product.yaml crawl.signed_in), when the product names it. */
  signedIn?: string;
  /** A device descriptor to spread into the context, e.g. devices["iPhone 15"]. */
  device?: ContextOptions;
  /** Device descriptors by project name, e.g. { mobile: devices["iPhone 15"] }; `device` is the fallback. */
  devices?: Record<string, ContextOptions | undefined>;
  /** The environment's cookies and localStorage, set on every context before its first navigation. */
  seed?: ContextSeed;
  /** The hosts the product links to that its owner lets a test open (`tests: true` in `.omniqa/approved-hosts.yaml`): `navigate` opens them too. */
  linkedHosts?: string[];
}

/** One browser context driven by the agent outside omniqa test: the MCP authoring session today. */
export interface SessionPage {
  engine: Engine;
  /** The request API over the page's own fetch (its cookies, Origin and Referer): what a sign-up or an API call from the session goes through. */
  api: APIRequestContext;
  goto(path: string): Promise<void>;
  /** Where the page is now. */
  url(): string;
  /** Log in as a product.yaml account, or with the fields of an account the session signed up, through the crawl's login heuristic; with `expect: "failure"` (a wrong password, an account the product refuses) the error the page shows is returned. */
  logIn(account: string | Record<string, string>, o?: LoginOptions): Promise<string>;
  /** What lies over the whole of the open page, as a visitor sees it (`div "We use cookies…"`): a notice to answer before anything else; "" where nothing does. */
  cover(): Promise<string>;
  /** Reads the page again: what changed outside it (an admin's action) shows. */
  reload(): Promise<void>;
  /** Types an address into the page's email field: a mail step. */
  fillEmail(address: string): Promise<void>;
  /** Types a one-time code into the page's field or boxes for it, then presses Enter: a mail step. */
  fillCode(code: string): Promise<void>;
  /** Close the context; resolves to the console and network lines captured. */
  close(): Promise<{ console: string[]; network: string[] }>;
}

export interface BrowserSession {
  open(o: { baseUrl: string; project?: string }): Promise<SessionPage>;
}

/**
 * Browser sessions outside omniqa test: one context per `open` with console errors, page errors, failed
 * requests and 4xx/5xx responses captured, the project's device applied, and login through the crawl's heuristic.
 */
export function createBrowserSession(browser: BrowserLike, o: SessionOptions): BrowserSession {
  return {
    async open({ baseUrl, project }): Promise<SessionPage> {
      const device = (project === undefined ? undefined : o.devices?.[project]) ?? o.device;
      const context = await browser.newContext({ baseURL: baseUrl, ...device, ...contextOptionsFor(o.seed, baseUrl) });
      if (o.seed !== undefined) await seedContext(context, o.seed, baseUrl);
      const page = await context.newPage();
      const consoleLines: string[] = [];
      const network: string[] = [];
      // ponytail: errors and warnings only; info and debug logs of a busy site would drown the lines that explain a failure.
      page.on("console", (m) => {
        if (m.type() === "error" || m.type() === "warning") consoleLines.push(`console.${m.type()}: ${m.text()}`);
      });
      page.on("pageerror", (err) => consoleLines.push(`pageerror: ${err.message}`));
      page.on("requestfailed", (r) => network.push(`request failed: ${r.method()} ${r.url()} — ${r.failure()?.errorText ?? "unknown"}`));
      page.on("response", (r) => {
        if (r.status() >= 400) network.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`);
      });
      return {
        engine: createWebEngine(page, { testIdAttribute: o.testIdAttribute, rootDir: o.rootDir, baseURL: baseUrl, ...(o.linkedHosts === undefined ? {} : { linkedHosts: o.linkedHosts }) }),
        api: pageApi(page, baseUrl),
        async goto(path) {
          await page.goto(path);
        },
        url: () => page.url(),
        async logIn(account, options = {}) {
          const fields = typeof account === "string" ? o.accounts[account] : account;
          if (fields === undefined) throw new Error(`account ${JSON.stringify(account)} is not in product.yaml`);
          return expectLogin(page, baseUrl, o.loginPath, fields, typeof account === "string" ? account : SIGNED_UP, { ...options, ...(o.signedIn === undefined ? {} : { signedIn: o.signedIn }) });
        },
        cover: () => page.evaluate(layerOver),
        async reload() {
          await page.reload();
        },
        fillEmail: (address) => fillWho(page, "email", address),
        fillCode: (code) => fillCode(page, code),
        async close() {
          await context.close();
          return { console: consoleLines, network };
        },
      };
    },
  };
}
