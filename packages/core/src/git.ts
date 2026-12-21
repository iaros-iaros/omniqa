import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ChangelogConfig, OmniqaConfig } from "./config.ts";
import { mergeRecordings, RECORDINGS_DIR } from "./recording.ts";

/** Run git in `repoDir`; stdout without trailing whitespace, or an Error carrying git's stderr. `timeoutMs` ends a git that waits on a remote for longer. */
export function git(repoDir: string, args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs?: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile("git", ["-C", repoDir, ...args], { env, maxBuffer: 16 * 1024 * 1024, ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }) }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]} failed: ${(stderr || err.message).trim()}`));
      else resolvePromise(stdout.trimEnd());
    });
  });
}

/** `git@h:o/r.git`, `ssh://git@h/o/r.git`, `https://h/o/r(.git)` → the host and the repository path. */
export function parseRemote(url: string): { host: string; path: string } | undefined {
  const m = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/.exec(url) ?? /^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url);
  if (m === null) return undefined;
  const path = (m[2] as string).replace(/\/+$/, "").replace(/\.git$/, "").replace(/^\/+/, "");
  return path === "" ? undefined : { host: m[1] as string, path };
}

export async function remoteUrl(repoDir: string, remote = "origin"): Promise<string | undefined> {
  return git(repoDir, ["remote", "get-url", remote]).catch(() => undefined);
}

/**
 * The environment that makes git send `token` on every http request under `base`, the host's url with any path (the clone or pull of a private product
 * repository): an extraheader through GIT_CONFIG_*, so the value is on no command line and in no file. GitHub reads
 * `x-access-token:<token>`, GitLab `oauth2:<token>`. Only https urls under `base` are covered; ssh urls use the machine's keys.
 */
export function gitAuthEnv(host: "github" | "gitlab", base: string, token: string): NodeJS.ProcessEnv {
  const user = host === "github" ? "x-access-token" : "oauth2";
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${base.replace(/\/+$/, "")}/.extraheader`, GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`${user}:${token}`).toString("base64")}` };
}

/** The ssh url of a repository's url, as GitLab and GitHub give it (`git@host:group/repo.git`); undefined where it names no path. */
export function sshUrlOf(url: string): string | undefined {
  const remote = parseRemote(url);
  return remote === undefined ? undefined : `git@${remote.host}:${remote.path}.git`;
}

/** The variable whose token reads the repositories of the team's tests (test_repos:) over https, where the product's token does not. */
export const TEST_REPO_TOKEN = "TEST_REPO_TOKEN";

/**
 * The git environment that reads a repository of the team's tests at `url`: TEST_REPO_TOKEN where it is set, sent to that url's
 * server alone, else the product's (`product`, as changelogGitEnv gives it). An ssh url takes no token: git reads it with the
 * machine's ssh key.
 */
export function testsGitEnv(url: string, env: NodeJS.ProcessEnv, product: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  const token = env[TEST_REPO_TOKEN];
  const server = /^https?:\/\//i.test(url) ? URL.parse(url) : null;
  if (!token || server === null) return product;
  // ponytail: GitHub's user name for github.com, GitLab's for any other server; a GitHub server of a company's own would need its kind from the config.
  return gitAuthEnv(server.hostname === "github.com" ? "github" : "gitlab", server.origin, token);
}

/** The server a git url is on, as the https url a token is scoped to: an http(s) url's own origin (its port kept), else an ssh url's host. */
function serverOf(url: string): string | undefined {
  if (/^https?:\/\//i.test(url)) return URL.parse(url)?.origin;
  const host = parseRemote(url)?.host;
  return host === undefined ? undefined : `https://${host}`;
}

/**
 * The git environment that reads the product repository on the changelog host: the product token (`changelog.tokenEnv`,
 * PRODUCT_REPO_TOKEN by default) when it is set, else the host's (`gitHosts.<host>.tokenEnv`, else `<HOST>_TOKEN`); undefined
 * without a changelog or when neither is set. The token goes to `gitHosts.<host>.url`, else to the server of the repos: url the
 * changelog follows (a GitLab or GitHub of the product's own, whatever its name), else to gitlab.com or github.com.
 */
export function changelogGitEnv(config: { changelog?: Pick<ChangelogConfig, "host" | "repo" | "tokenEnv">; gitHosts: OmniqaConfig["gitHosts"] }, env: NodeJS.ProcessEnv, product: { repos?: string[] }): NodeJS.ProcessEnv | undefined {
  const c = config.changelog;
  if (c === undefined) return undefined;
  const h = (config.gitHosts[c.host] ?? {}) as Record<string, unknown>;
  const followed = (product.repos ?? []).find((source) => parseRemote(source)?.path.toLowerCase() === c.repo.toLowerCase());
  const url = typeof h.url === "string" ? h.url : ((followed === undefined ? undefined : serverOf(followed)) ?? (c.host === "github" ? "https://github.com" : "https://gitlab.com"));
  const token = env[c.tokenEnv] || env[typeof h.tokenEnv === "string" ? h.tokenEnv : `${c.host.toUpperCase()}_TOKEN`];
  if (!token) return undefined;
  return gitAuthEnv(c.host, url, token);
}

/**
 * `env` with no question asked on the terminal: git's own (GIT_TERMINAL_PROMPT=0), and ssh's in batch mode where no ssh of the
 * user's own is set up (`GIT_SSH_COMMAND`, `GIT_SSH`, `core.sshCommand` as `dir` reads it: a deploy key lives there), so a key
 * that wants a passphrase or a host not known yet fails instead of waiting. A git that wants a sign-in then fails at once.
 */
export async function unattendedEnv(dir: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const own = env.GIT_SSH_COMMAND !== undefined || env.GIT_SSH !== undefined || (await git(dir, ["config", "--get", "core.sshCommand"], env).catch(() => "")) !== "";
  return { ...env, GIT_TERMINAL_PROMPT: "0", ...(own ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }) };
}

/** The branch under test as CI names it: GitHub Actions, then GitLab CI. */
export function branchFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  if (env.GITHUB_HEAD_REF) return env.GITHUB_HEAD_REF;
  if (env.GITHUB_REF_NAME && env.GITHUB_REF_TYPE !== "tag") return env.GITHUB_REF_NAME;
  return env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_BRANCH || undefined;
}

/** The branch CI says it is testing, else the checked-out branch; undefined on a detached HEAD outside CI. */
export async function currentBranch(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  return branchFromEnv(env) ?? (await git(repoDir, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => undefined)) ?? undefined;
}

export const inCi = (env: NodeJS.ProcessEnv): boolean => env.CI === "true" || env.CI === "1";

/** A scheduled run: GitHub's event, GitLab's pipeline source, or the parent's source that a trigger job hands its child pipeline (whose own is always parent_pipeline). */
export const isScheduled = (env: NodeJS.ProcessEnv): boolean => env.GITHUB_EVENT_NAME === "schedule" || env.CI_PIPELINE_SOURCE === "schedule" || env.OMNIQA_PIPELINE_SOURCE === "schedule";

/**
 * A run of GitHub Actions on a public repository, by the event the run was started with (what a workflow reads as
 * `github.event.repository.private`). What cannot be told is no: a run outside Actions, an event that names no repository.
 */
export function onPublicGitHub(env: NodeJS.ProcessEnv): boolean {
  if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_EVENT_PATH) return false;
  try {
    return (JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as { repository?: { private?: unknown } } | null)?.repository?.private === false;
  } catch {
    return false;
  }
}

/** Modified, added and untracked files under `paths`, relative to the repository root, sorted. */
export async function changedPaths(repoDir: string, paths: string[]): Promise<string[]> {
  const out = await git(repoDir, ["status", "--porcelain=v1", "-uall", "-z", "--", ...paths.map((p) => resolve(repoDir, p))]);
  const entries = out.split("\0").filter((e) => e !== "");
  const changed = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as string;
    changed.add(entry.slice(3));
    if (/^[RC]/.test(entry)) i++; // a rename or copy is followed by the old path
  }
  return [...changed].toSorted();
}

/** A recording file, by its path in the repository. */
const recording = (path: string): boolean => path.includes(`${RECORDINGS_DIR}/`) && path.endsWith(".json");

/** How often a commit is made again on a branch that moved under its push. Each time, another job's push went through. */
const PUSH_TRIES = 20;

const OMNIQA_IDENTITY = { GIT_AUTHOR_NAME: "OmniQA", GIT_AUTHOR_EMAIL: "omniqa@users.noreply.github.com", GIT_COMMITTER_NAME: "OmniQA", GIT_COMMITTER_EMAIL: "omniqa@users.noreply.github.com" };

export interface CommitOptions {
  repoDir: string;
  /** The branch the commit is pushed to, or its name made from the commit's sha; advanced locally too when it is the checked-out one. */
  branch: string | ((sha: string) => string);
  paths: string[];
  message: string;
  /** Default origin. */
  remote?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * The commit to stand on instead of HEAD: the head of `branch` on the remote, fetched (`remoteBranch`). The commit adds
   * to that branch: everything there stays as it is but `paths`, which become what the work tree holds.
   */
  onto?: string;
  /** The commit `branch` was read at on the remote, which this push replaces: a branch that starts over. Without it a push only adds. */
  lease?: string;
  /**
   * The files among `paths` this run wrote from the others (the coverage, from the tests and their recordings), by their
   * path in the repository, and what writes them again. Where the commit is made again on a branch that moved (CI), they
   * are not put together from both: the work tree gets what the branch changed among the recordings and these files,
   * `again` writes them from that, and the commit holds them as it leaves them.
   */
  rewrite?: { is: (path: string) => boolean; again: () => Promise<void> };
}

/**
 * Commit `paths` on top of HEAD (or of `onto`) and push the commit to `branch`, without checking anything out: the tree is
 * built in a scratch index, so staged work outside `paths` is left alone. Resolves to the commit sha.
 * ponytail: the paths that changed are told against HEAD, so with `onto` a path the work tree brought back to exactly what
 * HEAD holds stays as the branch has it, and so does a file only that branch has which the work tree removed; compare
 * with `onto` itself when that matters.
 *
 * In CI the jobs of one pipeline push side by side: a job per group of tests, each with what it healed, all from the commit
 * the pipeline started on. So there a push the remote refuses because the branch moved meanwhile is made again on the branch's
 * new head: the files as that head has them, with the ones this commit changed. A recording both changed holds the tests of
 * both (`mergeRecordings`), and a file the run wrote from the others is written again from the branch's files (`rewrite`).
 * The answer is the commit the remote took.
 * ponytail: only a recording is put together from both; another file both changed (a test) stops it with git's error, as
 * does a push outside CI, where the branch is the user's to pull. A three-way merge of text if that bites.
 */
export async function commitAndPush(o: CommitOptions): Promise<string> {
  const env = o.env ?? process.env;
  const changed = await changedPaths(o.repoDir, o.paths);
  if (changed.length === 0) throw new Error("nothing to commit");
  // Status paths are relative to the repository root, so the rest runs there.
  const root = await git(o.repoDir, ["rev-parse", "--show-toplevel"], env);
  const g = (args: string[], extra: NodeJS.ProcessEnv = {}) => git(root, args, { ...env, ...extra });
  const gitDir = resolve(root, await g(["rev-parse", "--git-dir"]));
  const scratch = { GIT_INDEX_FILE: join(gitDir, "omniqa-index") };
  let tree: string;
  // A path as it is named, never as a pattern. One the work tree no longer has is taken out of the tree, and one that
  // tree never had (HEAD gained it since the branch left) is none of this commit's.
  const named = (paths: string[]): string[] => paths.map((path) => `:(literal)${path}`);
  /** The scratch index takes `paths` as the work tree has them. */
  const take = async (paths: string[]): Promise<void> => {
    const [there, gone] = [paths.filter((path) => existsSync(join(root, path))), paths.filter((path) => !existsSync(join(root, path)))];
    if (there.length > 0) await g(["add", "-A", "--", ...named(there)], scratch);
    if (gone.length > 0) await g(["rm", "-q", "--cached", "--ignore-unmatch", "--", ...named(gone)], scratch);
  };
  try {
    await g(["read-tree", o.onto ?? "HEAD"], scratch);
    await take(changed);
    tree = await g(["write-tree"], scratch);
  } finally {
    await rm(scratch.GIT_INDEX_FILE, { force: true });
  }
  const head = await g(["rev-parse", "HEAD"]);
  const parent = o.onto ?? head;
  if (tree === (await g(["rev-parse", `${parent}^{tree}`]))) throw new Error("nothing to commit");
  const identity = (await g(["config", "user.email"]).catch(() => "")) === "" ? OMNIQA_IDENTITY : {};
  const sha = await g(["commit-tree", tree, "-p", parent, "-m", o.message], identity);
  const branch = typeof o.branch === "string" ? o.branch : o.branch(sha);
  const checkedOut = await g(["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "");
  if (checkedOut === branch && o.onto === undefined) {
    await g(["update-ref", "-m", o.message.split("\n")[0] as string, `refs/heads/${branch}`, sha, head]);
    await g(["add", "-A", "--", ...changed]); // the real index now agrees with the new HEAD for these paths
  }
  // ponytail: one remote.
  const push = (commit: string): Promise<string> => g(["push", "-q", ...(o.lease === undefined ? [] : [`--force-with-lease=refs/heads/${branch}:${o.lease}`]), o.remote ?? "origin", `${commit}:refs/heads/${branch}`]);
  /** What `rev` holds at `path`. */
  const at = async (rev: string, path: string): Promise<{ mode: string; blob: string } | undefined> => {
    const entry = /^(\d+) blob ([0-9a-f]+)\t/.exec(await g(["ls-tree", rev, "--", path]));
    return entry === null ? undefined : { mode: entry[1] as string, blob: entry[2] as string };
  };
  let [commit, stands] = [sha, parent];
  for (let tries = 1; ; tries++) {
    const refused = await push(commit).then(() => undefined, (e: Error) => e);
    if (refused === undefined) return commit;
    if (o.lease !== undefined || !inCi(env) || tries >= PUSH_TRIES) throw refused;
    // Asked of the remote, not read in git's words: a branch that stands where this commit was made was refused for another reason.
    const theirs = await remoteBranch(root, branch, env).catch(() => undefined);
    if (theirs === undefined || theirs === stands) throw refused;
    // The same commit again, on their head: from the three commits and never from the work tree, which an earlier try may no longer match.
    const both = join(gitDir, "omniqa-merged");
    let next: string;
    try {
      await g(["read-tree", theirs], scratch);
      const written = o.rewrite === undefined ? [] : changed.filter(o.rewrite.is);
      for (const path of changed) {
        if (written.includes(path)) continue;
        const [was, there, mine] = await Promise.all([parent, theirs, sha].map((rev) => at(rev, path)));
        if (there?.blob === mine?.blob) continue;
        let entry = mine;
        if (there?.blob !== was?.blob) {
          if (mine === undefined || !recording(path)) throw new Error(`${refused.message}\n${branch} moved while this ran, and ${path} changed there too: only a recording is put together from both, so the commit was not made again`);
          const [base, their, our] = await Promise.all([was, there, mine].map((held) => (held === undefined ? undefined : g(["cat-file", "blob", held.blob]))));
          await writeFile(both, mergeRecordings(base, their, our));
          entry = { mode: mine.mode, blob: await g(["hash-object", "-w", "--no-filters", "--", both]) };
        }
        await g(entry === undefined ? ["update-index", "--force-remove", "--", path] : ["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.blob},${path}`], scratch);
      }
      if (o.rewrite !== undefined && written.length > 0) {
        // What the run wrote from the others is written again: the work tree first gets what the branch changed since this
        // commit's last try among the recordings and these files, each as the commit above holds it (a recording both
        // changed, put together), so they are written from both jobs' recordings and from the file the branch has now.
        const moved = (await g(["diff", "--name-only", "--no-renames", "-z", stands, theirs])).split("\0").filter((path) => path !== "" && (recording(path) || o.rewrite?.is(path) === true));
        const held = new Set((await g(["ls-files", "-z", "--", ...named(moved)], scratch)).split("\0"));
        if (moved.some((path) => held.has(path))) await g(["checkout-index", "-f", "-q", "--", ...moved.filter((path) => held.has(path))], scratch);
        await Promise.all(moved.filter((path) => !held.has(path)).map((path) => rm(join(root, path), { force: true })));
        await o.rewrite.again();
        await take([...new Set([...written, ...moved.filter(o.rewrite.is)])]);
      }
      next = await g(["write-tree"], scratch);
    } finally {
      await Promise.all([scratch.GIT_INDEX_FILE, both].map((file) => rm(file, { force: true })));
    }
    // What this run changed is on the branch already (the same job, run twice).
    if (next === (await g(["rev-parse", `${theirs}^{tree}`]))) return theirs;
    [commit, stands] = [await g(["commit-tree", next, "-p", theirs, "-m", o.message], identity), theirs];
  }
}

/** Whether the repository has a remote of that name. */
export async function hasRemote(repoDir: string, env: NodeJS.ProcessEnv = process.env, remote = "origin"): Promise<boolean> {
  return (await git(repoDir, ["remote"], env).catch(() => "")).split("\n").includes(remote);
}

/**
 * Where the last synced commit of each product repository is kept: a ref of the tests' repository that is neither a branch nor
 * a tag, pushed as it is. A sync that opens a pull request, or changes nothing, moves it all the same, so the next one does not
 * start from a commit that a merge has yet to bring. One ref per branch under test and per project folder, as
 * `.omniqa/state.json` (which holds the same, changelog.lastSeen) is one file per branch and per folder: a sync of another
 * branch, or of another project in the same repository, moves another ref.
 */
export function syncedRef(branch: string, folder: string): string {
  // ponytail: a folder is made one ref component (`qa/web` → `in.qa.web`); two folders that differ only in what a ref name cannot hold share a marker.
  const path = folder.replace(/^\/+|\/+$/g, "");
  // What a ref component cannot be: two dots in a row, a dot at its end, `.lock` at its end (after the dots at the end went).
  const leaf = path === "" ? "top" : `in.${path.replace(/[^A-Za-z0-9._/-]/g, "-").replace(/\//g, ".").replace(/\.{2,}/g, ".").replace(/\.+$/, "").replace(/\.lock$/i, "-lock")}`;
  return `refs/omniqa/synced/${branch}/${leaf}`;
}
const SYNCED_FILE = "synced.json";
const WAITING_FILE = "waiting.json";
const OWED_FILE = "owed.json";
/** A page a crawl is owed is a path of the site, on one line. */
// eslint-disable-next-line no-control-regex
const OWED_PAGE = /^\/[^\u0000-\u001f\u007f]{0,2000}$/;
/** The pages of a marker's list that are paths, a hundred at most; whatever else it holds is left out, whoever wrote it. */
const owedPages = (pages: unknown): string[] => (Array.isArray(pages) ? pages.filter((page): page is string => typeof page === "string" && OWED_PAGE.test(page)).slice(0, 100) : []);
/** A remote that does not answer holds a sync up for this long at most, per command. */
const SYNCED_TIMEOUT_MS = 20_000;
const COMMIT = /^[0-9a-f]{7,64}$/i;
/** A repository's name is its folder's, or the last part of its url: one line of anything. */
// eslint-disable-next-line no-control-regex
const REPO_NAME = /^[^\u0000-\u001f\u007f]{1,200}$/;

/**
 * A sync's pull request that waits to be merged: the marker moved past it, and the branch's tests did not. `from` is the commit
 * those tests were last synced at; `seen` is what the checkout's own state.json named as its last synced commit then (none: ""),
 * so that a checkout which names another has had a sync's commit merged since.
 */
export interface Waiting {
  from: string;
  seen: string;
}

/** The marker as the remote has it: the last synced commit by repository name, what waits in a pull request, and when it was moved. */
export interface Synced {
  /** Read an entry with Object.hasOwn: a repository may be named like a member every object has. */
  commits: Record<string, string>;
  /** By repository name, like `commits`; empty where nothing waits. */
  waiting: Record<string, Waiting>;
  /** The pages (paths of the site) a sync could not crawl, which the next one crawls; empty where none is owed. */
  owed: string[];
  /** ISO: the later of this and the checkout's own last sync is the one that answers. */
  at: string;
}

/** What became of a push of the marker. `refused`: the remote answered and did not take the ref (a rule against refs that are no branch and no tag); otherwise it was not reached, or there is nothing to push to. */
export type MarkerPush = { pushed: true } | { pushed: false; refused: boolean; why: string };

const no = (why: string, refused = false): MarkerPush => ({ pushed: false, refused, why });
const isWaiting = (v: unknown): v is Waiting => typeof v === "object" && v !== null && typeof (v as Waiting).from === "string" && COMMIT.test((v as Waiting).from) && typeof (v as Waiting).seen === "string" && ((v as Waiting).seen === "" || COMMIT.test((v as Waiting).seen));

/** git, with its exit code: `ls-remote --exit-code` says "no such ref" by one. Its first line of stderr, a url's credentials dropped, never its command line (which may hold a url with a token). */
export function gitExit(repoDir: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | undefined; stdout: string; reason: string }> {
  return new Promise((resolvePromise) => {
    // In a process group of its own, which the deadline ends whole: ended alone, git left the remote helper it had started
    // (git-remote-http, an ssh) running, with the connection it waited on.
    const child = spawn("git", ["-C", repoDir, ...args], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let late = false;
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const end = (signal: NodeJS.Signals): void => {
      try {
        process.kill(-(child.pid as number), signal);
      } catch {
        // The group is gone.
      }
    };
    const timer = setTimeout(() => {
      late = true;
      end("SIGTERM");
      setTimeout(() => end("SIGKILL"), 2_000).unref();
    }, timeoutMs);
    const done = (exit: number | null | undefined): void => {
      clearTimeout(timer);
      const code = late || exit === null || exit === undefined ? undefined : exit;
      const said = late ? "" : (stderr.trim().split("\n")[0] ?? "").replace(/:\/\/[^@/\s]+@/g, "://");
      resolvePromise({ code, stdout: stdout.trimEnd(), reason: said || (code === undefined ? `git ${args[0]} gave no answer in ${timeoutMs / 1000} s` : `git ${args[0]} exited ${code}`) });
    };
    child.on("error", () => done(undefined));
    child.on("close", (exit) => done(exit));
  });
}

/**
 * Where the marker lives and how it is asked for: the url the work tree pushes to (the url it fetches from may be another: a
 * mirror, one without the token), and an environment that never asks on the terminal (`unattendedEnv`). Undefined without a remote.
 */
async function markerRemote(repoDir: string, env: NodeJS.ProcessEnv): Promise<{ url: string; env: NodeJS.ProcessEnv } | undefined> {
  const url = await git(repoDir, ["remote", "get-url", "--push", "origin"], env).catch(() => undefined);
  if (url === undefined) return undefined;
  return { url, env: await unattendedEnv(repoDir, env) };
}

/** The remote's default branch: what its HEAD names. Undefined without a remote, and where the remote does not say. */
export async function defaultBranch(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const remote = await markerRemote(repoDir, env);
  if (remote === undefined) return undefined;
  const listed = await gitExit(repoDir, ["ls-remote", "--symref", remote.url, "HEAD"], remote.env, SYNCED_TIMEOUT_MS);
  return listed.code === 0 ? /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(listed.stdout)?.[1] : undefined;
}

/**
 * The commit a branch stands at on the remote, fetched so that it can be read and built on here. Undefined without a remote
 * and where the remote has no such branch; a remote that cannot be asked is an error.
 */
export async function remoteBranch(repoDir: string, branch: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const remote = await markerRemote(repoDir, env);
  if (remote === undefined) return undefined;
  const ref = `refs/heads/${branch}`;
  const unread = (why: string): Error => new Error(`the branch ${branch} could not be read from the remote: ${why}`);
  const listed = await gitExit(repoDir, ["ls-remote", "--exit-code", remote.url, ref], remote.env, SYNCED_TIMEOUT_MS);
  // 2: the remote answered, and has no such branch.
  if (listed.code === 2) return undefined;
  if (listed.code !== 0) throw unread(listed.reason);
  const sha = listed.stdout.split(/\s/)[0] ?? "";
  if (!COMMIT.test(sha)) throw unread("the remote named no commit for it");
  const fetched = await gitExit(repoDir, ["fetch", "-q", "--no-tags", remote.url, ref], remote.env, SYNCED_TIMEOUT_MS);
  if (fetched.code !== 0) throw unread(fetched.reason);
  return sha;
}

/**
 * Where `head` left HEAD's history. A CI job's checkout holds the last commit alone: more of both histories is asked of the
 * remote until they meet, three times at most. Undefined where they do not (another history, or one longer than was asked for).
 */
async function forkPoint(root: string, head: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const met = (): Promise<string | undefined> => git(root, ["merge-base", "HEAD", head], env).then((sha) => sha || undefined, () => undefined);
  const found = await met();
  if (found !== undefined || (await git(root, ["rev-parse", "--is-shallow-repository"], env).catch(() => "false")) !== "true") return found;
  const remote = await markerRemote(root, env);
  if (remote === undefined) return undefined;
  const here = await git(root, ["rev-parse", "HEAD"], env);
  for (const more of [50, 500, 5000]) {
    const fetched = await gitExit(root, ["fetch", "-q", "--no-tags", `--deepen=${more}`, remote.url, here, head], remote.env, SYNCED_TIMEOUT_MS * 3);
    if (fetched.code !== 0) return undefined;
    const now = await met();
    if (now !== undefined) return now;
  }
  return undefined;
}

/**
 * Brings the work tree up to a branch that waits to be merged into this one (a pull request's, fetched: `remoteBranch`), so
 * that what was done there is not done again here. Each file under `paths` that the branch changed since it left this
 * history becomes what the branch holds, in the work tree alone. `left` are the files that stay as they are here: one this
 * history changed too since, and one the work tree holds in a way of its own. A work tree that stays holds the files of an
 * earlier state of the branch: those move on with it. Undefined where it cannot be told what the branch changed.
 */
export async function takeBranch(o: { repoDir: string; head: string; paths: string[]; env?: NodeJS.ProcessEnv }): Promise<{ taken: string[]; left: string[] } | undefined> {
  const env = o.env ?? process.env;
  const root = await git(o.repoDir, ["rev-parse", "--show-toplevel"], env);
  const g = (args: string[]): Promise<string> => git(root, args, env);
  const base = await forkPoint(root, o.head, env);
  if (base === undefined) return undefined;
  const paths = o.paths.map((path) => resolve(o.repoDir, path));
  const changed = async (to: string): Promise<string[]> => (await g(["diff", "--name-only", "--no-renames", "-z", base, to, "--", ...paths])).split("\0").filter((name) => name !== "");
  const ours = new Set(await changed("HEAD"));
  /** What a commit holds of a file, as an id; empty where it holds none. */
  const held = (at: string, file: string): Promise<string> => g(["rev-parse", "--verify", "-q", `${at}:${file}`]).catch(() => "");
  const earlier = (await g(["rev-list", "--first-parent", `${base}..${o.head}`])).split("\n").filter((sha) => sha !== "" && sha !== o.head);
  const heldEarlier = async (file: string, id: string): Promise<boolean> => {
    for (const sha of earlier) if ((await held(sha, file)) === id) return true;
    return false;
  };
  const taken: string[] = [];
  const left: string[] = [];
  for (const file of await changed(o.head)) {
    const [there, here] = [await held(o.head, file), await held("HEAD", file)];
    const work = existsSync(join(root, file)) ? await g(["hash-object", "--", file]) : "";
    if (work === there) continue;
    // The branch's is the newer one where this history did not touch the file since and the work tree holds it as HEAD
    // does, or as the branch did earlier. Never over this history's own change, or over somebody's here.
    const behind = !ours.has(file) && (work === here || (await heldEarlier(file, work)));
    if (!behind) {
      // Both histories ended on the same file: nothing to take, and nothing left behind.
      if (there !== here) left.push(file);
      continue;
    }
    if (there === "") await rm(join(root, file), { force: true });
    else await g(["restore", `--source=${o.head}`, "--worktree", "--", `:(literal)${file}`]);
    taken.push(file);
  }
  return { taken, left };
}

/**
 * The marker `ref` on the remote. Undefined without a remote and before a sync moved it: both are "no marker". A remote that
 * has one and cannot be read (no answer, no access) is an error: taken for "no marker", a sync would start from whatever
 * its checkout says and do an earlier sync's work again, and the next push would replace what could not be read. What is not
 * a commit under a repository's name is left out, whoever wrote it.
 */
export async function readSynced(repoDir: string, ref: string, env: NodeJS.ProcessEnv = process.env): Promise<Synced | undefined> {
  const remote = await markerRemote(repoDir, env);
  if (remote === undefined) return undefined;
  const unread = (why: string): Error => new Error(`the last synced commits could not be read from the remote (${ref}): ${why}`);
  // Twice at most: a marker another sync moved between the two commands is read again.
  for (let attempt = 0; ; attempt++) {
    const listed = await gitExit(repoDir, ["ls-remote", "--exit-code", remote.url, ref], remote.env, SYNCED_TIMEOUT_MS);
    // 2: the remote answered, and has no such ref.
    if (listed.code === 2) return undefined;
    if (listed.code !== 0) throw unread(listed.reason);
    const sha = listed.stdout.split(/\s/)[0] ?? "";
    if (!COMMIT.test(sha)) throw unread("the remote named no commit for it");
    const fetched = await gitExit(repoDir, ["fetch", "-q", "--no-tags", remote.url, ref], remote.env, SYNCED_TIMEOUT_MS);
    if (fetched.code !== 0) throw unread(fetched.reason);
    // By the commit the remote named, not by FETCH_HEAD: another fetch in this repository in between would be read in its place.
    const at = await git(repoDir, ["show", "-s", "--format=%cI", `${sha}^{commit}`], env).catch(() => undefined);
    if (at === undefined) {
      if (attempt === 0) continue;
      throw unread("it moved while it was read");
    }
    const read = async (file: string): Promise<[string, unknown][]> => {
      try {
        const parsed: unknown = JSON.parse(await git(repoDir, ["cat-file", "blob", `${sha}:${file}`], env));
        return typeof parsed !== "object" || parsed === null ? [] : Object.entries(parsed).filter(([name]) => REPO_NAME.test(name));
      } catch {
        return [];
      }
    };
    const commits = (await read(SYNCED_FILE)).filter((entry): entry is [string, string] => typeof entry[1] === "string" && COMMIT.test(entry[1]));
    const waiting = (await read(WAITING_FILE)).filter((entry): entry is [string, Waiting] => isWaiting(entry[1])).map(([name, w]) => [name, { from: w.from, seen: w.seen }] as const);
    const owed = owedPages(await git(repoDir, ["cat-file", "blob", `${sha}:${OWED_FILE}`], env).then((text) => JSON.parse(text) as unknown, () => []));
    return { commits: Object.fromEntries(commits), waiting: Object.fromEntries(waiting), owed, at };
  }
}

/**
 * Move the entries of `moved` in the marker `ref` on the remote and keep the others it holds; `waiting` sets, or with null
 * takes out, what waits in a pull request for a repository (left as it is where nothing is said). Never throws for what the
 * remote did: the answer says whether the marker went, and if not whether the remote refused it or was not reached (a marker
 * that cannot be read is not pushed over). An entry a read would leave out is not written. `more.owed` are the pages a
 * crawl is owed from now on (none: owed no more; not said: as they were). Where `ref` is not there yet, it starts from what
 * the marker `more.from` holds (the default branch's, for a branch that was cut from it): a branch's first marker would
 * else say nothing of the repositories this sync did not move, and their next sync would start from the state file.
 */
export async function pushSynced(repoDir: string, ref: string, moved: Record<string, string>, env: NodeJS.ProcessEnv = process.env, waiting: Record<string, Waiting | null> = {}, more: { from?: string; owed?: string[] } = {}): Promise<MarkerPush> {
  const stray = Object.entries(moved).find(([name, sha]) => !REPO_NAME.test(name) || !COMMIT.test(sha)) ?? Object.entries(waiting).flatMap(([name, w]): [string, string][] => (w === null || (REPO_NAME.test(name) && isWaiting(w)) ? [] : [[name, COMMIT.test(w.from) ? w.seen : w.from]]))[0];
  if (stray !== undefined) return no(`${stray[0]}: ${JSON.stringify(stray[1])} is not a commit id`);
  if ((await markerRemote(repoDir, env)) === undefined) return no("the project has no remote");
  const root = await git(repoDir, ["rev-parse", "--show-toplevel"], env);
  const g = (args: string[], extra: NodeJS.ProcessEnv = {}) => git(root, args, { ...env, ...extra });
  const gitDir = resolve(root, await g(["rev-parse", "--git-dir"]));
  // ponytail: read, then push. Two syncs of two repositories that end in the same second can lose one entry, and that
  // repository's next sync then starts one commit early. A push that names the commit it replaces, tried again, is the upgrade.
  let had: Synced | undefined;
  try {
    had = await readSynced(repoDir, ref, env);
  } catch (err) {
    return no((err as Error).message.split("\n")[0] as string);
  }
  // A start that cannot be read is no start: the branch's marker holds what this sync moved.
  if (had === undefined && more.from !== undefined) had = await readSynced(repoDir, more.from, env).catch(() => undefined);
  const owed = owedPages(more.owed ?? had?.owed);
  const seen = { ...had?.commits, ...moved };
  const waits = Object.fromEntries(Object.entries({ ...had?.waiting, ...waiting }).filter((entry): entry is [string, Waiting] => entry[1] !== null));
  const file = join(gitDir, "omniqa-synced.json");
  const scratch = { GIT_INDEX_FILE: join(gitDir, "omniqa-synced-index") };
  try {
    // The files of the marker's one commit: the second only while something waits and the third only while a crawl is owed, so a marker reads as it always did.
    for (const [name, content] of [[SYNCED_FILE, seen], ...(Object.keys(waits).length === 0 ? [] : [[WAITING_FILE, waits]]), ...(owed.length === 0 ? [] : [[OWED_FILE, owed]])] as [string, object][]) {
      await writeFile(file, `${JSON.stringify(content, null, 2)}\n`);
      const blob = await g(["hash-object", "-w", "--no-filters", file]);
      await g(["update-index", "--add", "--cacheinfo", `100644,${blob},${name}`], scratch);
    }
    const tree = await g(["write-tree"], scratch);
    const identity = (await g(["config", "user.email"]).catch(() => "")) === "" ? OMNIQA_IDENTITY : {};
    // A commit without a parent: the marker is what was synced last, not a history of it.
    const sha = await g(["commit-tree", tree, "-m", "omniqa: the last synced commits"], identity);
    // 1: the remote answered and did not take the ref. Anything else: it was not reached.
    const pushed = await gitExit(root, ["push", "-q", "origin", `+${sha}:${ref}`], { ...env, GIT_TERMINAL_PROMPT: "0" }, 3 * SYNCED_TIMEOUT_MS);
    return pushed.code === 0 ? { pushed: true } : no(pushed.reason, pushed.code === 1);
  } finally {
    await rm(file, { force: true });
    await rm(scratch.GIT_INDEX_FILE, { force: true });
  }
}
