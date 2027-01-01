import { execFile, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { appendFile, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { localChangeSet } from "@omniqa/core";
import { createShop } from "../../../examples/shop/shop.js";
import { isolatedEnv } from "../../core/test/git-fixture.ts";
import { markerPoint } from "../../core/test/png.ts";
import { snapshot } from "../../web/src/vendor/snapshot.js";

export const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
export const cliPath = join(pkgDir, "dist", "cli.js");

export interface Run { code: number; stdout: string; stderr: string }

// The suite must never open the developer's browser: the page commands and tools honour OMNIQA_NO_OPEN, in this process and in every child.
process.env.OMNIQA_NO_OPEN = "1";

/** Git without the developer's own config, none of the CI provider's variables (the suite may itself run in CI, where omniqa test would persist on the CI's branch), and no browser opener. */
export const cleanEnv: NodeJS.ProcessEnv = { ...isolatedEnv, OMNIQA_NO_OPEN: "1" };

/** Run the built CLI as its own command starts it (Bun leaves the folder's .env files alone). Requires `bun run build` first. */
export function runCli(args: string[], cwd = pkgDir, env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--no-env-file", cliPath, ...args], { cwd, env: { ...cleanEnv, ...env }, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

/** Run the built CLI with `input` piped to its stdin (an interview's answers, one per line). */
export function runCliWith(args: string[], cwd: string, input: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-env-file", cliPath, ...args], { cwd, env: { ...cleanEnv, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("exit", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input.map((l) => `${l}\n`).join(""));
  });
}

/** Make `omniqa` resolvable from a scratch project, the way `npm install omniqa` would. */
export async function linkOmniqa(dir: string): Promise<void> {
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await symlink(pkgDir, join(dir, "node_modules", "omniqa"), "dir");
}

export function gitIn(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { env: cleanEnv }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout.trim())));
  });
}

/** Turn a scratch project into a clone of a fresh bare remote: everything committed on main and pushed, `feature` checked out. Returns the remote path. */
export async function gitProject(dir: string): Promise<string> {
  const remote = join(await mkdtemp(join(tmpdir(), "omniqa-remote-")), "remote.git");
  await gitIn(dir, "init", "-q", "--bare", "-b", "main", remote);
  await gitIn(dir, "init", "-q", "-b", "main");
  await gitIn(dir, "config", "user.name", "Tester");
  await gitIn(dir, "config", "user.email", "tester@example.test");
  await appendFile(join(dir, ".gitignore"), "node_modules/\nmodel-calls.log\n");
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "chore: project");
  await gitIn(dir, "remote", "add", "origin", remote);
  await gitIn(dir, "push", "-q", "-u", "origin", "main");
  await gitIn(dir, "checkout", "-q", "-b", "feature");
  return remote;
}

/** A command's output with every run of whitespace as one space: what a test compares where lines are wrapped and columns padded. */
export const flat = (text: string): string => text.replace(/\s+/g, " ");

/**
 * What the last `omniqa test` in `dir` noted about its tests, in the report's order: the agent's step lines (planned,
 * recorded, healed, verified) and a teardown's notes. The run prints under a test only what changed its
 * recording; the report keeps every line.
 */
export async function runNotes(dir: string, report = join("test-results", "omniqa-run.json")): Promise<string[]> {
  const json = JSON.parse(await readFile(join(dir, report), "utf8")) as { suites: { specs: { tests: { results: { annotations?: { type: string; description?: string }[] }[] }[] }[] }[] };
  return json.suites.flatMap((suite) => suite.specs.flatMap((spec) => spec.tests.flatMap((t) => t.results.flatMap((r) => (r.annotations ?? []).flatMap((a) => (a.type === "omniqa" && a.description !== undefined ? [a.description] : []))))));
}

export interface FakeModelServer {
  /** The OpenAI-compatible base url, ending in /v1. */
  url: string;
  /** Roles answered so far, in order. */
  calls: string[];
  /** How many images each call carried, in the order of `calls`. */
  images: number[];
  /** The last image a role received, as PNG bytes. */
  lastImage(role: string): Buffer | undefined;
  /** What the writer answers next. */
  writerAnswer: unknown;
  /** Queue answers for a kernel role: `chat`, `planner` and `knowledge` (decisions; `planner` also answers the plan additions of a sync), `explain` (the chat role's explanation drafts), `review-answer`, `review-plan`, `review-knowledge` and `review-tests` (verdicts), `overview` (the map overview), `fix-test` (the fixer's decision), `find-accounts` (the accounts the plan stage's look through the documents finds), `port-admin` (the plan stage's port of the team's admin helper); an answer may be a function of the prompt. Unscripted calls get a done / approve / unsure default. The `executor`, `verifier` and `reviewer` roles take a script too, ahead of their built-in behaviour; an executor decision without x and y gets the point of its element's marker in the screenshot (`withPoint`). */
  script(role: string, answers: unknown[]): void;
  /** The last prompt a role received. */
  lastPrompt(role: string): string;
  /** The system text of the last request a role received. */
  lastSystem(role: string): string;
  /** Answer every request with this HTTP status (402: the provider's credits ran out), or with none at all ("drop": the connection is cut once the request is read, as a provider that cannot be reached), until cleared with undefined; the role is still counted. */
  fail(status: number | "drop" | undefined): void;
  close(): Promise<void>;
}

const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** The executor picks the element sharing the most words with the quoted label in `Step: <verb> "<label>" [with "<value>"]`; the verifier quotes page text; the reviewer judges by outcome. */
const KERNEL_DEFAULTS: Record<string, unknown> = {
  chat: { tool: "", args: "{}", done: true, output: "unscripted" },
  explain: { explanation: "unscripted explanation" },
  "review-answer": { verdict: "approve", feedback: "", evidence: "unscripted" },
  planner: { tool: "", args: "{}", done: true, output: "unscripted" },
  "review-plan": { verdict: "approve", feedback: "", evidence: "unscripted" },
  knowledge: { tool: "", args: "{}", done: true, output: "unscripted" },
  "review-knowledge": { verdict: "approve", feedback: "", evidence: "unscripted" },
  overview: { overview: "unscripted overview", gotchas: [] },
  // An unscripted writer is a model that fails, not one that answers: it names no tool twice, which ends its run and leaves the case failed and planned (a writer that says it is done without a test has answered that the case cannot be written, and the case needs a human).
  "write-tests": { tool: "", args: "{}", done: false, output: "unscripted" },
  "review-tests": { verdict: "approve", feedback: "", evidence: "unscripted" },
  "fix-test": { decision: "unsure", reasoning: "unscripted", steps: [] },
  // The plan stage's look for test accounts in the documents: unscripted, it finds none.
  "find-accounts": { accounts: [] },
  // The name of a new steps function: unscripted, it gives none, and the function is named by its first step.
  "name-steps": { name: "" },
  // The plan stage's read of a test repository whole: unscripted, it ends with no report, and writes nothing.
  "read-tests": { tool: "", args: "{}", done: true, output: "unscripted" },
  // The plan stage's port of the team's admin helper: unscripted, it ends without a draft, and no file is written.
  "port-admin": { tool: "", args: "{}", done: true, output: "unscripted" },
  // A visual test's judge: unscripted, a changed page is routine; its prober and confirmer see what they are asked about.
  visual: { thought_process: "unscripted", status: "PASS", reason: "unscripted", evidence: "unscripted", present_in_baseline: true, present_in_new: true, defect_region: 0, box: { ymin: 0, xmin: 0, ymax: 0, xmax: 0 }, other_changes: [] },
  "visual-probe": { claimed_element_visible: true, what_is_there: "unscripted" },
  "visual-notes": { notes: [] },
};

function decide(role: string, prompt: string, answers: { writerAnswer: unknown; scripts: Record<string, unknown[]> }): unknown {
  if (role in KERNEL_DEFAULTS) {
    // A scripted answer may be a function of the prompt: a step that names what an earlier step's result held (an id of the capture).
    const next = answers.scripts[role]?.shift() ?? KERNEL_DEFAULTS[role];
    return typeof next === "function" ? (next as (prompt: string) => unknown)(prompt) : next;
  }
  // Any other role (executor, verifier, reviewer) answers from its script first when one is queued.
  const scripted = answers.scripts[role]?.shift();
  if (scripted !== undefined) return scripted;
  if (role === "writer") return answers.writerAnswer;
  if (role === "reviewer") return /^Re-plan outcome: done$/m.test(prompt) ? { verdict: "test-rot", reasoning: "same flow, new label" } : { verdict: "behavior-changed", reasoning: "the flow is gone" };
  const lines = prompt.split("\n");
  if (role === "verifier") {
    const want = words(lines[0]!.slice("Claim: ".length)).filter((w) => w.length > 2);
    const scored = lines.slice(lines.indexOf("Visible text:") + 1).map((l) => ({ l, score: words(l).filter((w) => want.includes(w)).length }));
    const evidence = scored.filter((x) => x.score > 0).toSorted((a, b) => b.score - a.score)[0]?.l ?? "";
    return { holds: evidence !== "", evidence, reasoning: evidence ? "quoted" : "nothing on the page mentions it" };
  }
  if (/^Actions taken so far in this step:\n1\./m.test(prompt)) return { verb: "done", ref: "", value: "", reason: "did it" };
  const [, verb, label, value] = /^Step: (\w+) "([^"]+)"(?: with "([^"]*)")?/.exec(prompt) ?? [];
  const rows = [...prompt.matchAll(/^(e\d+) \| [\w-]+ \| ([^|\n]+)/gm)].map((m) => ({ ref: m[1]!, name: m[2]!.trim() }));
  const want = words(label ?? "");
  const best = rows.map((r) => ({ r, score: words(r.name).filter((w) => want.includes(w)).length })).filter((x) => x.score > 0).toSorted((a, b) => b.score - a.score)[0];
  if (best === undefined) return { verb: "blocked", ref: "", value: "", reason: `nothing on the page matches ${label}` };
  return { verb, ref: best.r.ref, value: value ?? "", reason: "best match" };
}

/**
 * A decision or a verification as a model that reads the screenshot answers it, when the request's schema asks for a point: x and y it
 * already has stay; an element's are the centre of its marker in the screenshot (see MARKERS); without an element or a marker, -1.
 */
/** A strict-mode model fills every field of its answer: a verdict that leaves needsHuman out, or a verification that leaves pending out, means false; a decision that leaves `by` out names its element by what it reads. */
function withFlags(answer: unknown, schema: { properties?: Record<string, unknown> } | undefined): unknown {
  if (typeof answer !== "object" || answer === null) return answer;
  const leftOut = ["needsHuman", "pending", "by"].filter((flag) => flag in (schema?.properties ?? {}) && !(flag in answer));
  return leftOut.length === 0 ? answer : { ...answer, ...Object.fromEntries(leftOut.map((flag) => [flag, flag === "by" ? "name" : false])) };
}

function withPoint(answer: unknown, schema: { properties?: Record<string, unknown> } | undefined, image: Buffer | undefined): unknown {
  if (!("x" in (schema?.properties ?? {}))) return answer;
  // A verifier that is asked of how many results the claim is says one, where its answer names no number.
  const d = { ...("count" in (schema?.properties ?? {}) ? { count: 1 } : {}), ...(answer as Record<string, unknown>) };
  if (typeof d.x === "number" && typeof d.y === "number") return d;
  const n = /^e(\d+)$/.exec(String(d.ref ?? ""))?.[1];
  const at = n === undefined || image === undefined ? undefined : markerPoint(image, Number(n));
  return { ...d, x: at?.x ?? -1, y: at?.y ?? -1 };
}

const ROLE_BY_SYSTEM: [RegExp, string][] = [[/^You write end-to-end tests/, "writer"], [/^You verify a claim/, "verifier"], [/^You review a self-healing/, "reviewer"], [/^You answer a question/, "ask"], [/^You operate a web page/, "executor"], [/^# QA agent/, "chat"], [/^# Review an answer/, "review-answer"], [/^# Test plan/, "planner"], [/^# Review a test plan/, "review-plan"], [/^# Knowledge creator/, "knowledge"], [/^# Review knowledge/, "review-knowledge"], [/^You write the overview/, "overview"], [/^# Write tests/, "write-tests"], [/^# Review tests/, "review-tests"], [/^# Fix a test/, "fix-test"], [/^You find the test accounts/, "find-accounts"], [/^You name a steps function/, "name-steps"], [/^# Read the team's tests/, "read-tests"], [/^# Port the admin helper/, "port-admin"], [/^You are a Senior QA Engineer/, "visual"], [/^You are a precise visual inspector/, "visual-probe"], [/^You annotate a visual comparison/, "visual-notes"]];

type Part = { type: string; text?: string; image_url?: { url: string } };

/** The token counts every fake answer reports, in OpenAI's wire shape, so a run's sums are its calls times these: 100 in, 90 of them read from the cache, 10 out. */
export const FAKE_USAGE = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 90 } };

/** A message's text, whether it came as a string or as parts (a system prompt marked for a prompt cache, a user message with images). */
const textOf = (content: string | Part[] | undefined): string => (typeof content === "string" ? content : (content ?? []).filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n"));

/** An OpenAI-compatible chat endpoint on localhost that plays every model role from the prompts alone, so a project configured against it runs without keys or network. */
export async function fakeModelServer(): Promise<FakeModelServer> {
  const state = { calls: [] as string[], images: [] as number[], lastImages: {} as Record<string, Buffer>, writerAnswer: { tests: [] } as unknown, scripts: {} as Record<string, unknown[]>, prompts: {} as Record<string, string>, systems: {} as Record<string, string>, failStatus: undefined as number | "drop" | undefined };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const { messages, response_format, model: asked } = JSON.parse(body) as { model?: string; messages: { role: string; content: string | Part[] }[]; response_format?: { json_schema?: { schema?: { properties?: Record<string, unknown> } } } };
      const system = textOf(messages[0]?.content);
      // A request with images sends the user message as parts: the images first, then the text.
      const content = messages[1]?.content ?? "";
      const parts: Part[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
      const prompt = textOf(parts);
      const images = parts.filter((p) => p.type === "image_url").map((p) => Buffer.from((p.image_url?.url ?? "").replace(/^data:image\/png;base64,/, ""), "base64"));
      let role = ROLE_BY_SYSTEM.find(([re]) => re.test(system))?.[1] ?? "unknown";
      // The chat role also drafts explanations (explain_run): told apart by the schema it is asked to fill.
      if (role === "chat" && "explanation" in (response_format?.json_schema?.schema?.properties ?? {})) role = "explain";
      state.calls.push(role);
      state.images.push(images.length);
      state.prompts[role] = prompt;
      state.systems[role] = system;
      if (images[0] !== undefined) state.lastImages[role] = images[0];
      if (state.failStatus === "drop") return void req.socket.destroy();
      res.setHeader("content-type", "application/json");
      if (state.failStatus !== undefined) {
        res.statusCode = state.failStatus;
        res.end(JSON.stringify({ error: { message: state.failStatus === 402 ? "insufficient credits" : "failed on purpose", code: state.failStatus } }));
        return;
      }
      const answer = withFlags(decide(role, prompt, state), response_format?.json_schema?.schema);
      res.end(JSON.stringify({ model: asked, choices: [{ message: { content: JSON.stringify(withPoint(answer, response_format?.json_schema?.schema, images[0])) } }], usage: FAKE_USAGE }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  return {
    url,
    get calls() {
      return state.calls;
    },
    get images() {
      return state.images;
    },
    lastImage: (role) => state.lastImages[role],
    set writerAnswer(v: unknown) {
      state.writerAnswer = v;
    },
    get writerAnswer() {
      return state.writerAnswer;
    },
    script: (role, answers) => {
      state.scripts[role] = [...answers];
    },
    lastPrompt: (role) => state.prompts[role] ?? "",
    lastSystem: (role) => state.systems[role] ?? "",
    fail: (status) => {
      state.failStatus = status;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A project directory that `omniqa init` set up against `siteUrl`, with every model role served by `models`. It replays its recordings on every project, as init writes it (the cached mode the suite counts model calls against); `--no-replay` runs it agentically. */
export async function fakeProject(siteUrl: string, models: FakeModelServer, name = "Shop"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-fake-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", name, "--url", siteUrl, "--provider", "openai-compatible", "--model", "fake", "--base-url", models.url, "--key-env", "OPENAI_API_KEY"], dir);
  if (init.code !== 0) throw new Error(init.stderr);
  await writeFile(join(dir, "package.json"), '{ "name": "fake-tests", "private": true, "type": "module" }\n');
  await writeFile(join(dir, ".env"), "OPENAI_API_KEY=fake\n");
  return dir;
}

/**
 * The files of project `dir` that runs wrote and that hold `text`: under .omniqa (transcripts and reports in runs/, state.json, the
 * knowledge), under tests (specs, recordings, the plan) and at the top of test-results (Playwright's JSON reports, which carry the
 * annotations, and the heal log). Playwright's own per-test artifacts below test-results (failure screenshots, videos, traces) are left out.
 */
export async function filesHolding(dir: string, text: string): Promise<string[]> {
  const entries = [
    ...(await readdir(join(dir, ".omniqa"), { recursive: true, withFileTypes: true })),
    ...(await readdir(join(dir, "tests"), { recursive: true, withFileTypes: true })),
    ...(await readdir(join(dir, "test-results"), { withFileTypes: true }).catch(() => [])),
  ];
  const holding: string[] = [];
  for (const e of entries) {
    const file = join(e.parentPath, e.name);
    if (e.isFile() && (await readFile(file, "latin1")).includes(text)) holding.push(relative(dir, file));
  }
  return holding;
}

/**
 * Appended to every HTML page a test server serves through `withMarkers`: after each change of the page, an 8 × 8 square in
 * `markerColor(n)` (core/test/png.ts) at the centre of each element the engine's table lists as e<n>, on a layer that takes no
 * clicks and that the table and the text never see. The fake executors read their point off the screenshot there, the way a model
 * reads it off the page, so an element action passes the engine's hit test.
 */
const MARKERS = `<script>(() => {
  const snapshot = ${snapshot.toString()};
  const layer = document.createElement("canvas");
  layer.style.cssText = "position:fixed;left:0;top:0;pointer-events:none;z-index:2147483647";
  let queued = false;
  const paint = () => {
    queued = false;
    const ratio = devicePixelRatio;
    const width = Math.round(innerWidth * ratio);
    const height = Math.round(innerHeight * ratio);
    if (layer.width !== width) layer.width = width;
    if (layer.height !== height) layer.height = height;
    // Sized in pixels, not 100vh: on a phone's Chrome 100vh is the viewport with the toolbar hidden, taller than innerHeight, which stretched the markers down.
    layer.style.width = innerWidth + "px";
    layer.style.height = innerHeight + "px";
    const g = layer.getContext("2d");
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, innerWidth, innerHeight);
    for (const row of snapshot()?.elements ?? []) {
      if (row.frame.length > 0) continue;
      const box = window.__omniqa.nodes.get(row.node).getBoundingClientRect();
      const n = Number(row.ref.slice(1));
      g.fillStyle = "rgb(255," + ((n >> 8) & 255) + "," + (n & 255) + ")";
      g.fillRect(Math.round(box.x + box.width / 2) - 4, Math.round(box.y + box.height / 2) - 4, 8, 8);
    }
  };
  const later = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(paint);
  };
  new MutationObserver(later).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener("scroll", later, true);
  addEventListener("resize", later);
  document.documentElement.append(layer);
  later();
})();</script>`;

/** `handle` with MARKERS appended to every HTML page it serves (a body that starts with `<!doctype html`). */
export function withMarkers(handle: (req: IncomingMessage, res: ServerResponse) => void): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
    res.end = ((chunk?: unknown, ...rest: unknown[]) => end(typeof chunk === "string" && /^<!doctype html/i.test(chunk) ? `${chunk}${MARKERS}` : chunk, ...rest)) as ServerResponse["end"];
    handle(req, res);
  };
}

/**
 * The sample shop of examples/shop (its README lists every route) on a free localhost port: the quickstart tests the same code, its
 * pages marked for the fake executor (`withMarkers`). `accounts` holds the signed-up accounts not deleted yet (id → email).
 */
export async function shopSite(): Promise<{ url: string; close(): void; accounts: Map<string, string>; /** What its contact form was sent, in order. */ messages: { email: string; phone?: string; message: string }[]; /** The members whose account the form of their account page deleted, by email. */ deleted: Set<string>; /** What the shop was asked, in order, each by its method and its path (`POST /account/delete`): a request that is not in it never arrived. */ requests: string[] }> {
  const shop = createShop();
  const requests: string[] = [];
  const server = createServer(withMarkers((req, res) => {
    requests.push(`${req.method} ${new URL(req.url ?? "/", "http://x").pathname}`);
    shop.handle(req, res);
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close(), accounts: shop.accounts, messages: shop.messages, deleted: shop.deleted, requests };
}

/** A server on a port of its own, closed after the test. */
export async function serve(t: { after(fn: () => void): void }, handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/**
 * The letters a stand-in mailbox holds for an address it is asked about, oldest first: mailpit()'s confirmation, whose link
 * goes through the stand-in's tracker at `url` to `confirm`, and its newer letter with a code, sent to a team address too;
 * then, newest, a code to "x" and the address: it holds the address but is another's, so a reader that takes it types 111111.
 */
const heldFor = (to: string, url: string, confirm: () => string): { to: string[]; subject: string; text?: string; html: string }[] => [
  { to: [to], subject: "Confirm your email", text: "an old text part", html: `<p>Confirm your email. Welcome&nbsp;aboard!</p><a href="${url}/click?u=${encodeURIComponent(confirm())}&amp;c=1">Confirm email</a> <a href="${url}/unsubscribe">Unsubscribe</a>` },
  { to: ["team@shop.test", to], subject: "Your code", html: "<p>Your code is <b>482913</b>. Order 12345678 ships soon. &copy; 2026 Shop</p>" },
  { to: [`x${to}`], subject: "Your code", html: "<p>Your code is <b>111111</b>.</p>" },
];

/**
 * A stand-in for Mailosaur's API on server abcd1234, with heldFor()'s letters: a search for those sent to an address, which
 * Mailosaur matches as the full address, newest first, and each message by its id. Its API takes `key` alone, as the user
 * of basic authentication with an empty password, and a search's JSON body.
 */
export async function mailosaur(t: { after(fn: () => void): void }, confirm: () => string, key = "m0saur-key"): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  let url = "";
  // Newest first, each id naming the address it was asked for.
  const messages = (address: string) =>
    heldFor(address, url, confirm)
      .map((l, i) => ({ id: `${i}-${address}`, received: new Date(Date.UTC(2026, 11, 21, 10, i)).toISOString(), type: "Email", subject: l.subject, from: [{ name: "Shop", email: "hello@shop.test" }], to: l.to.map((email) => ({ name: "", email })), cc: [], bcc: [], html: { body: l.html, links: [], codes: [], images: [] }, text: l.text === undefined ? null : { body: l.text, links: [], codes: [] } }))
      .toReversed();
  url = await serve(t, (req, res) => {
    const at = new URL(req.url ?? "/", "http://x");
    asked.push(`${req.method} ${at.pathname}`);
    if (at.pathname === "/click") return void res.writeHead(302, { location: at.searchParams.get("u") ?? "/" }).end();
    if (req.headers.authorization !== `Basic ${Buffer.from(`${key}:`).toString("base64")}`) return void res.writeHead(401).end();
    const json = (body: unknown): void => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "POST" && at.pathname === "/api/messages/search") {
      if (at.searchParams.get("server") !== "abcd1234") return void res.writeHead(400).end();
      if (req.headers["content-type"] !== "application/json") return void res.writeHead(415).end();
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        const { sentTo = "" } = JSON.parse(body) as { sentTo?: string };
        json({ items: messages(sentTo).filter((m) => m.to.some((a) => a.email === sentTo)).map(({ html: _h, text: _t, ...summary }) => summary) });
      });
      return;
    }
    const id = decodeURIComponent(at.pathname.replace("/api/messages/", ""));
    const message = messages(id.slice(id.indexOf("-") + 1)).find((m) => m.id === id);
    if (req.method !== "GET" || message === undefined) return void res.writeHead(404).end();
    json(message);
  });
  return { url, asked };
}

/**
 * A stand-in for Mailtrap's API on inbox 4711, with heldFor()'s letters, each address's coming with its first search: a
 * search finds the words in a subject, a recipient or a recipient's name, inside a longer address too, and lists the letters
 * oldest first; a letter's HTML is served as it was sent (body.htmlsource) and its text part (body.txt), each 409 where the
 * letter has none. Its API takes `token` alone; the next `busy` searches are answered 429, as past the token's 150 requests in 10 s.
 */
export async function mailtrap(t: { after(fn: () => void): void }, confirm: () => string, token = "tr4p-token"): Promise<{ url: string; asked: string[]; busy: number }> {
  const box = { url: "", asked: [] as string[], busy: 0 };
  // The inbox, oldest first, each letter as its list shows it, with its parts.
  const inbox: { id: number; subject: string; sent_at: string; from_email: string; to_email: string; to_name: string; created_at: string; text?: string; html: string }[] = [];
  const searched = new Set<string>();
  box.url = await serve(t, (req, res) => {
    const at = new URL(req.url ?? "/", "http://x");
    box.asked.push(`${req.method} ${at.pathname}`);
    if (at.pathname === "/click") return void res.writeHead(302, { location: at.searchParams.get("u") ?? "/" }).end();
    const json = (body: unknown, status = 200): void => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${token}`) return json({ error: "Unauthorized" }, 401);
    if (at.pathname === "/api/sandboxes/4711/messages") {
      if (box.busy > 0) {
        box.busy--;
        return json({ errors: "Too many requests" }, 429);
      }
      const search = at.searchParams.get("search") ?? "";
      if (!searched.has(search)) {
        searched.add(search);
        for (const l of heldFor(search, box.url, confirm)) {
          const when = new Date(Date.UTC(2026, 11, 21, 10, inbox.length)).toISOString();
          inbox.push({ id: inbox.length + 1, subject: l.subject, sent_at: when, from_email: "hello@shop.test", to_email: l.to.join(", "), to_name: "", created_at: when, text: l.text, html: l.html });
        }
      }
      const found = inbox.filter((l) => [l.subject, l.to_email, l.to_name].some((field) => field.toLowerCase().includes(search.toLowerCase())));
      return json(found.map(({ text: _t, html: _h, ...listed }) => ({ ...listed, sandbox_id: 4711, from_name: "Shop" })));
    }
    const part = /^\/api\/sandboxes\/4711\/messages\/(\d+)\/body\.(htmlsource|txt)$/.exec(at.pathname);
    const letter = inbox.find((l) => l.id === Number(part?.[1]));
    if (part === null || letter === undefined) return json({ error: "Not Found" }, 404);
    const body = part[2] === "txt" ? letter.text : letter.html;
    if (body === undefined) return json({ error: "Conflict" }, 409);
    res.writeHead(200, { "content-type": part[2] === "txt" ? "text/plain" : "text/html" }).end(body);
  });
  return box;
}

/**
 * A stand-in for Mailpit: every address it is asked about holds a confirmation letter, whose link goes through a tracker of
 * its own to `confirm`, and a newer letter with a code. Its API takes `reader` and `pass` alone.
 */
export async function mailpit(t: { after(fn: () => void): void }, confirm: () => string, pass = "m4il-pass"): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  let url = "";
  const from = { Name: "Shop", Address: "hello@shop.test" };
  const letters = (to: string): Record<string, unknown>[] => [
    { ID: `code-${to}`, Subject: "Your code", From: from, To: [{ Address: to }], HTML: "<p>Your code is <b>482913</b>. Order 12345678 ships soon. &copy; 2026 Shop</p>" },
    { ID: `confirm-${to}`, Subject: "Confirm your email", From: from, To: [{ Address: to }], Text: "an old text part", HTML: `<p>Confirm your email. Welcome&nbsp;aboard!</p><a href="${url}/click?u=${encodeURIComponent(confirm())}&amp;c=1">Confirm email</a> <a href="${url}/unsubscribe">Unsubscribe</a>` },
  ];
  url = await serve(t, (req, res) => {
    const at = new URL(req.url ?? "/", "http://x");
    asked.push(`${req.method} ${at.pathname}`);
    if (at.pathname === "/click") return void res.writeHead(302, { location: at.searchParams.get("u") ?? "/" }).end();
    if (req.headers.authorization !== `Basic ${Buffer.from(`reader:${pass}`).toString("base64")}`) return void res.writeHead(401).end("unauthorized");
    const json = (body: unknown): void => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (at.pathname === "/api/v1/search") {
      const to = /^to:"(.+)"$/.exec(at.searchParams.get("query") ?? "")?.[1] ?? "";
      return json({ messages: to.startsWith("empty") ? [] : letters(to).map(({ HTML: _h, Text: _t, ...summary }) => summary) });
    }
    const id = decodeURIComponent(at.pathname.replace("/api/v1/message/", ""));
    const letter = letters(id.replace(/^(code|confirm)-/, "")).find((l) => l.ID === id);
    if (letter === undefined) return void res.writeHead(404).end();
    json(letter);
  });
  return { url, asked };
}

/**
 * What MailHog reads of a letter or of a part, as it reads it: the headers split at ": ", a folded line joined to the one
 * before, and a multipart's parts split at each boundary and trimmed of line breaks, the pieces before the first and after
 * the last kept too; nothing decoded.
 */
function mailhogContent(data: string): { Headers: Record<string, string[]>; Body: string; Size: number; MIME: { Parts: unknown[] } | null } {
  const cut = data.indexOf("\r\n\r\n");
  const head = cut === -1 ? [] : data.slice(0, cut).replace(/\r\n(?=[ \t])/g, "").split("\r\n").filter((h) => h.includes(": "));
  const headers = Object.fromEntries(head.map((h) => [h.slice(0, h.indexOf(": ")), [h.slice(h.indexOf(": ") + 2)]]));
  const body = cut === -1 ? data : data.slice(cut + 4);
  const type = headers["Content-Type"]?.[0] ?? "";
  const boundary = type.startsWith("multipart/") ? /boundary="?([^";]+)/.exec(type)?.[1] : undefined;
  return { Headers: headers, Body: body, Size: data.length, MIME: boundary === undefined ? null : { Parts: body.split(`--${boundary}`).filter((s) => s !== "").map((s) => mailhogContent(s.replace(/^[\r\n]+|[\r\n]+$/g, ""))) } };
}

/**
 * A stand-in for MailHog: every address it is asked about holds `mailpit()`'s two letters and an older receipt, each kept as
 * MailHog keeps one, what it received over SMTP in `Raw.Data` with nothing decoded: the confirmation in two parts, its HTML
 * quoted-printable, with a PDF attached; the code's HTML in base64 under an encoded subject; the receipt's text in base64,
 * with a page attached. Its search finds the address inside longer ones and in any case, as MailHog's does, so a newer letter
 * to `x` and the address, with a code of its own, is found too. Its API takes `reader` and `m4il-pass` alone.
 */
export async function mailhog(t: { after(fn: () => void): void }, confirm: () => string): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  let url = "";
  const sender = { Relays: null, Mailbox: "hello", Domain: "shop.test", Params: "" };
  // A letter from the shop to `to` as MailHog's API answers it, its keys Go's field names, with the three headers MailHog adds.
  const held = (name: string, to: string, lines: string[]): Record<string, unknown> => {
    const data = ['From: "Shop" <hello@shop.test>', `To: ${to}`, ...lines].join("\r\n");
    const { MIME, ...content } = mailhogContent(data);
    const id = `${name}@mailhog.example`;
    const added = { "Message-ID": [id], Received: [`from shop.test by mailhog.example (MailHog)\r\n          id ${id}; ${new Date().toUTCString()}`], "Return-Path": ["<hello@shop.test>"] };
    const [mailbox, domain] = to.split("@");
    return { ID: id, From: sender, To: [{ ...sender, Mailbox: mailbox, Domain: domain }], Content: { ...content, Headers: { ...content.Headers, ...added }, MIME: null }, Created: new Date().toISOString(), MIME, Raw: { From: "hello@shop.test", To: [to], Data: data, Helo: "shop.test" } };
  };
  // The code's subject in two encoded words on a folded line, and its HTML in lines of base64.
  const subject = ["Your ", "code"].map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
  const code = Buffer.from("<p>Your code is <b>482913</b>. Order 12345678 ships soon. &copy; 2026 Shop</p>").toString("base64").match(/.{1,76}/g) ?? [];
  const letters = (to: string): Record<string, unknown>[] => [
    held(`other-${to}`, `x${to}`, ["Subject: Your code", "Content-Type: text/html; charset=utf-8", "", "<p>Your code is <b>111111</b>.</p>"]),
    held(`code-${to}`, to, [`Subject: ${subject}`, "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", ...code]),
    held(`confirm-${to}`, to, [
      "Subject: =?utf-8?Q?Confirm_your_email?=",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="mixed-1"',
      "",
      "This is a multi-part message in MIME format.",
      "--mixed-1",
      "Content-Type: multipart/alternative;",
      ' boundary="=_alt_7f3a"',
      "",
      "--=_alt_7f3a",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "an old text part",
      "--=_alt_7f3a",
      'Content-Type: text/html; charset="UTF-8"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      // Soft line breaks, = as =3D, and é as its two bytes, one on each side of a break.
      "<p>Confirm your email. Welcome&nbsp;aboard, Ren=C3=",
      `=A9e!</p><a href=3D"${url}/click?u=3D${encodeURIComponent(confirm())}=`,
      `&amp;c=3D1">Confirm email</a> <a href=3D"${url}/unsubscribe">Unsubscr=`,
      "ibe</a>",
      "--=_alt_7f3a--",
      "",
      "--mixed-1",
      'Content-Type: application/pdf; name="terms.pdf"',
      'Content-Disposition: attachment; filename="terms.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64"),
      "--mixed-1--",
    ]),
    held(`receipt-${to}`, to, [
      "Subject: Your receipt",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="mixed-2"',
      "",
      "--mixed-2",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("Thanks for order 12345678.\r\nShop").toString("base64"),
      "--mixed-2",
      'Content-Type: text/html; charset=utf-8; name="receipt.html"',
      'Content-Disposition: attachment; filename="receipt.html"',
      "",
      "<p>Order 12345678: paid</p>",
      "--mixed-2--",
    ]),
  ];
  url = await serve(t, (req, res) => {
    const at = new URL(req.url ?? "/", "http://x");
    asked.push(`${req.method} ${at.pathname}`);
    if (at.pathname === "/click") return void res.writeHead(302, { location: at.searchParams.get("u") ?? "/" }).end();
    if (req.headers.authorization !== `Basic ${Buffer.from("reader:m4il-pass").toString("base64")}`) return void res.writeHead(401, { "www-authenticate": "Basic" }).end();
    if (at.pathname !== "/api/v2/search") return void res.writeHead(404).end();
    const query = at.searchParams.get("query") ?? "";
    if (at.searchParams.get("kind") !== "to" || query === "") return void res.writeHead(400).end();
    // The product sends to the address in lower case, however it was typed.
    const items = letters(query.toLowerCase());
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total: items.length, count: items.length, start: 0, items }));
  });
  return { url, asked };
}

export interface LiveRun {
  /** Resolves when the process exits. */
  done: Promise<Run>;
  /** Resolves with the first stdout line matching `re`, as soon as it is printed. */
  waitFor(re: RegExp): Promise<RegExpExecArray>;
  /** Write a line to stdin. */
  write(line: string): void;
}

/** Run the built CLI and watch its stdout line by line (a server's url, a question) while it runs. */
export function runCliLive(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): LiveRun {
  const child = spawn(process.execPath, ["--no-env-file", cliPath, ...args], { cwd, env: { ...cleanEnv, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const waiting: { re: RegExp; resolve: (m: RegExpExecArray) => void }[] = [];
  const check = () => {
    for (let i = waiting.length - 1; i >= 0; i--) {
      const m = waiting[i]!.re.exec(stdout);
      if (m !== null) waiting.splice(i, 1)[0]!.resolve(m);
    }
  };
  child.stdout.on("data", (c: Buffer) => {
    stdout += c.toString();
    check();
  });
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
  const done = new Promise<Run>((resolve) => child.on("exit", (code) => resolve({ code: code ?? 1, stdout, stderr })));
  return {
    done,
    waitFor: (re) => new Promise((resolve) => {
      waiting.push({ re, resolve });
      check();
    }),
    write: (line) => child.stdin.write(`${line}\n`),
  };
}

export interface FakeGitHub {
  /** The host url: gitHosts.github.url; the API lives under /api/v3 as on a GitHub Enterprise host. */
  url: string;
  /** Every pull request opened through POST /repos/:o/:r/pulls, in order; number n is opened[n - 1], and a PATCH of it replaces its body, and its title where it sends one. */
  opened: { title: string; head: string; base: string; body: string }[];
  /** The numbers of the opened pull requests that were merged or closed since: the open ones of a head branch are the others. */
  closed: Set<number>;
  /** Merged pull requests the pulls listing answers; empty by default. */
  merged: { number: number; title: string; merged_at: string; merge_commit_sha: string; base: string }[];
  /** Every request path, in order. */
  requests: string[];
  close(): Promise<void>;
}

/** A GitHub-shaped API on localhost backed by a git clone: branches, compare (files and commits from git), closed pulls, releases, opening pulls, the open pull of a head branch and its description. The token is checked for presence only. */
export async function fakeGitHub(clone: string): Promise<FakeGitHub> {
  const opened: FakeGitHub["opened"] = [];
  const closed: FakeGitHub["closed"] = new Set();
  const merged: FakeGitHub["merged"] = [];
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!/^Bearer .+/.test(req.headers.authorization ?? "")) return reply(401, { message: "Bad credentials" });
    const m = /^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/(.*)$/.exec(url.pathname);
    if (m === null) return reply(404, { message: "Not Found" });
    const rest = m[3] as string;
    void (async () => {
      try {
        const branch = /^branches\/(.+)$/.exec(rest);
        if (branch !== null && req.method === "GET") {
          const sha = await gitIn(clone, "rev-parse", branch[1] as string);
          return reply(200, { name: branch[1], commit: { sha, commit: { message: await gitIn(clone, "log", "-1", "--format=%B", sha) } } });
        }
        const compare = /^compare\/(.+?)\.\.\.(.+)$/.exec(rest);
        if (compare !== null && req.method === "GET") {
          const c = await localChangeSet(clone, m[2] as string, compare[1] as string, compare[2] as string);
          return reply(200, {
            html_url: `http://x/${m[1]}/${m[2]}/compare/${compare[1]}...${compare[2]}`,
            commits: c.commits.map((x) => ({ sha: x.sha, commit: { message: x.title } })),
            files: c.files.map((f) => ({ filename: f.path, status: f.status, ...(f.from === undefined ? {} : { previous_filename: f.from }), ...(f.patch === undefined ? {} : { patch: f.patch }) })),
          });
        }
        if (rest.startsWith("releases") && req.method === "GET") return reply(200, []);
        const head = url.searchParams.get("head");
        const pullUrl = (n: number) => `http://x/${m[1]}/${m[2]}/pull/${n}`;
        if (rest === "pulls" && req.method === "GET" && head !== null) return reply(200, opened.map((p, i) => ({ html_url: pullUrl(i + 1), number: i + 1, body: p.body, head: { ref: p.head } })).filter((p) => `${m[1]}:${p.head.ref}` === head && !closed.has(p.number)));
        const one = /^pulls\/(\d+)$/.exec(rest);
        if (one !== null && req.method === "PATCH") {
          const pr = opened[Number(one[1]) - 1];
          if (pr === undefined) return reply(404, { message: "Not Found" });
          let body = "";
          for await (const chunk of req) body += (chunk as Buffer).toString();
          const sent = JSON.parse(body) as { body: string; title?: string };
          pr.body = sent.body;
          if (sent.title !== undefined) pr.title = sent.title;
          return reply(200, { html_url: pullUrl(Number(one[1])), number: Number(one[1]) });
        }
        if (rest.startsWith("pulls") && req.method === "GET") return reply(200, merged.map((p) => ({ number: p.number, title: p.title, html_url: `http://x/${m[1]}/${m[2]}/pull/${p.number}`, merged_at: p.merged_at, merge_commit_sha: p.merge_commit_sha, base: { ref: p.base } })));
        if (rest === "pulls" && req.method === "POST") {
          let body = "";
          for await (const chunk of req) body += (chunk as Buffer).toString();
          const pr = JSON.parse(body) as { title: string; head: string; base: string; body: string };
          opened.push(pr);
          return reply(201, { html_url: `http://x/${m[1]}/${m[2]}/pull/${opened.length}`, number: opened.length });
        }
        reply(404, { message: `no route for ${req.method} ${url.pathname}` });
      } catch (err) {
        reply(422, { message: (err as Error).message });
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, opened, closed, merged, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
