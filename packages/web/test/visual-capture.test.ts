import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { isFirefox, launchBrowser } from "./helpers.ts";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { decode, encode } from "../src/png.ts";
import { capturePage, repeatsTop, type CaptureOptions, type VisualHookContext } from "../src/visual/capture.ts";
import { displaySize, evidenceJpeg } from "../src/visual/evidence.ts";

const skip = isFirefox && "visual captures run on the pinned Chrome";

const TALL = '<div style="height:3000px;background:linear-gradient(#fff,#36c)"></div>';
/** A red header fixed to the top of the screen, 40 px tall. */
const HEADER = '<header style="position:fixed;top:0;left:0;right:0;height:40px;background:#c00"></header>';
// A consent button in the middle of the screen, over a block that turns red under the pointer, and stays red once the
// pointer moved over it; and an exit-intent popup, red, for a pointer that leaves the page through its top.
const hoverPage = (onclick: string): string => `<!doctype html><style>body{margin:0}#block{height:600px;background:#000}#block:hover,#block[data-seen]{background:#c00}</style>
<div id="block" onmouseover="this.dataset.seen = 1"></div>${TALL}
<button id="consent" style="position:fixed;left:350px;top:280px;width:100px;height:40px" onclick="${onclick}">Accept</button>
<div id="exit" hidden style="position:fixed;inset:0;background:#c00"></div>
<script>document.addEventListener("mouseout", (e) => { if (e.relatedTarget === null && e.clientY <= 0) document.getElementById("exit").hidden = false; });</script>`;
const PAGES: Record<string, string> = {
  "/settle": `<!doctype html><style>body{margin:0;font:16px sans-serif}@keyframes spin{to{transform:rotate(360deg)}}</style>
<div id="spinner" style="position:absolute;left:20px;top:20px;width:40px;height:40px;background:#c33;animation:spin 1s linear infinite"></div>
<p style="position:absolute;left:100px;top:20px">Likes: <span class="likes">123</span></p>
<p style="position:absolute;left:100px;top:60px" id="countdown">12:34:56</p>
<div id="badge" style="position:fixed;right:10px;top:200px;width:48px;height:48px;border-radius:24px;background:#3a3"></div>
${TALL}
<img id="lazy" loading="lazy" src="/img.png" style="display:block;width:100px;height:100px">
<footer id="footer" style="content-visibility:auto;height:200px;background:#333;color:#fff">Footer</footer>
<script>let s = 56; setInterval(() => { s = (s + 1) % 60; document.getElementById("countdown").textContent = "12:34:" + String(s).padStart(2, "0"); }, 300);</script>`,
  "/gate": `<!doctype html><style>body{margin:0}</style>${TALL}
<div id="gate" style="position:fixed;inset:0;background:#000"><button id="enter" onclick="setTimeout(() => document.getElementById('gate').remove(), 100)">Enter</button></div>`,
  "/locked": `<!doctype html><style>html,body{margin:0;overflow:hidden}body{position:fixed;width:100%}</style>${TALL}
<div style="position:fixed;inset:0;background:rgba(0,0,0,.5)"><button class="close">×</button></div>`,
  "/locked-closable": `<!doctype html><style>html,body{margin:0;overflow:hidden}body{position:fixed;width:100%}</style>${TALL}
<div id="sheet" style="position:fixed;inset:0;background:rgba(0,0,0,.5)"><button class="close" onclick="document.getElementById('sheet').remove();document.querySelector('style').remove();document.body.style.margin='0'">×</button></div>`,
  // Every scroll of this page is smooth: the way back to the top takes a moment.
  "/smooth": `<!doctype html><style>html{scroll-behavior:smooth}body{margin:0}</style>${HEADER}${TALL}`,
  // A bottom bar in a frame that takes the focus once loaded: moved below the footer, it loads again and pulls the page down to it.
  "/focus-bar": `<!doctype html><style>body{margin:0}</style>${HEADER}${TALL}
<iframe style="position:fixed;bottom:0;left:0;width:100%;height:80px;border:0" srcdoc="<body style='margin:0'><input id=i><script>setTimeout(() => document.getElementById('i').focus(), 300)</script></body>"></iframe>`,
  "/hover": hoverPage("this.remove()"),
  "/hover-late": hoverPage("setTimeout(() => this.remove(), 100)"),
  // Styles for a browser without scripts: a white page without its header, which a visitor sees black with the header.
  "/no-scripts-style": `<!doctype html><style>:root{--bg:#000}@media (scripting: none){:root{--bg:#fff}}body{margin:0;height:1000px;background:var(--bg)}</style>
<style media="not (scripting)">header{display:none}</style>${HEADER}`,
  // Google's sign-in prompt as Google draws it in a page: a box at the top right, and on a phone a frame fixed to the bottom a moment after the load.
  "/sign-in-prompt": `<!doctype html><style>body{margin:0}</style>${TALL}
<div id="credential_picker_container" style="position:fixed;top:10px;right:10px;width:300px;height:150px;background:#0c0"></div>
<script>setTimeout(() => { const f = document.createElement("iframe"); f.id = "credential_picker_iframe"; f.srcdoc = "<body style='margin:0;background:#0c0'><input autofocus></body>"; f.style.cssText = "height:144px;width:100%;z-index:9999;border:none;position:fixed;left:0;bottom:0"; document.body.appendChild(f); }, 2500);</script>`,
};

let server: Server;
let base: string;
let browser: BrowserLike;
before(async () => {
  if (skip) return;
  const img = encode({ width: 10, height: 10, channels: 4, data: new Uint8Array(400).fill(200) });
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/img.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(img);
      return;
    }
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

async function capture(path: string, o: Partial<CaptureOptions> = {}, viewport = { width: 800, height: 600 }): Promise<{ result: Awaited<ReturnType<typeof capturePage>>; page: PageLike }> {
  const context = await browser.newContext({ viewport, deviceScaleFactor: o.dpr ?? 1 });
  const page = await context.newPage();
  const result = await capturePage(page, { url: `${base}${path}`, project: "desktop", width: viewport.width, dpr: 1, mobile: false, mask: [], ...o });
  return { result, page };
}
const png = (r: Awaited<ReturnType<typeof capturePage>>): Buffer => {
  assert.ok("png" in r, `a capture, not ${JSON.stringify(r)}`);
  return r.png;
};
/** The timers this process has running. */
const timers = (): number => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

test("a capture is the whole page at the project's width and the same twice: live values masked in their font, loops on one pose, a small fixed badge kept where it sits", { skip, timeout: 120_000 }, async () => {
  const running = timers();
  const first = await capture("/settle", { mask: [".likes"] });
  assert.equal(timers(), running, "no timer outlives a capture: the run's process exits once its summary is printed");
  const second = await capture("/settle", { mask: [".likes"] });
  const shot = decode(png(first.result));
  assert.deepEqual([shot.width, shot.height], [800, 3300], "3,000 px of page, the image and the footer");
  assert.ok(png(second.result).equals(png(first.result)), "two captures of the page are byte for byte the same");
  const seen = await first.page.evaluate(() => ({
    likes: document.querySelector(".likes [data-vt-placeholder]")?.textContent,
    countdown: document.querySelector("#countdown [data-vt-placeholder]")?.textContent,
    spinner: document.getElementById("spinner")?.getAttribute("data-vt-stable"),
    badge: document.querySelectorAll("[data-vt-widget]").length,
    footer: getComputedStyle(document.getElementById("footer") as Element).contentVisibility,
    lazy: (document.getElementById("lazy") as HTMLImageElement).complete,
  }));
  assert.deepEqual(seen, { likes: "•••", countdown: "00:00:00", spinner: "loop", badge: 1, footer: "visible", lazy: true });
  const double = await capture("/settle", { dpr: 2 });
  assert.equal(decode(png(double.result)).width, 1600, "device pixels at a device pixel ratio of 2");
});

test("the product's hooks run after the load and before the shot with the page's project, url and language; dismiss with 0 clicks only what is there; skip() and a failing hook end the capture as a Skip", { skip, timeout: 120_000 }, async () => {
  const told: Omit<VisualHookContext, "dismiss" | "skip">[] = [];
  const gate = await capture("/gate", {
    lang: "de",
    hooks: {
      afterLoad: (_page, ctx) => ctx.dismiss("#enter"),
      beforeShot: async (_page, { project, url, lang }) => {
        told.push({ project, url, ...(lang === undefined ? {} : { lang }) });
      },
    },
  });
  assert.equal(decode(png(gate.result)).height, 3000);
  assert.equal(await gate.page.evaluate(() => document.getElementById("gate")), null, "dismiss clicked the gate away");
  assert.deepEqual(told, [{ project: "desktop", url: `${base}/gate`, lang: "de" }]);
  const byRole = await capture("/gate", { hooks: { afterLoad: (page, ctx) => ctx.dismiss(page.getByRole("button", { name: "Enter" })) } });
  assert.equal(await byRole.page.evaluate(() => document.getElementById("gate")), null, "dismiss takes a locator too: a button found by its text");
  const now = await capture("/gate", { hooks: { afterLoad: (_page, ctx) => ctx.dismiss("#enter", 0), beforeShot: (_page, ctx) => ctx.dismiss("#missing", 0) } });
  assert.equal(await now.page.evaluate(() => document.getElementById("gate")), null, "0 clicks what is there now and waits for nothing that is not");
  assert.deepEqual((await capture("/gate", { hooks: { afterLoad: (_page, ctx) => ctx.dismiss('button:has-text("Enter")') } })).result, { skip: 'visual-hooks.ts afterLoad: dismiss: button:has-text("Enter") is not a CSS selector; pass page.getByRole("button", { name: "…" }) or page.getByText("…") to find an element by its text' }, "a selector the driver cannot read ends the capture instead of clicking nothing");
  assert.deepEqual((await capture("/gate", { hooks: { afterLoad: async (_page, ctx) => ctx.skip("the age gate did not close") } })).result, { skip: "the age gate did not close" });
  assert.deepEqual((await capture("/gate", { hooks: { beforeShot: () => Promise.reject(new Error("boom")) } })).result, { skip: "visual-hooks.ts beforeShot: boom" });
});

test("a page an overlay keeps scroll-locked is no capture, one whose overlay closes is captured whole; a viewport other than the project's is no capture", { skip, timeout: 120_000 }, async () => {
  assert.deepEqual((await capture("/locked")).result, { skip: "page scroll-locked by an overlay (document 600px vs content 3000px) -- fullPage would be viewport-only" });
  assert.equal(decode(png((await capture("/locked-closable")).result)).height, 3000);
  assert.deepEqual((await capture("/gate", { width: 1000 })).result, { skip: "viewport 1000@1x never established (tried: 800@1x)" });
});

/** The rows of a capture whose pixel at x = 10 is the colour `like` matches. */
function rowsOf(shot: ReturnType<typeof decode>, like: (r: number, g: number, b: number) => boolean): number[] {
  const rows: number[] = [];
  for (let y = 0; y < shot.height; y++) {
    const i = (y * shot.width + 10) * shot.channels;
    if (like(shot.data[i] ?? 0, shot.data[i + 1] ?? 0, shot.data[i + 2] ?? 0)) rows.push(y);
  }
  return rows;
}
const red = (r: number, g: number, b: number): boolean => r > 180 && g < 50 && b < 50;
const green = (r: number, g: number, b: number): boolean => r < 60 && g > 160 && b < 60;
/** Every row from `from` to `to`. */
const span = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("a page is taken at its top: back from the scroll pass at once where the page scrolls smoothly, and back again when a bar moved below the footer pulled it down", { skip, timeout: 120_000 }, async () => {
  let scrolled: number | undefined;
  const smooth = await capture("/smooth", { hooks: { beforeShot: async (page) => void (scrolled = await page.evaluate(() => window.scrollY)) } });
  assert.equal(scrolled, 0, "at the top once the scroll pass is over, not on its way there");
  assert.deepEqual(rowsOf(decode(png(smooth.result)), red), span(0, 39), "the fixed header at the top of the picture, and nowhere else");
  const focus = decode(png((await capture("/focus-bar", { mobile: true })).result));
  assert.deepEqual(rowsOf(focus, red), span(0, 39), "the header at the top though the bar's frame took the focus at the bottom");
  assert.equal(focus.height, 3080, "the bar's room below the footer");
});

test("Google's sign-in prompt, which Google draws in the page for some browsers, is never in the picture", { skip, timeout: 120_000 }, async () => {
  const shot = decode(png((await capture("/sign-in-prompt", { mobile: true })).result));
  let seen = 0;
  for (let i = 0; i < shot.data.length; i += shot.channels) if (green(shot.data[i] ?? 0, shot.data[i + 1] ?? 0, shot.data[i + 2] ?? 0)) seen++;
  assert.equal(seen, 0, "neither the box at the top right nor the frame that comes later at the bottom");
  assert.equal(shot.height, 3000, "and no room made for it below the footer");
});

test("a page is pictured as a visitor with scripts sees it, though its scripts are paused for the shot: none of its styles for a browser without scripts applies", { skip, timeout: 120_000 }, async () => {
  const shot = decode(png((await capture("/no-scripts-style")).result));
  assert.deepEqual(rowsOf(shot, red), span(0, 39), "the header a browser without scripts hides");
  assert.deepEqual(rowsOf(shot, (r, g, b) => r < 30 && g < 30 && b < 30), span(40, 999), "and the page black below it, not white");
});

test("the pointer a hook's click left on the page is taken off it for the shot: nothing is pictured as hovered", { skip, timeout: 120_000 }, async () => {
  const shot = decode(png((await capture("/hover", { hooks: { afterLoad: (_page, ctx) => ctx.dismiss("#consent") } })).result));
  assert.deepEqual(rowsOf(shot, red), [], "the block under the click black, as it is without a pointer over it, and no exit-intent popup");
});

test("the pointer has left the page before a banner that goes a moment after its click uncovers what lay under it", { skip, timeout: 120_000 }, async () => {
  const shot = decode(png((await capture("/hover-late", { hooks: { afterLoad: (_page, ctx) => ctx.dismiss("#consent") } })).result));
  assert.deepEqual(rowsOf(shot, red), [], "the block black: the pointer did not wait on the banner for it to go");
});

test("repeatsTop refuses a capture whose rows at 16,384 px copy its top, unless the top is one colour", () => {
  const width = 4;
  const page = (top: (y: number) => number) => {
    const data = new Uint8Array(width * 17_000 * 3);
    for (let y = 0; y < 17_000; y++) data.fill(top(y), y * width * 3, (y + 1) * width * 3);
    return { width, height: 17_000, channels: 3, data };
  };
  assert.equal(repeatsTop(page((y) => (y % 16_384) % 200)), true);
  assert.equal(repeatsTop(page((y) => y % 199)), false);
  assert.equal(repeatsTop(page(() => 255)), false, "a page of one colour repeats itself everywhere");
  assert.equal(repeatsTop({ width, height: 16_384, channels: 3, data: new Uint8Array(width * 16_384 * 3) }), false);
});

test("evidence pictures are at most 1,280 px wide and 3,000,000 px, JPEG, with each box drawn where it says: solid red, or dashed amber", { skip, timeout: 60_000 }, async () => {
  assert.deepEqual(displaySize(800, 600), { width: 800, height: 600 });
  assert.deepEqual(displaySize(2000, 1000), { width: 1280, height: 640 });
  assert.deepEqual(displaySize(1920, 10_000), { width: 759, height: 3953 });
  assert.deepEqual(displaySize(1179, 60_000), { width: 243, height: 12_366 });
  const white = { width: 2000, height: 1000, channels: 4, data: new Uint8Array(2000 * 1000 * 4).fill(255) };
  const page = await browser.newPage();
  const jpeg = await evidenceJpeg(page, white, [{ top: 250, left: 250, width: 100, height: 100, solid: true }, { top: 600, left: 600, width: 200, height: 200, solid: false }]);
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], "a JPEG");
  const seen = await page.evaluate(async (b64: string) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d") as OffscreenCanvasRenderingContext2D;
    ctx.drawImage(bitmap, 0, 0);
    const at = (x: number, y: number) => Array.from(ctx.getImageData(x, y, 1, 1).data.subarray(0, 3));
    return { size: [bitmap.width, bitmap.height], inside: at(380, 200), outside: at(100, 100), amber: at(896, 448), dash: at(775, 384), gap: at(787, 384) };
  }, jpeg.toString("base64"));
  assert.deepEqual(seen.size, [1280, 640]);
  const [r, g, b] = seen.inside;
  assert.ok(r > 240 && g < 220 && b < 220, `the box's fill is red over white, not ${seen.inside}`);
  assert.ok(seen.outside.every((v) => v > 250), `outside the box stays white, not ${seen.outside}`);
  const [ar, ag, ab] = seen.amber;
  assert.ok(ar > 245 && ag > 235 && ab > 215 && ab < 240, `a noise box's fill is a pale amber, not ${seen.amber}`);
  assert.ok(seen.dash[1] < seen.gap[1] - 30, `its edge is dashed: ${seen.dash} on a dash, ${seen.gap} between two`);
});
