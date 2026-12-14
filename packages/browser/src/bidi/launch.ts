import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketTransport, type Transport } from "../connection.ts";
import { guardSource } from "../injected.ts";
import { firefoxExecutablePath } from "../install.ts";
import { closeWithProcess, startBrowser, urlFromStderr } from "../launch.ts";
import { createProfile } from "../vendor/firefoxPrefs.ts";
import { BidiConnection } from "./connection.ts";

// The launch follows Playwright 1.64.1's bidiFirefox.ts (packages/playwright-core/src/server/bidi, Apache-2.0): a stock Firefox with
// Puppeteer's profile prefs (vendor/firefoxPrefs.ts), --remote-debugging-port=0, the endpoint line on stderr, one session.

export interface FirefoxLaunchOptions {
  /** Default: the pinned Firefox in the cache (omniqa install firefox). */
  executablePath?: string;
  /** Default true. */
  headless?: boolean;
  /** Firefox arguments on top of the driver's. */
  args?: string[];
  /** Default: a temporary profile, removed on close. */
  userDataDir?: string;
  /** How long Firefox may take to print its endpoint and answer session.new, in ms (default 30 s). */
  timeout?: number;
}

export interface LaunchedFirefox {
  connection: BidiConnection;
  /** `session.new`'s browserVersion, e.g. `159.0.1`. */
  version: string;
  /** The browser's own user agent. */
  userAgent: string;
  pid: number;
  userDataDir: string;
  /** The `ws://…` endpoint Firefox printed (the session lives at `/session`). */
  wsUrl: string;
  /** `browser.close`, the exit (a kill after 5 s), then the temporary profile removed. Safe to call twice or after a crash. */
  close(): Promise<void>;
}

/**
 * OmniQA's prefs on top of Puppeteer's: a light colour scheme and no reduced motion whatever the host prefers (Playwright's
 * defaults; Firefox has no per-context override of either, so a context asking for dark or reduce is refused), and no download
 * panel. ponytail: the whole browser is light; a dark-scheme context would need its own Firefox.
 */
const PREFS: Record<string, unknown> = {
  "layout.css.prefers-color-scheme.content-override": 1,
  "ui.prefersReducedMotion": 0,
  "browser.download.alwaysOpenPanel": false,
  // Overlay scrollbars, so the viewport is the size asked for (a classic scrollbar takes 15 px of it in headless).
  "ui.useOverlayScrollbars": 1,
  "widget.gtk.overlay-scrollbars.enabled": true,
};

/** The events the driver listens to, subscribed once for every context the session will see. */
const EVENTS = ["browsingContext", "network", "log", "script"];

/** Start a stock Firefox with a profile of its own, connect to its WebDriver BiDi endpoint and open the session. */
export async function startFirefox(o: FirefoxLaunchOptions = {}): Promise<LaunchedFirefox> {
  const exe = o.executablePath ?? firefoxExecutablePath();
  const timeout = o.timeout ?? 30_000;
  const temporary = o.userDataDir === undefined;
  const userDataDir = o.userDataDir ?? (await mkdtemp(join(tmpdir(), "omniqa-firefox-")));
  await createProfile({ path: userDataDir, preferences: PREFS });
  const args = ["--remote-debugging-port=0", o.headless === false ? "--foreground" : "--headless", "--profile", userDataDir, "-no-remote", ...(o.args ?? []), "about:blank"];
  // Playwright's environment: the crash reporter quiet, and no Snap variables (they confuse a Firefox that is not the Snap one).
  const env: NodeJS.ProcessEnv = { ...process.env, MOZ_CRASHREPORTER: "1", MOZ_CRASHREPORTER_NO_REPORT: "1", MOZ_CRASHREPORTER_SHUTDOWN: "1" };
  if (process.platform === "linux") {
    delete env.SNAP_NAME;
    delete env.SNAP_INSTANCE_NAME;
  }
  const proc = await startBrowser(exe, args, { name: "Firefox", timeout, stdio: ["ignore", "ignore", "pipe"], env, ...(temporary ? { temporary: userDataDir } : {}) });
  let wsUrl: string;
  let transport: Transport;
  try {
    wsUrl = await proc.within(Promise.race([urlFromStderr(proc.stderr, /WebDriver BiDi listening on (ws:\/\/\S+)/), proc.exited.then(({ why }) => Promise.reject(new Error(`${why} before its WebDriver BiDi url: ${proc.tail().trim()}`)))]), "print its WebDriver BiDi url");
    transport = await WebSocketTransport.connect(`${wsUrl}/session`, timeout);
  } catch (err) {
    await proc.abandon();
    throw err;
  }
  const connection = new BidiConnection(transport);
  closeWithProcess(proc, transport, connection);
  let version: string;
  let userAgent: string;
  try {
    // No certificate is taken on trust, as on Chrome: a run that accepted any would not notice who answers for production.
    const { capabilities } = await proc.within(connection.send<{ capabilities: { browserVersion: string; userAgent: string } }>("session.new", { capabilities: { alwaysMatch: { acceptInsecureCerts: false, unhandledPromptBehavior: { default: "ignore" } } } }), "answer session.new");
    version = capabilities.browserVersion;
    userAgent = capabilities.userAgent;
    // A site that asks for a sign-in over HTTP opens a prompt nobody can answer, and the navigation waited for it until its
    // timeout: every challenge is intercepted (below) and answered by the browser's contexts (bidi/page.ts), with a context's
    // credentials or by cancelling it, so the page is the 401 itself.
    // Response bodies are kept for `response.text()`: one collector for the session, 20 MB per response as Chrome's limit (bidiBrowser.ts).
    // The session's setup has the launch's deadline too: a Firefox that answered its first command and then nothing held its caller for good.
    await proc.within(Promise.all([connection.send("session.subscribe", { events: EVENTS }), connection.send("network.addDataCollector", { dataTypes: ["response"], maxEncodedDataSize: 20_000_000 }), connection.send("network.addIntercept", { phases: ["authRequired"] }), connection.send("script.addPreloadScript", { functionDeclaration: `() => ${guardSource()}` })]), "set its session up");
  } catch (err) {
    await proc.abandon();
    throw err;
  }
  return {
    connection,
    version,
    userAgent,
    pid: proc.pid,
    userDataDir,
    wsUrl,
    async close() {
      await proc.end(async () => {
        if (!connection.closed) await connection.send("browser.close");
      });
      connection.close("closed");
    },
  };
}
