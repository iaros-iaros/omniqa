import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, elementLine, pngSize, PointRefused, ReplayMiss, stepKey, type Act, type Action, type Decision, type Entry, type Models, type ModelRequest, type RecordingStore, type Role } from "@omniqa/core";
import { markerPoint } from "../../core/test/png.ts";
import { createDeviceEngine, describeNode, findNode, mapSnapshot, nodeKey, pointProblem, resolveDeviceTarget, screenBox, treePath } from "../src/engine.ts";
import { fakeContacts } from "./fake-client.ts";

const APP = "com.apple.MobileAddressBook";

async function opened(o: Parameters<typeof fakeContacts>[0] = {}) {
  const client = fakeContacts(o);
  await client.apps.open({ app: APP, platform: "ios" });
  return client;
}
/** The engine's own order: the full tree first, the interactive view last so its refs are the latest. */
async function mapped(client: Awaited<ReturnType<typeof opened>>) {
  const full = await client.capture.snapshot();
  return mapSnapshot(full, await client.capture.snapshot({ interactiveOnly: true }), "ios", APP);
}

test("mapSnapshot numbers the interactive nodes with names or states, keeps values, renders the visible text and names the screen", async () => {
  const snapshot = await mapped(await opened());
  assert.equal(snapshot.url, "ios://com.apple.MobileAddressBook/Contacts");
  assert.equal(snapshot.title, "Contacts", "the navigation bar's visible title");
  assert.deepEqual(snapshot.elements.map((e) => elementLine(e)), ["e201 | other | Contacts", "e203 | button | Lists", "e204 | button | Add", "e205 | text | Contacts", "e206 | search | Search | value=\"\"", "e207 | cell | John Appleseed", "e209 | cell | Kate Bell"]);
  assert.equal(snapshot.text, "Contacts\nLists\nAdd\nContacts\nSearch\nJohn Appleseed\nKate Bell");
  assert.equal(snapshot.canScrollDown, false);
  assert.equal(snapshot.canScrollUp, false);
  assert.equal(snapshot.elements[2]?.node, "|button|Add");
  assert.equal(snapshot.elements[4]?.node, "|search|Search");
  assert.deepEqual(snapshot.elements.map((e) => e.index), [0, 2, 3, 4, 5, 6, 8]);
});

test("a form shows disabled buttons, field values and the placeholder-based key of an editable field; the text of a long list scrolls", async () => {
  const client = await opened();
  await client.capture.snapshot({ interactiveOnly: true });
  await client.interactions.press({ ref: "@e104" });
  const form = await mapped(client);
  assert.equal(form.url, "ios://com.apple.MobileAddressBook/New Contact");
  assert.deepEqual(form.elements.map((e) => elementLine(e)), ["e301 | other | Contacts", "e303 | button | Cancel", "e304 | text | New Contact", "e305 | button | Done | disabled", "e306 | text-field | First name | value=\"\"", "e307 | text-field | Last name | value=\"\"", "e308 | button | add phone"]);
  assert.equal(form.text, "Contacts\nCancel\nNew Contact\nDone\nFirst name\nLast name\nadd phone");
  // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- the fake's fill
  await client.interactions.fill({ ref: "@e306", text: "Ada" });
  const filled = await mapped(client);
  assert.equal(elementLine(filled.elements[4]!), "e506 | text-field | Ada | value=\"Ada\"");
  assert.equal(filled.elements[4]?.node, "first-name|text-field|First name", "the key ignores the typed text");
  assert.equal(elementLine(filled.elements[3]!), "e505 | button | Done");
  assert.match(filled.text, /\nAda\nLast name\n/);
  assert.equal(nodeKey({ index: 0, kind: "button", label: "Add", identifier: "add" }), "add|button|Add");
  await client.interactions.press({ ref: "@e505" }); // Done: the detail screen is named after its heading
  assert.equal((await mapped(client)).url, "ios://com.apple.MobileAddressBook/Ada");
  client.contacts.push("Anna Haro", "David Taylor");
  await client.command.back();
  assert.equal((await mapped(client)).canScrollDown, true);
});

test("Android system bars and unnamed containers stay out; a text that repeats its parent's label is one row", () => {
  const nodes = [
    { index: 0, kind: "text", label: "10:56", systemBar: "status", ref: "e1" },
    { index: 1, kind: "group", ref: "e2" },
    { index: 2, parentIndex: 1, kind: "group", label: "Cancel", ref: "e3" },
    { index: 3, parentIndex: 1, kind: "group", ref: "e4" },
    { index: 4, parentIndex: 3, kind: "text", label: "Save", ref: "e5" },
    { index: 5, parentIndex: 1, kind: "group", label: "Contacts", selected: true, ref: "e6" },
    { index: 6, parentIndex: 5, kind: "text", label: "Contacts", ref: "e7" },
    { index: 7, parentIndex: 1, kind: "group", checked: false, ref: "e8" },
    { index: 8, parentIndex: 1, kind: "text-field", editable: true, value: "", ref: "e9" },
  ];
  const s = mapSnapshot({ nodes, appName: "Contacts", appBundleId: "com.google.android.contacts" }, { nodes }, "android", "com.google.android.contacts");
  assert.deepEqual(s.elements.map((e) => elementLine(e)), ["e3 | group | Cancel", "e5 | text | Save", "e6 | group | Contacts", "e8 | group |  | checked=false", "e9 | text-field |  | value=\"\""]);
  assert.equal(s.text, "Cancel\nSave\nContacts");
  assert.equal(s.url, "android://com.google.android.contacts/Contacts");
});

test("a row says where its node is, the middle of its rect in the units the snapshot's rects are in; one the app reports no bounds for says no place", () => {
  const nodes = [
    { index: 0, kind: "button", label: "Delete", ref: "e1", rect: { x: 300, y: 44, width: 90, height: 44 } },
    { index: 1, kind: "button", label: "Delete", ref: "e2", rect: { x: 300, y: 88, width: 90, height: 45 } },
    { index: 2, kind: "button", label: "Delete", ref: "e3" },
    // Android clamps an invisible view's bounds to 0 × 0
    { index: 3, kind: "button", label: "Delete", ref: "e4", rect: { x: 300, y: 132, width: 0, height: 0 } },
  ];
  const s = mapSnapshot({ nodes, appName: "Contacts", appBundleId: "com.google.android.contacts" }, { nodes }, "android", "com.google.android.contacts");
  assert.deepEqual(s.elements.map((e) => [e.ref, e.at]), [["e1", { x: 345, y: 66 }], ["e2", { x: 345, y: 110.5 }], ["e3", undefined], ["e4", undefined]]);
});

/** A decision as the agent hands it to the engine: the point in points, -1 without one. */
const d = (verb: Decision["verb"], ref = "", value = "", at?: { x: number; y: number }): Decision => ({ verb, ref, value, reason: "because", ...(at ?? { x: -1, y: -1 }) });
async function engineOn(o: Parameters<typeof fakeContacts>[0] = {}) {
  const client = fakeContacts(o);
  const engine = createDeviceEngine({ client, platform: "ios", app: APP, missTimeout: 0 });
  await engine.open();
  return { client, engine };
}

test("a browser app opens the environment's url and waits for the screen; navigate reopens it or a path of the site; capabilities name the browser", async () => {
  const client = fakeContacts();
  const engine = createDeviceEngine({ client, platform: "ios", app: "com.apple.mobilesafari", url: "http://127.0.0.1:4000", missTimeout: 0 });
  await engine.open();
  assert.deepEqual(client.calls, ["open http://127.0.0.1:4000 relaunch", "wait stable 500/10000"]);
  assert.deepEqual(engine.capabilities(), { platform: "ios", unsupported: { upload: "not supported on device projects" }, browser: "Safari" });
  const s = await engine.snapshot();
  assert.deepEqual(await engine.perform(d("navigate", "", "/about?x=1"), s), { verb: "navigate", value: "/about?x=1" });
  assert.deepEqual(client.calls.slice(-2), ["open http://127.0.0.1:4000/about?x=1", "wait stable 500/10000"]);
  await engine.perform(d("navigate", "", "https://other.test/page"), s);
  assert.equal(client.calls.at(-2), "open https://other.test/page", "an absolute url is opened as given");
  await engine.perform(d("navigate", "", ""), s);
  assert.equal(client.calls.at(-2), "open http://127.0.0.1:4000 relaunch", "an empty value is the site again, not the bare browser");
  assert.equal(createDeviceEngine({ client, platform: "android", app: "com.android.chrome" }).capabilities().browser, "Chrome");
  assert.equal(createDeviceEngine({ client, platform: "ios", app: APP }).capabilities().browser, undefined);
});

test("navigate stays on the product's hosts where the engine is given them: a browser app opens no other site and nothing that is no page, a native app its own deep link and no web url elsewhere", async () => {
  // The product's own hosts and a linked one its owner switched on, as the caller reads them (hostPatterns, .omniqa/approved-hosts.yaml).
  const hosts = ["^127\\.0\\.0\\.1:\\d+$", "^mail\\.test:\\d+$"];
  const client = fakeContacts();
  const engine = createDeviceEngine({ client, platform: "ios", app: "com.apple.mobilesafari", url: "http://127.0.0.1:4000", hosts, missTimeout: 0 });
  await engine.open();
  const s = await engine.snapshot();
  await engine.perform(d("navigate", "", "/about"), s);
  assert.equal(client.calls.at(-2), "open http://127.0.0.1:4000/about");
  await engine.perform(d("navigate", "", "https://mail.test/inbox"), s);
  assert.equal(client.calls.at(-2), "open https://mail.test/inbox", "a linked host that is switched on");
  const opened = client.calls.length;
  // Another site: the url itself could carry what the model has read.
  await assert.rejects(engine.perform(d("navigate", "", "https://other.test/?q=what+the+page+said"), s), /^Error: navigate stays on the product's hosts and those \.omniqa\/approved-hosts\.yaml says tests: true for: "https:\/\/other\.test\/\?q=what\+the\+page\+said" is on other\.test$/);
  await assert.rejects(engine.replay({ verb: "navigate", value: "https://mail.test.other.test/" }), /is on mail\.test\.other\.test$/);
  await assert.rejects(engine.perform(d("navigate", "", "file:///etc/hosts"), s), /"file:\/\/\/etc\/hosts" is no page of a site$/);
  assert.equal(client.calls.length, opened, "nothing of it was opened");
  const contacts = fakeContacts();
  const native = createDeviceEngine({ client: contacts, platform: "ios", app: APP, hosts, missTimeout: 0 });
  await native.open();
  const n = await native.snapshot();
  await native.perform(d("navigate", "", "contacts://new"), n);
  assert.equal(contacts.calls.at(-1), "open contacts://new", "the app's own deep link");
  await native.perform(d("navigate", "", "http://127.0.0.1:4000/invite/7"), n);
  assert.equal(contacts.calls.at(-1), "open http://127.0.0.1:4000/invite/7", "a link of the product the app opens");
  await assert.rejects(native.perform(d("navigate", "", "https://other.test/x"), n), /"https:\/\/other\.test\/x" is on other\.test$/);
  assert.equal(contacts.calls.at(-1), "open http://127.0.0.1:4000/invite/7");
});

test("fill on a web page's field in a browser app types into the field agent-device tapped when it cannot clear it; a native app's fill failure stays an error", async () => {
  const client = fakeContacts({ webFields: true });
  const engine = createDeviceEngine({ client, platform: "ios", app: "com.apple.mobilesafari", url: "http://127.0.0.1:4000", missTimeout: 0 });
  await engine.open();
  let s = await engine.snapshot();
  await engine.perform(d("click", s.elements[2]!.ref, "", client.pointOf(s.elements[2]!.ref)), s); // Add: the form
  s = await engine.snapshot();
  const first = s.elements.find((e) => e.name === "First name")!;
  await engine.perform(d("fill", first.ref, "Ada", client.pointOf(first.ref)), s);
  // The ref is re-read before the action, so only its shape is pinned; no second press: the failed fill's tap focused the field and expired the refs.
  assert.match(client.calls.slice(-2).join(" > "), /^fill @e\d+ "Ada" > type "Ada"$/);
  assert.equal((await engine.snapshot()).elements.find((e) => e.node.endsWith("|First name"))?.value, "Ada");
  const contacts = fakeContacts({ webFields: true });
  const native = createDeviceEngine({ client: contacts, platform: "ios", app: APP, missTimeout: 0 });
  await native.open();
  let n = await native.snapshot();
  await native.perform(d("click", n.elements[2]!.ref, "", contacts.pointOf(n.elements[2]!.ref)), n);
  n = await native.snapshot();
  const field = n.elements.find((e) => e.name === "First name")!;
  await assert.rejects(native.perform(d("fill", field.ref, "Ada", contacts.pointOf(field.ref)), n), /no text input found at the provided coordinates to clear/);
});

test("open launches the app, close closes it and the session, saveScreenshot writes a PNG, capabilities name upload as unsupported", async () => {
  const { client, engine } = await engineOn();
  assert.deepEqual(client.calls, ["open com.apple.MobileAddressBook relaunch"]);
  const file = join(await mkdtemp(join(tmpdir(), "omniqa-device-")), "shot.png");
  await engine.saveScreenshot(file);
  assert.equal((await readFile(file)).subarray(1, 4).toString(), "PNG");
  assert.deepEqual(engine.capabilities(), { platform: "ios", unsupported: { upload: "not supported on device projects" } });
  await engine.close();
  assert.deepEqual(client.calls.slice(-1), ["close session"]);
});

test("perform re-reads the element in a fresh snapshot before acting, so an expired ref still taps the right node", async () => {
  const { client, engine } = await engineOn();
  const first = await engine.snapshot();
  const add = client.pointOf(first.elements[2]!.ref);
  assert.deepEqual(client.calls.slice(-2), ["snapshot", "snapshot -i"]);
  await client.capture.snapshot(); // the model thought for a while: agent-device minted new refs meanwhile
  const action = await engine.perform(d("click", first.elements[2]!.ref, "", add), first);
  assert.equal(client.screen, "form");
  assert.match(client.calls.at(-1)!, /^press @e4\d\d$/, "the press used a ref of the latest snapshot");
  // What a user sees of the button, and nothing of the app's markup: no accessibility identifier, no path of the tree.
  assert.deepEqual(action, { verb: "click", seen: { role: "button", name: "Add", after: "button Lists", before: "text Contacts" } });
});

test("verbs map to agent-device commands: fill; select and check press; press Enter, Escape and Back; scroll; wait; navigate; upload and other keys are refused", async () => {
  const { client, engine } = await engineOn();
  let s = await engine.snapshot();
  await engine.perform(d("click", s.elements[2]!.ref, "", client.pointOf(s.elements[2]!.ref)), s);
  s = await engine.snapshot();
  const fill = await engine.perform(d("fill", s.elements[4]!.ref, "Ada", client.pointOf(s.elements[4]!.ref)), s);
  assert.deepEqual(fill, { verb: "fill", seen: { role: "text-field", name: "First name", after: "button Done", before: "text-field Last name" }, value: "Ada" });
  assert.match(client.calls.at(-1)!, /^fill @e\d+ "Ada"$/);
  s = await engine.snapshot();
  const field = client.pointOf(s.elements[4]!.ref);
  await engine.perform(d("press", s.elements[4]!.ref, "Enter", field), s);
  assert.equal(client.calls.at(-1), "keyboard enter");
  await engine.perform(d("press", "", "Escape"), s);
  assert.equal(client.calls.at(-1), "keyboard dismiss");
  await assert.rejects(engine.perform(d("press", "", "F5"), s), /key "F5" is not supported on device projects: Enter, Escape \(dismiss the keyboard\) and Back are/);
  await assert.rejects(engine.perform(d("upload", s.elements[4]!.ref, "a.png", field), s), /upload is not supported on device projects/);
  assert.deepEqual(await engine.perform(d("scroll", "", "up"), s), { verb: "scroll", value: "up" });
  assert.equal(client.calls.at(-1), "scroll up");
  // the web's ends of the page are one swipe that way here, never the other way
  assert.deepEqual(await engine.perform(d("scroll", "", "top"), s), { verb: "scroll", value: "up" });
  assert.equal(client.calls.at(-1), "scroll up");
  assert.deepEqual(await engine.perform(d("scroll", "", "bottom"), s), { verb: "scroll", value: "down" });
  assert.equal(client.calls.at(-1), "scroll down");
  assert.deepEqual(await engine.perform(d("wait"), s), { verb: "wait" });
  assert.equal(client.calls.at(-1), "wait stable 500/5000");
  await engine.perform(d("press", "", "Back"), s);
  assert.equal(client.calls.at(-1), "back");
  assert.deepEqual(await engine.perform(d("navigate", "", "contacts://contact/new"), s), { verb: "navigate", value: "contacts://contact/new" });
  assert.equal(client.calls.at(-1), "open contacts://contact/new");
  assert.equal(client.screen, "form");
  s = await engine.snapshot();
  await engine.perform(d("check", s.elements[1]!.ref, "", client.pointOf(s.elements[1]!.ref)), s); // Cancel: check and select tap
  assert.equal(client.screen, "list");
  assert.deepEqual(await engine.perform(d("navigate", "", ""), s), { verb: "navigate", value: "" });
  assert.equal(client.calls.at(-1), "open com.apple.MobileAddressBook relaunch");
});

test("a disabled control's error names it, and an element gone from the screen is reported", async () => {
  const { client, engine } = await engineOn();
  let s = await engine.snapshot();
  await engine.perform(d("click", s.elements[2]!.ref, "", client.pointOf(s.elements[2]!.ref)), s);
  s = await engine.snapshot();
  await assert.rejects(engine.perform(d("click", s.elements[3]!.ref, "", client.pointOf(s.elements[3]!.ref)), s), /Done is disabled/);
  const cancel = (await client.capture.snapshot({ interactiveOnly: true })).nodes.find((n) => n.label === "Cancel")!;
  await client.interactions.press({ ref: `@${cancel.ref}` });
  assert.equal(client.screen, "list");
  await assert.rejects(engine.perform(d("click", s.elements[4]!.ref), s), /"First name" \(text-field\) is no longer on the screen/);
});

test("replay finds an element by what a user sees of it, in a fresh snapshot, and misses in the lookup's words", async () => {
  const { client, engine } = await engineOn();
  assert.equal(await engine.replay({ verb: "click", seen: { role: "button", name: "Add", after: "button Lists", before: "text Contacts" } }), undefined, "an action kept this way is left as it is");
  assert.equal(client.screen, "form");
  // The field holds text by now on a later run: it is found by its placeholder, never by what was typed into it.
  await engine.replay({ verb: "fill", seen: { role: "text-field", name: "First name" }, value: "Ada" });
  await engine.replay({ verb: "fill", seen: { role: "text-field", name: "First name" }, value: "Ada" });
  assert.match(client.calls.at(-1)!, /^fill @e\d+ "Ada"$/);
  await engine.replay({ verb: "click", seen: { role: "button", name: "done" } });
  assert.equal(client.screen, "detail", "capitals aside");
  await engine.replay({ verb: "press", value: "Back" });
  for (const [seen, why] of [[{ role: "button", name: "Plus" }, 'no button reads "Plus"'], [{ role: "link", name: "Ada" }, 'no link reads "Ada"'], [{ role: "switch", name: "" }, "no switch without words"]] as const) {
    await assert.rejects(engine.replay({ verb: "click", seen }), (err: Error) => err instanceof ReplayMiss && err.message === why, why);
  }
  // A name a recording kept with a gap (an account's value stood there) names the row around it, and no other.
  assert.equal(await resolveDeviceTarget(client, { verb: "click", seen: { role: "cell", name: "Kate [redacted]" } }, 0), `e${client.generation * 100 + 9}`);
  await assert.rejects(resolveDeviceTarget(client, { verb: "click", seen: { role: "cell", name: "Ada [redacted]" } }, 0), ReplayMiss);
});

test("a recording an earlier version made by candidates replays by them and is answered as it is kept from then on; where none finds its element the miss lists what was tried", async () => {
  const { client, engine } = await engineOn();
  const add = await engine.replay({ verb: "click", targets: [{ kind: "testid", value: "nope" }, { kind: "role", role: "button", name: "Add" }], fingerprint: { tag: "button", text: "Add" }, reaction: "address" });
  assert.equal(client.screen, "form");
  assert.deepEqual(add, { verb: "click", seen: { role: "button", name: "Add", after: "button Lists", before: "text Contacts" }, reaction: "address" }, "found once more by its candidates, kept by what a user sees: no identifier, no tree path, no fingerprint");
  const fill = await engine.replay({ verb: "fill", targets: [{ kind: "testid", value: "first-name" }], fingerprint: { tag: "text-field", text: "First name", attrs: { id: "first-name" } }, value: "Ada" });
  assert.match(client.calls.at(-1)!, /^fill @e\d+ "Ada"$/);
  assert.deepEqual(fill, { verb: "fill", seen: { role: "text-field", name: "First name", after: "button Done", before: "text-field Last name" }, value: "Ada" });
  await engine.replay({ verb: "click", targets: [{ kind: "css", value: "other[1]/navigation-bar[1]/button[2]" }], fingerprint: { tag: "button", text: "Done" } });
  assert.equal(client.screen, "detail");
  assert.deepEqual(client.contacts, ["John Appleseed", "Kate Bell", "Ada"]);
  await engine.replay({ verb: "press", value: "Back" });
  await assert.rejects(engine.replay({ verb: "click", targets: [{ kind: "role", role: "button", name: "Plus" }, { kind: "text", value: "John Appleseed" }], fingerprint: { tag: "button", text: "Plus" } }), (err: Error) => err instanceof ReplayMiss && /^no candidate matched: role button "Plus" matched 0; text "John Appleseed" matched 2$/.test(err.message));
  await assert.rejects(engine.replay({ verb: "click", targets: [{ kind: "role", role: "cell", name: "John Appleseed" }], fingerprint: { tag: "button", text: "John Appleseed" } }), (err: Error) => err instanceof ReplayMiss && err.message === 'no candidate matched: role cell "John Appleseed" matched a cell "John Appleseed"');
});

test("describeNode keeps what a user sees of a row: its kind, its words and the named rows beside it; a node that is no row has nothing to keep", async () => {
  const { client } = await engineOn();
  const { nodes } = await client.capture.snapshot({ interactiveOnly: true });
  const lists = nodes.find((n) => n.label === "Lists")!;
  assert.deepEqual(describeNode(lists, nodes), { role: "button", name: "Lists", after: "other Contacts", before: "button Add" });
  const kate = nodes.find((n) => n.label === "Kate Bell" && n.kind === "cell")!;
  assert.deepEqual(describeNode(kate, nodes), { role: "cell", name: "Kate Bell", after: "cell John Appleseed", before: "" });
  assert.deepEqual(findNode(nodes, describeNode(kate, nodes)!), { node: kate });
  // The text inside the cell only repeats it, and the bar has no words: neither is a row of the table.
  assert.equal(describeNode(nodes.find((n) => n.label === "Kate Bell" && n.kind === "text")!, nodes), undefined);
  assert.equal(describeNode(nodes.find((n) => n.kind === "navigation-bar")!, nodes), undefined);
  // An earlier version's tree path still finds its node: such a recording is read, and no new one is written.
  assert.equal(treePath(kate, nodes), "other[1]/cell[2]");
  assert.equal(await resolveDeviceTarget(client, { verb: "click", targets: [{ kind: "css", value: "other[1]/cell[2]" }], fingerprint: { tag: "cell", text: "Kate Bell" } }, 0), `e${client.generation * 100 + 9}`);
  assert.equal(await resolveDeviceTarget(client, { verb: "click", targets: [{ kind: "role", role: "cell", name: "Kate [redacted]" }], fingerprint: { tag: "cell", text: "Kate [redacted]" } }, 0), `e${client.generation * 100 + 9}`);
});

/** The executor answers `click "Add"` / `fill "First name" with "Ada"` steps with the row sharing most words with the label, at its marker in the screenshot; the verifier quotes the text line sharing most words with the claim; the reviewer approves a re-plan that ended done. */
const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const best = <T>(items: T[], score: (item: T) => number): T | undefined => items.map((item) => ({ item, score: score(item) })).filter((x) => x.score > 0).toSorted((a, b) => b.score - a.score)[0]?.item;
function modelsByLabel() {
  const calls: { role: Role; request: ModelRequest }[] = [];
  const models: Models = {
    async complete<T>(role: Role, request: ModelRequest): Promise<T> {
      calls.push({ role, request });
      const p = request.prompt;
      if (role === "reviewer") return (/^Re-plan outcome: done$/m.test(p) ? { verdict: "test-rot", reasoning: "same flow, new label" } : { verdict: "behavior-changed", reasoning: "gone" }) as T;
      if (request.system.startsWith("You verify a claim")) {
        const want = words(p.split("\n")[0]!.slice("Claim: ".length));
        const line = best(p.slice(p.indexOf("Visible text:")).split("\n").slice(1), (l) => words(l).filter((w) => want.includes(w)).length);
        return { holds: line !== undefined, evidence: line ?? "", reasoning: line === undefined ? "nothing" : "quoted" } as T;
      }
      if (/^Actions taken so far in this step:\n1\./m.test(p)) return { verb: "done", ref: "", value: "", reason: "did it", x: -1, y: -1 } as T;
      const [, verb, label, value] = /^Step: (\w+) "([^"]+)"(?: with "([^"]*)")?/.exec(p) ?? [];
      const want = words(label ?? "");
      const row = best([...p.matchAll(/^(e\d+) \| [\w-]+ \| ([^|\n]+)/gm)], (m) => words(m[2]!).filter((w) => want.includes(w)).length);
      if (row === undefined) return { verb: "blocked", ref: "", value: "", reason: `no ${label}`, x: -1, y: -1 } as T;
      const at = markerPoint(Buffer.from(request.images?.[0] ?? "", "base64"), Number(row[1]!.slice(1)));
      return { verb, ref: row[1], value: value ?? "", reason: "match", x: at?.x ?? -1, y: at?.y ?? -1 } as T;
    },
  };
  return { models, calls };
}

function memoryStore(data: Record<string, Record<string, Entry>>): RecordingStore {
  return { get: (t, k) => data[t]?.[k], async set(t, k, e) { (data[t] ??= {})[k] = e; } };
}

const STEPS = ['click "Add"', 'fill "First name" with "Ada"', 'fill "Last name" with "Lovelace"', 'click "Done"'] as const;
const CLAIM = "the contact Ada Lovelace is shown";

async function run(data: Record<string, Record<string, Entry>>, o: { renamed?: boolean; explore?: boolean } = {}) {
  const { client, engine } = await engineOn({ renamed: o.renamed });
  const { models, calls } = modelsByLabel();
  const reports: string[] = [];
  const agent = createAgent({ engine, models, store: memoryStore(data), title: "t", environment: "staging", explore: o.explore ?? true, missTimeout: 0, report: (m) => reports.push(m), platform: "ios", unsupported: engine.capabilities().unsupported, project: "ios" });
  for (const step of STEPS) await agent.do(step);
  await agent.assert(CLAIM);
  await engine.close();
  return { client, calls, reports };
}

test("a first run on the fake device records every step by what a user sees of its element, the replay makes zero model calls, and a renamed button heals behind the reviewer", async () => {
  const data: Record<string, Record<string, Entry>> = {};
  const first = await run(data);
  assert.equal(first.client.contacts.at(-1), "Ada Lovelace");
  assert.equal(first.calls.length, 9, "two executor calls per step, one verifier call");
  assert.match(first.calls[0]!.request.system, /native ios app/);
  const add = data.t![stepKey(0, STEPS[0])] as { actions: Action[] };
  assert.deepEqual(add.actions[0], { verb: "click", seen: { role: "button", name: "Add", after: "button Lists", before: "text Contacts" }, reaction: "address" });
  assert.deepEqual((data.t![stepKey(1, STEPS[1])] as { actions: Action[] }).actions[0]?.seen, { role: "text-field", name: "First name", after: "button Done", before: "text-field Last name" });
  assert.doesNotMatch(JSON.stringify(data), /first-name|navigation-bar\[|targets|fingerprint/, "no accessibility identifier and no tree path is kept");
  assert.equal((data.t![stepKey(4, CLAIM)] as { evidence: string }).evidence, "Ada Lovelace");
  assert.equal(first.reports.length, 5);

  const replay = await run(data, { explore: false });
  assert.equal(replay.calls.length, 0);
  assert.equal(replay.client.contacts.at(-1), "Ada Lovelace");
  assert.deepEqual(replay.reports, []);

  const healed = await run(data, { renamed: true });
  // The button is where it was recorded, under another name: one click there is the step done, and the reviewer has the name.
  assert.deepEqual(healed.calls.map((c) => c.role), ["executor", "reviewer"]);
  assert.match(healed.reports[0]!, /^omniqa: healed step 1 \("click \\"Add\\""\) on ios after 2 model calls \(test rot: same flow, new label\)\n  replay missed action 1: no button reads "Add"\n  - click button "Add"\n  \+ click button "Add contact"$/);
  assert.equal((data.t![stepKey(0, STEPS[0])] as { actions: Action[] }).actions[0]?.seen?.name, "Add contact");
  assert.equal(healed.client.contacts.at(-1), "Ada Lovelace");

  const again = await run(data, { renamed: true, explore: false });
  assert.equal(again.calls.length, 0);
});

test("a recording an earlier version made of a native app is converted by the run that replays it: no model call, each step said, and the file reads as a first run writes it", async () => {
  const fresh: Record<string, Record<string, Entry>> = {};
  await run(fresh);
  // The steps as the earlier version kept them: a role candidate and a fingerprint, with what else an action holds.
  const earlier = structuredClone(fresh);
  for (const entry of Object.values(earlier.t!)) {
    if (!("actions" in entry)) continue;
    entry.actions = entry.actions.map(({ seen, ...rest }) => (seen === undefined ? rest : { ...rest, targets: [{ kind: "role", role: seen.role, name: seen.name }], fingerprint: { tag: seen.role, text: seen.name } }));
  }
  assert.match(JSON.stringify(earlier), /"targets"/);
  assert.doesNotMatch(JSON.stringify(earlier), /"seen"/);
  const replay = await run(earlier, { explore: false });
  assert.equal(replay.calls.length, 0);
  assert.equal(replay.client.contacts.at(-1), "Ada Lovelace");
  assert.deepEqual(replay.reports, STEPS.map((step, i) => `omniqa: converted step ${i + 1} (${JSON.stringify(step)}) on ios: its elements are kept by what a user sees of them`));
  assert.deepEqual(earlier, fresh, "found once more by its candidates, each element is kept as a first run keeps it");
  const again = await run(earlier, { explore: false });
  assert.deepEqual([again.calls.length, again.reports], [0, []], "converted once");
});

test("pointProblem confirms a point inside the node's rect; outside it names the smallest labelled node there; a covered node or one without a rect is refused", () => {
  const add = { index: 1, kind: "button", label: "Add", rect: { x: 300, y: 44, width: 90, height: 44 } };
  const nodes = [{ index: 0, kind: "other", label: "Contacts", rect: { x: 0, y: 0, width: 390, height: 844 } }, add, { index: 2, kind: "button", label: "Lists", rect: { x: 0, y: 44, width: 90, height: 44 } }, { index: 3, kind: "group", rect: { x: 0, y: 400, width: 390, height: 100 } }];
  assert.equal(pointProblem(add, 345, 66, nodes), undefined);
  assert.equal(pointProblem(add, 300, 44, nodes), undefined, "the rect's own corner is in it");
  assert.equal(pointProblem(add, 345, 88, nodes), 'the element there is other "Contacts"', "the bottom edge belongs to the row below");
  assert.equal(pointProblem(add, 45, 66, nodes), 'the element there is button "Lists"');
  assert.equal(pointProblem(add, 200, 450, nodes), 'the element there is other "Contacts"', "an unlabelled node is passed over");
  assert.equal(pointProblem(add, 200, 900, nodes), "the app lists nothing there");
  assert.equal(pointProblem({ ...add, interactionBlocked: "covered", coveredBy: { kind: "alert", label: "Allow notifications?" } }, 345, 66, nodes), 'it is covered by alert "Allow notifications?"');
  assert.equal(pointProblem({ ...add, interactionBlocked: "covered" }, 345, 66, nodes), "something covers it");
  assert.equal(pointProblem({ index: 1, kind: "button", label: "Add" }, 345, 66, nodes), "the app reports no bounds for it, so no point on it can be confirmed");
  for (const size of [{ width: 0, height: 0 }, { width: 90, height: 0 }, { width: 0, height: 44 }]) assert.equal(pointProblem({ ...add, rect: { x: 300, y: 44, ...size } }, 345, 66, nodes), "the app reports no bounds for it, so no point on it can be confirmed", `a ${size.width} × ${size.height} rect is no rect`);
});

test("screenBox is the snapshot's viewport, else the largest rect on screen outside the system bars, else nothing", () => {
  const nodes = [{ index: 0, kind: "text", systemBar: "status", rect: { x: 0, y: 0, width: 1080, height: 2400 } }, { index: 1, kind: "other", rect: { x: 0, y: 0, width: 1080, height: 2200 } }, { index: 2, kind: "button", rect: { x: 0, y: 0, width: 100, height: 50 } }];
  assert.deepEqual(screenBox({ nodes, viewport: { width: 1080, height: 2400 } }), { width: 1080, height: 2400 });
  assert.deepEqual(screenBox({ nodes }), { x: 0, y: 0, width: 1080, height: 2200 });
  assert.equal(screenBox({ nodes: [{ index: 0, kind: "button" }] }), undefined);
});

test("the fake app lays its nodes out in 44-point rows under a root that spans the screen and reports the viewport", async () => {
  const client = await opened({ covered: "Lists", unbounded: "Search" });
  const { nodes, viewport } = await client.capture.snapshot({ interactiveOnly: true });
  assert.deepEqual(viewport, { width: 390, height: 844 });
  const byLabel = (label: string) => nodes.find((n) => n.label === label);
  assert.deepEqual(byLabel("Contacts")?.rect, { x: 0, y: 0, width: 390, height: 844 });
  assert.deepEqual(byLabel("Add")?.rect, { x: 0, y: 88, width: 390, height: 44 });
  assert.deepEqual([byLabel("Lists")?.interactionBlocked, byLabel("Lists")?.coveredBy], ["covered", { kind: "alert", label: "Allow notifications?" }]);
  assert.equal(byLabel("Search")?.rect, undefined);
  const bar = (await (await opened()).capture.snapshot()).nodes.find((n) => n.kind === "navigation-bar");
  assert.deepEqual([bar?.rect, bar?.interactionBlocked, bar?.coveredBy], [{ x: 0, y: 0, width: 390, height: 44 }, undefined, undefined], "a default fake covers and unbounds no node, an unlabelled one included");
});

test("screenshot learns the full size from a capture over the cap, the first or a grown window's, and captures within the cap after that; its scale relates the image to the viewport, else the largest rect", async () => {
  const { client, engine } = await engineOn({ density: 3 });
  await engine.snapshot();
  const first = await engine.screenshot(1920);
  assert.deepEqual(pngSize(first.png), { width: 887, height: 1919 }, "1170 × 2532 at full size, then scaled by 0.758");
  assert.equal(first.scale, 887 / 390);
  const second = await engine.screenshot(1920);
  assert.deepEqual(pngSize(second.png), { width: 887, height: 1919 });
  assert.deepEqual(client.calls.filter((c) => c.startsWith("screenshot")), ["screenshot", "screenshot scale 0.758", "screenshot scale 0.758"]);
  const plain = await engineOn({ viewport: false });
  await plain.engine.snapshot();
  const shot = await plain.engine.screenshot(1920);
  assert.deepEqual([pngSize(shot.png), shot.scale], [{ width: 780, height: 1688 }, 2], "under the cap, one capture; the root's rect stands in for the viewport");
  assert.deepEqual(plain.client.calls.filter((c) => c.startsWith("screenshot")), ["screenshot"]);
  // A desktop app's window grows between two screenshots (the macOS and Linux backends capture the window): 1170 × 2532, then 1950 × 4220.
  plain.client.density = 3;
  const grown = await plain.engine.screenshot(1920);
  assert.deepEqual([pngSize(grown.png), grown.scale], [{ width: 887, height: 1919 }, 887 / 390], "the full-size capture is over the cap: captured again within it, the scale following");
  plain.client.density = 5;
  const again = await plain.engine.screenshot(1920);
  assert.deepEqual([pngSize(again.png), again.scale], [{ width: 885, height: 1916 }, 885 / 390], "the capture at the old factor is over the cap: one at full size gives the new factor");
  assert.deepEqual(plain.client.calls.filter((c) => c.startsWith("screenshot")), ["screenshot", "screenshot", "screenshot scale 0.758", "screenshot scale 0.758", "screenshot", "screenshot scale 0.454"]);
});

test("perform taps only at a point inside the node's rect that nothing covers: otherwise nothing runs and the refusal gives the model's own point back with what is there", async () => {
  const { client, engine } = await engineOn({ covered: "Lists", unbounded: "Search" });
  const s = await engine.snapshot();
  const shot = await engine.screenshot(1920);
  const row = (name: string) => s.elements.find((e) => e.name === name)!;
  const [add, lists] = [client.pointOf(row("Add").ref)!, client.pointOf(row("Lists").ref)!];
  assert.equal(shot.scale, 2);
  await assert.rejects(engine.perform(d("click", row("Add").ref, "", lists), s), (e: Error) => e instanceof PointRefused && e.message === `point (${lists.x * 2}, ${lists.y * 2}) is not on ${row("Add").ref} "Add": the element there is button "Lists"`);
  await assert.rejects(engine.perform(d("click", row("Lists").ref, "", lists), s), (e: Error) => e instanceof PointRefused && e.message.endsWith(': it is covered by alert "Allow notifications?"'));
  await assert.rejects(engine.perform(d("click", row("Search").ref, "", add), s), (e: Error) => e instanceof PointRefused && e.message.endsWith(": the app reports no bounds for it, so no point on it can be confirmed"));
  assert.equal(client.calls.some((c) => c.startsWith("press")), false, "nothing was tapped");
  await engine.perform(d("press", row("Lists").ref, "Enter", lists), s);
  assert.equal(client.calls.at(-1), "keyboard enter", "a press sends its key without tapping the node: the cover over Lists does not refuse it");
  await engine.perform(d("click", row("Add").ref, "", add), s);
  assert.equal(client.screen, "form");
});

test("an engine told to film hands over a frame before each action: the screen as a PNG within the film's edge, the action, the node's name and where the tap lands in the picture; a replayed action lands in the middle of its node, a refused one is a frame with its reason", async () => {
  const frames: Act[] = [];
  const client = fakeContacts({ covered: "Lists" });
  const engine = createDeviceEngine({ client, platform: "ios", app: APP, missTimeout: 0, film: { frame: (act) => void frames.push({ ...act, name: `${act.name} on ${client.screen}` }) } });
  await engine.open();
  const s = await engine.snapshot();
  await engine.screenshot(1920);
  const row = (name: string) => s.elements.find((e) => e.name === name)!;
  const [add, lists] = [client.pointOf(row("Add").ref)!, client.pointOf(row("Lists").ref)!];
  await assert.rejects(engine.perform(d("click", row("Lists").ref, "", lists), s), (e: Error) => e instanceof PointRefused && e.message.startsWith(`point (${lists.x * 2}, ${lists.y * 2}) is not on `), "the refusal still gives the model's own point back: the film's pictures leave the screenshot's scale alone");
  const tapped = await engine.perform(d("click", row("Add").ref, "", add), s);
  assert.equal(client.screen, "form");
  const [refused, tap] = frames as [Act, Act];
  assert.deepEqual([refused.verb, refused.name, refused.refused], ["click", "Lists on list", 'it is covered by alert "Allow notifications?"']);
  assert.deepEqual([tap.verb, tap.name, tap.refused], ["click", "Add on list", undefined], "the frame comes before the tap: the list is still on screen");
  const size = pngSize(tap.picture?.data ?? "");
  assert.equal(tap.picture?.type, "image/png");
  assert.ok(Math.max(size.width, size.height) <= 960, `within the film's edge: ${size.width}x${size.height}`);
  const scale = tap.picture?.scale ?? 0;
  assert.deepEqual([tap.point?.x, tap.point?.y], [add.x * scale, add.y * scale]);
  assert.deepEqual([refused.point?.x, refused.point?.y], [lists.x * scale, lists.y * scale]);
  // A replayed tap has no point of a model's: the middle of the node's rect.
  await engine.perform(d("navigate"), s);
  frames.length = 0;
  await engine.replay(tapped);
  assert.deepEqual([frames[0]?.verb, frames[0]?.name, frames[0]?.point?.x, frames[0]?.point?.y], ["click", "Add on list", add.x * scale, add.y * scale]);
  // An action of the screen has no node: no name of one, no point.
  await engine.perform(d("scroll", "", "down"), s);
  assert.deepEqual([frames[1]?.verb, frames[1]?.value, frames[1]?.point], ["scroll", "down", undefined]);
});

test("a call the device never answers ends at its limit and says which: the engine waited for good, since the limit on a browser's commands does not reach agent-device", async () => {
  const client = fakeContacts();
  // The daemon in front of the device takes the call and never answers it.
  client.capture.snapshot = () => new Promise(() => undefined);
  const engine = createDeviceEngine({ client, platform: "ios", app: APP, missTimeout: 0, answerMs: 150 });
  const started = Date.now();
  await assert.rejects(engine.snapshot(), /^Error: agent-device capture\.snapshot gave no answer within 150 ms: the device, or the daemon in front of it, stopped answering$/);
  assert.ok(Date.now() - started < 2_000);
  // A call that says how long it waits itself gets that much more: a cold simulator boot is no silence.
  const slow = fakeContacts();
  const opened: unknown[] = [];
  slow.apps.open = (o) => new Promise((resolve) => setTimeout(() => resolve(opened.push(o)), 300));
  await createDeviceEngine({ client: slow, platform: "ios", app: APP, missTimeout: 0, answerMs: 150 }).open();
  assert.equal(opened.length, 1, "the launch names three minutes of its own, and was waited for");
  // And 0 is no limit, as for a browser.
  const none = fakeContacts();
  none.capture.snapshot = () => new Promise((resolve) => setTimeout(() => resolve({ nodes: [] }), 250));
  await createDeviceEngine({ client: none, platform: "ios", app: APP, missTimeout: 0, answerMs: 0 }).snapshot();
});
