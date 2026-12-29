import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { buffer } from "node:stream/consumers";
import Anthropic from "@anthropic-ai/sdk";
import type { ModelRef, OmniqaConfig, Provider, Role } from "./config.ts";
import { validate, type JsonSchema } from "./schema.ts";

/** One decision request. Text in, JSON matching `schema` out. */
export interface ModelRequest {
  system: string;
  prompt: string;
  /**
   * Where `prompt` can be cut for a provider's prompt cache: offsets into it, ascending, the text before each being word for word what an
   * earlier call of the same run sent (an agent's task, then each of its steps so far). A client whose provider takes a cache mark sends
   * the pieces as blocks and marks the last; every other one sends the prompt whole. Without cuts the prompt is one text, as it always was.
   */
  cuts?: number[];
  schema: JsonSchema;
  /** The answer's token cap, its reasoning included; `null` sends none where the API allows it (Anthropic's requires one: the default there). */
  maxTokens?: number | null;
  /** The sampling temperature, sent to an OpenAI-compatible API; Anthropic's API is sent none. */
  temperature?: number;
  /** Base64 PNGs without a `data:` prefix, shown to the model before the prompt: the screenshot the executor and the verifier read. */
  images?: string[];
  /** The user message as texts and base64 PNGs in this order, in place of `prompt` and `images`: a visual judge's pictures, each after its label. */
  parts?: (string | { png: string })[];
  /** Asks the role's own model alone: its fallback, one model or a list, is not asked (a visual judge's corrective retry, which the earlier visual tester puts to its first model only). */
  noFallback?: boolean;
  /** Hears the token counts of the answer when the provider reports them. Every layer between the caller and the provider passes the request through, so a kernel step and a budget both listen. */
  onUsage?: (usage: Usage) => void;
  /** Hears which model answered, as its provider names it: the role's model, or its fallback. Once per answered call, passed through like `onUsage`: what a report's "answers from" line is made of. The provider that served it, where the answer names one (OpenRouter). */
  onAnswer?: (answer: { model: string; provider?: string; step?: number }) => void;
}

/** The token counts of one answer, as the provider reported them: `input` is every input token, the cache reads and writes included. */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** What the provider says the call cost, in dollars, where it says (OpenRouter's `usage.cost`). */
  cost?: number;
}

export const ZERO_USAGE: Readonly<Usage> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export const addUsage = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, ...(a.cost === undefined && b.cost === undefined ? {} : { cost: (a.cost ?? 0) + (b.cost ?? 0) }) });

/**
 * A provider client. Returns the model's raw text, expected to be JSON, with the token counts and the model that answered when
 * the provider reports them. A ref's `fallback` goes into the request where the provider takes one (Anthropic's `fallbacks`,
 * OpenRouter's `models`); a decline is thrown as ModelDeclined.
 */
export interface ModelClient {
  complete(ref: ModelRef, request: ModelRequest, apiKey: string): Promise<{ text: string; usage?: Usage; model?: string; provider?: string }>;
}

/** Role-level entry point used by the agent: picks the model for the role, calls the provider, parses and validates. */
export interface Models {
  complete<T>(role: Role, request: ModelRequest): Promise<T>;
}

export class ModelError extends Error {
  /** The provider's HTTP status when the answer was one; 402 means the account's credits ran out. */
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    if (status !== undefined) this.status = status;
  }
}

/** A 402 from the provider: no retry helps, the run stops at the first one. */
export const paymentRequired = (err: unknown): err is ModelError => err instanceof ModelError && err.status === 402;

/**
 * The provider was not reached: no connection was made, or it broke before an answer, on every try of the call. No case is
 * to blame and the next call would meet the same, so a run stops at the first one, as at a 402.
 */
export class ModelUnreachable extends ModelError {}

/** What stops a run at its first occurrence: the provider asks for payment, or cannot be reached. */
export const providerStops = (err: unknown): err is ModelError => paymentRequired(err) || err instanceof ModelUnreachable;

/**
 * A model answered and the answer cannot be used: cut off at the output limit, not JSON, not what the schema asks for. An outcome
 * of the call, as a decline is: the provider is fine and the next answer may be whole, so an agent's run says so in its next
 * step and goes on. `reason` says what was wrong without a word of the answer, which is what a run's output may print; the
 * message adds the answer's start, for a transcript and for the model's next step.
 */
export class UnusableAnswer extends ModelError {
  reason: string;
  /** The output limit an answer was cut off at, where the request sent one: the room `createModels` doubles for its one more ask. */
  limit?: number;
  constructor(reason: string, detail?: string) {
    super(detail === undefined ? reason : `${reason}: ${detail}`);
    this.reason = reason;
  }
}

/** An answer that ended at the output limit: half a JSON text, or none where the model's reasoning took every token. */
function cutOff(model: string, request: ModelRequest): UnusableAnswer {
  const limit = request.maxTokens === null ? undefined : (request.maxTokens ?? DEFAULT_MAX_TOKENS);
  const err = new UnusableAnswer(`${model} was cut off at the output limit${limit === undefined ? "" : ` of ${limit} tokens`}, its reasoning included, before it finished its answer`);
  if (limit !== undefined) err.limit = limit;
  return err;
}

/** The signal that ends a call at the model's deadline, and the error it ends with: no answer, which says nothing of the provider (no ModelUnreachable). */
function deadlineOf(ref: ModelRef): { signal?: AbortSignal; late: () => ModelError } {
  return { ...(ref.deadline === undefined ? {} : { signal: AbortSignal.timeout(ref.deadline * 1000) }), late: () => new ModelError(`${ref.model} gave no answer within ${ref.deadline} s`) };
}

/** `https://openrouter.ai/api/v1/chat/completions could not be reached in 3 tries: Connect Timeout Error (…)`: fetch and the SDK say only that it failed, and the reason is on the innermost cause (a name that does not resolve, a refused or timed-out connection, a certificate). */
function unreachable(url: string, tries: number, err: unknown): ModelUnreachable {
  let reason = err;
  while ((reason as { cause?: unknown } | null)?.cause !== undefined) reason = (reason as { cause: unknown }).cause;
  return new ModelUnreachable(`${url} could not be reached in ${tries} ${tries === 1 ? "try" : "tries"}: ${String((reason as { message?: unknown } | null)?.message ?? reason).split("\n")[0]}`);
}

/**
 * A model declined the request, by its provider's safeguards or by itself: an outcome of the call, not a failure of it, and no
 * reason to ask the same model again. `model` is the one that declined, as the config names it: the role's fallback where the
 * request had been put to it. The message names the category the provider gave and never its sentence or the model's own words,
 * which may repeat what the model was asked.
 */
export class ModelDeclined extends ModelError {
  model: string;
  constructor(model: string, category?: string) {
    super(`${model} declined the request${category === undefined ? "" : ` (${category})`}`);
    this.model = model;
  }
}

const DEFAULT_MAX_TOKENS = 4096;
/** The beta of Anthropic's Messages API that takes `fallbacks`: the models a request a safeguard declined is put to next, inside the same call. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/**
 * The prompt as the text blocks a provider's cache reads: one for each piece between `cuts`, the last of them marked, then the rest.
 * A cache is read only where an earlier call ended a block, so the piece before the marked one ends where the call before left its own
 * mark: each call reads all the calls before it sent and pays in full for what is new. An empty piece is no block (the API refuses an empty text).
 */
function textBlocks(prompt: string, cuts: number[]): Anthropic.TextBlockParam[] {
  const sent = cuts.map((end, i) => prompt.slice(cuts[i - 1] ?? 0, end)).filter((text) => text !== "");
  const rest = prompt.slice(cuts.at(-1) ?? 0);
  return [...sent.map((text, i) => ({ type: "text" as const, text, ...(i === sent.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}) })), ...(rest === "" ? [] : [{ type: "text" as const, text: rest }])];
}

/** A screenshot as Anthropic's Messages API takes an image. */
const anthropicImage = (data: string) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data } });

export function anthropicClient(fetchImpl: typeof fetch = globalThis.fetch): ModelClient {
  return {
    async complete(ref, request, apiKey) {
      const client = new Anthropic({ apiKey, fetch: fetchImpl });
      const images = request.images ?? [];
      const cuts = request.cuts ?? [];
      // Without images and cuts the content stays the plain prompt string: the request is byte for byte what it was before screenshots.
      const content = request.parts !== undefined
        ? request.parts.map((p) => (typeof p === "string" ? { type: "text" as const, text: p } : anthropicImage(p.png)))
        : images.length === 0 && cuts.length === 0 ? request.prompt : [...images.map(anthropicImage), ...textBlocks(request.prompt, cuts)];
      const { signal, late } = deadlineOf(ref);
      const params = {
        model: ref.model,
        max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
        // The system prompt (the skill, the product summary, the instructions) is the same on every call of a run: the breakpoint lets the provider serve it from its prompt cache. The user message changes every call and stays as it is.
        system: [{ type: "text" as const, text: request.system, cache_control: { type: "ephemeral" as const } }],
        messages: [{ role: "user" as const, content }],
        output_config: { format: { type: "json_schema" as const, schema: { ...request.schema } }, ...(ref.effort === undefined || ref.effort === "none" ? {} : { effort: ref.effort }) },
      };
      // A fallback rides in the request: when a safeguard declines, the API puts the same request to that model inside this call, and the answer's `model` says which one answered.
      // It sends nothing on after a rate limit or a server error, and skips a fallback that is rate limited: createModels asks the fallback itself then. Without one the request is what it always was.
      // A list of fallbacks is createModels' to ask, one model at a time.
      const next = typeof ref.fallback === "string" ? ref.fallback : undefined;
      const response = await (next === undefined ? client.messages.create(params, { signal }) : client.beta.messages.create({ ...params, betas: [FALLBACK_BETA], fallbacks: [{ model: next }] }, { signal })).catch((err: unknown) => {
        if (signal?.aborted === true) throw late();
        // The SDK tries a connection that fails again by itself (maxRetries), then says only "Connection error."
        throw err instanceof Anthropic.APIConnectionError ? unreachable(client.baseURL, client.maxRetries + 1, err) : err;
      });
      if (response.stop_reason === "refusal") {
        // The refusal is the last model's that ran: the fallback's where the usage lists an attempt of one (the whole chain declined), else the first model's.
        const attempts = (response.usage as { iterations?: { type: string }[] | null }).iterations ?? [];
        throw new ModelDeclined(next !== undefined && attempts.some((attempt) => attempt.type === "fallback_message") ? next : ref.model, response.stop_details?.category ?? undefined);
      }
      if (response.stop_reason === "max_tokens") throw cutOff(ref.model, request);
      // After a handoff the content starts with the block that marks it: the answer is the text.
      const text = response.content.find((b) => b.type === "text");
      if (text === undefined) throw new ModelError(`${ref.model} returned no text`);
      // Anthropic's input_tokens leaves out what the cache served or stored. ponytail: the counts are the answering attempt's; what a model that declined first had read is in usage.iterations and is not added (whether it is billed depends on why it declined). Sum them if a report's token counts must match the invoice.
      const u = response.usage;
      const cacheRead = u.cache_read_input_tokens ?? 0;
      const cacheWrite = u.cache_creation_input_tokens ?? 0;
      return { text: text.text, usage: { input: u.input_tokens + cacheRead + cacheWrite, output: u.output_tokens, cacheRead, cacheWrite }, model: response.model };
    },
  };
}

/** Map effort levels the OpenAI wire format does not know onto its ceiling. */
const OPENAI_EFFORT: Record<NonNullable<ModelRef["effort"]>, string> = { none: "none", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" };

/** Answers worth a retry: a rate limit or a provider hiccup; a 402 (credits) or a 400 is not. */
const RETRIED = new Set([429, 500, 502, 503, 504]);
const RETRIES = 2;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** OpenRouter, by its base url: the one OpenAI-compatible host that is sent fields of its own (a cache breakpoint, the models to try next). Every other host gets the request without them, since a strict one may refuse a field it does not know. */
const isOpenRouter = (ref: ModelRef): boolean => /openrouter\.ai/i.test(ref.baseUrl ?? "");

/**
 * An error as an OpenAI-compatible provider says it. A decline that comes as an error is a ModelDeclined of `model`: OpenRouter's
 * typed errors for a model that refused and for a content filter beside the model, and its moderation flag (a 403 with the reasons).
 */
function providerError(model: string, status: number | undefined, message: string, error: unknown): ModelError {
  const metadata = ((error as { metadata?: unknown } | null)?.metadata ?? {}) as { error_type?: unknown; reasons?: unknown };
  const category = metadata.error_type === "refusal" || metadata.error_type === "content_policy_violation" ? metadata.error_type : status === 403 && Array.isArray(metadata.reasons) ? "moderation" : undefined;
  return category === undefined ? new ModelError(message, status) : new ModelDeclined(model, category);
}

/** The `error` of a provider's answer, when its text is JSON that has one. */
function errorIn(text: string): unknown {
  try {
    return (JSON.parse(text) as { error?: unknown } | null)?.error;
  } catch {
    return undefined;
  }
}

/**
 * fetch over HTTP/1.1, for the calls to an OpenAI-compatible API. A fetch that takes the HTTP/2 a host offers (Node's did) sends all
 * of a process's calls over that one connection: on 2026-12-06 OpenRouter's edge reset every stream of it (ENHANCE_YOUR_CALM) after a
 * visual run's first two dozen pages, some hundred calls with page-sized pictures, and fetch went on sending there, so no later
 * call of the run got through while a new process did at once. Over HTTP/1.1 a call holds a connection alone, and one the host
 * closes is not used again, as with the HTTP/1.1 client of the earlier visual tester.
 * ponytail: a string body only, the answer read whole; Anthropic's SDK keeps the runtime's fetch, not seen failing so, the same swap if it does.
 */
export async function fetchHttp1(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  if (init.body !== undefined && init.body !== null && typeof init.body !== "string") throw new TypeError("fetchHttp1 sends a string body only");
  const url = new URL(input instanceof Request ? input.url : input);
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, { method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers)), ...(init.signal ? { signal: init.signal } : {}) }, resolve);
    req.on("error", reject);
    req.end(init.body ?? undefined);
  });
  const body = await buffer(res);
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) for (const v of value === undefined ? [] : Array.isArray(value) ? value : [value]) headers.append(name, v);
  const status = res.statusCode ?? 500;
  return new Response([101, 204, 205, 304].includes(status) || body.length === 0 ? null : body, { status, statusText: res.statusMessage ?? "", headers });
}

/** A screenshot as an OpenAI-compatible chat API takes an image. */
const openAiImage = (png: string) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } });

export function openAiCompatibleClient(fetchImpl: typeof fetch = fetchHttp1, o: { delayMs?: number } = {}): ModelClient {
  const delay = o.delayMs ?? 2_000;
  // OpenRouter spreads the requests for a model over the providers that serve it, each with a prompt cache of its own, and keeps a conversation on one
  // provider only where it can tell the conversation: by its first messages, which differ in every call here (the user message carries the step), or by
  // a session id. Measured on 2026-11-28 on Kimi K3.1 Pro, six calls of a growing prompt: without the id five providers answered and nothing was read
  // from a cache; with it one provider answered and 71% of the input was. The id is random and says nothing of the project.
  // ponytail: one session per client, so the test processes a run starts each have their own; an id handed down in the environment if their calls should share a provider.
  const session = randomUUID();
  return {
    async complete(ref, request, apiKey) {
      const url = `${(ref.baseUrl ?? "").replace(/\/+$/, "")}/chat/completions`;
      const { signal, late } = deadlineOf(ref);
      const images = request.images ?? [];
      // The cuts go out to OpenRouter alone, as the system text's mark does (below): it hands a mark to the providers that take one.
      const cuts = isOpenRouter(ref) ? (request.cuts ?? []) : [];
      // Without images and cuts the user message stays the plain prompt string, as before screenshots.
      const user = request.parts !== undefined
        ? request.parts.map((p) => (typeof p === "string" ? { type: "text", text: p } : openAiImage(p.png)))
        : images.length === 0 && cuts.length === 0 ? request.prompt : [...images.map(openAiImage), ...textBlocks(request.prompt, cuts)];
      // ponytail: the cache breakpoint (Anthropic's cache_control on the system text, which OpenRouter honours for the Anthropic models it serves) goes out to OpenRouter alone; every other host gets the request as it was, since a strict one may refuse the unknown field. A per-model switch when another gateway needs it.
      const system = isOpenRouter(ref) ? [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }] : request.system;
      // A fallback rides in the request to OpenRouter as the models it tries next when the first one "returns an error": its providers are down or rate limited, or moderation flagged the input.
      // A decline that comes as an answer is no error to it, and another host knows no such field: createModels asks the fallback itself then.
      const next = isOpenRouter(ref) && typeof ref.fallback === "string" ? ref.fallback : undefined;
      const send = () => fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: ref.model,
          ...(next === undefined ? {} : { models: [next] }),
          ...(isOpenRouter(ref) ? { session_id: session } : {}),
          // OpenAI's reasoning models refuse the deprecated max_tokens; OpenRouter takes either
          ...(request.maxTokens === null ? {} : { max_completion_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS }),
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          messages: [{ role: "system", content: system }, { role: "user", content: user }],
          response_format: { type: "json_schema", json_schema: { name: "decision", schema: request.schema, strict: true } },
          // OpenRouter turns reasoning off by its own field; its reasoning_effort is short for reasoning.effort.
          ...(ref.effort === undefined ? {} : ref.effort === "none" && isOpenRouter(ref) ? { reasoning: { enabled: false } } : { reasoning_effort: OPENAI_EFFORT[ref.effort] }),
          // The hosts that may serve the model, in order, and only those that take every field sent (a host that drops the json schema is none).
          ...(isOpenRouter(ref) && ref.hosts !== undefined ? { provider: { only: ref.hosts, order: ref.hosts, require_parameters: true } } : {}),
        }),
        ...(signal === undefined ? {} : { signal }),
      });
      // ponytail: two retries with a doubling delay (2 s, 4 s) cover an upstream rate limit of a few seconds, and a connection that fails for as long (fetch rejects: nothing answered); the Retry-After header when a provider's limits last longer.
      let failure: unknown;
      const over = (): boolean => signal?.aborted === true;
      // The deadline also ends a body still on its way.
      const read = <T>(body: Promise<T>): Promise<T> => body.catch((err: unknown) => {
        throw over() ? late() : err;
      });
      // An error that comes back from a request that named a fallback is the last model's: OpenRouter had sent the request on.
      const last = next ?? ref.model;
      for (let attempt = 0; ; attempt++) {
        const response = await send().catch((err: unknown) => void (failure = err));
        if (over()) throw late();
        const more = attempt < RETRIES;
        if (!more || (response !== undefined && !RETRIED.has(response.status))) {
          if (response === undefined) throw unreachable(url, RETRIES + 1, failure);
          if (!response.ok) {
            const said = await read(response.text());
            throw providerError(last, response.status, `${url} answered HTTP ${response.status}: ${said.slice(0, 500)}`, errorIn(said));
          }
          const body = (await read(response.json())) as { model?: unknown; provider?: unknown; error?: { code?: unknown } | null; choices?: { finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }; cost?: number } };
          // OpenRouter answers 200 once a provider has taken the request: what fails after that is an `error` in the body, with no choices.
          if (body.choices === undefined && body.error !== undefined && body.error !== null) {
            const code = typeof body.error.code === "number" ? body.error.code : undefined;
            throw providerError(last, code, `${url} answered an error${code === undefined ? "" : ` (${code})`}: ${JSON.stringify(body.error).slice(0, 500)}`, body.error);
          }
          const answered = typeof body.model === "string" ? body.model : undefined;
          const choice = body.choices?.[0];
          // A decline that comes as an answer: a filter ended it (`content_filter`), or the model's words are in `refusal` where its content would be.
          // The fallback declined when it is the model the answer names: OpenRouter had sent the request on after an error of the first.
          if (choice?.finish_reason === "content_filter" || (typeof choice?.message?.refusal === "string" && choice.message.refusal !== "")) throw new ModelDeclined(next !== undefined && answered === next ? next : ref.model);
          // Before the content is looked at: a model whose reasoning took every token has none.
          if (choice?.finish_reason === "length") throw cutOff(answered ?? ref.model, request);
          const content = choice?.message?.content;
          // OpenAI's prompt_tokens counts every input token; cached_tokens is the part read from the cache, cache_write_tokens (OpenRouter) the part stored.
          // OpenRouter adds what the call cost (its credits are dollars) and names the provider that served it, with nothing asked for.
          const u = body.usage;
          const usage = u === undefined ? undefined : { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0, cacheRead: u.prompt_tokens_details?.cached_tokens ?? 0, cacheWrite: u.prompt_tokens_details?.cache_write_tokens ?? 0, ...(typeof u.cost === "number" ? { cost: u.cost } : {}) };
          const provider = typeof body.provider === "string" ? body.provider : undefined;
          if (typeof content === "string" && content.trim() !== "") return { text: content, ...(usage === undefined ? {} : { usage }), ...(answered === undefined ? {} : { model: answered }), ...(provider === undefined ? {} : { provider }) };
          // An answer without content, which neither declined nor ran out of room, is the provider's hiccup, as a 503 is: seen from
          // OpenRouter on three first runs of a test in a week, an HTTP 200 with a message and nothing in it. Each ended the run
          // it came in, and a writer's round with it. No words are no content either: nothing a schema asks for is empty. It is
          // asked for again within the call's tries, and what it cost is the call's: nobody else hears of an answer thrown away.
          if (usage !== undefined) request.onUsage?.(usage);
          if (!more) throw new ModelError(`${url} returned no content in ${RETRIES + 1} tries`);
        }
        await sleep(delay * 2 ** attempt);
        if (over()) throw late();
      }
    },
  };
}

/** The model configured for `role`, else models.default. */
export function modelFor(models: OmniqaConfig["models"], role: Role): ModelRef {
  return models[role] ?? models.default;
}

function parseJson(text: string): unknown {
  const unfenced = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(unfenced);
  } catch {
    throw new UnusableAnswer("model answer is not JSON", text.slice(0, 500));
  }
}

export function createModels(
  models: OmniqaConfig["models"],
  opts: { env?: Record<string, string | undefined>; clients?: Partial<Record<Provider, ModelClient>> } = {},
): Models {
  const env = opts.env ?? process.env;
  const clients: Record<Provider, ModelClient> = {
    anthropic: opts.clients?.anthropic ?? anthropicClient(),
    "openai-compatible": opts.clients?.["openai-compatible"] ?? openAiCompatibleClient(),
  };
  return {
    async complete<T>(role: Role, request: ModelRequest): Promise<T> {
      const { fallback: then, ...own } = modelFor(models, role);
      const first: ModelRef = then === undefined || request.noFallback === true ? own : { ...own, fallback: then };
      const apiKey = env[first.apiKeyEnv];
      if (apiKey === undefined || apiKey === "") throw new ModelError(`${first.apiKeyEnv} is not set; the ${role} model ${first.model} needs it`);
      const hasImages = (request.images?.length ?? 0) > 0 || (request.parts ?? []).some((p) => typeof p !== "string");
      /** One call on one model, with the request's room for its answer or `maxTokens`. */
      const once = (ref: ModelRef, maxTokens?: number) => clients[ref.provider].complete(ref, maxTokens === undefined ? request : { ...request, maxTokens }, apiKey).catch((err: unknown) => {
        // A refused key names its env var and the key that goes there: an OpenRouter key in ANTHROPIC_API_KEY reaches Anthropic's API.
        if ((err as { status?: unknown }).status === 401) {
          const [api, key] = ref.provider === "anthropic" ? ["Anthropic's API", "an Anthropic API key"] : [ref.baseUrl, "a key for that API"];
          throw new ModelError(`${api} refused the key in ${ref.apiKeyEnv} (HTTP 401): the ${role} model ${ref.model} needs ${key} there; ${(err as Error).message.replace(/\s+/g, " ")}`, 401);
        }
        // A provider answers 400 to an image a text-only model cannot read: say which role needs a model that reads images; the provider's own message follows on one line.
        // A 400 about the image's size (`image exceeds 5 MB maximum: 8388608 bytes > 5242880 bytes`) stays the provider's own: the model reads images, that one was too big.
        if (hasImages && (err as { status?: unknown }).status === 400 && !/exceed|too large|maximum|bytes|\bMB\b|size/i.test((err as Error).message)) {
          throw new ModelError(`the ${role} model ${ref.model} answered HTTP 400 to a request with a screenshot: the ${role} role needs a model that reads images (set models.${role} in omniqa.config.ts); ${(err as Error).message.replace(/\s+/g, " ")}`, 400);
        }
        throw err;
      });
      /**
       * A model's answer: one cut off at the output limit is asked for once more with twice the room. A model's reasoning counts
       * against the limit, so on a hard page it spends the room before a word of the answer, and the caller (a step of a
       * test, a review) would fail on an answer that was never written. A model that has no such room refuses the second ask,
       * by a 400 or in its client before a request is sent (an error that is none of this layer's and has no status): the
       * failure stays the cut-off, which a caller knows how to go on from.
       * ponytail: once, at twice; a model that reasons past that fails the call as before, and a limit per role in the config is the upgrade.
       */
      const ask = (ref: ModelRef) => once(ref).catch((err: unknown) => {
        if (!(err instanceof UnusableAnswer) || err.limit === undefined) throw err;
        return once(ref, err.limit * 2).catch((again: unknown) => {
          const status = (again as { status?: unknown }).status;
          throw status === 400 || (status === undefined && !(again instanceof ModelError)) ? err : again;
        });
      });
      /** The answer heard and checked: its usage and model to the listeners, then the JSON the schema asks for. */
      const take = (answer: Awaited<ReturnType<typeof ask>>, asked: ModelRef, step?: number): T => {
        if (answer.usage !== undefined) request.onUsage?.(answer.usage);
        request.onAnswer?.({ model: answer.model ?? asked.model, ...(answer.provider === undefined ? {} : { provider: answer.provider }), ...(step === undefined ? {} : { step }) });
        const value = parseJson(answer.text);
        const problems = validate(request.schema, value);
        if (problems.length > 0) throw new UnusableAnswer("model answer does not match the schema", `${problems.join("; ")} in ${answer.text.slice(0, 500)}`);
        return value as T;
      };
      if (Array.isArray(first.fallback)) {
        // A fallback list: each model in turn, with its own effort, hosts and deadline, until one gives a usable answer. What no model of
        // the list can change ends it: the account's credits, a provider out of reach, a refused key.
        const { fallback, ...head } = first;
        const base = { provider: head.provider, apiKeyEnv: head.apiKeyEnv, ...(head.baseUrl === undefined ? {} : { baseUrl: head.baseUrl }), ...(head.maxImageEdge === undefined ? {} : { maxImageEdge: head.maxImageEdge }) };
        const chain: ModelRef[] = [head, ...fallback.map((step) => ({ ...base, ...step }))];
        const failed: string[] = [];
        for (const [i, ref] of chain.entries()) {
          try {
            return take(await ask(ref), ref, i === 0 ? undefined : i);
          } catch (err) {
            if (providerStops(err) || (err as { status?: unknown }).status === 401) throw err;
            failed.push(`${ref.model}${ref.effort === undefined ? "" : ` (effort ${ref.effort})`}: ${(err as Error).message}`);
          }
        }
        throw new ModelError(failed.join("; "));
      }
      let asked = first;
      const answer = await ask(first).catch((err: unknown) => {
        // The role's fallback model is asked once, where its provider has not put the request to it already: after a decline of the first
        // model (one that names the fallback is the provider's whole chain declining), and after a server error, which OpenRouter sends
        // on itself and no other API does. A model that declined is never asked again.
        const { fallback, ...rest } = first;
        const next = typeof fallback === "string" ? fallback : undefined;
        const itsTurn = err instanceof ModelDeclined ? err.model !== next : Number((err as { status?: unknown }).status) >= 500 && !isOpenRouter(first);
        if (next === undefined || !itsTurn) throw err;
        asked = { ...rest, model: next };
        return ask(asked);
      });
      return take(answer, asked);
    },
  };
}
