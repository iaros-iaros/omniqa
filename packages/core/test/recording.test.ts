import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appearedText, describeAction, describeEvidence, fingerprintHolds, gapped, gapPattern, matchesAround, mergeRecordings, openRecording, readAppeared, recordingPath, stepKey, type Action, type DoEntry } from "../src/recording.ts";

test("stepKey is the step index plus a stable short hash of the English", () => {
  const key = stepKey(0, "add to cart");
  assert.match(key, /^0:[0-9a-f]{8}$/);
  assert.equal(key, stepKey(0, "add to cart"));
  assert.notEqual(key, stepKey(0, "add to basket"));
  assert.notEqual(key, stepKey(1, "add to cart"));
});

test("fingerprintHolds compares tag, normalized text and recorded attrs", () => {
  const recorded = { tag: "button", text: "Add to cart", attrs: { type: "submit" } };
  assert.ok(fingerprintHolds(recorded, { tag: "button", text: " Add  to\ncart ", attrs: { type: "submit", name: "x" } }));
  assert.ok(!fingerprintHolds(recorded, { tag: "button", text: "Add to basket", attrs: { type: "submit" } }));
  assert.ok(!fingerprintHolds(recorded, { tag: "a", text: "Add to cart", attrs: { type: "submit" } }));
  assert.ok(!fingerprintHolds(recorded, { tag: "button", text: "Add to cart", attrs: { type: "button" } }));
  assert.ok(!fingerprintHolds(recorded, { tag: "button", text: "Add to cart" }));
  assert.ok(fingerprintHolds({ tag: "a", text: "Home" }, { tag: "a", text: "Home", attrs: { href: "/" } }));
});

test("a recorded text with a gap matches whatever stands there: an account value taken out of a button's or a link's words is no reason to miss the element", () => {
  assert.equal(matchesAround("Sign out [redacted]", "Sign out demo@shop.test"), true);
  assert.equal(matchesAround("Sign out [redacted]", "Sign out other@shop.test"), true, "another account's address stands there as well");
  assert.equal(matchesAround("Sign out [redacted]", "Sign out"), false, "a gap stands for something");
  assert.equal(matchesAround("Sign out [redacted]", "Sign in demo@shop.test"), false);
  assert.equal(matchesAround("[redacted] (you)", "demo@shop.test (you)"), true);
  assert.equal(matchesAround("Hello [redacted], order [redacted]", "Hello Ann, order 7"), true);
  assert.equal(matchesAround("Price (USD)? [redacted]", "Price (USD)? 5"), true, "what a pattern would read as its own is text");
  assert.equal(matchesAround("Price (USD)? [redacted]", "Price USD 5"), false);
  // Without a gap, as it always was: the same text.
  assert.deepEqual([matchesAround("Add to cart", "Add to cart"), matchesAround("Add to cart", "Add to cart now"), matchesAround("", "")], [true, false, true]);
  // What a locator is given for it: the whole text, the gap as anything; nothing for a text without one.
  assert.equal(gapPattern("Add to cart"), undefined);
  const pattern = gapPattern("Sign out [redacted]") as RegExp;
  assert.deepEqual([pattern.test("Sign out demo@shop.test"), pattern.test("Please Sign out demo@shop.test"), pattern.test("Sign out ")], [true, false, false]);
  // The fingerprint's text and attributes are compared the same way.
  const kept = { tag: "a", text: "Sign out [redacted]", attrs: { name: "user-[redacted]" } };
  assert.ok(fingerprintHolds(kept, { tag: "a", text: " Sign out  demo@shop.test", attrs: { name: "user-demo@shop.test" } }));
  assert.ok(!fingerprintHolds(kept, { tag: "a", text: "Sign out demo@shop.test", attrs: { name: "guest" } }));
  assert.ok(!fingerprintHolds(kept, { tag: "a", text: "Settings", attrs: { name: "user-demo@shop.test" } }));
});

test("an action is kept with a gap where an account value stood in its element's words: a role's name, a label, a placeholder, a text and the fingerprint; a candidate by test id or css path that held one is left out, and so is one that is nothing but the gap", () => {
  const redact = (text: string) => text.split("demo@shop.test").join("[redacted]");
  const action: Action = {
    verb: "fill",
    targets: [{ kind: "testid", value: "out-demo@shop.test" }, { kind: "role", role: "link", name: "Sign out demo@shop.test" }, { kind: "label", value: "Note for demo@shop.test" }, { kind: "placeholder", value: "demo@shop.test" }, { kind: "text", value: "Sign out demo@shop.test" }, { kind: "css", value: 'a[title="demo@shop.test"]' }, { kind: "css", value: "nav > a" }],
    fingerprint: { tag: "a", text: "Sign out demo@shop.test", attrs: { name: "demo@shop.test", type: "text" } },
    value: "demo@shop.test",
    frame: ["iframe#account"],
  };
  assert.deepEqual(gapped(action, redact), {
    verb: "fill",
    targets: [{ kind: "role", role: "link", name: "Sign out [redacted]" }, { kind: "label", value: "Note for [redacted]" }, { kind: "text", value: "Sign out [redacted]" }, { kind: "css", value: "nav > a" }],
    fingerprint: { tag: "a", text: "Sign out [redacted]", attrs: { name: "[redacted]", type: "text" } },
    // What a step types is the step's own, and typed again as it was.
    value: "demo@shop.test",
    frame: ["iframe#account"],
  });
  // An action that holds no such value is kept as it is, and one without an element has nothing to keep so.
  const plain: Action = { verb: "click", targets: [{ kind: "role", role: "button", name: "Add to cart" }], fingerprint: { tag: "button", text: "Add to cart" } };
  assert.deepEqual(gapped(plain, redact), plain);
  assert.deepEqual(gapped({ verb: "navigate", value: "/account" }, redact), { verb: "navigate", value: "/account" });
});

test("describeAction renders verb, first target and value", () => {
  const click: Action = { verb: "click", targets: [{ kind: "role", role: "button", name: "Add to cart" }, { kind: "css", value: "body > button" }], fingerprint: { tag: "button", text: "Add to cart" } };
  assert.equal(describeAction(click), 'click role button "Add to cart"');
  assert.equal(describeAction({ verb: "fill", targets: [{ kind: "label", value: "Email" }], value: "a@b.c" }), 'fill label "Email" = "a@b.c"');
  assert.equal(describeAction({ verb: "click", targets: [{ kind: "testid", value: "add" }] }), 'click testid "add"');
  assert.equal(describeAction({ verb: "navigate", value: "https://x" }), 'navigate = "https://x"');
  assert.equal(describeAction({ verb: "wait" }), "wait");
  assert.equal(describeAction({ verb: "click", targets: [] }), "click (no targets)");
});

test("what appeared is kept as one line of evidence and read back exactly, whatever stands in the names of its kinds", () => {
  const reply = { count: 1, kind: 'div[data-class="message-left"]', gone: ['div[data-class="typing"]', "span.dots"] };
  assert.equal(appearedText(reply), 'appeared: 1 × div[data-class="message-left"]; gone: div[data-class="typing"], span.dots');
  assert.equal(appearedText({ count: 12, kind: "img", gone: [] }), "appeared: 12 × img", "nothing left: nothing is said of it");
  // An attribute's value is quoted as JSON quotes a string and a class name escaped as CSS escapes it: neither ends its kind early.
  const odd = [...['say "hi", [now]', "a; gone: b, c", "back\\slash\\", "two\nlines", "2 × div"].map((id) => `li[data-testid=${JSON.stringify(id)}]`), 'p[role="note"].md\\:flex.before\\:content-\\[\\"\\,\\;\\"\\]', "x-card", "img"];
  for (const kind of odd) for (const gone of [[], [kind], odd.toReversed()]) for (const before of [{}, { before: 12 }]) assert.deepEqual(readAppeared(appearedText({ count: 3, kind, ...before, gone })), { count: 3, kind, ...before, gone });
  // Anything else is words the page showed.
  for (const words of ["Cart: 1 item", "appeared: a new message", "appeared: 1 × ", "appeared: 0 × div", "appeared: 1 × div; gone: ", "appeared: 1 × div, span", "appeared: 1 × div two", 'appeared: 1 × div[data-testid="a]', " appeared: 1 × div", "appeared: 1 × div\n", "appeared: 1 × div, 0 before", "appeared: 1 × div, before", "appeared: 1 × div, 1 before, 2 before", "appeared: 1 × div; gone: i, 1 before"]) assert.equal(readAppeared(words), undefined, JSON.stringify(words));
});

test("what appeared says how many blocks of its kind the page had before, where it had any; evidence written before that was kept reads as it did", () => {
  const reply = { count: 1, kind: "div.message", gone: ["div.typing", "i.dot"] };
  assert.equal(appearedText({ ...reply, before: 1 }), "appeared: 1 × div.message, 1 before; gone: div.typing, i.dot");
  assert.equal(appearedText({ count: 2, kind: "img", before: 40, gone: [] }), "appeared: 2 × img, 40 before");
  assert.equal(appearedText({ ...reply, before: 0 }), "appeared: 1 × div.message; gone: div.typing, i.dot", "none before: nothing is said of it");
  assert.deepEqual(readAppeared("appeared: 1 × div.message, 1 before; gone: div.typing, i.dot"), { ...reply, before: 1 });
  assert.deepEqual(readAppeared("appeared: 1 × div.message; gone: div.typing, i.dot"), reply);
  assert.equal(describeEvidence("appeared: 1 × div.message, 1 before"), "appeared: 1 × div.message, 1 before");
});

test("an assert's evidence is printed as a person reads it: the page's words in quotes, what appeared as it is", () => {
  assert.equal(describeEvidence('Total: "80"'), '"Total: \\"80\\""');
  assert.equal(describeEvidence('appeared: 1 × div[data-testid="reply"]'), 'appeared: 1 × div[data-testid="reply"]');
});

test("recordingPath mirrors the test file under __recordings__ without its extension", () => {
  assert.equal(recordingPath("/p/tests", "/p/tests/checkout.e2e.ts"), "/p/tests/__recordings__/checkout.json");
  assert.equal(recordingPath("/p/tests", "/p/tests/auth/login.e2e.ts"), "/p/tests/__recordings__/auth/login.json");
  assert.equal(recordingPath("/p/tests", "/p/tests/smoke.spec.js"), "/p/tests/__recordings__/smoke.json");
});

test("openRecording reads, writes pretty JSON and merges concurrent writers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-rec-"));
  const file = join(dir, "nested", "checkout.json");
  const a = await openRecording(file);
  assert.equal(a.get("buyer can check out", "0:abc"), undefined);
  const b = await openRecording(file);
  await a.set("buyer can check out", "0:abc", { intent: "add", actions: [{ verb: "click", targets: [{ kind: "text", value: "Add" }] }] });
  await b.set("buyer can check out", "1:def", { claim: "cart has one item", evidence: "1 item" });
  const written = JSON.parse(await readFile(file, "utf8")) as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(written["buyer can check out"]!), ["0:abc", "1:def"]);
  assert.match(await readFile(file, "utf8"), /\n  "buyer can check out": \{\n/);
  const c = await openRecording(file);
  assert.deepEqual(c.get("buyer can check out", "1:def"), { claim: "cart has one item", evidence: "1 item" });
  assert.deepEqual(a.get("buyer can check out", "0:abc"), { intent: "add", actions: [{ verb: "click", targets: [{ kind: "text", value: "Add" }] }] });
});

const click = (name: string): Action => ({ verb: "click", targets: [{ kind: "text", value: name }], fingerprint: { tag: "button", text: name } });
const OLD_SIDECAR = { t: { "0:abc": { intent: "add", actions: [click("Add")] }, "1:def": { claim: "one item", evidence: "1 item" } } };

async function sidecar(data: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-rec-"));
  const file = join(dir, "t.json");
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
  return file;
}
const read = async (file: string) => JSON.parse(await readFile(file, "utf8")) as Record<string, Record<string, Record<string, unknown>>>;

/** A test's steps in a recording file, and the file as OmniQA writes it. */
const step = (text: string) => ({ "0:aaaaaaaa": { intent: text, actions: [] } });
const fileOf = (tests: Record<string, unknown>): string => `${JSON.stringify(tests, null, 2)}\n`;

test("mergeRecordings puts two runs' changes of one recording file together: the other run's file with every test this run changed, recorded or dropped since both started", () => {
  const base = fileOf({ "a-1: signs in": step("a-1"), "b-1: pays": step("b-1"), "a-3: gone": step("a-3") });
  const theirs = fileOf({ "a-1: signs in": step("a-1"), "b-1: pays": step("b-1, healed there"), "a-3: gone": step("a-3"), "b-2: new there": step("b-2") });
  const ours = fileOf({ "a-1: signs in": step("a-1, healed here"), "b-1: pays": step("b-1"), "a-2: new here": step("a-2") });
  assert.equal(
    mergeRecordings(base, theirs, ours),
    fileOf({ "a-1: signs in": step("a-1, healed here"), "b-1: pays": step("b-1, healed there"), "b-2: new there": step("b-2"), "a-2: new here": step("a-2") }),
    "the other run's tests as it left them, this run's as it left them: a test is one run's",
  );
  assert.equal(mergeRecordings(undefined, fileOf({ "b-1: pays": step("b-1") }), fileOf({ "a-1: signs in": step("a-1") })), fileOf({ "b-1: pays": step("b-1"), "a-1: signs in": step("a-1") }), "a file both runs made");
  assert.equal(mergeRecordings(base, undefined, ours), fileOf({ "a-1: signs in": step("a-1, healed here"), "a-2: new here": step("a-2") }), "a file the other run removed keeps what this run changed");
  assert.equal(mergeRecordings(fileOf({}), '{ "__proto__": { "0:aaaaaaaa": { "intent": "theirs", "actions": [] } } }', fileOf({ constructor: step("ours") })), '{\n  "__proto__": {\n    "0:aaaaaaaa": {\n      "intent": "theirs",\n      "actions": []\n    }\n  },\n  "constructor": {\n    "0:aaaaaaaa": {\n      "intent": "ours",\n      "actions": []\n    }\n  }\n}\n', "a title is a key like any other");
});

test("an old sidecar loads unchanged, with or without a project", async () => {
  const file = await sidecar(OLD_SIDECAR);
  const plain = await openRecording(file);
  assert.deepEqual(plain.get("t", "0:abc"), { intent: "add", actions: [click("Add")] });
  const desktop = await openRecording(file, { project: "desktop", defaultProject: "desktop" });
  assert.deepEqual(desktop.get("t", "1:def"), { claim: "one item", evidence: "1 item" });
  const mobile = await openRecording(file, { project: "mobile", defaultProject: "desktop" });
  assert.deepEqual(mobile.get("t", "0:abc"), { intent: "add", actions: [click("Add")] }, "a project without a layer follows the default actions");
  assert.deepEqual(mobile.get("t", "1:def"), { claim: "one item", evidence: "1 item" });
});

test("a heal on another project writes its own layer and leaves the default actions alone", async () => {
  const file = await sidecar(OLD_SIDECAR);
  const mobile = await openRecording(file, { project: "mobile", defaultProject: "desktop" });
  await mobile.set("t", "0:abc", { intent: "add", actions: [click("Menu"), click("Add")] });
  await mobile.set("t", "1:def", { claim: "one item", evidence: "1 item in the bag" });
  const data = await read(file);
  assert.deepEqual(data.t!["0:abc"], { intent: "add", actions: [click("Add")], projects: { mobile: [click("Menu"), click("Add")] } });
  assert.deepEqual(data.t!["1:def"], { claim: "one item", evidence: "1 item", projects: { mobile: "1 item in the bag" } });
  assert.deepEqual(mobile.get("t", "0:abc"), { intent: "add", actions: [click("Menu"), click("Add")] });
  assert.deepEqual((await openRecording(file)).get("t", "0:abc"), { intent: "add", actions: [click("Add")] });
  assert.deepEqual((await openRecording(file, { project: "tablet", defaultProject: "desktop" })).get("t", "1:def"), { claim: "one item", evidence: "1 item" });
});

test("a heal on the default project rewrites the default actions and keeps the other layers", async () => {
  const file = await sidecar({ t: { "0:abc": { intent: "add", actions: [click("Add")], projects: { mobile: [click("Menu"), click("Add")] } } } });
  const desktop = await openRecording(file, { project: "desktop", defaultProject: "desktop" });
  await desktop.set("t", "0:abc", { intent: "add", actions: [click("Add to bag")] });
  assert.deepEqual((await read(file)).t!["0:abc"], { intent: "add", actions: [click("Add to bag")], projects: { mobile: [click("Menu"), click("Add")] } });
});

test("a layer equal to the default is not stored, so entries stay shared unless the evidence differs", async () => {
  const file = await sidecar({ t: { "0:abc": { intent: "add", actions: [click("Add")], projects: { mobile: [click("Menu")] } } } });
  const mobile = await openRecording(file, { project: "mobile", defaultProject: "desktop" });
  await mobile.set("t", "0:abc", { intent: "add", actions: [click("Add")] });
  assert.deepEqual((await read(file)).t!["0:abc"], { intent: "add", actions: [click("Add")] });
});

test("a first run on another project writes only its layer; the default project has no recording until it runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-rec-"));
  const file = join(dir, "t.json");
  const mobile = await openRecording(file, { project: "mobile", defaultProject: "desktop" });
  assert.equal(mobile.get("t", "0:abc"), undefined);
  await mobile.set("t", "0:abc", { intent: "add", actions: [click("Menu")] });
  await mobile.set("t", "1:def", { claim: "one item", evidence: "1 item" });
  assert.deepEqual(await read(file), { t: { "0:abc": { intent: "add", projects: { mobile: [click("Menu")] } }, "1:def": { claim: "one item", projects: { mobile: "1 item" } } } });
  const desktop = await openRecording(file, { project: "desktop", defaultProject: "desktop" });
  assert.equal(desktop.get("t", "0:abc"), undefined);
  assert.equal(desktop.get("t", "1:def"), undefined);
  await desktop.set("t", "0:abc", { intent: "add", actions: [click("Add")] });
  assert.deepEqual((await read(file)).t!["0:abc"], { intent: "add", actions: [click("Add")], projects: { mobile: [click("Menu")] } });
});

test("two projects writing the same step at once keep each other's layer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-rec-"));
  const file = join(dir, "t.json");
  const desktop = await openRecording(file, { project: "desktop", defaultProject: "desktop" });
  const mobile = await openRecording(file, { project: "mobile", defaultProject: "desktop" });
  await desktop.set("t", "0:abc", { intent: "add", actions: [click("Add")] });
  await mobile.set("t", "0:abc", { intent: "add", actions: [click("Menu")] });
  assert.deepEqual((await read(file)).t!["0:abc"], { intent: "add", actions: [click("Add")], projects: { mobile: [click("Menu")] } });
});

test("a recorded action keeps its reaction through a write and a read, and an older sidecar has none", async () => {
  const file = await sidecar(OLD_SIDECAR);
  const store = await openRecording(file);
  assert.equal((store.get("t", "0:abc") as DoEntry).actions[0]!.reaction, undefined, "written before the check: held to nothing");
  const reacting: Action = { ...click("Add"), reaction: "screen" };
  await store.set("t", "0:abc", { intent: "add", actions: [reacting] });
  assert.deepEqual((await read(file)).t!["0:abc"], { intent: "add", actions: [reacting] });
  assert.equal(gapped(reacting, (text) => text).reaction, "screen", "kept when an account value is taken out of the action's words");
});

test("a project owns the actions and the evidence it wrote: the default project always, another one only with a layer of its own", async () => {
  const file = await sidecar({ t: { "0:abc": { intent: "add", actions: [click("Add")] }, "1:def": { intent: "pay", actions: [click("Pay")], projects: { mobile: [click("Menu"), click("Pay")] } }, "2:012": { claim: "paid", evidence: "Paid, thank you" }, "3:345": { claim: "sent", evidence: "Sent to you", projects: { mobile: "Sent" } } } });
  const desktop = await openRecording(file, { project: "desktop", defaultProject: "desktop" });
  const mobile = await openRecording(file, { project: "mobile", defaultProject: "desktop" });
  assert.equal(desktop.owns?.("t", "0:abc"), true);
  assert.equal((await openRecording(file)).owns?.("t", "0:abc"), true, "no project: the default's");
  assert.equal(mobile.owns?.("t", "0:abc"), false, "mobile replays the default project's actions");
  assert.equal(mobile.owns?.("t", "1:def"), true, "mobile has a layer of its own");
  assert.deepEqual([desktop.owns?.("t", "2:012"), mobile.owns?.("t", "2:012"), mobile.owns?.("t", "3:345")], [true, false, true], "an assert's evidence like a step's actions");
  assert.equal(mobile.owns?.("t", "4:678"), false, "nothing is recorded");
});

test("a store says what is recorded at a step's place, whatever the step's words were: a step that runs does not know the words of the next", async () => {
  const add = { intent: "add", actions: [click("Add")] };
  const file = await sidecar({ t: { "0:abc": add, "1:def": { claim: "it came", evidence: "Hello", projects: { mobile: "Hi" } }, "1:fed": { claim: "it is here", evidence: "Hey" }, "10:abc": { claim: "it stayed", evidence: "Bye" } } });
  const desktop = await openRecording(file, { project: "desktop", defaultProject: "desktop" });
  const mobile = await openRecording(file, { project: "mobile", defaultProject: "desktop" });
  assert.deepEqual(desktop.at?.("t", 1), [{ claim: "it came", evidence: "Hello" }, { claim: "it is here", evidence: "Hey" }], "a reworded step leaves its old entry beside the new one");
  assert.deepEqual(mobile.at?.("t", 1), [{ claim: "it came", evidence: "Hi" }, { claim: "it is here", evidence: "Hey" }], "as the project reads them");
  assert.deepEqual([desktop.at?.("t", 0), desktop.at?.("t", 2), desktop.at?.("another", 0)], [[add], [], []]);
});
