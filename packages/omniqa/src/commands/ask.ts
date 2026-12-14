import { relative } from "node:path";
import { stderr, stdout } from "node:process";
import { createQaAgent, toolsLine, type QaAgent } from "../qa.ts";
import { runEnv } from "./test.ts";

const USAGE = `omniqa ask "<question>"

  One question to the QA agent. It answers from the project's status, the knowledge base, the tests on disk and the
  recorded runs, running tools as it goes (it can run tests; it never heals on a production-tier environment whose
  explore is off without a confirmation, which only omniqa chat can give). Prints the answer, the tools it used, the model calls and the
  transcript under .omniqa/runs/.
`;

export async function ask(args: string[], cwd: string): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(USAGE);
    return 0;
  }
  const question = args.join(" ").trim();
  if (question === "") {
    stderr.write(USAGE);
    return 1;
  }
  let agent: QaAgent;
  try {
    agent = await createQaAgent({ cwd, env: runEnv(cwd, { heal: false }), log: (line) => stderr.write(`omniqa ask: ${line}\n`) });
  } catch (err) {
    stderr.write(`omniqa ask: ${(err as Error).message}\n`);
    return 1;
  }
  try {
    const a = await agent.ask(question);
    stdout.write(`${a.answer}\n\n${toolsLine(a, relative(cwd, agent.transcript.file))}\n`);
    return a.status === "done" ? 0 : 1;
  } catch (err) {
    stderr.write(`omniqa ask: ${(err as Error).message}\n`);
    return 1;
  } finally {
    agent.close();
  }
}
