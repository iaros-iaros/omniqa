import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browsersDir, CHROME_VERSION, executablePath, FIREFOX_LINUX_DEPS, FIREFOX_VERSION, firefoxArchive, firefoxExecutablePath, installChrome, installFirefox, LINUX_DEPS, linuxDeps, platformKey } from "../src/install.ts";
import { writeZip } from "./helpers.ts";

let server: Server;
let base: string;
let downloads = 0;
let firefoxDownloads = 0;
before(async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-cft-"));
  const zip = join(dir, "chrome-mac-arm64.zip");
  writeZip(zip, [
    { name: "chrome-mac-arm64/" },
    { name: "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", data: "#!/bin/sh\necho Chrome/1.2.3.4\n", mode: 0o755, deflate: true },
    { name: "chrome-mac-arm64/Google Chrome for Testing.app/Contents/Frameworks/Versions/Current", symlink: "1.2.3.4" },
  ]);
  // Firefox's archives as Mozilla ships them: a tarball with a `firefox` folder, a dmg with the app bundle (built here on macOS only).
  mkdirSync(join(dir, "tar", "firefox"), { recursive: true });
  writeFileSync(join(dir, "tar", "firefox", "firefox"), "#!/bin/sh\necho Mozilla Firefox 9.9.9\n", { mode: 0o755 });
  const tarball = join(dir, "firefox-9.9.9.tar.xz");
  execFileSync("tar", ["-cJf", tarball, "-C", join(dir, "tar"), "firefox"]);
  const dmg = join(dir, "Firefox 9.9.9.dmg");
  if (process.platform === "darwin") {
    mkdirSync(join(dir, "dmg", "Firefox.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(dir, "dmg", "Firefox.app", "Contents", "MacOS", "firefox"), "#!/bin/sh\necho Mozilla Firefox 9.9.9\n", { mode: 0o755 });
    execFileSync("hdiutil", ["create", "-srcfolder", join(dir, "dmg"), "-volname", "Firefox", "-quiet", dmg]);
  }
  server = createServer((req, res) => {
    if (req.url === "/versions.json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ versions: [{ version: "1.2.3.4", revision: "1", downloads: { chrome: [{ platform: "mac-arm64", url: `${base}/chrome-mac-arm64.zip` }, { platform: "linux64", url: `${base}/chrome-linux64.zip` }] } }] }));
    } else if (req.url === "/chrome-mac-arm64.zip") {
      downloads++;
      res.setHeader("content-length", String(statSync(zip).size));
      res.end(readFileSync(zip));
    } else if (req.url === "/9.9.9/linux-x86_64/en-US/firefox-9.9.9.tar.xz" || (req.url === "/9.9.9/mac/en-US/Firefox%209.9.9.dmg" && existsSync(dmg))) {
      firefoxDownloads++;
      const file = req.url.endsWith(".dmg") ? dmg : tarball;
      res.setHeader("content-length", String(statSync(file).size));
      res.end(readFileSync(file));
    } else {
      res.statusCode = 404;
      res.end("nope");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
});
after(() => server.close());

test("the pin, the platform key and the cache layout", () => {
  assert.match(CHROME_VERSION, /^\d+\.\d+\.\d+\.\d+$/);
  assert.equal(platformKey("darwin", "arm64"), "mac-arm64");
  assert.equal(platformKey("darwin", "x64"), "mac-x64");
  assert.equal(platformKey("linux", "x64"), "linux64");
  assert.equal(platformKey("linux", "arm64"), "linux-arm64");
  assert.throws(() => platformKey("win32", "x64"), /Windows is not supported: run OmniQA on macOS or Linux/);
  assert.equal(browsersDir({ OMNIQA_BROWSERS_PATH: "/tmp/b" }), "/tmp/b");
  assert.equal(browsersDir({ OMNIQA_BROWSERS_PATH: "cache/b" }), join(process.cwd(), "cache", "b"), "a relative path means the same folder from every directory");
  assert.match(browsersDir({}), /[/\\]\.cache[/\\]omniqa[/\\]browsers$/);
  assert.equal(executablePath({ version: "9.0.0.1", platform: "mac-arm64", env: { OMNIQA_BROWSERS_PATH: "/tmp/b" } }), "/tmp/b/chrome-9.0.0.1/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
  assert.equal(executablePath({ version: "9.0.0.1", platform: "linux64", env: { OMNIQA_BROWSERS_PATH: "/tmp/b" } }), "/tmp/b/chrome-9.0.0.1/chrome-linux64/chrome");
});

test("installChrome downloads the pinned build for the platform with progress, unpacks it with modes and symlinks, is a no-op the second time, and downloads again with force", async () => {
  const env = { OMNIQA_BROWSERS_PATH: await mkdtemp(join(tmpdir(), "omniqa-browsers-")) };
  const lines: string[] = [];
  const o = { version: "1.2.3.4", platform: "mac-arm64" as const, env, endpoint: `${base}/versions.json`, log: (line: string) => void lines.push(line) };
  const first = await installChrome(o);
  assert.equal(first.installed, true);
  assert.equal(first.executable, executablePath({ version: "1.2.3.4", platform: "mac-arm64", env }));
  assert.ok(existsSync(first.executable));
  assert.equal(statSync(first.executable).mode & 0o777, 0o755);
  assert.match(lines[0]!, /^downloading chrome 1\.2\.3\.4 for mac-arm64 \(\d+ KB\)$/);
  assert.ok(lines.includes("100%"), lines.join("\n"));
  assert.match(lines.at(-1)!, /^installed chrome 1\.2\.3\.4: .*Google Chrome for Testing$/);
  assert.deepEqual(readdirSync(env.OMNIQA_BROWSERS_PATH), ["chrome-1.2.3.4"], "the staging folder with the archive is gone");
  assert.equal(downloads, 1);
  const again = await installChrome(o);
  assert.deepEqual(again, { executable: first.executable, installed: false });
  assert.equal(downloads, 1);
  await installChrome({ ...o, force: true });
  assert.equal(downloads, 2);
});

test("a version or platform the endpoint does not offer, an endpoint that fails and one that cannot be reached are clear errors", async () => {
  const env = { OMNIQA_BROWSERS_PATH: await mkdtemp(join(tmpdir(), "omniqa-browsers-")) };
  await assert.rejects(installChrome({ version: "9.9.9.9", platform: "mac-arm64", env, endpoint: `${base}/versions.json` }), /Chrome for Testing has no 9\.9\.9\.9 for mac-arm64/);
  await assert.rejects(installChrome({ version: "1.2.3.4", platform: "mac-x64", env, endpoint: `${base}/versions.json` }), /Chrome for Testing has no 1\.2\.3\.4 for mac-x64/);
  await assert.rejects(installChrome({ version: "1.2.3.4", platform: "linux64", env, endpoint: `${base}/versions.json` }), /download of .*chrome-linux64\.zip answered HTTP 404/);
  await assert.rejects(installChrome({ version: "1.2.3.4", platform: "mac-arm64", env, endpoint: `${base}/missing.json` }), /answered HTTP 404/);
  // A port nothing listens on (bound once, and released): the error names the url and the reason, not just "fetch failed".
  const closed = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
  await assert.rejects(installFirefox({ version: "9.9.9", platform: "linux64", env, endpoint: `http://127.0.0.1:${closed}` }), new RegExp(`^Error: the download of http://127\\.0\\.0\\.1:${closed}/9\\.9\\.9/linux-x86_64/en-US/firefox-9\\.9\\.9\\.tar\\.xz failed \\(ECONNREFUSED\\); try again$`));
});

test("the Firefox pin, its cache layout and Mozilla's archive urls", () => {
  assert.match(FIREFOX_VERSION, /^\d+\.\d+(\.\d+)?$/);
  assert.equal(firefoxExecutablePath({ version: "9.9.9", platform: "mac-arm64", env: { OMNIQA_BROWSERS_PATH: "/tmp/b" } }), "/tmp/b/firefox-9.9.9/Firefox.app/Contents/MacOS/firefox");
  assert.equal(firefoxExecutablePath({ version: "9.9.9", platform: "linux-arm64", env: { OMNIQA_BROWSERS_PATH: "/tmp/b" } }), "/tmp/b/firefox-9.9.9/firefox/firefox");
  assert.deepEqual(firefoxArchive("9.9.9", "linux64"), { url: "https://archive.mozilla.org/pub/firefox/releases/9.9.9/linux-x86_64/en-US/firefox-9.9.9.tar.xz", kind: "tar.xz" });
  assert.deepEqual(firefoxArchive("9.9.9", "linux-arm64"), { url: "https://archive.mozilla.org/pub/firefox/releases/9.9.9/linux-aarch64/en-US/firefox-9.9.9.tar.xz", kind: "tar.xz" });
  assert.deepEqual(firefoxArchive("9.9.9", "mac-x64", base), { url: `${base}/9.9.9/mac/en-US/Firefox%209.9.9.dmg`, kind: "dmg" });
});

test("installFirefox downloads Mozilla's archive for the platform and unpacks it (tar.xz on Linux, the dmg on macOS), is a no-op the second time, downloads again with force, and names a missing release", async () => {
  const env = { OMNIQA_BROWSERS_PATH: await mkdtemp(join(tmpdir(), "omniqa-browsers-")) };
  const lines: string[] = [];
  const o = { version: "9.9.9", platform: "linux64" as const, env, endpoint: base, log: (line: string) => void lines.push(line) };
  const first = await installFirefox(o);
  assert.equal(first.installed, true);
  assert.equal(first.executable, firefoxExecutablePath({ version: "9.9.9", platform: "linux64", env }));
  assert.equal(statSync(first.executable).mode & 0o777, 0o755);
  assert.match(lines[0]!, /^downloading firefox 9\.9\.9 for linux64 \(\d+ KB\)$/);
  assert.ok(lines.includes("100%"), lines.join("\n"));
  assert.match(lines.at(-1)!, /^installed firefox 9\.9\.9: .*firefox-9\.9\.9\/firefox\/firefox$/);
  assert.deepEqual(readdirSync(env.OMNIQA_BROWSERS_PATH), ["firefox-9.9.9"], "the staging folder with the archive is gone");
  assert.equal(firefoxDownloads, 1);
  assert.deepEqual(await installFirefox(o), { executable: first.executable, installed: false });
  assert.equal(firefoxDownloads, 1);
  await installFirefox({ ...o, force: true });
  assert.equal(firefoxDownloads, 2);
  if (process.platform === "darwin") {
    const mac = await installFirefox({ ...o, platform: "mac-arm64", env: { OMNIQA_BROWSERS_PATH: await mkdtemp(join(tmpdir(), "omniqa-browsers-")) } });
    assert.ok(mac.executable.endsWith("/firefox-9.9.9/Firefox.app/Contents/MacOS/firefox"), mac.executable);
    assert.equal(statSync(mac.executable).mode & 0o777, 0o755);
    assert.equal(firefoxDownloads, 3);
  }
  await assert.rejects(installFirefox({ ...o, version: "8.8.8" }), /the download of .*firefox-8\.8\.8\.tar\.xz answered HTTP 404/);
});

test("a download is checked against the checksum pinned for it: an archive of other bytes installs nothing, and the pinned Firefox has one for every platform", async () => {
  const pins = JSON.parse(readFileSync(new URL("../browsers.json", import.meta.url), "utf8")) as { sha256: { firefox: Record<string, string> } };
  assert.deepEqual(Object.keys(pins.sha256.firefox).toSorted(), ["linux-arm64", "linux64", "mac-arm64", "mac-x64"]);
  for (const sum of Object.values(pins.sha256.firefox)) assert.match(sum, /^[0-9a-f]{64}$/);
  const env = { OMNIQA_BROWSERS_PATH: await mkdtemp(join(tmpdir(), "omniqa-browsers-")) };
  const o = { version: "9.9.9", platform: "linux64" as const, env, endpoint: base };
  await assert.rejects(installFirefox({ ...o, sha256: "0".repeat(64) }), /^Error: the download of \S+firefox-9\.9\.9\.tar\.xz is not the firefox 9\.9\.9 that was pinned \(its sha256 is [0-9a-f]{64}, not 0{64}\): nothing was installed$/);
  assert.deepEqual(readdirSync(env.OMNIQA_BROWSERS_PATH), [], "neither the archive nor what it held is kept");
  const sum = /sha256 is ([0-9a-f]{64})/.exec(await installFirefox({ ...o, sha256: "0".repeat(64) }).then(() => "", (err: Error) => err.message))?.[1];
  assert.equal((await installFirefox({ ...o, sha256: sum as string })).installed, true, "the archive that has the checksum is installed");
});

test("linuxDeps names the packages for the distribution in /etc/os-release, the newest known list for a newer release, nothing for an unknown one", () => {
  assert.deepEqual(linuxDeps('ID=ubuntu\nVERSION_ID="24.04"\n', "firefox"), { distro: "ubuntu24.04", packages: FIREFOX_LINUX_DEPS["ubuntu24.04"] });
  assert.ok(FIREFOX_LINUX_DEPS["ubuntu24.04"]!.includes("libgtk-3-0t64"));
  assert.deepEqual(linuxDeps('ID=ubuntu\nVERSION_ID="24.04"\n'), { distro: "ubuntu24.04", packages: LINUX_DEPS["ubuntu24.04"] });
  assert.deepEqual(linuxDeps('ID=debian\nVERSION_ID="12"\n'), { distro: "debian12", packages: LINUX_DEPS.debian12 });
  assert.deepEqual(linuxDeps('ID=ubuntu\nVERSION_ID="28.04"\n'), { distro: "ubuntu28.04", packages: LINUX_DEPS["ubuntu26.04"] });
  assert.deepEqual(linuxDeps('ID=debian\nVERSION_ID="14"\n'), { distro: "debian14", packages: LINUX_DEPS.debian13 });
  assert.equal(linuxDeps("ID=fedora\nVERSION_ID=42\n"), undefined);
  assert.ok(LINUX_DEPS["ubuntu24.04"]!.includes("libnss3"));
});
