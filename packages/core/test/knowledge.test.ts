import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentRef, knowledgeCommit, knowledgeStamp, readKnowledgeStamp, stampKnowledge } from "../src/knowledge.ts";

test("knowledge stamps sit after the H1, replace an older stamp, and read back", () => {
  const stamp = knowledgeStamp("web 9d7af12, api f4d650d", new Date("2026-10-17T18:00:00.000Z"));
  assert.equal(stamp, "<!-- knowledge: web 9d7af12, api f4d650d 2026-10-17T18:00:00.000Z -->");
  assert.equal(stampKnowledge("# Title\n\nbody\n", stamp), `# Title\n${stamp}\n\nbody\n`);
  assert.equal(stampKnowledge("no heading\n", stamp), `${stamp}\nno heading\n`);
  const older = stampKnowledge("# Title\n\nbody\n", knowledgeStamp("web 1111111", new Date("2026-10-16T00:00:00Z")));
  assert.equal(stampKnowledge(older, stamp), `# Title\n${stamp}\n\nbody\n`);
  assert.deepEqual(readKnowledgeStamp(stampKnowledge("# T\n", stamp)), { commit: "web 9d7af12, api f4d650d", at: "2026-10-17T18:00:00.000Z" });
  assert.equal(readKnowledgeStamp("# T\n"), undefined);
});

test("knowledgeCommit joins the repo maps' recorded commits by name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-kc-"));
  assert.equal(await knowledgeCommit(dir), "no-repo");
  await mkdir(join(dir, "repos", "web"), { recursive: true });
  await mkdir(join(dir, "repos", "api"), { recursive: true });
  await writeFile(join(dir, "repos", "web", "map.md"), "# web\n\n## Ingest\n\n- commit: `9d7af12`\n");
  await writeFile(join(dir, "repos", "api", "map.md"), "# api\n\n## Ingest\n\n- commit: `f4d650d`\n");
  assert.equal(await knowledgeCommit(dir), "api f4d650d, web 9d7af12");
});

test("a citation of a crawled page follows the page where the knowledge build moved it: a guest's pages go to crawl/guest/ once the environment has an account, and back once it has none", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-moved-"));
  await mkdir(join(dir, "crawl", "guest"), { recursive: true });
  await mkdir(join(dir, "crawl", "prod"), { recursive: true });
  await writeFile(join(dir, "crawl", "guest", "signup.md"), "# /signup\n");
  await writeFile(join(dir, "crawl", "prod", "signup.md"), "# /signup\n");
  await writeFile(join(dir, "crawl", "home.md"), "# /\n");
  // The plan was made from a crawl of the guest alone, before the accounts.
  assert.equal(currentRef(dir, "crawl/signup.md › Page"), "crawl/guest/signup.md › Page", "the guest's page of the same environment, not production's");
  assert.equal(currentRef(dir, "crawl/signup.md"), "crawl/guest/signup.md");
  // The accounts were removed since: the guest's pages are the crawl's own again.
  assert.equal(currentRef(dir, "crawl/guest/home.md › Page"), "crawl/home.md › Page");
  // A file that is there, one that is nowhere, and what is no crawled page stay as they are.
  for (const ref of ["crawl/home.md › Page", "crawl/nope.md › Page", "docs/readme.md › Intro", "user-added"]) assert.equal(currentRef(dir, ref), ref);
});
