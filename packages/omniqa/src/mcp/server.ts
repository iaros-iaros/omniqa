import { createInterface } from "node:readline";
import { validate, type JsonSchema } from "@omniqa/core";

/** The MCP revision this server implements: the last handshake-based one (initialize, notifications/initialized, ping, tools/list, tools/call). */
export const PROTOCOL_VERSION = "2025-11-25";
/** Earlier handshake revisions whose tools feature this server satisfies as well; a client asking for one of them gets it echoed. */
export const SUPPORTED_VERSIONS = [PROTOCOL_VERSION, "2025-06-18", "2025-03-26"];
// ponytail: revision 2026-07-28 replaced the handshake with per-request _meta fields and a mandatory server/discover. A dual-era
// client probes with server/discover, gets -32601 here and falls back to initialize (the spec's stdio backward-compatibility
// rule); add server/discover, the _meta version check and resultType: "complete" when a modern-only client turns up.

export const INSTRUCTIONS = `OmniQA tools act on the project in the server's working directory (omniqa.config.ts, .omniqa/product.yaml, .env) with the same powers as the omniqa CLI there. omniqa_status shows the project at a glance, omniqa_plan returns the test plan (tests/plan.md) with its approval state, omniqa_plan_review opens it as a page in the browser to uncheck what should not be covered, omniqa_scheme the product scheme (.omniqa/knowledge/scheme.md: parts, connections, entry points, entities, limitations, each with its source), omniqa_write runs the test writer on the plan's cases (tests/plan.md and state.json follow), omniqa_test runs the suite or the files it is given (env names the environment), and omniqa_ask puts a question to the QA agent, which answers from the status, the plan, the scheme, the knowledge base, the tests and the recorded runs. To author a test: omniqa_open, then omniqa_do and omniqa_assert in English (omniqa_snapshot shows the page as the executor sees it; omniqa_login signs an account in after the step that answers what a visitor meets first, a cookie or an age notice over the page), then omniqa_close, which returns the spec and the recording to save under tests/<tier>/e2e/ and tests/__recordings__/<tier>/e2e/; the first omniqa test run then replays with zero model calls.`;

export interface Tool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Resolves to the result text; a thrown error becomes an isError result carrying the message's first line. */
  run(args: Record<string, unknown>): Promise<string>;
}

export interface ServerInfo {
  name: string;
  version: string;
}

/** A JSON-RPC 2.0 response, as written to stdout. */
export interface Reply {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Tool results longer than this are cut with a marker: an IDE agent reads a summary, not a transcript. */
export const MAX_TEXT = 16_000;

export function clip(text: string, max = MAX_TEXT): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… truncated: ${text.length - max} more characters`;
}

const failure = (id: Reply["id"], code: number, message: string, data?: unknown): Reply => ({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });
const success = (id: Reply["id"], result: unknown): Reply => ({ jsonrpc: "2.0", id, result });
const isId = (v: unknown): v is string | number => typeof v === "string" || typeof v === "number";

/** One line from the client → the reply to write, or undefined for a notification. Never throws. */
export async function handle(line: string, tools: Tool[], info: ServerInfo, log: (line: string) => void = () => undefined): Promise<Reply | undefined> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return failure(null, -32700, "Parse error");
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) return failure(null, -32600, "Invalid Request");
  const { jsonrpc, id, method, params } = message as Record<string, unknown>;
  if (jsonrpc !== "2.0" || typeof method !== "string") return failure(isId(id) ? id : null, -32600, "Invalid Request");
  if (!("id" in message)) return undefined; // notifications/initialized, notifications/cancelled: nothing to answer
  if (!isId(id)) return failure(null, -32600, "Invalid Request");
  const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
  switch (method) {
    case "initialize": {
      const requested = p.protocolVersion;
      return success(id, { protocolVersion: SUPPORTED_VERSIONS.includes(requested as string) ? requested : PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: info, instructions: INSTRUCTIONS });
    }
    case "ping":
      return success(id, {});
    case "tools/list":
      return success(id, { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = tools.find((t) => t.name === p.name);
      if (tool === undefined) return failure(id, -32602, `Unknown tool: ${String(p.name)}`);
      const args = p.arguments ?? {};
      const problems = validate(tool.inputSchema, args);
      if (problems.length > 0) return failure(id, -32602, `Invalid arguments for ${tool.name}: ${problems.join("; ")}`, problems);
      const started = Date.now();
      try {
        const text = await tool.run(args as Record<string, unknown>);
        log(`${tool.name}: ok in ${Date.now() - started} ms`);
        return success(id, { content: [{ type: "text", text: clip(text) }] });
      } catch (err) {
        const first = (err as Error).message.split("\n")[0] || "failed";
        log(`${tool.name}: error in ${Date.now() - started} ms: ${first}`);
        return success(id, { content: [{ type: "text", text: first }], isError: true });
      }
    }
    default:
      return failure(id, -32601, `Method not found: ${method}`);
  }
}

export interface ServeOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  log: (line: string) => void;
}

/** Newline-delimited JSON-RPC over the given streams until the input ends. Nothing but replies is written to `output`. */
export async function serve(tools: Tool[], info: ServerInfo, io: ServeOptions): Promise<void> {
  // ponytail: one request at a time in arrival order, so a ping sent during a long omniqa_test waits for it; dispatch
  // concurrently behind a lock on the browser session if a client times out on that.
  for await (const line of createInterface({ input: io.input, crlfDelay: Infinity })) {
    if (line.trim() === "") continue;
    const reply = await handle(line, tools, info, io.log);
    if (reply !== undefined) io.output.write(`${JSON.stringify(reply)}\n`);
  }
}
