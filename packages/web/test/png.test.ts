import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { launchBrowser } from "./helpers.ts";
import type { BrowserLike } from "../src/driver.ts";
import { decodePng, markerPoint, pngWithMarkers } from "../../core/test/png.ts";
import { decode, encodeAsSharp, shrinkPng } from "../src/png.ts";

let browser: BrowserLike;
before(async () => {
  browser = await launchBrowser();
});
after(async () => browser.close());

test("shrinkPng scales a Playwright screenshot down with a box filter that keeps an area of one colour exactly, and refuses other kinds of PNG", async () => {
  const page = await browser.newPage({ viewport: { width: 2400, height: 1000 } });
  await page.setContent('<body style="margin:0;background:#fff"><div style="position:absolute;left:1000px;top:400px;width:200px;height:100px;background:rgb(12,34,56)"></div></body>');
  const shot = await page.screenshot({ scale: "css" });
  await page.close();
  const shrunk = shrinkPng(shot, 1920, 800);
  assert.equal(shrunk[25], shot[25], "the colour type, so the channels, stay the input's");
  const { width, height, rgba } = decodePng(shrunk);
  assert.deepEqual([width, height], [1920, 800]);
  const at = (x: number, y: number) => [...rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
  assert.deepEqual(at(880, 360), [12, 34, 56, 255], "the block's centre, (1100, 450) at 0.8");
  assert.deepEqual(at(100, 700), [255, 255, 255, 255]);
  const marked = shrinkPng(pngWithMarkers(1280, 720, [{ ref: 5, x: 640, y: 360 }]), 1000, 563);
  assert.deepEqual(markerPoint(marked, 5), { x: 500, y: 281 }, "a fake model's marker survives the cap of 1000 the omniqa tests set");
  const palette = pngWithMarkers(4, 4);
  palette[25] = 3;
  assert.throws(() => shrinkPng(palette, 2, 2), /^Error: shrinkPng: only 8-bit RGB or RGBA PNGs without interlacing, not bit depth 8, colour type 3, interlace 0$/);
});

test("encodeAsSharp writes a picture as sharp does by default, its rows unfiltered and deflated at level 9, and decode reads it back", async () => {
  const [width, height] = [300, 200];
  const data = new Uint8Array(width * height * 3);
  // A gradient beside noise: rows deflate has choices on.
  for (let i = 0, state = 7; i < data.length; i++) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    data[i] = ((i / 3) | 0) % width < 150 ? (i * 5) & 0xff : (state >>> 16) & 0x0f;
  }
  const png = await encodeAsSharp({ width, height, channels: 3, data });
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) rows.set(data.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
  const idat = deflateSync(rows, { level: 9 });
  // After the signature and IHDR: the one IDAT chunk's length, its name and its bytes.
  assert.equal(png.readUInt32BE(33), idat.length);
  assert.equal(png.toString("latin1", 37, 41), "IDAT");
  assert.ok(png.subarray(41, 41 + idat.length).equals(idat), "each row's filter byte 0 and its pixels, deflated at level 9");
  assert.deepEqual(decode(png), { width, height, channels: 3, data });
});
