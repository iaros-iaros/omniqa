import { promisify } from "node:util";
import { crc32, deflate, deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface Pixels {
  width: number;
  height: number;
  /** 3 (RGB) or 4 (RGBA) bytes per pixel. */
  channels: number;
  /** Row after row, unfiltered. */
  data: Uint8Array;
}

/** The PNG filters' Paeth predictor: whichever of left, above and upper left is closest to left + above − upper left. */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** The pixels of an 8-bit RGB or RGBA PNG without interlacing, every row unfiltered (Chromium uses filters 1 to 4); anything else throws. */
export function decode(png: Buffer): Pixels {
  if (png.length < 29 || !png.subarray(0, 8).equals(SIGNATURE) || png.toString("latin1", 12, 16) !== "IHDR") throw new Error("shrinkPng: not a PNG");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const [depth, type, , , interlace] = png.subarray(24, 29);
  if (depth !== 8 || (type !== 2 && type !== 6) || interlace !== 0) throw new Error(`shrinkPng: only 8-bit RGB or RGBA PNGs without interlacing, not bit depth ${depth}, colour type ${type}, interlace ${interlace}`);
  const chunks: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const channels = type === 6 ? 4 : 3;
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) throw new Error(`shrinkPng: ${raw.length} bytes of image data for ${width} × ${height}, ${(stride + 1) * height} expected`);
  const data = new Uint8Array(stride * height);
  const zeros = new Uint8Array(stride);
  // A Uint8Array keeps the low byte of every sum: the filters' arithmetic is modulo 256.
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = data.subarray(y * stride, (y + 1) * stride);
    const up = y === 0 ? zeros : data.subarray((y - 1) * stride, y * stride);
    switch (filter) {
      case 0:
        row.set(line);
        break;
      case 1:
        for (let i = 0; i < stride; i++) row[i] = line[i] + (i < channels ? 0 : row[i - channels]);
        break;
      case 2:
        for (let i = 0; i < stride; i++) row[i] = line[i] + up[i];
        break;
      case 3:
        for (let i = 0; i < stride; i++) row[i] = line[i] + (((i < channels ? 0 : row[i - channels]) + up[i]) >> 1);
        break;
      case 4:
        for (let i = 0; i < stride; i++) row[i] = line[i] + (i < channels ? up[i] : paeth(row[i - channels], up[i], up[i - channels]));
        break;
      default:
        throw new Error(`shrinkPng: row ${y} has filter type ${filter}, not 0 to 4`);
    }
  }
  return { width, height, channels, data };
}

/** Each output pixel is the rounded mean of the source pixels its box covers; the boxes split the source along rounded edges. */
export function boxFilter(source: Pixels, width: number, height: number): Pixels {
  const { channels } = source;
  const xs = Array.from({ length: width + 1 }, (_, k) => Math.round((k * source.width) / width));
  const ys = Array.from({ length: height + 1 }, (_, k) => Math.round((k * source.height) / height));
  const data = new Uint8Array(width * height * channels);
  for (let oy = 0; oy < height; oy++) {
    for (let ox = 0; ox < width; ox++) {
      const count = (ys[oy + 1] - ys[oy]) * (xs[ox + 1] - xs[ox]);
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let y = ys[oy]; y < ys[oy + 1]; y++) {
          for (let x = xs[ox]; x < xs[ox + 1]; x++) sum += source.data[(y * source.width + x) * channels + c];
        }
        data[(oy * width + ox) * channels + c] = Math.round(sum / count);
      }
    }
  }
  return { width, height, channels, data };
}

function chunk(kind: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body, crc32(head.subarray(4))), 0);
  return Buffer.concat([head, body, crc]);
}

/** A PNG around its rows, filtered and deflated. */
function file({ width, height, channels }: Pixels, idat: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

/** Every row filtered Up (the difference from the row above), which a screen's repeated rows turn into zeros for deflate. */
export function encode(p: Pixels): Buffer {
  const { width, height, channels, data } = p;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 2;
    for (let i = 0; i < stride; i++) raw[y * (stride + 1) + 1 + i] = data[y * stride + i] - (y === 0 ? 0 : data[(y - 1) * stride + i]);
  }
  return file(p, deflateSync(raw));
}

const deflateOffThread = promisify(deflate);

/**
 * The PNG sharp writes by default, rows unfiltered at deflate level 9: a visual judge's pictures, whose bytes count against a request's
 * budget as the earlier tester's did. Level 9 takes seconds on a whole page, so it runs off the main thread, and a run's other
 * pages go on meanwhile.
 */
export async function encodeAsSharp(p: Pixels): Promise<Buffer> {
  const { width, height, channels, data } = p;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return file(p, await deflateOffThread(raw, { level: 9 }));
}

/**
 * A screenshot over the cap, scaled down to `width` × `height` in OmniQA's own process, never in the page: the page's scripts, a
 * cross-origin frame's included, must not see the pixels. A box filter keeps the input's channels and an area of one colour its
 * exact colour, which the fake models' markers rely on.
 */
export function shrinkPng(png: Buffer, width: number, height: number): Buffer {
  // ponytail: 8-bit RGB or RGBA PNGs without interlacing, as Chrome and Firefox write them, and a box filter; a full decoder (palette, grey, 16-bit, Adam7) for other PNGs, a better filter if small text blurs.
  const source = decode(png);
  if (width < 1 || height < 1 || width > source.width || height > source.height) throw new Error(`shrinkPng: ${source.width} × ${source.height} does not shrink to ${width} × ${height}`);
  return encode(boxFilter(source, width, height));
}
