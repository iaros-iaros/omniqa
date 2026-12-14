// What the judge of a changed page is shown and told before it answers, ported from the earlier tester's AI vision check up to
// its first model call: the two pages shrunk to the request's budget; the numbered regions where pixels changed; the rows only
// one version has (insertion and deletion seams); a strip at the page bottom the regions leave out; the proofs that a page's
// bottom, or everything below a height change, is unchanged; the close-up crop pairs; the reshuffle evidence of giant regions;
// and the text that says all of it. Every threshold, label and sentence is the tester's.
import { encodeAsSharp, type Pixels } from "../png.ts";
import pixelmatch from "../vendor/pixelmatch/index.js";
import { judgeRegions, regionMinPx, scaledDiff, type Box } from "./compare.ts";
import { greyscale, resize } from "./resample.ts";

/** A rectangle of native pixels. */
export interface Rect {
  left: number;
  top: number;
  w: number;
  h: number;
}

/** A pixel-diff region the judge is told about, in thousandths of the current capture; the tail zone and the seams say what they are. */
export interface Cluster extends Box {
  /** The rows under the common top of two captures of different heights, never compared. */
  tail?: true;
  /** Rows only the current capture has: native rows y0 to y1. */
  insert?: { y0: number; y1: number; h: number; gapNewLen: number };
  /** Baseline rows y0 to y1 the current capture lacks, which stood at its rows n0 to n1. */
  del?: { y0: number; y1: number; h: number; n0: number; n1: number; elsewhere: number };
  /** The last 420 px of the page, changed where no region reaches. */
  bottomStrip?: true;
}

export interface CropPair {
  label: string;
  baseline: Buffer;
  current: Buffer;
}

export interface Grounding {
  baseline: { width: number; height: number };
  current: { width: number; height: number };
  /** The device pixel ratio of the captures. */
  dpr: number;
  /** The two whole pages as the judge sees them: PNGs shrunk to the request's budget. */
  context: { baseline: Buffer; current: Buffer };
  /** Every cluster in order, the tail zone included; null when the diff is unusable (another width: a new layout). */
  clusters: Cluster[] | null;
  /** The numbered regions: the clusters without the tail zone. */
  regions: Cluster[];
  /** The regions as the judge is told them, rounded. */
  promptRegions: Box[];
  tailZone: Cluster | null;
  heightsDiffer: boolean;
  /** Where the compared rows end, in thousandths of the current capture. */
  overlapEndN: number;
  insertBands: { y0: number; y1: number; h: number; gapNewLen: number }[];
  deleteBands: { y0: number; y1: number; h: number; n0: number; n1: number; elsewhere: number }[];
  insertSeamNos: number[];
  deleteSeamNos: number[];
  /** The bottom kPx rows of both pages proven unchanged when aligned at the page bottom. */
  tailIdentity: { kPx: number; mismatchPx: number } | null;
  /** Everything below topN (thousandths of the current capture) proven the same content, moved deltaPx up or down. */
  shiftIdentity: { px: number; topN: number; mismatchPx: number; deltaPx: number; dirWord: "higher" | "lower"; causeWord: "shorter" | "taller" } | null;
  /** The regions wholly inside the displaced zone. */
  shiftProvenRegionNos: number[];
  /** Region number to the share of its baseline tiles found elsewhere in the current capture. */
  reshuffleEvidence: Record<number, number>;
  crops: CropPair[];
  /** The grounding appended to the judge's system prompt. */
  text: string;
  /** The machine checks so far, for the verification trail. */
  trail: string[];
  align: { coverage: number | null; skipReason: string | null; deleteGaps: number };
  /** Base64 bytes of the pictures the judge's request carries. */
  payloadB64: number;
  /** A crop of either capture as the judge's probes see it: native pixels, shrunk to the crop cap, as PNG. */
  crop(target: "baseline" | "current", r: Rect): Promise<Buffer>;
}

const b64len = (buf: Buffer): number => Math.ceil(buf.length / 3) * 4;

/** Rows top to top + h, all columns: a view, no copy. */
const rows = (p: Pixels, top: number, h: number): Pixels => ({ ...p, height: h, data: p.data.subarray(top * p.width * p.channels, (top + h) * p.width * p.channels) });

/** A rectangle of a capture, copied. */
function extract(p: Pixels, r: Rect): Pixels {
  if (r.left === 0 && r.w === p.width) return rows(p, r.top, r.h);
  const data = new Uint8Array(r.w * r.h * p.channels);
  for (let y = 0; y < r.h; y++) data.set(p.data.subarray(((r.top + y) * p.width + r.left) * p.channels, ((r.top + y) * p.width + r.left + r.w) * p.channels), y * r.w * p.channels);
  return { width: r.w, height: r.h, channels: p.channels, data };
}

/** sharp's `resize(width, height, { fit: "fill" }).greyscale()` at the native height: every row of a capture's grey copy kept, `width` columns. */
const greyColumns = (grey: Pixels, width: number): Uint8Array => resize(grey, width, grey.height).data;

/** Four bytes a pixel for rows top to top + h. */
function rgbaRows(p: Pixels, top: number, h: number): Uint8Array {
  const src = rows(p, top, h);
  if (p.channels === 4) return src.data;
  const out = new Uint8Array(p.width * h * 4);
  for (let i = 0, j = 0; j < out.length; i += 3, j += 4) {
    out[j] = src.data[i];
    out[j + 1] = src.data[i + 1];
    out[j + 2] = src.data[i + 2];
    out[j + 3] = 255;
  }
  return out;
}

// Row-alignment seams.
const ALIGN_SIGW = 48;
const ALIGN_QSHIFT = 4;
const ALIGN_LOWINFO = 6;
const ALIGN_FUZZY = 10;
const ALIGN_MERGE = 24;
const ALIGN_MIN_H = 8;
const ALIGN_MIN_GAP = 12;
const ALIGN_MAX_BANDS = 2;
const ALIGN_MAX_BAND_H = 400;
const ALIGN_PAD_PX = 40;
const ALIGN_FLANK = 300;
const DEL_MAX_BAND_H = 2000;
const DEL_RED_REACH_PX = 300;
const DEL_MIN_ROWS = 20;
const DEL_NET_TOL_PX = 40;
const DEL_ELSEWHERE_MAX = 0.5;
/** Each row signature of a page with its row where it is unique among the content rows, -1 where it repeats. */
function uniq(m: { sig: string[]; low: Uint8Array }): Map<string, number> {
  const cnt = new Map<string, number>();
  for (let y = 0; y < m.sig.length; y++) {
    if (m.low[y]) continue;
    const k = m.sig[y];
    cnt.set(k, cnt.has(k) ? -1 : y);
  }
  return cnt;
}

// The bottom strip.
const BOTTOM_STRIP_PX = 420;
const BOTTOMSTRIP_MIN_RED = 400;
// Crops.
const CROP_MAX = 3;
const CROP_PAD_PX = 24;
const CROP_MIN_W = 200;
const CROP_MIN_H = 120;
const CROP_MAX_PIXELS = 1_200_000;
const HEADER_STRIP_PX = 260;
const COMPACT_CROP_PX = 480_000;
const COMPACT_EXTRA_MAX = 8;
const DEL_CROP_CTX_PX = 200;
const GIANT_N = 150;
const FRONT_CTX_PX = 350;
const FRONT_H_PX = 1400;
const TAILCROP_PX = 2400;
// The proofs.
const TAILCMP_MAX_MISMATCH = 0.0005;
const TAILCMP_MAX_ABS_PX = 2500;
const TAILCMP_MARGIN_PX = 200;
const TAILCMP_MAX_ROWS = 6000;
const SHIFTID_W = 600;
const SHIFTID_ROW_MAX = 3;
const SHIFTID_TOTAL_MAX = 120;
const SHIFTID_MIN_PX = 4000;
// Reshuffle evidence.
const RESHUFFLE_MIN_SHARE = 0.5;
const TILE = 32;
const NEW_STRIDE = 8;
const ANALYSIS_W = 512;
const HAM_MAX = 10;
// The request's budgets, in base64 bytes: the context pair alone, and every picture of one request (the judge's first host refuses
// more than 30 MiB of images).
// ponytail: the budgets count PNGs deflated by node:zlib, about 5% larger than sharp's zlib-ng at the same level, so a heavy page
// meets them a little sooner than the earlier tester's did (4 of 60 replayed pages); the same sizes would need zlib-ng's deflate.
const CONTEXT_B64_BUDGET = 14 * 1024 * 1024;
const TOTAL_B64_BUDGET = 28 * 1024 * 1024;

/**
 * What the judge is shown and told about `current` against `baseline`, captured at device pixel ratio `dpr`: a phone's captures (2 or
 * more) are shrunk to 1,000 px wide and 4,000,000 px for the whole pages, a desktop's to 1,280 px and 6,000,000 px.
 */
export async function groundingOf(baseline: Pixels, current: Pixels, dpr: number): Promise<Grounding> {
  const bMeta = { width: baseline.width, height: baseline.height };
  const nMeta = { width: current.width, height: current.height };
  const MAX_WIDTH = dpr >= 2 ? 1000 : 1280;
  const MAX_PIXELS = dpr >= 2 ? 4_000_000 : 6_000_000;
  const trail: string[] = [];

  // Context images: shrunk by pixel area and width cap, then again until the pair leaves room for the close-ups.
  const shrinkToBudget = (p: Pixels, pixelBudget: number): Promise<Buffer> => {
    const scale = Math.min(1, Math.sqrt(pixelBudget / (p.width * p.height)));
    return encodeAsSharp(resize(p, Math.min(MAX_WIDTH, Math.max(1, Math.round(p.width * scale)))));
  };
  let [a, b] = await Promise.all([shrinkToBudget(baseline, MAX_PIXELS), shrinkToBudget(current, MAX_PIXELS)]);
  let ctxPixelBudget = MAX_PIXELS;
  for (let i = 0; i < 2 && b64len(a) + b64len(b) > CONTEXT_B64_BUDGET; i++) {
    ctxPixelBudget = Math.round(ctxPixelBudget * 0.6);
    [a, b] = await Promise.all([shrinkToBudget(baseline, ctxPixelBudget), shrinkToBudget(current, ctxPixelBudget)]);
  }
  const contextWidth = Math.min(MAX_WIDTH, current.width, Math.max(1, Math.round(current.width * Math.min(1, Math.sqrt(ctxPixelBudget / (current.width * current.height))))));

  // Diff clusters: the regions, in the current capture's frame. Null when the diff is unusable (the layout's width changed).
  let clusters: Cluster[] | null = null;
  let heightsDiffer = false;
  let overlapEndN = 1000;
  let rowRedDiff: Uint32Array | null = null;
  let diffH600 = 0;
  let newH600 = 0;
  const diff = scaledDiff(baseline, current);
  if (diff !== undefined) {
    heightsDiffer = diff.heightsDiffer;
    rowRedDiff = diff.rows;
    diffH600 = diff.h;
    newH600 = diff.normH;
    clusters = diff.total === 0 ? [] : judgeRegions(diff, regionMinPx(diff, dpr, current.width));
    // Height changed: the rows below the shared overlap were never compared; a guard zone there keeps the grounding honest.
    if (heightsDiffer) {
      overlapEndN = Math.min(1000, (diff.h / diff.normH) * 1000);
      const zoneTop = Math.max(0, overlapEndN - 30);
      clusters.push({ top: zoneTop, left: 0, width: 1000, height: 1000 - zoneTop, tail: true });
    }
  }

  // Each capture's grey copy, made once: the seams read it at 48 columns, the displacement proof at 600.
  let greys: [Pixels, Pixels] | undefined;
  // Row-alignment insertion and deletion seams: row runs only one version has, found by aligning per-row signatures.
  let insertBandsKept: Grounding["insertBands"] = [];
  let deleteBandsKept: Grounding["deleteBands"] = [];
  let alignCoverage: number | null = null;
  let alignSkipReason: string | null = null;
  let alignDeleteGaps = 0;
  if (clusters === null) alignSkipReason = "no-usable-diff";
  else if (bMeta.width !== nMeta.width) alignSkipReason = "width-mismatch";
  else {
    const bH = bMeta.height;
    const nH = nMeta.height;
    greys = [greyscale(baseline), greyscale(current)];
    const bCols = greyColumns(greys[0], ALIGN_SIGW);
    const nCols = greyColumns(greys[1], ALIGN_SIGW);
    const rowMeta = (cols: Uint8Array, H: number) => {
      const sig: string[] = Array.from({ length: H }, () => "");
      const low = new Uint8Array(H);
      const scratch = Buffer.alloc(ALIGN_SIGW);
      for (let y = 0; y < H; y++) {
        const off = y * ALIGN_SIGW;
        let mn = 255;
        let mx = 0;
        for (let x = 0; x < ALIGN_SIGW; x++) {
          const v = cols[off + x];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
          scratch[x] = v >> ALIGN_QSHIFT;
        }
        const isLow = mx - mn <= ALIGN_LOWINFO; // a near-uniform row never anchors nor counts as content
        low[y] = isLow ? 1 : 0;
        sig[y] = isLow ? "" : scratch.toString("latin1");
      }
      return { sig, low };
    };
    const B = rowMeta(bCols, bH);
    const N = rowMeta(nCols, nH);
    // Anchors: signatures unique among the content rows of both pages, chained by the longest increasing run of new-row indices.
    const uB = uniq(B);
    const uN = uniq(N);
    const cand: [number, number][] = [];
    for (const [k, by] of uB) {
      if (by < 0) continue;
      const ny = uN.get(k);
      if (ny !== undefined && ny >= 0) cand.push([by, ny]);
    }
    cand.sort((x, z) => x[0] - z[0]);
    const tails: number[] = [];
    const tailIdx: number[] = [];
    const parent = new Int32Array(cand.length).fill(-1);
    for (let i = 0; i < cand.length; i++) {
      const v = cand[i][1];
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tails[mid] < v) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = v;
      tailIdx[lo] = i;
      parent[i] = lo > 0 ? tailIdx[lo - 1] : -1;
    }
    const anchors: [number, number][] = [];
    if (tails.length > 0) for (let i = tailIdx[tails.length - 1]; i >= 0; i = parent[i]) anchors.push(cand[i]);
    anchors.reverse();
    const fuzzyEq = (by: number, ny: number): boolean => {
      const bo = by * ALIGN_SIGW;
      const no = ny * ALIGN_SIGW;
      for (let x = 0; x < ALIGN_SIGW; x++) if (Math.abs(bCols[bo + x] - nCols[no + x]) > ALIGN_FUZZY) return false;
      return true;
    };
    // Matches extended greedily into each gap between anchors from both ends; blank runs of unequal length are absorbed one-sidedly.
    let matchedNonLowN = 0;
    let totalNonLowN = 0;
    for (let y = 0; y < nH; y++) if (!N.low[y]) totalNonLowN++;
    for (const [, ny] of anchors) if (!N.low[ny]) matchedNonLowN++;
    const rawBands: { y0: number; y1: number; h: number; gapNewLen: number; flankUp: number; flankDown: number }[] = [];
    const rawDelBands: { y0: number; y1: number; h: number; gapBaseLen: number; flankUp: number; flankDown: number; n0: number; n1: number }[] = [];
    const bounds: [number, number][] = [[-1, -1], ...anchors, [bH, nH]];
    for (let k = 0; k + 1 < bounds.length; k++) {
      const [pb, pn] = bounds[k];
      const [nb, nn] = bounds[k + 1];
      let bi = pb + 1;
      let ni = pn + 1;
      while (bi < nb && ni < nn) {
        if (B.low[bi] && N.low[ni]) {
          bi++;
          ni++;
          continue;
        }
        if (B.low[bi]) {
          bi++;
          continue;
        }
        if (N.low[ni]) {
          ni++;
          continue;
        }
        if (B.sig[bi] === N.sig[ni] || fuzzyEq(bi, ni)) {
          matchedNonLowN++;
          bi++;
          ni++;
          continue;
        }
        break;
      }
      let be = nb - 1;
      let ne = nn - 1;
      while (be >= bi && ne >= ni) {
        if (B.low[be] && N.low[ne]) {
          be--;
          ne--;
          continue;
        }
        if (B.low[be]) {
          be--;
          continue;
        }
        if (N.low[ne]) {
          ne--;
          continue;
        }
        if (B.sig[be] === N.sig[ne] || fuzzyEq(be, ne)) {
          matchedNonLowN++;
          be--;
          ne--;
          continue;
        }
        break;
      }
      // The gap left, baseline rows bi..be against new rows ni..ne, by which side has content.
      let nbB = 0;
      for (let y = bi; y <= be; y++) if (!B.low[y]) nbB++;
      let nbN = 0;
      let e0 = -1;
      let e1 = -1;
      for (let y = ni; y <= ne; y++) {
        if (N.low[y]) continue;
        nbN++;
        if (e0 < 0) e0 = y;
        e1 = y;
      }
      if (nbN > 0 && nbB === 0) rawBands.push({ y0: e0, y1: e1, h: e1 - e0 + 1, gapNewLen: ne - ni + 1, flankUp: e0 - ni + 1, flankDown: ne - e1 + 1 });
      else if (nbB > 0 && nbN === 0) {
        alignDeleteGaps++;
        let d0 = -1;
        let d1 = -1;
        for (let y = bi; y <= be; y++) {
          if (B.low[y]) continue;
          if (d0 < 0) d0 = y;
          d1 = y;
        }
        rawDelBands.push({ y0: d0, y1: d1, h: d1 - d0 + 1, gapBaseLen: be - bi + 1, flankUp: d0 - bi + 1, flankDown: be - d1 + 1, n0: ni, n1: Math.max(ni, ne) });
      }
      // Content on both sides is a change in place (grid churn, a resized section): never a seam.
    }
    alignCoverage = Math.round((matchedNonLowN / Math.max(1, totalNonLowN)) * 1000) / 1000;
    rawBands.sort((x, z) => x.y0 - z.y0);
    const merged: typeof rawBands = [];
    for (const bd of rawBands) {
      const last = merged.at(-1);
      if (last !== undefined && bd.y0 - last.y1 <= ALIGN_MERGE) {
        last.y1 = Math.max(last.y1, bd.y1);
        last.h = last.y1 - last.y0 + 1;
        last.gapNewLen += bd.gapNewLen;
        last.flankDown = bd.flankDown;
      } else merged.push({ ...bd });
    }
    let kept = merged.filter((bd) => bd.h >= ALIGN_MIN_H && bd.gapNewLen >= ALIGN_MIN_GAP && bd.h <= ALIGN_MAX_BAND_H && bd.flankUp <= ALIGN_FLANK && bd.flankDown <= ALIGN_FLANK);
    // A real insertion changed pixels at its own rows in the diff (a band wholly below the compared rows has nothing to show).
    if (kept.length > 0 && rowRedDiff !== null) {
      const redRows = rowRedDiff;
      const s = newH600 / nH;
      kept = kept.filter((bd) => {
        if (Math.floor(bd.y0 * s) >= diffH600) return true;
        const d0 = Math.max(0, Math.floor(bd.y0 * s) - 2);
        const d1 = Math.min(diffH600 - 1, Math.ceil(bd.y1 * s) + 2);
        for (let y = d0; y <= d1; y++) if (redRows[y]) return true;
        return false;
      });
    }
    kept.sort((x, z) => z.h - x.h);
    kept = kept.slice(0, ALIGN_MAX_BANDS).toSorted((x, z) => x.y0 - z.y0);
    insertBandsKept = kept.map((bd) => ({ y0: bd.y0, y1: bd.y1, h: bd.h, gapNewLen: bd.gapNewLen }));
    for (const bd of insertBandsKept) {
      const top = Math.max(0, bd.y0 - ALIGN_PAD_PX);
      const bot = Math.min(nH - 1, bd.y1 + ALIGN_PAD_PX);
      clusters.push({ top: (top / nH) * 1000, left: 0, width: 1000, height: ((bot - top + 1) / nH) * 1000, insert: bd });
      trail.push(`mechanical insertion evidence: rows y≈${bd.y0}-${bd.y1}px exist only in the new version (content inserted there; content below is baseline content shifted down)`);
    }

    // Deletion seams, gated harder: a rotating grid serving fewer rows is the classic false deletion.
    if (rawDelBands.length > 0) {
      rawDelBands.sort((x, z) => x.y0 - z.y0);
      const dm: typeof rawDelBands = [];
      for (const bd of rawDelBands) {
        const last = dm.at(-1);
        if (last !== undefined && bd.y0 - last.y1 <= ALIGN_MERGE) {
          last.y1 = Math.max(last.y1, bd.y1);
          last.h = last.y1 - last.y0 + 1;
          last.gapBaseLen += bd.gapBaseLen;
          last.flankDown = bd.flankDown;
          last.n1 = Math.max(last.n1, bd.n1);
        } else dm.push({ ...bd });
      }
      let dk = dm.filter((bd) => bd.h >= ALIGN_MIN_H && bd.gapBaseLen >= ALIGN_MIN_GAP && bd.h <= DEL_MAX_BAND_H && bd.flankUp <= ALIGN_FLANK && bd.flankDown <= ALIGN_FLANK);
      if (dk.length > 0 && rowRedDiff !== null) {
        const redRows = rowRedDiff;
        const s = newH600 / nH;
        dk = dk.filter((bd) => {
          if (Math.floor(bd.n0 * s) >= diffH600) return false; // a removal shows in the compared rows by definition
          const d0 = Math.max(0, Math.floor(bd.n0 * s) - 2);
          const d1 = Math.min(diffH600 - 1, Math.ceil((bd.n1 + DEL_RED_REACH_PX) * s));
          for (let y = d0; y <= d1; y++) if (redRows[y]) return true;
          return false;
        });
      } else dk = [];
      if (dk.length > 0) {
        // Moved content reappears at one common offset of the new page's rows; removed content does not.
        const nIndex = new Map<string, number[]>();
        for (let y = 0; y < nH; y++) {
          if (N.low[y]) continue;
          const at = nIndex.get(N.sig[y]);
          if (at === undefined) nIndex.set(N.sig[y], [y]);
          else if (at.length < 64) at.push(y);
        }
        const keptDel: (typeof rawDelBands[number] & { elsewhere: number })[] = [];
        for (const bd of dk.toSorted((x, z) => z.h - x.h).slice(0, ALIGN_MAX_BANDS)) {
          let content = 0;
          const byOffset = new Map<number, number>();
          for (let y = bd.y0; y <= bd.y1; y++) {
            if (B.low[y]) continue;
            content++;
            for (const ny of nIndex.get(B.sig[y]) ?? []) byOffset.set(ny - y, (byOffset.get(ny - y) ?? 0) + 1);
          }
          if (content < DEL_MIN_ROWS) {
            trail.push(`deletion candidate rows y≈${bd.y0}-${bd.y1}px of the baseline: too little content to verify (${content} content rows) — not reported as a deletion`);
            continue;
          }
          let best = 0;
          for (const v of byOffset.values()) if (v > best) best = v;
          const elsewhere = best / content;
          if (elsewhere >= DEL_ELSEWHERE_MAX) {
            trail.push(`deletion candidate rows y≈${bd.y0}-${bd.y1}px of the baseline: ${(elsewhere * 100).toFixed(0)}% of its rows reappear together elsewhere on the new page (moved or duplicated, not removed) — not reported`);
            continue;
          }
          keptDel.push({ ...bd, elsewhere });
        }
        // A removal makes the page shorter by what it removed; otherwise the gap was refilled elsewhere (feed churn).
        const removedPx = keptDel.reduce((t, bd) => t + bd.gapBaseLen - (bd.n1 - bd.n0 + 1), 0);
        const shrankPx = bMeta.height - nMeta.height;
        if (keptDel.length > 0 && Math.abs(removedPx - shrankPx) > Math.max(DEL_NET_TOL_PX, 0.1 * removedPx)) {
          trail.push(`deletion candidate(s) at baseline y≈${keptDel.map((bd) => `${bd.y0}-${bd.y1}`).join(", ")}px not reported: the page got ${shrankPx}px shorter, not the ${removedPx}px removed there — content was replaced elsewhere (feed/grid churn), not removed`);
          keptDel.length = 0;
        }
        deleteBandsKept = keptDel.toSorted((x, z) => x.y0 - z.y0).map((bd) => ({ y0: bd.y0, y1: bd.y1, h: bd.h, n0: bd.n0, n1: bd.n1, elsewhere: bd.elsewhere }));
        for (const bd of deleteBandsKept) {
          const top = Math.max(0, bd.n0 - ALIGN_PAD_PX);
          const bot = Math.min(nH - 1, bd.n1 + ALIGN_PAD_PX);
          clusters.push({ top: (top / nH) * 1000, left: 0, width: 1000, height: ((bot - top + 1) / nH) * 1000, del: bd });
          trail.push(`mechanical deletion evidence: baseline rows y≈${bd.y0}-${bd.y1}px have no counterpart in the new version and do not reappear elsewhere on the new page (${(bd.elsewhere * 100).toFixed(0)}% at best at one offset; removed at new y≈${bd.n0}px)`);
        }
      }
    }
  }

  // The bottom strip: changed pixels in the last 420 px that no region of their own reaches (equal heights only).
  if (clusters !== null && !heightsDiffer && rowRedDiff !== null && nMeta.height > BOTTOM_STRIP_PX * 3) {
    const s = newH600 / nMeta.height;
    const d0 = Math.max(0, Math.floor((nMeta.height - BOTTOM_STRIP_PX) * s));
    let stripRed = 0;
    for (let y = d0; y < diffH600; y++) stripRed += rowRedDiff[y];
    const stripTop = ((nMeta.height - BOTTOM_STRIP_PX) / nMeta.height) * 1000;
    const reaches = (c: Cluster): boolean => c.tail === undefined && c.top + c.height >= stripTop - 2;
    const covered = clusters.some((c) => reaches(c) && c.height <= 150) && !clusters.some((c) => reaches(c) && c.height > 150);
    if (stripRed >= BOTTOMSTRIP_MIN_RED && !covered) {
      clusters.push({ top: stripTop, left: 0, width: 1000, height: 1000 - stripTop, bottomStrip: true });
      trail.push(`bottom-strip region: ${stripRed} changed px in the last ${BOTTOM_STRIP_PX}px of the page had no region of their own (under the share floor, or inside a page-long region) — appended as a numbered region so the change stays reportable`);
    }
  }

  const cropRegionPx = (boxN: Box): Rect => {
    // Thousandths of the current capture to its native pixels, padded and clamped.
    let left = Math.round((boxN.left / 1000) * nMeta.width) - CROP_PAD_PX;
    let top = Math.round((boxN.top / 1000) * nMeta.height) - CROP_PAD_PX;
    let w = Math.round((boxN.width / 1000) * nMeta.width) + 2 * CROP_PAD_PX;
    let h = Math.round((boxN.height / 1000) * nMeta.height) + 2 * CROP_PAD_PX;
    if (w < CROP_MIN_W) {
      left -= Math.round((CROP_MIN_W - w) / 2);
      w = CROP_MIN_W;
    }
    if (h < CROP_MIN_H) {
      top -= Math.round((CROP_MIN_H - h) / 2);
      h = CROP_MIN_H;
    }
    return { left: Math.max(0, left), top: Math.max(0, top), w, h };
  };
  const crop = (target: "baseline" | "current", r: Rect): Promise<Buffer> => {
    const p = target === "baseline" ? baseline : current;
    const left = Math.min(r.left, Math.max(0, p.width - 1));
    const top = Math.min(r.top, Math.max(0, p.height - 1));
    const w = Math.max(1, Math.min(r.w, p.width - left));
    const h = Math.max(1, Math.min(r.h, p.height - top));
    let out = extract(p, { left, top, w, h });
    if (w * h > CROP_MAX_PIXELS) out = resize(out, Math.max(1, Math.round(w * Math.sqrt(CROP_MAX_PIXELS / (w * h)))));
    return encodeAsSharp(out);
  };

  const realClusters = (clusters ?? []).filter((c) => c.tail === undefined);
  const tailZone = (clusters ?? []).find((c) => c.tail !== undefined) ?? null;

  // Bottom-aligned tail identity: when the height changed, the last K rows of both pages compared aligned at the page bottom.
  let tailIdentity: Grounding["tailIdentity"] = null;
  if (heightsDiffer && tailZone !== null) {
    const minH = Math.min(bMeta.height, nMeta.height);
    const delta = Math.abs(bMeta.height - nMeta.height);
    const tailNewPx = Math.ceil(((1000 - tailZone.top) / 1000) * nMeta.height);
    const K = delta + tailNewPx + TAILCMP_MARGIN_PX;
    // A kept insertion band in the zone proves the bottom did change: the two evidences must never contradict.
    const seamInZone = insertBandsKept.some((bd) => bd.y1 >= nMeta.height - K);
    if (K >= 400 && K <= Math.min(minH - 100, TAILCMP_MAX_ROWS) && !seamInZone && bMeta.width === nMeta.width) {
      const mismatchPx = pixelmatch(rgbaRows(baseline, bMeta.height - K, K), rgbaRows(current, nMeta.height - K, K), undefined, bMeta.width, K, { threshold: 0.1 });
      if (mismatchPx <= Math.min(TAILCMP_MAX_MISMATCH * bMeta.width * K, TAILCMP_MAX_ABS_PX)) {
        tailIdentity = { kPx: K, mismatchPx };
        trail.push(`mechanical tail evidence: the bottom ${K}px of both pages are unchanged when aligned at the page bottom (${mismatchPx} differing px of ${bMeta.width * K}; the ${delta}px height change happened above) — nothing was added or removed within ${K}px of the page bottom`);
      }
    }
  }

  // Shift-aligned displacement proof: walking up from the page bottom, rows of both pages that stay the same are the same content moved.
  let shiftIdentity: Grounding["shiftIdentity"] = null;
  if (heightsDiffer && bMeta.width === nMeta.width) {
    greys ??= [greyscale(baseline), greyscale(current)];
    const bc = greyColumns(greys[0], SHIFTID_W);
    const nc = greyColumns(greys[1], SHIFTID_W);
    // ponytail: a page narrower than 600 px is compared at its own width, where sharp would enlarge it; captures are wider.
    const cols = bc.length / bMeta.height;
    const span = Math.min(bMeta.height, nMeta.height) - 100; // never the whole shorter page
    let k = 0;
    let mismatchPx = 0;
    for (let i = 0; i < span; i++) {
      const bo = (bMeta.height - 1 - i) * cols;
      const no = (nMeta.height - 1 - i) * cols;
      let d = 0;
      for (let x = 0; x < cols; x++) if (Math.abs(bc[bo + x] - nc[no + x]) > 8) d++;
      if (d > SHIFTID_ROW_MAX || mismatchPx + d > SHIFTID_TOTAL_MAX) break;
      mismatchPx += d;
      k = i + 1;
    }
    const seamInZone = insertBandsKept.some((bd) => bd.y1 >= nMeta.height - k);
    if (k >= SHIFTID_MIN_PX && !seamInZone) {
      const delta = Math.abs(bMeta.height - nMeta.height);
      const shrank = bMeta.height > nMeta.height;
      shiftIdentity = { px: k, topN: ((nMeta.height - k) / nMeta.height) * 1000, mismatchPx, deltaPx: delta, dirWord: shrank ? "higher" : "lower", causeWord: shrank ? "shorter" : "taller" };
      trail.push(`mechanical displacement proof: the bottom ${k}px of both pages are identical when aligned at the page bottom (${mismatchPx} differing px) — every section below y≈${nMeta.height - k}px of the new page is the SAME content sitting ${delta}px ${shiftIdentity.dirWord}, not added, removed, or changed`);
    }
  }
  greys = undefined; // a byte a pixel each: not held while the close-ups are written
  // Regions wholly inside the proven zone differ only because their content moved.
  const shiftProvenRegionNos: number[] = [];
  if (shiftIdentity !== null) {
    const topN = shiftIdentity.topN;
    realClusters.forEach((c, i) => {
      if (c.insert === undefined && c.del === undefined && c.top >= topN) shiftProvenRegionNos.push(i + 1);
    });
  }

  let payloadB64 = b64len(a) + b64len(b);
  const budgetUsed = (): string => `${(payloadB64 / 1048576).toFixed(1)} of ${TOTAL_B64_BUDGET / 1048576} MB already used`;
  const contextScale = contextWidth / nMeta.width;

  // The PAGE-BOTTOM pair: the last rows of both pages, aligned at the page bottom, when the heights differ and no proof covers it.
  // Built first so it wins the budget, sent last so the regions' crop numbers stay as they are.
  let bottomPair: CropPair | null = null;
  if (tailZone !== null && tailIdentity === null && shiftIdentity === null) {
    const h = Math.min(TAILCROP_PX, bMeta.height, nMeta.height);
    const [cb, cn] = await Promise.all([crop("baseline", { left: 0, top: bMeta.height - h, w: bMeta.width, h }), crop("current", { left: 0, top: nMeta.height - h, w: nMeta.width, h })]);
    if (payloadB64 + b64len(cb) + b64len(cn) <= TOTAL_B64_BUDGET) {
      payloadB64 += b64len(cb) + b64len(cn);
      bottomPair = {
        label: `PAGE-BOTTOM pair: the LAST ${h}px of each page, aligned at the page BOTTOM, high resolution — the page heights differ (baseline ${bMeta.height}px vs new ${nMeta.height}px), so this area could not be machine-compared; judge the uncompared bottom area from THIS pair, not from the full-page images`,
        baseline: cb,
        current: cn,
      };
    } else trail.push("page-bottom crop pair dropped: payload budget exhausted by the context pair");
  }

  // The header strip, whenever a region touches the top 260 px.
  const stripTopN = (HEADER_STRIP_PX / nMeta.height) * 1000;
  const wantHeaderStrip = realClusters.some((c) => c.top < stripTopN);
  // Crop candidates: regions whose crop beats the context image's resolution, not inside the header strip, not displaced.
  const cropCands = realClusters.filter((boxN) => {
    if (wantHeaderStrip && boxN.top + boxN.height <= stripTopN) return false;
    if (shiftProvenRegionNos.includes(realClusters.indexOf(boxN) + 1)) return false;
    const r = cropRegionPx(boxN);
    return Math.min(1, Math.sqrt(CROP_MAX_PIXELS / (r.w * r.h))) > contextScale;
  });
  // By mass, the topmost candidate always among them.
  let cropPicks = cropCands.slice(0, wantHeaderStrip ? CROP_MAX - 1 : CROP_MAX);
  const topmost = cropCands.reduce<Cluster | null>((m, c) => (m === null || c.top < m.top ? c : m), null);
  if (topmost !== null && !cropPicks.includes(topmost)) cropPicks[cropPicks.length - 1] = topmost;
  // Seams and the bottom strip always ship a crop, first.
  const forced = (c: Cluster): boolean => c.insert !== undefined || c.del !== undefined || c.bottomStrip !== undefined;
  cropPicks = realClusters.filter(forced).concat(cropPicks.filter((c) => !forced(c))).slice(0, wantHeaderStrip ? CROP_MAX - 1 : CROP_MAX);
  // Compact regions always ship one too, after the picks.
  cropPicks = cropPicks.concat(cropCands.filter((c) => !cropPicks.includes(c) && !forced(c)).filter((c) => {
    const r = cropRegionPx(c);
    return r.w * r.h <= COMPACT_CROP_PX;
  }).slice(0, COMPACT_EXTRA_MAX));

  const crops: CropPair[] = [];
  if (wantHeaderStrip) {
    const r = { left: 0, top: 0, w: nMeta.width, h: HEADER_STRIP_PX };
    const [cb, cn] = await Promise.all([crop("baseline", r), crop("current", r)]);
    if (payloadB64 + b64len(cb) + b64len(cn) > TOTAL_B64_BUDGET) trail.push(`close-up not sent for the top-of-page strip (payload limit: ${budgetUsed()}) — the judge saw it in the downscaled full pages`);
    else {
      payloadB64 += b64len(cb) + b64len(cn);
      const inStrip = realClusters.map((c, i) => (c.top < stripTopN ? i + 1 : 0)).filter(Boolean);
      crops.push({ label: `top-of-page strip (banner + header), full width, native resolution${inStrip.length > 0 ? ` — contains Region ${inStrip.join(", Region ")}` : ""}`, baseline: cb, current: cn });
    }
  }
  // A deletion seam's crops sit at different heights: the removed rows in the baseline, the spot they left in the new page.
  for (const boxN of cropPicks) {
    const r = cropRegionPx(boxN);
    let rb = r;
    let rn = r;
    if (boxN.del !== undefined) {
      const d = boxN.del;
      const h = d.y1 - d.y0 + 1 + 2 * DEL_CROP_CTX_PX;
      rb = { left: 0, top: Math.max(0, d.y0 - DEL_CROP_CTX_PX), w: bMeta.width, h };
      rn = { left: 0, top: Math.max(0, d.n0 - DEL_CROP_CTX_PX), w: nMeta.width, h };
    }
    const [cb, cn] = await Promise.all([crop("baseline", rb), crop("current", rn)]);
    if (payloadB64 + b64len(cb) + b64len(cn) > TOTAL_B64_BUDGET) {
      const unsent = cropPicks.slice(cropPicks.indexOf(boxN)).map((c) => realClusters.indexOf(c) + 1);
      trail.push(`close-ups not sent for Region ${unsent.join(", Region ")} (payload limit: ${budgetUsed()}) — the judge saw ${unsent.length > 1 ? "those regions" : "that region"} in the downscaled full pages`);
      break;
    }
    payloadB64 += b64len(cb) + b64len(cn);
    const regionNo = realClusters.indexOf(boxN) + 1;
    crops.push({
      label: boxN.insert !== undefined
        ? `Region ${regionNo} INSERTION SEAM: rows y≈${boxN.insert.y0}-${boxN.insert.y1}px of Image 2 exist ONLY in the new version — identify from THIS crop exactly what was inserted (the baseline crop shows the same location BEFORE the insertion)`
        : boxN.del !== undefined
          ? `Region ${regionNo} DELETION SEAM: baseline rows y≈${boxN.del.y0}-${boxN.del.y1}px have NO counterpart in the new version — the BASELINE crop shows that content in place (with context above and below); the NEW crop shows the same spot afterwards, where the content that followed it now continues. Identify from THIS crop pair exactly what was removed`
          : boxN.bottomStrip !== undefined
            ? `Region ${regionNo} BOTTOM-OF-PAGE STRIP (last ${BOTTOM_STRIP_PX}px of the page, full width, native resolution) — judge this page-chrome strip from THIS crop pair`
            : `Region ${regionNo}: top=${Math.round(boxN.top)},left=${Math.round(boxN.left)},width=${Math.round(boxN.width)},height=${Math.round(boxN.height)}`,
      baseline: cb,
      current: cn,
    });
  }

  // The change front of the topmost giant region no crop shows: its top edge at native resolution.
  const giants = realClusters.filter((c) => c.height > GIANT_N && c.insert === undefined && c.del === undefined && !cropPicks.includes(c) && !shiftProvenRegionNos.includes(realClusters.indexOf(c) + 1));
  if (giants.length > 0) {
    const g = giants.reduce((m, c) => (c.top < m.top ? c : m), giants[0]);
    const topPx = Math.max(0, Math.round((g.top / 1000) * nMeta.height) - FRONT_CTX_PX);
    const r = { left: 0, top: topPx, w: nMeta.width, h: FRONT_H_PX + FRONT_CTX_PX };
    const [cb, cn] = await Promise.all([crop("baseline", r), crop("current", r)]);
    if (payloadB64 + b64len(cb) + b64len(cn) > TOTAL_B64_BUDGET) trail.push(`close-up not sent for the top edge of Region ${realClusters.indexOf(g) + 1} (payload limit: ${budgetUsed()}) — the judge saw it in the downscaled full pages`);
    else {
      payloadB64 += b64len(cb) + b64len(cn);
      crops.push({ label: `Region ${realClusters.indexOf(g) + 1} CHANGE-FRONT (top edge of a very large changed area, native resolution) — the last matching content and the first differing content meet here; decide from THIS crop whether content was truly removed/added or merely reshuffled/rotated`, baseline: cb, current: cn });
    }
  }
  if (bottomPair !== null) crops.push(bottomPair);

  // Seam rects keep one decimal: whole thousandths are ±31 px on a 62,000 px page.
  const promptRegions = realClusters.map((c) => (c.insert !== undefined || c.del !== undefined
    ? { top: Math.round(c.top * 10) / 10, left: 0, width: 1000, height: Math.round(c.height * 10) / 10 }
    : { top: Math.round(c.top), left: Math.round(c.left), width: Math.round(c.width), height: Math.round(c.height) }));
  const insertSeamNos = realClusters.map((c, i) => (c.insert !== undefined ? i + 1 : 0)).filter(Boolean);
  const deleteSeamNos = realClusters.map((c, i) => (c.del !== undefined ? i + 1 : 0)).filter(Boolean);
  const holdsDeleteSeam = (c: Cluster): boolean => realClusters.some((d) => d.del !== undefined && d !== c && d.top < c.top + c.height && d.top + d.height > c.top);

  // Reshuffle evidence for giant regions: the share of their baseline tiles found at shifted positions in the new version (dHash).
  const reshuffleEvidence: Record<number, number> = {};
  for (const g of realClusters.filter((c) => c.height > GIANT_N && c.insert === undefined && c.del === undefined && !holdsDeleteSeam(c) && !shiftProvenRegionNos.includes(realClusters.indexOf(c) + 1)).slice(0, 2)) {
    const regionNo = realClusters.indexOf(g) + 1;
    const grab = (p: Pixels): { data: Uint8Array; width: number; height: number } => {
      const top = Math.max(0, Math.round((g.top / 1000) * p.height));
      const h = Math.max(TILE * 4, Math.min(p.height - top, Math.round((g.height / 1000) * p.height)));
      // sharp greys before it resizes.
      const shrunk = resize(greyscale(rows(p, top, Math.min(h, p.height - top))), ANALYSIS_W);
      return { data: shrunk.data, width: shrunk.width, height: shrunk.height };
    };
    const bb = grab(baseline);
    const nn = grab(current);
    const bt = dhashTiles(bb.data, bb.width, bb.height, TILE);
    const nt = dhashTiles(nn.data, nn.width, nn.height, NEW_STRIDE);
    if (bt.length < 20 || nt.length === 0) continue;
    let matched = 0;
    for (const [bh, bl] of bt) {
      for (const [nh, nl] of nt) {
        if (popcount((bh ^ nh) >>> 0) + popcount((bl ^ nl) >>> 0) <= HAM_MAX) {
          matched++;
          break;
        }
      }
    }
    const share = matched / bt.length;
    if (share >= RESHUFFLE_MIN_SHARE) {
      reshuffleEvidence[regionNo] = share;
      trail.push(`Region ${regionNo} reshuffle evidence: ${(share * 100).toFixed(0)}% of baseline tiles found relocated in the new version`);
    }
  }

  let text = "";
  if (promptRegions.length > 0) {
    const regionList = promptRegions.map((c, i) => {
      let extra = "";
      if (reshuffleEvidence[i + 1] !== undefined) extra += ` — MECHANICAL RESHUFFLE EVIDENCE: ${(reshuffleEvidence[i + 1] * 100).toFixed(0)}% of this region's baseline content is present in the new version at shifted positions; this region is reordered/rotated content, NOT removed content`;
      if (shiftIdentity !== null && shiftProvenRegionNos.includes(i + 1)) extra += ` — MECHANICAL DISPLACEMENT EVIDENCE: this region differs ONLY because its content sits ${shiftIdentity.deltaPx}px higher in the new version; a bottom-aligned pixel comparison PROVES the content itself is identical in both versions. Nothing here was added, removed, or changed — do NOT report a defect in this region`;
      const rc = realClusters[i];
      if (rc.insert !== undefined) extra += ` — MECHANICAL INSERTION EVIDENCE: rows y≈${rc.insert.y0}-${rc.insert.y1}px of Image 2 exist ONLY in the new version (content was INSERTED here; the content below is baseline content shifted down). If you report added content at this location, defect_region MUST be ${i + 1}. Whether the insertion is a defect remains YOUR judgment per the rules above (e.g. an extra tile row inside a rotating content grid is routine rotation)`;
      if (rc.del !== undefined) extra += ` — MECHANICAL DELETION EVIDENCE: rows y≈${rc.del.y0}-${rc.del.y1}px of Image 1 (baseline) have NO counterpart in the new version and do not reappear elsewhere on the new page: that content was REMOVED here (in Image 2 the content that followed it now continues directly at y≈${rc.del.n0}px). If you report removed content at this location, defect_region MUST be ${i + 1}. Whether the removal is a defect remains YOUR judgment per the rules above (e.g. one row fewer in a rotating content grid is routine rotation)`;
      if (rc.bottomStrip !== undefined) extra += ` — BOTTOM PAGE STRIP: the last ${BOTTOM_STRIP_PX}px of the page (pinned navigation / footer chrome). Automated comparison found changed pixels here that have no region of their own (too small a share of the total diff, or part of a much larger changed area); inspect this strip's close-up crop pair and judge it under the normal rules`;
      return `Region ${i + 1}: ${JSON.stringify(c)}${extra}`;
    }).join("\n");
    text = `\n\n## PIXEL-DIFF GROUND TRUTH\nAutomated pixel comparison found changed pixels ONLY inside these NUMBERED regions of Image 2 (0-1000 scale, {top,left,width,height}):\n${regionList}\nEverything OUTSIDE these regions ${tailZone !== null ? `in the compared area (above y=${Math.round(overlapEndN)}) ` : ""}is pixel-identical between the two full-page images (apart from trivial scattered noise) — do not report any element outside them as changed, added, or missing${tailZone !== null ? " (EXCEPT in the uncompared bottom area described below)" : ""}. Any defect you report MUST be located inside one of these regions${tailZone !== null ? " or in the uncompared bottom area" : ""}, and 'defect_region' MUST name that region's number.`
      + (crops.length > 0 ? `\nAfter the two full-page images, ${crops.length} matching close-up crop pair(s) of the changed region(s) follow at full resolution (baseline crop first, then new crop). Use the crops to identify precisely what changed — they are far more detailed than the full pages.` : "");
  }
  if (tailZone !== null) {
    const prefix = text !== "" ? "\n" : "\n\n## PIXEL-DIFF GROUND TRUTH\n";
    const hasBottomPair = crops.some((cp) => cp.label.startsWith("PAGE-BOTTOM"));
    const removedHere = deleteSeamNos.length > 0 ? `Region ${deleteSeamNos.join(", Region ")} marks content REMOVED there` : "typically a rotating grid serving more or fewer rows";
    // The displacement proof's zone always holds the page bottom: it replaces the tail note instead of stacking on it.
    const shiftNote = shiftIdentity !== null && (tailIdentity === null || shiftIdentity.px > tailIdentity.kPx)
      ? `${prefix}NOTE: the page HEIGHT changed between versions (baseline ${bMeta.height}px vs new ${nMeta.height}px). Mechanical verification PROVED that the bottom ${shiftIdentity.px}px of the two pages are IDENTICAL when aligned at the page bottom: every section below y=${Math.round(shiftIdentity.topN)} (0-1000, Image 2 frame) is the SAME content, merely sitting ${shiftIdentity.deltaPx}px ${shiftIdentity.dirWord.toUpperCase()} in the new version because the content ABOVE it got ${shiftIdentity.causeWord} (${removedHere}). Nothing below y=${Math.round(shiftIdentity.topN)} was added, removed, or changed — do NOT report any element there as added, removed, moved, or changed, and do NOT explain the vertical offset as "a new section was inserted and pushed the rest down": the offset is the height change, and it happened ABOVE y=${Math.round(shiftIdentity.topN)}.`
      : null;
    text += shiftNote ?? (tailIdentity !== null
      ? `${prefix}NOTE: the page HEIGHT changed between versions (baseline ${bMeta.height}px vs new ${nMeta.height}px), so rows below y=${Math.round(tailZone.top)} (0-1000, Image 2 frame) could not be compared top-aligned. HOWEVER, mechanical verification PROVED the bottom ${tailIdentity.kPx}px of both pages unchanged when aligned at the page bottom (pixel-level comparison, no difference beyond trivial noise): nothing was added, removed, or changed near the bottom of the page — the height difference comes from content higher up (${removedHere}). Do NOT report bottom-of-page content (footer links, footer sections) as added, removed, or missing.`
      : `${prefix}NOTE: the page HEIGHT changed between versions, so rows below y=${Math.round(tailZone.top)} (0-1000, Image 2 frame) could NOT be pixel-compared — content may have been added or removed near the bottom of the page; inspect that area yourself${hasBottomPair ? " using the PAGE-BOTTOM crop pair (both pages aligned at the page bottom — content present at the same distance from the page END in both crops is unchanged, merely shifted by the height difference)" : ""}.`);
  }

  return {
    baseline: bMeta,
    current: nMeta,
    dpr,
    context: { baseline: a, current: b },
    clusters,
    regions: realClusters,
    promptRegions,
    tailZone,
    heightsDiffer,
    overlapEndN,
    insertBands: insertBandsKept,
    deleteBands: deleteBandsKept,
    insertSeamNos,
    deleteSeamNos,
    tailIdentity,
    shiftIdentity,
    shiftProvenRegionNos,
    reshuffleEvidence,
    crops,
    text,
    trail,
    align: { coverage: alignCoverage, skipReason: alignSkipReason, deleteGaps: alignDeleteGaps },
    payloadB64,
    crop,
  };
}

/** 64-bit dHashes, as two 32-bit halves, of the non-flat TILE × TILE tiles of a grey picture, every `stride` pixels. */
function dhashTiles(data: Uint8Array, width: number, height: number, stride: number): [number, number][] {
  const tiles: [number, number][] = [];
  const cell = TILE / 8;
  const cells = new Float64Array(72);
  for (let ty = 0; ty + TILE <= height; ty += stride) {
    for (let tx = 0; tx + TILE <= width; tx += stride) {
      // 9 × 8 box-averaged cells.
      let mn = 255;
      let mx = 0;
      for (let gy = 0; gy < 8; gy++) {
        for (let gx = 0; gx < 9; gx++) {
          const x0 = tx + Math.floor((gx * TILE) / 9);
          const x1 = Math.max(tx + Math.floor(((gx + 1) * TILE) / 9), x0 + 1);
          let s = 0;
          let n = 0;
          for (let y = ty + gy * cell; y < ty + (gy + 1) * cell; y++) {
            for (let x = x0; x < x1; x++) {
              s += data[y * width + x];
              n++;
            }
          }
          const v = s / n;
          cells[gy * 9 + gx] = v;
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
      if (mx - mn < 10) continue; // a flat tile matches everything and proves nothing
      let hi = 0;
      let lo = 0;
      for (let gy = 0; gy < 8; gy++) {
        for (let gx = 0; gx < 8; gx++) {
          const bit = cells[gy * 9 + gx] < cells[gy * 9 + gx + 1] ? 1 : 0;
          if (gy * 8 + gx < 32) hi = ((hi << 1) | bit) >>> 0;
          else lo = ((lo << 1) | bit) >>> 0;
        }
      }
      tiles.push([hi, lo]);
    }
  }
  return tiles;
}

function popcount(x: number): number {
  let v = x - ((x >> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >> 2) & 0x33333333);
  v = (v + (v >> 4)) & 0x0f0f0f0f;
  return (v * 0x01010101) >> 24;
}
