// bun run test (bun scripts/test-tmpdir.mjs <paths>): bun test on those paths with a temp folder of the run's own as its
// TMPDIR, so what the test files, the code they run and the CLIs and browsers they start make in tmpdir() lands in it,
// and the folder goes when the run ends. The run keeps the machine's time zone (bun test alone runs in UTC, and the CLIs
// the tests start would not) and reads no .env file.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "omniqa-test-"));
const env = { ...process.env, TMPDIR: dir, TZ: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
// The test files side by side, each worker a process of its own, and a core left to the browsers they start.
const workers = Math.max(1, availableParallelism() - 1);
const run = spawn(process.execPath, ["--no-env-file", "test", `--parallel=${workers}`, "--timeout", "120000", ...process.argv.slice(2)], { stdio: "inherit", env });
// Ctrl-C reaches the tests as well: this process waits for them, then removes the folder.
process.on("SIGINT", () => undefined);
process.on("SIGTERM", () => run.kill());
// ponytail: a run ended by SIGKILL, SIGHUP or a crash leaves its one folder behind, and so does a run whose folder cannot
// be removed; sweep old omniqa-test-* folders here if they add up.
run.on("close", (code) => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    // A line, never the run's result: a run that passed still exits 0.
    console.error(`test-tmpdir: the run's temp folder is left at ${dir}: ${error.message}`);
  }
  process.exit(code ?? 1);
});
