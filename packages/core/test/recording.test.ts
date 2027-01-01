import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appearedText, converted, convertedAt, describeAction, describeEvidence, describeSeen, elementName, endShown, fingerprintHolds, gapped, gapPattern, matchesAround, mergeRecordings, onElement, openRecording, placeOf, readAppeared, recordingPath, renumbered, samePlace, sameSeen, settled, showsOf, stepKey, type Action, type DoEntry, type Seen, type StoredDoEntry, type StoredEntry } from "../src/recording.ts";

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

test("what appeared is kept as one line of evidence and read back exactly: a block by what a user sees of it, and of a proof an earlier version made by its markup, whatever stands in its names", () => {
  const reply = { count: 1, kind: "div words left", gone: ["moving"] };
  assert.equal(appearedText(reply), "appeared: 1 × div words left; gone: moving");
  assert.equal(appearedText({ count: 12, kind: "img picture", gone: [] }), "appeared: 12 × img picture", "nothing left: nothing is said of it");
  // What a user sees of a block, after its tag and its role: words or a picture, the side it sits on, that it is filled, that something in it moves.
  const seen = ["p words", "img picture", "div picture right", "div words across filled", "li words centre moving", 'div[role="listitem"] words left filled moving', 'x-card[role="say \\"hi\\", now"] words'];
  // An earlier version's kind is a block's markup. An attribute's value is quoted as JSON quotes a string and a class name escaped as CSS escapes it: neither ends its kind early.
  const odd = [...['say "hi", [now]', "a; gone: b, c", "back\\slash\\", "two\nlines", "2 × div"].map((id) => `li[data-testid=${JSON.stringify(id)}]`), 'p[role="note"].md\\:flex.before\\:content-\\[\\"\\,\\;\\"\\]', "x-card", "img"];
  for (const kind of [...seen, ...odd]) for (const gone of [[], ["moving"], [kind], odd.toReversed()]) for (const before of [{}, { before: 12 }]) assert.deepEqual(readAppeared(appearedText({ count: 3, kind, ...before, gone })), { count: 3, kind, ...before, gone });
  // Anything else is words the page showed: what a block shows is said in these words and in this order, and a block that shows nothing proves none.
  for (const words of ["Cart: 1 item", "appeared: a new message", "appeared: 1 × ", "appeared: 0 × div", "appeared: 1 × div; gone: ", "appeared: 1 × div, span", "appeared: 1 × div two", 'appeared: 1 × div[data-testid="a]', " appeared: 1 × div", "appeared: 1 × div\n", "appeared: 1 × div, 0 before", "appeared: 1 × div, before", "appeared: 1 × div, 1 before, 2 before", "appeared: 1 × div; gone: i, 1 before", "appeared: 1 × div left", "appeared: 1 × div moving", "appeared: 1 × div words up", "appeared: 1 × div words left right", "appeared: 1 × div words moving filled", "appeared: 1 × div  words"]) assert.equal(readAppeared(words), undefined, JSON.stringify(words));
});

test("a kind says what its block shows, words or a picture; one whose block shows nothing says neither, and nor does an earlier version's kind, which is a block's markup", () => {
  assert.deepEqual(["p words", "div words left", "img picture", 'div[role="listitem"] picture right filled moving'].map((kind) => showsOf(kind)), ["words", "words", "picture", "picture"]);
  for (const kind of ["div", "i moving", "moving", "img", "em", "div.left.message", 'div[data-testid="words left"]', "div words up", "div both", ""]) assert.equal(showsOf(kind), undefined, JSON.stringify(kind));
});

test("what appeared says how many blocks of its kind the page had before, where it had any; evidence written before that was kept reads as it did, and so does an earlier version's", () => {
  const reply = { count: 1, kind: "div words left", gone: ["moving"] };
  assert.equal(appearedText({ ...reply, before: 1 }), "appeared: 1 × div words left, 1 before; gone: moving");
  assert.equal(appearedText({ count: 2, kind: "img picture", before: 40, gone: [] }), "appeared: 2 × img picture, 40 before");
  assert.equal(appearedText({ ...reply, before: 0 }), "appeared: 1 × div words left; gone: moving", "none before: nothing is said of it");
  assert.deepEqual(readAppeared("appeared: 1 × div words left, 1 before; gone: moving"), { ...reply, before: 1 });
  assert.deepEqual(readAppeared("appeared: 1 × div words left; gone: moving"), reply);
  assert.equal(describeEvidence("appeared: 1 × div words left, 1 before"), "appeared: 1 × div words left, 1 before");
  // A proof of 0.39.0 to 0.43.1, by its block's markup, with the kinds that had come and gone meanwhile.
  assert.deepEqual(readAppeared("appeared: 1 × div.message, 1 before; gone: div.typing, i.dot"), { count: 1, kind: "div.message", before: 1, gone: ["div.typing", "i.dot"] });
  assert.equal(describeEvidence('appeared: 2 × img, 40 before'), "appeared: 2 × img, 40 before");
});

test("what appeared may say which words are gone, after what moved: the words a page showed while the result was made, each in quotes, whatever stands in them", () => {
  const made = { count: 1, kind: "img picture", before: 2, gone: [], words: ["Making your picture..."] };
  assert.equal(appearedText(made), 'appeared: 1 × img picture, 2 before; gone: "Making your picture..."');
  assert.deepEqual(readAppeared('appeared: 1 × img picture, 2 before; gone: "Making your picture..."'), made);
  assert.equal(appearedText({ count: 1, kind: "div words left", gone: ["moving"], words: ["Writing a reply", "Stop"] }), 'appeared: 1 × div words left; gone: moving, "Writing a reply", "Stop"');
  // Words are quoted as JSON quotes a string: none ends its evidence early, and none is read as a kind.
  const odd = ['say "hi", [now]', "a; gone: b, c", "back\\slash\\", "2 × div, 1 before", "moving", "div words left", "tab\there"];
  for (const words of [[odd[0]!], odd, odd.toReversed()]) for (const gone of [[], ["moving"], ["div.typing", 'i[data-testid="a, b"]']]) assert.deepEqual(readAppeared(appearedText({ count: 2, kind: "li words", gone, words })), { count: 2, kind: "li words", gone, words });
  // None: nothing is said of them, and what is read back has none.
  assert.equal(appearedText({ count: 1, kind: "p words", gone: ["moving"], words: [] }), "appeared: 1 × p words; gone: moving");
  assert.deepEqual(readAppeared("appeared: 1 × p words; gone: moving"), { count: 1, kind: "p words", gone: ["moving"] });
  assert.equal(describeEvidence('appeared: 1 × p words; gone: "Loading"'), 'appeared: 1 × p words; gone: "Loading"');
  for (const broken of ['appeared: 1 × p words; gone: "Loading', 'appeared: 1 × p words; gone: "Loa\\qding"']) assert.equal(readAppeared(broken), undefined, `a quote that does not end, or that JSON does not read, is no evidence of this kind: ${broken}`);
});

test("an assert's evidence is printed as a person reads it: the page's words in quotes, what appeared as it is", () => {
  assert.equal(describeEvidence('Total: "80"'), '"Total: \\"80\\""');
  assert.equal(describeEvidence("appeared: 1 × div words left; gone: moving"), "appeared: 1 × div words left; gone: moving");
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

test("the call of a steps function is an entry at its place in its test, every project's: another project reads and writes it whole and owns none of it, a place says it as any entry, and it moves with the recordings after it, by the first project's run", async () => {
  const call = { steps: "addToCart" };
  const file = await sidecar({ t: { "0:abc": { intent: "open", actions: [click("Shop")] } } });
  const projects = async () => [await openRecording(file, { project: "desktop", defaultProject: "desktop" }), await openRecording(file, { project: "mobile", defaultProject: "desktop" })] as const;
  const [desktop, mobile] = await projects();
  await mobile.set("t", "1:ca11", call);
  assert.deepEqual((await read(file)).t!["1:ca11"], call, "no layer: the function's own recording has the devices' layers");
  assert.deepEqual([(await openRecording(file)).get("t", "1:ca11"), mobile.get("t", "1:ca11"), mobile.at?.("t", 1), mobile.owns?.("t", "1:ca11")], [call, call, [call], false]);
  await desktop.set("t", "2:def", { intent: "pay", actions: [click("Pay")] });
  // A step was put before the call by hand: the call is the test's third step now, and the first project's run moves it with what follows.
  assert.deepEqual(await mobile.renumber?.("t", "2:ca11", "steps", new Set(["0:abc"])), { from: 1, moved: 0, by: "desktop" });
  const [first] = await projects();
  // A call's words are no assert's and no do's: a step of another kind that finds nothing at its place takes no call for its recording.
  assert.deepEqual([await first.renumber?.("t", "2:ca11", "assert", new Set(["0:abc"])), await first.renumber?.("t", "2:ca11", "do", new Set(["0:abc"]))], [undefined, undefined]);
  assert.deepEqual(await first.renumber?.("t", "2:ca11", "steps", new Set(["0:abc"])), { from: 1, moved: 2 });
  assert.deepEqual((await read(file)).t, { "0:abc": { intent: "open", actions: [click("Shop")] }, "2:ca11": call, "3:def": { intent: "pay", actions: [click("Pay")] } });
  assert.equal(await first.renumber?.("t", "2:ca11", "steps", new Set(["0:abc"])), undefined, "it is at its place");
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

// A test changed by hand: a step put into it, taken out of it or moved leaves each step after it at another place than its recording's.
const did = (place: number, words: string, more: Partial<StoredDoEntry> = {}): [string, StoredEntry] => [stepKey(place, words), { intent: words, actions: [click(words)], ...more }];
const checked = (place: number, words: string): [string, StoredEntry] => [stepKey(place, words), { claim: words, evidence: `${words}, in the page's words` }];
/** Where a test's recordings are kept, in the file's order: the place and the words of each. */
const keptAt = (steps: Record<string, StoredEntry>): string[] => Object.entries(steps).map(([key, stored]) => `${placeOf(key)} ${"intent" in stored ? stored.intent : stored.claim}`);
/**
 * A run of a test whose steps read `words` now, a do each, as the agent makes it: a step with nothing under its key looks for its
 * words at another place, and one that finds none is planned and recorded. The recordings after it, and what each move was.
 */
function runOf(recorded: [string, StoredEntry][], words: string[]): { steps: Record<string, StoredEntry>; moves: string[] } {
  let steps = Object.fromEntries(recorded);
  const taken = new Set<string>();
  const moves: string[] = [];
  for (const [place, said] of words.entries()) {
    const key = stepKey(place, said);
    if (steps[key] === undefined) {
      const found = renumbered(steps, key, "do", taken);
      if (found === undefined) steps = { ...steps, [key]: { intent: said, actions: [click(`${said}, planned`)] } };
      else {
        steps = found.steps;
        moves.push(`${said}: from ${found.from}, ${found.moved} moved`);
      }
    }
    taken.add(key);
  }
  return { steps, moves };
}

test("a step put into a test by hand leaves the recordings of the steps after it a place too early: the first of them finds its words there, and each recording from there on moves a place on", () => {
  const added = runOf([did(0, "open the shop"), did(1, "add the lamp"), did(2, "go to the checkout"), checked(3, "the checkout lists the lamp")], ["open the shop", "accept the notice", "add the lamp", "go to the checkout"]);
  assert.deepEqual(added.moves, ["add the lamp: from 1, 3 moved"], "one move for the test: the steps after it are where their keys say");
  assert.deepEqual(keptAt(added.steps), ["0 open the shop", "1 accept the notice", "2 add the lamp", "3 go to the checkout", "4 the checkout lists the lamp"], "the file reads in the test's order, the new step's recording at its place");
  assert.deepEqual(added.steps[stepKey(2, "add the lamp")], { intent: "add the lamp", actions: [click("add the lamp")] }, "the recording itself is as it was");
  assert.deepEqual(added.steps[stepKey(4, "the checkout lists the lamp")], checked(3, "the checkout lists the lamp")[1], "an assert's evidence moves as a step's actions do");
  // Several steps put in at once, and at two places.
  const twice = runOf([did(0, "open the shop"), did(1, "add the lamp"), did(2, "go to the checkout"), did(3, "pay")], ["open the shop", "accept the notice", "close the tour", "add the lamp", "go to the checkout", "choose a card", "pay"]);
  assert.deepEqual(twice.moves, ["add the lamp: from 1, 3 moved", "pay: from 5, 1 moved"]);
  assert.deepEqual(keptAt(twice.steps), ["0 open the shop", "1 accept the notice", "2 close the tour", "3 add the lamp", "4 go to the checkout", "5 choose a card", "6 pay"]);
});

test("a step taken out of a test leaves the recordings after it a place too late: they move back, and the recording of the step that is gone stays in the file", () => {
  const removed = runOf([did(0, "open the shop"), did(1, "accept the notice"), did(2, "add the lamp"), did(3, "pay")], ["open the shop", "add the lamp", "pay"]);
  assert.deepEqual(removed.moves, ["add the lamp: from 2, 2 moved"]);
  assert.deepEqual(keptAt(removed.steps), ["0 open the shop", "1 accept the notice", "1 add the lamp", "2 pay"], "nothing is deleted: a step that comes back finds its recording");
  // The step that was taken out is put back: its recording is still at its place, and the others move on again.
  const back = runOf(Object.entries(removed.steps), ["open the shop", "accept the notice", "add the lamp", "pay"]);
  assert.deepEqual([back.moves, keptAt(back.steps)], [["add the lamp: from 1, 2 moved"], ["0 open the shop", "1 accept the notice", "2 add the lamp", "3 pay"]]);
});

test("steps that read the same keep each its own recording where the steps before them moved: the recordings of a test move together, in their order", () => {
  const first = { actions: [click("Next, on the address page")] };
  const second = { actions: [click("Next, on the payment page")] };
  const { steps, moves } = runOf([did(0, "open the checkout"), did(1, "fill the address"), did(2, "click Next", first), did(3, "click Next", second), did(4, "pay")], ["open the checkout", "accept the notice", "fill the address", "click Next", "click Next", "pay"]);
  assert.deepEqual(moves, ["fill the address: from 1, 4 moved"]);
  assert.deepEqual([steps[stepKey(3, "click Next")], steps[stepKey(4, "click Next")]], [{ intent: "click Next", ...first }, { intent: "click Next", ...second }]);
  // A step moved to another place of its test: the steps between find theirs first, then it finds its own, and the rest follows.
  const moved = runOf([did(0, "open the shop"), did(1, "accept the notice"), did(2, "add the lamp"), did(3, "go to the checkout"), did(4, "pay")], ["open the shop", "add the lamp", "go to the checkout", "accept the notice", "pay"]);
  assert.deepEqual(keptAt(moved.steps), ["0 open the shop", "1 add the lamp", "2 go to the checkout", "3 accept the notice", "4 pay"]);
  assert.deepEqual(moved.steps[stepKey(3, "accept the notice")], did(1, "accept the notice")[1]);
});

test("a recording further on is a step's only where the test has another one at the step's own place: a step with nothing recorded there is a new one, and takes no later step's", () => {
  // Nothing is recorded for the first step (a step no run has come to, an assert whose proof no run keeps): it is no step that moved.
  const fresh = runOf([did(1, "press Accept")], ["press Accept", "press Accept"]);
  assert.deepEqual([fresh.moves, fresh.steps[stepKey(0, "press Accept")], fresh.steps[stepKey(1, "press Accept")]], [[], { intent: "press Accept", actions: [click("press Accept, planned")] }, did(1, "press Accept")[1]]);
  // The step taken out had no recording: the step behind it is planned once more, and its old recording tells the ones after it that a step went.
  const bare = runOf([did(0, "open the shop"), did(2, "add the lamp"), did(3, "pay")], ["open the shop", "add the lamp", "pay"]);
  assert.deepEqual([bare.moves, keptAt(bare.steps)], [["pay: from 3, 1 moved"], ["0 open the shop", "1 add the lamp", "2 add the lamp", "2 pay"]]);
  // The limit of a step known by its words alone: one put in before a step that reads the same takes that one's recording, and the later one is planned.
  const same = runOf([did(0, "open the checkout"), did(1, "fill the address"), did(2, "click Next", { actions: [click("Next, as recorded")] })], ["open the checkout", "click Next", "fill the address", "click Next"]);
  assert.deepEqual(same.moves, ["click Next: from 2, 1 moved", "fill the address: from 1, 1 moved"]);
  assert.deepEqual([same.steps[stepKey(1, "click Next")], same.steps[stepKey(3, "click Next")]], [{ intent: "click Next", actions: [click("Next, as recorded")] }, { intent: "click Next", actions: [click("click Next, planned")] }]);
});

test("of several recordings of a step's words the nearest is the step's, the earlier of two as near; one a step of the run has taken is no other step's, nor is one of the other kind of step", () => {
  const made = [did(0, "open the studio"), did(1, "click Make", { actions: [click("Make, the first time")] }), did(2, "wait for the picture"), did(3, "click Make", { actions: [click("Make, the second time")] })];
  // The first step was taken out: both recordings of the words are free, and the one a place away is meant.
  const nearest = runOf(made, ["click Make", "wait for the picture", "click Make"]);
  assert.deepEqual(nearest.moves, ["click Make: from 1, 3 moved"]);
  assert.deepEqual(nearest.steps[stepKey(0, "click Make")], { intent: "click Make", actions: [click("Make, the first time")] });
  assert.deepEqual(nearest.steps[stepKey(2, "click Make")], { intent: "click Make", actions: [click("Make, the second time")] });
  // As near before as after: a step put in before it is the likelier change than the steps between taken out.
  const between = Object.fromEntries([did(0, "open the studio"), did(1, "click Make"), did(2, "wait for the picture"), did(3, "click Make")]);
  assert.equal(renumbered(between, stepKey(2, "click Make"), "do", new Set([stepKey(0, "open the studio")]))?.from, 1);
  // The step did its words once already in this run: that recording is the earlier step's, and the second time is planned.
  const again = runOf([did(0, "open the studio"), did(1, "click Make")], ["open the studio", "click Make", "click Make"]);
  assert.deepEqual([again.moves, again.steps[stepKey(2, "click Make")]], [[], { intent: "click Make", actions: [click("click Make, planned")] }]);
  // An assert that reads as a step does is another step.
  const kinds = Object.fromEntries([did(0, "the cart is open"), checked(1, "the cart is open")]);
  assert.equal(renumbered(kinds, stepKey(2, "the cart is open"), "do", new Set([stepKey(0, "the cart is open")])), undefined);
  assert.deepEqual(renumbered(kinds, stepKey(2, "the cart is open"), "assert", new Set())?.from, 1);
  assert.equal(renumbered({}, stepKey(0, "open the shop"), "do", new Set()), undefined, "nothing recorded, nothing found");
});

test("a recording moves whole, with every device's own actions; a device that is not the first moves only what no other device reads, and a recording at the place it moves to keeps what it alone has", () => {
  const menu = { projects: { mobile: [click("Menu"), click("add the lamp")] } };
  const steps = Object.fromEntries([did(0, "open the shop"), did(1, "add the lamp", menu), did(2, "pay")]);
  const taken = new Set([stepKey(0, "open the shop"), stepKey(1, "accept the notice")]);
  const first = renumbered(steps, stepKey(2, "add the lamp"), "do", taken);
  assert.deepEqual(first?.steps[stepKey(2, "add the lamp")], { intent: "add the lamp", actions: [click("add the lamp")], ...menu });
  // Another device replays the first one's recordings where it has none of its own: those are the first device's run to move, which comes first.
  assert.equal(renumbered(steps, stepKey(2, "add the lamp"), "do", taken, "mobile"), undefined);
  // A test that runs on that device alone has nothing of the first one's: its run moves them.
  const alone = Object.fromEntries([[stepKey(0, "open the shop"), { intent: "open the shop", projects: { mobile: [click("Shop")] } }], [stepKey(1, "add the lamp"), { intent: "add the lamp", ...menu }], did(2, "pay")]) as Record<string, StoredEntry>;
  const phone = renumbered(alone, stepKey(2, "add the lamp"), "do", taken, "mobile");
  assert.deepEqual([phone?.from, phone?.moved], [1, 1], "the recording after it is the first device's, and stays");
  assert.deepEqual(keptAt(phone?.steps ?? {}), ["0 open the shop", "2 pay", "2 add the lamp"]);
  // The phone ran the changed test before the first device did, and recorded its own at the new place: that stays, beside what moves there.
  const ahead = Object.fromEntries([did(1, "add the lamp", { projects: { mobile: [click("Menu, as it was")] } }), [stepKey(2, "add the lamp"), { intent: "add the lamp", projects: { mobile: [click("Menu, since the change")] } }]]) as Record<string, StoredEntry>;
  assert.deepEqual(renumbered(ahead, stepKey(2, "add the lamp"), "do", taken)?.steps, { [stepKey(2, "add the lamp")]: { intent: "add the lamp", actions: [click("add the lamp")], projects: { mobile: [click("Menu, since the change")] } } });
});

test("a key written by hand that names no place is no step's recording to move, and stays where it is", () => {
  const steps = { ...Object.fromEntries([did(0, "open the shop"), did(1, "add the lamp")]), first: { intent: "add the lamp", actions: [] }, [`x:${stepKey(1, "add the lamp").slice(2)}`]: { intent: "add the lamp", actions: [] } };
  const found = renumbered(steps, stepKey(2, "add the lamp"), "do", new Set([stepKey(0, "open the shop")]));
  assert.deepEqual([found?.from, found?.moved, Object.keys(found?.steps ?? {})], [1, 1, [stepKey(0, "open the shop"), stepKey(2, "add the lamp"), "first", `x:${stepKey(1, "add the lamp").slice(2)}`]]);
});

test("a store moves a test's recordings in its file, as the file is then: a run that started before another one moved them finds them moved", async () => {
  const file = await sidecar({ t: Object.fromEntries([did(0, "open the shop"), did(1, "add the lamp"), checked(2, "the cart shows the lamp")]), other: Object.fromEntries([did(1, "add the lamp")]) });
  const [store, late] = [await openRecording(file), await openRecording(file)];
  const taken = new Set([stepKey(0, "open the shop"), stepKey(1, "accept the notice")]);
  assert.equal(store.get("t", stepKey(2, "add the lamp")), undefined);
  assert.deepEqual(await store.renumber?.("t", stepKey(2, "add the lamp"), "do", taken), { from: 1, moved: 2 });
  assert.deepEqual(store.get("t", stepKey(2, "add the lamp")), { intent: "add the lamp", actions: [click("add the lamp")] });
  assert.deepEqual(store.at?.("t", 3), [{ claim: "the cart shows the lamp", evidence: "the cart shows the lamp, in the page's words" }], "what comes after the step is read at its new place");
  const written = await read(file);
  assert.deepEqual([keptAt(written.t as Record<string, StoredEntry>), keptAt(written.other as Record<string, StoredEntry>)], [["0 open the shop", "2 add the lamp", "3 the cart shows the lamp"], ["1 add the lamp"]], "another test of the file is as it was");
  assert.match(await readFile(file, "utf8"), /\n  "t": \{\n {4}"0:/, "written as every recording is");
  // The other run read the file before the move: it finds the step's recording under its key now, and moves nothing.
  assert.equal(late.get("t", stepKey(2, "add the lamp")), undefined);
  assert.equal(await late.renumber?.("t", stepKey(2, "add the lamp"), "do", taken), undefined);
  assert.deepEqual(late.get("t", stepKey(2, "add the lamp")), { intent: "add the lamp", actions: [click("add the lamp")] });
  // Nothing to find: no file is written.
  const none = join(await mkdtemp(join(tmpdir(), "omniqa-rec-")), "none.json");
  assert.equal(await (await openRecording(none)).renumber?.("t", stepKey(2, "add the lamp"), "do", taken), undefined);
  await assert.rejects(readFile(none, "utf8"), /ENOENT/);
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
  // One before the last that keeps both counts is said by both, as the last is: its step may have counted from either end.
  assert.equal(describeAction({ verb: "click", seen: { ...LAST, item: { ...FOURTH, nth: 3, from: "both" } } }), 'click link "Parking", item 3 and item 2 from the end of its list under "Messages"');
  assert.equal(describeAction({ verb: "click", seen: { ...LAST, item: { ...FOURTH, nth: 1, from: "both" } } }), 'click link "Parking", item 1 and item 4 from the end of its list under "Messages"');
  assert.equal(describeAction({ verb: "click", seen: { ...LAST, item: { ...FOURTH, nth: 1, of: 1, from: "both" } } }), 'click link "Parking", item 1 and the last of its list under "Messages"');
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
  // The place is the item of its list: what stands over its element (the heading of the card before it) is another text on another day.
  assert.deepEqual([sameSeen(LAST, { ...newest, under: "Slides" }), sameSeen(LAST, { ...newest, under: "Slides", item: { ...newest.item!, under: "Drafts" } }), sameSeen({ ...FIRST, by: "place" }, { ...FIRST, under: "Gemini", by: "place" })], [true, false, true]);
  // One kept by its words under another heading is another element, as before.
  assert.equal(samePlace(FIRST, { ...FIRST, name: "Skylab", under: "Archive" }), false);
  // Which end counts is the recording's to say: a recorded fourth is the fourth, though a step calls it the second to last today.
  const fourth: Seen = { ...LAST, item: FOURTH };
  assert.deepEqual([sameSeen(fourth, newest), sameSeen(fourth, { ...newest, item: { ...newest.item!, nth: 4 } })], [false, true]);
});

/** A click on the message at `nth` of `of`, kept as a place is with the end it counts from. */
const at = (nth: number, of: number, from?: "end" | "both", more: Partial<Seen> = {}): Action => ({ verb: "click", seen: { ...LAST, name: `Message ${nth}`, item: { ...FOURTH, nth, of, ...(from === undefined ? {} : { from }) }, ...more } });
/** The end the one planned action is kept by once the recorded ones have settled it: `both` where they have not. */
const endOf = (recorded: Action[], planned: Action): string => settled(recorded, [planned])[0]?.seen?.item?.from ?? "start";
/** The same place in a list of cards: `under` is the heading over the card's link, `heading` the list's own. */
const cardAt = (nth: number, of: number, from: "end" | "both" | undefined, under: string, heading = "Messages"): Seen => ({ ...(at(nth, of, from).seen as Seen), under, item: { ...FOURTH, nth, of, under: heading, as: "block", ...(from === undefined ? {} : { from }) } });
const cards = (was: Seen, now: Seen): string => endOf([{ verb: "click", seen: was }], { verb: "click", seen: now });

test("a place that kept both counts is settled by the step planned on a list of another length: the item that plan acts on is as far from one end as the recorded one was, and that end alone is kept", () => {
  // Recorded on four messages as the third, which was the second to last: a fifth message has come since.
  const third = at(3, 4, "both");
  assert.equal(endOf([third], at(4, 5, "both")), "end", "the plan acts on the second to last once more");
  assert.equal(endOf([third], at(3, 5, "both")), "start", "the plan acts on the third once more");
  assert.equal(endOf([third], at(2, 5, "both")), "both", "another item: neither count is shown");
  assert.equal(endOf([third], at(3, 4, "both")), "both", "a list as long as it was shows nothing: the two counts are one item");
  // One message fewer; and the last of four, of which `the last` and `the fourth` may have been meant.
  assert.deepEqual([endOf([third], at(2, 3, "both")), endOf([third], at(3, 3, "both"))], ["end", "start"]);
  assert.deepEqual([endOf([at(4, 4, "both")], at(5, 5, "both")), endOf([at(4, 4, "both")], at(4, 5, "both"))], ["end", "start"]);
  // The first of four that was said to count from the end.
  assert.deepEqual([endOf([at(1, 4, "both")], at(1, 5, "both")), endOf([at(1, 4, "both")], at(2, 5, "both"))], ["start", "end"]);
  // The only item of a list that was said to count from the start: of the two that stand there since, the plan acts on the first
  // (whichever end its own answer names) or on the last; the second of three is neither.
  const only = at(1, 1, "both");
  assert.deepEqual([endOf([only], at(1, 2)), endOf([only], at(1, 2, "both")), endOf([only], at(2, 2, "both")), endOf([only], at(2, 3, "both"))], ["start", "start", "end", "both"]);
  // Nothing but the end changes, and the other actions of the step stay as they are.
  const scroll: Action = { verb: "scroll", value: "down" };
  assert.deepEqual(settled([scroll, third], [scroll, at(4, 5, "both"), scroll]), [scroll, at(4, 5, "end"), scroll]);
  assert.deepEqual(settled([third], [at(3, 5, "both")])[0]?.seen?.item, { ...FOURTH, nth: 3, of: 5 });
  // What the plan's own answer says of its end stands; so does an action by its words, and one on another kind of control.
  assert.deepEqual([endOf([third], at(4, 5, "end")), endOf([third], at(3, 5))], ["end", "start"]);
  assert.equal(endOf([third], at(4, 5, "both", { role: "button" })), "both");
  assert.equal(endOf([third], { verb: "check", seen: at(4, 5, "both").seen as Seen }), "both");
  assert.deepEqual(settled([third], [{ verb: "click", seen: PAY }]), [{ verb: "click", seen: PAY }]);
  assert.equal(endOf([third], { ...at(4, 5, "both"), frame: [{ name: "Chat", nth: 1, of: 1 }] }), "both", "in another frame it is another list");
  assert.equal(endOf([third], at(4, 5, "both", { item: { ...FOURTH, nth: 4, of: 5, from: "both", under: "Archive" } })), "both", "and so is the list under another heading");
  // A recording that kept one count alone settles nothing. Of two recorded places, the one the plan's place shares a count with
  // settles it, and nothing does where it shares one with each: the third of five is the third once more, and the second's place from the end.
  assert.deepEqual([endOf([at(3, 4)], at(4, 5, "both")), endOf([at(3, 4, "end")], at(3, 5, "both"))], ["both", "both"]);
  assert.deepEqual([endOf([third, at(2, 4, "both")], at(4, 5, "both")), endOf([third, at(2, 4, "both")], at(3, 5, "both")), endOf([third, third], at(4, 5, "both"))], ["end", "both", "end"]);
  // A list of cards that have a heading each: the heading over a card's link is the card's before it, another one once the list
  // has changed, and no part of the place. A heading that says how many its list holds is the same heading under another number.
  assert.equal(cards(cardAt(3, 4, "both", "Slides"), cardAt(4, 5, "both", "Parking")), "end");
  assert.equal(cards(cardAt(3, 4, "both", "Slides", "Messages (4)"), cardAt(4, 5, "both", "Parking", "Messages (5)")), "end");
  assert.equal(cards(cardAt(3, 4, "both", "Slides", "4 messages"), cardAt(3, 5, "both", "Slides", "5 messages")), "start");
  assert.equal(cards(cardAt(3, 4, "both", "Slides", "Top 3 messages"), cardAt(4, 5, "both", "Parking", "Top 5 messages")), "both", "a number that is not its list's length is no count");
  assert.equal(cards(cardAt(3, 4, "both", "Slides", "Messages"), cardAt(4, 5, "both", "Parking", "Drafts")), "both");
  assert.equal(cards(cardAt(3, 4, "both", "Slides"), { ...cardAt(4, 5, "both", "Parking"), item: { ...cardAt(4, 5, "both", "Parking").item!, as: "control" } }), "both", "a list of another kind is another list");
  // Which end a recorded place counts from, by one element on a list of another length.
  const [recorded, fourth] = [third.seen as Seen, at(4, 5).seen as Seen];
  assert.deepEqual([endShown(recorded, fourth), endShown(recorded, at(3, 5).seen as Seen), endShown(recorded, at(2, 5).seen as Seen), endShown(recorded, at(3, 4).seen as Seen)], ["end", "start", undefined, undefined]);
  assert.deepEqual([endShown(at(3, 4).seen as Seen, fourth), endShown(at(3, 4, "end").seen as Seen, fourth), endShown({ ...recorded, by: "item" }, fourth), endShown(recorded, PAY)], [undefined, undefined, undefined, undefined]);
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
