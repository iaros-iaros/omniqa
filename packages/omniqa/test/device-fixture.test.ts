import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeModelServer, fakeProject, pkgDir, runCli, runNotes, type FakeModelServer } from "./helpers.ts";

let models: FakeModelServer;
let dir: string;
const FAKE = join(pkgDir, "..", "device", "test", "fake-client.ts");

const SPEC = `import { test, expect } from "omniqa/test";
import { fakeContacts } from ${JSON.stringify(FAKE)};

test.use({ deviceClient: fakeContacts({ renamed: process.env.RENAMED === "1" }) });

test("adds a contact", async ({ agent }) => {
  await agent.do('click "Add"');
  await agent.do('fill "First name" with "Ada"');
  await agent.do('fill "Last name" with "Lovelace"');
  await agent.do('click "Done"');
  await agent.assert("the contact Ada Lovelace is shown");
});

test("fails on purpose", async ({ agent }) => {
  test.skip(process.env.FAIL !== "1");
  await agent.do('click "Add"');
  expect(1).toBe(2);
});
`;

before(async () => {
  models = await fakeModelServer();
  dir = await fakeProject("https://unused.test", models);
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "ios", platform: "ios", app: "com.apple.MobileAddressBook" },'));
  await writeFile(join(dir, "tests", "contacts.e2e.ts"), SPEC);
});
after(async () => {
  await models.close();
});

// A device test launches no browser: with the pinned Chrome out of reach, a launch would fail the run.
const run = (env: NodeJS.ProcessEnv = {}) => runCli(["test", "--project", "ios", "--reporter=list", "--allow-explore", "staging"], dir, { OMNIQA_BROWSERS_PATH: "/nonexistent", ...env });

test("a device project runs the agent over the device engine: first run records by what a user sees of each element, the replay is keyless, a rename heals", async () => {
  const first = await run();
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const noted = (await runNotes(dir)).join("\n");
  assert.match(noted, /^omniqa: recorded step 1 \("click \\"Add\\""\) on ios: 2 model calls$/m);
  assert.match(noted, /^omniqa: verified step 5 .* on ios/m);
  assert.match(first.stdout, /\n {9}recorded {2}steps 1 [\d, andto]+\n/, "the steps that were recorded, in one line under the test");
  const recording = JSON.parse(await readFile(join(dir, "tests", "__recordings__", "contacts.json"), "utf8")) as Record<string, Record<string, { actions?: unknown; projects?: Record<string, { targets?: unknown; seen?: unknown }[]> }>>;
  const steps = Object.values(recording["adds a contact"]!);
  assert.equal(steps[0]?.actions, undefined, "a first run on a non-default project writes only its layer");
  assert.deepEqual([steps[0]?.projects?.ios?.[0]?.seen, steps[0]?.projects?.ios?.[0]?.targets], [{ role: "button", name: "Add", after: "button Lists", before: "text Contacts" }, undefined]);
  const calls = models.calls.length;
  assert.ok(calls >= 9, `${calls} model calls`);

  const replay = await run({ OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.equal(models.calls.length, calls, "zero model calls on replay");
  assert.deepEqual(await runNotes(dir), [], "a replay notes nothing");

  const healed = await run({ RENAMED: "1" });
  assert.equal(healed.code, 0, healed.stdout + healed.stderr);
  assert.match(healed.stdout, /\n {9}healed {2}step 1 on ios after 2 model calls \(test rot: same flow, new label\)\n/);
});

test("a failing test on a device project leaves a screenshot in test-results", async () => {
  const r = await run({ FAIL: "1" });
  assert.equal(r.code, 1, r.stdout);
  const results = join(dir, "test-results");
  const dirs = (await readdir(results)).filter((d) => /fails-on-purpose/.test(d));
  assert.equal(dirs.length, 1, `one result directory for the failing test: ${dirs.join(", ")}`);
  assert.ok(existsSync(join(results, dirs[0]!, "screenshot.png")), "screenshot.png written by the device fixture");
});
