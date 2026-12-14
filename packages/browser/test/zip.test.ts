import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractZip, listZip } from "../src/zip.ts";
import { writeZip } from "./helpers.ts";

test("listZip reads the central directory: kinds, methods, sizes and Unix modes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-zip-"));
  const file = join(dir, "a.zip");
  writeZip(file, [{ name: "app/" }, { name: "app/run.sh", data: "#!/bin/sh\necho hi\n", mode: 0o755, deflate: true }, { name: "app/a.txt", data: "hello" }, { name: "app/link", symlink: "a.txt" }]);
  assert.deepEqual(listZip(file).map((e) => [e.name, e.type, e.method, e.size, e.mode.toString(8)]), [
    ["app/", "dir", 0, 0, "755"],
    ["app/run.sh", "file", 8, 18, "755"],
    ["app/a.txt", "file", 0, 5, "644"],
    ["app/link", "symlink", 0, 5, "777"],
  ]);
});

test("extractZip restores directories, stored and deflated files with their modes, symlinks, and a large entry streamed in chunks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-zip-"));
  const file = join(dir, "a.zip");
  const big = "0123456789abcdef".repeat(20_000);
  writeZip(file, [{ name: "app/" }, { name: "app/run.sh", data: "#!/bin/sh\necho hi\n", mode: 0o755, deflate: true }, { name: "app/a.txt", data: "hello" }, { name: "app/empty", data: "" }, { name: "app/link", symlink: "a.txt" }, { name: "app/big.bin", data: big, deflate: true }]);
  const out = join(dir, "out");
  const entries = await extractZip(file, out);
  assert.equal(entries.length, 6);
  assert.equal(readFileSync(join(out, "app", "run.sh"), "utf8"), "#!/bin/sh\necho hi\n");
  assert.equal(statSync(join(out, "app", "run.sh")).mode & 0o777, 0o755);
  assert.equal(statSync(join(out, "app", "a.txt")).mode & 0o777, 0o644);
  assert.equal(readFileSync(join(out, "app", "empty"), "utf8"), "");
  assert.ok(lstatSync(join(out, "app", "link")).isSymbolicLink());
  assert.equal(readlinkSync(join(out, "app", "link")), "a.txt");
  assert.equal(readFileSync(join(out, "app", "link"), "utf8"), "hello", "the link resolves inside the archive");
  assert.equal(readFileSync(join(out, "app", "big.bin"), "utf8"), big);
});

test("an entry that would escape the directory is refused before anything is written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-zip-"));
  const file = join(dir, "evil.zip");
  writeZip(file, [{ name: "../evil.txt", data: "x" }]);
  await assert.rejects(extractZip(file, join(dir, "out")), /zip: refusing \.\.\/evil\.txt/);
  const links = join(dir, "links.zip");
  writeZip(links, [{ name: "app/" }, { name: "app/out", symlink: "../../etc" }, { name: "app/out/passwd", data: "x" }]);
  await assert.rejects(extractZip(links, join(dir, "out2")), /zip: refusing app\/out -> \.\.\/\.\.\/etc/);
  // Two links that each read as staying inside: the first is a way in the folder that is shorter than its name, so the second's
  // "../.." goes further up than its name says, and the file after it would land beside the folder.
  const stepped = join(dir, "stepped.zip");
  writeZip(stepped, [{ name: "a/b/c/" }, { name: "a/b/c/l", symlink: "../.." }, { name: "a/b/c/l/x", symlink: "../.." }, { name: "a/b/c/l/x/evil.txt", data: "out" }]);
  await assert.rejects(extractZip(stepped, join(dir, "out3", "in")), /zip: refusing a\/b\/c\/l\/x -> \.\.\/\.\./);
  assert.equal(existsSync(join(dir, "evil.txt")) || existsSync(join(dir, "out3", "evil.txt")), false, "nothing was written outside the folder");
  // A link that leads to a folder of the archive by another way is the archive's own business.
  const round = join(dir, "round.zip");
  writeZip(round, [{ name: "a/b/" }, { name: "a/b/up", symlink: ".." }, { name: "a/b/up/file.txt", data: "in" }]);
  await extractZip(round, join(dir, "out4"));
  assert.equal(readFileSync(join(dir, "out4", "a", "file.txt"), "utf8"), "in");
});
