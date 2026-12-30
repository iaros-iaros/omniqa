import { appendFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { describeProject, type OmniqaConfig, type Project, type Role } from "./config.ts";
import { addUsage, ModelDeclined, UnusableAnswer, ZERO_USAGE, type ModelRequest, type Models, type Usage } from "./model.ts";
import type { Product } from "./product.ts";
import { validate, type JsonSchema } from "./schema.ts";
import type { State } from "./state.ts";
import { TEST_REPO_TOKEN } from "./git.ts";

/** Where every agent run leaves its transcript: `<timestamp>-<role>.jsonl`. */
export const RUNS_DIR = join(".omniqa", "runs");
/** Product-specific notes appended to every role's system prompt when present. HTML comments are stripped. */
export const INSTRUCTIONS_FILE = join(".omniqa", "instructions.md");
export const DEFAULT_AGENT_BUDGET = 20;
/** A tool result longer than this is cut, in the prompt and in the transcript. */
export const MAX_RESULT = 12_000;

/** A tool the kernel may call: its args are validated against `schema` before `run`; the result text goes back to the model. */
export interface AgentTool {
  name: string;
  description: string;
  schema: JsonSchema;
  run(args: Record<string, unknown>): Promise<string>;
  /** Its result is the run's answer: the run ends when it has run, as with done. A structured last word (a verdict, a list) without one more model call. */
  final?: boolean;
}

/** What a role answers each step: a tool with its args as a JSON object literal, or done with the final answer. */
export interface AgentDecision {
  tool: string;
  args: string;
  done: boolean;
  output: string;
}

export interface Turn {
  question: string;
  answer: string;
}

export interface Transcript {
  file: string;
  append(entry: Record<string, unknown>): Promise<void>;
  /** What `append` does to a line, for a text that is cut before it is appended (a tool's result): cut first, a secret at the cut would keep its head. */
  redact?(text: string): string;
}

export function transcriptName(role: string, now = new Date()): string {
  return `${now.toISOString().replace(/[:.]/g, "-")}-${role}.jsonl`;
}

/**
 * A secret in the forms a text carries it in: as it is, JSON-escaped (a serialized line), percent-encoded (a url), form-encoded
 * (a body) and in base64. ponytail: a secret inside a longer base64 text (`user:password` of a Basic header) is not found;
 * the header's name is what the masks of a transcript go by.
 */
function forms(secret: string): string[] {
  const bytes = Buffer.from(secret);
  const encoded = (encode: () => string): string[] => {
    try {
      return [encode()];
    } catch {
      return []; // a lone surrogate has no percent-encoding
    }
  };
  return [secret, JSON.stringify(secret).slice(1, -1), ...encoded(() => encodeURIComponent(secret)), ...encoded(() => new URLSearchParams({ v: secret }).toString().slice(2)), bytes.toString("base64"), bytes.toString("base64url")];
}

/** Secrets of four characters or more replaced in every form above, the longest first, in any case (a page shows an address in lower case). */
export function redactor(secrets: Iterable<string>): (text: string) => string {
  const needles = [...new Set([...new Set(secrets)].filter((s) => s.length >= 4).flatMap(forms))].toSorted((a, b) => b.length - a.length);
  if (needles.length === 0) return (text) => text;
  const found = new RegExp(needles.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  return (text) => text.replace(found, "[redacted]");
}

/** The values of every env var omniqa.config.ts names or defaults to (model keys, git-host tokens, the device proxy's token, the webhook secret, the product token, the notify webhook url) that is set: the redactor's input. */
export function secretValues(config: OmniqaConfig, env: Record<string, string | undefined>): string[] {
  // The names a git host and the device proxy read when the config names none: a CI job has them set.
  const names = new Set<string>([...Object.values(config.models).map((m) => m.apiKeyEnv), "GITHUB_TOKEN", "GITLAB_TOKEN", "AGENT_DEVICE_DAEMON_AUTH_TOKEN", TEST_REPO_TOKEN]);
  for (const section of [config.gitHosts, config.devices]) {
    for (const entry of Object.values(section as Record<string, unknown>)) {
      const token = (entry as { tokenEnv?: unknown } | null)?.tokenEnv;
      if (typeof token === "string") names.add(token);
    }
  }
  if (config.changelog !== undefined) names.add(config.changelog.webhookSecretEnv).add(config.changelog.tokenEnv);
  names.add(config.notify.webhookEnv);
  return [...names].map((n) => env[n]).filter((v): v is string => typeof v === "string" && v.length >= 4);
}

/** The transcripts a folder keeps. One is some 200 KB and every plan, write, chat, sync and knowledge command leaves one, on a machine that runs them for months: the folder stays at megabytes. */
export const MAX_TRANSCRIPTS = 50;

/**
 * Room for the transcript about to be opened: the `.jsonl` files of `dir` beyond the newest that fit with it leave, the one
 * last written longest ago first (a chat's name does not start with its time, so a name does not say the age).
 * ponytail: transcripts alone. A sync's two reports beside them are a few kilobytes each and stay; the ones `state.json` no
 * longer names (it keeps 20 syncs) are what to take away when they add up.
 */
async function makeRoom(dir: string, opening: string): Promise<void> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl") && f !== opening);
  if (files.length < MAX_TRANSCRIPTS) return;
  const written = await Promise.all(files.map(async (f) => ({ f, at: (await stat(join(dir, f)).catch(() => undefined))?.mtimeMs ?? 0 })));
  for (const { f } of written.toSorted((a, b) => b.at - a.at).slice(MAX_TRANSCRIPTS - 1)) await rm(join(dir, f), { force: true });
}

/** JSON lines under `dir`, which keeps its last MAX_TRANSCRIPTS of them; every line passes through `redact` after serialization. */
export async function openTranscript(dir: string, name: string, o: { now?: () => Date; redact?: (text: string) => string } = {}): Promise<Transcript> {
  await mkdir(dir, { recursive: true });
  await makeRoom(dir, name);
  const file = join(dir, name);
  const now = o.now ?? (() => new Date());
  const redact = o.redact ?? ((t: string) => t);
  return { file, redact, append: (entry) => appendFile(file, `${redact(JSON.stringify({ at: now().toISOString(), ...entry }))}\n`) };
}

export function decisionSchema(tools: AgentTool[]): JsonSchema {
  // ponytail: args travel as a JSON object literal in a string, the one decision shape every provider's strict schema mode accepts; a per-tool anyOf when validate() learns anyOf.
  return {
    type: "object",
    properties: {
      tool: { type: "string", enum: [...tools.map((t) => t.name), ""], description: "The tool to call next, or an empty string when done" },
      args: { type: "string", description: 'The tool\'s arguments as a JSON object literal, e.g. {"query": "login"}; "{}" when the tool takes none or when done' },
      done: { type: "boolean", description: "true when output holds the final answer" },
      output: { type: "string", description: "The final answer when done, else an empty string" },
    },
    required: ["tool", "args", "done", "output"],
    additionalProperties: false,
  };
}

const clip = (text: string, max = MAX_RESULT) => (text.length <= max ? text : `${text.slice(0, max)}\n… truncated: ${text.length - max} more characters`);
const firstLine = (text: string) => text.split("\n")[0] || "failed";

/** `search_knowledge(query: string, limit?: integer)` */
function signature(tool: AgentTool): string {
  const props = Object.entries(tool.schema.properties ?? {}).map(([k, s]) => `${k}${tool.schema.required?.includes(k) ? "" : "?"}: ${s.type ?? "any"}`);
  return `${tool.name}(${props.join(", ")})`;
}

/** Each environment with its tier and both switches said outright: a planner told nothing of mutations took a production that allows them for read-only. */
export function productSummary(product: Product, projects: Project[] = []): string {
  const envs = Object.entries(product.environments).map(([n, e]) => `${n} ${e.url} (${e.tier}, ${e.mutations ? "mutations on" : "read-only"}, explore ${e.explore ? "on" : "off"})`);
  const lines = [`Product: ${product.name}`, `Environments: ${envs.join("; ")}`];
  if (projects.length > 0) lines.push(`Projects: ${projects.map(describeProject).join(", ")}`);
  if (product.mailbox !== undefined) lines.push("Mailbox: each test has an address of its own and reads its letters (the mail steps); signUp signs up at it");
  return lines.join("\n");
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function stateSummary(state: State): string {
  const runs = state.lastRuns ?? [];
  const last = runs.at(-1);
  const runText = last === undefined
    ? "no recorded runs"
    : `${plural(runs.length, "recorded run")} (last ${last.at} ${last.projects.join(", ") || "all projects"} on ${last.environment ?? "the default environment"}: ${last.passed} passed, ${last.failed} failed, ${last.skipped} skipped)`;
  const k = state.knowledge ?? {};
  const parts = [
    ...(k.repos === undefined ? [] : [plural(k.repos.length, "repo")]),
    ...(k.pages === undefined ? [] : [`${k.pages} crawled pages`]),
    ...(k.chunks === undefined ? [] : [`${k.chunks} indexed chunks${k.lastIndex === undefined ? "" : ` (${k.lastIndex})`}`]),
  ];
  return `State: ${runText}; knowledge: ${parts.length === 0 ? "none yet" : parts.join(", ")}; ${plural(state.pendingChanges.length, "pending change")}`;
}

export function parseInstructions(text: string): string | undefined {
  const t = text.replace(/<!--[\s\S]*?-->/g, "").trim();
  return t === "" ? undefined : t;
}

export async function readInstructions(dir: string): Promise<string | undefined> {
  try {
    return parseInstructions(await readFile(join(dir, INSTRUCTIONS_FILE), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export interface RunAgentOptions {
  role: Role;
  /** The shipped skill's markdown: the start of the system prompt. */
  skill: string;
  tools: AgentTool[];
  /** The question or task. */
  input: string;
  models: Models;
  transcript: Transcript;
  /** Model calls at most. Default 20. */
  budget?: number;
  /** Output tokens per decision; the planner needs room for a whole plan. Default: the model layer's. */
  maxTokens?: number;
  product?: Product;
  projects?: Project[];
  state?: State;
  instructions?: string;
  /** Earlier turns of the conversation, oldest first. */
  history?: Turn[];
  /** A line for every step's prompt, given the model calls the run has left: what a long run may still spend. Default: the count, and on the last call that it is the last. */
  status?: (callsLeft: number) => string;
  /**
   * How many of the newest steps keep their results whole in the prompt, at least; an older result is cut to its start, and the tool
   * can be asked again. Results are cut a block of this many at a time, so between `recent` and twice that less one are whole,
   * and the prompt's text only grows between two cuts. Default: every step, which a run of a few steps affords and one of hundreds does not.
   */
  recent?: number;
  log?: (line: string) => void;
  /**
   * What of the caller's work is still open, asked when the agent sets done. Where it names something, the done is not taken: the
   * step's error says what is open, and the run goes on. Once in a row, so a done repeated right after it is the agent's answer.
   * A model set done in the middle of a walk, with a request for its next turn in the answer's place (once in 3,700 steps of a
   * writer on a real product), and the case ended there with its round paid for.
   */
  unfinished?: () => string | undefined;
  /** Called as each model call starts, with its number: what a long run shows of itself while it waits for an answer. */
  onCall?: (n: number) => void;
}

export interface AgentStep {
  step: number;
  decision: AgentDecision;
  tool?: string;
  args?: unknown;
  result?: string;
  error?: string;
  /** The tokens of the step's model call, when the provider reported them. */
  tokens?: Usage;
  /** The model that answered the step, as its provider names it: the role's own, or its fallback. */
  model?: string;
  /** The provider that served the step's answer, where the model layer names one: what a model costs differs by who serves it. */
  provider?: string;
  /** The model declined the step: it has no decision, and the next prompt says so. */
  declined?: true;
  /** The model's answer to the step could not be used (cut off at the output limit, not JSON, not what the schema asks for): no decision either, and the next prompt says what was wrong. */
  unusable?: true;
  ms: { model: number; tool: number };
}

export interface AgentRun {
  /** done: output holds the answer; budget: the steps ran out; error: two tool errors in a row, output names the last. */
  status: "done" | "budget" | "error";
  output: string;
  steps: AgentStep[];
  calls: number;
  /** The tools that ran successfully, in first-use order. */
  tools: string[];
  /** The steps a model declined. */
  declined: number;
  /** The models that answered, each with the steps it answered: what tells a role's own model from its fallback. */
  answered: Record<string, number>;
  ms: number;
}

function systemPrompt(o: RunAgentOptions): string {
  const blocks = [
    o.skill.trim(),
    ["Tools (reply with exactly one JSON decision per step: a tool with its args as a JSON object literal in a string, or done with the final answer in output):", ...o.tools.map((t) => `- ${signature(t)}: ${t.description}`)].join("\n"),
  ];
  if (o.product !== undefined) blocks.push(productSummary(o.product, o.projects));
  if (o.state !== undefined) blocks.push(stateSummary(o.state));
  if (o.instructions !== undefined) blocks.push(`Project instructions (.omniqa/instructions.md):\n${o.instructions}`);
  return blocks.join("\n\n");
}

/** What the prompt keeps of a result older than the newest steps. */
const OLD_RESULT = 300;

/**
 * The conversation as one prompt: earlier turns, the task, then every tool call of this answer with its result or error, and what the run
 * has left. `cuts` are the ends of what the next call sends again word for word (the task, then each step), for the provider's cache.
 */
function stepPrompt(o: RunAgentOptions, steps: AgentStep[], callsLeft: number): { prompt: string; cuts: number[] } {
  const history = (o.history ?? []).flatMap((t) => [`user: ${t.question}`, `assistant: ${t.answer}`]);
  // With `recent`, the steps whose results are cut: those before the end of the last block that leaves `recent` results whole. A
  // block at a time, not a step a call: what a call sent stays the same text in the next calls until a block ends, and that
  // text is what a provider's cache serves.
  const block = Math.max(1, o.recent ?? 1);
  const frozen = o.recent === undefined ? 0 : Math.max(0, Math.floor((steps.length - o.recent) / block) * block);
  const shown = (text: string, i: number): string => (i >= frozen || text.length <= OLD_RESULT ? text : `${text.slice(0, OLD_RESULT)}\n… cut: ${text.length - OLD_RESULT} more characters of an older result`);
  const head = `${[...(history.length === 0 ? [] : ["Conversation so far:", ...history, ""]), `Task: ${o.input}`, "Tool calls so far:"].join("\n")}\n`;
  // A done among the steps is one that was not taken (`unfinished`): its error says why.
  const taken = steps.map((s, i) => `${s.declined === true || s.unusable === true ? `${i + 1}. (no decision)` : s.decision.done ? `${i + 1}. done` : `${i + 1}. ${s.tool ?? s.decision.tool} ${JSON.stringify(s.args ?? s.decision.args)}`}\n${s.error ?? shown(s.result as string, i)}\n`);
  const rest = [
    ...(taken.length === 0 ? ["none"] : []),
    // An agent that does not know its budget reads until the budget ends the run, with nothing written.
    o.status?.(callsLeft) ?? (callsLeft === 1 ? "This is the last model call: finish the task with it." : `Model calls left: ${callsLeft}, this one included.`),
    "",
    "Decide: call the next tool, or set done with the final answer in output.",
  ].join("\n");
  // One cut after the task and the steps cut for good, then one after each step whose result is whole: the text before a cut is
  // word for word what the call before sent, except in the call that ends a block.
  let end = 0;
  return { prompt: head + taken.join("") + rest, cuts: [head + taken.slice(0, frozen).join(""), ...taken.slice(frozen)].map((piece) => (end += piece.length)) };
}

/**
 * A tool call's arguments. A backslash JSON does not allow, as a regular expression writes it in args that travel in a string
 * (`signUp\(`), is the backslash it is written as: the call goes through instead of costing a step.
 */
function parseArgs(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(text.replace(/\\(.)/gs, (escape, c: string) => (`"\\/bfnrtu`.includes(c) ? escape : `\\\\${c}`)));
    } catch {
      return undefined;
    }
  }
}

/**
 * What a tool throws where the call was right and what it worked on failed (a step the product did not take). The agent reads
 * the whole message as the step's error and goes on from it: it is none of the two errors in a row that end a run, which are
 * calls an agent got wrong.
 */
export class ToolFailure extends Error {}

/** The tool loop: one decision per step on the named role, args validated before run, results fed back as text, every step a transcript line. Stops on done, on the budget, or on the second error in a row (a ToolFailure aside). */
export async function runAgent(o: RunAgentOptions): Promise<AgentRun> {
  const started = Date.now();
  const budget = o.budget ?? DEFAULT_AGENT_BUDGET;
  const schema = decisionSchema(o.tools);
  const system = systemPrompt(o);
  const steps: AgentStep[] = [];
  const used: string[] = [];
  await o.transcript.append({ kind: "start", role: o.role, input: o.input, tools: o.tools.map((t) => t.name), budget });
  const finish = async (status: AgentRun["status"], output: string): Promise<AgentRun> => {
    const answered: Record<string, number> = {};
    for (const s of steps) if (s.model !== undefined) answered[s.model] = (answered[s.model] ?? 0) + 1;
    const run: AgentRun = { status, output, steps, calls: steps.length, tools: used, declined: steps.filter((s) => s.declined === true).length, answered, ms: Date.now() - started };
    await o.transcript.append({ kind: "end", status, output, steps: steps.length, calls: run.calls, ms: run.ms });
    return run;
  };
  let failedBefore = false;
  /** The step before was a done that was not taken. */
  let undone = false;
  for (let n = 1; n <= budget; n++) {
    const t0 = Date.now();
    const metered: { tokens?: Usage; model?: string; provider?: string } = {};
    let decision: AgentDecision;
    o.onCall?.(n);
    try {
      decision = await o.models.complete<AgentDecision>(o.role, { system, ...stepPrompt(o, steps, budget - n + 1), schema, ...(o.maxTokens === undefined ? {} : { maxTokens: o.maxTokens }), onUsage: (u) => (metered.tokens = u), onAnswer: (a) => {
        metered.model = a.model;
        if (a.provider !== undefined) metered.provider = a.provider;
      } });
    } catch (err) {
      if (!(err instanceof ModelDeclined) && !(err instanceof UnusableAnswer)) throw err;
      // A decline is an outcome of the step, not a failure of the run: it is recorded, the next prompt says so, and the run goes on.
      // So is an answer that cannot be used (cut off at the output limit, not JSON): one bad answer in hundreds does not end a run.
      // Twice in a row, the model will not do this task: the run ends with what it did before, and says why in words of its own,
      // never the answer's.
      const { twice, ...outcome } = err instanceof ModelDeclined
        ? { declined: true as const, error: `the model declined this step: ${err.message}`, twice: "the model declined two steps in a row" }
        : { unusable: true as const, error: `the answer to this step could not be used, so decide again (an answer that was cut off needs less in it): ${err.message}`, twice: `the model's answer could not be used two steps in a row: ${err.reason}` };
      // ponytail: an answer the provider cut off is a call without its tokens (the client throws before it hands them over); carry the usage on the error if the sums matter.
      const failed: AgentStep = { step: n, decision: { tool: "", args: "{}", done: false, output: "" }, ...metered, ...outcome, ms: { model: Date.now() - t0, tool: 0 } };
      steps.push(failed);
      await o.transcript.append({ kind: "step", ...failed });
      o.log?.(outcome.error);
      if (failedBefore) return finish("error", twice);
      failedBefore = true;
      continue;
    }
    const step: AgentStep = { step: n, decision, ...metered, ms: { model: Date.now() - t0, tool: 0 } };
    /** The result as the transcript keeps it: redacted, then cut. */
    let kept: string | undefined;
    /** The step's error is a call the agent got wrong (a tool that is not there, arguments it does not take, a tool's refusal), not a failure of what a tool worked on. */
    let wrong = true;
    if (decision.done) {
      const open = undone ? undefined : o.unfinished?.();
      if (open !== undefined) step.error = `done was not taken: ${open}`;
      steps.push(step);
      await o.transcript.append({ kind: "step", ...step });
      if (step.error === undefined) return finish("done", decision.output);
      // Neither a call the agent got wrong, of the two in a row that end a run, nor one that ran.
      o.log?.(firstLine(step.error));
      undone = true;
      continue;
    }
    undone = false;
    const tool = o.tools.find((t) => t.name === decision.tool);
    if (tool === undefined) {
      step.error = `unknown tool ${JSON.stringify(decision.tool)}; call one of ${o.tools.map((t) => t.name).join(", ")} or set done`;
    } else {
      step.tool = tool.name;
      const args = parseArgs(decision.args || "{}");
      const problems = typeof args === "object" && args !== null && !Array.isArray(args) ? validate(tool.schema, args) : ["$ must be a JSON object literal"];
      if (problems.length > 0) {
        step.error = `invalid arguments for ${tool.name}: ${problems.join("; ")}`;
      } else {
        step.args = args;
        const t1 = Date.now();
        try {
          const result = await tool.run(args as Record<string, unknown>);
          step.result = clip(result);
          if (o.transcript.redact !== undefined) kept = clip(o.transcript.redact(result));
          if (!used.includes(tool.name)) used.push(tool.name);
        } catch (err) {
          wrong = !(err instanceof ToolFailure);
          step.error = `${tool.name} failed: ${wrong ? firstLine((err as Error).message) : (err as Error).message}`;
        }
        step.ms.tool = Date.now() - t1;
      }
    }
    steps.push(step);
    await o.transcript.append({ kind: "step", ...step, ...(kept === undefined ? {} : { result: kept }) });
    o.log?.(step.error === undefined ? `${tool?.name}: ok in ${step.ms.tool} ms` : firstLine(step.error));
    if (step.error === undefined && tool?.final === true) return finish("done", step.result as string);
    if (step.error === undefined || !wrong) {
      failedBefore = false;
    } else if (failedBefore) {
      return finish("error", step.error);
    } else {
      failedBefore = true;
    }
  }
  return finish("budget", "");
}

export interface ReviewVerdict {
  verdict: "approve" | "revise";
  feedback: string;
  evidence: string;
  /** true ends the rounds after this one: no revision can satisfy the feedback (the material promises what its creator cannot produce), so the draft goes to a human. Left out by a verdict the code builds itself (a red first run). */
  needsHuman?: boolean;
}

export const REVIEW_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "revise"] },
    feedback: { type: "string", description: "What the next draft must change; empty when approved" },
    evidence: { type: "string", description: "The quote from the material that supports the verdict" },
    needsHuman: { type: "boolean", description: "true only with revise, when no revision can satisfy the feedback because the material promises what its creator cannot produce (a check no test step expresses, a fact the sources lack): the rounds end and a human decides; false otherwise" },
  },
  required: ["verdict", "feedback", "evidence", "needsHuman"],
  additionalProperties: false,
};

export const DEFAULT_REVIEW_ROUNDS = 3;

/** Thrown by a budgeted model layer before the call that would exceed its limit. */
export class BudgetExceeded extends Error {}

export interface Budgeted {
  models: Models;
  /** Calls made so far; a refused call is not counted. */
  readonly used: number;
  readonly limit: number;
  /** The tokens of the calls made here, summed per model role from what the provider reported; absent for a role whose answers carried none. A charged call brings none. */
  readonly usage: Partial<Record<Role, Usage>>;
  /** Count calls made elsewhere (an omniqa test child process) against the limit. */
  charge(n: number): void;
}

/** A model layer that counts every complete() across roles, review rounds included, and stops at `limit` with a clear message. */
export function budgeted(models: Models, limit: number): Budgeted {
  let used = 0;
  const usage: Partial<Record<Role, Usage>> = {};
  return {
    models: {
      async complete<T>(role: Role, request: ModelRequest): Promise<T> {
        if (used >= limit) throw new BudgetExceeded(`model call budget of ${limit} reached (used ${used}); raise it with --budget`);
        used++;
        return models.complete<T>(role, {
          ...request,
          onUsage: (u) => {
            usage[role] = addUsage(usage[role] ?? ZERO_USAGE, u);
            request.onUsage?.(u);
          },
        });
      },
    },
    get used() {
      return used;
    },
    limit,
    usage,
    charge: (n) => {
      used += n;
    },
  };
}

export interface Reviewed<T> {
  draft: T;
  verdict: ReviewVerdict;
  rounds: number;
  /** The rounds ran out without an approval: the draft is the last one, for a human to judge. */
  needsHuman: boolean;
}

export interface ReviewOptions<T> {
  create(feedback?: string): Promise<T>;
  review(draft: T): Promise<ReviewVerdict>;
  /** Default 3. */
  maxRounds?: number;
  transcript?: Transcript;
  label?: string;
}

/** Creator and reviewer loop: create, review, repeat with the feedback until approve or the rounds run out (then needsHuman); a verdict with needsHuman ends the loop after its own round the same way. */
export async function withReview<T>(o: ReviewOptions<T>): Promise<Reviewed<T>> {
  const max = o.maxRounds ?? DEFAULT_REVIEW_ROUNDS;
  let feedback: string | undefined;
  let draft!: T;
  let verdict!: ReviewVerdict;
  for (let round = 1; round <= max; round++) {
    const t0 = Date.now();
    draft = await o.create(feedback);
    const t1 = Date.now();
    verdict = await o.review(draft);
    await o.transcript?.append({ kind: "review", label: o.label ?? "review", round, draft, verdict, ms: { create: t1 - t0, review: Date.now() - t1 } });
    if (verdict.verdict === "approve") return { draft, verdict, rounds: round, needsHuman: false };
    if (verdict.needsHuman === true) return { draft, verdict, rounds: round, needsHuman: true };
    feedback = verdict.feedback;
  }
  return { draft, verdict, rounds: max, needsHuman: true };
}
