// The two pictures of a failed page in its report: the current capture with what was reported boxed solid red and every other
// change dashed amber, and the baseline as it was compared, each scaled to at most 1,280 px wide and 3,000,000 px, as JPEG at quality 0.9. Scaled in OmniQA's own process; the boxes
// and the JPEG are drawn in a blank page's canvas, as the failure report's frames are, so no image library comes with them.
import type { PageLike } from "../driver.ts";
import { encode, type Pixels } from "../png.ts";
import type { Highlight } from "./compare.ts";
import { resize } from "./resample.ts";

const MAX_WIDTH = 1280;
const MAX_PIXELS = 3_000_000;

/** The size a capture is shown at: at most 3,000,000 px and 1,280 px wide, never larger than it is. */
export function displaySize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (width * height)));
  const w = Math.min(MAX_WIDTH, width, Math.max(1, Math.round(width * scale)));
  return { width: w, height: Math.max(1, Math.round((height * w) / width)) };
}

/** Runs in the page: the PNG drawn as it is, each box filled and stroked (solid red, or dashed amber), out as a JPEG in base64. */
function draw({ png, boxes }: { png: string; boxes: Highlight[] }): Promise<string> {
  return (async () => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    ctx.drawImage(bitmap, 0, 0);
    ctx.lineWidth = 3;
    for (const b of boxes) {
      const x = Math.max(0, Math.round((b.left / 1000) * bitmap.width));
      const y = Math.max(0, Math.round((b.top / 1000) * bitmap.height));
      const w = Math.max(1, Math.round((b.width / 1000) * bitmap.width));
      const h = Math.max(1, Math.round((b.height / 1000) * bitmap.height));
      ctx.setLineDash(b.solid ? [] : [14, 10]);
      ctx.fillStyle = b.solid ? "rgba(240,65,65,0.3)" : "rgba(255,170,30,0.12)";
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = b.solid ? "rgba(255,20,20,0.85)" : "rgba(255,170,30,0.9)";
      ctx.strokeRect(x, y, w, h);
    }
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 })).arrayBuffer());
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  })();
}

/** A picture shown at its display size, with `boxes` drawn on it; `page` is a blank page of Chrome. */
export async function evidenceJpeg(page: PageLike, picture: Pixels, boxes: Highlight[] = []): Promise<Buffer> {
  const size = displaySize(picture.width, picture.height);
  const shown = resize(picture, size.width);
  return Buffer.from(await page.evaluate(draw, { png: encode(shown).toString("base64"), boxes }), "base64");
}
