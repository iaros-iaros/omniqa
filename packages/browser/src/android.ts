import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Connection, WebSocketTransport } from "./connection.ts";
import { Browser } from "./context.ts";
import type { ConnectedBrowser } from "./launch.ts";

const run = promisify(execFile);

/** `adb` of the SDK the environment names (`ANDROID_HOME`, else `ANDROID_SDK_ROOT`), else the one on PATH. */
export function adbPath(env: Record<string, string | undefined> = process.env): string {
  const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT;
  if (sdk !== undefined) {
    const exe = join(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
    if (existsSync(exe)) return exe;
  }
  return "adb";
}

/**
 * Attach to a browser that listens on a DevTools url (`--remote-debugging-port` elsewhere, Chrome on a phone behind `adb forward`):
 * `/json/version` names its browser WebSocket, retried until `timeout` since Chrome opens the socket a moment after it starts.
 */
export async function connectBrowser(url: string, timeout = 30_000): Promise<ConnectedBrowser> {
  const version = `${url.replace(/^ws/, "http").replace(/\/$/, "")}/json/version`;
  const deadline = Date.now() + timeout;
  let wsUrl: string | undefined;
  while (wsUrl === undefined) {
    try {
      // Each attempt gives up after two seconds, or a quarter second past the deadline at most.
      const res = await fetch(version, { signal: AbortSignal.timeout(Math.max(250, Math.min(2_000, deadline - Date.now()))) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      wsUrl = ((await res.json()) as { webSocketDebuggerUrl?: string }).webSocketDebuggerUrl;
      if (wsUrl === undefined) throw new Error("no webSocketDebuggerUrl in the answer");
    } catch (err) {
      const cause = (err as Error & { cause?: Error }).cause;
      const why = `${(err as Error).message}${cause === undefined ? "" : ` (${cause.message})`}`;
      if (Date.now() >= deadline) throw new Error(`${version} did not answer within ${timeout} ms: ${why}`, { cause: err });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  const connection = new Connection(await WebSocketTransport.connect(wsUrl, timeout));
  let product: string;
  let timer: NodeJS.Timeout | undefined;
  try {
    // The first command has the timeout too, as a launch's: a browser that opened its socket and then answered nothing held its caller for good.
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${wsUrl} did not answer Browser.getVersion within ${timeout} ms`)), timeout);
    });
    ({ product } = await Promise.race([connection.send("Browser.getVersion"), late]));
  } catch (err) {
    connection.close("closed");
    throw err;
  } finally {
    clearTimeout(timer);
  }
  return {
    connection,
    version: product,
    async close() {
      connection.close("closed");
    },
  };
}

/** One adb call; a missing adb and a failed command are named with the fix or adb's own words. `env` sits on top of this process's (PATH, HOME and adb's own key stay). */
/** How long one adb call may take, in ms: a device that stopped talking, or an adb server that hangs, held its caller for good. */
const ADB_TIMEOUT = 30_000;

async function adb(o: { env: Record<string, string | undefined> | undefined; serial?: string | undefined; timeout?: number | undefined }, ...args: string[]): Promise<string> {
  const child = { ...process.env, ...o.env };
  const full = [...(o.serial === undefined ? [] : ["-s", o.serial]), ...args];
  const timeout = o.timeout ?? ADB_TIMEOUT;
  try {
    return (await run(adbPath(child), full, { env: child, timeout })).stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (e.code === "ENOENT") throw new Error("adb not found: install the Android SDK platform-tools and set ANDROID_HOME, or put adb on PATH", { cause: err });
    if (e.killed === true) throw new Error(`adb ${full.join(" ")}: no answer within ${timeout} ms`, { cause: err });
    throw new Error(`adb ${full.join(" ")}: ${(e.stderr ?? e.message).trim()}`, { cause: err });
  }
}

export interface AdbDevice {
  serial: string;
  /** `device` when ready; `unauthorized` until the phone's USB debugging prompt is accepted; `offline` when the connection dropped. */
  state: string;
}

/** What `adb devices` lists: every serial with its state (the header and daemon lines dropped). */
export async function adbDevices(env?: Record<string, string | undefined>): Promise<AdbDevice[]> {
  return (await adb({ env }, "devices")).split("\n").map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length === 2 && parts[0] !== "List").map(([serial, state]) => ({ serial: serial as string, state: state as string }));
}

const STATE_HINT: Record<string, string> = { unauthorized: "accept the USB debugging prompt on the phone", offline: "reconnect it (adb reconnect)" };
const describeDevice = (d: AdbDevice): string => (d.state === "device" ? d.serial : `${d.serial} (${d.state}${STATE_HINT[d.state] === undefined ? "" : `: ${STATE_HINT[d.state]}`})`);

/** The device a project runs on: the named serial, else the only ready one; the error names what adb lists, a state that is not ready with its fix. */
export function androidDevice(devices: AdbDevice[], serial?: string): string {
  if (serial !== undefined) {
    const named = devices.find((d) => d.serial === serial);
    if (named === undefined) throw new Error(`no Android device ${JSON.stringify(serial)}: adb devices lists ${devices.map(describeDevice).join(", ") || "none"}`);
    if (named.state !== "device") throw new Error(`Android device ${JSON.stringify(serial)} is ${named.state}${STATE_HINT[named.state] === undefined ? "" : `: ${STATE_HINT[named.state]}`}`);
    return serial;
  }
  const ready = devices.filter((d) => d.state === "device");
  if (ready.length === 0) throw new Error(devices.length === 0 ? "no Android device: start an emulator or plug one in with USB debugging on (adb devices lists none)" : `no Android device ready: adb devices lists ${devices.map(describeDevice).join(", ")}`);
  if (ready.length > 1) throw new Error(`more than one Android device (${ready.map((d) => d.serial).join(", ")}): name one with android: { serial }`);
  return (ready[0] as AdbDevice).serial;
}

/** A port adb printed for `forward tcp:0` or `reverse tcp:0`; anything else (nothing, a warning) is an error naming the call. */
function portFrom(out: string, call: string): number {
  const text = out.trim();
  if (!/^\d+$/.test(text)) throw new Error(`adb ${call} printed ${JSON.stringify(text)} instead of a port`);
  return Number(text);
}

/** The version of a package on the device (`dumpsys package`), undefined when it is not installed. */
export async function packageVersion(serial: string, pkg = "com.android.chrome", env?: Record<string, string | undefined>): Promise<string | undefined> {
  return /versionName=(\S+)/.exec(await adb({ env, serial }, "shell", "dumpsys", "package", pkg))?.[1];
}

export interface AndroidOptions {
  /** The device as `adb devices` lists it; default: the only one. */
  serial?: string;
  /** The browser's package; default Chrome (`com.android.chrome`). */
  package?: string;
  /** A port of this machine the device should reach (`adb reverse`): an environment served on localhost. The device's own port for it is `reversedPort`, chosen by the device (a fixed one is refused when taken). */
  reverse?: number;
  /** How long Chrome may take to open its DevTools socket, and adb to answer each call, in ms (default 30 s). */
  timeout?: number;
  /** Variables on top of this process's environment for adb (`ANDROID_HOME`, a `PATH`); never instead of it. */
  env?: Record<string, string | undefined>;
}

/** The real Chrome of an Android device, with what `adb` set up for it. */
export class AndroidBrowser extends Browser {
  readonly serial: string;
  /** With `reverse`: the port on the device that reaches `reverse` on this machine. */
  readonly reversedPort: number | undefined;

  constructor(connected: ConnectedBrowser, serial: string, reversedPort: number | undefined) {
    super(connected);
    this.serial = serial;
    this.reversedPort = reversedPort;
  }
}

/**
 * The real Chrome of an Android device or emulator: `adb` brings it up, forwards its DevTools socket
 * (`localabstract:chrome_devtools_remote`) to a port here, and the driver speaks to it over Bun's WebSocket as it does over the pipe.
 * Verified on Chrome 156 of a Play Store emulator image: contexts, downloads, cookies and emulation answer per context like Chrome for
 * Testing does, so a page there behaves as a desktop page with `viewport: null` (nothing is emulated over the real screen).
 * ponytail: Chrome keeps running after close with its own profile and tabs (a product that needs a cold start: `am force-stop` first;
 * a signed-in Chrome stays signed in across runs); one device per browser, a serial per project when a run needs two phones.
 */
export async function connectAndroid(o: AndroidOptions = {}): Promise<AndroidBrowser> {
  const pkg = o.package ?? "com.android.chrome";
  const serial = androidDevice(await adbDevices(o.env), o.serial);
  // Every call names the device that was found, also where the caller named none: adb refuses a call without one as soon as
  // a second device is attached, ready or not (a phone that still waits for its debugging prompt).
  const call = (...args: string[]): Promise<string> => adb({ env: o.env, serial, timeout: o.timeout }, ...args);
  // Chrome's socket exists only while Chrome runs: its launcher activity brings it up, or to the front, without opening a tab (a VIEW intent would add one per connect).
  const started = await call("shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1");
  if (/No activities found|aborted/.test(started)) throw new Error(`Chrome (${pkg}) is not installed on ${serial}: ${started.trim().split("\n").at(-1)}`);
  const port = portFrom(await call("forward", "tcp:0", "localabstract:chrome_devtools_remote"), "forward tcp:0 localabstract:chrome_devtools_remote");
  const undo: (() => Promise<unknown>)[] = [() => call("forward", "--remove", `tcp:${port}`).catch(() => undefined)];
  let reversedPort: number | undefined;
  let browser: AndroidBrowser | undefined;
  try {
    if (o.reverse !== undefined) {
      // tcp:0 lets the device pick its port: a fixed one is refused with "Address already in use" when anything on the device holds it.
      reversedPort = portFrom(await call("reverse", "tcp:0", `tcp:${o.reverse}`), `reverse tcp:0 tcp:${o.reverse}`);
      undo.unshift(() => call("reverse", "--remove", `tcp:${reversedPort}`).catch(() => undefined));
    }
    const connected = await connectBrowser(`http://127.0.0.1:${port}`, o.timeout);
    browser = new AndroidBrowser({
      ...connected,
      async close() {
        await connected.close();
        for (const step of undo) await step();
      },
    }, serial, reversedPort);
    await browser.init(o.timeout);
    return browser;
  } catch (err) {
    // The browser's close undoes the forward and the reverse; before it exists, undo them here.
    if (browser !== undefined) await browser.close();
    else for (const step of undo) await step();
    const m = /^(\S+) did not answer within (\d+) ms: ([\s\S]*)$/.exec((err as Error).message);
    throw new Error(m === null ? `Chrome (${pkg}) on ${serial}: ${(err as Error).message}` : `Chrome (${pkg}) on ${serial} did not answer ${m[1]} within ${m[2]} ms (${m[3]}): is it installed and allowed to start?`, { cause: err });
  }
}
