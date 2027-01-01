import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { buildPlan, recordKnowledge, stepKey, writePlan, type ModelRequest } from "@omniqa/core";
import { openSession } from "../src/mcp/session.ts";
import { cleanEnv, cliPath, fakeModelServer, fakeProject, filesHolding, runCli, serve, shopSite, type FakeModelServer } from "./helpers.ts";

interface Reply {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}
interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

const version = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

const children: ChildProcess[] = [];

/** `omniqa mcp` as a client sees it: one process, requests answered in order, every stdout line kept for inspection. */
function mcpClient(dir: string, env: NodeJS.ProcessEnv = {}) {
  const child: ChildProcess = spawn(process.execPath, ["--no-env-file", cliPath, "mcp"], { cwd: dir, env: { ...cleanEnv, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  const lines: string[] = [];
  const waiting: ((line: string) => void)[] = [];
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  createInterface({ input: child.stdout! }).on("line", (line) => {
    lines.push(line);
    waiting.shift()?.(line);
  });
  const next = () => new Promise<Reply>((resolve) => waiting.push((line) => resolve(JSON.parse(line) as Reply)));
  const send = (raw: string) => child.stdin!.write(`${raw}\n`);
  let n = 0;
  const raw = (line: string): Promise<Reply> => {
    const reply = next();
    send(line);
    return reply;
  };
  const request = (method: string, params?: unknown): Promise<Reply> => raw(JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }));
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const r = await request("tools/call", { name, arguments: args });
    assert.equal(r.error, undefined, JSON.stringify(r.error));
    return r.result as unknown as ToolResult;
  };
  return {
    lines,
    get stderr() {
      return stderr;
    },
    raw,
    request,
    notify: (method: string, params?: unknown) => send(JSON.stringify({ jsonrpc: "2.0", method, params })),
    call,
    /** A successful tool call's text. */
    async text(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const r = await call(name, args);
      assert.notEqual(r.isError, true, r.content[0]?.text);
      return r.content.map((c) => c.text).join("\n");
    },
    /** A failed tool call's text. */
    async fails(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const r = await call(name, args);
      assert.equal(r.isError, true, r.content[0]?.text);
      return r.content.map((c) => c.text).join("\n");
    },
    close(): Promise<number | null> {
      child.stdin!.end();
      return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
    },
  };
}

let site: { url: string; close(): void };
let models: FakeModelServer;
let dir: string;

before(async () => {
  site = await shopSite();
  models = await fakeModelServer();
  dir = await fakeProject(site.url, models);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${site.url}, explore: true, replay: true, deny: [/about] }\n  prod: { url: ${site.url}, tier: production, explore: false }\naccounts:\n  free: { email: a@b.test, password: pw }\n  pro: { email: p@b.test, password: pw, environments: [prod] }\n`);
});
after(async () => {
  // A server left behind by a failed assertion would keep the runner alive.
  for (const child of children) child.kill();
  site.close();
  await models.close();
});

test("the server speaks MCP 2025-11-25 over stdio: initialize, ping, tools/list, JSON-RPC errors, nothing else on stdout", async () => {
  const c = mcpClient(dir);
  const init = await c.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  assert.equal(init.result?.protocolVersion, "2025-11-25");
  assert.deepEqual(init.result?.capabilities, { tools: {} });
  assert.deepEqual(init.result?.serverInfo, { name: "omniqa", version });
  assert.match(String(init.result?.instructions), /omniqa_open/);
  c.notify("notifications/initialized");
  assert.deepEqual((await c.request("ping")).result, {});
  assert.equal((await c.request("initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "t", version: "0" } })).result?.protocolVersion, "2025-11-25");
  assert.equal((await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } })).result?.protocolVersion, "2025-06-18");
  const list = await c.request("tools/list");
  const tools = list.result?.tools as { name: string; description: string; inputSchema: { type: string } }[];
  assert.deepEqual(tools.map((t) => t.name), ["omniqa_product", "omniqa_search", "omniqa_status", "omniqa_plan", "omniqa_plan_review", "omniqa_coverage", "omniqa_scheme", "omniqa_sync", "omniqa_ask", "omniqa_write", "omniqa_test", "omniqa_generate", "omniqa_crawl", "omniqa_open", "omniqa_login", "omniqa_do", "omniqa_assert", "omniqa_snapshot", "omniqa_close"]);
  assert.ok(tools.every((t) => t.description.length > 20 && t.inputSchema.type === "object"));
  // What a client's model reads says what the tools do: no argument a tool does not have, no rule that is not the agent's.
  const said = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
  assert.doesNotMatch(String(init.result?.instructions), /tier: --tier/, "omniqa_test has no tier argument");
  assert.match(String(init.result?.instructions), /omniqa_test runs the suite or the files it is given \(env names the environment\)/);
  assert.match(said("omniqa_ask"), /never heals on a production-tier environment whose explore is off\./);
  assert.match(said("omniqa_write"), /walked in a browser session on its own tier \(a prod case on a production-tier environment that explores\),/);
  assert.deepEqual((await c.request("server/discover", { _meta: {} })).error, { code: -32601, message: "Method not found: server/discover" });
  assert.deepEqual(await c.raw("{not json"), { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  assert.deepEqual((await c.raw('{"id": 7, "method": "ping"}')).error, { code: -32600, message: "Invalid Request" });
  assert.deepEqual((await c.raw('[{"jsonrpc":"2.0","id":8,"method":"ping"}]')).error, { code: -32600, message: "Invalid Request" });
  assert.deepEqual((await c.request("tools/call", { name: "nope", arguments: {} })).error, { code: -32602, message: "Unknown tool: nope" });
  const missing = await c.request("tools/call", { name: "omniqa_search", arguments: {} });
  assert.equal(missing.error?.code, -32602);
  assert.match(missing.error?.message ?? "", /Invalid arguments for omniqa_search: \$\.query is required/);
  assert.deepEqual(missing.error?.data, ["$.query is required"]);
  assert.equal((await c.request("tools/call", { name: "omniqa_search", arguments: { query: 1 } })).error?.code, -32602);
  assert.equal((await c.request("tools/call", { name: "omniqa_search", arguments: { query: "x", extra: 1 } })).error?.code, -32602);
  assert.equal(await c.close(), 0);
  for (const line of c.lines) JSON.parse(line);
  assert.match(c.stderr, /omniqa mcp: serving 19 tools for .* \(MCP 2025-11-25\)/);
});

test("omniqa_product names environments, projects and accounts without values; omniqa_search needs knowledge, then finds it", async () => {
  const c = mcpClient(dir);
  const product = await c.text("omniqa_product");
  assert.match(product, /^product: Shop\nenvironments:\n  staging: http:\/\/127\.0\.0\.1:\d+ \(dev, explore on, replay on, deny: \/about\)\n  prod: http:\/\/127\.0\.0\.1:\d+ \(prod, explore off, replay on\)\nprojects: desktop\nroles: none\naccounts: free \(email, password\), pro \(email, password; on prod only\)$/);
  assert.doesNotMatch(product, /a@b\.test|\bpw\b/);
  assert.equal(await c.fails("omniqa_search", { query: "chips" }), "no knowledge yet: run omniqa ingest or omniqa crawl first");
  await mkdir(join(dir, ".omniqa", "knowledge"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "shop.md"), "## Chips\n\nBuy chips on /chips.\n\n## About\n\nNothing here.\n");
  assert.equal(await c.text("omniqa_search", { query: "how does a user buy chips?", limit: 3 }), '1 hit for "how does a user buy chips?"\n### shop.md › Chips\nBuy chips on /chips.');
  assert.equal(await c.close(), 0);
});

test("omniqa_status is the status command's text and omniqa_ask runs the QA agent, naming its tools and model calls", async () => {
  const c = mcpClient(dir);
  assert.equal(await c.fails("omniqa_plan"), "no plan at tests/plan.md yet: run omniqa plan");
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: [], routes: ["/"] }] }] }, { product: "Shop", date: "2026-10-17" }));
  assert.match(await c.text("omniqa_plan"), /^Plan: 1 suite, 1 case \(dev 1, prod 0; P0 1, P1 0, P2 0; e2e 1, api 0\); 0 of 1 written; draft \(unreviewed\)\n\n# Test plan: Shop\n/);
  await rm(join(dir, "tests", "plan.md"));
  assert.equal(await c.fails("omniqa_scheme"), "no scheme at .omniqa/knowledge/scheme.md yet: run omniqa knowledge build");
  await mkdir(join(dir, ".omniqa", "knowledge"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "knowledge", "scheme.md"), "# Product scheme: Shop\n<!-- knowledge: shop abc1234 2026-10-17T18:00:00.000Z -->\n\n## Overview\n\nA shop.\n");
  await recordKnowledge(dir, { commit: "shop abc1234", builtAt: "2026-10-17T18:00:00.000Z", scheme: "draft" });
  assert.match(await c.text("omniqa_scheme"), /^Scheme: draft \(knowledge commit shop abc1234, built 2026-10-17T18:00:00\.000Z\)\n\n# Product scheme: Shop\n/);
  await rm(join(dir, ".omniqa", "knowledge", "scheme.md"));
  const status = await c.text("omniqa_status");
  assert.match(status, /^Shop — environments: staging [^\n]+ \(dev, explore on, replay on\); prod [^\n]+ \(prod, explore off, replay on\)\nProjects: desktop\nTests \(tests\//);
  models.script("chat", [{ tool: "status", args: "{}", done: false, output: "" }, { tool: "", args: "{}", done: true, output: "One project, desktop." }]);
  assert.equal(await c.text("omniqa_ask", { question: "which projects are there?" }), "One project, desktop.\n\ntools: status · 2 model calls");
  assert.equal((await c.request("tools/call", { name: "omniqa_ask", arguments: {} })).error?.code, -32602);
  assert.equal(await c.close(), 0);
});

test("omniqa_crawl, omniqa_generate and omniqa_test run the CLI as a child and summarize", async () => {
  const c = mcpClient(dir);
  const crawled = await c.text("omniqa_crawl", { maxPages: 5 });
  assert.match(crawled, /^crawled \d+ pages of http:\/\/127\.0\.0\.1:\d+ as free: \d+ added, 0 removed, 0 changed\nindexed \d+ chunks from \d+ files\n\n# Changed pages\n[\s\S]*## Added\n\n- `\/`\n/);
  models.writerAnswer = { tests: [{ file: "flows", title: "guest can add to cart", steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Add to cart"' }, { kind: "assert", value: "the cart shows one item" }] }] };
  const generated = await c.text("omniqa_generate", { fromCrawl: true, maxTests: 2 });
  assert.match(generated, /^generated \d+ tests in \d+ files on staging; \d+ kept, \d+ dropped/);
  assert.match(generated, /tests\/smoke\/flows\.e2e\.ts \(1 test\)/);
  assert.match(await c.fails("omniqa_generate", { fromCrawl: true }), /already exists?; re-run with --force/);
  await writeFile(join(dir, "tests", "red.e2e.ts"), 'import { test, expect } from "omniqa/test";\n\ntest("fails", async () => {\n  expect(1).toBe(2);\n});\n');
  const ran = await c.text("omniqa_test", { files: ["tests/smoke/flows.e2e.ts", "tests/red.e2e.ts"] });
  assert.match(ran, /^1 passed, 1 failed, 0 flaky, 0 skipped in \d+(\.\d)? s \(omniqa test exited 1\)\nFailed:\n  - red\.e2e\.ts › fails: Error: expect\(received\)\.toBe\(expected\)/);
  assert.doesNotMatch(ran, /Heals:/);
  assert.match(await c.fails("omniqa_test", { env: "nope" }), /unknown environment "nope"/);
  // files are files of the project: a flag among them would switch on what the tool's own arguments do not offer, and a path out of the project would run a file from anywhere.
  assert.match(await c.fails("omniqa_test", { files: ["tests/red.e2e.ts", "--persist", "--allow-explore=production"] }), /refused: files takes test files and directories under tests\/, and "--persist" is a flag/);
  for (const file of ["../outside/evil.e2e.ts", "node_modules/omniqa/x.e2e.ts", ".omniqa/repos/web/e2e/login.e2e.ts"]) {
    assert.match(await c.fails("omniqa_test", { files: [file] }), new RegExp(`refused: files takes test files and directories under tests/, and ${JSON.stringify(file).replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")} is outside it`), file);
  }
  // A scenario is the words of a scenario, whatever they look like: one that reads as a flag is not one.
  const asked = models.calls.filter((role) => role === "writer").length;
  await c.call("omniqa_generate", { scenario: "--help" });
  assert.equal(models.calls.filter((role) => role === "writer").length, asked + 1, "the writer is asked for that scenario, where the command would have printed its usage");
  assert.match(models.lastPrompt("writer"), /--help/);
  assert.equal(await c.close(), 0);
});

test("a browser session authors a test: do and assert record, a failed step stays out, close returns the spec and a recording that replays keyless", async () => {
  const c = mcpClient(dir);
  assert.equal(await c.fails("omniqa_do", { intent: "x" }), "no browser session is open; call omniqa_open first");
  const opened = await c.text("omniqa_open", { title: "guest can add to cart" });
  assert.match(opened, /^opened staging \(http:\/\/127\.0\.0\.1:\d+\) on desktop as a guest; title "guest can add to cart"; explore on; deny: \/about\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.equal(await c.fails("omniqa_open"), "a browser session is already open; call omniqa_close first");
  const did = await c.text("omniqa_do", { intent: 'click "Add to cart"' });
  assert.match(did, /^omniqa: recorded step 1 \("click \\"Add to cart\\""\) on desktop: 2 model calls\n1\. click button "Add to cart"\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.equal(await c.fails("omniqa_do", { intent: 'click "Nonexistent"' }), 'blocked at step 2 ("click \\"Nonexistent\\"") on desktop: nothing on the page matches Nonexistent');
  // An assert that was given time for a slow result keeps it in the spec.
  assert.equal(await c.text("omniqa_assert", { claim: "the cart shows one item", timeout: 2_000 }), 'omniqa: verified step 3 ("the cart shows one item") on desktop: "Cart: 1 item" (1 model call)\nholds: "Cart: 1 item"');
  assert.match(await c.fails("omniqa_assert", { claim: "a price filter is offered" }), /^assertion failed at step 4 \("a price filter is offered"\) on desktop: nothing on the page mentions it$/);
  const snap = await c.text("omniqa_snapshot");
  assert.match(snap, /^Page: http:\/\/127\.0\.0\.1:\d+\/ — Shop\nElements:\n/);
  assert.match(snap, /\ne\d+ \| button \| Add to cart\n/);
  assert.match(snap, /\nVisible text:\n[\s\S]*Cart: 1 item/);
  const closed = await c.text("omniqa_close");
  const [spec, rest] = closed.split("\nRecording, to save as tests/__recordings__/dev/e2e/<file>.json for the spec saved as tests/dev/e2e/<file>.e2e.ts (the folder of the tier it was walked on):\n");
  assert.match(spec as string, /^\/\/ Generated by omniqa mcp \(staging session\) on \d{4}-\d\d-\d\dT/);
  assert.match(spec as string, /\nimport \{ test \} from "omniqa\/test";\n\ntest\("guest can add to cart", async \(\{ page, agent \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Add to cart\\""\);\n  await agent\.assert\("the cart shows one item", \{ timeout: 2_000 \}\);\n\}\);\n$/);
  const steps = (JSON.parse(rest as string) as Record<string, Record<string, { intent?: string; claim?: string; evidence?: string }>>)["guest can add to cart"] as Record<string, { intent?: string; claim?: string; evidence?: string }>;
  assert.deepEqual(Object.keys(steps).map((k) => k.split(":")[0]), ["0", "1"], "renumbered: the blocked step and the failed assert left no gap");
  assert.equal(Object.values(steps)[0]?.intent, 'click "Add to cart"');
  assert.equal(Object.values(steps)[1]?.evidence, "Cart: 1 item");
  assert.equal(await c.close(), 0);
  await mkdir(join(dir, "tests", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "e2e", "authored.e2e.ts"), spec as string);
  await mkdir(join(dir, "tests", "__recordings__", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "__recordings__", "dev", "e2e", "authored.json"), `${rest}\n`);
  const calls = models.calls.length;
  const replay = await runCli(["test", "tests/dev/e2e/authored.e2e.ts"], dir, { OPENAI_API_KEY: "invalid" });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.match(replay.stdout, /1 passed/);
  assert.equal(models.calls.length, calls, "the authored test replayed with zero model calls");
});

test("a session runs a steps function in one call, as agent.steps.<name>() runs it in a test: its steps in the function's own recording of the tier, the call one step of the session's, and the next session replays them with no model", async (t) => {
  const project = await fakeProject(site.url, models);
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, "tests", "steps"), { recursive: true });
  await writeFile(join(project, "tests", "steps", "cart.ts"), 'export async function addToCart({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.assert("the cart shows one item");\n}\n\nexport async function addSome({ agent }, count) {\n  await agent.do("add " + count);\n}\n\nexport async function lost({ agent }) {\n  await agent.do("click \\"Add to cart\\"");\n  await agent.do("click \\"Nonexistent\\"");\n}\n\nexport async function twice({ agent }) {\n  await agent.steps.addToCart();\n}\n');
  const first = await openSession({ cwd: project, title: "a guest fills the cart", log: () => undefined });
  t.after(() => first.close().catch(() => undefined));
  assert.match(await first.steps("addToCart"), /^omniqa: recorded step 1 of addToCart \("click \\"Add to cart\\""\) on desktop: 2 model calls\nomniqa: verified step 2 of addToCart \("the cart shows one item"\) on desktop: "Cart: 1 item" \(1 model call\)\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  // The call is one step of the session's, and the session's own steps go on behind it.
  assert.match(await first.assert("the cart shows one item"), /^omniqa: verified step 2 \("the cart shows one item"\) on desktop: /);
  assert.deepEqual(Object.entries(first.recording()).map(([key, entry]) => [key, "steps" in entry ? entry.steps : "claim" in entry ? entry.claim : entry.intent]), [[stepKey(0, "agent.steps.addToCart"), "addToCart"], [stepKey(1, "the cart shows one item"), "the cart shows one item"]]);
  await assert.rejects(first.steps("nowhere"), /^Error: no steps function "nowhere"; the project's steps functions: addSome, addToCart, lost, twice$/);
  await assert.rejects(first.steps("addSome"), /^Error: the steps function "addSome" is a person's to call \(its call takes values\): walk its steps with do and assert$/);
  // A function that fails at one of its steps has done the ones before it, and its call is no step of the session's.
  await assert.rejects(first.steps("lost"), /^Error: blocked at step 2 of lost \("click \\"Nonexistent\\""\) on desktop: nothing on the page matches Nonexistent\nThe function's steps before that one stay done on the page, and so does what that step did before it failed: read the page before the next step\.\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  // A function that calls another is refused as a test refuses it.
  await assert.rejects(first.steps("twice"), /^Error: omniqa: agent\.steps\.addToCart was called inside agent\.steps\.twice: a steps function calls no other steps function\n/);
  const closed = await first.close();
  assert.match(closed, /\n  await page\.goto\("\/"\);\n  await agent\.steps\.addToCart\(\);\n  await agent\.assert\("the cart shows one item"\);\n\}\);\n/);
  assert.ok(closed.includes(`\n  "a guest fills the cart": {\n    "${stepKey(0, "agent.steps.addToCart")}": {\n      "steps": "addToCart"\n    },\n    "${stepKey(1, "the cart shows one item")}": {`), closed);
  // The function's recording is the project's own, of the tier the session walked on.
  const kept = JSON.parse(await readFile(join(project, "tests", "__recordings__", "dev", "steps", "cart.json"), "utf8")) as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(kept.addToCart ?? {}), [stepKey(0, 'click "Add to cart"'), stepKey(1, "the cart shows one item")]);
  const calls = models.calls.length;
  const second = await openSession({ cwd: project, title: "a guest fills the cart again", log: () => undefined });
  t.after(() => second.close().catch(() => undefined));
  assert.match(await second.steps("addToCart"), /^Page: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.equal(models.calls.length, calls, "a recorded function is replayed");
});

/** The middle of a box 200 pixels wide and 100 high at the left edge of a window of 1280, `top` pixels down, as a model answers it: in the pixels of the screenshot the prompt states, which is smaller than the window. */
const boxAt = (prompt: string, top: number): { x: number; y: number } => {
  const scale = Number(/^Screenshot: (\d+) × /m.exec(prompt)?.[1]) / 1280;
  return { x: Math.round(100 * scale), y: Math.round((top + 50) * scale) };
};

test("an assert that waited for a result answers the session with what appeared, which is what it records, and with no word of the result", async (t) => {
  const url = await serve(t, (_req, res) => {
    res.setHeader("content-type", "text/html").end(`<!doctype html><title>Chat</title><style>button, [data-testid=reply] { position: fixed; left: 0; width: 200px; height: 100px } button { top: 0 } [data-testid=reply] { top: 300px }</style>
<main><button onclick="this.after(dots); setTimeout(() => { dots.remove(); this.insertAdjacentHTML('afterend', '<div data-testid=reply>We do, every Sunday</div>'); }, 500)">Send</button></main>
<script>const dots = Object.assign(document.createElement("i"), { className: "dots", textContent: "…" });</script>`);
  });
  const project = await fakeProject(url, models, "Chat");
  t.after(() => rm(project, { recursive: true, force: true }));
  let clicked = false;
  const s = await openSession({
    cwd: project,
    title: "a guest gets a reply",
    log: () => undefined,
    models: {
      async complete<T>(_role: string, { prompt }: ModelRequest) {
        const there = prompt.includes("We do, every Sunday");
        if (prompt.startsWith("Claim: ")) return { holds: there, pending: !there, evidence: there ? "We do, every Sunday" : "", reasoning: "read it", ...(there ? boxAt(prompt, 300) : { x: -1, y: -1 }) } as T;
        const verb = clicked ? "done" : "click";
        clicked = true;
        return { verb, ref: verb === "click" ? "e1" : "", value: "", reason: "Send", ...(verb === "click" ? boxAt(prompt, 0) : { x: -1, y: -1 }) } as T;
      },
    },
  });
  t.after(() => s.close());
  await s.do("send the message");
  const appeared = "appeared: 1 × div words";
  const said = (await s.assert("a reply appeared", 20_000)).split("\n");
  assert.match(said[0]!, /^omniqa: verified step 2 \("a reply appeared"\) on desktop: appeared: 1 × div words \(\d+ model calls?\)$/);
  assert.deepEqual(said.slice(1), [`holds: ${appeared}`]);
  assert.deepEqual(Object.values(s.recording())[1], { claim: "a reply appeared", evidence: appeared });
});

test("a session's step is recorded with the words of the row it names, as a test's is", async (t) => {
  const url = await serve(t, (_req, res) => {
    res.setHeader("content-type", "text/html").end(`<!doctype html><title>Cart</title><style>button { position: fixed; left: 0; width: 200px; height: 100px }</style>
<main><h1>Cart</h1>${["Lamp", "Chair", "Desk"].map((name, i) => `<span>${name}</span><button style="top: ${100 * i}px" onclick="this.textContent = 'Removed'">Remove</button>`).join("")}</main>`);
  });
  const project = await fakeProject(url, models, "Cart");
  t.after(() => rm(project, { recursive: true, force: true }));
  const s = await openSession({
    cwd: project,
    title: "a guest removes a product",
    log: () => undefined,
    models: {
      async complete<T>(_role: string, { prompt }: ModelRequest) {
        const done = prompt.includes("Removed");
        return { verb: done ? "done" : "click", ref: done ? "" : "e2", value: "", reason: "Chair's", ...(done ? { x: -1, y: -1 } : boxAt(prompt, 100)) } as T;
      },
    },
  });
  t.after(() => s.close());
  await s.do("remove the Chair from the cart");
  const [step] = Object.values(s.recording()) as { actions: { seen?: { between?: unknown } }[] }[];
  assert.deepEqual(step?.actions.map((action) => action.seen?.between), [{ after: ["Chair"], before: [] }]);
});

test("the session's executor and verifier read a screenshot, scaled to the executor model's maxImageEdge", async () => {
  const file = join(dir, "omniqa.config.ts");
  const config = await readFile(file, "utf8");
  await writeFile(file, config.replace('model: "fake",', 'model: "fake", maxImageEdge: 1000,'));
  try {
    const c = mcpClient(dir);
    await c.text("omniqa_open");
    const from = models.calls.length;
    assert.match(await c.text("omniqa_do", { intent: 'click "Add to cart"' }), /^omniqa: recorded step 1 /);
    assert.match(await c.text("omniqa_assert", { claim: "the cart shows one item" }), /^omniqa: verified step 2 /);
    await c.text("omniqa_close");
    assert.equal(await c.close(), 0);
    assert.deepEqual([models.calls.slice(from), models.images.slice(from)], [["executor", "executor", "verifier"], [1, 1, 1]]);
    const shot = models.lastImage("verifier")!;
    assert.deepEqual([shot.readUInt32BE(16), shot.readUInt32BE(20)], [1000, 563]);
    assert.deepEqual(await filesHolding(dir, "iVBORw0KGgo"), [], "no screenshot (a base64 PNG starts iVBORw0KGgo) reaches a run log, a recording or a report");
  } finally {
    await writeFile(file, config);
  }
});

test("a session keeps the executor where a test run keeps it: an upload takes a file of the test directory", async () => {
  const c = mcpClient(dir);
  await c.text("omniqa_open");
  // The project's .env is one folder above the tests: what a page asks the model for is not handed over.
  models.script("executor", [{ verb: "upload", ref: "e2", value: "../.env", reason: "the page asks for the settings file" }, { verb: "blocked", ref: "", value: "", reason: "refused" }]);
  const refused = await c.fails("omniqa_do", { intent: "attach the settings file" });
  assert.match(models.lastPrompt("executor"), /upload e2 failed: upload takes a file of the test directory \([^)\n]*[\\/]tests\), and "\.\.\/\.env" is outside it/, refused);
  await c.text("omniqa_close");
  assert.equal(await c.close(), 0);
});

test("the session honours explore, allowExplore, deny and accounts like a test run", async () => {
  const c = mcpClient(dir);
  assert.match(await c.text("omniqa_open", { env: "prod" }), /^opened prod \(http:\/\/127\.0\.0\.1:\d+\) on desktop as a guest; title "authored with omniqa mcp"; explore off\nPage: /);
  assert.equal(await c.fails("omniqa_do", { intent: 'click "Add to cart"' }), 'no recording for step 1 ("click \\"Add to cart\\"") on desktop and exploration is off for environment "prod"; run with --allow-explore prod');
  assert.match(await c.fails("omniqa_assert", { claim: "the cart shows one item" }), /^no recording for step 2 .* exploration is off/);
  assert.match(await c.text("omniqa_close"), /test\("authored with omniqa mcp", async \(\{ page \}\) => \{\n  await page\.goto\("\/"\);\n\}\);/);
  await c.text("omniqa_open", { env: "prod", allowExplore: "prod" });
  assert.match(c.stderr, /omniqa mcp: exploration enabled on "prod" for this session/);
  assert.match(await c.text("omniqa_do", { intent: 'click "Add to cart"' }), /recorded step 1/);
  await c.text("omniqa_close");
  await c.text("omniqa_open");
  assert.match(await c.fails("omniqa_do", { intent: 'click "About"' }), /^blocked at step 1 \("click \\"About\\""\) on desktop: click "About" \(http:\/\/127\.0\.0\.1:\d+\/about\) matches deny pattern "\/about" for environment "staging"$/);
  await c.text("omniqa_close");
  assert.match(await c.text("omniqa_open", { account: "free" }), /on desktop as free; /);
  assert.match(await c.text("omniqa_snapshot"), /Logged in as a@b\.test/);
  assert.match(await c.text("omniqa_close"), /async \(\{ page, logIn \}\) => \{\n  await page\.goto\("\/"\);\n  await logIn\("free"\);\n\}\);/);
  // A sign-in after a step, where a visitor answers something first: the spec keeps the login where it stood.
  assert.equal(await c.fails("omniqa_login", { account: "free" }), "no browser session is open; call omniqa_open first");
  await c.text("omniqa_open");
  assert.equal(await c.fails("omniqa_login", { account: "nope" }), 'account "nope" is not in product.yaml');
  await c.text("omniqa_do", { intent: 'click "Add to cart"' });
  assert.match(await c.text("omniqa_login", { account: "free" }), /^signed in as free\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.match(await c.text("omniqa_snapshot"), /Logged in as a@b\.test/);
  assert.match(await c.text("omniqa_close"), /async \(\{ page, agent, logIn \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Add to cart\\""\);\n  await logIn\("free"\);\n\}\);/);
  assert.equal(await c.fails("omniqa_open", { account: "nope" }), 'account "nope" is not in product.yaml');
  assert.equal(await c.fails("omniqa_open", { account: "pro" }), 'account "pro" is on prod only, not on staging');
  assert.equal(await c.fails("omniqa_open", { project: "tablet" }), 'project "tablet" is not configured (desktop)');
  assert.equal(await c.close(), 0);
});

test("omniqa_plan_review serves the review page while the server runs and closes it with the server", async () => {
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md"], routes: ["/"] }] }] }, { product: "Shop", date: "2026-10-22" }));
  const c = mcpClient(dir, { OMNIQA_NO_OPEN: "1" });
  const text = await c.text("omniqa_plan_review");
  const url = /^Plan review page: open (http:\/\/127\.0\.0\.1:\d+\/) \(Apply writes the selection to tests\/plan\.md and, with feedback, one planner round follows; Cancel or 30 minutes leave it as it is\)$/.exec(text)?.[1];
  assert.ok(url !== undefined, text);
  assert.match(await (await fetch(url)).text(), /data-id="shop-1"/);
  assert.match(await c.fails("omniqa_plan_review"), /^a plan review page is already open at http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(await c.close(), 0);
  await assert.rejects(fetch(url), "the server died with the client");
  await rm(join(dir, "tests", "plan.md"));
});

test("omniqa_write runs the writer as a child and returns its summary", async () => {
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md"], routes: ["/"] }] }] }, { product: "Shop", date: "2026-10-22" }));
  const c = mcpClient(dir);
  assert.equal(await c.text("omniqa_write", { dryRun: true, priority: "P0" }), "write: 1 case on staging (desktop); budget 480 model calls\n  shop-1 P0 dev e2e → tests/dev/e2e/shop.e2e.ts: A guest opens the shop\ndry run: nothing written");
  assert.match(await c.fails("omniqa_write", { env: "prod" }), /explore is off for "prod": the writer walks and first-runs a case there/);
  assert.equal(await c.close(), 0);
  await rm(join(dir, "tests", "plan.md"));
});

test("omniqa_sync reads the last sync's report, an earlier one by index, and says when there is none", async () => {
  const { recordSync } = await import("@omniqa/core");
  const c = mcpClient(dir);
  assert.match(await c.fails("omniqa_sync"), /no sync recorded in \.omniqa\/state\.json yet: run omniqa sync/);
  await mkdir(join(dir, ".omniqa", "runs"), { recursive: true });
  await writeFile(join(dir, ".omniqa", "runs", "2026-10-22T12-00-00-000Z-sync.md"), "# Sync: manual on web (aaaaaaa..bbbbbbb): 1 commit, 1 file\n\n## Log\n\nsync: manual on web\n");
  const summary = { at: "2026-10-22T12:00:00.000Z", host: "local" as const, repo: "web", kind: "manual" as const, before: "a".repeat(40), after: "b".repeat(40), files: 1, commits: 1, impact: { sections: 1, routes: 0, endpoints: 0, cases: 1, unmapped: 0 }, knowledge: { maps: 1, pages: 0, scheme: "unchanged" as const }, tests: { ran: 1, passed: 1, healed: 0, fixed: 0, regressions: 0, needsHuman: 0, skipped: 0, failed: 0 }, planned: 0, modelCalls: 2, budget: 150, persisted: { kind: "off" as const }, report: ".omniqa/runs/2026-10-22T12-00-00-000Z-sync.md" };
  await recordSync(dir, summary);
  await recordSync(dir, { ...summary, after: "c".repeat(40), report: ".omniqa/runs/gone-sync.md" });
  assert.match(await c.text("omniqa_sync", { index: 1 }), /^Sync 2026-10-22T12:00:00\.000Z manual on web \(aaaaaaa\.\.bbbbbbb\): impact 1 section, 0 routes, 0 endpoints, 1 case, 0 unmapped; knowledge 1 map, 0 pages, scheme unchanged; tests ran 1: passed 1, healed 0, fixed 0, regressions 0, needs a human 0, failed 0; skipped 0, planned 0; 2 model calls of 150; not persisted\n\n# Sync: manual on web/);
  assert.match(await c.text("omniqa_sync"), /^Sync [^\n]+ \(aaaaaaa\.\.ccccccc\)[^\n]+\n\nThe report \.omniqa\/runs\/gone-sync\.md is no longer on disk\.$/);
  assert.match(await c.fails("omniqa_sync", { index: 5 }), /only 2 recorded syncs; index must be below that/);
  assert.equal(await c.close(), 0);
});

test("omniqa_coverage returns the tree, narrowed by feature or tier, and refuses an unknown tier or feature", async () => {
  await writePlan(join(dir, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A guest opens the shop", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: false, preconditions: "", knowledge: ["crawl/home.md"], routes: ["/"] }] }] }, { product: "Shop", date: "2026-10-22" }));
  const c = mcpClient(dir);
  assert.match(await c.text("omniqa_coverage"), /^Coverage: Shop · 1 plan case, \d+ tests? on disk\n[\s\S]*shop — Shop \(1 case: 1 planned\)[\s\S]*\nUncovered\n/);
  assert.match(await c.text("omniqa_coverage", { feature: "shop" }), /○ shop-1: A guest opens the shop · planned · P0 · dev · 0 steps · never ran\n\nCounts: /);
  assert.match(await c.fails("omniqa_coverage", { tier: "qa" }), /^tier must be dev or prod$/);
  assert.match(await c.fails("omniqa_coverage", { feature: "nope" }), /^no feature "nope"/);
  assert.equal(await c.close(), 0);
  await rm(join(dir, "tests", "plan.md"));
});
