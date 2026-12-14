import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIREFOX_VERSION } from "../src/install.ts";
import { startFirefox } from "../src/bidi/launch.ts";
import { launchFirefox } from "../src/bidi/page.ts";
import { devices } from "../src/descriptors.ts";
import { firefoxSkip, leftBy } from "./helpers.ts";
import { startSite } from "./site.ts";

const skip = firefoxSkip();

test("startFirefox starts the pinned Firefox headless on a profile of its own, opens a BiDi session and closes it all", { skip }, async () => {
  const firefox = await startFirefox();
  try {
    assert.equal(firefox.version, FIREFOX_VERSION);
    assert.match(firefox.userAgent, /Gecko\/\d+ Firefox\/\d+/);
    assert.match(firefox.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(firefox.pid > 0);
    const { contexts } = await firefox.connection.send<{ contexts: { url: string }[] }>("browsingContext.getTree");
    assert.equal(contexts.length, 1, "one window with the blank tab the launch asked for");
    assert.equal(contexts[0]?.url, "about:blank");
  } finally {
    await firefox.close();
  }
  assert.equal(firefox.connection.closed, true);
  await firefox.close();
});

test("a run that ends without close() leaves neither Firefox nor the profile made for it, at its exit and at a signal: over a socket nothing else ends the browser", { skip }, async () => {
  const start = `(await import(${JSON.stringify(new URL("../src/bidi/launch.ts", import.meta.url).href)})).startFirefox()`;
  assert.deepEqual(await leftBy(start, "process.exit(0);"), { signal: null, said: "", browser: false, profile: false });
  assert.deepEqual(await leftBy(start, "setInterval(() => undefined, 1000);", "SIGTERM"), { signal: "SIGTERM", said: "", browser: false, profile: false });
  assert.deepEqual(await leftBy(start, "setInterval(() => undefined, 1000);", "SIGKILL"), { signal: "SIGKILL", said: "", browser: false, profile: false });
});

test("a wrong executable, and one that never prints the endpoint, are clear errors within the timeout", { skip }, async () => {
  await assert.rejects(startFirefox({ executablePath: "/nope/firefox" }), /could not start \/nope\/firefox: /);
  const dir = await mkdtemp(join(tmpdir(), "omniqa-ff-"));
  const quiet = join(dir, "quiet.sh");
  await writeFile(quiet, "#!/bin/sh\necho 'Mozilla Firefox 0.0' >&2\nsleep 30\n", { mode: 0o755 });
  // Three seconds, not half of one: on a busy machine a shell took longer than that to start and print its line, and the reason came without it.
  await assert.rejects(startFirefox({ executablePath: quiet, timeout: 3_000 }), /quiet\.sh did not print its WebDriver BiDi url within 3000 ms: Mozilla Firefox 0\.0/);
});

test("a Firefox context: the Desktop Firefox descriptor's viewport and user agent, locale, timezone and geolocation on the base url's origin, a light scheme; what Firefox cannot emulate is refused; a cross-origin iframe is a frame like any other", { skip }, async () => {
  const site = await startSite();
  const browser = await launchFirefox();
  try {
    const context = await browser.newContext({ baseURL: site.url, ...devices["Desktop Firefox"], locale: "de-DE", timezoneId: "Asia/Tokyo", geolocation: { latitude: 48.85, longitude: 2.35 } });
    const page = await context.newPage();
    await page.goto("/width");
    assert.equal(await page.locator("#w").textContent(), "1280 0 1", "the descriptor's viewport, no touch, scale 1");
    assert.equal(await page.evaluate(() => navigator.userAgent), devices["Desktop Firefox"]?.userAgent);
    assert.deepEqual(await page.evaluate(() => [navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone, matchMedia("(prefers-color-scheme: light)").matches, matchMedia("(prefers-reduced-motion: reduce)").matches]), ["de-DE", "Asia/Tokyo", true, false]);
    assert.deepEqual(await page.evaluate(() => new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition((pos) => resolve([pos.coords.latitude, pos.coords.longitude]), (err) => reject(new Error(err.message)), { timeout: 5_000 }))), [48.85, 2.35]);
    await context.close();
    const refused: [Record<string, unknown>, RegExp][] = [
      [{ isMobile: true }, /isMobile is not supported on Firefox/],
      [{ hasTouch: true }, /hasTouch is not supported on Firefox/],
      [{ permissions: ["geolocation"] }, /permissions is not supported on Firefox/],
      [{ colorScheme: "dark" }, /colorScheme: "dark" is not supported on Firefox/],
      [{ reducedMotion: "reduce" }, /reducedMotion: "reduce" is not supported on Firefox/],
      [{ isMobile: true, hasTouch: true }, /isMobile, hasTouch are not supported on Firefox: a mobile descriptor runs on the emulation tier \(Chrome\)/],
    ];
    for (const [options, message] of refused) await assert.rejects(browser.newContext(options), message);
    assert.equal(browser.contexts().length, 0, "refused before a context was made");
    const other = await browser.newPage({ baseURL: site.url });
    await other.setContent(`<iframe id="other" src="http://localhost:${new URL(site.url).port}/second"></iframe>`);
    await other.frameLocator("#other").locator("p").waitFor();
    assert.equal(await other.frameLocator("#other").locator("p").evaluate((el: Element) => el.textContent), "second");
    await other.close();
  } finally {
    await browser.close();
    site.close();
  }
});
