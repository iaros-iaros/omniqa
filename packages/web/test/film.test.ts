import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserLike, PageLike } from "../src/driver.ts";
import { drawFilm, type FilmFrame } from "../src/film.ts";
import { isFirefox, launchBrowser } from "./helpers.ts";

// A report's pictures are drawn in the pinned Chrome, whatever browser the tests ran in.
const skip = isFirefox && "the report's pictures are drawn in the pinned Chrome";

let browser: BrowserLike;
let page: PageLike;
let pictures: string[];

before(async () => {
  if (skip) return;
  browser = await launchBrowser();
  page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
  pictures = [];
  for (const [i, colour] of ["#c33", "#3c3", "#33c"].entries()) {
    // Noise behind the text: a real screenshot does not compress to nothing, so the size cap has work to do.
    await page.setContent(`<body style="margin:0;background:${colour}"><canvas id="c" width="1200" height="700" style="position:absolute;top:0;left:0"></canvas><h1 style="position:relative;font:48px sans-serif;color:#fff;padding:40px">Frame ${i + 1}</h1>
<script>const ctx = document.getElementById("c").getContext("2d"); const img = ctx.createImageData(1200, 700); let x = ${i + 1}; for (let j = 0; j < img.data.length; j++) { x = (x * 1103515245 + 12345) & 0x7fffffff; img.data[j] = j % 4 === 3 ? 90 : x & 255; } ctx.putImageData(img, 0, 0);</script>`);
    pictures.push((await page.screenshot({ type: "jpeg", quality: 70, scale: "css" })).toString("base64"));
  }
});
after(async () => browser?.close());

const frame = (i: number, over: Partial<FilmFrame> = {}): FilmFrame => ({ picture: { data: pictures[i] as string, type: "image/jpeg" }, line1: `${i + 1}. Step ${i + 1}`, line2: `Click "Button ${i + 1}"`, ...over });

interface Chunk {
  id: string;
  data: Buffer;
}
/** The chunks of a RIFF payload from `at`. */
function chunks(riff: Buffer, at: number): Chunk[] {
  const found: Chunk[] = [];
  while (at < riff.length) {
    const size = riff.readUInt32LE(at + 4);
    found.push({ id: riff.toString("latin1", at, at + 4), data: riff.subarray(at + 8, at + 8 + size) });
    at += 8 + size + (size % 2);
  }
  return found;
}

/**
 * Walk a WebP file: its chunks, its canvas (VP8X), its loop count (ANIM) and each frame of an animation (ANMF) with its size,
 * how long it stays and its bitstream.
 */
function inspect(webp: Buffer): { chunks: string[]; width: number; height: number; loops?: number; frames: { width: number; height: number; ms: number; bitstream?: Buffer }[] } {
  assert.equal(`${webp.toString("latin1", 0, 4)} ${webp.toString("latin1", 8, 12)}`, "RIFF WEBP");
  assert.equal(webp.readUInt32LE(4), webp.length - 8, "the RIFF size is the rest of the file");
  const all = chunks(webp, 12);
  const canvas = all.find((c) => c.id === "VP8X")?.data as Buffer;
  const anim = all.find((c) => c.id === "ANIM")?.data;
  return {
    chunks: all.map((c) => c.id),
    width: canvas.readUIntLE(4, 3) + 1,
    height: canvas.readUIntLE(7, 3) + 1,
    ...(anim === undefined ? {} : { loops: anim.readUInt16LE(4) }),
    frames: all.filter((c) => c.id === "ANMF").map((c) => ({ width: c.data.readUIntLE(6, 3) + 1, height: c.data.readUIntLE(9, 3) + 1, ms: c.data.readUIntLE(12, 3), bitstream: chunks(c.data, 16).find((s) => s.id === "VP8 ")?.data })),
  };
}

/** A still's bitstream: the VP8 chunk the canvas wrote. */
const bitstream = (still: Buffer): Buffer | undefined => chunks(still, 12).find((c) => c.id === "VP8 ")?.data;

/** The colour of one pixel of a WebP (of an animated one, its first frame), read back through the page that drew it. */
const pixel = (webp: Buffer, x: number, y: number): Promise<number[]> =>
  page.evaluate(async (a) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0))], { type: "image/webp" }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d") as OffscreenCanvasRenderingContext2D;
    ctx.drawImage(bitmap, 0, 0);
    return [...ctx.getImageData(a.x, a.y, 1, 1).data];
  }, { b64: webp.toString("base64"), x, y });

test("drawFilm draws each frame with its marks: a blue ring with a dot where the action lands, red for the attempt that failed, the two caption lines on a bar under the picture; and all of them as an animated WebP that loops, made of the stills themselves", { skip }, async () => {
  const frames = [frame(0, { point: { x: 600, y: 350 } }), frame(1), frame(2, { point: { x: 300, y: 500 }, failed: true, line2: "✗ The total is 90, not 80" })];
  // As wide as the pictures were taken, the bar and its letters in proportion: a view that fills a window has nothing to stretch.
  const whole = await drawFilm(page, frames);
  assert.deepEqual([whole.width, whole.height, whole.animationWidth, ...whole.stills.map((s) => inspect(s).width)], [1200, 700 + 85, 1200, 1200, 1200, 1200]);
  const animation = inspect(whole.animation);
  assert.deepEqual(animation.chunks.filter((c) => c !== "ICCP"), ["VP8X", "ANIM", "ANMF", "ANMF", "ANMF"]);
  assert.deepEqual([animation.width, animation.height, animation.loops, ...animation.frames.map((f) => `${f.width}x${f.height} ${f.ms} ms`)], [1200, 785, 0, "1200x785 1500 ms", "1200x785 1500 ms", "1200x785 3000 ms"], "the last frame stays twice as long, then the loop starts again, for ever");
  assert.ok(animation.frames.every((f, i) => f.bitstream !== undefined && f.bitstream.equals(bitstream(whole.stills[i] as Buffer) as Buffer)), "each frame is its still's own bitstream: nothing is encoded twice");
  const [wr, wg, wb] = await pixel(whole.stills[0] as Buffer, 600, 350) as [number, number, number];
  assert.ok(wb > 200 && wb - wr > 100 && wg < 170, `a blue dot at the point: ${[wr, wg, wb]}`);
  const [ar, ag, ab] = await pixel(whole.animation, 600, 350) as [number, number, number];
  assert.ok(ab > 200 && ab - ar > 100 && ag < 170, `Chrome reads the animation: its first frame has the dot: ${[ar, ag, ab]}`);
  // Narrower where it is asked for.
  const film = await drawFilm(page, frames, { width: 960 });
  assert.equal(film.stills.length, 3);
  assert.deepEqual([film.width, film.height, film.animationWidth], [960, 560 + 68, 960], "the picture scaled to 960 px, and 68 px of captions under it");
  for (const still of film.stills) assert.deepEqual([still.toString("latin1", 8, 12), inspect(still).width], ["WEBP", 960]);
  assert.deepEqual([inspect(film.animation).width, inspect(film.animation).height, inspect(film.animation).frames.length], [960, 628, 3]);
  // The dot is where the action lands, in the picture's pixels scaled as the picture is (1200 to 960).
  const [r, g, b] = await pixel(film.stills[0] as Buffer, 480, 280) as [number, number, number];
  assert.ok(b > 200 && b - r > 100 && g < 170, `a blue dot at the point: ${[r, g, b]}`);
  const [fr, fg, fb] = await pixel(film.stills[2] as Buffer, 240, 400) as [number, number, number];
  assert.ok(fr > 200 && fr - fb > 100 && fg < 120, `a red dot at the failed attempt's point: ${[fr, fg, fb]}`);
  // A frame without a point has no ring: the noise is as it was.
  const [nr, ng, nb] = await pixel(film.stills[1] as Buffer, 480, 280) as [number, number, number];
  assert.ok(!(nb > 200 && nb - nr > 100 && ng < 170), `no dot on a frame without a point: ${[nr, ng, nb]}`);
  // The bar under the picture is the page's dark, and its top edge has the mark's colour.
  for (const still of film.stills) assert.ok((await pixel(still, 900, 600)).slice(0, 3).every((c) => c < 40), "the caption bar is dark");
  // Two pixels of red between the picture and the bar: a lossy picture smears them, so the red is told by its lead over the blue.
  const [er, , eb] = await pixel(film.stills[2] as Buffer, 900, 561) as [number, number, number];
  const [br, , bb] = await pixel(film.stills[0] as Buffer, 900, 561) as [number, number, number];
  assert.ok(er - eb > 60 && bb - br > 60, `the failed frame's bar starts with a red line, another's with a blue one: ${[er, eb, br, bb]}`);
});

test("drawFilm draws the animation's frames narrower until the file fits its cap; the stills stay as wide as they were", { skip }, async () => {
  const whole = (await drawFilm(page, [frame(0), frame(1), frame(2)])).animation.length;
  const cap = Math.round(whole / 2);
  const film = await drawFilm(page, [frame(0), frame(1), frame(2)], { maxBytes: cap });
  assert.ok(film.animation.length <= cap, `${film.animation.length} bytes of ${whole}, the cap ${cap}`);
  assert.ok(film.animationWidth < 1200, `width ${film.animationWidth}`);
  const animation = inspect(film.animation);
  assert.deepEqual([animation.width, ...animation.frames.map((f) => f.width)], [film.animationWidth, film.animationWidth, film.animationWidth, film.animationWidth]);
  assert.deepEqual(film.stills.map((s) => inspect(s).width), [1200, 1200, 1200]);
});

test("a frame whose screen could not be read is drawn with its captions and no picture; a picture is never stretched, and one wider than 1920 px is scaled down; no frames is an error", { skip }, async () => {
  const film = await drawFilm(page, [frame(0), { line1: "2. Open the cart", line2: "Go to /cart" }]);
  assert.deepEqual([film.stills.length, inspect(film.animation).frames.length], [2, 2]);
  const blank = await drawFilm(page, [{ line1: "1. Open the cart", line2: "Go to /cart" }], { width: 640 });
  assert.deepEqual([blank.width, blank.height], [640, 360 + Math.round((68 * 640) / 960)], "a film without a picture is drawn 16 to 9");
  const narrow = await drawFilm(page, [frame(0)], { width: 2000 });
  assert.equal(narrow.width, 1200, "as wide as the picture is");
  assert.equal((await drawFilm(page, [{ line1: "1. Open the cart", line2: "Go to /cart" }])).width, 960, "a film without a picture has no width to keep");
  // A window wider than 1920 px: its frames are scaled down to that.
  const wide = await browser.newPage({ viewport: { width: 2400, height: 600 } });
  await wide.setContent('<body style="margin:0;background:#246">');
  const taken = (await wide.screenshot({ type: "jpeg", quality: 70, scale: "css" })).toString("base64");
  await wide.close();
  const scaled = await drawFilm(page, [{ picture: { data: taken, type: "image/jpeg" }, line1: "1. Step", line2: "Go to /" }]);
  assert.deepEqual([scaled.width, scaled.height], [1920, 480 + 136]);
  await assert.rejects(drawFilm(page, []), /no frames/);
});
