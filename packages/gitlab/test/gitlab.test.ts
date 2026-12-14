import { test } from "node:test";
import assert from "node:assert/strict";
import { json, stubFetch, text } from "../../core/test/fetch-stub.ts";
import { bareRemote } from "../../core/test/git-fixture.ts";
import { createGitLab, gitlabUrl, parseChangeEvent, parseMergeRequestUrl } from "../src/index.ts";

const MR = { web_url: "https://gitlab.x.dev/g/s/p/-/merge_requests/7", iid: 7, source_branch: "feat", target_branch: "main" };
const DIFFS = [
  { old_path: "x", new_path: "x", diff: "@@ -1 +1 @@\n-a\n+b\n", new_file: false, deleted_file: false, renamed_file: false },
  { old_path: "n", new_path: "n", diff: "@@ -0,0 +1 @@\n+new", new_file: true, deleted_file: false, renamed_file: false },
];
const CREATED = { web_url: "https://gitlab.x.dev/g/s/p/-/merge_requests/8", iid: 8, source_branch: "omniqa/heal-1", target_branch: "main" };
const API = "https://gitlab.x.dev/api/v4/projects/g%2Fs%2Fp/merge_requests";

test("parseMergeRequestUrl reads the project path and iid", () => {
  assert.deepEqual(parseMergeRequestUrl(MR.web_url), { project: "g/s/p", iid: 7 });
  assert.deepEqual(parseMergeRequestUrl("https://gitlab.com/g/p/-/merge_requests/1/diffs"), { project: "g/p", iid: 1 });
  assert.equal(parseMergeRequestUrl("https://gitlab.com/g/p/-/issues/1"), undefined);
});

test("fetchPullRequest reads the merge request and assembles a unified diff", async () => {
  const { fetchImpl, calls } = stubFetch({ [`GET ${API}/7`]: () => json(MR), [`GET ${API}/7/diffs`]: () => json(DIFFS) });
  const host = createGitLab({ url: "https://gitlab.x.dev" }, { GITLAB_TOKEN: "t0k" }, fetchImpl);
  assert.equal(host.name, "gitlab");
  const pr = await host.fetchPullRequest(MR.web_url);
  assert.equal(pr.url, MR.web_url);
  assert.equal(pr.branch, "feat");
  assert.equal(pr.base, "main");
  assert.equal(pr.diff, "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/n b/n\n--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+new\n");
  assert.equal(calls[0]!.headers["private-token"], "t0k");
  assert.equal(calls.length, 2);
});

test("openPullRequest posts a merge request for the project behind the origin remote", async () => {
  const f = await bareRemote();
  await f.git(f.work, "remote", "set-url", "origin", "git@gitlab.x.dev:g/s/p.git");
  const { fetchImpl, calls } = stubFetch({ [`POST ${API}`]: () => json(CREATED, 201) });
  const host = createGitLab({ url: "https://gitlab.x.dev" }, { GITLAB_TOKEN: "t0k" }, fetchImpl);
  const pr = await host.openPullRequest({ repoDir: f.work, branch: "omniqa/heal-1", base: "main", title: "t", body: "b" });
  assert.deepEqual(pr, { url: CREATED.web_url, branch: "omniqa/heal-1", base: "main", diff: "" });
  assert.deepEqual(JSON.parse(calls[0]!.body as string), { source_branch: "omniqa/heal-1", target_branch: "main", title: "t", description: "b" });
});

/** What GitLab answers a merge request asked right after the push of its branch, before the branch is there for its API. */
const notYet = (): Response => json({ message: { source_branch: ["does not exist"] } }, 400);

test("openPullRequest asks again where GitLab does not know the pushed branch yet, a few times and then no more; any other refusal is final", async () => {
  const f = await bareRemote();
  await f.git(f.work, "remote", "set-url", "origin", "git@gitlab.x.dev:g/s/p.git");
  const open = (answers: (() => Response)[]) => {
    const waits: number[] = [];
    const { fetchImpl, calls } = stubFetch({ [`POST ${API}`]: () => (answers.shift() ?? notYet)() });
    const host = createGitLab({ url: "https://gitlab.x.dev" }, { GITLAB_TOKEN: "t0k" }, fetchImpl, async (ms) => void waits.push(ms));
    return { waits, calls, pr: host.openPullRequest({ repoDir: f.work, branch: "omniqa/heal-1", base: "main", title: "t", body: "b" }) };
  };
  const soon = open([notYet, () => json(CREATED, 201)]);
  assert.equal((await soon.pr).url, CREATED.web_url);
  assert.deepEqual([soon.calls.length, soon.waits], [2, [500]]);
  // A branch that never comes: GitLab's refusal as it gave it, after five asks.
  const never = open([]);
  await assert.rejects(never.pr, /gitlab answered HTTP 400 for POST .*source_branch.*does not exist/);
  assert.deepEqual([never.calls.length, never.waits], [5, [500, 1000, 2000, 4000]]);
  const other = open([() => json({ message: { target_branch: ["does not exist"] } }, 400)]);
  await assert.rejects(other.pr, /target_branch/);
  assert.deepEqual([other.calls.length, other.waits], [1, []]);
});

test("findPullRequest answers the open merge request of a branch with its description; updatePullRequest replaces the description", async () => {
  const f = await bareRemote();
  await f.git(f.work, "remote", "set-url", "origin", "git@gitlab.x.dev:g/s/p.git");
  const LIST = `GET ${API}?state=opened&source_branch=omniqa%2Fsync-1&per_page=1`;
  const { fetchImpl, calls } = stubFetch({ [LIST]: () => json([{ ...CREATED, description: "- [x] `cart-9` a case" }]), [`PUT ${API}/8`]: () => json(CREATED), [`GET ${API}?state=opened&source_branch=gone&per_page=1`]: () => json([]) });
  const host = createGitLab({ url: "https://gitlab.x.dev" }, { GITLAB_TOKEN: "t0k" }, fetchImpl);
  assert.deepEqual(await host.findPullRequest({ repoDir: f.work, branch: "omniqa/sync-1" }), { url: CREATED.web_url, body: "- [x] `cart-9` a case" });
  assert.equal(await host.findPullRequest({ repoDir: f.work, branch: "gone" }), undefined);
  await host.updatePullRequest({ url: CREATED.web_url, body: "done" });
  assert.deepEqual(JSON.parse(calls[2]!.body as string), { description: "done" });
  await host.updatePullRequest({ url: CREATED.web_url, body: "more", title: "sync: test updates for main" });
  assert.deepEqual(JSON.parse(calls[3]!.body as string), { description: "more", title: "sync: test updates for main" });
  await assert.rejects(host.updatePullRequest({ url: "https://gitlab.x.dev/g/s/p", body: "x" }), /not a GitLab merge request url/);
  await assert.rejects(createGitLab({ url: "https://gitlab.x.dev" }, {}, fetchImpl).findPullRequest({ repoDir: f.work, branch: "omniqa/sync-1" }), /GITLAB_TOKEN is not set/);
});

test("errors name the request and the status, never the token; gitlab.com is the default host", async () => {
  const { fetchImpl, calls } = stubFetch({ "GET https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/1": () => text("unauthorized", 401) });
  const host = createGitLab({}, { GITLAB_TOKEN: "t0k" }, fetchImpl);
  await assert.rejects(host.fetchPullRequest("https://gitlab.com/g/p/-/merge_requests/1"), (e: Error) => /^gitlab answered HTTP 401 for GET \/projects\/g%2Fp\/merge_requests\/1: unauthorized$/.test(e.message) && !e.message.includes("t0k"));
  assert.equal(calls.length, 1);
  await assert.rejects(createGitLab({}, {}, fetchImpl).fetchPullRequest("https://gitlab.com/g/p/-/merge_requests/1"), /GITLAB_TOKEN is not set/);
  await assert.rejects(host.fetchPullRequest("https://gitlab.com/g/p"), /not a GitLab merge request url/);
});

test("a GitLab the config names no address for is the one the project is on: a GitLab job's own server, else the host of the project's git url where its name says GitLab, and gitlab.com only then", async () => {
  const job = { GITLAB_CI: "true", CI_SERVER_URL: "https://code.example.test:8443/" };
  assert.equal(gitlabUrl({}), "https://gitlab.com");
  assert.equal(gitlabUrl({}, "git@gitlab.example.test:team/qa.git"), "https://gitlab.example.test");
  assert.equal(gitlabUrl({}, "https://GitLab.example.test/team/qa.git"), "https://gitlab.example.test");
  assert.equal(gitlabUrl({}, "git@gitlab.com:team/qa.git"), "https://gitlab.com");
  assert.equal(gitlabUrl({}, "../web"), "https://gitlab.com", "a folder");
  // A host whose name does not say GitLab is known inside its own job alone, and a job's server only in a GitLab job.
  assert.equal(gitlabUrl({}, "git@code.example.test:team/qa.git"), "https://gitlab.com");
  assert.equal(gitlabUrl({ CI_SERVER_URL: job.CI_SERVER_URL }), "https://gitlab.com");
  assert.equal(gitlabUrl(job), "https://code.example.test:8443");
  assert.equal(gitlabUrl(job, "https://gitlab-ci-token:its-token@code.example.test:8443/team/qa.git"), "https://code.example.test:8443", "the job's own project: its server as the job says it");
  // A repository on another GitLab than the job's (the product's).
  assert.equal(gitlabUrl(job, "git@gitlab.other.test:team/web.git"), "https://gitlab.other.test");
  // The adapter asks the job's server, and before it the address the config gives.
  const { fetchImpl, calls } = stubFetch({});
  await createGitLab({}, { ...job, GITLAB_TOKEN: "t0k" }, fetchImpl).branchHead("team/web", "main").catch(() => undefined);
  await createGitLab({ url: "https://gitlab.x.dev" }, { ...job, GITLAB_TOKEN: "t0k" }, fetchImpl).branchHead("team/web", "main").catch(() => undefined);
  assert.deepEqual(calls.map((call) => call.url), ["https://code.example.test:8443/api/v4/projects/team%2Fweb/repository/branches/main", "https://gitlab.x.dev/api/v4/projects/team%2Fweb/repository/branches/main"]);
});

// ---- Change webhooks ----

const PUSH = { object_kind: "push", event_name: "push", before: "a".repeat(40), after: "b".repeat(40), ref: "refs/heads/main", checkout_sha: "b".repeat(40), project: { id: 1, path_with_namespace: "g/s/p", web_url: "https://gitlab.x.dev/g/s/p" }, commits: [{ id: "b".repeat(40), message: "fix: cart total\n\nRounds to cents.", title: "fix: cart total", url: "https://gitlab.x.dev/g/s/p/-/commit/bbbb" }], total_commits_count: 1 };
const RELEASE = { object_kind: "release", action: "create", name: "Spring release", tag: "v1.2.0", url: "https://gitlab.x.dev/g/s/p/-/releases/v1.2.0", project: { path_with_namespace: "g/s/p" } };
const MERGED = { object_kind: "merge_request", project: { path_with_namespace: "g/s/p" }, object_attributes: { iid: 7, action: "merge", title: "Add price filter", url: "https://gitlab.x.dev/g/s/p/-/merge_requests/7", source_branch: "feat", target_branch: "main", merge_commit_sha: "c".repeat(40), last_commit: { id: "b".repeat(40) } } };
const h = (event: string) => ({ "x-gitlab-event": event, "x-gitlab-event-uuid": "u-1" });

test("parseChangeEvent turns a Push Hook, a Release Hook and a merged Merge Request Hook into change events keyed by the event uuid", () => {
  assert.deepEqual(parseChangeEvent(h("Push Hook"), JSON.stringify(PUSH)), { eventId: "u-1", event: { host: "gitlab", repo: "g/s/p", kind: "push", before: PUSH.before, after: PUSH.after, ref: "refs/heads/main", title: "fix: cart total", url: `https://gitlab.x.dev/g/s/p/-/compare/${PUSH.before}...${PUSH.after}` } });
  assert.deepEqual(parseChangeEvent(h("Release Hook"), JSON.stringify(RELEASE)), { eventId: "u-1", event: { host: "gitlab", repo: "g/s/p", kind: "release", ref: "refs/tags/v1.2.0", title: "Spring release", url: RELEASE.url } });
  assert.deepEqual(parseChangeEvent(h("Merge Request Hook"), JSON.stringify(MERGED)), { eventId: "u-1", event: { host: "gitlab", repo: "g/s/p", kind: "merge", after: "c".repeat(40), ref: "refs/heads/main", title: "Add price filter", url: MERGED.object_attributes.url } });
});

test("parseChangeEvent ignores other hooks and actions, hashes the body without a uuid and throws on a non-JSON body", () => {
  assert.deepEqual(parseChangeEvent(h("Merge Request Hook"), JSON.stringify({ ...MERGED, object_attributes: { ...MERGED.object_attributes, action: "open" } })), { ignored: "merge request open" });
  assert.deepEqual(parseChangeEvent(h("Release Hook"), JSON.stringify({ ...RELEASE, action: "delete" })), { ignored: "release delete" });
  assert.deepEqual(parseChangeEvent(h("Tag Push Hook"), JSON.stringify({ ...PUSH, object_kind: "tag_push", ref: "refs/tags/v1" })), { ignored: "Tag Push Hook" });
  assert.deepEqual(parseChangeEvent(h("Issue Hook"), "{}"), { ignored: "Issue Hook" });
  assert.deepEqual(parseChangeEvent(h("Push Hook"), JSON.stringify({ ref: "refs/heads/main" })), { ignored: "no project in the payload" });
  const hashed = parseChangeEvent({ "x-gitlab-event": "Push Hook" }, JSON.stringify(PUSH));
  assert.match((hashed as { eventId: string }).eventId, /^[0-9a-f]{64}$/);
  assert.throws(() => parseChangeEvent(h("Push Hook"), "{nope"), SyntaxError);
});

const PROJECT = "https://gitlab.x.dev/api/v4/projects/g%2Fs%2Fp";
const COMPARE = {
  web_url: "https://gitlab.x.dev/g/s/p/-/compare/a...b",
  commits: [{ id: "a1".repeat(20), title: "feat: one", message: "feat: one\n\nThe body." }, { id: "b2".repeat(20), title: "fix: two", message: "fix: two" }],
  diffs: [
    { old_path: "src/x.ts", new_path: "src/x.ts", new_file: false, renamed_file: false, deleted_file: false, diff: "@@ -1 +1 @@\n-a\n+b\n" },
    { old_path: "src/old.ts", new_path: "src/new.ts", new_file: false, renamed_file: true, deleted_file: false, diff: "" },
    { old_path: "gone.ts", new_path: "gone.ts", new_file: false, renamed_file: false, deleted_file: true, diff: "@@ -1 +0,0 @@\n-x" },
    { old_path: "added.ts", new_path: "added.ts", new_file: true, renamed_file: false, deleted_file: false, diff: "@@ -0,0 +1 @@\n+y\n" },
  ],
};
const SINCE = "2026-10-20T00:00:00.000Z";

test("compare, releases, mergedRequests and branchHead read the product project over the v4 API with the token", async () => {
  const { fetchImpl, calls } = stubFetch({
    [`GET ${PROJECT}/repository/compare?from=a&to=b`]: () => json(COMPARE),
    [`GET ${PROJECT}/releases?per_page=50`]: () => json([
      { tag_name: "v2", name: "Two", released_at: "2026-10-21T00:00:00.000Z", _links: { self: "https://gitlab.x.dev/g/s/p/-/releases/v2" } },
      { tag_name: "v1", name: "One", released_at: "2026-10-01T00:00:00.000Z", _links: { self: "https://gitlab.x.dev/g/s/p/-/releases/v1" } },
    ]),
    [`GET ${PROJECT}/merge_requests?state=merged&target_branch=main&updated_after=${encodeURIComponent(SINCE)}&order_by=updated_at&sort=desc&per_page=50`]: () => json([
      { iid: 7, title: "Fix", web_url: "https://gitlab.x.dev/g/s/p/-/merge_requests/7", merged_at: "2026-10-21T10:00:00.000Z", merge_commit_sha: "m".repeat(40), sha: "h".repeat(40), target_branch: "main" },
      { iid: 6, title: "Old", web_url: "https://gitlab.x.dev/g/s/p/-/merge_requests/6", merged_at: "2026-10-10T10:00:00.000Z", merge_commit_sha: null, sha: "x".repeat(40), target_branch: "main" },
    ]),
    [`GET ${PROJECT}/repository/branches/main`]: () => json({ name: "main", commit: { id: "c".repeat(40), title: "fix: two", message: "fix: two\n\nbody" } }),
  });
  const host = createGitLab({ url: "https://gitlab.x.dev" }, { GITLAB_TOKEN: "t0k" }, fetchImpl);
  assert.deepEqual(await host.compare("g/s/p", "a", "b"), {
    url: COMPARE.web_url,
    commits: [{ sha: "a1".repeat(20), title: "feat: one" }, { sha: "b2".repeat(20), title: "fix: two" }],
    files: [{ path: "src/x.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b\n" }, { path: "src/new.ts", status: "renamed", from: "src/old.ts" }, { path: "gone.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-x\n" }, { path: "added.ts", status: "added", patch: "@@ -0,0 +1 @@\n+y\n" }],
  });
  assert.deepEqual(await host.releases("g/s/p", SINCE), [{ tag: "v2", name: "Two", at: "2026-10-21T00:00:00.000Z", url: "https://gitlab.x.dev/g/s/p/-/releases/v2" }]);
  assert.deepEqual(await host.mergedRequests("g/s/p", "main", SINCE), [{ number: 7, title: "Fix", url: "https://gitlab.x.dev/g/s/p/-/merge_requests/7", mergedAt: "2026-10-21T10:00:00.000Z", sha: "m".repeat(40), base: "main" }]);
  assert.deepEqual(await host.branchHead("g/s/p", "main"), { sha: "c".repeat(40), title: "fix: two" });
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.headers["private-token"] === "t0k"));
  const none = stubFetch({});
  await assert.rejects(createGitLab({}, {}, none.fetchImpl).branchHead("g/p", "main"), /GITLAB_TOKEN is not set/);
  assert.equal(none.calls.length, 0);
});
