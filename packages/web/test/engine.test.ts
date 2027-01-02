import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { devices } from "@omniqa/browser";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { isFirefox, launchBrowser } from "./helpers.ts";
import { createAgent, gapped, PointRefused, pngSize, ReplayMiss, type Act, type Action, type Decision, type Engine } from "@omniqa/core";
import { createShop } from "../../../examples/shop/shop.js";
import { createWebEngine, explained, jpegWidth, unplaced } from "../src/engine.ts";
import { takeSnapshot, type WebSnapshot } from "../src/snapshot.ts";

let browser: BrowserLike;
let page: PageLike;
let engine: Engine;
let rootDir: string;
before(async () => {
  browser = await launchBrowser();
  page = await browser.newPage();
  rootDir = await mkdtemp(join(tmpdir(), "omniqa-engine-"));
  await mkdir(join(rootDir, "fixtures"));
  await writeFile(join(rootDir, "fixtures", "avatar.png"), "png");
  engine = createWebEngine(page, { testIdAttribute: "data-testid", rootDir, missTimeout: 300 });
});
after(async () => browser.close());

const APP = `<!doctype html><title>Shop</title>
<main>
  <form onsubmit="event.preventDefault(); out.textContent = 'submitted ' + this.name.value + ' ' + this.country.value + ' ' + this.agree.checked + ' ' + (this.avatar.files[0]?.name ?? 'nofile')">
    <label>Name <input name="name"></label>
    <label>Country <select name="country"><option>United States</option><option>Germany</option></select></label>
    <label><input type="checkbox" name="agree"> Agree</label>
    <label>Avatar <input type="file" name="avatar"></label>
    <button type="submit">Save</button>
  </form>
  <p id="out"></p>
  <iframe name="pay" srcdoc="<button onclick=&quot;this.textContent='Paid'&quot;>Pay now</button>"></iframe>
  <div style="height:3000px"></div>
</main>`;

/** A decision as the agent hands it to the engine: the point in CSS pixels, -1 without one. */
const decide = (verb: Decision["verb"], ref = "", value = "", at = { x: -1, y: -1 }): Decision => ({ verb, ref, value, reason: "", by: "name", ...at });

/** The centre of row `ref`'s element in CSS pixels of the top viewport, where a model reads it off the screenshot. */
async function centre(snap: WebSnapshot, ref: string, on: PageLike = page): Promise<{ x: number; y: number }> {
  const row = snap.elements.find((e) => e.ref === ref);
  assert.ok(row, `no row ${ref}`);
  let frame = on.mainFrame();
  for (const id of row.frame) frame = (await (await frame.evaluateHandle((n) => window.__omniqa?.nodes.get(n) ?? null, id)).asElement()?.contentFrame()) ?? frame;
  const box = await (await frame.evaluateHandle((n) => window.__omniqa?.nodes.get(n) ?? null, row.node)).asElement()?.boundingBox();
  assert.ok(box, `${ref} has no box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function fresh() {
  await page.setContent(APP);
  const snap = await takeSnapshot(page);
  const ref = (name: string) => snap.elements.find((e) => e.name === name)?.ref ?? "";
  /** `verb` on the element named `name`, at its centre. */
  const on = async (verb: Decision["verb"], name: string, value = "") => decide(verb, ref(name), value, await centre(snap, ref(name)));
  return { snap, ref, on };
}

test("perform fills, selects, checks, uploads and clicks, returning recordable actions", async () => {
  const { snap, on } = await fresh();
  const fill = await engine.perform(await on("fill", "Name", "Alice"), snap);
  // What a user sees of the field, and nothing of the page's markup: no css path, no attribute.
  assert.deepEqual(fill, { verb: "fill", seen: { role: "textbox", name: "Name", in: "form", after: "", before: "combobox Country" }, value: "Alice" });
  assert.equal((await engine.perform(await on("select", "Country", "Germany"), snap)).value, "Germany");
  assert.equal((await engine.perform(await on("check", "Agree"), snap)).value, undefined);
  const upload = await engine.perform(await on("upload", "Avatar", "fixtures/avatar.png"), snap);
  assert.equal(upload.value, "fixtures/avatar.png");
  const click = await engine.perform(await on("click", "Save"), snap);
  assert.deepEqual([Object.keys(click), click.seen?.role, click.seen?.name], [["verb", "seen"], "button", "Save"]);
  assert.equal(await page.locator("#out").textContent(), "submitted Alice Germany true avatar.png");
  assert.equal((await engine.perform(await on("check", "Agree", "off"), snap)).value, "off");
  assert.equal(await page.locator("input[name=agree]").isChecked(), false);
});

test("upload takes a file of the test directory and no other: a path a page talked the model into is refused before the page gets a file", async () => {
  const { snap, on } = await fresh();
  // /etc/hosts is there on every machine the suite runs on: unrefused, the page would hold it.
  for (const path of ["/etc/hosts", "../../../../../../../../etc/hosts", "fixtures/../../outside.png"]) {
    await assert.rejects(async () => engine.perform(await on("upload", "Avatar", path), snap), new RegExp(`^Error: upload takes a file of the test directory \\(${rootDir.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\), and ${JSON.stringify(path).replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")} is outside it$`), path);
  }
  assert.equal(await page.locator('input[name="avatar"]').evaluate((input) => (input as HTMLInputElement).files?.length), 0);
  await assert.rejects(engine.replay({ verb: "upload", targets: [{ kind: "label", value: "Avatar" }], value: "/etc/hosts" }), /upload takes a file of the test directory/, "a recording is read the same way");
});

test("navigate stays on the product's hosts where the engine is told them: another site and a url that is no page of a site are refused, a path and a host of the product are opened", async (t) => {
  const site = createServer((request, response) => void response.writeHead(200, { "content-type": "text/html" }).end(`<title>${request.url}</title>`));
  await new Promise<void>((resolve) => void site.listen(0, "127.0.0.1", resolve));
  t.after(() => void site.close());
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const context = await browser.newContext({ baseURL: `${origin}/app` });
  t.after(() => context.close());
  const own = await context.newPage();
  const limited = createWebEngine(own, { testIdAttribute: "data-testid", rootDir, baseURL: `${origin}/app` });
  await own.goto("/start");
  const snap = await limited.snapshot();
  for (const url of ["https://evil.example/collect?q=1", "//evil.example/collect", `http://localhost:${new URL(origin).port}/`, "file:///etc/hosts", "data:text/html,<h1>Elsewhere</h1>", "javascript:alert(1)", "about:blank"]) {
    await assert.rejects(limited.perform(decide("navigate", "", url), snap), /^Error: navigate stays on the product \(127\.0\.0\.1\): /, url);
    await assert.rejects(limited.replay({ verb: "navigate", value: url }), /^Error: navigate stays on the product/, url);
  }
  assert.equal(new URL(own.url()).pathname, "/start", "nothing was opened");
  assert.deepEqual(await limited.perform(decide("navigate", "", "/cart?x=1"), snap), { verb: "navigate", value: "/cart?x=1" });
  assert.equal(own.url(), `${origin}/cart?x=1`);
  await limited.perform(decide("navigate", "", `${origin}/about`), snap);
  assert.equal(own.url(), `${origin}/about`);
});

test("press, scroll, wait and navigate work with and without a ref", async () => {
  const { snap, on } = await fresh();
  const press = await engine.perform(await on("press", "Name", "Enter"), snap);
  assert.equal(press.value, "Enter");
  assert.equal(press.seen?.name, "Name");
  assert.equal(await page.locator("#out").textContent(), "submitted  United States false nofile");
  assert.deepEqual(await engine.perform(decide("press", "", "Tab"), snap), { verb: "press", value: "Tab" });
  assert.deepEqual(await engine.perform(decide("scroll", "", "down"), snap), { verb: "scroll", value: "down" });
  assert.ok((await page.evaluate(() => scrollY)) > 0);
  assert.deepEqual(await engine.perform(decide("scroll", "", "up"), snap), { verb: "scroll", value: "up" });
  assert.deepEqual(await engine.perform(decide("wait"), snap), { verb: "wait" });
  assert.deepEqual(await engine.perform(decide("navigate", "", "data:text/html,<h1>Elsewhere</h1>"), snap), { verb: "navigate", value: "data:text/html,<h1>Elsewhere</h1>" });
  assert.match(page.url(), /^data:/);
});

test("scroll bottom and top reach that end of the page in one action, however many screens away it is; replay repeats them", async () => {
  const { snap } = await fresh();
  const where = () => page.evaluate(() => [Math.round(scrollY), document.documentElement.scrollHeight - innerHeight]) as Promise<[number, number]>;
  assert.deepEqual(await engine.perform(decide("scroll", "", "bottom"), snap), { verb: "scroll", value: "bottom" });
  const [at, max] = await where();
  assert.ok(max > 560 * 3, `the page is several scrolls long (${max})`);
  assert.ok(max - at <= 1, `at the bottom (${at} of ${max})`);
  assert.deepEqual(await engine.perform(decide("scroll", "", "top"), snap), { verb: "scroll", value: "top" });
  assert.equal((await where())[0], 0);
  await engine.replay({ verb: "scroll", value: "bottom" });
  assert.ok(max - (await where())[0] <= 1, "the replay is at the bottom again");
  // the page is shared and setContent keeps its scroll: the next test starts at the top
  await engine.replay({ verb: "scroll", value: "top" });
  assert.equal((await where())[0], 0);
});

test("perform rejects unknown refs and element verbs without a ref", async () => {
  const { snap } = await fresh();
  await assert.rejects(engine.perform(decide("click", "e99"), snap), /e99/);
  await assert.rejects(engine.perform(decide("fill", "", "x"), snap), /needs a ref/);
});

test("replay re-executes recorded actions and misses once the element changed", async () => {
  const { snap, on } = await fresh();
  const actions = [await engine.perform(await on("fill", "Name", "Alice"), snap), await engine.perform(await on("click", "Save"), snap)];
  await page.setContent(APP);
  for (const action of actions) await engine.replay(action);
  assert.equal(await page.locator("#out").textContent(), "submitted Alice United States false nofile");
  await page.setContent(APP.replace(">Save<", ">Store<"));
  await engine.replay(actions[0]!);
  await assert.rejects(engine.replay(actions[1]!), (e) => e instanceof ReplayMiss && e.message === 'no button reads "Save"');
});

/** A recorded action's element, by the name of its field in APP. */
const formField = (name: string): Pick<Action, "targets"> => ({ targets: [{ kind: "css", value: `[name=${name}]` }] });

test("a replayed action calls `before` once, on the page as the action finds it, whichever its verb and with an element or without one", async () => {
  await page.goto("about:blank");
  await page.setContent(APP);
  /** What any of the actions below changes: the form's values, what was submitted, the focus and the address. */
  const state = () => page.evaluate(() => {
    const form = document.forms[0];
    const values = form === undefined ? [] : [...new FormData(form)].map(([name, value]) => `${name}=${typeof value === "string" ? value : value.name}`);
    return [...values, document.getElementById("out")?.textContent, (document.activeElement as HTMLInputElement | null)?.name, location.href];
  });
  for (const action of [
    { verb: "fill", ...formField("name"), value: "Alice" },
    { verb: "select", ...formField("country"), value: "Germany" },
    { verb: "check", ...formField("agree") },
    { verb: "upload", ...formField("avatar"), value: "fixtures/avatar.png" },
    { verb: "click", targets: [{ kind: "text", value: "Save" }] },
    { verb: "check", ...formField("agree"), value: "off" },
    { verb: "press", ...formField("name"), value: "Enter" },
    { verb: "press", value: "Tab" },
    { verb: "navigate", value: "data:text/html,<h1>Elsewhere</h1>" },
  ] as Action[]) {
    const [found, seen] = [await state(), [] as unknown[]];
    await engine.replay(action, async () => seen.push(await state()));
    assert.deepEqual(seen, [found], JSON.stringify(action));
    assert.notDeepEqual(await state(), found, JSON.stringify(action));
  }
});

/** How long `ready` takes, given `ms`, for a recorded click on the button Continue. */
async function untilReady(ms: number): Promise<number> {
  const click: Action = { verb: "click", targets: [{ kind: "role", role: "button", name: "Continue" }], fingerprint: { tag: "button", text: "Continue" } };
  const started = performance.now();
  await engine.ready?.(click, ms);
  return performance.now() - started;
}

test("ready waits until a recorded element is there and enabled; one that has not come is a miss, and one still disabled is left to the action, which says so", async () => {
  // Not on the page yet, disabled itself, and in a part of the page that is.
  for (const html of ["<p>Making your picture</p>", "<button disabled>Continue</button>", '<div aria-disabled="true"><button>Continue</button></div>']) {
    await page.setContent(`<!doctype html><main>${html}</main><script>setTimeout(() => { document.querySelector("main").innerHTML = "<button>Continue</button>"; }, 700);</script>`);
    assert.ok((await untilReady(20_000)) > 300, html);
    assert.equal(await page.locator("main > button:enabled").count(), 1, html);
  }
  await page.setContent("<main><p>Making your picture</p></main>");
  await assert.rejects(untilReady(300), (e) => e instanceof ReplayMiss && e.message === 'no candidate matched: role button "Continue" matched 0');
  await page.setContent("<main><button disabled>Continue</button></main>");
  const waited = await untilReady(300);
  assert.ok(waited >= 299 && waited < 5_000, `${waited} ms`);
  // It answers whether the element is enabled by then: a replay gives one that is not the time a working page has.
  const click: Action = { verb: "click", seen: { role: "button", name: "Continue" } };
  assert.equal(await engine.ready?.(click, 100), false);
  await page.setContent("<main><button>Continue</button></main>");
  assert.equal(await engine.ready?.(click, 100), true);
});

test("pending: a request the page made since the last action has no answer yet. A script's and a document on its way count; what stays open by design, what carries nothing the page waits for, what was asked before the action and what a document that is gone had asked do not", async (t) => {
  const asks: Record<string, string> = {
    fetch: "fetch('/answer')",
    xhr: "const x = new XMLHttpRequest(); x.open('GET', '/answer'); x.send();",
    frame: "const f = document.createElement('iframe'); f.src = '/answer'; document.body.append(f);",
    leave: "setTimeout(() => { location.href = '/answer'; }, 300);",
    // Chrome never says how a request ended whose document was replaced. The page leaves a second after the click and no sooner:
    // until it does, its request is what is open, and the first look below comes after the replay's own 100 ms and a slow machine's.
    gone: "fetch('/answer?never'); setTimeout(() => { location.href = '/quiet'; }, 1000);",
    events: "window.kept = new EventSource('/events');",
    socket: "window.kept = new WebSocket('ws://' + location.host + '/socket');",
    beacon: "navigator.sendBeacon('/answer', 'x');",
    picture: "new Image().src = '/answer';",
    nothing: "",
  };
  const server = createServer((req, res) => {
    if (req.url === "/answer") return void setTimeout(() => res.end("ok"), 1_200);
    if (req.url === "/answer?never") return;
    if (req.url === "/events") return void res.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
    res.setHeader("content-type", "text/html");
    if (req.url === "/quiet") return void res.end("<!doctype html><title>Shop</title><p>Nothing is asked here</p>");
    res.end(`<!doctype html><title>Shop</title>${Object.entries(asks).map(([name, script]) => `<button onclick="${script}">${name}</button>`).join(" ")}<script>fetch("/answer?never").catch(() => undefined);</script>`);
  });
  // A socket whose handshake is never answered.
  server.on("upgrade", (_req, socket) => socket.on("error", () => undefined));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const seen = await Promise.all(Object.keys(asks).map(async (name) => {
    const own = await browser.newPage();
    t.after(() => own.context().close());
    const asking = createWebEngine(own, { testIdAttribute: "data-testid", rootDir });
    await own.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    // The page's own request, before any action. Firefox tells of it a moment after the page has loaded.
    for (const until = Date.now() + 5_000; (await asking.pending?.()) !== true; await sleep(50)) assert.ok(Date.now() < until, `${name}: the page's own request is not seen`);
    await asking.replay({ verb: "click", targets: [{ kind: "role", role: "button", name }] });
    const said = [];
    for (const until = Date.now() + 2_500; Date.now() < until; await sleep(50)) said.push(await asking.pending?.());
    return [name, said.includes(true), said.at(-1)];
  }));
  assert.deepEqual(seen, [
    ["fetch", true, false],
    ["xhr", true, false],
    ["frame", true, false],
    ["leave", true, false],
    ["gone", true, false],
    ["events", false, false],
    ["socket", false, false],
    ["beacon", false, false],
    ["picture", false, false],
    ["nothing", false, false],
  ]);
});

test("navigate also opens a host the product links to where its owner switched it on (tests: true in .omniqa/approved-hosts.yaml): that host and no other, and the refusal names what is allowed", async (t) => {
  const serve = async (): Promise<number> => {
    const site = createServer((request, response) => void response.writeHead(200, { "content-type": "text/html" }).end(`<title>${request.url}</title>`));
    t.after(() => void site.close());
    await new Promise<void>((resolve) => void site.listen(0, "127.0.0.1", resolve));
    return (site.address() as AddressInfo).port;
  };
  const [product, mail, other] = [await serve(), await serve(), await serve()];
  const context = await browser.newContext({ baseURL: `http://127.0.0.1:${product}` });
  t.after(() => context.close());
  const own = await context.newPage();
  // The mail catcher is the same machine under another name and port: a host of its own, named with its port.
  const engine = createWebEngine(own, { testIdAttribute: "data-testid", rootDir, baseURL: `http://127.0.0.1:${product}`, linkedHosts: [`localhost:${mail}`] });
  await own.goto("/start");
  const snap = await engine.snapshot();
  await engine.perform(decide("navigate", "", `http://localhost:${mail}/inbox`), snap);
  assert.equal(own.url(), `http://localhost:${mail}/inbox`);
  await engine.replay({ verb: "navigate", value: "/back" });
  assert.equal(own.url(), `http://127.0.0.1:${product}/back`, "a path is the product's, as before");
  await assert.rejects(engine.perform(decide("navigate", "", `http://localhost:${other}/`), snap), new RegExp(`^Error: navigate stays on the product \\(127\\.0\\.0\\.1\\) and the hosts \\.omniqa/approved-hosts\\.yaml says tests: true for \\(localhost:${mail}\\): "http://localhost:${other}/" is on localhost$`));
});

test("an action on an element whose words hold an account's value replays from what a recording keeps of it: the words around the gap, whichever account is signed in, and no other element", async () => {
  const account = (address: string, out = "Sign out") => `<!doctype html><title>Account</title><nav><a href="#out" onclick="document.title = 'signed out'">${out} ${address}</a> <a href="#in">Sign in</a></nav><label>Note for ${address} <input name="note"></label>`;
  const redact = (text: string) => text.split("demo@shop.test").join("[redacted]");
  await page.setContent(account("demo@shop.test"));
  const snap = await takeSnapshot(page);
  const ref = (start: string) => snap.elements.find((e) => e.name.startsWith(start))?.ref ?? "";
  const click = gapped(await engine.perform(decide("click", ref("Sign out"), "", await centre(snap, ref("Sign out"))), snap), redact);
  const fill = gapped(await engine.perform(decide("fill", ref("Note for"), "hello", await centre(snap, ref("Note for"))), snap), redact);
  // What the recording keeps names the account nowhere, and still names the element.
  assert.doesNotMatch(JSON.stringify([click, fill]), /demo@shop\.test/);
  assert.deepEqual([click.seen?.role, click.seen?.name, fill.seen?.name], ["link", "Sign out [redacted]", "Note for [redacted]"]);
  for (const address of ["demo@shop.test", "other@shop.test"]) {
    await page.setContent(account(address));
    await engine.replay(fill);
    assert.equal(await page.locator("input[name=note]").evaluate((input: HTMLInputElement) => input.value), "hello", address);
    await engine.replay(click);
    assert.equal(await page.title(), "signed out", address);
  }
  // The link's own words changed: the gap stands for the address, not for them.
  await page.setContent(account("demo@shop.test", "Leave as"));
  await assert.rejects(engine.replay(click), ReplayMiss);
});

test("a recording an earlier version made by locators replays by them and is answered as it is kept from then on: by what a user sees, which finds the element where the page's markup has changed", async () => {
  await page.setContent(APP);
  const path = "body > main:nth-child(1) > form:nth-child(1) > label:nth-child(1) > input:nth-child(1)";
  const old: Action = { verb: "fill", targets: [{ kind: "role", role: "textbox", name: "Name" }, { kind: "css", value: path }], fingerprint: { tag: "input", text: "Name", attrs: { name: "name" } }, value: "Alice", reaction: "screen" };
  const kept = (await engine.replay(old)) as Action;
  assert.deepEqual(kept, { verb: "fill", seen: { role: "textbox", name: "Name", in: "form", after: "", before: "combobox Country" }, value: "Alice", reaction: "screen" });
  // In a frame: the css of its host becomes the frame as it is named.
  const pay: Action = { verb: "click", targets: [{ kind: "role", role: "button", name: "Pay now" }], fingerprint: { tag: "button", text: "Pay now" }, frame: ["body > main:nth-child(1) > iframe:nth-child(3)"] };
  const inFrame = (await engine.replay(pay)) as Action;
  assert.deepEqual([inFrame.frame, inFrame.seen?.name, inFrame.targets, inFrame.fingerprint], [[{ name: "", nth: 1, of: 1 }], "Pay now", undefined, undefined]);
  assert.equal(await page.frameLocator("iframe").locator("button").textContent(), "Paid");
  // A wrapper more around the form: the css path alone finds nothing now, and what a user sees is where it was.
  await page.setContent(APP.replace("<form", '<div class="panel"><form').replace("</form>", "</form></div>"));
  await assert.rejects(engine.replay({ ...old, targets: [{ kind: "css", value: path }] }), ReplayMiss);
  assert.equal(await engine.replay(kept), undefined, "one kept by what a user sees is answered with nothing");
  assert.equal(await page.locator("input[name=name]").evaluate((input: HTMLInputElement) => input.value), "Alice");
  assert.equal(await engine.replay({ verb: "press", value: "Tab" }), undefined);
  // One recorded by a css path alone, without a fingerprint, as an earlier version kept a control it found by nothing else.
  await page.setContent(`<main><button id="tick" onclick="out.textContent = 'ticked'">Tick</button><p id="out"></p></main>`);
  const byPath = (await engine.replay({ verb: "click", targets: [{ kind: "css", value: "#tick" }] })) as Action;
  assert.deepEqual([Object.keys(byPath), byPath.seen?.name, await page.locator("#out").textContent()], [["verb", "seen"], "Tick", "ticked"]);
});

test("actions inside an iframe record the frame as it is named, or as the one it is of the page's frames, and replay through it", async () => {
  const { snap, on } = await fresh();
  const action = await engine.perform(await on("click", "Pay now"), snap);
  assert.deepEqual(action.frame, [{ name: "", nth: 1, of: 1 }]);
  assert.deepEqual([action.seen?.role, action.seen?.name], ["button", "Pay now"]);
  assert.equal(await page.frameLocator("iframe").locator("button").textContent(), "Paid");
  await page.setContent(APP);
  await engine.replay(action);
  assert.equal(await page.frameLocator("iframe").locator("button").textContent(), "Paid");
});

test("a step in a frame of another site, and in a frame inside it: the row is clicked at its point, recorded with the hosts that lead to it and replayed with no model; under an overlay of the page the point is refused", async (t) => {
  // The page is on 127.0.0.1, the frame in it on localhost, and the frame in that one on 127.0.0.1 again: each is another origin's to the one around it.
  const server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    res.setHeader("content-type", "text/html");
    if (req.url === "/pay") res.end(`<button onclick="this.textContent='Paid'">Pay now</button><iframe id="in" src="http://127.0.0.1:${port}/inner"></iframe>`);
    else if (req.url === "/inner") res.end(`<button onclick="this.textContent='Done'">Confirm</button>`);
    else res.end(`<title>Checkout</title><p>Order</p><iframe id="pay" src="http://localhost:${port}/pay" style="margin:30px;border:4px solid black;width:500px;height:300px"></iframe>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const open = async (): Promise<void> => {
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await page.frameLocator("#pay").frameLocator("#in").getByRole("button", { name: "Confirm" }).waitFor();
  };
  await open();
  await engine.screenshot(1920);
  let snap = await takeSnapshot(page);
  const ref = (name: string): string => snap.elements.find((e) => e.name === name)!.ref;
  // A row of a frame of another site says where it is in the page's viewport too: by each frame on its way, the one inside the other.
  for (const name of ["Pay now", "Confirm"]) {
    const [at, box] = [snap.elements.find((e) => e.name === name)!.at, await centre(snap, ref(name))];
    assert.ok(at !== undefined && Math.abs(at.x - box.x) < 0.01 && Math.abs(at.y - box.y) < 0.01, `${name} says ${JSON.stringify(at)} and its box's middle is ${JSON.stringify(box)}`);
  }
  const pay = await engine.perform(decide("click", ref("Pay now"), "", await centre(snap, ref("Pay now"))), snap);
  assert.equal(await page.frameLocator("#pay").locator("button").textContent(), "Paid");
  assert.deepEqual([pay.frame?.length, pay.seen?.role, pay.seen?.name], [1, "button", "Pay now"]);
  const confirm = await engine.perform(decide("click", ref("Confirm"), "", await centre(snap, ref("Confirm"))), snap);
  assert.equal(await page.frameLocator("#pay").frameLocator("#in").locator("button").textContent(), "Done");
  assert.equal(confirm.frame?.length, 2);
  await open();
  await engine.replay(pay);
  await engine.replay(confirm);
  assert.equal(await page.frameLocator("#pay").locator("button").textContent(), "Paid");
  assert.equal(await page.frameLocator("#pay").frameLocator("#in").locator("button").textContent(), "Done");
  await open();
  // A point on another row of the frame names that row: asked inside the frame, where the page's own script cannot look.
  snap = await takeSnapshot(page);
  const other = await centre(snap, ref("Pay now"));
  await assert.rejects(engine.perform(decide("click", ref("Confirm"), "", other), snap), (e: Error) => e instanceof PointRefused && e.message === `point (${Math.round(other.x)}, ${Math.round(other.y)}) is not on ${ref("Confirm")} "Confirm": it is on ${ref("Pay now")} "Pay now"`);
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0;background:rgba(0,0,0,.3)">We use cookies</div>'));
  snap = await takeSnapshot(page);
  const at = await centre(snap, ref("Pay now"));
  await assert.rejects(engine.perform(decide("click", ref("Pay now"), "", at), snap), (e: Error) => e instanceof PointRefused && e.message === `point (${Math.round(at.x)}, ${Math.round(at.y)}) is not on ${ref("Pay now")} "Pay now": it is covered by div "We use cookies"`);
  assert.equal(await page.frameLocator("#pay").locator("button").textContent(), "Pay now", "nothing ran");
});

test("replay handles target-less actions", async () => {
  await fresh();
  await engine.replay({ verb: "scroll", value: "down" });
  await engine.replay({ verb: "press", value: "Tab" });
  await engine.replay({ verb: "wait" });
  await engine.replay({ verb: "navigate", value: "data:text/html,<h1>Elsewhere</h1>" });
  assert.match(page.url(), /^data:/);
});

test("perform puts the reason a click waited on the error's first line", async () => {
  await page.setContent(`<button style="width:400px;height:40px">Open sidebar</button><div class="cookie-banner" style="position:fixed;left:0;top:0;width:300px;height:100px;background:rgba(0,0,0,.3)">We use cookies <button>Accept</button></div>`);
  const quick = createWebEngine(page, { testIdAttribute: "data-testid", rootDir, actionTimeout: 500 });
  const snap = await takeSnapshot(page);
  const ref = snap.elements.find((e) => e.name === "Open sidebar")!.ref;
  const box = (await page.getByRole("button", { name: "Open sidebar" }).boundingBox())!;
  // The point is on the button's uncovered right end, so it is confirmed; Playwright then clicks the centre, under the banner.
  await assert.rejects(quick.perform(decide("click", ref, "", { x: box.x + box.width - 20, y: box.y + box.height / 2 }), snap), (e: Error) => /^locator\.click: Timeout 500ms exceeded\. <div class="cookie-banner">…<\/div> intercepts pointer events$/m.test(e.message.split("\n")[0]!));
});

test("explained lifts the reason out of the driver's call log", () => {
  const err = explained(new Error("locator.click: Timeout 1ms exceeded.\nCall log:\n  - <div class=\"x\"></div> intercepts pointer events"));
  assert.equal(err.message.split("\n")[0], 'locator.click: Timeout 1ms exceeded. <div class="x"></div> intercepts pointer events');
  assert.equal(explained(new Error("locator.click: Timeout 1ms exceeded.\nCall log:\n  - element is not stable")).message.split("\n")[0], "locator.click: Timeout 1ms exceeded. element is not stable", "an element that never settles is a reason too");
});

test("what the driver's log quotes of an element is cut where it only fills the line, an attribute after 60 characters and an address before its query: a frame's address is hundreds of characters of one visit's parameters, a session's token among them, and the line was kept with the failure in a project's files", () => {
  // As the driver prints what lies over an element: its attributes cut off after 500 characters, in the middle of the frame's address.
  const cut = '<iframe allowfullscreen="" class="checkout" src="https://pay.example/loader/?…></iframe> from <section id="portals">…</section> subtree intercepts pointer events';
  const whole = cut.replace("?…", `?theme=DARK&token=${"eyJ0eXAiOiJKV1Qi".repeat(20)}…`);
  const err = explained(new Error(`locator.click: Timeout 1ms exceeded.\nCall log:\n  - locator resolved to <a class="${"wide ".repeat(30).trim()}" href="/plans?from=menu">Upgrade</a>\n  - ${whole}`));
  assert.deepEqual(err.message.split("\n"), [`locator.click: Timeout 1ms exceeded. ${cut}`, "Call log:", `  - locator resolved to <a class="${"wide ".repeat(12)}…" href="/plans?…">Upgrade</a>`, `  - ${cut}`]);
  // A log without a reason to lift is cut all the same, and what is short stays as the driver wrote it.
  assert.equal(explained(new Error(`locator.click: Timeout 1ms exceeded.\nCall log:\n  - locator resolved to <a title="Why?" href="/reset?token=${"a".repeat(80)}">Reset…</a>`)).message, 'locator.click: Timeout 1ms exceeded.\nCall log:\n  - locator resolved to <a title="Why?" href="/reset?…">Reset…</a>');
});

/** The driver's error of a click whose time ran out, with these lines in its call log. */
const timedOut = (...log: string[]): Error => explained(new Error(`locator.click: Timeout 9ms exceeded.\nCall log:\n${log.map((l) => `  - ${l}`).join("\n")}\n`));

test("unplaced tells a time that ran out with no element to act on by the driver's call log, whatever one more try had come to by then; an element that is there, an action that was sent and an error that is no timeout are none", () => {
  const looked = "waiting for getBySeen(link 'One')";
  const [found, gone] = [["waiting for element to be visible, enabled and stable", "element is visible, enabled and stable"], "element is not attached to the DOM"];
  const first = [looked, "attempting click action", ...found];
  // None was ever found; the one found had left; so had each before a try that was under way; none was found any more.
  for (const log of [[looked], [...first, gone], [...first, gone, looked, "retrying click action", ...found, "scrolling into view if needed", "done scrolling"], [...first, "element is not stable", looked]]) assert.equal(unplaced(timedOut(...log)), true, log.join(" | "));
  // A first try under way; an element that is covered or disabled; a click that was sent.
  for (const log of [first, [...first, "<p>We use cookies</p> intercepts pointer events", "retrying click action", ...found], [...first.slice(0, 3), "element is not enabled"], [...first, gone, looked, "retrying click action", ...found, "performing click action"]]) assert.equal(unplaced(timedOut(...log)), false, log.join(" | "));
  assert.equal(unplaced(new Error("locator.uncheck: Clicking the checkbox did not change its state")), false);
});

test("screenshot returns the visual viewport as a PNG: one pixel per CSS pixel on a desktop page, the zoom of a phone-sized page without a viewport meta, the cap's size with its scale on a viewport wider or taller than the cap; it writes nothing to the page's inputs and fails at the action timeout when a font never arrives", async () => {
  await page.setContent(APP);
  const shot = await engine.screenshot(1920);
  assert.deepEqual([pngSize(shot.png), shot.scale], [{ width: 1280, height: 720 }, 1]);
  // Playwright's default caret hiding writes caret-color inline on every input and leaves style="" behind: the page under test must not change.
  assert.equal(await page.locator("input[name=name]").getAttribute("style"), null);
  const wide = await browser.newPage({ viewport: { width: 2400, height: 1000 } });
  const portrait = await browser.newPage({ viewport: { width: 1001, height: 2000 } });
  // A phone's zoomed-out layout needs mobile emulation, which Firefox has not.
  const phone = isFirefox ? undefined : await browser.newContext({ ...devices["Pixel 7"] });
  try {
    await wide.setContent(APP);
    const capped = await createWebEngine(wide, { testIdAttribute: "data-testid", rootDir }).screenshot(1920);
    assert.deepEqual([pngSize(capped.png), capped.scale], [{ width: 1920, height: 800 }, 0.8]);
    await portrait.setContent(APP);
    const upright = await createWebEngine(portrait, { testIdAttribute: "data-testid", rootDir }).screenshot(1920);
    assert.deepEqual([pngSize(upright.png), upright.scale], [{ width: 961, height: 1920 }, 0.96], "exact on the long edge, not off by the rounding of the width");
    if (phone !== undefined) {
      const small = await phone.newPage();
      await small.setContent("<button>Go</button>");
      const zoomed = await createWebEngine(small, { testIdAttribute: "data-testid", rootDir }).screenshot(1920);
      assert.equal(pngSize(zoomed.png).width, 412);
      assert.ok(Math.abs(zoomed.scale - 412 / 980) < 0.001, `scale ${zoomed.scale}: a 980-pixel layout on a 412-pixel screen`);
    }
  } finally {
    await wide.close();
    await portrait.close();
    await phone?.close();
  }
  // Playwright waits for the page's fonts and, without a timeout, for ever: a font that is still on its way (held for 2 s here) fails the screenshot at the engine's action timeout.
  const fonts = createServer((_req, res) => {
    const timer = setTimeout(() => res.end(), 2_000);
    res.on("close", () => clearTimeout(timer));
  });
  await new Promise<void>((resolve) => fonts.listen(0, "127.0.0.1", resolve));
  const slow = await browser.newPage();
  try {
    await slow.setContent(`<style>@font-face { font-family: slow; src: url(http://127.0.0.1:${(fonts.address() as { port: number }).port}/slow.woff2); }</style><p style="font-family: slow">Hi</p>`, { waitUntil: "domcontentloaded" });
    await assert.rejects(createWebEngine(slow, { testIdAttribute: "data-testid", rootDir, actionTimeout: 300 }).screenshot(1920), /page\.screenshot: Timeout 300ms exceeded/);
  } finally {
    await slow.close();
    fonts.closeAllConnections();
    fonts.close();
  }
});


test("a screenshot taken while the page goes elsewhere is taken again on the next document: the page left under the question for the picture's scale, and the driver's word for that ended the test at whichever step it was in", async () => {
  await page.setContent(APP);
  // The driver's words for a question whose document went under it, once: a checkout that sends its page on does that at any moment.
  let asked = 0;
  const leaving = new Proxy(page, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== "evaluate") return value.bind(target);
      return (...args: unknown[]) => (asked++ === 0 ? Promise.reject(new Error("Execution context was destroyed, most likely because of a navigation.")) : (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
  const shot = await createWebEngine(leaving, { testIdAttribute: "data-testid", rootDir }).screenshot(1920);
  assert.deepEqual([pngSize(shot.png), shot.scale, asked], [{ width: 1280, height: 720 }, 1, 2]);
});

test("on the shop, a point on Add to cart clicks it; the same point under an overlay is refused, nothing runs, and the refusal names the overlay and gives the point back, nothing else", async () => {
  const server = createServer(createShop().handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
    await page.getByText("1 item in stock").waitFor();
    await engine.screenshot(1920);
    let snap = await takeSnapshot(page);
    const ref = snap.elements.find((e) => e.name === "Add to cart")!.ref;
    const at = await centre(snap, ref);
    const { seen } = await engine.perform(decide("click", ref, "", at), snap);
    assert.deepEqual([seen?.role, seen?.name], ["button", "Add to cart"]);
    assert.equal(await page.locator("#cart").textContent(), "Cart: 1 item");
    await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0;background:rgba(0,0,0,.3)">We use cookies to make the shop work and to count visitors. <button>Accept</button></div>'));
    snap = await takeSnapshot(page);
    const covered = snap.elements.find((e) => e.name === "Add to cart")!.ref;
    await assert.rejects(engine.perform(decide("click", covered, "", at), snap), (e: Error) => e instanceof PointRefused && e.message === `point (${Math.round(at.x)}, ${Math.round(at.y)}) is not on ${covered} "Add to cart": it is covered by div "We use cookies to make the shop work and…"`);
    assert.equal(await page.locator("#cart").textContent(), "Cart: 1 item", "nothing ran");
  } finally {
    server.close();
  }
});

test("an engine told to film hands over a frame right before each action: the screen as it is then, the action, its element's name and where it lands in the picture; a refused attempt is a frame with its reason", async () => {
  const frames: Act[] = [];
  /** What the page said when each frame was handed over: the frame comes before the action. */
  const said: (string | null)[] = [];
  const filmed = createWebEngine(page, { testIdAttribute: "data-testid", rootDir, missTimeout: 300, film: { frame: async (act) => {
    frames.push(act);
    said.push(await page.locator("#out").textContent().catch(() => null));
  } } });
  const { snap, on } = await fresh();
  const fill = await on("fill", "Name", "Alice");
  const filled = await filmed.perform(fill, snap);
  const click = await on("click", "Save");
  await filmed.perform(click, snap);
  assert.equal(await page.locator("#out").textContent(), "submitted Alice United States false nofile");
  assert.deepEqual(frames.map((f) => [f.verb, f.name, f.value, f.refused]), [["fill", "Name", "Alice", undefined], ["click", "Save", undefined, undefined]]);
  assert.deepEqual(said, ["", ""], "each frame was handed over before its action ran");
  const [first, second] = frames as [Act, Act];
  // The picture is a JPEG of the window, and its scale is its pixels per CSS pixel.
  assert.equal(first.picture?.type, "image/jpeg");
  const scale = first.picture?.scale ?? 0;
  assert.equal(jpegWidth(Buffer.from(first.picture?.data ?? "", "base64")), Math.round((await page.evaluate(() => window.innerWidth)) * scale));
  // The point is the one the hit test confirmed, in the picture's pixels.
  assert.deepEqual([Math.round(first.point?.x ?? 0), Math.round(first.point?.y ?? 0)], [Math.round(fill.x * scale), Math.round(fill.y * scale)]);
  assert.deepEqual([Math.round(second.point?.x ?? 0), Math.round(second.point?.y ?? 0)], [Math.round(click.x * scale), Math.round(click.y * scale)]);
  // A replayed action has no point of a model's: the centre of the element's box. The name is the recording's.
  await page.setContent(APP);
  await filmed.replay(filled);
  const replayed = frames[2] as Act;
  assert.deepEqual([replayed.verb, replayed.name, replayed.value], ["fill", "Name", "Alice"]);
  assert.deepEqual([Math.round(replayed.point?.x ?? 0), Math.round(replayed.point?.y ?? 0)], [Math.round(fill.x * scale), Math.round(fill.y * scale)]);
  // A refused attempt is filmed with its reason, and the refusal still gives the model its own point back: the film's pictures leave the screenshot's scale alone.
  await page.setContent(APP);
  await filmed.screenshot(1920);
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0;background:rgba(0,0,0,.3)">We use cookies</div>'));
  const covered = await takeSnapshot(page);
  const ref = covered.elements.find((e) => e.name === "Save")!.ref;
  const at = await centre(covered, ref);
  await assert.rejects(filmed.perform(decide("click", ref, "", at), covered), (e: Error) => e instanceof PointRefused && e.message === `point (${Math.round(at.x)}, ${Math.round(at.y)}) is not on ${ref} "Save": it is covered by div "We use cookies"`);
  const refused = frames[3] as Act;
  assert.deepEqual([refused.verb, refused.name, refused.refused], ["click", "Save", 'it is covered by div "We use cookies"']);
  assert.deepEqual([Math.round(refused.point?.x ?? 0), Math.round(refused.point?.y ?? 0)], [Math.round(at.x * scale), Math.round(at.y * scale)]);
  // An action of the page has no element: no name, no point.
  await filmed.perform(decide("scroll", "", "down"), covered);
  assert.deepEqual([frames[4]?.verb, frames[4]?.value, frames[4]?.name, frames[4]?.point], ["scroll", "down", undefined, undefined]);
  assert.equal(frames.length, 5);
  await page.evaluate(() => window.scrollTo(0, 0));
});

test("a point on an element the page re-rendered after the snapshot is refused as no longer on the page, not as the twin now there", async () => {
  await page.setContent(`<button onclick="this.textContent = 'Clicked'">Rerender</button>`);
  const snap = await takeSnapshot(page);
  const ref = snap.elements.find((e) => e.name === "Rerender")!.ref;
  const at = await centre(snap, ref);
  // A framework renders the button again: the snapshot's element leaves the page and a twin takes its place, at the same point.
  await page.evaluate(() => {
    const old = document.querySelector("button")!;
    old.replaceWith(old.cloneNode(true));
  });
  await assert.rejects(engine.perform(decide("click", ref, "", at), snap), (e: Error) => e instanceof PointRefused && e.message === `point (${Math.round(at.x)}, ${Math.round(at.y)}) is not on ${ref} "Rerender": it is no longer on the page`);
  assert.equal(await page.locator("button").textContent(), "Rerender", "nothing ran");
});

test("a point on a checkbox's label confirms the checkbox", async () => {
  await page.setContent(`<label style="display:block;width:300px"><input type="checkbox" name="remember"> Remember me</label>`);
  const snap = await takeSnapshot(page);
  const label = (await page.locator("label").boundingBox())!;
  await engine.perform(decide("check", snap.elements.find((e) => e.name === "Remember me")!.ref, "", { x: label.x + 200, y: label.y + label.height / 2 }), snap);
  assert.equal(await page.locator("input[name=remember]").isChecked(), true);
});

test("a point on an item that takes no pointer events itself confirms the item: the element around it takes the click, and nothing lies over it; under a layer the point is refused as covered", async () => {
  // Seen on a wizard's switch, which gives the option that is selected the hand cursor and no pointer events. The table lists it
  // as a row, and a step that named it had every point on it refused as `covered by div "Female Male"`, with the hint about an
  // overlay, until it ran out of its actions. Here neither item takes pointer events and the switch reads where the click fell,
  // so that the test sees where it went.
  const PILL = `<div id="pill" style="display:flex;width:400px" onclick="this.dataset.picked = event.clientX < this.getBoundingClientRect().left + 200 ? 'Female' : 'Male'"><div style="flex:1;pointer-events:none;cursor:pointer">Female</div><div style="flex:1;pointer-events:none;cursor:pointer">Male</div></div>`;
  await page.setContent(PILL);
  let snap = await takeSnapshot(page);
  let ref = snap.elements.find((e) => e.name === "Male")!.ref;
  const action = await engine.perform(decide("click", ref, "", await centre(snap, ref)), snap);
  assert.equal(await page.locator("#pill").getAttribute("data-picked"), "Male");
  await page.setContent(PILL);
  await engine.replay(action);
  assert.equal(await page.locator("#pill").getAttribute("data-picked"), "Male", "the recorded click is found and made again");
  await page.setContent(`${PILL}<div id="o" style="position:fixed;inset:0">Offer</div>`);
  snap = await takeSnapshot(page);
  ref = snap.elements.find((e) => e.name === "Male")!.ref;
  const at = await centre(snap, ref);
  await assert.rejects(engine.perform(decide("click", ref, "", at), snap), (e: Error) => e instanceof PointRefused && e.message === `point (${Math.round(at.x)}, ${Math.round(at.y)}) is not on ${ref} "Male": it is covered by div "Offer"`);
});

test("a check of an option the page then swaps for its summary is done: the element it would read again is gone, and nothing is waited for", async () => {
  // A booking form: choosing a service takes the list away and shows what was chosen. Playwright's check clicks and then reads
  // the radio's state again; with the radio gone that read waited out its timeout and failed an action that had been done, so
  // the step was planned again on a page already past it and its recording was "healed" to no action at all.
  const FORM = `<main><div id="options"><label style="display:block;width:300px"><input type="radio" name="service" onchange="document.getElementById('options').remove(); document.getElementById('chosen').hidden = false"> Haircut 45 min</label></div><p id="chosen" hidden>Haircut · 45 min</p></main>`;
  await page.setContent(FORM);
  const snap = await takeSnapshot(page);
  const ref = snap.elements.find((e) => e.name === "Haircut 45 min")!.ref;
  const started = Date.now();
  const action = await engine.perform(decide("check", ref, "", await centre(snap, ref)), snap);
  assert.equal(action.verb, "check");
  assert.ok(Date.now() - started < 3_000, "no wait for a radio that is gone");
  assert.equal(await page.locator("#chosen").isVisible(), true);
  // A box that is checked already is left as it is, and one a click does not check still fails the action.
  await page.setContent(`<label><input type="checkbox" name="a" checked> Agree</label><label><input type="checkbox" name="b" onclick="return false"> Refuse</label>`);
  const boxes = await takeSnapshot(page);
  const box = (name: string) => boxes.elements.find((e) => e.name === name)!.ref;
  await engine.perform(decide("check", box("Agree"), "", await centre(boxes, box("Agree"))), boxes);
  assert.equal(await page.locator("input[name=a]").isChecked(), true, "not clicked off");
  await assert.rejects(engine.perform(decide("check", box("Refuse"), "", await centre(boxes, box("Refuse"))), boxes), /Clicking the checkbox did not change its state/);
});

test("a target in a same-origin iframe and one in an open shadow root are confirmed at their points", async () => {
  await page.setContent(`<x-host></x-host><iframe style="border:7px solid black;padding:5px" srcdoc="<button onclick=&quot;this.textContent='Paid'&quot;>Pay now</button>"></iframe><script>const root = document.querySelector("x-host").attachShadow({ mode: "open" }); root.innerHTML = "<button>Inner</button>"; root.querySelector("button").onclick = (e) => { e.target.textContent = "Clicked"; };</script>`);
  await page.frameLocator("iframe").getByRole("button", { name: "Pay now" }).waitFor();
  const snap = await takeSnapshot(page);
  const ref = (name: string) => snap.elements.find((e) => e.name === name)!.ref;
  await engine.perform(decide("click", ref("Pay now"), "", await centre(snap, ref("Pay now"))), snap);
  assert.equal(await page.frameLocator("iframe").locator("button").textContent(), "Paid");
  await engine.perform(decide("click", ref("Inner"), "", await centre(snap, ref("Inner"))), snap);
  assert.equal(await page.locator("x-host").evaluate((host) => host.shadowRoot?.textContent), "Clicked");
});

test("submits says what Enter would send a field's form by: the words of the form's first submitting button and the form's address; nothing for a field in no form", async () => {
  await page.setContent(`<base href="https://app.test/settings/"><form method="post" action="../account/delete"><label>Confirm <input name="confirm"></label><button type="button">Cancel</button><button>Delete <b>account</b></button></form><form action="/search"><label>Find <input name="q"></label><input type="submit" value="Search"></form><label>Loose <input name="loose"></label>`);
  const snap = await takeSnapshot(page);
  const ref = (name: string) => snap.elements.find((e) => e.name === name)!.ref;
  assert.deepEqual(await engine.submits!(ref("Confirm"), snap), ["Delete account", "https://app.test/account/delete"]);
  assert.deepEqual(await engine.submits!(ref("Find"), snap), ["Search", "https://app.test/search"]);
  assert.deepEqual(await engine.submits!(ref("Loose"), snap), []);
  // No element named: the one that has the focus.
  await page.getByLabel("Find").evaluate((field: HTMLElement) => field.focus());
  assert.deepEqual(await engine.submits!("", snap), ["Search", "https://app.test/search"]);
});

test("a point on another row's element is refused with that row named: of buttons without words the one the point is on, through a slot and in an iframe too; a point on no row names what is there", async () => {
  await page.setContent(`<main><p id="words" style="margin:20px">Saved items</p>
    <button onclick="words.textContent = 'edited'"><svg width="20" height="20"><rect width="20" height="20"/></svg></button>
    <button onclick="words.textContent = 'removed'"><svg width="20" height="20"><circle cx="10" cy="10" r="8"/></svg></button>
    <x-tool><svg width="20" height="20"><rect width="20" height="20"/></svg></x-tool>
    <iframe style="display:block;border:0;margin-top:20px;width:300px;height:60px" srcdoc="<button><svg width='20' height='20'></svg></button> <button><svg width='20' height='20'></svg></button>"></iframe>
  </main><script>document.querySelector("x-tool").attachShadow({ mode: "open" }).innerHTML = "<button onclick='words.textContent = 1'><slot></slot></button>";</script>`);
  await page.frameLocator("iframe").locator("button").first().waitFor();
  await engine.screenshot(1920);
  const snap = await takeSnapshot(page);
  // Each of them reads `button | button`: nothing in the table says which is which.
  const buttons = snap.elements.filter((e) => e.role === "button");
  assert.deepEqual(buttons.map((e) => [e.name, e.frame.length]), [["button", 0], ["button", 0], ["button", 0], ["button", 1], ["button", 1]]);
  const [edit, remove, slotted, inner, twin] = buttons.map((e) => e.ref) as [string, string, string, string, string];
  /** What the executor reads of a click on row `ref` at `at`, after its own point. */
  const refused = async (ref: string, at: { x: number; y: number }): Promise<string> => {
    const e = await engine.perform(decide("click", ref, "", at), snap).then(() => undefined, (err: Error) => err);
    assert.ok(e instanceof PointRefused, `a click on ${ref} at a point that is not on it was not refused`);
    return e.message.replace(/^point \(\d+, \d+\) is not on /, "");
  };
  assert.equal(await refused(edit, await centre(snap, remove)), `${edit} "button": it is on ${remove} "button"`, "the point is on the second button's icon: the svg is no row, the button around it is");
  assert.equal(await refused(edit, await centre(snap, slotted)), `${edit} "button": it is on ${slotted} "button"`, "an icon slotted into a shadow button");
  assert.equal(await refused(inner, await centre(snap, twin)), `${inner} "button": it is on ${twin} "button"`, "two of an iframe");
  assert.equal(await refused(edit, await centre(snap, twin)), `${edit} "button": it is on ${twin} "button"`, "a row of the iframe, named from the page around it");
  const words = (await page.locator("#words").boundingBox())!;
  assert.equal(await refused(edit, { x: words.x + 5, y: words.y + words.height / 2 }), `${edit} "button": the topmost element there is p "Saved items"`, "no row is there");
  assert.equal(await page.locator("#words").textContent(), "Saved items", "nothing ran");
});

test("a row says where its element is: the middle of its box in the page's viewport, of one in an iframe too, by that iframe's place, border and padding", async () => {
  await page.setContent(`<main><p style="margin:20px">Saved items</p>
    <button><svg width="20" height="20"><rect width="20" height="20"/></svg></button> <button><svg width="20" height="20"><circle cx="10" cy="10" r="8"/></svg></button>
    <div style="cursor:pointer;width:120px;margin-left:300px">Archive</div>
    <iframe style="display:block;border:3px solid;padding:5px;margin:20px 0 0 40px;width:300px;height:60px" srcdoc="<button><svg width='20' height='20'></svg></button> <button><svg width='20' height='20'></svg></button>"></iframe>
  </main>`);
  await page.frameLocator("iframe").locator("button").first().waitFor();
  const snap = (await engine.snapshot()) as WebSnapshot;
  assert.deepEqual(snap.elements.map((e) => [e.role, e.frame.length]), [["button", 0], ["button", 0], ["clickable", 0], ["button", 1], ["button", 1]]);
  for (const row of snap.elements) {
    const box = await centre(snap, row.ref);
    assert.ok(row.at !== undefined && Math.abs(row.at.x - box.x) < 0.01 && Math.abs(row.at.y - box.y) < 0.01, `${row.ref} says ${JSON.stringify(row.at)} and its box's middle is ${JSON.stringify(box)}`);
  }
  assert.equal(new Set(snap.elements.map((e) => `${e.at?.x}, ${e.at?.y}`)).size, 5, "each at a place of its own");
});

test("the whole page is read as its screen is, with what is scrolled away: the rows and the words below the screen and in a frame of its own origin there, nothing a user would not see there, and no more than its limit of a page without end", async () => {
  await page.setContent(`<!doctype html><title>Create</title><body style="margin:0">
<h1>New clip</h1><button>Generate</button>
<div style="height:3000px"></div>
<h2>Today</h2><p>00:10</p><a href="/clips/1">Open the clip</a><input aria-label="Caption" value="at the sea">
<p style="display:none">Hidden words</p><div aria-hidden="true"><button>Ghost</button></div>
<iframe srcdoc="<p>Framed words</p><button>Framed button</button>"></iframe>
<script>var inScript = "script words";</script>`);
  const screen = await engine.snapshot();
  assert.deepEqual([screen.elements.map((e) => e.name), screen.text], [["Generate"], "New clip\nGenerate"], "the screen ends above the list");
  const whole = await engine.whole?.();
  assert.ok(whole, "the web engine reads the whole page");
  assert.deepEqual([whole.url, whole.title], [screen.url, "Create"]);
  assert.deepEqual(whole.elements.map((e) => [e.role, e.name, e.value, e.href === undefined ? undefined : new URL(e.href).pathname]), [
    ["button", "Generate", undefined, undefined],
    ["link", "Open the clip", undefined, "/clips/1"],
    ["textbox", "Caption", "at the sea", undefined],
    ["button", "Framed button", undefined, undefined],
  ]);
  assert.equal(whole.text, "New clip\nGenerate\nToday\n00:10\nOpen the clip\nFramed words\nFramed button");
  // Reading it moved nothing, and the screen's next read is what it was.
  assert.deepEqual([await page.evaluate(() => window.scrollY), (await engine.snapshot()).text], [0, screen.text]);
  // A page without end: the first 60 000 characters and 2000 rows of it.
  await page.setContent(`<!doctype html><body>${"<p>twelve chars</p>".repeat(6000)}${"<button>More</button>".repeat(2100)}`);
  const endless = await engine.whole?.();
  assert.deepEqual([endless?.text.length, endless?.elements.length], [60_000, 2000]);
});

test("on a viewport wider than the cap, a point read off the scaled screenshot and divided by its scale lands; one off the element is refused with the model's own point", async () => {
  const wide = await browser.newPage({ viewport: { width: 2400, height: 1000 } });
  try {
    await wide.setContent(`<button style="margin:300px 0 0 1500px" onclick="this.textContent = 'Done'">Go</button>`);
    const scaled = createWebEngine(wide, { testIdAttribute: "data-testid", rootDir });
    const shot = await scaled.screenshot(1920);
    const snap = await takeSnapshot(wide);
    const ref = snap.elements.find((e) => e.name === "Go")!.ref;
    const box = await centre(snap, ref, wide);
    // What the model answers: pixels of the 1920 × 800 screenshot. The agent divides them by the scale.
    const seen = { x: Math.round(box.x * shot.scale), y: Math.round(box.y * shot.scale) };
    await scaled.perform(decide("click", ref, "", { x: seen.x / shot.scale, y: seen.y / shot.scale }), snap);
    assert.equal(await wide.getByRole("button").textContent(), "Done");
    const off = { x: seen.x + 60, y: seen.y };
    await assert.rejects(scaled.perform(decide("click", ref, "", { x: off.x / shot.scale, y: off.y / shot.scale }), snap), (e: Error) => e instanceof PointRefused && e.message === `point (${off.x}, ${off.y}) is not on ${ref} "Go": the topmost element there is body`);
  } finally {
    await wide.close();
  }
});

test("on a viewport of two device pixels per CSS pixel, the screenshot's scale is its image pixels per CSS pixel whichever the driver's image is in, and a point read off it lands", async () => {
  const dense = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 });
  try {
    await dense.setContent(`<button style="margin:300px 0 0 900px" onclick="this.textContent = 'Done'">Go</button>`);
    const sharp = createWebEngine(dense, { testIdAttribute: "data-testid", rootDir });
    const shot = await sharp.screenshot(1920);
    // Chrome captures at one image pixel per CSS pixel; Firefox has device pixels only, so its image is the cap's size.
    assert.deepEqual([pngSize(shot.png), shot.scale], isFirefox ? [{ width: 1920, height: 1080 }, 1.5] : [{ width: 1280, height: 720 }, 1]);
    const snap = await takeSnapshot(dense);
    const ref = snap.elements.find((e) => e.name === "Go")!.ref;
    const box = await centre(snap, ref, dense);
    const seen = { x: Math.round(box.x * shot.scale), y: Math.round(box.y * shot.scale) };
    await sharp.perform(decide("click", ref, "", { x: seen.x / shot.scale, y: seen.y / shot.scale }), snap);
    assert.equal(await dense.getByRole("button").textContent(), "Done");
  } finally {
    await dense.close();
  }
});

test("on a phone-sized page without a viewport meta, a point read off the zoomed-out screenshot and divided by its scale lands", { skip: isFirefox && "touch and mobile emulation are not on Firefox" }, async () => {
  const phone = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const small = await phone.newPage();
    await small.setContent(`<button style="margin:50px" onclick="this.textContent = 'Done'">Go</button>`);
    const mobile = createWebEngine(small, { testIdAttribute: "data-testid", rootDir });
    const shot = await mobile.screenshot(1920);
    const snap = await takeSnapshot(small);
    const ref = snap.elements.find((e) => e.name === "Go")!.ref;
    const box = await centre(snap, ref, small);
    const seen = { x: Math.round(box.x * shot.scale), y: Math.round(box.y * shot.scale) };
    await mobile.perform(decide("click", ref, "", { x: seen.x / shot.scale, y: seen.y / shot.scale }), snap);
    assert.equal(await small.getByRole("button").textContent(), "Done");
  } finally {
    await phone.close();
  }
});

// An app's shell: the page holds its own scroll still and a pane in the middle of the screen scrolls, as a chat's messages do over its
// box. The button under the pane is where a step's click leaves the pointer.
const SHELL = `<!doctype html><title>Chat</title><style>html,body{height:100%;margin:0;overflow:hidden} header,footer{height:60px} main{height:calc(100% - 120px);overflow-y:auto} p{height:400px;margin:0}</style>
<header><a href="#home">Home</a></header><main><p>First message</p><p>Second message</p><p>Third message</p><p>Fourth message</p></main><footer><button onclick="document.title += ' sent'">Send</button></footer>`;

test("a scroll on a page that holds its own scroll still moves the pane in the middle of the screen, wherever a click left the pointer, and a replay does the same", async () => {
  const pane = () => page.evaluate(() => document.querySelector("main")!.scrollTop);
  const moved = async (from: number): Promise<number> => {
    for (let i = 0; i < 40 && (await pane()) === from; i++) await page.waitForTimeout(50);
    return pane();
  };
  const send = async (): Promise<void> => {
    const snap = (await takeSnapshot(page)) as WebSnapshot;
    const button = snap.elements.find((e) => e.name === "Send");
    assert.ok(button !== undefined);
    await engine.perform(decide("click", button.ref, "", button.at), snap);
    assert.match(await page.title(), / sent$/);
  };
  await page.setContent(SHELL);
  await send();
  const down = await engine.perform(decide("scroll", "", "down"), await takeSnapshot(page));
  const first = await moved(0);
  assert.ok(first > 0, `a scroll down moved the pane: ${first}`);
  assert.deepEqual(down, { verb: "scroll", value: "down" }, "recorded as any scroll");
  await engine.perform(decide("scroll", "", "bottom"), await takeSnapshot(page));
  const end = await moved(first);
  assert.ok(end > first, `to the pane's end: ${end}`);
  assert.equal((await takeSnapshot(page)).canScrollDown, false);
  await engine.perform(decide("scroll", "", "top"), await takeSnapshot(page));
  assert.equal(await moved(end), 0, "and to its top");
  // A replay: the pointer is on the button again, and the recorded scroll moves the pane all the same.
  await page.setContent(SHELL);
  await send();
  await engine.replay(down);
  assert.ok((await moved(0)) > 0, "the replayed scroll moved the pane");
});

// A phone's page with one row wider than the screen. Chrome lays such a page out in a viewport as large as the screen shows of it once
// zoomed out all the way (461 pixels wide here, and the bar at the bottom of that), and shows the screen's part of it: 402 × 681.
const WIDER = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<style>body{margin:0} header{display:flex;width:461px;height:56px} main{height:2000px} nav{position:fixed;left:0;right:0;bottom:0;height:56px;display:flex} nav a{flex:1}</style></head>
<body><header><a href="#home">Home</a><button id="balance" style="margin-left:auto;width:50px;padding:0;overflow:hidden" onclick="document.title += ' balance'">12,500 points</button></header>
<main><p>Welcome back</p><button onclick="document.title += ' mid'">Middle</button></main>
<nav><a href="#orders" onclick="document.title += ' orders'">Orders</a><a href="#account">Account</a></nav></body></html>`;

test("on a phone whose page is wider than its screen the table holds what the screen shows and where each row is on it, so a point read off the screenshot lands; a scroll moves the screen, and a replay moves it to its element", { skip: isFirefox && "touch and mobile emulation are not on Firefox" }, async () => {
  const phone = await browser.newContext({ ...devices["iPhone 16 Pro"] });
  try {
    const wide = await phone.newPage();
    await wide.setContent(WIDER);
    const mobile = createWebEngine(wide, { testIdAttribute: "data-testid", rootDir });
    let snap = (await takeSnapshot(wide)) as WebSnapshot;
    // The page's viewport holds the bar and the balance. The screen shows neither: no row says a control is there that the screenshot lacks.
    assert.deepEqual(snap.elements.map((e) => e.name), ["Home", "Middle"]);
    assert.equal(snap.canScrollDown, true);
    const shot = await mobile.screenshot(1920);
    assert.deepEqual([pngSize(shot.png), shot.scale], [{ width: 402, height: 681 }, 1]);
    // One scroll, as an executor answers it: the screen goes down to the bar before the page moves under it.
    await mobile.perform(decide("scroll", "", "down"), snap);
    snap = (await takeSnapshot(wide)) as WebSnapshot;
    const orders = snap.elements.find((e) => e.name === "Orders");
    assert.ok(orders !== undefined, `the bar is on the screen after a scroll: ${snap.elements.map((e) => e.name).join(", ")}`);
    assert.ok(orders.at.y > 681 - 56 && orders.at.y < 681, `the bar is the screen's last row, and its row says so: ${orders.at.y}`);
    // The point is the row's place on the screen, as the model reads it off the screenshot.
    const action = await mobile.perform(decide("click", orders.ref, "", orders.at), snap);
    assert.equal(await wide.title(), "orders");
    // So is the point a verifier answers for a result: the blocks there are the bar's, not those of the page under the screen's place in the viewport.
    const there = ((await mobile.kinds?.(orders.at))?.at ?? []).map((block) => block.kind);
    assert.ok(there.some((kind) => kind.startsWith("nav ")) && !there.some((kind) => kind.startsWith("main ")), `the blocks at the bar's point: ${there.join(", ")}`);
    // A point on the screen that is not on the element is refused by what is there.
    await assert.rejects(mobile.perform(decide("click", orders.ref, "", { x: orders.at.x, y: 300 }), snap), (e: Error) => e instanceof PointRefused);
    // From the top of the page again, a replay finds the bar and moves the screen to it.
    await wide.setContent(WIDER);
    await mobile.replay(action);
    assert.equal(await wide.title(), "orders");
  } finally {
    await phone.close();
  }
});

/** A list of cards built from plain elements, under whatever the page puts before it. */
const cards = (banner: string) => `<!doctype html><title>Shop</title><style>.card { cursor: pointer; padding: 12px }</style>
<main>${banner}<div class="card" onclick="out.textContent = 'opened the blue widget'"><span>Blue widget</span></div><p id="out"></p></main>`;

test("a plain element with the hand cursor is clicked through its row, and its recording replays by its words where the page has moved it", async () => {
  await page.setContent(cards(""));
  const snap = (await takeSnapshot(page)) as WebSnapshot;
  const row = snap.elements.find((e) => e.name === "Blue widget");
  assert.equal(row?.role, "clickable");
  const action = await engine.perform(decide("click", row.ref, "", await centre(snap, row.ref)), snap);
  assert.equal(await page.locator("#out").textContent(), "opened the blue widget");
  assert.deepEqual([action.seen?.role, action.seen?.type, action.seen?.name], ["clickable", "div", "Blue widget"]);
  await page.setContent(cards("<div>Two new widgets this week</div>"));
  await engine.replay(action);
  assert.equal(await page.locator("#out").textContent(), "opened the blue widget");
});


test("a step that names a place is kept by the item of its list and replays on whatever stands there then, the last one of a list that has grown too; an element in no list is kept by its words", async () => {
  const said = 'onclick="document.getElementById(\'out\').textContent = this.textContent"';
  await page.setContent(`<main><h2>Projects</h2><ul><li><a href="#1" ${said}>Apollo</a></li><li><a href="#2" ${said}>Gemini</a></li></ul><button>New project</button><p id="out"></p></main>`);
  const snap = await takeSnapshot(page);
  // The engine of these tests gives up on a lookup sooner than a list is known to stand still.
  const lists = createWebEngine(page, { testIdAttribute: "data-testid", rootDir });
  const byPlace = async (name: string, by: Decision["by"] = "place"): Promise<Decision> => {
    const ref = snap.elements.find((e) => e.name === name)?.ref ?? "";
    return { ...decide("click", ref, "", await centre(snap, ref)), by };
  };
  const first = await engine.perform(await byPlace("Apollo"), snap);
  assert.deepEqual([first.seen?.name, first.seen?.by, first.seen?.item?.nth], ["Apollo", "place", 1]);
  const last = await engine.perform(await byPlace("Gemini", "end"), snap);
  assert.deepEqual([last.seen?.name, last.seen?.by, last.seen?.item?.nth, last.seen?.item?.from], ["Gemini", "place", 2, "end"]);
  assert.equal((await engine.perform(await byPlace("New project"), snap)).seen?.by, undefined);
  await page.evaluate(() => document.querySelector("ul")?.insertAdjacentHTML("afterbegin", '<li><a href="#0" onclick="document.getElementById(\'out\').textContent = this.textContent">Skylab</a></li>'));
  await lists.replay(first);
  assert.equal(await page.evaluate(() => document.getElementById("out")?.textContent), "Skylab");
  await page.evaluate(() => document.querySelector("ul")?.insertAdjacentHTML("beforeend", '<li><a href="#3" onclick="document.getElementById(\'out\').textContent = this.textContent">Vostok</a></li>'));
  await lists.replay(last);
  assert.equal(await page.evaluate(() => document.getElementById("out")?.textContent), "Vostok");
});

/**
 * Shows a list of `words` on the page, where a click on an item writes its words down (`clicked`). `script` is what the page does
 * by itself from then on: `put(words)` adds an item at the end of the list, `put(words, true)` a new first one.
 */
const showList = (on: PageLike, words: string[], script = ""): Promise<void> =>
  on.setContent(`<main><h2>Items</h2><ul></ul><p id="out"></p></main><script>(() => {
  const list = document.querySelector("ul");
  list.onclick = (event) => { document.getElementById("out").textContent = event.target.textContent; return false; };
  const put = (text, first) => list.insertAdjacentHTML(first ? "afterbegin" : "beforeend", '<li><a href="#">' + text + "</a></li>");
  for (const text of ${JSON.stringify(words)}) put(text);
  ${script}
})()</script>`);
const clicked = (on: PageLike): Promise<string> => on.evaluate(() => document.getElementById("out")?.textContent ?? "");
/** A click (or a tick, or with `off` an untick) on the item that reads `name` of the list the page shows, as a step keeps it that names the item by its place. */
async function clickedByPlace(on: PageLike, name: string, by: "place" | "end", verb: "click" | "check" = "click", value = ""): Promise<Action> {
  const snap = await takeSnapshot(on);
  const ref = snap.elements.find((e) => e.name === name)?.ref ?? "";
  return createWebEngine(on, { testIdAttribute: "data-testid", rootDir }).perform({ ...decide(verb, ref, value, await centre(snap, ref, on)), by }, snap);
}

/** The engine on a page of its own that `then` shows its lists on. */
async function onLists(missTimeout: number, then: (own: PageLike, engine: Engine) => Promise<void>): Promise<void> {
  const own = await browser.newPage();
  try {
    await then(own, createWebEngine(own, { testIdAttribute: "data-testid", rootDir, missTimeout }));
  } finally {
    await own.close();
  }
}

test("an action kept by its place from the end of a list that is filled item by item is done on the last item of the full list", () =>
  onLists(5_000, async (own, lists) => {
    await showList(own, ["One", "Two", "Three", "Four"]);
    const last = await clickedByPlace(own, "Four", "end");
    await showList(own, [], '["One", "Two", "Three", "Four"].forEach((text, i) => setTimeout(put, i * 400, text));');
    await lists.replay(last);
    assert.equal(await clicked(own), "Four");
  }));

test("an action kept by its place from the start of a list that gets a new first item a moment after it is shown is done on the new one", () =>
  onLists(5_000, async (own, lists) => {
    await showList(own, ["Apollo", "Gemini"]);
    const first = await clickedByPlace(own, "Apollo", "place");
    await showList(own, ["Apollo", "Gemini"], 'setTimeout(put, 300, "Skylab", true);');
    await lists.replay(first);
    assert.equal(await clicked(own), "Skylab");
  }));

test("an action kept by its place on the only item of a list: where the step counts from the end it is done on the new last item once the list has two; where its place was said to count from the start it is done on the only item of another day, and is a miss with nothing done once the list has two: the step may have meant the last one", () =>
  onLists(1_500, async (own, lists) => {
    await showList(own, ["Apollo"]);
    const [first, last] = [await clickedByPlace(own, "Apollo", "place"), await clickedByPlace(own, "Apollo", "end")];
    assert.deepEqual([first.seen?.by, first.seen?.item?.of, first.seen?.item?.from, last.seen?.by, last.seen?.item?.of, last.seen?.item?.from], ["place", 1, "both", "place", 1, "end"]);
    await showList(own, ["Apollo", "Skylab"]);
    await lists.replay(last);
    assert.equal(await clicked(own), "Skylab");
    await showList(own, ["Gemini"]);
    await lists.replay(first);
    assert.equal(await clicked(own), "Gemini");
    await showList(own, ["Skylab", "Apollo"]);
    await assert.rejects(lists.replay(first), (e) => e instanceof ReplayMiss && e.message === "its list has 2 items, 1 when recorded");
    assert.equal(await clicked(own), "");
  }));

test("an action on the last item of a list whose place was said to count from the start is done on the item at that place while it is the last one, and is a miss with nothing done once the list has grown: the step may have meant the last one", () =>
  onLists(1_500, async (own, lists) => {
    await showList(own, ["One", "Two"]);
    const last = await clickedByPlace(own, "Two", "place");
    assert.deepEqual([last.seen?.by, last.seen?.item?.nth, last.seen?.item?.from], ["place", 2, "both"]);
    await showList(own, ["One", "Four"]);
    await lists.replay(last);
    assert.equal(await clicked(own), "Four");
    await showList(own, ["One", "Two", "Three"]);
    await assert.rejects(lists.replay(last), (e) => e instanceof ReplayMiss && e.message === "its list has 3 items, 2 when recorded");
    assert.equal(await clicked(own), "");
  }));

test("an action kept by its place in a list that never stops changing is a miss that says so, and nothing is done", () =>
  onLists(1_500, async (own, lists) => {
    await showList(own, ["One", "Two"]);
    const last = await clickedByPlace(own, "Two", "end");
    await showList(own, ["One", "Two"], 'setInterval(put, 100, "One more");');
    await assert.rejects(lists.replay(last), (e) => e instanceof ReplayMiss && e.message === "its list is still changing: nothing has stood at its place for 500 ms on end");
    assert.equal(await clicked(own), "");
  }));

/** Runs in the page: puts a new last item into its list now, as its last one is, and another every 100 ms from then on. */
const putForGood = (): void => {
  const list = document.querySelector("ul") as HTMLElement;
  const put = () => list.append((list.lastElementChild as Element).cloneNode(true));
  put();
  setInterval(put, 100);
};

test("a list that stood still and then goes on changing for good ends an action by place as a miss within the action's own time, with a film too", () =>
  onLists(5_000, async (own) => {
    // As in a test, whose context sets no limit of its own.
    own.context().setDefaultTimeout(0);
    const filmed = createWebEngine(own, { testIdAttribute: "data-testid", rootDir, actionTimeout: 500, film: { frame: () => undefined } });
    // The lookup has just found the place standing still, and from that moment on a new last item comes every 100 ms.
    const find = own.getBySeen.bind(own);
    own.getBySeen = (seen, options) => {
      const locator = find(seen, options);
      const missing = locator.missing.bind(locator);
      let found = false;
      locator.missing = async () => {
        const why = await missing();
        if (why === null && !found) await own.evaluate(putForGood);
        found ||= why === null;
        return why;
      };
      return locator;
    };
    // A tick reads first whether its box is ticked.
    for (const verb of ["click", "check"] as const) {
      const show = () => (verb === "click" ? showList(own, ["One", "Two"]) : own.setContent(`<main><h2>Items</h2><ul><li><label><input type="checkbox"> One</label></li><li><label><input type="checkbox"> Two</label></li></ul></main>`));
      await show();
      const last = await clickedByPlace(own, "Two", "end", verb);
      await show();
      const ended = filmed.replay(last).then(() => "done", (err: Error) => (err instanceof ReplayMiss ? err.message : `an error: ${err.message.split("\n")[0]}`));
      assert.equal(await Promise.race([ended, sleep(10_000, "still at it")]), "its list is still changing: nothing has stood at its place for 500 ms on end", verb);
      assert.equal(verb === "click" ? await clicked(own) : await own.locator("input:checked").count(), verb === "click" ? "" : 0);
    }
  }));

/** Runs in the page: its list as it is, in new elements, as a page draws it anew with each answer of its server. */
const redraw = (): void => {
  const list = document.querySelector("ul") as HTMLElement;
  const html = list.innerHTML;
  list.innerHTML = html;
};

test("an action by place whose element leaves the page before every try is a miss once its time is up, and the one in its place takes the action where it stays; one whose element is there and takes none is an error, as by its words", () =>
  onLists(5_000, async (own) => {
    const quick = createWebEngine(own, { testIdAttribute: "data-testid", rootDir, actionTimeout: 2_000 });
    await showList(own, ["One", "Two"]);
    const first = await clickedByPlace(own, "One", "place");
    await showList(own, ["One", "Two"]);
    await assert.rejects(quick.replay(first, () => own.evaluate(redraw)), (e: Error) => e instanceof ReplayMiss && e.message.startsWith("its list is still changing: "));
    assert.equal(await clicked(own), "");
    let calls = 0;
    await quick.replay(first, async () => ++calls === 1 && own.evaluate(redraw));
    assert.deepEqual([calls, await clicked(own)], [2, "One"]);
    // A banner over the list: the item is at its place, and the test has to say what lies over it.
    await showList(own, ["One", "Two"], `document.body.insertAdjacentHTML("beforeend", '<div id="banner" style="position:fixed;inset:0">We use cookies</div>');`);
    await assert.rejects(quick.replay(first), (e: Error) => !(e instanceof ReplayMiss) && /^locator\.click: Timeout 2000ms exceeded\. <div id="banner">.* intercepts pointer events/.test(e.message));
  }));

test("a tick and an untick by place are judged on the item they were made on, which the page may move with its tick, and are not made on another one that stands there by then and needs none", () =>
  onLists(5_000, async (own, lists) => {
    for (const value of ["", "off"]) {
      const on = value === "";
      /** Things to do, the last one alone as the step wants them, on a page that moves one to the end once it is ticked or unticked. */
      const show = () => own.setContent(`<main><h2>To do</h2><ul>${["Milk", "Eggs", "Tea"].map((name) => `<li><label><input type="checkbox" name="${name}" ${(name === "Tea") === on ? "checked" : ""}> ${name}</label></li>`).join("")}</ul></main>
<script>document.querySelector("ul").addEventListener("change", ({ target }) => target.closest("ul").append(target.closest("li")));</script>`);
      /** The list, one that is not as the step wants it with a question mark. */
      const list = () => own.evaluate((wanted: boolean) => [...document.querySelectorAll("input")].map((box) => box.name + (box.checked === wanted ? "" : "?")).join(" "), on);
      await show();
      const first = await clickedByPlace(own, "Milk", "place", "check", value);
      await show();
      await lists.replay(first);
      assert.equal(await list(), "Eggs? Tea Milk", `replayed with value ${JSON.stringify(value)}`);
      await show();
      let calls = 0;
      await lists.replay(first, async () => ++calls === 1 && own.evaluate(() => document.querySelector("li")?.replaceWith(document.querySelector("li:last-child") as Element)));
      assert.deepEqual([calls, await list()], [2, "Tea Eggs?"], `another in its place, with value ${JSON.stringify(value)}`);
    }
  }));

// Run in the page: what it does to its list by itself, nothing or a new first item.
const nothing = (): void => undefined;
const putDeniedFirst = (): void => document.querySelector("ul")?.insertAdjacentHTML("afterbegin", '<li><a href="#">Delete all projects</a></li>');

test("under a deny list a replay by place acts on the very element that was judged: a denied item the page puts at the place before the action is not clicked and the step says why, and one that comes once the element was judged leaves the click where it was judged", () =>
  onLists(5_000, async (own, lists) => {
    const intent = "open the first project";
    await showList(own, ["Apollo", "Gemini"]);
    const recorded: Action = { ...(await clickedByPlace(own, "Apollo", "place")), reaction: "screen" };
    /**
     * How the step's replay ends, and the item it clicked. The page does `early` once the agent has read it, and once each `found`, when
     * the item to click has been found and before the agent asks what it is, and `late`, right after what the agent asks before the click.
     */
    const run = async (early: () => void, late: () => void, found: () => void = nothing): Promise<string[]> => {
      await showList(own, ["Apollo", "Gemini"]);
      let calls = 0;
      const changing: Engine = {
        ...lists,
        async replay(action, asks) {
          await own.evaluate(early);
          return lists.replay(action, async (rowIn) => {
            const once = ++calls === 1;
            if (once) await own.evaluate(found);
            await asks?.(rowIn);
            if (once) await own.evaluate(late);
          });
        },
      };
      const models = { complete: () => Promise.reject(new Error("a replay asks no model")) };
      const store = { get: () => ({ intent, actions: [recorded] }), set: () => Promise.reject(new Error("a replay writes nothing")) };
      const agent = createAgent({ engine: changing, models, store, title: "t", environment: "staging", explore: false, deny: ["delete"], report: () => undefined });
      return [await agent.do(intent).then(() => "passed", (err: Error) => err.message), await clicked(own)];
    };
    const denied = (words: string) => [`denied at step 1 ("${intent}"): recorded action 1 click link "Apollo", item 1 of its list under "Items" is link "${words}" today, which matches deny pattern "delete" for environment "staging"`, ""];
    assert.deepEqual(await run(nothing, nothing), ["passed", "Apollo"]);
    assert.deepEqual(await run(putDeniedFirst, nothing), denied("Delete all projects"));
    // A page may write the new item into the element it has.
    assert.deepEqual(await run(() => void ((document.querySelector("a") as HTMLElement).textContent = "Delete Apollo"), nothing), denied("Delete Apollo"));
    assert.deepEqual(await run(nothing, putDeniedFirst), ["passed", "Apollo"]);
    // The element that was judged left the page before the click: the one in its place is found and judged like the first.
    assert.deepEqual(await run(nothing, () => void ((document.querySelector("li") as HTMLElement).innerHTML = '<a href="#">Delete Apollo</a>')), denied("Delete Apollo"));
    // One that left while it was asked what it is cannot be told, and is no reason to give up: the one in its place is asked.
    assert.deepEqual(await run(nothing, nothing, redraw), ["passed", "Apollo"]);
    assert.deepEqual(await run(nothing, nothing, () => void ((document.querySelector("li") as HTMLElement).innerHTML = '<a href="#">Delete Apollo</a>')), denied("Delete Apollo"));
  }));
