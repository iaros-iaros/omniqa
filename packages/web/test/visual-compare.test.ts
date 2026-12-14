import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { Pixels } from "../src/png.ts";
import { changedBoxes, notPng, pixelGate, scaledDiff, type Box, type Changes } from "../src/visual/compare.ts";

/** A white page with black blocks. */
function page(width: number, height: number, blocks: { x: number; y: number; w: number; h: number }[] = [], channels = 4): Pixels {
  const data = new Uint8Array(width * height * channels).fill(255);
  for (const b of blocks) {
    for (let y = b.y; y < b.y + b.h; y++) {
      for (let x = b.x; x < b.x + b.w; x++) data.fill(0, (y * width + x) * channels, (y * width + x) * channels + 3);
    }
  }
  return { width, height, channels, data };
}

const round = (box: Box & { solid?: boolean }) => Object.fromEntries(Object.entries(box).map(([k, v]) => [k, typeof v === "number" ? Math.round(v * 10) / 10 : v]));

test("the pixel gates pass a page under 0.1% changed with no cluster of 300 CSS px, and fail one over 0.1%, with such a cluster, or of another size", () => {
  const base = page(1000, 1000);
  assert.deepEqual(pixelGate(base, page(1000, 1000), 1), { pass: true, mismatched: 0, diffPercentage: 0 });
  assert.deepEqual(pixelGate(base, page(1000, 1000, [{ x: 500, y: 500, w: 10, h: 10 }]), 1), { pass: true, mismatched: 100, diffPercentage: 0.01 });
  const badge = page(1000, 1000, [{ x: 504, y: 504, w: 20, h: 20 }]);
  assert.deepEqual(pixelGate(base, badge, 1), { pass: false, mismatched: 400, diffPercentage: 0.04, localChange: { mass: 400, x: 496, y: 496, w: 32, h: 32, minMass: 300 } }, "400 changed px in one place fail a page under the share gate");
  assert.equal(pixelGate(base, badge, 2).pass, true, "at a device pixel ratio of 2 the cluster gate is 1,200 device px");
  assert.deepEqual(pixelGate(base, page(1000, 1000, [{ x: 0, y: 0, w: 40, h: 40 }]), 1), { pass: false, mismatched: 1600, diffPercentage: 0.16 });
  assert.equal(pixelGate(page(1000, 1000, [], 3), page(1000, 1000, [{ x: 0, y: 0, w: 40, h: 40 }], 3), 1).mismatched, 1600, "an RGB capture is compared as well");
  assert.deepEqual(pixelGate(base, page(1000, 1001), 1), { pass: false, reason: "Dimensions mismatch" });
});

test("changedBoxes boxes each change tight on the current capture, over the common top when the page grew, and draws nothing for a new width", () => {
  const base = page(1200, 2000);
  const one = changedBoxes(base, page(1200, 2000, [{ x: 600, y: 1000, w: 100, h: 50 }]), 1);
  assert.deepEqual({ boxes: one.boxes.map(round), regions: one.regions }, { boxes: [{ top: 493, left: 488.3, width: 106.7, height: 39, solid: true }], regions: 1 }, "scaled to 600 px wide, padded 7 px");
  const two = changedBoxes(base, page(1200, 2000, [{ x: 100, y: 200, w: 100, h: 50 }, { x: 800, y: 1600, w: 100, h: 50 }]), 1);
  assert.equal(two.boxes.length, 2);
  assert.equal(two.regions, 2);
  const grown = changedBoxes(base, page(1200, 2400, [{ x: 600, y: 1000, w: 100, h: 50 }]), 1);
  assert.deepEqual(grown.boxes.map(round), [{ top: 410.8, left: 488.3, width: 106.7, height: 32.5, solid: true }], "rows are thousandths of the taller current capture");
  assert.deepEqual(changedBoxes(base, page(1000, 2000, [{ x: 600, y: 1000, w: 100, h: 50 }]), 1), { boxes: [], regions: 0 });
  assert.deepEqual(changedBoxes(base, page(1200, 2000), 1), { boxes: [], regions: 0 });
});

test("the 600 px diff of two captures is made once: the judge's grounding and the boxes drawn read the same one", () => {
  const base = page(1200, 2000);
  const changed = page(1200, 2000, [{ x: 600, y: 1000, w: 100, h: 50 }]);
  const first = scaledDiff(base, changed);
  assert.ok(first !== undefined && first.total > 1000, "the 100 × 50 px block at half the size");
  assert.ok(scaledDiff(base, changed) === first, "asked again for the same two captures: the diff made before, not another");
  assert.equal(scaledDiff(base, page(1200, 2000))?.total, 0, "another capture against that baseline has a diff of its own");
  assert.equal(scaledDiff(base, page(1000, 2000)), undefined, "another width: none");
});

/** The boxes drawn, each by the name of the box it is in `named` (or its numbers) and its colour. */
const drawn = (c: Changes, named: Record<string, Box>): string[] =>
  c.boxes.map(({ solid, ...b }) => `${Object.entries(named).find(([, r]) => isDeepStrictEqual(round({ top: r.top, left: r.left, width: r.width, height: r.height }), round(b)))?.[0] ?? JSON.stringify(round(b))} ${solid ? "red" : "amber"}`);

test("with a judge's verdict, what it reported is drawn solid red and every other change dashed amber, as the earlier tester's failure picture is", () => {
  const base = page(1200, 2000);
  const two = page(1200, 2000, [{ x: 100, y: 200, w: 100, h: 50 }, { x: 800, y: 1600, w: 100, h: 50 }]);
  const [a, b] = changedBoxes(base, two, 1).boxes;
  const seam = { top: 700, left: 0, width: 1000, height: 20 };
  const nowhere = { top: 450, left: 450, width: 50, height: 20 };
  const named = { a, b, seam, nowhere };
  assert.deepEqual(drawn(changedBoxes(base, two, 1), named), ["a red", "b red"], "no judge: every change is the finding");
  assert.deepEqual(drawn(changedBoxes(base, two, 1, { box: b }), named), ["b red", "a amber"], "the change by the judge's box, first of two alike");
  assert.deepEqual(drawn(changedBoxes(base, two, 1, { box: nowhere }), named), ["a amber", "b amber", "nowhere red"], "a box by no change is drawn as the judge gave it");
  assert.deepEqual(drawn(changedBoxes(base, two, 1, { region: b, box: a }), named), ["a amber", "b red"], "the region it chose outranks its box");
  assert.deepEqual(drawn(changedBoxes(base, two, 1, { region: { ...seam, seam: true } }), named), ["a amber", "b amber", "seam red"], "a seam is drawn as it is");
  assert.deepEqual(drawn(changedBoxes(base, two, 1, { box: b, also: [{ ...seam, seam: true }, nowhere] }), named), ["b red", "a amber", "seam red", "nowhere red"], "and so are the regions of the further changes its reason names");
  assert.deepEqual(drawn(changedBoxes(base, page(1000, 2000), 1, { box: nowhere }), named), ["nowhere red"], "another width: the judge's box alone");

  // One big change and one too small to be boxed by its share, but a region of its own (400 px at 600 px wide).
  const big = page(1200, 2000, [{ x: 0, y: 0, w: 600, h: 300 }, { x: 1000, y: 1800, w: 40, h: 40 }]);
  const [c, d] = changedBoxes(base, big, 1).boxes;
  assert.deepEqual(drawn(changedBoxes(base, big, 1), { c, d }), ["c red", "d red"], "no judge: the small change beside a big one is boxed red too");
  assert.deepEqual(drawn(changedBoxes(base, big, 1, { box: c }), { c, d }), ["c red", "d amber"]);
  assert.deepEqual(drawn(changedBoxes(base, big, 1, { box: d }), { c, d }), ["c amber", "d red"], "the judge's box finds the small change");
  assert.deepEqual(drawn(changedBoxes(base, big, 1, { region: c, also: [d] }), { c, d }), ["c red", "d red"]);
});

test("notPng names a file that is no PNG", () => {
  assert.equal(notPng(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), undefined);
  assert.equal(notPng(Buffer.from("{}")), "not a valid PNG (2 bytes)");
  assert.equal(notPng(Buffer.from('{"capture_error":true}')), "not a valid PNG (bad signature)");
});
