import type { PageLike } from "./driver.ts";

/** One frame of a film as it is drawn: the picture as it was taken, where the action lands in it, and the two lines under it. */
export interface FilmFrame {
  /** The picture's bytes in base64 and what they are; absent where the screen could not be read. */
  picture?: { data: string; type: "image/jpeg" | "image/png" };
  /** In the picture's pixels. */
  point?: { x: number; y: number };
  /** The step: `3. Open the cart`. */
  line1: string;
  /** The action, or why it failed: `Click "Add to cart"`. */
  line2: string;
  /** The attempt that was refused or that failed: its ring and its second line are red. */
  failed?: boolean;
}

export interface DrawOptions {
  /** Pictures wider than this are scaled down; a narrower one is drawn as wide as it is. Default 1920: a view that fills a window then has nothing to stretch. */
  width?: number;
  /** Time each frame of the animation stays, in ms. Default 1500. */
  delayMs?: number;
  /** Time the last frame stays before the loop restarts. Default 3000. */
  lastDelayMs?: number;
  /** Size cap of the animation: its frames are narrowed until the file fits. Default 5 MB (what a chat takes as an upload). */
  maxBytes?: number;
}

export interface DrawnFilm {
  /** Each frame with its marks, a WebP `width` wide. */
  stills: Buffer[];
  /** All of them as an animated WebP that loops. */
  animation: Buffer;
  /** The stills' size. */
  width: number;
  height: number;
  /** The animation's width: narrower than the stills' where the cap asked for it. */
  animationWidth: number;
}

interface Loaded {
  bitmap: ImageBitmap | null;
}

/** Runs in the page: a frame's picture becomes a bitmap the next calls draw from. A Blob, no fetch, so no page's policy is in the way. */
function load({ i, picture }: { i: number; picture: { data: string; type: string } | null }): Promise<{ width: number; height: number } | null> {
  return (async () => {
    const held = ((globalThis as unknown as { omniqaFilm?: Loaded[] }).omniqaFilm ??= []);
    if (picture === null) {
      held[i] = { bitmap: null };
      return null;
    }
    const bytes = Uint8Array.from(atob(picture.data), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: picture.type }));
    held[i] = { bitmap };
    return { width: bitmap.width, height: bitmap.height };
  })();
}

/**
 * Runs in the page: frame `i` on a canvas `width` wide: the picture scaled to it, a ring with a dot at the point, a bar
 * with the two caption lines under it. `height` is the picture's part, the same for every frame of a film (an animation
 * has one size). Answers the canvas as a WebP.
 */
function render(a: { i: number; width: number; height: number; scale: number; point: { x: number; y: number } | null; line1: string; line2: string; failed: boolean }): Promise<{ webp: string; height: number }> {
  return (async () => {
    const { bitmap } = ((globalThis as unknown as { omniqaFilm: Loaded[] }).omniqaFilm)[a.i] as Loaded;
    // The bar and its letters shrink with a narrowed frame, so an animation cut down to fit its cap keeps its proportions.
    const unit = a.width / 960;
    const bar = Math.round(68 * unit);
    const canvas = new OffscreenCanvas(a.width, a.height + bar);
    const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    const sans = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = "#10141b";
    ctx.fillRect(0, 0, a.width, a.height);
    if (bitmap !== null) ctx.drawImage(bitmap, 0, 0, a.width, Math.round((bitmap.height * a.width) / bitmap.width));
    else {
      ctx.fillStyle = "#8b95a5";
      ctx.font = `${Math.round(16 * unit)}px ${sans}`;
      ctx.textAlign = "center";
      ctx.fillText("The screen could not be read here", a.width / 2, a.height / 2);
      ctx.textAlign = "left";
    }
    const mark = a.failed ? "#ef4444" : "#3b82f6";
    if (a.point !== null && bitmap !== null) {
      const [x, y] = [a.point.x * a.scale, a.point.y * a.scale];
      ctx.beginPath();
      ctx.arc(x, y, 26 * unit, 0, Math.PI * 2);
      ctx.fillStyle = a.failed ? "rgba(239,68,68,.18)" : "rgba(59,130,246,.18)";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, 17 * unit, 0, Math.PI * 2);
      ctx.lineWidth = 3.5 * unit;
      ctx.strokeStyle = mark;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 4.5 * unit, 0, Math.PI * 2);
      ctx.fillStyle = mark;
      ctx.fill();
    }
    ctx.fillStyle = "#0b0e14";
    ctx.fillRect(0, a.height, a.width, bar);
    ctx.fillStyle = mark;
    ctx.fillRect(0, a.height, a.width, Math.max(1, Math.round(2 * unit)));
    /** A line cut to the bar's width, with an ellipsis where it does not fit. */
    const fit = (text: string): string => {
      const room = a.width - 36 * unit;
      if (ctx.measureText(text).width <= room) return text;
      let cut = text;
      while (cut.length > 1 && ctx.measureText(`${cut}…`).width > room) cut = cut.slice(0, -1);
      return `${cut}…`;
    };
    ctx.textBaseline = "alphabetic";
    ctx.font = `600 ${Math.round(19 * unit)}px ${sans}`;
    ctx.fillStyle = "#e6edf3";
    ctx.fillText(fit(a.line1), 18 * unit, a.height + 29 * unit);
    ctx.font = `${Math.round(15 * unit)}px ${sans}`;
    ctx.fillStyle = a.failed ? "#f87171" : "#9aa4b2";
    ctx.fillText(fit(a.line2), 18 * unit, a.height + 53 * unit);
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
    const base64 = (bytes: Uint8Array): string => {
      let binary = "";
      for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
      return btoa(binary);
    };
    // Quality 0.9: as close to the eye as the JPEG at 0.82 these frames were before (SSIM against the frame unencoded:
    // 0.9955 to 0.9957 on a page of photos, 0.9999 on both on a plain page), and half its size on a plain page.
    const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
    if (blob.type !== "image/webp") throw new Error(`this browser's canvas writes ${blob.type}, not image/webp`);
    return { webp: base64(new Uint8Array(await blob.arrayBuffer())), height: a.height + bar };
  })();
}

/** A WebP file's chunks after its RIFF header: each one's four letters and its payload. */
function chunksOf(webp: Buffer): { id: string; data: Buffer }[] {
  if (webp.toString("latin1", 0, 4) !== "RIFF" || webp.toString("latin1", 8, 12) !== "WEBP") throw new Error("not a WebP file");
  const chunks: { id: string; data: Buffer }[] = [];
  for (let at = 12; at + 8 <= webp.length; ) {
    const size = webp.readUInt32LE(at + 4);
    chunks.push({ id: webp.toString("latin1", at, at + 4), data: webp.subarray(at + 8, at + 8 + size) });
    at += 8 + size + (size % 2);
  }
  return chunks;
}

/** A RIFF chunk: its four letters, the payload's size, the payload, padded to an even length. */
function chunk(id: string, ...parts: Buffer[]): Buffer {
  const data = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write(id, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
}

const u24 = (n: number): Buffer => {
  const b = Buffer.alloc(3);
  b.writeUIntLE(n, 0, 3);
  return b;
};

/**
 * An animated WebP of stills of one size, each a whole frame held its delay, looping without end: the container of the
 * WebP format around the stills' own bitstreams, so no frame is encoded twice. The first still's colour profile is the
 * file's.
 */
function animate(stills: Buffer[], width: number, height: number, delays: number[]): Buffer {
  const parsed = stills.map(chunksOf);
  const profile = parsed[0]?.find((c) => c.id === "ICCP");
  const alpha = parsed.some((cs) => cs.some((c) => c.id === "ALPH"));
  return chunk(
    "RIFF",
    Buffer.from("WEBP", "latin1"),
    // Flags (an animation, with a colour profile and alpha where it has them), three reserved bytes, the canvas less one pixel.
    chunk("VP8X", Buffer.from([0x02 | (profile === undefined ? 0 : 0x20) | (alpha ? 0x10 : 0), 0, 0, 0]), u24(width - 1), u24(height - 1)),
    ...(profile === undefined ? [] : [chunk("ICCP", profile.data)]),
    // A background of transparent black, and a loop count of 0: for ever.
    chunk("ANIM", Buffer.alloc(6)),
    // Each frame at the top left, as large as the canvas, held its delay, drawn over the last without blending (0x02).
    ...parsed.map((cs, i) => chunk("ANMF", u24(0), u24(0), u24(width - 1), u24(height - 1), u24(delays[i] as number), Buffer.from([0x02]), ...cs.filter((c) => ["ALPH", "VP8 ", "VP8L"].includes(c.id)).map((c) => chunk(c.id, c.data)))),
  );
}

const MIN_WIDTH = 320;

/**
 * A film's frames with their marks: each as a WebP, and all of them as an animated WebP that loops, a longer hold on the
 * last. Over `maxBytes` the animation's frames are drawn again narrower, by a quarter at a time down to 320 px; frames are
 * never dropped, and at that floor the result is the answer whatever its size.
 * ponytail: the frames are drawn and encoded by the page's own canvas, so no picture codec and no font is shipped; pass any open page (about:blank will do).
 */
export async function drawFilm(page: PageLike, frames: FilmFrame[], o: DrawOptions = {}): Promise<DrawnFilm> {
  if (frames.length === 0) throw new Error("drawFilm: no frames");
  const delays = frames.map((_, i) => (i === frames.length - 1 ? o.lastDelayMs ?? 3000 : o.delayMs ?? 1500));
  const maxBytes = o.maxBytes ?? 5 * 1024 * 1024;
  const sizes: ({ width: number; height: number } | null)[] = [];
  for (const [i, f] of frames.entries()) sizes.push(await page.evaluate(load, { i, picture: f.picture ?? null }));
  try {
    // One size for the film: the first picture's shape, as wide as the picture is or as the most asked for. A film without
    // a picture has no width to keep, and is drawn 960 px wide.
    const first = sizes.find((s) => s !== null) ?? { width: 16, height: 9 };
    const width = Math.min(o.width ?? 1920, sizes.every((s) => s === null) ? 960 : first.width);
    const heightAt = (w: number): number => Math.max(1, Math.round((first.height * w) / first.width));
    /** Every frame `w` wide, and their height with the bar. */
    const drawAll = async (w: number): Promise<{ webps: Buffer[]; height: number }> => {
      const webps: Buffer[] = [];
      let height = 0;
      for (const [i, f] of frames.entries()) {
        const size = sizes[i];
        // A point is in its own picture's pixels: scaled as that picture is.
        const drawn = await page.evaluate(render, { i, width: w, height: heightAt(w), scale: size === null || size === undefined ? 1 : w / size.width, point: f.point ?? null, line1: f.line1, line2: f.line2, failed: f.failed === true });
        webps.push(Buffer.from(drawn.webp, "base64"));
        height = drawn.height;
      }
      return { webps, height };
    };
    const stills = await drawAll(width);
    // The animation is the stills themselves, until the cap asks for narrower frames.
    let shown = stills;
    let animationWidth = width;
    for (;;) {
      const animation = animate(shown.webps, animationWidth, shown.height, delays);
      if (animation.length <= maxBytes || animationWidth <= MIN_WIDTH) return { stills: stills.webps, animation, width, height: stills.height, animationWidth };
      animationWidth = Math.max(MIN_WIDTH, Math.round(animationWidth * 0.75));
      shown = await drawAll(animationWidth);
    }
  } finally {
    await page.evaluate(() => void delete (globalThis as unknown as { omniqaFilm?: unknown }).omniqaFilm).catch(() => undefined);
  }
}
