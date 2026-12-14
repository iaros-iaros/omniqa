import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemory } from "../src/memory.ts";
import { chunkMarkdown } from "../src/search.ts";

const at = () => new Date("2026-10-15T20:00:00Z");

test("remember creates the kind's file with a header and one H2 per memory, appending in order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-mem-"));
  const memory = createMemory(dir, at);
  await memory.remember("heals", "healed step 1 of t", "- click text \"A\"\n+ click text \"B\"");
  const first = await readFile(join(dir, "memory", "heals.md"), "utf8");
  assert.match(first, /^# heals memory\n/);
  assert.match(first, /\n## 2026-10-15 20:00 healed step 1 of t\n\n- click text "A"\n\+ click text "B"\n/);
  await memory.remember("heals", "behavior-changed at step 2 of t", "gone");
  const second = await readFile(join(dir, "memory", "heals.md"), "utf8");
  assert.ok(second.startsWith(first));
  assert.match(second, /## 2026-10-15 20:00 behavior-changed at step 2 of t\n\ngone\n/);
  assert.deepEqual(chunkMarkdown(second, "heals.md").map((c) => c.heading), ["heals memory", "2026-10-15 20:00 healed step 1 of t", "2026-10-15 20:00 behavior-changed at step 2 of t"]);
});

test("remember flattens a multi-line title and keeps kinds apart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-mem-"));
  const memory = createMemory(dir, at);
  await memory.remember("facts", "how does\na user\nbuy chips?", "Open /chips.");
  const facts = await readFile(join(dir, "memory", "facts.md"), "utf8");
  assert.match(facts, /## 2026-10-15 20:00 how does a user buy chips\?\n/);
  await assert.rejects(readFile(join(dir, "memory", "heals.md"), "utf8"), /ENOENT/);
});
