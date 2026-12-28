import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { branchFromEnv, changedPaths, defaultBranch, gitExit, changelogGitEnv, commitAndPush, currentBranch, gitAuthEnv, inCi, isScheduled, onPublicGitHub, parseRemote, pushSynced, readSynced, remoteBranch, remoteUrl, syncedRef, takeBranch, testsGitEnv } from "../src/git.ts";
import { normalizeConfig } from "../src/config.ts";
import { bareRemote } from "./git-fixture.ts";

test("parseRemote understands scp-like, ssh and https remotes", () => {
  assert.deepEqual(parseRemote("git@github.com:o/r.git"), { host: "github.com", path: "o/r" });
  assert.deepEqual(parseRemote("ssh://git@gitlab.x.dev/g/s/p.git"), { host: "gitlab.x.dev", path: "g/s/p" });
  assert.deepEqual(parseRemote("https://github.com/o/r"), { host: "github.com", path: "o/r" });
  assert.deepEqual(parseRemote("https://github.com/o/r.git/"), { host: "github.com", path: "o/r" });
  assert.equal(parseRemote("nonsense"), undefined);
});

test("branchFromEnv reads the GitHub and GitLab variables in order, ignoring tags", () => {
  assert.equal(branchFromEnv({ GITHUB_HEAD_REF: "feat", GITHUB_REF_NAME: "12/merge" }), "feat");
  assert.equal(branchFromEnv({ GITHUB_REF_NAME: "main", GITHUB_REF_TYPE: "branch" }), "main");
  assert.equal(branchFromEnv({ GITHUB_REF_NAME: "v1", GITHUB_REF_TYPE: "tag" }), undefined);
  assert.equal(branchFromEnv({ CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "mr", CI_COMMIT_BRANCH: "x" }), "mr");
  assert.equal(branchFromEnv({ CI_COMMIT_BRANCH: "x" }), "x");
  assert.equal(branchFromEnv({}), undefined);
});

test("a run of GitHub Actions on a public repository is read off the event the run was started with; no Actions, no event, a private repository and a file that does not read are none", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-event-"));
  const event = join(dir, "event.json");
  const on = (payload: string): Promise<boolean> => writeFile(event, payload).then(() => onPublicGitHub({ GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: event }));
  assert.equal(await on('{ "repository": { "full_name": "o/r", "private": false } }'), true);
  assert.equal(await on('{ "repository": { "full_name": "o/r", "private": true } }'), false);
  assert.equal(await on('{ "schedule": "0 5 * * *" }'), false, "an event that names no repository");
  assert.equal(await on("not json"), false);
  assert.equal(onPublicGitHub({ GITHUB_EVENT_PATH: event }), false, "outside Actions");
  await writeFile(event, '{ "repository": { "private": false } }');
  assert.equal(onPublicGitHub({ GITHUB_EVENT_PATH: event }), false, "the file alone is not a run of Actions");
  assert.equal(onPublicGitHub({ GITHUB_ACTIONS: "true" }), false);
  assert.equal(onPublicGitHub({ GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: join(dir, "gone.json") }), false);
});

test("inCi and isScheduled read the CI environment", () => {
  assert.equal(inCi({ CI: "true" }), true);
  assert.equal(inCi({ CI: "1" }), true);
  assert.equal(inCi({}), false);
  assert.equal(isScheduled({ GITHUB_EVENT_NAME: "schedule" }), true);
  assert.equal(isScheduled({ CI_PIPELINE_SOURCE: "schedule" }), true);
  assert.equal(isScheduled({ GITHUB_EVENT_NAME: "push" }), false);
  // A GitLab child pipeline's own source is always parent_pipeline: its trigger job hands the parent's down.
  assert.equal(isScheduled({ CI_PIPELINE_SOURCE: "parent_pipeline", OMNIQA_PIPELINE_SOURCE: "schedule" }), true);
  assert.equal(isScheduled({ CI_PIPELINE_SOURCE: "parent_pipeline", OMNIQA_PIPELINE_SOURCE: "push" }), false);
  assert.equal(isScheduled({ CI_PIPELINE_SOURCE: "parent_pipeline" }), false);
});

test("remoteUrl, currentBranch and changedPaths read the work tree", async () => {
  const f = await bareRemote();
  assert.ok((await remoteUrl(f.work))?.endsWith("remote.git"));
  assert.equal(await remoteUrl(f.work, "nope"), undefined);
  assert.equal(await currentBranch(f.work, {}), "feature");
  assert.equal(await currentBranch(f.work, { GITHUB_HEAD_REF: "main" }), "main");
  assert.deepEqual(await changedPaths(f.work, ["tests"]), []);
  await mkdir(join(f.work, "tests", "__recordings__"), { recursive: true });
  await writeFile(join(f.work, "tests", "__recordings__", "a.json"), "{}\n");
  await writeFile(join(f.work, "README.md"), "changed\n");
  assert.deepEqual(await changedPaths(f.work, ["tests", "README.md"]), ["README.md", "tests/__recordings__/a.json"]);
  assert.deepEqual(await changedPaths(f.work, ["tests"]), ["tests/__recordings__/a.json"]);
  await f.git(f.work, "checkout", "-q", "--detach");
  assert.equal(await currentBranch(f.work, {}), undefined);
});

test("commitAndPush commits the paths on the checked-out branch and pushes it", async () => {
  const f = await bareRemote();
  await mkdir(join(f.work, "tests", "__recordings__"), { recursive: true });
  await writeFile(join(f.work, "tests", "__recordings__", "a.json"), "{}\n");
  await writeFile(join(f.work, "unrelated.txt"), "not committed\n");
  const sha = await commitAndPush({ repoDir: f.work, branch: "feature", paths: ["tests"], message: "test: heal\n\nbody", env: f.env });
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), sha);
  assert.equal(await f.git(f.remote, "log", "-1", "--format=%B", "feature"), "test: heal\n\nbody");
  assert.equal(await f.git(f.remote, "ls-tree", "--name-only", "-r", "feature"), "README.md\ntests/__recordings__/a.json");
  assert.equal(await f.git(f.work, "rev-parse", "HEAD"), sha);
  assert.equal(await f.git(f.work, "status", "--porcelain"), "?? unrelated.txt");
});

const recordings = (dir: string): string => join(dir, "tests", "__recordings__");
const coverage = (dir: string): string => join(dir, "tests", "coverage.md");
/** A test's steps in a recording file, and the file as OmniQA writes it. */
const step = (text: string) => ({ "0:aaaaaaaa": { intent: text, actions: [] } });
const fileOf = (tests: Record<string, unknown>): string => `${JSON.stringify(tests, null, 2)}\n`;

test("in CI a push the remote refuses because the branch moved meanwhile is made again on the branch's new head: a recording both changed holds both runs' tests; a file that is no recording stops it, as does a push outside CI", async () => {
  const f = await bareRemote();
  const ci = { ...f.env, CI: "true" };
  await mkdir(recordings(f.work), { recursive: true });
  await writeFile(join(recordings(f.work), "shop.json"), fileOf({ "a-1: signs in": step("a-1"), "b-1: pays": step("b-1") }));
  await writeFile(join(f.work, "tests", "coverage.md"), "# coverage\n");
  await f.git(f.work, "add", "-A");
  await f.git(f.work, "commit", "-q", "-m", "test: write");
  await f.git(f.work, "push", "-q", "origin", "feature");
  const base = await f.git(f.work, "rev-parse", "HEAD");
  // Another job of the same pipeline: the same commit checked out, the tests of another group.
  const other = join(dirname(f.work), "other");
  await f.git(dirname(f.work), "clone", "-q", "-b", "feature", f.remote, other);
  await f.git(other, "config", "user.name", "Tester");
  await f.git(other, "config", "user.email", "tester@example.test");
  await writeFile(join(recordings(other), "shop.json"), fileOf({ "a-1: signs in": step("a-1"), "b-1: pays": step("b-1, healed") }));
  await writeFile(join(recordings(other), "b.json"), fileOf({ "b-9: only theirs": step("b-9") }));
  const theirs = await commitAndPush({ repoDir: other, branch: "feature", paths: ["tests"], message: "test: heal 1 step of @b", env: ci });
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), theirs, "the first push of the two is no different from before");
  // This job healed a test of its own group in the same file, and recorded a file of its own.
  await writeFile(join(recordings(f.work), "shop.json"), fileOf({ "a-1: signs in": step("a-1, healed"), "b-1: pays": step("b-1") }));
  await writeFile(join(recordings(f.work), "a.json"), fileOf({ "a-9: only ours": step("a-9") }));
  await assert.rejects(commitAndPush({ repoDir: f.work, branch: "feature", paths: ["tests"], message: "test: heal 1 step of @a", env: f.env }), /git push failed: [^]*\[rejected\]/, "outside CI the push fails as it did: the branch here is the user's to pull");
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), theirs);
  // The failed try left its commit on the branch here; a job's checkout is at the commit the pipeline started on.
  await f.git(f.work, "reset", "-q", "--soft", base);
  const ours = await commitAndPush({ repoDir: f.work, branch: "feature", paths: ["tests"], message: "test: heal 1 step of @a", env: ci });
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), ours, "what the function answers is the commit the remote took");
  assert.equal(await f.git(f.remote, "rev-parse", `${ours}^`), theirs, "on the other job's commit");
  assert.equal(await f.git(f.remote, "log", "-1", "--format=%s", "feature"), "test: heal 1 step of @a");
  assert.equal(await f.git(f.remote, "ls-tree", "-r", "--name-only", "feature"), "README.md\ntests/__recordings__/a.json\ntests/__recordings__/b.json\ntests/__recordings__/shop.json\ntests/coverage.md");
  assert.equal(await f.git(f.remote, "show", "feature:tests/__recordings__/shop.json"), fileOf({ "a-1: signs in": step("a-1, healed"), "b-1: pays": step("b-1, healed") }).trimEnd(), "one file, each job's test as that job left it");
  assert.equal(await f.git(f.remote, "diff", "--name-only", theirs, ours), "tests/__recordings__/a.json\ntests/__recordings__/shop.json", "the commit holds what this job changed, and nothing of the other's is undone");
  // A file that is no recording, changed by both: nothing says how the two go together.
  const third = join(dirname(f.work), "third");
  await f.git(dirname(f.work), "clone", "-q", "-b", "feature", f.remote, third);
  await writeFile(join(third, "tests", "coverage.md"), "# coverage, theirs\n");
  await f.git(third, "add", "-A");
  await f.git(third, "-c", "user.name=T", "-c", "user.email=t@t.test", "commit", "-q", "-m", "docs: coverage");
  await f.git(third, "push", "-q", "origin", "feature");
  const moved = await f.git(third, "rev-parse", "HEAD");
  await f.git(f.work, "fetch", "-q", "origin", "feature");
  await f.git(f.work, "reset", "-q", "--soft", ours);
  await writeFile(join(f.work, "tests", "coverage.md"), "# coverage, ours\n");
  await assert.rejects(
    commitAndPush({ repoDir: f.work, branch: "feature", paths: ["tests/coverage.md"], message: "docs: coverage here", env: ci }),
    /^Error: git push failed: [^]*\[rejected\][^]*\nfeature moved while this ran, and tests\/coverage\.md changed there too: only a recording is put together from both, so the commit was not made again$/,
  );
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), moved, "the remote keeps what it had");
});

test("in CI a file the run wrote from the others (rewrite) is written again where the branch moved, from the branch's files with this run's: the work tree gets what the branch changed among the recordings and these files, and the commit holds what `again` leaves", async () => {
  const f = await bareRemote();
  const ci = { ...f.env, CI: "true" };
  await mkdir(recordings(f.work), { recursive: true });
  await writeFile(join(recordings(f.work), "shop.json"), fileOf({ "a-1: signs in": step("a-1"), "b-1: pays": step("b-1") }));
  await writeFile(join(recordings(f.work), "old.json"), fileOf({ "b-8: goes": step("b-8") }));
  await writeFile(coverage(f.work), "coverage of the base\n");
  await writeFile(join(f.work, "tests", "notes.md"), "notes of the base\n");
  await f.git(f.work, "add", "-A");
  await f.git(f.work, "commit", "-q", "-m", "test: write");
  await f.git(f.work, "push", "-q", "origin", "feature");
  // Another job of the pipeline pushed first: a test healed in the file both have, a file of its own, one removed, its coverage, and a file that is neither.
  const other = join(dirname(f.work), "other");
  await f.git(dirname(f.work), "clone", "-q", "-b", "feature", f.remote, other);
  await f.git(other, "config", "user.name", "Tester");
  await f.git(other, "config", "user.email", "tester@example.test");
  await writeFile(join(recordings(other), "shop.json"), fileOf({ "a-1: signs in": step("a-1"), "b-1: pays": step("b-1, healed") }));
  await writeFile(join(recordings(other), "b.json"), fileOf({ "b-9: only theirs": step("b-9") }));
  await rm(join(recordings(other), "old.json"));
  await writeFile(coverage(other), "coverage of @b\n");
  await writeFile(join(other, "tests", "notes.md"), "notes of @b\n");
  const theirs = await commitAndPush({ repoDir: other, branch: "feature", paths: ["tests"], message: "test: heal 1 step of @b", env: ci });
  // This job: a test of its own group healed in the same file, and its coverage. What it writes again says what it was written from.
  await writeFile(join(recordings(f.work), "shop.json"), fileOf({ "a-1: signs in": step("a-1, healed"), "b-1: pays": step("b-1") }));
  await writeFile(coverage(f.work), "coverage of @a\n");
  const seen: string[] = [];
  const again = async (): Promise<void> => {
    const held = async (name: string): Promise<string> => readFile(join(recordings(f.work), name), "utf8").then((text) => Object.values(JSON.parse(text) as Record<string, Record<string, { intent: string }>>).map((steps) => steps["0:aaaaaaaa"]!.intent).join("; "), () => "none");
    seen.push(`${(await readFile(coverage(f.work), "utf8")).trim()} | ${(await readFile(join(f.work, "tests", "notes.md"), "utf8")).trim()}`);
    await writeFile(coverage(f.work), `coverage of @a after ${seen.at(-1)!.split(" | ")[0]}: shop ${await held("shop.json")}; b ${await held("b.json")}; old ${await held("old.json")}\n`);
  };
  const ours = await commitAndPush({ repoDir: f.work, branch: "feature", paths: ["tests/__recordings__/shop.json", "tests/coverage.md"], message: "test: heal 1 step of @a", env: ci, rewrite: { is: (path) => path === "tests/coverage.md", again } });
  assert.equal(await f.git(f.remote, "rev-parse", "feature"), ours);
  assert.equal(await f.git(f.remote, "rev-parse", `${ours}^`), theirs, "on the other job's commit");
  assert.deepEqual(seen, ["coverage of @b | notes of the base"], "written again once, from the coverage the branch had; a file that is neither a recording nor written by the run stays as this checkout has it");
  assert.equal(await f.git(f.remote, "show", "feature:tests/coverage.md"), "coverage of @a after coverage of @b: shop a-1, healed; b-1, healed; b b-9; old none", "from both jobs' recordings: the file both changed put together, the other's own file there, the one it removed gone");
  assert.equal(await f.git(f.remote, "show", "feature:tests/__recordings__/shop.json"), fileOf({ "a-1: signs in": step("a-1, healed"), "b-1: pays": step("b-1, healed") }).trimEnd());
  assert.equal(await f.git(f.remote, "diff", "--name-only", theirs, ours), "tests/__recordings__/shop.json\ntests/coverage.md", "the commit holds what this job changed, and nothing of the other's is undone");
  assert.equal(await f.git(f.remote, "show", "feature:tests/notes.md"), "notes of @b");
  // A push that is taken at once writes nothing again.
  await f.git(f.work, "fetch", "-q", "origin", "feature");
  await f.git(f.work, "reset", "-q", "--soft", ours);
  await writeFile(coverage(f.work), "coverage of @a, later\n");
  await commitAndPush({ repoDir: f.work, branch: "feature", paths: ["tests/coverage.md"], message: "docs: coverage", env: ci, rewrite: { is: (path) => path === "tests/coverage.md", again } });
  assert.equal(seen.length, 1);
  assert.equal(await f.git(f.remote, "show", "feature:tests/coverage.md"), "coverage of @a, later");
});

test("commitAndPush on another branch pushes a new branch and leaves the checked-out one and the index alone", async () => {
  const f = await bareRemote();
  const before = await f.git(f.work, "rev-parse", "HEAD");
  await mkdir(join(f.work, "tests"), { recursive: true });
  await writeFile(join(f.work, "tests", "x.e2e.ts"), "// x\n");
  const sha = await commitAndPush({ repoDir: f.work, branch: "omniqa/x", paths: ["tests/x.e2e.ts"], message: "test: generate", env: f.env });
  assert.equal(await f.git(f.remote, "rev-parse", "omniqa/x"), sha);
  assert.equal(await f.git(f.remote, "rev-parse", `${sha}^`), before);
  assert.equal(await f.git(f.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"), "main\nomniqa/x");
  assert.equal(await f.git(f.work, "rev-parse", "HEAD"), before);
  assert.equal(await f.git(f.work, "status", "--porcelain"), "?? tests/");
});

test("commitAndPush onto a branch of the remote adds to it: the commit stands on that branch's head, with the paths as the work tree has them and everything else as the branch has it", async () => {
  const f = await bareRemote();
  const before = await f.git(f.work, "rev-parse", "HEAD");
  await mkdir(join(f.work, "tests"), { recursive: true });
  await writeFile(join(f.work, "tests", "x.e2e.ts"), "// x\n");
  const first = await commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: one", env: f.env });
  assert.equal(await remoteBranch(f.work, "omniqa/sync/feature/top", f.env), first);
  assert.equal(await remoteBranch(f.work, "omniqa/sync/feature/none", f.env), undefined, "no such branch on the remote");
  // Somebody else adds to the branch: another clone writes a test there (as omniqa write --selected does on the request's branch).
  const other = join(dirname(f.work), "other");
  await f.git(dirname(f.work), "clone", "-q", "-b", "omniqa/sync/feature/top", f.remote, other);
  await writeFile(join(other, "tests", "written.e2e.ts"), "// written\n");
  await f.git(other, "add", "-A");
  await f.git(other, "-c", "user.name=T", "-c", "user.email=t@t.test", "commit", "-q", "-m", "test: write 1 case");
  await f.git(other, "push", "-q", "origin", "omniqa/sync/feature/top");
  const theirs = await f.git(other, "rev-parse", "HEAD");
  // The next sync here changed x again and wrote y. Its work tree never saw the written test.
  await writeFile(join(f.work, "tests", "x.e2e.ts"), "// x, again\n");
  await writeFile(join(f.work, "tests", "y.e2e.ts"), "// y\n");
  const head = await remoteBranch(f.work, "omniqa/sync/feature/top", f.env);
  assert.equal(head, theirs, "read from the remote, and fetched: it can be built on here");
  const second = await commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: two", env: f.env, onto: head as string });
  assert.equal(await f.git(f.remote, "rev-parse", "omniqa/sync/feature/top"), second);
  assert.equal(await f.git(f.remote, "rev-parse", `${second}^`), theirs, "on top of the branch, not of HEAD");
  assert.equal(await f.git(f.remote, "ls-tree", "-r", "--name-only", second), "README.md\ntests/written.e2e.ts\ntests/x.e2e.ts\ntests/y.e2e.ts");
  assert.equal(await f.git(f.remote, "show", `${second}:tests/x.e2e.ts`), "// x, again");
  assert.equal(await f.git(f.work, "rev-parse", "HEAD"), before, "the checkout stays where it was");
  // The same paths once more: the branch holds them as they are.
  await assert.rejects(commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: three", env: f.env, onto: second }), /nothing to commit/);
});

test("commitAndPush onto a branch is not stopped by a file HEAD gained since and the work tree removed, which that branch never had; a path is taken as it is named, never as a pattern", async () => {
  const f = await bareRemote();
  await mkdir(join(f.work, "tests"), { recursive: true });
  await writeFile(join(f.work, "tests", "x.e2e.ts"), "// x\n");
  const first = await commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: one", env: f.env });
  // Since then the branch under test gained two tests of its own, which the waiting branch never saw. This sync removes one and changes the other.
  await writeFile(join(f.work, "tests", "late.e2e.ts"), "// late\n");
  await writeFile(join(f.work, "tests", "n.e2e.ts"), "// n\n");
  await f.git(f.work, "add", "tests/late.e2e.ts", "tests/n.e2e.ts");
  await f.git(f.work, "commit", "-q", "-m", "test: two late ones");
  await rm(join(f.work, "tests", "late.e2e.ts"));
  await writeFile(join(f.work, "tests", "[n].e2e.ts"), "// a name git would read as a pattern that matches n.e2e.ts\n");
  const second = await commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: two", env: f.env, onto: first });
  // late was never there and is not there now; n is HEAD's and unchanged, so it is no part of this commit; x is the branch's own.
  assert.equal(await f.git(f.remote, "ls-tree", "-r", "--name-only", second), "README.md\ntests/[n].e2e.ts\ntests/x.e2e.ts");
});

test("commitAndPush with a lease starts a branch of the remote over: the commit on HEAD takes its place where the remote still has the commit that was read there, and nowhere else", async () => {
  const f = await bareRemote();
  const before = await f.git(f.work, "rev-parse", "HEAD");
  await mkdir(join(f.work, "tests"), { recursive: true });
  await writeFile(join(f.work, "tests", "x.e2e.ts"), "// x\n");
  const old = await commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: one", env: f.env });
  // That request was merged or closed and its branch left behind; the next sync's commit does not stand on it.
  await writeFile(join(f.work, "tests", "x.e2e.ts"), "// x, later\n");
  await assert.rejects(commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: two", env: f.env }), /rejected|non-fast-forward|fetch first/i, "without a lease a push only adds");
  await assert.rejects(commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: two", env: f.env, lease: before }), /stale info|rejected/i, "the remote has another commit than the one named");
  assert.equal(await f.git(f.remote, "rev-parse", "omniqa/sync/feature/top"), old);
  const fresh = await commitAndPush({ repoDir: f.work, branch: "omniqa/sync/feature/top", paths: ["tests"], message: "sync: two", env: f.env, lease: old });
  assert.equal(await f.git(f.remote, "rev-parse", "omniqa/sync/feature/top"), fresh);
  assert.equal(await f.git(f.remote, "rev-parse", `${fresh}^`), before);
});

/** A remote whose branch `feature` holds four tests, a clone of it, and a branch that waits to be merged into it: one test healed, one removed, one written, one changed that `feature` changed too since. */
async function waitingBranch() {
  const f = await bareRemote();
  const write = async (dir: string, files: Record<string, string | undefined>): Promise<void> => {
    await mkdir(join(dir, "tests"), { recursive: true });
    for (const [name, text] of Object.entries(files)) await (text === undefined ? rm(join(dir, "tests", name)) : writeFile(join(dir, "tests", name), text));
  };
  const commit = async (dir: string, message: string, to: string): Promise<string> => {
    await f.git(dir, "add", "-A");
    await f.git(dir, "-c", "user.name=T", "-c", "user.email=t@t.test", "commit", "-q", "-m", message);
    await f.git(dir, "push", "-q", "origin", `HEAD:refs/heads/${to}`);
    return f.git(dir, "rev-parse", "HEAD");
  };
  await write(f.work, { "a.e2e.ts": "// a\n", "b.e2e.ts": "// b\n", "c.e2e.ts": "// c\n", "d.e2e.ts": "// d\n" });
  await commit(f.work, "test: four tests", "feature");
  // The branch that waits: made by another clone, as a CI job's sync makes it.
  const other = join(dirname(f.work), "other");
  await f.git(dirname(f.work), "clone", "-q", "-b", "feature", f.remote, other);
  await write(other, { "a.e2e.ts": "// a, healed\n", "c.e2e.ts": undefined, "n.e2e.ts": "// new\n", "d.e2e.ts": "// d, healed\n" });
  const first = await commit(other, "sync: one", "omniqa/sync/feature/top");
  // Since then feature itself moved: b and d were changed there.
  await write(f.work, { "b.e2e.ts": "// b, by hand\n", "d.e2e.ts": "// d, by hand\n" });
  await commit(f.work, "test: b and d by hand", "feature");
  const read = (dir: string, name: string): Promise<string> => readFile(join(dir, "tests", name), "utf8").catch(() => "gone");
  return { ...f, other, first, write, commit, read };
}

test("takeBranch brings a checkout up to a branch that waits to be merged: each file that branch changed since it left this history becomes what it holds there; a file this history changed too stays, and nothing is staged", async () => {
  const f = await waitingBranch();
  const head = (await remoteBranch(f.work, "omniqa/sync/feature/top", f.env)) as string;
  assert.deepEqual(await takeBranch({ repoDir: f.work, head, paths: ["tests"], env: f.env }), { taken: ["tests/a.e2e.ts", "tests/c.e2e.ts", "tests/n.e2e.ts"], left: ["tests/d.e2e.ts"] });
  assert.deepEqual(await Promise.all(["a.e2e.ts", "b.e2e.ts", "c.e2e.ts", "d.e2e.ts", "n.e2e.ts"].map((name) => f.read(f.work, name))), ["// a, healed\n", "// b, by hand\n", "gone", "// d, by hand\n", "// new\n"]);
  assert.equal(await f.git(f.work, "diff", "--cached", "--name-only"), "", "the work tree alone: nothing is staged");
  // Once more: what is there is there.
  assert.deepEqual(await takeBranch({ repoDir: f.work, head, paths: ["tests"], env: f.env }), { taken: [], left: ["tests/d.e2e.ts"] });
  // A path outside what was asked for is not looked at.
  assert.deepEqual(await takeBranch({ repoDir: f.work, head, paths: ["README.md"], env: f.env }), { taken: [], left: [] });
});

test("takeBranch in a work tree that stays: a file it holds as the branch held it earlier moves on with the branch, and one somebody changed here stays theirs", async () => {
  const f = await waitingBranch();
  const one = (await remoteBranch(f.work, "omniqa/sync/feature/top", f.env)) as string;
  await takeBranch({ repoDir: f.work, head: one, paths: ["tests"], env: f.env });
  // The branch moves on elsewhere: a healed again, a test written. Here n was edited by hand meanwhile.
  await f.write(f.other, { "a.e2e.ts": "// a, healed twice\n", "w.e2e.ts": "// written\n", "n.e2e.ts": "// new, changed there\n" });
  await f.commit(f.other, "sync: two", "omniqa/sync/feature/top");
  await f.write(f.work, { "n.e2e.ts": "// new, mine\n" });
  const two = (await remoteBranch(f.work, "omniqa/sync/feature/top", f.env)) as string;
  assert.deepEqual(await takeBranch({ repoDir: f.work, head: two, paths: ["tests"], env: f.env }), { taken: ["tests/a.e2e.ts", "tests/w.e2e.ts"], left: ["tests/d.e2e.ts", "tests/n.e2e.ts"] });
  assert.deepEqual(await Promise.all(["a.e2e.ts", "n.e2e.ts", "w.e2e.ts"].map((name) => f.read(f.work, name))), ["// a, healed twice\n", "// new, mine\n", "// written\n"]);
});

test("takeBranch in a CI job's checkout, which holds the last commit alone, asks the remote for more of both histories until they meet; histories that never meet give nothing", async () => {
  const f = await waitingBranch();
  const shallow = join(dirname(f.work), "shallow");
  await f.git(dirname(f.work), "clone", "-q", "--depth", "1", "-b", "feature", `file://${f.remote}`, shallow);
  assert.equal(await f.git(shallow, "rev-list", "--count", "HEAD"), "1");
  const head = (await remoteBranch(shallow, "omniqa/sync/feature/top", f.env)) as string;
  assert.deepEqual(await takeBranch({ repoDir: shallow, head, paths: ["tests"], env: f.env }), { taken: ["tests/a.e2e.ts", "tests/c.e2e.ts", "tests/n.e2e.ts"], left: ["tests/d.e2e.ts"] });
  assert.equal(await f.read(shallow, "a.e2e.ts"), "// a, healed\n");
  // A branch of another history altogether: there is no telling what it changed.
  await f.git(f.other, "checkout", "-q", "--orphan", "elsewhere");
  await f.commit(f.other, "chore: another history", "elsewhere");
  const stray = (await remoteBranch(f.work, "elsewhere", f.env)) as string;
  assert.equal(await takeBranch({ repoDir: f.work, head: stray, paths: ["tests"], env: f.env }), undefined);
});

test("commitAndPush rejects when the paths have nothing to commit", async () => {
  const f = await bareRemote();
  await assert.rejects(commitAndPush({ repoDir: f.work, branch: "feature", paths: ["tests"], message: "x", env: f.env }), /nothing to commit/);
});

test("commitAndPush falls back to the OmniQA identity when none is configured", async () => {
  const f = await bareRemote();
  await f.git(f.work, "config", "--unset", "user.name");
  await f.git(f.work, "config", "--unset", "user.email");
  await writeFile(join(f.work, "README.md"), "healed\n");
  await commitAndPush({ repoDir: f.work, branch: "feature", paths: ["README.md"], message: "x", env: f.env });
  assert.equal(await f.git(f.work, "log", "-1", "--format=%an <%ae>"), "OmniQA <omniqa@users.noreply.github.com>");
});

test("gitAuthEnv sends the token as an extraheader for the origin, GitHub as x-access-token and GitLab as oauth2", () => {
  const gh = gitAuthEnv("github", "https://github.com", "ghp_1");
  assert.deepEqual(gh, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from("x-access-token:ghp_1").toString("base64")}` });
  const gl = gitAuthEnv("gitlab", "https://gitlab.example.com/", "glpat-1");
  assert.equal(gl.GIT_CONFIG_KEY_0, "http.https://gitlab.example.com/.extraheader");
  assert.equal(Buffer.from((gl.GIT_CONFIG_VALUE_0 as string).replace("AUTHORIZATION: basic ", ""), "base64").toString(), "oauth2:glpat-1");
});

test("changelogGitEnv reads the product token (changelog.tokenEnv, PRODUCT_REPO_TOKEN by default) when it is set, else the host's (gitHosts.<host>.tokenEnv, else <HOST>_TOKEN); nothing without a changelog or a value", () => {
  const minimal = { models: { default: { provider: "anthropic", model: "claude-opus-5-5" } } };
  assert.equal(changelogGitEnv(normalizeConfig(minimal), { GITHUB_TOKEN: "t" }, {}), undefined);
  const github = normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r" } });
  assert.equal(changelogGitEnv(github, {}, {}), undefined);
  assert.equal(changelogGitEnv(github, { GITHUB_TOKEN: "t1" }, {})?.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  const user = (e: NodeJS.ProcessEnv | undefined) => Buffer.from((e?.GIT_CONFIG_VALUE_0 ?? "").replace("AUTHORIZATION: basic ", ""), "base64").toString();
  assert.equal(user(changelogGitEnv(github, { GITHUB_TOKEN: "t1" }, {})), "x-access-token:t1", "only the host's token set: it reads the product repository");
  assert.equal(user(changelogGitEnv(github, { PRODUCT_REPO_TOKEN: "p0", GITHUB_TOKEN: "t1" }, {})), "x-access-token:p0", "PRODUCT_REPO_TOKEN set: it comes first");
  assert.equal(user(changelogGitEnv(github, { PRODUCT_REPO_TOKEN: "", GITHUB_TOKEN: "t1" }, {})), "x-access-token:t1", "an empty product token counts as unset");
  const named = normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r", tokenEnv: "PRODUCT_GITHUB_TOKEN" }, gitHosts: { github: { tokenEnv: "MY_TOKEN" } } });
  assert.equal(user(changelogGitEnv(named, { MY_TOKEN: "x" }, {})), "x-access-token:x", "the renamed product token unset: the host's named token");
  assert.equal(user(changelogGitEnv(named, { PRODUCT_GITHUB_TOKEN: "p1", MY_TOKEN: "x" }, {})), "x-access-token:p1", "the renamed product token set: it comes first");
  assert.equal(changelogGitEnv(named, { PRODUCT_REPO_TOKEN: "p2" }, {}), undefined, "renamed: the default name is not read");
  const gitlab = normalizeConfig({ ...minimal, changelog: { host: "gitlab", repo: "g/p" }, gitHosts: { gitlab: { url: "https://gitlab.example.com", tokenEnv: "GL" } } });
  assert.equal(changelogGitEnv(gitlab, { GL: "g" }, {})?.GIT_CONFIG_KEY_0, "http.https://gitlab.example.com/.extraheader");
  const pathed = normalizeConfig({ ...minimal, changelog: { host: "gitlab", repo: "g/p" }, gitHosts: { gitlab: { url: "https://example.com/gitlab/", tokenEnv: "GL" } } });
  assert.equal(changelogGitEnv(pathed, { GL: "g" }, {})?.GIT_CONFIG_KEY_0, "http.https://example.com/gitlab/.extraheader");
});

test("where the config names no url, changelogGitEnv sends the token to the server of the repository the changelog follows: a GitLab of its own is not gitlab.com", () => {
  const minimal = { models: { default: { provider: "anthropic", model: "claude-opus-5-5" } } };
  const gitlab = normalizeConfig({ ...minimal, changelog: { host: "gitlab", repo: "group/product" } });
  const scope = (repos: string[]) => changelogGitEnv(gitlab, { PRODUCT_REPO_TOKEN: "p" }, { repos })?.GIT_CONFIG_KEY_0;
  assert.equal(scope(["https://gitlab.example.test/group/product"]), "http.https://gitlab.example.test/.extraheader");
  assert.equal(scope(["https://code.example.test:8443/group/product.git"]), "http.https://code.example.test:8443/.extraheader", "whatever its name, with its port: the url the clone asks");
  assert.equal(scope(["https://gitlab.other.test/team/tools", "https://gitlab.example.test/Group/Product"]), "http.https://gitlab.example.test/.extraheader", "the changelog's repository, not the first one listed");
  assert.equal(scope(["git@gitlab.example.test:group/product.git"]), "http.https://gitlab.example.test/.extraheader", "an ssh url names its server too");
  assert.equal(scope(["../product"]), "http.https://gitlab.com/.extraheader", "no url of it: gitlab.com, as before");
  const github = normalizeConfig({ ...minimal, changelog: { host: "github", repo: "o/r" } });
  assert.equal(changelogGitEnv(github, { PRODUCT_REPO_TOKEN: "p" }, { repos: ["https://github.example.test/o/r"] })?.GIT_CONFIG_KEY_0, "http.https://github.example.test/.extraheader", "a GitHub Enterprise server");
  const named = normalizeConfig({ ...minimal, changelog: { host: "gitlab", repo: "group/product" }, gitHosts: { gitlab: { url: "https://gitlab.example.com" } } });
  assert.equal(changelogGitEnv(named, { PRODUCT_REPO_TOKEN: "p" }, { repos: ["https://gitlab.example.test/group/product"] })?.GIT_CONFIG_KEY_0, "http.https://gitlab.example.com/.extraheader", "the config's url comes first");
});

test("testsGitEnv reads the team's tests with TEST_REPO_TOKEN where it is set, sent to their server alone, and with the product's token where it is not", () => {
  const product = gitAuthEnv("gitlab", "https://gitlab.example.test", "p");
  const tests = testsGitEnv("https://gitlab.example.test/group/shop-e2e.git", { TEST_REPO_TOKEN: "t" }, product);
  assert.deepEqual(tests, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://gitlab.example.test/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from("oauth2:t").toString("base64")}` });
  assert.equal(testsGitEnv("https://github.com/acme/shop-e2e", { TEST_REPO_TOKEN: "t" }, product)?.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from("x-access-token:t").toString("base64")}`, "GitHub's user name on github.com");
  assert.equal(testsGitEnv("https://code.example.test:8443/group/shop-e2e", { TEST_REPO_TOKEN: "t" }, undefined)?.GIT_CONFIG_KEY_0, "http.https://code.example.test:8443/.extraheader", "with its port, and with no product token at all");
  assert.equal(testsGitEnv("https://gitlab.example.test/group/shop-e2e.git", {}, product), product, "unset: the product's token, as before");
  assert.equal(testsGitEnv("https://gitlab.example.test/group/shop-e2e.git", { TEST_REPO_TOKEN: "" }, product), product, "empty is unset");
  assert.equal(testsGitEnv("git@gitlab.example.test:group/shop-e2e.git", { TEST_REPO_TOKEN: "t" }, product), product, "an ssh url is read with the machine's key: no token of the tests is sent");
});

test("the last synced commits live in a ref of their own on the remote: pushSynced moves them without a branch, a commit on one or a merge, and readSynced reads them where the work tree pushes", async () => {
  const f = await bareRemote();
  const ref = syncedRef("main", "");
  assert.equal(ref, "refs/omniqa/synced/main/top");
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
  const branches = () => f.git(f.remote, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags");
  const before = await branches();
  assert.equal(await readSynced(f.work, ref, f.env), undefined, "no sync moved it yet");
  const started = Date.now();
  assert.deepEqual(await pushSynced(f.work, ref, { web: a }, f.env), { pushed: true });
  const first = await readSynced(f.work, ref, f.env);
  assert.deepEqual(first?.commits, { web: a });
  // When it was moved is the marker's own: a sync lets the later of it and its checkout's state.json answer.
  assert.ok(Math.abs(Date.parse(first?.at ?? "") - started) < 60_000, first?.at);
  // Another repository's sync moves its own entry: the others stay.
  await pushSynced(f.work, ref, { api: c }, f.env);
  await pushSynced(f.work, ref, { web: b }, f.env);
  assert.deepEqual((await readSynced(f.work, ref, f.env))?.commits, { web: b, api: c });
  assert.equal(await branches(), before, "no branch and no tag was made or moved");
  assert.equal(await f.git(f.work, "status", "--porcelain"), "", "the work tree and its index are left alone");
  assert.equal(await f.git(f.work, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
  assert.match(await f.git(f.remote, "for-each-ref", "--format=%(refname) %(objecttype)", ref), /^refs\/omniqa\/synced\/main\/top commit$/, "a commit, as every host takes one");
  // A fresh checkout, which is what a CI job has, reads the same.
  const fresh = join(dirname(f.work), "fresh");
  await f.git(dirname(f.work), "clone", "-q", "--depth", "1", `file://${f.remote}`, fresh);
  assert.deepEqual((await readSynced(fresh, ref, f.env))?.commits, { web: b, api: c });
  // It is read where it is pushed: the url the work tree fetches from is not asked.
  await f.git(f.work, "remote", "set-url", "origin", "https://host.invalid/o/r.git");
  await f.git(f.work, "remote", "set-url", "--push", "origin", f.remote);
  assert.deepEqual((await readSynced(f.work, ref, f.env))?.commits, { web: b, api: c });
});

test("a branch's first marker starts from the default branch's: the remote says which branch that is, and a marker pushed where none was takes over what that one holds", async () => {
  const f = await bareRemote();
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
  assert.equal(await defaultBranch(f.work, f.env), "main", "what the remote's HEAD names, whatever is checked out here");
  const [main, feature] = [syncedRef("main", ""), syncedRef("feature", "")];
  await pushSynced(f.work, main, { web: b, api: a }, f.env, { api: { from: a, seen: a } });
  // The branch was cut from main and never synced: its first marker holds main's other repositories too.
  assert.deepEqual(await pushSynced(f.work, feature, { web: c }, f.env, {}, { from: main }), { pushed: true });
  assert.deepEqual(await readSynced(f.work, feature, f.env).then((m) => [m?.commits, m?.waiting]), [{ web: c, api: a }, { api: { from: a, seen: a } }]);
  // Once it has one, the branch's marker is its own: main's later commits are not taken again.
  await pushSynced(f.work, main, { api: b }, f.env, { api: null });
  await pushSynced(f.work, feature, { web: b }, f.env, {}, { from: main });
  assert.deepEqual((await readSynced(f.work, feature, f.env))?.commits, { web: b, api: a });
  assert.deepEqual((await readSynced(f.work, main, f.env))?.commits, { web: b, api: b }, "and main's was only read");
  // No marker to start from: the branch's first one holds what was pushed.
  assert.deepEqual(await pushSynced(f.work, syncedRef("other", ""), { web: a }, f.env, {}, { from: syncedRef("gone", "") }), { pushed: true });
  assert.deepEqual((await readSynced(f.work, syncedRef("other", ""), f.env))?.commits, { web: a });
  // A remote whose HEAD names no branch, and a work tree without a remote, have no default branch to say.
  await f.git(f.work, "remote", "remove", "origin");
  assert.equal(await defaultBranch(f.work, f.env), undefined);
});

test("the marker also holds the pages a sync could not crawl, which the next one owes: set by a sync that could not, kept by one that says nothing, emptied by one that crawled them", async () => {
  const f = await bareRemote();
  const [a, b] = ["a", "b"].map((x) => x.repeat(40)) as [string, string];
  const ref = syncedRef("feature", "");
  await pushSynced(f.work, ref, { web: a }, f.env);
  assert.deepEqual((await readSynced(f.work, ref, f.env))?.owed, [], "a marker without the file owes nothing");
  await pushSynced(f.work, ref, { web: b }, f.env, {}, { owed: ["/account", "/items/1"] });
  assert.deepEqual(await readSynced(f.work, ref, f.env).then((m) => [m?.commits, m?.owed]), [{ web: b }, ["/account", "/items/1"]]);
  await pushSynced(f.work, ref, { api: a }, f.env);
  assert.deepEqual((await readSynced(f.work, ref, f.env))?.owed, ["/account", "/items/1"], "a push that says nothing of them keeps them");
  await pushSynced(f.work, ref, { web: a }, f.env, {}, { owed: [] });
  assert.deepEqual((await readSynced(f.work, ref, f.env))?.owed, []);
  assert.equal(await f.git(f.work, "cat-file", "-e", `${await f.git(f.work, "ls-remote", f.remote, ref).then((l) => l.split(/\s/)[0])}:owed.json`).then(() => true, () => false), false, "and the marker's commit holds no such file again");
  // What is no path of a site is left out, whoever wrote it; a branch's first marker takes the default branch's along.
  await pushSynced(f.work, ref, { web: a }, f.env, {}, { owed: ["/ok", "no-slash", "/with\nbreak", "https://elsewhere.example/x"] });
  assert.deepEqual((await readSynced(f.work, ref, f.env))?.owed, ["/ok"]);
  await pushSynced(f.work, syncedRef("fresh", ""), { api: b }, f.env, {}, { from: ref });
  assert.deepEqual((await readSynced(f.work, syncedRef("fresh", ""), f.env))?.owed, ["/ok"]);
});

test("the marker also says when a sync's pull request waits: for each repository, the commit the branch's tests were last synced at and what the checkout's state said then; an entry stays until a push takes it out", async () => {
  const f = await bareRemote();
  const ref = syncedRef("main", "");
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
  await pushSynced(f.work, ref, { web: b, api: a }, f.env, { web: { from: a, seen: a } });
  assert.deepEqual(await readSynced(f.work, ref, f.env).then((m) => [m?.commits, m?.waiting]), [{ web: b, api: a }, { web: { from: a, seen: a } }]);
  // A push that says nothing of it leaves it; one for another repository leaves this one's.
  await pushSynced(f.work, ref, { web: c }, f.env);
  await pushSynced(f.work, ref, { api: b }, f.env, { api: { from: a, seen: "" } });
  assert.deepEqual((await readSynced(f.work, ref, f.env))?.waiting, { web: { from: a, seen: a }, api: { from: a, seen: "" } }, "a checkout whose state names no commit yet has seen none");
  // The pull request was merged, or a sync committed on the branch: the entry goes.
  await pushSynced(f.work, ref, { web: c }, f.env, { web: null });
  assert.deepEqual((await readSynced(f.work, ref, f.env))?.waiting, { api: { from: a, seen: "" } });
  // What is no commit is neither written nor read.
  assert.deepEqual(await pushSynced(f.work, ref, { web: c }, f.env, { web: { from: "main", seen: a } }), { pushed: false, refused: false, why: 'web: "main" is not a commit id' });
  // A marker written before there was such a thing reads as one where nothing waits.
  const old = syncedRef("old", "");
  const file = join(f.work, "synced.json");
  await writeFile(file, JSON.stringify({ web: a }));
  const blob = await f.git(f.work, "hash-object", "-w", file);
  await rm(file);
  const env = { ...f.env, GIT_INDEX_FILE: join(f.work, ".git", "old-index") };
  await new Promise<void>((resolve, reject) => execFile("git", ["-C", f.work, "update-index", "--add", "--cacheinfo", `100644,${blob},synced.json`], { env }, (err) => (err ? reject(err) : resolve())));
  const tree = await new Promise<string>((resolve, reject) => execFile("git", ["-C", f.work, "write-tree"], { env }, (err, out) => (err ? reject(err) : resolve(out.trim()))));
  await f.git(f.work, "push", "-q", "origin", `+${await f.git(f.work, "commit-tree", tree, "-m", "an older marker")}:${old}`);
  assert.deepEqual(await readSynced(f.work, old, f.env).then((m) => [m?.commits, m?.waiting]), [{ web: a }, {}]);
});

test("a marker is one branch's and one project folder's: what a sync of another branch, or of another project in the same repository, moved is not read here", async () => {
  const f = await bareRemote();
  const sha = "d".repeat(40);
  assert.deepEqual([syncedRef("main", "qa/web"), syncedRef("release/2.x", "qa web/.hidden"), syncedRef("main", "qa/web/")], ["refs/omniqa/synced/main/in.qa.web", "refs/omniqa/synced/release/2.x/in.qa-web.hidden", "refs/omniqa/synced/main/in.qa.web"]);
  await pushSynced(f.work, syncedRef("main", "qa/web"), { web: sha }, f.env);
  for (const [branch, folder] of [["main", "qa/admin"], ["main", ""], ["experiment", "qa/web"]] as const) assert.equal(await readSynced(f.work, syncedRef(branch, folder), f.env), undefined, `${branch} ${folder}`);
  assert.deepEqual((await readSynced(f.work, syncedRef("main", "qa/web"), f.env))?.commits, { web: sha });
  // Every ref name it makes is one git takes.
  for (const [branch, folder] of [["main", ""], ["release/2.x", "qa web/.hidden"], ["feature", "a..b/c.lock"], ["main", "a.lock./"], ["main", "x/.lock"], ["main", "qa/..."]] as const) await f.git(f.work, "check-ref-format", syncedRef(branch, folder));
});

test("a marker that cannot be read is not a marker that is not there, and what it holds is commits by repository name and nothing else", async () => {
  const f = await bareRemote();
  const ref = syncedRef("main", "");
  const sha = "e".repeat(40);
  await pushSynced(f.work, ref, { web: sha, api: sha }, f.env);
  // Something other than a commit under a name, or a name that is none: left out, whoever wrote it.
  const stray = join(f.work, "synced.json");
  await writeFile(stray, JSON.stringify({ web: sha, api: "--output=/tmp/x", other: "main", "a b\nc": sha, short: "abc1234", n: 7, "My Shop": sha, "магазин": sha, "web+api": sha, "": sha }));
  const blob = await f.git(f.work, "hash-object", "-w", stray);
  await rm(stray);
  const index = join(f.work, ".git", "stray-index");
  const env = { ...f.env, GIT_INDEX_FILE: index };
  await new Promise<void>((resolve, reject) => execFile("git", ["-C", f.work, "update-index", "--add", "--cacheinfo", `100644,${blob},synced.json`], { env }, (err) => (err ? reject(err) : resolve())));
  const written = await new Promise<string>((resolve, reject) => execFile("git", ["-C", f.work, "write-tree"], { env }, (err, out) => (err ? reject(err) : resolve(out.trim()))));
  const commit = await f.git(f.work, "commit-tree", written, "-m", "by hand");
  await f.git(f.work, "push", "-q", "origin", `+${commit}:${ref}`);
  // A repository's name is its folder's or its url's last part: whatever one line can hold.
  assert.deepEqual({ ...(await readSynced(f.work, ref, f.env))?.commits }, { web: sha, short: "abc1234", "My Shop": sha, "магазин": sha, "web+api": sha });
  // What a read would leave out is not written either: a tag's or a branch's name is no commit, and the next sync would start from the checkout's state again.
  assert.deepEqual(await pushSynced(f.work, ref, { web: "v1.1.0" }, f.env), { pushed: false, refused: false, why: 'web: "v1.1.0" is not a commit id' });
  assert.equal((await readSynced(f.work, ref, f.env))?.commits.web, sha, "and nothing was pushed");
  // A remote that answers and does not take the ref (a rule against refs that are no branch and no tag) refused it: that is said apart.
  const hook = join(f.remote, "hooks", "pre-receive");
  await mkdir(dirname(hook), { recursive: true });
  await writeFile(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/omniqa/*) echo "refs outside heads and tags are not taken here" >&2; exit 1;; esac; done\n');
  await chmod(hook, 0o755);
  const refusal = await pushSynced(f.work, ref, { web: "f".repeat(40) }, f.env);
  assert.deepEqual([refusal.pushed, refusal.pushed ? "" : refusal.refused], [false, true]);
  assert.match(refusal.pushed ? "" : refusal.why, /refs outside heads and tags are not taken here/);
  await rm(hook);
  // A push that fails for another reason (a place it also pushes to is gone) was not refused: nothing says the remote takes no such ref.
  await f.git(f.work, "remote", "set-url", "--push", "origin", f.remote);
  await f.git(f.work, "remote", "set-url", "--add", "--push", "origin", join(dirname(f.remote), "second-gone.git"));
  const unreached = await pushSynced(f.work, ref, { web: sha }, f.env);
  assert.deepEqual([unreached.pushed, unreached.pushed ? "" : unreached.refused], [false, false]);
  assert.doesNotMatch(unreached.pushed ? "" : unreached.why, /could not be read/, "the read went through: it is the push that did not");
  await f.git(f.work, "config", "--unset-all", "remote.origin.pushurl");
  // The remote does not answer: that is said, with no address in it, and nothing is pushed over what could not be read.
  const gone = join(dirname(f.remote), "gone.git");
  await f.git(f.work, "remote", "set-url", "--push", "origin", `https://user:s3cret-token@host.invalid/o/r.git`);
  const unread = await readSynced(f.work, ref, { ...f.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url." + gone + ".insteadOf", GIT_CONFIG_VALUE_0: "https://user:s3cret-token@host.invalid/o/r.git" }).then(() => undefined, (err: Error) => err.message);
  assert.match(unread ?? "read", /^the last synced commits could not be read from the remote \(refs\/omniqa\/synced\/main\/top\)/);
  assert.doesNotMatch(unread ?? "", /s3cret-token|host\.invalid\/o/);
  const blind = await pushSynced(f.work, ref, { web: "f".repeat(40) }, { ...f.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url." + gone + ".insteadOf", GIT_CONFIG_VALUE_0: "https://user:s3cret-token@host.invalid/o/r.git" });
  assert.deepEqual([blind.pushed, blind.pushed ? "" : blind.refused], [false, false], "not refused: not reached");
  assert.match(blind.pushed ? "" : blind.why, /could not be read from the remote/);
  assert.doesNotMatch(JSON.stringify(blind), /s3cret-token/);
  // No remote at all: no marker, and nothing to push to.
  await f.git(f.work, "remote", "remove", "origin");
  assert.equal(await readSynced(f.work, ref, f.env), undefined);
  assert.deepEqual(await pushSynced(f.work, ref, { web: sha }, f.env), { pushed: false, refused: false, why: "the project has no remote" });
});

test("the marker is read as the checkout reaches its remote: with the ssh command it is set up with, and where it pushes whatever rule rewrites its urls", async () => {
  const f = await bareRemote();
  const ref = syncedRef("main", "");
  const sha = "a".repeat(40);
  await pushSynced(f.work, ref, { web: sha }, f.env);
  // A deploy key lives in core.sshCommand (or GIT_SSH_COMMAND, or GIT_SSH): a read with an ssh of its own would be refused, and the sync stopped.
  const used = join(dirname(f.work), "ssh-used");
  // Named ssh, in a folder of its own: git reads the command's name to know what flags it takes (a port, here).
  const ssh = join(dirname(f.work), "keyed", "ssh");
  await mkdir(dirname(ssh), { recursive: true });
  await writeFile(ssh, `#!/bin/sh\necho "$@" > ${JSON.stringify(used)}\necho "keyed ssh: no such host in this test" >&2\nexit 255\n`);
  await chmod(ssh, 0o755);
  await f.git(f.work, "remote", "set-url", "--push", "origin", "ssh://git@127.0.0.1:1/o/r.git");
  for (const how of ["config", "GIT_SSH_COMMAND", "GIT_SSH"] as const) {
    await rm(used, { force: true });
    if (how === "config") await f.git(f.work, "config", "core.sshCommand", ssh);
    else await f.git(f.work, "config", "--unset", "core.sshCommand").catch(() => undefined);
    const message = await readSynced(f.work, ref, how === "config" ? f.env : { ...f.env, [how]: ssh }).then(() => "read", (err: Error) => err.message);
    assert.match(message, /could not be read from the remote \(refs\/omniqa\/synced\/main\/top\): keyed ssh: no such host in this test$/, how);
    assert.match(await readFile(used, "utf8"), /git@127\.0\.0\.1/, `${how}: the checkout's own ssh was the one asked`);
  }
  await f.git(f.work, "remote", "set-url", "--push", "origin", f.remote);
  // A rule of the user's that spells the fetch url whole: the read still goes where the push does.
  const elsewhere = join(dirname(f.remote), "mirror.git");
  await f.git(dirname(f.remote), "init", "-q", "--bare", elsewhere);
  await f.git(f.work, "remote", "set-url", "origin", elsewhere);
  await f.git(f.work, "remote", "set-url", "--push", "origin", f.remote);
  await f.git(f.work, "config", `url.${elsewhere}.insteadOf`, elsewhere);
  assert.deepEqual({ ...(await readSynced(f.work, ref, f.env))?.commits }, { web: sha });
});

test("a git command that runs out of its time is ended with what it started: its deadline ended git alone, and the remote helper it had started (git-remote-http) lived on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-git-slow-"));
  // A git that starts a helper and waits for it, as a fetch over http does.
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh\nsleep 30 &\necho $! > "${join(dir, "helper.pid")}"\nwait\n`);
  await chmod(join(bin, "git"), 0o755);
  const started = Date.now();
  // Two seconds: by its deadline the stand-in must have started its helper and written the helper's id, also on a machine that
  // runs the whole suite beside it. In 0.4 s it had not, and the test failed on a file that was not there yet.
  const r = await gitExit(dir, ["ls-remote", "origin"], { ...process.env, PATH: `${bin}:${process.env.PATH}` }, 2_000);
  assert.deepEqual([r.code, r.reason], [undefined, "git ls-remote gave no answer in 2 s"]);
  assert.ok(Date.now() - started < 10_000, "at its deadline, not when the helper ends");
  const helper = Number(await readFile(join(dir, "helper.pid"), "utf8"));
  const alive = (): boolean => {
    try {
      process.kill(helper, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(), false, "the helper is gone with it");
  // A command that answers is read as before: its exit code, what it printed, the first line it said.
  const real = await gitExit(dir, ["rev-parse", "--is-inside-work-tree"], process.env, 5_000);
  assert.deepEqual([real.code === 0 || real.code === 128, real.stdout === "true" || real.reason.startsWith("fatal:")], [true, true]);
});
