import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { launchBrowser } from "@omniqa/browser";
import { renderSchemePage, type SchemeData } from "@omniqa/core";

test("the scheme page writes a part's name as a name wherever it puts it: one with a quote and a tag in it adds no attribute and no element to the page", async () => {
  // A part is named by the analyst model from what it read of the product, and the page is published with --pages.
  const evil = `api" onmouseover="document.title='ran'" data-made="<img src=x onerror="document.title='ran'">`;
  const data: SchemeData = {
    product: "Shop",
    overview: "",
    commit: "",
    parts: [
      { name: "pages", kind: "frontend", responsibilities: "Shows the shop.", citations: [], routes: [], endpoints: [] },
      { name: evil, kind: "backend", responsibilities: "Answers.", citations: [], routes: [], endpoints: [] },
    ],
    connections: [{ from: "pages", to: evil, how: "Fetches the items.", endpoints: [] }],
    entryPoints: [],
    entities: [],
    limitations: [],
    features: [],
    uncovered: [],
  };
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent(renderSchemePage(data));
    await page.locator("#expand").click();
    const seen = await page.evaluate(() => ({
      handlers: [...document.querySelectorAll("*")].filter((el) => [...el.attributes].some((a) => a.name.startsWith("on"))).length,
      images: document.querySelectorAll("img").length,
      edges: [...document.querySelectorAll<SVGElement>(".edge")].map((edge) => [edge.dataset.a, edge.dataset.b]),
      title: document.title,
    }));
    assert.deepEqual(seen, { handlers: 0, images: 0, edges: [["part:pages", `part:${evil}`]], title: "Scheme: Shop" });
  } finally {
    await browser.close();
  }
});

const part = (name: string, kind: string) => ({ name, kind, responsibilities: "", citations: [], routes: [], endpoints: [] });
const shop: SchemeData = {
  product: "Shop",
  overview: "",
  commit: "",
  parts: [part("pages", "frontend"), part("api", "backend"), part("db", "datastore")],
  connections: [{ from: "pages", to: "api", how: "", endpoints: [] }, { from: "api", to: "db", how: "", endpoints: [] }],
  entryPoints: [],
  entities: [],
  limitations: [],
  features: [],
  uncovered: [],
};

test("the scheme page is a board: the diagram opens fitted to the window and larger than drawn where there is room, a scroll zooms it about the pointer, a drag moves it and opens nothing, Fit brings the whole back", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    await page.setContent(renderSchemePage(shop));
    const seen = () => page.evaluate(() => {
      const svg = document.querySelector<SVGSVGElement>("#diagram svg")!;
      const r = svg.getBoundingClientRect(), b = document.querySelector("#board")!.getBoundingClientRect(), t = document.querySelector('g.node[data-id="tier:frontend"]')?.getBoundingClientRect();
      return {
        scale: r.width / svg.viewBox.baseVal.width,
        at: [r.x, r.y],
        inside: r.left >= b.left && r.right <= b.right && r.top >= b.top && r.bottom <= b.bottom,
        tier: t === undefined ? undefined : { x: t.x, y: t.y, w: t.width, h: t.height },
        parts: document.querySelectorAll('g.node[data-id^="part:"]').length,
        zoom: document.querySelector("#zoom")!.textContent,
      };
    });
    const settled = async (ok: (s: Awaited<ReturnType<typeof seen>>) => boolean) => {
      for (let i = 0; i < 100 && !ok(await seen()); i++) await sleep(20);
      return await seen();
    };
    const fitted = await seen();
    assert.ok(fitted.scale > 1 && fitted.inside, `fitted and larger than drawn: ${JSON.stringify(fitted)}`);
    assert.equal(fitted.zoom, `${Math.round(fitted.scale * 100)}%`);

    // A scroll up zooms in, and what was under the pointer stays under it.
    const t = fitted.tier!;
    const pointer = { x: t.x + t.w * 0.25, y: t.y + t.h * 0.5 };
    await page.mouse.move(pointer.x, pointer.y);
    await page.mouse.wheel(0, -200);
    const zoomed = await settled((s) => s.scale > fitted.scale);
    assert.ok(zoomed.scale > fitted.scale, `zoomed in: ${zoomed.scale} from ${fitted.scale}`);
    assert.ok(Math.abs((pointer.x - zoomed.tier!.x) / zoomed.tier!.w - 0.25) < 0.01 && Math.abs((pointer.y - zoomed.tier!.y) / zoomed.tier!.h - 0.5) < 0.01, `the point under the pointer stayed: ${JSON.stringify(zoomed.tier)}`);

    // A drag that starts and ends on a tier moves the board and opens nothing; the next click is a click again.
    await page.mouse.down();
    await page.mouse.move(pointer.x + 120, pointer.y + 60, { steps: 6 });
    await page.mouse.up();
    const moved = await seen();
    assert.deepEqual([Math.round(moved.at[0]! - zoomed.at[0]!), Math.round(moved.at[1]! - zoomed.at[1]!), moved.parts], [120, 60, 0]);
    await page.mouse.click(pointer.x + 120, pointer.y + 60);
    assert.equal((await settled((s) => s.parts > 0)).parts, 1, "a click after the drag opens the tier");

    await page.locator("#fit").click();
    const again = await settled((s) => s.inside);
    assert.ok(again.inside, `Fit shows the whole diagram: ${JSON.stringify(again)}`);
  } finally {
    await browser.close();
  }
});

test("an open tier's way back is a button one can see: a bordered box of 24 units or more each way with a drawn chevron and a name, and a click on it closes the tier", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    await page.setContent(renderSchemePage(shop));
    await page.locator('g.node[data-id="tier:frontend"]').click();
    const back = await page.evaluate(() => {
      const g = document.querySelector<SVGGElement>('g.back[data-id="tier:frontend"]');
      const box = g?.querySelector("rect");
      const r = box?.getBBox();
      return { size: r === undefined ? [] : [r.width, r.height], border: box === null || box === undefined ? "" : getComputedStyle(box).stroke, chevron: g?.querySelector("path") !== null && g?.querySelector("path") !== undefined, name: g?.querySelector("title")?.textContent };
    });
    assert.ok(back.size.length === 2 && back.size.every((n) => n >= 24), `the button's box: ${back.size.join(" by ")}`);
    assert.notEqual(back.border, "none");
    assert.deepEqual([back.chevron, back.name], [true, "Collapse"]);
    await page.locator('g.back[data-id="tier:frontend"]').click();
    assert.equal(await page.evaluate(() => document.querySelectorAll('g.node[data-id^="part:"]').length), 0);
  } finally {
    await browser.close();
  }
});
