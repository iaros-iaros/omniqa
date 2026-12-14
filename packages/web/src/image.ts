// The WebAssembly module of a visual test's image work: the loops over a resize's pixels, written in Rust (packages/web/image,
// built by scripts/build-image.sh into image/image.wasm, which is committed and published as it is), about seven times as fast
// there as they were in TypeScript. The module allocates nothing and keeps nothing between calls: its caller lays every buffer
// out in its memory and tells it where each one is.
import { readFileSync } from "node:fs";

/** What the module exports; packages/web/image/src/lib.rs says what each loop reads and writes. */
interface Loops {
  memory: WebAssembly.Memory;
  shrink_by(d: number, w: number, h: number, ch: number, k: number, vertical: number, out: number, ow: number, oh: number): void;
  reduce_v(d: number, rowLen: number, inRows: number, out: number, outLen: number, n: number, rows: number, starts: number, table: number, tableLen: number, acc: number): void;
  reduce_h(d: number, w: number, h: number, ch: number, out: number, outLen: number, n: number, taps: number, starts: number, table: number, tableLen: number): void;
}

/** The module's memory for one piece of work: buffers laid out one after another, and the loops that read and write them. */
export interface ImageMemory {
  loops: Loops;
  /** Room for `bytes` bytes: where it starts. */
  alloc(bytes: number): number;
  /** A copy of `bytes` inside: where it starts. */
  put(bytes: Uint8Array): number;
  /** A copy of 32-bit numbers inside: where it starts. */
  putInts(ints: Int32Array): number;
  /** `length` bytes from `at`, to copy out at once: the next piece of work writes over them. */
  view(at: number, length: number): Uint8Array;
}

let memory: ImageMemory | undefined;
/** Where the layout starts, past what the module itself starts with (its stack and constants), and where its next buffer goes. */
let base = 0;
let top = 0;

/**
 * The module's memory, emptied for a piece of work: what was laid out before is written over. One instance serves the process,
 * made when first asked for. A WebAssembly memory grows and never shrinks, so a picture goes through it a band of rows at a
 * time (visual/resample.ts), and it holds one band and what that comes out as: megabytes, however long the picture.
 */
export function imageMemory(): ImageMemory {
  if (!memory) {
    const loops = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(new URL("../image/image.wasm", import.meta.url)))).exports as unknown as Loops;
    base = loops.memory.buffer.byteLength;
    const alloc = (bytes: number): number => {
      const at = top;
      top = Math.ceil((top + bytes) / 16) * 16; // the next one aligned, as 32-bit numbers have to be
      const missing = top - loops.memory.buffer.byteLength;
      if (missing > 0) loops.memory.grow(Math.ceil(missing / 65536));
      return at;
    };
    // A view is made anew each time: growing the memory replaces its buffer.
    memory = {
      loops,
      alloc,
      put(bytes) {
        const at = alloc(bytes.length);
        new Uint8Array(loops.memory.buffer).set(bytes, at);
        return at;
      },
      putInts(ints) {
        const at = alloc(ints.byteLength);
        new Int32Array(loops.memory.buffer, at, ints.length).set(ints);
        return at;
      },
      view: (at, length) => new Uint8Array(loops.memory.buffer, at, length),
    };
  }
  top = base;
  return memory;
}
