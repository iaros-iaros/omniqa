import { closeSync, createReadStream, createWriteStream, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createInflateRaw, inflateRawSync } from "node:zlib";

export interface ZipEntry {
  name: string;
  type: "file" | "dir" | "symlink";
  /** 0 stored, 8 deflated. */
  method: number;
  compressedSize: number;
  size: number;
  /** Unix permission bits; 644 or 755 when the archiver recorded none. */
  mode: number;
  /** Where the entry's local header starts. */
  headerOffset: number;
}

const END_OF_DIRECTORY = 0x06054b50;
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;

function readAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buffer, done, length - done, position + done);
    if (n === 0) throw new Error("zip: unexpected end of file");
    done += n;
  }
  return buffer;
}

/** The central directory of a zip: every entry's name, kind, method, sizes and Unix mode. */
// ponytail: no zip64, no encryption, no CRC check, Unix archivers only (a directory entry without its trailing slash from another archiver would land as a file): Chrome for Testing's archives are made by one, and a damaged download fails to inflate.
export function listZip(file: string): ZipEntry[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const tailLength = Math.min(size, 22 + 65_535);
    const tail = readAt(fd, size - tailLength, tailLength);
    let at = tail.length - 22;
    while (at >= 0 && tail.readUInt32LE(at) !== END_OF_DIRECTORY) at--;
    if (at < 0) throw new Error(`zip: ${file} has no end-of-central-directory record`);
    const count = tail.readUInt16LE(at + 10);
    const directory = readAt(fd, tail.readUInt32LE(at + 16), tail.readUInt32LE(at + 12));
    const entries: ZipEntry[] = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (directory.readUInt32LE(p) !== CENTRAL_HEADER) throw new Error(`zip: ${file} has a damaged central directory`);
      const unix = directory.readUInt16LE(p + 4) >> 8 === 3;
      const nameLength = directory.readUInt16LE(p + 28);
      const name = directory.toString("utf8", p + 46, p + 46 + nameLength);
      const high = unix ? directory.readUInt32LE(p + 38) >>> 16 : 0;
      const kind = high & 0o170000;
      const type = kind === 0o120000 ? "symlink" : kind === 0o040000 || name.endsWith("/") ? "dir" : "file";
      const bits = high & 0o777;
      entries.push({
        name,
        type,
        method: directory.readUInt16LE(p + 10),
        compressedSize: directory.readUInt32LE(p + 20),
        size: directory.readUInt32LE(p + 24),
        mode: bits !== 0 ? bits : type === "dir" ? 0o755 : 0o644,
        headerOffset: directory.readUInt32LE(p + 42),
      });
      p += 46 + nameLength + directory.readUInt16LE(p + 30) + directory.readUInt16LE(p + 32);
    }
    return entries;
  } finally {
    closeSync(fd);
  }
}

/** Unpack `file` into `dir`: directories, files with their modes (stored or deflated, streamed), symlinks. A name that would leave `dir` is refused before anything is written, a symlink pointing outside it when it is reached (a later entry could be written through it). */
export async function extractZip(file: string, into: string): Promise<ZipEntry[]> {
  const dir = resolve(into);
  const entries = listZip(file);
  for (const e of entries) {
    if (e.name.split("/").includes("..") || !join(dir, e.name).startsWith(dir + sep)) throw new Error(`zip: refusing ${e.name}`);
  }
  mkdirSync(dir, { recursive: true });
  const root = realpathSync(dir);
  const inside = (path: string): boolean => path === root || path.startsWith(root + sep);
  /**
   * Where a link's text leads from the folder it is in, followed as the file system follows it: through the links already
   * unpacked. Read as text alone, a link that is a shorter way to a folder than its name makes the next one's `..` go further
   * up than it says. Undefined once the way leaves the folder.
   */
  const leadsTo = (from: string, link: string): string | undefined => {
    let at = from;
    for (const part of link.split("/")) {
      if (part === "" || part === ".") continue;
      const next = part === ".." ? dirname(at) : join(at, part);
      const isLink = part !== ".." && lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink() === true;
      try {
        at = isLink ? realpathSync(next) : next;
      } catch {
        return undefined; // a link to nowhere, or one that goes round
      }
      if (!inside(at)) return undefined;
    }
    return at;
  };
  const fd = openSync(file, "r");
  try {
    for (const e of entries) {
      const target = join(dir, e.name);
      if (e.type === "dir") {
        mkdirSync(target, { recursive: true });
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      // The folder the entry really lands in, links followed.
      const parent = realpathSync(dirname(target));
      if (!inside(parent)) throw new Error(`zip: refusing ${e.name}`);
      const local = readAt(fd, e.headerOffset, 30);
      if (local.readUInt32LE(0) !== LOCAL_HEADER) throw new Error(`zip: ${e.name} has a damaged local header`);
      if (e.method !== 0 && e.method !== 8) throw new Error(`zip: ${e.name} uses compression method ${e.method}`);
      const start = e.headerOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      if (e.type === "symlink") {
        const raw = readAt(fd, start, e.compressedSize);
        const link = (e.method === 8 ? inflateRawSync(raw) : raw).toString("utf8");
        const to = link.startsWith("/") ? undefined : leadsTo(parent, link);
        if (to === undefined || to === root) throw new Error(`zip: refusing ${e.name} -> ${link}`);
        rmSync(target, { force: true });
        symlinkSync(link, target);
        continue;
      }
      if (e.compressedSize === 0) {
        writeFileSync(target, "", { mode: e.mode });
        continue;
      }
      const source = createReadStream(file, { start, end: start + e.compressedSize - 1 });
      const sink = createWriteStream(target, { mode: e.mode });
      if (e.method === 8) await pipeline(source, createInflateRaw(), sink);
      else await pipeline(source, sink);
    }
  } finally {
    closeSync(fd);
  }
  return entries;
}
