// sharp's resize(width) and greyscale() as sharp 0.33 computes them with libvips 8.15: the earlier visual tester scaled and
// greyed every picture it compared through sharp, and its thresholds were tuned on those pixels, so a visual test computes on the
// same ones. Written in TypeScript to the behaviour of libvips's reduce and colour operations (no libvips code is included); the
// replayed pages of the earlier tester's runs come out byte for byte the same as sharp's. Downsizing only: every caller shrinks.
// Which pixels a resize reads and with which weights is worked out here; the loops over the pixels run in the WebAssembly module
// of ../image.ts.
import { imageMemory } from "../image.ts";
import type { Pixels } from "../png.ts";

// libvips's fixed-point reduce: the kernel's phase in 64ths of a pixel, its weights in 12-bit fixed point.
const PHASES = 64;
const WEIGHT_SHIFT = 12;
/** libvips's "reducing gap": a reduce of more than twice this is first a box shrink by a whole factor. */
const GAP = 2;

/** C's rint: halves to even. */
const rint = (x: number): number => {
  const f = Math.floor(x);
  const d = x - f;
  return d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f;
};
const sinc = (x: number): number => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
const lanczos3 = (x: number): number => (x >= -3 && x <= 3 ? sinc(x) * sinc(x / 3) : 0);

/** The weights of an n-tap Lanczos 3 reduce by `shrink`: n for each phase, one phase after another, normalized and truncated to 12-bit fixed point. */
function weights(n: number, shrink: number): Int32Array {
  const table = new Int32Array((PHASES + 1) * n);
  for (let t = 0; t <= PHASES; t++) {
    const half = t / PHASES + n / 2 - 1;
    const w = Float64Array.from({ length: n }, (_, i) => lanczos3((i - half) / shrink));
    const sum = w.reduce((s, v) => s + v, 0);
    table.set(w.map((v) => Math.trunc((v / sum) * (1 << WEIGHT_SHIFT))), t * n);
  }
  return table;
}

/**
 * About how many bytes of a picture go into the module at a time. Its memory never shrinks, so a picture is fed to it in bands
 * of rows, and the memory holds one band and what it comes out as: 9 MB at most for a capture of any length (a band is never
 * less than the rows one output row reads, so a picture shrunk a thousand times takes more). 1, 4 and 16 megabytes a band
 * measured the same speed.
 */
const BAND = 4 << 20;

/** Box means of `k` pixels along one axis, the last block filled out by repeating the edge, rounded (libvips's shrinkh and shrinkv with ceil). */
function shrinkBy(p: Pixels, k: number, vertical: boolean): Pixels {
  const { width: W, height: H, channels: ch, data } = p;
  const oW = vertical ? W : Math.ceil(W / k);
  const oH = vertical ? Math.ceil(H / k) : H;
  const out = new Uint8Array(oW * oH * ch);
  // Bands of output rows: each reads its own k rows of the picture, or its own row.
  const each = vertical ? k : 1;
  const per = Math.max(1, Math.floor(BAND / (W * ch * each)));
  for (let y = 0; y < oH; y += per) {
    const rows = Math.min(per, oH - y);
    const inRows = Math.min(H - y * each, rows * each);
    const m = imageMemory();
    const d = m.put(data.subarray(y * each * W * ch, (y * each + inRows) * W * ch));
    const at = m.alloc(rows * oW * ch);
    m.loops.shrink_by(d, W, inRows, ch, k, vertical ? 1 : 0, at, oW, rows);
    out.set(m.view(at, rows * oW * ch), y * oW * ch);
  }
  return { width: oW, height: oH, channels: ch, data: out };
}

/** libvips's reduceh or reducev by `shrink` with Lanczos 3: edges repeated, the centre convention, the phase as libvips steps it. */
function reduce(p: Pixels, shrink: number, vertical: boolean): Pixels {
  const inLen = vertical ? p.height : p.width;
  const outLen = Math.floor(inLen / shrink + 0.5);
  let extra = outLen * shrink - inLen;
  const whole = Math.max(1, Math.floor(inLen / outLen / GAP));
  if (whole > 1) {
    p = shrinkBy(p, whole, vertical);
    shrink /= whole;
    extra /= whole;
  }
  if (shrink === 1) return p;
  const n = 2 * rint(3 * shrink) + 1;
  const offset = (1 + extra) / 2 - 1;
  const table = weights(n, shrink);
  const pad = Math.ceil(n / 2) - 1;
  const len = vertical ? p.height : p.width;
  const clamp = (i: number): number => (i < 0 ? 0 : i >= len ? len - 1 : i);
  const { width: W, height: H, channels: ch, data } = p;
  // Where each output pixel reads: its n taps (rows of the picture, or byte offsets in a row) and where its weights start in
  // the table. A row's position is stepped from its start, as libvips does across the full-width regions of a horizontal
  // reduce; a vertical one is computed row by row.
  const taps = new Int32Array(outLen * n);
  const starts = new Int32Array(outLen);
  let X = 0.5 * shrink - 0.5 - offset;
  for (let o = 0; o < outLen; o++, X += shrink) {
    const at = vertical ? (o + 0.5) * shrink - 0.5 - offset : X;
    const first = Math.trunc(at) - pad;
    starts[o] = (((Math.trunc(at * PHASES * 2) & (PHASES * 2 - 1)) + 1) >> 1) * n;
    for (let i = 0; i < n; i++) taps[o * n + i] = clamp(first + i) * (vertical ? 1 : ch);
  }
  const rowLen = W * ch;
  if (vertical) {
    const out = new Uint8Array(rowLen * outLen);
    // Bands of output rows, each with the rows of the picture its taps read: from its first row's first tap to its last row's last.
    const per = Math.max(1, Math.floor(BAND / (rowLen * shrink)));
    for (let o = 0; o < outLen; o += per) {
      const rows = Math.min(per, outLen - o);
      const from = taps[o * n];
      const to = taps[(o + rows) * n - 1] + 1;
      const m = imageMemory();
      const d = m.put(data.subarray(from * rowLen, to * rowLen));
      const at = m.alloc(rows * rowLen);
      const tapsAt = m.putInts(taps.subarray(o * n, (o + rows) * n).map((row) => row - from));
      m.loops.reduce_v(d, rowLen, to - from, at, rows, n, tapsAt, m.putInts(starts.subarray(o, o + rows)), m.putInts(table), table.length, m.alloc(rowLen * 4));
      out.set(m.view(at, rows * rowLen), o * rowLen);
    }
    return { width: W, height: outLen, channels: ch, data: out };
  }
  const out = new Uint8Array(outLen * H * ch);
  const per = Math.max(1, Math.floor(BAND / rowLen));
  for (let y = 0; y < H; y += per) {
    const rows = Math.min(per, H - y);
    const m = imageMemory();
    const d = m.put(data.subarray(y * rowLen, (y + rows) * rowLen));
    const at = m.alloc(rows * outLen * ch);
    m.loops.reduce_h(d, W, rows, ch, at, outLen, n, m.putInts(taps), m.putInts(starts), m.putInts(table), table.length);
    out.set(m.view(at, rows * outLen * ch), y * outLen * ch);
  }
  return { width: outLen, height: H, channels: ch, data: out };
}

/**
 * sharp's resize(width) with its Lanczos 3 kernel, the height scaled alike; with `height`, resize(width, height, { fit: "fill" }).
 * A picture already no wider (and no taller) is returned as it is.
 */
export function resize(p: Pixels, width: number, height?: number): Pixels {
  // The module reads as many bytes as the size says, and past a shorter picture its memory holds an earlier one's.
  if (p.data.length < p.width * p.height * p.channels) throw new Error(`a picture of ${p.width} by ${p.height} px with ${p.channels} channels has ${p.data.length} bytes`);
  const hshrink = p.width / width;
  const vshrink = height === undefined ? hshrink : p.height / height;
  // ponytail: no enlarging (sharp would, through an affine transform); every caller shrinks.
  const hscale = Math.max(1 / Math.max(1, hshrink), 1 / p.width);
  const vscale = Math.max(1 / Math.max(1, vshrink), 1 / p.height);
  let out = p;
  if (vscale < 1) out = reduce(out, 1 / vscale, true);
  if (hscale < 1) out = reduce(out, 1 / hscale, false);
  return out;
}

// libvips's 8-bit sRGB tables: to linear light, and back with one more entry for its interpolation.
const toLinear = new Float32Array(256);
const toSrgb = new Int32Array(257);
for (let i = 0; i < 256; i++) {
  const f = Math.fround(i / 255);
  toSrgb[i] = rint(Math.fround(255 * Math.fround(f <= 0.0031308 ? 12.92 * f : (1 + 0.055) * Math.pow(f, 1 / 2.4) - 0.055)));
  toLinear[i] = f <= 0.04045 ? f / 12.92 : Math.pow((f + 0.055) / (1 + 0.055), 2.4);
}
toSrgb[256] = toSrgb[255];

/** sharp's greyscale(): libvips's luminance of the pixel in linear light (0.2 R + 0.7 G + 0.1 B), back in sRGB; one channel. */
export function greyscale(p: Pixels): Pixels {
  const { width, height, channels: ch, data } = p;
  const out = new Uint8Array(width * height);
  for (let i = 0, j = 0; j < out.length; i += ch, j++) {
    const y = Math.fround(0.2 * toLinear[data[i]] + 0.7 * toLinear[data[i + 1]] + 0.1 * toLinear[data[i + 2]]);
    const yf = Math.min(255, Math.max(0, Math.fround(y * 255)));
    const yi = Math.trunc(yf);
    out[j] = rint(Math.fround(toSrgb[yi] + (toSrgb[yi + 1] - toSrgb[yi]) * Math.fround(yf - yi)));
  }
  return { width, height, channels: 1, data: out };
}
