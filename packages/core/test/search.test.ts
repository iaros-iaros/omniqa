import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndex, chunkMarkdown, ftsQuery, openIndex } from "../src/search.ts";

test("chunkMarkdown splits on H2 outside code fences, with the H1 as the first chunk's heading", () => {
  const chunks = chunkMarkdown("# T\nintro\n## A\na1\n```\n## not a heading\n```\n## B\nb1\n", "f.md");
  assert.deepEqual(chunks, [
    { heading: "T", body: "intro" },
    { heading: "A", body: "a1\n```\n## not a heading\n```" },
    { heading: "B", body: "b1" },
  ]);
});

test("chunkMarkdown uses the fallback heading without an H1 and drops an empty preamble", () => {
  assert.deepEqual(chunkMarkdown("intro only\n", "notes.md"), [{ heading: "notes.md", body: "intro only" }]);
  assert.deepEqual(chunkMarkdown("\n## Only\nbody\n", "x.md"), [{ heading: "Only", body: "body" }]);
  assert.deepEqual(chunkMarkdown("", "x.md"), []);
});

test("ftsQuery quotes each word and joins with OR", () => {
  assert.equal(ftsQuery("how does a user buy chips?"), '"how" OR "does" OR "user" OR "buy" OR "chips"');
  assert.equal(ftsQuery("?!"), "");
  assert.equal(ftsQuery("a I"), "");
});

async function knowledge(): Promise<{ dir: string; db: string }> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-kb-"));
  await mkdir(join(dir, "repos", "x"), { recursive: true });
  await mkdir(join(dir, "crawl"));
  await writeFile(join(dir, "repos", "x", "map.md"), "# x\n\n## Routes\n\n- `/chips` (src/routes.tsx)\n\n## Buy\n\nnothing to see\n");
  await writeFile(join(dir, "crawl", "chips.md"), "## Elements\n\ne1 | link | Discover\ne4 | button | Buy for $9.99\ne5 | button | Get chips now\n");
  await writeFile(join(dir, "crawl", "notes.txt"), "## Elements\nignored");
  return { dir, db: join(dir, "index.sqlite") };
}

test("buildIndex indexes every markdown chunk and is idempotent", async () => {
  const { dir, db } = await knowledge();
  assert.deepEqual(await buildIndex({ knowledgeDir: dir, dbFile: db }), { files: 2, chunks: 3 });
  assert.ok(existsSync(db));
  assert.deepEqual(await buildIndex({ knowledgeDir: dir, dbFile: db }), { files: 2, chunks: 3 });
  const index = openIndex(db);
  assert.equal(index.search("Discover").length, 1);
  assert.equal(index.count(), 3);
  index.close();
});

test("search ranks by bm25 with headings weighted, returns snippets and full bodies, and stems", async () => {
  const { dir, db } = await knowledge();
  await buildIndex({ knowledgeDir: dir, dbFile: db });
  const index = openIndex(db);
  const hits = index.search("buy chips");
  assert.equal(hits[0]?.file, "crawl/chips.md");
  assert.equal(hits[0]?.heading, "Elements");
  assert.match(hits[0]?.snippet ?? "", /\[Buy\]/);
  assert.equal(hits[0]?.body, "e1 | link | Discover\ne4 | button | Buy for $9.99\ne5 | button | Get chips now");
  assert.equal(index.search("buy")[0]?.heading, "Buy", "a word in a heading outranks the same word in a body");
  assert.equal(index.search("chip")[0]?.file, "crawl/chips.md");
  assert.deepEqual(index.search(""), []);
  assert.equal(index.search("buy", 1).length, 1);
  index.close();
});

test("search shows at most two chunks per file so one big file does not crowd out the rest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-kb-"));
  await writeFile(join(dir, "big.md"), ["# chips"].concat(Array.from({ length: 6 }, (_, i) => `## Part ${i}\n\nchips chips chips`)).join("\n\n"));
  await writeFile(join(dir, "other.md"), "## Elsewhere\n\nchips once\n");
  const db = join(dir, "index.sqlite");
  await buildIndex({ knowledgeDir: dir, dbFile: db });
  const index = openIndex(db);
  const hits = index.search("chips", 5);
  assert.equal(hits.filter((h) => h.file === "big.md").length, 2);
  assert.ok(hits.some((h) => h.file === "other.md"));
  index.close();
});

test("loading the index module does not print the node:sqlite ExperimentalWarning, while other warnings still print", async () => {
  const { execFile } = await import("node:child_process");
  const script = `await import(${JSON.stringify(new URL("../src/search.ts", import.meta.url).href)}); process.emitWarning("still printed", "DeprecationWarning");`;
  const stderr = await new Promise<string>((resolve) => execFile(process.execPath, ["--input-type=module", "-e", script], (_err, _stdout, err) => resolve(err)));
  assert.match(stderr, /DeprecationWarning: still printed/);
  assert.doesNotMatch(stderr, /ExperimentalWarning/);
});
