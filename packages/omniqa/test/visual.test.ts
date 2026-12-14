import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parseTestArgs, runParts } from "../src/commands/test.ts";
import { changeReason, lineDiff, readVisualFiles, runStamp, runVisual, startPageCovers, tryVisual, visualDir, writeVisual, type VisualRunFile } from "../src/visual.ts";
import { TOKEN_PLACEHOLDER, visualReportHtml } from "../src/visual-report.ts";
import { decodePng, encodePng } from "@omniqa/web";
import { fakeModelServer, type FakeModelServer } from "./helpers.ts";

// A shop of two pages, laid out at a phone's width on a phone; the products page grows a badge when `badge` is set.
const HEAD = '<!doctype html><meta name="viewport" content="width=device-width">';
let badge = false;
/** Each load of /counter shows the other of two counts. */
let counter = 0;
let server: Server;
let base: string;
/** The models of every project here: the visual judge's verdicts are scripted where a page changed. */
let fake: FakeModelServer;
const PAGES: Record<string, () => string> = {
  "/": () => `${HEAD}<style>body{margin:0;font:16px sans-serif}</style><div style="height:900px"><h1 style="margin:0;padding:20px">Shop</h1></div>`,
  "/gated": () => `${HEAD}<style>body{margin:0;font:16px sans-serif}</style><div style="height:2000px;background:#eef"></div>
<div class="consent" style="position:fixed;left:0;right:0;bottom:0;height:120px;background:#fff">We use cookies. <button id="accept" onclick="this.parentElement.remove()">Accept all</button></div>
<div id="gate" role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#000;color:#fff">Are you over 18? <button onclick="document.getElementById('gate').remove()">Yes</button> <button>No</button></div>`,
  "/home": () => `${HEAD}<style>body{margin:0;font:16px sans-serif}</style><div style="height:2000px"></div>
<header style="position:fixed;top:0;left:0;right:0;height:56px;background:#fff">Free shipping on every order <a href="/">Shop</a> <button aria-label="Menu">≡</button></header>
<nav style="position:fixed;left:0;right:0;bottom:0;height:56px;background:#fff"><a href="/">Home</a> <a href="/products">Products</a> <a href="/cart">Cart</a></nav>
<button aria-label="Chat" style="position:fixed;right:16px;bottom:80px;width:56px;height:56px">…</button>`,
  "/counter": () => `${HEAD}<style>body{margin:0;font:48px sans-serif}</style><p style="margin:0;padding:200px 40px"><span class="count" style="display:inline-block;width:300px">${counter++ % 2 === 0 ? "111,111" : "888,888"}</span> visitors</p><div style="height:800px"></div>`,
  "/products": () => `${HEAD}<style>body{margin:0}</style><div style="height:1200px;background:#36c;position:relative">${badge ? '<div style="position:absolute;left:300px;top:500px;width:120px;height:60px;background:#fc3"></div>' : ""}</div>`,
};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    // A sitemap as many sites serve one: with a stylesheet that draws it as a page in a browser that opens it.
    if (path === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="/sitemap.xsl"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${base}/</loc></url><url><loc>${base}/products</loc></url></urlset>`);
      return;
    }
    if (path === "/sitemap.xsl") {
      res.writeHead(200, { "content-type": "text/xsl" });
      res.end('<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform" xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.9"><xsl:template match="/"><html><body><xsl:for-each select="//s:url"><a href="{s:loc}"><xsl:value-of select="s:loc"/></a></xsl:for-each></body></html></xsl:template></xsl:stylesheet>');
      return;
    }
    const page = PAGES[path];
    res.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html" });
    res.end(page === undefined ? "not found" : page());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fake = await fakeModelServer();
});
after(async () => {
  server?.close();
  await fake?.close();
});

async function project(o: { hooks?: string } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-visual-"));
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, "package.json"), '{ "name": "shop-tests", "private": true, "type": "module" }\n');
  await writeFile(join(dir, "omniqa.config.ts"), `export default { models: { default: { provider: "openai-compatible", model: "fake", baseUrl: ${JSON.stringify(fake.url)}, apiKeyEnv: "FAKE_MODEL_KEY" } }, projects: [{ name: "desktop", viewport: { width: 800, height: 600 } }, { name: "phone", device: "iPhone 15" }, { name: "ios", platform: "ios", app: "com.example.shop" }], scope: { visual: true } };\n`);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: "${base}" }\n`);
  await writeFile(join(dir, ".omniqa", "visual-pages.yaml"), "sitemap: true\n");
  if (o.hooks !== undefined) await writeFile(join(dir, ".omniqa", "visual-hooks.ts"), o.hooks);
  return dir;
}

async function run(dir: string, projects = ["desktop"]): Promise<{ code: number; lines: string[]; states: string[]; file: VisualRunFile; runDir: string }> {
  const lines: string[] = [];
  const states: string[] = [];
  const { code } = await runVisual({ cwd: dir, env: { FAKE_MODEL_KEY: "fake" }, projects, out: (line) => lines.push(...stripVTControlCharacters(line).split("\n")), status: (line) => states.push(line) });
  const runs = join(visualDir(dir, "staging", projects[0] as string), "runs");
  const runDir = join(runs, readdirSync(runs).toSorted().at(-1) as string);
  return { code, lines, states, file: JSON.parse(readFileSync(join(runDir, "results.json"), "utf8")) as VisualRunFile, runDir };
}
const statuses = (file: VisualRunFile): string[] => file.results.map((r) => `${r.status} ${r.slug}`);

test("a visual run takes each page's baseline first, passes it unchanged, fails a change with its pictures and report row, and keeps a week of runs", { timeout: 240_000 }, async () => {
  badge = false;
  const dir = await project();
  const home = new URL(base).host;
  const first = await run(dir);
  assert.equal(first.code, 0, first.lines.join("\n"));
  assert.deepEqual(statuses(first.file), [`NEW ${home}`, "NEW products"]);
  const baseline = join(visualDir(dir, "staging", "desktop"), "baseline");
  assert.deepEqual(readdirSync(baseline).toSorted(), [`${home}.png`, "products.png"]);
  assert.ok(!first.lines.some((l) => /^ {4}\+/.test(l)) && first.lines.some((l) => /^ {4}2 pages checked in [\d.]+ s: 0 passed · 2 new$/.test(l)), `a new page is only counted: ${first.lines.join("\n")}`);
  assert.deepEqual(first.states.map((s) => s.split(" · ")[0]), ["desktop: 0 of 2 pages checked", "desktop: 1 of 2 pages checked", "desktop: 2 of 2 pages checked"], "the line under them counts the pages as they are checked");
  assert.deepEqual(first.states.map((s) => s.split(" · ")[1]).slice(1).toSorted(), ["/", "/products"], `and names the page just checked: ${first.states.join(" | ")}`);
  assert.ok(readFileSync(join(first.runDir, "report.html"), "utf8").includes("New baselines"));

  const second = await run(dir);
  assert.equal(second.code, 0, second.lines.join("\n"));
  assert.deepEqual(statuses(second.file), [`PASS ${home}`, "PASS products"]);
  assert.deepEqual(second.file.results.map((r) => r.reason), ["Exact Pixel Match", "Exact Pixel Match"]);

  // A baseline of the same pixels in other bytes, as another encoder writes them: the page is compared by its pixels, and passes.
  const products = join(baseline, "products.png");
  const rewritten = encodePng(decodePng(readFileSync(products)));
  assert.ok(!rewritten.equals(readFileSync(products)));
  await writeFile(products, rewritten);
  const samePixels = await run(dir);
  assert.deepEqual(samePixels.file.results.map((r) => `${r.status} ${r.reason}`), ["PASS Exact Pixel Match", "PASS Exact Pixel Match"]);
  assert.ok(readFileSync(products).equals(rewritten), "a run never writes over a baseline");

  badge = true;
  // The badge sits 500 px down the 1,200 px page and 300 px into its 800: the judge's box on its 0-1000 scale.
  const verdict = { thought_process: "A yellow block covers part of the blue panel.", status: "FAIL", reason: "The middle of the products panel turned yellow.", evidence: "Image 1: plain blue. Image 2: a yellow block.", present_in_baseline: true, present_in_new: true, defect_region: 1, box: { ymin: 417, xmin: 375, ymax: 467, xmax: 525 }, other_changes: [] };
  fake.script("visual", [verdict, verdict]);
  const asked = fake.calls.length;
  const third = await run(dir);
  assert.equal(third.code, 1, "a changed page fails the run");
  assert.deepEqual(statuses(third.file), [`PASS ${home}`, "FAIL products"]);
  assert.deepEqual(fake.calls.slice(asked), ["visual"], "the judge is asked about the changed page only; it named the one region, so no notes are asked");
  const reason = third.file.results[1]?.reason ?? "";
  assert.equal(reason, "The middle of the products panel turned yellow.");
  assert.equal(third.file.results[1]?.modelVersion, "fake");
  assert.equal(third.file.results[1]?.aiProvider, "primary");
  for (const f of ["products.png", "products.new.jpg", "products.baseline.jpg"]) assert.ok(existsSync(join(third.runDir, f)), `${f} in the run's folder`);
  const report = readFileSync(join(third.runDir, "report.html"), "utf8");
  assert.ok(report.includes(reason) && report.includes('data-accept-slug="products"') && report.includes("products.new.jpg"), "the report's row: its reason, Accept and the highlighted picture");
  assert.ok(third.lines.some((l) => /^ {4}✘ {2}\/products/.test(l)) && third.lines.some((l) => l.trim() === reason), third.lines.join("\n"));
  assert.ok(!third.lines.some((l) => /^ {4}✓/.test(l)) && third.lines.some((l) => /^ {4}2 pages checked in [\d.]+ s: 1 passed · 1 failed$/.test(l)), `a failed page prints, a passed one is counted: ${third.lines.join("\n")}`);
  assert.ok(third.lines.some((l) => /^ {2}Pages {3}1 passed · 1 failed$/.test(l)), third.lines.join("\n"));

  const old = join(visualDir(dir, "staging", "desktop"), "runs", runStamp(new Date(Date.now() - 8 * 24 * 3600 * 1000)));
  await mkdir(old);
  const fourth = await run(dir);
  assert.equal(fourth.code, 1);
  assert.ok(!existsSync(old), "a run older than a week is removed");
  assert.ok(!existsSync(join(third.runDir, "products.png")) && existsSync(join(third.runDir, "products.new.jpg")), "an older run's capture of a page captured again goes; its pictures stay");
  assert.ok(existsSync(join(fourth.runDir, "products.png")));

  fake.fail(402);
  const fifth = await run(dir);
  fake.fail(undefined);
  assert.equal(fifth.code, 0, "a page no model could judge is skipped, not failed");
  assert.match(`${fifth.file.results[1]?.status} ${fifth.file.results[1]?.reason}`, /^SKIP AI API Error: No verdict model answered: /);
});

test("a phone project captures at its device's scale; --project narrows the run; a project that is no web page on Chrome is left out", { timeout: 120_000 }, async () => {
  badge = false;
  const dir = await project();
  const phone = await run(dir, ["phone"]);
  assert.equal(phone.code, 0, phone.lines.join("\n"));
  assert.deepEqual(readdirSync(join(dir, ".omniqa", "visual", "staging")), ["phone"], "only the project named");
  const png = readFileSync(join(visualDir(dir, "staging", "phone"), "baseline", "products.png"));
  assert.equal(png.readUInt32BE(16), 393 * 3, "the iPhone's 393 CSS px at 3 device pixels each");
  const told: string[] = [];
  const quiet = { env: {}, out: () => undefined, err: (line: string) => void told.push(line) };
  assert.deepEqual(await runVisual({ cwd: dir, projects: ["ios"], ...quiet }), { code: 1, runs: [], refused: "none of the run's projects is a web project on Chrome, where visual tests run" }, "nothing to capture on a native app's project");
  assert.deepEqual(told, ["project ios is left out: visual tests capture web pages, not a native app", "none of the run's projects is a web project on Chrome, where visual tests run"], "the run's own lines go where it is told");
  assert.deepEqual(await runVisual({ cwd: dir, projects: ["tablet"], ...quiet }), { code: 1, runs: [], refused: 'unknown project "tablet"; omniqa.config.ts has desktop, phone, ios' });
  // A run that names no project takes the devices of the pages file: the phone alone here. A name the config does not have is refused.
  await rm(join(dir, ".omniqa", "visual"), { recursive: true, force: true });
  await writeFile(join(dir, ".omniqa", "visual-pages.yaml"), "sitemap: true\ndevices: [phone]\n");
  assert.equal((await runVisual({ cwd: dir, env: { FAKE_MODEL_KEY: "fake" }, projects: [], out: () => undefined, err: () => undefined })).code, 0);
  assert.deepEqual(readdirSync(join(dir, ".omniqa", "visual", "staging")), ["phone"], "the devices of the pages file, and no other project");
  await writeFile(join(dir, ".omniqa", "visual-pages.yaml"), "sitemap: true\ndevices: [tablet, phone]\n");
  assert.deepEqual(await runVisual({ cwd: dir, projects: [], ...quiet }), { code: 1, runs: [], refused: '.omniqa/visual-pages.yaml: devices names "tablet", and omniqa.config.ts has desktop, phone, ios' });
});

test("a stopped run closes its browser, takes no further page and keeps no report", { timeout: 120_000 }, async () => {
  const dir = await project();
  const stop = new AbortController();
  const result = await runVisual({ cwd: dir, env: {}, projects: ["desktop"], out: () => undefined, signal: stop.signal, status: (line) => {
    if (line.startsWith("desktop: 1 of")) stop.abort();
  } });
  assert.deepEqual(result, { code: 1, runs: [] });
  assert.deepEqual(readdirSync(join(visualDir(dir, "staging", "desktop"), "runs")), [], "the stopped run's folder is gone");
});

test("the product's hooks file runs with the page's project and url; a hooks file that exports something else stops the run", { timeout: 120_000 }, async () => {
  const dir = await project({ hooks: 'export default { async afterLoad(_page: unknown, ctx: { project: string; url: string; skip(reason: string): never }) { if (ctx.url.endsWith("/products")) ctx.skip(`closed by hand on ${ctx.project}`); } };\n' });
  const hooked = await run(dir);
  assert.deepEqual(hooked.file.results.map((r) => `${r.status} ${r.reason}`), ["NEW Baseline Created", "SKIP Capture Error: closed by hand on desktop"]);
  await writeFile(join(dir, ".omniqa", "visual-hooks.ts"), "export default 42;\n");
  const quiet = { env: {}, projects: ["desktop"], out: () => undefined, err: () => undefined };
  assert.match((await runVisual({ cwd: dir, ...quiet })).refused ?? "", /^\.omniqa\/visual-hooks\.ts must export default \{ afterLoad, beforeShot \}/);
  await rm(join(dir, ".omniqa", "visual-pages.yaml"));
  assert.deepEqual(await runVisual({ cwd: dir, ...quiet }), { code: 1, runs: [], refused: "there is no .omniqa/visual-pages.yaml to name the pages: omniqa add visual writes it" }, "no pages file");
});

test("a run captures the pages on the clock of the pages file's timezone, whichever machine runs it, as serve's runs do", { timeout: 120_000 }, async () => {
  // The hook says the page's offset from UTC in 2026 as the reason of a skip: Asia/Kathmandu is UTC+5:45 all year.
  const dir = await project({ hooks: "export default { async afterLoad(page: { evaluate(fn: () => number): Promise<number> }, ctx: { skip(reason: string): never }) { ctx.skip(`UTC+${-(await page.evaluate(() => new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset())) / 60}`); } };\n" });
  await writeFile(join(dir, ".omniqa", "visual-pages.yaml"), "sitemap: true\ntimezone: Asia/Kathmandu\n");
  assert.deepEqual((await run(dir)).file.results.map((r) => r.reason), ["Capture Error: UTC+5.75", "Capture Error: UTC+5.75"]);
});

const px = (width: number, height: number) => ({ width, height, channels: 4, data: new Uint8Array(0) });
const scope = (o: { e2e?: boolean; api?: boolean; visual?: boolean }) => ({ e2e: true, api: false, visual: false, ...o });

test("a changed page's reason counts the boxed regions and says how its height moved, in CSS pixels", () => {
  assert.equal(changeReason(px(800, 1000), px(800, 1000), 1, 2), "Visual change detected in 2 region(s) — see highlighted region(s).");
  assert.equal(changeReason(px(1600, 2000), px(1600, 2480), 2, 1), "Visual change detected in 1 region(s) — see highlighted region(s). The page is 240 px taller than its baseline.");
  assert.equal(changeReason(px(800, 1000), px(800, 900), 1, 0), "Visual change detected — compare the two pictures: no part of it is large enough to box. The page is 100 px shorter than its baseline.");
  assert.equal(changeReason(px(800, 1000), px(1000, 1000), 1, 0), "Dimensions mismatch: the baseline is 800 × 1000 px and the page 1000 × 1000 px now — compare the two pictures.");
});

test("`visual` is a kind of omniqa test: named alone it is the run, beside another kind both run, and a run naming nothing takes it where the project has it", () => {
  assert.deepEqual([parseTestArgs(["dev", "visual"]).visual, parseTestArgs(["--grep", "visual"]).visual, parseTestArgs(["--grep", "visual"]).rest], [true, false, ["--grep", "visual"]]);
  const parts = (args: string[], s = scope({ visual: true })) => runParts(parseTestArgs(args), s);
  assert.deepEqual(parts(["visual"]), { tests: false, visual: true });
  assert.deepEqual(parts(["visual", "--project", "desktop"]), { tests: false, visual: true });
  assert.deepEqual(parts(["visual", "e2e"]), { tests: true, visual: true });
  assert.deepEqual(parts([]), { tests: true, visual: true });
  assert.deepEqual(parts([], scope({})), { tests: true, visual: false });
  assert.deepEqual(parts([], scope({ e2e: false, visual: true })), { tests: false, visual: true }, "a project of visual tests alone");
  assert.deepEqual(parts(["@smoke"]), { tests: true, visual: false });
  assert.deepEqual(parts(["--grep", "checkout"]), { tests: true, visual: false });
  assert.deepEqual(parts(["visual", "--ui"]), { tests: true, visual: false }, "the runner refuses the flag and says why");
});

test("the report page titles the project, escapes what a page's reason says, shows a passed page's baseline and leaves the Accept token for the server", () => {
  const html = visualReportHtml({
    project: "desktop",
    at: new Date("2026-12-05T09:30:00Z"),
    primaryLang: "en",
    results: [
      { url: "https://shop.example.com/products", slug: "products", status: "FAIL", reason: "Visual change detected in 1 region(s) — see <b>highlighted</b> region(s)." },
      { url: "https://shop.example.com/", slug: "shop.example.com", status: "PASS", reason: "Exact Pixel Match" },
      { url: "https://shop.example.com/fr/", slug: "fr", lang: "fr", status: "NEW", reason: "Baseline Created" },
      { url: "https://shop.example.com/blog", slug: "blog", status: "SKIP", reason: "Capture Error: capture failed: net::ERR_CONNECTION_REFUSED" },
    ],
  });
  assert.ok(html.includes("Desktop"), "the capitalised project");
  assert.ok(html.includes("see &lt;b&gt;highlighted&lt;/b&gt; region(s)") && !html.includes("<b>highlighted</b>"), "a reason is text, never markup");
  assert.ok(html.includes("../../baseline/shop.example.com.png?v="), "a passed page shows its baseline");
  assert.ok(html.includes(JSON.stringify(TOKEN_PLACEHOLDER)), "omniqa visual report writes its token in as it serves the page");
  assert.ok(html.includes("net::ERR_CONNECTION_REFUSED") && /français/i.test(html), "a skip's reason and the language versions' chip");
});

const HOOKS = `import type { VisualHooks } from "omniqa/test";

export default {
  async afterLoad(page, ctx) {
    await ctx.dismiss(page.getByRole("button", { name: "Yes" }));
    await ctx.dismiss("#accept");
  },
} satisfies VisualHooks;
`;

test("try_visual captures a page as a run does and says what still covers it, what a run makes of it against its baseline, and with twice where a live value differs; write_visual's hooks close the gate", { timeout: 300_000 }, async () => {
  badge = false;
  const dir = await project();
  const first = await tryVisual({ cwd: dir, env: {}, page: "/gated" });
  assert.ok(first.startsWith(`desktop on staging: ${base}/gated, 800 px wide at 1×, no .omniqa/visual-hooks.ts.\nCaptured: 800 × 2,000 px.\nNo baseline yet: a run takes this capture as the page's baseline.\n`), first);
  assert.ok(first.includes(`Once the hooks ran, still fixed over the page:
  1. the whole screen, a dialog, 100% of it: "Are you over 18? Yes No"
     found by #gate
     "Yes": page.getByRole("button", { name: "Yes" }), #gate button:nth-of-type(1)
     "No": page.getByRole("button", { name: "No" }), #gate button:nth-of-type(2)
  2. the bottom of the screen, 20% of it: "We use cookies. Accept all"
     found by div.consent
     "Accept all": page.getByRole("button", { name: "Accept all" }), #accept`), first);
  assert.equal(await writeVisual(dir, "hooks", HOOKS, async () => true), "wrote .omniqa/visual-hooks.ts (8 lines, 0 before): try_visual shows what it does");
  const closed = await tryVisual({ cwd: dir, env: {}, page: "/gated" });
  assert.match(closed, /, with \.omniqa\/visual-hooks\.ts\.\n/);
  assert.match(closed, /\nOnce the hooks ran, nothing is fixed over the page\.$/, closed);

  assert.equal((await run(dir)).code, 0);
  assert.match(await tryVisual({ cwd: dir, env: {}, page: "/products" }), /\nAgainst its baseline: within the pixel gates, so a run passes the page\.\n/);
  badge = true;
  const changed = await tryVisual({ cwd: dir, env: {}, page: `${base}/products` });
  assert.match(changed, /\nAgainst its baseline: Visual change detected in 1 region\(s\) — see highlighted region\(s\)\. A run asks the visual judge whether that is a defect\.\n {2}1\. 4\d\d px from the top, 2\d\d px from the left, \d+ × \d+ px: div, found by body > div:nth-child\(1\) > div:nth-child\(1\)\n/, changed);
  badge = false;

  const twice = await tryVisual({ cwd: dir, env: {}, page: "/counter", twice: true });
  assert.match(twice, /\nA second capture differs from the first; a value that changes on its own \(a count, a date, a price\) is masked by its selector under mask: in \.omniqa\/visual-pages\.yaml:\n {2}1\. 2\d\d px from the top, [34]\d px from the left, \d+ × \d+ px: span "888,888", found by span\.count, span$/, twice);
  assert.match(await tryVisual({ cwd: dir, env: {}, page: "/", twice: true }), /\nA second capture: the same, pixel for pixel\.$/);
  await assert.rejects(tryVisual({ cwd: dir, env: {}, page: "/", project: "ios" }), /^Error: project ios takes no visual tests: visual tests capture web pages, not a native app$/);
});

test("the start page's look at init names what still covers it on each web project, the projects that see the same on one line; nothing where a hooks file exists or the page covers nothing or does not open", { timeout: 180_000 }, async () => {
  const dir = await project();
  const start = (url: string) => writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: "${url}" }\n`);
  await start(`${base}/gated`);
  assert.deepEqual(await startPageCovers(dir, {}), ['desktop, phone: the start page still shows "Are you over 18? Yes · No" and "We use cookies. Accept all": ask omniqa chat to close them']);
  await start(`${base}/home`);
  assert.deepEqual(await startPageCovers(dir, {}), [], "a header, a tab bar of links and a chat button are no cover");
  await start("http://127.0.0.1:9/");
  assert.deepEqual(await startPageCovers(dir, {}), [], "a page that does not open");
  await start(`${base}/gated`);
  await writeFile(join(dir, ".omniqa", "visual-hooks.ts"), HOOKS);
  assert.deepEqual(await startPageCovers(dir, {}), [], "a hooks file closes what it was written for");
});

test("write_visual shows the change and writes on a yes; a pages file that does not parse is refused before the question, a hooks file that does not load after it, and the file is put back", async () => {
  const dir = await project();
  const hooksFile = join(dir, ".omniqa", "visual-hooks.ts");
  const asked: string[] = [];
  const yes = async (q: string): Promise<boolean> => {
    asked.push(q);
    return true;
  };
  await assert.rejects(writeVisual(dir, "pages", "sitemap: maybe\n", yes), /^Error: visual-pages\.yaml: sitemap must be true or false$/);
  assert.equal(asked.length, 0, "no question for a file that does not parse");
  await assert.rejects(writeVisual(dir, "hooks", HOOKS, undefined), /^Error: refused: writing \.omniqa\/visual-hooks\.ts needs your yes in omniqa chat; nothing written$/);
  await assert.rejects(writeVisual(dir, "hooks", HOOKS, async () => false), /^Error: refused: writing/);
  assert.equal(existsSync(hooksFile), false, "no yes, no file");
  await writeVisual(dir, "hooks", HOOKS, yes);
  assert.equal(asked.at(-1), `${HOOKS.trimEnd().split("\n").map((l) => `+ ${l}`).join("\n")}\nCreate .omniqa/visual-hooks.ts with this change? [y/N] `);
  const broken = HOOKS.replace("export default {", "export default { afterLoad: 1,").replace("async afterLoad", "async beforeShot");
  await assert.rejects(writeVisual(dir, "hooks", broken, yes), /^Error: refused: \.omniqa\/visual-hooks\.ts must export default \{ afterLoad, beforeShot \}, each an async function of \(page, ctx\) and either one optional; \.omniqa\/visual-hooks\.ts is as it was$/);
  assert.equal(readFileSync(hooksFile, "utf8"), HOOKS, "the file is put back");
  await assert.rejects(writeVisual(dir, "hooks", HOOKS.replace("await ctx.dismiss(\"#accept\");", "await ctx.dismiss(;"), yes), /^Error: refused: \.omniqa\/visual-hooks\.ts: .+; \.omniqa\/visual-hooks\.ts is as it was$/);
  assert.equal(readFileSync(hooksFile, "utf8"), HOOKS);
  assert.equal(await writeVisual(dir, "hooks", HOOKS, yes), ".omniqa/visual-hooks.ts already holds that text: nothing written");
  await writeVisual(dir, "pages", "sitemap: true\nmask:\n  - .count\n", yes);
  assert.equal(await readVisualFiles(dir), `.omniqa/visual-pages.yaml:\nsitemap: true\nmask:\n  - .count\n\n.omniqa/visual-hooks.ts:\n${HOOKS.trimEnd()}`);
  assert.equal(asked.at(-1), "  sitemap: true\n+ mask:\n+   - .count\nWrite .omniqa/visual-pages.yaml with this change? [y/N] ");
});

test("lineDiff prints the lines two texts do not share, a line of context around them and … for the rest", () => {
  assert.equal(lineDiff("a\nb\nc\nd\ne\nf\n", "a\nb\nC\nd\ne\nf\n"), "…\n  b\n- c\n+ C\n  d\n…");
  assert.equal(lineDiff("", "x\ny\n"), "+ x\n+ y");
  assert.equal(lineDiff("x\n", "x\ny\n"), "  x\n+ y");
});

