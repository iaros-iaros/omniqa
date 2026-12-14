import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { json, stubFetch, text } from "../../core/test/fetch-stub.ts";
import { bareRemote } from "../../core/test/git-fixture.ts";
import { createGitHub, parseChangeEvent, parsePullUrl } from "../src/index.ts";

const PULL = { html_url: "https://github.com/o/r/pull/12", number: 12, title: "Fix", head: { ref: "feat", sha: "abc" }, base: { ref: "main" } };
const DIFF = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";
const CREATED = { html_url: "https://github.com/o/r/pull/13", number: 13, head: { ref: "omniqa/heal-1" }, base: { ref: "main" } };
const PULL_ROUTE = "GET https://api.github.com/repos/o/r/pulls/12";

test("parsePullUrl reads the repository and number", () => {
  assert.deepEqual(parsePullUrl("https://github.com/o/r/pull/12"), { repo: "o/r", number: 12 });
  assert.deepEqual(parsePullUrl("https://ghe.corp/o/r/pull/3/files"), { repo: "o/r", number: 3 });
  assert.equal(parsePullUrl("https://github.com/o/r/issues/12"), undefined);
});

test("fetchPullRequest reads the pull request and its diff with the token", async () => {
  const { fetchImpl, calls } = stubFetch({ [PULL_ROUTE]: (c) => (c.headers.accept === "application/vnd.github.diff" ? text(DIFF) : json(PULL)) });
  const host = createGitHub({}, { GITHUB_TOKEN: "t0k" }, fetchImpl);
  assert.equal(host.name, "github");
  assert.deepEqual(await host.fetchPullRequest("https://github.com/o/r/pull/12"), { url: PULL.html_url, branch: "feat", base: "main", diff: DIFF });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.headers.authorization, "Bearer t0k");
  assert.equal(calls[0]!.headers["user-agent"], "omniqa");
  assert.equal(calls[0]!.headers.accept, "application/vnd.github+json");
  assert.equal(calls[1]!.headers.accept, "application/vnd.github.diff");
});

test("openPullRequest posts to the repository behind the origin remote", async () => {
  const f = await bareRemote();
  await f.git(f.work, "remote", "set-url", "origin", "https://github.com/o/r.git");
  const { fetchImpl, calls } = stubFetch({ "POST https://api.github.com/repos/o/r/pulls": () => json(CREATED, 201) });
  const host = createGitHub({}, { GITHUB_TOKEN: "t0k" }, fetchImpl);
  const pr = await host.openPullRequest({ repoDir: f.work, branch: "omniqa/heal-1", base: "main", title: "t", body: "b" });
  assert.deepEqual(pr, { url: CREATED.html_url, branch: "omniqa/heal-1", base: "main", diff: "" });
  assert.deepEqual(JSON.parse(calls[0]!.body as string), { title: "t", head: "omniqa/heal-1", base: "main", body: "b" });
  assert.equal(calls[0]!.headers["content-type"], "application/json");
});

test("a pull request GitHub Actions may not open names the repository setting to allow it and the compare page to open it by hand", async () => {
  const f = await bareRemote();
  await f.git(f.work, "remote", "set-url", "origin", "https://github.com/o/r.git");
  const { fetchImpl } = stubFetch({ "POST https://api.github.com/repos/o/r/pulls": () => text('{"message":"GitHub Actions is not permitted to create or approve pull requests.","documentation_url":"https://docs.github.com/rest/pulls/pulls#create-a-pull-request","status":"403"}', 403) });
  const host = createGitHub({}, { GITHUB_TOKEN: "t0k" }, fetchImpl);
  await assert.rejects(host.openPullRequest({ repoDir: f.work, branch: "omniqa/heal-1", base: "main", title: "t", body: "b" }), (e: Error) => e.message === "GitHub Actions is not permitted to create pull requests in o/r: allow it under Settings → Actions → General → Workflow permissions, or set gitHosts.github.tokenEnv to a personal access token, or open this one by hand at https://github.com/o/r/compare/main...omniqa/heal-1?expand=1");
  const other = createGitHub({}, { GITHUB_TOKEN: "t0k" }, stubFetch({ "POST https://api.github.com/repos/o/r/pulls": () => text("Forbidden", 403) }).fetchImpl);
  await assert.rejects(other.openPullRequest({ repoDir: f.work, branch: "omniqa/heal-1", base: "main", title: "t", body: "b" }), (e: Error) => e.message === "github answered HTTP 403 for POST /repos/o/r/pulls: Forbidden", "any other refusal stays as GitHub said it");
});

test("findPullRequest answers the open pull request of a branch with its description; updatePullRequest replaces the description", async () => {
  const f = await bareRemote();
  await f.git(f.work, "remote", "set-url", "origin", "https://github.com/o/r.git");
  const LIST = "GET https://api.github.com/repos/o/r/pulls?state=open&head=o%3Aomniqa%2Fsync-1";
  const mine = { html_url: "https://github.com/o/r/pull/13", number: 13, body: "- [x] `cart-9` a case", head: { ref: "omniqa/sync-1" } };
  // GitHub answers every open pull request when it cannot read the head filter: the other branch's is not taken for ours
  const { fetchImpl, calls } = stubFetch({ [LIST]: () => json([{ html_url: "https://github.com/o/r/pull/9", number: 9, body: "another", head: { ref: "feat" } }, mine]), "PATCH https://api.github.com/repos/o/r/pulls/13": () => json(mine) });
  const host = createGitHub({}, { GITHUB_TOKEN: "t0k" }, fetchImpl);
  assert.deepEqual(await host.findPullRequest({ repoDir: f.work, branch: "omniqa/sync-1" }), { url: mine.html_url, body: mine.body });
  await host.updatePullRequest({ url: mine.html_url, body: "done" });
  assert.deepEqual(JSON.parse(calls[1]!.body as string), { body: "done" });
  // A request that collects several syncs is given a title that says so.
  await host.updatePullRequest({ url: mine.html_url, body: "more", title: "sync: test updates for main" });
  assert.deepEqual(JSON.parse(calls[2]!.body as string), { body: "more", title: "sync: test updates for main" });
  const none = createGitHub({}, { GITHUB_TOKEN: "t0k" }, stubFetch({ [LIST]: () => json([{ html_url: "https://github.com/o/r/pull/14", number: 14, body: null, head: { ref: "omniqa/sync-1" } }]), "GET https://api.github.com/repos/o/r/pulls?state=open&head=o%3Agone": () => json([]) }).fetchImpl);
  assert.deepEqual(await none.findPullRequest({ repoDir: f.work, branch: "omniqa/sync-1" }), { url: "https://github.com/o/r/pull/14", body: "" }, "a pull request without a description has an empty one");
  assert.equal(await none.findPullRequest({ repoDir: f.work, branch: "gone" }), undefined);
  await assert.rejects(host.updatePullRequest({ url: "https://github.com/o/r", body: "x" }), /not a GitHub pull request url/);
  await assert.rejects(createGitHub({}, {}, fetchImpl).findPullRequest({ repoDir: f.work, branch: "omniqa/sync-1" }), /GITHUB_TOKEN is not set/);
});

test("errors name the request and the status, never the token", async () => {
  const { fetchImpl } = stubFetch({ [PULL_ROUTE]: () => text("Not Found", 404) });
  const host = createGitHub({}, { GITHUB_TOKEN: "t0k" }, fetchImpl);
  await assert.rejects(host.fetchPullRequest("https://github.com/o/r/pull/12"), (e: Error) => /^github answered HTTP 404 for GET \/repos\/o\/r\/pulls\/12: Not Found$/.test(e.message) && !e.message.includes("t0k"));
});

test("a missing token fails before any request, and a non-pull url is refused", async () => {
  const { fetchImpl, calls } = stubFetch({});
  const host = createGitHub({}, {}, fetchImpl);
  await assert.rejects(host.fetchPullRequest("https://github.com/o/r/pull/12"), /GITHUB_TOKEN is not set/);
  await assert.rejects(host.fetchPullRequest("https://github.com/o/r"), /not a GitHub pull request url/);
  assert.equal(calls.length, 0);
});

test("GitHub Enterprise: api under /api/v3 and a custom token variable", async () => {
  const { fetchImpl, calls } = stubFetch({ "GET https://ghe.corp/api/v3/repos/o/r/pulls/12": (c) => (c.headers.accept === "application/vnd.github.diff" ? text(DIFF) : json(PULL)) });
  const host = createGitHub({ url: "https://ghe.corp/", tokenEnv: "GHE_TOKEN" }, { GHE_TOKEN: "ghe" }, fetchImpl);
  assert.equal((await host.fetchPullRequest("https://ghe.corp/o/r/pull/12")).branch, "feat");
  assert.equal(calls[0]!.headers.authorization, "Bearer ghe");
});

test("commit goes through core git: the commit lands on the remote", async () => {
  const f = await bareRemote();
  await mkdir(join(f.work, "tests"));
  await writeFile(join(f.work, "tests", "a.json"), "{}\n");
  const host = createGitHub({}, f.env, stubFetch({}).fetchImpl);
  const sha = await host.commit({ repoDir: f.work, branch: "feature", paths: ["tests"], message: "test: heal" });
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), sha);
});

// ---- Change webhooks ----

const PUSH = { ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40), repository: { full_name: "o/r", html_url: "https://github.com/o/r" }, pusher: { name: "dev" }, head_commit: { id: "b".repeat(40), message: "fix: cart total\n\nRounds to cents.", url: "https://github.com/o/r/commit/bbbb" }, compare: "https://github.com/o/r/compare/aaaa...bbbb" };
const RELEASE = { action: "published", release: { tag_name: "v1.2.0", name: "Spring release", html_url: "https://github.com/o/r/releases/tag/v1.2.0", body: "notes" }, repository: { full_name: "o/r" } };
const MERGED = { action: "closed", number: 12, pull_request: { merged: true, title: "Add price filter", html_url: "https://github.com/o/r/pull/12", merge_commit_sha: "c".repeat(40), base: { ref: "main", sha: "a".repeat(40) }, head: { ref: "feat", sha: "b".repeat(40) } }, repository: { full_name: "o/r" } };
const h = (event: string) => ({ "x-github-event": event, "x-github-delivery": "d-1" });

test("parseChangeEvent turns a push, a published release and a merged pull request into change events keyed by the delivery id", () => {
  assert.deepEqual(parseChangeEvent(h("push"), JSON.stringify(PUSH)), { eventId: "d-1", event: { host: "github", repo: "o/r", kind: "push", before: PUSH.before, after: PUSH.after, ref: "refs/heads/main", title: "fix: cart total", url: PUSH.compare } });
  assert.deepEqual(parseChangeEvent(h("release"), JSON.stringify(RELEASE)), { eventId: "d-1", event: { host: "github", repo: "o/r", kind: "release", ref: "refs/tags/v1.2.0", title: "Spring release", url: RELEASE.release.html_url } });
  assert.deepEqual(parseChangeEvent(h("pull_request"), JSON.stringify(MERGED)), { eventId: "d-1", event: { host: "github", repo: "o/r", kind: "merge", before: "a".repeat(40), after: "c".repeat(40), ref: "refs/heads/main", title: "Add price filter", url: "https://github.com/o/r/pull/12" } });
});

test("parseChangeEvent ignores other events and actions, hashes the body without a delivery id and throws on a non-JSON body", () => {
  assert.deepEqual(parseChangeEvent(h("release"), JSON.stringify({ ...RELEASE, action: "created" })), { ignored: "release created" });
  assert.deepEqual(parseChangeEvent(h("pull_request"), JSON.stringify({ ...MERGED, pull_request: { ...MERGED.pull_request, merged: false } })), { ignored: "pull_request closed without a merge" });
  assert.deepEqual(parseChangeEvent(h("pull_request"), JSON.stringify({ ...MERGED, action: "opened" })), { ignored: "pull_request opened" });
  assert.deepEqual(parseChangeEvent(h("ping"), JSON.stringify({ zen: "x", repository: { full_name: "o/r" } })), { ignored: "ping event" });
  assert.deepEqual(parseChangeEvent(h("push"), JSON.stringify({ ref: "refs/heads/main" })), { ignored: "no repository in the payload" });
  const hashed = parseChangeEvent({ "x-github-event": "push" }, JSON.stringify(PUSH));
  assert.match((hashed as { eventId: string }).eventId, /^[0-9a-f]{64}$/);
  assert.throws(() => parseChangeEvent(h("push"), "{nope"), SyntaxError);
});

const COMPARE = {
  html_url: "https://github.com/o/r/compare/a...b",
  commits: [{ sha: "a1".repeat(20), commit: { message: "feat: one\n\nThe body." } }, { sha: "b2".repeat(20), commit: { message: "fix: two" } }],
  files: [
    { filename: "src/x.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" },
    { filename: "src/new.ts", status: "renamed", previous_filename: "src/old.ts" },
    { filename: "gone.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-x" },
    { filename: "added.ts", status: "copied", patch: "@@ -0,0 +1 @@\n+y" },
  ],
};
const SINCE = "2026-10-20T00:00:00.000Z";

test("compare, releases, mergedRequests and branchHead read the product repository over the REST API with the token", async () => {
  const { fetchImpl, calls } = stubFetch({
    "GET https://api.github.com/repos/o/r/compare/a...b": () => json(COMPARE),
    "GET https://api.github.com/repos/o/r/releases?per_page=50": () => json([
      { tag_name: "v2", name: "Two", html_url: "https://github.com/o/r/releases/tag/v2", published_at: "2026-10-21T00:00:00Z", draft: false },
      { tag_name: "v1", name: null, html_url: "https://github.com/o/r/releases/tag/v1", published_at: "2026-10-01T00:00:00Z", draft: false },
      { tag_name: "v3", name: "Draft", html_url: "https://github.com/o/r/releases/tag/v3", published_at: null, draft: true },
    ]),
    "GET https://api.github.com/repos/o/r/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=50": () => json([
      { number: 12, title: "Fix", html_url: "https://github.com/o/r/pull/12", merged_at: "2026-10-21T10:00:00Z", merge_commit_sha: "m".repeat(40), head: { sha: "h".repeat(40) }, base: { ref: "main" } },
      { number: 11, title: "Old", html_url: "https://github.com/o/r/pull/11", merged_at: "2026-10-10T10:00:00Z", merge_commit_sha: null, head: { sha: "x".repeat(40) }, base: { ref: "main" } },
      { number: 10, title: "Closed", html_url: "https://github.com/o/r/pull/10", merged_at: null, merge_commit_sha: null, head: { sha: "y".repeat(40) }, base: { ref: "main" } },
    ]),
    "GET https://api.github.com/repos/o/r/branches/main": () => json({ name: "main", commit: { sha: "c".repeat(40), commit: { message: "fix: two\n\nbody" } } }),
  });
  const host = createGitHub({}, { GITHUB_TOKEN: "t0k" }, fetchImpl);
  assert.deepEqual(await host.compare("o/r", "a", "b"), {
    url: COMPARE.html_url,
    commits: [{ sha: "a1".repeat(20), title: "feat: one" }, { sha: "b2".repeat(20), title: "fix: two" }],
    files: [{ path: "src/x.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b\n" }, { path: "src/new.ts", status: "renamed", from: "src/old.ts" }, { path: "gone.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-x\n" }, { path: "added.ts", status: "added", patch: "@@ -0,0 +1 @@\n+y\n" }],
  });
  assert.deepEqual(await host.releases("o/r", SINCE), [{ tag: "v2", name: "Two", at: "2026-10-21T00:00:00Z", url: "https://github.com/o/r/releases/tag/v2" }]);
  assert.deepEqual(await host.mergedRequests("o/r", "main", SINCE), [{ number: 12, title: "Fix", url: "https://github.com/o/r/pull/12", mergedAt: "2026-10-21T10:00:00Z", sha: "m".repeat(40), base: "main" }]);
  assert.deepEqual(await host.branchHead("o/r", "main"), { sha: "c".repeat(40), title: "fix: two" });
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.headers.authorization === "Bearer t0k"));
  const none = stubFetch({});
  await assert.rejects(createGitHub({}, {}, none.fetchImpl).compare("o/r", "a", "b"), /GITHUB_TOKEN is not set/);
  assert.equal(none.calls.length, 0);
});
