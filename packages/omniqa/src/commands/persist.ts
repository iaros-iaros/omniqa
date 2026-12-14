import { join } from "node:path";
import { stderr, stdout } from "node:process";
import { changedPaths, git, hasRemote, isScheduled, loadConfig, parseRemote, persist, remoteUrl, type GitHost, type OmniqaConfig, type PersistOptions, type PersistResult } from "@omniqa/core";
import { createGitHub } from "@omniqa/github";
import { createGitLab, gitlabUrl } from "@omniqa/gitlab";

export interface PersistChangesOptions {
  cwd: string;
  /** Files or directories whose changes are candidates, relative to cwd or absolute. */
  paths: string[];
  /** Keep only these of the changed files (paths relative to the repository root). Default: all. */
  only?: (path: string) => boolean;
  /** The change that is worth a commit: with none of the kept files matching, nothing is committed and the rest waits for one that does. Default: any. */
  needs?: (path: string) => boolean;
  /** Commit subject and pull request title, from the files that will be committed. */
  title: (files: string[]) => string;
  body: string;
  /** The pull request's description when it says more than the commit body. Default: `body`. */
  prBody?: string;
  scheduled: boolean;
  env: NodeJS.ProcessEnv;
  /** How the branch a pull request comes from starts (default: from the title); the time and the commit end it. */
  prPrefix?: string;
  /** One pull request for the branch under test that every run adds to until it is merged (core's `persist`). */
  collect?: { branch: string; title?: string; body?: (earlier: string) => string };
  /** One pull request for the jobs of one CI run that each push what they changed (core's `persist`). */
  shared?: PersistOptions["shared"];
  /** The kept files the run wrote from the others (by their path in the repository), and what writes them again where the commit is made again on a branch that moved (core's `commitAndPush`). */
  rewrite?: PersistOptions["rewrite"];
  /** Where the lines go (default: stdout, errors on stderr). */
  out?: (line: string) => void;
}

/**
 * The git host behind the origin remote, else the one configured; undefined when there is neither. A GitLab job's remote is
 * on GitLab whatever its host is called, and a GitLab the config gives no address (`gitHosts.gitlab.url`) is the one the
 * remote is on (`gitlabUrl`).
 */
export async function selectGitHost(config: OmniqaConfig, cwd: string, env: NodeJS.ProcessEnv): Promise<GitHost | undefined> {
  const remote = (await remoteUrl(cwd)) ?? "";
  const host = parseRemote(remote)?.host ?? "";
  const { github, gitlab } = config.gitHosts;
  if (host.includes("github") || (github !== undefined && gitlab === undefined)) return createGitHub(github ?? {}, env);
  if (!host.includes("gitlab") && gitlab === undefined && env.GITLAB_CI !== "true") return undefined;
  const given = { ...(gitlab as Record<string, unknown> | undefined) };
  return createGitLab({ ...given, url: given.url ?? gitlabUrl(env, remote) }, env);
}

/** Commit, or open a pull request for, what changed under `paths`; one line says what happened. The exit code and the result, or the error's message. */
export async function persistOutcome(o: PersistChangesOptions): Promise<{ code: number; result?: PersistResult; error?: string }> {
  const out = o.out ?? ((line: string) => stdout.write(`${line}\n`));
  const err = o.out ?? ((line: string) => stderr.write(`${line}\n`));
  try {
    if ((await git(o.cwd, ["rev-parse", "--is-inside-work-tree"]).catch(() => "false")) !== "true") {
      err("omniqa persist: not a git repository; nothing persisted");
      return { code: 0 };
    }
    // A repository omniqa init made, before its first commit: there is no HEAD to commit on top of.
    if ((await git(o.cwd, ["rev-parse", "--verify", "-q", "HEAD"]).catch(() => "")) === "") {
      err("omniqa persist: no commit yet (commit the project first); nothing persisted");
      return { code: 0 };
    }
    const root = await git(o.cwd, ["rev-parse", "--show-toplevel"]);
    const files = (await changedPaths(o.cwd, o.paths)).filter(o.only ?? (() => true)).map((p) => join(root, p));
    if (files.length === 0 || (o.needs !== undefined && !files.some(o.needs))) {
      out("omniqa persist: nothing to commit");
      return { code: 0, result: { kind: "nothing" } };
    }
    // A repository without a remote (omniqa init's, before its first push): there is nowhere to push a commit to and
    // nothing to open a pull request on. That is no failure of the run: what changed stays in the work tree.
    if (!(await hasRemote(o.cwd, o.env))) {
      err("omniqa persist: no remote yet (git remote add origin <url>, then git push); nothing persisted: what changed is in the work tree");
      return { code: 0 };
    }
    const config = await loadConfig(o.cwd);
    const result = await persist({
      repoDir: o.cwd,
      paths: files,
      title: o.title(files),
      body: o.body,
      ...(o.prBody === undefined ? {} : { prBody: o.prBody }),
      protectedBranches: config.persist.protectedBranches,
      scheduled: o.scheduled || isScheduled(o.env),
      host: await selectGitHost(config, o.cwd, o.env),
      env: o.env,
      ...(o.prPrefix === undefined ? {} : { prPrefix: o.prPrefix }),
      ...(o.collect === undefined ? {} : { collect: o.collect }),
      ...(o.shared === undefined ? {} : { shared: o.shared }),
      ...(o.rewrite === undefined ? {} : { rewrite: o.rewrite }),
    });
    if (result.kind === "commit") out(`omniqa persist: committed ${result.sha.slice(0, 7)} on ${result.branch}`);
    else if (result.kind === "pull-request") out(result.added === true ? `omniqa persist: added ${result.sha.slice(0, 7)} to ${result.url} (from ${result.branch} into ${result.base})` : `omniqa persist: opened ${result.url} from ${result.branch} into ${result.base}`);
    else out("omniqa persist: nothing to commit");
    return { code: 0, result };
  } catch (e) {
    // A GitLab job's push signs in with GITLAB_TOKEN (the CI files' helper answers it). Without it GitLab says "Access
    // denied", which reads as a wrong token where the token is right and only did not reach the job.
    const unset = o.env.GITLAB_CI === "true" && !o.env.GITLAB_TOKEN && (e as Error).message.startsWith("git push failed");
    const error = `${(e as Error).message}${unset ? "; GITLAB_TOKEN is not set in this job (Settings → CI/CD → Variables): a variable marked Protected reaches only the pipelines of protected branches and tags" : ""}`;
    err(`omniqa persist: ${error}`);
    return { code: 1, error };
  }
}

/** Commit, or open a pull request for, what changed under `paths`; prints one line. Resolves to an exit code. */
export const persistChanges = async (o: PersistChangesOptions): Promise<number> => (await persistOutcome(o)).code;
