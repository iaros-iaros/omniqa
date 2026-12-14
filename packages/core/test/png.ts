import { crc32, deflateSync, inflateSync } from "node:zlib";

/**
 * The fakes' screenshots. A fake page or app marks each element of its table with an 8 × 8 square in `markerColor(n)` centred on
 * row e<n>, and a fake model finds the square: it reads the point off the screenshot, the way a model does, so the engine's
 * confirmation runs for real. No page under test uses these colours: red 255, green and blue the ref number.
 */
export const markerColor = (ref: number): [number, number, number] => [255, (ref >> 8) & 255, ref & 255];

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(kind: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A white 8-bit RGB PNG of `width` × `height` with a marker square centred on each mark. */
export function pngWithMarkers(width: number, height: number, marks: { ref: number; x: number; y: number }[] = []): Buffer {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height, 255);
  for (let y = 0; y < height; y++) raw[y * stride] = 0;
  for (const m of marks) {
    const colour = markerColor(m.ref);
    for (let y = Math.max(0, m.y - 4); y < Math.min(height, m.y + 4); y++) {
      for (let x = Math.max(0, m.x - 4); x < Math.min(width, m.x + 4); x++) raw.set(colour, y * stride + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** The pixels of an 8-bit RGB or RGBA PNG that is not interlaced (what Chromium, a canvas and `pngWithMarkers` write), as RGBA. */
export function decodePng(png: Buffer): { width: number; height: number; rgba: Uint8Array } {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const type = png[25];
  if (png[24] !== 8 || (type !== 2 && type !== 6) || png[28] !== 0) throw new Error(`decodePng: only 8-bit RGB or RGBA without interlacing, not depth ${png[24]} type ${type}`);
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  const channels = type === 6 ? 4 : 3;
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? (row[i - channels] as number) : 0;
      const b = previous[i] as number;
      const c = i >= channels ? (previous[i - channels] as number) : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const predicted = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth : 0;
      row[i] = ((line[i] as number) + predicted) & 255;
    }
    for (let x = 0; x < width; x++) rgba.set([row[x * channels] as number, row[x * channels + 1] as number, row[x * channels + 2] as number, channels === 4 ? (row[x * channels + 3] as number) : 255], (y * width + x) * 4);
    previous = row;
  }
  return { width, height, rgba };
}

/** The centre of row e<ref>'s marker in the screenshot, in its pixels; undefined when the screenshot has none. */
export function markerPoint(png: Buffer, ref: number): { x: number; y: number } | undefined {
  const { width, rgba } = decodePng(png);
  const [r, g, b] = markerColor(ref);
  let n = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] !== r || rgba[i + 1] !== g || rgba[i + 2] !== b) continue;
    n++;
    sx += (i / 4) % width;
    sy += Math.floor(i / 4 / width);
  }
  return n === 0 ? undefined : { x: Math.round(sx / n), y: Math.round(sy / n) };
}
