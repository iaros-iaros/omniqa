import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, createWriteStream, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { extractZip } from "./zip.ts";

/**
 * The pins, and the sha256 of the pinned download that is checked: Firefox's is its publisher's own (Mozilla's SHA256SUMS).
 * ponytail: Chrome for Testing publishes no checksum; its archive comes from the address its own version list names.
 */
const PINS = JSON.parse(readFileSync(new URL("../browsers.json", import.meta.url), "utf8")) as { chrome: string; firefox: string; sha256: { firefox: Record<Platform, string> } };

/** The Chrome for Testing version this OmniQA pins: one per release, bumped on purpose. */
export const CHROME_VERSION = PINS.chrome;
/** The Firefox release this OmniQA pins for the optional Firefox tier (stock Firefox from archive.mozilla.org). */
export const FIREFOX_VERSION = PINS.firefox;

/** Chrome for Testing's platform names. */
export type Platform = "mac-arm64" | "mac-x64" | "linux64" | "linux-arm64";

export function platformKey(platform: string = process.platform, arch: string = process.arch): Platform {
  if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : "mac-x64";
  if (platform === "linux") return arch === "arm64" ? "linux-arm64" : "linux64";
  throw new Error(`${platform === "win32" ? "Windows" : platform} is not supported: run OmniQA on macOS or Linux`);
}

/** `OMNIQA_BROWSERS_PATH`, else `~/.cache/omniqa/browsers`. */
export function browsersDir(env: Record<string, string | undefined> = process.env): string {
  return env.OMNIQA_BROWSERS_PATH === undefined ? join(homedir(), ".cache", "omniqa", "browsers") : resolve(env.OMNIQA_BROWSERS_PATH);
}

export interface Where {
  version?: string;
  platform?: Platform;
  env?: Record<string, string | undefined>;
}

export function chromeDir(o: Where = {}): string {
  return join(browsersDir(o.env), `chrome-${o.version ?? CHROME_VERSION}`);
}

/** The pinned Chrome's executable in the cache (whether or not it is installed yet). */
export function executablePath(o: Where = {}): string {
  const platform = o.platform ?? platformKey();
  const inside = platform.startsWith("mac") ? join("Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing") : "chrome";
  return join(chromeDir(o), `chrome-${platform}`, inside);
}

export function firefoxDir(o: Where = {}): string {
  return join(browsersDir(o.env), `firefox-${o.version ?? FIREFOX_VERSION}`);
}

/** The pinned Firefox's executable in the cache: the app bundle on macOS, the `firefox` folder of the tarball on Linux. */
export function firefoxExecutablePath(o: Where = {}): string {
  const platform = o.platform ?? platformKey();
  return join(firefoxDir(o), ...(platform.startsWith("mac") ? ["Firefox.app", "Contents", "MacOS", "firefox"] : ["firefox", "firefox"]));
}

const ENDPOINT = "https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json";
const MOZILLA = "https://archive.mozilla.org/pub/firefox/releases";

interface KnownGood {
  versions: { version: string; revision: string; downloads: { chrome?: { platform: string; url: string }[] } }[];
}

export interface InstallOptions extends Where {
  /** Chrome: the Chrome for Testing JSON endpoint; Firefox: the releases folder of Mozilla's archive (tests point them at a local server). */
  endpoint?: string;
  log?: (line: string) => void;
  /** Download again over an existing install. */
  force?: boolean;
  /** The sha256 the archive must have, for a release other than the pinned one (whose checksum is pinned with it). */
  sha256?: string;
}

/** Mozilla's archive for a release and platform: one universal dmg for macOS, a tar.xz per Linux architecture. ponytail: no Windows, as Chrome's install (platformKey refuses it); Mozilla ships an installer there, which an `OMNIQA_FIREFOX_PATH`-style override of the executable would sidestep. */
export function firefoxArchive(version: string, platform: Platform, endpoint = MOZILLA): { url: string; kind: "tar.xz" | "dmg" } {
  if (platform.startsWith("mac")) return { url: `${endpoint}/${version}/mac/en-US/${encodeURIComponent(`Firefox ${version}.dmg`)}`, kind: "dmg" };
  return { url: `${endpoint}/${version}/${platform === "linux-arm64" ? "linux-aarch64" : "linux-x86_64"}/en-US/firefox-${version}.tar.xz`, kind: "tar.xz" };
}

const size = (bytes: number): string => (bytes >= 2 * 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${Math.round(bytes / 1024)} KB`);

/** `url` into `file`, with the size and every tenth percent logged. */
async function download(url: string, file: string, what: string, log: (line: string) => void): Promise<void> {
  // The reason by its code (a refused or timed-out connection, a certificate), which Bun's fetch has on the error itself.
  const response = await fetch(url).catch((err: Error & { code?: string }) => {
    throw new Error(`the download of ${url} failed (${err.code ?? err.message}); try again`, { cause: err });
  });
  if (!response.ok || response.body === null) throw new Error(`the download of ${url} answered HTTP ${response.status}`);
  const total = Number(response.headers.get("content-length") ?? 0);
  log(`downloading ${what} (${total === 0 ? "size unknown" : size(total)})`);
  let done = 0;
  let shown = -1;
  const progress = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      done += chunk.length;
      const percent = total === 0 ? 0 : Math.floor((done / total) * 10) * 10;
      if (percent !== shown) {
        shown = percent;
        log(`${percent}%`);
      }
      callback(null, chunk);
    },
  });
  // ponytail: one attempt; a broken connection is the user's to retry (the message names the url).
  await pipeline(Readable.fromWeb(response.body as ReadableStream), progress, createWriteStream(file));
  if (total === 0) log(`${size(done)} downloaded`);
}

interface Archive {
  url: string;
  /** The folder the archive becomes, e.g. `chrome-156.0.8078.4`. */
  dir: string;
  executable: string;
  /** `chrome 156.0.8078.4`, the name of every line. */
  what: string;
  platform: Platform;
  /** What the download must hash to; nothing is unpacked from one that does not. */
  sha256?: string | undefined;
  unpack(archive: string, into: string): Promise<void>;
}

/** Download an archive into the cache and unpack it; a no-op when its executable exists. Every install stages in a folder of its own and moves the result into place in one rename: two at once (two checkouts, two sessions) cannot damage each other, and the loser keeps the winner's. */
async function installArchive(a: Archive, o: InstallOptions): Promise<{ executable: string; installed: boolean }> {
  if (existsSync(a.executable) && o.force !== true) return { executable: a.executable, installed: false };
  const log = o.log ?? (() => undefined);
  await mkdir(dirname(a.dir), { recursive: true });
  const stage = mkdtempSync(`${a.dir}.`);
  const archive = join(stage, "archive");
  const unpacked = join(stage, "unpacked");
  try {
    await download(a.url, archive, `${a.what} for ${a.platform}`, log);
    if (a.sha256 !== undefined) {
      const hash = createHash("sha256");
      await pipeline(createReadStream(archive), hash);
      const got = hash.digest("hex");
      if (got !== a.sha256) throw new Error(`the download of ${a.url} is not the ${a.what} that was pinned (its sha256 is ${got}, not ${a.sha256}): nothing was installed`);
    }
    await mkdir(unpacked, { recursive: true });
    await a.unpack(archive, unpacked);
    if (o.force === true) rmSync(a.dir, { recursive: true, force: true });
    try {
      renameSync(unpacked, a.dir);
    } catch (err) {
      if (!existsSync(a.executable)) throw err;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  if (!existsSync(a.executable)) throw new Error(`the archive of ${a.what} for ${a.platform} has no ${a.executable}`);
  log(`installed ${a.what}: ${a.executable}`);
  return { executable: a.executable, installed: true };
}

/** Download the pinned Chrome for Testing for this platform into the cache and unpack it; a no-op when its executable exists. */
export async function installChrome(o: InstallOptions = {}): Promise<{ executable: string; installed: boolean }> {
  const version = o.version ?? CHROME_VERSION;
  const platform = o.platform ?? platformKey();
  const executable = executablePath({ version, platform, env: o.env });
  if (existsSync(executable) && o.force !== true) return { executable, installed: false };
  const endpoint = o.endpoint ?? ENDPOINT;
  const known = await fetch(endpoint);
  if (!known.ok) throw new Error(`Chrome for Testing's version list ${endpoint} answered HTTP ${known.status}`);
  const found = ((await known.json()) as KnownGood).versions.find((v) => v.version === version)?.downloads.chrome?.find((d) => d.platform === platform);
  if (found === undefined) throw new Error(`Chrome for Testing has no ${version} for ${platform}`);
  return installArchive({ url: found.url, dir: chromeDir({ version, env: o.env }), executable, what: `chrome ${version}`, platform, unpack: async (archive, into) => void (await extractZip(archive, into)) }, o);
}

const run = promisify(execFile);

/** The tarball through `tar` (xz is in every Linux base image); the dmg mounted read-only by `hdiutil` outside the stage (so the stage's removal never meets a volume), the app bundle copied out with its symlinks, the image detached whatever happened (three tries: the finder of a busy Mac holds a fresh volume for a moment). */
async function unpackFirefox(kind: "tar.xz" | "dmg", archive: string, into: string): Promise<void> {
  if (kind === "tar.xz") {
    await run("tar", ["-xJf", archive, "-C", into]);
    return;
  }
  const mount = mkdtempSync(join(tmpdir(), "omniqa-firefox-dmg-"));
  await run("hdiutil", ["attach", "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", mount, archive]);
  try {
    cpSync(join(mount, "Firefox.app"), join(into, "Firefox.app"), { recursive: true, verbatimSymlinks: true });
  } finally {
    let detached = false;
    for (let attempt = 0; attempt < 3 && !detached; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500));
      detached = await run("hdiutil", ["detach", mount, "-force"]).then(() => true, () => false);
    }
    if (detached) rmSync(mount, { recursive: true, force: true });
    else process.stderr.write(`omniqa install: the Firefox image is still mounted at ${mount}; detach it with hdiutil detach\n`);
  }
}

/** Download the pinned Firefox release for this platform from Mozilla's archive into the cache, check it against the checksum pinned with the release (Mozilla's own, from the SHA256SUMS beside the archives) and unpack it; a no-op when its executable exists. */
export async function installFirefox(o: InstallOptions = {}): Promise<{ executable: string; installed: boolean }> {
  const version = o.version ?? FIREFOX_VERSION;
  const platform = o.platform ?? platformKey();
  const { url, kind } = firefoxArchive(version, platform, o.endpoint);
  return installArchive({ url, dir: firefoxDir({ version, env: o.env }), executable: firefoxExecutablePath({ version, platform, env: o.env }), what: `firefox ${version}`, platform, sha256: o.sha256 ?? (version === FIREFOX_VERSION ? PINS.sha256.firefox[platform] : undefined), unpack: (archive, into) => unpackFirefox(kind, archive, into) }, o);
}

/** The shared libraries Chrome needs on Linux, per distribution, as Playwright's registry lists them for its Chromium (nativeDeps.ts, 1.64.1). */
export const LINUX_DEPS: Record<string, string[]> = {
  "ubuntu22.04": ["libasound2", "libatk-bridge2.0-0", "libatk1.0-0", "libatspi2.0-0", "libcairo2", "libcups2", "libdbus-1-3", "libdrm2", "libgbm1", "libglib2.0-0", "libnspr4", "libnss3", "libpango-1.0-0", "libwayland-client0", "libx11-6", "libxcb1", "libxcomposite1", "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2"],
  "ubuntu24.04": ["libasound2t64", "libatk-bridge2.0-0t64", "libatk1.0-0t64", "libatspi2.0-0t64", "libcairo2", "libcups2t64", "libdbus-1-3", "libdrm2", "libgbm1", "libglib2.0-0t64", "libnspr4", "libnss3", "libpango-1.0-0", "libx11-6", "libxcb1", "libxcomposite1", "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2"],
  "ubuntu26.04": ["libasound2t64", "libatk-bridge2.0-0t64", "libatk1.0-0t64", "libatspi2.0-0t64", "libcairo2", "libcups2t64", "libdbus-1-3", "libdrm2", "libgbm1", "libglib2.0-0t64", "libnspr4", "libnss3", "libpango-1.0-0", "libx11-6", "libxcb1", "libxcomposite1", "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2"],
  debian12: ["libasound2", "libatk-bridge2.0-0", "libatk1.0-0", "libatspi2.0-0", "libcairo2", "libcups2", "libdbus-1-3", "libdrm2", "libgbm1", "libglib2.0-0", "libnspr4", "libnss3", "libpango-1.0-0", "libx11-6", "libxcb1", "libxcomposite1", "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2"],
  debian13: ["libasound2t64", "libatk-bridge2.0-0t64", "libatk1.0-0t64", "libatspi2.0-0t64", "libcairo2", "libcups2t64", "libdbus-1-3", "libdrm2", "libgbm1", "libglib2.0-0t64", "libnspr4", "libnss3", "libpango-1.0-0", "libx11-6", "libxcb1", "libxcomposite1", "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2"],
};

/** The shared libraries stock Firefox needs on Linux, per distribution, as Playwright's registry lists them (nativeDeps.ts, 1.64.1). */
export const FIREFOX_LINUX_DEPS: Record<string, string[]> = {
  "ubuntu22.04": ["ffmpeg", "libasound2", "libatk1.0-0", "libcairo-gobject2", "libcairo2", "libdbus-1-3", "libdbus-glib-1-2", "libfontconfig1", "libfreetype6", "libgdk-pixbuf-2.0-0", "libglib2.0-0", "libgtk-3-0", "libpango-1.0-0", "libpangocairo-1.0-0", "libx11-6", "libx11-xcb1", "libxcb-shm0", "libxcb1", "libxcomposite1", "libxcursor1", "libxdamage1", "libxext6", "libxfixes3", "libxi6", "libxrandr2", "libxrender1", "libxtst6"],
  "ubuntu24.04": ["libasound2t64", "libatk1.0-0t64", "libavcodec60", "libcairo-gobject2", "libcairo2", "libdbus-1-3", "libfontconfig1", "libfreetype6", "libgdk-pixbuf-2.0-0", "libglib2.0-0t64", "libgtk-3-0t64", "libpango-1.0-0", "libpangocairo-1.0-0", "libx11-6", "libx11-xcb1", "libxcb-shm0", "libxcb1", "libxcomposite1", "libxcursor1", "libxdamage1", "libxext6", "libxfixes3", "libxi6", "libxrandr2", "libxrender1"],
  "ubuntu26.04": ["libasound2t64", "libatk1.0-0t64", "libavcodec62", "libcairo-gobject2", "libcairo2", "libdbus-1-3", "libfontconfig1", "libfreetype6", "libgdk-pixbuf-2.0-0", "libglib2.0-0t64", "libgtk-3-0t64", "libpango-1.0-0", "libpangocairo-1.0-0", "libx11-6", "libx11-xcb1", "libxcb-shm0", "libxcb1", "libxcomposite1", "libxcursor1", "libxdamage1", "libxext6", "libxfixes3", "libxi6", "libxrandr2", "libxrender1"],
  debian12: ["libasound2", "libatk1.0-0", "libavcodec59", "libcairo-gobject2", "libcairo2", "libdbus-1-3", "libdbus-glib-1-2", "libfontconfig1", "libfreetype6", "libgdk-pixbuf-2.0-0", "libglib2.0-0", "libgtk-3-0", "libharfbuzz0b", "libpango-1.0-0", "libpangocairo-1.0-0", "libx11-6", "libx11-xcb1", "libxcb-shm0", "libxcb1", "libxcomposite1", "libxcursor1", "libxdamage1", "libxext6", "libxfixes3", "libxi6", "libxrandr2", "libxrender1", "libxtst6"],
  debian13: ["libasound2", "libatk1.0-0t64", "libavcodec61", "libcairo-gobject2", "libcairo2", "libdbus-1-3", "libdbus-glib-1-2", "libfontconfig1", "libfreetype6", "libgdk-pixbuf-2.0-0", "libglib2.0-0t64", "libgtk-3-0t64", "libharfbuzz0b", "libpango-1.0-0", "libpangocairo-1.0-0", "libx11-6", "libx11-xcb1", "libxcb-shm0", "libxcb1", "libxcomposite1", "libxcursor1", "libxdamage1", "libxext6", "libxfixes3", "libxi6", "libxrandr2", "libxrender1", "libxtst6"],
};

/** The package list for the distribution `/etc/os-release` describes: the exact release, else the newest known one of that distribution below it; undefined for a distribution the table does not know. */
export function linuxDeps(osRelease: string, browser: "chrome" | "firefox" = "chrome"): { distro: string; packages: string[] } | undefined {
  const table = browser === "firefox" ? FIREFOX_LINUX_DEPS : LINUX_DEPS;
  const field = (name: string): string | undefined => osRelease.match(new RegExp(`^${name}="?([^"\\n]*)"?$`, "m"))?.[1];
  const id = field("ID");
  const version = field("VERSION_ID");
  if (id === undefined || version === undefined || (id !== "ubuntu" && id !== "debian")) return undefined;
  const distro = `${id}${version}`;
  const known = Object.keys(table).filter((k) => k.startsWith(id)).map((k) => ({ k, n: Number(k.slice(id.length)) })).toSorted((a, b) => a.n - b.n);
  const match = table[distro] === undefined ? known.filter((x) => x.n <= Number(version)).at(-1)?.k : distro;
  return match === undefined ? undefined : { distro, packages: table[match] as string[] };
}
