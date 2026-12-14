import { createRequire } from "node:module";
import { stderr, stdin, stdout } from "node:process";
import { PROTOCOL_VERSION, serve } from "../mcp/server.ts";
import { createTools } from "../mcp/tools.ts";

const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };

const USAGE = `omniqa mcp

  Serves the OmniQA tools to an MCP client (Claude Code, Cursor, …) over stdio: newline-delimited JSON-RPC on stdin and
  stdout, logs on stderr, MCP revision ${PROTOCOL_VERSION}, no network listener. Run it from the project directory; the
  tools have the same powers as the CLI there. The client config is one line, e.g. .mcp.json for Claude Code:
    { "mcpServers": { "omniqa": { "command": "omniqa", "args": ["mcp"] } } }
`;

const log = (line: string) => stderr.write(`omniqa mcp: ${line}\n`);

export async function mcp(args: string[], cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  if (args.length > 0) {
    stderr.write(`omniqa mcp: takes no arguments\n\n${USAGE}`);
    return 1;
  }
  const { tools, close } = createTools(cwd, log);
  log(`serving ${tools.length} tools for ${cwd} over stdio (MCP ${PROTOCOL_VERSION})`);
  await serve(tools, { name: "omniqa", version }, { input: stdin, output: stdout, log });
  await close();
  return 0;
}
