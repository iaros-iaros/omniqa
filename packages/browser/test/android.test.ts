import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adbPath, connectAndroid, connectBrowser } from "../src/android.ts";
import { launch, type LaunchedBrowser } from "../src/launch.ts";
import { ensureChrome } from "./helpers.ts";
import { startSite, type Site } from "./site.ts";

let site: Site;
let chrome: LaunchedBrowser;
let sdk: string;
let log: string;
before(async () => {
  ensureChrome();
  site = await startSite();
  // The pinned Chrome on its DevTools port stands in for Chrome on the phone: the fake adb's `forward` answers with its port.
  chrome = await launch({ transport: "port" });
  sdk = await mkdtemp(join(tmpdir(), "omniqa-sdk-"));
  log = join(sdk, "adb.log");
  mkdirSync(join(sdk, "platform-tools"));
  const port = new URL(chrome.wsUrl as string).port;
  writeFileSync(join(sdk, "platform-tools", "adb"), `#!/bin/sh
echo "$@" >> "${log}"
case "$*" in
  *" devices"|devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;
  *"forward tcp:0 "*) echo "${port}" ;;
  *"reverse tcp:0 "*) echo 33379 ;;
esac
`);
  chmodSync(join(sdk, "platform-tools", "adb"), 0o755);
});
after(async () => {
  await chrome.close();
  site.close();
});

const calls = (): string[] => readFileSync(log, "utf8").trim().split("\n");

test("adbPath takes the SDK's platform-tools/adb from ANDROID_HOME or ANDROID_SDK_ROOT, else adb on PATH", () => {
  assert.equal(adbPath({ ANDROID_HOME: sdk }), join(sdk, "platform-tools", "adb"));
  assert.equal(adbPath({ ANDROID_SDK_ROOT: sdk }), join(sdk, "platform-tools", "adb"));
  assert.equal(adbPath({ ANDROID_HOME: join(sdk, "nowhere") }), "adb");
  assert.equal(adbPath({}), "adb");
});

test("connectAndroid starts Chrome on the one device adb lists, forwards its DevTools socket, reverses the environment's port, drives pages through the driver, and leaves Chrome running when closed", async () => {
  writeFileSync(log, "");
  const browser = await connectAndroid({ reverse: 8080, env: { ANDROID_HOME: sdk } });
  try {
    assert.match(browser.version, /^Chrome\/156\.0\.8078\.4$/);
    assert.deepEqual([browser.serial, browser.reversedPort], ["emulator-5554", 33379], "the device picked its port for this machine's 8080");
    // Every call after the list names the device it found: a second one attached that is not ready (a phone that waits for its
    // debugging prompt) would make adb refuse a call that names none.
    assert.deepEqual(calls(), ["devices", ...["shell monkey -p com.android.chrome -c android.intent.category.LAUNCHER 1", "forward tcp:0 localabstract:chrome_devtools_remote", "reverse tcp:0 tcp:8080"].map((c) => `-s emulator-5554 ${c}`)]);
    const page = await browser.newPage({ baseURL: site.url, viewport: null });
    await page.goto("/");
    assert.equal(await page.evaluate(() => document.title), "Home");
    assert.equal(browser.contexts().length, 1);
  } finally {
    await browser.close();
  }
  const port = new URL(chrome.wsUrl as string).port;
  assert.deepEqual(calls().slice(4), ["-s emulator-5554 reverse --remove tcp:33379", `-s emulator-5554 forward --remove tcp:${port}`]);
  assert.match((await chrome.connection.send("Browser.getVersion")).product, /^Chrome\//, "the phone's Chrome is the user's: it stays up");
});

test("a serial names the device on every adb call; an unknown serial, a missing adb, a socket that never answers, a device that is not ready and an adb that prints no port fail with the fix", async () => {
  writeFileSync(log, "");
  const named = await connectAndroid({ serial: "emulator-5554", env: { ANDROID_HOME: sdk } });
  await named.close();
  assert.equal(calls()[0], "devices", "the device list is global");
  assert.ok(calls().slice(1).every((c) => c.startsWith("-s emulator-5554 ")), calls().join("\n"));
  // Two attached, one of them ready: it is the one, by its serial on every call.
  const one = join(sdk, "platform-tools", "adb");
  const single = readFileSync(one, "utf8");
  writeFileSync(one, single.replace("emulator-5554\\tdevice\\n", "R58M1234\\tunauthorized\\nemulator-5554\\tdevice\\n"));
  writeFileSync(log, "");
  const found = await connectAndroid({ env: { ANDROID_HOME: sdk } });
  await found.close();
  assert.equal(found.serial, "emulator-5554");
  assert.ok(calls().length > 3 && calls().slice(1).every((c) => c.startsWith("-s emulator-5554 ")), calls().join("\n"));
  writeFileSync(one, single);
  await assert.rejects(connectAndroid({ serial: "R58M1234", env: { ANDROID_HOME: sdk } }), /^Error: no Android device "R58M1234": adb devices lists emulator-5554$/);
  await assert.rejects(connectAndroid({ env: { ANDROID_HOME: join(sdk, "nowhere"), PATH: join(sdk, "nowhere") } }), /^Error: adb not found: install the Android SDK platform-tools and set ANDROID_HOME, or put adb on PATH$/);
  writeFileSync(join(sdk, "platform-tools", "adb"), `#!/bin/sh
case "$*" in
  *devices*) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;
  *"forward tcp:0 "*) echo "${new URL(site.deadUrl).port}" ;;
esac
`);
  await assert.rejects(connectAndroid({ timeout: 700, env: { ANDROID_HOME: sdk } }), /^Error: Chrome \(com\.android\.chrome\) on emulator-5554 did not answer http:\/\/127\.0\.0\.1:\d+\/json\/version within 700 ms \(.*ECONNREFUSED.*\): is it installed and allowed to start\?$/);
  writeFileSync(join(sdk, "platform-tools", "adb"), "#!/bin/sh\nprintf 'List of devices attached\\n'\n");
  await assert.rejects(connectAndroid({ env: { ANDROID_HOME: sdk } }), /^Error: no Android device: start an emulator or plug one in with USB debugging on \(adb devices lists none\)$/);
  writeFileSync(join(sdk, "platform-tools", "adb"), "#!/bin/sh\nprintf '* daemon started successfully\\nList of devices attached\\nR58M1234\\tunauthorized\\n192.168.1.9:5555\\toffline\\n\\n'\n");
  await assert.rejects(connectAndroid({ env: { ANDROID_HOME: sdk } }), /^Error: no Android device ready: adb devices lists R58M1234 \(unauthorized: accept the USB debugging prompt on the phone\), 192\.168\.1\.9:5555 \(offline: reconnect it \(adb reconnect\)\)$/);
  await assert.rejects(connectAndroid({ serial: "R58M1234", env: { ANDROID_HOME: sdk } }), /^Error: Android device "R58M1234" is unauthorized: accept the USB debugging prompt on the phone$/);
  writeFileSync(join(sdk, "platform-tools", "adb"), "#!/bin/sh\ncase \"$*\" in\n  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;\n  *\"forward tcp:0 \"*) echo 'adb: warning: something' ;;\nesac\n");
  await assert.rejects(connectAndroid({ env: { ANDROID_HOME: sdk } }), /^Error: adb forward tcp:0 localabstract:chrome_devtools_remote printed "adb: warning: something" instead of a port$/);
});

test("an adb that never answers is ended at the deadline, with the call it was: a device that stopped talking, an adb server that hangs", async () => {
  const adb = join(sdk, "platform-tools", "adb");
  const working = readFileSync(adb, "utf8");
  writeFileSync(adb, "#!/bin/sh\ncase \"$*\" in\n  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;\n  *) exec sleep 30 ;;\nesac\n");
  try {
    const started = Date.now();
    await assert.rejects(connectAndroid({ timeout: 500, env: { ANDROID_HOME: sdk } }), /^Error: adb -s emulator-5554 shell monkey -p com\.android\.chrome -c android\.intent\.category\.LAUNCHER 1: no answer within 500 ms$/);
    assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
  } finally {
    writeFileSync(adb, working);
  }
});

test("a DevTools url whose browser opens its socket and then answers nothing is given up at the timeout", async () => {
  const sockets: Duplex[] = [];
  const quiet = createServer((_req, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${(quiet.address() as AddressInfo).port}/devtools/browser/quiet` })));
  // The WebSocket handshake by hand (RFC 6455), and not one frame after it.
  quiet.on("upgrade", (req, socket) => {
    sockets.push(socket);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")}\r\n\r\n`);
  });
  await new Promise<void>((resolve) => quiet.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(connectBrowser(`http://127.0.0.1:${(quiet.address() as AddressInfo).port}`, 1_000), /^Error: ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/quiet did not answer Browser\.getVersion within 1000 ms$/);
  } finally {
    for (const socket of sockets) socket.destroy();
    quiet.close();
  }
});

test("connectBrowser attaches to any DevTools url through /json/version", async () => {
  const connected = await connectBrowser(`http://127.0.0.1:${new URL(chrome.wsUrl as string).port}`);
  assert.match(connected.version, /^Chrome\//);
  assert.equal((await connected.connection.send("Target.getTargets")).targetInfos.length >= 1, true);
  await connected.close();
  await assert.rejects(connected.connection.send("Browser.getVersion"), /closed/);
  await assert.rejects(connectBrowser(site.deadUrl, 300), /json\/version did not answer within 300 ms/);
});
