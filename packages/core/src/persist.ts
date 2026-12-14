import type { GitHost } from "./adapters.ts";
import { changedPaths, commitAndPush, currentBranch, remoteBranch, type CommitOptions } from "./git.ts";

/** Lowercase words joined by dashes, at most 60 characters: branch names, file names. */
export function slugify(text: string): string {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).join("-").slice(0, 60).replace(/-+$/, "");
}

export interface PersistOptions {
  repoDir: string;
  /** Files or directories whose changes are committed, relative to repoDir. */
  paths: string[];
  /** First line of the commit message and the pull request title. */
  title: string;
  /** The reviewer verdict or generation summary: the commit body and pull request description. */
  body: string;
  /** The pull request's description when it says more than the commit body (a sync's proposed tests come before its report). Default: `body`. */
  prBody?: string;
  /** Branches that only take pull requests (omniqa.config.ts persist.protectedBranches). */
  protectedBranches: string[];
  /** --scheduled, or a schedule event in CI: always a pull request. */
  scheduled?: boolean;
  /** Needed to open pull requests. */
  host?: GitHost;
  /** The branch under test. Default: what CI says, else the checked-out branch. */
  branch?: string;
  /** How the branch a pull request comes from starts; the time to the second and the commit's short sha end it. Default `omniqa/<slug of the title>`. */
  prPrefix?: string;
  /**
   * One pull request for the branch under test that every run adds to until it is merged, in place of one per run: `branch`
   * is where it comes from, whatever `prPrefix` says. While it is open a run adds to it whatever the rule of the branch under
   * test, since a change that stands on what waits there cannot go around it: a commit on its head, the description `body`
   * makes of the one it has (default: `prBody`), and `title` where one is given.
   */
  collect?: { branch: string; title?: string; body?: (earlier: string) => string };
  /**
   * One pull request for the jobs of one CI run that each push what they changed (a job per group of tests), in place of one
   * per job: `branch` is where it comes from, the same for every job of the run, and `title` what it is called. Only where
   * the branch under test takes a pull request. A job's commit goes on that branch as on any branch the jobs share (in CI a
   * push refused because another job's went first is made again on top of it); the first job opens the request with its
   * own description (`prBody`, else `body`), and each other writes the description `body` makes of the one that is there.
   * ponytail: the description is read and written back, so of two jobs that add in the same moment one's part can be lost;
   * the commits hold them either way. A comment per job if that is seen.
   */
  shared?: { branch: string; title: string; body: (earlier: string) => string };
  /** The files among `paths` the run wrote from the others, written again where the commit is made again on a branch that moved (`commitAndPush`). */
  rewrite?: CommitOptions["rewrite"];
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  log?: (line: string) => void;
}

/** `added`: the pull request was open already, and this run added to it. */
export type PersistResult = { kind: "nothing" } | { kind: "commit"; branch: string; sha: string } | { kind: "pull-request"; branch: string; base: string; sha: string; url: string; added?: true };

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/** Decision 7: commit changed recordings and tests on the branch under test and push; open a pull request instead when that branch is protected or the run is scheduled. */
export async function persist(o: PersistOptions): Promise<PersistResult> {
  const env = o.env ?? process.env;
  const log = o.log ?? (() => undefined);
  if ((await changedPaths(o.repoDir, o.paths)).length === 0) return { kind: "nothing" };
  const branch = o.branch ?? (await currentBranch(o.repoDir, env));
  if (branch === undefined) throw new Error("cannot tell the branch under test: HEAD is detached and no CI variable names a branch; check one out (git switch <branch>) and run again");
  const message = `${o.title}\n\n${o.body}`;
  const rewrite = o.rewrite === undefined ? {} : { rewrite: o.rewrite };
  // The request that collects this branch's runs: where it is open, this run adds to it. A branch it left behind (merged,
  // closed) is where the next one starts over.
  const collect = o.collect;
  const left = collect === undefined || o.host === undefined ? undefined : await remoteBranch(o.repoDir, collect.branch, env);
  const requested = o.scheduled === true || o.protectedBranches.includes(branch);
  // A host that cannot be asked (no token) stops a run that needs a pull request. One that commits on its branch asked no host
  // before, and goes on as if none were open: it could not add to one either.
  const open = collect === undefined || o.host === undefined || left === undefined ? undefined : await o.host.findPullRequest({ repoDir: o.repoDir, branch: collect.branch }).catch((e: Error) => {
    if (requested) throw e;
    log(`an open pull request from ${collect.branch} could not be looked for (${e.message}): committing on ${branch}`);
    return undefined;
  });
  if (collect !== undefined && o.host !== undefined && left !== undefined && open !== undefined) {
    const sha = await commitAndPush({ repoDir: o.repoDir, branch: collect.branch, paths: o.paths, message, env, onto: left, ...rewrite }).catch((e: Error) => {
      if (e.message === "nothing to commit") return undefined;
      throw e;
    });
    if (sha === undefined) return { kind: "nothing" };
    await o.host.updatePullRequest({ url: open.url, body: collect.body?.(open.body) ?? o.prBody ?? o.body, ...(collect.title === undefined ? {} : { title: collect.title }) }).catch((e: Error) => {
      throw new Error(`${e.message}; the changes are pushed on ${collect.branch}`);
    });
    log(`added ${sha.slice(0, 7)} to ${open.url} (${collect.branch} into ${branch})`);
    return { kind: "pull-request", branch: collect.branch, base: branch, sha, url: open.url, added: true };
  }
  if (!requested) {
    const sha = await commitAndPush({ repoDir: o.repoDir, branch, paths: o.paths, message, env, ...rewrite });
    log(`committed ${sha.slice(0, 7)} on ${branch}`);
    return { kind: "commit", branch, sha };
  }
  if (o.host === undefined) throw new Error("opening a pull request needs a git host: add gitHosts.github or gitHosts.gitlab to omniqa.config.ts");
  if (o.shared !== undefined) {
    const { host, shared } = o;
    const sha = await commitAndPush({ repoDir: o.repoDir, branch: shared.branch, paths: o.paths, message, env, ...rewrite });
    const waits = (e: Error): never => {
      throw new Error(`${e.message}; the changes are pushed on ${shared.branch}`);
    };
    const add = async (there: { url: string; body: string }): Promise<PersistResult> => {
      await host.updatePullRequest({ url: there.url, body: shared.body(there.body) }).catch(waits);
      log(`added ${sha.slice(0, 7)} to ${there.url} (${shared.branch} into ${branch})`);
      return { kind: "pull-request", branch: shared.branch, base: branch, sha, url: there.url, added: true };
    };
    const found = await host.findPullRequest({ repoDir: o.repoDir, branch: shared.branch }).catch(waits);
    if (found !== undefined) return add(found);
    const pr = await host.openPullRequest({ repoDir: o.repoDir, branch: shared.branch, base: branch, title: shared.title, body: o.prBody ?? o.body }).catch((e: Error) => e);
    if (pr instanceof Error) {
      // Refused: where another job of the run opened it since this one looked, this one adds to that.
      const meanwhile = await host.findPullRequest({ repoDir: o.repoDir, branch: shared.branch }).catch(() => undefined);
      return meanwhile === undefined ? waits(pr) : add(meanwhile);
    }
    log(`opened ${pr.url} from ${shared.branch} into ${branch}`);
    return { kind: "pull-request", branch: shared.branch, base: branch, sha, url: pr.url };
  }
  // Two runs in one minute (two syncs, two CI jobs) would otherwise push the same branch, the second rejected as non-fast-forward.
  const at = stamp((o.now ?? (() => new Date()))());
  const named = (sha: string) => collect?.branch ?? `${o.prPrefix ?? `omniqa/${slugify(o.title)}`}-${at}-${sha.slice(0, 7)}`;
  const sha = await commitAndPush({ repoDir: o.repoDir, branch: named, paths: o.paths, message, env, ...(left === undefined ? {} : { lease: left }), ...rewrite });
  const prBranch = named(sha);
  // The branch is on the remote by now, so a refused pull request loses nothing: the message says where the changes wait.
  const pr = await o.host.openPullRequest({ repoDir: o.repoDir, branch: prBranch, base: branch, title: o.title, body: o.prBody ?? o.body }).catch((e: Error) => {
    throw new Error(`${e.message}; the changes are pushed on ${prBranch}`);
  });
  log(`opened ${pr.url} from ${prBranch} into ${branch}`);
  return { kind: "pull-request", branch: prBranch, base: branch, sha, url: pr.url };
}
