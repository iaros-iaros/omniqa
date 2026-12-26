import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appearedText, converted, convertedAt, describeAction, describeEvidence, describeSeen, elementName, fingerprintHolds, gapped, gapPattern, matchesAround, mergeRecordings, onElement, openRecording, readAppeared, recordingPath, samePlace, sameSeen, stepKey, type Action, type DoEntry, type Seen } from "../src/recording.ts";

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

// An element as a user sees it (`Seen`): what a recording keeps of one in place of locators.
const PAY: Seen = { role: "button", name: "Pay now", under: "Checkout", in: "main", after: "textbox Card number", before: "link Back" };
const REMOVE: Seen = { role: "button", name: "Remove", under: "Team", in: "table", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, listed: true, beside: [{ words: "Grace Hopper", apart: 1 }] }, item: { nth: 2, of: 3, lists: 1, row: 2, after: "", before: "", under: "Team", in: "table" } };
const SEND: Seen = { role: "button", name: "", in: "form", after: "textbox Message", before: "link Help", bare: { gap: 2, run: 2, nth: 2, of: 2, icon: "1f", alike: 1 } };
const FIRST: Seen = { role: "link", name: "Apollo", under: "Projects", in: "main", after: "", before: "link Gemini", item: { nth: 1, of: 2, lists: 1, row: 1, after: "", before: "link Mercury", under: "Projects", in: "main" } };
/** The last of four messages, of a step that says so: its place counts from the end of its list. */
const FOURTH = { nth: 4, of: 4, lists: 1, row: 1, after: "", before: "button Send", under: "Messages", in: "main" };
const LAST: Seen = { role: "link", name: "Parking", under: "Messages", in: "main", after: "link Slides", before: "button Send", by: "place", item: { ...FOURTH, from: "end" } };
/** One of a cart's rows, which stand side by side with no block around each: the Remove after "Chair", which its step says. */
const FLAT: Seen = { role: "button", name: "Remove", under: "Cart", in: "main", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, listed: true }, between: { after: ["Chair"], before: [] }, item: { nth: 2, of: 3, lists: 1, row: 1, after: "", before: "", under: "Cart", in: "main" } };

test("an action is said in a user's words: the element's role and words, the words beside one of several or the texts its step says around it, its number among them, its neighbour where it has no words, its place where it is kept by that", () => {
  assert.equal(describeAction({ verb: "click", seen: PAY }), 'click button "Pay now"');
  assert.equal(describeAction({ verb: "click", seen: REMOVE }), 'click button "Remove" beside "Grace Hopper"');
  assert.equal(describeAction({ verb: "click", seen: FLAT }), 'click button "Remove" after "Chair"');
  assert.equal(describeAction({ verb: "check", seen: { role: "checkbox", name: "", after: "", before: "", bare: { gap: 1, run: 3, nth: 1, of: 3 }, between: { after: [], before: ["Lamp"] } } }), 'check checkbox without words before "Lamp"');
  assert.equal(describeAction({ verb: "click", seen: { ...FLAT, between: { after: ["M", "In stock"], before: ["L"] } } }), 'click button "Remove" after "M" and "In stock", before "L"');
  // The texts say more than the item it is kept by without them.
  assert.equal(describeAction({ verb: "click", seen: { ...FLAT, name: "", by: "item" } }), 'click button without words after "Chair"');
  assert.equal(describeAction({ verb: "click", seen: { role: "button", name: "Add", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3 } } }), 'click the 2nd of 3 buttons "Add"');
  assert.equal(describeAction({ verb: "click", seen: SEND }), 'click button without words after textbox "Message"');
  assert.equal(describeAction({ verb: "click", seen: { ...SEND, after: "" } }), 'click button without words before link "Help"');
  assert.equal(describeAction({ verb: "click", seen: { ...FIRST, by: "place" } }), 'click link "Apollo", item 1 of its list under "Projects"');
  assert.equal(describeAction({ verb: "click", seen: { ...FIRST, name: "", by: "item" } }), 'click link without words, item 1 of its list under "Projects"');
  // A place that counts from the end is said from there: by its number it would be another one with every new message.
  assert.equal(describeAction({ verb: "click", seen: LAST }), 'click link "Parking", the last item of its list under "Messages"');
  assert.equal(describeAction({ verb: "click", seen: { ...LAST, item: { ...FOURTH, nth: 3, from: "end" } } }), 'click link "Parking", item 2 from the end of its list under "Messages"');
  assert.equal(describeAction({ verb: "click", seen: { ...LAST, item: { ...FOURTH, from: "both" } } }), 'click link "Parking", item 4 and the last of its list under "Messages"');
  assert.equal(describeAction({ verb: "fill", seen: { role: "textbox", type: "input:email", name: "Email" }, value: "ada@example.com" }), 'fill textbox "Email" = "ada@example.com"');
  // For a reader that has to tell it from a look-alike: where it stands, too.
  assert.equal(describeSeen(PAY, true), 'button "Pay now" (under "Checkout", in main)');
  assert.equal(describeSeen(FIRST, true), 'link "Apollo" (item 1 of its list, under "Projects", in main)');
  assert.equal(describeSeen(FLAT, true), 'button "Remove" after "Chair" (item 2 of its list, under "Cart", in main)');
  assert.equal(describeSeen({ ...FLAT, by: "item" }, true), 'button "Remove" after "Chair" (item 2 of its list, under "Cart", in main)');
  assert.equal(describeSeen({ ...FIRST, by: "place" }, true), 'link "Apollo", item 1 of its list (under "Projects", in main)');
  assert.equal(describeSeen(LAST, true), 'link "Parking", the last item of its list (under "Messages", in main)');
  assert.deepEqual([elementName({ verb: "click", seen: PAY }), elementName({ verb: "click", seen: SEND }), elementName({ verb: "press", value: "Enter" }), elementName({ verb: "click", targets: [{ kind: "css", value: "a" }, { kind: "text", value: "Cart" }] })], ["Pay now", undefined, undefined, "Cart"]);
  assert.deepEqual([onElement({ verb: "click", seen: SEND }), onElement({ verb: "click", targets: [] }), onElement({ verb: "scroll", value: "down" })], [true, true, false]);
});

test("for a reader that picks the control on screen, one without words says no item of a list beside what tells it apart: a list is a block of the page, and the speaker and the thumbs-up under a reply are each the first item of one", () => {
  // Under a chat's reply a speaker in a block of its own, then a thumbs-up and a thumbs-down in theirs: the thumbs-up is the first
  // of the two in its block, and the speaker's block the first of the two blocks. Both are kept as item 1 of a list of two.
  const pair = { nth: 1, of: 2, lists: 6, row: 1, after: "link Assistant", before: "button Regenerate", in: "main" };
  const UP: Seen = { role: "button", name: "", in: "main", after: "link Assistant", before: "button Regenerate", bare: { gap: 8, run: 9, nth: 8, of: 10, icon: "11io2e7", alike: 3 }, between: { after: ["What is your favourite season?"], before: [] }, item: pair, by: "item" };
  assert.equal(describeSeen(UP, true), 'button without words after "What is your favourite season?" (item 1 of its list, in main)');
  assert.equal(describeSeen(UP, "on screen"), 'button without words after "What is your favourite season?" (in main)');
  // One that its neighbour tells apart, in a list too, and one of which nothing else stands in the brackets.
  assert.equal(describeSeen({ ...SEND, item: pair }, "on screen"), 'button without words after textbox "Message" (in form)');
  const { in: _part, ...nowhere } = UP;
  assert.equal(describeSeen(nowhere, "on screen"), 'button without words after "What is your favourite season?"');
  // What a lookup goes by is said as before: the item of one kept by it, with no text of its step around it.
  assert.equal(describeSeen({ ...FIRST, name: "", by: "item" }, "on screen"), 'link without words, item 1 of its list (under "Projects", in main)');
  // A control with words says its item as it does to any reader.
  assert.deepEqual([describeSeen(FIRST, "on screen"), describeSeen(FLAT, "on screen"), describeSeen(PAY, "on screen")], [describeSeen(FIRST, true), describeSeen(FLAT, true), describeSeen(PAY, true)]);
});

const redactAda = (text: string): string => text.replaceAll("ada@example.com", "[redacted]").replaceAll("Ada Lovelace", "[redacted]");

test("what is kept of an element has a gap wherever an account value stood: in its words, in the heading and the neighbours, in the words beside it, of which one that was the value alone is left out; of the texts around it none is kept where one of them held a value", () => {
  const account: Seen = { role: "link", name: "Signed in as ada@example.com", under: "Hello, Ada Lovelace", in: 'navigation "ada@example.com"', after: "link ada@example.com", before: "button Sign out", item: { nth: 1, of: 2, lists: 1, row: 1, after: "link ada@example.com", before: "", under: "Hello, Ada Lovelace" } };
  assert.deepEqual(gapped({ verb: "click", seen: account }, redactAda).seen, { role: "link", name: "Signed in as [redacted]", under: "Hello, [redacted]", in: 'navigation "[redacted]"', after: "link [redacted]", before: "button Sign out", item: { nth: 1, of: 2, lists: 1, row: 1, after: "link [redacted]", before: "", under: "Hello, [redacted]" } });
  const row: Seen = { role: "button", name: "Edit", twin: { nth: 1, of: 2, near: 1, nearOf: 2, shows: "words", alike: 2, beside: [{ words: "Ada Lovelace", apart: 1 }, { words: "Admin since 2019", apart: 0 }] } };
  assert.deepEqual(gapped({ verb: "click", seen: row }, redactAda).seen?.twin?.beside, [{ words: "Admin since 2019", apart: 0 }]);
  const alone: Seen = { role: "button", name: "Edit", twin: { nth: 1, of: 2, near: 1, nearOf: 2, shows: "words", alike: 2, beside: [{ words: "Ada Lovelace", apart: 1 }] } };
  assert.equal("beside" in (gapped({ verb: "click", seen: alone }, redactAda).seen?.twin ?? {}), false);
  // The texts kept around it are words of the page too. Around its gap, one that held a value reads as the next row's does
  // ("Grace Hopper's workspace" is "[redacted]'s workspace" too), and a gap alone reads as any text: where a value stood in
  // one of them the element is kept without any, by its number as 0.41.0 kept it.
  const { between: _, ...numbered } = FLAT;
  const seat = gapped({ verb: "click", seen: { ...FLAT, between: { after: ["Seat of Ada Lovelace"], before: [] } } }, redactAda);
  assert.deepEqual(seat.seen, numbered);
  assert.deepEqual(gapped(seat, redactAda), seat);
  assert.deepEqual(gapped({ verb: "click", seen: { ...FLAT, between: { after: ["Chair"], before: ["Shared with ada@example.com"] } } }, redactAda).seen, numbered);
  assert.deepEqual(gapped({ verb: "click", seen: { ...FLAT, between: { after: ["Chair", "Ada Lovelace"], before: [] } } }, redactAda).seen, numbered);
  assert.deepEqual(gapped({ verb: "click", seen: { ...FLAT, between: { after: [], before: ["ada@example.com"] } } }, redactAda).seen, numbered);
  assert.deepEqual(gapped({ verb: "click", seen: FLAT }, redactAda).seen, FLAT, "texts that hold no value are kept as they are");
  // An element whose words are the value alone keeps the gap: where it stands still tells it apart. Kept twice, it is the same.
  // An iframe on the way is named by words of the page too; one of an earlier version's recording is a css path and stays.
  assert.deepEqual(gapped({ verb: "click", seen: alone, frame: [{ name: "Account of Ada Lovelace", nth: 1, of: 2 }, "iframe.pay"] }, redactAda).frame, [{ name: "Account of [redacted]", nth: 1, of: 2 }, "iframe.pay"]);
  const whole = gapped({ verb: "click", seen: { role: "link", name: "ada@example.com", in: "banner" } }, redactAda);
  assert.deepEqual(whole.seen, { role: "link", name: "[redacted]", in: "banner" });
  assert.deepEqual(gapped(whole, redactAda), whole);
  assert.deepEqual(gapped({ verb: "click", seen: LAST }, redactAda).seen, LAST, "the end its place counts from stays");
});

test("two descriptions are one element where they are the same, or where each is alone in its words and they read the same; one of several is the same only as a lookup on the page says", () => {
  assert.equal(sameSeen(PAY, structuredClone(PAY)), true);
  // The page changed around it: another heading, other neighbours. Its words are still its own.
  assert.equal(sameSeen(PAY, { role: "button", name: "pay  now".replace("  ", " "), under: "Your order", in: "main", after: "link Help", before: "" }), true);
  assert.equal(sameSeen({ ...PAY, name: "Pay [redacted]" }, { ...PAY, name: "Pay 80 EUR" }), true);
  assert.equal(sameSeen(PAY, { ...PAY, name: "Complete purchase" }), false);
  assert.equal(sameSeen(PAY, { ...PAY, role: "link" }), false);
  assert.equal(sameSeen(PAY, { ...PAY, type: "div" }), false);
  // One of three that read the same, and another of them.
  assert.equal(sameSeen(REMOVE, { ...REMOVE, twin: { ...REMOVE.twin!, nth: 3, beside: [{ words: "Alan Turing", apart: 1 }] } }), false);
  assert.equal(sameSeen(REMOVE, structuredClone(REMOVE)), true);
  // After one text, and after another: its number among the same is the same, and it is another.
  assert.equal(sameSeen(FLAT, structuredClone(FLAT)), true);
  assert.equal(sameSeen(FLAT, { ...FLAT, between: { after: ["Rug"], before: [] } }), false);
  // By its place it is whatever stands there: never the same as one named by its words.
  assert.equal(sameSeen({ ...FIRST, by: "place" }, FIRST), false);
  // Two that a step names by their place are one where the place is, whatever stands there reads; at another place they are two.
  assert.equal(sameSeen({ ...FIRST, by: "place" }, { ...FIRST, name: "Gemini", by: "place" }), true);
  assert.equal(sameSeen({ ...FIRST, by: "place" }, { ...FIRST, name: "Gemini", by: "place", item: { ...FIRST.item!, nth: 2 } }), false);
  // Counted from the end, the last of five stands where the last of four did, and the fourth of five does not.
  const newest: Seen = { ...LAST, name: "Lunch", item: { ...FOURTH, nth: 5, of: 5, from: "end" } };
  assert.deepEqual([sameSeen(LAST, newest), sameSeen(LAST, { ...newest, item: { ...newest.item!, nth: 4 } })], [true, false]);
  // One that keeps both counts is the fourth and the last: the last of five is the one, the fourth of five the other, and neither is both.
  const both: Seen = { ...LAST, item: { ...FOURTH, from: "both" } };
  assert.deepEqual([sameSeen(both, { ...LAST, name: "Lunch" }), sameSeen(both, newest), sameSeen(both, { ...newest, item: { ...newest.item!, nth: 4 } })], [true, false, false]);
  // Which end counts is the recording's to say: a recorded fourth is the fourth, though a step calls it the second to last today.
  const fourth: Seen = { ...LAST, item: FOURTH };
  assert.deepEqual([sameSeen(fourth, newest), sameSeen(fourth, { ...newest, item: { ...newest.item!, nth: 4 } })], [false, true]);
});

test("an element stands where a recorded one stood, whatever the two read: the same item of the same list, else the same neighbours, else the same one of as many alike; never another kind of control or another part of the page", () => {
  // A list's new first item, where the recorded one was the first.
  const newest: Seen = { role: "link", name: "Skylab", under: "Projects", in: "main", after: "", before: "link Apollo", item: { nth: 1, of: 3, lists: 1, row: 1, after: "", before: "link Mercury", under: "Projects", in: "main" } };
  assert.equal(samePlace(FIRST, newest), true);
  assert.equal(samePlace(FIRST, { ...newest, item: { ...newest.item!, nth: 2 } }), false);
  // The recorded last item, where the list's last one today is kept by its words and its number.
  const lunch: Seen = { role: "link", name: "Lunch", under: "Messages", in: "main", after: "link Parking", before: "button Send", item: { ...FOURTH, nth: 5, of: 5 } };
  assert.deepEqual([samePlace(LAST, lunch), samePlace(LAST, { ...lunch, item: { ...FOURTH, of: 5 } })], [true, false]);
  // Two lists under the heading: the one between the same two named controls.
  const second = { ...newest, item: { ...newest.item!, lists: 2 } };
  assert.equal(samePlace({ ...FIRST, item: { ...FIRST.item!, lists: 2 } }, second), true);
  assert.equal(samePlace({ ...FIRST, item: { ...FIRST.item!, lists: 2 } }, { ...second, item: { ...second.item!, before: "link Vostok" } }), false);
  // A button under new words between the same neighbours.
  assert.equal(samePlace(PAY, { ...PAY, name: "Complete purchase" }), true);
  assert.equal(samePlace(PAY, { ...PAY, name: "Complete purchase", before: "link Help" }), false);
  assert.equal(samePlace(PAY, { ...PAY, name: "Complete purchase", under: "Your account" }), false);
  assert.equal(samePlace(PAY, { ...PAY, role: "link" }), false);
  // One of several side by side is an item of their list like a row with a block of its own, and the item says where it stood.
  assert.equal(samePlace(FLAT, { ...FLAT, name: "Delete" }), true);
  assert.equal(samePlace(FLAT, { ...FLAT, name: "Delete", between: { after: ["Lamp"], before: [] }, item: { ...FLAT.item!, nth: 1 } }), false);
  // The texts a step said tell which row its control was in. The second item of the cart after "Rug" is another row's, and so is
  // one that keeps none (its step does not say the row it is in): neither stands where the Chair's stood.
  const { between: _, ...numbered } = FLAT;
  assert.equal(samePlace(FLAT, { ...FLAT, between: { after: ["Rug"], before: [] } }), false);
  assert.equal(samePlace(FLAT, { ...FLAT, between: { after: [], before: ["Chair"] } }), false, "on the other side of it");
  assert.equal(samePlace(FLAT, numbered), false);
  // The row the step says, with another text its words cover and its button under new words. Every text the recording keeps has
  // to be there; a recording without such texts says nothing of the row.
  assert.equal(samePlace(FLAT, { ...FLAT, name: "Delete", between: { after: ["In the cart", "chair"], before: ["Rug"] } }), true);
  assert.equal(samePlace({ ...FLAT, between: { after: ["Chair", "In stock"], before: [] } }, { ...FLAT, name: "Delete" }), false);
  assert.equal(samePlace(numbered, { ...FLAT, between: { after: ["Rug"], before: [] } }), true);
  // Nothing but its words differs: the only control of its page, then and now. With another heading over it, nothing says where it stood.
  assert.equal(samePlace({ role: "button", name: "Go", after: "", before: "" }, { role: "button", name: "Start", after: "", before: "" }), true);
  assert.equal(samePlace({ role: "button", name: "Go", after: "", before: "" }, { role: "button", name: "Start", under: "Tour", after: "", before: "" }), false);
  // All of several renamed alike: the same one of as many, beside the same words.
  const add: Seen = { role: "button", name: "Add", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, beside: [{ words: "Desk lamp", apart: -1 }] } };
  assert.equal(samePlace(add, { ...add, name: "Add to basket" }), true);
  assert.equal(samePlace(add, { ...add, name: "Add to basket", twin: { ...add.twin!, beside: [{ words: "Floor lamp", apart: -1 }] } }), false);
  assert.equal(samePlace(add, { ...add, name: "Add to basket", twin: { ...add.twin!, of: 4 } }), false);
});

test("the texts around an element in a shape this version does not write are read as none: its action is said, compared and kept without them, and they stay in the recording as they are", () => {
  const { between: _, ...numbered } = FLAT;
  for (const between of [{ after: "Chair", before: "Desk", apart: { after: 0 } }, { after: "Chair", before: "Desk" }, { after: ["Chair"] }, { after: ["Chair"], before: [2] }, { after: [], before: [] }, { texts: [{ words: "Ada Lovelace", side: "after" }] }, "Chair", 2, null]) {
    const other = { ...FLAT, between } as unknown as Seen;
    assert.equal(describeSeen(other), 'the 2nd of 3 buttons "Remove"', JSON.stringify(between));
    assert.deepEqual([samePlace(other, numbered), samePlace(numbered, other), sameSeen(other, structuredClone(other)), sameSeen(other, numbered)], [true, true, true, false]);
    assert.deepEqual(gapped({ verb: "click", seen: other }, redactAda).seen, other);
  }
});

test("an action of an earlier version's recording is kept by what a user sees of its element: the locators, the fingerprint and the css of its frames go, whatever else it holds stays", () => {
  const old: Action = { verb: "fill", targets: [{ kind: "testid", value: "card" }, { kind: "label", value: "Card number" }, { kind: "css", value: "body > form > input:nth-child(2)" }], fingerprint: { tag: "input", text: "Card number", attrs: { type: "text" } }, frame: ["body > iframe:nth-child(3)"], value: "4242", sends: ["Enter"], reaction: "screen" };
  const card: Seen = { role: "textbox", name: "Card number", in: "form" };
  assert.deepEqual(converted(old, card, [{ name: "Payment", nth: 1, of: 1 }]), { verb: "fill", seen: card, frame: [{ name: "Payment", nth: 1, of: 1 }], value: "4242", sends: ["Enter"], reaction: "screen" });
  assert.deepEqual(converted({ verb: "click", targets: [{ kind: "css", value: "body > button" }], fingerprint: { tag: "button", text: "" } }, SEND, []), { verb: "click", seen: SEND });
  // Where a plan acted on the element the old locators find: the same words (one of them, capitals aside, around a gap) make it the same action.
  assert.deepEqual(convertedAt(old, { ...card, name: "card number" }, []).seen, { ...card, name: "card number" });
  assert.deepEqual(convertedAt({ verb: "click", targets: [{ kind: "role", role: "link", name: "Signed in as [redacted]" }] }, { role: "link", name: "Signed in as ada@example.com" }, []).seen?.name, "Signed in as ada@example.com");
  assert.deepEqual(convertedAt({ verb: "click", targets: [{ kind: "css", value: "body > button" }], fingerprint: { tag: "button", text: "" } }, SEND, []).seen, SEND);
  // Other words at the recorded place: the recorded action keeps its own, so the two are the same place and not the same action.
  const renamed = convertedAt({ verb: "click", targets: [{ kind: "role", role: "button", name: "Pay now" }, { kind: "css", value: "body > main > button" }], fingerprint: { tag: "button", text: "Pay now" } }, { ...PAY, name: "Complete purchase" }, []);
  assert.deepEqual(renamed.seen, PAY);
  assert.deepEqual([sameSeen(renamed.seen as Seen, { ...PAY, name: "Complete purchase" }), samePlace(renamed.seen as Seen, { ...PAY, name: "Complete purchase" })], [false, true]);
});

test("a recording keeps what a user sees of an element through a write and a read, beside steps an earlier version wrote by their locators", async () => {
  const file = await sidecar({ t: { "0:aaaaaaaa": { intent: "open the cart", actions: [{ verb: "click", targets: [{ kind: "role", role: "link", name: "Cart" }, { kind: "css", value: "body > nav > a" }], fingerprint: { tag: "a", text: "Cart" } }] } } });
  const store = await openRecording(file);
  await store.set("t", "1:bbbbbbbb", { intent: "pay", actions: [{ verb: "click", seen: PAY, frame: [{ name: "Payment", nth: 1, of: 1 }], reaction: "address" }] });
  const again = await openRecording(file);
  assert.deepEqual((again.get("t", "1:bbbbbbbb") as DoEntry).actions, [{ verb: "click", seen: PAY, frame: [{ name: "Payment", nth: 1, of: 1 }], reaction: "address" }]);
  assert.deepEqual((again.get("t", "0:aaaaaaaa") as DoEntry).actions[0]?.targets?.[1], { kind: "css", value: "body > nav > a" });
});
