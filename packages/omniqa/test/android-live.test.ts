import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeModelServer, fakeProject, runCli, runNotes, shopSite, type FakeModelServer } from "./helpers.ts";

/**
 * The documented run of the chrome-on-android tier: `OMNIQA_ANDROID=1` with an emulator or a device booted and Chrome on it
 * (`adb devices` lists it). Skipped otherwise: the suite stays offline and device-free.
 */
const live = process.env.OMNIQA_ANDROID === "1";
const skip = live ? false : "set OMNIQA_ANDROID=1 with an Android emulator or device booted (adb devices) to run the chrome-on-android tier";

const SPEC = `import { test } from "omniqa/test";

test("a buyer adds the widget to the cart", async ({ page, agent }) => {
  await page.goto("/");
  await agent.do('click "Add to cart"');
  await agent.assert("the cart shows one item");
});
`;

let models: FakeModelServer;
let shop: Awaited<ReturnType<typeof shopSite>>;
let dir: string;
before(async () => {
  if (!live) return;
  models = await fakeModelServer();
  shop = await shopSite();
  dir = await fakeProject(shop.url, models);
  const config = await readFile(join(dir, "omniqa.config.ts"), "utf8");
  await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "desktop" },\n    { name: "android-web", android: {} },'));
  await writeFile(join(dir, "tests", "phone.e2e.ts"), SPEC);
});
after(async () => {
  if (!live) return;
  shop.close();
  await models.close();
});

test("the sample shop served on this machine runs on the phone's Chrome: adb reverses the port, the step records on android-web, the replay is keyless", { skip }, async () => {
  const first = await runCli(["test", "--reporter=list", "--env", "staging", "--project", "android-web", "tests/phone.e2e.ts"], dir, { OPENAI_API_KEY: "fake" });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const noted = (await runNotes(dir)).join("\n");
  assert.match(noted, /^omniqa: recorded step 1 \("click \\"Add to cart\\""\) on android-web: 2 model calls$/m);
  assert.match(noted, /^omniqa: verified step 2 /m);
  const calls = models.calls.length;
  const replay = await runCli(["test", "--reporter=list", "--env", "staging", "--replay", "--project", "android-web", "tests/phone.e2e.ts"], dir, { OPENAI_API_KEY: "fake" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.equal(models.calls.length, calls, "the replay on the phone made no model call");
  const doctor = await runCli(["doctor"], dir, { OPENAI_API_KEY: "fake" });
  assert.match(doctor.stdout, /\nok {2}project android-web: Chrome \S+ on \S+ \(chrome on android tier: /);
});
