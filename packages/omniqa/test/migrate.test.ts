import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateSource, PLAYWRIGHT_CONFIG, unmigratedSpecs } from "../src/commands/migrate.ts";
import { linkOmniqa, runCli } from "./helpers.ts";

test("migrateSource adds .ts to relative imports that resolve, points type imports at omniqa/test and flags what the runner dropped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-migrate-"));
  await writeFile(join(dir, "_auth.ts"), "");
  await mkdir(join(dir, "util"));
  await writeFile(join(dir, "util", "index.ts"), "");
  await writeFile(join(dir, "setup.ts"), "");
  const source = ['import { apiLogIn } from "./_auth";', 'import { x } from "./util";', 'import { y } from "./missing";', 'import data from "./data.json";', 'import "./setup";', 'const m = await import("./util");', 'import { w } from "./_auth.js";', 'import type { APIRequestContext } from "@playwright/test";', 'import { devices } from "@playwright/test";', "expect.soft(1).toBe(1);", "await expect(page).toHaveScreenshot();", ""];
  const { text, flagged } = migrateSource(source.join("\n"), dir);
  assert.equal(text, ['import { apiLogIn } from "./_auth.ts";', 'import { x } from "./util/index.ts";', 'import { y } from "./missing";', 'import data from "./data.json";', 'import "./setup.ts";', 'const m = await import("./util/index.ts");', 'import { w } from "./_auth.ts";', 'import type { APIRequestContext } from "omniqa/test";', 'import { devices } from "@playwright/test";', "expect.soft(1).toBe(1);", "await expect(page).toHaveScreenshot();", ""].join("\n"));
  assert.deepEqual(flagged, ["10: expect.soft(1).toBe(1);", "11: await expect(page).toHaveScreenshot();"]);
});

test("omniqa migrate rewrites the test files, deletes init's playwright.config.ts and keeps a changed one; doctor names what is left", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-migrate-"));
  await linkOmniqa(dir);
  assert.equal((await runCli(["init", "--yes", "--name", "Old"], dir)).code, 0);
  await writeFile(join(dir, "playwright.config.ts"), PLAYWRIGHT_CONFIG);
  await mkdir(join(dir, "tests", "api"), { recursive: true });
  await writeFile(join(dir, "tests", "api", "_auth.ts"), 'import type { APIRequestContext } from "@playwright/test";\nexport const apiLogIn = (api: APIRequestContext) => api;\n');
  await writeFile(join(dir, "tests", "api", "me.api.ts"), 'import { test, expect } from "omniqa/test";\nimport { apiLogIn } from "./_auth";\n\ntest("me", async ({ api }) => {\n  expect.soft(await apiLogIn(api)).toBeTruthy();\n});\n');
  assert.deepEqual(unmigratedSpecs(dir, "tests"), ["tests/api/me.api.ts"]);
  const before = await runCli(["doctor"], dir);
  assert.match(before.stdout, /^!!  playwright\.config\.ts is no longer read \(omniqa test runs on its own runner\): run omniqa migrate$/m);
  assert.match(before.stdout, /^!!  1 test file imports without a \.ts extension \(tests\/api\/me\.api\.ts\): run omniqa migrate$/m);
  const r = await runCli(["migrate"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "migrated 2 of 2 test files\n  tests/api/_auth.ts: imports updated\n  tests/api/me.api.ts: imports updated\n  tests/api/me.api.ts:5: expect.soft(await apiLogIn(api)).toBeTruthy(); — not available on this runner\n  playwright.config.ts: deleted (omniqa test reads omniqa.config.ts)\n");
  assert.match(await readFile(join(dir, "tests", "api", "me.api.ts"), "utf8"), /from "\.\/_auth\.ts";/);
  assert.match(await readFile(join(dir, "tests", "api", "_auth.ts"), "utf8"), /from "omniqa\/test";/);
  assert.ok(!existsSync(join(dir, "playwright.config.ts")));
  assert.deepEqual(unmigratedSpecs(dir, "tests"), []);
  await writeFile(join(dir, "playwright.config.ts"), "export default {};\n");
  assert.match((await runCli(["migrate"], dir)).stdout, /playwright\.config\.ts: no longer read; it differs from the one omniqa init wrote, so it is kept for you to delete/);
  assert.doesNotMatch((await runCli(["doctor"], dir)).stdout, /imports without a \.ts extension/);
});
