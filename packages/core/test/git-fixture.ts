import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Git without the developer's own config (no signing, hooks or default-branch surprises), and none of the CI provider's
 * variables: when the suite itself runs in CI they name the CI's branch and event, not the fixture's. A test that needs one sets it.
 */
export const isolatedEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CI|CI_.+|GITHUB_.+|GITLAB_.+)$/.test(name))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

export function gitIn(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { env: isolatedEnv }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout.trim())));
  });
}

export interface BareRemote {
  /** The bare repository the work tree pushes to. */
  remote: string;
  /** A clone with one commit on main (pushed) and `feature` checked out. */
  work: string;
  git: typeof gitIn;
  env: NodeJS.ProcessEnv;
}

/** A bare remote and a clone of it on branch `feature`, both in a fresh temp dir. */
export async function bareRemote(): Promise<BareRemote> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-git-"));
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  await gitIn(dir, "init", "--bare", "-b", "main", remote);
  await gitIn(dir, "clone", "-q", remote, work);
  await gitIn(work, "config", "user.name", "Tester");
  await gitIn(work, "config", "user.email", "tester@example.test");
  await gitIn(work, "checkout", "-q", "-b", "main");
  await writeFile(join(work, "README.md"), "# demo\n");
  await gitIn(work, "add", "README.md");
  await gitIn(work, "commit", "-q", "-m", "chore: init");
  await gitIn(work, "push", "-q", "-u", "origin", "main");
  await gitIn(work, "checkout", "-q", "-b", "feature");
  return { remote, work, git: gitIn, env: isolatedEnv };
}
