import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pixels } from "../src/png.ts";
import { groundingOf } from "../src/visual/grounding.ts";

/** A page 480 px wide of text-like rows: each row of a segment is 48 cells of greys of its own, so every row has a signature of its own. */
function page(segments: { seed: number; rows: number }[]): Pixels {
  const width = 480;
  const height = segments.reduce((s, g) => s + g.rows, 0);
  const data = new Uint8Array(width * height * 3);
  let y = 0;
  for (const g of segments) {
    for (let r = 0; r < g.rows; r++, y++) {
      let state = (g.seed * 100_003 + r * 7_919) >>> 0;
      for (let c = 0; c < 48; c++) {
        state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
        data.fill((state >>> 16) & 0xff, (y * width + c * 10) * 3, (y * width + c * 10 + 10) * 3);
      }
    }
  }
  return { width, height, channels: 3, data };
}

test("rows only the new page has are an insertion seam: a numbered region of their own, with its evidence in the trail and the text and a close-up of its own", async () => {
  const g = await groundingOf(page([{ seed: 1, rows: 1000 }, { seed: 3, rows: 2000 }]), page([{ seed: 1, rows: 1000 }, { seed: 2, rows: 60 }, { seed: 3, rows: 2000 }]), 1);
  assert.deepEqual(g.insertBands, [{ y0: 1000, y1: 1059, h: 60, gapNewLen: 60 }]);
  const no = g.insertSeamNos[0];
  assert.deepEqual(g.promptRegions[no - 1], { top: 313.7, left: 0, width: 1000, height: 45.8 });
  assert.ok(g.trail.includes("mechanical insertion evidence: rows y≈1000-1059px exist only in the new version (content inserted there; content below is baseline content shifted down)"));
  assert.match(g.text, new RegExp(`Region ${no}: .* — MECHANICAL INSERTION EVIDENCE: rows y≈1000-1059px of Image 2 exist ONLY in the new version`));
  assert.ok(g.crops.some((c) => c.label.startsWith(`Region ${no} INSERTION SEAM: rows y≈1000-1059px of Image 2`)), "a seam always ships its crop");
  assert.equal(g.heightsDiffer, true);
  assert.deepEqual(g.tailIdentity, { kPx: 412, mismatchPx: 0 }, "60 rows taller, 92 rows past the compared top, 200 more: the same when aligned at the bottom");
  assert.match(g.text, /NOTE: the page HEIGHT changed between versions \(baseline 3000px vs new 3060px\), so rows below y=950 \(0-1000, Image 2 frame\) could not be compared top-aligned. HOWEVER, mechanical verification PROVED the bottom 412px/);
  assert.match(g.text, /Region 1: .* — MECHANICAL RESHUFFLE EVIDENCE: 100% of this region's baseline content is present in the new version at shifted positions/, "the content pushed down is found again");

  const appended = await groundingOf(page([{ seed: 1, rows: 3000 }]), page([{ seed: 1, rows: 3000 }, { seed: 2, rows: 500 }]), 1);
  assert.equal(appended.tailIdentity, null);
  assert.match(appended.text, /NOTE: the page HEIGHT changed between versions, so rows below y=\d+ \(0-1000, Image 2 frame\) could NOT be pixel-compared/);
  assert.ok(appended.crops.at(-1)?.label.startsWith("PAGE-BOTTOM pair: the LAST 2400px of each page"), "the uncompared bottom is shown, last");
});

test("baseline rows the new page lacks, found nowhere else on it, with the page shorter by as much, are a deletion seam; when everything below a height change is the same content moved, that is proven", async () => {
  const g = await groundingOf(page([{ seed: 1, rows: 1000 }, { seed: 2, rows: 100 }, { seed: 3, rows: 1900 }]), page([{ seed: 1, rows: 1000 }, { seed: 3, rows: 1900 }]), 1);
  assert.deepEqual(g.deleteBands, [{ y0: 1000, y1: 1099, h: 100, n0: 1000, n1: 1000, elsewhere: 0 }]);
  assert.ok(g.trail.includes("mechanical deletion evidence: baseline rows y≈1000-1099px have no counterpart in the new version and do not reappear elsewhere on the new page (0% at best at one offset; removed at new y≈1000px)"));
  assert.match(g.text, /MECHANICAL DELETION EVIDENCE: rows y≈1000-1099px of Image 1 \(baseline\) have NO counterpart/);
  assert.equal(g.shiftIdentity, null, "1,900 identical rows are under the proof's 4,000");

  const moved = await groundingOf(page([{ seed: 1, rows: 1000 }, { seed: 2, rows: 100 }, { seed: 3, rows: 4500 }]), page([{ seed: 1, rows: 1000 }, { seed: 4, rows: 40 }, { seed: 3, rows: 4500 }]), 1);
  assert.deepEqual(moved.shiftIdentity, { px: 4500, topN: (1040 / 5540) * 1000, mismatchPx: 0, deltaPx: 60, dirWord: "higher", causeWord: "shorter" });
  assert.ok(moved.trail.includes("mechanical displacement proof: the bottom 4500px of both pages are identical when aligned at the page bottom (0 differing px) — every section below y≈1040px of the new page is the SAME content sitting 60px higher, not added, removed, or changed"));
  assert.match(moved.text, /Mechanical verification PROVED that the bottom 4500px of the two pages are IDENTICAL when aligned at the page bottom/);
  assert.ok(!moved.crops.some((c) => c.label.startsWith("PAGE-BOTTOM")), "a proven bottom needs no close-up");
});

test("pages of the same height with one small change: one region, its close-up where it shows more than the shrunk page, nothing about heights, and crops that are PNGs", async () => {
  const base = page([{ seed: 1, rows: 13_000 }]);
  const changed = page([{ seed: 1, rows: 13_000 }]);
  for (let y = 6500; y < 6540; y++) changed.data.fill(0, (y * 480 + 100) * 3, (y * 480 + 160) * 3);
  const g = await groundingOf(base, changed, 1);
  assert.equal(g.regions.length, 1);
  assert.deepEqual([g.heightsDiffer, g.tailZone, g.insertBands, g.deleteBands], [false, null, [], []]);
  assert.deepEqual(g.crops.map((c) => c.label), [`Region 1: top=${g.promptRegions[0].top},left=${g.promptRegions[0].left},width=${g.promptRegions[0].width},height=${g.promptRegions[0].height}`]);
  assert.match(g.text, /^\n\n## PIXEL-DIFF GROUND TRUTH\nAutomated pixel comparison found changed pixels ONLY inside these NUMBERED regions of Image 2/);
  assert.ok(!g.text.includes("NOTE:"));
  for (const png of [g.context.baseline, g.crops[0].baseline, g.crops[0].current]) assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal((await groundingOf(base, page([{ seed: 1, rows: 13_000 }]), 1)).text, "", "no change, nothing to say");
  const small = page([{ seed: 1, rows: 3000 }]);
  assert.deepEqual((await groundingOf(small, page([{ seed: 1, rows: 3000 }]), 1)).crops, [], "a page under the pixel budget is shown whole at full size: no crop shows more");
});

test("a page's grounding leaves the run going: its pictures are deflated off the main thread, so a timer fires while it is made", async () => {
  const changed = page([{ seed: 1, rows: 3000 }]);
  for (let y = 1500; y < 1540; y++) changed.data.fill(0, (y * 480 + 100) * 3, (y * 480 + 160) * 3);
  let turns = 0;
  const timer = setInterval(() => turns++, 1);
  try {
    await groundingOf(page([{ seed: 1, rows: 3000 }]), changed, 1);
  } finally {
    clearInterval(timer);
  }
  assert.ok(turns > 0, "the event loop turned while the two pages were written as PNGs");
});
