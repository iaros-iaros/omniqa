import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "../src/context.ts";
import type { Browser as FirefoxBrowser } from "../src/bidi/page.ts";
import { TimeoutError } from "../src/errors.ts";
import { answerWithin } from "../src/connection.ts";
import type { ContextBase, PageBase } from "../src/model.ts";
import type { Request, Response } from "../src/network.ts";
import { devices } from "../src/descriptors.ts";
import { isFirefox, launchBrowser } from "./helpers.ts";
import { startSite, type Site } from "./site.ts";

// The suite runs on both drivers (OMNIQA_DRIVER=firefox picks the second); what only Chrome does is guarded by isFirefox.
let site: Site;
let browser: Browser | FirefoxBrowser;
let context: ContextBase;
let page: PageBase;
/** The urls of the browser's open targets: Chrome's target list, Firefox's context tree. */
const openUrls = async (): Promise<string[]> => (isFirefox ? (await (browser as FirefoxBrowser).session.send<{ contexts: { url: string }[] }>("browsingContext.getTree")).contexts.map((c) => c.url) : (await (browser as Browser).connection.send("Target.getTargets")).targetInfos.map((t) => t.url));
/** The browser's name for a refused connection. */
const REFUSED = isFirefox ? "NS_ERROR_CONNECTION_REFUSED" : "net::ERR_CONNECTION_REFUSED";
before(async () => {
  site = await startSite();
  browser = await launchBrowser();
  context = await browser.newContext({ baseURL: site.url });
  page = await context.newPage();
});
after(async () => {
  await browser.close();
  site.close();
});

const first = (err: Error) => err.message.split("\n")[0];
/** A PNG's size from its header. */
const pngSize = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

test("goto resolves against the base url; url, title and evaluate follow the page", async () => {
  await page.goto("/");
  assert.equal(page.url(), `${site.url}/`);
  assert.equal(await page.title(), "Home");
  assert.equal(await page.evaluate(() => document.querySelector("h1")?.textContent), "Home");
  await page.goto("/404");
  assert.equal(await page.title(), "404", "a 404 is a page, not an error");
  await page.goto("/redirect");
  assert.equal(page.url(), `${site.url}/second`);
  assert.equal(await page.goto("/second#a"), null, "a same-document navigation has no response");
  assert.equal(page.url(), `${site.url}/second#a`);
});

test("closing a page settles what waited on it: load states, networkidle, requests in flight", async () => {
  const p = await context.newPage();
  // Set before the navigation: an event in the same pipe chunk as the commit fires before goto's continuation runs.
  const pending = new Promise<Request>((resolve) => p.on("request", (r) => { if (r.url().endsWith("/never")) resolve(r); }));
  await p.goto("/blocked", { waitUntil: "commit" });
  const request = await pending;
  const idle = p.waitForLoadState("networkidle", { timeout: 15_000 });
  const load = p.waitForLoadState("load", { timeout: 15_000 });
  await p.close();
  await assert.rejects(idle, /closed/);
  await assert.rejects(load, /closed|detached/);
  assert.equal(await request.response(), null, "an abandoned request answers without hanging");
  await request.finished();
});

test("navigation failures: a refused connection, a download, a timeout", async () => {
  await assert.rejects(page.goto(site.deadUrl), (e: Error) => first(e) === `page.goto: ${REFUSED} at ${site.deadUrl}/`);
  await page.goto("/");
  await assert.rejects(page.goto("/download"), (e: Error) => first(e) === "page.goto: Download is starting");
  assert.equal(await page.title(), "Home", "the page stayed");
  await assert.rejects(page.goto("/never", { timeout: 100 }), (e: Error) => e instanceof TimeoutError && first(e) === "page.goto: Timeout 100ms exceeded.");
  await page.goto("/", { timeout: 5_000 });
  assert.equal(await page.title(), "Home", "a new navigation takes over from the one that timed out");
});

test("a goto right after one that failed is its own navigation: it answers its response once its own document is there, every time", async () => {
  // Chrome commits the error page of the failed navigation after that goto rejected, often after the next one began: taken
  // for the next one's commit, it gave a goto that answered no response, or returned before its page was there.
  const fresh = await browser.newPage({ baseURL: site.url });
  try {
    for (let i = 0; i < 8; i++) {
      await assert.rejects(fresh.goto(site.deadUrl), (e: Error) => first(e) === `page.goto: ${REFUSED} at ${site.deadUrl}/`);
      const response = await fresh.goto("/second");
      assert.deepEqual([response?.status(), fresh.url(), await fresh.title()], [200, `${site.url}/second`, "Second"], `round ${i}`);
    }
    // A page that is slow to answer: the error page committed and loaded long before it, and is still not its commit.
    await assert.rejects(fresh.goto(site.deadUrl), (e: Error) => first(e) === `page.goto: ${REFUSED} at ${site.deadUrl}/`);
    const slow = await fresh.goto("/slow?ms=600");
    assert.deepEqual([slow?.status(), fresh.url(), await fresh.evaluate(() => document.body.innerText)], [200, `${site.url}/slow?ms=600`, "slow"]);
    // The same after a click whose navigation failed.
    await fresh.setContent(`<a id="dead" href="${site.deadUrl}/">Dead</a>`);
    await fresh.locator("#dead").click();
    assert.equal((await fresh.goto("/second"))?.status(), 200);
    assert.equal(await fresh.title(), "Second");
  } finally {
    await fresh.close();
  }
});

test("two gotos started together: the first gives way and the second answers its page, on both browsers", async () => {
  // Firefox answered a navigate command sent before the last one was answered with that one's abort, though its own
  // navigation went on: both gotos rejected, and the page was where the second sent it.
  const fresh = await browser.newPage({ baseURL: site.url });
  try {
    for (let round = 0; round < 3; round++) {
      const [gaveWay, answered] = await Promise.allSettled([fresh.goto("/slow?ms=400"), fresh.goto("/second")]);
      assert.equal(gaveWay.status, "rejected", `round ${round}: the first`);
      assert.deepEqual([answered.status === "fulfilled" ? answered.value?.status() : first(answered.reason as Error), fresh.url()], [200, `${site.url}/second`], `round ${round}: the second`);
    }
  } finally {
    await fresh.close();
  }
});

test("a reload right after a goto that failed asks for that page again: it fails with the reason while nothing answers there, and loads the page once something does", async (t) => {
  // Chrome refused the command (`Not attached to an active page`) while the failed navigation's error page was on its way in.
  const fresh = await browser.newPage({ baseURL: site.url });
  t.after(() => fresh.close());
  const back = createServer((_req, res) => res.end("<!doctype html><title>Back</title>"));
  t.after(() => {
    back.closeAllConnections();
    back.close();
  });
  await fresh.goto("/second");
  await assert.rejects(fresh.goto(site.deadUrl), (e: Error) => first(e) === `page.goto: ${REFUSED} at ${site.deadUrl}/`);
  await assert.rejects(fresh.reload({ timeout: 10_000 }), (e: Error) => (first(e) ?? "").startsWith(`page.reload: ${REFUSED}`));
  await new Promise<void>((resolve) => back.listen(Number(new URL(site.deadUrl).port), "127.0.0.1", resolve));
  const response = await fresh.reload({ timeout: 10_000 });
  assert.deepEqual([response?.status(), await fresh.title()], [200, "Back"]);
});

test("an evaluation whose document leaves under it ends at once, in the words a locator's wait asks again on: after a reload, and a locator's own call, which the next document answers", async () => {
  // Chrome answered `Inspected target navigated or closed`, which no retry read; Firefox answered nothing, for good.
  const within = <T>(work: Promise<T>): Promise<T | string> => Promise.race([work, new Promise<string>((resolve) => setTimeout(() => resolve("no answer after 5 s"), 5_000).unref())]);
  const fresh = await browser.newPage({ baseURL: site.url });
  try {
    await fresh.goto("/second");
    const cut = fresh.evaluate(() => new Promise(() => undefined)).then(() => "answered", (err: Error) => err.message);
    await fresh.waitForTimeout(100);
    await fresh.reload();
    assert.match(String(await within(cut)), /^Execution context was destroyed/);
    await fresh.goto("/");
    const asked = fresh.locator("body").evaluate(() => (document.title === "Second" ? "the next document" : new Promise<string>(() => undefined))).catch((err: Error) => err.message);
    await fresh.waitForTimeout(100);
    await fresh.goto("/second");
    assert.equal(await within(asked), "the next document");
  } finally {
    await fresh.close();
  }
});

test("a request answered 204 or 205 is one that finished, on both browsers: asked for by a link or by the page's script, no document comes of it and nothing failed", async () => {
  // Both browsers end such a navigation as an aborted one, and Chrome a script's request answered 205 too: reported failed,
  // a page that saves through a link read as one whose request broke.
  await page.goto("/saves");
  const seen: string[] = [];
  const finished = (r: Request) => void seen.push(`finished ${new URL(r.url()).pathname}`);
  const failed = (r: Request) => void seen.push(`failed ${new URL(r.url()).pathname}`);
  page.on("requestfinished", finished);
  page.on("requestfailed", failed);
  try {
    await page.locator("#quiet").click({ timeout: 5_000 });
    await page.locator("#reset").click({ timeout: 5_000 });
    await page.evaluate(() => Promise.all([fetch("/nocontent"), fetch("/resetcontent")]).then(() => undefined));
    for (let i = 0; i < 40 && seen.length < 4; i++) await page.waitForTimeout(50);
    assert.deepEqual(seen.toSorted(), ["finished /nocontent", "finished /nocontent", "finished /resetcontent", "finished /resetcontent"]);
    assert.equal(await page.title(), "Saves", "the page stayed");
  } finally {
    page.off("requestfinished", finished);
    page.off("requestfailed", failed);
  }
});

test("load states: a fresh page is loaded, commit then load", async () => {
  const fresh = await context.newPage();
  await fresh.waitForLoadState("load");
  await fresh.close();
  await page.goto("/second", { waitUntil: "commit" });
  await page.waitForLoadState();
  assert.equal(await page.title(), "Second");
});

test("setContent writes the document, runs its scripts and waits for its frames", async () => {
  await page.setContent('<title>S</title><script>document.title += "!"</script><iframe srcdoc="<p>in</p>"></iframe>');
  assert.equal(await page.title(), "S!");
  assert.equal(page.frames().length, 2);
  assert.equal(await page.frames()[1]?.evaluate(() => document.body.textContent), "in");
  await page.setContent("<p>plain</p>");
  assert.equal(page.frames().length, 1);
  assert.equal(await page.evaluate(() => document.body.textContent), "plain");
});

test("evaluate takes a function with an argument or an expression, returns JSON values, and throws the page's errors", async () => {
  assert.equal(await page.evaluate((a: { x: number }) => a.x + 1, { x: 1 }), 2);
  assert.equal(await page.evaluate("1 + 2"), 3);
  assert.deepEqual(await page.evaluate(() => [1, "a", null, { b: true }]), [1, "a", null, { b: true }]);
  assert.equal(await page.evaluate(() => undefined), undefined);
  assert.equal(await page.evaluate(async () => 7), 7, "a promise is awaited");
  await assert.rejects(page.evaluate(() => Promise.reject(new Error("nope"))), /nope/);
  await assert.rejects(page.evaluate(() => { throw new Error("boom"); }), /boom/);
  await assert.rejects(page.evaluate("syntax error("), /SyntaxError/);
});

test("handles: asElement, evaluate on the element, boundingBox, contentFrame, dispose", async () => {
  await page.goto("/frames");
  assert.equal((await page.evaluateHandle(() => null)).asElement(), null);
  assert.equal((await page.evaluateHandle(() => 42)).asElement(), null);
  const div = (await page.evaluateHandle(() => document.querySelector("#not"))).asElement();
  assert.ok(div);
  assert.equal(await div.evaluate((el: Element, s: string) => el.id + s, "!"), "not!");
  assert.equal(await div.contentFrame(), null);
  const iframe = (await page.mainFrame().evaluateHandle(() => document.querySelector("#f"))).asElement();
  assert.ok(iframe);
  const box = await iframe.boundingBox();
  assert.ok(box && box.width > 100 && box.height > 100 && box.x >= 0 && box.y >= 0, JSON.stringify(box));
  const frame = await iframe.contentFrame();
  assert.equal(frame?.url(), `${site.url}/second`);
  assert.equal(await frame?.evaluate(() => document.title), "Second");
  await div.dispose();
  await assert.rejects(div.evaluate((el: Element) => el.id), /released|disposed|Could not find object/);
});

test("the frame tree follows navigations", async () => {
  await page.goto("/frames");
  assert.equal(page.frames().length, 3);
  assert.equal(page.mainFrame().url(), `${site.url}/frames`);
  const child = page.frames().find((f) => f.url() === `${site.url}/second`);
  assert.ok(child);
  assert.equal(child.parentFrame(), page.mainFrame());
  assert.deepEqual(page.mainFrame().childFrames().map((f) => f === child), [true, false]);
  await page.goto("/");
  assert.equal(page.frames().length, 1);
  await assert.rejects(child.evaluate(() => 1), /detached/);
});

test("reload loads the document again; dialogs are dismissed and the page goes on", async () => {
  await page.goto("/");
  await page.evaluate(() => ((window as unknown as { x: number }).x = 1));
  await page.reload();
  assert.equal(await page.evaluate(() => (window as unknown as { x?: number }).x), undefined);
  assert.equal(await page.title(), "Home");
  await page.goto("/dialog");
  assert.equal(await page.title(), "after");
});

test("closing: a page, a context, a crashed page", async () => {
  const own = await browser.newPage();
  await own.goto(`${site.url}/second`);
  assert.equal(await own.title(), "Second");
  await own.close();
  assert.equal(own.isClosed(), true);
  await assert.rejects(own.evaluate(() => 1), /closed/);
  const ctx = await browser.newContext();
  const a = await ctx.newPage();
  const b = await ctx.newPage();
  assert.deepEqual(ctx.pages(), [a, b]);
  await ctx.close();
  assert.equal(a.isClosed(), true);
  assert.deepEqual(ctx.pages(), []);
  if (isFirefox) return;
  const crashing = await context.newPage();
  await crashing.goto("chrome://crash").catch(() => undefined);
  await assert.rejects(crashing.evaluate(() => 1), /crashed/i);
  await crashing.close();
});

test("goto answers the document's response: 200, 404, the end of a redirect chain; reload too", async () => {
  const response = await page.goto("/");
  assert.equal(response?.status(), 200);
  assert.equal(response?.url(), `${site.url}/`);
  assert.equal(response?.request().method(), "GET");
  assert.equal(response?.request().isNavigationRequest(), true);
  assert.equal((await page.goto("/404"))?.status(), 404);
  const redirected = await page.goto("/redirect");
  assert.equal(redirected?.status(), 200);
  assert.equal(redirected?.url(), `${site.url}/second`);
  assert.equal(redirected?.request().redirectedFrom()?.url(), `${site.url}/redirect2`);
  assert.equal(redirected?.request().redirectedFrom()?.redirectedFrom()?.url(), `${site.url}/redirect`);
  assert.equal(redirected?.request().redirectedFrom()?.redirectedTo(), redirected?.request());
  assert.equal((await page.reload())?.status(), 200);
});

test("networkidle waits for the requests in flight, and again after new ones", async () => {
  await page.goto("/fetching");
  await page.waitForLoadState("networkidle");
  assert.equal(await page.title(), "fetched 1");
  await page.evaluate(() => (window as unknown as { go(): void }).go());
  await page.waitForLoadState("networkidle");
  assert.equal(await page.title(), "fetched 2");
});

test("request, response and console events carry what the netmap and the session read", async () => {
  const requests: Request[] = [];
  const responses: Response[] = [];
  const finished: Request[] = [];
  const failed: Request[] = [];
  const consoles: string[] = [];
  const errors: string[] = [];
  const onRequest = (r: Request) => requests.push(r);
  const onResponse = (r: Response) => responses.push(r);
  const onFinished = (r: Request) => finished.push(r);
  const onFailed = (r: Request) => failed.push(r);
  const onConsole = (m: { type(): string; text(): string }) => consoles.push(`${m.type()}: ${m.text()}`);
  const onError = (e: Error) => errors.push(e.message);
  page.on("request", onRequest).on("response", onResponse).on("requestfinished", onFinished).on("requestfailed", onFailed).on("console", onConsole).on("pageerror", onError);
  await page.goto("/assets");
  await page.waitForLoadState("networkidle");
  page.off("request", onRequest).off("response", onResponse).off("requestfinished", onFinished).off("requestfailed", onFailed).off("console", onConsole).off("pageerror", onError);
  const path = (r: { url(): string }) => new URL(r.url()).pathname;
  const doc = requests.find((r) => path(r) === "/assets");
  assert.ok(doc);
  assert.equal(doc.resourceType(), "document");
  assert.equal(doc.isNavigationRequest(), true);
  assert.equal(doc.frame(), page.mainFrame());
  assert.equal(requests.find((r) => path(r) === "/app.js")?.resourceType(), "script");
  assert.equal(requests.find((r) => path(r) === "/api/items")?.resourceType(), "fetch");
  const items = responses.find((r) => path(r) === "/api/items");
  assert.ok(items);
  assert.equal(items.status(), 200);
  assert.equal(items.ok(), true);
  assert.equal(items.headers()["content-type"], "application/json");
  assert.equal((await items.allHeaders())["content-type"], "application/json");
  assert.deepEqual(await items.json(), [{ id: 1 }, { id: 2 }]);
  assert.equal(await responses.find((r) => path(r) === "/app.js")?.text(), "window.app = 1;");
  const missing = responses.find((r) => path(r) === "/missing.js");
  assert.ok(missing);
  assert.equal(missing.status(), 404);
  assert.equal(missing.ok(), false);
  assert.equal(missing.request(), requests.find((r) => path(r) === "/missing.js"));
  const down = failed.find((r) => r.url().startsWith(`${site.deadUrl}/`));
  assert.ok(down, failed.map((r) => r.url()).join());
  assert.match(down.failure()?.errorText ?? "", /^net::ERR_|^NS_ERROR_/);
  assert.equal(await down.response(), null);
  const app = requests.find((r) => path(r) === "/app.js");
  assert.ok(app && finished.includes(app));
  const { responseBodySize } = await app.sizes();
  assert.ok(responseBodySize >= 15 && responseBodySize <= 40, `${responseBodySize}: the 15 body bytes and their chunk framing, not the headers`);
  assert.ok(doc.timing().startTime > Date.now() - 60_000 && doc.timing().startTime <= Date.now(), "startTime is an epoch");
  assert.ok(doc.timing().responseEnd > 0);
  assert.ok(consoles.includes("error: boom {a: 1} [1, 2]"), consoles.join("\n"));
  assert.ok(consoles.includes("warning: careful"), consoles.join("\n"));
  // Firefox logs nothing for a failed resource; the netmap sees the 404 through the response events either way.
  if (!isFirefox) assert.ok(consoles.includes("error: Failed to load resource: the server responded with a status of 404 (Not Found)"), consoles.join("\n"));
  assert.deepEqual(errors, ["late"]);
  const seen = requests.length;
  await page.goto("/assets");
  assert.equal(requests.length, seen, "off stopped the handlers");
});

test("a frame of another site is part of its page: its requests, its console, its dialogs, its load, and what the context emulates", async () => {
  const port = new URL(site.url).port;
  const ctx = await browser.newContext({ baseURL: site.url, userAgent: "Mozilla/5.0 (frames)", timezoneId: "Asia/Tokyo" });
  try {
    await ctx.addInitScript("window.seen = 1");
    const tab = await ctx.newPage();
    const requests: Request[] = [];
    const consoles: string[] = [];
    tab.on("request", (r: Request) => requests.push(r)).on("console", (m: { type(): string; text(): string }) => consoles.push(`${m.type()}: ${m.text()}`));
    await tab.goto("/");
    // The page is on 127.0.0.1 and the frame on localhost: two sites, so two processes.
    await tab.setContent(`<iframe id="other" src="http://localhost:${port}/assets"></iframe>`);
    await tab.locator("#other").waitFor();
    await tab.waitForLoadState("networkidle");
    const body = tab.frameLocator("#other").locator("body");
    assert.equal(await body.evaluate(() => document.title), "items 2", "the frame's own script ran to its end before networkidle");
    assert.ok(requests.some((r) => r.url() === `http://localhost:${port}/api/items`), "a request the frame's script made");
    const doc = requests.find((r) => r.url() === `http://localhost:${port}/assets`);
    assert.ok(doc, "the frame's document");
    assert.notEqual(doc.frame(), tab.mainFrame());
    assert.equal(doc.frame().url(), `http://localhost:${port}/assets`);
    const answer = await doc.response();
    assert.equal(answer?.status(), 200);
    assert.match((await answer?.text()) ?? "", /<title>Assets<\/title>/, "the body is read where the request ended");
    assert.ok(consoles.includes("error: boom {a: 1} [1, 2]"), consoles.join("\n"));
    assert.deepEqual(await body.evaluate(() => [navigator.userAgent, Intl.DateTimeFormat().resolvedOptions().timeZone, (window as unknown as { seen?: number }).seen]), ["Mozilla/5.0 (frames)", "Asia/Tokyo", 1], "the context's user agent, timezone and init script are the frame's too");
    // A dialog of the frame's is answered as the page's are, so its script goes on.
    assert.equal(await body.evaluate(() => (alert("hi"), "after")), "after");
    // The frame goes back to the page's own site, and to the other again: one frame all along.
    await tab.locator("#other").evaluate((el: HTMLIFrameElement, src: string) => (el.src = src), `${site.url}/second`);
    await tab.frameLocator("#other").locator("p").waitFor();
    await tab.locator("#other").evaluate((el: HTMLIFrameElement, src: string) => (el.src = src), `http://localhost:${port}/form`);
    await tab.frameLocator("#other").locator("#q").fill("back");
    assert.equal(tab.frames().length, 2);
    // Removed, it is no frame of the page, and the page is idle again.
    await tab.setContent("<p>alone</p>");
    await tab.waitForLoadState("networkidle");
    assert.equal(tab.frames().length, 1);
  } finally {
    await ctx.close();
  }
});

test("a page's workers start: a web worker answers and a service worker the page registers gets ready, each attached to as it appears and let go once it was told to start", async () => {
  await page.goto("/");
  const doubled = await page.evaluate(() => new Promise((resolve) => {
    const worker = new Worker(URL.createObjectURL(new Blob(["onmessage = (e) => postMessage(e.data * 2)"], { type: "text/javascript" })));
    worker.onmessage = (e) => resolve(e.data);
    worker.postMessage(21);
  }));
  assert.equal(doubled, 42);
  // Within five seconds, said in the page: a worker that never starts would hold `ready`, and this test, for good.
  const state = await page.evaluate(async () => {
    const ready = navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => "ready");
    const said = await Promise.race([ready, new Promise<string>((resolve) => setTimeout(() => resolve("never ready"), 5_000))]);
    // The pages after this one are under no service worker. A worker that never started is not unregistered: that waits for it too.
    if (said === "ready") await Promise.all((await navigator.serviceWorker.getRegistrations()).map((r) => r.unregister()));
    return said;
  });
  assert.equal(state, "ready");
});

test("a login's redirect chain: each request its own status and headers; set-cookie and cookie reach allHeaders", async () => {
  const seen: { path: string; status: number; setCookie: string | undefined; cookie: string | undefined }[] = [];
  const pending: Promise<void>[] = [];
  const onFinished = (r: Request) => {
    pending.push((async () => {
      const response = await r.response();
      seen.push({ path: new URL(r.url()).pathname, status: response?.status() ?? 0, setCookie: (await response?.allHeaders())?.["set-cookie"], cookie: (await r.allHeaders()).cookie });
    })());
  };
  await page.goto("/login");
  page.on("requestfinished", onFinished);
  await page.evaluate(() => (document.querySelector("form") as HTMLFormElement).submit());
  for (let i = 0; i < 50 && page.url() !== `${site.url}/`; i++) await page.waitForTimeout(100);
  await page.waitForLoadState("networkidle");
  page.off("requestfinished", onFinished);
  await Promise.all(pending);
  assert.deepEqual(seen, [
    { path: "/login", status: 302, setCookie: "s=1; Path=/", cookie: undefined },
    { path: "/", status: 200, setCookie: undefined, cookie: "s=1" },
  ]);
  assert.equal(site.lastCookie, "s=1");
});

test("screenshots: the viewport, css scale on a wide viewport, a phone's zoomed-out layout, full page, a clip, jpeg, a font that never arrives", async () => {
  await page.goto("/");
  assert.deepEqual(pngSize(await page.screenshot()), { width: 1280, height: 720 });
  const wide = await browser.newPage({ viewport: { width: 2400, height: 1000 } });
  await wide.setContent("<p>wide</p>");
  assert.deepEqual(pngSize(await wide.screenshot({ scale: "css" })), { width: 2400, height: 1000 });
  await wide.close();
  if (!isFirefox) {
    const phone = await browser.newPage({ ...devices["Pixel 7"] });
    await phone.setContent("<button>Go</button>");
    assert.equal(pngSize(await phone.screenshot({ scale: "css" })).width, 412, "a 980-pixel layout zoomed out to the screen, one image pixel per CSS pixel of the screen");
    const device = pngSize(await phone.screenshot()).width;
    assert.ok(device >= 1080 && device <= 1084, `${device}: device pixels by default, the clip rounded up`);
    await phone.close();
  }
  await page.goto("/tall");
  const full = pngSize(await page.screenshot({ fullPage: true }));
  assert.equal(full.width, 1280);
  assert.ok(full.height >= 3000, `${full.height}`);
  assert.deepEqual(pngSize(await page.screenshot({ clip: { x: 10, y: 20, width: 300, height: 100 } })), { width: 300, height: 100 });
  const jpeg = await page.screenshot({ type: "jpeg" });
  assert.deepEqual([jpeg[0], jpeg[1]], [0xff, 0xd8]);
  await page.goto("/font", { waitUntil: "domcontentloaded" });
  await assert.rejects(page.screenshot({ timeout: 300 }), (e: Error) => e instanceof TimeoutError && first(e) === "page.screenshot: Timeout 300ms exceeded.");
});

test("the mouse wheels at its position and clicks; the keyboard types, presses keys and shortcuts, inserts text", async () => {
  await page.goto("/tall");
  await page.mouse.wheel(0, 3000);
  // Wheel scrolling is animated: polled, as Playwright's own wheel tests do.
  let scrolled = 0;
  for (let i = 0; i < 40 && scrolled <= 1000; i++) {
    await page.waitForTimeout(50);
    scrolled = await page.evaluate(() => scrollY);
  }
  assert.ok(scrolled > 1000, `${scrolled}`);
  await page.goto("/form");
  const box = await (await page.evaluateHandle(() => document.querySelector("#q"))).asElement()?.boundingBox();
  assert.ok(box);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "q");
  const value = () => page.evaluate(() => (document.querySelector("#q") as HTMLInputElement).value);
  await page.keyboard.type("hello");
  assert.equal(await value(), "hello");
  await page.keyboard.press("Shift+KeyA");
  assert.equal(await value(), "helloA", "a key code shifts; a character is typed as given, as in Playwright");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("x");
  assert.equal(await value(), "x", "the shortcut selected everything");
  await page.keyboard.insertText("ñ");
  assert.equal(await value(), "xñ");
  await page.keyboard.press("Enter");
  assert.equal(await page.title(), "submitted xñ");
});

test("cookies and init scripts: addCookies before the first navigation, cookies() after the server set one, storageState with localStorage, an init script first on every document", async () => {
  const ctx = await browser.newContext({ baseURL: site.url });
  await ctx.addCookies([{ name: "banner", value: "hidden", domain: "127.0.0.1", path: "/" }]);
  await ctx.addInitScript(({ v }: { v: string }) => {
    (window as unknown as { __init: string }).__init = v;
    localStorage.setItem("news", "off");
  }, { v: "ran" });
  const p = await ctx.newPage();
  await p.goto("/storage");
  assert.equal(await p.locator("#c").textContent(), "cookie: banner=hidden");
  assert.equal(await p.locator("#ls").textContent(), "storage: off");
  assert.equal(await p.locator("#init").textContent(), "init: ran");
  await p.goto("/login");
  await p.evaluate(() => (document.querySelector("form") as HTMLFormElement).submit());
  for (let i = 0; i < 50 && p.url() !== `${site.url}/`; i++) await p.waitForTimeout(100);
  assert.deepEqual((await ctx.cookies()).map((c) => c.name).toSorted(), ["banner", "s"]);
  const s = (await ctx.cookies(site.url)).find((c) => c.name === "s");
  assert.deepEqual(s, { name: "s", value: "1", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" });
  assert.deepEqual(await ctx.cookies("http://example.test/"), []);
  await p.goto("/storage");
  const state = await ctx.storageState();
  assert.deepEqual(state.cookies.map((c) => c.name).toSorted(), ["banner", "s"]);
  assert.deepEqual(state.origins.map((o) => ({ origin: o.origin, localStorage: o.localStorage.toSorted((a, b) => a.name.localeCompare(b.name)) })), [{ origin: site.url, localStorage: [{ name: "news", value: "off" }, { name: "seen", value: "yes" }] }]);
  await ctx.close();
});

test("window.screen is the screen a context names, else its viewport; a mouse move in steps passes every point between, on both browsers", async () => {
  const named = await browser.newContext({ viewport: { width: 800, height: 600 }, screen: { width: 1920, height: 1080 } });
  const plain = await browser.newContext({ viewport: { width: 800, height: 600 } });
  try {
    const size = () => [screen.width, screen.height];
    const on = await named.newPage();
    assert.deepEqual(await on.evaluate(size), [1920, 1080]);
    const moved = await plain.newPage();
    assert.deepEqual(await moved.evaluate(size), [800, 600]);
    await moved.setContent(`<body style="margin:0"><script>window.moves = []; addEventListener("mousemove", (e) => window.moves.push([e.clientX, e.clientY]));</script>`);
    await moved.mouse.move(10, 10);
    await moved.evaluate(() => void ((window as unknown as { moves: number[][] }).moves.length = 0));
    await moved.mouse.move(110, 60, { steps: 5 });
    assert.deepEqual(await moved.evaluate(() => (window as unknown as { moves: number[][] }).moves), [[30, 20], [50, 30], [70, 40], [90, 50], [110, 60]], "a drag's handlers see the way, not only its end");
    // A number of steps that is none (0, a fraction, no number) still ends on the point asked for, as on Chrome: the next press lands there.
    for (const [steps, x] of [[0, 200], [2.5, 300], [Number.NaN, 400]] as const) {
      await moved.evaluate(() => void ((window as unknown as { moves: number[][] }).moves.length = 0));
      await moved.mouse.move(x, 80, { steps });
      assert.deepEqual((await moved.evaluate(() => (window as unknown as { moves: number[][] }).moves)).at(-1), [x, 80], `steps: ${steps}`);
    }
  } finally {
    await named.close();
    await plain.close();
  }
});

test("with a limit on this process's commands, an evaluation a busy page does not answer is given up at the limit; the page answers again once its script is done", async () => {
  await page.goto("/second");
  answerWithin(500);
  try {
    const started = Date.now();
    await assert.rejects(page.evaluate(() => {
      const end = Date.now() + 2_500;
      while (Date.now() < end);
      return "late";
    }), /no answer within 500 ms: the page's script is busy, or something of the browser's own holds the page/);
    assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
  } finally {
    answerWithin(0);
  }
  assert.equal(await page.evaluate(() => 1 + 1), 2);
});

/** A certificate nobody vouches for and its key, made by openssl for this run; undefined on a machine without it. */
function selfSigned(): { key: Buffer; cert: Buffer } | undefined {
  try {
    const dir = mkdtempSync(join(tmpdir(), "omniqa-cert-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "2", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
    return { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };
  } catch {
    return undefined;
  }
}
const tls = selfSigned();

test("a site whose certificate nobody vouches for is refused, on Firefox as on Chrome: a run takes no certificate on trust, on production either", { skip: tls === undefined && "openssl makes the certificate" }, async () => {
  const secure = createSecureServer(tls as { key: Buffer; cert: Buffer }, (_req, res) => res.end("<title>Secure</title>"));
  await new Promise<void>((resolve) => secure.listen(0, "127.0.0.1", resolve));
  try {
    const url = `https://127.0.0.1:${(secure.address() as { port: number }).port}/`;
    await assert.rejects(page.goto(url, { timeout: 10_000 }), isFirefox ? /page\.goto: .*(SEC_ERROR_UNKNOWN_ISSUER|MOZILLA_PKIX_ERROR_SELF_SIGNED_CERT).* at / : /page\.goto: net::ERR_CERT_AUTHORITY_INVALID at /);
  } finally {
    secure.close();
  }
  assert.equal((await page.goto("/second"))?.status(), 200, "the page goes on");
});

test("a page behind HTTP authentication answers at once: Firefox gives its 401 where a prompt nobody can answer held the navigation until its timeout, Chrome fails the navigation with the reason; the page goes on after it", async () => {
  const started = Date.now();
  if (isFirefox) {
    const response = await page.goto("/guarded", { timeout: 10_000 });
    assert.deepEqual([response?.status(), await page.title()], [401, "Guarded"]);
  } else await assert.rejects(page.goto("/guarded", { timeout: 10_000 }), /page\.goto: net::ERR_INVALID_AUTH_CREDENTIALS/);
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
  assert.equal((await page.goto("/second"))?.status(), 200);
});

test("a context told that a site's certificate is its own opens it, a script's request to it as well; any other context of the same browser still refuses it", { skip: tls === undefined && "openssl makes the certificate" }, async (t) => {
  const secure = createSecureServer(tls as { key: Buffer; cert: Buffer }, (_req, res) => res.end("<!doctype html><title>Secure</title>"));
  t.after(() => secure.close());
  await new Promise<void>((resolve) => secure.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${(secure.address() as { port: number }).port}/`;
  const trusting = await browser.newContext({ ignoreHTTPSErrors: true });
  t.after(() => trusting.close());
  const own = await trusting.newPage();
  const response = await own.goto(url, { timeout: 10_000 });
  assert.deepEqual([response?.status(), await own.title()], [200, "Secure"]);
  assert.equal(await own.evaluate(() => fetch("/data").then((r) => r.status)), 200);
  await assert.rejects(page.goto(url, { timeout: 10_000 }), /ERR_CERT_AUTHORITY_INVALID|SEC_ERROR_UNKNOWN_ISSUER|MOZILLA_PKIX_ERROR_SELF_SIGNED_CERT/);
  assert.equal((await page.goto("/second"))?.status(), 200);
});

test("a context given a site's HTTP sign-in answers its challenge with it, on that site alone: the page, a script's request and an image behind it load and the tab takes input; a wrong password is the 401 itself; another site's challenge is cancelled, and that site hears nothing of the password", async (t) => {
  const told: string[] = [];
  const other = createServer((req, res) => {
    told.push(`${req.url} ${req.headers.authorization ?? "nothing"}`);
    res.writeHead(401, { "www-authenticate": 'Basic realm="other"', "content-type": "text/html" });
    res.end("<!doctype html><title>Other</title>");
  });
  t.after(() => {
    other.closeAllConnections();
    other.close();
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const signedIn = await browser.newContext({ baseURL: site.url, httpCredentials: { username: "preview", password: "s3cret", origin: site.url } });
  t.after(() => signedIn.close());
  const inside = await signedIn.newPage();
  const response = await inside.goto("/guarded", { timeout: 10_000 });
  assert.deepEqual([response?.status(), await inside.title()], [200, "Inside"]);
  // A challenge on a script's request or an image held Chrome's tab for good: answered, the page goes on and takes a click.
  await inside.goto("/guardedpage", { timeout: 10_000 });
  for (let i = 0; i < 50 && (await inside.locator("#s").textContent()) === ""; i++) await inside.waitForTimeout(100);
  assert.equal(await inside.locator("#s").textContent(), "fetch 200");
  await inside.locator("#b").click({ timeout: 5_000 });
  assert.equal(await inside.title(), "clicked");
  // Another site asks: it is not answered, and the page is its 401.
  const elsewhere = await inside.goto(`http://127.0.0.1:${(other.address() as { port: number }).port}/`, { timeout: 10_000 });
  assert.deepEqual([elsewhere?.status(), await inside.title()], [401, "Other"]);
  // However often it was asked (once here; twice by Firefox on CI's Linux, where the count failed this test): never with the password.
  assert.deepEqual([told[0], told.filter((asked) => !asked.endsWith(" nothing"))], ["/ nothing", []]);
  // A password the site does not take: asked a second time, the challenge is cancelled.
  const wrong = await browser.newContext({ baseURL: site.url, httpCredentials: { username: "preview", password: "not-it", origin: site.url } });
  t.after(() => wrong.close());
  const refused = await (await wrong.newPage()).goto("/guarded", { timeout: 10_000 });
  assert.equal(refused?.status(), 401);
});

test("a device descriptor emulates the viewport, the scale, five touch points and the user agent with its platform and client hints; locale, timezone, colour scheme and geolocation follow the options; viewport null keeps the window's size", { skip: isFirefox && "touch and mobile emulation are not on Firefox" }, async () => {
  const phone = await browser.newContext({ baseURL: site.url, ...devices["Pixel 7"], locale: "de-DE", timezoneId: "Asia/Tokyo", colorScheme: "dark", geolocation: { latitude: 48.85, longitude: 2.35 }, permissions: ["geolocation"] });
  const p = await phone.newPage();
  await p.goto("/width");
  assert.equal(await p.locator("#w").textContent(), "412 5 2.625");
  assert.equal(await p.evaluate(() => navigator.userAgent), devices["Pixel 7"]?.userAgent);
  assert.equal(await p.evaluate(() => navigator.platform), "Linux armv8l");
  assert.deepEqual(await p.evaluate(() => {
    const d = (navigator as { userAgentData?: { platform: string; mobile: boolean; brands: { brand: string }[] } }).userAgentData;
    return d === undefined ? undefined : { platform: d.platform, mobile: d.mobile, brands: d.brands.map((b) => b.brand) };
  }), { platform: "Android", mobile: true, brands: ["Chromium", "Google Chrome", "Not=A?Brand"] });
  assert.deepEqual(await p.evaluate(() => [navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone, new Date(0).getTimezoneOffset(), matchMedia("(prefers-color-scheme: dark)").matches]), ["de-DE", "Asia/Tokyo", -540, true]);
  assert.deepEqual(await p.evaluate(() => new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition((pos) => resolve([pos.coords.latitude, pos.coords.longitude]), (err) => reject(new Error(err.message))))), [48.85, 2.35]);
  await p.goto("/hints");
  assert.equal(await p.locator("#h").textContent(), 'sec-ch-ua: "Chromium";v="156", "Google Chrome";v="156", "Not=A?Brand";v="24" | sec-ch-ua-mobile: ?1 | sec-ch-ua-platform: "Android"');
  await phone.close();
  const iphone = await browser.newPage({ baseURL: site.url, ...devices["iPhone 15"] });
  await iphone.goto("/hints");
  assert.equal(await iphone.evaluate(() => `${navigator.platform} ${navigator.maxTouchPoints}`), "iPhone 5");
  assert.match((await iphone.locator("#h").textContent()) ?? "", /sec-ch-ua-mobile: \?1 \| sec-ch-ua-platform: "iOS"$/);
  // A screenshot of a page taller than the screen: Chrome drops touch emulation for it, and the phone gets its five touch points back.
  await iphone.setContent('<div style="height:4000px">tall</div>');
  assert.ok((await iphone.screenshot({ fullPage: true })).length > 1000);
  assert.equal(await iphone.evaluate(() => navigator.maxTouchPoints), 5, "a pinch still has its fingers after the screenshot");
  await iphone.close();
  const bare = await browser.newPage({ baseURL: site.url, viewport: null });
  await bare.goto("/width");
  assert.notEqual(await bare.evaluate(() => window.innerWidth), 1280);
  assert.equal(await bare.evaluate(() => matchMedia("(prefers-color-scheme: light)").matches), true, "light unless asked, whatever the host prefers");
  await bare.close();
  await assert.rejects(browser.newContext({ viewport: null, isMobile: true }), /"isMobile" option is not supported with null "viewport"/);
  const contexts = browser.contexts().length;
  await assert.rejects(browser.newContext({ permissions: ["x-ray"] }), /unknown permission "x-ray"/);
  assert.equal(browser.contexts().length, contexts, "refused before a context was made");
});

test("a fresh context's first page: Chrome's own favicon fetch and its 404 stay out of the console, as the request stays out of the network events", async () => {
  const ctx = await browser.newContext({ baseURL: site.url });
  const p = await ctx.newPage();
  const consoles: string[] = [];
  const requests: string[] = [];
  p.on("console", (m) => consoles.push(`${m.type()}: ${m.text()}`));
  p.on("request", (r) => requests.push(r.url()));
  await p.goto("/");
  await p.waitForLoadState("networkidle");
  await p.waitForTimeout(300);
  assert.deepEqual(consoles, [], "the favicon's 404 is Chrome's business");
  assert.deepEqual(requests, [`${site.url}/`]);
  await ctx.close();
});

test("getByTestId reads the context's attribute", async () => {
  const ctx = await browser.newContext({ baseURL: site.url, testIdAttribute: "data-qa" });
  const p = await ctx.newPage();
  await p.setContent('<button data-qa="go">Go</button><button data-testid="go">No</button>');
  assert.equal(await p.getByTestId("go").evaluate((e: Element) => e.textContent), "Go");
  assert.equal(await p.getByTestId("go", "data-testid").evaluate((e: Element) => e.textContent), "No");
  await ctx.close();
});

test("a command in flight when its page closes ends with the closed error, instead of never: closed by itself, or with its context", async () => {
  for (const how of ["page", "context"] as const) {
    const context = await browser.newContext({ baseURL: site.url });
    const p = await context.newPage();
    await p.goto("/");
    // An evaluation the page never answers (a script that waits for something that does not come).
    const inFlight = p.evaluate(() => new Promise(() => undefined)).then(() => "resolved", (err: Error) => first(err));
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (how === "page") await p.close();
    await context.close();
    const ended = await Promise.race([inFlight, new Promise<string>((resolve) => setTimeout(() => resolve("still waiting after 3 s"), 3_000))]);
    assert.match(ended ?? "", /Target page, context or browser has been closed/, `closed with its ${how}`);
  }
});

test("a goto right after one that became a download is its own navigation: the download's late word does not end it", async () => {
  // Chrome says "a download" in the navigation's answer and "it begins" a few milliseconds later: the next goto was the one waiting by then, and a crawl wrote "status: none" for the page after every link that downloads.
  for (let round = 0; round < 6; round++) {
    await assert.rejects(page.goto("/download"), /Download is starting/);
    assert.equal((await page.goto("/second"))?.status(), 200, `round ${round}`);
  }
});

test("whatever was in flight when a page closes ends in the closed error's words: a click in a handler that never returns, keys, a screenshot, a count; and a context closed while one of its pages is being opened leaves no rejection nobody handles", async () => {
  const p = await browser.newPage({ baseURL: site.url });
  await p.goto("/");
  // A page busy for good: nothing asked of it is answered.
  void p.evaluate(() => setTimeout(() => { for (;;); }, 0)).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const words = (work: Promise<unknown>): Promise<string> => work.then(() => "resolved", (err: Error) => first(err));
  const inFlight = [words(p.locator("h1").count()), words(p.screenshot()), words(p.keyboard.type("ab")), words(p.mouse.click(10, 10))];
  await new Promise((resolve) => setTimeout(resolve, 200));
  await p.close();
  const ended = await Promise.race([Promise.all(inFlight), new Promise<string[]>((resolve) => setTimeout(() => resolve(["still waiting after 5 s"]), 5_000))]);
  // Firefox ends its input commands in its own words (no such frame).
  for (const said of ended) assert.match(said, isFirefox ? /has been closed|no such frame|resolved/ : /Target page, context or browser has been closed|resolved/, ended.join(" | "));
  if (isFirefox) return;
  // In a process of its own: a rejection nobody handles ends the process.
  const script = `
    const { launchBrowser } = await import(${JSON.stringify(new URL("../src/context.ts", import.meta.url).href)});
    const browser = await launchBrowser();
    for (const wait of [0, 5, 15, 30, 60, 100, 150]) {
      const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
      await context.addInitScript("window.x = 1");
      const opening = context.newPage().then(() => "opened", () => "refused");
      await new Promise((resolve) => setTimeout(resolve, wait));
      await context.close().catch(() => undefined);
      await opening;
    }
    await browser.close();
    console.log("ended as it should");`;
  const child = await new Promise<{ code: number | null; out: string }>((resolve) => execFile(process.execPath, ["--input-type=module", "-e", script], { timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err === null ? 0 : ((err as { code?: number }).code ?? 1), out: `${stdout}${stderr}` })));
  assert.deepEqual([child.code, child.out.trim()], [0, "ended as it should"], child.out);
});

test("a popup is closed as it opens and the opener goes on; setDefaultTimeout bounds the waits", async () => {
  await page.goto("/popup");
  await page.locator("#open").click();
  await page.waitForTimeout(500);
  assert.equal(await page.title(), "Popup");
  const urls = await openUrls();
  assert.ok(!urls.includes(`${site.url}/second`), urls.join());
  context.setDefaultTimeout(100);
  try {
    await assert.rejects(page.locator("#nope").click(), /locator\.click: Timeout 100ms exceeded/);
  } finally {
    context.setDefaultTimeout(30_000);
  }
});
