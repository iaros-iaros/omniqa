import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkOmniqa, runCli } from "./helpers.ts";

const PAGES: Record<string, string> = {
  "/": '<!doctype html><title>Home</title><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a><a href="/d">D</a>',
  "/a": "<!doctype html><title>A</title><button>Go</button>",
  "/b": "<!doctype html><title>B</title>",
  "/c": "<!doctype html><title>C</title>",
  "/d": "<!doctype html><title>D</title>",
};

let server: Server;
let dir: string;

before(async () => {
  server = createServer((req, res) => res.end(PAGES[new URL(req.url ?? "/", "http://x").pathname] ?? "<!doctype html><title>404</title>"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  dir = await mkdtemp(join(tmpdir(), "omniqa-crawl-cli-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Shop", "--url", url, "--prod-url", url], dir);
  assert.equal(init.code, 0, init.stderr);
  // These tests replay on production: explore: false is the per-environment switch (both tiers explore by default).
  const yaml = join(dir, ".omniqa", "product.yaml");
  await writeFile(yaml, (await readFile(yaml, "utf8")).replace(/(tier: production[^\n]*\n)/, "$1    explore: false\n").replace(/replay: \{ desktop: false \}/g, "replay: { desktop: true }"));
});
after(() => server.close());

test("omniqa crawl writes the crawl folder within the page budget and rebuilds the index", async () => {
  const r = await runCli(["crawl", "--max-pages", "3"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /crawled 3 pages of http:\/\/127\.0\.0\.1:\d+ as guest: 3 added, 0 removed, 0 changed\n/);
  assert.match(r.stdout, /indexed \d+ chunks from 5 files/);
  const index = await readFile(join(dir, ".omniqa", "knowledge", "crawl", "index.md"), "utf8");
  assert.match(index, /\n- `\/` — Home \(depth 0, 4 elements\)\n- `\/a` — A \(depth 1, 1 elements\)\n- `\/b` — B/);
  assert.ok(existsSync(join(dir, ".omniqa", "index.sqlite")));
});

test("omniqa crawl crawls an explore-off environment too: no model acts in a crawl, and the flag that once allowed it is still taken", async () => {
  const crawled = await runCli(["crawl", "--env", "production", "--max-pages", "1"], dir);
  assert.equal(crawled.code, 0, crawled.stdout + crawled.stderr);
  assert.doesNotMatch(crawled.stderr, /exploration/);
  const flagged = await runCli(["crawl", "--env", "production", "--allow-explore", "production", "--max-pages", "1"], dir);
  assert.equal(flagged.code, 0, flagged.stdout + flagged.stderr);
});

test("omniqa crawl of a site that does not answer is no crawl of 0 pages: it says why, exits 1 and leaves the earlier crawl as it was", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const original = await readFile(yaml, "utf8");
  const index = join(dir, ".omniqa", "knowledge", "crawl", "index.md");
  const before = await readFile(index, "utf8");
  const dead = createServer((req) => req.socket.destroy());
  await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
  const deadUrl = `http://127.0.0.1:${(dead.address() as { port: number }).port}`;
  try {
    await writeFile(yaml, original.replace(/url: http:\/\/127\.0\.0\.1:\d+/, `url: ${deadUrl}`));
    const r = await runCli(["crawl"], dir);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`\\nomniqa crawl: ${deadUrl} was not crawled: net::ERR_[A-Z_]+ at ${deadUrl}/; what an earlier crawl wrote stays\\n$`), r.stderr);
    assert.doesNotMatch(r.stdout, /crawled 0 pages|indexed/);
    assert.equal(await readFile(index, "utf8"), before);
  } finally {
    dead.close();
    await writeFile(yaml, original);
  }
});

test("a page that stops answering does not hold the crawl for good: the command it left unanswered is given up at the limit, the crawl names the page, exits 1 and leaves the earlier crawl as it was", async () => {
  const yaml = join(dir, ".omniqa", "product.yaml");
  const original = await readFile(yaml, "utf8");
  const index = join(dir, ".omniqa", "knowledge", "crawl", "index.md");
  const before = await readFile(index, "utf8");
  // Loaded, and then its script is busy for longer than the limit below (three seconds: on a busy machine an ordinary command takes a while too).
  const busy = createServer((_req, res) => res.end("<!doctype html><title>Busy</title><script>addEventListener('load', () => setTimeout(() => { const end = Date.now() + 15000; while (Date.now() < end); }, 0));</script>"));
  await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
  try {
    await writeFile(yaml, original.replace(/url: http:\/\/127\.0\.0\.1:\d+/, `url: http://127.0.0.1:${(busy.address() as { port: number }).port}`));
    const started = Date.now();
    const r = await runCli(["crawl"], dir, { OMNIQA_ANSWER_TIMEOUT: "3000" });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /^omniqa crawl: \/ stopped answering \(.*no answer within 3000 ms: the page's script is busy, or something of the browser's own holds the page\)\n$/, r.stderr);
    assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
    assert.equal(await readFile(index, "utf8"), before);
  } finally {
    busy.close();
    await writeFile(yaml, original);
  }
});
