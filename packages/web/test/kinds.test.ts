import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createAgent, stepKey, type Engine, type Entry, type ModelRequest, type RecordingStore } from "@omniqa/core";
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

/** The engine on a page of its own that shows `html`; a kind is asked for by the attribute a project calls its test ids by. */
async function shown(html: string, testIdAttribute = "data-testid"): Promise<{ page: PageLike; kinds: NonNullable<Engine["kinds"]> }> {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><title>Shop</title>${html}`);
  const engine = createWebEngine(page, { testIdAttribute, rootDir: "/" });
  return { page, kinds: (at) => (engine.kinds as NonNullable<Engine["kinds"]>)(at) };
}

test("a page's elements are counted by kind: the test id alone where there is one, else the role and the class names; what holds a digit tells nothing", async () => {
  const { kinds } = await shown(`<main class="wide shop p-4">
<article data-testid="review" class="card new"><p>Good</p></article><article data-testid="review" role="listitem"><p>Bad</p></article>
<article data-testid="review-17" class="wide card"></article><article data-testid="review-18" class="card wide css-1x2y3"></article>
<div role="status" class="note">Saved</div><span class="md:flex on">,</span><b data-qa="total">3</b></main>`);
  assert.deepEqual((await kinds()).counts, {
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
  assert.equal((await kinds()).at, undefined, "without a point nothing is said of one");
  const other = await shown('<b data-qa="total" class="sum">3</b><i data-testid="total" class="sum">3</i>', "data-qa");
  assert.deepEqual((await other.kinds()).counts, { html: 1, body: 1, 'b[data-qa="total"]': 1, "i.sum": 1 }, "the attribute is the project's own");
});

test("what the page does not render is not counted, and what an open shadow root renders is; one that is faded out is there, since a dot that pulses would come and go with every beat", async () => {
  const { page, kinds } = await shown(`<div class="closed" style="display:none"><p>Hidden</p></div><em style="visibility:hidden">Hidden</em>
<x-card></x-card><i class="dot" style="opacity:0"></i>`);
  await page.evaluate(() => {
    const card = (document.querySelector("x-card") as Element).attachShadow({ mode: "open" });
    card.innerHTML = '<section class="card"><x-tag></x-tag><u hidden></u></section>';
    (card.querySelector("x-tag") as Element).attachShadow({ mode: "open" }).innerHTML = '<b class="tag">New</b>';
  });
  assert.deepEqual((await kinds()).counts, { html: 1, body: 1, "x-card": 1, "section.card": 1, "x-tag": 1, "b.tag": 1, "i.dot": 1 });
});

/** A chat that answers what `send()` sends: the sent message, typing dots, and then, on `reply(html)`, the answer in their place. */
const CHAT = `<main class="chat"><div class="messages"><div class="message left"><p>Hi, I am the shop's assistant.</p></div></div></main>
<script>
const list = document.querySelector(".messages");
const add = (html) => list.insertAdjacentHTML("beforeend", html);
window.send = () => add('<div class="message right"><p>Do you ship on Sundays?</p></div><div data-testid="typing" class="message left"><i class="dots"></i></div>');
window.reply = (html) => { list.querySelector("[data-testid=typing]").remove(); add('<div class="message left">' + html + "</div>"); };
</script>`;

test("a reply is one more block of its kind once the typing dots have gone, whatever it says, and a point on it names its element and the ones around it, the innermost first", async () => {
  const { page, kinds } = await shown(CHAT);
  const counted = async (): Promise<(number | undefined)[]> => {
    const { counts } = await kinds();
    return ["div.left.message", "div.message.right", 'div[data-testid="typing"]', "i.dots"].map((kind) => counts[kind]);
  };
  assert.deepEqual(await counted(), [1, undefined, undefined, undefined]);
  await page.evaluate(() => (window as unknown as { send(): void }).send());
  assert.deepEqual(await counted(), [1, 1, 1, 1]);
  await page.evaluate(() => (window as unknown as { reply(html: string): void }).reply("<p>We do, <em>every</em> Sunday.</p>"));
  assert.deepEqual(await counted(), [2, 1, undefined, undefined]);
  const around = ["div.left.message", "div.messages", "main.chat", "body", "html"];
  assert.deepEqual((await kinds(await middleOf(page, ".left em"))).at, ["em", "p", ...around]);
  assert.deepEqual((await kinds(await middleOf(page, ".left"))).at, ["p", ...around]);
  assert.deepEqual((await kinds({ x: -5, y: 40 })).at, [], "a point outside the window is on nothing");
});

test("a point in a shadow root names the elements of the root, its host and the ones around the host, and a slotted element the slot it is shown in", async () => {
  const { page, kinds } = await shown('<style>body { margin: 0 }</style><section class="feed"><x-card><b class="words" style="display:block;height:40px">Hello</b></x-card></section>');
  await page.evaluate(() => {
    (document.querySelector("x-card") as Element).attachShadow({ mode: "open" }).innerHTML = '<div class="card"><i class="top" style="display:block;height:40px"></i><slot></slot></div>';
  });
  assert.deepEqual((await kinds({ x: 20, y: 20 })).at, ["i.top", "div.card", "x-card", "section.feed", "body", "html"]);
  assert.deepEqual((await kinds({ x: 20, y: 60 })).at, ["b.words", "slot", "div.card", "x-card", "section.feed", "body", "html"]);
});

test("a page that goes elsewhere while its elements are counted is counted there", async () => {
  const { page, kinds } = await shown("<p>First</p>");
  const [counted] = await Promise.all([
    (async () => {
      let last: Record<string, number> = {};
      while (last["h2.second"] === undefined) last = (await kinds()).counts;
      return last;
    })(),
    page.goto(`data:text/html,${encodeURIComponent('<!doctype html><title>Shop</title><h2 class="second">Second</h2>')}`),
  ]);
  assert.deepEqual(counted, { html: 1, body: 1, "h2.second": 1 });
});

const SEND = "send the message";
const REPLY = "a reply to the message appeared";
/** The chat with a button that sends the message: the greeting is there half a second after the page, the dots for a second, and then `reply` is written word by word. */
const answering = (reply?: string) => `<!doctype html><title>Chat</title>${CHAT.replace('<div class="message left"><p>Hi, I am the shop\'s assistant.</p></div>', "")}<button>Send</button>
<script>
setTimeout(() => list.insertAdjacentHTML("afterbegin", '<div class="message left"><p>Hi, I am the shop assistant.</p></div>'), 500);
document.querySelector("button").onclick = () => {
  send();
  const words = ${JSON.stringify(reply?.split(" "))};
  if (words === undefined) return;
  const write = () => { list.lastElementChild.lastElementChild.textContent += words.shift() + " "; if (words.length > 0) setTimeout(write, 100); };
  setTimeout(() => { reply("<p></p>"); write(); }, 1000);
};
</script>`;

test("a reply is recorded as having come and by no word of it, and a run in which it says something else passes by that with no model call; a run without a reply fails and says what did not come", async () => {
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
    const { x, y } = await middleOf(page, ".left");
    return { holds: true, pending: false, evidence: "We do, every Sunday but one", reasoning: "a reply is there", x: Math.round(x * scale), y: Math.round(y * scale) };
  });
  const evidence = 'appeared: 1 × div.left.message; gone: div[data-testid="typing"], i.dots';
  assert.deepEqual(data.t![stepKey(1, REPLY)], { claim: REPLY, evidence });
  assert.match(reports.at(-1)!, /^omniqa: verified step 2 \("a reply to the message appeared"\): appeared: 1 × div\.left\.message; gone: /);
  assert.deepEqual(await run("Sorry, we are closed today and tomorrow", 60_000), []);
  await assert.rejects(run(undefined, 5_000), /^Error: recording stale at step 2 \("a reply to the message appeared"\): no new div\.left\.message came within 5 s; run with --heal or --allow-explore staging$/);
  assert.deepEqual(data.t![stepKey(1, REPLY)], { claim: REPLY, evidence });
});
