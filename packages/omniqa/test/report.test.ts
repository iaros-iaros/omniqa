import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser } from "@omniqa/browser";
import type { FilmFrame } from "@omniqa/web";
import { pageAddresses, readFilms, removeReport, writeReport, type ReportInput } from "../src/report.ts";
import type { FilmFile } from "../src/test.ts";

const jpeg = (name: string) => ({ data: Buffer.from(name).toString("base64"), type: "image/jpeg" as const, scale: 1 });
const calls = (n: number) => ({ type: "omniqa-calls", description: String(n) });
const failure = (message: string, retry = 0, annotations: { type: string; description?: string }[] = []) => ({ status: "failed", duration: 5800, retry, error: { message }, annotations });
const passed = (retry = 0) => ({ status: "passed", duration: 1100, retry, annotations: [] });

/** A run of the two kinds: an e2e test that passed, one that failed and one that passed on its retry; an API test that failed and one that was skipped. */
const REPORT: ReportInput["report"] = { suites: [{ specs: [
  { title: "shop-1: A guest sees the shop", file: "shop.e2e.ts", ok: true, tests: [{ projectName: "desktop", status: "expected", results: [passed()] }] },
  { title: "shop-2: A member sees the new total", file: "shop.e2e.ts", ok: false, tests: [{ projectName: "desktop", status: "unexpected", results: [failure('Error: assertion failed at step 2 ("the total is 80") on desktop: the cart shows <b>Total: 90</b>\n    at Object.assert (file:///p/node_modules/@omniqa/core/dist/agent.js:836:25)\n    at async file:///p/tests/shop.e2e.ts:9:3', 0, [calls(3)])] }] },
  { title: "shop-3: A guest opens the cart", file: "shop.e2e.ts", ok: true, tests: [{ projectName: "desktop", status: "flaky", results: [failure("Error: first load"), passed(1)] }] },
  { title: "shop-api-1: A guest GET /api/me is let in", file: "api/shop-api.api.ts", ok: false, tests: [{ projectName: "desktop", status: "unexpected", results: [failure("Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 401")] }] },
  { title: "shop-api-2: A buyer places an order", file: "api/shop-api.api.ts", ok: true, tests: [{ projectName: "desktop", status: "skipped", results: [{ status: "skipped", duration: 0, retry: 0, annotations: [{ type: "skip", description: "planned for the dev tier alone: not run on production, a production-tier environment" }] }] }] },
] }] };

/** A picture the fake drawer wrote, as the data: URL a page in one file carries. */
const url = (text: string, type = "image/webp"): string => `data:${type};base64,${Buffer.from(text).toString("base64")}`;
const film = (over: Partial<FilmFile>): FilmFile => ({ file: "shop.e2e.ts", title: "", project: "desktop", retry: 0, repeat: 0, steps: [], frames: [], console: [], network: [], requests: [], ...over });
const FILMS: FilmFile[] = [
  film({
    title: "shop-2: A member sees the new total",
    steps: [{ n: 1, kind: "do", sentence: "add the Widget to the cart", how: "planned", calls: 2, ms: 3000, ok: true }, { n: 2, kind: "assert", sentence: "the total is 80", how: "", calls: 1, ms: 1100, ok: false, reason: "the cart shows <b>Total: 90</b>" }],
    frames: [{ step: 1, caption: 'Click "Add to cart"', point: { x: 10, y: 20 }, picture: jpeg("one") }, { step: 1, caption: "Go to /cart" }, { step: 2, caption: "✗ The cart shows <b>Total: 90</b>", picture: jpeg("three"), failed: true }],
    console: [{ type: "error", text: "Uncaught <script>" }],
    network: [{ method: "GET", url: "/api/cart", status: 200 }, { method: "POST", url: "/api/cart/coupon", failure: "net::ERR_FAILED" }],
  }),
  film({ title: "shop-3: A guest opens the cart", frames: [{ caption: "✗ first load", picture: jpeg("left"), failed: true }] }),
  film({ file: "api/shop-api.api.ts", title: "shop-api-1: A guest GET /api/me is let in", requests: [{ method: "GET", path: "/api/items", status: 200 }, { method: "GET", path: "/api/me", status: 401 }] }),
];

/** A drawer that draws nothing: each still says the two lines it was asked to draw. */
const draw = async (frames: FilmFrame[]) => ({ stills: frames.map((f) => Buffer.from(`${f.line1} | ${f.line2}${f.failed === true ? " | red" : ""}${f.point === undefined ? "" : ` | at ${f.point.x},${f.point.y}`}`)), animation: Buffer.from("RIFF"), width: 960, height: 608, animationWidth: 960 });
const input = (over: Partial<ReportInput> = {}): ReportInput => ({ report: REPORT, films: FILMS, name: "Shop", environment: "staging", at: new Date("2026-11-28T11:52:00Z"), ms: 14_300, testDir: "tests", draw, ...over });
/** What a report holds, beside the file that keeps it out of git. */
const written = async (dir: string): Promise<string[]> => (await readdir(dir, { recursive: true })).filter((name) => name !== ".gitignore").toSorted();

test("writeReport writes a page over the kinds of test and a page per kind the run had; a failed e2e test is a row that opens into its steps, its frames drawn and played, and their animation to download, with a full screen view of them; a test that passed on a retry has the attempt that failed; the others are a list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  assert.deepEqual(await writeReport(dir, input()), { page: join(dir, "index.html"), oneFiles: [] });
  assert.deepEqual(await written(dir), ["api.html", "e2e", "e2e.html", "e2e/01-shop-2-a-member-sees-the-new-total", "e2e/01-shop-2-a-member-sees-the-new-total/01.webp", "e2e/01-shop-2-a-member-sees-the-new-total/02.webp", "e2e/01-shop-2-a-member-sees-the-new-total/03.webp", "e2e/01-shop-2-a-member-sees-the-new-total/steps.webp", "e2e/02-shop-3-a-guest-opens-the-cart", "e2e/02-shop-3-a-guest-opens-the-cart/01.webp", "index.html"], "an animation of one frame is not written");
  // What a frame is drawn with: its step's sentence, its action, where it lands; the page as a test ended outside its steps has the test's title.
  const still = (name: string) => readFile(join(dir, "e2e", name), "utf8");
  assert.equal(await still("01-shop-2-a-member-sees-the-new-total/01.webp"), '1. Add the Widget to the cart | Click "Add to cart" | at 10,20');
  assert.equal(await still("01-shop-2-a-member-sees-the-new-total/03.webp"), "2. The total is 80 | ✗ The cart shows <b>Total: 90</b> | red");
  assert.equal(await still("02-shop-3-a-guest-opens-the-cart/01.webp"), "shop-3: A guest opens the cart | ✗ first load | red");

  const main = await readFile(join(dir, "index.html"), "utf8");
  assert.match(main, /<span class="eyebrow">Test run<\/span><h1>Shop<\/h1><span class="stamp">desktop on staging · 2026-11-28 11:52 UTC · 1 passed · 2 failed · 1 flaky · 1 skipped<\/span>/);
  assert.match(main, /<a class="panel kind" href="e2e\.html">.*?End-to-end.*?3 tests →.*?1 passed · 1 failed · 1 flaky.*?<li>.*?shop-2: A member sees the new total<\/span><\/li><\/ul><\/a>/);
  assert.match(main, /<a class="panel kind" href="api\.html">.*?API.*?0 passed · 1 failed · 1 skipped.*?shop-api-1: A guest GET \/api\/me is let in/);

  const e2e = await readFile(join(dir, "e2e.html"), "utf8");
  assert.match(e2e, /<a class="back" href="index\.html">← Back<\/a>/);
  assert.match(e2e, /<h2 class="part">Failed<span class="n">1<\/span><\/h2>\n<details class="panel test" id="t2">\n<summary><h3>.*?shop-2: A member sees the new total<\/h3><span class="meta"><b>tests\/shop\.e2e\.ts<\/b><\/span>.*?<\/summary>\n<div class="error">/, "a failed test is a row with its title and where it is; what it opens into follows");
  assert.doesNotMatch(e2e, /<details class="panel test"[^>]* open/, "no test is open before it is clicked");
  assert.match(e2e, /<div class="error"><pre>assertion failed at step 2 \(&quot;the total is 80&quot;\) on desktop: the cart shows &lt;b&gt;Total: 90&lt;\/b&gt;<\/pre><pre class="at mono">at async tests\/shop\.e2e\.ts:9:3<\/pre><\/div>/, "the error with its markup as text, and of its stack the line in the project's test file");
  assert.match(e2e, /<span class="say">Add the Widget to the cart<\/span><span class="cost">planned · 2 model calls · 3\.0 s<\/span>.*?<button class="act" data-frame="0">Click &quot;Add to cart&quot;<\/button><button class="act" data-frame="1">Go to \/cart<\/button>/, "a step in the test's words, how it was done, and a button for each action's frame");
  assert.match(e2e, /<li class="failed">.*?The total is 80<span class="tag">assert<\/span><\/span><span class="cost">1 model call · 1\.1 s<\/span><\/div>\n?<p class="why">The cart shows &lt;b&gt;Total: 90&lt;\/b&gt;<\/p>.*?<button class="act failed" data-frame="2">The page when it failed<\/button>/s);
  assert.match(e2e, /<img alt="[^"]+" src="e2e\/01-shop-2-a-member-sees-the-new-total\/01\.webp" loading="lazy">/, "a picture is loaded when its test is opened, from the first frame, which plays");
  assert.match(e2e, /<div class="controls"><button class="play" aria-pressed="true">▶ Play<\/button><button class="prev" aria-label="The frame before">‹<\/button><button class="next" aria-label="The next frame">›<\/button><span class="count">3 frames<\/span><button class="full">.*?Full screen<\/button><a href="e2e\/01-shop-2-a-member-sees-the-new-total\/steps\.webp" download>steps\.webp<\/a><\/div>/);
  assert.match(e2e, /<dialog class="big"><form method="dialog"><button class="shut" aria-label="Close full screen">✕<\/button><\/form><\/dialog>/, "the full screen view the pictures of the page open in, with its button to close it");
  assert.match(e2e, /data-frames="\[&quot;e2e\/01-shop-2-a-member-sees-the-new-total\/01\.webp&quot;,&quot;e2e\/01-shop-2-a-member-sees-the-new-total\/02\.webp&quot;,&quot;e2e\/01-shop-2-a-member-sees-the-new-total\/03\.webp&quot;\]"/);
  assert.match(e2e, /Console<span class="tally muted">1 line<\/span>.*?Uncaught &lt;script&gt;/s);
  assert.match(e2e, /Network<span class="tally muted">2 requests, 1 refused or failed<\/span>.*?\/api\/cart\/coupon \(net::ERR_FAILED\)/s);
  assert.match(e2e, /Run it again:<code>omniqa test tests\/shop\.e2e\.ts --grep &quot;shop-2: &quot; --env staging --headed<\/code>/);
  assert.match(e2e, /<h2 class="part">Flaky<span class="n">1 · passed on a retry<\/span><\/h2>\n<details class="panel test" id="t3">.*?passed on attempt 2; this is the attempt that failed.*?<img alt="[^"]+" src="e2e\/02-shop-3-a-guest-opens-the-cart\/01\.webp" loading="lazy">/s);
  assert.match(e2e.slice(e2e.indexOf('id="t3"')), /<div class="controls"><button class="full">.*?Full screen<\/button><\/div>/, "one frame is a picture: nothing to step through, and the full screen view of it");
  assert.doesNotMatch(e2e.slice(e2e.indexOf('id="t3"')), /class="play"|class="prev"|steps\.webp/);
  assert.match(e2e, /<h2 class="part">The rest<span class="n">1<\/span><\/h2>.*?<div class="file mono">shop\.e2e\.ts<\/div>.*?shop-1: A guest sees the shop/s);

  const api = await readFile(join(dir, "api.html"), "utf8");
  assert.match(api, /Requests<span class="tally muted">2 requests the test sent<\/span>.*?<span class="s ">200<\/span><span class="m">GET<\/span><span>\/api\/items<\/span>.*?<span class="s bad">401<\/span><span class="m">GET<\/span><span>\/api\/me<\/span>/s);
  assert.match(api, /Run it again:<code>omniqa test tests\/api\/shop-api\.api\.ts --grep &quot;shop-api-1: &quot; --env staging<\/code>/, "no browser to put on screen");
  assert.match(api, /shop-api-2: A buyer places an order<div class="why">planned for the dev tier alone: not run on production, a production-tier environment<\/div>/);
  assert.doesNotMatch(api, /<img|Console|Network|<dialog|class="full"/, "an API test has no screen");
  assert.match(api, /<details class="panel test" id="t1">\n<summary><h3>.*?shop-api-1: A guest GET \/api\/me is let in<\/h3>/);

  // A kind in which nothing failed names no test on the main page, and its own page lists its tests under one heading.
  const calm = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  await writeReport(calm, input({ report: { suites: [{ specs: [{ title: "shop-api-3: A guest lists the items", file: "api/shop-api.api.ts", ok: true, tests: [{ projectName: "desktop", status: "expected", results: [passed()] }] }] }] }, films: [] }));
  assert.match(await readFile(join(calm, "index.html"), "utf8"), /<a class="panel kind" href="api\.html">.*?API.*?1 test →.*?1 passed<\/div><\/a>/);
  assert.match(await readFile(join(calm, "api.html"), "utf8"), /<h2 class="part">Tests<span class="n">1<\/span><\/h2>.*?shop-api-3: A guest lists the items/s);
});

test("without a browser to draw in the frames are written as they were taken, with no animation, and the page says what would draw them; they play all the same; a run's first thirty failed tests get pictures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  const plain = input();
  delete plain.draw;
  await writeReport(dir, plain);
  assert.deepEqual((await written(dir)).filter((f) => f.startsWith("e2e/01-")), ["e2e/01-shop-2-a-member-sees-the-new-total", "e2e/01-shop-2-a-member-sees-the-new-total/01.jpg", "e2e/01-shop-2-a-member-sees-the-new-total/03.jpg"], "the frame without a picture has no file");
  assert.equal(await readFile(join(dir, "e2e", "01-shop-2-a-member-sees-the-new-total", "03.jpg"), "utf8"), "three");
  const e2e = await readFile(join(dir, "e2e.html"), "utf8");
  assert.match(e2e, /<p class="note">These frames are as they were taken\. OmniQA&#39;s own Chrome draws the pointer and the captions on them and makes their animation: omniqa install\.<\/p>/);
  assert.doesNotMatch(e2e, /steps\.webp/);
  assert.match(e2e, /<img alt="[^"]+" src="e2e\/01-shop-2-a-member-sees-the-new-total\/01\.jpg" loading="lazy">/, "the page starts on the first frame, which plays");
  assert.match(e2e, /<button class="play" aria-pressed="true">▶ Play<\/button>.*?<span class="count">2 frames<\/span><button class="full">/, "frames as they were taken play, and open in full screen too");
  assert.match(e2e, /<button class="act" data-frame="0">Click &quot;Add to cart&quot;<\/button><span class="act">Go to \/cart<\/span>/, "an action whose frame has no picture is said, and is no button");

  // A drawer that fails leaves the frames as they were taken, and says why.
  const failing = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  await writeReport(failing, input({ draw: async () => Promise.reject(new Error("the page crashed\nmore")) }));
  assert.match(await readFile(join(failing, "e2e.html"), "utf8"), /These frames are as they were taken: they could not be drawn \(the page crashed\)\./);

  // Thirty-two failed tests: the first thirty have pictures.
  const many = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  const titles = Array.from({ length: 32 }, (_, i) => `many-${i + 1}: fails`);
  await writeReport(many, input({
    report: { suites: [{ specs: titles.map((title) => ({ title, file: "many.e2e.ts", ok: false, tests: [{ projectName: "desktop", status: "unexpected", results: [failure("Error: no")] }] })) }] },
    films: titles.map((title) => film({ file: "many.e2e.ts", title, frames: [{ caption: "✗ no", picture: jpeg("x"), failed: true }] })),
  }));
  assert.equal((await readdir(join(many, "e2e"))).length, 30);
  assert.equal((await readFile(join(many, "e2e.html"), "utf8")).match(/Pictures are drawn for the first 30 failed tests of a run\./g)?.length, 2);
});

test("with oneFile each kind's page is also written as one file: its pictures in it as data: URLs, no animation, no link to another page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  assert.deepEqual((await writeReport(dir, input({ oneFile: "omniqa-prod" }))).oneFiles, ["omniqa-prod-e2e-report.html", "omniqa-prod-api-report.html"]);
  assert.deepEqual((await written(dir)).filter((f) => !f.startsWith("e2e/")), ["api.html", "e2e", "e2e.html", "index.html", "omniqa-prod-api-report.html", "omniqa-prod-e2e-report.html"]);
  const one = await readFile(join(dir, "omniqa-prod-e2e-report.html"), "utf8");
  const frames = ['1. Add the Widget to the cart | Click "Add to cart" | at 10,20', "1. Add the Widget to the cart | Go to /cart", "2. The total is 80 | ✗ The cart shows <b>Total: 90</b> | red"].map((f) => url(f));
  assert.ok(one.includes(` data-frames="${JSON.stringify(frames).replaceAll('"', "&quot;")}"`), "every frame of the film in the page");
  assert.ok(one.includes(`<img alt="The steps of the test, a frame an action" src="${frames[0]}" loading="lazy">`), "the film starts on its first frame, which plays");
  assert.ok(one.includes(`src="${url("shop-3: A guest opens the cart | ✗ first load | red")}"`), "a lone picture too");
  assert.match(one, /<button class="play" aria-pressed="true">▶ Play<\/button>/, "the frames play without the animation file");
  assert.doesNotMatch(one, /steps\.webp|class="back"|(?:src|href)="(?!data:|#)/, "nothing it links to is beside it");
  // The page is the folder's own but for the back link and the pictures.
  const folder = await readFile(join(dir, "e2e.html"), "utf8");
  assert.equal(one.replace(/data:image\/webp;base64,[\w+/=]+/g, "picture"), folder.replace('<a class="back" href="index.html">← Back</a>\n', "").replace(/(?<=data-frames="\[|,|src=")(?:&quot;)?e2e\/[\w./-]+?\.webp/g, (m) => (m.startsWith("&quot;") ? "&quot;picture" : "picture")).replace(/<a href="[^"]+" download>steps\.webp<\/a>/, ""));
  assert.equal(await readFile(join(dir, "omniqa-prod-api-report.html"), "utf8"), (await readFile(join(dir, "api.html"), "utf8")).replace('<a class="back" href="index.html">← Back</a>\n', ""));
  // Frames as they were taken keep their type.
  const plain = input({ oneFile: "omniqa-dev" });
  delete plain.draw;
  const taken = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  await writeReport(taken, plain);
  assert.ok((await readFile(join(taken, "omniqa-dev-e2e-report.html"), "utf8")).includes(`data-frames="[&quot;${url("one", "image/jpeg")}&quot;,&quot;&quot;,&quot;${url("three", "image/jpeg")}&quot;]"`));
});

test("in a GitLab job each page in one file has an address, the job's own of that file among its artifacts, by its path from the repository's top; outside such a job, and for a report without such a page, there is none", async () => {
  const top = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  const project = join(top, "our qa");
  await writeReport(join(project, "report"), input({ oneFile: "omniqa-dev" }));
  const job = { GITLAB_CI: "true", CI_JOB_URL: "https://gitlab.example.com/acme/shop/-/jobs/9", CI_PROJECT_DIR: top };
  const at = "https://gitlab.example.com/acme/shop/-/jobs/9/artifacts/file";
  assert.deepEqual(await pageAddresses(project, job), [`${at}/our%20qa/report/omniqa-dev-api-report.html`, `${at}/our%20qa/report/omniqa-dev-e2e-report.html`], "a project in a folder of the repository: the folder is in the path, as in the job's artifacts");
  assert.deepEqual(await pageAddresses(project, { ...job, CI_PROJECT_DIR: project }), [`${at}/report/omniqa-dev-api-report.html`, `${at}/report/omniqa-dev-e2e-report.html`]);
  assert.deepEqual(await pageAddresses(project, { GITLAB_CI: "true", CI_JOB_URL: job.CI_JOB_URL }), [`${at}/report/omniqa-dev-api-report.html`, `${at}/report/omniqa-dev-e2e-report.html`], "a runner that names no folder: the project is the repository's top");
  assert.deepEqual(await pageAddresses(project, { ...job, CI_PROJECT_DIR: join(top, "elsewhere") }), [], "a project outside the folder the job keeps files from has no address to give");
  assert.deepEqual(await pageAddresses(project, {}), [], "on a machine of one's own the summary's path is the way in");
  assert.deepEqual(await pageAddresses(project, { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/shop", GITHUB_RUN_ID: "7" }), [], "GitHub names the file in the job summary: an artifact there has no address before it is uploaded");
  // A report of the folder's pages alone, and no report at all.
  await writeReport(join(project, "report"), input());
  assert.deepEqual(await pageAddresses(project, job), []);
  assert.deepEqual(await pageAddresses(top, job), []);
});

test("a film plays while its test is open, each frame 1.5 s and the last 3 s, as its animation does; an action or an arrow stops it on a frame, Play starts it again, and a test closed stops it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  await writeReport(dir, input());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  // The page's clock is held: each wait is kept, and run by the test, which then sleeps for none of them.
  const held = "<script>window.waits = []; window.setTimeout = (run, ms) => window.waits.push({ run, ms }); window.clearTimeout = () => { window.waits = []; };</script>";
  await page.setContent((await readFile(join(dir, "e2e.html"), "utf8")).replace("<script>", `${held}<script>`));
  const seen = () => page.evaluate(() => {
    const player = document.querySelector("#t2 .film") as HTMLElement;
    const frames = JSON.parse(player.dataset.frames as string) as string[];
    const w = window as unknown as { waits: { ms: number }[] };
    return [frames.indexOf((player.querySelector("img") as HTMLImageElement).getAttribute("src") as string), player.querySelector(".count")?.textContent, player.querySelector(".play")?.getAttribute("aria-pressed"), [...player.querySelectorAll("button.act")].findIndex((b) => b.getAttribute("aria-current") === "true"), w.waits.map((x) => x.ms).join(",")];
  });
  const wait = () => page.evaluate(() => (window as unknown as { waits: { run(): void }[] }).waits.shift()?.run());
  /** A test opened or closed tells the page so a task later. */
  const toggle = async () => {
    await page.locator("#t2 > summary").click();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
  };
  assert.deepEqual(await seen(), [0, "3 frames", "true", -1, ""], "nothing plays before the test is opened");
  await toggle();
  assert.deepEqual(await seen(), [0, "frame 1 of 3", "true", 0, "1500"], "opened, it plays from the first frame, its action marked");
  await wait();
  assert.deepEqual(await seen(), [1, "frame 2 of 3", "true", 1, "1500"]);
  await wait();
  assert.deepEqual(await seen(), [2, "frame 3 of 3", "true", 2, "3000"], "the last frame stays twice as long");
  await wait();
  assert.deepEqual(await seen(), [0, "frame 1 of 3", "true", 0, "1500"], "then the first again");
  await page.locator("#t2 .next").click();
  assert.deepEqual(await seen(), [1, "frame 2 of 3", "false", 1, ""], "an arrow stops it, one frame on");
  await page.locator("#t2 button.act[data-frame='2']").click();
  assert.deepEqual(await seen(), [2, "frame 3 of 3", "false", 2, ""], "an action shows its frame");
  await page.locator("#t2 .prev").click();
  assert.deepEqual(await seen(), [1, "frame 2 of 3", "false", 1, ""]);
  await page.locator("#t2 .play").click();
  assert.deepEqual(await seen(), [0, "frame 1 of 3", "true", 0, "1500"], "Play starts it from the first frame");
  await toggle();
  assert.deepEqual((await seen()).slice(2), ["true", 0, ""], "a test closed stops playing");
  await toggle();
  assert.deepEqual(await seen(), [0, "frame 1 of 3", "true", 0, "1500"], "and opened again it plays from the first frame");
});

test("a step of a steps function is a row by its number in its function, with the function's name beside its words, and a step of the test after the call by its number in the test; a frame's first line says the same: the numbers the run's lines say", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  const steps: FilmFile["steps"] = [
    { n: 1, kind: "do", sentence: "open the shop", how: "replayed", calls: 0, ms: 10, ok: true },
    { n: 2, at: 1, of: "addToCart", kind: "do", sentence: "add the Widget to the cart", how: "replayed", calls: 0, ms: 10, ok: true },
    { n: 3, at: 2, of: "addToCart", kind: "assert", sentence: "the cart shows one item", how: "replayed", calls: 0, ms: 10, ok: true },
    { n: 4, at: 3, kind: "do", sentence: "go to the checkout", how: "", calls: 2, ms: 10, ok: false, reason: "blocked" },
  ];
  await writeReport(dir, input({ films: [film({ title: "shop-2: A member sees the new total", steps, frames: [{ step: 2, caption: 'Click "Add to cart"', picture: jpeg("one") }, { step: 4, caption: "✗ Blocked", picture: jpeg("two"), failed: true }] })] }));
  const still = (name: string) => readFile(join(dir, "e2e", "01-shop-2-a-member-sees-the-new-total", name), "utf8");
  assert.deepEqual([await still("01.webp"), await still("02.webp")], ['1 of addToCart. Add the Widget to the cart | Click "Add to cart"', "3. Go to the checkout | ✗ Blocked | red"]);
  const rows = [...(await readFile(join(dir, "e2e.html"), "utf8")).matchAll(/<span class="n mono">(\d+)<\/span>.*?<span class="say">(.*?)<\/span><span class="cost">/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(rows, [
    ["1", "Open the shop"],
    ["1", 'Add the Widget to the cart<span class="tag">addToCart</span>'],
    ["2", 'The cart shows one item<span class="tag">assert</span><span class="tag">addToCart</span>'],
    ["3", "Go to the checkout"],
  ]);
});

test("a film without a picture says so, and readFilms reads a run's films and leaves out one that cannot be read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  await writeReport(dir, input({ films: [film({ title: "shop-2: A member sees the new total", steps: [{ n: 1, kind: "do", sentence: "pay", how: "replayed", calls: 0, ms: 10, ok: false, reason: "blocked" }], frames: [{ step: 1, caption: "✗ Blocked", failed: true }] })] }));
  const e2e = await readFile(join(dir, "e2e.html"), "utf8");
  assert.match(e2e, /<p class="note">This attempt has no pictures: the run was started with --screenshot off, or the screen could not be read\.<\/p>/);
  assert.match(e2e, /<div class="film one">/, "the steps alone, in one column");
  assert.doesNotMatch(e2e, /<img|<dialog|class="full"/);
  const films = await mkdtemp(join(tmpdir(), "omniqa-films-"));
  await writeFile(join(films, "b.json"), JSON.stringify(film({ title: "b" })));
  await writeFile(join(films, "a.json"), JSON.stringify(film({ title: "a" })));
  await writeFile(join(films, "c.json"), "{ cut short");
  assert.deepEqual((await readFilms(films)).map((f) => f.title), ["a", "b"]);
  assert.deepEqual(await readFilms(join(films, "none")), []);
});

test("a report keeps itself out of git and is replaced by the next one; a folder that holds something else is neither written into nor removed", async () => {
  const project = await mkdtemp(join(tmpdir(), "omniqa-report-"));
  const dir = join(project, "report");
  await writeReport(dir, input());
  // A project set up before the report existed: its .gitignore does not name the folder.
  execFileSync("git", ["init", "-q"], { cwd: project });
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: project, encoding: "utf8" }), "", "git sees nothing of the report");
  // The next run's report, of a run in which the e2e tests had no film: nothing of the one before is left.
  await writeReport(dir, input({ films: [] }));
  assert.deepEqual(await written(dir), ["api.html", "e2e.html", "index.html"]);
  assert.equal(await removeReport(dir), true);
  assert.equal(existsSync(dir), false, "a run removes the report of the run before");
  assert.equal(await removeReport(dir), true, "no folder: nothing to remove");

  // A project's own report/ folder is not OmniQA's to write into or to remove.
  await mkdir(dir);
  await writeFile(join(dir, "q3.pdf"), "theirs");
  await assert.rejects(writeReport(dir, input()), { message: "report/ holds files that are not an OmniQA report (move the folder away)" });
  assert.equal(await removeReport(dir), false);
  assert.deepEqual(await readdir(dir), ["q3.pdf"]);
});
