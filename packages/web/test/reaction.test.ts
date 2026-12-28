import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, stepKey, type Action, type Entry, type RecordingStore } from "@omniqa/core";
import type { BrowserLike } from "../src/driver.ts";
import { launchBrowser } from "./helpers.ts";
import { createWebEngine } from "../src/engine.ts";

let browser: BrowserLike;
let rootDir: string;
before(async () => {
  browser = await launchBrowser();
  rootDir = await mkdtemp(join(tmpdir(), "omniqa-reaction-"));
});
after(async () => browser.close());

const INTENT = "click the Contact us link";
const KEY = stepKey(0, INTENT);
/** A page whose link brings the contact form at its foot on screen. `href` is the attribute as written, or nothing: what a change loses. */
const shop = (href: string) => `<!doctype html><title>Shop</title>
<main><a${href}>Contact us</a><div style="height:3000px"></div>
<form id="contact"><label>Email <input name="email"></label><button>Send</button></form></main>`;
const click = (reaction?: Action["reaction"]): Action => ({ verb: "click", seen: { role: "link", name: "Contact us" }, ...(reaction === undefined ? {} : { reaction }) });

/** A cached run of the one step on a fresh page that shows `html`, from a recording of `recorded`: a model that is asked fails the run. */
async function run(html: string, recorded: Action | Action[], actionTimeout?: number) {
  const page = await browser.newPage();
  await page.setContent(html);
  const data: Record<string, Record<string, Entry>> = { t: { [KEY]: { intent: INTENT, actions: [recorded].flat() } } };
  const store: RecordingStore = { get: (t, k) => data[t]?.[k], async set(t, k, e) { (data[t] ??= {})[k] = e; } };
  const reports: string[] = [];
  const agent = createAgent({
    engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir, missTimeout: 300, actionTimeout }),
    models: { complete: () => Promise.reject(new Error("a cached run asks no model")) },
    store,
    title: "t",
    environment: "staging",
    explore: false,
    missTimeout: 300,
    report: (m) => reports.push(m),
  });
  await agent.do(INTENT);
  return { data, reports };
}

test("a link recorded with where it led replays while it works, and fails its step once it leads nowhere: the click finds the link by its words and changes nothing; one that is no link any more is not found", async () => {
  assert.deepEqual((await run(shop(' href="#contact"'), click("address"))).reports, []);
  await assert.rejects(run(shop(' href="javascript:void(0)"'), click("address")), /^Error: behavior changed at step 1 \("click the Contact us link"\): click link "Contact us" changed nothing on the page; when recorded it changed the page's address$/);
  // Without its href it is words of the page, which nobody would click.
  await assert.rejects(run(shop(""), click("address")), /^Error: recording stale at step 1 \("click the Contact us link"\): action 1 click link "Contact us" did not match \(no link reads "Contact us"\); /);
});

test("a recording written before reactions were kept gets the one its first passing run saw", async () => {
  const filled = await run(shop(' href="#contact"'), click());
  assert.deepEqual(filled.data.t![KEY], { intent: INTENT, actions: [click("address")] });
  assert.deepEqual(filled.reports, ['omniqa: recorded the reactions of step 1 ("click the Contact us link")']);
});

/** A wizard that works for four seconds once Next is clicked: its Continue is on screen, disabled, and then opens the gallery, or does nothing where it is `dead`. */
const wizard = (dead = false) => `<!doctype html><title>Studio</title>
<main><p id="state">One question left</p><button id="next">Next</button> <button id="on" disabled>Continue</button>
<script>
const state = document.getElementById("state"), on = document.getElementById("on");
document.getElementById("next").onclick = () => { state.textContent = "Making your picture"; setTimeout(() => { state.textContent = "Your picture is ready"; on.disabled = false; }, 4000); };
${dead ? "" : 'on.onclick = () => { state.textContent = "The gallery is open"; };'}
</script></main>`;
const press = (name: string): Action => ({ verb: "click", seen: { role: "button", name }, reaction: "screen" });

test("a control that is disabled while the page works is clicked once it is enabled, where the recording waited there: without the wait it has the time any control has, and a click on it that does nothing still fails the step", async () => {
  // Two seconds for an action: less than the page works for, and enough for a click on a slow machine.
  assert.deepEqual((await run(wizard(), [press("Next"), { verb: "wait" }, press("Continue")], 2_000)).reports, []);
  await assert.rejects(run(wizard(), [press("Next"), press("Continue")], 2_000), /^TimeoutError: locator\.click: Timeout 2000ms exceeded\. element is not enabled/);
  await assert.rejects(run(wizard(true), [press("Next"), { verb: "wait" }, press("Continue")], 2_000), /^Error: behavior changed at step 1 \([^)]*\): click button "Continue" changed nothing on the page; when recorded it changed what is on screen$/);
});

test("a click whose request is answered after the miss timeout is waited for; where the answer changes nothing the step fails once it is there", async (t) => {
  const server = createServer((_req, res) => void setTimeout(() => res.setHeader("access-control-allow-origin", "*").end("ok"), 2_000));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const form = (answered: string) => `<!doctype html><title>Shop</title><main><p id="state">One change to save</p>
<button onclick="fetch('http://127.0.0.1:${(server.address() as AddressInfo).port}/save').then(() => { ${answered} })">Save</button></main>`;
  assert.deepEqual((await run(form("state.textContent = 'Saved'"), press("Save"))).reports, []);
  const started = performance.now();
  await assert.rejects(run(form(""), press("Save")), /^Error: behavior changed at step 1 \([^)]*\): click button "Save" changed nothing on the page; when recorded it changed what is on screen$/);
  const took = performance.now() - started;
  assert.ok(took >= 2_000 && took < 20_000, `${took} ms`);
});

test("an action whose document is answered after the action's own time is made once and waited for; one that was never made still fails, though the page is on its way elsewhere", async (t) => {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    if (req.url !== "/favicon.ico") asked.push(`${req.method} ${req.url}`);
    setTimeout(() => res.setHeader("content-type", "text/html").end("<!doctype html><title>Export</title><h1>Your export</h1>"), 3_000);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const slow = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sent = { ...press("Export"), reaction: "address" } as Action;
  assert.deepEqual((await run(`<!doctype html><title>Shop</title><form action="${slow}/form" method="post"><button>Export</button></form>`, sent, 1_500)).reports, []);
  const link: Action = { verb: "click", seen: { role: "link", name: "Export" }, reaction: "address" };
  assert.deepEqual((await run(`<!doctype html><title>Shop</title><a href="${slow}/link">Export</a>`, link, 1_500)).reports, []);
  const enter: Action = { verb: "press", value: "Enter", seen: { role: "textbox", name: "Month" }, reaction: "address" };
  assert.deepEqual((await run(`<!doctype html><title>Shop</title><form action="${slow}/enter" method="post"><label>Month <input name="month"></label></form>`, enter, 1_500)).reports, []);
  assert.deepEqual(asked.splice(0), ["POST /form", "GET /link", "POST /enter"], "asked for once each");
  const covered = `<!doctype html><title>Shop</title><button>Export</button><div class="cover" style="position:fixed;inset:0"></div>
<script>setTimeout(() => { location.href = "${slow}/elsewhere"; }, 700);</script>`;
  await assert.rejects(run(covered, sent, 1_500), /^TimeoutError: locator\.click: Timeout 1500ms exceeded\. <div class="cover"[^\n]* intercepts pointer events/);
  assert.deepEqual(asked, ["GET /elsewhere"]);
  // A page its own script holds up is on its way nowhere: a click there fails in its own time, as nothing could be read of the page either.
  const busy = `<!doctype html><title>Shop</title><button onclick="const end = Date.now() + 3000; while (Date.now() < end);">Export</button>`;
  await assert.rejects(run(busy, sent, 1_500), /^TimeoutError: locator\.click: Timeout 1500ms exceeded/);
});

test("a replay's first action on a page that has just opened waits until the page has come up: a layer that comes with the page's data and goes at any click is closed by that click, as it was when a person recorded it, and the next step's button is free", async (t) => {
  // The chat of a product: its greeting and its suggestion come with its data, and with them a layer over the chat that any click
  // closes. A person, and the walk that recorded the steps, click the notice's button with the layer there. A replay that clicked
  // at once left the layer for the next step, whose button it covers.
  const chat = `<!doctype html><title>Chat</title>
<main><p id="said">Lily</p><div id="suggestions"></div></main>
<aside id="notice" style="position:fixed;left:0;right:0;bottom:0;z-index:2;background:white">We use cookies <button onclick="document.getElementById('notice').remove()">Accept</button></aside>
<script>
fetch("/greeting").then((answer) => answer.text()).then((greeting) => {
  const said = document.getElementById("said");
  said.textContent = greeting;
  document.getElementById("suggestions").innerHTML = "<button>Keep going</button>";
  document.querySelector("#suggestions button").onclick = () => { said.textContent = "You: Keep going"; };
  const layer = document.createElement("div");
  layer.className = "layer";
  layer.style.cssText = "position:fixed;inset:0;z-index:1";
  document.body.append(layer);
  document.addEventListener("click", () => layer.remove(), { capture: true, once: true });
});
</script>`;
  const server = createServer((req, res) => {
    if (req.url === "/greeting") setTimeout(() => res.end("Hey! How are you doing today?"), 300);
    else res.setHeader("content-type", "text/html").end(req.url === "/" ? chat : "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const steps = ["accept the cookie notice", "click the Keep going suggestion"] as const;
  const data: Record<string, Record<string, Entry>> = { t: { [stepKey(0, steps[0])]: { intent: steps[0], actions: [press("Accept")] }, [stepKey(1, steps[1])]: { intent: steps[1], actions: [press("Keep going")] } } };
  const store: RecordingStore = { get: (title, key) => data[title]?.[key], async set(title, key, entry) { (data[title] ??= {})[key] = entry; } };
  const page = await browser.newPage();
  const reports: string[] = [];
  const agent = createAgent({
    // Two seconds for an action: the time a click on a covered button is given before it fails.
    engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir, actionTimeout: 2_000 }),
    models: { complete: () => Promise.reject(new Error("a cached run asks no model")) },
    store,
    title: "t",
    environment: "staging",
    explore: false,
    report: (m) => reports.push(m),
  });
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await agent.do(steps[0]);
  await agent.do(steps[1]);
  assert.equal(await page.locator("#said").textContent(), "You: Keep going");
  assert.deepEqual(reports, []);
});
