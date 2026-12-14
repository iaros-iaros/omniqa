import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";

export interface LineReader {
  /** Show `prompt` and resolve with the next line; undefined once the input has ended. */
  question(prompt: string): Promise<string | undefined>;
  close(): void;
}

/**
 * Lines are queued as they arrive: readline hands a line to a pending question only, so lines typed ahead, or a piped
 * stdin that arrives at once, would otherwise be lost. Once the input ends, the queue drains and then undefined ends the loop.
 *
 * Ctrl-C at a question is no end of the input, which a caller reads as "take the default": the question stays unanswered and
 * the run is stopped, by default as Ctrl-C stops any program (the signal, sent to this process once the terminal is given
 * back). `interrupt: "end"` takes it for the end of the input instead (a conversation that Ctrl-C ends as /quit does).
 */
export function lineReader(input: NodeJS.ReadableStream = stdin, output: NodeJS.WritableStream = stdout, o: { interrupt?: "end" | (() => void) } = {}): LineReader {
  const rl = createInterface({ input, output });
  const queue: string[] = [];
  const waiting: ((line: string | undefined) => void)[] = [];
  let ended = false;
  let interrupted = false;
  rl.on("line", (line) => {
    const next = waiting.shift();
    if (next === undefined) queue.push(line);
    else next(line);
  });
  rl.on("close", () => {
    ended = true;
    // Interrupted, nobody is answered: the question a caller waits on is not one it may take its default for.
    if (!interrupted) for (const next of waiting.splice(0)) next(undefined);
  });
  rl.on("SIGINT", () => {
    interrupted = o.interrupt !== "end";
    rl.close();
    if (!interrupted) return;
    output.write("\n");
    if (typeof o.interrupt === "function") o.interrupt();
    else process.kill(process.pid, "SIGINT");
  });
  return {
    question(prompt) {
      if (ended) output.write(prompt);
      else {
        rl.setPrompt(prompt);
        rl.prompt();
      }
      const line = queue.shift();
      if (line !== undefined) return Promise.resolve(line);
      if (interrupted) return new Promise(() => undefined);
      if (ended) return Promise.resolve(undefined);
      return new Promise((resolve) => waiting.push(resolve));
    },
    close: () => rl.close(),
  };
}
