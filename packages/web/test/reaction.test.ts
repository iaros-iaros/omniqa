import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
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
const click = (reaction?: Action["reaction"]): Action => ({
  verb: "click",
  targets: [{ kind: "role", role: "link", name: "Contact us" }, { kind: "text", value: "Contact us" }],
  fingerprint: { tag: "a", text: "Contact us" },
  ...(reaction === undefined ? {} : { reaction }),
});

/** A cached run of the one step on a fresh page that shows `html`, from a recording of `recorded`: a model that is asked fails the run. */
async function run(html: string, recorded: Action) {
  const page = await browser.newPage();
  await page.setContent(html);
  const data: Record<string, Record<string, Entry>> = { t: { [KEY]: { intent: INTENT, actions: [recorded] } } };
  const store: RecordingStore = { get: (t, k) => data[t]?.[k], async set(t, k, e) { (data[t] ??= {})[k] = e; } };
  const reports: string[] = [];
  const agent = createAgent({
    engine: createWebEngine(page, { testIdAttribute: "data-testid", rootDir, missTimeout: 300 }),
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

test("a link recorded with its href replays while it works, and fails its step once the href is gone: the click finds the link by its text and changes nothing", async () => {
  assert.deepEqual((await run(shop(' href="#contact"'), click("address"))).reports, []);
  await assert.rejects(run(shop(""), click("address")), /^Error: behavior changed at step 1 \("click the Contact us link"\): click role link "Contact us" changed nothing on the page; when recorded it changed the page's address$/);
});

test("a recording written before reactions were kept gets the one its first passing run saw", async () => {
  const filled = await run(shop(' href="#contact"'), click());
  assert.deepEqual(filled.data.t![KEY], { intent: INTENT, actions: [click("address")] });
  assert.deepEqual(filled.reports, ['omniqa: recorded the reactions of step 1 ("click the Contact us link")']);
});
