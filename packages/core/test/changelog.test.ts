import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChangeSet } from "../src/adapters.ts";
import { changeHunks, describeChangeSet, hunksOf, localChangeSet, parseUnifiedDiff, repoNameOf } from "../src/changelog.ts";
import { bareRemote } from "./git-fixture.ts";

test("hunksOf reads the old-side range of every hunk header; a pure insertion counts as one line", () => {
  assert.deepEqual(hunksOf("@@ -3,2 +3,4 @@ ctx\n-a\n-b\n+c\n+d\n@@ -10 +12,0 @@\n-d\n@@ -0,0 +1,3 @@\n+x\n"), [{ from: 3, count: 2 }, { from: 10, count: 1 }, { from: 0, count: 1 }]);
  assert.deepEqual(hunksOf(""), []);
});

test("parseUnifiedDiff splits git's output per new path and keeps each file's hunks", () => {
  const text = [
    "diff --git a/x.ts b/x.ts", "index 1..2 100644", "--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-a", "+b",
    "diff --git a/old.ts b/new.ts", "similarity index 90%", "rename from old.ts", "rename to new.ts", "--- a/old.ts", "+++ b/new.ts", "@@ -2 +2 @@", "-c", "+d",
    "diff --git a/gone.ts b/gone.ts", "deleted file mode 100644", "--- a/gone.ts", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-e", "-f",
    "diff --git a/same.ts b/moved.ts", "similarity index 100%", "rename from same.ts", "rename to moved.ts", "",
  ].join("\n");
  assert.deepEqual(parseUnifiedDiff(text), { "x.ts": "@@ -1 +1 @@\n-a\n+b\n", "new.ts": "@@ -2 +2 @@\n-c\n+d\n", "gone.ts": "@@ -1,2 +0,0 @@\n-e\n-f\n" });
});

test("changeHunks shows each file's hunks under its path, the named files first, and says how many files a cap left out", () => {
  const c: ChangeSet = { host: "local", repo: "web", kind: "manual", before: "a", after: "b", commits: [], files: [
    { path: "a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b\n" },
    { path: "b.ts", status: "renamed", from: "old.ts" },
    { path: "c.ts", status: "added", patch: "@@ -0,0 +1 @@\n+c\n" },
    { path: "d.ts", status: "added", patch: "@@ -0,0 +1 @@\n+d\n" },
  ] };
  const A = "--- a.ts\n@@ -1 +1 @@\n-a\n+b";
  assert.equal(changeHunks(c, { cap: 1000 }), `${A}\n--- c.ts\n@@ -0,0 +1 @@\n+c\n--- d.ts\n@@ -0,0 +1 @@\n+d`, "a file without hunks (a pure rename) is left out");
  assert.equal(changeHunks(c, { first: ["d.ts"], only: new Set(["a.ts", "d.ts"]), cap: 1000 }), `--- d.ts\n@@ -0,0 +1 @@\n+d\n${A}`);
  assert.equal(changeHunks(c, { cap: A.length + 4 }), `${A}\n---\n… truncated; 1 more file`, "cut inside the second of three files: one more did not fit");
  assert.equal(changeHunks(c, { only: new Set(["a.ts"]), cap: 5 }), "--- a\n… truncated");
  assert.equal(changeHunks(c, { only: new Set(["b.ts"]), cap: 5 }), "none");
});

test("repoNameOf takes the last path segment without .git", () => {
  assert.equal(repoNameOf("o/r"), "r");
  assert.equal(repoNameOf("group/sub/project"), "project");
  assert.equal(repoNameOf("/path/to/r.git/"), "r");
  assert.equal(repoNameOf("r"), "r");
});

test("localChangeSet lists the files with their status and hunks and the commits oldest first; an unknown sha is refused", async () => {
  const f = await bareRemote();
  await mkdir(join(f.work, "src"), { recursive: true });
  await writeFile(join(f.work, "src", "routes.ts"), "const a = 1;\nconst b = 2;\nexport const home = '/';\n");
  await writeFile(join(f.work, "src", "gone.ts"), "gone\n");
  await writeFile(join(f.work, "src", "old.ts"), "same content here\nline 2\nline 3\n");
  await f.git(f.work, "add", "-A");
  await f.git(f.work, "commit", "-q", "-m", "feat: routes");
  const before = await f.git(f.work, "rev-parse", "HEAD");
  await writeFile(join(f.work, "src", "routes.ts"), "const a = 1;\nconst b = 2;\nexport const home = '/home';\n");
  await rm(join(f.work, "src", "gone.ts"));
  await rename(join(f.work, "src", "old.ts"), join(f.work, "src", "new.ts"));
  await writeFile(join(f.work, "src", "wishlistRoutes.ts"), "export const wishlist = ['/wishlist'];\n");
  await f.git(f.work, "add", "-A");
  await f.git(f.work, "commit", "-q", "-m", "feat(home): rename the home route\n\nThe body is not the title.");
  await writeFile(join(f.work, "README.md"), "# demo\n\nmore\n");
  await f.git(f.work, "add", "-A");
  await f.git(f.work, "commit", "-q", "-m", "docs: readme");
  const after = await f.git(f.work, "rev-parse", "HEAD");
  const c = await localChangeSet(f.work, "demo", before, after);
  assert.deepEqual([c.host, c.repo, c.kind, c.before, c.after, c.title], ["local", "demo", "manual", before, after, "docs: readme"]);
  assert.deepEqual(c.commits.map((x) => x.title), ["feat(home): rename the home route", "docs: readme"]);
  assert.equal(c.commits[0]?.sha.length, 40);
  assert.deepEqual(c.files.map((x) => [x.path, x.status, x.from]), [["README.md", "modified", undefined], ["src/gone.ts", "removed", undefined], ["src/new.ts", "renamed", "src/old.ts"], ["src/routes.ts", "modified", undefined], ["src/wishlistRoutes.ts", "added", undefined]]);
  const routes = c.files.find((x) => x.path === "src/routes.ts");
  assert.match(routes?.patch ?? "", /^@@ -3 \+3 @@/);
  assert.deepEqual(hunksOf(routes?.patch ?? ""), [{ from: 3, count: 1 }]);
  assert.equal(c.files.find((x) => x.path === "src/new.ts")?.patch, undefined, "a pure rename has no hunk");
  assert.match(c.files.find((x) => x.path === "src/wishlistRoutes.ts")?.patch ?? "", /^@@ -0,0 \+1 @@/);
  assert.equal(describeChangeSet(c), `manual on demo (${before.slice(0, 7)}..${after.slice(0, 7)}): 2 commits, 5 files`);
  await assert.rejects(localChangeSet(f.work, "demo", before, "0".repeat(40)), new RegExp(`unknown commit 0{40} in `));
  assert.equal((await localChangeSet(f.work, "demo", before, before, "push")).files.length, 0);
});
