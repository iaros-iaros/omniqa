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
  const evidence = 'appeared: 1 × div.left.message, 1 before; gone: div[data-testid="typing"], i.dots';
  assert.deepEqual(data.t![stepKey(1, REPLY)], { claim: REPLY, evidence });
  assert.match(reports.at(-1)!, /^omniqa: verified step 2 \("a reply to the message appeared"\): appeared: 1 × div\.left\.message, 1 before; gone: /);
  assert.deepEqual(await run("Sorry, we are closed today and tomorrow", 60_000), []);
  await assert.rejects(run(undefined, 5_000), /^Error: recording stale at step 2 \("a reply to the message appeared"\): no new div\.left\.message came within 5 s; run with --heal or --allow-explore staging$/);
  assert.deepEqual(data.t![stepKey(1, REPLY)], { claim: REPLY, evidence });
});

const SAME = "We do, every Sunday until six.";
/** The chat with its Send button, which answers in the same words `reply` ms after the message, or never; `kept`: it shows the question and the answer of the run before. */
const canned = (kept: boolean, reply?: number) => `<!doctype html><title>Chat</title>${CHAT.replace('</div></div></main>', `</div>${kept ? `<div class="message right"><p>Do you ship on Sundays?</p></div><div class="message left"><p>${SAME}</p></div>` : ""}</div></main>`)}<button>Send</button>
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
const greeted = (open: boolean, answers?: number) => `<!doctype html><title>Chat</title><main><button id="new">New chat</button><section></section>
<form hidden><input placeholder="Message"${open ? "" : " disabled"}> <button id="send"${open ? "" : " disabled"}>Send</button></form></main>
<script>
const [chat, form, field, button] = ["section", "form", "input", "#send"].map((css) => document.querySelector(css));
const types = () => chat.insertAdjacentHTML("beforeend", '<div class="typing"><i class="dot"></i></div>');
const says = (words) => { chat.querySelector(".typing").remove(); chat.insertAdjacentHTML("beforeend", '<div class="message">' + words + "</div>"); };
window.answer = () => says("Reply: we do");
document.querySelector("#new").onclick = () => { form.hidden = false; types(); setTimeout(() => { says("Hi, I am Ann"); field.disabled = button.disabled = false; }, 1500); };
form.onsubmit = (event) => {
  event.preventDefault();
  chat.insertAdjacentHTML("beforeend", '<div class="mine">' + field.value + "</div>");
  types();
  ${answers === undefined ? "" : `setTimeout(answer, ${answers});`}
};
</script>`;

test("a greeting that comes while a replayed step waits for the message field is not taken for the reply, where the recording waited there and where it did not, nor one that comes by itself to a field open from the start: a chat that answers passes once it has, and one that never does fails", async () => {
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
    if (prompt.includes("Reply")) return { holds: true, pending: false, evidence: "Reply: we do", reasoning: "a reply is there", ...(await at(".message")) };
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
    assert.deepEqual(data[stepKey(2, REPLY)], { claim: REPLY, evidence: "appeared: 1 × div.message, 1 before; gone: div.typing, i.dot" }, who);
    // Where the field opens with the greeting the number is not needed, and a recording made before it was kept passes and fails the same.
    if (!open) data[stepKey(2, REPLY)] = { claim: REPLY, evidence: "appeared: 1 × div.message; gone: div.typing, i.dot" };
    const [answered, never] = await Promise.all([run(data, greeted(open, 600), miss, 60_000), run(data, greeted(open), miss, miss).catch((err: Error) => err.message)]);
    assert.equal(answered, "Hi, I am Ann hello Reply: we do", `${who}: over once the reply was there`);
    assert.equal(never, `recording stale at step 3 ("a reply to the message appeared"): no new div.message came within ${miss / 1000} s; run with --heal or --allow-explore staging`, who);
  }
});
