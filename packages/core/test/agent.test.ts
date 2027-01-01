import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DevicePlatform, Role } from "../src/config.ts";
import { ModelError, UnusableAnswer, type Models, type ModelRequest } from "../src/model.ts";
import { converted, openRecording, renumbered, stepKey, type Action, type DoEntry, type Entry, type Reaction, type Recording, type RecordingStore, type Seen, type StoredEntry, type Verb } from "../src/recording.ts";
import type { Memory, MemoryKind } from "../src/memory.ts";
import type { Hit, Search } from "../src/search.ts";
import { actionMutates, actionTexts, createAgent, DECISION_SCHEMA, deniedBy, deviceNote, divergence, elementLine, EXECUTOR_SYSTEM, executorPrompt, MAX_SCREENSHOT_BYTES, mutates, namesByPlace, pngSize, PointRefused, reactionOf, refusePoint, renderHits, ReplayMiss, REVIEWER_SYSTEM, reviewerPrompt, sameAction, VERIFICATION_SCHEMA, VERIFIER_SYSTEM, verifierPrompt, type Agent, type AgentOptions, type Decision, type Engine, type Kinds, type Snapshot, type SnapshotElement } from "../src/agent.ts";
import { pngWithMarkers } from "./png.ts";

const el = (ref: string, role: string, name: string, extra: Partial<SnapshotElement> = {}): SnapshotElement => ({ ref, role, name, ...extra });
const page = (elements: SnapshotElement[], text = ""): Snapshot => ({ url: "http://app/", title: "App", text, elements, canScrollDown: false, canScrollUp: false });
/** The rows of the element table in a prompt. */
const tableOf = (prompt: string): string[] => prompt.split("\n").filter((line) => /^e\d+ \| /.test(line));
/** A decision as the executor answers it: with a ref, at (10, 10), inside every fake screenshot; without one, at -1. */
const d = (verb: Decision["verb"], ref = "", value = "", reason = "because", at = ref === "" ? { x: -1, y: -1 } : { x: 10, y: 10 }): Decision => ({ verb, ref, value, reason, by: "name", ...at });

/** The fake engines' screenshot: a blank 1280 × 720 PNG. */
const SHOT = pngWithMarkers(1280, 720).toString("base64");

/** Pages advance one state per executed action. `perform` records a text target; `replay` misses when the recorded name is gone; `edges` lists the long edge each screenshot was asked for, `scale` is the screenshots' scale. */
function fakeEngine(pages: Snapshot[], scale = 1) {
  let current = 0;
  const performed: Decision[] = [];
  const replayed: Action[] = [];
  const edges: number[] = [];
  const at = () => pages[Math.min(current, pages.length - 1)] as Snapshot;
  const engine: Engine = {
    async snapshot() { return at(); },
    async screenshot(maxEdge) {
      edges.push(maxEdge);
      return { png: SHOT, scale };
    },
    async perform(decision, snapshot) {
      performed.push(decision);
      const action: Action = { verb: decision.verb as Verb };
      if (decision.ref !== "") {
        const element = snapshot.elements.find((e) => e.ref === decision.ref);
        if (element === undefined) throw new Error(`no element ${decision.ref}`);
        action.targets = [{ kind: "text", value: element.name }];
        action.fingerprint = { tag: "button", text: element.name };
      }
      if (decision.value !== "") action.value = decision.value;
      current++;
      return action;
    },
    async replay(action) {
      replayed.push(action);
      if (action.fingerprint !== undefined && !at().elements.some((e) => e.name === action.fingerprint?.text)) {
        throw new ReplayMiss(`no element named ${action.fingerprint.text}`);
      }
      current++;
    },
  };
  return { engine, performed, replayed, edges };
}

function fakeModels(script: Partial<Record<Role, unknown[]>>) {
  const calls: { role: Role; request: ModelRequest }[] = [];
  const models: Models = {
    async complete<T>(role: Role, request: ModelRequest): Promise<T> {
      calls.push({ role, request });
      const next = script[role]?.shift();
      if (next === undefined) throw new Error(`fake ${role} has no answer left`);
      // An error in the script is a call that failed with it.
      if (next instanceof Error) throw next;
      return next as T;
    },
  };
  return { models, calls };
}

function memoryStore(data: Record<string, Record<string, Entry>> = {}) {
  const store: RecordingStore = {
    get: (t, k) => data[t]?.[k],
    async set(t, k, e) { (data[t] ??= {})[k] = e; },
    // As a file's store does it: a step whose place changed finds its recording.
    async renumber(t, key, kind, taken) {
      const found = renumbered(data[t] ?? {}, key, kind, taken);
      if (found !== undefined) data[t] = found.steps as Record<string, Entry>;
      return found;
    },
  };
  return { store, data };
}

const INTENT = "add the product to the cart";
const KEY = stepKey(0, INTENT);
const cartPage = page([el("e1", "button", "Add to cart"), el("e2", "link", "Checkout")]);
/** The recording of the one click. Its reaction is what the fake pages show after it, a change of the screen; `null` is a recording written before reactions were kept. */
const recorded = (name: string, reaction: Reaction | null = "screen"): Record<string, Record<string, Entry>> => ({
  t: { [KEY]: { intent: INTENT, actions: [{ verb: "click", targets: [{ kind: "text", value: name }], fingerprint: { tag: "button", text: name }, ...(reaction === null ? {} : { reaction }) }] } },
});

function agentWith(opts: { pages: Snapshot[]; script?: Partial<Record<Role, unknown[]>>; data?: Record<string, Record<string, Entry>>; explore?: boolean; replay?: boolean; tier?: "production" | "dev"; environment?: string; heal?: boolean; stepBudget?: number; missTimeout?: number; settleTimeout?: number; waitTimeout?: number; workTimeout?: number; waiting?: AgentOptions["waiting"]; engine?: Engine; search?: Search; memory?: Memory; product?: string; instructions?: string; deny?: string[]; project?: string; mutations?: boolean; platform?: DevicePlatform; unsupported?: Partial<Record<Verb, string>>; browser?: string; redact?: (text: string) => string; maxImageEdge?: number; scale?: number; owns?: boolean; firstRun?: boolean; rerecord?: (number | string)[] }) {
  const { engine, performed, replayed, edges } = opts.engine === undefined ? fakeEngine(opts.pages, opts.scale) : { engine: opts.engine, performed: [], replayed: [], edges: [] };
  const { models, calls } = fakeModels(opts.script ?? {});
  const { store, data } = memoryStore(opts.data);
  if (opts.owns === false) store.owns = () => false;
  const reports: string[] = [];
  const agent = createAgent({ engine, models, store, title: "t", environment: opts.environment ?? "staging", tier: opts.tier, explore: opts.explore ?? true, replay: opts.replay, heal: opts.heal, stepBudget: opts.stepBudget, missTimeout: opts.missTimeout ?? 0, settleTimeout: opts.settleTimeout, waitTimeout: opts.waitTimeout, workTimeout: opts.workTimeout, waiting: opts.waiting, report: (m) => reports.push(m), search: opts.search, memory: opts.memory, product: opts.product, instructions: opts.instructions, deny: opts.deny, project: opts.project, mutations: opts.mutations, platform: opts.platform, unsupported: opts.unsupported, browser: opts.browser, redact: opts.redact, maxImageEdge: opts.maxImageEdge, firstRun: opts.firstRun, rerecord: opts.rerecord, steps: (name) => (name === "nope" ? undefined : store) });
  return { agent, performed, replayed, calls, data, reports, edges };
}

test("a click an overlay intercepts says, in the executor's prompt and in the step's failure, that a notice a visitor answers is a step of its own, and names the cookies and localStorage knob for a modal that only shows now and then", async () => {
  const covered: Engine = { async snapshot() { return cartPage; }, screenshot: async () => ({ png: SHOT, scale: 1 }), perform: () => Promise.reject(new Error('locator.click: Timeout 10000ms exceeded. <div class="overlay"> intercepts pointer events')), replay: () => Promise.reject(new Error("unused")) };
  const { agent, calls } = agentWith({ pages: [], engine: covered, stepBudget: 2, script: { executor: [d("click", "e1"), d("click", "e1")] } });
  await assert.rejects(agent.do(INTENT), /^Error: step budget of 2 exhausted at step 1 \("add the product to the cart"\); last error: click e1 failed: locator\.click: Timeout 10000ms exceeded\. <div class="overlay"> intercepts pointer events \(an overlay is in the way: a notice a visitor answers first is a step of its own before this one, and a modal that only shows now and then is turned off through cookies: or localStorage: of the environment in product\.yaml\)$/);
  assert.match(calls[1]!.request.prompt, /^Last attempt failed: click e1 failed: [^\n]*intercepts pointer events \(an overlay is in the way: [^\n]*product\.yaml\)$/m);
  // A point the web engine refuses because something covers the element gets the same hint; a native app's cover (an alert) is no seed's to remove.
  const script = () => ({ executor: [d("click", "e1", "", "because", { x: 40, y: 12 }), d("click", "e1", "", "because", { x: 150, y: 12 }), d("done")] });
  const web = agentWith({ pages: [], engine: bannerEngine([cartPage, page([], "Cart: 1 item")], 'it is covered by div "We use cookies…"').engine, script: script() });
  await web.agent.do(INTENT);
  assert.match(web.calls[1]!.request.prompt, /^Last attempt failed: point \(40, 12\) is not on e1 "Add to cart": it is covered by div "We use cookies…" \(an overlay is in the way: [^\n]*product\.yaml\)$/m);
  const ios = agentWith({ pages: [], engine: bannerEngine([cartPage, page([], "Cart: 1 item")], 'it is covered by div "We use cookies…"').engine, platform: "ios", script: script() });
  await ios.agent.do(INTENT);
  assert.match(ios.calls[1]!.request.prompt, /^Last attempt failed: point \(40, 12\) is not on e1 "Add to cart": it is covered by div "We use cookies…"$/m);
});

/** A model call that ended on an answer cut off at twice its room. */
const cutOffAnswer = () => new UnusableAnswer("m was cut off at the output limit of 8192 tokens, its reasoning included, before it finished its answer");

test("an answer that cannot be used ends no test: the executor, the verifier and the reviewer are each asked once more, a second one is the step's failure, and a call that failed otherwise is not made again", async () => {
  // Seen on a real product: a model that reasoned past its room on a first run's page, twice the room included, and the test and its writer's round ended there.
  const CLAIM = "the cart shows one item";
  const first = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [cutOffAnswer(), d("click", "e1"), d("done"), cutOffAnswer(), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await first.agent.do(INTENT);
  await first.agent.assert(CLAIM);
  assert.deepEqual(first.performed.map((p) => p.verb), ["click"]);
  // The call that was asked again is a model call like any other, and the same request.
  assert.deepEqual(first.reports.map((line) => line.match(/\d+ model calls?/)?.[0]), ["3 model calls", "2 model calls"]);
  assert.equal(first.calls[0]!.request, first.calls[1]!.request);
  const healed = agentWith({ pages: [page([el("e1", "button", "Add to basket")]), page([], "Basket: 1 item")], data: recorded("Add to cart"), script: { executor: [d("click", "e1"), d("done")], reviewer: [new UnusableAnswer("model answer is not JSON", "{\"verdict\": test"), { verdict: "test-rot", reasoning: "renamed" }] } });
  await healed.agent.do(INTENT);
  assert.match(healed.reports[0]!, /^omniqa: healed step 1 /);
  const twice = agentWith({ pages: [cartPage], script: { executor: [cutOffAnswer(), cutOffAnswer(), d("done")] } });
  await assert.rejects(twice.agent.do(INTENT), /m was cut off at the output limit of 8192 tokens/);
  assert.equal(twice.calls.length, 2);
  const down = agentWith({ pages: [cartPage], script: { executor: [new ModelError("the provider answered HTTP 500", 500), d("done")] } });
  await assert.rejects(down.agent.do(INTENT), /HTTP 500/);
  assert.equal(down.calls.length, 1);
});

const onProduction = (reports: string[]) => reports.filter((m) => m.startsWith("omniqa: explored on production"));

test("on a production-tier environment each step the model explored or healed is reported once more as an explored-on-production line; a replay and the dev tier add none", async () => {
  const CLAIM = "the cart shows one item";
  const live = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], tier: "prod", environment: "live", script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await live.agent.do(INTENT);
  await live.agent.assert(CLAIM);
  assert.deepEqual(onProduction(live.reports), ['omniqa: explored on production (live): step 1 "add the product to the cart"', 'omniqa: explored on production (live): step 2 "the cart shows one item"']);
  const replay = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], tier: "prod", environment: "live", data: structuredClone(live.data) });
  await replay.agent.do(INTENT);
  await replay.agent.assert(CLAIM);
  assert.deepEqual(replay.reports, [], "a replay asks no model and prints nothing");
  const healed = agentWith({ pages: [page([el("e1", "button", "Add to basket")]), page([], "Basket: 1 item")], tier: "prod", environment: "live", data: structuredClone(live.data), script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Basket: 1 item", reasoning: "renamed" }], reviewer: [{ verdict: "test-rot", reasoning: "renamed" }] } });
  await healed.agent.do(INTENT);
  await healed.agent.assert(CLAIM);
  assert.match(healed.reports[0]!, /^omniqa: healed step 1 /);
  assert.match(healed.reports[2]!, /^omniqa: re-verified step 2 /);
  assert.deepEqual(onProduction(healed.reports), ['omniqa: explored on production (live): step 1 "add the product to the cart"', 'omniqa: explored on production (live): step 2 "the cart shows one item"'], "a heal and a re-verification are explorations too");
  const dev = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], tier: "dev", script: { executor: [d("click", "e1"), d("done")] } });
  await dev.agent.do(INTENT);
  assert.deepEqual(onProduction(dev.reports), []);
});

test("first run plans with the executor and writes the recording", async () => {
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [d("click", "e1"), d("done")] } });
  await a.agent.do(INTENT);
  assert.equal(a.calls.length, 2);
  assert.ok(a.calls.every((c) => c.role === "executor"));
  assert.match(a.calls[0]!.request.prompt, /^Step: add the product to the cart\nScreenshot: 1280 × 720 pixels\nActions taken so far in this step:\n/, "the size of the screenshot whose pixels the points are answered in, up front");
  assert.deepEqual(a.data.t![KEY], recorded("Add to cart").t![KEY]);
});

test("later runs replay with zero model calls", async () => {
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: recorded("Add to cart") });
  await a.agent.do(INTENT);
  assert.equal(a.calls.length, 0);
  assert.equal(a.replayed.length, 1);
});

test("with replay off a recorded step plans through the executor on every run, never replays, and leaves the recording as it is; the step ends once the plan has repeated its recording", async () => {
  // Asked again after the click, this executor would go on into the next step (it once picked a time slot there, and the test
  // ended as needing a human): a plan that has repeated its recording is done, and nobody is asked.
  const a = agentWith({ pages: [cartPage, page([el("e2", "button", "Checkout")], "Cart: 1 item")], data: recorded("Add to cart"), replay: false, script: { executor: [d("click", "e1"), d("click", "e2"), d("done")] } });
  await a.agent.do(INTENT);
  assert.deepEqual(a.calls.map((c) => c.role), ["executor"], "one call for the one recorded action, none to hear that the step is done");
  assert.equal(a.replayed.length, 0);
  assert.equal(a.performed.length, 1);
  assert.deepEqual(a.data, recorded("Add to cart"), "the recording stays the reference");
  assert.deepEqual(a.reports, ['omniqa: planned step 1 ("add the product to the cart"): 1 model call']);
  const first = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], replay: false, script: { executor: [d("click", "e1"), d("done")] } });
  await first.agent.do(INTENT);
  assert.deepEqual(first.data, recorded("Add to cart"), "a step without a recording is recorded, so a switch back to replay works at once");
  assert.deepEqual(first.reports, ['omniqa: recorded step 1 ("add the product to the cart"): 2 model calls']);
});

test("with replay off a recorded assert is verified by the model on every run and keeps the evidence its first walk quoted, whatever the page shows now; one without a recording is recorded once", async () => {
  const data = { t: { [CKEY]: { claim: CLAIM, evidence: "Cart: 1 item" } } };
  const shown = agentWith({ pages: [page([], "Shop\nCart: 1 item")], data: structuredClone(data), replay: false, script: { executor: [{ holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await shown.agent.assert(CLAIM);
  assert.equal(shown.calls.length, 1);
  assert.deepEqual(shown.data, data);
  assert.deepEqual(shown.reports, ['omniqa: verified step 1 ("the cart shows one item"): "Cart: 1 item" (1 model call)']);
  const denied = agentWith({ pages: [page([], "Shop\nCart: 1 item")], data: structuredClone(data), replay: false, script: { executor: [{ holds: false, evidence: "", reasoning: "the cart shows a different product" }] } });
  await assert.rejects(denied.agent.assert(CLAIM), /^Error: assertion failed at step 1 \("the cart shows one item"\): the cart shows a different product$/, "the model's verdict counts even while the old evidence shows");
  const moved = agentWith({ pages: [page([], "Basket: 1 item")], data: structuredClone(data), replay: false, script: { executor: [{ holds: true, evidence: "Basket: 1 item", reasoning: "renamed" }] } });
  await moved.agent.assert(CLAIM);
  assert.deepEqual(moved.data, data, "a result worded anew on every run changes no recording");
  assert.deepEqual(moved.reports, ['omniqa: verified step 1 ("the cart shows one item"): "Basket: 1 item" (1 model call)'], "nor is it a line that omniqa test --persist takes for a heal");
  const gone = agentWith({ pages: [page([], "Basket: empty")], data: structuredClone(data), replay: false, script: { executor: [{ holds: false, evidence: "", reasoning: "the basket is empty" }] } });
  await assert.rejects(gone.agent.assert(CLAIM), /^Error: behavior changed at step 1 \("the cart shows one item"\): evidence "Cart: 1 item" is gone and the claim no longer holds: the basket is empty$/);
  const first = agentWith({ pages: [page([], "Shop\nCart: 1 item")], replay: false, script: { executor: [{ holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await first.agent.assert(CLAIM);
  assert.deepEqual(first.data, data, "a switch back to replay has a recording to start from");
});

const icon = (text: string): Action => ({ verb: "click", targets: [{ kind: "role", role: "button", name: "Menu" }], fingerprint: { tag: "button", text } });
const fill = (value: string): Action => ({ verb: "fill", targets: [{ kind: "label", value: "Email" }], fingerprint: { tag: "input", text: "Email", attrs: { type: "email" } }, value });

test("sameAction: the action is the recorded one when a recorded candidate is among those the chosen element resolves to now, its fingerprint holding the way replay checks it; divergence names the first action a fresh plan does not repeat, scroll and wait aside", () => {
  const css = { kind: "css", value: "body > main > button:nth-child(2)" } as const;
  const click = (name: string, extra: Partial<Action> = {}): Action => ({ verb: "click", targets: [{ kind: "role", role: "button", name }, { kind: "text", value: name }, css], fingerprint: { tag: "button", text: name }, ...extra });
  assert.equal(sameAction(click("Add to cart"), click("Add to cart")), true);
  assert.equal(sameAction(click("Add to cart"), click("Checkout", { targets: [{ kind: "role", role: "button", name: "Checkout" }] })), false, "another element");
  assert.equal(sameAction(click("Add to cart"), click("Add to basket")), false, "the css slot is the same, but replay would not accept the renamed button by it: the text no longer holds");
  assert.equal(sameAction(icon(""), icon("Menu")), true, "a role candidate matches by role and name, the visible text may differ");
  assert.equal(sameAction(click("Add to cart"), { ...click("Add to cart"), fingerprint: { tag: "a", text: "Add to cart" } }), false, "the tag must hold");
  assert.equal(sameAction(fill("a@b.test"), fill("a@b.test")), true);
  assert.equal(sameAction(fill("a@b.test"), fill("c@d.test")), false, "another value");
  assert.equal(sameAction({ verb: "navigate", value: "http://app/cart" }, { verb: "navigate", value: "http://app/cart" }), true);
  assert.equal(sameAction({ verb: "navigate", value: "http://app/cart" }, { verb: "navigate", value: "http://app/" }), false);
  assert.equal(sameAction(click("Add to cart"), { ...click("Add to cart"), frame: ["iframe:nth-child(1)"] }), false, "another frame");
  assert.equal(divergence([click("Add to cart")], [{ verb: "scroll", value: "down" }, click("Add to cart"), { verb: "wait" }]), undefined);
  assert.equal(divergence([click("Add to cart"), click("Checkout")], [click("Add to cart"), click("Pay")]), 'action 2: click role button "Pay" instead of click role button "Checkout"');
  assert.equal(divergence([click("Add to cart")], [click("Add to cart"), click("Checkout")]), 'action 2: click role button "Checkout" instead of nothing');
  assert.equal(divergence([click("Add to cart")], []), 'action 1: nothing instead of click role button "Add to cart"');
  // The same action and no answer from the page, where it had one when recorded, is no repeat of it.
  const answered = (reaction?: Reaction): Action => click("Add to cart", reaction === undefined ? {} : { reaction });
  assert.equal(divergence([answered("screen")], [answered("none")]), 'action 1: click role button "Add to cart" changed nothing on the page; when recorded it changed what is on screen');
  assert.deepEqual([divergence([answered("address")], [answered("screen")]), divergence([answered("none")], [answered("none")]), divergence([answered()], [answered("none")])], [undefined, undefined, undefined], "whether the page answered is what counts, where the recording says that it did");
  // A radio or a checkbox is selected by a click or by a check: a fresh plan that takes the other verb on the same element
  // repeats the recording. A run once "healed" such a step, rewrote its recording and opened a pull request for nothing.
  const box = (verb: "click" | "check", role: string, over: Partial<Action> = {}): Action => ({ verb, targets: [{ kind: "role", role, name: "Haircut 45 min" }], fingerprint: { tag: "input", text: "" }, ...over });
  for (const role of ["radio", "checkbox", "switch"]) {
    assert.equal(sameAction(box("click", role), box("check", role)), true, `a ${role} clicked when recorded, checked now`);
    assert.equal(sameAction(box("check", role), box("click", role)), true, `a ${role} checked when recorded, clicked now`);
  }
  assert.equal(divergence([box("click", "radio")], [box("check", "radio")]), undefined);
  const typed = (verb: "click" | "check", type: string): Action => ({ verb, targets: [css], fingerprint: { tag: "input", text: "", attrs: { type } } });
  assert.equal(sameAction(typed("click", "radio"), typed("check", "radio")), true, "known by its type where no role candidate was recorded");
  assert.equal(sameAction(typed("click", "text"), typed("check", "text")), false);
  assert.equal(sameAction(box("click", "radio"), box("check", "radio", { targets: [{ kind: "role", role: "radio", name: "Shave 30 min" }] })), false, "another radio is another action");
  assert.equal(sameAction(click("Add to cart"), click("Add to cart", { verb: "check" })), false, "on a button a check is not a click");
  assert.equal(sameAction(box("click", "radio"), box("check", "radio", { verb: "fill", value: "x" } as Partial<Action>)), false, "only a click and a check stand for each other");
  // A click reads no value, and a check reads it only for "off". A model sometimes answers the option's words as the value of a
  // click: a run took that for a change, asked the reviewer and rewrote the recording, for the next run to do the same the other way.
  assert.equal(sameAction(box("click", "radio"), box("click", "radio", { value: "Haircut 45 min" })), true, "a click with a value nothing reads");
  assert.equal(sameAction(box("click", "radio", { value: "Haircut 45 min" }), box("click", "radio")), true, "and a recording that kept one");
  assert.equal(sameAction(box("check", "radio"), box("click", "radio", { value: "Haircut 45 min" })), true);
  assert.equal(sameAction(click("Add to cart"), click("Add to cart", { value: "Add to cart" })), true, "on a button too");
  assert.equal(divergence([box("click", "radio")], [box("click", "radio", { value: "Haircut 45 min" })]), undefined);
  assert.equal(sameAction(box("check", "checkbox"), box("check", "checkbox", { value: "on" })), true, "a check reads its value only for off");
  assert.equal(sameAction(box("check", "checkbox"), box("check", "checkbox", { value: "off" })), false, "a check that unchecks is another action");
});

test("with replay off a step whose fresh plan differs from the recording goes to the reviewer: test rot rewrites the recording", async () => {
  const a = agentWith({
    pages: [page([el("e1", "button", "Add to basket")]), page([], "Cart: 1 item")],
    data: recorded("Add to cart"),
    replay: false,
    script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "same button, new label" }] },
  });
  await a.agent.do(INTENT);
  assert.deepEqual(a.calls.map((c) => c.role), ["executor", "executor", "reviewer"]);
  assert.match(a.calls[2]!.request.prompt, /^Recorded actions \(this run planned the step afresh and differs from the recording at action 1: click text "Add to basket" instead of click text "Add to cart"\):$/m);
  assert.match(a.calls[2]!.request.prompt, /^Re-plan outcome: done$/m);
  assert.equal((a.data.t![KEY] as { actions: Action[] }).actions[0]?.fingerprint?.text, "Add to basket", "kept current, so a switch back to replay works at once");
  assert.match(a.reports[0]!, /^omniqa: healed step 1 \("add the product to the cart"\) after 3 model calls \(test rot: same button, new label\)\n  this run planned the step afresh and differs from the recording at action 1: /);
  assert.match(a.reports[0]!, /\n  - click text "Add to cart"\n  \+ click text "Add to basket"$/);
});

/** A click on a link as the web engine records it: by its role and name, its text and its place in the page. */
const linkAt = (name: string, css: string): Action => ({ verb: "click", targets: [{ kind: "role", role: "link", name }, { kind: "text", value: name }, { kind: "css", value: css }], fingerprint: { tag: "a", text: name } });
const reviewerSees = (was: Action[], replanned: Action[]): string => reviewerPrompt("click the Try free link in the header", was, "why", replanned, "done", "page text");

test("the reviewer is shown every locator of the recorded element and of the one acted on now, and whether a recorded one still finds it: a look-alike elsewhere is not the recorded control", () => {
  const header = linkAt("Try free", "body > header > a:nth-child(3)");
  // The header's link is gone and the fresh plan clicked the one under the headline: by their names alone the second read as the first, relabelled.
  const hero = linkAt("Try 14 days free", "body > main > section:nth-child(1) > a");
  assert.match(reviewerSees([header], [hero]), /^Recorded actions \(why\):\n1\. click role link "Try free" \(also text "Try free", css "body > header > a:nth-child\(3\)"\)\nRe-planned actions on the current page:\n1\. click role link "Try 14 days free" \(also text "Try 14 days free", css "body > main > section:nth-child\(1\) > a"\)\nNo element the re-plan acted on is found by a locator of recorded action 1\.\nRe-plan outcome: done$/m);
  // The same link under new words: its place in the page still finds it.
  const relabelled = linkAt("Start free", "body > header > a:nth-child(3)");
  assert.match(reviewerSees([header], [relabelled]), /\nThe element re-planned action 1 acted on is still found by a locator of recorded action 1: css "body > header > a:nth-child\(3\)"\.\nRe-plan outcome: done$/m);
  // The recorded element reached one action later (a menu opened first) is found all the same; an action the re-plan repeats needs no line.
  const menu = linkAt("Menu", "body > header > button");
  assert.match(reviewerSees([header], [menu, { ...header, verb: "check" }]), /\nThe element re-planned action 2 acted on is still found by a locator of recorded action 1: role link "Try free", text "Try free", css "body > header > a:nth-child\(3\)"\.\n/);
  assert.doesNotMatch(reviewerSees([header, linkAt("Next", "body > main > a")], [header, hero]), /recorded action 1/);
  assert.match(reviewerSees([header, linkAt("Next", "body > main > a")], [header, hero]), /\nNo element the re-plan acted on is found by a locator of recorded action 2\.\n/);
  // The same words in another frame are another element.
  assert.match(reviewerSees([header], [{ ...relabelled, frame: ["iframe"] }]), /\nNo element the re-plan acted on is found by a locator of recorded action 1\.\n/);
  // Nothing was acted on (a blocked plan, a navigate): nothing to compare, and the outcome says the rest.
  assert.doesNotMatch(reviewerSees([header], []), /found by a locator/);
  assert.doesNotMatch(reviewerSees([header], [{ verb: "navigate", value: "/start" }]), /found by a locator/);
  assert.match(REVIEWER_SYSTEM, /A line under the re-planned actions says whether an element the re-plan acted on is the one a recorded action names, as a lookup on the page found it, or stands where that one stood under other words\.\nAn element the re-plan acted on is the recorded one only where the evidence shows it: that line, or knowledge that says so\./);
  assert.match(REVIEWER_SYSTEM, /never that an element was renamed, moved or removed unless it shows that/);
});

test("with replay off a divergent step the reviewer calls a behaviour change fails and keeps the recording; unsure asks for a human; a blocked fresh plan is judged too", async () => {
  const changed = agentWith({
    pages: [page([el("e1", "link", "Home")])],
    data: recorded("Add to cart"),
    replay: false,
    script: { executor: [d("blocked", "", "", "there is no way to add anything")], reviewer: [{ verdict: "behavior-changed", reasoning: "the shop no longer sells this" }] },
  });
  await assert.rejects(changed.agent.do(INTENT), /^Error: behavior changed at step 1 \("add the product to the cart"\): the shop no longer sells this$/);
  assert.match(changed.calls[1]!.request.prompt, /Re-plan outcome: blocked: there is no way to add anything/);
  assert.match(changed.calls[1]!.request.prompt, /differs from the recording at action 1: nothing instead of click text "Add to cart"/);
  assert.deepEqual(changed.data, recorded("Add to cart"));
  const unsure = agentWith({
    pages: [page([el("e1", "button", "Add to basket")]), page([])],
    data: recorded("Add to cart"),
    replay: false,
    script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "unsure", reasoning: "could be either" }] },
  });
  await assert.rejects(unsure.agent.do(INTENT), /needs human review at step 1.*could be either/);
  assert.deepEqual(unsure.data, recorded("Add to cart"));
});

test("replay off where exploration is off is refused before any step: nothing could run", () => {
  assert.throws(() => agentWith({ pages: [cartPage], replay: false, explore: false }), /^Error: replay is off and exploration is off for environment "staging": every step would plan through the model, so nothing could run$/);
});

test("a miss on an explore-off environment fails as stale without calling a model", async () => {
  const a = agentWith({ pages: [page([el("e1", "button", "Add to basket")])], data: recorded("Add to cart"), explore: false });
  await assert.rejects(a.agent.do(INTENT), /recording stale at step 1/);
  assert.equal(a.calls.length, 0);
});

test("a miss where exploration is allowed re-plans and a test-rot verdict updates the recording", async () => {
  const renamed = page([el("e1", "button", "Add to basket")]);
  const a = agentWith({
    pages: [renamed, page([], "Cart: 1 item")],
    data: recorded("Add to cart"),
    script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "same button, new label" }] },
  });
  await a.agent.do(INTENT);
  assert.deepEqual(a.calls.map((c) => c.role), ["executor", "executor", "reviewer"]);
  assert.match(a.calls[2]!.request.prompt, /Re-plan outcome: done/);
  assert.match(a.calls[2]!.request.prompt, /Recorded actions \(replay missed action 1: no element named Add to cart\):/);
  assert.equal(a.calls[2]!.request.images, undefined, "the reviewer reads no screenshot");
  assert.equal((a.data.t![KEY] as { actions: Action[] }).actions[0]?.fingerprint?.text, "Add to basket");
  assert.equal(a.reports.length, 1);
  assert.match(a.reports[0]!, /test rot: same button, new label/);
  assert.match(a.reports[0]!, /\n  replay missed action 1: no element named Add to cart\n/);
  assert.match(a.reports[0]!, /- click text "Add to cart"/);
  assert.match(a.reports[0]!, /\+ click text "Add to basket"/);
});

test("a behavior-changed verdict fails with the reasoning and keeps the recording", async () => {
  const a = agentWith({
    pages: [page([el("e1", "link", "Home")])],
    data: recorded("Add to cart"),
    script: { executor: [d("blocked", "", "", "there is no way to add anything")], reviewer: [{ verdict: "behavior-changed", reasoning: "the shop no longer sells this" }] },
  });
  await assert.rejects(a.agent.do(INTENT), /behavior changed at step 1.*the shop no longer sells this/);
  assert.match(a.calls[1]!.request.prompt, /Re-plan outcome: blocked: there is no way to add anything/);
  assert.deepEqual(a.data, recorded("Add to cart"));
});

test("an unsure verdict fails and asks for a human", async () => {
  const a = agentWith({
    pages: [page([el("e1", "button", "Add to basket")]), page([])],
    data: recorded("Add to cart"),
    script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "unsure", reasoning: "could be either" }] },
  });
  await assert.rejects(a.agent.do(INTENT), /needs human review at step 1.*could be either/);
});

test("a step a person names is recorded anew (--rerecord): planned from its words as on the test's first run, with no reviewer asked and where exploring is off, and what it did is its recording; an assert so named is verified anew; no other step is touched", async () => {
  // Seen on a real product: a button recorded as the first of two, on a page that has one now. The executor pressed it, the reviewer
  // was unsure, and the run ended on `needs human review`: a person who saw that the product was right had a recording file to edit.
  const renamed = (): Snapshot[] => [page([el("e1", "button", "Add to basket")]), page([], "Basket: 1 item")];
  const named = agentWith({ pages: renamed(), data: recorded("Add to cart"), explore: false, rerecord: [1], script: { executor: [d("click", "e1"), d("done")] } });
  await named.agent.do(INTENT);
  assert.deepEqual([named.calls.map((call) => call.role), named.replayed], [["executor", "executor"], []], "no reviewer, and nothing of the old recording is tried");
  assert.doesNotMatch(named.calls[0]!.request.prompt, /Add to cart/, "planned from the step's words: the old recording is not the executor's to follow");
  assert.deepEqual(named.data, recorded("Add to basket"));
  assert.deepEqual(named.reports, ['omniqa: re-recorded step 1 ("add the product to the cart") after 2 model calls (--rerecord: no reviewer was asked)\n  - click text "Add to cart"\n  + click text "Add to basket"']);
  // A plan that does not get the step done records nothing, and fails as any step does.
  const stuck = agentWith({ pages: renamed(), data: recorded("Add to cart"), rerecord: [1], script: { executor: [d("blocked", "", "", "there is no such button")] } });
  await assert.rejects(stuck.agent.do(INTENT), /^Error: blocked at step 1 /);
  assert.deepEqual(stuck.data, recorded("Add to cart"));
  // One that has no recording yet is recorded as on any first run, and says so.
  const first = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], explore: false, rerecord: [1], script: { executor: [d("click", "e1"), d("done")] } });
  await first.agent.do(INTENT);
  assert.deepEqual([first.data, first.reports], [recorded("Add to cart"), ['omniqa: recorded step 1 ("add the product to the cart"): 2 model calls']]);
  // An assert so named is verified as on the test's first run, and its evidence takes the old one's place.
  const CLAIM = "the cart shows one item";
  const proven = (evidence: string) => ({ t: { ...recorded("Add to cart").t, [stepKey(1, CLAIM)]: { claim: CLAIM, evidence } } });
  const again = agentWith({ pages: [cartPage, page([], "Basket: 1 item")], data: proven("Cart: 1 item"), explore: false, rerecord: [2], script: { executor: [{ holds: true, evidence: "Basket: 1 item", reasoning: "shown" }] } });
  await again.agent.do(INTENT);
  await again.agent.assert(CLAIM);
  assert.deepEqual([again.data, again.replayed.length], [proven("Basket: 1 item"), 1], "the step before it replays");
  assert.deepEqual(again.reports, ['omniqa: re-recorded step 2 ("the cart shows one item"): evidence "Cart: 1 item" -> "Basket: 1 item" (--rerecord: shown; 1 model call)']);
  // A claim that does not hold fails, and what was recorded stays.
  const wrong = agentWith({ pages: [cartPage, page([], "Basket: 1 item")], data: proven("Cart: 1 item"), explore: false, rerecord: [2], script: { executor: [{ holds: false, evidence: "", reasoning: "the cart is empty" }] } });
  await wrong.agent.do(INTENT);
  await assert.rejects(wrong.agent.assert(CLAIM), /^Error: assertion failed at step 2 .*the cart is empty$/);
  assert.deepEqual(wrong.data, proven("Cart: 1 item"));
  // A step that is not named is what it is on any run: it replays, and one without a recording is not planned where exploring is off.
  const other = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: recorded("Add to cart"), explore: false, rerecord: [3] });
  await other.agent.do(INTENT);
  assert.deepEqual([other.calls.length, other.replayed.length, other.reports], [0, 1, []]);
  await assert.rejects(other.agent.do("open the cart"), /^Error: no recording for step 2 .* exploration is off/);
});

/** The pages of a shop as a test of three steps walks them: its front, a product, the cart with the product in it, the checkout. */
const shopWalk = (add = "Add to cart"): Snapshot[] => [page([el("e1", "button", "Shop")]), page([el("e1", "button", add), el("e2", "link", "Checkout")]), page([el("e2", "link", "Checkout")], "Cart: 1 item"), page([], "Checkout")];
/** A click as the fake engine's recording keeps it. */
const textClick = (name: string) => ({ verb: "click", targets: [{ kind: "text", value: name }], fingerprint: { tag: "button", text: name }, reaction: "screen" });

test("a steps function (within): its steps are recorded under the function's name and counted from the first there, its call is one step of the test, and another test that calls it replays it with no model; a step of it that fails names it, a person names one of its steps to record anew, and it calls no other", async () => {
  // Seen on a real product: two tests of one flow each recorded the flow's steps, planned apart and healed apart, and one passed where the other did not.
  const [OPEN, SEEN, PAY] = ["open the shop", "the cart shows one item", "go to the checkout"];
  const addToCart = async (agent: ReturnType<typeof agentWith>["agent"]) => { await agent.do(INTENT); await agent.assert(SEEN); };
  const flow = async (agent: ReturnType<typeof agentWith>["agent"]) => { await agent.do(OPEN); await agent.within("addToCart", () => addToCart(agent)); await agent.do(PAY); };
  const plans = () => ({ executor: [d("click", "e1"), d("done"), d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }, d("click", "e2"), d("done")] });
  const first = agentWith({ pages: shopWalk(), script: plans() });
  await flow(first.agent);
  assert.deepEqual(first.data, {
    t: { [stepKey(0, OPEN)]: { intent: OPEN, actions: [textClick("Shop")] }, [stepKey(1, "agent.steps.addToCart")]: { steps: "addToCart" }, [stepKey(2, PAY)]: { intent: PAY, actions: [textClick("Checkout")] } },
    addToCart: { [stepKey(0, INTENT)]: { intent: INTENT, actions: [textClick("Add to cart")] }, [stepKey(1, SEEN)]: { claim: SEEN, evidence: "Cart: 1 item" } },
  });
  assert.deepEqual(first.reports.map((line) => line.replace(/\):? .*$/s, ")")), ['omniqa: recorded step 1 ("open the shop")', 'omniqa: recorded step 1 of addToCart ("add the product to the cart")', 'omniqa: verified step 2 of addToCart ("the cart shows one item")', 'omniqa: recorded step 3 ("go to the checkout")']);
  // Another test that calls the function: its own steps are planned, the function's are replayed.
  const second = agentWith({ pages: shopWalk(), data: { addToCart: structuredClone(first.data.addToCart!) }, script: { executor: [d("click", "e1"), d("done"), d("click", "e2"), d("done")] } });
  await flow(second.agent);
  assert.deepEqual([second.calls.length, second.replayed.map((action) => action.fingerprint?.text), second.data.addToCart], [4, ["Add to cart"], first.data.addToCart]);
  // Where nothing may be planned, all of it replays.
  const cached = agentWith({ pages: shopWalk(), data: structuredClone(first.data), explore: false });
  await flow(cached.agent);
  assert.deepEqual([cached.calls.length, cached.replayed.length, cached.reports], [0, 3, []]);
  // A step of the function that fails says whose step it is, and the test goes on counting its own steps where the call stood.
  const renamed = agentWith({ pages: shopWalk("Add to basket"), data: structuredClone(first.data), explore: false });
  await renamed.agent.do(OPEN);
  await assert.rejects(renamed.agent.within("addToCart", () => addToCart(renamed.agent)), /^Error: recording stale at step 1 of addToCart \("add the product to the cart"\)/);
  await renamed.agent.do(PAY);
  assert.deepEqual(renamed.replayed.map((action) => action.fingerprint?.text), ["Shop", "Add to cart", "Checkout"]);
  // A person names a step of the function by the function's name: the test's own step of that number is another step.
  const named = agentWith({ pages: shopWalk("Add to basket"), data: structuredClone(first.data), explore: false, rerecord: ["addToCart:1"], script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await flow(named.agent);
  assert.deepEqual(named.reports, ['omniqa: re-recorded step 1 of addToCart ("add the product to the cart") after 2 model calls (--rerecord: no reviewer was asked)\n  - click text "Add to cart"\n  + click text "Add to basket"']);
  assert.deepEqual([named.data.addToCart![stepKey(0, INTENT)], named.data.t], [{ intent: INTENT, actions: [textClick("Add to basket")] }, first.data.t]);
  const own = agentWith({ pages: shopWalk("Add to basket"), data: structuredClone(first.data), explore: false, rerecord: [1], script: { executor: [d("click", "e1"), d("done")] } });
  await own.agent.do(OPEN);
  await assert.rejects(own.agent.within("addToCart", () => addToCart(own.agent)), /^Error: recording stale at step 1 of addToCart /);
  assert.match(own.reports[0]!, /^omniqa: re-recorded step 1 \("open the shop"\) /);
  // A call that a hand moved in its test (a step was put before it) is found again as a step is, and what is recorded after it moves with it.
  const moved = agentWith({ pages: shopWalk(), data: { t: { [stepKey(0, "agent.steps.addToCart")]: { steps: "addToCart" }, [stepKey(1, PAY)]: first.data.t![stepKey(2, PAY)]! }, addToCart: structuredClone(first.data.addToCart!) }, script: { executor: [d("click", "e1"), d("done")] } });
  await flow(moved.agent);
  assert.deepEqual([moved.calls.length, moved.data], [2, first.data]);
  assert.deepEqual(moved.reports.map((line) => line.replace(/^(omniqa: recorded [^:]*\)):? .*$/s, "$1")), ['omniqa: recorded step 1 ("open the shop")', 'omniqa: moved step 2 ("agent.steps.addToCart"): it was recorded as step 1, and the recording after it moved with it; no model was asked']);
  // A steps function calls no other, and a name no steps file has is said.
  await assert.rejects(first.agent.within("a", () => first.agent.within("b", async () => undefined)), /^Error: omniqa: agent\.steps\.b was called inside agent\.steps\.a: a steps function calls no other steps function$/);
  await assert.rejects(first.agent.within("nope", async () => undefined), /^Error: omniqa: agent\.steps\.nope: no steps function of that name$/);
});

test("the engine is given the step's words with every action it does: planned first, replayed, and planned again after a miss", async () => {
  const given: string[] = [];
  const telling = (pages: Snapshot[]): Engine => {
    const { engine } = fakeEngine(pages);
    return { ...engine, perform: (decision, snapshot, step) => (given.push(`perform: ${step}`), engine.perform(decision, snapshot)), replay: (action, before, step) => (given.push(`replay: ${step}`), engine.replay(action, before)) };
  };
  const first = agentWith({ pages: [], engine: telling([cartPage, page([], "Cart: 1 item")]), script: { executor: [d("click", "e1"), d("done")] } });
  await first.agent.do(INTENT);
  await agentWith({ pages: [], engine: telling([cartPage, page([], "Cart: 1 item")]), data: structuredClone(first.data) }).agent.do(INTENT);
  const renamed = telling([page([el("e1", "button", "Add to basket")]), page([], "Basket: 1 item")]);
  await agentWith({ pages: [], engine: renamed, data: structuredClone(first.data), script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "renamed" }] } }).agent.do(INTENT);
  assert.deepEqual(given, ["perform", "replay", "replay", "perform"].map((call) => `${call}: ${INTENT}`));
});

test("--heal forces a re-plan on a miss even where exploration is off", async () => {
  const a = agentWith({
    pages: [page([el("e1", "button", "Add to basket")]), page([])],
    data: recorded("Add to cart"),
    explore: false,
    heal: true,
    script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "renamed" }] },
  });
  await a.agent.do(INTENT);
  assert.equal(a.calls.length, 3);
});

test("no recording with exploration off fails before any model call", async () => {
  const a = agentWith({ pages: [cartPage], explore: false });
  await assert.rejects(a.agent.do(INTENT), /no recording for step 1.*exploration is off for environment "staging"/);
  assert.equal(a.calls.length, 0);
});

test("blocked on a first run fails with the reason", async () => {
  const a = agentWith({ pages: [cartPage], script: { executor: [d("blocked", "", "", "no such product")] } });
  await assert.rejects(a.agent.do(INTENT), /blocked at step 1.*no such product/);
  assert.equal(a.data.t, undefined);
});

test("the step budget bounds planning", async () => {
  const a = agentWith({ pages: [cartPage], stepBudget: 2, script: { executor: [d("click", "e1"), d("click", "e2"), d("done")] } });
  await assert.rejects(a.agent.do(INTENT), /step budget of 2 exhausted/);
  assert.equal(a.calls.length, 2);
});

test("an invalid ref is reported back to the model and not recorded", async () => {
  const a = agentWith({ pages: [cartPage, page([])], script: { executor: [d("click", "e9"), d("click", "e1"), d("done")] } });
  await a.agent.do(INTENT);
  assert.match(a.calls[1]!.request.prompt, /Last attempt failed: .*e9/);
  assert.doesNotMatch(a.calls[2]!.request.prompt, /Last attempt failed/);
  assert.equal((a.data.t![KEY] as { actions: Action[] }).actions.length, 1);
});

test("steps and keys advance across do and assert calls", async () => {
  const a = agentWith({
    pages: [cartPage, page([], "Cart: 1 item")],
    script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] },
  });
  await a.agent.do(INTENT);
  await a.agent.assert("the cart shows one item");
  assert.deepEqual(Object.keys(a.data.t!), [KEY, stepKey(1, "the cart shows one item")]);
});

test("executorPrompt renders the documented table", () => {
  const snap: Snapshot = {
    url: "http://app/x", title: "Shop", text: "Hello\nWorld",
    elements: [el("e1", "link", "Home"), el("e2", "textbox", "Email", { value: "" }), el("e3", "combobox", "Country", { value: "US", options: ["US", "DE"] }), el("e4", "checkbox", "Agree", { checked: false })],
    canScrollDown: true, canScrollUp: false,
  };
  const taken: Action[] = [{ verb: "click", targets: [{ kind: "role", role: "button", name: "Add to cart" }] }];
  const prompt = executorPrompt("buy", taken, snap, "ref \"e9\" is not in the table");
  assert.equal(prompt, [
    "Step: buy",
    "Actions taken so far in this step:",
    '1. click role button "Add to cart"',
    'Last attempt failed: ref "e9" is not in the table',
    "Page: http://app/x — Shop",
    "Elements:",
    "e1 | link | Home",
    'e2 | textbox | Email | value=""',
    'e3 | combobox | Country | value="US" | options: US, DE',
    "e4 | checkbox | Agree | checked=false",
    "Scroll: can scroll down",
    "Visible text:",
    "Hello",
    "World",
  ].join("\n"));
  assert.match(executorPrompt("buy", [], snap), /Actions taken so far in this step:\nnone\n/);
});

test("rows that read the same say where they are in the executor's table, in the screenshot's pixels: buttons without words, links of the same words, whatever else a row shows; a row like no other says no place, nor does one its engine did not place, nor any row a verifier reads, and a row that moved is no change of the screen", () => {
  const rows = [
    el("e1", "button", "button", { at: { x: 1072, y: 1114 } }),
    el("e2", "button", "button", { at: { x: 1134.6, y: 1114 } }),
    el("e3", "button", "Regenerate", { at: { x: 1240, y: 1114 } }),
    el("e4", "link", "Read more", { href: "http://app/a", at: { x: 200, y: 300 } }),
    el("e5", "link", "Read more", { href: "http://app/b", at: { x: 200, y: 700 } }),
    // a link that reads "button" is no button: another kind is another reading
    el("e6", "link", "button", { at: { x: 40, y: 40 } }),
    el("e7", "button", "Delete", { enabled: false, at: { x: 900, y: 300 } }),
    el("e8", "button", "Delete"),
  ];
  const thread = page(rows, "Hello");
  assert.deepEqual(tableOf(executorPrompt("give the last reply a thumbs-up", [], thread, undefined, undefined, undefined, { width: 640, height: 360, scale: 0.5 })), [
    "e1 | button | button | at 536, 557",
    "e2 | button | button | at 567, 557",
    "e3 | button | Regenerate",
    "e4 | link | Read more | href=/a | at 100, 150",
    "e5 | link | Read more | href=/b | at 100, 350",
    "e6 | link | button",
    "e7 | button | Delete | disabled | at 450, 150",
    "e8 | button | Delete",
  ]);
  assert.deepEqual(tableOf(executorPrompt("give the last reply a thumbs-up", [], thread, undefined, undefined, undefined, { width: 640, height: 360 })).filter((line) => line.includes(" | at ")), [], "without the screenshot's scale there are no pixels to say a place in");
  assert.deepEqual(tableOf(verifierPrompt("the last reply has a thumbs-up", thread, { width: 640, height: 360 })).filter((line) => line.includes(" | at ")), [], "a verifier names no row");
  assert.equal(reactionOf(thread, page(rows.map((e) => ({ ...e, at: { x: 1, y: 1 } })), "Hello")), "none");
});

test("a click takes no value: one the executor wrote anyway, a place it read off the table, is neither handed to the engine nor recorded", async () => {
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [d("click", "e1", "488, 580"), d("done")] } });
  await a.agent.do(INTENT);
  assert.deepEqual(a.performed.map((p) => [p.verb, p.value]), [["click", ""]]);
  assert.deepEqual((a.data.t![KEY] as DoEntry).actions.map((action) => [action.verb, action.value]), [["click", undefined]]);
  // Every other verb's value is its own: a field's text stays what the executor wrote.
  const typed = agentWith({ pages: [page([el("e1", "textbox", "Coupon", { value: "" })]), page([el("e1", "textbox", "Coupon", { value: "SAVE" })])], script: { executor: [d("fill", "e1", "SAVE"), d("done")] } });
  await typed.agent.do("enter the coupon SAVE");
  assert.deepEqual(typed.performed.map((p) => [p.verb, p.value]), [["fill", "SAVE"]]);
});

test("a place in the executor's table is in the pixels of the screenshot it is sent with: the engine's page units times that screenshot's scale, as its own point is read", async () => {
  const twins = page([el("e1", "button", "button", { at: { x: 200, y: 80 } }), el("e2", "button", "button", { at: { x: 260, y: 80 } })]);
  const a = agentWith({ pages: [twins, page([], "Thanks for your feedback")], scale: 0.5, script: { executor: [d("click", "e2", "", "because", { x: 130, y: 40 }), d("done")] } });
  await a.agent.do("give the reply a thumbs-up");
  assert.match(a.calls[0]!.request.prompt, /\ne1 \| button \| button \| at 100, 40\ne2 \| button \| button \| at 130, 40\n/);
  assert.deepEqual(a.performed.map((p) => [p.ref, p.x, p.y]), [["e2", 260, 80]]);
});

const CLAIM = "the cart shows one item";
const CKEY = stepKey(0, CLAIM);
const redact = (t: string) => t.split("demo@shop.test").join("[redacted]");

test("a step on an element whose words hold an account value is recorded with a gap there, and the element is still the recorded one when the step is planned again", async () => {
  const account = () => [page([el("e1", "link", "Sign out demo@shop.test")]), page([], "Signed out")];
  const first = agentWith({ pages: account(), script: { executor: [d("click", "e1"), d("done")] }, redact });
  await first.agent.do("sign out");
  const key = stepKey(0, "sign out");
  assert.deepEqual(first.data.t![key], { intent: "sign out", actions: [{ verb: "click", targets: [{ kind: "text", value: "Sign out [redacted]" }], fingerprint: { tag: "button", text: "Sign out [redacted]" }, reaction: "screen" }] });
  // Planned afresh (replay off), the executor's click on that link is the recorded action: no reviewer is asked whether the test rotted.
  const again = agentWith({ pages: account(), data: first.data as Record<string, Record<string, Entry>>, replay: false, script: { executor: [d("click", "e1"), d("done")] }, redact });
  await again.agent.do("sign out");
  assert.deepEqual(again.calls.map((c) => c.role), ["executor"]);
  // Another element is another action, gap or not.
  const other = agentWith({ pages: [page([el("e1", "link", "Delete demo@shop.test")]), page([], "Gone")], data: first.data as Record<string, Record<string, Entry>>, replay: false, script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "behavior-changed", reasoning: "the link deletes the account now" }] }, redact });
  await assert.rejects(other.agent.do("sign out"), /behavior changed at step 1/);
});

test("assert records the evidence the model quoted", async () => {
  const a = agentWith({ pages: [page([], "Cart: 1 item")], script: { executor: [{ holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await a.agent.assert(CLAIM);
  assert.deepEqual(a.data.t![CKEY], { claim: CLAIM, evidence: "Cart: 1 item" });
  assert.match(a.calls[0]!.request.prompt, /Claim: the cart shows one item/);
});

test("an assert whose evidence the page says nowhere records nothing and says so at once: the verifier read it off the picture, and no replay would find it", async () => {
  // A chat's message box showed its hint in the picture alone. The quote was recorded, the test's first run found it on no page
  // and asked the verifier again, and the test's reviewer sent the test back for it a round of the writer later.
  const HINT = "the message box shows the hint Chat with me...";
  const a = agentWith({ pages: [page([el("e1", "textbox", "")], "Ada\nHello there")], script: { executor: [{ holds: true, evidence: "Chat with me...", reasoning: "the box shows its hint" }] } });
  await a.agent.assert(HINT);
  assert.equal(a.data.t, undefined);
  assert.deepEqual(a.reports, [
    `omniqa: nothing recorded for step 1 ("${HINT}"): the page says "Chat with me..." neither in its text nor in its table (a picture's words, a field's hint), so no replay finds it and every run asks the model: word the claim for what the page says in words`,
    `omniqa: verified step 1 ("${HINT}"): "Chat with me..." (1 model call)`,
  ]);
  // What a row of the table says is on the page.
  const named = agentWith({ pages: [page([el("e1", "textbox", "Chat with me...")], "Ada\nHello there")], script: { executor: [{ holds: true, evidence: "Chat with me...", reasoning: "the box shows its hint" }] } });
  await named.agent.assert(HINT);
  assert.deepEqual(named.data.t![stepKey(0, HINT)], { claim: HINT, evidence: "Chat with me..." });
});

test("assert fails with the model's reasoning when the claim does not hold", async () => {
  const a = agentWith({ pages: [page([], "Cart: 0 items")], script: { executor: [{ holds: false, evidence: "", reasoning: "the cart is empty" }] } });
  await assert.rejects(a.agent.assert(CLAIM), /assertion failed at step 1.*the cart is empty/);
  assert.equal(a.data.t, undefined);
});

test("assert replays by checking the evidence is still visible, with zero model calls", async () => {
  const a = agentWith({ pages: [page([], "Shop\nCart:  1 item\nMore")], data: { t: { [CKEY]: { claim: CLAIM, evidence: "Cart: 1 item" } } } });
  await a.agent.assert(CLAIM);
  assert.equal(a.calls.length, 0);
});

test("an assert that fails says why with an account value in the verifier's words redacted: its error is what state.json, a CI annotation and a sync's commit text carry", async () => {
  const failing = agentWith({ pages: [page([], "Logged in as demo@shop.test")], script: { executor: [{ holds: false, evidence: "", reasoning: "the page greets demo@shop.test and shows no cart" }] }, redact });
  await assert.rejects(failing.agent.assert(CLAIM), /^Error: assertion failed at step 1 \("the cart shows one item"\): the page greets \[redacted\] and shows no cart$/);
  // A recorded claim whose evidence is gone and that no longer holds.
  const changed = agentWith({ pages: [page([], "Welcome, guest")], data: { t: { [CKEY]: { claim: CLAIM, evidence: "Cart: 1 item" } } }, script: { executor: [{ holds: false, evidence: "", reasoning: "demo@shop.test was signed out" }] }, redact, heal: true });
  await assert.rejects(changed.agent.assert(CLAIM), /^Error: behavior changed at step 1 \("the cart shows one item"\): evidence "Cart: 1 item" is gone and the claim no longer holds: \[redacted\] was signed out$/);
  // A step the reviewer calls a behaviour change, or hands to a human, in words that quote the page.
  for (const [verdict, said] of [["behavior-changed", "behavior changed"], ["unsure", "needs human review"]] as const) {
    const step = agentWith({ pages: [page([el("e1", "link", "Home")])], data: recorded("Add to cart"), script: { executor: [d("blocked", "", "", "nothing to add")], reviewer: [{ verdict, reasoning: "demo@shop.test sees no shop" }] }, redact });
    await assert.rejects(step.agent.do(INTENT), new RegExp(`^Error: ${said} at step 1 \\("add the product to the cart"\\): \\[redacted\\] sees no shop$`));
  }
  // A recording made before its evidence was redacted (an older version's) names the value: the stale error does not repeat it.
  const stale = agentWith({ pages: [page([], "Welcome, guest")], data: { t: { [CKEY]: { claim: CLAIM, evidence: "Logged in as demo@shop.test" } } }, explore: false, redact });
  await assert.rejects(stale.agent.assert(CLAIM), /^Error: recording stale at step 1 \("the cart shows one item"\): evidence "Logged in as \[redacted\]" is no longer visible; /);
});

test("redact hides an account value or a secret in the evidence an assert records and reports; the replay reads [redacted] as a gap, and an evidence that is all redaction re-verifies", async () => {
  const a = agentWith({ pages: [page([], "Logged in as demo@shop.test")], script: { executor: [{ holds: true, evidence: "Logged in as demo@shop.test", reasoning: "greeted" }] }, redact });
  await a.agent.assert(CLAIM);
  assert.deepEqual(a.data.t![CKEY], { claim: CLAIM, evidence: "Logged in as [redacted]" });
  assert.deepEqual(a.reports, ['omniqa: verified step 1 ("the cart shows one item"): "Logged in as [redacted]" (1 model call)']);
  const replay = agentWith({ pages: [page([], "Shop\nLogged in as demo@shop.test\nMore")], data: structuredClone(a.data), explore: false });
  await replay.agent.assert(CLAIM);
  assert.equal(replay.calls.length, 0, "the text around the redaction is what the replay checks");
  const gone = agentWith({ pages: [page([], "Welcome, guest")], data: structuredClone(a.data), explore: false });
  await assert.rejects(gone.agent.assert(CLAIM), /recording stale at step 1/);
  const bare = agentWith({ pages: [page([], "demo@shop.test")], data: { t: { [CKEY]: { claim: CLAIM, evidence: "[redacted]" } } }, script: { executor: [{ holds: true, evidence: "demo@shop.test", reasoning: "shown" }] }, redact });
  await bare.agent.assert(CLAIM);
  assert.equal(bare.calls.length, 1, "nothing but a redaction proves nothing on a replay: the verifier looks again");
});

test("a quote the verifier left words out of is read as the page's words around the gap: its ellipsis is on no page, and what stands before and after it has to be", async () => {
  const ORDERS = "Your orders\nOrder 1042, placed on Monday, is on its way\nHelp";
  const kept = (evidence: string) => ({ t: { [CKEY]: { claim: CLAIM, evidence } } });
  for (const evidence of ["Order 1042 … is on its way", "Order 1042 ... is on its way", "Order 1042 [...] is on its way", "Order 1042 […] is on its way", "… is on its way"]) {
    const replay = agentWith({ pages: [page([], ORDERS)], data: kept(evidence), explore: false });
    await replay.agent.assert(CLAIM);
    assert.equal(replay.calls.length, 0, evidence);
  }
  const gone = agentWith({ pages: [page([], "Your orders\nOrder 1042, placed on Monday, was cancelled")], data: kept("Order 1042 … is on its way"), explore: false });
  await assert.rejects(gone.agent.assert(CLAIM), /recording stale at step 1/);
  // Dots the page writes itself are quoted with it, and found as before.
  const own = agentWith({ pages: [page([], "Making your picture... done")], data: kept("Making your picture... done"), explore: false });
  await own.agent.assert(CLAIM);
  assert.equal(own.calls.length, 0);
  const bare = agentWith({ pages: [page([], ORDERS)], data: kept("…"), script: { executor: [{ holds: true, evidence: "is on its way", reasoning: "shown" }] } });
  await bare.agent.assert(CLAIM);
  assert.equal(bare.calls.length, 1, "nothing but a gap proves nothing on a replay: the verifier looks again");
});

test("a quote the verifier put together from several places of the page is recorded as its parts, one a line, and a later run finds them with no model: parts joined by a dash or by nothing at all, one in quote marks, one behind an ellipsis, as verifiers wrote of a dialog's heading, its buttons and its note; one whose parts the page does not say is not recorded, and a recorded quote is looked for as it stands", async () => {
  const DIALOG = ["Choose payment method", "Continue with card", "Pay with", "Pay with", "Pay with Crypto", "You will be charged USD 359.88 today. Your subscription renews automatically every 12 months at USD 359.88. Cancel anytime.", "Pay with card", "Shop Pro -70% OFF", "$359.88 / 12 months", "Total", "$ 359.88", "Card Number", "Pay $359.88"].join("\n");
  const NOTE = "You will be charged USD 359.88 today. Your subscription renews automatically every 12 months at USD 359.88.";
  const verified = (evidence: string) => agentWith({ pages: [page([], DIALOG)], script: { executor: [{ holds: true, evidence, reasoning: "shown" }] } });
  for (const [evidence, parts] of [
    [`Choose payment method Continue with card Pay with Crypto ${NOTE}`, ["Choose payment method Continue with card", `Pay with Crypto ${NOTE}`]],
    ["Choose payment method — Continue with card — Pay with Crypto — You will be charged USD 359.88 today.", ["Choose payment method", "Continue with card", "Pay with Crypto", "You will be charged USD 359.88 today."]],
    ["Pay with card - Shop Pro -70% OFF - Total – $ 359.88", ["Pay with card", "Shop Pro -70% OFF", "Total", "$ 359.88"]],
    ["$359.88 / 12 months Total $ 359.88 Pay $359.88", ["$359.88 / 12 months Total $ 359.88", "Pay $359.88"]],
    [`Choose payment method; "${NOTE}"`, ["Choose payment method", NOTE]],
    ["Pay with card ... Shop Pro -70% OFF $359.88 / 12 months Pay $359.88", ["Pay with card", "Shop Pro -70% OFF $359.88 / 12 months", "Pay $359.88"]],
    // What the page says as it stands is kept as it stands, a line's own dash and several lines one after another among it.
    ["Shop Pro -70% OFF $359.88 / 12 months", ["Shop Pro -70% OFF $359.88 / 12 months"]],
    ["Total; $ 359.88", ["Total; $ 359.88"]],
  ] as const) {
    const a = verified(evidence);
    await a.agent.assert(CLAIM);
    assert.deepEqual([a.data.t?.[CKEY], a.reports], [{ claim: CLAIM, evidence: parts.join("\n") }, [`omniqa: verified step 1 ("${CLAIM}"): ${JSON.stringify(parts.join("\n"))} (1 model call)`]], evidence);
    const replay = agentWith({ pages: [page([], DIALOG)], data: a.data, explore: false });
    await replay.agent.assert(CLAIM);
    assert.equal(replay.calls.length, 0, evidence);
  }
  // Words the page says, each somewhere else, are no quote of it, and neither is one with a part of another price.
  for (const evidence of ["Total Card Pay", "Pay with card — Total $ 400"]) {
    const a = verified(evidence);
    await a.agent.assert(CLAIM);
    assert.deepEqual([a.data.t, a.reports[0]], [undefined, `omniqa: nothing recorded for step 1 ("${CLAIM}"): the page says ${JSON.stringify(evidence)} neither in its text nor in its table (a picture's words, a field's hint), so no replay finds it and every run asks the model: word the claim for what the page says in words`], evidence);
  }
  // A replay is as strict as it was: a recorded quote that the page says only in parts is stale.
  const strict = agentWith({ pages: [page([], DIALOG)], data: { t: { [CKEY]: { claim: CLAIM, evidence: "$359.88 / 12 months Total $ 359.88 Pay $359.88" } } }, explore: false });
  await assert.rejects(strict.agent.assert(CLAIM), /recording stale at step 1/);
});

test("a quote that differs from the page only by white space is the page's: a price the page writes in two pieces is one to the verifier, whose quote is recorded, alone, as a part of several and in a run of words, and found by a later run with no model, also on a page that writes it in one piece; a quote with another character is on no page", async () => {
  // Seen on a real product: a plan's price was two pieces of markup, which the page's text says with a space between them and the
  // screenshot shows as one price. The verifier found the claim to hold and quoted the price as it reads, in three runs of three:
  // nothing was recorded, the run said to word the claim for what the page says, and every later run would have asked the model.
  const [PIECES, WHOLE] = [["$399", ".99"], ["$399.99"]].map((price) => ["Ultra for life", "Lifetime", "$999.99", ...price, "once", "Pay with card", "You will be charged a one-time fee of USD 399.99 today."].join("\n")) as [string, string];
  const verified = (evidence: string, text = PIECES) => agentWith({ pages: [page([el("e1", "button", "Pay $399 .99")], text)], script: { executor: [{ holds: true, evidence, reasoning: "shown" }] } });
  for (const [evidence, kept] of [
    ["Lifetime $999.99 $399.99 once", "Lifetime $999.99 $399.99 once"],
    ["Ultra for life — Lifetime $999.99 $399.99 once — You will be charged a one-time fee of USD 399.99 today.", "Ultra for life\nLifetime $999.99 $399.99 once\nYou will be charged a one-time fee of USD 399.99 today."],
    ["Lifetime $999.99 $399.99 once You will be charged a one-time fee of USD 399.99 today.", "Lifetime $999.99 $399.99 once\nYou will be charged a one-time fee of USD 399.99 today."],
    ["e1 | button | Pay $399.99", "e1 | button | Pay $399.99"],
  ] as const) {
    const a = verified(evidence);
    await a.agent.assert(CLAIM);
    assert.deepEqual([a.data.t?.[CKEY], a.reports], [{ claim: CLAIM, evidence: kept }, [`omniqa: verified step 1 ("${CLAIM}"): ${JSON.stringify(kept)} (1 model call)`]], evidence);
    // Another device's page may write the price in one piece: the quote is the same words there.
    for (const text of [PIECES, WHOLE]) {
      const replay = agentWith({ pages: [page([el("e1", "button", "Pay $399.99")], text)], data: structuredClone(a.data), explore: false });
      await replay.agent.assert(CLAIM);
      assert.equal(replay.calls.length, 0, evidence);
    }
  }
  // The other way round: a quote in the page's two pieces is found where the page writes one.
  const pieces = agentWith({ pages: [page([], WHOLE)], data: { t: { [CKEY]: { claim: CLAIM, evidence: "Lifetime $999.99 $399 .99 once" } } }, explore: false });
  await pieces.agent.assert(CLAIM);
  assert.equal(pieces.calls.length, 0);
  // Another price is another quote, on a first run and on a replay.
  const other = verified("Lifetime $999.99 $398.99 once");
  await other.agent.assert(CLAIM);
  assert.deepEqual([other.data.t, other.reports[0]], [undefined, `omniqa: nothing recorded for step 1 ("${CLAIM}"): the page says "Lifetime $999.99 $398.99 once" neither in its text nor in its table (a picture's words, a field's hint), so no replay finds it and every run asks the model: word the claim for what the page says in words`]);
  const stale = agentWith({ pages: [page([], PIECES)], data: { t: { [CKEY]: { claim: CLAIM, evidence: "Lifetime $999.99 $398.99 once" } } }, explore: false });
  await assert.rejects(stale.agent.assert(CLAIM), /recording stale at step 1/);
});

test("assert replay waits for late evidence before judging it stale", async () => {
  let snapshots = 0;
  const late: Engine = { async snapshot() { return page([], ++snapshots < 3 ? "Loading" : "Cart: 1 item"); }, screenshot: async () => ({ png: SHOT, scale: 1 }), perform: () => Promise.reject(new Error("unused")), replay: () => Promise.reject(new Error("unused")) };
  const a = agentWith({ pages: [], engine: late, data: { t: { [CKEY]: { claim: CLAIM, evidence: "Cart: 1 item" } } }, missTimeout: 2_000 });
  await a.agent.assert(CLAIM);
  assert.equal(a.calls.length, 0);
  assert.equal(snapshots, 3);
});

/** A page whose result takes `ms` to come, and a verifier that says what the page shows; `asked` are its looks. */
function slowResult(ms: number, opts: { data?: Record<string, Record<string, Entry>>; explore?: boolean; replay?: boolean } = {}) {
  const started = Date.now();
  const engine: Engine = { async snapshot() { return page([], Date.now() - started < ms ? "Generating image... 25%" : "Your image is ready"); }, screenshot: async () => ({ png: SHOT, scale: 1 }), perform: () => Promise.reject(new Error("unused")), replay: () => Promise.reject(new Error("unused")) };
  const asked: string[] = [];
  const models: Models = {
    async complete<T>(_role: Role, request: ModelRequest): Promise<T> {
      asked.push(request.prompt);
      const shown = request.prompt.includes("Your image is ready");
      return { holds: shown, pending: !shown, evidence: shown ? "Your image is ready" : "", reasoning: shown ? "shown" : "the image is still being generated" } as T;
    },
  };
  const { store, data } = memoryStore(opts.data);
  const reports: string[] = [];
  const agent = createAgent({ engine, models, store, title: "t", environment: "staging", explore: opts.explore ?? true, ...(opts.replay === undefined ? {} : { replay: opts.replay }), missTimeout: 0, settleTimeout: 0, report: (m) => reports.push(m) });
  return { agent, asked, data, reports };
}

test("an assert with a timeout looks at the page again until the claim holds or its time is up; without one it looks once", async () => {
  const IMAGE = "the generated image is displayed";
  const once = slowResult(60);
  await assert.rejects(once.agent.assert(IMAGE), /^Error: assertion failed at step 1 \("the generated image is displayed"\): the image is still being generated$/);
  assert.equal(once.asked.length, 1);
  const waited = slowResult(60);
  await waited.agent.assert(IMAGE, { timeout: 3_000 });
  assert.ok(waited.asked.length >= 2 && waited.asked.length <= 6, `looked again, close together at first: ${waited.asked.length} looks`);
  assert.deepEqual(waited.data.t![stepKey(0, IMAGE)], { claim: IMAGE, evidence: "Your image is ready" });
  assert.match(waited.reports[0]!, /^omniqa: verified step 1 \("the generated image is displayed"\): "Your image is ready" \(\d model calls\)$/);
  // A result that never comes fails when the time is up, after about ten looks whatever the time.
  const never = slowResult(60_000);
  const started = Date.now();
  await assert.rejects(never.agent.assert(IMAGE, { timeout: 180 }), /^Error: assertion failed at step 1 .*: the image is still being generated$/);
  assert.ok(Date.now() - started >= 180, "not before its time");
  assert.ok(never.asked.length >= 3 && never.asked.length <= 11, `${never.asked.length} looks`);
  for (const [timeout, said] of [[-1, "-1"], [Number.NaN, "NaN"], ["3 minutes" as unknown as number, '"3 minutes"']] as const) await assert.rejects(slowResult(0).agent.assert(IMAGE, { timeout }), { message: `omniqa: agent.assert takes its timeout in milliseconds, not ${said}` });
});

test("an assert with a timeout and a recording waits that long for its recorded evidence, and asks no model", async () => {
  const IMAGE = "the generated image is displayed";
  const data = () => ({ t: { [stepKey(0, IMAGE)]: { claim: IMAGE, evidence: "Your image is ready" } } });
  const replay = slowResult(120, { data: data(), explore: false });
  await replay.agent.assert(IMAGE, { timeout: 3_000 });
  assert.equal(replay.asked.length, 0);
  const short = slowResult(120, { data: data(), explore: false });
  await assert.rejects(short.agent.assert(IMAGE), /recording stale at step 1/, "without a timeout the evidence has the miss timeout, as before");
  const gone = slowResult(60_000, { data: data() });
  await assert.rejects(gone.agent.assert(IMAGE, { timeout: 100 }), /^Error: behavior changed at step 1 .*: evidence "Your image is ready" is gone and the claim no longer holds: the image is still being generated$/);
  assert.equal(gone.asked.length, 1, "the time went to the wait for the evidence: one look when it is up");
  // With replay off the verifier judges every run, so evidence that comes no more (a result worded anew every time) does not take the whole time.
  const anew = slowResult(60, { data: { t: { [stepKey(0, IMAGE)]: { claim: IMAGE, evidence: "Image 14:15 is ready" } } }, replay: false });
  const started = Date.now();
  await anew.agent.assert(IMAGE, { timeout: 3_000 });
  assert.ok(Date.now() - started < 1_500, `passed when the result came, not when the time was up: ${Date.now() - started} ms`);
  assert.deepEqual(anew.data.t![stepKey(0, IMAGE)], { claim: IMAGE, evidence: "Image 14:15 is ready" }, "and it changes no recording");
});

/**
 * An assert on a clock of the test's own, which each wait moves on by its length at once: a look is where the rule puts it, whatever
 * the machine does meanwhile. `at` is when each look was, in seconds; one look more than there are `answers` fails in the fake model.
 */
async function looksOf(claim: string, timeout: number | undefined, answers: unknown[], opts: { data?: Record<string, Record<string, Entry>>; replay?: boolean } = {}) {
  let now = 0;
  const clock = [mock.method(Date, "now", () => now), mock.method(globalThis, "setTimeout", (go: () => void, ms: number) => { now += ms; queueMicrotask(go); })];
  try {
    const at: number[] = [];
    const engine: Engine = { async snapshot() { return page([], "Your gallery"); }, async screenshot() { at.push(now / 1000); return { png: SHOT, scale: 1 }; }, perform: () => Promise.reject(new Error("unused")), replay: () => Promise.reject(new Error("unused")) };
    const a = agentWith({ pages: [], engine, missTimeout: 5_000, settleTimeout: 0, script: { executor: answers }, ...opts });
    const ended = await a.agent.assert(claim, { timeout }).then(() => "passed", (err: Error) => err.message);
    return { at, ended };
  } finally {
    for (const stub of clock) stub.mock.restore();
  }
}

test("an assert with a timeout stops waiting once nothing is being made: looks in a row at a page at rest, the last the miss timeout after the first or later, end it with an error that says so", async () => {
  // A claim worded for something the page would never show waited its whole time: seven asserts of one run five minutes each.
  const IMAGE = "the generated image is displayed";
  const step = 'step 1 ("the generated image is displayed")';
  const rest = { holds: false, pending: false, evidence: "", reasoning: "the gallery is empty" };
  const busy = { holds: false, pending: true, evidence: "", reasoning: "the image is still being generated" };
  const shown = { holds: true, pending: false, evidence: "Your image is ready", reasoning: "shown" };
  // The second look comes 2 s after the first, sooner than a product may need to show that it has started: the third ends the wait.
  assert.deepEqual(await looksOf(IMAGE, 180_000, [rest, rest, rest]), { at: [0, 2, 6], ended: `assertion failed at ${step}: nothing on the page was still being made, so the wait ended after 6 s of its 180 s: the gallery is empty` });
  assert.deepEqual((await looksOf(IMAGE, 450_000, [rest, rest])).at, [0, 5], "a second look that is 5 s after the first ends it");
  // A result on its way is waited for, and a look that says it is starts the count anew.
  assert.deepEqual(await looksOf(IMAGE, 180_000, [busy, busy, busy, busy, busy, shown]), { at: [0, 2, 6, 14, 30, 60], ended: "passed" });
  const started = await looksOf(IMAGE, 180_000, [rest, busy, rest, rest]);
  assert.deepEqual(started.at, [0, 2, 6, 14]);
  assert.match(started.ended, /so the wait ended after 14 s of its 180 s: the gallery is empty$/);
  assert.deepEqual(await looksOf(IMAGE, 180_000, [rest, rest, busy, rest, shown]), { at: [0, 2, 6, 14, 30], ended: "passed" });
  // One that is on its way to the end, and one with less time than the count takes, have their whole time and fail with the verifier's words alone.
  assert.deepEqual(await looksOf(IMAGE, 180_000, Array.from({ length: 10 }, () => busy)), { at: [0, 2, 6, 14, 30, 60, 90, 120, 150, 180], ended: `assertion failed at ${step}: the image is still being generated` });
  const short = await looksOf(IMAGE, 4_500, Array.from({ length: 10 }, () => rest));
  assert.deepEqual([short.at.at(-1), short.ended], [4.5, `assertion failed at ${step}: the gallery is empty`]);
  // Without a timeout there is nothing to wait for: one look, whatever it says of the page.
  for (const look of [rest, busy]) assert.deepEqual(await looksOf(IMAGE, undefined, [look]), { at: [0], ended: `assertion failed at ${step}: ${look.reasoning}` });
  // A recorded evidence that is gone: with replay off it has the miss timeout first and the looks follow, on a replay the wait for it takes the whole time.
  const data = { t: { [stepKey(0, IMAGE)]: { claim: IMAGE, evidence: "Your image is ready" } } };
  const gone = `behavior changed at ${step}: evidence "Your image is ready" is gone and the claim no longer holds`;
  assert.deepEqual(await looksOf(IMAGE, 180_000, [rest, rest, rest], { data, replay: false }), { at: [5, 7, 11], ended: `${gone}: nothing on the page was still being made, so the wait ended after 11 s of its 180 s: the gallery is empty` });
  assert.deepEqual(await looksOf(IMAGE, 180_000, [rest], { data }), { at: [180], ended: `${gone}: the gallery is empty` });
});

test("the verifier is asked whether the page is still working on what the claim is about, and told to go by the page, not by the claim", async () => {
  const a = agentWith({ pages: [page([], "Cart: 1 item")], script: { executor: [{ holds: true, pending: false, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await a.agent.assert(CLAIM);
  const { schema, system } = a.calls[0]!.request;
  assert.deepEqual([schema.properties!.pending!.type, schema.required], ["boolean", ["holds", "pending", "evidence", "reasoning"]], "a strict-mode schema lists every property as required");
  assert.match(system, /\npending is true while the page shows that it is still working on what the claim is about: a loader, a spinner, [^\n]*\. It is false when the page is at rest: go by what the page shows, never by what the claim expects to come\.\n/);
});

test("assert re-verifies on a miss when exploration is allowed and fails as stale when it is not", async () => {
  const data = { t: { [CKEY]: { claim: CLAIM, evidence: "Cart: 1 item" } } };
  const healed = agentWith({ pages: [page([], "Basket: 1 item")], data: structuredClone(data), script: { executor: [{ holds: true, evidence: "Basket: 1 item", reasoning: "renamed" }] } });
  await healed.agent.assert(CLAIM);
  assert.deepEqual(healed.data.t![CKEY], { claim: CLAIM, evidence: "Basket: 1 item" });
  assert.equal(healed.reports.length, 1);
  const stale = agentWith({ pages: [page([], "Basket: 1 item")], data: structuredClone(data), explore: false });
  await assert.rejects(stale.agent.assert(CLAIM), /recording stale at step 1/);
  assert.equal(stale.calls.length, 0);
});

/**
 * Runs `work` on a clock of the test's own, on which nothing but a timer takes time: once all that can go on without one has, the
 * clock jumps to the next. A look, a model's answer and what the page does come in the order their times say, whatever the machine
 * does meanwhile.
 */
async function onClock<T>(work: () => Promise<T>): Promise<T> {
  let now = 0;
  let timers: { at: number; go: () => void }[] = [];
  const clock = [mock.method(Date, "now", () => now), mock.method(globalThis, "setTimeout", (go: () => void, ms: number) => void timers.push({ at: now + ms, go }))];
  try {
    let over = false;
    const end = work().finally(() => { over = true; });
    end.catch(() => undefined);
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (over) return await end;
      const next = timers.toSorted((a, b) => a.at - b.at)[0];
      if (next === undefined) throw new Error("nothing is left to wait for, and the work is not over");
      timers = timers.filter((timer) => timer !== next);
      now = Math.max(now, next.at);
      next.go();
    }
  } finally {
    for (const stub of clock) stub.mock.restore();
  }
}

const SEND = "send the message";
const REPLY = "a reply to the message appeared";
const [SENT, REPLIED] = [stepKey(0, SEND), stepKey(1, REPLY)];
/**
 * A block of a page: the kind the engine gives it, then what is in it, its words and its blocks. The first word of the kind is the
 * block's markup as an earlier version named it (`div.left words left` is a `div words left`, and was a `div.left`). `#name ` before
 * the kind says which element the block is, where its place on the page does not: one that stays while others come and go before it.
 */
type Block = [kind: string, ...inside: (string | Block)[]];
/** What a page shows: its blocks. Its words are theirs, a line each. */
type Shown = Block[];
const wordsOf = (inside: (string | Block)[]): string[] => inside.flatMap((part) => (typeof part === "string" ? [part] : wordsOf(part.slice(1))));
/** The last of the moments that has come, each so many ms after the message was sent; the first is the page before it. */
const moments = (...all: [at: number, ...Shown][]) => (since: number): Shown => (all.findLast(([at]) => at <= since) as [number, ...Shown]).slice(1) as Shown;
/** The moments of a text being written, a few letters every so many ms: the page at each, by what is written so far. */
const writing = (from: number, to: number, shown: (written: string) => Shown, every = 500): [number, ...Shown][] => Array.from({ length: Math.ceil((to - from) / every) }, (_, i) => [from + i * every, ...shown("la ".repeat(i + 1))]);
/** The blocks of the chat most tests are about: its greeting, the sent message, the dots that pulse while the assistant types, and a reply. */
const HELLO: Block = ["#hello div.left words left", "Hello"];
const ASKED: Block = ["#asked div.right words right", "Do you ship?"];
const DOTS: Block = ["#dots div.typing moving", ["i.dot moving"], ["i.dot moving"]];
const inReply = (words = "Reply: on Sundays"): Block => ["#reply div.left words left", words];
/** A line of a page that says another thing from time to time, in its place. */
const lineOf = (said: string): Block => ["#line p words", said];
/** The chat itself: the sent message and the dots at once, the reply nine seconds later in their place. */
const TALK = moments([-1, HELLO], [0, HELLO, ASKED, DOTS], [9_000, HELLO, ASKED, inReply()]);

/**
 * A chat on the test's own clock: the message is sent, then the reply asserted. `page` says what is shown so many ms after the
 * message was sent (-1 before) and so many after the chat was opened. A model takes two seconds; the verifier goes by the words it
 * is shown, a reply being there once they say `Reply` (`replies` times, in a chat that had said so before), and points at the last block that says so, or at the one `around` names (its kind,
 * or `#` and its name; `null`: at nothing), saying of how many results the claim is where `count` is given; its first `blind` looks do not see one, and it quotes all the page says, or `quote`. Once it is told that words stood on the page before the step, a reply is there once the words say `Reply` `told` times. Of a page that has no reply yet it names the lines that say
 * `Making`: what that page says of its work. The Send button takes no click until `opens` ms after the chat was opened: a replayed one
 * waits for it, and then does what the agent wants done `before` it, as the web engine does. The executor clicks Send and is done,
 * where no other `decisions` are given; the engine's own part of a `wait`, until the network is idle, takes `idle` ms, performed or replayed.
 * `unread`: while a model thinks about a step the page cannot be read, as one that is on its way to another address.
 * `opened`: so many ms after the message the page is another one, which knows nothing of the looks before.
 * `below`: the blocks, by name, that stand below the screen so many ms after the message (-1 before): the page's table and text
 * leave them out, as a snapshot is its screen's, and the engine's `whole` reads them, which it has unless `whole` is false.
 * The page is counted as the web engine counts one: by element, each look with its number, what came since a look, and at a point
 * the blocks that came, with the look since which each says what it says.
 */
function chat(shown: (since: number, now: number) => Shown, o: Partial<Pick<AgentOptions, "explore" | "replay" | "redact" | "project" | "firstRun">> & { data?: Record<string, Record<string, Entry>>; around?: string | null; count?: number; blind?: number; replies?: number; told?: number; quote?: string; unread?: boolean; below?: (since: number) => string[]; whole?: boolean; pending?: () => boolean; timeout?: number; counts?: boolean; opens?: number; opened?: number; decisions?: Decision[]; idle?: number; steps?: (agent: ReturnType<typeof createAgent>) => Promise<void> } = {}) {
  return onClock(async () => {
    let sent: number | undefined;
    const now = () => shown(sent === undefined ? -1 : Date.now() - sent, Date.now());
    const points: { x: number; y: number }[] = [];
    const asks: { since?: number; earlier?: boolean }[] = [];
    const send = () => { sent ??= Date.now(); };
    let planning = false;
    interface Row { id: string; kind: string; was: string; says: string[]; in: Row | undefined; from: number; came: boolean }
    let looks = 0;
    /** What the page keeps of a look: which elements showed something, how often it said each thing and since which look, and how much of it moved. */
    let kept = new Map<number, { showed: Set<string>; said: Map<string, [times: number, since: number]>; moving: number }>();
    let another = false;
    /** How often the whole page was read. */
    let wholes = 0;
    /** The page as it is read: what its screen shows, or all of it. */
    const pageOf = async (all: boolean): Promise<Snapshot> => {
      if (all) wholes++;
      if (planning && o.unread === true) throw new Error("omniqa: the page has no document body; is it still navigating?");
      const under = all ? [] : (o.below?.(sent === undefined ? -1 : Date.now() - sent) ?? []);
      return page([el("e1", "button", "Send")], wordsOf(now().filter(([kind]) => !under.some((name) => kind.startsWith(`#${name} `)))).join("\n"));
    };
    const engine: Engine = {
      snapshot: () => pageOf(false),
      ...(o.whole === false ? {} : { whole: () => pageOf(true) }),
      screenshot: async () => ({ png: SHOT, scale: 2 }),
      async perform(decision) {
        if (decision.verb === "scroll") return { verb: "scroll", value: "down" };
        if (decision.verb === "wait") {
          await new Promise((resolve) => setTimeout(resolve, o.idle ?? 0));
          return { verb: "wait" };
        }
        send();
        return { verb: "click", targets: [{ kind: "text", value: "Send" }], fingerprint: { tag: "button", text: "Send" } };
      },
      async replay(action, before) {
        if (action.verb === "wait") await new Promise((resolve) => setTimeout(resolve, o.idle ?? 0));
        if (action.verb === "scroll" || action.verb === "wait") return;
        const shut = (o.opens ?? 0) - Date.now();
        if (shut > 0) await new Promise((resolve) => setTimeout(resolve, shut));
        await before?.();
        send();
      },
      ...(o.pending === undefined ? {} : { pending: async () => (o.pending as () => boolean)() }),
      ...(o.counts === false ? {} : {
        async kinds(at, ask = {}): Promise<Kinds> {
          if (at !== undefined) points.push(at);
          asks.push(ask);
          if (!another && o.opened !== undefined && sent !== undefined && Date.now() - sent >= o.opened) [another, kept] = [true, new Map()];
          const look = ++looks;
          const rows: Row[] = [];
          const read = (block: Block, place: string, around?: Row): void => {
            const [, name, markup, seen] = /^(?:#(\S+) )?(\S+)(.*)$/.exec(block[0]) as unknown as [string, string | undefined, string, string];
            const row: Row = { id: name ?? place, kind: `${markup.replace(/^([a-z0-9-]+)(\[role=[^\]]*\])?.*$/, "$1$2")}${seen}`, was: markup, says: [], in: around, from: Infinity, came: false };
            rows.push(row);
            const inside = block.slice(1) as (string | Block)[];
            inside.forEach((part, i) => (typeof part === "string" ? row.says.push(part) : read(part, `${row.id}/${i}`, row)));
            // A picture says where it is from.
            if (inside.length === 0 && seen.startsWith(" picture")) row.says.push(`picture ${row.id}`);
          };
          now().forEach((block, i) => read(block, String(i)));
          const shows = (row: Row): boolean => / (?:words|picture)/.test(row.kind);
          const [last, was] = [kept.get(look - 1), ask.since === undefined ? undefined : kept.get(ask.since)];
          const said = new Map<string, [times: number, since: number]>();
          for (const say of rows.flatMap((row) => row.says)) (said.get(say) ?? said.set(say, [0, look]).get(say)!)[0] += 1;
          for (const [say, one] of said) if ((last?.said.get(say)?.[0] ?? 0) >= one[0]) one[1] = last!.said.get(say)![1];
          // The innermost first: a block has said what it says since the oldest of what is in it, and since no look where the page said that as often at the look asked about.
          for (const row of rows.toReversed()) {
            for (const say of row.says) row.from = Math.min(row.from, (was?.said.get(say)?.[0] ?? 0) >= said.get(say)![0] ? 0 : said.get(say)![1]);
            if (row.in !== undefined) row.in.from = Math.min(row.in.from, row.from);
          }
          const [counts, came, earlier] = [{}, {}, {}] as [Record<string, number>, Record<string, number>, Record<string, number>];
          let moving = 0;
          for (const row of rows) {
            counts[row.kind] = (counts[row.kind] ?? 0) + 1;
            earlier[row.was] = (earlier[row.was] ?? 0) + 1;
            if (row.kind.endsWith(" moving") && !rows.some((one) => one.in === row && one.kind.endsWith(" moving"))) moving++;
            row.came = ask.since !== undefined && shows(row) && was?.showed.has(row.id) !== true && row.from > 0;
            if (row.came) came[row.kind] = (came[row.kind] ?? 0) + 1;
          }
          if (moving > 0) counts.moving = moving;
          if (ask.since !== undefined && moving > (was?.moving ?? 0)) came.moving = moving - (was?.moving ?? 0);
          // The page keeps the look it was asked about and its last one.
          for (const one of kept.keys()) if (one !== ask.since && one !== look - 1) kept.delete(one);
          kept.set(look, { showed: new Set(rows.filter(shows).map((row) => row.id)), said, moving });
          const all: Kinds = { counts, look, size: rows.flatMap((row) => row.says).join("").length, ...(ask.since === undefined ? {} : { came, fresh: was === undefined }), ...(ask.earlier === true ? { earlier: { counts: earlier } } : {}) };
          if (at === undefined) return all;
          const hit = o.around === undefined ? rows.findLast((row) => row.says.some((say) => say.includes("Reply"))) : rows.findLast((row) => `#${row.id}` === o.around || row.kind === o.around);
          const within = (row: Row | undefined): boolean => row !== undefined && (row === hit || within(row.in));
          const around: Row[] = [];
          for (let row = hit; row !== undefined; row = row.in) around.push(row);
          return { ...all, at: around.filter((row) => ask.since === undefined || row.came).map(({ kind, from }) => ({ kind, from })), changed: Math.max(0, ...rows.filter(within).flatMap((row) => row.says.map((say) => said.get(say)![1]))) };
        },
      }),
    };
    const decisions = [...(o.decisions ?? [d("click", "e1"), d("done")])];
    const seen: ModelRequest[] = [];
    const models: Models = {
      async complete<T>(_role: Role, request: ModelRequest): Promise<T> {
        planning = request.schema === DECISION_SCHEMA;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        planning = false;
        if (request.schema === DECISION_SCHEMA) return decisions.shift() as T;
        seen.push(request);
        const words = request.prompt.split("Visible text:\n")[1] as string;
        const holds = words.split("Reply").length > ((request.prompt.includes("\nBefore the step: ") ? o.told : undefined) ?? o.replies ?? 1) && seen.length > (o.blind ?? 0);
        const at = holds && o.around !== null ? { x: 300, y: 200 } : { x: -1, y: -1 };
        const works = words.split("\n").filter((line) => line.includes("Making")).join("\n");
        return { holds, pending: !holds, evidence: holds ? (o.quote ?? words) : works, reasoning: holds ? "a reply is there" : "no reply yet", ...at, ...(o.count === undefined ? {} : { count: holds ? o.count : 1 }) } as T;
      },
    };
    const { store, data } = memoryStore(structuredClone(o.data ?? {}));
    store.at = (t, i) => Object.entries(data[t] ?? {}).flatMap(([key, entry]) => (key.startsWith(`${i}:`) ? [entry] : []));
    const reports: string[] = [];
    const agent = createAgent({ engine, models, store, title: "t", environment: "staging", explore: o.explore ?? true, replay: o.replay, redact: o.redact, project: o.project, firstRun: o.firstRun, report: (m) => reports.push(m), steps: () => store });
    const steps = o.steps ?? (async (a) => { await a.do(SEND); await a.assert(REPLY, { timeout: o.timeout ?? 180_000 }); });
    const ended = await steps(agent).then(() => "passed", (err: Error) => err.message);
    return { ended, sent: (sent ?? 0) / 1000, at: (Date.now() - (sent ?? 0)) / 1000, looks: seen, points, asks, wholes, reports, data, evidence: (data.t?.[REPLIED] as { evidence: string } | undefined)?.evidence };
  });
}
/** The recording of a chat whose reply was proven by `evidence`. */
const talked = (evidence: string): Record<string, Record<string, Entry>> => ({ t: { [SENT]: { intent: SEND, actions: [{ verb: "click", targets: [{ kind: "text", value: "Send" }], fingerprint: { tag: "button", text: "Send" }, reaction: "screen" }] }, [REPLIED]: { claim: REPLY, evidence } } });
/** What the chat's reply is recorded by. */
const CAME = "appeared: 1 × div words left, 1 before; gone: moving";

test("an assert with a timeout records that its result came, and no word and no markup of it: one more block of a kind since the step before, what kept moving meanwhile gone", async () => {
  const a = await chat(TALK);
  assert.equal(a.ended, "passed");
  assert.equal(a.evidence, CAME);
  assert.doesNotMatch(JSON.stringify(a.data), /Sundays|div\.|typing|dot/, "a reply says something else on every run, and its markup is another after the next rework of the page");
  assert.deepEqual(a.reports.at(-1), `omniqa: verified step 2 (${JSON.stringify(REPLY)}): ${CAME} (${a.looks.length} model calls)`);
  // The verifier is asked for one thing more, the point where it sees the result, as the executor is asked for one.
  const { schema, system, prompt } = a.looks[0]!;
  assert.deepEqual(schema.required, ["holds", "pending", "evidence", "reasoning", "x", "y", "count"]);
  assert.match(system, /\nAnswer x and y too: the centre of the result itself as you see it in the screenshot \(/);
  assert.match(prompt, /^Claim: a reply to the message appeared\nScreenshot: 1280 × 720 pixels\nPage: /);
  assert.deepEqual(a.points, [{ x: 150, y: 100 }], "the screenshot's pixels are page units by its scale");
  // No look asks for an earlier version's kinds: the test's recording holds no proof of one.
  assert.deepEqual([a.asks.length > 10, a.asks.filter((ask) => ask.earlier === true).length], [true, 0]);
});

/** What is recorded of a reply that brings the blocks `after` to a page that showed `before`, a second after the message; the verifier points at the block that says Reply, or at the one `around` names. */
const blockOf = async (before: Shown, after: Shown, around?: string) => (await chat(moments([-1, ...before], [0, ...before, ASKED], [1_000, ...before, ASKED, ...after]), { around })).evidence;

test("the block that came is the outermost at the point that shows words, and the innermost where the result is a picture: one more of its kind than any page had that stood still before the result came", async () => {
  assert.equal(await blockOf([HELLO], [["#reply div.left words left", ["p words", "Reply"], ["p words", "We ship"], ["p words", "on Sundays"]]]), "appeared: 1 × div words left, 1 before", "a reply of three paragraphs is one block");
  assert.equal(await blockOf([], [["#reply div.row words left", ["div.bubble words filled", "Reply"]]]), "appeared: 1 × div words left", "the row, and not the bubble in it");
  assert.equal(await blockOf([], [["#reply div.left words left", ["p words", "Reply: on ", ["em words", "Sundays"]]]]), "appeared: 1 × div words left", "the next reply has no word in italics");
  // Where no message is on a side (a narrow screen), the sent message is of the reply's kind: the page that waited for the reply had one more of it already.
  const narrow: Shown = ["hello", "asked", "reply"].map((name) => [`#${name} li words`, name === "reply" ? "Reply" : name]);
  assert.equal((await chat(moments([-1, ...narrow.slice(0, 1)], [0, ...narrow.slice(0, 2)], [1_000, ...narrow]))).evidence, "appeared: 2 × li words, 1 before");
  const [old, made]: Block[] = ["old", "made"].map((name) => [`#${name} figure.card picture`, ["img picture"]]);
  assert.equal(await blockOf([old!], [made!, ["p words", "Reply: here it is"]], "img picture"), "appeared: 1 × img picture, 1 before", "a picture is the result itself, whatever stands around it");
});

/** A card of a gallery, and a gallery that had one before the message and has so many more nine seconds after it, with the line the verifier goes by. */
const tile = (name: string): Block => [`#${name} figure.card picture`, ["img picture"]];
const cards = (made: number): Shown => Array.from({ length: made }, (_, i) => tile(`made${i}`));
const gallery = (made: number) => moments([-1, tile("old")], [0, tile("old"), ASKED, DOTS], [9_000, tile("old"), ASKED, ...cards(made), ["p words", "Reply: here they are"]]);

test("a claim that counts several results of one kind is proven by so many having come: the verifier points at one of them and says how many the claim names, and a later run waits for them all and asks no model", async () => {
  const four = await chat(gallery(4), { around: "img picture", count: 4 });
  assert.deepEqual([four.ended, four.evidence], ["passed", "appeared: 4 × img picture, 1 before; gone: moving"]);
  assert.match(four.looks[0]!.system, /Where the claim is about several results of one kind \(four pictures\), point at one of them and answer in count how many the claim says; count is 1 otherwise\./);
  // One result, and a verifier that names no number, are proven as they were: one more than any page had that waited.
  assert.equal((await chat(gallery(4), { around: "img picture", count: 1 })).evidence, "appeared: 1 × img picture, 1 before; gone: moving");
  assert.equal((await chat(gallery(4), { around: "img picture" })).evidence, "appeared: 1 × img picture, 1 before; gone: moving");
  // Fewer came than the claim counts: no count proves it, and a proof of one would pass on a batch that lost three.
  assert.doesNotMatch((await chat(gallery(2), { around: "img picture", count: 4 })).evidence ?? "", /^appeared/);
  // A later run, on a product that shows its pictures one by one: it passes a second after the fourth.
  const oneByOne = moments([-1, tile("old")], [0, tile("old"), ASKED, DOTS], [5_000, tile("old"), ASKED, DOTS, ...cards(1)], [7_000, tile("old"), ASKED, DOTS, ...cards(2)], [9_000, tile("old"), ASKED, DOTS, ...cards(3)], [11_000, tile("old"), ASKED, ...cards(4)]);
  const later = await chat(oneByOne, { data: talked("appeared: 4 × img picture, 1 before; gone: moving"), explore: false });
  assert.deepEqual([later.ended, later.looks.length, later.at], ["passed", 0, 12]);
});

test("a block that had some of its words while the page waited is not the result's: the turn that came with the sent message and holds the reply to it, and a reply that takes the place of three dots", async () => {
  const inTurn = await chat(moments([-1, HELLO], [0, HELLO, ["#turn li.turn words", ASKED]], [9_000, HELLO, ["#turn li.turn words", ASKED, inReply("Reply")]]));
  assert.equal(inTurn.evidence, "appeared: 1 × div words left, 1 before", "the reply's own block, in the turn");
  // The block was there with its dots for words: no block came with the reply, and its words are the evidence.
  const inPlace = await chat(moments([-1, HELLO], [0, HELLO, ASKED, inReply("...")], [9_000, HELLO, ASKED, inReply("Reply")]));
  assert.equal(inPlace.evidence, "Hello\nDo you ship?\nReply");
  // A reply that is there with the message: no page stood without it, and a block that was held against none proves nothing.
  const atOnce = await chat(moments([-1, HELLO], [0, HELLO, ASKED, inReply("Reply")]));
  assert.equal(atOnce.evidence, "Hello\nDo you ship?\nReply");
  // Nor does one that is there with the page a click opens: every block of that page is new, and nothing says which the step alone brought.
  const opened = await chat(moments([-1, HELLO], [0, HELLO, ASKED, inReply("Reply")]), { opened: 0 });
  assert.equal(opened.evidence, "Hello\nDo you ship?\nReply");
});

test("what kept moving and stopped is kept whenever it moved: while a model was asked for the step itself, between two looks of the verifier's, or in the reply's own block while that was written", async () => {
  const typing: Block = ["#reply div.left moving", ["i.dot moving"]];
  // The reply is there before the step is over: the executor had been asked whether anything is left to do, and the dots came and went meanwhile.
  const quick = await chat(moments([-1, HELLO], [0, HELLO, ASKED], [500, HELLO, ASKED, typing], [1_500, HELLO, ASKED, inReply("Reply")]));
  assert.deepEqual([quick.evidence, quick.looks.length], [CAME, 1]);
  // The verifier looks at 2 s and, two seconds after it has answered, at 6 s.
  const between = await chat(moments([-1, HELLO], [0, HELLO, ASKED], [4_500, HELLO, ASKED, typing], [5_500, HELLO, ASKED, inReply("Reply")]));
  assert.deepEqual([between.evidence, between.looks.length], [CAME, 2]);
  // A reply with a cursor that blinks while it is written: its block is of another kind until it is whole.
  const written = await chat(moments([-1, HELLO], [0, HELLO, ASKED], ...writing(1_000, 20_000, (la) => [HELLO, ASKED, ["#reply div.left words left moving", `Reply: ${la}`, ["i.cursor moving"]]]), [20_000, HELLO, ASKED, inReply()]));
  assert.equal(written.evidence, CAME);
});

test("a result that is still coming when the verifier sees it is seen once more, finished; one that is gone by then holds as it was seen, by its words", async () => {
  const coming = await chat(moments([-1], [0, ASKED], ...writing(1_000, 12_000, (la) => [ASKED, inReply(`Reply: ${la}`)]), [12_000, ASKED, inReply("Reply: on Sundays, and on Mondays"), ["button.copy"]]));
  assert.deepEqual([coming.evidence, coming.looks.length], ["appeared: 1 × div words left", 2]);
  assert.match(coming.looks[1]!.prompt, /Reply: on Sundays, and on Mondays$/, "looked at once the page had come to rest, and not before");
  // The next questions it offers come two seconds after the reply: they are on the page the point is of, and no part of what is waited for.
  const more = await chat(moments([-1], [0, ASKED], ...writing(1_000, 5_000, (la) => [ASKED, inReply(`Reply: ${la}`)]), [5_000, ASKED, inReply()], [7_000, ASKED, inReply(), ["button.ask words", "Where to?"]]));
  assert.deepEqual([more.evidence, more.looks.length], ["appeared: 1 × div words left", 3]);
  const carousel = await chat((since, now) => [["#strip div.strip words", "abcdefghij"[Math.floor(now / 3_000) % 10]!], ...(since < 0 ? [] : since < 1_000 ? [ASKED] : [ASKED, inReply("Reply")])]);
  assert.deepEqual([carousel.evidence, carousel.looks.length], ["appeared: 1 × div words left", 3], "a page that is never the same twice is looked at three times at most");
  const toast = await chat(moments([-1, HELLO], [0, HELLO, ASKED], [3_000, HELLO, ASKED, ["#toast div.toast words", "Reply"]], [8_000, HELLO, ASKED]));
  assert.deepEqual([toast.ended, toast.evidence], ["passed", "Hello\nDo you ship?\nReply"]);
});

test("a later run waits for the fact and asks no model: the block is there, nothing moves that did not before and the page has stood still for a second, whatever the result says", async () => {
  const data = talked("appeared: 1 × div words left; gone: moving");
  const replay = (shown: Parameters<typeof chat>[0]) => chat(shown, { data, explore: false });
  const passed = async (shown: Parameters<typeof chat>[0]) => {
    const { ended, at, looks, evidence } = await replay(shown);
    assert.deepEqual([ended, looks.length, evidence], ["passed", 0, "appeared: 1 × div words left; gone: moving"]);
    return at;
  };
  const other = "We are closed today, sorry";
  assert.equal(await passed(moments([-1, HELLO], [0, HELLO, ASKED, DOTS], [9_000, HELLO, ASKED, inReply(other)])), 10, "a second after the reply");
  assert.equal(await passed(moments([-1, HELLO], [0, HELLO, ASKED, ["#reply div.left moving", ["i.dot moving"]]], [12_000, HELLO, ASKED, inReply(other)])), 13, "not while the reply's block holds nothing but its dots");
  assert.equal(await passed(moments([-1, HELLO], [0, HELLO, ASKED, DOTS], [5_000, HELLO, ASKED, inReply(other), DOTS], [12_000, HELLO, ASKED, inReply(other)])), 13, "not while the dots still pulse beside a first block of it");
  assert.equal(await passed(moments([-1, HELLO], [0, HELLO, ASKED], ...writing(5_000, 11_000, (la) => [HELLO, ASKED, inReply(`We ${la}`)], 750))), 11.25, "not while the reply is being written");
  assert.equal(await passed(moments([-1, HELLO], [0, HELLO, ASKED], [179_500, HELLO, ASKED, inReply(other)])), 180.5, "a reply that came in time has the second it must stand still for");
  assert.equal(await passed((since, now) => [["#offer p.offer words", `Offer ends in ${900 - Math.floor(now / 250)} s`], HELLO, ...(since < 0 ? [] : since < 5_000 ? [ASKED] : [ASKED, inReply(other)])]), 6, "a countdown never stands still, and is no reply that is still being written");
});

test("a result that has not come when the time is up fails as a recording that does not fit, in words that say what was waited for; where a model may look, it looks once and what it sees is recorded anew", async () => {
  const proof = "appeared: 1 × div words left; gone: moving";
  const data = talked(proof);
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  const stale = async (evidence: string, shown: Parameters<typeof chat>[0]) => {
    const { ended, at, looks } = await chat(shown, { data: talked(evidence), explore: false });
    assert.deepEqual([looks.length, at >= 180 && at <= 181], [0, true], `at ${at} s`);
    return ended;
  };
  const failed = (what: string) => `recording stale at ${step}: ${what} within 180 s; run with --heal or --allow-explore staging`;
  const silent = moments([-1, HELLO], [0, HELLO, ASKED]);
  assert.equal(await stale(proof, silent), failed("no new div words left came"));
  assert.equal(await stale("appeared: 2 × div words right", silent), failed("1 of 2 new div words right came"));
  assert.equal(await stale("appeared: 1 × div words right; gone: moving", moments([-1, HELLO], [0, HELLO, ASKED, DOTS])), failed("moving did not go"));
  assert.equal(await stale("appeared: 1 × div words right", (since, now) => (since < 0 ? [HELLO] : [["#hello div.left words left", `Hello ${"abcdefg"[Math.floor(now / 250) % 7]}`], ASKED])), failed("the page did not come to rest"));
  // The product gave the reply another block: a heal like any other, whose line the readers of heals know by its quoted evidence.
  const [answer, question]: Block[] = [["#hello li.answer words left", "Hello"], ["#asked li.question words right", "Do you ship?"]];
  const renamed = await chat(moments([-1, answer], [0, answer, question, ["#wait b.wait moving"]], [9_000, answer, question, ["#reply li.answer words left", "Reply"]]), { data });
  assert.deepEqual([renamed.ended, renamed.evidence, renamed.looks.length], ["passed", "appeared: 1 × li words left, 1 before; gone: moving", 1]);
  assert.equal(renamed.reports.at(-1), `omniqa: re-verified ${step}: evidence "${proof}" -> "appeared: 1 × li words left, 1 before; gone: moving" (a reply is there; 1 model call)`);
  const gone = await chat(silent, { data });
  assert.deepEqual([gone.ended, gone.looks.length], [`behavior changed at ${step}: no new div words left came within 180 s and the claim no longer holds: no reply yet`, 1]);
  // It came while the model was looking, as it was recorded: nothing is healed.
  const late = await chat(moments([-1, HELLO], [0, HELLO, ASKED], [179_900, HELLO, ASKED, inReply("Reply"), DOTS], [181_500, HELLO, ASKED, inReply("Reply")]), { data });
  assert.deepEqual([late.ended, late.evidence, late.reports], ["passed", proof, [`omniqa: verified ${step}: ${CAME} (${late.looks.length} model calls)`]]);
});

test("where the page gives no block to count, the words are the evidence as ever: no point, nothing new at the point, no step before the assert, an engine that does not count", async () => {
  const words = "Hello\nDo you ship?\nReply: on Sundays";
  assert.equal((await chat(TALK, { around: null })).evidence, words, "the verifier saw the result in no one place");
  const drawing: Block = ["#drawing canvas.picture picture"];
  const drawn = await chat(moments([-1, drawing, lineOf("Hello")], [0, drawing, lineOf("Do you ship?"), ["i.dot moving"]], [9_000, drawing, lineOf("Reply")]), { around: "#drawing" });
  assert.equal(drawn.evidence, "Reply", "a picture drawn in place is no new block");
  const native = await chat(TALK, { counts: false });
  assert.deepEqual([native.evidence, native.looks[0]!.schema], [words, VERIFICATION_SCHEMA], "and the verifier is asked for no point");
  const alone = await chat((_, now) => TALK(now), { steps: (agent) => agent.assert(REPLY, { timeout: 180_000 }) });
  assert.deepEqual([alone.ended, alone.looks.at(-1)!.schema], ["passed", VERIFICATION_SCHEMA]);
  assert.deepEqual(alone.data.t![stepKey(0, REPLY)], { claim: REPLY, evidence: words });
});

/**
 * A page that makes pictures, as one did on which an assert passed without its result: two pictures stand there, and a click shows
 * the heading of today's under them and two cards, a picture each that says how far it is (`state`, by its percent, another every
 * two seconds). The cards go `gone` ms after the click and the two pictures come `made` ms after it: a moment later, as there. The
 * page that waited has as many new pictures as the one with the result, so no count tells the two apart.
 */
const cardsOf = (names: string[], says: string): Shown => names.map((name) => [`#${name} figure.card picture`, ["img picture"], ["p.state words", says]]);
const pictures = (state: (percent: number) => string, gone = 20_000, made = gone + 3_000) => (since: number): Shown => {
  const old: Shown = ["old1", "old2"].map((name) => [`#${name} figure.card picture`, ["img picture"]]);
  if (since < 0) return old;
  return [...old, ["#today h2.day words", "Today"], ...(since < gone ? cardsOf(["slot1", "slot2"], state(Math.min(99, 5 + 9 * Math.floor(since / 2_000)))) : since < made ? [] : cardsOf(["made1", "made2"], "Reply"))];
};
const CAPTION = (percent: number): string => `Making your picture... ${percent}%`;
/** What the made pictures are recorded by. */
const MADE = 'appeared: 1 × img picture, 2 before; gone: "Making your picture"';

test("where the page that waited has as many blocks as the one with the result, the proof says which of its words are gone: what the verifier named of the page's work while it waited, without its numbers", async () => {
  // 0.44.0 recorded the heading the verifier quoted, which had come with the click: every later run passed 50 ms after it, with nothing made.
  const walk = await chat(pictures(CAPTION), { around: "img picture", quote: "Today" });
  assert.deepEqual([walk.ended, walk.evidence], ["passed", MADE]);
  assert.equal(walk.reports.at(-1), `omniqa: verified step 2 (${JSON.stringify(REPLY)}): ${MADE} (${walk.looks.length} model calls)`);
  assert.doesNotMatch(walk.evidence!, /Today|%|\d\d/, "nothing the page showed while it waited and shows still, and none of its numbers");
  // The verifier is asked for those words, where the page is counted.
  assert.match(walk.looks[0]!.system, /\nWhile the claim does not hold and pending is true, evidence is instead what the page says of still working on it, /);
  assert.match((walk.looks[0]!.schema.properties as Record<string, { description: string }>).evidence!.description, /while pending, the page's own words for still working on it/);
  // A reply that takes the place of a line which says that it is being written: no block came with it, and the line is gone.
  const inPlace = await chat(moments([-1, HELLO], [0, HELLO, ASKED, inReply("Making a reply...")], [9_000, HELLO, ASKED, inReply("Reply")]));
  assert.equal(inPlace.evidence, 'appeared: 1 × div words left, 1 before; gone: "Making a reply"');
  // Words that hold a secret are none to keep: redacted they would never be on a page again, and nothing would be waited for.
  const secret = await chat(moments([-1, HELLO], [0, HELLO, ASKED, inReply("Making a reply for demo@shop.test")], [9_000, HELLO, ASKED, inReply("Reply")]), { redact });
  assert.equal(secret.evidence, "Hello\nDo you ship?\nReply");
});

test("a later run waits for the words to go as for the block to come, and asks no model: it passes neither while the page says that it is working nor on a page between that says nothing and has no result yet", async () => {
  const replay = (shown: Parameters<typeof chat>[0]) => chat(shown, { data: talked(MADE), explore: false, around: "img picture" });
  const passed = await replay(pictures(CAPTION));
  assert.deepEqual([passed.ended, passed.looks.length, Math.floor(passed.at), passed.evidence], ["passed", 0, 24, MADE], `at ${passed.at} s: a second after the pictures`);
  const [stale, how] = [`recording stale at step 2 (${JSON.stringify(REPLY)}): `, " within 180 s; run with --heal or --allow-explore staging"];
  assert.equal((await replay(pictures(CAPTION, Infinity))).ended, `${stale}"Making your picture" did not go${how}`);
  assert.equal((await replay(pictures(CAPTION, 20_000, Infinity))).ended, `${stale}no new img picture came${how}`);
});

test("a quote the page showed while its result was awaited is not recorded where nothing else proves the result: a replay would pass on those words without it, so every run asks the model and says why", async () => {
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  const unkept = `omniqa: nothing recorded for ${step}: the page showed "Today" while the result was still awaited, and a replay would pass on those words without it; every run asks the model, until the claim names what the page shows only once the result is there`;
  /** The run's last two lines: that nothing is recorded and why, then the line of any assert that held. */
  const lines = (run: { looks: unknown[] }) => [unkept, `omniqa: verified ${step}: "Today" (${run.looks.length} model call${run.looks.length === 1 ? "" : "s"})`];
  // The cards say a number and nothing else: no words that could be gone.
  const wordless = await chat(pictures((percent) => `${percent}%`), { around: "img picture", quote: "Today" });
  assert.deepEqual([wordless.ended, wordless.evidence, wordless.reports.slice(-2)], ["passed", undefined, lines(wordless)]);
  // The cards said another thing between the verifier's looks, which it never named: the words it did name are gone on that page too, and a run would pass on it.
  const renamed = await chat(pictures((percent) => (percent < 50 ? CAPTION(percent) : "Almost there")), { around: "img picture", quote: "Today" });
  assert.deepEqual([renamed.ended, renamed.evidence, renamed.reports.slice(-2)], ["passed", undefined, lines(renamed)]);
  // The pictures were there at the verifier's first look, a second and a half after the click: no look found the claim not to hold, and the page that had stood still meanwhile said the words.
  const quick = await chat(pictures(CAPTION, 1_500, 1_500), { around: "img picture", quote: "Today" });
  assert.deepEqual([quick.ended, quick.evidence, quick.looks.length, quick.reports.slice(-2)], ["passed", undefined, 1, lines(quick)]);
  // A recording whose words are gone is left as it is: nothing was healed, and the line of a heal is not said.
  const stale = await chat(pictures((percent) => `${percent}%`), { data: talked("Yesterday"), around: "img picture", quote: "Today" });
  assert.deepEqual([stale.ended, stale.evidence, stale.reports], ["passed", "Yesterday", lines(stale)]);
  // Words that came with the result are recorded as ever, and a heal by them is a heal.
  const healed = await chat(TALK, { data: talked("Reply: on Mondays"), around: null });
  assert.deepEqual([healed.ended, healed.evidence, healed.reports], ["passed", "Hello\nDo you ship?\nReply: on Sundays", [`omniqa: re-verified ${step}: evidence "Reply: on Mondays" -> "Hello\\nDo you ship?\\nReply: on Sundays" (a reply is there; 1 model call)`]]);
  // Where nothing is counted (a native app) the pages the verifier looked at are known all the same.
  const native = await chat(pictures((percent) => `${percent}%`), { counts: false, quote: "Today" });
  assert.deepEqual([native.ended, native.evidence, native.reports.slice(-2)], ["passed", undefined, lines(native)]);
  // A test's first run on which the recorded proof came before the result (a card to come is a picture too), and the verifier
  // shows no block for the result: the proof stays, as there is nothing to put in its place, and the line says what a later run does.
  const early = "appeared: 1 × img picture, 2 before";
  const kept = await chat(pictures((percent) => `${percent}%`), { data: talked(early), firstRun: true, around: null, quote: "Today" });
  const stays = unkept.replace(/every run .*$/, "what is recorded came before the result on this run and stays, so a later run passes on it: word the claim for what the page shows only once the result is there");
  assert.deepEqual([kept.ended, kept.evidence, kept.reports.slice(-2)], ["passed", early, [stays, lines(kept)[1]]]);
});

test("the words of a recorded proof are held against a later run's pages like those its own verifier names: a first run that saw the claim denied and then proven on the page the proof came on keeps the proof, and a proof whose blocks come no more is made anew with them", async () => {
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  // The look at the page the proof came on found no result, and the next look at the same page did. No look of this run saw the
  // page at work, so none named its words: without the recorded ones no proof was made, and the quote took its place or nothing did.
  const twice = await chat(pictures(CAPTION), { data: talked(MADE), firstRun: true, around: "img picture", blind: 1, quote: "Today" });
  assert.deepEqual([twice.ended, twice.evidence, twice.looks.length, twice.reports.filter((line) => line.includes(" step 2 "))], ["passed", MADE, 2, [`omniqa: verified ${step}: ${MADE} (2 model calls)`]]);
  // A proof that asks for more pictures than come: the verifier looks once the assert's time is up, when the page says nothing of
  // its work any more, and the proof is made anew by the words the recording has.
  const more = MADE.replace("1 ×", "3 ×");
  const healed = await chat(pictures(CAPTION), { data: talked(more), around: "img picture", quote: "Today" });
  assert.deepEqual([healed.ended, healed.evidence, healed.looks.length], ["passed", MADE, 1]);
  assert.equal(healed.reports.at(-1), `omniqa: re-verified ${step}: evidence ${JSON.stringify(more)} -> ${JSON.stringify(MADE)} (a reply is there; 1 model call)`);
  // Words the recording has that no page of this run said are none of the new proof's.
  const other = MADE.replace("Making your picture", "Drawing it");
  const unsaid = await chat(pictures(CAPTION), { data: talked(other.replace("1 ×", "3 ×")), around: "img picture", quote: "Today" });
  assert.deepEqual([unsaid.ended, unsaid.evidence], ["passed", other.replace("1 ×", "3 ×")], "no page that waited said them: no proof, and what is recorded stays");
});

/** A chat that keeps what it said: the reply of the run before stands there, and the reply to come says the same, `reply` ms after the message. One that is still loading shows the earlier reply only `loaded` ms after it was opened. */
const SAID = "Reply: on Sundays";
/** The reply of the run before stands below the screen until the message is sent. */
const onceSent = (since: number): string[] => (since < 0 ? ["then"] : []);
/** Whether a look of the verifier's was told that the page showed `SAID` before the step. */
const toldSaid = (look: { prompt: string }): boolean => look.prompt.includes(`\nBefore the step: the page already showed ${JSON.stringify(SAID)} before the step`);
const repeating = (reply: number, loaded = 0) => (since: number, now: number): Shown => {
  const before: Shown = now < loaded ? [HELLO] : [HELLO, ["#then div.left words left", SAID]];
  return since < 0 ? before : [...before, ASKED, ...(since < reply ? [] : [inReply(SAID)])];
};

test("words the page showed before the step, and shows still when the assert begins, prove no result that was waited for: the model looks, or the run is stale at once", async () => {
  // 0.39.0 to 0.42.0 asked only whether the page shows the words: the reply of the run before did, at once, and so it did where no reply came.
  const data = talked(SAID);
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  const stood = `evidence ${JSON.stringify(SAID)} was on the page before the step, which proves no result`;
  for (const reply of [9_000, Infinity]) {
    const run = await chat(repeating(reply), { data, explore: false });
    assert.deepEqual([run.ended, run.looks.length, run.at < 1], [`recording stale at ${step}: ${stood}; run with --heal or --allow-explore staging`, 0, true], `a reply after ${reply} ms, at ${run.at} s`);
  }
  // Where a model may be asked, it looks until the reply is there. This one quotes all the page says, and the page said each line of
  // it while the reply was awaited, the reply's too: recorded, as up to 0.44.0, it passed on the next run the moment the message was sent.
  const asked = await chat(repeating(9_000), { data, around: null, replies: 2 });
  assert.deepEqual([asked.ended, asked.looks.length > 1, asked.at >= 9, asked.evidence], ["passed", true, true, SAID], `at ${asked.at} s, ${asked.looks.length} looks`);
  assert.deepEqual(asked.reports.map((line) => line.split(" step 2 ")[0]), ["omniqa: nothing recorded for", "omniqa: verified"]);
  // A verifier that quotes the recorded words once more has healed nothing: the recording stands, and the line says what a first run says.
  const same = await chat(repeating(9_000), { data, around: null, replies: 2, quote: SAID });
  assert.deepEqual([same.ended, same.evidence, same.reports.at(-1)], ["passed", SAID, `omniqa: verified ${step}: ${JSON.stringify(SAID)} (${same.looks.length} model calls)`]);
  const never = await chat(repeating(Infinity), { data, around: null, replies: 2 });
  assert.equal(never.ended, `behavior changed at ${step}: ${stood} and the claim no longer holds: no reply yet`);
  // The count begins when the step's first action finds its element: an earlier reply the page was still loading until then stood there before the step.
  const loading = await chat(repeating(Infinity, 1_500), { data, explore: false, opens: 2_000 });
  assert.equal(loading.ended, `recording stale at ${step}: ${stood}; run with --heal or --allow-explore staging`);
  // Words that went with the step come back with its result: a line that says the same once the saving is over.
  const saved = await chat(moments([-1, HELLO, lineOf("All saved")], [0, HELLO, lineOf("Saving")], [9_000, HELLO, lineOf("All saved")]), { data: talked("All saved"), explore: false });
  assert.deepEqual([saved.ended, saved.looks.length, Math.floor(saved.at)], ["passed", 0, 9]);
  // A quote of which one line stood there and another came is waited for as ever.
  const greeted = await chat(TALK, { data: talked(`Hello\n${SAID}`), explore: false });
  assert.deepEqual([greeted.ended, greeted.looks.length, Math.floor(greeted.at)], ["passed", 0, 9]);
  // The page a count begins on is read for its words too: one that cannot be read at that moment fails no step, and its words are then unknown.
  assert.equal((await chat(TALK, { unread: true })).ended, "passed");
  // Nothing is counted for a native app, and an assert without a timeout waits for no result: both go by the words alone, as before.
  const native = await chat(repeating(Infinity), { data, explore: false, counts: false });
  const once = await chat(repeating(Infinity), { data, explore: false, steps: (agent) => agent.do(SEND).then(() => agent.assert(REPLY)) });
  assert.deepEqual([native.ended, once.ended], ["passed", "passed"]);
});

test("a verifier that is asked about words that stood on the page before the step is told so, and on no other run", async () => {
  // Measured with a real model on a chat that keeps the reply of the run before: asked whether "the assistant answered the question",
  // it took that reply for the answer in 12 looks of 13, and in none of 33 once it was told.
  const data = talked(SAID);
  const told = `Claim: ${REPLY}\nBefore the step: the page already showed ${JSON.stringify(SAID)} before the step that this claim follows was done. Those words were there without the step and prove nothing of the claim: it holds only when something else on the page proves it, which may be the same words a second time.\nScreenshot: `;
  const asked = await chat(repeating(9_000), { data, around: null, replies: 2 });
  assert.deepEqual([asked.ended, asked.looks.length > 1, asked.looks.filter((look) => !look.prompt.startsWith(told)).length], ["passed", true, 0], asked.looks[0]!.prompt.slice(0, 400));
  // With replay off the verifier judges every run, and is told on such a one too.
  const every = await chat(repeating(9_000), { data, around: null, replies: 2, replay: false });
  assert.deepEqual([every.ended, every.looks.length > 1, every.looks.filter((look) => !look.prompt.startsWith(told)).length], ["passed", true, 0]);
  // Not on a first run, which has no recorded words; not where the recorded words did not stand there; not where nothing is counted.
  const first = await chat(repeating(9_000), { around: null, replies: 2 });
  const gone = await chat(TALK, { data: talked("Reply: on Mondays"), around: null });
  const native = await chat(repeating(9_000), { data, around: null, replies: 2, counts: false, replay: false });
  for (const [name, run] of Object.entries({ first, gone, native })) assert.deepEqual([run.ended, run.looks.length > 0, run.looks.some((look) => look.prompt.includes("Before the step"))], ["passed", true, false], name);
});

test("a verifier's own words for a result that is waited for prove nothing where the page showed them before the step and no block came where it points: that look found nothing, and the next is told so", async () => {
  // Seen on a real product, on a test's first run on a phone: a gallery kept the clip of the run before, the verifier's first look
  // took it for the new one, which was 5% made, and the assert passed on it; its quote of that clip was recorded as the proof.
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  const told = toldSaid;
  // A verifier that takes the reply of the run before for the answer, and wants a second one once it is told (12 looks of 13, and none of 33).
  const first = await chat(repeating(9_000), { quote: SAID, told: 2 });
  assert.deepEqual([first.ended, first.at >= 9, first.evidence], ["passed", true, "appeared: 1 × div words left, 2 before"], `at ${first.at} s`);
  assert.deepEqual(first.looks.map(told), first.looks.map((_, i) => i > 0), "told from its second look on");
  assert.equal(first.reports.at(-1), `omniqa: verified ${step}: appeared: 1 × div words left, 2 before (${first.looks.length} model calls)`);
  // No reply comes: the assert fails, where it passed two seconds after the message.
  const never = await chat(repeating(Infinity), { quote: SAID, told: 2, timeout: 20_000 });
  assert.deepEqual([never.ended, never.evidence], [`assertion failed at ${step}: no reply yet`, undefined]);
  // Nor is a recorded proof confirmed by such words, on a test's first run: the card of a picture to come is a picture too.
  const early = await chat(moments([-1, HELLO, inReply(SAID)], [0, HELLO, inReply(SAID), ASKED, tile("made")], [9_000, HELLO, inReply(SAID), ASKED, tile("made"), ["#new div.left words left", SAID]]), { data: talked("appeared: 1 × img picture"), firstRun: true, quote: SAID, told: 2 });
  assert.deepEqual([early.ended, early.at >= 9, early.looks.map(told)], ["passed", true, early.looks.map((_, i) => i > 0)], `at ${early.at} s`);
  // A verifier that says so once more, told: its word stands as on a later run, and its words are not recorded.
  const again = await chat(repeating(Infinity), { quote: SAID });
  assert.deepEqual([again.ended, again.evidence, again.looks.map(told)], ["passed", undefined, [false, true]]);
  assert.match(again.reports.at(-2)!, /^omniqa: nothing recorded for step 2 .*: the page showed "Reply: on Sundays" while the result was still awaited/);
  // Words that came with the step, a block that came where the verifier points, a page nothing is counted on: looked at once, as ever.
  const sent = await chat(repeating(9_000), { replies: 2 });
  const block = await chat(moments([-1, HELLO], [0, HELLO, ASKED], [1_000, HELLO, ASKED, ["#reply div.left words left", "Hello"], ["p words", "Reply"]]), { around: "#reply", quote: "Hello" });
  const native = await chat(repeating(Infinity), { quote: SAID, counts: false });
  for (const [name, run] of Object.entries({ sent, block, native })) assert.deepEqual([run.ended, run.looks.some(told), run.looks.some((look) => look.prompt.includes("Before the step"))], ["passed", false, false], name);
  assert.deepEqual([block.looks.length, block.evidence], [1, "appeared: 1 × div words left, 1 before"]);
});

test("the words a page showed before the step are all it said then, below its screen too: a look that quotes the result of the run before once a phone's screen shows it found nothing", async () => {
  // Seen on a real product: on a phone the gallery with the clip of the run before begins below the screen when the step's button
  // is pressed, and stands on it once the new clip's card has come. A page's table and text are its screen's, so that clip was
  // not among the words the page showed before the step, and the look that took it for the new one passed as it had before.
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  const proof = "appeared: 1 × div words left, 2 before";
  const first = await chat(repeating(9_000), { below: onceSent, quote: SAID, told: 2 });
  assert.deepEqual([first.ended, first.at >= 9, first.evidence], ["passed", true, proof], `at ${first.at} s`);
  assert.deepEqual(first.looks.map(toldSaid), first.looks.map((_, i) => i > 0), "told from its second look on");
  // No reply comes: the assert fails, where it passed two seconds after the message.
  const never = await chat(repeating(Infinity), { below: onceSent, quote: SAID, told: 2, timeout: 20_000 });
  assert.deepEqual([never.ended, never.evidence], [`assertion failed at ${step}: no reply yet`, undefined]);
  // The screen shows it three seconds later: the pages in between said it all the while, below their screens, so it did not come back with the step.
  const later = await chat(repeating(30_000), { below: (since) => (since < 3_000 ? ["then"] : []), quote: SAID, told: 2 });
  assert.deepEqual([later.ended, later.at >= 30, later.evidence], ["passed", true, proof], `at ${later.at} s`);
  assert.deepEqual([later.looks.some(toldSaid), later.looks.findIndex(toldSaid) > 1], [true, true], "told once a look had quoted it, and no look before");
  // A block that came where the verifier points is the result, whatever the page says below its screen: the same words a second time.
  const twice = await chat(repeating(1_000), { below: () => ["then"], quote: SAID });
  assert.deepEqual([twice.ended, twice.at < 9, twice.evidence, twice.looks.some(toldSaid)], ["passed", true, proof, false], `at ${twice.at} s`);
  // An engine that reads its screen alone goes by that, as before: such a look is taken at its word.
  const screen = await chat(repeating(9_000), { below: onceSent, quote: SAID, told: 2, whole: false });
  assert.deepEqual([screen.ended, screen.at < 9, screen.evidence, screen.looks.length], ["passed", true, SAID, 1], `at ${screen.at} s`);
  // A run in which no model may look weighs none: a replay reads no page twice for it.
  const replayed = await chat(TALK, { data: talked(CAME), explore: false });
  assert.deepEqual([replayed.ended, replayed.looks.length, replayed.wholes, first.wholes > 0], ["passed", 0, 0, true]);
});

test("an assert without a timeout asks and answers what it always did, and a proof it cannot count is none", async () => {
  const now = { steps: (agent: Agent) => agent.do(SEND).then(() => agent.assert(REPLY)) };
  const there = moments([-1, HELLO], [0, HELLO, inReply("Reply")]);
  const a = await chat(there, now);
  assert.deepEqual([a.evidence, a.looks.length, a.looks[0]!.schema, a.points], ["Hello\nReply", 1, VERIFICATION_SCHEMA, []]);
  assert.doesNotMatch(a.looks[0]!.system + a.looks[0]!.prompt, /x and y|Screenshot:/);
  // Its timeout was taken out by hand: the words are recorded in the proof's place, and nothing is waited for that is not looked for.
  const taken = await chat(there, { ...now, data: talked("appeared: 1 × div words left") });
  assert.deepEqual([taken.evidence, taken.at < 5], ["Hello\nReply", true]);
});

test("a block that had come on a page which the verifier found not to prove the claim proves nothing, and nor do the words that page said; a verifier that was wrong about the page the claim holds on says nothing against the block", async () => {
  // The reply was there when the verifier saw none, and the claim held once a button stood beside it: a run would pass on the reply's block without the button, and on its words as well.
  const beside = await chat(moments([-1, HELLO], [0, HELLO, ASKED], [1_000, HELLO, ASKED, inReply("Reply")], [7_000, HELLO, ASKED, inReply("Reply"), ["button.copy"]]), { blind: 1 });
  assert.deepEqual([beside.evidence, beside.looks.length, beside.reports.at(-2)!.split(" step 2 ")[0]], [undefined, 3, "omniqa: nothing recorded for"]);
  // A verifier that was wrong about a page that has not changed since says nothing against the proof.
  const wrong = await chat(moments([-1, HELLO], [0, HELLO, ASKED], [1_000, HELLO, ASKED, inReply("Reply")]), { blind: 1 });
  assert.deepEqual([wrong.evidence, wrong.looks.length], ["appeared: 1 × div words left, 1 before", 2]);
  // The block was there at such a look, and still being written: a page that moves is none a run would pass on.
  const written = await chat(moments([-1, HELLO], [0, HELLO, ASKED], ...writing(1_000, 5_000, (la) => [HELLO, ASKED, inReply(`Well, ${la}`)]), [5_000, HELLO, ASKED, inReply("Reply")]));
  assert.deepEqual([written.evidence, written.looks.length], ["appeared: 1 × div words left, 1 before", 2]);
});

/** A chat that is still opening when the message is sent: its greeting comes `hello` ms after it was opened, and nothing it shows before says so; the reply so many ms after the message. */
const opening = (reply: number, hello = 1_500) => (since: number, now: number): Shown => {
  const there: Shown = [["#head h1 words", "Chat"], ...(now < hello ? [] : [HELLO])];
  return since < 0 ? there : [...there, ASKED, ...(since < reply ? [] : [inReply("Reply: We do")])];
};

test("a replay counts from a page at rest: what the page before the message still loads (a chat's greeting) is no reply", async () => {
  const data = talked("appeared: 1 × div words left; gone: moving");
  const cached = { explore: false, pending: () => Date.now() < 1_500 };
  const answered = await chat(opening(20_000), { ...cached, data });
  assert.deepEqual([answered.ended, answered.at], ["passed", 21], "the greeting had not been taken for the reply");
  const never = await chat(opening(Infinity), { ...cached, data });
  assert.match(never.ended, /: no new div words left came within 180 s; /);
  // The step it counts from is not always the one before it: an assert on what the page shows at once stands between.
  const shown = "the sent message is in the chat";
  const steps = async (agent: Agent) => { await agent.do(SEND); await agent.assert(shown); await agent.assert(REPLY, { timeout: 180_000 }); };
  const between = { t: { [SENT]: data.t![SENT]!, [stepKey(1, shown)]: { claim: shown, evidence: "Do you ship?" }, [stepKey(2, REPLY)]: { claim: REPLY, evidence: "appeared: 1 × div words left" } } };
  const later = await chat(opening(20_000), { ...cached, data: between, steps });
  assert.deepEqual([later.ended, later.at], ["passed", 21]);
  // A test whose assert was reworded replays the steps before it: what the assert then records is counted from a page at rest too.
  const reworded = await chat(opening(20_000), { ...cached, explore: true, data: { t: { [SENT]: data.t![SENT]! } } });
  assert.equal(reworded.evidence, "appeared: 1 × div words left, 1 before");
  // Every other step waits for the page that has just opened to come up, and no longer, the last of a test too: the message was sent half a
  // second after the page's requests were answered, and the reply is there by its words. The step an assert counts from had its wait already.
  for (const explore of [false, true]) {
    const words = await chat(opening(3_000), { ...cached, explore, data: talked("We do") });
    assert.deepEqual([answered.sent, words.ended, words.looks.length, words.sent], [2.5, "passed", 0, 2]);
  }
  // Nor does one wait any longer for an assert that has nothing recorded and may not ask a model: it fails whatever has come.
  const barred = await chat(opening(3_000), { ...cached, data: { t: { [SENT]: data.t![SENT]! } } });
  assert.match(barred.ended, /no recording for step 2/);
  assert.equal(barred.sent, 2);
});

/**
 * A page that has just opened when the test's first step is done, on the test's own clock: it asks its server until `asks` ms after
 * it opened and shows `shows(ms)`. Each step is a click on the button it names, which the page answers on its screen; a click on Next
 * opens another address, which asks and shows as the first did. The steps at `planned` have no recording: the executor does each
 * without a thought. `blind` is an engine that does not see a page's requests. `fixture`: before the steps at these places a
 * fixture loads the page again at its own address, having said so to the agent: the page asks and shows as it did when it
 * opened. Answers when each click landed, in ms.
 */
function justOpened(steps: ("Accept" | "Next")[], o: { asks?: number; shows?: (ms: number) => string; planned?: number[]; blind?: boolean; fixture?: number[] } = {}): Promise<number[]> {
  return onClock(async () => {
    let [url, from, clicks] = ["http://app/", Date.now(), 0];
    const landed: number[] = [];
    const click = (name: string): Action => {
      landed.push(Date.now());
      clicks++;
      if (name === "Next") [url, from] = [`http://app/${"n".repeat(clicks)}`, Date.now()];
      return { verb: "click", targets: [{ kind: "text", value: name }], fingerprint: { tag: "button", text: name } };
    };
    const engine: Engine = {
      snapshot: async () => ({ ...page([el("e1", "button", "Accept"), el("e2", "button", "Next")], `${o.shows?.(Date.now() - from) ?? "Hello"} ${"*".repeat(clicks)}`), url }),
      screenshot: async () => ({ png: SHOT, scale: 1 }),
      perform: async (decision, snapshot) => click(snapshot.elements.find((e) => e.ref === decision.ref)!.name),
      async replay(action) { click(action.fingerprint!.text!); },
      ...(o.blind === true ? {} : { pending: async () => Date.now() - from < (o.asks ?? 0) }),
    };
    const intents = steps.map((name) => `press ${name}`);
    const { store } = memoryStore({ t: Object.fromEntries(steps.flatMap((name, i) => (o.planned?.includes(i) === true ? [] : [[stepKey(i, intents[i]!), { intent: intents[i]!, actions: [{ ...click(name), reaction: "screen" as const }] }]]))) });
    [url, from, clicks, landed.length] = ["http://app/", Date.now(), 0, 0];
    const { models } = fakeModels({ executor: (o.planned ?? []).flatMap((i) => [d("click", steps[i] === "Accept" ? "e1" : "e2"), d("done")]) });
    const agent = createAgent({ engine, models, store, title: "t", environment: "staging", explore: true, report: () => undefined });
    for (const [i, intent] of intents.entries()) {
      if (o.fixture?.includes(i) === true) {
        agent.elsewhere();
        from = Date.now();
      }
      await agent.do(intent);
    }
    return landed;
  });
}

test("a replayed action on a page that has just opened waits until the page has come up: its first requests answered and nothing new on its screen for half the still time since, the miss timeout at most; an action after it on the same address is done at once, and one on another address waits again", async () => {
  // The page is looked at every eighth of a second: it has its answers at the look after 300 ms, and half a second later the click lands.
  assert.deepEqual(await justOpened(["Accept", "Accept", "Next", "Accept"], { asks: 300 }), [875, 875, 875, 1_750]);
  // What comes on its screen meanwhile begins the half second anew: a layer that comes with the page's data is there by the click.
  assert.deepEqual(await justOpened(["Accept"], { shows: (ms) => (ms < 300 ? "Loading" : "Hey! How are you doing today?") }), [875]);
  // A page that stands still with nothing asked has come up, and its digits are no news: a clock, the countdown of an offer.
  assert.deepEqual(await justOpened(["Accept"], { shows: (ms) => `The offer ends in ${600 - Math.floor(ms / 125)} s` }), [500]);
  // One that never has its answers, or never shows the same twice, is acted on after the miss timeout, as it was before.
  assert.deepEqual(await justOpened(["Accept"], { asks: Infinity }), [5_000]);
  assert.deepEqual(await justOpened(["Accept"], { shows: (ms) => "abcdefgh"[Math.floor(ms / 125) % 8]! }), [5_000]);
  // An engine that does not see a page's requests (a native app) is not waited for.
  assert.deepEqual(await justOpened(["Accept"], { asks: 300, blind: true }), [0]);
});

test("a step the executor plans is not waited for, having had a model's time, and the page it acted on is no new one to the replayed step after it", async () => {
  assert.deepEqual(await justOpened(["Accept", "Accept"], { asks: 300, planned: [0] }), [0, 0]);
  // The page a planned click opened is a new one to the step replayed next.
  assert.deepEqual(await justOpened(["Next", "Accept"], { asks: 300, planned: [0] }), [0, 875]);
});

/**
 * A page that works after a click, on the test's own clock: `rest` things move on it at rest, and three more from `after` ms after
 * a click on Send or Next until `takes` ms later (one time for every click, or one for each in turn, the last for the rest;
 * `Infinity`: for good). Next opens another address as well, and Type only types. Each step is the buttons it clicks; one with a
 * `*` was recorded once the page had finished (`Action.gone`). `planned`: nothing is recorded, and the executor does each step, two
 * seconds a thought. `blind` is an engine that counts nothing. `slips`: the last step's click is not done at its first try (a
 * replayed one misses its button, and the step is planned and healed). `fixture`: before the steps at these places a fixture
 * acted on the page, having said so to the agent. Answers when each click landed, in ms, what the recording says was gone before
 * each action, what the run reported, and how many waits were taken off the test's clock.
 */
function atWork(steps: string[][], o: { takes?: number | number[]; after?: number; rest?: number; planned?: boolean; blind?: boolean; slips?: boolean; fixture?: number[] } = {}) {
  return onClock(async () => {
    let [url, typed, looks] = ["http://app/", 0, 0];
    /** When the page began to work: each click on Send or Next. */
    const began: number[] = [];
    const landed: number[] = [];
    const takes = [o.takes ?? 3_000].flat();
    const works = (at: number, i: number): boolean => Date.now() - at >= (o.after ?? 0) && Date.now() - at - (o.after ?? 0) < (takes[Math.min(i, takes.length - 1)] as number);
    const moving = (): number => (o.rest ?? 2) + 3 * began.filter(works).length;
    const click = (name: string): Action => {
      landed.push(Date.now());
      if (name === "Type") typed++;
      else began.push(Date.now());
      if (name === "Next") url = `http://app/${began.length}`;
      return { verb: "click", targets: [{ kind: "text", value: name }], fingerprint: { tag: "button", text: name } };
    };
    const engine: Engine = {
      snapshot: async () => ({ ...page([el("e1", "button", "Send"), el("e2", "button", "Type"), el("e3", "button", "Next")], `${began.length} sent, ${typed} typed`), url }),
      screenshot: async () => ({ png: SHOT, scale: 1 }),
      async perform(decision, snapshot) {
        if (slip()) {
          decisions.unshift(d("click", decision.ref));
          throw new Error("the button moved");
        }
        return click(snapshot.elements.find((e) => e.ref === decision.ref)!.name);
      },
      async replay(action) {
        if (slip()) throw new ReplayMiss("no button reads Send");
        click(action.fingerprint!.text!);
      },
      ...(o.blind === true ? {} : { kinds: async (): Promise<Kinds> => ({ counts: moving() > 0 ? { moving: moving() } : {}, look: ++looks, size: 0 }) }),
    };
    const names = steps.map((buttons) => buttons.map((name) => name.replace("*", "")));
    const intents = names.map((buttons, i) => `step ${i + 1}: press ${buttons.join(", then ")}`);
    const kept = (name: string): Action => ({ ...click(name.replace("*", "")), reaction: "screen", ...(name.endsWith("*") ? { gone: ["moving"] } : {}) });
    const { store, data } = memoryStore({ t: o.planned === true ? {} : Object.fromEntries(steps.map((buttons, i) => [stepKey(i, intents[i]!), { intent: intents[i]!, actions: buttons.map(kept) }])) });
    [url, typed, began.length, landed.length] = ["http://app/", 0, 0, 0];
    const refs: Record<string, string> = { Send: "e1", Type: "e2", Next: "e3" };
    // A replay asks the executor of the step it missed alone.
    const decisions = (o.planned === true ? names : names.slice(-1)).flatMap((buttons) => [...buttons.map((name) => d("click", refs[name])), d("done")]);
    let slipped = o.slips !== true;
    /** Whether this try is the one that fails: the first of the last step. */
    const slip = (): boolean => !slipped && began.length === steps.length - 1 && (slipped = true);
    const models: Models = {
      async complete<T>(role: Role): Promise<T> {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return (role === "reviewer" ? { verdict: "test-rot", reasoning: "the same button" } : decisions.shift()) as T;
      },
    };
    const reports: string[] = [];
    let lifted = 0;
    const agent = createAgent({ engine, models, store, title: "t", environment: "staging", explore: true, report: (m) => reports.push(m), waiting: (_ms, work) => (lifted++, work()) });
    for (const [i, intent] of intents.entries()) {
      if (o.fixture?.includes(i) === true) agent.elsewhere();
      await agent.do(intent);
    }
    return { landed, gone: intents.map((intent, i) => (data.t![stepKey(i, intent)] as DoEntry).actions.map((action) => action.gone)), reports, lifted };
  });
}

test("a step that is planned notes of an action that the page had finished first: more moved on it after an earlier action on its address than before that one, and no more did when this one was done", async () => {
  // A thought takes two seconds: Send is clicked at 2 s, the page works until 5 s, and the next step's click lands at 6 s.
  assert.deepEqual((await atWork([["Send"], ["Send"]], { planned: true })).gone, [[undefined], [["moving"]]]);
  // An action done while the page still works is not noted, and the one after it is, once the work is over: the level is the one before the work began.
  assert.deepEqual((await atWork([["Send"], ["Type", "Send"]], { planned: true, takes: 5_000 })).gone, [[undefined], [undefined, ["moving"]]]);
  // What never stops is no work that was seen to end: a player, a carousel.
  assert.deepEqual((await atWork([["Send"], ["Send"]], { planned: true, takes: Infinity })).gone, [[undefined], [undefined]]);
  // Another address is another page: how much moves there says nothing of the one before.
  assert.deepEqual((await atWork([["Next"], ["Send"]], { planned: true })).gone, [[undefined], [undefined]]);
  // An engine that counts nothing (a native app) notes nothing.
  assert.deepEqual((await atWork([["Send"], ["Send"]], { planned: true, blind: true })).gone, [[undefined], [undefined]]);
  // The note is of the action that was done: one that is not done at its first try is noted at the try that does it.
  assert.deepEqual((await atWork([["Send"], ["Send"]], { planned: true, slips: true })).gone, [[undefined], [["moving"]]]);
});

test("a replayed action that was recorded once the page had finished waits for the page to finish: until no more moves on it than before the work began, for half the still time on end; an action recorded without that is done at once", async () => {
  // The page works for three seconds after Send and is looked at every quarter of a second: no more moves at the look after 3 s, and half a second later the click lands.
  assert.deepEqual(await atWork([["Send"], ["Send*"]]), { landed: [0, 3_500], gone: [[undefined], [["moving"]]], reports: [], lifted: 0 });
  // As it was without the note, and where the engine counts nothing.
  assert.deepEqual((await atWork([["Send"], ["Send"]])).landed, [0, 0]);
  assert.deepEqual((await atWork([["Send"], ["Send*"]], { blind: true })).landed, [0, 0]);
  // An action that is done while the page works (a message typed while the reply is written) leaves the level where it was, and the one after it waits for that.
  assert.deepEqual((await atWork([["Send"], ["Type", "Send*"]])).landed, [0, 0, 3_500]);
  // A page that shows its work a moment after the click is not taken for one that has finished: the half second begins anew.
  assert.deepEqual((await atWork([["Send"], ["Send*"]], { after: 300 })).landed, [0, 4_000]);
  // Past the miss timeout the wait is the page's work, off the test's clock.
  const long = await atWork([["Send"], ["Send*"]], { takes: 9_000 });
  assert.deepEqual([long.landed, long.reports, long.lifted], [[0, 9_500], [], 1]);
  // Another address is another page: nothing of the one before is waited for.
  assert.deepEqual((await atWork([["Next"], ["Send*"]], { takes: Infinity })).landed, [0, 0]);
  // A replayed action that misses its element after the wait is planned, and the step is healed with its note: the page had finished before the action that was done.
  const healed = await atWork([["Send"], ["Send*"]], { slips: true });
  assert.deepEqual([healed.landed, healed.gone, healed.reports.map((line) => line.split(" after ")[0])], [[0, 5_500], [[undefined], [["moving"]]], ['omniqa: healed step 2 ("step 2: press Send")']]);
});

test("a page that has not finished in the work time is acted on all the same, and the run says so in a line; the page is taken as it is from there on", async () => {
  // What the first Send started never stops; what the second starts takes three seconds, and the third waits for those alone.
  const stuck = await atWork([["Send"], ["Send*"], ["Send*"]], { takes: [Infinity, 3_000] });
  assert.deepEqual(stuck.landed, [0, 180_000, 183_500]);
  assert.deepEqual(stuck.reports, ['omniqa: step 2 ("step 2: press Send") waited 180 s for the page to finish what it was doing, and more moves on it still than before: going on']);
});

test("a replayed action after a fixture acted on the page (a sign-up that loads it again at its own address) waits for the page to come up as for one that has just opened, and how much moved on the page before says nothing of the one the fixture leaves: nothing is waited for by it and nothing noted", async () => {
  // The page a fixture loaded again asks its server for 300 ms more: the click lands half a second after the look that finds it answered, and the next one at once.
  assert.deepEqual(await justOpened(["Accept", "Accept", "Accept"], { asks: 300, fixture: [1] }), [875, 1_750, 1_750]);
  // More moves for good on the page a sign-up leaves (a badge that pulses): an action that was recorded once the page had finished is not held back by the page before.
  assert.deepEqual(await atWork([["Send"], ["Send*"]], { takes: Infinity, fixture: [1] }), { landed: [0, 0], gone: [[undefined], [["moving"]]], reports: [], lifted: 0 });
  // Nor does a step that is planned note of its action that the page before had finished.
  assert.deepEqual((await atWork([["Send"], ["Send"]], { planned: true, fixture: [1] })).gone, [[undefined], [undefined]]);
});

test("a replayed step begins once the page has as many blocks of the result's kind as its proof was made beside: a greeting that comes by itself, with no request open, is not taken for the reply", async () => {
  // The model took its time, so the assistant had said hello before the message was sent. A replay sent it after a second, and the greeting came then.
  const walk = await chat(opening(20_000));
  assert.deepEqual([walk.ended, walk.evidence], ["passed", "appeared: 1 × div words left, 1 before"]);
  const cached = { explore: false, data: walk.data };
  const answered = await chat(opening(20_000, 3_000), cached);
  assert.deepEqual([answered.ended, answered.sent, answered.at], ["passed", 4, 21]);
  const never = await chat(opening(Infinity, 3_000), cached);
  assert.match(never.ended, /: no new div words left came within 180 s; /);
  // A page that never has as many (the account's list was emptied) is waited for as long as anything a replay looks for. The step then goes on, and the result is one more than there is.
  const emptied = await chat(opening(20_000, Infinity), cached);
  assert.deepEqual([emptied.ended, emptied.sent, emptied.at], ["passed", 5, 21]);
  // Evidence written before the number was kept says of none, and its step begins once the page stands still, as it did.
  const older = await chat(opening(20_000, 3_000), { explore: false, data: talked("appeared: 1 × div words left") });
  assert.equal(older.sent, 1);
});

test("a step that starts a result and the assert that waits for it are found beside each other across the call of a steps function: the replayed step waits for what the proof was made beside, whichever of the two the function holds", async () => {
  // The function sends, and the test waits for the reply.
  const sends = async (agent: ReturnType<typeof createAgent>) => { await agent.within("send", () => agent.do(SEND)); await agent.assert(REPLY, { timeout: 180_000 }); };
  const walk = await chat(opening(20_000), { steps: sends });
  assert.deepEqual([walk.ended, walk.data], ["passed", { t: { [stepKey(0, "agent.steps.send")]: { steps: "send" }, [stepKey(1, REPLY)]: { claim: REPLY, evidence: "appeared: 1 × div words left, 1 before" } }, send: { [stepKey(0, SEND)]: talked("").t![SENT]! } }]);
  const answered = await chat(opening(20_000, 3_000), { explore: false, data: walk.data, steps: sends });
  assert.deepEqual([answered.ended, answered.sent, answered.at], ["passed", 4, 21], "sent once the greeting had come: it is not taken for the reply");
  // The test sends, and the function waits for the reply.
  const waits = async (agent: ReturnType<typeof createAgent>) => { await agent.do(SEND); await agent.within("answered", () => agent.assert(REPLY, { timeout: 180_000 })); };
  const other = await chat(opening(20_000), { steps: waits });
  assert.deepEqual([other.ended, other.data], ["passed", { t: { [SENT]: talked("").t![SENT]!, [stepKey(1, "agent.steps.answered")]: { steps: "answered" } }, answered: { [stepKey(0, REPLY)]: { claim: REPLY, evidence: "appeared: 1 × div words left, 1 before" } } }]);
  const later = await chat(opening(20_000, 3_000), { explore: false, data: other.data, steps: waits });
  assert.deepEqual([later.ended, later.sent, later.at], ["passed", 4, 21]);
  // A function that has recorded nothing yet says nothing of what comes: the step before its call begins as one with nothing after it,
  // also where the test has a proof recorded after the call, which counts from whatever the function does last.
  const unknown = await chat(opening(20_000, 3_000), { explore: false, data: { t: other.data.t! }, steps: waits });
  assert.deepEqual([unknown.sent, unknown.ended.replace(/ \(.*$/s, "")], [0, "no recording for step 1 of answered"]);
  const around = async (agent: ReturnType<typeof createAgent>) => { await agent.do(SEND); await agent.within("answered", async () => undefined); await agent.assert(REPLY, { timeout: 180_000 }); };
  const past = await chat(opening(20_000, 3_000), { explore: false, data: { t: { ...other.data.t!, [stepKey(2, REPLY)]: { claim: REPLY, evidence: "appeared: 1 × div words left, 1 before" } } }, steps: around });
  assert.equal(past.sent, 0);
});

test("a proof an earlier version made is waited for as that version counted it on either side of the call of a steps function: the engine counts that version's kinds from the test's first step on, whichever recording holds the proof", async () => {
  const then = "appeared: 1 × div.left; gone: div.typing, i.dot";
  const sent = talked("").t![SENT]!;
  // The function sends, and the test has the proof.
  const sends = async (agent: ReturnType<typeof createAgent>) => { await agent.within("send", () => agent.do(SEND)); await agent.assert(REPLY, { timeout: 180_000 }); };
  const outside = await chat(TALK, { explore: false, steps: sends, data: { t: { [stepKey(0, "agent.steps.send")]: { steps: "send" }, [stepKey(1, REPLY)]: { claim: REPLY, evidence: then } }, send: { [stepKey(0, SEND)]: sent } } });
  assert.deepEqual([outside.ended, outside.at, outside.asks.length > 10, outside.asks.filter((ask) => ask.earlier !== true).length], ["passed", 10, true, 0]);
  // The test sends, and the function has the proof.
  const waits = async (agent: ReturnType<typeof createAgent>) => { await agent.do(SEND); await agent.within("answered", () => agent.assert(REPLY, { timeout: 180_000 })); };
  const within = await chat(TALK, { explore: false, steps: waits, data: { t: { [SENT]: sent, [stepKey(1, "agent.steps.answered")]: { steps: "answered" } }, answered: { [stepKey(0, REPLY)]: { claim: REPLY, evidence: then } } } });
  assert.deepEqual([within.ended, within.at, within.asks.length > 10, within.asks.filter((ask) => ask.earlier !== true).length], ["passed", 10, true, 0]);
  // Behind the call of a function that has recorded nothing yet, too: what the function does last is what that proof counts from.
  const planned = await chat(TALK, { steps: sends, data: { t: { [stepKey(0, "agent.steps.send")]: { steps: "send" }, [stepKey(1, REPLY)]: { claim: REPLY, evidence: then } } } });
  assert.deepEqual([planned.ended, planned.asks.filter((ask) => ask.earlier !== true).length], ["passed", 0]);
  // No such proof anywhere: that version's kinds are not counted.
  const none = await chat(TALK, { explore: false, steps: waits, data: { t: { [SENT]: sent, [stepKey(1, "agent.steps.answered")]: { steps: "answered" } }, answered: { [stepKey(0, REPLY)]: { claim: REPLY, evidence: CAME } } } });
  assert.deepEqual([none.ended, none.asks.filter((ask) => ask.earlier === true).length], ["passed", 0]);
});

test("a replayed step waits for what each of the asserts that count from it was proven beside, not the first alone", async () => {
  const shown = "the message appeared in the chat";
  const steps = async (agent: Agent) => { await agent.do(SEND); await agent.assert(shown, { timeout: 180_000 }); await agent.assert(REPLY, { timeout: 180_000 }); };
  const data = { t: { [SENT]: talked("").t![SENT]!, [stepKey(1, shown)]: { claim: shown, evidence: "appeared: 1 × div words right" }, [stepKey(2, REPLY)]: { claim: REPLY, evidence: "appeared: 1 × div words left, 1 before" } } };
  const answered = await chat(opening(20_000, 3_000), { explore: false, data, steps });
  assert.deepEqual([answered.ended, answered.sent, answered.at], ["passed", 4, 21]);
  const never = await chat(opening(Infinity, 3_000), { explore: false, data, steps });
  assert.match(never.ended, /^recording stale at step 3 [^\n]*: no new div words left came within 180 s; /);
});

test("a proof that differs from the recorded one by the number of blocks before the step alone is the same proof: a list that has grown since heals nothing, and another device's list is no evidence of its own", async () => {
  const data = talked(CAME);
  const three: Shown = ["one", "two", "three"].map((name) => [`#${name} div.left words left`, name]);
  // The reply came after its time, while the model was looking.
  const grown = await chat(moments([-1, ...three], [0, ...three, ASKED], [179_900, ...three, ASKED, inReply("Reply"), DOTS], [181_500, ...three, ASKED, inReply("Reply")]), { data });
  assert.deepEqual([grown.ended, grown.data, grown.reports], ["passed", data, [`omniqa: verified step 2 (${JSON.stringify(REPLY)}): appeared: 1 × div words left, 3 before; gone: moving (${grown.looks.length} model calls)`]]);
  // The phone's page has three replies before the message, where the desktop's had one. Its reply comes at the third look after the click.
  const drawn = fakeEngine([page([el("e1", "button", "Send")], "Hello"), page([el("e1", "button", "Send")], "Reply")]).engine;
  let [looks, since, came] = [0, -1, 0];
  const engine: Engine = {
    ...drawn,
    async replay(action) {
      await drawn.replay(action);
      since = looks;
    },
    async kinds(at, ask) {
      const look = ++looks;
      const there = since >= 0 && look > since + 2;
      if (there && came === 0) came = look;
      return { counts: { "div words left": there ? 4 : 3 }, look, size: there ? 5 : 0, ...(ask?.since === undefined ? {} : { came: there ? { "div words left": 1 } : {}, fresh: false }), ...(at === undefined ? {} : { at: there ? [{ kind: "div words left", from: came }] : [], changed: came }) };
    },
  };
  const desktops = talked("appeared: 1 × div words left, 1 before").t!;
  const phone = await onPhone(desktops, { pages: [], engine, stillTime: 20, script: { executor: [{ holds: true, pending: false, evidence: "Reply", reasoning: "a reply is there", x: 300, y: 200 }] } });
  await phone.agent.do(SEND);
  await phone.agent.assert(REPLY, { timeout: 5_000 });
  assert.deepEqual([phone.reports, await phone.steps()], [[`omniqa: verified step 2 (${JSON.stringify(REPLY)}) on mobile: appeared: 1 × div words left, 3 before (1 model call)`], desktops]);
});

/** A chat whose assistant types for four seconds before it says hello, and types again once the message is sent; the reply comes so many ms after the message. */
const greeting = (reply: number) => (since: number, now: number): Shown => {
  const [head, hi]: Block[] = [["#head h1 words", "Chat"], ["#hi div.left words left", "Hi, I am Ann"]];
  if (since < 0) return now < 4_000 ? [head, DOTS] : [head, hi];
  return [head, hi, ASKED, since < reply ? DOTS : inReply("We do")];
};

test("a replay counts from the page its first action finds: what comes while that action waits for its element is no result of it, with a recorded wait before it and without one", async () => {
  // The message can be sent once the assistant has said hello. The page stands still long before, and the greeting passed for the reply of a product that gives none.
  for (const first of [[], [{ verb: "wait" }]] as Action[][]) {
    const data = talked("appeared: 1 × div words left; gone: moving");
    (data.t![SENT] as DoEntry).actions.unshift(...first);
    const cached = { explore: false, opens: 4_000, data };
    const answered = await chat(greeting(20_000), cached);
    assert.deepEqual([answered.ended, answered.sent, answered.at], ["passed", 4, 21]);
    const never = await chat(greeting(Infinity), cached);
    assert.match(never.ended, /: no new div words left came within 180 s; /);
  }
});

test("the page is counted at a step's first action that acts, right before it, and while the step waits, and not at its scrolls, nor at a later action, whose page has what the first one started; ahead of each action it is looked at for what moves on it", async () => {
  const log: string[] = [];
  const engine: Engine = {
    ...fakeEngine([cartPage]).engine,
    async replay(action, before) {
      log.push(`${action.verb}?`);
      await before?.();
      log.push(`${action.verb}!`);
    },
    async kinds() {
      log.push("counted");
      return { counts: {} };
    },
  };
  const [ONE, TWO] = ["write the message and send it", "close the chat"];
  const click: Action = { verb: "click", reaction: "none" };
  const a = agentWith({ pages: [], engine, explore: false, data: { t: { [stepKey(0, ONE)]: { intent: ONE, actions: [{ verb: "scroll" }, { verb: "wait" }, { verb: "fill", reaction: "none" }, click] }, [stepKey(1, TWO)]: { intent: TWO, actions: [click] } } } });
  await a.agent.do(ONE);
  await a.agent.do(TWO);
  // The count an assert counts from is the one inside an action, between its `?` and its `!`. The look ahead of each action but a wait
  // is for what moves on the page (`Action.gone`), and counts from nothing: it comes before the engine is asked for the action.
  assert.deepEqual(log, ["counted", "counted", "scroll?", "scroll!", "wait?", "counted", "wait!", "counted", "fill?", "counted", "fill!", "counted", "click?", "click!", "counted", "counted", "click?", "counted", "click!"]);
});

/** A chat whose reply comes in a bubble that shows typing dots first, and no word of them: the bubble so many ms after the message, its words in the dots' place. */
const bubble = (from: number, filled: number) => moments([-1, HELLO], [0, HELLO, ASKED], [from, HELLO, ASKED, ["#reply div.bubble moving", ["i.dot moving"]]], [filled, HELLO, ASKED, ["#reply div.bubble words left", "Reply: we do"]]);

test("what moves and stops while a step waits is seen, in the step that sent the message and in one of its own after it: the recording says that it has gone, whoever was waiting meanwhile", async () => {
  // The dots were there only while the executor's wait stayed on the page: nobody had looked meanwhile, and the recording said nothing of them.
  const AWAIT = "wait for the reply";
  const own = { decisions: [d("click", "e1"), d("done"), d("wait"), d("done")], steps: async (agent: Agent) => { await agent.do(SEND); await agent.do(AWAIT); await agent.assert(REPLY, { timeout: 180_000 }); } };
  const sending = { decisions: [d("click", "e1"), d("wait"), d("done")] };
  // A model takes two seconds, so the message is two seconds old when the sending step's wait begins, and four when that of a step of its own does.
  for (const [who, from, filled, o] of [
    ["the wait of the sending step", 2_500, 7_000, sending],
    ["the wait of a step of its own", 4_500, 9_000, own],
    ["the model that is asked what the step of its own does first", 2_500, 3_500, own],
    ["the engine's own part of the sending step's wait", 2_500, 5_500, { ...sending, idle: 5_000 }],
    ["the engine's own part of the wait of a step of its own", 4_500, 7_500, { ...own, idle: 5_000 }],
  ] as const) {
    const walk = await chat(bubble(from, filled), o);
    const proof = Object.values(walk.data.t!).flatMap((entry) => ("evidence" in entry ? [entry.evidence] : []));
    assert.deepEqual([walk.ended, proof], ["passed", [CAME]], who);
    const cached = { ...o, data: walk.data, explore: false };
    const answered = await chat(bubble(4_000, 20_000), cached);
    assert.deepEqual([answered.ended, answered.at], ["passed", 21], who);
    const never = await chat(bubble(4_000, Infinity), cached);
    assert.match(never.ended, /^recording stale at step \d \("a reply to the message appeared"\): no new div words left came within 180 s; /, who);
  }
});

test("a replayed wait is watched as the executor's is: where the steps replay and the assert after them is recorded anew, the dots that pulsed and stopped within the wait are recorded as gone", async () => {
  // The assert was reworded, or the product gave its reply another block. The reply stood where the dots had been when the replayed wait
  // was over, and nobody had looked meanwhile.
  for (const was of [undefined, "appeared: 1 × li words"]) {
    const data = talked(was ?? "");
    (data.t![SENT] as DoEntry).actions.push({ verb: "wait" });
    if (was === undefined) delete data.t![REPLIED];
    const anew = await chat(bubble(1_000, 3_000), { data, idle: 5_000 });
    assert.deepEqual([anew.ended, anew.evidence], ["passed", CAME], was);
    const cached = { data: anew.data, idle: 5_000, explore: false };
    const answered = await chat(bubble(1_000, 20_000), cached);
    assert.deepEqual([answered.ended, answered.at], ["passed", 21], was);
    const never = await chat(bubble(1_000, Infinity), cached);
    assert.match(never.ended, /^recording stale at step 2 \("a reply to the message appeared"\): no new div words left came within 180 s; /, was);
  }
});

test("a step that only scrolls or finds its goal reached starts nothing: an assert after it counts from the step before", async () => {
  const down = (agent: Agent) => agent.do(SEND).then(() => agent.do("scroll to the newest message")).then(() => agent.assert(REPLY, { timeout: 180_000 }));
  const key = stepKey(2, REPLY);
  const recording = { ...talked("").t, [stepKey(1, "scroll to the newest message")]: { intent: "scroll to the newest message", actions: [{ verb: "scroll" as const, value: "down" }] } };
  delete recording[REPLIED];
  const a = await chat(TALK, { data: { t: recording }, steps: down });
  assert.deepEqual(a.data.t![key], { claim: REPLY, evidence: CAME });
});

test("what something else does to the product after a step ends what an assert counts from: the block came with the step, so an assert with a timeout is proven by words, and a proof recorded before is none", async () => {
  // The message opens a ticket, and the shop's admin answers in it: the block the reply stands in was there before the reply.
  let answered = false;
  const ticket = (since: number): Shown => (since < 0 ? [HELLO] : [["#ticket div.ticket words", "Do you ship?", ...(answered ? ["Reply: on Sundays"] : [])]]);
  const run = (answers: boolean, data: Record<string, Record<string, Entry>>, explore = true) => {
    answered = false;
    return chat(ticket, { data, explore, steps: async (agent) => {
      await agent.do(SEND);
      agent.elsewhere();
      answered = answers;
      await agent.assert(REPLY, { timeout: 180_000 });
    } });
  };
  const words = "Do you ship?\nReply: on Sundays";
  const first = await run(true, {});
  assert.deepEqual([first.ended, first.evidence, first.looks[0]!.schema, first.points], ["passed", words, VERIFICATION_SCHEMA, []]);
  const replay = await run(true, first.data, false);
  assert.deepEqual([replay.ended, replay.looks.length], ["passed", 0]);
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  const broken = await run(false, first.data, false);
  assert.equal(broken.ended, `recording stale at ${step}: evidence ${JSON.stringify(words)} is no longer visible; run with --heal or --allow-explore staging`);
  const before = talked("appeared: 1 × div words");
  const asked = await run(true, before);
  assert.deepEqual([asked.ended, asked.looks.length, asked.evidence], ["passed", 1, words]);
  const unanswered = await run(false, before);
  assert.equal(unanswered.ended, `behavior changed at ${step}: evidence "appeared: 1 × div words" is gone and the claim no longer holds: no reply yet`);
  // The next step is counted from as ever.
  const next = await chat(TALK, { steps: async (agent) => {
    agent.elsewhere();
    await agent.do(SEND);
    await agent.assert(REPLY, { timeout: 180_000 });
  } });
  assert.equal(next.evidence, CAME);
});

test("with replay off the verifier judges every run, and a proof is left as it was recorded", async () => {
  const data = talked("appeared: 1 × div words left; gone: moving");
  const a = await chat(TALK, { data, replay: false });
  assert.deepEqual([a.ended, a.evidence, a.looks.length > 0], ["passed", "appeared: 1 × div words left; gone: moving", true]);
  assert.match(a.reports.at(-1)!, /^omniqa: verified step 2 /);
});

test("a kind that carries an account's value is not kept", async () => {
  const a = await chat(moments([-1, HELLO], [0, HELLO, ASKED], [9_000, HELLO, ASKED, ['#row li[role="demo@shop.test"] words left', ["#reply div.bubble words filled", "Reply"]]]), { redact });
  assert.equal(a.evidence, "appeared: 1 × div words filled");
});

test("on a test's first run the verifier looks once at the page on which a recorded proof has come, where a model may look: the proof stands if the claim holds there, and is none if it does not", async () => {
  // A replay is faster than the walk that recorded the proof, and sees a page that walk never saw: a row that says who answers, of the reply's kind, before the reply.
  const who: Block = ["#who div.left words left", "Ann is answering"];
  const answering = (reply: number) => moments([-1, HELLO], [0, HELLO, ASKED], [3_000, HELLO, ASKED, who], [reply, HELLO, ASKED, who, inReply()]);
  const proof = "appeared: 1 × div words left, 1 before";
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  // The page on which it came does not prove the claim: the assert goes on as when it was recorded, and no block that had come there proves anything.
  const first = await chat(answering(9_000), { data: talked(proof), firstRun: true });
  assert.deepEqual([first.ended, first.evidence, first.at >= 9], ["passed", "appeared: 2 × div words left, 1 before", true]);
  assert.equal(first.reports.at(-1), `omniqa: re-verified ${step}: evidence "${proof}" -> "appeared: 2 × div words left, 1 before" (a reply is there; ${first.looks.length} model calls)`);
  // It proves the claim: the proof stands, for one model call.
  const sound = await chat(TALK, { data: talked(CAME), firstRun: true });
  assert.deepEqual([sound.ended, sound.evidence, sound.looks.length, sound.at, sound.reports], ["passed", CAME, 1, 12, [`omniqa: verified ${step}: ${CAME} (1 model call)`]]);
  // The claim never holds: the test's own recording says nothing of a change in the product, and the error says what had been recorded.
  const never = await chat(answering(Infinity), { data: talked(proof), firstRun: true });
  assert.equal(never.ended, `assertion failed at ${step}: no reply yet; what was recorded came without it (${proof})`);
  // On any later run the proof is waited for and nobody looks, nor on a first run where no model may.
  for (const o of [{ firstRun: false }, { firstRun: true, explore: false }]) {
    const later = await chat(answering(9_000), { data: talked(proof), ...o });
    assert.deepEqual([later.ended, later.looks.length, later.at, later.evidence], ["passed", 0, 4, proof], JSON.stringify(o));
  }
});

test("a proof an earlier version made, by its block's markup, is waited for as that version counted it and stays as it is on a run it comes on; the run that verifies the assert again records what a user sees", async () => {
  const then = "appeared: 1 × div.left; gone: div.typing, i.dot";
  const step = `step 2 (${JSON.stringify(REPLY)})`;
  const replay = await chat(TALK, { data: talked(then), explore: false });
  assert.deepEqual([replay.ended, replay.at, replay.looks.length, replay.evidence], ["passed", 10, 0, then]);
  // The engine counts that version's kinds for this test alone, at every look.
  assert.deepEqual([replay.asks.length > 10, replay.asks.filter((ask) => ask.earlier !== true).length], [true, 0]);
  const stale = async (shown: Parameters<typeof chat>[0]) => (await chat(shown, { data: talked(then), explore: false })).ended;
  assert.equal(await stale(moments([-1, HELLO], [0, HELLO, ASKED])), `recording stale at ${step}: no new div.left came within 180 s; run with --heal or --allow-explore staging`);
  assert.equal(await stale(moments([-1, HELLO], [0, HELLO, ASKED, DOTS], [9_000, HELLO, ASKED, inReply(), DOTS])), `recording stale at ${step}: div.typing did not go within 180 s; run with --heal or --allow-explore staging`);
  // To that version a reply's block was one more of its markup while it held nothing but its dots, and the result once those had gone.
  const dotted = await chat(moments([-1, HELLO], [0, HELLO, ASKED, ["#reply div.left moving", ["i.dot moving"]]], [9_000, HELLO, ASKED, inReply()]), { data: talked(then), explore: false });
  assert.deepEqual([dotted.ended, dotted.at], ["passed", 10]);
  // The product gave the reply another block, and a model may look: what it sees is recorded by what a user sees of it.
  const healed = await chat(TALK, { data: talked("appeared: 1 × li.answer") });
  assert.deepEqual([healed.ended, healed.evidence], ["passed", CAME]);
  assert.equal(healed.reports.at(-1), `omniqa: re-verified ${step}: evidence "appeared: 1 × li.answer" -> "${CAME}" (a reply is there; 1 model call)`);
});

test("a step that opens another page: that page knows nothing of the look before the step and every block on it is new to it, so as many came as there are more of the kind", async () => {
  const a = await chat(TALK, { opened: 0 });
  assert.deepEqual([a.ended, a.evidence], ["passed", CAME]);
  const replay = await chat(TALK, { opened: 0, data: a.data, explore: false });
  assert.deepEqual([replay.ended, replay.at, replay.looks.length], ["passed", 10, 0]);
  const never = await chat(moments([-1, HELLO], [0, HELLO, ASKED, DOTS]), { opened: 0, data: a.data, explore: false });
  assert.match(never.ended, /: no new div words left came within 180 s; /);
});

test("executorPrompt tells the model where its last action took the page", () => {
  const before = { ...page([]), url: "http://app/type", title: "Type" };
  const after = { ...page([]), url: "http://app/origin", title: "Origin" };
  const taken: Action[] = [{ verb: "click", targets: [{ kind: "text", value: "Next" }] }];
  assert.match(executorPrompt("go on", taken, after, undefined, before), /\n1\. click text "Next"\nLast action: the page went from http:\/\/app\/type to http:\/\/app\/origin\nPage:/);
  assert.match(executorPrompt("go on", taken, before, undefined, before), /\nLast action: nothing on the page changed\nPage:/);
  assert.match(executorPrompt("go on", taken, { ...before, text: "Saved" }, undefined, before), /\nLast action: the address stayed and what is on screen changed\. New on it: the words "Saved"\.\nPage:/);
  assert.doesNotMatch(executorPrompt("go on", [], after), /Last action/);
});

/** What an executor is told of its last action, the last of `taken`, done on the page `was` and leaving the page `now`. */
const lastSaid = (taken: Action[], now: Snapshot, was: Snapshot): string => /^Last action: .*$/m.exec(executorPrompt("click the first clip in the Choose media dialog", taken, now, undefined, was))![0];

test("executorPrompt tells the model what its last action took off the screen and put on it: a picker its click closed is said to be gone, with the element the click was on, so a list of the page behind it is not taken for the picker's", () => {
  // A picker over a page that has a gallery of its own. Asked after its click with "what is on screen changed" alone, a real
  // executor no longer knew that a picker had been open: it took the page's gallery for the picker's and clicked that one's
  // first clip too, in twenty steps of twenty. Told what went and what came, it did so in one step of twenty.
  const own = [el("e2", "clickable", "00:05 Maya"), el("e3", "clickable", "00:05 Maya")];
  const picker = [el("e4", "button", "Close"), el("e5", "clickable", "00:05 Reel"), el("e6", "clickable", "00:05 Reel"), el("e7", "clickable", "00:10 Reel"), el("e8", "clickable", "All media")];
  const open = page([el("e1", "clickable", "CHOOSE CLIP"), ...own, ...picker], "Extend a clip\nCHOOSE CLIP\n00:05\nMaya\n00:05\nMaya\nChoose media\nGALLERY\n00:05\nReel\n00:05\nReel\n00:10\nReel\nAll media");
  const chosen = page([el("e1", "clickable", "00:05"), ...own], "Extend a clip\n00:05\n00:05\nMaya\n00:05\nMaya");
  const click = (name: string): Action => ({ verb: "click", seen: { role: "clickable", name } });
  // Rows as the table names them, each kind once with how many went; of the page's text, the lines no such row says.
  assert.equal(lastSaid([click("00:05 Reel")], chosen, open), 'Last action: the address stayed and what is on screen changed. Gone from it, with the element the action was done on: clickable "CHOOSE CLIP", button "Close", 2 × clickable "00:05 Reel", clickable "00:10 Reel", clickable "All media"; and the words "Choose media", "GALLERY". New on it: clickable "00:05".');
  // The element is named only where it went: a tab that stays, one of several alike of which some stay, and an action that keeps no such description say nothing of it.
  assert.equal(lastSaid([click("All media")], { ...open, text: `${open.text}\nNo uploads yet` }, open), 'Last action: the address stayed and what is on screen changed. New on it: the words "No uploads yet".');
  assert.equal(lastSaid([click("00:05 Reel")], page(open.elements.filter((e) => e.ref !== "e5"), open.text), open), 'Last action: the address stayed and what is on screen changed. Gone from it: clickable "00:05 Reel".');
  assert.match(lastSaid([{ verb: "click", targets: [{ kind: "text", value: "00:05 Reel" }] }], chosen, open), /changed\. Gone from it: clickable "CHOOSE CLIP", /);
  // A control without words is named as everywhere, and a row whose state alone changed is in neither list: the table shows it.
  // (A web page's row of such a control says its kind twice, a native app's says no word, and a recording keeps no word of either.)
  const ticked = page([el("e1", "checkbox", "Loop", { checked: true }), el("e2", "button", "button")]);
  assert.equal(lastSaid([click("Loop")], ticked, page([el("e1", "checkbox", "Loop", { checked: false }), el("e2", "button", "button")])), "Last action: the address stayed and what is on screen changed");
  assert.equal(lastSaid([click("Loop")], page([ticked.elements[0]!]), ticked), "Last action: the address stayed and what is on screen changed. Gone from it: button without words.");
  assert.equal(lastSaid([{ verb: "click", seen: { role: "button", name: "" } }], page([ticked.elements[0]!]), page([ticked.elements[0]!, el("e2", "button", "")])), "Last action: the address stayed and what is on screen changed. Gone from it, with the element the action was done on: button without words.");
  // A scroll moves the screen over the page, and a wait is the page's own doing: what a screen shows more or less after one is said as before.
  for (const verb of ["scroll", "wait"] as const) assert.equal(lastSaid([{ verb, value: "down" }], chosen, open), "Last action: the address stayed and what is on screen changed");
  // A page that changed whole is not listed whole: eight kinds a side, and a long line cut.
  const many = page(Array.from({ length: 11 }, (_, i) => el(`e${i + 1}`, "link", `Topic ${i + 1}`)), `${"word ".repeat(30).trim()}\n${Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join("\n")}`);
  assert.equal(lastSaid([click("Open")], many, page([])), `Last action: the address stayed and what is on screen changed. New on it: ${Array.from({ length: 8 }, (_, i) => `link "Topic ${i + 1}"`).join(", ")} and 3 more; and the words "${"word ".repeat(16)}…", ${Array.from({ length: 7 }, (_, i) => `"Line ${i + 1}"`).join(", ")} and 3 more.`);
});

test("plan shows the executor the page before and after its last action", async () => {
  const a = agentWith({ pages: [cartPage, { ...page([], "Cart: 1 item"), url: "http://app/cart" }], script: { executor: [d("click", "e1"), d("done")] } });
  await a.agent.do(INTENT);
  assert.doesNotMatch(a.calls[0]!.request.prompt, /Last action/);
  assert.match(a.calls[1]!.request.prompt, /Last action: the page went from http:\/\/app\/ to http:\/\/app\/cart\n/);
});

test("executorPrompt shows how a step was recorded, between its words and the actions taken: every action in order, its element by every locator, marked where it is done already; a step without a recording reads as before", () => {
  const next = linkAt("Next", "body > main > a:nth-child(2)");
  const email: Action = { verb: "fill", targets: [{ kind: "label", value: "Email" }], value: "a@b.test" };
  const down: Action = { verb: "scroll", value: "down" };
  const was = [next, { verb: "wait" } as Action, down, email, next];
  const size = { width: 1280, height: 720 };
  const shown = (taken: Action[], how = was) => executorPrompt("go on", taken, page([], "Shop"), undefined, undefined, undefined, size, how).split("\n");
  const rest = ["Page: http://app/ — App", "Elements:", "Scroll: nothing more to scroll", "Visible text:", "Shop"];
  assert.deepEqual(shown([next, { verb: "wait" }, down]), [
    "Step: go on",
    "Screenshot: 1280 × 720 pixels",
    "How this step was done when it was recorded (do the same actions on the same elements where the page still offers them, and act otherwise only where it does not or where the step's words describe another element; wait only while the page is still working):",
    '1. click role link "Next" (also text "Next", css "body > main > a:nth-child(2)") | done already',
    "2. wait",
    '3. scroll = "down"',
    '4. fill label "Email" = "a@b.test"',
    '5. click role link "Next" (also text "Next", css "body > main > a:nth-child(2)")',
    "Actions taken so far in this step:",
    '1. click role link "Next"',
    "2. wait",
    '3. scroll = "down"',
    ...rest,
  ]);
  // What was done is marked, not how much was: a menu a phone opens first is not the link behind it, which is still to be clicked.
  const marked = (...taken: Action[]) => shown(taken).flatMap((line) => /^(\d)\. .* \| done already$/.exec(line)?.[1] ?? []);
  assert.deepEqual([marked(), marked(linkAt("Menu", "body > header > button")), marked(email), marked(next, email, next)], [[], [], ["4"], ["1", "4", "5"]]);
  // One of several alike (every card has its Add to cart) is recorded by its place or its test id alone, and the table has neither: its words are named.
  const card: Action = { verb: "click", targets: [{ kind: "testid", value: "add-2" }, { kind: "css", value: "body > ul > li:nth-child(2) > button" }], fingerprint: { tag: "button", text: "Add to cart" } };
  assert.equal(shown([], [card])[3], '1. click testid "add-2" (also css "body > ul > li:nth-child(2) > button") (named "Add to cart")');
  assert.equal(shown([], [{ ...card, fingerprint: { tag: "button", text: "" } }])[3], '1. click testid "add-2" (also css "body > ul > li:nth-child(2) > button")', "an icon without a word has none to name");
  const plain = ["Step: go on", "Screenshot: 1280 × 720 pixels", "Actions taken so far in this step:", '1. click role link "Next"', ...rest];
  assert.deepEqual([shown([next], []), executorPrompt("go on", [next], page([], "Shop"), undefined, undefined, undefined, size).split("\n")], [plain, plain]);
});

test("with replay off the executor is shown how the step was recorded, and of several controls that fit the step's words it takes the recorded one: the plan repeats the recording and no reviewer is asked", async () => {
  // By the step's words alone a later run took another control than the one recorded, and the reviewer failed a test that had just passed.
  const shop = page([el("e1", "button", "Add to cart and pay"), el("e2", "button", "Add to cart")]);
  const run = async (data: Record<string, Record<string, Entry>>) => {
    const { engine, performed } = fakeEngine([shop, page([], "Cart: 1 item")]);
    const roles: Role[] = [];
    // An executor that goes by its prompt, as a model does: the control the recorded action names, else the first that fits.
    const models: Models = {
      async complete<T>(role: Role, { prompt }: ModelRequest): Promise<T> {
        roles.push(role);
        if (role === "reviewer") return { verdict: "unsure", reasoning: "another control" } as T;
        if (/^Actions taken so far in this step:\n1\./m.test(prompt)) return d("done") as T;
        const named = /^1\. click text "([^"]+)"$/m.exec(prompt)?.[1] ?? ".*";
        return d("click", new RegExp(`^(e\\d+) \\| button \\| ${named}$`, "m").exec(prompt)?.[1]) as T;
      },
    };
    const { store } = memoryStore(data);
    await createAgent({ engine, models, store, title: "t", environment: "staging", explore: true, replay: false, missTimeout: 0, report: () => undefined }).do(INTENT);
    return { clicked: performed.map((p) => p.ref), roles, data };
  };
  assert.deepEqual((await run({})).clicked, ["e1"], "without a recording the first control that fits the words");
  assert.deepEqual(await run(recorded("Add to cart")), { clicked: ["e2"], roles: ["executor"], data: recorded("Add to cart") });
});

test("what a step has done of its recording is marked in each of the executor's prompts, replayed after a miss or planned with replay off; a control taken in place of a recorded one marks nothing", async () => {
  const how = (a: ReturnType<typeof agentWith>, call: number) => /^How this step was done [^\n]*\n([^]*?)\nPage: /m.exec(a.calls[call]!.request.prompt)?.[1]?.split("\n");
  const pages = [page([el("e1", "button", "Next")]), page([el("e1", "button", "Continue")], "Making your picture"), page([el("e1", "button", "Go on")], "Your picture is ready"), page([], "Your gallery")];
  const data = (...actions: Action[]) => ({ t: { [KEY]: { intent: INTENT, actions } } });
  const missed = agentWith({ pages, data: data(press("Next"), { verb: "wait" }, press("Continue")), script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "renamed" }] } });
  await missed.agent.do(INTENT);
  const was = ['1. click text "Next" | done already', "2. wait", '3. click text "Continue"', "Actions taken so far in this step:", '1. click text "Next"', "2. wait"];
  assert.deepEqual(how(missed, 0), was, "the wait was replayed too, and is none of what counts as done");
  assert.deepEqual(how(missed, 1), [...was, '3. click text "Go on"', 'Last action: the address stayed and what is on screen changed. Gone from it: button "Go on"; and the words "Your picture is ready". New on it: the words "Your gallery".']);
  const planned = agentWith({ pages, data: data(press("Next"), press("Continue")), replay: false, script: { executor: [d("click", "e1"), d("click", "e1")] } });
  await planned.agent.do(INTENT);
  assert.deepEqual([how(planned, 0), how(planned, 1)?.slice(0, 2)], [['1. click text "Next"', '2. click text "Continue"', "Actions taken so far in this step:", "none"], ['1. click text "Next" | done already', '2. click text "Continue"']]);
  const first = agentWith({ pages, script: { executor: [d("click", "e1"), d("done")] } });
  await first.agent.do(INTENT);
  assert.doesNotMatch(first.calls.map((c) => c.request.prompt).join("\n"), /recorded|done already/, "nothing of it in a step without a recording");
});

/** The heading over a step's recorded actions, as it is without a row beside any of them and with one. */
const AS_RECORDED = "How this step was done when it was recorded (do the same actions on the same elements where the page still offers them, and act otherwise only where it does not or where the step's words describe another element; wait only while the page is still working):";
const WITH_ROWS = 'How this step was done when it was recorded (do the same actions on the same elements where the page still offers them, and act otherwise only where it does not or where the step\'s words describe another element; wait only while the page is still working; a line\'s "now" is the row its recording finds on this page):';
/** The recorded actions as a prompt shows them, under their heading. */
const howOf = (prompt: string): string[] => prompt.slice(prompt.indexOf("How this step was done"), prompt.indexOf("\nActions taken so far in this step:")).split("\n");

test("executorPrompt names the row a recorded action's locators find on the page now, and says of the words before it that they are the recorded ones; an action done already, one that has no row and a ref the table has not name none, and where no line names one the block reads as before", () => {
  // The list has a new first clip: its place is the recorded one's, whose words are its neighbour's now. The table has no css path to tell by.
  const clip: Action = { verb: "click", targets: [{ kind: "css", value: "body > section:nth-child(3) > div:nth-child(3) > div:nth-child(1)" }], fingerprint: { tag: "div", text: "Clip 00:15" } };
  const videos: Action = { verb: "click", targets: [{ kind: "role", role: "button", name: "Videos" }, { kind: "text", value: "Videos" }], fingerprint: { tag: "button", text: "Videos" } };
  const list = page([el("e24", "button", "Videos"), el("e26", "clickable", "Clip 00:21"), el("e27", "clickable", "Clip 00:15")]);
  const prompt = (now?: (string | undefined)[], taken: Action[] = [], on = list) => executorPrompt("open the first clip", taken, on, undefined, undefined, undefined, undefined, [clip, videos], now);
  assert.deepEqual(howOf(prompt(["e26", "e24"])), [
    WITH_ROWS,
    '1. click css "body > section:nth-child(3) > div:nth-child(3) > div:nth-child(1)" (named "Clip 00:15" when recorded) | now e26 "Clip 00:21"',
    '2. click role button "Videos" (also text "Videos") | now e24 "Videos"',
  ]);
  const first = '1. click css "body > section:nth-child(3) > div:nth-child(3) > div:nth-child(1)" (named "Clip 00:15")';
  const second = '2. click role button "Videos" (also text "Videos")';
  assert.deepEqual(howOf(prompt([undefined, "e24"])), [WITH_ROWS, first, `${second} | now e24 "Videos"`], "a line without a row is what it was, beside one with a row");
  assert.deepEqual(howOf(prompt(["e26", "e24"], [videos])), [WITH_ROWS, '1. click css "body > section:nth-child(3) > div:nth-child(3) > div:nth-child(1)" (named "Clip 00:15" when recorded) | now e26 "Clip 00:21"', `${second} | done already`], "what is done is not to be done on any row");
  assert.deepEqual(howOf(prompt(["e26", "e24"], [clip, videos])), [AS_RECORDED, `${first} | done already`, `${second} | done already`], "the heading speaks of rows only where a line names one");
  // The click on that row is the recorded one done, though the element reads other words than it did: a line left open is done once more, on a neighbour that has its words.
  const today: Action = { ...clip, fingerprint: { tag: "div", text: "Clip 00:21" } };
  assert.deepEqual(howOf(prompt(["e26", "e24"], [today])), [WITH_ROWS, `${first} | done already`, `${second} | now e24 "Videos"`], "done on the recorded place");
  assert.deepEqual(howOf(prompt([undefined, undefined], [videos, today])), [AS_RECORDED, `${first} | done already`, `${second} | done already`], "also where the click took its row away");
  const other: Action = { ...today, targets: [{ kind: "css", value: "body > section:nth-child(3) > div:nth-child(3) > div:nth-child(2)" }] };
  assert.deepEqual(howOf(prompt(["e26", "e24"], [other]))[1], '1. click css "body > section:nth-child(3) > div:nth-child(3) > div:nth-child(1)" (named "Clip 00:15" when recorded) | now e26 "Clip 00:21"', "a click elsewhere is not");
  assert.equal(howOf(prompt(["e26"], [], page([el("e26", "clickable", 'The "new" clip')])))[1], '1. click css "body > section:nth-child(3) > div:nth-child(3) > div:nth-child(1)" (named "Clip 00:15" when recorded) | now e26 "The \\"new\\" clip"');
  const before = prompt();
  assert.deepEqual(howOf(before), [AS_RECORDED, first, second]);
  assert.deepEqual([prompt([]), prompt([undefined, undefined]), prompt(["e99", ""])], [before, before, before], "no row, or none of this table");
});

test("before each decision of a step that has a recording the executor is told the rows the engine finds for it on the page of that decision, with replay off and after a miss; of a step without a recording the engine is asked nothing", async () => {
  // The second page has a link before the button, so the table counts anew: a row found on one page is another control's on the next.
  const pages = [page([el("e1", "button", "Next")]), page([el("e1", "link", "Home"), el("e2", "button", "Go on")], "One question left"), page([], "Your gallery")];
  const was = [press("Next"), press("Continue")];
  const recording = (...actions: Action[]) => ({ t: { [KEY]: { intent: INTENT, actions } } });
  const asked: [actions: Action[], snapshot: Snapshot][] = [];
  /** An engine on `pages` that finds the recorded Continue in the button that has its place and other words today. */
  const finding = (): Engine => ({
    ...fakeEngine(pages).engine,
    async finds(actions, snapshot) {
      asked.push([actions, snapshot]);
      return actions.map(({ fingerprint }) => snapshot.elements.find((e) => e.name === (fingerprint?.text === "Continue" ? "Go on" : fingerprint?.text))?.ref);
    },
  });
  const rot = { verdict: "test-rot", reasoning: "renamed" };
  const planned = agentWith({ pages: [], engine: finding(), data: recording(...was), replay: false, script: { executor: [d("click", "e1"), d("click", "e2"), d("done")], reviewer: [rot] } });
  await planned.agent.do(INTENT);
  assert.deepEqual(planned.calls.filter((c) => c.role === "executor").map((c) => howOf(c.request.prompt)), [
    [WITH_ROWS, '1. click text "Next" | now e1 "Next"', '2. click text "Continue"'],
    [WITH_ROWS, '1. click text "Next" | done already', '2. click text "Continue" | now e2 "Go on"'],
    [AS_RECORDED, '1. click text "Next" | done already', '2. click text "Continue"'],
  ]);
  assert.deepEqual(asked.splice(0), pages.map((snapshot) => [was, snapshot]), "asked anew for each decision, of the whole recording and the table that decision reads");
  const missed = agentWith({ pages: [], engine: finding(), data: recording(...was), script: { executor: [d("click", "e2"), d("done")], reviewer: [rot] } });
  await missed.agent.do(INTENT);
  assert.deepEqual(howOf(missed.calls[0]!.request.prompt), [WITH_ROWS, '1. click text "Next" | done already', '2. click text "Continue" | now e2 "Go on"']);
  assert.deepEqual(asked.splice(0).map(([, snapshot]) => snapshot), pages.slice(1));
  // A picture that moved while it was waited for has the page read again: the rows are those of the table read last.
  let shots = 0;
  const sliding: Engine = {
    ...finding(),
    async snapshot() { return shots < 3 ? pages[0]! : page([el("e1", "link", "Home"), el("e2", "button", "Next")]); },
    screenshot: async () => ({ png: ++shots < 3 ? pngWithMarkers(1280, 700 + shots).toString("base64") : SHOT, scale: 1 }),
  };
  const moved = agentWith({ pages: [], engine: sliding, data: recording({ ...press("Next"), reaction: "none" }), replay: false, script: { executor: [d("click", "e2")] } });
  await moved.agent.do(INTENT);
  assert.deepEqual([asked.splice(0).length, howOf(moved.calls[0]!.request.prompt)], [1, [WITH_ROWS, '1. click text "Next" | now e2 "Next"']]);
  const first = agentWith({ pages: [], engine: finding(), script: { executor: [d("click", "e1"), d("done")] } });
  await first.agent.do(INTENT);
  assert.deepEqual([first.calls.length, asked], [2, []]);
});

test("an engine that finds no row for a recorded action, or fails to look, costs a step nothing: its prompts are those of an engine that is not asked, to the letter, and it goes on", async () => {
  const pages = [page([el("e1", "button", "Next")]), page([], "Your gallery")];
  let asked = 0;
  const prompts = async (finds?: Engine["finds"]): Promise<string[]> => {
    const a = agentWith({ pages: [], engine: { ...fakeEngine(pages).engine, finds }, data: { t: { [KEY]: { intent: INTENT, actions: [press("Next")] } } }, replay: false, script: { executor: [d("click", "e1")] } });
    await a.agent.do(INTENT);
    return a.calls.map((c) => c.request.prompt);
  };
  const without = await prompts();
  assert.deepEqual(without.map(howOf), [[AS_RECORDED, '1. click text "Next"']]);
  assert.deepEqual(await prompts(async (actions) => (asked++, actions.map(() => undefined))), without);
  assert.deepEqual(await prompts(() => (asked++, Promise.reject(new Error("Execution context was destroyed, most likely because of a navigation.")))), without);
  assert.equal(asked, 2, "both were asked");
});

test("a plan that has done each recorded action on the element its recording leads to ends there, as one that repeats the recording does, also where that element reads other words today: the executor is not asked for more, and the reviewer is asked about the words", async () => {
  // The list has a new first clip: its place is the recorded one's, its words are not. A click there opens it, and the list is gone.
  const FIRST = "body > ul > li:nth-child(1)";
  const first = (words: string): Action => ({ verb: "click", targets: [{ kind: "css", value: FIRST }], fingerprint: { tag: "li", text: words } });
  const pages = [page([el("e1", "clickable", "Clip 00:21"), el("e2", "clickable", "Clip 00:15")]), page([el("e1", "clickable", "Clip 00:15")], "Clip 00:21 is open")];
  /** An engine whose click on the first row is one on the list's first place, as the web engine records a card that only its place finds. */
  const placed = (shown: Snapshot[]) => {
    const fake = fakeEngine(shown);
    const perform: Engine["perform"] = async (decision, snapshot) => ({ ...(await fake.engine.perform(decision, snapshot)), ...(decision.ref === "e1" ? first(snapshot.elements[0]!.name) : {}) });
    return { ...fake, engine: { ...fake.engine, perform } };
  };
  const rot = { verdict: "test-rot", reasoning: "the list has a new first clip" };
  const run = async (was: Action[], executor: Decision[], shown = pages) => {
    const { engine, performed } = placed(shown);
    const a = agentWith({ pages: [], engine, data: { t: { [KEY]: { intent: INTENT, actions: was } } }, replay: false, script: { executor, reviewer: [rot] } });
    await a.agent.do(INTENT);
    return { roles: a.calls.map((c) => c.role), clicked: performed.map((p) => p.ref), kept: (a.data.t![KEY] as { actions: Action[] }).actions.map((action) => action.fingerprint?.text) };
  };
  // Asked once more, an executor took a look-alike of the old words for what was left of the step: the second answer here is never asked for.
  assert.deepEqual(await run([{ ...first("Clip 00:15"), reaction: "screen" }], [d("click", "e1"), d("click", "e1")]), { roles: ["executor", "reviewer"], clicked: ["e1"], kept: ["Clip 00:21"] });
  // A click elsewhere is no repeat, and neither is one the page does not answer as it did: the executor is asked on.
  assert.deepEqual(await run([{ ...first("Clip 00:15"), reaction: "screen" }], [d("click", "e2"), d("done")]), { roles: ["executor", "executor", "reviewer"], clicked: ["e2"], kept: ["Clip 00:15"] });
  assert.deepEqual((await run([{ ...first("Clip 00:15"), reaction: "screen" }], [d("click", "e1"), d("done")], [pages[0]!])).roles, ["executor", "executor", "reviewer"]);
});

test("the executor is told to do a step that has a recording as it was recorded, to its last action, and otherwise only where the page does not offer that or the step's words describe another element; a recorded scroll or wait is no reason to scroll or wait now", () => {
  // A recorded control renamed on a page whose next one has a control of the old name: the list alone would ask for that one too.
  // And a recording is no reason to act against the step's words: "the first project", recorded when another project was first, is today's first one,
  // though the recorded words find the one that was. Asked without the sentence, a model took the recorded one every time.
  assert.match(EXECUTOR_SYSTEM, / Where you are shown how the step was done when it was recorded, do it that way: the same actions on the same elements, in that order and to the last one, as long as the page still offers them\. Act otherwise only where it does not, and what you did in place of a recorded action stands for it\. The step's words say which element is meant, the recording only how it was reached: where the words describe another element of this page than a recorded line does \(the step says the first item of a list and the recorded one is not the first today; the step names an item and the recorded place holds another\), act on the one the words describe\. Scroll and wait as this page needs it, not as the recording did: scroll for what is out of sight, wait only while the page is still working\. /);
});

test("an action the page already answered, answered again, is held back once: one click is what \"click the Next button\" asks for on a wizard whose every page has a Next", async () => {
  const wizard = (text: string) => page([el("e1", "button", "Next")], text);
  const pages = () => [wizard("Choose a style"), wizard("Choose an age"), wizard("Choose a voice"), wizard("Choose a name")];
  // Asked after its click, a real executor took the Next of each new page for the step's own until the step's budget ran out.
  const once = agentWith({ pages: pages(), script: { executor: [d("click", "e1"), d("click", "e1"), d("done")] } });
  await once.agent.do("click the Next button");
  assert.equal(once.performed.length, 1, "the Next of the second page was not clicked");
  assert.match(once.calls[2]!.request.prompt, /^Last attempt failed: click "Next" was held back: this step has done it already, and it changed what is on screen\. A control of the same name on the page now belongs to the page that action led to\. Answer done if the step is complete; answer the action again only if the step's words ask for it more than once\.$/m);
  assert.equal((once.data.t![stepKey(0, "click the Next button")] as DoEntry).actions.length, 1, "and the test repeats one click");
  // An executor that answers it again means it, and is not asked a second time.
  const thrice = agentWith({ pages: pages(), script: { executor: [d("click", "e1"), d("click", "e1"), d("click", "e1"), d("click", "e1"), d("done")] } });
  await thrice.agent.do("click the Next button three times");
  assert.deepEqual([thrice.performed.length, thrice.calls.length], [3, 5], "one more call for a step that asks for the action more than once");
  // An address the action changed is an answer too; another control, or the same one with another value, is another action.
  const routed = agentWith({ pages: [wizard("Choose a style"), { ...wizard("Choose an age"), url: "http://app/2" }], script: { executor: [d("click", "e1"), d("click", "e1"), d("done")] } });
  await routed.agent.do("click the Next button");
  assert.match(routed.calls[2]!.request.prompt, /^Last attempt failed: click "Next" was held back: this step has done it already, and it changed the page's address\. /m);
  const fields = page([el("e1", "textbox", "Guest"), el("e2", "button", "Add")]);
  const other = agentWith({ pages: [fields, { ...fields, text: "Ada" }, { ...fields, text: "Ada, Grace" }, { ...fields, text: "Ada, Grace, +1" }], script: { executor: [d("fill", "e1", "Ada"), d("fill", "e1", "Grace"), d("click", "e2"), d("done")] } });
  await other.agent.do("add Ada and Grace to the guests");
  assert.deepEqual([other.performed.length, other.calls.length], [3, 4]);
  // A control that changed nothing was not answered: the executor's own rules speak of it, and nothing is held back.
  const dead = agentWith({ pages: [cartPage], script: { executor: [d("click", "e1"), d("click", "e1"), d("done")] } });
  await dead.agent.do(INTENT);
  assert.equal(dead.performed.length, 2);
  // A recording that holds the repeat is the reference: a fresh plan of it is asked nothing more.
  const next: Action = { verb: "click", targets: [{ kind: "text", value: "Next" }], fingerprint: { tag: "button", text: "Next" }, reaction: "screen" };
  const TWICE = "click the Next button twice";
  const kept = agentWith({ pages: pages(), replay: false, data: { t: { [stepKey(0, TWICE)]: { intent: TWICE, actions: [next, next] } } }, script: { executor: [d("click", "e1"), d("click", "e1")] } });
  await kept.agent.do(TWICE);
  assert.deepEqual([kept.performed.length, kept.calls.length], [2, 2]);
});

const CHIPS_HIT: Hit = { file: "crawl/chips.md", heading: "Elements", snippet: "[Buy] for $9.99", body: "e4 | button | Buy for $9.99" };
const ROUTES_HIT: Hit = { file: "repos/x/map.md", heading: "Routes", snippet: "`/[chips]`", body: "- `/chips` (src/routes.tsx)" };

function fakeSearch(hits: Hit[]) {
  const queries: string[] = [];
  const search: Search = (query) => {
    queries.push(query);
    return hits;
  };
  return { search, queries };
}

function fakeMemory(fail = false) {
  const entries: { kind: MemoryKind; title: string; body: string }[] = [];
  const memory: Memory = {
    async remember(kind, title, body) {
      if (fail) throw new Error("disk full");
      entries.push({ kind, title, body });
    },
  };
  return { memory, entries };
}

test("a search decision feeds the hits into the following executor prompts and is traced", async () => {
  const { search, queries } = fakeSearch([CHIPS_HIT]);
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], search, script: { executor: [d("search", "", "buy chips"), d("click", "e1"), d("done")] } });
  await a.agent.do(INTENT);
  assert.deepEqual(queries, ["buy chips"]);
  const block = 'Knowledge for "buy chips":\n### crawl/chips.md › Elements\ne4 | button | Buy for $9.99\n';
  assert.ok(a.calls[1]!.request.prompt.includes(`${block}Page:`), a.calls[1]!.request.prompt);
  assert.ok(a.calls[2]!.request.prompt.includes(block));
  assert.doesNotMatch(a.calls[0]!.request.prompt, /Knowledge for/);
  assert.equal((a.data.t![KEY] as { actions: Action[] }).actions.length, 1);
  assert.deepEqual(a.reports, ['omniqa: search "buy chips" -> 1 hits (crawl/chips.md › Elements)', 'omniqa: recorded step 1 ("add the product to the cart"): 3 model calls']);
});

test("a search decision without an index is reported back to the model", async () => {
  const a = agentWith({ pages: [cartPage, page([])], script: { executor: [d("search", "", "chips"), d("click", "e1"), d("done")] } });
  await a.agent.do(INTENT);
  assert.match(a.calls[1]!.request.prompt, /Last attempt failed: knowledge search is not available/);
  assert.doesNotMatch(a.calls[0]!.request.system, /search \(value = keywords/);
});

test("the executor learns the search verb only when an index is available, and every role sees product.yaml without the comments on its switches", async () => {
  const { search } = fakeSearch([]);
  const product = "name: Demo   # the demo\nenvironments:\n  local:\n    url: http://localhost   # the dev server\n    explore: true         # replay only; override per run with --allow-explore local\n";
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], search, product, script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await a.agent.do(INTENT);
  await a.agent.assert("the cart shows one item");
  assert.match(a.calls[0]!.request.system, /search \(value = keywords/);
  for (const call of a.calls) assert.ok(call.request.system.endsWith("\n\nProduct (.omniqa/product.yaml):\nname: Demo   # the demo\nenvironments:\n  local:\n    url: http://localhost   # the dev server\n    explore: true"), call.request.system.slice(-80));
});

test("every role sees .omniqa/instructions.md after product.yaml when given", async () => {
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], product: "name: Demo\n", instructions: "Never pay.", script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await a.agent.do(INTENT);
  await a.agent.assert("the cart shows one item");
  for (const call of a.calls) assert.ok(call.request.system.endsWith("\n\nProduct (.omniqa/product.yaml):\nname: Demo\n\nProject instructions (.omniqa/instructions.md):\nNever pay."), call.request.system.slice(-120));
});

test("a heal shows the reviewer relevant knowledge and remembers the outcome", async () => {
  const { search, queries } = fakeSearch([CHIPS_HIT]);
  const { memory, entries } = fakeMemory();
  const a = agentWith({
    pages: [page([el("e1", "button", "Add to basket")]), page([], "Cart: 1 item")],
    data: recorded("Add to cart"),
    search,
    memory,
    script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "same button, new label" }] },
  });
  await a.agent.do(INTENT);
  assert.deepEqual(queries, [INTENT]);
  assert.match(a.calls[2]!.request.prompt, /\nRelevant knowledge:\n### crawl\/chips.md › Elements\ne4 \| button \| Buy for \$9.99\n/);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.kind, "heals");
  assert.equal(entries[0]!.title, "healed step 1 of t");
  assert.match(entries[0]!.body, /^add the product to the cart\nreplay missed action 1: no element named Add to cart\n/);
  assert.match(entries[0]!.body, /- click text "Add to cart"\n.*\+ click text "Add to basket"\nreviewer: same button, new label$/s);
});

test("a test's first run remembers no heal: what the run of a draft met is its writer's to read, and a draft that is not kept left the note of a test that never was", async () => {
  const { memory, entries } = fakeMemory();
  const healed = agentWith({ pages: [page([el("e1", "button", "Add to basket")]), page([], "Cart: 1 item")], data: recorded("Add to cart"), memory, firstRun: true, script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "same button, new label" }] } });
  await healed.agent.do(INTENT);
  assert.match(healed.reports[0]!, /^omniqa: healed step 1 /, "the run still says so");
  const red = agentWith({ pages: [page([el("e1", "link", "Home")])], data: recorded("Add to cart"), memory, firstRun: true, script: { executor: [d("blocked", "", "", "nothing to add")], reviewer: [{ verdict: "behavior-changed", reasoning: "the shop is gone" }] } });
  await assert.rejects(red.agent.do(INTENT), /behavior changed/);
  assert.deepEqual(entries, []);
});

test("a red verdict is remembered too, and a memory failure only shows in the trace", async () => {
  const { memory, entries } = fakeMemory();
  const red = agentWith({
    pages: [page([el("e1", "link", "Home")])],
    data: recorded("Add to cart"),
    memory,
    script: { executor: [d("blocked", "", "", "nothing to add")], reviewer: [{ verdict: "behavior-changed", reasoning: "the shop is gone" }] },
  });
  await assert.rejects(red.agent.do(INTENT), /behavior changed/);
  assert.deepEqual(entries.map((e) => [e.kind, e.title]), [["heals", "behavior-changed at step 1 of t"]]);
  assert.match(entries[0]!.body, /reviewer: the shop is gone$/);
  // The memory is a tracked file: what a reviewer quotes of the page is redacted in it like everywhere else.
  const quoted = fakeMemory();
  const quoting = agentWith({ pages: [page([el("e1", "link", "Home")])], data: recorded("Add to cart"), memory: quoted.memory, redact, script: { executor: [d("blocked", "", "", "nothing to add")], reviewer: [{ verdict: "behavior-changed", reasoning: "demo@shop.test sees no shop" }] } });
  await assert.rejects(quoting.agent.do(INTENT), /behavior changed/);
  assert.match(quoted.entries[0]!.body, /reviewer: \[redacted\] sees no shop$/);
  const failing = agentWith({
    pages: [page([el("e1", "button", "Add to basket")]), page([])],
    data: recorded("Add to cart"),
    memory: fakeMemory(true).memory,
    script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "renamed" }] },
  });
  await failing.agent.do(INTENT);
  assert.ok(failing.reports.some((r) => /could not write memory: disk full/.test(r)), failing.reports.join("\n"));
});

test("ask answers a question from search hits with the chat model, traces the hits and remembers the fact", async () => {
  const { search, queries } = fakeSearch([CHIPS_HIT, ROUTES_HIT]);
  const { memory, entries } = fakeMemory();
  const a = agentWith({ pages: [cartPage], search, memory, script: { chat: [{ answer: "Open /chips and press Buy.", sources: ["crawl/chips.md › Elements"] }] } });
  const question = "how does a user buy chips?";
  assert.equal(await a.agent.ask(question), "Open /chips and press Buy.");
  assert.deepEqual(queries, [question]);
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0]!.role, "chat");
  assert.match(a.calls[0]!.request.prompt, /^Question: how does a user buy chips\?\nHits:\n### crawl\/chips.md › Elements\ne4 \| button \| Buy for \$9.99\n### repos\/x\/map.md › Routes\n- `\/chips` \(src\/routes.tsx\)$/);
  assert.deepEqual(a.reports, [
    'omniqa: search "how does a user buy chips?" -> 2 hits (crawl/chips.md › Elements, repos/x/map.md › Routes)',
    "omniqa: answer: Open /chips and press Buy.",
  ]);
  assert.deepEqual(entries, [{ kind: "facts", title: question, body: "Open /chips and press Buy.\n\nSources: crawl/chips.md › Elements" }]);
});

test("ask without an index fails before any model call", async () => {
  const a = agentWith({ pages: [cartPage] });
  await assert.rejects(a.agent.ask("how?"), /knowledge search is not available/);
  assert.equal(a.calls.length, 0);
});

test("renderHits caps bodies and says when there is nothing", () => {
  assert.deepEqual(renderHits([]), ["no hits"]);
  assert.deepEqual(renderHits([{ ...CHIPS_HIT, body: "x".repeat(20) }], 10), ["### crawl/chips.md › Elements", "xxxxxxxxxx…"]);
});

test("renderHits keeps the lines that mention the query when a chunk is too long to show whole", () => {
  const body = ["- `/home` (routes.tsx)", "- `/chips` (routes.tsx)", "- `/about` (routes.tsx)", "- `/chips/history` (routes.tsx)", "- `/terms` (routes.tsx)"].join("\n");
  assert.deepEqual(renderHits([{ ...ROUTES_HIT, body }], 60, "how does a user buy chips?"), [
    "### repos/x/map.md › Routes",
    ["- `/chips` (routes.tsx)", "- `/chips/history` (routes.tsx)", "… 3 more lines without the query words"].join("\n"),
  ]);
  assert.deepEqual(renderHits([{ ...ROUTES_HIT, body }], 60, "nothing matches"), ["### repos/x/map.md › Routes", `${body.slice(0, 60)}…`]);
  assert.deepEqual(renderHits([{ ...ROUTES_HIT, body }], 1000, "chips"), ["### repos/x/map.md › Routes", body], "short chunks are shown whole");
});

test("deniedBy finds the first deny pattern inside any text, case-insensitively", () => {
  assert.equal(deniedBy(["delete", " ", "/billing"], ["Delete account"]), "delete");
  assert.equal(deniedBy(["delete", "/billing"], [undefined, "https://x/Billing/now"]), "/billing");
  assert.equal(deniedBy(["delete"], ["Add to cart", undefined]), undefined);
  assert.equal(deniedBy([], ["delete"]), undefined);
});

test("deniedBy reads the escapes of JSON and of markup wherever they stand: in a body that is no one document (a byte-order mark before it, a key written twice, a second document after it), in JSON a form field holds, in a character reference", () => {
  const escaped = '"\\u0064elete-account"';
  // As one document JSON.parse reads it: the reading there always was.
  assert.equal(deniedBy(["delete-account"], [`{"action":${escaped}}`]), "delete-account");
  // A byte-order mark makes it no document to JSON.parse; a parser that keeps a key's first value never sees the second;
  // a server that reads one document of two reads the first.
  assert.equal(deniedBy(["delete-account"], [`\uFEFF{"action":${escaped}}`]), "delete-account");
  assert.equal(deniedBy(["delete-account"], [`{"action":${escaped},"action":"view"}`]), "delete-account");
  assert.equal(deniedBy(["delete-account"], [`{"action":${escaped}}\n{"action":"view"}`]), "delete-account");
  // JSON a form field holds: percent-decoded, it is JSON with its escapes still in it.
  assert.equal(deniedBy(["delete-account"], [`payload=${encodeURIComponent(`{"action":${escaped}}`)}`]), "delete-account");
  assert.equal(deniedBy(["/admin"], ['{"next":"\\/admin"}\n{}']), "/admin", "an escaped slash");
  // A character reference of markup, by number or by its hexadecimal.
  assert.equal(deniedBy(["delete-account"], ["<action>&#100;elete-account</action>"]), "delete-account");
  assert.equal(deniedBy(["delete-account"], ["<action>&#x64;elete&#45;account</action>"]), "delete-account");
  assert.equal(deniedBy(["delete-account"], ['{"action":"view-account"}', "<a>&#118;iew</a>"]), undefined);
});

test("deniedBy reads a text as a server does: percent-encoding, a form's plus and a JSON escape hide nothing from the list", () => {
  assert.equal(deniedBy(["/admin"], ["https://x/%61dmin/users"]), "/admin");
  assert.equal(deniedBy(["/admin"], ["https://x/login?next=%2Fadmin"]), "/admin");
  assert.equal(deniedBy(["/admin"], ["https://x/%2561dmin"]), "/admin", "encoded twice, for a server behind another that decodes");
  assert.equal(deniedBy(["delete-account"], ["action=delete%2Daccount"]), "delete-account");
  assert.equal(deniedBy(["Delete account"], ["confirm=delete+account&x=1"]), "Delete account");
  assert.equal(deniedBy(["delete-account"], ['{"action":"delete\\u002daccount"}']), "delete-account");
  assert.equal(deniedBy(["/admin"], ['{"next":"\\/admin"}']), "/admin");
  assert.equal(deniedBy(["/admin"], ["https://x/%61dmin?x=%ff&y=%"]), "/admin", "an escape that is none elsewhere in the text stops nothing");
  // A path as servers put one together: slashes merged, a segment's parameters dropped, a backslash or an old %u escape read, a tab or a line break left out.
  for (const path of ["/account//delete", "/account;jsessionid=1/delete", "/account%5Cdelete", "/account\\delete", "/%u0061ccount/delete", "/acc\nount/del\tete"]) {
    assert.equal(deniedBy(["/account/delete"], [`https://x${path}`]), "/account/delete", JSON.stringify(path));
  }
  // What only looks encoded matches nothing more than it holds.
  assert.equal(deniedBy(["/admin"], ["https://x/%61dmi", "100%", "a+b", '{"a":', "https://x/adm%69"]), undefined);
});

test("actionTexts lists the value, target names and fingerprint text of an action", () => {
  assert.deepEqual(actionTexts({ verb: "navigate", value: "/x" }), ["/x"]);
  assert.deepEqual(
    actionTexts({ verb: "click", targets: [{ kind: "role", role: "button", name: "Delete" }, { kind: "text", value: "Delete now" }], fingerprint: { tag: "button", text: "Delete now" } }),
    ["Delete", "Delete now", "Delete now"],
  );
});

test("a decision on a denied element is blocked with the pattern before anything is performed", async () => {
  const a = agentWith({ pages: [page([el("e1", "button", "Delete account")])], deny: ["delete"], script: { executor: [d("click", "e1")] } });
  await assert.rejects(a.agent.do("remove the account"), /^Error: blocked at step 1 \("remove the account"\): click "Delete account" matches deny pattern "delete" for environment "staging"$/);
  assert.equal(a.performed.length, 0);
  assert.equal(a.calls.length, 1);
  assert.equal(a.data.t, undefined);
  assert.match(a.calls[0]!.request.system, /Denied in this environment, answer blocked instead of acting: "delete"/);
  const unpointed = agentWith({ pages: [page([el("e1", "button", "Delete account")])], deny: ["delete"], script: { executor: [d("click", "e1", "", "because", { x: -1, y: -1 })] } });
  await assert.rejects(unpointed.agent.do("remove the account"), /^Error: blocked at step 1 \("remove the account"\): click "Delete account" matches deny pattern "delete" for environment "staging"$/, "the deny gate comes before the point check: a denied click without a point is blocked, not asked for its point");
  assert.equal(unpointed.calls.length, 1);
  const plain = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [d("click", "e1"), d("done")] } });
  await plain.agent.do(INTENT);
  assert.doesNotMatch(plain.calls[0]!.request.system, /Denied in this environment/);
});

test("navigate to a denied url, a link whose href is denied, and any action on a denied page are blocked", async () => {
  const nav = agentWith({ pages: [page([])], deny: ["/billing"], script: { executor: [d("navigate", "", "https://app/billing/x")] } });
  await assert.rejects(nav.agent.do("pay"), /blocked at step 1 \("pay"\): navigate "https:\/\/app\/billing\/x" matches deny pattern "\/billing"/);
  // The url is judged as the browser will open it: resolved against the page, with its dot segments gone.
  const dotted = agentWith({ pages: [page([])], deny: ["/billing/pay"], script: { executor: [d("navigate", "", "/billing/x/../pay")] } });
  await assert.rejects(dotted.agent.do("pay"), /blocked at step 1 \("pay"\): navigate "\/billing\/x\/\.\.\/pay" \(https?:\/\/[^)]*\/billing\/pay\) matches deny pattern "\/billing\/pay"/);
  const link = agentWith({ pages: [page([el("e1", "link", "Bills", { href: "https://app/billing" })])], deny: ["/billing"], script: { executor: [d("click", "e1")] } });
  await assert.rejects(link.agent.do("pay"), /click "Bills" \(https:\/\/app\/billing\) matches deny pattern "\/billing"/);
  const onPage = agentWith({ pages: [{ ...page([el("e1", "button", "Confirm")]), url: "https://app/billing/cart" }], deny: ["/billing"], script: { executor: [d("click", "e1")] } });
  await assert.rejects(onPage.agent.do("pay"), /blocked at step 1 \("pay"\): acting on https:\/\/app\/billing\/cart matches deny pattern "\/billing" for environment "staging"/);
  assert.equal(onPage.calls.length, 0, "a denied page is refused before the executor is asked");
  assert.equal(nav.performed.length + link.performed.length + onPage.performed.length, 0);
});

test("a form is denied by what sends it, also when Enter does: a press of Enter in a field is judged by its form's button and action, and a recorded one by what was noted of them", async () => {
  // The click on the button is refused already; filling the confirmation field and pressing Enter sent the same form.
  const confirm = page([el("e1", "textbox", "Type DELETE to confirm"), el("e2", "button", "Delete account")]);
  const sends = (texts: string[]) => {
    const { engine, performed } = fakeEngine([confirm]);
    return { engine: { ...engine, submits: async () => texts }, performed };
  };
  const denied = sends(["Delete account", "https://app.test/account/delete"]);
  const a = agentWith({ pages: [], engine: denied.engine, deny: ["Delete account"], script: { executor: [d("press", "e1", "Enter")] } });
  await assert.rejects(a.agent.do("confirm"), /^Error: blocked at step 1 \("confirm"\): press "Type DELETE to confirm" sends its form by "Delete account", which matches deny pattern "Delete account" for environment "staging"$/);
  assert.equal(denied.performed.length, 0);
  // By the form's address too, and with the key held in a chord.
  const byAction = sends(["Confirm", "https://app.test/account/delete"]);
  const chord = agentWith({ pages: [], engine: byAction.engine, deny: ["/account/delete"], script: { executor: [d("press", "", "Shift+Enter")] } });
  await assert.rejects(chord.agent.do("confirm"), /press "Shift\+Enter" sends its form by "https:\/\/app\.test\/account\/delete", which matches deny pattern "\/account\/delete"/);
  // Another form, another key: sent, and what Enter sent it by is kept with the action for the replay to judge.
  const search = sends(["Search", "https://app.test/search"]);
  const allowed = agentWith({ pages: [], engine: search.engine, deny: ["Delete account"], script: { executor: [d("press", "e1", "Enter"), d("done")] } });
  await allowed.agent.do("search");
  assert.deepEqual(allowed.data.t![stepKey(0, "search")]!.actions!.map((x) => [x.verb, x.sends]), [["press", ["Search", "https://app.test/search"]]]);
  const typed = sends(["Delete account"]);
  const other = agentWith({ pages: [], engine: typed.engine, deny: ["Delete account"], script: { executor: [d("press", "e1", "Tab"), d("done")] } });
  await other.agent.do("move on");
  assert.equal(typed.performed.length, 1, "a key that sends nothing is not asked about");
  const replayed = agentWith({ pages: [cartPage], data: { t: { [KEY]: { intent: INTENT, actions: [{ verb: "press", value: "Enter", targets: [{ kind: "role", role: "textbox", name: "Type DELETE to confirm" }], sends: ["Delete account"] }] } } }, deny: ["Delete account"] });
  await assert.rejects(replayed.agent.do(INTENT), /denied at step 1 \("add the product to the cart"\): recorded action 1 press[^\n]* matches deny pattern "Delete account" for environment "staging"/);
  assert.equal(replayed.replayed.length, 0);
});

test("a recorded action that matches a deny pattern is refused before replay, without a model call", async () => {
  const a = agentWith({ pages: [cartPage], data: recorded("Delete"), deny: ["delete"] });
  await assert.rejects(a.agent.do(INTENT), /denied at step 1 \("add the product to the cart"\): recorded action 1 click text "Delete" matches deny pattern "delete" for environment "staging"/);
  assert.equal(a.calls.length, 0);
  assert.equal(a.replayed.length, 0);
});

test("a heal whose re-plan hits a denied action fails without asking the reviewer", async () => {
  const a = agentWith({
    pages: [page([el("e1", "button", "Delete it")])],
    data: recorded("Add to cart"),
    deny: ["delete"],
    script: { executor: [d("click", "e1")], reviewer: [{ verdict: "test-rot", reasoning: "never asked" }] },
  });
  await assert.rejects(a.agent.do(INTENT), /blocked at step 1 .*click "Delete it" matches deny pattern "delete"/);
  assert.deepEqual(a.calls.map((c) => c.role), ["executor"]);
  assert.deepEqual(a.data, recorded("Add to cart"));
});

test("assert replays evidence the verifier quoted from the page url or title, with zero model calls", async () => {
  const snap: Snapshot = { ...page([], "Characters"), url: "https://app/categories/anime", title: "Anime posters and prints" };
  const byUrl = agentWith({ pages: [snap], data: { t: { [CKEY]: { claim: CLAIM, evidence: "https://app/categories/anime" } } } });
  await byUrl.agent.assert(CLAIM);
  const byTitle = agentWith({ pages: [snap], data: { t: { [CKEY]: { claim: CLAIM, evidence: "Anime posters and prints" } } } });
  await byTitle.agent.assert(CLAIM);
  assert.equal(byUrl.calls.length + byTitle.calls.length, 0);
});

test("the verifier is told that the url and the title count as evidence", () => {
  assert.match(VERIFIER_SYSTEM, /^You verify a claim/);
  assert.match(VERIFIER_SYSTEM, /url and title[^.]*count as visible evidence/);
  assert.match(VERIFIER_SYSTEM, /element table[^.]*counts as visible evidence/);
});

test("the verifier is told to quote only what proves the claim, and nothing beside it that is another on the next run (a sent message was quoted with its clock time, so every later run asked the model again and wrote the recording anew)", () => {
  assert.match(VERIFIER_SYSTEM, /\nQuote the fewest words that prove the claim, and leave out what stands beside them and is another on every run \(a clock time, a date, a counter, a name the product made up\): the evidence is looked for on the page again on the next run, and one word of it that is gone costs that run a look of yours\.\n/);
});

test("elementLine shows a link's target as a path on the same origin and in full elsewhere", () => {
  assert.equal(elementLine(el("e1", "link", "Posters", { href: "https://shop.test/categories/posters?x=1" }), "https://shop.test/"), 'e1 | link | Posters | href=/categories/posters?x=1');
  assert.equal(elementLine(el("e2", "link", "Blog", { href: "https://blog.example/" }), "https://shop.test/"), "e2 | link | Blog | href=https://blog.example/");
  assert.equal(elementLine(el("e3", "button", "Go"), "https://shop.test/"), "e3 | button | Go");
  assert.equal(elementLine(el("e4", "link", "Odd", { href: "not a url" }), "https://shop.test/"), "e4 | link | Odd | href=not a url");
  assert.equal(elementLine(el("e5", "link", "Plain", { href: "https://shop.test/x" })), "e5 | link | Plain");
});

test("a replayed assert finds evidence quoted from any line the verifier was shown: a table row with its href, or the url — title line", async () => {
  const shop = page([el("e1", "link", "Posters", { href: "http://app/categories/posters" })], "Browse");
  for (const evidence of ["e1 | link | Posters | href=/categories/posters", "http://app/ — App"]) {
    const data = { t: { [stepKey(0, "claim")]: { claim: "claim", evidence } } };
    const a = agentWith({ pages: [shop], data });
    await a.agent.assert("claim");
    assert.equal(a.calls.length, 0, evidence);
  }
});

test("a replayed assert matches a quoted table row without its ref, which drifts when elements are added before it", async () => {
  const shifted = page([el("e1", "button", "Sign in"), el("e2", "button", "Accept"), el("e3", "link", "Posters", { href: "http://app/categories/posters" })], "Browse");
  const data = { t: { [stepKey(0, "claim")]: { claim: "claim", evidence: "e1 | link | Posters | href=/categories/posters" } } };
  const a = agentWith({ pages: [shifted], data });
  await a.agent.assert("claim");
  assert.equal(a.calls.length, 0);
  const gone = agentWith({ pages: [page([el("e1", "link", "Anime")], "Browse")], data, explore: false });
  await assert.rejects(gone.agent.assert("claim"), /recording stale at step 1/);
});

test("the project is named in reports and errors, with the model calls each step cost", async () => {
  const first = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [d("click", "e1"), d("done")] }, project: "mobile" });
  await first.agent.do(INTENT);
  assert.deepEqual(first.reports, ['omniqa: recorded step 1 ("add the product to the cart") on mobile: 2 model calls']);
  const verified = agentWith({ pages: [page([], "Cart: 1 item")], script: { executor: [{ holds: true, evidence: "Cart: 1 item", reasoning: "quoted" }] }, project: "mobile" });
  await verified.agent.assert("the cart shows one item");
  assert.deepEqual(verified.reports, ['omniqa: verified step 1 ("the cart shows one item") on mobile: "Cart: 1 item" (1 model call)']);
  const healed = agentWith({
    pages: [page([el("e1", "button", "Add to basket")]), page([], "Cart: 1 item")],
    data: recorded("Add to cart"),
    script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "same button, new label" }] },
    project: "mobile",
  });
  await healed.agent.do(INTENT);
  assert.match(healed.reports[0]!, /^omniqa: healed step 1 \("add the product to the cart"\) on mobile after 3 model calls \(test rot: same button, new label\)\n/);
  const stale = agentWith({ pages: [page([el("e1", "button", "Add to basket")])], data: recorded("Add to cart"), explore: false, project: "mobile" });
  await assert.rejects(stale.agent.do(INTENT), /recording stale at step 1 \("add the product to the cart"\) on mobile: action 1/);
  const replayed = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: recorded("Add to cart"), project: "mobile" });
  await replayed.agent.do(INTENT);
  assert.deepEqual(replayed.reports, [], "a replay costs nothing and says nothing");
});

test("without a project the messages read as before", async () => {
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [d("click", "e1"), d("done")] } });
  await a.agent.do(INTENT);
  assert.deepEqual(a.reports, ['omniqa: recorded step 1 ("add the product to the cart"): 2 model calls']);
});

test("on a read-only environment a fill decision is refused as soon as the executor answers: nothing performed, no reviewer, the environment and the switch named", async () => {
  const a = agentWith({ pages: [page([el("e1", "textbox", "Email")])], mutations: false, script: { executor: [d("fill", "e1", "a@b.c")] } });
  await assert.rejects(a.agent.do("enter the email"), /^Error: blocked at step 1 \("enter the email"\): fill "Email" would change environment "staging", which is read-only \(mutations: false in product\.yaml\)$/);
  assert.equal(a.performed.length, 0);
  assert.deepEqual(a.calls.map((c) => c.role), ["executor"]);
  assert.match(a.calls[0]!.request.system, /This environment is read-only/);
  const unpointed = agentWith({ pages: [page([el("e1", "textbox", "Email")])], mutations: false, script: { executor: [d("fill", "e1", "a@b.c", "because", { x: -1, y: -1 })] } });
  await assert.rejects(unpointed.agent.do("enter the email"), /^Error: blocked at step 1 \("enter the email"\): fill "Email" would change environment "staging", which is read-only \(mutations: false in product\.yaml\)$/, "the read-only gate comes before the point check: a fill without a point is blocked, not asked for its point");
  assert.equal(unpointed.calls.length, 1);
  const rw = agentWith({ pages: [cartPage, cartPage], script: { executor: [d("click", "e1"), d("done")] } });
  await rw.agent.do(INTENT);
  assert.doesNotMatch(rw.calls[0]!.request.system, /read-only/);
});

test("on a read-only environment a click on a link proceeds; a click on a button and a key press are refused", async () => {
  const a = agentWith({ pages: [page([el("e1", "link", "Checkout", { href: "http://app/checkout" })]), page([], "Checkout")], mutations: false, script: { executor: [d("click", "e1"), d("done")] } });
  await a.agent.do("open the checkout");
  assert.equal(a.performed.length, 1);
  const b = agentWith({ pages: [cartPage], mutations: false, script: { executor: [d("click", "e1")] } });
  await assert.rejects(b.agent.do(INTENT), /blocked at step 1 .*: click "Add to cart" would change environment "staging", which is read-only/);
  assert.equal(b.performed.length, 0);
  const c = agentWith({ pages: [cartPage], mutations: false, script: { executor: [d("press", "", "Enter")] } });
  await assert.rejects(c.agent.do(INTENT), /press "Enter" would change environment "staging"/);
});

test("a recorded mutation is refused before replay on a read-only environment with zero model calls; a recorded link click replays", async () => {
  const filled: Record<string, Record<string, Entry>> = { t: { [KEY]: { intent: INTENT, actions: [{ verb: "fill", targets: [{ kind: "label", value: "Email" }], value: "a@b.c" }] } } };
  const a = agentWith({ pages: [cartPage], data: filled, mutations: false });
  await assert.rejects(a.agent.do(INTENT), /^Error: denied at step 1 \("add the product to the cart"\): recorded action 1 fill label "Email" = "a@b\.c" would change environment "staging", which is read-only \(mutations: false in product\.yaml\)$/);
  assert.equal(a.calls.length, 0);
  assert.equal(a.replayed.length, 0);
  const link: Record<string, Record<string, Entry>> = { t: { [KEY]: { intent: INTENT, actions: [{ verb: "click", targets: [{ kind: "role", role: "link", name: "Checkout" }], fingerprint: { tag: "a", text: "Checkout" } }] } } };
  const b = agentWith({ pages: [cartPage, cartPage], data: link, mutations: false });
  await b.agent.do(INTENT);
  assert.equal(b.replayed.length, 1);
  assert.equal(b.calls.length, 0);
});

test("mutates and actionMutates: reading verbs and link clicks pass, everything else is a mutation", () => {
  assert.equal(mutates(d("navigate", "", "http://app/x"), undefined), false);
  assert.equal(mutates(d("scroll", "", "down"), undefined), false);
  assert.equal(mutates(d("click", "e1"), el("e1", "link", "Home")), false);
  assert.equal(mutates(d("click", "e1"), el("e1", "button", "Buy")), true);
  assert.equal(mutates(d("click", "e1"), el("e1", "clickable", "Blue widget")), true, "what a plain element with the hand cursor does is not known: no click for a read-only environment");
  assert.equal(mutates(d("check", "e1"), el("e1", "checkbox", "Terms")), true);
  assert.equal(actionMutates({ verb: "click", fingerprint: { tag: "a", text: "Home" } }), false);
  assert.equal(actionMutates({ verb: "click", targets: [{ kind: "text", value: "Buy" }], fingerprint: { tag: "button", text: "Buy" } }), true);
  assert.equal(actionMutates({ verb: "select", value: "Red" }), true);
  assert.equal(actionMutates({ verb: "wait" }), false);
});

test("on a device project the executor and the verifier are told the platform and the verbs that are not available", async () => {
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] }, platform: "ios", unsupported: { upload: "not supported on device projects" } });
  await a.agent.do(INTENT);
  await a.agent.assert("the cart has one item");
  const note = deviceNote("ios", { upload: "not supported on device projects" });
  assert.match(note, /^The page is the current screen of a native ios app/);
  assert.match(note, /Not available here: upload \(not supported on device projects\)\.$/);
  assert.ok(a.calls[0]!.request.system.includes(`\n${note}`), "executor system prompt carries the note");
  assert.ok(a.calls[2]!.request.system.startsWith(`${VERIFIER_SYSTEM}\n${note}`), "verifier system prompt carries the note");
  const safari = deviceNote("ios", {}, "Safari");
  assert.match(safari, /^The page is the current screen of Safari on ios showing the product's web page: the page's headings, links, buttons, fields and text are the rows the native accessibility tree reports \(no DOM, network or console behind them\); the text field "Address" and the toolbar's Back, Forward, Share, Bookmarks and Tabs belong to the browser, not the page/);
  assert.match(safari, /navigate opens a path of the site \(empty value: its start page again\); scroll swipes the screen once, "bottom" and "top" too\.$/);
  const b = agentWith({ pages: [cartPage], script: { executor: [d("click", "e1"), d("done")] }, platform: "ios", browser: "Safari" });
  await b.agent.do(INTENT);
  assert.ok(b.calls[0]!.request.system.includes(`\n${safari}`), "a browser app's note names the browser");
});

test("the web executor's prompts are unchanged without a platform", async () => {
  const a = agentWith({ pages: [cartPage, page([], "x")], script: { executor: [d("click", "e1"), d("done")] } });
  await a.agent.do(INTENT);
  assert.doesNotMatch(a.calls[0]!.request.system, /native/);
});

test("elementLine marks a disabled control", () => {
  assert.equal(elementLine(el("e3", "button", "Done", { enabled: false })), "e3 | button | Done | disabled");
  assert.equal(elementLine(el("e3", "button", "Done", { enabled: true })), "e3 | button | Done");
});

test("assert replay matches element-row evidence by role and name: several rows joined by '; ', refs and hrefs dropped, so a volatile href or a renumbered ref still replays with zero model calls", async () => {
  const header = page([el("e5", "link", "Partner offers", { href: "https://partner.example/?userId=other&from=menu" }), el("e9", "link", "Discover", { href: "http://app/discover" }), el("e10", "link", "Feed", { href: "http://app/feed" })], "Welcome");
  const evidence = "e3 | link | Partner offers | href=https://partner.example/?userId=5c0d9e21&from=menu; e36 | link | Discover | href=/discover; e40 | link | Feed | href=/feed";
  const a = agentWith({ pages: [header], data: { t: { [CKEY]: { claim: CLAIM, evidence } } } });
  await a.agent.assert(CLAIM);
  assert.equal(a.calls.length, 0);
  const lines = agentWith({ pages: [header], data: { t: { [CKEY]: { claim: CLAIM, evidence: "e1 | link | Partner offers | href=https://partner.example/?userId=other\ne2 | link | Discover | href=/discover\ne3 | link | Feed | href=/feed" } } } });
  await lines.agent.assert(CLAIM);
  assert.equal(lines.calls.length, 0, "rows quoted one per line replay too");
  const gone = agentWith({ pages: [page([el("e5", "link", "Partner offers")], "Welcome")], data: { t: { [CKEY]: { claim: CLAIM, evidence } } }, explore: false });
  await assert.rejects(gone.agent.assert(CLAIM), /recording stale at step 1/, "a row that is gone still misses");
});

test("a re-verified assert reports its model calls, so a run summary counts them", async () => {
  const a = agentWith({ pages: [page([], "Basket: 1 item")], data: { t: { [CKEY]: { claim: CLAIM, evidence: "Cart: 1 item" } } }, script: { executor: [{ holds: true, evidence: "Basket: 1 item", reasoning: "renamed" }] } });
  await a.agent.assert(CLAIM);
  assert.match(a.reports[0] ?? "", /^omniqa: re-verified step 1 \("the cart shows one item"\): evidence "Cart: 1 item" -> "Basket: 1 item" \(renamed; 1 model call\)$/);
});

test("the executor is told to click a link the page shows rather than navigate to its address, so recordings follow the user's journey", async () => {
  const a = agentWith({ pages: [page([el("e1", "link", "Anime", { href: "http://app/categories/anime" })])], script: { executor: [d("click", "e1"), d("done")] } });
  await a.agent.do("open the Anime category");
  assert.match(a.calls[0]!.request.system, /Prefer click on a link or button the table shows over navigate to its address; navigate only when no element on the page leads there\./);
});

test("a stale assert whose re-verification fails is a behaviour change, named like the reviewer's verdict", async () => {
  const data = { t: { [CKEY]: { claim: CLAIM, evidence: "Cart: 1 item" } } };
  const gone = agentWith({ pages: [page([], "Basket is empty")], data: structuredClone(data), script: { executor: [{ holds: false, evidence: "", reasoning: "the basket is empty" }] } });
  await assert.rejects(gone.agent.assert(CLAIM), /^Error: behavior changed at step 1 \("the cart shows one item"\): evidence "Cart: 1 item" is gone and the claim no longer holds: the basket is empty$/);
  assert.deepEqual(gone.data.t![CKEY], { claim: CLAIM, evidence: "Cart: 1 item" }, "the recording is kept for a human to judge");
});

/** The screenshot of an image-heavy page at `edge` pixels on its long edge: 8.3 MB of base64 at 1920 × 1080, shrinking only with the edge. pngSize reads the header only: padding stands in for the pixels. */
const heavyShot = (edge: number) => ({ png: pngWithMarkers(edge, Math.round((edge * 9) / 16)).toString("base64").padEnd(Math.round((8_300_000 * edge) / 1920), "A"), scale: edge / 1920 });

test("a model is shown the page once its picture stands still: a screenshot taken while the page moves is taken again, and an assert reads the elements after it", async () => {
  // A form whose steps slide: after the click its elements are the next step's while the old step is still painted. A verifier
  // shown that picture said what it saw, the old step, and a test of a page that worked failed.
  const frame = (n: number) => pngWithMarkers(1280, 700 + n).toString("base64");
  let shots = 0;
  let reads = 0;
  const sliding: Engine = {
    async snapshot() { reads++; return page([], shots < 4 ? "Step 1 of 5" : "Step 2 of 5"); },
    // three pictures of the slide, each another, then the page as it stays
    screenshot: async () => ({ png: ++shots <= 3 ? frame(shots) : SHOT, scale: 1 }),
    perform: () => Promise.reject(new Error("unused")),
    replay: () => Promise.reject(new Error("unused")),
  };
  const a = agentWith({ pages: [], engine: sliding, replay: false, script: { executor: [{ holds: true, evidence: "Step 2 of 5", reasoning: "shown" }] } });
  await a.agent.assert("the form is on its second step");
  assert.deepEqual(a.calls.map((c) => c.request.images), [[SHOT]], "the picture that stayed, not one of the slide");
  assert.equal(shots, 5, "taken until two in a row are the same");
  assert.match(a.calls[0]!.request.prompt, /Step 2 of 5/, "the elements are read again after a picture that moved");
  assert.equal(reads, 2);
  // A page that never stands still (a video, a spinner) is waited for as long as the limit says, and the model gets the last picture.
  let n = 0;
  const restless: Engine = { ...sliding, async snapshot() { return page([], "Loading"); }, screenshot: async () => ({ png: frame(++n % 50), scale: 1 }) };
  const b = agentWith({ pages: [], engine: restless, replay: false, settleTimeout: 250, script: { executor: [{ holds: true, evidence: "Loading", reasoning: "shown" }] } });
  const started = Date.now();
  await b.agent.assert("the page is loading");
  assert.ok(Date.now() - started >= 250 && Date.now() - started < 1_500, "waited for the limit, no longer");
  assert.equal(b.calls.length, 1);
});

test("every executor and verifier call carries the engine's screenshot, asked for at 1920 px on the long edge unless maxImageEdge says otherwise; one over 5 MB of base64 is asked for again with a shorter edge until it fits, and the model gets that one", async () => {
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await a.agent.do(INTENT);
  await a.agent.assert(CLAIM);
  assert.deepEqual(a.calls.map((c) => c.request.images), [[SHOT], [SHOT], [SHOT]]);
  assert.deepEqual(a.edges, [1920, 1920, 1920, 1920, 1920, 1920], "each picture taken twice: it is shown once it stands still");
  const capped = agentWith({ pages: [cartPage], maxImageEdge: 1568, script: { executor: [d("done")] } });
  await capped.agent.do(INTENT);
  assert.deepEqual(capped.edges, [1568, 1568]);
  // An image-heavy page: its base64 shrinks only with the edge, so one shorter edge is not enough.
  const edges: number[] = [];
  const heavy: Engine = {
    ...fakeEngine([cartPage, page([], "Cart: 1 item")]).engine,
    async screenshot(maxEdge) {
      edges.push(maxEdge);
      return heavyShot(maxEdge);
    },
  };
  const big = agentWith({ pages: [], engine: heavy, script: { executor: [d("click", "e1"), d("done"), { holds: true, evidence: "Cart: 1 item", reasoning: "shown" }] } });
  await big.agent.do(INTENT);
  await big.agent.assert(CLAIM);
  assert.deepEqual(edges, [1920, 1341, 1120, 1120, 1920, 1341, 1120, 1120, 1920, 1341, 1120, 1120], "the second picture is asked for at the edge that fitted");
  assert.deepEqual(big.calls.map((c) => [c.request.images?.length, pngSize(c.request.images![0]!).width, c.request.images![0]!.length <= MAX_SCREENSHOT_BYTES]), [[1, 1120, true], [1, 1120, true], [1, 1120, true]]);
  // An engine that does not scale down, 8.3 MB at 1920 × 1080 whatever edge it is asked for, fails the step instead of being asked for ever. Its
  // capture takes a turn of the event loop, as a real one does, so against the clock an agent that kept asking fails here instead of hanging the file.
  const full = heavyShot(1920);
  const stubborn: Engine = { ...fakeEngine([cartPage]).engine, screenshot: () => sleep(0, full, { ref: false }) };
  const stuck = agentWith({ pages: [], engine: stubborn, script: { executor: [d("done")] } });
  const late = sleep(2_000, "no answer within 2 s", { ref: false });
  assert.equal(await Promise.race([stuck.agent.do(INTENT).then(() => "done", (e: Error) => e.message), late]), `the screenshot is 1920 × 1080 pixels, over the 1341 asked for on its long edge to bring its base64 under ${MAX_SCREENSHOT_BYTES} bytes`);
  assert.equal(stuck.calls.length, 0, "the executor is never asked");
});

test("the verifier's screenshot is taken after the polling for the recorded evidence, which reads the text snapshot only: twice, the same picture, and no more", async () => {
  let snapshots = 0;
  const edges: number[] = [];
  const polled: Engine = {
    async snapshot() { snapshots++; return page([], "Basket: 1 item"); },
    async screenshot(maxEdge) { edges.push(maxEdge); return { png: SHOT, scale: 1 }; },
    perform: () => Promise.reject(new Error("unused")),
    replay: () => Promise.reject(new Error("unused")),
  };
  const a = agentWith({ pages: [], engine: polled, missTimeout: 300, data: { t: { [CKEY]: { claim: CLAIM, evidence: "Cart: 1 item" } } }, script: { executor: [{ holds: true, evidence: "Basket: 1 item", reasoning: "renamed" }] } });
  await a.agent.assert(CLAIM);
  assert.ok(snapshots > 1, `${snapshots} text snapshots while the evidence was awaited`);
  assert.deepEqual(edges, [1920, 1920]);
  assert.deepEqual(a.calls[0]!.request.images, [SHOT]);
});

test("the verifier is told that the screenshot decides for quotes of page text, while the url, the title and the table's own attributes, a label among them, still count", () => {
  assert.match(VERIFIER_SYSTEM, /The screenshot decides for quotes of the page's text: one whose words the screenshot does not show \(behind a dialog, covered, cut off\) does not prove a claim, while the url, the title and the table's own attributes \(a field's value, a checkbox's state, a link's target, a label\) still count\.\n/);
});

test("the decision carries the point where the executor sees its element, and the executor is told that rows that read the same say where they are and that an unseen element calls for a scroll or blocked", () => {
  assert.deepEqual(DECISION_SCHEMA.required, ["verb", "ref", "value", "x", "y", "by", "reason"]);
  assert.deepEqual([DECISION_SCHEMA.properties?.x?.type, DECISION_SCHEMA.properties?.y?.type], ["integer", "integer"]);
  assert.match(EXECUTOR_SYSTEM, /\nPoints: the screenshot shows where things are\. Rows that read the same \(the same words, or none: a control without words is a row that says its kind twice, `button \| button`\) are different controls: each of them also says where its element is \(`at x, y`: its centre in the screenshot's pixels\), so that you can tell which row is the control you see\. An action on an element \(click, fill, select, check, upload, and press with a ref\) also answers x and y, the centre of that element as you see it in the screenshot/);
  assert.match(EXECUTOR_SYSTEM, /An element you cannot see in the screenshot calls for a scroll or for blocked, never for a guessed point\./);
  // a footer on a long page is one action away, not a model call per screen
  assert.match(EXECUTOR_SYSTEM, /\| scroll \(value = "down" or "up", a screen at a time; "bottom" or "top", straight to that end of the page\) \|/);
});

test("an element's point is divided by the screenshot's scale before perform, so the engine receives page units; an action without an element gets -1, and so does a press with a ref on a device project, whose key goes to the app", async () => {
  const a = agentWith({ pages: [cartPage], scale: 0.5, script: { executor: [d("click", "e1", "", "because", { x: 100, y: 40 }), d("press", "", "Enter", "because", { x: 3, y: 4 }), d("press", "e1", "Enter", "because", { x: 100, y: 40 }), d("done")] } });
  await a.agent.do(INTENT);
  assert.deepEqual(a.performed.map((p) => [p.verb, p.x, p.y]), [["click", 200, 80], ["press", -1, -1], ["press", 200, 80]]);
  const ios = agentWith({ pages: [cartPage], platform: "ios", script: { executor: [d("press", "e1", "Enter", "because", { x: -1, y: -1 }), d("done")] } });
  await ios.agent.do(INTENT);
  assert.deepEqual(ios.performed.map((p) => [p.verb, p.ref, p.x, p.y]), [["press", "e1", -1, -1]], "performed without a point, not refused for want of one");
});

test("an element action without a point, or with one outside the screenshot, is refused before perform: the next prompt asks for the point where the element is seen", async () => {
  const a = agentWith({ pages: [cartPage, page([])], script: { executor: [d("click", "e1", "", "because", { x: -1, y: -1 }), d("click", "e1", "", "because", { x: 1280, y: 10 }), d("click", "e1"), d("done")] } });
  await a.agent.do(INTENT);
  assert.equal(a.performed.length, 1);
  assert.match(a.calls[1]!.request.prompt, /^Last attempt failed: no point for e1 "Add to cart": answer x and y, the centre of the element where you see it in the screenshot \(1280 × 720 pixels\)$/m);
  assert.match(a.calls[2]!.request.prompt, /^Last attempt failed: point \(1280, 10\) is outside the screenshot for e1 "Add to cart": answer x and y, /m);
  assert.doesNotMatch(a.calls[3]!.request.prompt, /Last attempt failed/);
});

/** The fake engine behind a confirmation that refuses every point left of x = 100, the way a cookie banner over the left of the page would; `why` is what the refusal says is there. */
function bannerEngine(pages: Snapshot[], why = 'the topmost element there is div "We use cookies…"') {
  const fake = fakeEngine(pages);
  const engine: Engine = {
    ...fake.engine,
    async perform(decision, snapshot) {
      const element = snapshot.elements.find((e) => e.ref === decision.ref);
      if (element !== undefined && decision.x < 100) throw refusePoint(decision, element, why);
      return fake.engine.perform(decision, snapshot);
    },
  };
  return { ...fake, engine };
}

test("a refused point reaches the next prompt as the engine's one line; the next decision is planned on a fresh snapshot and screenshot and runs once it is confirmed", async () => {
  const banner = bannerEngine([cartPage, page([], "Cart: 1 item")]);
  const a = agentWith({ pages: [], engine: banner.engine, script: { executor: [d("click", "e1", "", "because", { x: 40, y: 12 }), d("click", "e1", "", "because", { x: 150, y: 12 }), d("done")] } });
  await a.agent.do(INTENT);
  assert.match(a.calls[1]!.request.prompt, /^Last attempt failed: point \(40, 12\) is not on e1 "Add to cart": the topmost element there is div "We use cookies…"$/m);
  assert.equal(banner.performed.length, 1, "only the confirmed click ran");
  assert.deepEqual(banner.edges, [1920, 1920, 1920, 1920, 1920, 1920], "a screenshot for every decision, taken twice to see it stand still");
  assert.deepEqual(a.data.t![KEY], recorded("Add to cart").t![KEY], "recorded as today");
});

test("a step whose budget runs out on refused points fails with the last refusal as its reason, an account value in it redacted like the report lines", async () => {
  const banner = bannerEngine([cartPage]);
  const a = agentWith({ pages: [], engine: banner.engine, stepBudget: 2, script: { executor: [d("click", "e1", "", "because", { x: 40, y: 12 }), d("click", "e1", "", "because", { x: 41, y: 12 })] } });
  await assert.rejects(a.agent.do(INTENT), /^Error: step budget of 2 exhausted at step 1 \("add the product to the cart"\); last error: point \(41, 12\) is not on e1 "Add to cart": the topmost element there is div "We use cookies…"$/);
  assert.equal(banner.performed.length, 0);
  // A refusal names what the page shows over the point, a signed-in account's email among it, and the error reaches Playwright's output and the CI logs.
  const signedIn = agentWith({ pages: [], engine: bannerEngine([cartPage], 'the topmost element there is div "Logged in as demo@shop.test"').engine, stepBudget: 1, script: { executor: [d("click", "e1", "", "because", { x: 40, y: 12 })] }, redact });
  await assert.rejects(signedIn.agent.do(INTENT), /^Error: step budget of 1 exhausted at step 1 \("add the product to the cart"\); last error: point \(40, 12\) is not on e1 "Add to cart": the topmost element there is div "Logged in as \[redacted\]"$/);
});

test("refusePoint gives the model's own point back, rounded, and what is there: a PointRefused", () => {
  const e = refusePoint({ x: 811.6, y: 440.2 }, el("e3", "button", "Add to cart"), 'the topmost element there is div "We use cookies…"');
  assert.ok(e instanceof PointRefused);
  assert.equal(e.message, 'point (812, 440) is not on e3 "Add to cart": the topmost element there is div "We use cookies…"');
});

test("reactionOf reads what a page did in answer from its snapshot before and after: another address, another screen, or nothing", () => {
  const before = page([el("e1", "button", "Add to cart"), el("e2", "textbox", "Coupon", { value: "" })], "Cart: 0 items");
  assert.equal(reactionOf(before, structuredClone(before)), "none");
  assert.equal(reactionOf(before, { ...before, url: "http://app/#contact" }), "address", "a fragment counts");
  assert.equal(reactionOf(before, { ...before, text: "Cart: 1 item" }), "screen");
  assert.equal(reactionOf(before, { ...before, title: "Cart" }), "screen");
  assert.equal(reactionOf(before, page([el("e1", "button", "Add to cart"), el("e2", "textbox", "Coupon", { value: "SAVE" })], "Cart: 0 items")), "screen", "a field's value is on screen");
  assert.equal(reactionOf(before, page([el("e5", "button", "Add to cart"), el("e6", "textbox", "Coupon", { value: "" })], "Cart: 0 items")), "none", "a ref is renumbered, which is no change");
  assert.equal(reactionOf(page([el("e1", "link", "Home", { href: "http://app/?visit=1" })]), page([el("e1", "link", "Home", { href: "http://app/?visit=2" })])), "none", "where a link leads is not on screen");
  assert.equal(reactionOf(before, { ...before, url: "http://app/cart", text: "Cart: 1 item" }), "address", "the address first");
});

test("the executor is told never to reach a step's goal another way when the control it names changed nothing", () => {
  assert.match(EXECUTOR_SYSTEM, /When the control a step names changed nothing on the page, do not reach the step's goal another way \(another control, a scroll to where it would have led, a navigate to its address\): answer blocked\./);
});

test("the executor is told what a disabled row asks of it: wait while the page works, never blocked and never another control, else what the page needs first", () => {
  assert.match(EXECUTOR_SYSTEM, /A row marked disabled cannot be acted on\. While the page is still working \(it says loading, generating or sending, it shows a spinner, or the control you need is disabled because of what you just did\), answer wait, again if it still is, never blocked and never another control\. Where the control is disabled because the page needs something first \(a field to fill, a box to tick\), do that\.$/);
});

test("an action on a disabled row never reaches the engine: the next prompt names the element, that it is disabled and the two ways out", async () => {
  const form = (enabled?: false) => page([el("e1", "textbox", "Email", { value: "" }), el("e2", "button", "Continue", enabled === undefined ? {} : { enabled })]);
  const a = agentWith({ pages: [form(false), form(), page([], "Thanks")], script: { executor: [d("click", "e2"), d("fill", "e1", "a@b.test"), d("click", "e2"), d("done")] } });
  await a.agent.do(INTENT);
  assert.deepEqual(a.performed.map((p) => [p.verb, p.ref]), [["fill", "e1"], ["click", "e2"]]);
  assert.match(a.calls[1]!.request.prompt, /^Last attempt failed: click "Continue" was not done: e2 is disabled\. Answer wait while the page is still working, or do first what the page needs before it enables it \(a field to fill, a box to tick\)$/m);
  assert.match(a.calls[1]!.request.prompt, /^e2 \| button \| Continue \| disabled$/m);
  assert.doesNotMatch(a.calls[2]!.request.prompt, /Last attempt failed/);
  // What the environment denies is denied, disabled or not: the step ends there, and no way round it is offered.
  const denied = agentWith({ pages: [form(false)], deny: ["continue"], script: { executor: [d("click", "e2")] } });
  await assert.rejects(denied.agent.do(INTENT), /^Error: blocked at step 1 [^\n]*click "Continue" matches deny pattern "continue"/);
  // A native app takes a press as a key, whatever the node it names: nothing is acted on that could be disabled.
  const ios = agentWith({ pages: [form(false)], platform: "ios", script: { executor: [d("press", "e2", "Enter"), d("done")] } });
  await ios.agent.do(INTENT);
  assert.equal(ios.performed.length, 1);
});

test("a control the step has clicked already, disabled on the page the click led to, is held back as done before it is called disabled: one click is what the step asked for", async () => {
  const a = agentWith({ pages: [page([el("e1", "button", "Next")], "Step 1"), page([el("e1", "button", "Next", { enabled: false })], "Step 2")], script: { executor: [d("click", "e1"), d("click", "e1"), d("click", "e1"), d("done")] } });
  await a.agent.do("click the Next button");
  assert.equal(a.performed.length, 1);
  assert.match(a.calls[2]!.request.prompt, /^Last attempt failed: click "Next" was held back: this step has done it already/m);
  assert.match(a.calls[3]!.request.prompt, /^Last attempt failed: click "Next" was not done: e1 is disabled\. /m);
});

/** An engine on a page that works by itself: each look at it is the next of `shown`, the last one from then on, and what is performed changes nothing. `looks` is when each was taken, `performed` how many were taken before each action. */
function workingEngine(shown: Snapshot[]) {
  const looks: number[] = [];
  const performed: number[] = [];
  const engine: Engine = {
    async snapshot() {
      looks.push(performance.now());
      return shown[Math.min(looks.length, shown.length) - 1] as Snapshot;
    },
    screenshot: async () => ({ png: SHOT, scale: 1 }),
    async perform(decision) {
      performed.push(looks.length);
      return { verb: decision.verb as Verb };
    },
    replay: () => Promise.reject(new Error("unused")),
  };
  return { engine, looks, performed };
}

test("a wait stays until the page has changed and come to rest: the model is asked again on the finished page, not at every step of its progress", async () => {
  const making = (text: string) => page([el("e1", "button", "Continue", { enabled: false })], text);
  const ready = page([el("e1", "button", "Continue")], "Your picture is ready");
  // The decision, then the looks of the wait: as it was, three steps of its progress, and the result, seen twice.
  const working = workingEngine([making("Making your picture"), making("Making your picture"), making("Making your picture: 20%"), making("Making your picture: 60%"), ready, ready]);
  const a = agentWith({ pages: [], engine: working.engine, waitTimeout: 600, script: { executor: [d("wait"), d("done")] } });
  await a.agent.do("wait for the picture");
  assert.equal(a.calls.length, 2);
  assert.match(a.calls[1]!.request.prompt, /^Last action: the address stayed and what is on screen changed$/m);
  assert.match(a.calls[1]!.request.prompt, /^Your picture is ready$/m);
  assert.equal(working.looks.length, 7, "one for the first decision, five for the wait, one for the decision after it");
  // A page that finished while the model was asked has changed already: it is at rest as soon as a second look says the same.
  const quick = workingEngine([making("Making your picture"), ready]);
  const b = agentWith({ pages: [], engine: quick.engine, waitTimeout: 600, script: { executor: [d("wait"), d("done")] } });
  await b.agent.do("wait for the picture");
  assert.equal(quick.looks.length, 4);
});

test("a wait on a page that never changes ends with its time, and the executor is told that nothing changed", async () => {
  const still = workingEngine([page([], "Making your picture")]);
  const a = agentWith({ pages: [], engine: still.engine, waitTimeout: 120, script: { executor: [d("wait"), d("blocked", "", "", "it never came")] } });
  const started = performance.now();
  await assert.rejects(a.agent.do(INTENT), /^Error: blocked at step 1 [^\n]*: it never came$/);
  assert.ok(performance.now() - started >= 118, "the whole of its time");
  assert.match(a.calls[1]!.request.prompt, /^Last action: nothing on the page changed$/m);
});

test("the waits of one step stay for so long together, each looking at the page less often than the one before; after that a wait is refused, and the executor is told to answer blocked", async () => {
  // A page that says something else each time it is looked at, for good: a result that never comes.
  const endless = workingEngine(Array.from({ length: 2_000 }, (_, i) => page([], `Making your picture, part ${i}`)));
  const a = agentWith({ pages: [], engine: endless.engine, waitTimeout: 600, workTimeout: 1_500, script: { executor: [d("wait"), d("wait"), d("wait"), d("wait"), d("blocked", "", "", "the picture never came")] } });
  await assert.rejects(a.agent.do(INTENT), /^Error: blocked at step 1 [^\n]*: the picture never came$/);
  assert.equal(endless.performed.length, 3, "600 ms, 600 ms and the 300 that are left");
  assert.match(a.calls[4]!.request.prompt, /^Last attempt failed: wait was not done: this step has waited for the page as long as it may\. Answer blocked, and say what the page is still doing$/m);
  // A sixtieth of the first wait's time between its looks, and twice as long with each wait after it. A slow machine makes a gap longer, never shorter.
  const gaps = endless.performed.map((from) => Math.min(...[1, 2].map((i) => (endless.looks[from + i] as number) - (endless.looks[from + i - 1] as number))));
  assert.ok((gaps[0] as number) >= 9 && (gaps[1] as number) >= 19 && (gaps[2] as number) >= 39, gaps.join(" ms, "));
});

test("only the time a wait stays for is handed to the test's clock, with the most it may take", async () => {
  const lifted: number[] = [];
  const waiting: AgentOptions["waiting"] = (ms, work) => {
    lifted.push(ms);
    return work();
  };
  const a = agentWith({ pages: [cartPage, page([], "Cart: 1 item"), page([], "Cart: 1 item, saved")], waitTimeout: 60, workTimeout: 90, waiting, script: { executor: [d("click", "e1"), d("wait"), d("done")] } });
  await a.agent.do(INTENT);
  assert.deepEqual(lifted, [60]);
  // Replayed, a recorded wait is the engine's own alone: no look at the page, and nothing to lift the clock for.
  const recordedWait = { t: { [KEY]: { intent: INTENT, actions: [{ verb: "wait" } as Action] } } };
  let looked = 0;
  const replayed = agentWith({ pages: [], engine: { ...fakeEngine([cartPage]).engine, async snapshot() { looked++; return cartPage; } }, data: recordedWait, waiting });
  await replayed.agent.do(INTENT);
  assert.deepEqual([lifted, looked], [[60], 0]);
});

test("the executor is told what a wait does", () => {
  assert.match(EXECUTOR_SYSTEM, /\| wait \(the page is still working: you are asked again once it has changed and come to rest, a minute at most\) \|/);
});

test("the executor is told that a step which names one control ends with the page's answer: a button the answer brings is the next step's (a Chat button clicked at the end of a step that said to click Create and chat, once the wait for the new character was over)", () => {
  assert.match(EXECUTOR_SYSTEM, / A step that names one control is done once that control was used and the page has answered: never go on to what the answer brings \(a button of the dialog that opened, a control of the next page\), however close its name is to this step's words\. That is the next step's\./);
});

const press = (name: string): Action => ({ verb: "click", targets: [{ kind: "text", value: name }], fingerprint: { tag: "button", text: name }, reaction: "screen" });

/** A wizard as a replay meets it. `asked` is what the engine is asked for, in order; every click is answered, but one on `dead`; the page's work ends while the engine waits for an element, or, where `gone` says so, the element never comes. */
function wizardEngine({ dead, gone = false }: { dead?: string; gone?: boolean } = {}) {
  const asked: string[] = [];
  let text = "One question left";
  const engine: Engine = {
    async snapshot() {
      asked.push("look");
      return page([], text);
    },
    screenshot: async () => ({ png: SHOT, scale: 1 }),
    perform: () => Promise.reject(new Error("unused")),
    async ready(action, ms) {
      asked.push(`ready ${action.fingerprint?.text}, ${ms} ms`);
      // Continue is the one the page's work brings; the others are there and enabled.
      if (action.fingerprint?.text !== "Continue") return;
      if (gone) throw new ReplayMiss(`no element named ${action.fingerprint?.text}`);
      text = "Your picture is ready";
    },
    async replay(action) {
      const name = action.fingerprint?.text;
      asked.push(name ?? action.verb);
      if (name !== undefined && name !== dead) text = `After ${name}`;
    },
  };
  return { engine, asked };
}

test("a replay gives the element of the first action after a recorded wait its time, in that step or in the next one, off the test's clock; every other action has the miss timeout as ever", async () => {
  const lifted: number[] = [];
  const waiting: AgentOptions["waiting"] = (ms, work) => {
    lifted.push(ms);
    return work();
  };
  const within = wizardEngine();
  const a = agentWith({ pages: [], engine: within.engine, waiting, data: { t: { [KEY]: { intent: INTENT, actions: [press("Next"), { verb: "wait" }, { verb: "scroll", value: "down" }, press("Continue"), press("Save")] } } } });
  await a.agent.do(INTENT);
  assert.deepEqual(within.asked, ["ready Next, 0 ms", "look", "Next", "look", "wait", "scroll", "ready Continue, 180000 ms", "look", "Continue", "look", "ready Save, 0 ms", "look", "Save", "look"], "the page is read for the click's answer once the element has had its time");
  assert.deepEqual(lifted, [180_000]);
  // The executor waits at the end of the step that started the work as often as at the start of the next.
  const across = wizardEngine();
  const NEXT = "click Continue";
  const b = agentWith({ pages: [], engine: across.engine, workTimeout: 90, data: { t: { [KEY]: { intent: INTENT, actions: [press("Next"), { verb: "wait" }] }, [stepKey(1, NEXT)]: { intent: NEXT, actions: [press("Continue")] } } } });
  await b.agent.do(INTENT);
  await b.agent.do(NEXT);
  assert.deepEqual(across.asked.slice(4), ["wait", "ready Continue, 90 ms", "look", "Continue", "look"]);
  // An engine that cannot wait for an element (a native app's) is not asked, and the clock is left alone.
  const plain = wizardEngine();
  delete plain.engine.ready;
  await agentWith({ pages: [], engine: plain.engine, waiting, data: { t: { [KEY]: { intent: INTENT, actions: [{ verb: "wait" }, press("Continue")] } } } }).agent.do(INTENT);
  assert.deepEqual([plain.asked, lifted], [["wait", "look", "Continue", "look"], [180_000]]);
});

/** A wizard's last page, whose Create button is disabled until the picture is made. `enabledAfter`: how long a wait for Create must be for the page to enable it within it. */
function lastPage(enabledAfter: number) {
  const asked: string[] = [];
  let [text, enabled] = ["Making your picture", false];
  const engine: Engine = {
    snapshot: async () => page([], text),
    screenshot: async () => ({ png: SHOT, scale: 1 }),
    perform: () => Promise.reject(new Error("unused")),
    async ready(action, ms) {
      const name = action.fingerprint?.text;
      asked.push(`ready ${name}, ${ms} ms`);
      if (name !== "Create") return;
      if (ms >= enabledAfter) enabled = true;
      return enabled;
    },
    async replay(action) {
      const name = action.fingerprint?.text;
      asked.push(String(name));
      if (name === "Create" && !enabled) throw Object.assign(new Error("locator.click: Timeout 10000ms exceeded. element is not enabled\nCall log:\n  - element is not enabled"), { name: "TimeoutError" });
      text = `After ${name}`;
    },
  };
  return { engine, asked };
}

test("a replay gives an element that is there and disabled the time a page that works has, off the test's clock, with no recorded wait before it; one that stays disabled is left to the action, which says so", async () => {
  // A wizard's last page: its Create button is disabled until the picture is made. The walk clicked it enabled, a model's seconds
  // later; a replay clicked at once, the driver waited its ten seconds, and the run ended on "element is not enabled".
  const lifted: number[] = [];
  const waiting: AgentOptions["waiting"] = (ms, work) => {
    lifted.push(ms);
    return work();
  };
  const data = () => ({ t: { [KEY]: { intent: INTENT, actions: [press("Next"), press("Create")] } } });
  const made = lastPage(60_000);
  await agentWith({ pages: [], engine: made.engine, waiting, missTimeout: 50, data: data() }).agent.do(INTENT);
  assert.deepEqual(made.asked, ["ready Next, 50 ms", "Next", "ready Create, 50 ms", "ready Create, 180000 ms", "Create"], "an enabled one is asked of once and waits for nothing");
  assert.deepEqual(lifted, [180_000], "the test's clock is lifted for the disabled one alone");
  const never = lastPage(Infinity);
  await assert.rejects(agentWith({ pages: [], engine: never.engine, missTimeout: 50, data: data() }).agent.do(INTENT), (e: Error) => e.name === "TimeoutError" && e.message.includes("locator.click: Timeout 10000ms exceeded. element is not enabled"));
  assert.deepEqual(never.asked.slice(2), ["ready Create, 50 ms", "ready Create, 180000 ms", "Create"]);
});

test("a wait the executor planned gives the next step's replay the same time", async () => {
  const NEXT = "click Continue";
  const pages = [cartPage, page([], "Making your picture"), page([el("e1", "button", "Continue")], "Making your picture"), page([], "Done")];
  const fake = fakeEngine(pages);
  const ready: string[] = [];
  fake.engine.ready = async (action) => void ready.push(String(action.fingerprint?.text));
  const a = agentWith({ pages: [], engine: fake.engine, waitTimeout: 0, data: { t: { [stepKey(1, NEXT)]: { intent: NEXT, actions: [press("Continue")] } } }, script: { executor: [d("click", "e1"), d("wait"), d("done")] } });
  await a.agent.do(INTENT);
  await a.agent.do(NEXT);
  assert.deepEqual(ready, ["Continue"]);
});

test("a click that does nothing after a recorded wait fails its step, though the page's work ended while its element was waited for", async () => {
  const wizard = wizardEngine({ dead: "Continue" });
  const { agent } = agentWith({ pages: [], engine: wizard.engine, data: { t: { [KEY]: { intent: INTENT, actions: [press("Next"), { verb: "wait" }, press("Continue")] } } } });
  await assert.rejects(agent.do(INTENT), /^Error: behavior changed at step 1 \("add the product to the cart"\): click text "Continue" changed nothing on the page; when recorded it changed what is on screen$/);
});

test("an element that has not come when its time after a recorded wait is up is a miss like any other", async () => {
  const wizard = wizardEngine({ gone: true });
  const { agent } = agentWith({ pages: [], engine: wizard.engine, explore: false, data: { t: { [KEY]: { intent: INTENT, actions: [press("Next"), { verb: "wait" }, press("Continue")] } } } });
  await assert.rejects(agent.do(INTENT), /^Error: recording stale at step 1 \("add the product to the cart"\): action 3 click text "Continue" did not match \(no element named Continue\); /);
  assert.equal(wizard.asked.at(-1), "ready Continue, 180000 ms", "nothing was clicked");
});

test("an assert that follows a recorded wait gives its evidence the time a page that works has, off the test's clock: the run that recorded it had stayed until the result was there", async () => {
  const lifted: number[] = [];
  const waiting: AgentOptions["waiting"] = (ms, work) => {
    lifted.push(ms);
    return work();
  };
  const READY = "the picture is ready";
  const evidence = { [stepKey(1, READY)]: { claim: READY, evidence: "Your picture is ready" } };
  const shown = [...Array.from({ length: 5 }, () => page([], "Making your picture")), page([], "Your picture is ready")];
  const step = (...actions: Action[]) => ({ t: { [KEY]: { intent: INTENT, actions }, ...evidence } });
  const still = () => ({ ...workingEngine(shown).engine, replay: async () => undefined });
  const a = agentWith({ pages: [], engine: still(), waiting, data: step({ verb: "wait" }) });
  await a.agent.do(INTENT);
  await a.agent.assert(READY);
  assert.deepEqual([a.calls.length, lifted.length, Math.round((lifted[0] ?? 0) / 1000)], [0, 1, 180]);
  // Without the wait the evidence has the miss timeout, 0 here: the verifier is asked at once.
  const b = agentWith({ pages: [], engine: still(), waiting, data: step({ verb: "scroll", value: "down" }), script: { executor: [{ holds: false, evidence: "", reasoning: "it is still being made" }] } });
  await b.agent.do(INTENT);
  await assert.rejects(b.agent.assert(READY), /^Error: behavior changed at step 2 /);
  assert.deepEqual([b.calls.length, lifted.length], [1, 1]);
});

test("with replay off a step whose recording ended in a wait is not done before the executor has been asked again: what comes next meets the page the recording left", async () => {
  const NEXT = page([], "Making your picture");
  const data = { t: { [KEY]: { intent: INTENT, actions: [press("Add to cart"), { verb: "wait" } as Action] } } };
  const waits = agentWith({ pages: [cartPage, NEXT, page([], "Your picture is ready")], replay: false, waitTimeout: 0, data: structuredClone(data), script: { executor: [d("click", "e1"), d("wait"), d("click", "e1")] } });
  await waits.agent.do(INTENT);
  assert.deepEqual([waits.performed.map((p) => p.verb), waits.calls.length, waits.data], [["click", "wait"], 2, data], "the wait repeats the recording, and nobody is asked for more");
  const quick = agentWith({ pages: [cartPage, page([], "Your picture is ready")], replay: false, data: structuredClone(data), script: { executor: [d("click", "e1"), d("done")] } });
  await quick.agent.do(INTENT);
  assert.deepEqual([quick.calls.length, quick.data], [2, data], "a page that is done needs no wait, and the recording stays");
});

test("a cached run fails the step where a recorded action no longer gets its reaction: no model is asked, the memory keeps a note and the recording stays", async () => {
  const { memory, entries } = fakeMemory();
  const dead = agentWith({ pages: [cartPage, cartPage], data: recorded("Add to cart"), memory, explore: false });
  await assert.rejects(dead.agent.do(INTENT), /^Error: behavior changed at step 1 \("add the product to the cart"\): click text "Add to cart" changed nothing on the page; when recorded it changed what is on screen$/);
  assert.equal(dead.calls.length, 0);
  assert.equal(dead.replayed.length, 1);
  assert.deepEqual(entries, [{ kind: "heals", title: "behavior-changed at step 1 of t", body: 'add the product to the cart\nclick text "Add to cart" changed nothing on the page; when recorded it changed what is on screen' }]);
  assert.deepEqual(dead.data, recorded("Add to cart"));
  const link = agentWith({ pages: [cartPage, cartPage], data: recorded("Add to cart", "address") });
  await assert.rejects(link.agent.do(INTENT), /changed nothing on the page; when recorded it changed the page's address$/);
  const checkout: Action = { verb: "click", targets: [{ kind: "text", value: "Checkout" }], fingerprint: { tag: "button", text: "Checkout" }, reaction: "screen" };
  const two = { t: { [KEY]: { intent: INTENT, actions: [...(recorded("Add to cart").t![KEY] as DoEntry).actions, checkout] } } };
  const stopped = agentWith({ pages: [cartPage, cartPage, page([], "Paid")], data: two });
  await assert.rejects(stopped.agent.do(INTENT), /^Error: behavior changed at step 1 /);
  assert.equal(stopped.replayed.length, 1, "nothing more is done in the step");
});

test("with replay off an action that repeats its recording and gets no reaction ends the step before the next model call", async () => {
  const a = agentWith({ pages: [cartPage, cartPage], data: recorded("Add to cart"), replay: false, script: { executor: [d("click", "e1"), d("done")] } });
  await assert.rejects(a.agent.do(INTENT), /^Error: behavior changed at step 1 \("add the product to the cart"\): click text "Add to cart" changed nothing on the page; when recorded it changed what is on screen$/);
  assert.equal(a.calls.length, 1, "the executor is not asked again, and no reviewer is");
  assert.equal(a.performed.length, 1);
  assert.deepEqual(a.data, recorded("Add to cart"));
});

test("a reaction that comes late is waited for within the miss timeout, and an action recorded as none costs no read of the page", async () => {
  let snapshots = 0;
  let replayedAt = Infinity;
  const late: Engine = {
    async snapshot() { return ++snapshots - replayedAt > 2 ? page([], "Cart: 1 item") : cartPage; },
    screenshot: async () => ({ png: SHOT, scale: 1 }),
    perform: () => Promise.reject(new Error("unused")),
    async replay() { replayedAt = snapshots; },
  };
  const waited = agentWith({ pages: [], engine: late, data: recorded("Add to cart"), missTimeout: 2_000 });
  await waited.agent.do(INTENT);
  assert.equal(snapshots, 4, "one read before the click, then one every 100 ms until the page changed");
  snapshots = 0;
  replayedAt = Infinity;
  const quiet = agentWith({ pages: [], engine: late, data: recorded("Add to cart", "none"), missTimeout: 2_000 });
  await quiet.agent.do(INTENT);
  assert.equal(snapshots, 0);
});

/** A page whose click asks for something: its request is unanswered for `looks` looks at the page (for good without a number), and the answer is shown at the next one where the page `shows` it. */
function askingEngine(looks = Infinity, shows = true) {
  let since: number | undefined;
  const click = async (): Promise<Action> => {
    since = 0;
    return press("Add to cart");
  };
  const engine: Engine = {
    async snapshot() {
      if (since === undefined) return cartPage;
      return ++since > looks && shows ? page([], "Cart: 1 item") : cartPage;
    },
    screenshot: async () => ({ png: SHOT, scale: 1 }),
    perform: click,
    replay: async () => void (await click()),
    pending: async () => since !== undefined && since <= looks,
  };
  return engine;
}

test("an answer the page is still waiting for is waited for past the miss timeout, and only that time is taken off the test's clock", async () => {
  const lifted: number[] = [];
  const waiting: AgentOptions["waiting"] = (ms, work) => {
    lifted.push(ms);
    return work();
  };
  // The miss timeout is 0 here: without the request the first look would be the last.
  const replayed = agentWith({ pages: [], engine: askingEngine(3), data: recorded("Add to cart"), waiting });
  await replayed.agent.do(INTENT);
  assert.deepEqual(lifted, [180_000]);
  const planned = agentWith({ pages: [], engine: askingEngine(3), waiting, script: { executor: [d("click", "e1"), d("done")] } });
  await planned.agent.do(INTENT);
  assert.match(planned.calls[1]!.request.prompt, /^Last action: the address stayed and what is on screen changed\. Gone from it: button "Add to cart", link "Checkout"\. New on it: the words "Cart: 1 item"\.$/m);
  assert.deepEqual(planned.data, recorded("Add to cart"), "the reaction is recorded");
  lifted.length = 0;
  await agentWith({ pages: [], engine: askingEngine(2), data: recorded("Add to cart"), missTimeout: 5_000, waiting }).agent.do(INTENT);
  assert.deepEqual(lifted, [], "an answer within the miss timeout is the test's own time");
});

test("a page whose answer came and changed nothing has a moment to show it, and then the action changed nothing; an answer that never comes is waited for as long as a page that works may take", async () => {
  const silent = agentWith({ pages: [], engine: askingEngine(2, false), data: recorded("Add to cart") });
  const started = performance.now();
  await assert.rejects(silent.agent.do(INTENT), /click text "Add to cart" changed nothing on the page; when recorded it changed what is on screen$/);
  const took = performance.now() - started;
  assert.ok(took >= 500 && took < 5_000, `${took} ms`);
  const lost = agentWith({ pages: [], engine: askingEngine(), data: recorded("Add to cart"), workTimeout: 700 });
  const from = performance.now();
  await assert.rejects(lost.agent.do(INTENT), /click text "Add to cart" changed nothing on the page; when recorded it changed what is on screen$/);
  assert.ok(performance.now() - from >= 698, "the whole of its time");
});

test("only whether the page answered is checked: another kind of reaction passes, and one where none was recorded leaves the recording as it is", async () => {
  const moved = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: recorded("Add to cart", "address") });
  await moved.agent.do(INTENT);
  assert.deepEqual(moved.data, recorded("Add to cart", "address"));
  const now = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: recorded("Add to cart", "none") });
  await now.agent.do(INTENT);
  assert.deepEqual(now.data, recorded("Add to cart", "none"));
  assert.deepEqual(now.reports, []);
});

test("a first recording keeps each action's reaction, a scroll has none, and a heal keeps what its run saw", async () => {
  const kind = async (after: Snapshot) => {
    const a = agentWith({ pages: [cartPage, after], script: { executor: [d("click", "e1"), d("done")] } });
    await a.agent.do(INTENT);
    return (a.data.t![KEY] as DoEntry).actions[0]!.reaction;
  };
  assert.equal(await kind(page([], "Cart: 1 item")), "screen");
  assert.equal(await kind({ ...cartPage, url: "http://app/cart" }), "address");
  assert.equal(await kind(cartPage), "none");
  const scrolled = agentWith({ pages: [cartPage, cartPage, page([], "Cart: 1 item")], script: { executor: [d("scroll", "", "down"), d("click", "e1"), d("done")] } });
  await scrolled.agent.do(INTENT);
  assert.deepEqual((scrolled.data.t![KEY] as DoEntry).actions.map((x) => [x.verb, x.reaction]), [["scroll", undefined], ["click", "screen"]]);
  const healed = agentWith({ pages: [page([el("e1", "button", "Add to basket")]), page([], "Basket: 1 item")], data: recorded("Add to cart"), script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "renamed" }] } });
  await healed.agent.do(INTENT);
  assert.deepEqual((healed.data.t![KEY] as DoEntry).actions, [{ verb: "click", targets: [{ kind: "text", value: "Add to basket" }], fingerprint: { tag: "button", text: "Add to basket" }, reaction: "screen" }]);
});

test("a recording without reactions is filled in by the first run in which its step passes, cached or agentic, and the run says so once", async () => {
  const cached = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: recorded("Add to cart", null) });
  await cached.agent.do(INTENT);
  assert.deepEqual(cached.data, recorded("Add to cart"));
  assert.deepEqual(cached.reports, ['omniqa: recorded the reactions of step 1 ("add the product to the cart")']);
  assert.equal(cached.calls.length, 0);
  const quiet = agentWith({ pages: [cartPage, cartPage], data: recorded("Add to cart", null) });
  await quiet.agent.do(INTENT);
  assert.deepEqual(quiet.data, recorded("Add to cart", "none"), "what the product did on that run is the baseline");
  const agentic = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: recorded("Add to cart", null), replay: false, script: { executor: [d("click", "e1"), d("done")] } });
  await agentic.agent.do(INTENT);
  assert.deepEqual(agentic.data, recorded("Add to cart"));
  assert.deepEqual(agentic.reports, ['omniqa: recorded the reactions of step 1 ("add the product to the cart")', 'omniqa: planned step 1 ("add the product to the cart"): 1 model call']);
  const again = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: structuredClone(cached.data) });
  await again.agent.do(INTENT);
  assert.deepEqual(again.reports, [], "written once");
});

/**
 * A run of the test on a recording on disk, the steps given or the file an earlier run left: on the desktop, the default project, or on
 * the project named. A model nobody scripted an answer for fails the step.
 */
async function onDisk(left: Record<string, StoredEntry> | string, o: Partial<AgentOptions> & { pages: Snapshot[]; script?: Partial<Record<Role, unknown[]>> }) {
  const { pages, script, ...options } = o;
  const file = typeof left === "string" ? left : join(await mkdtemp(join(tmpdir(), "omniqa-disk-")), "shop.json");
  if (typeof left !== "string") await writeFile(file, JSON.stringify({ t: left }));
  const { engine, performed, replayed } = fakeEngine(pages);
  const { models, calls } = fakeModels(script ?? {});
  const { memory, entries } = fakeMemory();
  const reports: string[] = [];
  const project = options.project ?? "desktop";
  const store = await openRecording(file, { project, defaultProject: "desktop" });
  const agent = createAgent({ engine, models, store, title: "t", environment: "staging", explore: true, project, missTimeout: 0, settleTimeout: 0, memory, report: (m) => reports.push(m), ...options });
  return { agent, file, performed, replayed, roles: () => calls.map((c) => c.role), prompt: (i: number) => calls[i]!.request.prompt, entries, reports, steps: async () => (JSON.parse(await readFile(file, "utf8")) as Recording).t };
}

/** Such a run on the phone, the second project, on the recording the desktop left: its first run there unless `firstRun` says otherwise. */
const onPhone = (steps: Record<string, StoredEntry> | string, o: Partial<AgentOptions> & { pages: Snapshot[]; script?: Partial<Record<Role, unknown[]>> }) => onDisk(steps, { project: "mobile", firstRun: true, ...o });

const ABOUT = "open the About page";
const ABOUT_KEY = stepKey(0, ABOUT);
/** The desktop's walk: the link is on the page. A phone hides it behind its menu. */
const desktopAbout = { [ABOUT_KEY]: { intent: ABOUT, actions: [press("About")] } };
const phoneAbout = { [ABOUT_KEY]: { ...desktopAbout[ABOUT_KEY]!, projects: { mobile: [press("Menu"), press("About")] } } };
const behindMenu = () => [page([el("e1", "button", "Menu")], "Shop"), page([el("e1", "button", "Menu"), el("e2", "link", "About")], "Shop"), page([], "About us")];

test("a test's first run on a device records its own actions for a step the default project's do not fit: it is planned there with the default's as the reference, no reviewer is asked whether the product changed, and later runs replay it", async () => {
  // Held to the desktop's walk, the first run on a phone had the heal reviewer say "unsure" of seven cases whose product had not changed: the phone had never been walked.
  const first = await onPhone(desktopAbout, { pages: behindMenu(), tier: "prod", environment: "live", script: { executor: [d("click", "e1"), d("click", "e2"), d("done")] } });
  await first.agent.do(ABOUT);
  assert.deepEqual(first.roles(), ["executor", "executor", "executor"]);
  assert.match(first.prompt(0), /\nHow this step was done when it was recorded [^\n]*:\n1\. click text "About"\nActions taken so far in this step:\nnone\nPage: /);
  assert.deepEqual(await first.steps(), phoneAbout, "a layer of its own, and the desktop's actions as they were");
  assert.deepEqual(first.reports, [
    'omniqa: recorded step 1 ("open the About page") on mobile: its own actions, the default project\'s did not fit (replay missed action 1: no element named About): 3 model calls',
    'omniqa: explored on production (live): step 1 "open the About page"',
  ]);
  assert.deepEqual(first.entries, [], "nothing healed, so there is nothing to remember");
  const later = await onPhone(phoneAbout, { pages: behindMenu(), firstRun: false });
  await later.agent.do(ABOUT);
  assert.deepEqual([later.roles(), later.reports], [[], []]);
  // An ordinary run is no first run: there the desktop's actions had fitted the phone, and what misses now is for the reviewer.
  const ordinary = await onPhone(desktopAbout, { pages: behindMenu(), firstRun: false, script: { executor: [d("click", "e1"), d("click", "e2"), d("done")], reviewer: [{ verdict: "unsure", reasoning: "a menu came in between" }] } });
  await assert.rejects(ordinary.agent.do(ABOUT), /^Error: needs human review at step 1 \("open the About page"\) on mobile: a menu came in between$/);
  // And so it is on a first run for a step the device has recorded itself.
  const own = { [ABOUT_KEY]: { ...desktopAbout[ABOUT_KEY]!, projects: { mobile: [press("More"), press("About")] } } };
  const held = await onPhone(own, { pages: behindMenu(), script: { executor: [d("click", "e1"), d("click", "e2"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "the menu has a new name" }] } });
  await held.agent.do(ABOUT);
  assert.deepEqual(held.roles(), ["executor", "executor", "executor", "reviewer"]);
});

test("a device's first run goes on from the default project's actions that did replay, and writes nothing for a step they all fit", async () => {
  const BUY = "add the product to the cart and check out";
  const both = { [stepKey(0, BUY)]: { intent: BUY, actions: [press("Add to cart"), press("Checkout")] } };
  const part = await onPhone(both, { pages: [cartPage, page([el("e1", "button", "Go to checkout")], "Cart: 1 item"), page([], "Pay")], script: { executor: [d("click", "e1"), d("done")] } });
  await part.agent.do(BUY);
  assert.match(part.prompt(0), /\n1\. click text "Add to cart" \| done already\n2\. click text "Checkout"\nActions taken so far in this step:\n1\. click text "Add to cart"\n/);
  assert.deepEqual([part.replayed.length, part.performed.length], [2, 1], "the first is not done again");
  assert.deepEqual(await part.steps(), { [stepKey(0, BUY)]: { ...both[stepKey(0, BUY)]!, projects: { mobile: [press("Add to cart"), press("Go to checkout")] } } });
  const all = await onPhone(both, { pages: [cartPage, page([el("e1", "button", "Checkout")], "Cart: 1 item"), page([], "Pay")] });
  await all.agent.do(BUY);
  assert.deepEqual([all.roles(), all.reports, await all.steps()], [[], [], both]);
});

test("after a recorded wait the element of a borrowed action has the miss timeout: what a phone keeps behind its menu never comes, and its step is planned as soon as any other that does not fit; on the device that recorded the wait the element has the three minutes", async () => {
  // A phone's first run stood for three minutes before the link in its closed menu: the desktop had waited for the page there.
  const data = { t: { [KEY]: { intent: INTENT, actions: [press("Add to cart"), { verb: "wait" } as Action] }, [stepKey(1, ABOUT)]: { intent: ABOUT, actions: [press("About")] } } };
  /** The step after the wait on a first run, on the device that recorded it (`owns`) or on another: its link is there after `comes` ms. How many seconds the step took, and who was asked. */
  const next = (owns: boolean, comes: number, pages: Snapshot[]) => onClock(async () => {
    const { engine } = fakeEngine([cartPage, page([], "Making your picture"), ...pages]);
    engine.ready = async (action, ms) => {
      if (action.fingerprint?.text !== "About") return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(ms, comes)));
      if (ms < comes) throw new ReplayMiss(`no element named ${action.fingerprint?.text}`);
    };
    const a = agentWith({ pages: [], engine, firstRun: true, owns, missTimeout: 5_000, data: structuredClone(data), script: { executor: [d("click", "e1"), d("click", "e2"), d("done")] } });
    await a.agent.do(INTENT);
    const from = Date.now();
    await a.agent.do(ABOUT);
    return [Math.floor((Date.now() - from) / 1000), a.calls.map((c) => c.role)];
  });
  assert.deepEqual(await next(false, Infinity, behindMenu()), [5, ["executor", "executor", "executor"]]);
  assert.deepEqual(await next(true, 100_000, [page([el("e1", "link", "About")], "Shop"), page([], "About us")]), [100, []]);
});

const STOCK = "show the widgets in stock";
const stockPage = page([el("e1", "button", "In stock"), el("e2", "button", "Apply")], "40 widgets");
/** The desktop's list is filtered at the click. A phone's waits for its Apply. */
const desktopStock = { [stepKey(0, STOCK)]: { intent: STOCK, actions: [press("In stock")] } };

test("an action of the default project's that gets no answer on a device's first run does not fit there: the executor goes on from it, told that it changed nothing, and the device's recording keeps what it did", async () => {
  const phone = await onPhone(desktopStock, { pages: [stockPage, stockPage, page([], "7 widgets")], script: { executor: [d("click", "e2"), d("done")] } });
  await phone.agent.do(STOCK);
  assert.match(phone.prompt(0), /\n1\. click text "In stock" \| done already\nActions taken so far in this step:\n1\. click text "In stock"\nLast action: nothing on the page changed\n/);
  const own = { [stepKey(0, STOCK)]: { ...desktopStock[stepKey(0, STOCK)]!, projects: { mobile: [{ ...press("In stock"), reaction: "none" as const }, press("Apply")] } } };
  assert.deepEqual(await phone.steps(), own);
  assert.deepEqual(phone.reports, ['omniqa: recorded step 1 ("show the widgets in stock") on mobile: its own actions, the default project\'s did not fit (replay missed action 1: click text "In stock" changed nothing on the page; when recorded it changed what is on screen): 2 model calls']);
  assert.deepEqual(phone.entries, []);
  const later = await onPhone(own, { pages: [stockPage, stockPage, page([], "7 widgets")], firstRun: false });
  await later.agent.do(STOCK);
  assert.deepEqual(later.roles(), []);
});

test("an action of the default project's that finds its element on a device's first run and cannot be done on it does not fit there either: a phone's closed menu may lie beside the screen, its links in the page", async () => {
  const aside = fakeEngine(behindMenu());
  const engine: Engine = { ...aside.engine, replay: () => Promise.reject(new Error("locator.click: Timeout 10000ms exceeded.\nCall log:\n  - element is outside of the viewport")) };
  const phone = await onPhone(desktopAbout, { pages: [], engine, script: { executor: [d("click", "e1"), d("click", "e2"), d("done")] } });
  await phone.agent.do(ABOUT);
  assert.deepEqual(await phone.steps(), phoneAbout);
  assert.match(phone.reports[0]!, /\(replay missed action 1: locator\.click: Timeout 10000ms exceeded\.\): 3 model calls$/);
  const ordinary = await onPhone(desktopAbout, { pages: [], engine, firstRun: false });
  await assert.rejects(ordinary.agent.do(ABOUT), /^Error: not done at step 1 \("open the About page"\) on mobile: recorded action 1 click text "About": locator\.click: Timeout 10000ms exceeded\./);
});

test("a step that cannot be done on a device fails its first run there with what the device showed and why the default project's actions did not fit, and nothing is written", async () => {
  const hidden = await onPhone(desktopAbout, { pages: behindMenu(), script: { executor: [d("blocked", "", "", "the page has no link to About")] } });
  await assert.rejects(hidden.agent.do(ABOUT), /^Error: blocked at step 1 \("open the About page"\) on mobile: the page has no link to About; the default project's actions did not fit \(replay missed action 1: no element named About\)$/);
  assert.deepEqual([await hidden.steps(), hidden.reports, hidden.entries], [desktopAbout, [], []]);
  const dead = await onPhone(desktopStock, { pages: [stockPage], stepBudget: 1, script: { executor: [d("click", "e9")] } });
  await assert.rejects(dead.agent.do(STOCK), /^Error: step budget of 1 exhausted at step 1 \("show the widgets in stock"\) on mobile; last error: ref "e9" is not in the table; the default project's actions did not fit \(replay missed action 1: click text "In stock" changed nothing on the page; when recorded it changed what is on screen\)$/);
});

/** An answer that does not come: the step that waits for it still runs whenever a test looks. */
const NEVER = new Promise<never>(() => undefined);

/** What the agent says on the phone while its step is still planned: the first click was refused, and the model has not answered again. */
async function whilePlanned(firstRun: boolean): Promise<string | undefined> {
  const { engine } = bannerEngine(behindMenu(), 'the topmost element there is div "Logged in as demo@shop.test"');
  const phone = await onPhone(desktopAbout, { pages: [], engine, firstRun, redact, script: { executor: [d("click", "e1", "", "because", { x: 40, y: 12 }), NEVER] } });
  void phone.agent.do(ABOUT);
  while (phone.roles().length < 2) await sleep(1);
  return phone.agent.running();
}

test("while a step runs the agent says which and on which device, how many model calls into it, the executor's last error and why the default project's actions did not fit, as the step's own failure does: what a test whose time is up there says", async () => {
  const at = 'step 1 ("open the About page") on mobile, 2 model calls into it; last error: point (40, 12) is not on e1 "Menu": the topmost element there is div "Logged in as [redacted]"';
  assert.equal(await whilePlanned(true), `${at}; the default project's actions did not fit (replay missed action 1: no element named About)`);
  assert.equal(await whilePlanned(false), at, "an ordinary run's step is held to that recording, and its failure speaks of no other device either");
});

test("of a step that runs the agent says its own calls and errors alone, from its first moment, and of an assert which one it is and its calls; before, between and after the steps no step runs", async () => {
  /** What the agent says while its second step runs. Its first took three calls and had an error on the way. */
  const second = async (run: (agent: Agent) => Promise<void>): Promise<string | undefined> => {
    let stuck = false;
    const { engine } = bannerEngine([cartPage, page([], "Cart: 1 item")]);
    const script = { executor: [d("click", "e1", "", "because", { x: 40, y: 12 }), d("click", "e1", "", "because", { x: 150, y: 12 }), d("done"), NEVER] };
    const { agent } = agentWith({ pages: [], engine: { ...engine, kinds: () => (stuck ? NEVER : Promise.resolve({ counts: {} })) }, script });
    assert.equal(agent.running(), undefined);
    await agent.do(INTENT);
    assert.equal(agent.running(), undefined);
    stuck = true;
    void run(agent);
    await sleep(1);
    return agent.running();
  };
  assert.equal(await second((agent) => agent.do("open the checkout")), 'step 2 ("open the checkout"), 0 model calls into it', "the page is still counted, and nobody was asked yet");
  assert.equal(await second((agent) => agent.assert(CLAIM)), 'step 2 ("the cart shows one item"), 1 model call into it');
  const failing = agentWith({ pages: [cartPage], script: { executor: [d("blocked"), { holds: false, evidence: "", reasoning: "the cart is empty" }] } });
  await assert.rejects(failing.agent.do(INTENT));
  assert.equal(failing.agent.running(), undefined);
  await assert.rejects(failing.agent.assert(CLAIM));
  assert.equal(failing.agent.running(), undefined);
});

test("a run that may ask no model can say of which step the question was and what its replay had missed: the step and its device, and no count of its calls, since the one that is refused was never made", async () => {
  const planned = agentWith({ pages: [cartPage], script: { executor: [NEVER] } });
  assert.equal(planned.agent.asking(), undefined, "no step runs yet");
  void planned.agent.do(INTENT);
  while (planned.calls.length < 1) await sleep(1);
  assert.equal(planned.agent.asking(), 'step 1 ("add the product to the cart")', "a step that is planned missed nothing");
  // A recording whose button the page no longer has: that is why a model is asked.
  const live = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], script: { executor: [d("click", "e1"), d("done")] } });
  await live.agent.do(INTENT);
  const renamed = agentWith({ pages: [page([el("e1", "button", "Add to basket")])], data: structuredClone(live.data), script: { executor: [NEVER] } });
  void renamed.agent.do(INTENT);
  while (renamed.calls.length < 1) await sleep(1);
  assert.match(renamed.agent.asking() ?? "", /^step 1 \("add the product to the cart"\): replay missed action 1: \S/);
  // The same of a device that was given the default project's actions.
  const phone = await onPhone(desktopAbout, { pages: behindMenu(), script: { executor: [NEVER] } });
  void phone.agent.do(ABOUT);
  while (phone.roles().length < 1) await sleep(1);
  assert.equal(phone.agent.asking(), 'step 1 ("open the About page") on mobile: replay missed action 1: no element named About');
});

test("with replay off a device's first run plans the step as ever: a plan that repeats the default project's actions, each answered, writes nothing; one that differs, or whose action the page does not answer, is the device's own recording", async () => {
  const same = await onPhone(desktopAbout, { pages: [page([el("e1", "link", "About")], "Shop"), page([], "About us")], replay: false, script: { executor: [d("click", "e1")] } });
  await same.agent.do(ABOUT);
  assert.deepEqual([same.reports, await same.steps()], [['omniqa: planned step 1 ("open the About page") on mobile: 1 model call'], desktopAbout]);
  const other = await onPhone(desktopAbout, { pages: behindMenu(), replay: false, script: { executor: [d("click", "e1"), d("click", "e2"), d("done")] } });
  await other.agent.do(ABOUT);
  assert.deepEqual(await other.steps(), phoneAbout);
  assert.deepEqual([other.roles().includes("reviewer"), other.reports], [false, ['omniqa: recorded step 1 ("open the About page") on mobile: its own actions, the default project\'s did not fit (this run planned the step afresh and differs from the recording at action 1: click text "Menu" instead of click text "About"): 3 model calls']]);
  // The plan has repeated the recording with its first click. The page did not answer it, so the step is not taken for done.
  const silent = await onPhone(desktopStock, { pages: [stockPage, stockPage, page([], "7 widgets")], replay: false, script: { executor: [d("click", "e1"), d("click", "e2"), d("done")] } });
  await silent.agent.do(STOCK);
  assert.deepEqual((await silent.steps())![stepKey(0, STOCK)], { ...desktopStock[stepKey(0, STOCK)]!, projects: { mobile: [{ ...press("In stock"), reaction: "none" }, press("Apply")] } });
  assert.match(silent.reports[0]!, /differs from the recording at action 1: click text "In stock" changed nothing on the page; when recorded it changed what is on screen\): 3 model calls$/);
});

test("on a device's first run an assert gives the default project's evidence the miss timeout and not its own time: the model looks then, and what it quotes is the device's own", async () => {
  const claim = "the order is confirmed";
  const key = stepKey(0, claim);
  const desktop = { [key]: { claim, evidence: "Order confirmed, a receipt is on its way" } };
  const quote = { holds: true, pending: false, evidence: "Confirmed", reasoning: "said in fewer words" };
  const took = async (run: Awaited<ReturnType<typeof onPhone>>): Promise<number> => {
    const from = performance.now();
    await run.agent.assert(claim, { timeout: 2_000 });
    return performance.now() - from;
  };
  const first = await onPhone(desktop, { pages: [page([], "Confirmed")], script: { executor: [quote] } });
  assert.ok((await took(first)) < 1_500, "the model is asked at once, not when the time is up");
  const own = { [key]: { ...desktop[key]!, projects: { mobile: "Confirmed" } } };
  assert.deepEqual(await first.steps(), own);
  // Evidence of its own has the assert's time, as on any run.
  const again = await onPhone(own, { pages: [page([], "Thank you")], script: { executor: [{ ...quote, evidence: "Thank you" }] } });
  assert.ok((await took(again)) >= 1_999);
  const ordinary = await onPhone(desktop, { pages: [page([], "Confirmed")], firstRun: false, script: { executor: [quote] } });
  assert.ok((await took(ordinary)) >= 1_999);
  // After a recorded wait the page may still work, and an assert without a time of its own is looked at once: the evidence has its time there too.
  const [WAIT, PICTURE] = ["wait for the picture", "the picture is ready"];
  const waited = { [stepKey(0, WAIT)]: { intent: WAIT, actions: [{ verb: "wait" } as Action] }, [stepKey(1, PICTURE)]: { claim: PICTURE, evidence: "Your picture is ready" } };
  const working = workingEngine([...Array.from({ length: 5 }, () => page([], "Making your picture")), page([], "Your picture is ready")]).engine;
  const patient = await onPhone(waited, { pages: [], engine: { ...working, replay: async () => undefined } });
  await patient.agent.do(WAIT);
  await patient.agent.assert(PICTURE);
  assert.deepEqual([patient.roles(), await patient.steps()], [[], waited]);
});

test("a device's first run that has no block to count for the default project's proof records what it saw: its quote is the device's own evidence, which the test's reviewer reads and later runs there replay; a proof of the device's own is never replaced by words", async () => {
  const [proof, words] = ["appeared: 1 × div words left; gone: moving", "Reply: on Sundays"];
  const desktops = talked(proof).t!;
  const withOwn = (mobile: string): Record<string, StoredEntry> => ({ ...desktops, [REPLIED]: { claim: REPLY, evidence: proof, projects: { mobile } } });
  /** The test on the phone, whose page has a place for the reply from the start: the verifier sees it there, and no element more. */
  const run = async (steps: Record<string, StoredEntry>, firstRun: boolean) => {
    const drawn = fakeEngine([page([el("e1", "button", "Send")], "Hello"), page([el("e1", "button", "Send")], words)]).engine;
    const engine: Engine = { ...drawn, kinds: async (at) => ({ counts: { "main words": 1, "div words": 1 }, ...(at === undefined ? {} : { at: [], changed: 0 }) }) };
    const phone = await onPhone(steps, { pages: [], engine, firstRun, stillTime: 20, script: { executor: [{ holds: true, pending: false, evidence: words, reasoning: "a reply is there", x: 300, y: 200 }] } });
    await phone.agent.do(SEND);
    await phone.agent.assert(REPLY, { timeout: 200 });
    return { looks: phone.roles().length, reports: phone.reports, steps: await phone.steps() };
  };
  const step = `step 2 (${JSON.stringify(REPLY)}) on mobile`;
  const own = withOwn(words);
  assert.deepEqual(await run(desktops, true), { looks: 1, reports: [`omniqa: re-verified ${step}: evidence "${proof}" -> "${words}" (a reply is there; 1 model call)`], steps: own });
  assert.deepEqual(await run(own, false), { looks: 0, reports: [], steps: own });
  // A verifier that shows no block says nothing against a proof this device recorded itself, on its first run or on any other.
  const counted = withOwn("appeared: 1 × li words");
  for (const firstRun of [true, false]) assert.deepEqual(await run(counted, firstRun), { looks: 1, reports: [`omniqa: verified ${step}: "${words}" (1 model call)`], steps: counted });
  const desktop = await chat(moments([-1, ["#place div.left words left", "Hello"]], [0, ["#place div.left words left", words]]), { data: talked(proof) });
  assert.deepEqual([desktop.ended, desktop.looks.length, desktop.evidence], ["passed", 1, proof]);
});

test("a claim that does not hold on a device's first run, against the default project's evidence, is a failed assertion that says what proved it on the device the test was written on; against the device's own evidence, and on any other run, it is a change of behaviour as before", async () => {
  const claim = "the order is confirmed";
  const key = stepKey(0, claim);
  const by = (evidence: string) => ({ [key]: { claim, evidence } });
  const no = { holds: false, pending: false, evidence: "", reasoning: "the cart of demo@shop.test is still open" };
  /** How the claim fails on the phone. */
  const fails = async (steps: Record<string, StoredEntry>, o: Partial<AgentOptions> & { pages?: Snapshot[]; timeout?: number } = {}): Promise<string> => {
    const { timeout, ...options } = o;
    const phone = await onPhone(steps, { pages: [page([], "Cart: 1 item")], script: { executor: [no, no] }, redact, ...options });
    return phone.agent.assert(claim, timeout === undefined ? {} : { timeout }).then(() => "it holds", (err: Error) => err.message);
  };
  const failed = 'assertion failed at step 1 ("the order is confirmed") on mobile: ';
  const why = "the cart of [redacted] is still open";
  const there = "; the claim held on the device the test was written on";
  assert.equal(await fails(by("Thank you, demo@shop.test")), `${failed}${why}${there} ("Thank you, [redacted]")`);
  assert.equal(await fails(by("appeared: 1 × div words; gone: moving")), `${failed}${why}${there} (appeared: 1 × div words; gone: moving)`);
  assert.equal(await fails(by("Thank you"), { timeout: 900 }), `${failed}nothing on the page was still being made, so the wait ended after 0 s of its 0.9 s: ${why}${there} ("Thank you")`);
  assert.equal(await fails(by("Cart: 1 item"), { replay: false }), `${failed}${why}${there} ("Cart: 1 item")`, "words that are here too and prove nothing here");
  assert.equal(await fails({}), `${failed}${why}`, "no recording, no other device to speak of");
  const changed = `behavior changed at step 1 ("the order is confirmed") on mobile: evidence "Thank you" is gone and the claim no longer holds: ${why}`;
  assert.equal(await fails({ [key]: { ...by("Order placed")[key]!, projects: { mobile: "Thank you" } } }), changed);
  assert.equal(await fails(by("Thank you"), { firstRun: false }), changed);
});

test("a project that replays another project's actions is held to their reactions and writes none of its own", async () => {
  const mobile = agentWith({ pages: [cartPage, page([], "Cart: 1 item")], data: recorded("Add to cart", null), owns: false, project: "mobile" });
  await mobile.agent.do(INTENT);
  assert.deepEqual(mobile.data, recorded("Add to cart", null));
  assert.deepEqual(mobile.reports, []);
  const held = agentWith({ pages: [cartPage, cartPage], data: recorded("Add to cart"), owns: false, project: "mobile" });
  await assert.rejects(held.agent.do(INTENT), /^Error: behavior changed at step 1 \("add the product to the cart"\) on mobile: click text "Add to cart" changed nothing on the page; /);
});

// An element kept by what a user sees of it (`Action.seen`), as the web engine records it.

const beside = (e: SnapshotElement | undefined): string => (e === undefined ? "" : `${e.role} ${e.name}`);
const clickOn = (seen: Seen, more: Partial<Action> = {}): Action => ({ verb: "click", seen, ...more });
const itemOf = (nth: number) => ({ nth, of: 3, lists: 1, row: 1, after: "", before: "", under: "Projects" });
/** What the engine below keeps of a row: its role, its words and the rows beside it. */
const seenOf = (snapshot: Snapshot, ref: string): Seen => {
  const i = snapshot.elements.findIndex((e) => e.ref === ref);
  const { role, name } = snapshot.elements[i] as SnapshotElement;
  return { role, name, after: beside(snapshot.elements[i - 1]), before: beside(snapshot.elements[i + 1]) };
};

/**
 * An engine that keeps what a user sees. `find` is its lookup, the row a recorded action's element is on a page: by its role and
 * its words, and of an earlier version's action by the words of its fingerprint. A replay misses where it finds none, and answers
 * an earlier version's action as it is kept now; `rowIn` is what it says of the element it is about to act on. Pages advance one
 * state per action.
 */
type Find = (action: Action, snapshot: Snapshot) => SnapshotElement | undefined;
function seenEngine(pages: Snapshot[], find: Find = (action, snapshot) => snapshot.elements.find((e) => (action.seen !== undefined ? e.role === action.seen.role && e.name === action.seen.name : e.name === action.fingerprint?.text)), rowIn = find) {
  let current = 0;
  const replayed: Action[] = [];
  const at = () => pages[Math.min(current, pages.length - 1)] as Snapshot;
  const engine: Engine = {
    async snapshot() { return at(); },
    screenshot: async () => ({ png: SHOT, scale: 1 }),
    async perform(decision, snapshot) {
      const action: Action = { verb: decision.verb as Verb };
      if (decision.ref !== "") action.seen = seenOf(snapshot, decision.ref);
      // Asked for its place, it keeps the item its row is as the page script does: by one end alone the first counted from the
      // start and any other counted from the end, and by both counts every other place of several. Every page of these tests is one list.
      const [nth, of] = [snapshot.elements.findIndex((e) => e.ref === decision.ref) + 1, snapshot.elements.length];
      const from = decision.by === "end" ? (of > 1 && nth === 1 ? "both" : "end") : of > 1 && nth > 1 ? "both" : undefined;
      if (action.seen !== undefined && decision.by !== "name") action.seen = { ...action.seen, by: "place", item: { ...itemOf(nth), ...(from === undefined ? {} : { of, from }) } };
      if (decision.value !== "") action.value = decision.value;
      current++;
      return action;
    },
    async replay(action, before) {
      const row = action.seen === undefined && action.targets === undefined ? undefined : find(action, at());
      if (row === undefined && (action.seen !== undefined || action.targets !== undefined)) throw new ReplayMiss(action.seen === undefined ? "no candidate matched" : `no ${action.seen.role} reads ${JSON.stringify(action.seen.name)}`);
      const kept = row !== undefined && action.seen === undefined ? converted(action, seenOf(at(), row.ref), []) : undefined;
      // As the driver does it: asked once the element is there and nothing is done to it yet, and what is thrown then comes back under the action's name.
      await before?.(async (snapshot) => rowIn(action, snapshot)?.ref).catch((err: Error) => {
        err.message = `locator.click: ${err.message}`;
        throw err;
      });
      replayed.push(action);
      current++;
      return kept;
    },
    finds: async (actions, snapshot) => actions.map((action) => find(action, snapshot)?.ref),
  };
  return { engine, replayed };
}

const ADD: Seen = { role: "button", name: "Add to cart", after: "", before: "link Checkout" };
const done = page([], "Cart: 1 item");

test("a step is recorded by what a user sees of its element and replayed by that; under other words the replay misses in the lookup's words and the heal is said in a user's", async () => {
  const first = agentWith({ pages: [], engine: seenEngine([cartPage, done]).engine, script: { executor: [d("click", "e1"), d("done")] } });
  await first.agent.do(INTENT);
  assert.deepEqual(first.data.t?.[KEY], { intent: INTENT, actions: [{ verb: "click", seen: ADD, reaction: "screen" }] });
  const again = agentWith({ pages: [], engine: seenEngine([cartPage, done]).engine, data: structuredClone(first.data) });
  await again.agent.do(INTENT);
  assert.deepEqual([again.calls.length, again.reports, again.data], [0, [], first.data], "a replay asks no model and writes nothing");
  const renamed = [page([el("e1", "button", "Add to basket"), el("e2", "link", "Checkout")]), done];
  const healed = agentWith({ pages: [], engine: seenEngine(renamed).engine, data: structuredClone(first.data), script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "the button was renamed" }] } });
  await healed.agent.do(INTENT);
  assert.deepEqual(healed.reports[0]?.split("\n").slice(1), ['  replay missed action 1: no button reads "Add to cart"', '  - click button "Add to cart"', '  + click button "Add to basket"']);
  assert.deepEqual((healed.data.t![KEY] as DoEntry).actions, [{ verb: "click", seen: { ...ADD, name: "Add to basket" }, reaction: "screen" }]);
  // The reviewer reads both as a user sees them, and that the new one stands where the recorded one stood.
  const prompt = healed.calls.find((c) => c.role === "reviewer")!.request.prompt;
  assert.match(prompt, /^Recorded actions \(replay missed action 1: no button reads "Add to cart"\):\n1\. click button "Add to cart"\nRe-planned actions on the current page:\n1\. click button "Add to basket"\nThe element re-planned action 1 acted on stands where the element of recorded action 1 stood \(the same kind of control, button, between the same neighbours\); it reads "Add to basket", and the recorded one read "Add to cart"\.\nRe-plan outcome: done$/m);
});

test("a recording an earlier version made by locators is converted by the run that replays it: found once more by them, kept by what a user sees, with no model asked; a project that does not own the step writes nothing", async () => {
  const run = (data: Record<string, Record<string, Entry>>, owns?: boolean) => agentWith({ pages: [], engine: seenEngine([cartPage, done]).engine, data, ...(owns === undefined ? {} : { owns }) });
  const first = run(recorded("Add to cart", "address"));
  await first.agent.do(INTENT);
  assert.deepEqual(first.data.t?.[KEY], { intent: INTENT, actions: [{ verb: "click", seen: ADD, reaction: "address" }] }, "its reaction and whatever else it holds stay");
  assert.deepEqual([first.calls.length, first.reports], [0, ['omniqa: converted step 1 ("add the product to the cart"): its elements are kept by what a user sees of them']]);
  const second = run(structuredClone(first.data));
  await second.agent.do(INTENT);
  assert.deepEqual([second.reports, second.data], [[], first.data]);
  // One written before reactions were kept gains both at once, in one line.
  const bare = run(recorded("Add to cart", null));
  await bare.agent.do(INTENT);
  assert.deepEqual([bare.data.t?.[KEY], bare.reports.length], [{ intent: INTENT, actions: [{ verb: "click", seen: ADD, reaction: "screen" }] }, 1]);
  const borrowed = run(recorded("Add to cart"), false);
  await borrowed.agent.do(INTENT);
  assert.deepEqual([borrowed.reports, borrowed.data], [[], recorded("Add to cart")]);
  // What an account's value stood in is kept with its gap.
  const account = agentWith({ pages: [], engine: seenEngine([page([el("e1", "button", "Pay as ada@example.com")]), done]).engine, data: { t: { [KEY]: { intent: INTENT, actions: [{ verb: "click", targets: [{ kind: "text", value: "Pay as [redacted]" }], fingerprint: { tag: "button", text: "Pay as ada@example.com" } }] } } }, redact: (text) => text.replaceAll("ada@example.com", "[redacted]") });
  await account.agent.do(INTENT);
  assert.equal((account.data.t![KEY] as DoEntry).actions[0]?.seen?.name, "Pay as [redacted]");
});

/** Two that read the same: the recording names the second by the words beside it, which the engine below does not keep. */
const twins = page([el("e1", "button", "Add"), el("e2", "button", "Add"), el("e3", "link", "Checkout")]);
const SECOND: Seen = { role: "button", name: "Add", under: "Lamps", twin: { nth: 2, of: 2, near: 2, nearOf: 2, shows: "words", alike: 2, beside: [{ words: "Desk lamp", apart: -1 }] } };
const second = (): Record<string, Record<string, Entry>> => ({ t: { [KEY]: { intent: INTENT, actions: [{ verb: "click", seen: SECOND, reaction: "screen" }] } } });
/** A lookup that finds the recorded second one, as the words beside it say. */
const besideDeskLamp = (action: Action, snapshot: Snapshot): SnapshotElement | undefined => (action.seen?.twin === undefined ? undefined : snapshot.elements.find((e) => e.ref === "e2"));

test("with replay off, an action on the element a recorded action names is that action, kept as the recording names it; on another that reads the same it is the reviewer's", async () => {
  const same = agentWith({ pages: [], engine: seenEngine([twins, done], besideDeskLamp).engine, data: second(), replay: false, script: { executor: [d("click", "e2")] } });
  await same.agent.do(INTENT);
  assert.deepEqual([same.calls.map((c) => c.role), same.data, same.reports.map((r) => r.split(":").slice(0, 2).join(":"))], [["executor"], second(), ['omniqa: planned step 1 ("add the product to the cart")']], "the plan repeats its recording: no reviewer, nothing written");
  assert.deepEqual(howOf(same.calls[0]!.request.prompt), [WITH_ROWS, '1. click button "Add" beside "Desk lamp" (under "Lamps") | now e2 "Add"']);
  const other = agentWith({ pages: [], engine: seenEngine([twins, done], besideDeskLamp).engine, data: second(), replay: false, script: { executor: [d("click", "e1"), d("done")], reviewer: [{ verdict: "unsure", reasoning: "another of the two" }] } });
  await assert.rejects(other.agent.do(INTENT), /needs human review at step 1/);
  assert.match(other.calls.at(-1)!.request.prompt, /^Recorded actions \(this run planned the step afresh and differs from the recording at action 1: click button "Add" instead of click button "Add" beside "Desk lamp"\):\n1\. click button "Add" beside "Desk lamp" \(under "Lamps"\)\nRe-planned actions on the current page:\n1\. click button "Add"\nNo element the re-plan acted on is the one recorded action 1 names, or stands where it stood\.$/m);
  // The second prompt of that plan: the recorded line is still to do, on its row.
  assert.deepEqual(howOf(other.calls[1]!.request.prompt), [AS_RECORDED, '1. click button "Add" beside "Desk lamp" (under "Lamps")']);
});

const byPlace = (action: Action, snapshot: Snapshot): SnapshotElement | undefined => snapshot.elements.find((e) => (action.seen !== undefined ? e.name === action.seen.name : e.ref === "e1"));

test("with replay off, an earlier version's recording is converted where the plan acts on the element its locators find; where that element reads other words the reviewer is told that it stands where the recorded one stood", async () => {
  const kept = agentWith({ pages: [], engine: seenEngine([cartPage, done]).engine, data: recorded("Add to cart"), replay: false, script: { executor: [d("click", "e1")] } });
  await kept.agent.do(INTENT);
  assert.deepEqual([kept.calls.map((c) => c.role), kept.data.t?.[KEY]], [["executor"], { intent: INTENT, actions: [{ verb: "click", seen: ADD, reaction: "screen" }] }]);
  assert.deepEqual(kept.reports.map((r) => r.split(":").slice(0, 2).join(":")), ['omniqa: converted step 1 ("add the product to the cart")', 'omniqa: planned step 1 ("add the product to the cart")']);
  // The css path of the old recording still finds the button, which reads other words today.
  const renamed = [page([el("e1", "button", "Add to basket"), el("e2", "link", "Checkout")]), done];
  const healed = agentWith({ pages: [], engine: seenEngine(renamed, byPlace).engine, data: recorded("Add to cart"), replay: false, script: { executor: [d("click", "e1")], reviewer: [{ verdict: "test-rot", reasoning: "renamed" }] } });
  await healed.agent.do(INTENT);
  assert.match(healed.calls.at(-1)!.request.prompt, /\n1\. click button "Add to cart"\nRe-planned actions on the current page:\n1\. click button "Add to basket"\nThe element re-planned action 1 acted on stands where the element of recorded action 1 stood \(the same kind of control, button, between the same neighbours\); it reads "Add to basket", and the recorded one read "Add to cart"\.\n/);
  assert.deepEqual((healed.data.t![KEY] as DoEntry).actions, [{ verb: "click", seen: { ...ADD, name: "Add to basket" }, reaction: "screen" }]);
});

test("two actions are the same where they name one element as a user sees it; by the place alone, also where the second stands where the first stood", () => {
  const click = clickOn;
  assert.equal(sameAction(click(ADD), click(structuredClone(ADD))), true);
  assert.equal(sameAction(click(ADD), click({ ...ADD, name: "Add to basket" })), false);
  assert.equal(sameAction(click(ADD), click({ ...ADD, name: "Add to basket" }), true), true);
  assert.equal(sameAction(click(ADD), click({ ...ADD, name: "Add to basket", before: "link Help" }), true), false);
  assert.equal(sameAction(click(ADD), { ...click(ADD), verb: "check" }), false);
  assert.equal(sameAction(click(ADD, { frame: [{ name: "Shop", nth: 1, of: 1 }] }), click(ADD)), false);
  assert.equal(sameAction(click(ADD, { frame: [{ name: "Shop", nth: 1, of: 1 }] }), click(ADD, { frame: [{ name: "Shop", nth: 1, of: 1 }] })), true);
  // One kept by locators and one kept by what a user sees are never the same without a lookup: the plan converts the first where its locators find the second's element.
  assert.equal(sameAction({ verb: "click", targets: [{ kind: "text", value: "Add to cart" }], fingerprint: { tag: "button", text: "Add to cart" } }, click(ADD)), false);
  assert.equal(divergence([click(ADD)], [click({ ...ADD, name: "Add to basket" })]), 'action 1: click button "Add to basket" instead of click button "Add to cart"');
  assert.equal(divergence([click(ADD)], [click({ ...ADD, name: "Add to basket" })], true), undefined);
  // What a recorded action touches, for the deny list and a read-only environment: its element's words, and whether it is a link.
  assert.deepEqual(actionTexts(click(ADD)), ["Add to cart"]);
  assert.deepEqual([actionMutates(click(ADD)), actionMutates(click({ role: "link", name: "Cart" })), actionMutates(click({ role: "clickable", type: "a", name: "Cart" }))], [true, false, false]);
});

test("the reviewer is told of each recorded element whether the re-plan acted on it, on the one that stands where it stood, or on neither", () => {
  const click = clickOn;
  const header: Seen = { role: "link", name: "Try free", in: "banner", after: "link Pricing", before: "link Sign in" };
  const hero: Seen = { role: "link", name: "Try 14 days free", under: "Build faster", in: "main", after: "link Sign in", before: "link Docs" };
  // The header's link is gone and the fresh plan clicked the one under the headline: by their names alone the second read as the first, relabelled.
  assert.match(reviewerSees([click(header)], [click(hero)]), /^Recorded actions \(why\):\n1\. click link "Try free" \(in banner\)\nRe-planned actions on the current page:\n1\. click link "Try 14 days free" \(under "Build faster", in main\)\nNo element the re-plan acted on is the one recorded action 1 names, or stands where it stood\.\nRe-plan outcome: done$/m);
  // The same link under new words.
  assert.match(reviewerSees([click(header)], [click({ ...header, name: "Start free" })]), /\nThe element re-planned action 1 acted on stands where the element of recorded action 1 stood \(the same kind of control, link, between the same neighbours\); it reads "Start free", and the recorded one read "Try free"\.\nRe-plan outcome: done$/m);
  // A list's new first item, where the recorded one was the first.
  const item = itemOf;
  assert.match(reviewerSees([click({ role: "link", name: "Apollo", under: "Projects", item: item(1) })], [click({ role: "link", name: "Skylab", under: "Projects", item: item(1) })]), /stood \(the same kind of control, link, in item 1 of the same list\); it reads "Skylab", and the recorded one read "Apollo"\./);
  // A list's new last item, where the recorded place counts from the end: its number is another one today, and its place is not.
  assert.match(reviewerSees([click({ role: "link", name: "Apollo", under: "Projects", by: "place", item: { ...item(3), from: "end" } })], [click({ role: "link", name: "Skylab", under: "Projects", item: { ...item(4), of: 4 } })]), /stood \(the same kind of control, link, in the last item of the same list\); it reads "Skylab", and the recorded one read "Apollo"\./);
  // One of several side by side, recorded with the text its step says around it: the Remove after "Chair". The row is gone and the
  // fresh plan clicked the Remove of the row in its place, the same item of the list. By the recorded text it is another row's.
  const chair: Seen = { role: "button", name: "Remove", under: "Cart", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, listed: true }, between: { after: ["Chair"], before: [] }, item: item(2) };
  const { between: _, ...rug } = chair;
  assert.match(reviewerSees([click(chair)], [click(rug)]), /\n1\. click button "Remove" after "Chair" \(item 2 of its list, under "Cart"\)\nRe-planned actions on the current page:\n1\. click the 2nd of 3 buttons "Remove" \(item 2 of its list, under "Cart"\)\nNo element the re-plan acted on is the one recorded action 1 names, or stands where it stood\.\n/);
  assert.match(reviewerSees([click(chair)], [click({ ...chair, name: "Delete", between: { after: ["Chair"], before: ["Rug"] } })]), /stood \(the same kind of control, button, in item 2 of the same list\); it reads "Delete", and the recorded one read "Remove"\./);
  // The recorded element acted on in another way (checked, where it was clicked) is named as the one it is; an action the re-plan repeats needs no line.
  assert.match(reviewerSees([click(header)], [click(hero), { verb: "check", seen: header }]), /\nThe element re-planned action 2 acted on is the one recorded action 1 names: link "Try free" \(in banner\)\.\n/);
  assert.doesNotMatch(reviewerSees([click(header), click(hero)], [click(header)]), /recorded action 1/);
  // In another frame it is another element; with nothing acted on there is nothing to compare.
  assert.match(reviewerSees([click(header)], [click({ ...header, name: "Start free" }, { frame: [{ name: "Ad", nth: 1, of: 1 }] })]), /\nNo element the re-plan acted on is the one recorded action 1 names, or stands where it stood\.\n/);
  assert.doesNotMatch(reviewerSees([click(header)], [{ verb: "navigate", value: "/start" }]), /recorded action 1/);
});

const projects = (...names: string[]): Snapshot => page(names.map((name, i) => el(`e${i + 1}`, "link", name)));
/** The lookup of an action kept by its place: the row at its item's number, or as far from the last row as it was, whatever it reads; none for one that keeps both counts on a list of another length. */
const atItsPlace = (action: Action, snapshot: Snapshot): SnapshotElement | undefined => {
  const { nth, of, from } = action.seen?.item ?? itemOf(0);
  if (from === "both" && snapshot.elements.length !== of) return undefined;
  return snapshot.elements[from === "end" ? snapshot.elements.length - 1 - (of - nth) : nth - 1];
};
const byItsPlace = (decision: Decision, by: "place" | "end" = "place"): Decision => ({ ...decision, by });
/** What a lookup of the step's element goes by: `place`, `place from the end`, or nothing but its words. */
const keptBy = (data: Record<string, Record<string, Entry>>): string | undefined => {
  const seen = (Object.values(data.t ?? {})[0] as DoEntry).actions[0]?.seen;
  return seen?.item?.from === undefined ? seen?.by : `${seen.by} from the ${seen.item.from}`;
};

test("a step whose words name a place is kept by its place where the executor says so; one whose words say what its element reads is kept by them, whatever the executor says", async () => {
  const run = async (intent: string, names: string[], answer = byItsPlace(d("click", "e1"))) => {
    const a = agentWith({ pages: [], engine: seenEngine([projects(...names), done]).engine, script: { executor: [answer, d("done")] } });
    await a.agent.do(intent);
    return keptBy(a.data);
  };
  assert.equal(await run("open the first project", ["Apollo", "Mercury"]), "place");
  // The step says what the link reads: a link put before it on a later day must not be clicked in its place.
  assert.equal(await run('open the project "Apollo"', ["Apollo", "Mercury"]), undefined);
  assert.equal(await run("Open APOLLO.", ["Apollo", "Mercury"]), undefined);
  // Two read the same, and the step's "first" is what tells them apart.
  assert.equal(await run("click the first Open link", ["Open", "Open"]), "place");
  // Counted from the end of its list where the executor says so, and on the same condition.
  const last = byItsPlace(d("click", "e2"), "end");
  assert.equal(await run("open the last project", ["Apollo", "Mercury"], last), "place from the end");
  assert.equal(await run("click the last Open link", ["Open", "Open"], last), "place from the end");
  assert.equal(await run('open the project "Mercury"', ["Apollo", "Mercury"], last), undefined);
  // Words inside another word are not the element's: "Go" is not said by "category".
  const [snapshot, go] = [projects("Go", "Stop"), el("e1", "link", "Go")];
  assert.equal(namesByPlace(byItsPlace(d("click", "e1")), go, "open the first category", snapshot), "place");
  assert.equal(namesByPlace(byItsPlace(d("click", "e1"), "end"), go, "open the last category", snapshot), "end");
  assert.equal(namesByPlace(byItsPlace(d("click", "e1")), go, "click Go", snapshot), undefined);
  assert.equal(namesByPlace(byItsPlace(d("click", "e1"), "end"), go, "click Go", snapshot), undefined);
  assert.equal(namesByPlace(d("click", "e1"), go, "open the first category", snapshot), undefined, "the executor did not say place");
  assert.equal(namesByPlace(byItsPlace(d("click", "e1")), el("e1", "button", ""), "open the first menu", page([el("e1", "button", "")])), "place", "one without words has none a step could say");
  // The executor is asked for one of the three, and told that the newest is a place, at the end of the list where the newest stand.
  assert.ok(DECISION_SCHEMA.required?.includes("by"));
  assert.deepEqual(DECISION_SCHEMA.properties?.by?.enum, ["name", "place", "end"]);
  assert.match(EXECUTOR_SYSTEM, /^By: an action on an element also answers by, how the step's words name that element\. "place": .*the newest or the latest where the newest stand first.* "end": .*the newest or the latest where the newest stand last.* "name": /m);
});

test("a step kept by its place replays on whatever stands there with no model asked, and under a deny list that element is judged first by what it reads and where it leads today", async () => {
  const intent = "open the first project";
  const kept = (): Record<string, Record<string, Entry>> => ({ t: { [stepKey(0, intent)]: { intent, actions: [{ verb: "click", seen: { role: "link", name: "Apollo", after: "", before: "link Mercury", by: "place", item: itemOf(1) }, reaction: "screen" }] } } });
  const run = (first: SnapshotElement, deny?: string[], script?: Partial<Record<Role, unknown[]>>, rowIn: Find = atItsPlace) => {
    const { engine, replayed } = seenEngine([page([first, el("e2", "link", "Apollo")]), done], atItsPlace, rowIn);
    return { ...agentWith({ pages: [], engine, data: kept(), deny, script }), replayed };
  };
  const moved = run(el("e1", "link", "Gemini"));
  await moved.agent.do(intent);
  assert.deepEqual([moved.calls.length, moved.replayed.length, moved.reports], [0, 1, []], "another project is first today: it is the one opened");
  const allowed = run(el("e1", "link", "Gemini"), ["delete"]);
  await allowed.agent.do(intent);
  assert.deepEqual([allowed.calls.length, allowed.replayed.length], [0, 1]);
  const words = run(el("e1", "link", "Delete all projects"), ["delete"]);
  await assert.rejects(words.agent.do(intent), /^Error: denied at step 1 \("open the first project"\): recorded action 1 click link "Apollo", item 1 of its list under "Projects" is link "Delete all projects" today, which matches deny pattern "delete" for environment "staging"$/);
  const address = run(el("e1", "link", "Gemini", { href: "https://app/projects/7/delete" }), ["/delete"]);
  await assert.rejects(address.agent.do(intent), /is link "Gemini" today, which matches deny pattern "\/delete"/);
  assert.deepEqual([words.replayed.length, address.replayed.length, words.calls.length], [0, 0, 0], "nothing was done, and no model was asked");
  // A place that counts from the end is judged the same way, on the last one of a list that has grown.
  const lastOne = "open the last project";
  const grown = seenEngine([page([el("e1", "link", "Apollo"), el("e2", "link", "Gemini"), el("e3", "link", "Delete all projects")]), done], atItsPlace);
  const end = agentWith({ pages: [], engine: grown.engine, deny: ["delete"], data: { t: { [stepKey(0, lastOne)]: { intent: lastOne, actions: [{ verb: "click", seen: { role: "link", name: "Gemini", after: "link Apollo", before: "", by: "place", item: { ...itemOf(2), of: 2, from: "end" } }, reaction: "screen" }] } } } });
  await assert.rejects(end.agent.do(lastOne), /recorded action 1 click link "Gemini", the last item of its list under "Projects" is link "Delete all projects" today, which matches deny pattern "delete"/);
  assert.equal(grown.replayed.length, 0);
  // Where the page does not say which row stands there, the step is planned, and the plan's own gate judges it.
  const unread = run(el("e1", "link", "Delete all projects"), ["delete"], { executor: [d("click", "e1")] }, () => undefined);
  await assert.rejects(unread.agent.do(intent), /^Error: blocked at step 1 \("open the first project"\): click "Delete all projects" matches deny pattern "delete"/);
  assert.equal(unread.replayed.length, 0);
});

/** The item the step's first action is kept by. */
const itemNow = (data: Record<string, Record<string, Entry>>) => (Object.values(data.t ?? {})[0] as DoEntry).actions[0]?.seen?.item;
/** A message kept by its place, `nth` of `of`, with the end it counts from. */
const message = (nth: number, of: number, name: string, from?: "end" | "both"): Seen => ({ role: "link", name, under: "Messages", after: "", before: "", by: "place", item: { nth, of, lists: 1, row: 1, after: "", before: "", under: "Messages", ...(from === undefined ? {} : { from }) } });

test("a place that kept both counts is planned again on a list of another length: the reviewer is told from which end the element acted on stands where the recorded one stood, the healed recording keeps that end alone, and a list that is longer still replays with no model", async () => {
  const click = clickOn;
  // Recorded on four messages as the third, which was the second to last.
  const was = click(message(3, 4, "Parking", "both"));
  assert.match(reviewerSees([was], [click(message(4, 5, "Lunch", "both"))]), /\nThe element re-planned action 1 acted on stands where the element of recorded action 1 stood, counted from the end of its list, which has 5 items and had 4 when recorded \(the same kind of control, link, in item 2 from the end of the same list\); it reads "Lunch", and the recorded one read "Parking"\.\n/);
  assert.match(reviewerSees([was], [click(message(3, 5, "Slides", "both"))]), / stood, counted from the start of its list, which has 5 items and had 4 when recorded \(the same kind of control, link, in item 3 of the same list\); it reads "Slides", and the recorded one read "Parking"\.\n/);
  // What the plan's answer says of its own end changes nothing of that: the two lists show it.
  assert.match(reviewerSees([was], [click(message(4, 5, "Lunch", "end"))]), / stood, counted from the end of its list, which has 5 items and had 4 when recorded /);
  assert.match(reviewerSees([was], [click(message(2, 5, "Agenda", "both"))]), /\nNo element the re-plan acted on is the one recorded action 1 names, or stands where it stood\.\n/);
  // A list as long as it was: the item at both counts is the recorded one, as before.
  assert.match(reviewerSees([was], [{ verb: "check", seen: message(3, 4, "Slides", "both") }]), /\nThe element re-planned action 1 acted on is the one recorded action 1 names: link "Parking", item 3 and item 2 from the end of its list \(under "Messages"\)\.\n/);

  // The whole step: `the second to last project` of three, which its executor said to count from the start.
  const intent = "open the second to last project";
  const key = stepKey(0, intent);
  const onThree = (): Record<string, Record<string, Entry>> => ({ t: { [key]: { intent, actions: [{ verb: "click", seen: { role: "link", name: "Gemini", after: "link Apollo", before: "link Mercury", by: "place", item: { ...itemOf(2), from: "both" } }, reaction: "screen" }] } } });
  const found: string[] = [];
  const find: Find = (action, snapshot) => {
    const row = atItsPlace(action, snapshot);
    if (row !== undefined) found.push(row.name);
    return row;
  };
  const four = projects("Apollo", "Gemini", "Mercury", "Vostok");
  const healed = agentWith({ pages: [], engine: seenEngine([four, done], find).engine, data: onThree(), script: { executor: [byItsPlace(d("click", "e3")), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "one more project" }] } });
  await healed.agent.do(intent);
  assert.deepEqual(itemNow(healed.data), { ...itemOf(3), of: 4, from: "end" });
  const asked = healed.calls.find((call) => call.role === "reviewer")?.request.prompt as string;
  assert.match(asked, /\nRe-planned actions on the current page:\n1\. click link "Mercury", item 2 from the end of its list\nThe element re-planned action 1 acted on stands where the element of recorded action 1 stood, counted from the end of its list, which has 4 items and had 3 when recorded /);
  assert.match(healed.reports[0] as string, /^omniqa: healed step 1 .*\n  - click link "Gemini", item 2 and item 2 from the end of its list under "Projects"\n  \+ click link "Mercury", item 2 from the end of its list under "Projects"$/s);
  // A fifth project: the second to last is opened, and nobody is asked.
  found.length = 0;
  const later = agentWith({ pages: [], engine: seenEngine([projects("Apollo", "Gemini", "Mercury", "Vostok", "Soyuz"), done], find).engine, data: structuredClone(healed.data) });
  await later.agent.do(intent);
  assert.deepEqual([later.calls.length, [...new Set(found)]], [0, ["Vostok"]]);
  // The step counted from the start after all (`open the second project`, whose plan takes the second of four): that count is kept.
  const byNumber = agentWith({ pages: [], engine: seenEngine([four, done], find).engine, data: onThree(), script: { executor: [byItsPlace(d("click", "e2")), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "one more project" }] } });
  await byNumber.agent.do(intent);
  assert.deepEqual(itemNow(byNumber.data), { ...itemOf(2), of: 4 });
  // A plan that takes neither is kept as it was said, by both counts: the next list of another length asks again.
  const other = agentWith({ pages: [], engine: seenEngine([four, done], find).engine, data: onThree(), script: { executor: [byItsPlace(d("click", "e4")), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "one more project" }] } });
  await other.agent.do(intent);
  assert.deepEqual(itemNow(other.data), { ...itemOf(4), of: 4, from: "both" });
  // With replay off the step is planned on every run: once its end is kept, a plan on a longer list repeats the recording, and no
  // reviewer is asked. Kept by both counts, the same plan is another action to the recording, and the reviewer's to judge.
  const five = () => seenEngine([projects("Apollo", "Gemini", "Mercury", "Vostok", "Soyuz"), done], find).engine;
  const walked = agentWith({ pages: [], engine: five(), replay: false, data: structuredClone(healed.data), script: { executor: [byItsPlace(d("click", "e4"))] } });
  await walked.agent.do(intent);
  assert.deepEqual([walked.calls.map((call) => call.role), itemNow(walked.data)], [["executor"], { ...itemOf(3), of: 4, from: "end" }]);
  const unsettled = agentWith({ pages: [], engine: five(), replay: false, data: structuredClone(other.data), script: { executor: [byItsPlace(d("click", "e5")), d("done")], reviewer: [{ verdict: "test-rot", reasoning: "one more project" }] } });
  await unsettled.agent.do(intent);
  assert.deepEqual([unsettled.calls.map((call) => call.role).includes("reviewer"), itemNow(unsettled.data)], [true, { ...itemOf(5), of: 5, from: "end" }]);
});

/** `open the first project`, recorded by its place on Apollo. */
const FIRST = "open the first project";
const firstByPlace = (): Record<string, Record<string, Entry>> => ({ t: { [stepKey(0, FIRST)]: { intent: FIRST, actions: [{ verb: "click", seen: { role: "link", name: "Apollo", after: "", before: "link Mercury", by: "place", item: itemOf(1) }, reaction: "screen" }] } } });
/** An engine on `pages` whose list becomes `then` while a replay waits for it to stand still. */
function listTurns(pages: Snapshot[], then: Snapshot) {
  const { engine, replayed } = seenEngine(pages, atItsPlace);
  return { replayed, engine: { ...engine, replay: (action, before) => { pages[0] = then; return engine.replay(action, before); } } satisfies Engine };
}

test("under a deny list the element a replay by place is about to act on is the one that is judged: what came to the place since the page was read is not acted on where it is denied, and the step says so in its own words", async () => {
  const { engine, replayed } = listTurns([projects("Gemini", "Apollo"), done], projects("Delete all projects", "Gemini", "Apollo"));
  const a = agentWith({ pages: [], engine, deny: ["delete"], data: firstByPlace() });
  await assert.rejects(a.agent.do(FIRST), /^Error: denied at step 1 \("open the first project"\): recorded action 1 click link "Apollo", item 1 of its list under "Projects" is link "Delete all projects" today, which matches deny pattern "delete" for environment "staging"$/);
  assert.deepEqual([replayed.length, a.calls.length], [0, 0], "nothing was done, and no model was asked");
});

test("what a list got while a replay by place waited for it to stand still is no answer to the action: one that then changes nothing fails its step", async () => {
  const more = projects("Apollo", "Gemini", "Mercury");
  // The page has one state more after the click, or none.
  const answered = listTurns([projects("Apollo", "Gemini"), done], more);
  await agentWith({ pages: [], engine: answered.engine, data: firstByPlace() }).agent.do(FIRST);
  const dead = listTurns([projects("Apollo", "Gemini")], more);
  await assert.rejects(agentWith({ pages: [], engine: dead.engine, data: firstByPlace() }).agent.do(FIRST), /click link "Apollo", item 1 of its list under "Projects" changed nothing on the page; when recorded it /);
  assert.deepEqual([answered.replayed.length, dead.replayed.length], [1, 1]);
});

test("of two controls without words the reviewer is told whether they show the same picture: the speaker under a reply stands where its thumbs-up stood", () => {
  const click = clickOn;
  // Under each reply of a chat a speaker and a thumbs-up without words, each the first of a list of two between the same named
  // controls: what is kept of where the two stand is the same. The replies have changed places, and the step was planned again.
  const pair = { nth: 1, of: 2, lists: 6, row: 1, after: "link Assistant", before: "button Regenerate", in: "main" };
  const placed = { role: "button", in: "main", item: pair, between: { after: ["What is your favourite season?"], before: [] } };
  const bare = (nth: number, shows?: string, kept: "picture" | "icon" = "picture"): Seen => ({ ...placed, name: "", after: "link Assistant", before: "button Regenerate", bare: { gap: nth, run: 9, nth, of: 10, ...(shows === undefined ? {} : { [kept]: shows, alike: 3 }) } });
  const [THUMB, SPEAKER] = ["11io2e7", "1r3esb"];
  const told = (was: Seen, now: Seen): string => /\nThe element re-planned action 1 acted on stands where the element of recorded action 1 stood \(the same kind of control, button, in item 1 of the same list\); (.+)\n/.exec(reviewerSees([click(was)], [click(now)]))?.[1] ?? "";
  assert.equal(told(bare(8, THUMB), bare(5, THUMB)), "neither has words, and both show the same picture.");
  // The speaker of that reply: its click heals a step that names the thumbs-up, where nothing says that it shows another picture.
  assert.equal(told(bare(8, THUMB), bare(4, SPEAKER)), "neither has words, and the two show different pictures.");
  // No digest is kept of what one of them shows (a button drawn by its style alone, a native app's row): nothing is said of pictures.
  assert.equal(told(bare(8, THUMB), bare(5)), "neither has words.");
  assert.equal(told(bare(8), bare(5)), "neither has words.");
  // An earlier version's recording keeps a digest that counts the background (`icon`). Two of those are compared as that version
  // compared them. Beside one that this version made, the same digest is the same drawing on no background; another digest may be
  // the same drawing on a background, and nothing is said of pictures.
  assert.equal(told(bare(8, THUMB, "icon"), bare(5, THUMB, "icon")), "neither has words, and both show the same picture.");
  assert.equal(told(bare(8, THUMB, "icon"), bare(4, SPEAKER, "icon")), "neither has words, and the two show different pictures.");
  assert.equal(told(bare(8, THUMB, "icon"), bare(5, THUMB)), "neither has words, and both show the same picture.");
  assert.equal(told(bare(8, THUMB, "icon"), bare(4, SPEAKER)), "neither has words.");
  // One of the two has words: what each reads, as for any other.
  assert.equal(told(bare(8, THUMB), { ...placed, name: "Like" }), 'it reads "Like", and the recorded one read "".');
});

test("the executor is shown a recorded control without words with no item of a list: of the speaker and of the thumbs-up under a reply the recording keeps the same one, and an executor took it for the first button it saw; the reviewer reads the line as it was", () => {
  // As the test above: each the first of a list of two, the thumbs-up of the two thumbs and the speaker's block of the two blocks.
  const pair = { nth: 1, of: 2, lists: 6, row: 1, after: "link Assistant", before: "button Regenerate", in: "main" };
  const bare = (nth: number, picture: string): Seen => ({ role: "button", name: "", in: "main", after: "link Assistant", before: "button Regenerate", bare: { gap: nth, run: 9, nth, of: 10, icon: picture, alike: 3 }, between: { after: ["What is your favourite season?"], before: [] }, item: pair, by: "item" });
  const [up, speaker] = [clickOn(bare(8, "11io2e7")), clickOn(bare(7, "1r3esb"))];
  const STEP = 'click the thumbs-up button under the reply to my message "What is your favourite season?"';
  const thread = page([el("e20", "button", ""), el("e21", "button", ""), el("e22", "button", "")]);
  const shown = (was: Action, rows: (string | undefined)[] = []) => howOf(executorPrompt(STEP, [], thread, undefined, undefined, undefined, undefined, [was], rows));
  const LINE = '1. click button without words after "What is your favourite season?" (in main)';
  assert.deepEqual([shown(up), shown(speaker)], [[AS_RECORDED, LINE], [AS_RECORDED, LINE]]);
  // The row its recording finds is named as before.
  assert.deepEqual(shown(up, ["e21"]), [WITH_ROWS, `${LINE} | now e21 ""`]);
  // A control with words keeps its item: of a list's rows it says which one it stood in.
  const chair: Seen = { role: "button", name: "Remove", under: "Cart", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, listed: true }, between: { after: ["Chair"], before: [] }, item: { ...itemOf(2), under: "Cart" } };
  assert.deepEqual(shown(clickOn(chair)), [AS_RECORDED, '1. click button "Remove" after "Chair" (item 2 of its list, under "Cart")']);
  // The reviewer compares where two controls stand, and reads the item of each.
  assert.match(reviewerSees([up], [speaker]), /^Recorded actions \(why\):\n1\. click button without words after "What is your favourite season\?" \(item 1 of its list, in main\)\nRe-planned actions on the current page:\n1\. click button without words after "What is your favourite season\?" \(item 1 of its list, in main\)\n/m);
});

// A test changed by hand: its steps stand at other places than their recordings were made at.
const NOTICE = "accept the notice";
const CHECKOUT = "go to the checkout";
const LISTED = "the checkout lists the lamp";
/** The shop under a notice, which a click on Accept takes away. */
const noticePage = page([el("e1", "button", "Accept"), el("e2", "button", "Add to cart")], "We use cookies");
/** The shop, its cart once the lamp is in it, and the checkout. */
const shopPages = () => [cartPage, page([el("e1", "link", "Checkout")], "Cart: 1 item"), page([], "Checkout\nLamp")];
/** What a test of these steps recorded on the desktop: each at its place, the last an assert. */
const walked = (...steps: string[]): Record<string, StoredEntry> => Object.fromEntries(steps.map((words, place) => [stepKey(place, words), words === LISTED ? { claim: words, evidence: "Lamp" } : { intent: words, actions: [press(words === NOTICE ? "Accept" : words === INTENT ? "Add to cart" : "Checkout")] }]));
/** Where a test's recordings are kept, in the file's order: the place and the words of each. */
const keptAt = (steps: Record<string, StoredEntry> | undefined): string[] => Object.entries(steps ?? {}).map(([key, stored]) => `${key.slice(0, key.indexOf(":"))} ${"intent" in stored ? stored.intent : stored.claim}`);
const through = async (agent: Agent, ...steps: string[]): Promise<void> => {
  for (const words of steps) await (words === LISTED ? agent.assert(words) : agent.do(words));
};

test("a step put into a test by hand is the only one a model is asked for: each step after it finds its recording a place earlier, where it was made, and the run moves them and says so", async () => {
  // Seen on a real product: four steps added near the top of a test, and each of the eight after them was planned again, since a recording is kept by its step's place and words.
  const run = await onDisk(walked(INTENT, CHECKOUT, LISTED), { pages: [noticePage, ...shopPages()], script: { executor: [d("click", "e1"), d("done")] } });
  await through(run.agent, NOTICE, INTENT, CHECKOUT, LISTED);
  assert.deepEqual(run.roles(), ["executor", "executor"], "the new step's two decisions, and no call for a step that had its recording");
  assert.deepEqual(run.replayed.map((action) => action.fingerprint?.text), ["Add to cart", "Checkout"]);
  assert.deepEqual(run.reports, ['omniqa: recorded step 1 ("accept the notice") on desktop: 2 model calls', 'omniqa: moved step 2 ("add the product to the cart") on desktop: it was recorded as step 1, and the 2 recordings after it moved with it; no model was asked']);
  assert.deepEqual(keptAt(await run.steps()), [`0 ${NOTICE}`, `1 ${INTENT}`, `2 ${CHECKOUT}`, `3 ${LISTED}`]);
  // The next run finds each under its key: nothing moves, nothing is said, and no model may be asked.
  const next = await onDisk(run.file, { pages: [noticePage, ...shopPages()], explore: false });
  await through(next.agent, NOTICE, INTENT, CHECKOUT, LISTED);
  assert.deepEqual([next.reports, next.roles(), next.replayed.length], [[], [], 3]);
  // With exploring off the new step has no recording, and the run says so of that step: its recordings stay where they are until a run gets past it.
  const barred = await onDisk(walked(INTENT, CHECKOUT, LISTED), { pages: [noticePage, ...shopPages()], explore: false });
  await assert.rejects(through(barred.agent, NOTICE, INTENT), /^Error: no recording for step 1 \("accept the notice"\) on desktop and exploration is off /);
  assert.deepEqual(keptAt(await barred.steps()), [`0 ${INTENT}`, `1 ${CHECKOUT}`, `2 ${LISTED}`]);
});

test("a step taken out of a test costs no model and no exploring: the steps after it find their recordings a place later, and the one of the step that is gone stays", async () => {
  const run = await onDisk(walked(NOTICE, INTENT, CHECKOUT, LISTED), { pages: shopPages(), explore: false });
  await through(run.agent, INTENT, CHECKOUT, LISTED);
  assert.deepEqual([run.roles(), run.replayed.map((action) => action.fingerprint?.text)], [[], ["Add to cart", "Checkout"]]);
  assert.deepEqual(run.reports, ['omniqa: moved step 1 ("add the product to the cart") on desktop: it was recorded as step 2, and the 2 recordings after it moved with it; no model was asked']);
  assert.deepEqual(keptAt(await run.steps()), [`0 ${NOTICE}`, `0 ${INTENT}`, `1 ${CHECKOUT}`, `2 ${LISTED}`]);
  // The last step alone moved: one recording, said so.
  const last = await onDisk(walked(INTENT, NOTICE, CHECKOUT), { pages: shopPages(), explore: false });
  await through(last.agent, INTENT, CHECKOUT);
  assert.deepEqual(last.reports, ['omniqa: moved step 2 ("go to the checkout") on desktop: it was recorded as step 3; no model was asked']);
});

test("the phone's run of a changed test leaves the desktop's recordings where they are, and the desktop's run moves them beside what the phone recorded meanwhile", async () => {
  // A test whose steps are other ones on a phone has two numberings in its file: a phone that moved what the desktop recorded would take them from the desktop, run after run.
  const holds = { holds: true, evidence: "Lamp", reasoning: "listed" };
  const phone = await onPhone(walked(INTENT, CHECKOUT, LISTED), { pages: [noticePage, ...shopPages()], firstRun: false, script: { executor: [d("click", "e1"), d("done"), d("click", "e1"), d("done"), d("click", "e1"), d("done"), holds] } });
  await through(phone.agent, NOTICE, INTENT, CHECKOUT, LISTED);
  assert.deepEqual(phone.reports.filter((line) => line.startsWith("omniqa: moved")), []);
  assert.deepEqual(keptAt(await phone.steps()), [`0 ${INTENT}`, `1 ${CHECKOUT}`, `2 ${LISTED}`, `0 ${NOTICE}`, `1 ${INTENT}`, `2 ${CHECKOUT}`, `3 ${LISTED}`], "as it was: each step after the new one planned again, and kept as the phone's own");
  const desktop = await onDisk(phone.file, { pages: [noticePage, ...shopPages()], script: { executor: [d("click", "e1"), d("done")] } });
  await through(desktop.agent, NOTICE, INTENT, CHECKOUT, LISTED);
  assert.deepEqual(desktop.reports.filter((line) => line.startsWith("omniqa: moved")), ['omniqa: moved step 2 ("add the product to the cart") on desktop: it was recorded as step 1, and the 2 recordings after it moved with it; no model was asked']);
  const steps = (await desktop.steps()) ?? {};
  assert.deepEqual(keptAt(steps), [`0 ${NOTICE}`, `1 ${INTENT}`, `2 ${CHECKOUT}`, `3 ${LISTED}`]);
  assert.deepEqual(Object.values(steps).map((stored) => [("intent" in stored ? stored.actions : stored.evidence) !== undefined, Object.keys(stored.projects ?? {})]), [[true, ["mobile"]], [true, []], [true, []], [true, []]], "what the phone recorded as the desktop did is kept once, where a recording moved onto it");
  // A test that runs on the phone alone has no recording of the desktop's: the phone's run moves its own.
  const own = Object.fromEntries(Object.entries(walked(NOTICE, INTENT, CHECKOUT)).map(([key, stored]) => [key, "intent" in stored ? { intent: stored.intent, projects: { mobile: stored.actions as Action[] } } : stored]));
  const alone = await onPhone(own, { pages: shopPages(), firstRun: false, explore: false });
  await through(alone.agent, INTENT, CHECKOUT);
  assert.deepEqual(alone.reports, ['omniqa: moved step 1 ("add the product to the cart") on mobile: it was recorded as step 2, and the recording after it moved with it; no model was asked']);
});

/** What a step on another device than the first is told of a recording its words have at another place: whose run moves it. */
const desktops = (step: number): string => `its words are recorded as step ${step} on desktop, whose run moves that recording to this place: where the test was changed by hand, run it on desktop first`;

test("the phone's run alone of a test changed by hand says whose run moves the recordings it may not move: once under the test where a model plans the step, in the step's failure where none may, and in what the run says of the step it asks a model for", async () => {
  // Seen on a real product: a look at a changed test on the phone alone, with no model allowed, stopped at the first step behind
  // the change with the call limit's line and no word of why: the desktop's run moves what every device reads, and had not run.
  const holds = { holds: true, evidence: "Lamp", reasoning: "listed" };
  const phone = await onPhone(walked(INTENT, CHECKOUT, LISTED), { pages: [noticePage, ...shopPages()], firstRun: false, script: { executor: [d("click", "e1"), d("done"), d("click", "e1"), d("done"), d("click", "e1"), d("done"), holds] } });
  await through(phone.agent, NOTICE, INTENT, CHECKOUT, LISTED);
  assert.deepEqual(phone.reports.filter((line) => !/^omniqa: (recorded|verified) /.test(line)), [`omniqa: nothing recorded at the place of step 2 ("add the product to the cart") on mobile: ${desktops(1)}`], "said once for the test, at the first step behind the new one, whose own words are recorded nowhere");
  // A step was taken out and no model may be asked: the step's failure says it, beside what it said before.
  const barred = await onPhone(walked(NOTICE, INTENT, CHECKOUT, LISTED), { pages: shopPages(), firstRun: false, explore: false });
  await assert.rejects(through(barred.agent, INTENT), new RegExp(`^Error: no recording for step 1 \\("add the product to the cart"\\) on mobile and exploration is off for environment "staging"; run with --allow-explore staging \\(${desktops(2)}\\)$`));
  assert.deepEqual(barred.reports, []);
  const check = await onPhone(walked(NOTICE, LISTED), { pages: [page([], "Checkout\nLamp")], firstRun: false, explore: false });
  await assert.rejects(through(check.agent, LISTED), new RegExp(`^Error: no recording for step 1 \\("the checkout lists the lamp"\\) on mobile and exploration is off for environment "staging"; run with --allow-explore staging \\(${desktops(2)}\\)$`));
  // A run at its call limit says of the step it was asking for why it asked.
  const asked = await onPhone(walked(NOTICE, INTENT, CHECKOUT, LISTED), { pages: shopPages(), firstRun: false, script: { executor: [NEVER] } });
  void asked.agent.do(INTENT);
  while (asked.roles().length < 1) await sleep(1);
  assert.equal(asked.agent.asking(), `step 1 ("add the product to the cart") on mobile: ${desktops(2)}`);
  // The desktop's own run moves them and says nothing of the kind, and a step whose words are recorded nowhere is a new step as ever.
  const desktop = await onDisk(walked(NOTICE, INTENT, CHECKOUT, LISTED), { pages: shopPages(), explore: false });
  await through(desktop.agent, INTENT, CHECKOUT, LISTED);
  assert.deepEqual(desktop.reports, ['omniqa: moved step 1 ("add the product to the cart") on desktop: it was recorded as step 2, and the 2 recordings after it moved with it; no model was asked']);
  const fresh = await onPhone(walked(INTENT), { pages: [noticePage], firstRun: false, explore: false });
  await assert.rejects(through(fresh.agent, NOTICE), /^Error: no recording for step 1 \("accept the notice"\) on mobile and exploration is off for environment "staging"; run with --allow-explore staging$/);
});

test("the phone's run alone of a test in which a hand moved the call of a steps function writes no second call at the new place: the call is the first project's run to move, with what is recorded after it", async () => {
  const call = "agent.steps.addToCart";
  const places = (steps: Record<string, StoredEntry> | undefined): string[] => Object.entries(steps ?? {}).map(([key, stored]) => `${key.slice(0, key.indexOf(":"))} ${"steps" in stored ? call : "intent" in stored ? stored.intent : stored.claim}`).toSorted();
  const left: Record<string, StoredEntry> = { [stepKey(0, call)]: { steps: "addToCart" }, [stepKey(1, CHECKOUT)]: walked(NOTICE, CHECKOUT)[stepKey(1, CHECKOUT)]! };
  // A step was put before the call by hand.
  const flow = async (agent: ReturnType<typeof createAgent>) => { await agent.do(NOTICE); await agent.within("addToCart", async () => undefined); };
  const phone = await onPhone(left, { pages: [noticePage, ...shopPages()], firstRun: false, steps: () => memoryStore({}).store, script: { executor: [d("click", "e1"), d("done")] } });
  await flow(phone.agent);
  assert.deepEqual(phone.reports.filter((line) => !line.startsWith("omniqa: recorded ")), [`omniqa: nothing recorded at the place of step 2 ("${call}") on mobile: ${desktops(1)}`]);
  assert.deepEqual(places(await phone.steps()), [`0 ${NOTICE}`, `0 ${call}`, `1 ${CHECKOUT}`], "the call stands once, where the desktop recorded it");
  const desktop = await onDisk(phone.file, { pages: [noticePage, ...shopPages()], steps: () => memoryStore({}).store, script: { executor: [d("click", "e1"), d("done")] } });
  await flow(desktop.agent);
  assert.deepEqual(desktop.reports.filter((line) => !line.startsWith("omniqa: recorded ")), [`omniqa: moved step 2 ("${call}") on desktop: it was recorded as step 1, and the recording after it moved with it; no model was asked`]);
  assert.deepEqual(places(await desktop.steps()), [`0 ${NOTICE}`, `1 ${call}`, `2 ${CHECKOUT}`]);
});

test("an assert that waits is proven by its recorded appearance where its step moved: the step before it still begins once the page is as far as when the proof was made", async () => {
  const walk = await chat(opening(20_000));
  const [sent, replied] = [walk.data.t![SENT]!, walk.data.t![REPLIED]!];
  // A step was taken out from before them: the message's step reads what comes after it at its new place.
  const gone = { t: { [stepKey(0, NOTICE)]: { intent: NOTICE, actions: [{ verb: "wait" as const }] }, [stepKey(1, SEND)]: sent, [stepKey(2, REPLY)]: replied } };
  const earlier = await chat(opening(20_000, 3_000), { explore: false, data: gone });
  assert.deepEqual([earlier.ended, earlier.sent, earlier.at, earlier.looks.length], ["passed", 4, 21, 0], "sent once the greeting was there, which the proof counts as there before");
  assert.deepEqual(Object.keys(earlier.data.t!), [stepKey(0, NOTICE), SENT, REPLIED]);
  // A step was put in before them, which a model plans: the message is sent once that is done, and the reply is the one more block.
  const steps = async (agent: Agent) => { await agent.do("scroll down a little"); await agent.do(SEND); await agent.assert(REPLY, { timeout: 180_000 }); };
  const later = await chat(opening(20_000, 9_000), { data: walk.data, steps, decisions: [d("scroll", "", "down"), d("done")] });
  assert.deepEqual([later.ended, later.at, later.looks.length], ["passed", 21, 0]);
  assert.ok(later.sent >= 9, `sent at ${later.sent} s: not before the greeting, which came after 9 s`);
  assert.deepEqual(Object.keys(later.data.t!).map((key) => key.slice(0, 2)), ["0:", "1:", "2:"]);
});

