import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { Connection, PipeTransport, WebSocketTransport, type Transport } from "./connection.ts";
import { executablePath } from "./install.ts";
import { chromiumSwitches } from "./vendor/chromiumSwitches.ts";

export interface LaunchOptions {
  /** Default: the pinned Chrome for Testing in the cache (omniqa install). */
  executablePath?: string;
  /** Default true. */
  headless?: boolean;
  /** Chromium switches on top of the vendored list. */
  args?: string[];
  /** Default: a temporary profile, removed on close. */
  userDataDir?: string;
  /** `pipe` (default): `--remote-debugging-pipe`; `port`: `--remote-debugging-port=0` over Bun's WebSocket, what a remote browser speaks. */
  transport?: "pipe" | "port";
  /** Keep Chrome's sandbox (default false: `--no-sandbox`, Playwright's default too, since containers and root have none to offer). */
  sandbox?: boolean;
  /** How long the browser may take to answer its first command, in ms (default 30 s). */
  timeout?: number;
}

/** What the page model needs of a browser, launched here or reached over a DevTools url (`connectBrowser`, `connectAndroid`). */
export interface ConnectedBrowser {
  connection: Connection;
  /** `Browser.getVersion`'s product, e.g. `Chrome/156.0.8078.4`. */
  version: string;
  /** Ends the connection and whatever was set up for it. Safe to call twice or after a crash. */
  close(): Promise<void>;
}

export interface LaunchedBrowser extends ConnectedBrowser {
  pid: number;
  userDataDir: string;
  /** With `transport: "port"`, the DevTools WebSocket url. */
  wsUrl?: string;
  /** `Browser.close`, the exit (a kill after 5 s), then the temporary profile removed. Safe to call twice or after a crash. */
  close(): Promise<void>;
}

const HEADLESS = ["--headless", "--hide-scrollbars", "--mute-audio"];

/** The first line of stderr matching `pattern`'s group (Chrome's `DevTools listening on ws://…`, Firefox's `WebDriver BiDi listening on ws://…`). */
export function urlFromStderr(stderr: Readable, pattern: RegExp): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    const onData = (chunk: string): void => {
      text += chunk;
      const m = pattern.exec(text);
      if (m !== null) {
        stderr.off("data", onData);
        resolve(m[1] as string);
      }
    };
    stderr.on("data", onData);
  });
}

function spawned(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}

/**
 * What this process started and must not leave behind: the process `pid` is ended and the folder `remove` removed once this
 * process is gone, however it went: an exit, an uncaught exception, a signal, a kill. A helper process of its own does it:
 * it waits on a pipe this process holds, and the pipe closes with this process whatever ended it. So no listener for a signal
 * or for the exit is installed here: a host that listens for a signal itself (omniqa serve waits for its jobs) still gets
 * it first and alone, a script that never yields is still stopped by Ctrl-C, and a killed process is cleaned up after too.
 * The function returned calls the helper off (what it watched was closed and removed in the ordinary way).
 * ponytail: POSIX; where there is no /bin/sh nothing watches, as before.
 */
export function atProcessEnd(pid: number | undefined, remove: string | undefined): () => void {
  // A line on the pipe: called off. Its end without one: this process is gone. The browser's helpers may still write for a
  // moment after it is killed, and how long that moment is nobody says: with one retry a second later a profile was still
  // there three seconds after its run on a busy Linux runner (CI, 2026-11-18). The folder is removed until it is still
  // gone a second later (what is written after a removal makes it again), ten times at most.
  const watch = 'if read -r _; then exit 0; fi; [ -n "$1" ] && kill -9 "$1" 2>/dev/null; if [ -n "$2" ]; then n=0; while [ "$n" -lt 10 ]; do rm -rf "$2" 2>/dev/null; sleep 1; [ -e "$2" ] || break; n=$((n + 1)); done; fi';
  // Detached: a signal sent to this process's group (Ctrl-C at a terminal) must not end the helper before its work.
  const helper = spawn("/bin/sh", ["-c", watch, "omniqa-at-end", pid === undefined ? "" : String(pid), remove ?? ""], { stdio: ["pipe", "ignore", "ignore"], detached: true });
  helper.on("error", () => undefined);
  helper.stdin?.on("error", () => undefined);
  // Neither the helper nor its pipe keeps this process from ending.
  helper.unref();
  (helper.stdin as (Writable & { unref?(): void }) | null)?.unref?.();
  return () => void helper.stdin?.end("done\n");
}

/** A browser process both launches share: spawned with stderr tailed, killed with this process, waited for; its deadline for a first answer. */
export interface BrowserProcess {
  readonly pid: number;
  readonly stderr: Readable;
  /** The child's stdio streams (Chrome's pipe ends are 3 and 4). */
  readonly stdio: ChildProcess["stdio"];
  /** The last 2 KB of stderr. */
  tail(): string;
  /** The process ended: the reason names the signal or code; `clean` for code 0. */
  readonly exited: Promise<{ why: string; clean: boolean }>;
  /** `work` within the timeout, or the process is killed and the reason carries stderr's last line. */
  within<T>(work: Promise<T>, what: string): Promise<T>;
  /** A failed launch: killed, waited for, its pipes closed, cleaned up. */
  abandon(): Promise<void>;
  /** A clean end: `quit` (the protocol's close), the exit (a kill after 5 s), its pipes closed, the hook off, the cleanup. */
  end(quit: () => Promise<void>): Promise<void>;
}

/** `temporary` is the profile made for this run: removed once the browser has gone, also when this process ends without closing it. */
export async function startBrowser(exe: string, args: string[], o: { name: string; timeout: number; stdio: StdioOptions; env?: NodeJS.ProcessEnv; temporary?: string }): Promise<BrowserProcess> {
  const { temporary } = o;
  const cleanup = async (): Promise<void> => {
    if (temporary !== undefined) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  };
  const child = spawn(exe, args, { stdio: o.stdio, ...(o.env === undefined ? {} : { env: o.env }) });
  try {
    await spawned(child);
  } catch (err) {
    await cleanup();
    throw new Error(`could not start ${exe}: ${(err as Error).message}`, { cause: err });
  }
  // The pipe closes with this process, so Chrome follows it out; on the port path (and for Firefox) nothing would, and the
  // profile stays either way: hence the watch.
  const forget = atProcessEnd(child.pid, temporary);
  const stderr = child.stderr as Readable;
  stderr.setEncoding("utf8");
  let tail = "";
  stderr.on("data", (chunk: string) => {
    tail = (tail + chunk).slice(-2048);
  });
  const exited = new Promise<{ why: string; clean: boolean }>((resolve) => child.once("exit", (code, signal) => resolve({ why: `${o.name} exited (${signal ?? code})`, clean: code === 0 })));
  // A process the browser left behind (a helper, a fork of Chrome that never became a browser) holds the other ends of these pipes, and an open pipe keeps this process from ending: they are closed here once the browser is gone.
  const release = (): void => {
    for (const stream of child.stdio) stream?.destroy();
  };
  return {
    pid: child.pid as number,
    stderr,
    stdio: child.stdio,
    exited,
    tail: () => tail,
    async within<T>(work: Promise<T>, what: string): Promise<T> {
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${exe} did not ${what} within ${o.timeout} ms${tail.trim() === "" ? "" : `: ${tail.trim().split("\n").at(-1)}`}`)), o.timeout);
      });
      try {
        return await Promise.race([work, expired]);
      } finally {
        clearTimeout(timer);
      }
    },
    async abandon() {
      child.kill("SIGKILL");
      await exited;
      release();
      await cleanup();
      // Called off last: a process that ends in the middle of the above still has its folder removed.
      forget();
    },
    async end(quit) {
      // The kill is armed before the quit command: a browser that keeps its socket open but never answers goes the same way.
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {
        await quit().catch(() => undefined);
        if (child.exitCode === null && child.signalCode === null) await exited;
      } finally {
        clearTimeout(timer);
      }
      release();
      await cleanup();
      forget();
    },
  };
}

/** Closes `connection` when the process ends: a clean exit is its own reason; a crash carries the last line of stderr. The transport's end waits briefly for the exit, whose signal or code is the better reason (the pipe ends a tick before the process does). */
export function closeWithProcess(proc: BrowserProcess, transport: Transport, connection: { close(reason: string): void }): void {
  const gone = ({ why, clean }: { why: string; clean: boolean }): void => connection.close(clean || proc.tail().trim() === "" ? why : `${why}: ${proc.tail().trim().split("\n").at(-1)}`);
  transport.ended = () => void Promise.race([proc.exited, new Promise<{ why: string; clean: boolean }>((resolve) => setTimeout(() => resolve({ why: "the browser connection closed", clean: true }), 1_000).unref())]).then(gone);
  void proc.exited.then(gone);
}

/** Start the browser with Playwright's switch list and a profile of its own, and connect. */
export async function launch(o: LaunchOptions = {}): Promise<LaunchedBrowser> {
  const exe = o.executablePath ?? executablePath();
  const timeout = o.timeout ?? 30_000;
  const temporary = o.userDataDir === undefined;
  const userDataDir = o.userDataDir ?? (await mkdtemp(join(tmpdir(), "omniqa-chrome-")));
  const port = o.transport === "port";
  const args = [...chromiumSwitches(), ...(o.sandbox === true ? [] : ["--no-sandbox"]), ...(o.headless === false ? [] : HEADLESS), `--user-data-dir=${userDataDir}`, port ? "--remote-debugging-port=0" : "--remote-debugging-pipe", ...(o.args ?? []), "about:blank"];
  const proc = await startBrowser(exe, args, { name: "Chrome", timeout, stdio: port ? ["ignore", "ignore", "pipe"] : ["ignore", "ignore", "pipe", "pipe", "pipe"], ...(temporary ? { temporary: userDataDir } : {}) });
  let wsUrl: string | undefined;
  let transport: Transport;
  try {
    if (port) {
      wsUrl = await proc.within(Promise.race([urlFromStderr(proc.stderr, /DevTools listening on (ws:\/\/\S+)/), proc.exited.then(({ why }) => Promise.reject(new Error(`${why} before its DevTools url: ${proc.tail().trim()}`)))]), "print its DevTools url");
      transport = await WebSocketTransport.connect(wsUrl, timeout);
    } else transport = new PipeTransport(proc.stdio[3] as Writable, proc.stdio[4] as Readable);
  } catch (err) {
    await proc.abandon();
    throw err;
  }
  const connection = new Connection(transport);
  closeWithProcess(proc, transport, connection);
  let version: string;
  try {
    version = (await proc.within(connection.send("Browser.getVersion"), "answer Browser.getVersion")).product;
  } catch (err) {
    await proc.abandon();
    throw err;
  }
  return {
    connection,
    pid: proc.pid,
    version,
    userDataDir,
    ...(wsUrl === undefined ? {} : { wsUrl }),
    async close() {
      await proc.end(async () => {
        if (!connection.closed) await connection.send("Browser.close");
      });
      connection.close("closed");
    },
  };
}
