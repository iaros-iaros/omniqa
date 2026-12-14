import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistOutcome } from "../src/commands/persist.ts";
import { gitIn } from "./helpers.ts";

test("persistence skips a folder that is no repository, a repository with no commit yet (what omniqa init makes) and one without a remote, each with one line and exit 0", async () => {
  const run = async (cwd: string) => {
    const lines: string[] = [];
    await writeFile(join(cwd, "plan.md"), "# plan\n");
    const r = await persistOutcome({ cwd, paths: ["plan.md"], title: () => "test: plan", body: "", scheduled: false, env: {}, out: (l) => lines.push(l) });
    return { code: r.code, lines };
  };
  const plain = await mkdtemp(join(tmpdir(), "omniqa-persist-"));
  assert.deepEqual(await run(plain), { code: 0, lines: ["omniqa persist: not a git repository; nothing persisted"] });
  const unborn = await mkdtemp(join(tmpdir(), "omniqa-persist-"));
  await gitIn(unborn, "init", "-q", "-b", "main");
  assert.deepEqual(await run(unborn), { code: 0, lines: ["omniqa persist: no commit yet (commit the project first); nothing persisted"] });
  // And a repository without a remote: a commit it could push nowhere, or (on main, a protected branch) a pull request it
  // had nowhere to open, exited 1 over green tests. What changed stays in the work tree.
  await gitIn(unborn, "config", "user.name", "T");
  await gitIn(unborn, "config", "user.email", "t@t.test");
  await writeFile(join(unborn, "README.md"), "# demo\n");
  await gitIn(unborn, "add", "README.md");
  await gitIn(unborn, "commit", "-q", "-m", "init");
  assert.deepEqual(await run(unborn), { code: 0, lines: ["omniqa persist: no remote yet (git remote add origin <url>, then git push); nothing persisted: what changed is in the work tree"] });
  assert.deepEqual([await gitIn(unborn, "log", "-1", "--format=%s"), await gitIn(unborn, "status", "--porcelain")], ["init", "?? plan.md"]);
});
