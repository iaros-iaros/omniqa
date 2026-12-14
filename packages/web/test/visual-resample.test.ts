import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pixels } from "../src/png.ts";
import { imageMemory } from "../src/image.ts";
import { greyscale, resize } from "../src/visual/resample.ts";

/** Seeded bytes, the same pattern sharp was given to make the expected values below (sharp 0.33.5, libvips 8.15.3). */
function pattern(width: number, height: number, channels: number, seed: number): Pixels {
  const data = new Uint8Array(width * height * channels);
  let s = seed >>> 0;
  for (let i = 0; i < data.length; i++) {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    data[i] = (s >>> 16) & 0xff;
  }
  return { width, height, channels, data };
}
const shape = (p: Pixels): [number, number, number, number[]] => [p.width, p.height, p.channels, [...p.data]];

test("resize and greyscale give sharp's bytes: a box shrink before the Lanczos reduce, a vertical reduce, fill to a width, grey in linear light", () => {
  assert.deepEqual(shape(resize(pattern(40, 3, 3, 1), 7)), [7, 1, 3, [148, 126, 146, 110, 104, 111, 128, 107, 124, 138, 128, 131, 130, 141, 101, 126, 129, 124, 105, 129, 120]]);
  assert.deepEqual(
    shape(resize(pattern(6, 50, 3, 2), 2)),
    [2, 17, 3, [102, 141, 169, 106, 127, 88, 107, 140, 105, 137, 120, 125, 117, 111, 114, 125, 117, 160, 105, 157, 139, 108, 137, 133, 168, 161, 133, 149, 178, 131, 115, 119, 125, 103, 109, 112, 130, 112, 133, 119, 108, 143, 136, 135, 147, 169, 138, 146, 129, 129, 147, 95, 134, 138, 144, 124, 123, 145, 134, 125, 149, 124, 146, 172, 112, 158, 161, 88, 122, 90, 126, 136, 101, 95, 118, 128, 156, 106, 120, 87, 88, 165, 134, 100, 145, 132, 163, 119, 94, 166, 119, 153, 143, 141, 131, 104, 139, 98, 127, 158, 159, 126]],
  );
  assert.deepEqual(shape(resize(greyscale(pattern(200, 2, 3, 3)), 9, 2)), [9, 2, 1, [145, 131, 147, 139, 134, 141, 131, 146, 147, 150, 134, 150, 142, 143, 159, 157, 164, 153]]);
  assert.deepEqual(shape(greyscale(pattern(4, 2, 3, 4))), [4, 2, 1, [121, 85, 139, 77, 83, 189, 124, 224]]);
  const colours: Pixels = { width: 6, height: 1, channels: 3, data: Uint8Array.from([195, 46, 93, 244, 167, 171, 93, 122, 135, 255, 0, 0, 0, 255, 0, 0, 0, 255]) };
  assert.deepEqual([...greyscale(colours).data], [104, 186, 118, 124, 218, 89], "halves round to even, as libvips's rint does");
  const small = pattern(30, 4, 3, 5);
  assert.equal(resize(small, 600), small, "never enlarged");
});

/** Black and white blocks, 4 by 8 pixels: hard edges, where a Lanczos sum leaves 0 to 255 and is clamped. */
function blocks(width: number, height: number, channels: number): Pixels {
  const data = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (((x >> 2) ^ (y >> 3)) & 1) data.fill(255, (y * width + x) * channels, (y * width + x + 1) * channels);
  return { width, height, channels, data };
}
/** A picture's size and the SHA-256 of its bytes. */
const print = (p: Pixels): string => `${p.width}x${p.height}x${p.channels} ${createHash("sha256").update(p.data).digest("hex")}`;

// Recorded from the resize's loops as @omniqa/web 0.11.0 had them, written in TypeScript, which gave sharp's bytes on the
// replayed pages of the earlier tester's runs: pictures of a capture's size, where the test above has sharp's own values for
// small ones.
test("a resize keeps its bytes on large pictures: three, four and one channel, a box shrink first or none, clamped sums, rows out of a longer buffer", () => {
  const rgb = pattern(1283, 2999, 3, 11);
  const grey = greyscale(pattern(1283, 4001, 3, 13));
  const rgba = pattern(1001, 1203, 4, 14);
  const edges = blocks(1170, 2001, 3);
  const rowLen = rgb.width * rgb.channels;
  const part: Pixels = { ...rgb, height: 1000, data: rgb.data.subarray(rowLen * 7, rowLen * 1007) };
  assert.deepEqual(
    [resize(rgb, 600), resize(rgb, 300), resize(grey, 600, grey.height), resize(grey, 48, grey.height), resize(rgba, 600), resize(rgba, 97), resize(edges, 600), resize(edges, 131), resize(part, 1035)].map(print),
    [
      "600x1402x3 9614a593f3f7f1de6001c9bc783761236176cbd11b8e1e03f917e47c43136fe9",
      "300x701x3 faaba3f54e4682462a8214e8dd1b9a49196792ace96ef6eb8ab8f5d8e790c8cc",
      "600x4001x1 028777a07f43e67ad6c41d9b95d376c350fb19af0386a036904f801e0c9d80ac",
      "48x4001x1 8f471941c0ac036036f4323ce1ba20ae0efa856365beb844f14b6636d94d5984",
      "600x721x4 86ec802aeea6c5e3c3826e42d13fd1509e86eaf1e5b52ac509e7c46b96f46de9",
      "97x117x4 7e760472cc4a758cf69c57468fca0f1937422526b443a502a5f379568907ec42",
      "600x1026x3 d2dc43cae6e76e1c320759efc81a41fec614e414e077c9fdd78ab3ffcb0248df",
      "131x224x3 0e78017894dcef32ba86080dd78aacfd6f2f270756784b8a0fe8b97d55603eaa",
      "1035x807x3 021476eedc872278c68123b51afa390f25b5d799b7a9fecd72014e15d1592cbf",
    ],
  );
});

test("a large picture goes through the module a band of rows at a time: its memory stays small", () => {
  resize(pattern(1283, 2999, 3, 11), 600);
  // A band and what it comes out as: 9 MB at most. This picture whole would take 17 MB, and a WebAssembly memory never shrinks.
  assert.ok(imageMemory().loops.memory.buffer.byteLength <= 10 << 20, "the module's memory is under 10 MB");
});

test("a picture with fewer bytes than its size says is refused", () => {
  assert.throws(() => resize({ width: 1000, height: 10, channels: 3, data: new Uint8Array(27_000) }, 500), /1000 by 10 px.*27000 bytes/);
});

test("the package publishes the WebAssembly module the resize runs in", () => {
  const { files } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { files: string[] };
  assert.ok(files.includes("image/image.wasm"), "image/image.wasm is among the package's files");
});
