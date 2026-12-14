// A capture against its baseline: the two pixel gates, and the boxes of what changed (one tight box a dominant change, one box
// over changes spread out, and a box for every other change big enough to be a region of its own), solid red where a judge put
// what it reported and dashed amber elsewhere, as the earlier visual tester draws its failure picture.
import type { Pixels } from "../png.ts";
import pixelmatch from "../vendor/pixelmatch/index.js";
import { resize } from "./resample.ts";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Why a file is no screenshot to compare, or undefined for a PNG (decoded only after this, never a stray file). */
export function notPng(file: Buffer): string | undefined {
  if (file.length >= 8 && file.subarray(0, 8).equals(PNG_MAGIC)) return undefined;
  return `not a valid PNG (${file.length < 8 ? `${file.length} bytes` : "bad signature"})`;
}

/** Four bytes a pixel, as pixelmatch reads them. */
export function rgba(p: Pixels): Uint8Array {
  if (p.channels === 4) return p.data;
  const out = new Uint8Array(p.width * p.height * 4);
  for (let i = 0, j = 0; i < p.data.length; i += 3, j += 4) {
    out[j] = p.data[i];
    out[j + 1] = p.data[i + 1];
    out[j + 2] = p.data[i + 2];
    out[j + 3] = 255;
  }
  return out;
}

/** pixelmatch draws a changed pixel red, an anti-aliased one yellow and the rest faded grey. */
export const isRed = (o: Uint8Array, i: number): boolean => o[i] > 150 && o[i + 1] < 100 && o[i + 2] < 100;

// The localized-change gate: 300 changed CSS px in one cluster send a page under the share gate to a closer look (set from
// 153 desktop pairs: a countdown peaked at 175, a removed footer link line was about 500). Device pixels: 16 px cells with
// at least 4 changed pixels, merged with their neighbours.
const LOCAL_MIN_CSS = 300;
const GATE_CELL = 16;
const GATE_HOT_MIN = 4;
const BAND = 512;

/** The cells of `hot` and their neighbours (one cell around), which joins the fragments of one changed item. */
function dilate(hot: Uint8Array, gw: number, gh: number): Uint8Array {
  const conn = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      if (!hot[gy * gw + gx]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const ny = gy + dy;
          const nx = gx + dx;
          if (nx >= 0 && ny >= 0 && nx < gw && ny < gh) conn[ny * gw + nx] = 1;
        }
      }
    }
  }
  return conn;
}

interface Blob {
  /** Changed pixels in the blob's hot cells. */
  mass: number;
  /** The hot cells' extent, in cells. */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** The connected blobs of `conn` (8 neighbours), each with the mass and extent of its hot cells. */
function blobs(conn: Uint8Array, hot: Uint8Array, cells: Int32Array, gw: number, gh: number): Blob[] {
  const label = new Uint8Array(gw * gh);
  const found: Blob[] = [];
  const stack: number[] = [];
  for (let c = 0; c < gw * gh; c++) {
    if (!conn[c] || label[c]) continue;
    label[c] = 1;
    stack.length = 0;
    stack.push(c);
    const b: Blob = { mass: 0, x0: gw, x1: -1, y0: gh, y1: -1 };
    while (stack.length > 0) {
      const cur = stack.pop() as number;
      const cx = cur % gw;
      const cy = (cur / gw) | 0;
      if (hot[cur]) {
        b.mass += cells[cur];
        b.x0 = Math.min(b.x0, cx);
        b.x1 = Math.max(b.x1, cx);
        b.y0 = Math.min(b.y0, cy);
        b.y1 = Math.max(b.y1, cy);
      }
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx;
          const ny = cy + dy;
          if ((dx === 0 && dy === 0) || nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const nc = ny * gw + nx;
          if (conn[nc] && !label[nc]) {
            label[nc] = 1;
            stack.push(nc);
          }
        }
      }
    }
    if (b.mass > 0) found.push(b);
  }
  return found;
}

/** The largest cluster of changed pixels at full size, band by band into a small output buffer. */
function largestCluster(d1: Uint8Array, d2: Uint8Array, w: number, h: number): { mass: number; x: number; y: number; w: number; h: number } | undefined {
  const gw = Math.ceil(w / GATE_CELL);
  const gh = Math.ceil(h / GATE_CELL);
  const cells = new Int32Array(gw * gh);
  const out = new Uint8Array(w * Math.min(BAND, h) * 4);
  for (let y0 = 0; y0 < h; y0 += BAND) {
    const bh = Math.min(BAND, h - y0);
    const o = out.subarray(0, w * bh * 4);
    pixelmatch(d1.subarray(y0 * w * 4, (y0 + bh) * w * 4), d2.subarray(y0 * w * 4, (y0 + bh) * w * 4), o, w, bh, { threshold: 0.1 });
    for (let y = 0; y < bh; y++) {
      const row = (((y0 + y) / GATE_CELL) | 0) * gw;
      for (let x = 0; x < w; x++) if (isRed(o, (y * w + x) * 4)) cells[row + ((x / GATE_CELL) | 0)]++;
    }
  }
  const hot = Uint8Array.from(cells, (n) => (n >= GATE_HOT_MIN ? 1 : 0));
  const top = blobs(dilate(hot, gw, gh), hot, cells, gw, gh).reduce<Blob | undefined>((best, b) => (best === undefined || b.mass > best.mass ? b : best), undefined);
  return top && { mass: top.mass, x: top.x0 * GATE_CELL, y: top.y0 * GATE_CELL, w: (top.x1 - top.x0 + 1) * GATE_CELL, h: (top.y1 - top.y0 + 1) * GATE_CELL };
}

export interface Gate {
  /** Under 0.1% of the page changed and no cluster of 300 CSS px or more. */
  pass: boolean;
  /** Set when the two captures differ in size, which no share compares. */
  reason?: "Dimensions mismatch";
  mismatched?: number;
  /** Changed pixels as a percentage of the page, three decimals. */
  diffPercentage?: number;
  /** The cluster that failed a page under the share gate, in device pixels. */
  localChange?: { mass: number; x: number; y: number; w: number; h: number; minMass: number };
}

/** The pixel gates at full size; `dpr` is the capture's device pixel ratio (the cluster gate counts CSS pixels). */
export function pixelGate(baseline: Pixels, current: Pixels, dpr: number): Gate {
  if (baseline.width !== current.width || baseline.height !== current.height) return { pass: false, reason: "Dimensions mismatch" };
  const { width, height } = baseline;
  const d1 = rgba(baseline);
  const d2 = rgba(current);
  const mismatched = pixelmatch(d1, d2, undefined, width, height, { threshold: 0.1 });
  const share = (mismatched / (width * height)) * 100;
  const gate: Gate = { pass: share < 0.1, mismatched, diffPercentage: Number.parseFloat(share.toFixed(3)) };
  const minMass = LOCAL_MIN_CSS * dpr * dpr;
  if (gate.pass && mismatched >= minMass) {
    const top = largestCluster(d1, d2, width, height);
    if (top && top.mass >= minMass) {
      gate.pass = false;
      gate.localChange = { ...top, minMass };
    }
  }
  return gate;
}

/** A box on the current capture, each side in thousandths of its width or height. */
export interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

// The 600 px diff: pixelmatch on both captures scaled to 600 px wide, 8 px cells with at least 2 changed pixels, merged with
// their neighbours, as the earlier visual tester does it for its judge and its highlights alike.
const DIFF_WIDTH = 600;
const CELL = 8;
const HOT_MIN = 2;
const PAD = 0.012; // padding on both axes, a fraction of the diff's width

/** Two captures of one layout compared at 600 px wide over their common top. */
export interface ScaledDiff {
  /** 1 where a pixel changed, row after row, `w` × `h`. */
  red: Uint8Array;
  w: number;
  h: number;
  total: number;
  /** Changed pixels in each row of the diff. */
  rows: Uint32Array;
  /** The current capture's whole height at the diff's scale: a box's rows are thousandths of it. */
  normH: number;
  /** The captures' heights differ at the diff's scale: only their common top was compared. */
  heightsDiffer: boolean;
}

/** A capture's height at the diff's width. */
const diffHeight = (p: Pixels): number => (p.width > DIFF_WIDTH ? Math.round((p.height * DIFF_WIDTH) / p.width) : p.height);

/**
 * The diff last made against a baseline: a changed page's diff is read by the judge's grounding and again by the boxes drawn.
 * ponytail: kept by the two objects, not by their pixels: a capture changed in place would get the diff made before; nothing changes one.
 */
const made = new WeakMap<Pixels, { current: Pixels; diff: ScaledDiff }>();

/** The changed pixels of two captures of the same width, compared at 600 px wide over their common top; undefined for another width, a new layout. */
export function scaledDiff(baseline: Pixels, current: Pixels): ScaledDiff | undefined {
  if (baseline.width !== current.width) return undefined;
  const kept = made.get(baseline);
  if (kept?.current === current) return kept.diff;
  const commonH = Math.min(baseline.height, current.height);
  const scaled = (p: Pixels): Pixels => resize(p.height === commonH ? p : { ...p, height: commonH, data: p.data.subarray(0, p.width * commonH * p.channels) }, DIFF_WIDTH);
  const b = scaled(baseline);
  const { width: w, height: h } = b;
  const diff = new Uint8Array(w * h * 4);
  pixelmatch(rgba(b), rgba(scaled(current)), diff, w, h, { threshold: 0.1 });
  const red = new Uint8Array(w * h);
  const rows = new Uint32Array(h);
  let total = 0;
  for (let i = 0; i < w * h; i++) {
    if (!isRed(diff, i * 4)) continue;
    red[i] = 1;
    rows[(i / w) | 0]++;
    total++;
  }
  const result = { red, w, h, total, rows, normH: diffHeight(current), heightsDiffer: diffHeight(baseline) !== diffHeight(current) };
  made.set(baseline, { current, diff: result });
  return result;
}

/** A blob of changed pixels: its mass and the tight extent of its red pixels, in diff pixels. */
interface Comp {
  mass: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** The diff's blobs, heaviest first (ties in the order they were found). */
function comps(d: ScaledDiff): Comp[] {
  const { red, w, h } = d;
  const gw = Math.ceil(w / CELL);
  const gh = Math.ceil(h / CELL);
  const cells = new Int32Array(gw * gh);
  for (let y = 0; y < h; y++) {
    const gy = (y / CELL) | 0;
    for (let x = 0; x < w; x++) if (red[y * w + x]) cells[gy * gw + ((x / CELL) | 0)]++;
  }
  const hot = Uint8Array.from(cells, (n) => (n >= HOT_MIN ? 1 : 0));
  const found = blobs(dilate(hot, gw, gh), hot, cells, gw, gh).map((b) => {
    // The blob's tight extent of red pixels within its cells.
    const x0 = b.x0 * CELL;
    const x1 = Math.min(w - 1, (b.x1 + 1) * CELL - 1);
    const y0 = b.y0 * CELL;
    const y1 = Math.min(h - 1, (b.y1 + 1) * CELL - 1);
    let left = w;
    let right = 0;
    let top = h;
    let bottom = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (!red[y * w + x]) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    return left > right ? { mass: b.mass, top: y0, bottom: y1, left: x0, right: x1 } : { mass: b.mass, top, bottom, left, right };
  });
  return found.toSorted((a, b) => b.mass - a.mass);
}

/** A blob's extent padded and in thousandths of the current capture. */
function normalized(d: ScaledDiff, b: { top: number; bottom: number; left: number; right: number }): Box {
  const pad = Math.round(d.w * PAD);
  const top = Math.max(0, b.top - pad);
  const bottom = Math.min(d.h - 1, b.bottom + pad);
  const left = Math.max(0, b.left - pad);
  const right = Math.min(d.w - 1, b.right + pad);
  return { top: (top / d.normH) * 1000, left: (left / d.w) * 1000, width: ((right - left + 1) / d.w) * 1000, height: ((bottom - top + 1) / d.normH) * 1000 };
}

// The regions a judge is told about (the earlier tester's AI vision check): every blob with 2% of the diff, then any other with
// 150 changed CSS px, distinct objects narrower than half the page first, at most 12, numbered heaviest first.
const GROUND_MIN_SHARE = 0.02;
const GROUND_MAX = 12;

/** The numbered regions of a diff: `minAbsPx` is 150 CSS px in diff pixels. */
export function judgeRegions(d: ScaledDiff, minAbsPx: number): Box[] {
  const all = comps(d);
  if (all.length === 0) return [];
  const mass = all.reduce((s, c) => s + c.mass, 0);
  const big = (c: Comp): boolean => c.mass / mass >= GROUND_MIN_SHARE;
  const qual = all.filter((c) => big(c) || c.mass >= minAbsPx);
  const kept = qual.filter(big).slice(0, GROUND_MAX);
  for (const c of qual) if (kept.length < GROUND_MAX && !kept.includes(c) && c.right - c.left + 1 < d.w * 0.5) kept.push(c);
  for (const c of qual) if (kept.length < GROUND_MAX && !kept.includes(c)) kept.push(c);
  kept.sort((a, b) => b.mass - a.mass);
  return (kept.length > 0 ? kept : [all[0]]).map((c) => normalized(d, c));
}

// The boxes drawn on a failed page (the earlier tester's failure picture): one tight box a dominant change, one box over changes
// spread out.
const DOM_SHARE = 0.4; // the top blob's share of the diff that makes it the one dominant change
const DOM_RATIO = 3; // ...or three times the second
const KEEP_SHARE = 0.1; // further blobs boxed tight from this share of the diff
const KTIGHT = 4; // at most this many tight boxes
const SUBST_SHARE = 0.05; // a blob counts toward the enclosing box from this share
const REGION_MIN_SHARE = 0.02; // a blob is a region of its own from this share of the diff...

/** A blob as a box, with its share of the diff and whether a judge is told of it as a region. */
export interface DiffBlob extends Box {
  share: number;
  qual: boolean;
}

/**
 * The earlier tester's box clustering: the boxes to draw and every blob. `modelBox`, the judge's own box, breaks a near tie
 * between the two heaviest blobs (the second at 70% of the first or more) toward the one it overlaps more.
 */
export function drawnBoxes(d: ScaledDiff, minAbsPx: number, modelBox?: Box): { boxes: Box[]; blobs: DiffBlob[] } {
  const all = comps(d);
  if (all.length === 0) return { boxes: [], blobs: [] };
  if (modelBox !== undefined && modelBox.width > 0 && modelBox.height > 0 && all.length >= 2 && all[1].mass >= 0.7 * all[0].mass) {
    const mTop = (modelBox.top / 1000) * d.normH;
    const mBot = ((modelBox.top + modelBox.height) / 1000) * d.normH;
    const ov = (c: Comp): number => Math.max(0, Math.min(c.bottom, mBot) - Math.max(c.top, mTop));
    if (ov(all[1]) > ov(all[0])) [all[0], all[1]] = [all[1], all[0]];
  }
  const [topc] = all;
  const second = all[1]?.mass ?? 0;
  let rects: Comp[];
  if (topc.mass / d.total >= DOM_SHARE || topc.mass >= DOM_RATIO * second) {
    rects = [topc];
    for (let i = 1; i < all.length && rects.length < KTIGHT; i++) if (all[i].mass / d.total >= KEEP_SHARE) rects.push(all[i]);
  } else {
    // Mass spread over many blobs (rotation, reflow): one box over the significant ones.
    let enc = all.filter((c) => c.mass / d.total >= SUBST_SHARE);
    if (enc.length === 0) enc = all.slice(0, 3);
    rects = [{ mass: 0, top: Math.min(...enc.map((c) => c.top)), bottom: Math.max(...enc.map((c) => c.bottom)), left: Math.min(...enc.map((c) => c.left)), right: Math.max(...enc.map((c) => c.right)) }];
  }
  const mass = all.reduce((s, c) => s + c.mass, 0);
  return {
    boxes: rects.map((c) => normalized(d, c)),
    blobs: all.map((c) => ({ ...normalized(d, c), share: c.mass / d.total, qual: c.mass / mass >= REGION_MIN_SHARE || (minAbsPx > 0 && c.mass >= minAbsPx) })),
  };
}

/** 150 changed CSS px in diff pixels: what makes a blob a region however small its share. */
export const regionMinPx = (d: ScaledDiff, dpr: number, currentWidth: number): number => 150 * dpr * dpr * (d.w / currentWidth) ** 2;

/** Where a judge put what it reported, in thousandths of the current capture. A region of rows inserted or deleted is a seam. */
export interface Judged {
  /** The judge's own box. */
  box?: Box;
  /** The numbered region it chose. */
  region?: Box & { seam?: boolean };
  /** The regions of the further changes its reason names ("Also: …"). */
  also?: (Box & { seam?: boolean })[];
}

/** A box to draw: solid red over what was reported, dashed amber over a change judged noise. */
export interface Highlight extends Box {
  solid: boolean;
}

export interface Changes {
  /** The boxes to draw on the current capture, in the order they are drawn; with no judge, every change is the finding. */
  boxes: Highlight[];
  /** The changed regions a judge would be told about (at most 12). */
  regions: number;
}

const EXTRA_MAX = 12;
const TOLX = 30; // how far beside the judge's box a box still counts as its, in thousandths of the width
export const overlapArea = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top)) * Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
const sized = <T extends Box>(b: T | undefined): T | undefined => (b !== undefined && b.width > 0 && b.height > 0 ? b : undefined);
/** At least half of `c` lies in `r`. */
const inside = (c: Box, r: Box): boolean => overlapArea(c, r) >= 0.5 * c.width * c.height;
const sameRect = (a: Box, b: Box): boolean =>
  Math.abs(a.top - b.top) < 2 && Math.abs(a.left - b.left) < 2 && Math.abs(a.top + a.height - b.top - b.height) < 2 && Math.abs(a.left + a.width - b.left - b.width) < 2;

/**
 * Where a capture differs from its baseline, and which change is what `judged` reported (the earlier tester's failure page).
 * Captures of the same width are compared over their common top, the boxes normalized to the current capture's full height; a
 * different width is a new layout, where only the judge's own box is drawn.
 */
export function changedBoxes(baseline: Pixels, current: Pixels, dpr: number, judged: Judged = {}): Changes {
  const mb = sized(judged.box);
  const region = sized(judged.region);
  const also = (judged.also ?? []).filter((r) => sized(r) !== undefined);
  const d = scaledDiff(baseline, current);
  let boxes: Box[] = [];
  let found: DiffBlob[] = [];
  if (d !== undefined && d.total > 0) ({ boxes, blobs: found } = drawnBoxes(d, regionMinPx(d, dpr, current.width), mb));
  // No change at the diff's scale: the judge's box is drawn as it gave it, except beside a region it chose.
  if (boxes.length === 0 && mb !== undefined && region === undefined) boxes = [mb];
  // How far above or below the judge's box a box still counts as its: about 120 px of the page.
  const tolY = Math.min(30, Math.max(6, (120 / current.height) * 1000));
  const nearJudged = (b: Box): boolean =>
    mb !== undefined && b.top < mb.top + mb.height + tolY && b.top + b.height > mb.top - tolY && b.left < mb.left + mb.width + TOLX && b.left + b.width > mb.left - TOLX;
  let anchors: Box[] = [];
  let primary: boolean[];
  if (region !== undefined) {
    if (region.seam === true) anchors = [region];
    else {
      // The blobs lying mostly inside the region, by their overlap with it, down to a fifth of the best; with none, the region.
      const hits = found.map((c) => ({ c, ia: overlapArea(c, region) })).filter((x) => inside(x.c, region)).toSorted((a, b) => b.ia - a.ia);
      anchors = hits.length > 0 ? hits.filter((x) => x.ia >= hits[0].ia * 0.2).slice(0, 3).map((x) => x.c) : [region];
    }
    boxes = boxes.filter((b) => !anchors.some((a) => sameRect(a, b)));
    primary = boxes.map(() => false);
  } else if (mb === undefined) primary = boxes.map(() => true);
  else {
    primary = boxes.map(nearJudged);
    if (!primary.includes(true)) {
      // No drawn box is by the judge's: the blobs that are (a change too small to be boxed), or the judge's box itself.
      const hits = found.filter(nearJudged).toSorted((a, b) => b.share - a.share).slice(0, 3);
      anchors = hits.length > 0 ? hits : [mb];
    }
  }
  // The further changes named: the blobs mostly inside each region, heaviest first, or the region; a seam as it is.
  const alsoAnchors = also.flatMap((r): Box[] => {
    if (r.seam === true) return [r];
    const hits = found.filter((c) => inside(c, r)).toSorted((a, b) => b.share - a.share).slice(0, 3);
    return hits.length > 0 ? hits : [r];
  });
  const kept = boxes.map((b) => !alsoAnchors.some((a) => sameRect(a, b)));
  boxes = boxes.filter((_, i) => kept[i]);
  primary = primary.filter((_, i) => kept[i]);
  // Every other region nothing drawn covers gets a box too, so a small change beside a big one is seen.
  const drawn = [...boxes, ...anchors, ...alsoAnchors, ...(region === undefined ? [] : [region]), ...also];
  const extra = found.filter((c) => c.qual && !drawn.some((b) => overlapArea(c, b) >= 0.6 * c.width * c.height)).slice(0, EXTRA_MAX);
  const extraSolid = region === undefined && mb === undefined;
  const box = (b: Box, solid: boolean): Highlight => ({ top: b.top, left: b.left, width: b.width, height: b.height, solid });
  return {
    boxes: [...boxes.map((b, i) => box(b, primary[i])), ...extra.map((b) => box(b, extraSolid)), ...anchors.map((b) => box(b, true)), ...alsoAnchors.map((b) => box(b, true))],
    regions: Math.min(12, found.filter((c) => c.qual).length),
  };
}
