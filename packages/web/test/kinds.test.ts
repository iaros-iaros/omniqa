import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createAgent, DECISION_SCHEMA, stepKey, type DoEntry, type Engine, type Entry, type ModelRequest, type RecordingStore } from "@omniqa/core";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { createWebEngine } from "../src/engine.ts";
import { launchBrowser } from "./helpers.ts";

let browser: BrowserLike;
before(async () => {
  browser = await launchBrowser();
});
after(async () => browser.close());

/** The middle of the last element `css` finds, as the page lays it out. */
const middleOf = (page: PageLike, css: string): Promise<{ x: number; y: number }> =>
  page.evaluate((selector: string) => {
    const box = ([...document.querySelectorAll(selector)].at(-1) as Element).getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, css);

/** The engine on a page of its own that shows `html`; an earlier version's kinds are asked for by the attribute a project calls its test ids by. */
async function shown(html: string, testIdAttribute = "data-testid"): Promise<{ page: PageLike; kinds: NonNullable<Engine["kinds"]> }> {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><title>Shop</title>${html}`);
  const engine = createWebEngine(page, { testIdAttribute, rootDir: "/" });
  return { page, kinds: (at, ask) => (engine.kinds as NonNullable<Engine["kinds"]>)(at, ask) };
}

/** A picture of one pixel, which loads with its page. */
const GIF = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
/** Another picture of one pixel, from another address. */
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
/** A list's row with a thumbnail in a button that opens its picture. */
const thumb = (id: string, src: string) => `<div class="row" id="${id}"><button><img width="64" height="64" src="${src}"></button></div>`;
/** How the pages of these tests look: a row a message, its words in a filled bubble at the row's left or, of one's own, at its right; dots that pulse while a reply is on its way. */
const STYLE = `<style>
body { margin: 0; width: 800px; font: 16px/1.5 sans-serif }
.row { margin: 8px 0 }
.bubble { display: inline-block; background: #eee; padding: 8px }
.mine { text-align: right }
.mid { text-align: center }
.full { display: block }
@keyframes pulse { 50% { opacity: 0.2 } }
.dot { display: inline-block; width: 6px; height: 6px; background: #888; animation: pulse 1s infinite }
.card { width: 200px; height: 120px; background-image: url("${GIF}") }
</style>`;

test("a page's elements are counted by what a user sees of each: its tag and its role, whether it shows words or a picture, the side it sits on, that it is filled and that something in it keeps moving; no test id and no class name is in a kind", async () => {
  const { kinds } = await shown(`${STYLE}<main class="chat wide" data-testid="chat">
<div class="row"><div class="bubble" data-testid="reply"><p>Hi, I am the shop's assistant.</p></div></div>
<div class="row mine" role="listitem"><div class="bubble">Do you ship on Sundays?</div></div>
<div class="row" role="row-17"><span class="typing"><i class="dot"></i><i class="dot"></i></span></div>
<img alt="A shoe" width="64" height="48" src="${GIF}"><img alt="" width="16" height="16" src="${GIF}">
<svg width="64" height="64"><circle r="20" cx="32" cy="32"/></svg>
<div class="card"></div>
<button>Send</button>
</main>`);
  const seen = await kinds();
  assert.deepEqual(seen.counts, {
    // What shows something says so, with all that is in it: the page shows words and a picture, and something in it keeps moving.
    "html words moving": 1,
    "html picture moving": 1,
    "body words moving": 1,
    "body picture moving": 1,
    "main words moving": 1,
    "main picture moving": 1,
    // A row is on the side its one filled bubble sits on, and a block on a side is also one of those that go across.
    "div words left": 1,
    'div[role="listitem"] words right': 1,
    "div words across": 1,
    'div[role="listitem"] words across': 1,
    "div words filled": 2,
    "p words": 1,
    // The row of the dots shows nothing, and a role that holds a digit is numbered: the next row has another.
    "div moving": 1,
    "span moving": 1,
    "i moving": 2,
    moving: 2,
    // A picture is an image that has loaded, 32 px or more each way, or a block of that size whose background is an image file: a smaller one is an icon, and so is an svg.
    "img picture": 1,
    img: 1,
    svg: 1,
    circle: 1,
    "div picture filled": 1,
    "button words filled": 1,
  });
  assert.deepEqual([seen.look, seen.at, seen.came, seen.earlier], [1, undefined, undefined, undefined], "a look has its number, and says of a point, of what came and of an earlier version's kinds only what it is asked");
  assert.equal((await kinds()).look, 2);
});

test("a row's side is where what is filled in it sits: left, right, across where it is as wide as its row (which is on both sides then), centre; a row of plain words, of two bubbles or of a word marked in its line has none", async () => {
  const { kinds } = await shown(`${STYLE}<section><div class="row"><div class="bubble">left</div></div><div class="row mine"><div class="bubble">right</div></div>
<div class="row"><div class="bubble full">across</div></div><div class="row mid"><div class="bubble">centre</div></div>
<div class="row">plain words</div><div class="row"><div class="bubble">two</div> <div class="bubble">bubbles</div></div>
<div class="row"><code style="background:#eee">code</code> in a line</div></section>`);
  assert.deepEqual((await kinds()).counts, { "html words": 1, "body words": 1, "section words": 1, "div words left": 2, "div words right": 2, "div words across": 3, "div words centre": 1, "div words": 3, "div words filled": 6, "code words": 1 });
});

test("asked for them, a page's elements are counted by an earlier version's kinds as well, which told a block by its markup: the test id alone where there is one, else the role and the class names; what holds a digit tells nothing", async () => {
  const { kinds } = await shown(`<main class="wide shop p-4">
<article data-testid="review" class="card new"><p>Good</p></article><article data-testid="review" role="listitem"><p>Bad</p></article>
<article data-testid="review-17" class="wide card"></article><article data-testid="review-18" class="card wide css-1x2y3"></article>
<div role="status" class="note">Saved</div><span class="md:flex on">,</span><b data-qa="total">3</b></main>`);
  assert.deepEqual((await kinds(undefined, { earlier: true })).earlier?.counts, {
    html: 1,
    body: 1,
    "main.shop.wide": 1,
    'article[data-testid="review"]': 2,
    p: 2,
    // Numbered test ids name one element each, and the next review has another: these two are of one kind by their classes.
    "article.card.wide": 2,
    'div[role="status"].note': 1,
    "span.md\\:flex.on": 1,
    b: 1,
  });
  const other = await shown('<b data-qa="total" class="sum">3</b><i data-testid="total" class="sum">3</i>', "data-qa");
  assert.deepEqual((await other.kinds(undefined, { earlier: true })).earlier?.counts, { html: 1, body: 1, 'b[data-qa="total"]': 1, "i.sum": 1 }, "the attribute is the project's own");
});

test("what the page does not render is not counted, and what an open shadow root renders is; one that is faded out is there, since a dot that pulses would come and go with every beat", async () => {
  const { page, kinds } = await shown(`<div class="closed" style="display:none"><p>Hidden</p></div><em style="visibility:hidden">Hidden</em>
<x-card></x-card><i class="dot" style="opacity:0"></i>`);
  await page.evaluate(() => {
    const card = (document.querySelector("x-card") as Element).attachShadow({ mode: "open" });
    card.innerHTML = '<section class="card"><x-tag></x-tag><u hidden></u></section>';
    (card.querySelector("x-tag") as Element).attachShadow({ mode: "open" }).innerHTML = '<b class="tag">New</b>';
  });
  assert.deepEqual((await kinds()).counts, { "html words": 1, "body words": 1, "x-card words": 1, "section words": 1, "x-tag words": 1, "b words": 1, i: 1 });
});

/** A chat that answers what `send()` sends: the sent message, typing dots, and then, on `reply(html)`, the answer in their place. */
const CHAT = `${STYLE}<main class="chat"><div class="messages"><div class="row"><div class="bubble"><p>Hi, I am the shop's assistant.</p></div></div></div></main>
<script>
const list = document.querySelector(".messages");
const add = (html) => list.insertAdjacentHTML("beforeend", html);
window.send = () => add('<div class="row mine"><div class="bubble"><p>Do you ship on Sundays?</p></div></div><div data-testid="typing" class="row"><i class="dot"></i><i class="dot"></i></div>');
window.reply = (html) => { list.querySelector("[data-testid=typing]").remove(); add('<div class="row answer"><div class="bubble">' + html + "</div></div>"); };
</script>`;

/** Of a page's counts, those of the kinds a chat's rows, bubbles and dots are of. */
const picked = (counts: Record<string, number> = {}) => ["div words left", "div words right", "div words filled", "div moving", "moving"].map((kind) => counts[kind]);

test("a reply is one more block of its kind once the typing dots have gone, whatever it says; asked what came since a look, the page says how many blocks of each kind did, and a point names the blocks there that came, the innermost first, each with the look since which it shows what it shows", async () => {
  const { page, kinds } = await shown(CHAT);
  const first = await kinds();
  // The greeting's row, and the list around it: that list is all the row until a second one stands in it.
  assert.deepEqual(picked(first.counts), [2, undefined, 1, undefined, undefined]);
  await page.evaluate(() => (window as unknown as { send(): void }).send());
  const sent = await kinds(undefined, { since: first.look });
  assert.deepEqual(picked(sent.counts), [1, 1, 2, 1, 2]);
  assert.deepEqual([sent.came, sent.fresh], [{ "div words right": 1, "div words across": 1, "div words filled": 1, "p words": 1, moving: 2 }, false], "the row of the dots shows nothing and has not come; what moves in it has");
  await page.evaluate(() => (window as unknown as { reply(html: string): void }).reply("<p>We do, <em>every</em> Sunday.</p>"));
  const replied = await kinds(undefined, { since: first.look });
  assert.deepEqual(picked(replied.counts), [2, 1, 3, undefined, undefined]);
  // The list was there and showed the greeting: it has not come, whatever came into it.
  assert.deepEqual(replied.came, { "div words left": 1, "div words right": 1, "div words across": 2, "div words filled": 2, "p words": 2, "em words": 1 });
  const came = ["em words", "p words", "div words filled", "div words left"].map((kind) => ({ kind, from: replied.look }));
  const on = await kinds(await middleOf(page, ".answer em"), { since: first.look });
  assert.deepEqual([on.at, on.changed], [came, replied.look]);
  assert.deepEqual((await kinds({ x: -5, y: 40 }, { since: first.look })).at, [], "a point outside the window is on nothing");
  // Asked about no look, a point names every block around it: the list and the page have shown the greeting since the first look.
  const all = await kinds(await middleOf(page, ".answer em"));
  assert.deepEqual([all.at, all.came], [[...came, ...["div words", "main words", "body words", "html words"].map((kind) => ({ kind, from: first.look }))], undefined]);
  // The page keeps what it showed at the look it was last asked about, and at its last one: asked about another, it knows nothing of it.
  assert.equal((await kinds(undefined, { since: first.look })).fresh, true);
});

test("what came since a look is an element the page did not render then, or one that showed nothing then, with something to show that the page did not show then; of blocks of one kind in one another that came together the outermost is one block, and a picture comes once it has loaded", async () => {
  const { page, kinds } = await shown(`${STYLE}<div id="list"><div class="row" id="empty"></div><div class="row"><div class="bubble">old</div></div></div><div id="pictures"></div>`);
  const first = await kinds();
  await page.evaluate((gif: string) => {
    (document.querySelector("#empty") as Element).innerHTML = '<div class="bubble">filled in</div>';
    (document.querySelector("#list") as Element).insertAdjacentHTML("beforeend", '<div class="row" id="outer"><div class="row"><div class="bubble">nested</div></div></div><div class="row" id="again"><div class="bubble">old</div></div>');
    (document.querySelector("#pictures") as Element).innerHTML = `<figure><img width="64" height="64" src="${gif}"></figure><img width="64" height="64" src="/missing.png"><img width="12" height="12" src="${gif}">`;
  }, GIF);
  await page.locator("figure img").evaluate((img: HTMLImageElement) => img.decode());
  const then = await kinds(undefined, { since: first.look });
  // The row that was empty, the two rows in one another as one, and the row that says once more what another said: three rows on the left. The row that said `old` has not come.
  assert.deepEqual(then.came, { "div words left": 3, "div words across": 3, "div words filled": 3, "figure picture left": 1, "figure picture across": 1, "div picture left": 1, "div picture across": 1, "img picture": 1 });
  assert.deepEqual([then.counts["div words left"], then.counts["img picture"], then.counts.img], [5, 1, 2], "every row on the left is counted, the inner of two as well; an image that did not load and an icon are no pictures");
  const at = async (css: string) => (await kinds(await middleOf(page, css), { since: first.look })).at?.map(({ kind }) => kind);
  assert.deepEqual(await at("#empty .bubble"), ["div words filled", "div words left"]);
  assert.deepEqual(await at("#outer .bubble"), ["div words filled", "div words left", "div words left"]);
  assert.deepEqual(await at("figure img"), ["img picture", "figure picture left", "div picture left"]);
  assert.deepEqual(await at("#list .row:nth-child(2) .bubble"), [], "nothing at the row that was there came");
});

test("a picture a control shows (a thumbnail in a button that opens it) is told since when it is shown, as a picture is anywhere: a point on it names it with that look; the control drawn again with the picture it showed has not come, and a control's words say nothing of a result, as ever", async () => {
  const { page, kinds } = await shown(`${STYLE}<div id="list">${thumb("old", GIF)}</div>`);
  const loaded = (css: string) => page.locator(css).evaluate((img: HTMLImageElement) => img.decode());
  await loaded("#old img");
  const first = await kinds();
  await page.evaluate((html: string) => (document.querySelector("#list") as Element).insertAdjacentHTML("beforeend", html), `${thumb("new", PNG)}<div class="row" id="label"><button>Open it</button></div>`);
  await loaded("#new img");
  const then = await kinds(undefined, { since: first.look });
  assert.equal(then.came?.["img picture"], 1);
  // A look later the picture has been there since the look that found it: the pages before that one waited for it.
  await kinds(undefined, { since: first.look });
  const on = await kinds(await middleOf(page, "#new img"), { since: first.look });
  assert.deepEqual([on.at?.slice(0, 2), on.changed], [[{ kind: "img picture", from: then.look }, { kind: "button picture filled", from: then.look }], then.look]);
  const label = await kinds(await middleOf(page, "#label button"), { since: first.look });
  assert.deepEqual([label.at?.[0], label.changed], [{ kind: "button words filled", from: 0 }, 0], "what a button reads is its label");
  // The row made anew, as a page does that draws its list again: its button is another element and shows the picture the page showed.
  await page.evaluate(() => {
    const row = document.querySelector("#old") as Element;
    row.innerHTML = `${row.innerHTML}`;
  });
  await loaded("#old img");
  assert.equal((await kinds(undefined, { since: first.look })).came?.["img picture"], 1, "the one that came, and not the one drawn again");
});

test("a point in a shadow root names the blocks of the root, its host and the ones around the host, and a slotted element where it is shown; a slot has no box, and is no block", async () => {
  const { page, kinds } = await shown('<style>body { margin: 0 }</style><section class="feed"><x-card><b class="words" style="display:block;height:40px">Hello</b></x-card></section>');
  await page.evaluate(() => {
    (document.querySelector("x-card") as Element).attachShadow({ mode: "open" }).innerHTML = '<div class="card"><i class="top" style="display:block;height:40px"></i><slot></slot></div>';
  });
  const around = ["div words", "x-card words", "section words", "body words", "html words"];
  assert.deepEqual((await kinds({ x: 20, y: 20 })).at?.map(({ kind }) => kind), ["i", ...around]);
  assert.deepEqual((await kinds({ x: 20, y: 60 })).at?.map(({ kind }) => kind), ["b words", ...around]);
});

test("a page that goes elsewhere while its elements are counted is counted there, and knows nothing of a look at the page before: every block it shows has come", async () => {
  const { page, kinds } = await shown("<p>First</p>");
  const there = await kinds();
  const [counted] = await Promise.all([
    (async () => {
      let last = there;
      while (last.counts["h2 words"] === undefined) last = await kinds(undefined, { since: there.look });
      return last;
    })(),
    page.goto(`data:text/html,${encodeURIComponent('<!doctype html><title>Shop</title><h2 class="second">Second</h2>')}`),
  ]);
  const all = { "html words": 1, "body words": 1, "h2 words": 1 };
  assert.deepEqual([counted.counts, counted.came, counted.fresh], [all, all, true]);
});

const SEND = "send the message";
const REPLY = "a reply to the message appeared";
/** The chat with a button that sends the message: the greeting is there half a second after the page, the dots for a second, and then `reply` is written word by word. */
const answering = (reply?: string) => `<!doctype html><title>Chat</title>${CHAT.replace('<div class="row"><div class="bubble"><p>Hi, I am the shop\'s assistant.</p></div></div>', "")}<button>Send</button>
<script>
setTimeout(() => list.insertAdjacentHTML("afterbegin", '<div class="row"><div class="bubble"><p>Hi, I am the shop assistant.</p></div></div>'), 500);
document.querySelector("button").onclick = () => {
  send();
  const words = ${JSON.stringify(reply?.split(" "))};
  if (words === undefined) return;
  const write = () => { list.querySelector(".answer p").textContent += words.shift() + " "; if (words.length > 0) setTimeout(write, 100); };
  setTimeout(() => { reply("<p></p>"); write(); }, 1000);
};
</script>`;

test("a reply is recorded as having come, by no word of it and by nothing of its markup, and a run in which it says something else passes by that with no model call; a run without a reply fails and says what did not come", async () => {
  const data: Record<string, Record<string, Entry>> = { t: { [stepKey(0, SEND)]: { intent: SEND, actions: [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Send" }], fingerprint: { tag: "button", text: "Send" }, reaction: "screen" }] } } };
  const store: RecordingStore = { get: (t, k) => data[t]?.[k], at: (t, i) => Object.entries(data[t] ?? {}).flatMap(([k, entry]) => (k.startsWith(`${i}:`) ? [entry] : [])), async set(t, k, e) { (data[t] ??= {})[k] = e; } };
  /** One run of the two steps on a chat that answers `reply`; without a verifier a model that is asked fails the run. */
  const run = async (reply: string | undefined, timeout: number, verifier?: (page: PageLike, request: ModelRequest) => Promise<unknown>) => {
    const page = await browser.newPage();
    await page.setContent(answering(reply));
    const reports: string[] = [];
    const agent = createAgent({
      engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/" }),
      models: { complete: async <T>(_role: string, request: ModelRequest) => (verifier === undefined ? Promise.reject(new Error("a cached run asks no model")) : ((await verifier(page, request)) as T)) },
      store,
      title: "t",
      environment: "staging",
      explore: verifier !== undefined,
      // Longer than the reply pauses between two words, and than a slow machine makes of that.
      stillTime: 600,
      report: (m) => reports.push(m),
    });
    await agent.do(SEND);
    await agent.assert(REPLY, { timeout });
    return reports;
  };
  const reports = await run("We do, every Sunday but one", 60_000, async (page, { prompt }) => {
    if (!prompt.includes("We do")) return { holds: false, pending: true, evidence: "", reasoning: "dots", x: -1, y: -1 };
    // The point is in the pixels of the screenshot, which is smaller than the window.
    const scale = Number(/^Screenshot: (\d+) × \d+ pixels$/m.exec(prompt)?.[1]) / (await page.evaluate(() => window.innerWidth));
    const { x, y } = await middleOf(page, ".answer p");
    return { holds: true, pending: false, evidence: "We do, every Sunday but one", reasoning: "a reply is there", x: Math.round(x * scale), y: Math.round(y * scale) };
  });
  // One more row on the left. The two before it are the greeting's row and the list around it, which was all that row until the message stood in it.
  const evidence = "appeared: 1 × div words left, 2 before; gone: moving";
  assert.deepEqual(data.t![stepKey(1, REPLY)], { claim: REPLY, evidence });
  assert.match(reports.at(-1)!, /^omniqa: verified step 2 \("a reply to the message appeared"\): appeared: 1 × div words left, 2 before; gone: moving \(\d+ model calls?\)$/);
  assert.deepEqual(await run("Sorry, we are closed today and tomorrow", 60_000), []);
  await assert.rejects(run(undefined, 5_000), /^Error: recording stale at step 2 \("a reply to the message appeared"\): no new div words left came within 5 s; run with --heal or --allow-explore staging$/);
  assert.deepEqual(data.t![stepKey(1, REPLY)], { claim: REPLY, evidence });
});

const ASK = "ask for a picture";
const CAME = "one new picture appeared in the chat";
/** The chat with an earlier picture in it and a button that asks for one: the sent message and the dots at once, and `ms` later a picture in their place, in a button that opens it, as the earlier one is. */
const picturing = (ms?: number) => `<!doctype html><title>Chat</title>${CHAT.replace("</div></div></div></main>", `</div></div><div class="row"><div class="bubble"><button class="thumb"><img width="120" height="120" src="${GIF}"></button></div></div></div></main>`)}<button id="ask">Ask</button>
<script>
document.querySelector("#ask").onclick = () => { send(); ${ms === undefined ? "" : `setTimeout(() => reply('<button class="thumb"><img width="120" height="120" src="${PNG}"></button>'), ${ms});`} };
</script>`;

test("a picture that a control shows and that is there when its assert first looks (the step before it took as long as the picture) is recorded as having come, by nothing of its markup and with no quote, and a later run passes by that with no model call; a run without a picture fails and says what did not come", async () => {
  const data: Record<string, Record<string, Entry>> = { t: { [stepKey(0, ASK)]: { intent: ASK, actions: [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Ask" }], fingerprint: { tag: "button", text: "Ask" }, reaction: "screen" }] } } };
  const store: RecordingStore = { get: (t, k) => data[t]?.[k], at: (t, i) => Object.entries(data[t] ?? {}).flatMap(([k, entry]) => (k.startsWith(`${i}:`) ? [entry] : [])), async set(t, k, e) { (data[t] ??= {})[k] = e; } };
  /** One run of the two steps on a chat whose picture takes `ms`, the assert `gap` ms after its step; without a verifier a model that is asked fails the run. */
  const run = async (ms: number | undefined, gap: number, timeout: number, verifier?: (page: PageLike, request: ModelRequest) => Promise<unknown>) => {
    const page = await browser.newPage();
    await page.setContent(picturing(ms));
    await page.locator(".thumb img").evaluate((img: HTMLImageElement) => img.decode());
    const reports: string[] = [];
    const agent = createAgent({
      engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/" }),
      models: { complete: async <T>(_role: string, request: ModelRequest) => (verifier === undefined ? Promise.reject(new Error("a cached run asks no model")) : ((await verifier(page, request)) as T)) },
      store,
      title: "t",
      environment: "staging",
      explore: verifier !== undefined,
      stillTime: 600,
      report: (m) => reports.push(m),
    });
    await agent.do(ASK);
    await new Promise((resolve) => setTimeout(resolve, gap));
    await agent.assert(CAME, { timeout });
    return reports;
  };
  let asked = 0;
  // A picture has no words to quote: the verifier says that it is there, and where.
  const reports = await run(500, 2_000, 60_000, async (page, { prompt }) => {
    asked++;
    const scale = Number(/^Screenshot: (\d+) × \d+ pixels$/m.exec(prompt)?.[1]) / (await page.evaluate(() => window.innerWidth));
    const { x, y } = await middleOf(page, ".answer img");
    return { holds: true, pending: false, evidence: "", reasoning: "a new picture is there", x: Math.round(x * scale), y: Math.round(y * scale), count: 1 };
  });
  const evidence = "appeared: 1 × img picture, 1 before; gone: moving";
  assert.deepEqual([data.t![stepKey(1, CAME)], asked], [{ claim: CAME, evidence }, 1]);
  assert.equal(reports.at(-1), `omniqa: verified step 2 ("${CAME}"): ${evidence} (1 model call)`);
  assert.deepEqual(await run(500, 0, 60_000), []);
  await assert.rejects(run(undefined, 0, 5_000), /^Error: recording stale at step 2 \("one new picture appeared in the chat"\): no new img picture came within 5 s; run with --heal or --allow-explore staging$/);
});

const SAME = "We do, every Sunday until six.";
/** The chat with its Send button, which answers in the same words `reply` ms after the message, or never; `kept`: it shows the question and the answer of the run before. */
const canned = (kept: boolean, reply?: number) => `<!doctype html><title>Chat</title>${CHAT.replace("</div></div></div></main>", `</div></div>${kept ? `<div class="row mine"><div class="bubble"><p>Do you ship on Sundays?</p></div></div><div class="row answer"><div class="bubble"><p>${SAME}</p></div></div>` : ""}</div></main>`)}<button>Send</button>
<script>
document.querySelector("button").onclick = () => { send(); ${reply === undefined ? "" : `setTimeout(() => reply(${JSON.stringify(`<p>${SAME}</p>`)}), ${reply});`} };
</script>`;

test("a reply recorded by its words, in a chat that keeps the reply of the run before: those words prove no reply, and the run is stale whether the chat answers or not; in a chat that shows no earlier reply the run passes once they have come", async () => {
  const data: Record<string, Record<string, Entry>> = { t: {
    [stepKey(0, SEND)]: { intent: SEND, actions: [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Send" }], fingerprint: { tag: "button", text: "Send" }, reaction: "screen" }] },
    [stepKey(1, REPLY)]: { claim: REPLY, evidence: SAME },
  } };
  /** The two steps with no model to ask, and how often the chat says the answer once they are over. */
  const run = async (html: string) => {
    const page = await browser.newPage();
    await page.setContent(html);
    const agent = createAgent({
      engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/" }),
      models: { complete: () => Promise.reject(new Error("a cached run asks no model")) },
      store: { get: (t, k) => data[t]?.[k], at: (t, i) => Object.entries(data[t] ?? {}).flatMap(([k, entry]) => (k.startsWith(`${i}:`) ? [entry] : [])), async set(t, k, e) { (data[t] ??= {})[k] = e; } },
      title: "t",
      environment: "staging",
      explore: false,
      report: () => undefined,
    });
    await agent.do(SEND);
    await agent.assert(REPLY, { timeout: 5_000 });
    return page.locator(".messages").evaluate((list: HTMLElement, words: string) => list.innerText.split(words).length - 1, SAME);
  };
  const stale = { message: `recording stale at step 2 ("a reply to the message appeared"): evidence ${JSON.stringify(SAME)} was on the page before the step, which proves no result; run with --heal or --allow-explore staging` };
  await assert.rejects(run(canned(true, 600)), stale);
  await assert.rejects(run(canned(true)), stale);
  assert.equal(await run(canned(false, 600)), 1);
});

/**
 * A chat whose assistant types for a second and a half before it says hello, and only then can a message be written and sent, unless
 * the field is `open` from the start. The answer to it comes `answers` ms after the message, or when the test has the page `answer()`.
 */
const greeted = (open: boolean, answers?: number) => `<!doctype html><title>Chat</title>${STYLE}<main><button id="new">New chat</button><section></section>
<form hidden><input placeholder="Message"${open ? "" : " disabled"}> <button id="send"${open ? "" : " disabled"}>Send</button></form></main>
<script>
const [chat, form, field, button] = ["section", "form", "input", "#send"].map((css) => document.querySelector(css));
const types = () => chat.insertAdjacentHTML("beforeend", '<div class="typing row"><i class="dot"></i></div>');
const says = (words) => { chat.querySelector(".typing").remove(); chat.insertAdjacentHTML("beforeend", '<div class="message row"><span class="bubble">' + words + "</span></div>"); };
window.answer = () => says("Reply: we do");
document.querySelector("#new").onclick = () => { form.hidden = false; types(); setTimeout(() => { says("Hi, I am Ann"); field.disabled = button.disabled = false; }, 1500); };
form.onsubmit = (event) => {
  event.preventDefault();
  chat.insertAdjacentHTML("beforeend", '<div class="mine row"><span class="bubble">' + field.value + "</span></div>");
  types();
  ${answers === undefined ? "" : `setTimeout(answer, ${answers});`}
};
</script>`;

test("a greeting that comes while a replayed step waits for the message field is not taken for the reply, where the recording waited there and where it did not, nor one that comes by itself to a field open from the start: a chat that answers passes once it has, and one that never does fails; a proof an earlier version made of the reply, by its markup, passes and fails the same and stays as it is", async () => {
  const OPEN = "open a new chat";
  const WRITE = "send the message hello";
  const CONTROLS: Record<string, string> = { "New chat": "#new", Message: "input:enabled", Send: "#send", greeting: ".message" };
  /** The three steps on a page of their own, and what the chat shows once they are over. Without a model it is a replay. */
  const run = async (data: Record<string, Entry>, html: string, missTimeout: number, timeout: number, model?: (page: PageLike, request: ModelRequest) => Promise<unknown>): Promise<string> => {
    const page = await browser.newPage();
    await page.setContent(html);
    const agent = createAgent({
      engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/" }),
      models: { complete: async <T>(_role: string, request: ModelRequest) => (model === undefined ? Promise.reject(new Error("a cached run asks no model")) : ((await model(page, request)) as T)) },
      store: { get: (_, k) => data[k], at: (_, i) => Object.entries(data).flatMap(([k, entry]) => (k.startsWith(`${i}:`) ? [entry] : [])), async set(_, k, entry) { data[k] = entry; } },
      title: "t",
      environment: "staging",
      explore: model !== undefined,
      // A page of nothing but dots has stood still for this long well before the assistant says hello.
      stillTime: 300,
      missTimeout,
      // The walk's wait looks at the page every sixtieth of this.
      waitTimeout: 6_000,
      report: () => undefined,
    });
    await agent.do(OPEN);
    await agent.do(WRITE);
    await agent.assert(REPLY, { timeout });
    return page.locator("section").evaluate((chat: HTMLElement) => chat.innerText.replace(/\s+/g, " ").trim());
  };
  /** An executor that takes these decisions, and a verifier that has the chat answer once it has looked at it at work: the walk goes by what the page shows, not by a clock. */
  const walk = (...script: [verb: string, control?: string, value?: string][]) => async (page: PageLike, { prompt, schema }: ModelRequest): Promise<unknown> => {
    // The point is in the pixels of the screenshot.
    const at = async (css: string) => {
      const scale = Number(/^Screenshot: (\d+) × \d+ pixels$/m.exec(prompt)?.[1]) / (await page.evaluate(() => window.innerWidth));
      const { x, y } = await middleOf(page, css);
      return { x: Math.round(x * scale), y: Math.round(y * scale) };
    };
    const nowhere = { x: -1, y: -1 };
    if (schema === DECISION_SCHEMA) {
      const [verb, control, value = ""] = script.shift() ?? ["blocked"];
      if (control !== undefined && verb !== "done") return { verb, ref: new RegExp(`^(e\\d+) \\| \\w+ \\| ${control}`, "m").exec(prompt)?.[1] ?? "", value, reason: "because", ...(await at(CONTROLS[control]!)) };
      // The next step finds the control there and enabled, or the greeting said.
      if (control !== undefined) await page.locator(CONTROLS[control]!).waitFor();
      return { verb, ref: "", value, reason: "because", ...nowhere };
    }
    if (prompt.includes("Reply")) return { holds: true, pending: false, evidence: "Reply: we do", reasoning: "a reply is there", ...(await at(".message .bubble")) };
    await page.evaluate(() => (window as unknown as { answer(): void }).answer());
    return { holds: false, pending: true, evidence: "", reasoning: "dots", ...nowhere };
  };
  const write: Parameters<typeof walk> = [["fill", "Message", "hello"], ["click", "Send"], ["done"]];
  for (const [verbs, open, model] of [
    ["wait, fill, click", false, walk(["click", "New chat"], ["done"], ["wait"], ...write)],
    ["fill, click", false, walk(["click", "New chat"], ["done", "Message"], ...write)],
    ["fill, click", true, walk(["click", "New chat"], ["done", "greeting"], ...write)],
  ] as const) {
    const data: Record<string, Entry> = {};
    const who = `recorded as ${verbs}, on a field that ${open ? "is open from the start" : "opens with the greeting"}`;
    // How long a step waits for the greeting at most, and an assert for its evidence at least. The greeting is the page's own, a second and
    // a half after the chat was opened, and a machine under load may take a while longer for both.
    const miss = open ? 4_000 : 2_000;
    await run(data, greeted(open), miss, 60_000, model);
    assert.equal((data[stepKey(1, WRITE)] as DoEntry).actions.map((action) => action.verb).join(", "), verbs);
    const proof = { claim: REPLY, evidence: "appeared: 1 × div words left, 1 before; gone: moving" };
    assert.deepEqual(data[stepKey(2, REPLY)], proof, who);
    // Where the field opens with the greeting the number of blocks before is not needed, and a proof an earlier version made, before
    // that number was kept, passes and fails the same: by the reply's class names and the dots' own.
    const earlier = { claim: REPLY, evidence: "appeared: 1 × div.message.row; gone: div.row.typing, i.dot" };
    for (const [recorded, block] of [[proof, "div words left"], ...(open ? [] : [[earlier, "div.message.row"]])] as const) {
      data[stepKey(2, REPLY)] = recorded;
      const [answered, never] = await Promise.all([run(data, greeted(open, 600), miss, 60_000), run(data, greeted(open), miss, miss).catch((err: Error) => err.message)]);
      assert.equal(answered, "Hi, I am Ann hello Reply: we do", `${who}: over once the reply was there`);
      assert.equal(never, `recording stale at step 3 ("a reply to the message appeared"): no new ${block} came within ${miss / 1000} s; run with --heal or --allow-explore staging`, who);
      assert.deepEqual(data[stepKey(2, REPLY)], recorded, "a proof that came is left as it was recorded");
    }
  }
});

const MAKE = "generate the clip";
const MADE = "a new clip appeared in the gallery";
/** A page that makes clips, as a phone shows it: the gallery with the clip of the run before begins below the screen, and stands on it once the button is pressed, under the line of the clip that is being made; that clip is there `ms` later. */
const making = (ms: number) => `<!doctype html><title>Create</title><body style="margin:0">
<main><h1>New clip</h1><button>Generate</button><div id="progress"></div></main>
<div id="room" style="height:2000px"></div>
<section><h2>Today</h2><div id="clips"><figure><img width="120" height="120" src="${GIF}"><figcaption>00:10</figcaption></figure></div></section>
<script>
document.querySelector("button").onclick = () => {
  progress.innerHTML = "<p>Generating video... 5%</p>";
  room.style.height = "0";
  setTimeout(() => { progress.innerHTML = ""; clips.insertAdjacentHTML("afterbegin", '<figure><img width="120" height="120" src="${PNG}"><figcaption>00:05</figcaption></figure>'); }, ${ms});
};
</script>`;

test("a clip of the run before that stood below the screen when the step's button was pressed is no result of the step: the verifier's look that takes it for one found nothing, the looks after it are told, and what is recorded is the clip that came", async () => {
  const data: Record<string, Record<string, Entry>> = { t: { [stepKey(0, MAKE)]: { intent: MAKE, actions: [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Generate" }], fingerprint: { tag: "button", text: "Generate" }, reaction: "screen" }] } } };
  const store: RecordingStore = { get: (t, k) => data[t]?.[k], at: (t, i) => Object.entries(data[t] ?? {}).flatMap(([k, entry]) => (k.startsWith(`${i}:`) ? [entry] : [])), async set(t, k, e) { (data[t] ??= {})[k] = e; } };
  const page = await browser.newPage();
  await page.setContent(making(2_500));
  await page.locator("figure img").evaluate((img: HTMLImageElement) => img.decode());
  const engine = createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/" });
  assert.doesNotMatch((await engine.snapshot()).text, /00:10/, "the gallery begins below the screen");
  /** What each look of the verifier's took for the new clip, and whether it was told of the words that stood on the page before the step. */
  const looks: { took: string; told: boolean }[] = [];
  const agent = createAgent({
    engine,
    models: {
      // A verifier that takes whichever clip it sees for the new one, until it is told which words the page showed before the step.
      complete: async <T>(_role: string, { prompt }: ModelRequest) => {
        const words = prompt.split("Visible text:\n")[1] as string;
        const told = prompt.includes('\nBefore the step: the page already showed "00:10" before the step');
        const took = words.includes("00:05") ? "00:05" : words.includes("00:10") && !told ? "00:10" : "";
        looks.push({ took, told });
        if (took === "") return { holds: false, pending: true, evidence: "Generating video", reasoning: "the clip is being made", x: -1, y: -1, count: 1 } as T;
        const scale = Number(/^Screenshot: (\d+) × \d+ pixels$/m.exec(prompt)?.[1]) / (await page.evaluate(() => window.innerWidth));
        const { x, y } = await middleOf(page, took === "00:05" ? "figure:first-child img" : "figure img");
        return { holds: true, pending: false, evidence: took, reasoning: "a clip is there", x: Math.round(x * scale), y: Math.round(y * scale), count: 1 } as T;
      },
    },
    store,
    title: "t",
    environment: "staging",
    explore: true,
    stillTime: 600,
  });
  await agent.do(MAKE);
  await agent.assert(MADE, { timeout: 30_000 });
  assert.deepEqual([looks[0], looks.at(-1)], [{ took: "00:10", told: false }, { took: "00:05", told: true }]);
  assert.deepEqual(looks.map(({ told }) => told), looks.map((_, i) => i > 0), "told from its second look on");
  assert.deepEqual(data.t![stepKey(1, MADE)], { claim: MADE, evidence: "appeared: 1 × img picture, 1 before" });
});
