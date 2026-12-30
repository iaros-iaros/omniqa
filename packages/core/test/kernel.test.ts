import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeConfig, type Role } from "../src/config.ts";
import { ModelDeclined, UnusableAnswer, type Models, type ModelRequest } from "../src/model.ts";
import { parseProduct } from "../src/product.ts";
import { budgeted, BudgetExceeded, decisionSchema, MAX_RESULT, MAX_TRANSCRIPTS, openTranscript, parseInstructions, productSummary, readInstructions, redactor, REVIEW_SCHEMA, runAgent, secretValues, stateSummary, ToolFailure, transcriptName, withReview, type AgentTool, type ReviewVerdict } from "../src/kernel.ts";

/** What every fake answer costs. */
const USAGE = { input: 100, output: 10, cacheRead: 90, cacheWrite: 0 };

function fakeModels(answers: unknown[]) {
  const calls: { role: Role; request: ModelRequest }[] = [];
  const models: Models = {
    async complete<T>(role: Role, request: ModelRequest): Promise<T> {
      calls.push({ role, request });
      const next = answers.shift();
      if (next === undefined) throw new Error("no answer left");
      request.onUsage?.(USAGE);
      return next as T;
    },
  };
  return { models, calls };
}
const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const echo: AgentTool = { name: "echo", description: "Echoes text", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, run: async (a) => `echo: ${String(a.text)}` };

async function transcript() {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runs-"));
  return { dir, t: await openTranscript(dir, "t.jsonl", { now: () => new Date("2026-10-17T10:00:00Z") }) };
}
const lines = async (file: string) => (await readFile(file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

test("runAgent calls tools until done, feeds results back, and writes one transcript line per step", async () => {
  const { models, calls } = fakeModels([decide("echo", { text: "hi" }), done("answer: hi")]);
  const { t } = await transcript();
  const run = await runAgent({ role: "chat", skill: "# Skill\nBe brief.", tools: [echo], input: "say hi", models, transcript: t });
  assert.equal(run.status, "done");
  assert.equal(run.output, "answer: hi");
  assert.equal(run.calls, 2);
  assert.deepEqual(run.tools, ["echo"]);
  assert.equal(calls[0]!.role, "chat");
  assert.match(calls[0]!.request.system, /^# Skill\nBe brief\.\n\nTools[\s\S]*- echo\(text: string\): Echoes text/);
  assert.match(calls[0]!.request.prompt, /^Task: say hi\nTool calls so far:\nnone\n/);
  assert.match(calls[1]!.request.prompt, /1\. echo \{"text":"hi"\}\necho: hi\n/);
  assert.deepEqual(calls[0]!.request.schema, decisionSchema([echo]));
  assert.equal(calls[0]!.request.maxTokens, undefined);
  const big = fakeModels([done("ok")]);
  await runAgent({ role: "writer", skill: "s", tools: [echo], input: "x", models: big.models, transcript: (await transcript()).t, maxTokens: 16_000 });
  assert.equal(big.calls[0]!.request.maxTokens, 16_000);
  const entries = await lines(t.file);
  assert.deepEqual(entries.map((e) => e.kind), ["start", "step", "step", "end"]);
  assert.equal(entries[1]!.tool, "echo");
  assert.deepEqual(entries[1]!.args, { text: "hi" });
  assert.equal(entries[1]!.result, "echo: hi");
  assert.equal(entries[1]!.at, "2026-10-17T10:00:00.000Z");
  assert.equal(typeof (entries[1]!.ms as { model: number }).model, "number");
  assert.deepEqual(entries[1]!.tokens, USAGE, "the step line carries the tokens of its model call");
  assert.equal(entries[3]!.status, "done");
  assert.equal(entries[3]!.calls, 2);
});

test("invalid tool args are rejected before run and an unknown tool is reported; two errors in a row stop the loop", async () => {
  let ran = 0;
  const strict: AgentTool = { ...echo, run: async () => { ran++; return "ok"; } };
  const { models, calls } = fakeModels([decide("echo", { nope: 1 }), done("gave up")]);
  const { t } = await transcript();
  const run = await runAgent({ role: "chat", skill: "s", tools: [strict], input: "x", models, transcript: t });
  assert.equal(ran, 0);
  assert.equal(run.status, "done");
  assert.match(calls[1]!.request.prompt, /invalid arguments for echo: \$\.text is required; \$\.nope is not allowed/);
  const two = fakeModels([decide("nope", {}), decide("echo", { text: 1 })]);
  const stopped = await runAgent({ role: "chat", skill: "s", tools: [strict], input: "x", models: two.models, transcript: (await transcript()).t });
  assert.equal(stopped.status, "error");
  assert.match(stopped.output, /invalid arguments for echo/);
  assert.equal(stopped.calls, 2);
  assert.match(two.calls[1]!.request.prompt, /unknown tool "nope"; call one of echo or set done/);
});

test("a backslash JSON does not allow in a tool's arguments, as a regular expression writes it, reaches the tool as written", async () => {
  const seen: unknown[] = [];
  const grep: AgentTool = { ...echo, name: "grep", schema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"], additionalProperties: false }, run: async (a) => { seen.push(a.pattern); return "ok"; } };
  // As a model writes a pattern in its args: `\(` and `\.` are no JSON escape; `\\d` is one (a backslash, then d), and so is `\t`.
  const args = String.raw`{"pattern":"signUp\(|accounts\.admin|\\d+|a\tb"}`;
  const { models, calls } = fakeModels([{ tool: "grep", args, done: false, output: "" }, done("ok")]);
  const run = await runAgent({ role: "chat", skill: "s", tools: [grep], input: "x", models, transcript: (await transcript()).t });
  assert.equal(run.status, "done");
  assert.deepEqual(seen, [String.raw`signUp\(|accounts\.admin|\d+|a` + "\tb"]);
  assert.doesNotMatch(calls[1]!.request.prompt, /invalid arguments/);
});

test("a tool error is fed back once, then the loop stops; the budget stops it too", async () => {
  const boom: AgentTool = { ...echo, run: async () => { throw new Error("disk full\nmore"); } };
  const { models, calls } = fakeModels([decide("echo", { text: "a" }), done("recovered")]);
  const run = await runAgent({ role: "chat", skill: "s", tools: [boom], input: "x", models, transcript: (await transcript()).t });
  assert.equal(run.status, "done");
  assert.match(calls[1]!.request.prompt, /echo failed: disk full\n/);
  const loop = fakeModels(Array.from({ length: 5 }, () => decide("echo", { text: "a" })));
  const out = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "x", models: loop.models, transcript: (await transcript()).t, budget: 3 });
  assert.equal(out.status, "budget");
  assert.equal(out.calls, 3);
  assert.equal(out.steps.length, 3);
});

test("a tool's failure of what it worked on is the agent's to read whole, and none of the two errors in a row that end a run; a call the agent got wrong still is one", async () => {
  // A step the product did not take, twice in a row: the run goes on, and the next prompt carries every line of the failure.
  const step: AgentTool = { ...echo, run: async (a) => {
    if (a.text === "ok") return "took it";
    throw new ToolFailure(`the page has no ${String(a.text)}\nthe step clicked Next before it failed`);
  } };
  const boom: AgentTool = { name: "boom", description: "Fails", schema: { type: "object", properties: {}, additionalProperties: false }, run: async () => { throw new Error("disk full\nmore"); } };
  const said: string[] = [];
  const { models, calls } = fakeModels([decide("echo", { text: "a" }), decide("echo", { text: "b" }), decide("echo", { text: "ok" }), done("walked")]);
  const run = await runAgent({ role: "chat", skill: "s", tools: [step, boom], input: "x", models, transcript: (await transcript()).t, log: (line) => said.push(line) });
  assert.deepEqual([run.status, run.output, run.calls], ["done", "walked", 4]);
  assert.equal(run.steps[1]!.error, "echo failed: the page has no b\nthe step clicked Next before it failed");
  assert.match(calls[2]!.request.prompt, /\n2\. echo \{"text":"b"\}\necho failed: the page has no b\nthe step clicked Next before it failed\n/);
  assert.deepEqual(said.slice(0, 2), ["echo failed: the page has no a", "echo failed: the page has no b"], "a line of the run's log is one line");
  // Between two calls the agent got wrong, such a failure is a call that ran: the two are not in a row, and the next two are.
  const mixed = fakeModels([decide("boom", {}), decide("echo", { text: "a" }), decide("boom", {}), decide("boom", {}), done("never")]);
  const ended = await runAgent({ role: "chat", skill: "s", tools: [step, boom], input: "x", models: mixed.models, transcript: (await transcript()).t });
  assert.deepEqual([ended.status, ended.output, ended.calls], ["error", "boom failed: disk full", 4]);
});

test("the system prompt carries the product, state, instructions and history; the transcript is redacted", async () => {
  const product = parseProduct("name: Shop\nenvironments:\n  staging: { url: https://s, explore: true }\n  production: { url: https://p, tier: production, mutations: false }\n", {});
  const state = { version: 1 as const, pendingChanges: [], lastRuns: [{ at: "2026-10-17T09:00:00.000Z", projects: ["desktop"], environment: "staging", files: ["tests/a.e2e.ts"], passed: 2, failed: 1, flaky: 0, skipped: 0, failures: [{ title: "a › b", error: "boom" }], heals: [], durationMs: 1000, exitCode: 1 }], knowledge: { repos: ["web"], pages: 4, chunks: 9, lastIndex: "2026-10-17T08:00:00.000Z" } };
  const { models, calls } = fakeModels([done("sk-secret-value is not shown")]);
  const { dir } = await transcript();
  const redacted = await openTranscript(join(dir, "r"), "r.jsonl", { redact: redactor(["sk-secret-value"]) });
  await runAgent({ role: "chat", skill: "s", tools: [], input: "q2", models, transcript: redacted, product, projects: [{ name: "desktop" }, { name: "mobile", device: "iPhone 15" }], state, instructions: "Never pay.", history: [{ question: "q1", answer: "a1" }] });
  const sys = calls[0]!.request.system;
  assert.match(sys, /Product: Shop\nEnvironments: staging https:\/\/s \(dev, mutations on, explore on\); production https:\/\/p \(prod, read-only, explore on\)\nProjects: desktop, mobile \(iPhone 15\)/);
  assert.match(sys, /State: 1 recorded run \(last 2026-10-17T09:00:00.000Z desktop on staging: 2 passed, 1 failed, 0 skipped\); knowledge: 1 repo, 4 crawled pages, 9 indexed chunks \(2026-10-17T08:00:00.000Z\); 0 pending changes/);
  assert.match(sys, /Project instructions \(\.omniqa\/instructions\.md\):\nNever pay\./);
  assert.match(calls[0]!.request.prompt, /^Conversation so far:\nuser: q1\nassistant: a1\n\nTask: q2\n/);
  const text = await readFile(redacted.file, "utf8");
  assert.doesNotMatch(text, /sk-secret-value/);
  assert.match(text, /\[redacted\] is not shown/);
});

test("withReview carries feedback into the next draft, approves on round two, and marks exhaustion needsHuman", async () => {
  const seen: (string | undefined)[] = [];
  const verdicts: ReviewVerdict[] = [{ verdict: "revise", feedback: "cite the run", evidence: "no run named" }, { verdict: "approve", feedback: "", evidence: "run 3 named" }];
  const { t } = await transcript();
  const r = await withReview({ create: async (f) => { seen.push(f); return `draft ${seen.length}`; }, review: async () => verdicts.shift() as ReviewVerdict, transcript: t, label: "explain" });
  assert.deepEqual(r, { draft: "draft 2", verdict: { verdict: "approve", feedback: "", evidence: "run 3 named" }, rounds: 2, needsHuman: false });
  assert.deepEqual(seen, [undefined, "cite the run"]);
  const entries = await lines(t.file);
  assert.deepEqual(entries.map((e) => [e.kind, e.round, e.label]), [["review", 1, "explain"], ["review", 2, "explain"]]);
  const never = await withReview({ create: async () => "d", review: async () => ({ verdict: "revise", feedback: "no", evidence: "" }), maxRounds: 2 });
  assert.equal(never.needsHuman, true);
  assert.equal(never.rounds, 2);
  assert.equal(never.verdict.verdict, "revise");
});

test("a needsHuman verdict ends withReview after its own round, and REVIEW_SCHEMA asks every reviewer for the field", async () => {
  let created = 0;
  const stop: ReviewVerdict = { verdict: "revise", feedback: "the title promises no console errors; no step proves it", evidence: "", needsHuman: true };
  const r = await withReview({ create: async () => `draft ${++created}`, review: async () => stop, maxRounds: 3 });
  assert.deepEqual(r, { draft: "draft 1", verdict: stop, rounds: 1, needsHuman: true });
  assert.equal(created, 1);
  assert.equal(REVIEW_SCHEMA.properties!.needsHuman!.type, "boolean");
  assert.ok(REVIEW_SCHEMA.required!.includes("needsHuman"), "a strict-mode schema lists every property as required");
});

test("the redactor finds a secret in the forms a text carries it in: as it is, JSON-escaped, percent- and form-encoded, in base64, in another case; a tool result is redacted before it is clipped", async () => {
  const secret = 'p@ss w"rd\\1';
  const redact = redactor([secret, "Demo@Shop.Test"]);
  assert.equal(redact(`the page shows ${secret} here`), "the page shows [redacted] here", "as it is, in a plain text");
  assert.equal(redact(JSON.stringify({ p: secret })), '{"p":"[redacted]"}');
  assert.equal(redact(`/login?p=${encodeURIComponent(secret)}&next=1`), "/login?p=[redacted]&next=1");
  assert.equal(redact(new URLSearchParams({ p: secret, q: "1" }).toString()), "p=[redacted]&q=1", "a form's body");
  assert.equal(redact(`token ${Buffer.from(secret).toString("base64")}.`), "token [redacted].");
  assert.equal(redact(`token ${Buffer.from(secret).toString("base64url")}.`), "token [redacted].");
  assert.equal(redact("signed in as demo@shop.test"), "signed in as [redacted]", "a page shows an address in lower case");
  assert.equal(redactor(["abc"])("abc"), "abc", "a value under four characters is no secret to look for");
  // A tool's result is cut at MAX_RESULT: a secret at the cut would keep its head in the transcript.
  const { dir } = await transcript();
  const kept = await openTranscript(join(dir, "c"), "c.jsonl", { redact: redactor(["sk-secret-value"]) });
  const tool: AgentTool = { name: "read", description: "reads", schema: { type: "object", properties: {}, required: [], additionalProperties: false }, run: async () => `${"x".repeat(MAX_RESULT - 6)}sk-secret-value` };
  const { models } = fakeModels([decide("read", {}), done("read it")]);
  await runAgent({ role: "chat", skill: "s", tools: [tool], input: "q", models, transcript: kept });
  assert.doesNotMatch(await readFile(kept.file, "utf8"), /sk-sec/, "no head of the secret at the cut");
});

test("secretValues names the config's env vars; instructions strip HTML comments; transcript names are safe file names", async () => {
  const config = normalizeConfig({ models: { default: { provider: "openai-compatible", model: "m", baseUrl: "http://x", apiKeyEnv: "KEY_A" }, chat: { provider: "anthropic", model: "c" } }, gitHosts: { gitlab: { tokenEnv: "GL_TOKEN" } }, changelog: { host: "gitlab", repo: "g/p", webhookSecretEnv: "HOOK" } }, () => undefined);
  assert.deepEqual(secretValues(config, { KEY_A: "aaaa", ANTHROPIC_API_KEY: "bbbb", GL_TOKEN: "cccc", HOOK: "dd", OTHER: "eeee" }), ["aaaa", "bbbb", "cccc"]);
  // A git host the config names no variable for reads its default one, as does the device proxy; a CI job has them set.
  assert.deepEqual(secretValues(config, { GITHUB_TOKEN: "ghp_default", GITLAB_TOKEN: "glpat_default", AGENT_DEVICE_DAEMON_AUTH_TOKEN: "device-token" }).toSorted(), ["device-token", "ghp_default", "glpat_default"]);
  assert.equal(redactor(['a"b\\c'])('{"x":"a\\"b\\\\c"}'), '{"x":"[redacted]"}');
  assert.equal(parseInstructions("<!-- hidden -->\n\nKeep it short.\n<!-- a\nb -->"), "Keep it short.");
  assert.equal(parseInstructions("<!-- only comments -->"), undefined);
  const dir = await mkdtemp(join(tmpdir(), "omniqa-instr-"));
  assert.equal(await readInstructions(dir), undefined);
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, ".omniqa", "instructions.md"), "Pay nothing.\n");
  assert.equal(await readInstructions(dir), "Pay nothing.");
  assert.equal(transcriptName("chat", new Date("2026-10-17T10:23:45.123Z")), "2026-10-17T10-23-45-123Z-chat.jsonl");
  assert.equal(stateSummary({ version: 1, pendingChanges: [] }), "State: no recorded runs; knowledge: none yet; 0 pending changes");
  assert.equal(productSummary(parseProduct("name: S\nenvironments:\n  dev: { url: https://d }\n", {})), "Product: S\nEnvironments: dev https://d (dev, mutations on, explore on)");
});

test("productSummary says where a product has a mailbox: each test reads the letters of an address of its own", () => {
  const product = parseProduct('name: S\nenvironments:\n  dev: { url: https://d }\nmailbox: { url: https://mail.test, address: "qa_{random}@mail.test" }\n', {});
  assert.equal(productSummary(product).split("\n")[2], "Mailbox: each test has an address of its own and reads its letters (the mail steps); signUp signs up at it");
});

test("productSummary names device projects with their platform and app", () => {
  assert.match(productSummary(parseProduct("name: S\nenvironments:\n  dev: { url: https://d }\n", {}), [{ name: "desktop" }, { name: "ios", platform: "ios", app: "com.apple.MobileAddressBook" }]), /\nProjects: desktop, ios \(ios com\.apple\.MobileAddressBook\)$/);
});

test("budgeted counts calls and refuses the one that would exceed the limit", async () => {
  const { models } = fakeModels([{ a: 1 }, { a: 2 }, { a: 3 }]);
  const b = budgeted(models, 2);
  const request = { system: "s", prompt: "p", schema: { type: "object" as const } };
  await b.models.complete("chat", request);
  await b.models.complete("chat", request);
  assert.deepEqual([b.used, b.limit], [2, 2]);
  assert.deepEqual(b.usage, { chat: { input: 200, output: 20, cacheRead: 180, cacheWrite: 0 } }, "the tokens are summed per role");
  await assert.rejects(b.models.complete("chat", request), (e: Error) => e instanceof BudgetExceeded && e.message === "model call budget of 2 reached (used 2); raise it with --budget");
  assert.equal(b.used, 2, "the refused call is not counted");
});

test("charge counts calls made elsewhere against the budget", async () => {
  const { models } = fakeModels([{ a: 1 }, { a: 2 }]);
  const b = budgeted(models, 3);
  const request = { system: "s", prompt: "p", schema: { type: "object" as const } };
  await b.models.complete("chat", request);
  b.charge(2);
  assert.equal(b.used, 3);
  assert.deepEqual(b.usage, { chat: USAGE }, "a charged call brings no token counts");
  await assert.rejects(b.models.complete("chat", request), BudgetExceeded);
});

test("every step's prompt says how many model calls are left, and the last one that it is the last: an agent that is not told reads until the budget ends its run", async () => {
  const { models, calls } = fakeModels(Array.from({ length: 3 }, () => decide("echo", { text: "a" })));
  const out = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "x", models, transcript: (await transcript()).t, budget: 3 });
  assert.equal(out.status, "budget");
  assert.match(calls[0]!.request.prompt, /\nnone\nModel calls left: 3, this one included\.\n\nDecide: /);
  assert.match(calls[1]!.request.prompt, /\nModel calls left: 2, this one included\.\n\nDecide: /);
  assert.match(calls[2]!.request.prompt, /\nThis is the last model call: finish the task with it\.\n\nDecide: /);
});

test("a run says when each model call starts, with its number, before the model is asked: what a long run shows of itself while it waits for an answer", async () => {
  const { models, calls } = fakeModels([decide("echo", { text: "a" }), new ModelDeclined("no"), done("ok")]);
  const seen: [number, number][] = [];
  const declining: Models = { complete: async (role, request) => {
    const answer = await models.complete(role, request);
    if (answer instanceof ModelDeclined) throw answer;
    return answer as never;
  } };
  const out = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "x", models: declining, transcript: (await transcript()).t, onCall: (n) => seen.push([n, calls.length]) });
  assert.equal(out.status, "done");
  // Each number once, a declined call among them, and each before its call reached the model.
  assert.deepEqual(seen, [[1, 0], [2, 1], [3, 2]]);
});

test("every call of an agent says where its prompt can be cut for a provider's cache: after the task and after each step so far, the text before a cut being word for word what the call before sent", async () => {
  const { models, calls } = fakeModels([decide("echo", { text: "a" }), decide("echo", { text: "b" }), done("ok")]);
  const { t } = await transcript();
  await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models, transcript: t });
  const pieces = (r: ModelRequest) => (r.cuts ?? []).map((end, i, all) => r.prompt.slice(all[i - 1] ?? 0, end));
  assert.deepEqual(pieces(calls[0]!.request), ["Task: go\nTool calls so far:\n"], "\"none\" is gone from the next call's prompt, so it is after the cut");
  assert.deepEqual(pieces(calls[1]!.request), ["Task: go\nTool calls so far:\n", "1. echo {\"text\":\"a\"}\necho: a\n"]);
  assert.deepEqual(pieces(calls[2]!.request), [...pieces(calls[1]!.request), "2. echo {\"text\":\"b\"}\necho: b\n"]);
  assert.match(calls[2]!.request.prompt.slice(calls[2]!.request.cuts!.at(-1)), /^Model calls left: 18, this one included\.\n\nDecide: /, "what changes with every call comes after the last cut");
  // An agent that shortens its older results names its cuts too: between two shortenings its prompt only grows.
  const short = fakeModels([decide("echo", { text: "a" }), done("ok")]);
  await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models: short.models, transcript: (await transcript()).t, recent: 1 });
  assert.equal(short.calls[1]!.request.cuts?.length, 2);
});

test("an agent that keeps its newest results whole cuts the older ones a block at a time: what a call sent is word for word in the next call's prompt until a block ends", async () => {
  const long: AgentTool = { name: "long", description: "A long result", schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false }, run: async (a) => `${String(a.n)}:${"x".repeat(400)}` };
  const { models, calls } = fakeModels(Array.from({ length: 7 }, (_, i) => decide("long", { n: i + 1 })));
  await runAgent({ role: "chat", skill: "s", tools: [long], input: "go", models, transcript: (await transcript()).t, budget: 7, recent: 2 });
  const prompt = (n: number): string => calls[n - 1]!.request.prompt;
  // Call n is made with n - 1 steps taken. With recent: 2, two or three results are whole once there are two.
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => prompt(n).split("x".repeat(400)).length - 1), [0, 1, 2, 3, 2, 3, 2]);
  // The text before a call's last cut starts the next call's prompt, except where a block ended in between (calls 4 to 5, 6 to 7).
  const stable = (n: number): boolean => prompt(n + 1).startsWith(prompt(n).slice(0, calls[n - 1]!.request.cuts!.at(-1)));
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(stable), [true, true, true, false, true, false]);
  // The cuts: one after the task and the steps cut for good, then one after each whole step.
  const pieces = (calls[4]!.request.cuts ?? []).map((end, i, all) => prompt(5).slice(all[i - 1] ?? 0, end));
  assert.equal(pieces.length, 3);
  assert.match(pieces[0]!, /^Task: go\nTool calls so far:\n1\. long \{"n":1\}\n1:x{298}\n… cut: 102 more characters of an older result\n2\. long \{"n":2\}\n2:x{298}\n… cut: 102 more characters of an older result\n$/);
  assert.match(pieces[1]!, /^3\. long \{"n":3\}\n3:x{400}\n$/);
});

test("a long run: a tool marked final ends it with its result, each step's prompt says what is left, and only the newest results stay whole", async () => {
  const stop: AgentTool = { name: "stop", description: "Ends the run", schema: { type: "object", properties: { tried: { type: "string" } }, required: ["tried"], additionalProperties: false }, final: true, run: async (a) => `tried: ${String(a.tried)}` };
  const long: AgentTool = { name: "long", description: "A long result", schema: { type: "object", properties: {}, additionalProperties: false }, run: async () => "x".repeat(1000) };
  const { models, calls } = fakeModels([decide("long", {}), decide("long", {}), decide("long", {}), decide("stop", { tried: "the cart" }), done("never asked")]);
  const { t } = await transcript();
  const run = await runAgent({ role: "chat", skill: "s", tools: [long, stop], input: "go", models, transcript: t, budget: 10, status: (left) => `Left: ${left} model calls.`, recent: 1 });
  assert.deepEqual([run.status, run.output, run.calls], ["done", "tried: the cart", 4]);
  assert.deepEqual(run.tools, ["long", "stop"]);
  assert.match(calls[0]!.request.prompt, /\nLeft: 10 model calls\.\n\nDecide: /);
  assert.ok(!calls[0]!.request.prompt.includes("Model calls left"), "a run's own line takes the place of the kernel's");
  assert.match(calls[3]!.request.prompt, /\nLeft: 7 model calls\.\n\nDecide: /);
  // The newest result is whole; an older one is its first 300 characters, and the transcript keeps every one whole.
  const prompt = calls[3]!.request.prompt;
  assert.equal(prompt.split("x".repeat(1000)).length - 1, 1);
  assert.ok(prompt.includes(`1. long {}\n${"x".repeat(300)}\n… cut: 700 more characters of an older result\n2. long {}\n`), prompt.slice(0, 500));
  assert.deepEqual((await lines(t.file)).filter((e) => e.kind === "step").map((e) => String(e.result).length), [1000, 1000, 1000, 15]);
  // A final tool that fails ends nothing: its error is fed back like any other.
  const failing: AgentTool = { ...stop, run: async () => Promise.reject(new Error("not yet")) };
  const again = fakeModels([decide("stop", { tried: "x" }), done("after all")]);
  const second = await runAgent({ role: "chat", skill: "s", tools: [failing], input: "go", models: again.models, transcript: (await transcript()).t });
  assert.deepEqual([second.status, second.output], ["done", "after all"]);
  assert.match(again.calls[1]!.request.prompt, /stop failed: not yet/);
});

/** Answers in turn; an Error is thrown as the model layer throws it, and each answer names the model that gave it. */
function answering(answers: unknown[], names: string[]) {
  const calls: ModelRequest[] = [];
  const models: Models = {
    async complete<T>(_role: Role, request: ModelRequest): Promise<T> {
      calls.push(request);
      const next = answers.shift();
      if (next instanceof Error) throw next;
      request.onAnswer?.({ model: names.shift() ?? "first" });
      return next as T;
    },
  };
  return { models, calls };
}

test("an answer that cannot be used is an outcome of its step, as a decline is: the next prompt says what was wrong and the run goes on with what it did; two in a row end the run, which says the reason without a word of the answer", async () => {
  const cut = "m was cut off at the output limit of 4096 tokens, its reasoning included, before it finished its answer";
  const { models, calls } = answering([decide("echo", { text: "a" }), new UnusableAnswer(cut), decide("echo", { text: "b" }), done("ok")], ["first", "first", "first"]);
  const { t } = await transcript();
  const run = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models, transcript: t });
  assert.deepEqual([run.status, run.output, run.calls, run.declined], ["done", "ok", 4, 0]);
  assert.ok(calls[2]!.prompt.includes(`1. echo {"text":"a"}\necho: a\n2. (no decision)\nthe answer to this step could not be used, so decide again (an answer that was cut off needs less in it): ${cut}\nModel calls left: 18, this one included.\n\nDecide: `), calls[2]!.prompt);
  assert.deepEqual((await lines(t.file)).filter((e) => e.kind === "step").map((e) => e.unusable), [undefined, true, undefined, undefined]);
  // Twice in a row the model will not get this step out: the run ends there, with what it did before, and its last word is the reason alone.
  const garbled = new UnusableAnswer("model answer is not JSON", '{"tool":"send_request","args":"{\\"path\\":\\"/app/login');
  const twice = answering([decide("echo", { text: "a" }), garbled, garbled, done("never")], []);
  const kept = await transcript();
  const ended = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models: twice.models, transcript: kept.t });
  assert.deepEqual([ended.status, ended.output, ended.calls, ended.tools], ["error", "the model's answer could not be used two steps in a row: model answer is not JSON", 3, ["echo"]]);
  // The answer's start is in the transcript, where the next step read it.
  assert.match(String((await lines(kept.t.file)).filter((e) => e.kind === "step").at(-1)!.error), /could not be used.*\/app\/login/);
});

test("a model that declines a step is an outcome of that step: it is recorded, the next prompt says so and the run goes on; twice in a row ends the run; a run says which models answered", async () => {
  const { models, calls } = answering([decide("echo", { text: "a" }), new ModelDeclined("first", "refusal"), decide("echo", { text: "b" }), done("ok")], ["first", "second", "first"]);
  const { t } = await transcript();
  const run = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models, transcript: t });
  assert.deepEqual([run.status, run.output, run.calls, run.declined], ["done", "ok", 4, 1]);
  assert.deepEqual(run.answered, { first: 2, second: 1 });
  assert.match(calls[2]!.prompt, /1\. echo \{"text":"a"\}\necho: a\n2\. \(no decision\)\nthe model declined this step: first declined the request \(refusal\)\nModel calls left: 18, this one included\.\n\nDecide: /);
  const steps = (await lines(t.file)).filter((e) => e.kind === "step");
  assert.deepEqual(steps.map((e) => [e.declined, e.model]), [[undefined, "first"], [true, undefined], [undefined, "second"], [undefined, "first"]]);
  // A model that declines twice in a row will not do this task: the run ends there, with what it did before.
  const twice = answering([decide("echo", { text: "a" }), new ModelDeclined("first"), new ModelDeclined("first"), done("never")], []);
  const ended = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models: twice.models, transcript: (await transcript()).t });
  assert.deepEqual([ended.status, ended.output, ended.calls, ended.declined], ["error", "the model declined two steps in a row", 3, 2]);
  assert.deepEqual(ended.tools, ["echo"]);
  // Any other failure of a model call is still the caller's.
  const broken = answering([new Error("HTTP 402")], []);
  await assert.rejects(runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models: broken.models, transcript: (await transcript()).t }), /HTTP 402/);
});

test("a done while the caller's work is still open is said back once: the next prompt says what is open and the run goes on; a done repeated right after it is the agent's answer", async () => {
  // As a writer's model answered after the ninth step of a walk: done, and in the answer's place a request for its next turn.
  let open = true;
  const close: AgentTool = { name: "close", description: "Closes", schema: { type: "object", properties: {}, additionalProperties: false }, run: async () => { open = false; return "closed"; } };
  const unfinished = () => (open ? "the session is still open" : undefined);
  const { models, calls } = fakeModels([decide("echo", { text: "a" }), done("I need continue walking. Please provide the next tool turn."), decide("close", {}), done("walked")]);
  const { t } = await transcript();
  const said: string[] = [];
  const run = await runAgent({ role: "chat", skill: "s", tools: [echo, close], input: "go", models, transcript: t, unfinished, log: (line) => said.push(line) });
  assert.deepEqual([run.status, run.output, run.calls, run.tools], ["done", "walked", 4, ["echo", "close"]]);
  assert.ok(calls[2]!.request.prompt.includes('1. echo {"text":"a"}\necho: a\n2. done\ndone was not taken: the session is still open\nModel calls left: 18, this one included.\n\nDecide: '), calls[2]!.request.prompt);
  assert.deepEqual((await lines(t.file)).filter((e) => e.kind === "step").map((e) => e.error), [undefined, "done was not taken: the session is still open", undefined, undefined]);
  assert.equal(said[1], "done was not taken: the session is still open");
  // An agent that means it says done once more, and that is its answer: with the work still open, as it was.
  const twice = fakeModels([done("it cannot be done"), done("it cannot be done"), done("never")]);
  const ended = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models: twice.models, transcript: (await transcript()).t, unfinished: () => "the session is still open" });
  assert.deepEqual([ended.status, ended.output, ended.calls], ["done", "it cannot be done", 2]);
  // Said back once in a row, not once a run: after a tool call, a done in the middle is said back again.
  const again = fakeModels([done("next turn, please"), decide("echo", { text: "a" }), done("next turn, please"), decide("echo", { text: "b" }), done("still open")]);
  const stopped = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models: again.models, transcript: (await transcript()).t, unfinished: () => "the session is still open", budget: 4 });
  assert.deepEqual([stopped.status, stopped.calls], ["budget", 4]);
});

/** The transcript of the cap's test that was written `i` seconds in: a chat's name does not start with its time, and the others' count down, so a name says nothing of the age. */
const agedName = (i: number): string => (i % 2 === 0 ? `chat-${i}.jsonl` : `${99 - i}-write.jsonl`);

test("a folder keeps its last 50 transcripts: opening one more takes the oldest away, by when they were last written, and leaves every other file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-runs-"));
  // Two more than the folder keeps, the lower the number the older.
  const aged = async (file: string, i: number): Promise<void> => {
    await writeFile(join(dir, file), "{}\n");
    await utimes(join(dir, file), new Date(1_800_000_000_000 + i * 1000), new Date(1_800_000_000_000 + i * 1000));
  };
  for (let i = 0; i < MAX_TRANSCRIPTS + 2; i++) await aged(agedName(i), i);
  // Older than all of them, and no transcript: a sync's report, the folder of the files an init kept.
  await aged("old-sync.md", -1);
  await mkdir(join(dir, "old-init"));
  const opened = await openTranscript(dir, "new.jsonl");
  await opened.append({ kind: "start" });
  const left = await readdir(dir);
  assert.equal(left.filter((f) => f.endsWith(".jsonl")).length, MAX_TRANSCRIPTS, "with the one just opened");
  assert.deepEqual([0, 1, 2, 3].map((i) => left.includes(agedName(i))), [false, false, false, true], "the three oldest left");
  assert.deepEqual(["old-sync.md", "old-init", "new.jsonl"].map((f) => left.includes(f)), [true, true, true]);
  // A transcript opened again under its name is no new one, and a folder under the cap loses nothing.
  await openTranscript(dir, "new.jsonl");
  assert.equal((await readdir(dir)).filter((f) => f.endsWith(".jsonl")).length, MAX_TRANSCRIPTS);
  const few = await mkdtemp(join(tmpdir(), "omniqa-runs-"));
  await writeFile(join(few, "a.jsonl"), "{}\n");
  await openTranscript(few, "b.jsonl");
  assert.deepEqual(await readdir(few), ["a.jsonl"]);
});

test("a step keeps the provider that answered it, where the model layer says one", async () => {
  const models: Models = {
    async complete<T>(_role: Role, request: ModelRequest): Promise<T> {
      request.onAnswer?.({ model: "m", provider: "Wafer" });
      return done("ok") as T;
    },
  };
  const { t } = await transcript();
  const run = await runAgent({ role: "chat", skill: "s", tools: [echo], input: "go", models, transcript: t });
  assert.equal(run.steps[0]?.provider, "Wafer");
  assert.equal((await lines(t.file)).find((e) => e.kind === "step")?.provider, "Wafer");
});
