import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { isFirefox, launchBrowser } from "./helpers.ts";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { capturePage } from "../src/visual/capture.ts";
import { pageLayers, regionsOf, type Layer } from "../src/visual/layers.ts";

const skip = isFirefox && "visual captures run on the pinned Chrome";

const PAGES: Record<string, string> = {
  "/covered": `<!doctype html><style>body{margin:0;font:16px sans-serif}</style>
<header class="qz qz--top" style="position:fixed;top:0;left:0;right:0;height:60px;background:#fff"><a href="/">Home</a> <a class="qz__link" href="/pricing">Pricing</a></header>
<div style="height:3000px"></div>
<div class="Consent_bar__x7Hq2" style="position:fixed;left:0;right:0;bottom:0;height:120px;background:#eee">We use cookies to improve your experience.
<button id="accept">Accept all</button><button class="xQ__settings">Settings</button><button>More</button></div>
<div id="gate" role="dialog" aria-modal="true" style="position:fixed;inset:0;background:rgba(0,0,0,.9);color:#fff">Are you over 18?
<button onclick="document.getElementById('gate').remove()">Yes</button><button>No</button></div>
<div style="position:fixed;inset:0;pointer-events:none"></div>`,
  "/shell": `<!doctype html><style>body{margin:0;font:16px sans-serif}</style>
<div id="app" style="position:fixed;inset:0;overflow:auto"><main><h1>Dashboard</h1><button>Close</button><div style="height:3000px"></div></main></div>
<nav class="side" style="position:fixed;left:0;top:0;bottom:0;width:200px;background:#eee">Sections <button>Close</button></nav>`,
  "/video": `<!doctype html><style>body{margin:0}</style>
<section class="player player--desktop"><video muted></video><div class="Ab__blur"></div><div class="player__controls player__controls--hidden" style="opacity:0"><button>Pause</button><time>00:01</time></div><button class="player__play">Play</button></section>
<section class="player"><video muted></video><div class="player__controls" style="display:none"><button>Pause</button></div></section>
<a class="card" href="/v"><video muted></video><img class="card__poster" alt=""><div class="card__info display-block">Make videos <button>Create</button></div></a>`,
  "/live": `<!doctype html><style>body{margin:0;font:16px sans-serif}</style>
<div id="hero" style="height:500px;background:#36c"></div>
<p style="position:absolute;left:100px;top:1000px;margin:0"><span class="likes">123</span> likes</p>
<div style="height:2000px"></div>`,
};

let server: Server;
let base: string;
let browser: BrowserLike;
before(async () => {
  if (skip) return;
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(PAGES[path] === undefined ? 404 : 200, { "content-type": "text/html" });
    res.end(PAGES[path] ?? "not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  server?.close();
});

/** A layer's controls as code finds them: the first selector, the role and the name. */
const controls = (l: Layer | undefined) => l?.controls.map((c) => ({ selector: c.selectors[0], role: c.role, name: c.name }));
/** A box of the /live page in changedBoxes' units: thousandths of the capture's width (800 px) and height (2,500 px; at 2×, 5,000 device px). */
const box = (left: number, top: number, width: number, height: number) => ({ left: (left / 800) * 1000, top: (top / 2500) * 1000, width: (width / 800) * 1000, height: (height / 2500) * 1000 });

async function open(path: string): Promise<PageLike> {
  const page = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage();
  await page.goto(`${base}${path}`);
  return page;
}

test("what covers a page: the dialog first, then the largest layers, each with the selectors and the role and name that find it and its controls alone, a class's build hash and a minifier's one- or two-letter name left out; a transparent wrapper is no layer", { skip, timeout: 60_000 }, async () => {
  const { layers, locked } = await pageLayers(await open("/covered"), "data-testid");
  assert.equal(locked, false);
  assert.deepEqual(
    layers.map((l) => [l.where, l.share, l.dialog, l.selectors[0], l.text]),
    [
      ["the whole screen", 1, true, "#gate", "Are you over 18? Yes No"],
      ["the bottom of the screen", 0.2, false, 'div[class*="Consent_bar__"]', "We use cookies to improve your experience. Accept all Settings More"],
      ["the top of the screen", 0.1, false, "header", "Home Pricing"],
    ],
  );
  assert.deepEqual(controls(layers[0]), [{ selector: "#gate button:nth-of-type(1)", role: "button", name: "Yes" }, { selector: "#gate button:nth-of-type(2)", role: "button", name: "No" }]);
  assert.deepEqual(controls(layers[1]), [{ selector: "#accept", role: "button", name: "Accept all" }, { selector: 'button[class*="__settings"]', role: "button", name: "Settings" }, { selector: '[class*="Consent_bar__"] button:nth-of-type(3)', role: "button", name: "More" }]);
  assert.deepEqual(controls(layers[2]), [{ selector: 'a[href="/"]', role: "link", name: "Home" }, { selector: 'a[href="/pricing"]', role: "link", name: "Pricing" }]);
  assert.deepEqual([layers[2]?.selectors, layers[2]?.controls[1]?.selectors], [["header"], ['a[href="/pricing"]', 'a[class*="__link"]']], "qz, qz--top and qz__link are a minifier's names: the next build renames them");
  const page = await open("/covered");
  for (const c of layers.flatMap((l) => [l, ...l.controls])) {
    for (const s of c.selectors) assert.equal(await page.locator(s).count(), 1, `${s} finds one element with the driver's own query`);
  }
});

test("a fixed shell that holds the page's main is no layer; a full-height panel at an edge is a side; a button whose name two share keeps its role, not the name", { skip, timeout: 60_000 }, async () => {
  const { layers } = await pageLayers(await open("/shell"), "data-testid");
  assert.deepEqual(layers.map((l) => [l.where, l.share, l.selectors[0], l.text]), [["the left side of the screen", 0.25, "nav.side", "Sections Close"]]);
  assert.deepEqual(controls(layers[0]), [{ selector: ".side button", role: "button", name: undefined }]);
});

test("each kind of video player once, with the controls over its video by their steady class, hidden now or not; a blur, an image or a card's text with its button is no control", { skip, timeout: 60_000 }, async () => {
  const { videos } = await pageLayers(await open("/video"), "data-testid");
  assert.deepEqual(videos, [{ player: "section.player", count: 2, controls: [{ selector: "div.player__controls", shown: false }, { selector: "button.player__play", shown: true }] }]);
});

test("a capture's inspect sees the page once the hooks ran: the gate a hook closed is gone, the bars stay", { skip, timeout: 120_000 }, async () => {
  const page = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage();
  let seen: Layer[] = [];
  await capturePage(page, {
    url: `${base}/covered`,
    project: "desktop",
    width: 800,
    dpr: 1,
    mobile: false,
    mask: [],
    hooks: { afterLoad: (p, ctx) => ctx.dismiss(p.getByRole("button", { name: "Yes" })) },
    inspect: async (p) => {
      seen = (await pageLayers(p, "data-testid")).layers;
    },
  });
  assert.deepEqual(seen.map((l) => l.selectors[0]), ['div[class*="Consent_bar__"]', "header"]);
});

test("a changed region is named by the smallest element that holds it: a live count, a block", { skip, timeout: 60_000 }, async () => {
  const page = await open("/live");
  const regions = await regionsOf(page, [box(100, 1000, 28, 18), box(200, 100, 300, 200), box(0, 2600, 800, 100)], { width: 1600, height: 5000 }, 2, "data-testid");
  assert.deepEqual(regions.map((r) => [r.element?.tag, r.element?.selectors[0], r.element?.text]), [["span", "span.likes", "123"], ["div", "#hero", ""], [undefined, undefined, undefined]]);
  assert.deepEqual(regions[0]?.box, { left: 100, top: 1000, width: 28, height: 18 });
});
