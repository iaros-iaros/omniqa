import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";
import type { Connection, Session } from "../src/connection.ts";
import { executablePath, firefoxExecutablePath } from "../src/install.ts";
import { launchBrowser as launchChrome, type Browser } from "../src/context.ts";
import { launchFirefox, type Browser as FirefoxBrowser } from "../src/bidi/page.ts";

export interface ZipFixtureEntry {
  /** A directory ends with `/`. */
  name: string;
  data?: string;
  /** The Unix permission bits of a file (default 0o644). */
  mode?: number;
  /** The link's target: the entry is a symlink. */
  symlink?: string;
  deflate?: boolean;
}

/** A zip the way Chrome for Testing's are made: a Unix archiver's modes in the external attributes, symlinks as stored entries whose data is the target, no data descriptors, no zip64. */
export function writeZip(file: string, entries: ZipFixtureEntry[]): void {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const directory = e.name.endsWith("/");
    const raw = Buffer.from(e.symlink ?? e.data ?? "", "utf8");
    const method = e.deflate === true ? 8 : 0;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(e.name, "utf8");
    const mode = e.symlink !== undefined ? 0o120777 : directory ? 0o040755 : 0o100000 | (e.mode ?? 0o644);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(file, Buffer.concat([...locals, directory, end]));
}

/** The browser tests need the pinned Chrome once: the error says how. */
export function ensureChrome(): void {
  if (!existsSync(executablePath())) throw new Error("Chrome for Testing is not installed: run ./install.sh (or bin/omniqa install)");
}

/** The driver the shared tests run on: Chrome over DevTools, or Firefox over BiDi with `OMNIQA_DRIVER=firefox` (CI runs the suites twice). */
export const isFirefox = process.env.OMNIQA_DRIVER === "firefox";

export function launchBrowser(): Promise<Browser | FirefoxBrowser> {
  if (isFirefox) {
    const skip = firefoxSkip();
    if (skip !== false) throw new Error(skip);
    return launchFirefox();
  }
  ensureChrome();
  return launchChrome();
}

/** The Firefox tier is optional: its tests skip, saying how to install the pinned Firefox, where it is missing (CI installs it). */
export function firefoxSkip(): string | false {
  return existsSync(firefoxExecutablePath()) ? false : "the pinned Firefox is not installed: run bin/omniqa install firefox";
}

export interface TestPage {
  session: Session;
  navigate(url: string): Promise<void>;
  close(): Promise<void>;
}

/** A page in its own browser context, attached in flat mode with Page and Runtime enabled. */
export async function openPage(connection: Connection): Promise<TestPage> {
  const { browserContextId } = await connection.send("Target.createBrowserContext");
  const { targetId } = await connection.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await connection.send("Target.attachToTarget", { targetId, flatten: true });
  const session = connection.session(sessionId);
  await session.send("Page.enable");
  await session.send("Runtime.enable");
  return {
    session,
    async navigate(url) {
      const loaded = new Promise<void>((resolve) => {
        const off = session.on("Page.loadEventFired", () => {
          off();
          resolve();
        });
      });
      await session.send("Page.navigate", { url });
      await loaded;
    },
    async close() {
      await connection.send("Target.closeTarget", { targetId });
      await connection.send("Target.disposeBrowserContext", { browserContextId });
    },
  };
}

/** Evaluate an expression in the page and return its value; a thrown error is thrown here with its text. */
export async function evaluate(page: TestPage, expression: string): Promise<unknown> {
  const { result, exceptionDetails } = await page.session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails !== undefined) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

/**
 * A process of its own that runs `before`, starts a browser (`start`, an expression that gives one), says where it is and then
 * does `then`; `signal` is sent a moment after it has started. How it ended, what it printed after, and what is left of the
 * browser and its profile once they had twelve seconds to go (what is left is removed until it is gone, a second apart).
 */
export async function leftBy(start: string, then: string, signal?: NodeJS.Signals, before = ""): Promise<{ signal: NodeJS.Signals | null; said: string; browser: boolean; profile: boolean }> {
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `${before} const browser = await ${start}; console.log(JSON.stringify({ pid: browser.pid, profile: browser.userDataDir })); ${then}`], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  const ended = new Promise<NodeJS.Signals | null>((resolve) => holder.once("close", (_code, by) => resolve(by)));
  const started = await new Promise<{ pid: number; profile: string }>((resolve, reject) => {
    holder.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("\n")) resolve(JSON.parse(out.slice(0, out.indexOf("\n"))) as { pid: number; profile: string });
    });
    holder.once("close", (code) => reject(new Error(`the holder ended (${code}) before its browser started`)));
  });
  if (signal !== undefined) {
    // What `then` set going (a loop that never yields) has begun by now.
    await new Promise((resolve) => setTimeout(resolve, 300));
    holder.kill(signal);
  }
  const by = await ended;
  // What the process left is removed a moment after it is gone, not before.
  const gone = (): boolean => {
    try {
      process.kill(started.pid, 0);
      return false;
    } catch {
      return !existsSync(started.profile);
    }
  };
  for (let i = 0; i < 240 && !gone(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  let browser = true;
  try {
    process.kill(started.pid, 0);
  } catch {
    browser = false;
  }
  return { signal: by, said: out.slice(out.indexOf("\n") + 1).trim(), browser, profile: existsSync(started.profile) };
}
