import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createAgent, stepKey, type Action, type Engine, type Entry, type ModelRequest, type RecordingStore, type Seen, type SeenFrame, type Snapshot, type Target } from "@omniqa/core";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { createWebEngine } from "../src/engine.ts";
import type { WebSnapshot } from "../src/snapshot.ts";
import { isFirefox, launchBrowser } from "./helpers.ts";

let browser: BrowserLike;
before(async () => {
  browser = await launchBrowser();
});
after(async () => browser.close());

/** A page of its own that shows `html`. A `card` is a control by the hand cursor alone. */
async function shown(html: string): Promise<PageLike> {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><title>Shop</title><style>.card { cursor: pointer; width: 200px }</style>${html}`);
  return page;
}

const css = (value: string): Target => ({ kind: "css", value });
const text = (value: string): Target => ({ kind: "text", value });
const button = (name: string): Target => ({ kind: "role", role: "button", name });
/** A recorded click on what `targets` find, inside the iframes that `frame` leads through. It read "Clip 00:15" when it was recorded. */
const click = (targets: Target[], ...frame: string[]): Action => ({ verb: "click", targets, fingerprint: { tag: "div", text: "Clip 00:15" }, ...(frame.length === 0 ? {} : { frame }) });

const engineOn = (page: PageLike): Engine => createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/" });
/** The rows the engine finds for recorded actions, as a prompt names them: in the table of the page as it is, or in one read before. */
async function found(page: PageLike, actions: Action[], table?: Snapshot): Promise<(string | undefined)[]> {
  const engine = engineOn(page);
  const snapshot = table ?? (await engine.snapshot());
  const refs = await (engine.finds as NonNullable<Engine["finds"]>)(actions, snapshot);
  return refs.map((ref) => (ref === undefined ? undefined : `${ref} ${JSON.stringify(snapshot.elements.find((e) => e.ref === ref)?.name)}`));
}

/** A list of clips, each a card with its words in an element of their own, and the place of the first. */
const clips = (...names: string[]): string => `<section><button>Videos</button><div>${names.map((name) => `<div class="card"><b>${name}</b></div>`).join("")}</div></section>`;
const FIRST = "body > section:nth-child(1) > div:nth-child(2) > div:nth-child(1)";

/** A recorded click on the element a description names, inside the iframes that `frame` leads through. */
const clickOn = (seen: Seen, ...frame: SeenFrame[]): Action => ({ verb: "click", seen, ...(frame.length === 0 ? {} : { frame }) });

test("finds answers the row of the element a recording names by what a user sees: where its words stand today, the item at its place for one kept by its place, and nothing where the lookup refuses", async () => {
  const page = await shown(clips("Clip 00:15", "Clip 00:09"));
  const first = page.locator(FIRST);
  const [byWords, byPlace] = [(await first.seen()) as Seen, (await first.seen({ by: "place" })) as Seen];
  assert.deepEqual([byWords.name, byWords.by, byPlace.by], ["Clip 00:15", undefined, "place"]);
  // The list has a new first clip.
  await page.setContent(`<!doctype html><title>Shop</title><style>.card { cursor: pointer; width: 200px }</style>${clips("Clip 00:21", "Clip 00:15", "Clip 00:09")}`);
  const recorded = [clickOn(byWords), clickOn(byPlace), clickOn({ role: "button", name: "Videos" }), clickOn({ role: "button", name: "Shorts" }), clickOn({ role: "clickable", type: "div", name: "Clip 00:21" }, { name: "Player", nth: 1, of: 1 }), { verb: "press", value: "Enter" } as Action];
  assert.deepEqual(await found(page, recorded), ['e3 "Clip 00:15"', 'e2 "Clip 00:21"', 'e1 "Videos"', undefined, undefined, undefined]);
  // Two that read the same, recorded when there was one: the lookup refuses, and no row is named.
  await page.evaluate(() => document.querySelector("section")?.insertAdjacentHTML("beforeend", "<button>Videos</button>"));
  assert.deepEqual(await found(page, [clickOn({ role: "button", name: "Videos" })]), [undefined]);
});

test("finds looks for a described element in the frame its recording names, by what the frame is called or the one it is of the page's frames", async () => {
  const page = await shown(`<button>Order</button><iframe title="Card" srcdoc="<button>Pay</button>"></iframe><iframe srcdoc="<button>Pay</button>"></iframe>`);
  for (const at of [2, 3]) await page.frameLocator(`body > iframe:nth-child(${at})`).locator("button").waitFor();
  const pay: Seen = { role: "button", name: "Pay" };
  assert.deepEqual(await found(page, [clickOn(pay, { name: "Card", nth: 1, of: 2 }), clickOn(pay, { name: "", nth: 2, of: 2 }), clickOn(pay), clickOn(pay, { name: "Bill", nth: 2, of: 2 })]), ['e2 "Pay"', 'e3 "Pay"', undefined, undefined]);
});

test("finds answers the row each recorded action's locators lead to today, whatever it reads now: the first locator that finds one element decides, and the row is that element or the one around it", async () => {
  // Recorded on the first clip of the list, which has got a new first one since.
  const page = await shown(clips("Clip 00:21", "Clip 00:15"));
  assert.deepEqual(await found(page, [click([css(FIRST)]), click([button("Videos")])]), ['e2 "Clip 00:21"', 'e1 "Videos"']);
  // A click on a card is recorded on the element inside it that has its words, which has no row of its own.
  assert.deepEqual(await found(page, [click([css(`${FIRST} > b:nth-child(1)`)]), click([text("Clip 00:15")])]), ['e2 "Clip 00:21"', 'e3 "Clip 00:15"']);
  assert.deepEqual(await found(page, [click([css(FIRST), text("Clip 00:15")]), click([text("Clip 00:15"), css(FIRST)])]), ['e2 "Clip 00:21"', 'e3 "Clip 00:15"'], "in their recorded order");
  assert.deepEqual(await found(page, [click([text("Clip 00:30"), css(FIRST)]), click([css(".card"), text("Clip 00:15")])]), ['e2 "Clip 00:21"', 'e3 "Clip 00:15"'], "a locator that finds nothing, or several, is passed over");
});

test("finds answers nothing for an action without a target, where no locator finds one element, and for an element the table has no row of: one out of sight, one that is no control, one rendered again since the table was read", async () => {
  const page = await shown(`<h1>Basket</h1><a href="#help">Help</a><button>Remove</button><button>Remove</button><div style="height:3000px"></div><button>Pay</button>`);
  const none: Action[] = [{ verb: "scroll", value: "down" }, { verb: "wait" }, click([]), click([button("Save"), css("#save")]), click([button("Remove"), text("Remove")]), click([text("Basket"), text("Help")])];
  const both = [click([text("Help")]), click([button("Pay")])];
  assert.deepEqual(await found(page, none), none.map(() => undefined));
  assert.deepEqual(await found(page, both), ['e1 "Help"', undefined]);
  // At the foot of the page it is the other way round: a row of an earlier table is none of this one.
  await page.evaluate(() => window.scrollTo(0, 5_000));
  const foot = await engineOn(page).snapshot();
  assert.deepEqual(await found(page, both, foot), [undefined, 'e1 "Pay"']);
  await page.evaluate(() => {
    document.body.innerHTML = String(document.body.innerHTML);
  });
  assert.deepEqual(await found(page, both, foot), [undefined, undefined]);
});

test("finds never takes the card around a control for that control: one the page hides, or has out of sight, has no row, whatever makes it a control", async () => {
  const page = await shown(`<div class="card">Blue widget <button style="visibility:hidden">Delete</button><span role="menuitem" style="display:none"><i>Share</i></span></div>
<div class="card" style="height:1300px">Red widget <div style="height:1100px"></div><button>Buy</button></div>`);
  const hidden = [click([css("body > div:nth-child(1) > button:nth-child(1)")]), click([css("body > div:nth-child(1) > span:nth-child(2) > i:nth-child(1)")]), click([button("Buy")])];
  assert.deepEqual(await found(page, [...hidden, click([css("body > div:nth-child(1)")])]), [undefined, undefined, undefined, 'e1 "Blue widget"']);
});

test("finds looks for an action's row in the frame it was recorded in, where the elements are numbered as in the page around it", async () => {
  const page = await shown(`<button>Order</button><iframe srcdoc="<button>Pay by card</button>"></iframe><iframe srcdoc="<button>Pay by bill</button>"></iframe>`);
  for (const at of [2, 3]) await page.frameLocator(`body > iframe:nth-child(${at})`).locator("button").waitFor();
  const table = (await engineOn(page).snapshot()) as WebSnapshot;
  assert.deepEqual(table.elements.map((e) => [e.ref, e.name, e.node, e.frame]), [["e1", "Order", 1, []], ["e2", "Pay by card", 1, [2]], ["e3", "Pay by bill", 1, [3]]], "three rows of one number");
  const only = css("body > button:nth-child(1)");
  const recorded = [click([only], "body > iframe:nth-child(3)"), click([only], "body > iframe:nth-child(2)"), click([only])];
  assert.deepEqual(await found(page, recorded, table), ['e3 "Pay by bill"', 'e2 "Pay by card"', 'e1 "Order"']);
  // What cannot be asked is not answered, and the others are: a way that leads into two frames, a selector that is none, a frame that has left.
  await page.evaluate(() => document.querySelector("iframe")?.remove());
  assert.deepEqual(await found(page, [click([only], "body > iframe:nth-child(3)"), click([css("::")]), click([only], "body > iframe:nth-child(2)"), click([only])], table), [undefined, undefined, 'e3 "Pay by bill"', 'e1 "Order"']);
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", "<iframe></iframe>"));
  assert.deepEqual(await found(page, [click([only], "iframe"), click([only])], table), [undefined, 'e1 "Order"']);
});

test("finds goes up from a recorded element through slots and out of shadow roots, as a click does", async () => {
  const page = await shown(`<div class="card">Blue widget <x-price></x-price></div><x-button><span>Buy</span></x-button>`);
  await page.evaluate(() => {
    (document.querySelector("x-price") as Element).attachShadow({ mode: "open" }).innerHTML = "<p><b>5 coins</b></p>";
    (document.querySelector("x-button") as Element).attachShadow({ mode: "open" }).innerHTML = '<button aria-label="Buy now"><slot></slot></button>';
  });
  assert.deepEqual(await found(page, [click([text("5 coins")]), click([text("Buy")])]), ['e1 "Blue widget"', 'e2 "Buy now"']);
});

test("finds answers for a frame of another site, and is not held by one whose script is busy for good", async (t) => {
  // The page is on 127.0.0.1 and the frame in it on localhost: another site's, in a process of its own.
  const server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    res.setHeader("content-type", "text/html");
    if (req.url === "/pay") res.end(`<button>Pay now</button><script>addEventListener("message", () => { for (;;); })</script>`);
    else res.end(`<title>Checkout</title><button>Order</button><iframe src="http://localhost:${port}/pay" style="width:500px;height:300px"></iframe>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await page.frameLocator("iframe").locator("button").waitFor();
  const table = await engineOn(page).snapshot();
  const recorded = [click([button("Pay now")], "body > iframe:nth-child(2)"), click([button("Order")])];
  assert.deepEqual(await found(page, recorded, table), ['e2 "Pay now"', 'e1 "Order"']);
  await page.evaluate(() => (document.querySelector("iframe") as HTMLIFrameElement).contentWindow?.postMessage("go", "*"));
  await page.waitForTimeout(200);
  const started = Date.now();
  const [pay, order] = await found(page, recorded, table);
  assert.ok(Date.now() - started < 10_000, "within the frame's wait, not a test's own limit");
  assert.equal(pay, undefined);
  // Beside such a frame Firefox answers no locator of the page either.
  if (!isFirefox) assert.equal(order, 'e1 "Order"');
  // Away from the frame, so that the tests after this one have a browser that answers at once.
  await page.setContent("<p>done</p>");
});

/**
 * One run of a step on a page that shows `html`, from what `data` holds: an executor that clicks the button the page marks (`data-now`)
 * and is done, and a reviewer that calls another control than the recorded one test rot. What was asked (nothing where the step
 * replayed), how often the recording was written, and what the page's `output` says at the end.
 */
async function walk(intent: string, html: string, data: Record<string, Entry>, redact?: (text: string) => string): Promise<{ asked: string[]; written: number; said: string }> {
  const page = await shown(html);
  const asked: string[] = [];
  let written = 0;
  const agent = createAgent({
    engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/", missTimeout: 200 }),
    models: {
      async complete<T>(role: string): Promise<T> {
        asked.push(role);
        if (role === "reviewer") return { verdict: "test-rot", reasoning: "the list has other rows" } as T;
        if (asked.filter((r) => r === "executor").length > 1) return { verb: "done", ref: "", value: "", reason: "it is done", x: -1, y: -1 } as T;
        const nth = await page.evaluate(() => [...document.querySelectorAll("button")].findIndex((b) => b.matches("[data-now]")) + 1);
        const box = (await page.locator("[data-now]").boundingBox())!;
        return { verb: "click", ref: `e${nth}`, value: "", reason: "the step's", x: box.x + box.width / 2, y: box.y + box.height / 2 } as T;
      },
    },
    store: { get: (_, k) => data[k], async set(_, k, entry) { written++; data[k] = entry; } },
    title: "t",
    environment: "staging",
    explore: true,
    missTimeout: 200,
    report: () => undefined,
    ...(redact === undefined ? {} : { redact }),
  });
  await agent.do(intent);
  return { asked, written, said: await page.locator("output").evaluate((o: HTMLElement) => o.innerText) };
}
/** Rows that stand side by side, words and a button each; the button of `now` is the step's. */
const rows = (label: string, now: string, ...words: string[]): string => `<main><h1>All of them</h1>${words.map((w) => `<p>${w}</p><button${w === now ? " data-now" : ""} onclick="document.querySelector('output').textContent = this.previousElementSibling.textContent">${label}</button>`).join("")}</main><output></output>`;

test("a step that says its row is recorded with the row's text, and replays with no model while the control at its number stands after it; where that is another row's, the step is planned again; an earlier version's recording is kept with the text once it is found", async () => {
  const REMOVE = "remove the Chair from the cart", key = stepKey(0, REMOVE);
  const kept = (data: Record<string, Entry>): unknown => (data[key] as { actions: Action[] }).actions.map(({ seen, targets }) => [seen?.name, seen?.between, targets]);
  const between = { after: ["Chair"], before: [] };
  const data: Record<string, Entry> = {};
  assert.deepEqual(await walk(REMOVE, rows("Remove", "Chair", "Lamp", "Chair", "Desk"), data), { asked: ["executor", "executor"], written: 1, said: "Chair" });
  assert.deepEqual(kept(data), [["Remove", between, undefined]]);
  // The page as it was, and its rows turned around: the second of three stands after "Chair".
  assert.deepEqual(await walk(REMOVE, rows("Remove", "", "Lamp", "Chair", "Desk"), data), { asked: [], written: 0, said: "Chair" });
  assert.deepEqual(await walk(REMOVE, rows("Remove", "", "Desk", "Chair", "Lamp"), data), { asked: [], written: 0, said: "Chair" });
  // The Chair moved to the front: the second of three is the Desk's, which 0.41.0 clicked with no model. The step is planned again.
  const moved = structuredClone(data);
  assert.deepEqual(await walk(REMOVE, rows("Remove", "Chair", "Chair", "Desk", "Lamp"), moved), { asked: ["executor", "executor", "reviewer"], written: 1, said: "Chair" });
  assert.deepEqual(kept(moved), [["Remove", between, undefined]]);
  // Another row in the Chair's place: the second of three is the Rug's, which 0.41.0 clicked with no model too. The model is asked
  // (this one clicks what the page marks).
  assert.deepEqual(await walk(REMOVE, rows("Remove", "Rug", "Lamp", "Rug", "Desk"), structuredClone(data)), { asked: ["executor", "executor", "reviewer"], written: 1, said: "Rug" });
  // A new first row: four of them, and their number says nothing, as in 0.41.0.
  assert.deepEqual(await walk(REMOVE, rows("Remove", "Chair", "Rug", "Lamp", "Chair", "Desk"), structuredClone(data)), { asked: ["executor", "executor", "reviewer"], written: 1, said: "Chair" });
  const old: Record<string, Entry> = { [key]: { intent: REMOVE, actions: [{ verb: "click", targets: [css("main > button:nth-of-type(2)")], fingerprint: { tag: "button", text: "Remove" }, reaction: "screen" }] } };
  assert.deepEqual(await walk(REMOVE, rows("Remove", "", "Lamp", "Chair", "Desk"), old), { asked: [], written: 1, said: "Chair" });
  assert.deepEqual(kept(old), [["Remove", between, undefined]]);
});

/** The account's value a recording keeps as a gap. */
const redactAda = (words: string): string => words.split("Ada Lovelace").join("[redacted]");

test("a row said by an account's value keeps no text around its control, which reads as the next row's around the gap: the next run on the same page asks no model, as in 0.41.0", async () => {
  const OPEN = "open the settings of Ada Lovelace's workspace", mine = "Ada Lovelace's workspace";
  const page = (now: string): string => rows("Settings", now, mine, "Grace Hopper's workspace", "Alan Turing's workspace");
  const data: Record<string, Entry> = {};
  assert.deepEqual(await walk(OPEN, page(mine), data, redactAda), { asked: ["executor", "executor"], written: 1, said: mine });
  assert.deepEqual((data[stepKey(0, OPEN)] as { actions: Action[] }).actions.map(({ seen }) => [seen?.name, seen?.between, seen?.twin?.nth, seen?.twin?.of]), [["Settings", undefined, 1, 3]]);
  assert.deepEqual(await walk(OPEN, page(""), data, redactAda), { asked: [], written: 0, said: mine });
});

test("a step on what a product generates keeps none of its words: the next run, with other answers in the chat, asks no model and leaves the recording as it is", async () => {
  const COPY = "copy the last answer";
  const data: Record<string, Entry> = {};
  const fox = "Once there was a fox who could not sleep.", train = "The last train left without a sound.";
  assert.deepEqual(await walk(COPY, rows("Copy", fox, "Hello, what shall we talk about?", fox), data), { asked: ["executor", "executor"], written: 1, said: fox });
  assert.doesNotMatch(JSON.stringify(data), /fox|Hello/);
  assert.deepEqual(await walk(COPY, rows("Copy", "", "Good evening.", train), data), { asked: [], written: 0, said: train });
});

test("a step that says the question above a product's reply keeps the question and no word of the reply: seven runs, each with another reply, ask no model after the first and leave the recording as it is", async () => {
  const COPY = "copy my question about how long delivery takes", question = "How long does delivery take?";
  const replies = ["Two days within the city.", "Usually 48 hours, longer abroad.", "It depends on where you live.", "Two to four working days.", "Most parcels arrive within a week.", "Tomorrow, if you order before noon.", "We ship every morning."];
  const data: Record<string, Entry> = {};
  assert.deepEqual(await walk(COPY, rows("Copy", question, question, replies[0] as string), data), { asked: ["executor", "executor"], written: 1, said: question });
  const recorded = JSON.stringify(data);
  assert.deepEqual((data[stepKey(0, COPY)] as { actions: Action[] }).actions.map(({ seen }) => seen?.between), [{ after: [question], before: [] }]);
  assert.doesNotMatch(recorded, /Two days|city/);
  for (const reply of replies.slice(1)) assert.deepEqual(await walk(COPY, rows("Copy", "", question, reply), data), { asked: [], written: 0, said: question }, reply);
  assert.equal(JSON.stringify(data), recorded);
});

test("a step planned after a miss names to the executor the row its recording leads to on the page, and a click on that row is the recorded action done: the step ends there and the reviewer has the words", async () => {
  const OPEN = "open the first clip";
  const key = stepKey(0, OPEN);
  // A clip's words are two elements' here, its kind and its length, as a real card's are. It was recorded by its place alone: the clip beside it read the same then.
  const page = await shown(`<section><button>Videos</button><div>${["00:21", "00:15"].map((length) => `<div class="card"><small>Clip</small> <span>${length}</span></div>`).join("")}</div></section><p>None is open</p>
<script>for (const card of document.querySelectorAll(".card")) card.onclick = () => { document.querySelector("p").textContent = card.innerText + " is open"; };</script>`);
  const data: Record<string, Entry> = { [key]: { intent: OPEN, actions: [{ ...click([css(FIRST)]), reaction: "screen" }] } };
  const store: RecordingStore = { get: (_, k) => data[k], async set(_, k, entry) { data[k] = entry; } };
  const prompts: string[] = [];
  const reviewed: string[] = [];
  const agent = createAgent({
    engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/", missTimeout: 200 }),
    models: {
      async complete<T>(role: string, { prompt }: ModelRequest): Promise<T> {
        if (role === "reviewer") return (reviewed.push(prompt), { verdict: "test-rot", reasoning: "the list has a new first clip" }) as T;
        // The executor clicks the row it is told, once.
        const ref = / \| now (e\d+) /.exec(prompt)?.[1];
        const box = (await page.locator(FIRST).boundingBox())!;
        const first = prompts.push(prompt) === 1 && ref !== undefined;
        return (first ? { verb: "click", ref, value: "", reason: "the recorded one", x: box.x + box.width / 2, y: box.y + box.height / 2 } : { verb: "done", ref: "", value: "", reason: "it is open", x: -1, y: -1 }) as T;
      },
    },
    store,
    title: "t",
    environment: "staging",
    explore: true,
    missTimeout: 200,
    report: () => undefined,
  });
  await agent.do(OPEN);
  assert.equal(await page.locator("p").evaluate((p: HTMLElement) => p.innerText), "Clip 00:21 is open");
  const healed = (data[key] as { actions: Action[] }).actions.map(({ seen, targets, reaction }) => [seen?.role, seen?.name, seen?.item?.nth, targets, reaction]);
  assert.deepEqual([prompts.length, reviewed.length, healed], [1, 1, [["clickable", "Clip 00:21", 1, undefined, "screen"]]], "asked once, judged once, healed to today's words and kept by what a user sees");
  assert.match(prompts[0] ?? "", /; a line's "now" is the row its recording finds on this page\):\n1\. click css "body > section:nth-child\(1\) > div:nth-child\(2\) > div:nth-child\(1\)" \(named "Clip 00:15" when recorded\) \| now e2 "Clip 00:21"\nActions taken so far in this step:\nnone\n/);
  // The reviewer reads the recorded element as a user saw it, and that today's stands where it stood.
  assert.match(reviewed[0] ?? "", /\n1\. click clickable "Clip 00:15" \(item 1 of its list\)\nRe-planned actions on the current page:\n1\. click clickable "Clip 00:21" \(item 1 of its list\)\nThe element re-planned action 1 acted on stands where the element of recorded action 1 stood \(the same kind of control, div, in item 1 of the same list\); it reads "Clip 00:21", and the recorded one read "Clip 00:15"\.\n/);
});
