import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "@omniqa/browser";
import { fakeContacts } from "../../device/test/fake-client.ts";
import { openSession } from "../src/mcp/session.ts";
import { fakeModelServer, fakeProject, shopSite, type FakeModelServer } from "./helpers.ts";

let models: FakeModelServer;
let dir: string;
before(async () => {
  models = await fakeModelServer();
  dir = await fakeProject("https://unused.test", models);
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "ios", platform: "ios", app: "com.apple.MobileAddressBook" },\n    { name: "ios-safari", platform: "ios", app: "com.apple.mobilesafari", device: "iPhone 15" },'));
  const product = await readFile(join(dir, ".omniqa", "product.yaml"), "utf8");
  // An account as product.yaml held them before .omniqa/test-accounts.yaml: it still loads.
  await writeFile(join(dir, ".omniqa", "product.yaml"), `${product}accounts:\n  free: { email: a@b.test, password: pw }\n`);
});
after(() => models.close());

test("omniqa_open on a device project opens the app through agent-device, do and assert record, close returns the spec and the recording", async () => {
  const client = fakeContacts();
  const lines: string[] = [];
  const s = await openSession({ cwd: dir, project: "ios", title: "adds a contact", log: (l) => lines.push(l), deviceClient: client });
  assert.match(s.banner, /^opened staging \(ios com\.apple\.MobileAddressBook\) on ios; title "adds a contact"; explore on\nPage: ios:\/\/com\.apple\.MobileAddressBook\/Contacts — Contacts$/);
  assert.equal(client.calls[0], "open com.apple.MobileAddressBook relaunch");
  const did = await s.do('click "Add"');
  assert.match(did, /^omniqa: recorded step 1 \("click \\"Add\\""\) on ios: 2 model calls\n1\. click button "Add"\nPage: ios:\/\/com\.apple\.MobileAddressBook\/New Contact — New Contact$/);
  assert.match(await s.snapshot(), /\ne\d+ \| button \| Done \| disabled\n/);
  assert.match(await s.assert("the New Contact form is shown"), /^omniqa: verified step 2 .*\nholds: "New Contact"$/);
  const out = await s.close();
  assert.match(out, /test\("adds a contact"/);
  assert.match(out, /"seen": \{\s*"role": "button",\s*"name": "Add"/);
  assert.deepEqual(client.calls.slice(-1), ["close session"]);
  await assert.rejects(openSession({ cwd: dir, project: "ios", account: "free", log: () => undefined, deviceClient: fakeContacts() }), /logIn is not available on device project "ios"/);
});

test("omniqa_open on a device project whose app is Safari opens it on the environment url and the session's path, waits for the screen and tells the executor it is a browser", async () => {
  const client = fakeContacts();
  const s = await openSession({ cwd: dir, project: "ios-safari", path: "/about", title: "reads about", log: () => undefined, deviceClient: client });
  assert.match(s.banner, /^opened staging \(ios com\.apple\.mobilesafari on https:\/\/unused\.test\/about\) on ios-safari; title "reads about"; explore on\n/);
  assert.deepEqual(client.calls.slice(0, 2), ["open https://unused.test/about relaunch", "wait stable 500/10000"]);
  assert.match(await s.do('click "Add"'), /^omniqa: recorded step 1 \("click \\"Add\\""\) on ios-safari: 2 model calls\n/);
  await s.close();
  assert.deepEqual(client.calls.slice(-1), ["close session"]);
});

test("omniqa_open on an android project reaches the phone's Chrome through adb with the environment reversed to it: the banner names the tier and the page is the shop", async () => {
  // The pinned Chrome on its DevTools port and a fake adb stand in for the phone, as packages/browser/test/android.test.ts does; the fake's reverse answers this machine's own port, so the shop stays reachable at the url the session rewrites.
  const chrome = await launch({ transport: "port" });
  const shop = await shopSite();
  const sdk = await mkdtemp(join(tmpdir(), "omniqa-sdk-"));
  mkdirSync(join(sdk, "platform-tools"));
  writeFileSync(join(sdk, "platform-tools", "adb"), `#!/bin/sh
case "$*" in
  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\n' ;;
  *"forward tcp:0 "*) echo "${new URL(chrome.wsUrl as string).port}" ;;
  *"reverse tcp:0 "*) for a; do last=$a; done; echo "\${last#tcp:}" ;;
esac
`);
  chmodSync(join(sdk, "platform-tools", "adb"), 0o755);
  const project = await fakeProject(shop.url, models);
  const config = await readFile(join(project, "omniqa.config.ts"), "utf8");
  await writeFile(join(project, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "android-web", android: {} },'));
  const home = process.env.ANDROID_HOME;
  process.env.ANDROID_HOME = sdk;
  try {
    const s = await openSession({ cwd: project, project: "android-web", title: "on the phone", log: () => undefined });
    assert.match(s.banner, /^opened staging \(http:\/\/127\.0\.0\.1:\d+, chrome on android\) on android-web as a guest; title "on the phone"; explore on\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
    assert.match(await s.snapshot(), /\| button \| Add to cart/);
    await s.close();
    assert.match((await chrome.connection.send("Browser.getVersion")).product, /^Chrome\//, "the phone's Chrome stays up after the session");
  } finally {
    if (home === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = home;
    await chrome.close();
    shop.close();
  }
});
