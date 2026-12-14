import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GitHost } from "../src/adapters.ts";
import { persist, slugify } from "../src/persist.ts";
import { bareRemote, type BareRemote } from "./git-fixture.ts";

function fakeHost() {
  const opened: Parameters<GitHost["openPullRequest"]>[0][] = [];
  const updated: Parameters<GitHost["updatePullRequest"]>[0][] = [];
  /** Request n is opened[n - 1]; one that was merged or closed is listed here. */
  const closed = new Set<number>();
  const url = (n: number) => `https://host/pr/${n}`;
  const host: GitHost = {
    name: "fake",
    fetchPullRequest: () => Promise.reject(new Error("unused")),
    commit: () => Promise.reject(new Error("persist commits through core git, not the host")),
    async openPullRequest(o) {
      opened.push({ ...o });
      return { url: url(opened.length), branch: o.branch, base: o.base, diff: "" };
    },
    async findPullRequest(o) {
      const at = opened.findLastIndex((request, i) => request.branch === o.branch && !closed.has(i + 1));
      return at < 0 ? undefined : { url: url(at + 1), body: (opened[at] as (typeof opened)[number]).body };
    },
    async updatePullRequest(o) {
      updated.push(o);
      (opened[Number(o.url.split("/").at(-1)) - 1] as (typeof opened)[number]).body = o.body;
    },
  };
  return { host, opened, updated, closed };
}

async function recording(f: BareRemote): Promise<void> {
  await mkdir(join(f.work, "tests", "__recordings__"), { recursive: true });
  await writeFile(join(f.work, "tests", "__recordings__", "shop.json"), "{}\n");
}

const fixed = () => new Date("2026-10-15T20:05:00Z");
const options = (f: BareRemote, extra: Record<string, unknown> = {}) => ({ repoDir: f.work, paths: ["tests"], title: "test: heal 1 step", body: "reviewer: same button", protectedBranches: ["main"], env: f.env, now: fixed, ...extra });

test("slugify makes a short kebab-case name", () => {
  assert.equal(slugify("test: heal 1 step"), "test-heal-1-step");
  assert.equal(slugify('  Guest can "browse" categories! '), "guest-can-browse-categories");
  assert.equal(slugify("x".repeat(80)).length, 60);
});

test("on an unprotected branch the change is committed and pushed there", async () => {
  const f = await bareRemote();
  await recording(f);
  const r = await persist(options(f));
  assert.equal(r.kind, "commit");
  if (r.kind !== "commit") return;
  assert.equal(r.branch, "feature");
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), r.sha);
  assert.equal(await f.git(f.remote, "log", "-1", "--format=%B", "feature"), "test: heal 1 step\n\nreviewer: same button");
});

test("a pull request the host refuses leaves the changes pushed on the omniqa branch, which the error names", async () => {
  const f = await bareRemote();
  await f.git(f.work, "checkout", "-q", "main");
  await recording(f);
  const host: GitHost = { ...fakeHost().host, openPullRequest: () => Promise.reject(new Error("github answered HTTP 403 for POST /repos/o/r/pulls: no")) };
  await assert.rejects(persist(options(f, { host })), (e: Error) => /^github answered HTTP 403 for POST \/repos\/o\/r\/pulls: no; the changes are pushed on omniqa\/test-heal-1-step-20261015-200500-[0-9a-f]{7}$/.test(e.message));
  assert.match(await f.git(f.remote, "branch", "--list", "omniqa/*"), /omniqa\/test-heal-1-step-20261015-200500-[0-9a-f]{7}/);
});

test("on a protected branch a pull request is opened from an omniqa branch and the protected branch is untouched", async () => {
  const f = await bareRemote();
  await f.git(f.work, "checkout", "-q", "main");
  const mainBefore = await f.git(f.work, "rev-parse", "main");
  await recording(f);
  const { host, opened } = fakeHost();
  const r = await persist(options(f, { host }));
  assert.equal(r.kind, "pull-request");
  if (r.kind !== "pull-request") return;
  assert.equal(r.branch, `omniqa/test-heal-1-step-20261015-200500-${r.sha.slice(0, 7)}`);
  assert.equal(r.base, "main");
  assert.equal(r.url, "https://host/pr/1");
  assert.deepEqual(opened, [{ repoDir: f.work, branch: r.branch, base: "main", title: "test: heal 1 step", body: "reviewer: same button" }]);
  assert.equal(await f.git(f.remote, "rev-parse", r.branch), r.sha);
  assert.equal(await f.git(f.remote, "rev-parse", "main"), mainBefore);
  assert.equal(await f.git(f.work, "rev-parse", "main"), mainBefore);
});

test("prBody is the pull request's description and the commit keeps body: what only a reader of the request needs stays out of git", async () => {
  const f = await bareRemote();
  await recording(f);
  const { host, opened } = fakeHost();
  const r = await persist(options(f, { scheduled: true, host, prBody: "## Proposed tests\n\nreviewer: same button" }));
  assert.equal(r.kind, "pull-request");
  if (r.kind !== "pull-request") return;
  assert.equal(opened[0]!.body, "## Proposed tests\n\nreviewer: same button");
  assert.equal(await f.git(f.remote, "log", "-1", "--format=%B", r.branch), "test: heal 1 step\n\nreviewer: same button");
});

test("a scheduled run opens a pull request even on an unprotected branch", async () => {
  const f = await bareRemote();
  await recording(f);
  const { host, opened } = fakeHost();
  const r = await persist(options(f, { host, scheduled: true }));
  assert.equal(r.kind, "pull-request");
  assert.equal(opened[0]?.base, "feature");
});

test("nothing to commit is reported without touching git or the host", async () => {
  const f = await bareRemote();
  const { host, opened } = fakeHost();
  assert.deepEqual(await persist(options(f, { host })), { kind: "nothing" });
  assert.equal(opened.length, 0);
  assert.equal(await f.git(f.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"), "main");
});

test("a protected branch without a git host, and a detached head outside CI, fail with advice", async () => {
  const f = await bareRemote();
  await recording(f);
  await f.git(f.work, "checkout", "-q", "main");
  await assert.rejects(persist(options(f)), /opening a pull request needs a git host: add gitHosts\.github or gitHosts\.gitlab to omniqa\.config\.ts/);
  await f.git(f.work, "checkout", "-q", "--detach");
  // The advice names what there is to do: it named a --branch flag, which no command has.
  await assert.rejects(persist(options(f)), /^Error: cannot tell the branch under test: HEAD is detached and no CI variable names a branch; check one out \(git switch <branch>\) and run again$/);
  const r = await persist(options(f, { env: { ...f.env, GITHUB_HEAD_REF: "feature" } }));
  assert.equal(r.kind, "commit");
  assert.equal(await f.git(f.remote, "log", "-1", "--format=%s", "feature"), "test: heal 1 step");
});

test("prPrefix starts the pull request branch and the time to the second and the commit end it: two pull requests in the same second get a branch each", async () => {
  const f = await bareRemote();
  await f.git(f.work, "checkout", "-q", "main");
  const { host, opened } = fakeHost();
  const branches: string[] = [];
  await recording(f);
  for (const content of ["{}\n", '{"a":1}\n']) {
    await writeFile(join(f.work, "tests", "__recordings__", "shop.json"), content);
    const r = await persist(options(f, { host, prPrefix: "omniqa/sync" }));
    assert.equal(r.kind, "pull-request");
    if (r.kind !== "pull-request") return;
    assert.equal(r.branch, `omniqa/sync-20261015-200500-${r.sha.slice(0, 7)}`);
    assert.equal(await f.git(f.remote, "rev-parse", r.branch), r.sha);
    branches.push(r.branch);
  }
  assert.notEqual(branches[0], branches[1]);
  assert.deepEqual(opened.map((o) => o.branch), branches);
});

test("with collect, one pull request takes every run of a branch until it is merged: the first run opens it from the branch that is named, and each run after adds a commit on its head and gives it its description, whatever the rule of the branch under test", async () => {
  const f = await bareRemote();
  const head = await f.git(f.work, "rev-parse", "HEAD");
  await recording(f);
  const { host, opened, updated, closed } = fakeHost();
  const collect = { branch: "omniqa/sync/feature/top", title: "sync: test updates for feature", body: (earlier: string) => `${earlier}\n\nand: the same field` };
  const first = await persist(options(f, { host, scheduled: true, collect }));
  assert.deepEqual(first, { kind: "pull-request", branch: collect.branch, base: "feature", sha: await f.git(f.remote, "rev-parse", collect.branch), url: "https://host/pr/1" });
  assert.deepEqual(opened, [{ repoDir: f.work, branch: collect.branch, base: "feature", title: "test: heal 1 step", body: "reviewer: same button" }]);
  // The next run healed another recording. It is not scheduled and feature is not protected: a request is open, and what stands on it goes there.
  await writeFile(join(f.work, "tests", "__recordings__", "cart.json"), "{}\n");
  const second = await persist(options(f, { host, collect, title: "test: heal 2 steps", body: "reviewer: the same field" }));
  assert.deepEqual(second, { kind: "pull-request", branch: collect.branch, base: "feature", sha: await f.git(f.remote, "rev-parse", collect.branch), url: "https://host/pr/1", added: true });
  if (first.kind !== "pull-request" || second.kind !== "pull-request") return;
  assert.equal(await f.git(f.remote, "rev-parse", `${second.sha}^`), first.sha, "on the request's head");
  assert.equal(await f.git(f.remote, "log", "-1", "--format=%B", second.sha), "test: heal 2 steps\n\nreviewer: the same field");
  assert.equal(await f.git(f.remote, "ls-tree", "-r", "--name-only", second.sha), "README.md\ntests/__recordings__/cart.json\ntests/__recordings__/shop.json");
  assert.equal(opened.length, 1, "no second request");
  assert.deepEqual(updated, [{ url: "https://host/pr/1", body: "reviewer: same button\n\nand: the same field", title: "sync: test updates for feature" }]);
  assert.equal(await f.git(f.work, "rev-parse", "feature"), head, "the branch under test is as it was");
  assert.equal(await f.git(f.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"), "main\nomniqa/sync/feature/top");
  // A run that changed nothing the request does not hold adds nothing.
  assert.deepEqual(await persist(options(f, { host, collect })), { kind: "nothing" });
  assert.equal(updated.length, 1);
  // The request is merged or closed and its branch left behind: the next run that needs one starts the branch over.
  closed.add(1);
  await writeFile(join(f.work, "tests", "__recordings__", "search.json"), "{}\n");
  const third = await persist(options(f, { host, scheduled: true, collect }));
  assert.deepEqual(third, { kind: "pull-request", branch: collect.branch, base: "feature", sha: await f.git(f.remote, "rev-parse", collect.branch), url: "https://host/pr/2" });
  if (third.kind !== "pull-request") return;
  assert.equal(await f.git(f.remote, "rev-parse", `${third.sha}^`), head, "on the branch under test, not on what was left behind");
  // With no request open and no rule that asks for one, a change is a commit on the branch, as without collect.
  closed.add(2);
  await writeFile(join(f.work, "tests", "__recordings__", "account.json"), "{}\n");
  const fourth = await persist(options(f, { host, collect }));
  assert.equal(fourth.kind, "commit");
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), fourth.kind === "commit" ? fourth.sha : "", "on feature");
  assert.equal(opened.length, 2);
});

test("with collect, a host that cannot be asked for the open request stops a run that needs a pull request, and not one that commits on its branch", async () => {
  const f = await bareRemote();
  await recording(f);
  const { host, closed } = fakeHost();
  const collect = { branch: "omniqa/sync/feature/top" };
  // An earlier request left its branch on the remote; since then the token went.
  await persist(options(f, { host, scheduled: true, collect }));
  closed.add(1);
  const mute: GitHost = { ...host, findPullRequest: () => Promise.reject(new Error("FAKE_TOKEN is not set")) };
  await writeFile(join(f.work, "tests", "__recordings__", "cart.json"), "{}\n");
  await assert.rejects(persist(options(f, { host: mute, scheduled: true, collect })), /FAKE_TOKEN is not set/);
  const r = await persist(options(f, { host: mute, collect }));
  assert.equal(r.kind, "commit", "as before there was one request per branch: a commit on the branch asks no host");
});

/** What the request of a run's jobs says once these jobs added to it: the first one's own description, then a row of each other. */
const rows = (...names: string[]) => ["| Test |", ...names.map((name) => `| ${name} |`)].join("\n");

test("with shared, the jobs of one CI run that each push what they changed share one pull request: the first opens it from the branch that is named with its own description, each other adds its commit on top and makes the description from the one that is there, a job under whose hands it was opened too; a branch that takes pushes is committed on as before", async () => {
  const f = await bareRemote();
  await f.git(f.work, "push", "-q", "-u", "origin", "feature");
  const base = await f.git(f.work, "rev-parse", "HEAD");
  const { host, opened, updated } = fakeHost();
  const shared = { branch: "omniqa/heals-dev-e2e-7", title: "test: heals of the dev e2e tests" };
  /** A job of the run: its own clone of the commit the run started on, one recording changed, in CI. */
  const job = async (name: string, extra: Record<string, unknown> = {}) => {
    const dir = name === "a" ? f.work : join(dirname(f.work), name);
    if (dir !== f.work) await f.git(dirname(f.work), "clone", "-q", "-b", "feature", f.remote, dir);
    await f.git(dir, "reset", "-q", "--hard", base);
    await mkdir(join(dir, "tests", "__recordings__"), { recursive: true });
    await writeFile(join(dir, "tests", "__recordings__", `${name}.json`), "{}\n");
    return persist(options(f, { repoDir: dir, title: `test: heal 1 step of @${name}`, body: `what @${name} healed`, prBody: rows(name), protectedBranches: ["feature"], host, env: { ...f.env, CI: "true" }, shared: { ...shared, body: (earlier: string) => `${earlier}\n| ${name} |` }, ...extra }));
  };
  const a = await job("a");
  assert.deepEqual(a, { kind: "pull-request", branch: shared.branch, base: "feature", sha: await f.git(f.remote, "rev-parse", shared.branch), url: "https://host/pr/1" });
  assert.deepEqual(opened, [{ repoDir: f.work, branch: shared.branch, base: "feature", title: shared.title, body: rows("a") }]);
  assert.equal(await f.git(f.remote, "log", "-1", "--format=%B", shared.branch), "test: heal 1 step of @a\n\nwhat @a healed", "the commit is the job's own");
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), base, "the branch under test is untouched");
  // The next job started on the same commit: its commit is made again on the first one's, and the request has both.
  const b = await job("b");
  assert.deepEqual(b, { kind: "pull-request", branch: shared.branch, base: "feature", sha: await f.git(f.remote, "rev-parse", shared.branch), url: "https://host/pr/1", added: true });
  assert.equal(await f.git(f.remote, "rev-parse", `${shared.branch}~1`), a.kind === "pull-request" ? a.sha : "");
  assert.deepEqual((await f.git(f.remote, "ls-tree", "-r", "--name-only", shared.branch, "tests")).split("\n"), ["tests/__recordings__/a.json", "tests/__recordings__/b.json"]);
  assert.equal(opened.length, 1);
  assert.deepEqual(updated, [{ url: "https://host/pr/1", body: rows("a", "b") }]);
  // A job that found no request and was refused one, because another job opened it meanwhile, adds to that one.
  let asked = 0;
  const late: GitHost = { ...host, findPullRequest: (o) => (asked++ === 0 ? Promise.resolve(undefined) : host.findPullRequest(o)), openPullRequest: () => Promise.reject(new Error("a request from this branch is open already")) };
  const c = await job("c", { host: late });
  assert.equal(c.kind === "pull-request" && c.added, true);
  assert.equal(updated.at(-1)?.body, rows("a", "b", "c"));
  assert.equal((await f.git(f.remote, "rev-list", "--count", `${base}..${shared.branch}`)), "3");
  // Refused, and none is open: the error says where the changes wait.
  const none: GitHost = { ...host, findPullRequest: () => Promise.resolve(undefined), openPullRequest: () => Promise.reject(new Error("the host said no")) };
  await assert.rejects(job("d", { host: none }), /the host said no; the changes are pushed on omniqa\/heals-dev-e2e-7$/);
  // A branch that takes pushes: each job commits on it, as without shared.
  const e = await job("e", { protectedBranches: ["main"] });
  assert.equal(e.kind, "commit");
  assert.equal(await f.git(f.remote, "log", "-1", "--format=%s", "feature"), "test: heal 1 step of @e");
  assert.equal(opened.length, 1);
});
