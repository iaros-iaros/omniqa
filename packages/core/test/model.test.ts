import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect as connectHttp2, createSecureServer as createHttp2SecureServer } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRef } from "../src/config.ts";
import { budgeted } from "../src/kernel.ts";
import { addUsage, anthropicClient, createModels, ModelDeclined, ModelError, modelFor, ModelUnreachable, openAiCompatibleClient, paymentRequired, providerStops, UnusableAnswer, ZERO_USAGE, type ModelClient, type ModelRequest } from "../src/model.ts";

const ref = (model: string, extra: Partial<ModelRef> = {}): ModelRef => ({ provider: "anthropic", model, apiKeyEnv: "ANTHROPIC_API_KEY", ...extra });
const request: ModelRequest = {
  system: "sys",
  prompt: "pick",
  schema: { type: "object", properties: { verb: { type: "string", enum: ["click", "done"] } }, required: ["verb"], additionalProperties: false },
};

interface Captured { url: string; headers: Headers; body: Record<string, unknown> }

/** A fetch that records one request and answers with `reply`. */
function fakeFetch(reply: unknown, status = 200): { fetch: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify(reply), { status, headers: { "content-type": "application/json" } });
  };
  return { fetch: impl as typeof fetch, calls };
}

const message = (text: string, stop_reason = "end_turn", usage: Record<string, number | null> = { input_tokens: 1, output_tokens: 1 }) => ({
  id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason, stop_sequence: null,
  content: [{ type: "text", text }], usage,
});

interface Reply { body: unknown; status?: number; headers?: Record<string, string> }

/** A fetch that records every request and answers each with the next of `replies`, the last one again once they run out. */
function scripted(replies: Reply[]): { fetch: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reply = replies[Math.min(calls.length, replies.length - 1)] as Reply;
    calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json", ...reply.headers } });
  };
  return { fetch: impl as typeof fetch, calls };
}

/** Anthropic's answer when a safeguard declines, as its documentation shows it: an HTTP 200 with no content. */
const refusal = (model: string, iterations?: { type: string; model: string }[]) => ({
  ...message("", "refusal"), model, content: [],
  stop_details: { type: "refusal", category: "cyber", explanation: "This request was declined because it could enable cyber harm." },
  usage: { input_tokens: 412, output_tokens: 0, ...(iterations === undefined ? {} : { iterations }) },
});
/** Anthropic's answer to a request with `fallbacks` whose first model declined and whose fallback answered. */
const servedByFallback = (text: string) => ({
  ...message(text), model: "claude-opus-4-8",
  content: [{ type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" }, trigger: { type: "refusal", category: "cyber" } }, { type: "text", text }],
  usage: { input_tokens: 412, output_tokens: 264, iterations: [{ type: "message", model: "claude-opus-5-5", input_tokens: 535, output_tokens: 0 }, { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 412, output_tokens: 264 }] },
});
/** A server error the SDK does not send again by itself: the header is the server's own word on it. */
const serverError: Reply = { body: { type: "error", error: { type: "api_error", message: "Internal server error" } }, status: 500, headers: { "x-should-retry": "false" } };
const anthropicModels = (r: ModelRef, f: typeof fetch) => createModels({ default: r }, { env: { ANTHROPIC_API_KEY: "k" }, clients: { anthropic: anthropicClient(f) } });
const DONE = "{\"verb\":\"done\"}";

test("modelFor uses the role's model and falls back to default", () => {
  const models = { default: ref("a"), reviewer: ref("b") };
  assert.equal(modelFor(models, "reviewer").model, "b");
  assert.equal(modelFor(models, "executor").model, "a");
});

test("createModels parses, validates and strips code fences", async () => {
  const fake: ModelClient = { complete: async () => ({ text: "```json\n{\"verb\":\"done\"}\n```" }) };
  const m = createModels({ default: ref("a") }, { env: { ANTHROPIC_API_KEY: "k" }, clients: { anthropic: fake } });
  assert.deepEqual(await m.complete("executor", request), { verb: "done" });
});

test("createModels hands the role's ref and key to the provider client", async () => {
  const seen: unknown[] = [];
  const fake: ModelClient = { complete: async (r, _req, key) => { seen.push(r.model, key); return { text: "{\"verb\":\"click\"}" }; } };
  const models = { default: ref("a"), reviewer: ref("b", { apiKeyEnv: "OTHER_KEY" }) };
  const m = createModels(models, { env: { ANTHROPIC_API_KEY: "k1", OTHER_KEY: "k2" }, clients: { anthropic: fake } });
  await m.complete("reviewer", request);
  await m.complete("executor", request);
  assert.deepEqual(seen, ["b", "k2", "a", "k1"]);
});

const bad = (text: string) => createModels({ default: ref("a") }, { env: { ANTHROPIC_API_KEY: "k" }, clients: { anthropic: { complete: async () => ({ text }) } } });

test("createModels rejects invalid JSON and schema violations with ModelError", async () => {
  await assert.rejects(bad("not json").complete("executor", request), (e) => e instanceof ModelError && /JSON/.test(e.message));
  await assert.rejects(bad("{\"verb\":\"fly\"}").complete("executor", request), (e) => e instanceof ModelError && /\$\.verb must be one of/.test(e.message));
});

test("createModels fails when the api key env var is unset, naming it", async () => {
  const m = createModels({ default: ref("a") }, { env: {}, clients: { anthropic: { complete: async () => ({ text: "{}" }) } } });
  await assert.rejects(m.complete("executor", request), (e) => e instanceof ModelError && /ANTHROPIC_API_KEY/.test(e.message));
});

test("anthropicClient sends system, prompt, json_schema format and effort through the SDK", async () => {
  const f = fakeFetch(message("{\"verb\":\"click\"}"));
  const answer = await anthropicClient(f.fetch).complete(ref("claude-haiku-5-5", { effort: "low" }), request, "sk-test");
  assert.equal(answer.text, "{\"verb\":\"click\"}");
  const [call] = f.calls;
  assert.match(call!.url, /\/v1\/messages$/);
  assert.equal(call!.headers.get("x-api-key"), "sk-test");
  assert.equal(call!.body.model, "claude-haiku-5-5");
  assert.deepEqual(call!.body.system, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }], "the system prompt, the same on every call of a run, carries the cache breakpoint; the user message changes every call and does not");
  assert.deepEqual(call!.body.messages, [{ role: "user", content: "pick" }]);
  assert.deepEqual(call!.body.output_config, { format: { type: "json_schema", schema: request.schema }, effort: "low" });
});

test("anthropicClient sends each image as a base64 PNG block before the text; without images the content stays the prompt string", async () => {
  const f = fakeFetch(message("{\"verb\":\"click\"}"));
  await anthropicClient(f.fetch).complete(ref("m"), { ...request, images: ["AAAA", "BBBB"] }, "k");
  assert.deepEqual(f.calls[0]!.body.messages, [{ role: "user", content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB" } },
    { type: "text", text: "pick" },
  ] }]);
  await anthropicClient(f.fetch).complete(ref("m"), { ...request, images: [] }, "k");
  assert.deepEqual(f.calls[1]!.body.messages, [{ role: "user", content: "pick" }]);
});

/** An UnusableAnswer whose reason matches, and whose message alone holds `quoted`, a piece of the answer. */
const unusable = (reason: RegExp, quoted?: string) => (e: unknown): boolean => e instanceof UnusableAnswer && e instanceof ModelError && !(e instanceof ModelDeclined) && reason.test(e.reason) && (quoted === undefined || (e.message.includes(quoted) && !e.reason.includes(quoted)));

test("an answer that cannot be used is an UnusableAnswer, whose reason says what was wrong without a word of the answer: cut off at the output limit on either API (the model's reasoning counts against it), not JSON, not what the schema asks for", async () => {
  // An OpenAI-compatible API ends such an answer with finish_reason length: half a JSON text, or no content at all where the reasoning took every token.
  const half = { model: "moonshotai/kimi-k3.1-pro", choices: [{ finish_reason: "length", message: { role: "assistant", content: "{\"verb\":\"cli" } }] };
  await assert.rejects(openAiCompatibleClient(scripted([{ body: half }]).fetch, { delayMs: 1 }).complete({ provider: "openai-compatible", model: "moonshotai/kimi-k3.1-pro", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" }, request, "k"), unusable(/^moonshotai\/kimi-k3\.1-pro was cut off at the output limit of 4096 tokens/));
  const none = { model: "m", choices: [{ finish_reason: "length", message: { role: "assistant", content: null } }] };
  await assert.rejects(openAiCompatibleClient(scripted([{ body: none }]).fetch, { delayMs: 1 }).complete({ provider: "openai-compatible", model: "m", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OPENAI_API_KEY" }, { ...request, maxTokens: 16_000 }, "k"), unusable(/^m was cut off at the output limit of 16000 tokens/));
  await assert.rejects(anthropicClient(fakeFetch(message("{", "max_tokens")).fetch).complete(ref("m"), request, "k"), unusable(/^m was cut off at the output limit of 4096 tokens/));
  // The answer's start is in the message, for a transcript and for the model's next step; the reason is what a run's output may say.
  await assert.rejects(bad("{\"verb\": GET /api/orders").complete("executor", request), unusable(/^model answer is not JSON$/, "GET /api/orders"));
  await assert.rejects(bad("{\"verb\":\"fly\"}").complete("executor", request), unusable(/^model answer does not match the schema$/, "fly"));
});

test("a decline on Anthropic's API is a ModelDeclined that names the model and the category, never the provider's sentence, and the model is not asked again", async () => {
  const f = scripted([{ body: refusal("claude-opus-5-5") }]);
  await assert.rejects(anthropicClient(f.fetch).complete(ref("claude-opus-5-5"), request, "k"), (e) => e instanceof ModelDeclined && e instanceof ModelError && e.model === "claude-opus-5-5" && e.message === "claude-opus-5-5 declined the request (cyber)");
  assert.equal(f.calls.length, 1);
  const unnamed = scripted([{ body: { ...refusal("m"), stop_details: null } }]);
  await assert.rejects(anthropicClient(unnamed.fetch).complete(ref("m"), request, "k"), (e) => e instanceof ModelDeclined && e.message === "m declined the request", "a refusal with no category is one all the same");
  const seen: string[] = [];
  const m = anthropicModels(ref("claude-opus-5-5"), scripted([{ body: refusal("claude-opus-5-5") }]).fetch);
  await assert.rejects(m.complete("reviewer", { ...request, onAnswer: (a) => seen.push(a.model) }), (e) => e instanceof ModelDeclined && e.model === "claude-opus-5-5");
  assert.deepEqual(seen, [], "a decline is no answer");
});

test("a model call hands its caller the model the provider says answered, the model asked where it names none, through a budgeted layer too", async () => {
  const seen: string[] = [];
  const onAnswer = (a: { model: string }) => seen.push(a.model);
  const named = anthropicModels(ref("claude-opus-5-5"), fakeFetch({ ...message(DONE), model: "claude-opus-5-5-20260801" }).fetch);
  assert.deepEqual(await named.complete("reviewer", { ...request, onAnswer }), { verb: "done" });
  const silent = createModels({ default: ref("a") }, { env: { ANTHROPIC_API_KEY: "k" }, clients: { anthropic: { complete: async () => ({ text: DONE }) } } });
  await silent.complete("executor", { ...request, onAnswer });
  await budgeted(named, 5).models.complete("reviewer", { ...request, onAnswer });
  assert.deepEqual(seen, ["claude-opus-5-5-20260801", "a", "claude-opus-5-5-20260801"]);
  const openai = fakeFetch({ model: "moonshotai/kimi-k3.1-pro", choices: [{ message: { content: DONE } }] });
  const r: ModelRef = { provider: "openai-compatible", model: "moonshotai/kimi-k3.1-pro", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" };
  assert.equal((await openAiCompatibleClient(openai.fetch).complete(r, request, "k")).model, "moonshotai/kimi-k3.1-pro");
  assert.equal((await openAiCompatibleClient(fakeFetch({ choices: [{ message: { content: DONE } }] }).fetch).complete(r, request, "k")).model, undefined, "a host that names no model leaves it out");
});

test("a fallback on Anthropic's API rides in the request: the beta endpoint, its header and the model to send a declined request on to; without one the request is what it was", async () => {
  const plain = fakeFetch(message(DONE));
  await anthropicClient(plain.fetch).complete(ref("claude-opus-5-5"), request, "k");
  assert.match(plain.calls[0]!.url, /\/v1\/messages$/);
  assert.equal(plain.calls[0]!.headers.get("anthropic-beta"), null);
  assert.equal("fallbacks" in plain.calls[0]!.body, false);
  const f = scripted([{ body: servedByFallback(DONE) }]);
  const seen: string[] = [];
  const m = anthropicModels(ref("claude-opus-5-5", { effort: "high", fallback: "claude-opus-4-8" }), f.fetch);
  assert.deepEqual(await m.complete("reviewer", { ...request, onAnswer: (a) => seen.push(a.model) }), { verb: "done" }, "the answer is the text after the block that marks the handoff");
  assert.deepEqual(seen, ["claude-opus-4-8"], "the provider's mechanism answered: the caller hears which model");
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.match(call!.url, /\/v1\/messages\?beta=true$/);
  assert.match(call!.headers.get("anthropic-beta") ?? "", /(^|,)server-side-fallback-2026-07-01(,|$)/);
  assert.equal(call!.body.model, "claude-opus-5-5");
  assert.deepEqual(call!.body.fallbacks, [{ model: "claude-opus-4-8" }]);
  assert.deepEqual(call!.body.output_config, { format: { type: "json_schema", schema: request.schema }, effort: "high" });
});

test("when Anthropic's whole chain declines, the decline names the fallback and nothing is asked again; a refusal the fallback never saw gets one call on the fallback", async () => {
  const both = scripted([{ body: refusal("claude-opus-4-8", [{ type: "message", model: "claude-opus-5-5" }, { type: "fallback_message", model: "claude-opus-4-8" }]) }]);
  const r = ref("claude-opus-5-5", { fallback: "claude-opus-4-8" });
  await assert.rejects(anthropicModels(r, both.fetch).complete("reviewer", request), (e) => e instanceof ModelDeclined && e.model === "claude-opus-4-8");
  assert.equal(both.calls.length, 1);
  // The API sends on only what a safeguard declined, and skips a fallback model that is rate limited: the first model's refusal comes back.
  const skipped = scripted([{ body: refusal("claude-opus-5-5", [{ type: "message", model: "claude-opus-5-5" }]) }, { body: { ...message(DONE), model: "claude-opus-4-8" } }]);
  const seen: string[] = [];
  assert.deepEqual(await anthropicModels(r, skipped.fetch).complete("reviewer", { ...request, onAnswer: (a) => seen.push(a.model) }), { verb: "done" });
  assert.deepEqual(seen, ["claude-opus-4-8"]);
  assert.deepEqual(skipped.calls.map((c) => [c.body.model, c.body.fallbacks, /beta=true/.test(c.url)]), [["claude-opus-5-5", [{ model: "claude-opus-4-8" }], true], ["claude-opus-4-8", undefined, false]], "the second call is the fallback model's alone");
  const twice = scripted([{ body: refusal("claude-opus-5-5") }, { body: refusal("claude-opus-4-8") }]);
  await assert.rejects(anthropicModels(r, twice.fetch).complete("reviewer", request), (e) => e instanceof ModelDeclined && e.model === "claude-opus-4-8" && e.message === "claude-opus-4-8 declined the request (cyber)");
  assert.equal(twice.calls.length, 2, "one more call, and no third");
});

test("a server error on Anthropic's API, which its own fallback does not cover, gets one call on the role's fallback model; without a fallback it is the provider's error", async () => {
  const f = scripted([serverError, { body: { ...message(DONE), model: "claude-opus-4-8" } }]);
  const seen: string[] = [];
  assert.deepEqual(await anthropicModels(ref("claude-opus-5-5", { fallback: "claude-opus-4-8" }), f.fetch).complete("reviewer", { ...request, onAnswer: (a) => seen.push(a.model) }), { verb: "done" });
  assert.deepEqual(f.calls.map((c) => c.body.model), ["claude-opus-5-5", "claude-opus-4-8"]);
  assert.deepEqual(seen, ["claude-opus-4-8"]);
  const down = scripted([serverError]);
  await assert.rejects(anthropicModels(ref("claude-opus-5-5", { fallback: "claude-opus-4-8" }), down.fetch).complete("reviewer", request), (e) => (e as { status?: number }).status === 500);
  assert.equal(down.calls.length, 2, "the fallback's own error ends it");
  const alone = scripted([serverError]);
  await assert.rejects(anthropicModels(ref("claude-opus-5-5"), alone.fetch).complete("reviewer", request), (e) => (e as { status?: number }).status === 500);
  assert.equal(alone.calls.length, 1);
  const refused = scripted([{ body: { type: "error", error: { type: "invalid_request_error", message: "nope" } }, status: 400 }]);
  await assert.rejects(anthropicModels(ref("claude-opus-5-5", { fallback: "claude-opus-4-8" }), refused.fetch).complete("reviewer", request), (e) => (e as { status?: number }).status === 400);
  assert.equal(refused.calls.length, 1, "a request the provider refuses as written is not another model's to answer");
});

test("openAiCompatibleClient posts chat completions with a json_schema response format and bearer key", async () => {
  const f = fakeFetch({ choices: [{ message: { content: "{\"verb\":\"done\"}" } }] });
  const r: ModelRef = { provider: "openai-compatible", model: "llama", baseUrl: "http://localhost:11434/v1/", apiKeyEnv: "OPENAI_API_KEY", effort: "max" };
  const answer = await openAiCompatibleClient(f.fetch).complete(r, request, "key");
  assert.equal(answer.text, "{\"verb\":\"done\"}");
  const [call] = f.calls;
  assert.equal(call!.url, "http://localhost:11434/v1/chat/completions");
  assert.equal(call!.headers.get("authorization"), "Bearer key");
  assert.equal(call!.body.model, "llama");
  assert.equal(call!.body.reasoning_effort, "high");
  assert.deepEqual([call!.body.max_completion_tokens, call!.body.max_tokens], [4096, undefined], "OpenAI's reasoning models take max_completion_tokens, not the deprecated max_tokens; OpenRouter takes either");
  assert.deepEqual(call!.body.messages, [{ role: "system", content: "sys" }, { role: "user", content: "pick" }]);
  assert.deepEqual(call!.body.response_format, { type: "json_schema", json_schema: { name: "decision", schema: request.schema, strict: true } });
});

test("openAiCompatibleClient sends each image as an image_url data url before the text; without images the content stays the prompt string", async () => {
  const f = fakeFetch({ choices: [{ message: { content: "{\"verb\":\"done\"}" } }] });
  const r: ModelRef = { provider: "openai-compatible", model: "anthropic/claude-sonnet-5.5", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" };
  const system = { role: "system", content: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }] };
  await openAiCompatibleClient(f.fetch).complete(r, { ...request, images: ["AAAA"] }, "k");
  assert.deepEqual(f.calls[0]!.body.messages, [system, { role: "user", content: [
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    { type: "text", text: "pick" },
  ] }]);
  await openAiCompatibleClient(f.fetch).complete(r, { ...request, images: [] }, "k");
  assert.deepEqual(f.calls[1]!.body.messages, [system, { role: "user", content: "pick" }]);
});

test("openAiCompatibleClient reports non-2xx responses and malformed bodies", async () => {
  const r: ModelRef = { provider: "openai-compatible", model: "llama", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OPENAI_API_KEY" };
  await assert.rejects(openAiCompatibleClient(fakeFetch({ error: "nope" }, 500).fetch).complete(r, request, "k"), (e) => e instanceof ModelError && /500/.test(e.message));
  await assert.rejects(openAiCompatibleClient(fakeFetch({ choices: [] }).fetch, { delayMs: 1 }).complete(r, request, "k"), (e) => e instanceof ModelError && /no content/.test(e.message));
});

test("openAiCompatibleClient retries a 429 or 5xx answer with a short backoff and gives up after the third", async () => {
  const replies = [429, 503, 200];
  const calls: number[] = [];
  const flaky = (async () => {
    const status = replies[calls.length] ?? 200;
    calls.push(status);
    return new Response(status === 200 ? JSON.stringify({ choices: [{ message: { content: '{"verb":"done"}' } }] }) : JSON.stringify({ error: { code: status } }), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const r: ModelRef = { provider: "openai-compatible", model: "llama", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OPENAI_API_KEY" };
  const started = Date.now();
  assert.equal((await openAiCompatibleClient(flaky, { delayMs: 10 }).complete(r, request, "k")).text, '{"verb":"done"}');
  assert.deepEqual(calls, [429, 503, 200]);
  // Timers run on a clock truncated to milliseconds, so each can fire up to 1 ms early by Date.now(): 28 is the floor of 10 + 20.
  assert.ok(Date.now() - started >= 28, "backs off before each retry (10 ms, then 20 ms)");
  const always = (async () => new Response(JSON.stringify({ error: { code: 429 } }), { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(openAiCompatibleClient(always, { delayMs: 1 }).complete(r, request, "k"), (e) => e instanceof ModelError && /HTTP 429/.test(e.message));
  const badRequest = (async () => new Response(JSON.stringify({ error: "nope" }), { status: 400 })) as unknown as typeof fetch;
  let count = 0;
  const counting = (async (...a: Parameters<typeof fetch>) => {
    count++;
    return badRequest(...a);
  }) as typeof fetch;
  await assert.rejects(openAiCompatibleClient(counting, { delayMs: 1 }).complete(r, request, "k"), /HTTP 400/);
  assert.equal(count, 1, "a 4xx other than 429 is not retried");
  const broke = (async () => new Response(JSON.stringify({ error: { message: "insufficient credits", code: 402 } }), { status: 402 })) as unknown as typeof fetch;
  await assert.rejects(openAiCompatibleClient(broke, { delayMs: 1 }).complete(r, request, "k"), (e) => e instanceof ModelError && e.status === 402 && paymentRequired(e) && /HTTP 402/.test(e.message));
  assert.equal(paymentRequired(new ModelError("x")), false);
});

const needsImages = (model: string) => `the executor model ${model} answered HTTP 400 to a request with a screenshot: the executor role needs a model that reads images (set models.executor in omniqa.config.ts); `;

/** A fetch that made no connection or lost it, as Node's said so: "fetch failed", the reason on its cause. Bun's has the reason on itself. */
const unreached = (reason: string, code: string): TypeError => new TypeError("fetch failed", { cause: Object.assign(new Error(reason), { code }) });

test("a connection to the provider that fails is tried again as a 429 is, twice; one that still fails is a ModelUnreachable that says the reason fetch hides, and stops a run as a 402 does", async () => {
  const r: ModelRef = { provider: "openai-compatible", model: "llama", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OPENAI_API_KEY" };
  let calls = 0;
  const flaky = (async () => {
    if (++calls < 3) throw unreached("Connect Timeout Error (attempted address: localhost:11434, timeout: 10000ms)", "UND_ERR_CONNECT_TIMEOUT");
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"verb":"done"}' } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const started = Date.now();
  assert.equal((await openAiCompatibleClient(flaky, { delayMs: 10 }).complete(r, request, "k")).text, '{"verb":"done"}');
  assert.equal(calls, 3);
  assert.ok(Date.now() - started >= 28, "backs off before each retry (10 ms, then 20 ms)");
  calls = 0;
  const down = (async () => {
    calls++;
    throw unreached("getaddrinfo ENOTFOUND localhost\n    at a line of a stack", "ENOTFOUND");
  }) as unknown as typeof fetch;
  await assert.rejects(openAiCompatibleClient(down, { delayMs: 1 }).complete(r, request, "k"), (e) => e instanceof ModelUnreachable && (e as Error).message === "http://localhost:11434/v1/chat/completions could not be reached in 3 tries: getaddrinfo ENOTFOUND localhost");
  assert.equal(calls, 3, "three tries, as for a 429");
  // The three tries are the call's, whatever each met: a rate limit, then no connection twice.
  calls = 0;
  const mixed = (async () => {
    if (++calls === 1) return new Response(JSON.stringify({ error: { code: 429 } }), { status: 429 });
    throw unreached("read ECONNRESET", "ECONNRESET");
  }) as unknown as typeof fetch;
  await assert.rejects(openAiCompatibleClient(mixed, { delayMs: 1 }).complete(r, request, "k"), /could not be reached in 3 tries: read ECONNRESET$/);
  assert.equal(calls, 3);
  // No fallback model is asked: it sits behind the same connection.
  calls = 0;
  const models = createModels({ default: { ...r, fallback: "other" } }, { env: { OPENAI_API_KEY: "k" }, clients: { "openai-compatible": openAiCompatibleClient(down, { delayMs: 1 }) } });
  await assert.rejects(models.complete("executor", request), (e) => e instanceof ModelUnreachable);
  assert.equal(calls, 3);
  // What stops a run: the provider asks for payment, or cannot be reached; nothing else.
  assert.deepEqual([new ModelError("x", 402), new ModelUnreachable("x"), new ModelError("x", 500), new ModelError("x"), unreached("x", "y")].map(providerStops), [true, true, false, false, false]);
});

/** An HTTP 200 whose message has no content, or the content given: neither declined nor cut off, and seven tokens of input paid for. */
const contentless = (content?: unknown): Reply => ({ body: { choices: [{ finish_reason: "stop", message: { role: "assistant", ...(content === undefined ? {} : { content }) } }], usage: { prompt_tokens: 7, completion_tokens: 0 } } });

test("an answer without content is the provider's hiccup: it is asked for again as after a 429, within the call's three tries, and its tokens are the call's too; a decline and a cut-off are no such answer", async () => {
  const r: ModelRef = { provider: "openai-compatible", model: "llama", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OPENAI_API_KEY" };
  const url = "http://localhost:11434/v1/chat/completions";
  const good: Reply = { body: { choices: [{ finish_reason: "stop", message: { content: DONE } }], usage: { prompt_tokens: 7, completion_tokens: 3 } } };
  const client = (replies: Reply[], delayMs = 1) => {
    const { fetch, calls } = scripted(replies);
    return { calls, client: openAiCompatibleClient(fetch, { delayMs }) };
  };
  // Seen from OpenRouter on three first runs of a test in a week: an HTTP 200 whose message has no content. Each ended the run it came in.
  const once = client([contentless(null), good], 10);
  const heard: number[][] = [];
  const started = Date.now();
  const models = createModels({ default: r }, { env: { OPENAI_API_KEY: "k" }, clients: { "openai-compatible": once.client } });
  assert.deepEqual(await models.complete("executor", { ...request, onUsage: (u) => heard.push([u.input, u.output]) }), { verb: "done" });
  assert.equal(once.calls.length, 2);
  assert.ok(Date.now() - started >= 9, "waits before it asks again (10 ms)");
  assert.deepEqual(heard, [[7, 0], [7, 3]], "the answer that was thrown away was paid for");
  // No words is no content either, however the provider writes it: nothing a schema asks for is empty.
  for (const nothing of [contentless(""), contentless(" \n"), contentless(), { body: { choices: [] } }]) {
    const one = client([nothing, good]);
    assert.equal((await one.client.complete(r, request, "k")).text, DONE);
    assert.equal(one.calls.length, 2);
  }
  // The three tries are the call's, whatever each met.
  const mixed = client([{ body: { error: { code: 503 } }, status: 503 }, contentless(null), good]);
  assert.equal((await mixed.client.complete(r, request, "k")).text, DONE);
  assert.equal(mixed.calls.length, 3);
  const never = client([contentless(null)]);
  await assert.rejects(never.client.complete(r, request, "k"), (e) => e instanceof ModelError && !(e instanceof UnusableAnswer) && !providerStops(e) && e.message === `${url} returned no content in 3 tries`);
  assert.equal(never.calls.length, 3);
  // A model that declined or ran out of room has answered: neither is asked again here.
  for (const [body, kind] of [[declined("llama"), ModelDeclined], [cut("llama"), UnusableAnswer]] as const) {
    const one = client([{ body }, good]);
    await assert.rejects(one.client.complete(r, request, "k"), (e) => e instanceof kind);
    assert.equal(one.calls.length, 1);
  }
  // The model's deadline ends the wait as it ends any other.
  const slow = client([contentless(null), good], 80);
  await assert.rejects(slow.client.complete({ ...r, deadline: 0.05 }, request, "k"), late("llama"));
  assert.equal(slow.calls.length, 1);
});

test("anthropicClient: a connection that fails through the SDK's own two retries is a ModelUnreachable with the reason", async () => {
  let calls = 0;
  const down = (async () => {
    calls++;
    throw unreached("connect ECONNREFUSED 127.0.0.1:443", "ECONNREFUSED");
  }) as unknown as typeof fetch;
  await assert.rejects(anthropicClient(down).complete(ref("m"), request, "k"), (e) => e instanceof ModelUnreachable && /^https:\/\/\S+ could not be reached in 3 tries: connect ECONNREFUSED 127\.0\.0\.1:443$/.test((e as Error).message));
  assert.equal(calls, 3);
});

test("a 400 to a request with a screenshot names the role and the model and says the role needs a model that reads images; one about the image's size and any other 400 are the provider's own error", async () => {
  const local: ModelRef = { provider: "openai-compatible", model: "llama3.1", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OPENAI_API_KEY" };
  const openai = createModels({ default: local }, { env: { OPENAI_API_KEY: "k" }, clients: { "openai-compatible": openAiCompatibleClient(fakeFetch({ error: { message: "this model does not support images" } }, 400).fetch, { delayMs: 1 }) } });
  await assert.rejects(openai.complete("executor", { ...request, images: ["AAAA"] }), (e) => e instanceof ModelError && e.status === 400 && e.message.startsWith(`${needsImages("llama3.1")}http://localhost:11434/v1/chat/completions answered HTTP 400: `));
  const printed = createModels({ default: local }, { env: { OPENAI_API_KEY: "k" }, clients: { "openai-compatible": openAiCompatibleClient((async () => new Response(JSON.stringify({ error: { message: "this model does not support images" } }, null, 2), { status: 400 })) as unknown as typeof fetch, { delayMs: 1 }) } });
  await assert.rejects(printed.complete("executor", { ...request, images: ["AAAA"] }), (e) => e instanceof ModelError && e.message.endsWith('answered HTTP 400: { "error": { "message": "this model does not support images" } }'), "a provider error printed over several lines keeps its reason, on one line");
  await assert.rejects(openai.complete("executor", request), (e) => e instanceof ModelError && e.message.startsWith("http://localhost:11434/v1/chat/completions answered HTTP 400: "));
  const anthropic = createModels({ default: ref("claude-haiku-5-5") }, { env: { ANTHROPIC_API_KEY: "k" }, clients: { anthropic: anthropicClient(fakeFetch({ type: "error", error: { type: "invalid_request_error", message: "Could not process image" } }, 400).fetch) } });
  await assert.rejects(anthropic.complete("executor", { ...request, images: ["AAAA"] }), (e) => e instanceof ModelError && e.message.startsWith(`${needsImages("claude-haiku-5-5")}400 `));
  const tooBig = createModels({ default: ref("claude-haiku-5-5") }, { env: { ANTHROPIC_API_KEY: "k" }, clients: { anthropic: anthropicClient(fakeFetch({ type: "error", error: { type: "invalid_request_error", message: "messages.0.content.0.image.source.base64: image exceeds 5 MB maximum: 8388608 bytes > 5242880 bytes" } }, 400).fetch) } });
  await assert.rejects(tooBig.complete("executor", { ...request, images: ["AAAA"] }), (e) => !(e instanceof ModelError) && (e as { status?: number }).status === 400 && (e as Error).message.startsWith("400 ") && (e as Error).message.includes("image exceeds 5 MB maximum: 8388608 bytes > 5242880 bytes"), "the model reads images; that one was too big for the provider");
});

test("a refused key names its env var, the role's model and the key the provider takes there", async () => {
  const anthropic = createModels({ default: ref("claude-sonnet-5-5") }, { env: { ANTHROPIC_API_KEY: "k" }, clients: { anthropic: anthropicClient(fakeFetch({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401).fetch) } });
  await assert.rejects(anthropic.complete("writer", request), (e) => e instanceof ModelError && e.status === 401 && e.message.startsWith("Anthropic's API refused the key in ANTHROPIC_API_KEY (HTTP 401): the writer model claude-sonnet-5-5 needs an Anthropic API key there; 401 ") && e.message.includes("invalid x-api-key"), "an OpenRouter key in ANTHROPIC_API_KEY reaches Anthropic's API");
  const openRouter: ModelRef = { provider: "openai-compatible", model: "anthropic/claude-opus-5.5", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" };
  const openai = createModels({ default: openRouter }, { env: { OPENROUTER_API_KEY: "k" }, clients: { "openai-compatible": openAiCompatibleClient(fakeFetch({ error: { message: "No auth credentials found", code: 401 } }, 401).fetch, { delayMs: 1 }) } });
  await assert.rejects(openai.complete("reviewer", request), (e) => e instanceof ModelError && e.status === 401 && e.message.startsWith("https://openrouter.ai/api/v1 refused the key in OPENROUTER_API_KEY (HTTP 401): the reviewer model anthropic/claude-opus-5.5 needs a key for that API there; https://openrouter.ai/api/v1/chat/completions answered HTTP 401: "));
});

test("anthropicClient reads the answer's tokens: input is every input token, the cache reads and writes included; a null cache count is 0", async () => {
  const cached = fakeFetch(message("{\"verb\":\"click\"}", "end_turn", { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 }));
  assert.deepEqual((await anthropicClient(cached.fetch).complete(ref("m"), request, "k")).usage, { input: 2312, output: 7, cacheRead: 2000, cacheWrite: 300 });
  const uncached = fakeFetch(message("{\"verb\":\"click\"}", "end_turn", { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: null, cache_creation_input_tokens: null }));
  assert.deepEqual((await anthropicClient(uncached.fetch).complete(ref("m"), request, "k")).usage, { input: 12, output: 7, cacheRead: 0, cacheWrite: 0 });
});

test("openAiCompatibleClient marks the system prompt for OpenRouter's prompt cache, sends another host the request as it was, and reads the usage when there is one", async () => {
  const f = fakeFetch({ choices: [{ message: { content: "{\"verb\":\"done\"}" } }], usage: { prompt_tokens: 1500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 1200 } } });
  const openRouter: ModelRef = { provider: "openai-compatible", model: "anthropic/claude-sonnet-5.5", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" };
  const answer = await openAiCompatibleClient(f.fetch).complete(openRouter, request, "k");
  assert.deepEqual(f.calls[0]!.body.messages, [{ role: "system", content: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }] }, { role: "user", content: "pick" }]);
  assert.deepEqual(answer.usage, { input: 1500, output: 20, cacheRead: 1200, cacheWrite: 0 });
  const local: ModelRef = { provider: "openai-compatible", model: "llama", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OPENAI_API_KEY" };
  const plain = fakeFetch({ choices: [{ message: { content: "{\"verb\":\"done\"}" } }] });
  const unmetered = await openAiCompatibleClient(plain.fetch).complete(local, request, "k");
  assert.deepEqual(plain.calls[0]!.body.messages, [{ role: "system", content: "sys" }, { role: "user", content: "pick" }]);
  assert.equal(unmetered.usage, undefined, "a provider that reports no usage leaves it undefined");
});

test("createModels hands the provider's token counts to the request's onUsage", async () => {
  const usage = { input: 100, output: 10, cacheRead: 90, cacheWrite: 0 };
  const m = createModels({ default: ref("a") }, { env: { ANTHROPIC_API_KEY: "k" }, clients: { anthropic: { complete: async () => ({ text: "{\"verb\":\"done\"}", usage }) } } });
  const seen: unknown[] = [];
  assert.deepEqual(await m.complete("executor", { ...request, onUsage: (u) => seen.push(u) }), { verb: "done" });
  assert.deepEqual(seen, [usage]);
});

const openRouter = (model: string, extra: Partial<ModelRef> = {}): ModelRef => ({ provider: "openai-compatible", model, baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", ...extra });
const local = (model: string, extra: Partial<ModelRef> = {}): ModelRef => ({ provider: "openai-compatible", model, baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OPENAI_API_KEY", ...extra });
const openAiModels = (r: ModelRef, f: typeof fetch) => createModels({ default: r }, { env: { OPENROUTER_API_KEY: "k", OPENAI_API_KEY: "k" }, clients: { "openai-compatible": openAiCompatibleClient(f, { delayMs: 1 }) } });
const completion = (model: string, content = DONE) => ({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] });
/** A decline that comes as an answer, as OpenRouter's documentation shows it: no error, the model's words apart from its content. */
const declined = (model: string) => ({ model, choices: [{ finish_reason: "content_filter", native_finish_reason: "refusal", message: { role: "assistant", content: null, refusal: "I can't help with exploiting GET /api/orders." } }] });

/** An answer that ended at the output limit with nothing written: a model's reasoning counts against the limit, and on a hard page it takes all of it. */
const cut = (model: string) => ({ model, choices: [{ finish_reason: "length", message: { role: "assistant", content: null } }] });

test("an answer cut off at the output limit is asked for once more with twice the room; a second cut-off is the call's failure, and a request that sent no limit has none to raise", async () => {
  const once = scripted([{ body: cut("deepseek/deepseek-flash") }, { body: completion("deepseek/deepseek-flash") }]);
  const usage: number[] = [];
  assert.deepEqual(await openAiModels(openRouter("deepseek/deepseek-flash", { effort: "high" }), once.fetch).complete("executor", { ...request, onAnswer: () => usage.push(once.calls.length) }), { verb: "done" });
  assert.deepEqual(once.calls.map((c) => c.body.max_completion_tokens), [4096, 8192]);
  assert.deepEqual(usage, [2], "the caller hears one answer, the second");
  const own = scripted([{ body: cut("m") }, { body: completion("m") }]);
  await openAiModels(openRouter("m"), own.fetch).complete("writer", { ...request, maxTokens: 8000 });
  assert.deepEqual(own.calls.map((c) => c.body.max_completion_tokens), [8000, 16000], "the request's own limit is the one that is doubled");
  const still = scripted([{ body: cut("m") }]);
  await assert.rejects(openAiModels(openRouter("m"), still.fetch).complete("executor", request), unusable(/^m was cut off at the output limit of 8192 tokens/));
  assert.equal(still.calls.length, 2, "asked again once, not until it fits");
  const lifted = scripted([{ body: cut("m") }]);
  await assert.rejects(openAiModels(openRouter("m"), lifted.fetch).complete("visual", { ...request, maxTokens: null }), unusable(/^m was cut off at the output limit, its reasoning/));
  assert.equal(lifted.calls.length, 1);
  const small = scripted([{ body: cut("m") }, { body: { error: { message: "max_tokens is too large: 8192. This model supports at most 8000 completion tokens" } }, status: 400 }]);
  await assert.rejects(openAiModels(openRouter("m"), small.fetch).complete("executor", request), unusable(/^m was cut off at the output limit of 4096 tokens/), "a model that has no such room refuses the second ask: the call's failure stays the cut-off");
  const a = scripted([{ body: message("{", "max_tokens") }, { body: message(DONE) }]);
  assert.deepEqual(await anthropicModels(ref("m"), a.fetch).complete("executor", request), { verb: "done" });
  assert.deepEqual(a.calls.map((c) => c.body.max_tokens), [4096, 8192]);
  // A client that refuses the room itself, before a request is sent (Anthropic's SDK takes no answer of over 21,333 tokens in one piece): the failure stays the cut-off, which a run goes on from.
  const long = scripted([{ body: message("{", "max_tokens") }]);
  await assert.rejects(anthropicModels(ref("m"), long.fetch).complete("writer", { ...request, maxTokens: 16_000 }), unusable(/^m was cut off at the output limit of 16000 tokens/));
  assert.equal(long.calls.length, 1);
});

test("a decline through an OpenAI-compatible API is a ModelDeclined, as an answer or as the provider's error, without the model's words; the model is not asked again", async () => {
  const answer = scripted([{ body: declined("moonshotai/kimi-k3.1-pro") }]);
  await assert.rejects(openAiCompatibleClient(answer.fetch, { delayMs: 1 }).complete(openRouter("moonshotai/kimi-k3.1-pro"), request, "k"), (e) => e instanceof ModelDeclined && e.model === "moonshotai/kimi-k3.1-pro" && e.message === "moonshotai/kimi-k3.1-pro declined the request");
  assert.equal(answer.calls.length, 1);
  // OpenAI's own API says it in message.refusal alone.
  const own = scripted([{ body: { model: "gpt-6.1-sol", choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, refusal: "I'm sorry, I can't assist with that." } }] } }]);
  await assert.rejects(openAiCompatibleClient(own.fetch).complete(local("gpt-6.1-sol"), request, "k"), (e) => e instanceof ModelDeclined && e.model === "gpt-6.1-sol");
  for (const [metadata, category] of [[{ error_type: "refusal", provider_name: "Moonshot" }, "refusal"], [{ error_type: "content_policy_violation" }, "content_policy_violation"], [{ reasons: ["violence"], flagged_input: "…", provider_name: "x", model_slug: "y" }, "moderation"]] as const) {
    const error = scripted([{ body: { error: { code: 403, message: "The model refused: I can't help with exploiting GET /api/orders.", metadata } }, status: 403 }]);
    await assert.rejects(openAiCompatibleClient(error.fetch, { delayMs: 1 }).complete(openRouter("moonshotai/kimi-k3.1-pro"), request, "k"), (e) => e instanceof ModelDeclined && e.model === "moonshotai/kimi-k3.1-pro" && e.message === `moonshotai/kimi-k3.1-pro declined the request (${category})`, category);
    assert.equal(error.calls.length, 1, category);
  }
  const forbidden = scripted([{ body: { error: { code: 403, message: "Key lacks permission", metadata: { error_type: "permission_denied" } } }, status: 403 }]);
  await assert.rejects(openAiCompatibleClient(forbidden.fetch, { delayMs: 1 }).complete(openRouter("m"), request, "k"), (e) => e instanceof ModelError && !(e instanceof ModelDeclined) && e.status === 403, "a 403 that is no decline stays the provider's error");
});

test("an error OpenRouter sends with an HTTP 200 is that error: its code as the status, its message kept", async () => {
  const f = scripted([{ body: { id: "gen-1", error: { code: 502, message: "Provider returned error", metadata: { error_type: "provider_unavailable" } } } }]);
  await assert.rejects(openAiCompatibleClient(f.fetch, { delayMs: 1 }).complete(openRouter("m"), request, "k"), (e) => e instanceof ModelError && e.status === 502 && /answered an error \(502\): .*Provider returned error/.test(e.message));
  const refused = scripted([{ body: { id: "gen-2", error: { code: 403, message: "refused", metadata: { error_type: "refusal" } } } }]);
  await assert.rejects(openAiCompatibleClient(refused.fetch, { delayMs: 1 }).complete(openRouter("m"), request, "k"), (e) => e instanceof ModelDeclined && e.model === "m");
});

test("a fallback through OpenRouter rides in the request as the models to try next; another OpenAI-compatible host is sent no field it does not know", async () => {
  const f = scripted([{ body: completion("anthropic/claude-opus-4.8") }]);
  const seen: string[] = [];
  const r = openRouter("anthropic/claude-opus-5.5", { fallback: "anthropic/claude-opus-4.8" });
  assert.deepEqual(await openAiModels(r, f.fetch).complete("reviewer", { ...request, onAnswer: (a) => seen.push(a.model) }), { verb: "done" });
  assert.deepEqual([f.calls[0]!.body.model, f.calls[0]!.body.models], ["anthropic/claude-opus-5.5", ["anthropic/claude-opus-4.8"]]);
  assert.deepEqual(seen, ["anthropic/claude-opus-4.8"], "OpenRouter sent the request on after an error of the first model: the caller hears which model answered");
  assert.equal(f.calls.length, 1);
  const none = scripted([{ body: completion("anthropic/claude-opus-5.5") }]);
  await openAiCompatibleClient(none.fetch).complete(openRouter("anthropic/claude-opus-5.5"), request, "k");
  assert.equal("models" in none.calls[0]!.body, false, "without a fallback the request is what it was");
  const other = scripted([{ body: completion("llama") }]);
  await openAiCompatibleClient(other.fetch).complete(local("llama", { fallback: "qwen" }), request, "k");
  assert.equal("models" in other.calls[0]!.body, false);
});

test("every request a client sends to OpenRouter names the same session, so a run stays with the provider whose cache holds its prompt; another client names its own, another host is sent none", async () => {
  const f = scripted([{ body: completion("moonshotai/kimi-k3.1-pro") }]);
  const client = openAiCompatibleClient(f.fetch);
  await client.complete(openRouter("moonshotai/kimi-k3.1-pro"), request, "k");
  await client.complete(openRouter("moonshotai/kimi-k3.1-pro"), { ...request, prompt: "the next step" }, "k");
  const [first, second] = f.calls.map((c) => c.body.session_id);
  assert.match(String(first), /^[0-9a-f-]{36}$/, "a random id: it says nothing of the project");
  assert.equal(second, first, "OpenRouter tells a conversation by its first messages, and the user message of every call differs: the id is what the calls share");
  const next = scripted([{ body: completion("moonshotai/kimi-k3.1-pro") }]);
  await openAiCompatibleClient(next.fetch).complete(openRouter("moonshotai/kimi-k3.1-pro"), request, "k");
  assert.notEqual(next.calls[0]!.body.session_id, first, "another run is another session");
  const other = scripted([{ body: completion("llama") }]);
  await openAiCompatibleClient(other.fetch).complete(local("llama"), request, "k");
  assert.equal("session_id" in other.calls[0]!.body, false);
});

test("a prompt with cuts goes out as text blocks: one for each piece the call before also sent, the newest of them marked for the cache, then what is new", async () => {
  const prompt = "Task: go\nTool calls so far:\n1. a {}\nresult a\n2. b {}\nresult b\nModel calls left: 3.";
  const cuts = [prompt.indexOf("1. a"), prompt.indexOf("2. b"), prompt.indexOf("Model calls")];
  const blocks = [
    { type: "text", text: "Task: go\nTool calls so far:\n" },
    { type: "text", text: "1. a {}\nresult a\n" },
    { type: "text", text: "2. b {}\nresult b\n", cache_control: { type: "ephemeral" } },
    { type: "text", text: "Model calls left: 3." },
  ];
  const content = (c: Captured, at: number) => (c.body.messages as { content: unknown }[])[at]!.content;
  const a = fakeFetch(message(DONE));
  await anthropicClient(a.fetch).complete(ref("m"), { ...request, prompt, cuts }, "k");
  assert.deepEqual(content(a.calls[0]!, 0), blocks, "a cache is read only where an earlier call ended a block: the mark moves to the newest piece, and the piece before it is where the call before left its own");
  await anthropicClient(a.fetch).complete(ref("m"), { ...request, prompt, cuts, images: ["AAAA"] }, "k");
  assert.deepEqual(content(a.calls[1]!, 0), [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, ...blocks]);
  await anthropicClient(a.fetch).complete(ref("m"), { ...request, prompt, cuts: [0, cuts[0]!, cuts[0]!, prompt.length] }, "k");
  assert.deepEqual(content(a.calls[2]!, 0), [{ type: "text", text: "Task: go\nTool calls so far:\n" }, { type: "text", text: prompt.slice(cuts[0]), cache_control: { type: "ephemeral" } }], "an empty piece is no block: the API refuses an empty text");
  const o = fakeFetch(completion("anthropic/claude-sonnet-5.5"));
  await openAiCompatibleClient(o.fetch).complete(openRouter("anthropic/claude-sonnet-5.5"), { ...request, prompt, cuts }, "k");
  assert.deepEqual(content(o.calls[0]!, 1), blocks, "OpenRouter hands the mark to the providers that take one");
  const other = fakeFetch(completion("llama"));
  await openAiCompatibleClient(other.fetch).complete(local("llama"), { ...request, prompt, cuts }, "k");
  assert.equal(content(other.calls[0]!, 1), prompt, "another host gets the one string it always got");
});

test("a decline that came as an answer, which OpenRouter does not send on, gets one call on the role's fallback model; a decline of the fallback ends it", async () => {
  const r = openRouter("moonshotai/kimi-k3.1-pro", { fallback: "anthropic/claude-opus-4.8" });
  const f = scripted([{ body: declined("moonshotai/kimi-k3.1-pro") }, { body: completion("anthropic/claude-opus-4.8") }]);
  const seen: string[] = [];
  assert.deepEqual(await openAiModels(r, f.fetch).complete("reviewer", { ...request, onAnswer: (a) => seen.push(a.model) }), { verb: "done" });
  assert.deepEqual(f.calls.map((c) => [c.body.model, c.body.models]), [["moonshotai/kimi-k3.1-pro", ["anthropic/claude-opus-4.8"]], ["anthropic/claude-opus-4.8", undefined]], "the second call is the fallback model's alone");
  assert.deepEqual(seen, ["anthropic/claude-opus-4.8"]);
  const twice = scripted([{ body: declined("moonshotai/kimi-k3.1-pro") }, { body: declined("anthropic/claude-opus-4.8") }]);
  await assert.rejects(openAiModels(r, twice.fetch).complete("reviewer", request), (e) => e instanceof ModelDeclined && e.model === "anthropic/claude-opus-4.8");
  assert.equal(twice.calls.length, 2, "one more call, and no third");
  // OpenRouter had already sent the request on (the first model's provider failed), and the fallback declined: it is not asked a second time.
  const sentOn = scripted([{ body: declined("anthropic/claude-opus-4.8") }]);
  await assert.rejects(openAiModels(r, sentOn.fetch).complete("reviewer", request), (e) => e instanceof ModelDeclined && e.model === "anthropic/claude-opus-4.8");
  assert.equal(sentOn.calls.length, 1);
  const error = scripted([{ body: { error: { code: 403, message: "refused", metadata: { error_type: "refusal" } } }, status: 403 }]);
  await assert.rejects(openAiModels(r, error.fetch).complete("reviewer", request), (e) => e instanceof ModelDeclined && e.model === "anthropic/claude-opus-4.8", "an error that comes back from a request with a fallback is the last model's");
  assert.equal(error.calls.length, 1);
  const alone = scripted([{ body: declined("moonshotai/kimi-k3.1-pro") }]);
  await assert.rejects(openAiModels(openRouter("moonshotai/kimi-k3.1-pro"), alone.fetch).complete("reviewer", request), (e) => e instanceof ModelDeclined && e.model === "moonshotai/kimi-k3.1-pro");
  assert.equal(alone.calls.length, 1, "without a fallback a decline is the outcome");
});

test("a server error gets one call on the fallback model where the host has no fallback of its own; through OpenRouter, which had tried it, the error is the end", async () => {
  const down = { body: { error: { code: 503, message: "overloaded" } }, status: 503 };
  const f = scripted([down, down, down, { body: completion("qwen") }]);
  const seen: string[] = [];
  assert.deepEqual(await openAiModels(local("llama", { fallback: "qwen" }), f.fetch).complete("writer", { ...request, onAnswer: (a) => seen.push(a.model) }), { verb: "done" });
  assert.deepEqual(f.calls.map((c) => c.body.model), ["llama", "llama", "llama", "qwen"], "the first model's retries, then the fallback");
  assert.deepEqual(seen, ["qwen"]);
  const routed = scripted([down]);
  await assert.rejects(openAiModels(openRouter("moonshotai/kimi-k3.1-pro", { fallback: "anthropic/claude-opus-4.8" }), routed.fetch).complete("reviewer", request), (e) => e instanceof ModelError && e.status === 503);
  assert.deepEqual(routed.calls.map((c) => c.body.model), ["moonshotai/kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro"], "each of them already named the fallback to OpenRouter");
  const limited = scripted([{ body: { error: { code: 429, message: "slow down" } }, status: 429 }]);
  await assert.rejects(openAiModels(local("llama", { fallback: "qwen" }), limited.fetch).complete("writer", request), (e) => e instanceof ModelError && e.status === 429);
  assert.deepEqual(limited.calls.map((c) => c.body.model), ["llama", "llama", "llama"], "a rate limit is not another model's to answer");
});

test("openAiCompatibleClient reads what a call cost and which provider answered, where the answer says; a sum of usages has a cost when one of them had", async () => {
  const f = fakeFetch({ model: "vendor/model", provider: "Wafer", choices: [{ message: { content: "{\"verb\":\"done\"}" } }], usage: { prompt_tokens: 1500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 1200 }, cost: 0.0042 } });
  const served: ModelRef = { provider: "openai-compatible", model: "vendor/model", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" };
  const answer = await openAiCompatibleClient(f.fetch).complete(served, request, "k");
  assert.deepEqual(answer.usage, { input: 1500, output: 20, cacheRead: 1200, cacheWrite: 0, cost: 0.0042 });
  assert.equal(answer.provider, "Wafer");
  assert.deepEqual(addUsage({ ...ZERO_USAGE, cost: 0.01 }, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 });
  assert.deepEqual(addUsage(ZERO_USAGE, ZERO_USAGE), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "no cost where no call said one");
});

test("to OpenRouter a model's hosts are the only providers it is routed to, in their order and only where they take every parameter; effort none turns reasoning off; a request's temperature and its parts go as they are, and one that asks for no output cap sends none", async () => {
  const f = fakeFetch(completion("vendor/judge"));
  const parts: ModelRequest["parts"] = ["Image 1 (Baseline):", { png: "AAAA" }, "Image 2 (New Version):", { png: "BBBB" }];
  await openAiCompatibleClient(f.fetch).complete(openRouter("vendor/judge", { effort: "none", hosts: ["host-a/fp8", "host-b"] }), { ...request, prompt: "", parts, temperature: 0.1, maxTokens: null }, "k");
  const body = f.calls[0]!.body;
  assert.deepEqual(body.provider, { only: ["host-a/fp8", "host-b"], order: ["host-a/fp8", "host-b"], require_parameters: true });
  assert.deepEqual([body.reasoning, "reasoning_effort" in body], [{ enabled: false }, false]);
  assert.equal(body.temperature, 0.1);
  assert.equal("max_completion_tokens" in body, false);
  assert.deepEqual((body.messages as unknown[])[1], { role: "user", content: [{ type: "text", text: "Image 1 (Baseline):" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }, { type: "text", text: "Image 2 (New Version):" }, { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } }] });
  const other = fakeFetch(completion("llama"));
  await openAiCompatibleClient(other.fetch).complete(local("llama", { effort: "none", hosts: ["host-a"] }), request, "k");
  assert.deepEqual(["provider" in other.calls[0]!.body, other.calls[0]!.body.reasoning_effort, "temperature" in other.calls[0]!.body], [false, "none", false], "another host knows no hosts and takes the effort by its own name; no temperature unless the request asks");
});

test("Anthropic's API gets a request's parts in their order as text and image blocks, and effort none as no effort", async () => {
  const f = fakeFetch(message(DONE));
  await anthropicClient(f.fetch).complete(ref("claude-sonnet-5-5", { effort: "none" }), { ...request, prompt: "", parts: ["one", { png: "AAAA" }, "two"], temperature: 0.1 }, "k");
  const body = f.calls[0]!.body as { messages: { content: unknown }[]; output_config: object; temperature?: number };
  assert.deepEqual(body.messages[0]!.content, [{ type: "text", text: "one" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, { type: "text", text: "two" }]);
  assert.deepEqual(["effort" in body.output_config, body.temperature], [false, undefined]);
});

/** The error of a call its deadline ended. */
const late = (model: string) => (e: unknown) => e instanceof ModelError && !(e instanceof ModelUnreachable) && e.message === `${model} gave no answer within 0.05 s`;

test("a model that has not answered by its deadline ends the call without an answer, which is no unreachable provider: no try follows", async () => {
  let tries = 0;
  const hang = (async (_input: string | URL | Request, init?: RequestInit) => {
    tries++;
    return await new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
  }) as typeof fetch;
  await assert.rejects(openAiCompatibleClient(hang, { delayMs: 1 }).complete(openRouter("vendor/judge", { deadline: 0.05 }), request, "k"), late("vendor/judge"));
  assert.equal(tries, 1);
  await assert.rejects(anthropicClient(hang).complete(ref("claude-sonnet-5-5", { deadline: 0.05 }), request, "k"), late("claude-sonnet-5-5"));
});

test("a fallback list is asked model by model, each with its own effort, hosts and deadline, whenever the one before gave no usable answer; the caller hears which model of the list answered, and when none did, each one's reason", async () => {
  const r = openRouter("vendor/judge", { effort: "low", hosts: ["host-a"], deadline: 120, fallback: [{ model: "vendor/judge", effort: "none", hosts: ["host-b"], deadline: 90 }, { model: "other/model", effort: "low" }] });
  const down = { body: { error: { code: 502, message: "upstream" } }, status: 502 };
  const f = scripted([down, down, down, { body: completion("vendor/judge", "not json") }, { body: { ...completion("other/model"), provider: "Host C" } }]);
  const seen: unknown[] = [];
  assert.deepEqual(await openAiModels(r, f.fetch).complete("visual", { ...request, onAnswer: (a) => seen.push(a) }), { verb: "done" });
  assert.deepEqual(f.calls.map((c) => [c.body.model, c.body.reasoning ?? c.body.reasoning_effort, (c.body.provider as { only?: string[] } | undefined)?.only, "models" in c.body]), [
    ["vendor/judge", "low", ["host-a"], false], ["vendor/judge", "low", ["host-a"], false], ["vendor/judge", "low", ["host-a"], false],
    ["vendor/judge", { enabled: false }, ["host-b"], false],
    ["other/model", "low", undefined, false],
  ]);
  assert.deepEqual(seen.at(-1), { model: "other/model", provider: "Host C", step: 2 });
  const none = scripted([{ body: { error: { code: 503, message: "overloaded" } }, status: 503 }]);
  await assert.rejects(openAiModels(r, none.fetch).complete("visual", request), (e) => e instanceof ModelError && /^vendor\/judge \(effort low\): .*503.*; vendor\/judge \(effort none\): .*503.*; other\/model \(effort low\): .*503/.test(e.message));
  const broke = scripted([{ body: { error: { code: 402, message: "credits" } }, status: 402 }]);
  await assert.rejects(openAiModels(r, broke.fetch).complete("visual", request), paymentRequired);
  assert.equal(broke.calls.length, 1, "no model of the list is paid for either");
  const alone = scripted([{ body: { error: { code: 503, message: "overloaded" } }, status: 503 }]);
  await assert.rejects(openAiModels(r, alone.fetch).complete("visual", { ...request, noFallback: true }), (e) => e instanceof ModelError && e.status === 503);
  assert.deepEqual(new Set(alone.calls.map((c) => [c.body.model, c.body.reasoning ?? c.body.reasoning_effort, "models" in c.body].join(" "))), new Set(["vendor/judge low false"]), "noFallback asks the role's own model alone");
  const one = scripted([{ body: { error: { code: 503, message: "overloaded" } }, status: 503 }]);
  await assert.rejects(openAiModels(openRouter("vendor/judge", { fallback: "other/model" }), one.fetch).complete("visual", { ...request, noFallback: true }));
  assert.ok(one.calls.every((c) => !("models" in c.body)), "nor a fallback OpenRouter would try itself");
});

/** A certificate nobody vouches for and its key, made by openssl for this run; undefined on a machine without it. */
function selfSigned(): { key: Buffer; cert: Buffer } | undefined {
  const dir = mkdtempSync(join(tmpdir(), "omniqa-tls-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "2", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
    return { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };
  } catch {
    return undefined;
  }
}
const tls = selfSigned();

test("an OpenAI-compatible API is called over HTTP/1.1 where its host offers HTTP/2 too: a process's every call over one HTTP/2 connection is what a provider's edge can stop serving", { skip: tls === undefined && "openssl makes the certificate" }, async () => {
  const seen: string[] = [];
  const server = createHttp2SecureServer({ ...(tls as { key: Buffer; cert: Buffer }), allowHTTP1: true }, (req, res) => {
    seen.push(req.httpVersion);
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "vendor/m", choices: [{ message: { content: '{"verb":"done"}' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const trust = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try {
    const at = { provider: "openai-compatible" as const, model: "vendor/m", apiKeyEnv: "K", baseUrl: `https://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
    const client = openAiCompatibleClient();
    assert.deepEqual([await client.complete(at, request, "k"), await client.complete(at, request, "k")].map((a) => a.text), ['{"verb":"done"}', '{"verb":"done"}']);
    // The host does offer HTTP/2: a client that asks for it is answered over it.
    const session = connectHttp2(new URL(at.baseUrl).origin, { rejectUnauthorized: false });
    await new Promise<void>((resolve, reject) => session.request({ ":path": "/v1/models" }).on("error", reject).on("end", resolve).resume());
    session.close();
    assert.deepEqual(seen, ["1.1", "1.1", "2.0"], "the client's calls came over HTTP/1.1");
    // A deadline still ends a call the host holds.
    const silent = createHttpServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const slow = { provider: "openai-compatible" as const, model: "vendor/slow", apiKeyEnv: "K", baseUrl: `http://127.0.0.1:${(silent.address() as { port: number }).port}/v1`, deadline: 0.2 };
    await assert.rejects(client.complete(slow, request, "k"), (e) => e instanceof ModelError && !(e instanceof ModelUnreachable) && e.message === "vendor/slow gave no answer within 0.2 s");
    silent.closeAllConnections();
    silent.close();
  } finally {
    if (trust === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = trust;
    server.close();
  }
});
