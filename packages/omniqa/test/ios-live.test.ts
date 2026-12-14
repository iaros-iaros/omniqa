import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stepKey, type Recording } from "@omniqa/core";
import { fakeModelServer, fakeProject, runCli, shopSite, type FakeModelServer } from "./helpers.ts";

/**
 * The documented run of the ios-safari tier: `OMNIQA_IOS=1` on a Mac with an iPhone simulator booted (`xcrun simctl boot "iPhone 15"`).
 * Skipped otherwise: the suite stays offline and device-free. The run is a keyless replay from a recording written here (the fake
 * executor reads its points off a web page's markers, which Safari's tree does not number the same way), so it proves the fixture,
 * the device engine, agent-device and Safari end to end without a model.
 */
const live = process.env.OMNIQA_IOS === "1";
const skip = live ? false : "set OMNIQA_IOS=1 on a Mac with an iPhone simulator booted to run the ios-safari tier";

const TITLE = "a buyer adds the widget to the cart";
const SPEC = `import { test } from "omniqa/test";

test(${JSON.stringify(TITLE)}, async ({ agent }) => {
  await agent.do('click "Add to cart"');
  await agent.assert("the cart shows one item");
  await agent.do('navigate "/login"');
  await agent.do('fill "Email" with "demo@shop.test"');
  await agent.do('fill "Password" with "demo-password"');
  await agent.do('click "Log in"');
  await agent.assert("the page greets the demo account");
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
  await writeFile(join(dir, "omniqa.config.ts"), config.replace('{ name: "desktop" },', '{ name: "ios-safari", platform: "ios", app: "com.apple.mobilesafari", device: "iPhone 15" },'));
  await writeFile(join(dir, "tests", "phone.e2e.ts"), SPEC);
  const recording: Recording = {
    [TITLE]: {
      [stepKey(0, 'click "Add to cart"')]: { intent: 'click "Add to cart"', actions: [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Add to cart" }] }] },
      [stepKey(1, "the cart shows one item")]: { claim: "the cart shows one item", evidence: "Cart: 1 item" },
      [stepKey(2, 'navigate "/login"')]: { intent: 'navigate "/login"', actions: [{ verb: "navigate", value: "/login" }] },
      // Safari's web fields: agent-device's fill cannot clear them, so the engine taps and types (the label candidate names the field).
      [stepKey(3, 'fill "Email" with "demo@shop.test"')]: { intent: 'fill "Email" with "demo@shop.test"', actions: [{ verb: "fill", value: "demo@shop.test", targets: [{ kind: "label", value: "Email" }] }] },
      [stepKey(4, 'fill "Password" with "demo-password"')]: { intent: 'fill "Password" with "demo-password"', actions: [{ verb: "fill", value: "demo-password", targets: [{ kind: "label", value: "Password" }] }] },
      [stepKey(5, 'click "Log in"')]: { intent: 'click "Log in"', actions: [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Log in" }] }] },
      [stepKey(6, "the page greets the demo account")]: { claim: "the page greets the demo account", evidence: "Logged in as demo@shop.test" },
    },
  };
  await mkdir(join(dir, "tests", "__recordings__"), { recursive: true });
  await writeFile(join(dir, "tests", "__recordings__", "phone.json"), `${JSON.stringify(recording, null, 2)}\n`);
});
after(async () => {
  if (!live) return;
  shop.close();
  await models.close();
});

test("Safari on the simulator opens the sample shop served on this machine; the recorded tap, the login (navigate by path, two web fields filled by a tap and typing, the button) and the asserts replay from Safari's accessibility tree without a model call; doctor names the tier", { skip }, async () => {
  const replay = await runCli(["test", "--reporter=list", "--env", "staging", "--replay", "--project", "ios-safari", "tests/phone.e2e.ts"], dir, { OPENAI_API_KEY: "fake" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /1 passed/);
  assert.equal(models.calls.length, 0, "a keyless replay on Safari");
  const doctor = await runCli(["doctor"], dir, { OPENAI_API_KEY: "fake" });
  assert.match(doctor.stdout, /\nok {2}com\.apple\.mobilesafari installed on iPhone 15 \(ios safari tier: Safari through agent-device, the page as its accessibility tree; no DOM, network or console\) \(project ios-safari\)\n/, doctor.stdout);
});
