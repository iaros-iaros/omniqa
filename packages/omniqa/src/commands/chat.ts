import { basename, relative } from "node:path";
import { stderr, stdout } from "node:process";
import { styleText } from "node:util";
import { readState, type Turn } from "@omniqa/core";
import { askingReader, terminalSinks } from "../progress.ts";
import { lineReader } from "../prompt.ts";
import { createQaAgent, toolsLine, type QaAgent } from "../qa.ts";
import { collectStatus, renderRun, renderStatus } from "./status.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa chat

  A conversation with the QA agent about the tests and the product knowledge: it answers from the project's status, the
  knowledge base, the tests on disk and the recorded runs, runs tests on request, explains runs behind a reviewer, and
  writes the visual tests' hooks and pages files when asked, after showing you the change.
  Each tool prints under the question as it starts, a status line shows what the agent is doing, and under each answer
  come the tools it ran and the model calls. The conversation is kept in memory for the session and written to
  .omniqa/runs/chat-<timestamp>.jsonl.
    /status   the project at a glance (omniqa status)
    /runs     the recorded runs
    /quit     leave
`;

/** `  ⚙ search_knowledge query: "buy widgets"`: a tool as it starts, its arguments on one line, cut at 100 characters. */
export function toolLine(name: string, args: Record<string, unknown>): string {
  const text = Object.entries(args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ");
  return `  ⚙ ${name}${text === "" ? "" : ` ${text.length > 100 ? `${text.slice(0, 99)}…` : text}`}`;
}

// styleText drops the dim outside a terminal (stdout not a TTY, NO_COLOR), so a pipe gets plain lines.
const dim = (line: string): string => styleText("dim", line);

export async function chat(args: string[], cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  if (args.length > 0) {
    stderr.write(`omniqa chat: takes no arguments\n\n${USAGE}`);
    return 1;
  }
  const env = runEnv(cwd, { heal: false });
  // The status line (a spinner, the seconds, "thinking" or the tool that runs) lives on stderr and clears before a prompt, an answer or a tool line.
  const sinks = terminalSinks("omniqa chat: ");
  const rl = askingReader(lineReader(undefined, undefined, { interrupt: "end" }), sinks);
  const question = rl.question;
  let agent: QaAgent;
  let running = "thinking";
  try {
    agent = await createQaAgent({
      cwd,
      env,
      transcriptName: `chat-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
      // A tool's question clears the status line (askingReader), and the tool then runs for minutes with no line of its own: a yes brings its status back.
      confirm: async (q) => {
        const yes = /^y(es)?$/i.test(((await question(q)) ?? "").trim());
        if (yes) sinks.progress(running);
        return yes;
      },
      log: sinks.log,
      progress: () => sinks.progress("thinking"),
      onTool: (name, a) => {
        running = name;
        sinks.out(dim(toolLine(name, a)));
        sinks.progress(name);
      },
    });
  } catch (err) {
    stderr.write(`omniqa chat: ${(err as Error).message}\n`);
    rl.close();
    return 1;
  }
  stdout.write(`omniqa chat — ${agent.product?.name ?? basename(cwd)}; /status, /runs, /quit\n`);
  const turns: Turn[] = [];
  try {
    for (;;) {
      const line = await question("> ");
      if (line === undefined || line.trim() === "/quit") break;
      const text = line.trim();
      if (text === "") continue;
      if (text === "/status") {
        stdout.write(`${renderStatus(await collectStatus(cwd, env))}\n`);
        continue;
      }
      if (text === "/runs") {
        const runs = (await readState(cwd)).lastRuns ?? [];
        stdout.write(runs.length === 0 ? "no recorded runs\n" : `${runs.map(renderRun).join("\n")}\n`);
        continue;
      }
      try {
        sinks.progress("thinking");
        const a = await agent.ask(text, turns);
        sinks.done();
        stdout.write(`${a.answer}\n${dim(`  ${toolsLine(a)}`)}\n`);
        turns.push({ question: text, answer: a.answer });
        await agent.transcript.append({ kind: "turn", question: text, answer: a.answer, tools: a.tools, calls: a.calls, status: a.status });
      } catch (err) {
        sinks.done();
        sinks.log((err as Error).message);
      }
    }
  } finally {
    sinks.done();
    rl.close();
    agent.close();
  }
  stdout.write(`conversation saved to ${relative(cwd, agent.transcript.file)}\n`);
  return 0;
}
