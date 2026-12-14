import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const setup = fileURLToPath(new URL("../../../scripts/test-tmpdir.mjs", import.meta.url));

test("bun run test (scripts/test-tmpdir.mjs) gives the run a temp folder of its own and removes it when the run ends; the run keeps the machine's time zone and reads no .env file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-tmpdir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "makes.test.mjs"), [
    `import { test } from "node:test";`,
    `import { mkdtempSync } from "node:fs";`,
    `import { tmpdir } from "node:os";`,
    `import { join } from "node:path";`,
    `test("makes a temp folder", () => console.log("made " + mkdtempSync(join(tmpdir(), "leftover-")) + " zone " + Intl.DateTimeFormat().resolvedOptions().timeZone + " key " + process.env.OMNIQA_STRAY_KEY));`,
  ].join("\n"));
  // A developer's .env beside the repository's bunfig.toml, which tells Bun to leave it alone.
  await writeFile(join(dir, ".env"), "OMNIQA_STRAY_KEY=a-developer's-key\n");
  await copyFile(fileURLToPath(new URL("../../../bunfig.toml", import.meta.url)), join(dir, "bunfig.toml"));
  const env = { ...process.env, TMPDIR: dir };
  delete env.TZ;
  // The machine's zone, as a program outside bun test has it.
  const zone = execFileSync(process.execPath, ["-e", "console.log(Intl.DateTimeFormat().resolvedOptions().timeZone)"], { env, encoding: "utf8" }).trim();
  const out = execFileSync(process.execPath, [setup, "./makes.test.mjs"], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const [, made = "", ranIn, key] = /made (\S+) zone (\S+) key (\S+)/.exec(out) ?? [];
  assert.ok(made.startsWith(join(dir, "omniqa-test-")), out);
  assert.equal(existsSync(made), false);
  assert.deepEqual([ranIn, key], [zone, "undefined"]);
  assert.deepEqual((await readdir(dir)).toSorted(), [".env", "bunfig.toml", "makes.test.mjs"]);
});

test("a temp folder the run cannot remove is one line on stderr, and the run that passed still exits 0", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-tmpdir-"));
  // The folder the nested test locked is opened again first: as it is, nothing can be taken out of it.
  t.after(async () => {
    for (const name of await readdir(dir)) await chmod(join(dir, name, "locked"), 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "locks.test.mjs"), [
    `import { test } from "node:test";`,
    `import { chmodSync, mkdirSync, writeFileSync } from "node:fs";`,
    `import { tmpdir } from "node:os";`,
    `import { join } from "node:path";`,
    `test("leaves a folder nothing can be taken out of", () => {`,
    `  const locked = join(tmpdir(), "locked");`,
    `  mkdirSync(locked);`,
    `  writeFileSync(join(locked, "held"), "");`,
    `  chmodSync(locked, 0o555);`,
    `});`,
  ].join("\n"));
  const run = spawnSync(process.execPath, [setup, "./locks.test.mjs"], { cwd: dir, env: { ...process.env, TMPDIR: dir }, encoding: "utf8", timeout: 60_000 });
  const [left] = (await readdir(dir)).filter((name) => name.startsWith("omniqa-test-"));
  assert.ok(left, "the run's folder is still there");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.stderr.split("\n").filter((line) => line.includes(join(dir, left))).length, 1, run.stderr);
});
