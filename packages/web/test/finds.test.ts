import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createAgent, stepKey, type Action, type Engine, type Entry, type ModelRequest, type RecordingStore, type Snapshot, type Target } from "@omniqa/core";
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

test("a step planned after a miss names to the executor the row its recording leads to on the page, and a click on that row is the recorded action done: the step ends there and the reviewer has the words", async () => {
  const OPEN = "open the first clip";
  const key = stepKey(0, OPEN);
  // A clip's words are two elements' here, its kind and its length, as a real card's are. It was recorded by its place alone: the clip beside it read the same then.
  const page = await shown(`<section><button>Videos</button><div>${["00:21", "00:15"].map((length) => `<div class="card"><small>Clip</small> <span>${length}</span></div>`).join("")}</div></section><p>None is open</p>
<script>for (const card of document.querySelectorAll(".card")) card.onclick = () => { document.querySelector("p").textContent = card.innerText + " is open"; };</script>`);
  const data: Record<string, Entry> = { [key]: { intent: OPEN, actions: [{ ...click([css(FIRST)]), reaction: "screen" }] } };
  const store: RecordingStore = { get: (_, k) => data[k], async set(_, k, entry) { data[k] = entry; } };
  const prompts: string[] = [];
  let reviewed = 0;
  const agent = createAgent({
    engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir: "/", missTimeout: 200 }),
    models: {
      async complete<T>(role: string, { prompt }: ModelRequest): Promise<T> {
        if (role === "reviewer") return (reviewed++, { verdict: "test-rot", reasoning: "the list has a new first clip" }) as T;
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
  const healed = (data[key] as { actions: Action[] }).actions.map(({ targets, fingerprint, reaction }) => [targets, fingerprint?.text, reaction]);
  assert.deepEqual([prompts.length, reviewed, healed], [1, 1, [[[text("Clip 00:21"), css(FIRST)], "Clip 00:21", "screen"]]], "asked once, judged once, healed to today's words");
  assert.match(prompts[0] ?? "", /; a line's "now" is the row its recorded locators find on this page\):\n1\. click css "body > section:nth-child\(1\) > div:nth-child\(2\) > div:nth-child\(1\)" \(named "Clip 00:15" when recorded\) \| now e2 "Clip 00:21"\nActions taken so far in this step:\nnone\n/);
});
