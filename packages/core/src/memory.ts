import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** heals: locators that broke and what the reviewer decided; flaky: steps that passed on retry; facts: answers to ticket-style questions. */
export type MemoryKind = "heals" | "flaky" | "facts";

export interface Memory {
  remember(kind: MemoryKind, title: string, body: string): Promise<void>;
}

const INTRO: Record<MemoryKind, string> = {
  heals: "Recorded steps that stopped replaying, with the reviewer's verdict. Appended by the agent after each heal.",
  flaky: "Tests that failed and then passed on retry. Appended by the test fixture.",
  facts: "Answers the agent gave to questions about the product, with their sources. Appended after each ask().",
};

const stamp = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");

/** Markdown memories under `<knowledgeDir>/memory/<kind>.md`, one H2 per entry so the index chunks them one by one. */
export function createMemory(knowledgeDir: string, now: () => Date = () => new Date()): Memory {
  const dir = join(knowledgeDir, "memory");
  return {
    async remember(kind, title, body) {
      await mkdir(dir, { recursive: true });
      const file = join(dir, `${kind}.md`);
      await writeFile(file, `# ${kind} memory\n\n${INTRO[kind]}\n`, { flag: "wx" }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
      });
      const line = title.replace(/\s+/g, " ").trim().slice(0, 120);
      await appendFile(file, `\n## ${stamp(now())} ${line}\n\n${body.trim()}\n`);
    },
  };
}
