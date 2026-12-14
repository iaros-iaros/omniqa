import { stderr, stdout } from "node:process";
import type { LineReader } from "./prompt.ts";

export interface Sinks {
  /** Lines for the user (stdout): what was done. */
  out: (line: string) => void;
  /** Lines that stay, on stderr under the command's name: a warning, a restored draft. */
  log: (line: string) => void;
  /** Progress lines (a kernel step, a session step, a crawled page, a line of a test run): a terminal's status line, log lines elsewhere. */
  progress: (line: string) => void;
  /** Clears the status line and stops its clock: the command's end, or a question's turn at the terminal (askingReader). */
  done: () => void;
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const TICK_MS = 100;

/**
 * A command's output channels. At a terminal (stderr a TTY) the progress lines, which a writer run produces by the hundred,
 * share one status line at the bottom: a spinner, the seconds since the last one and its text, cut to the width; an out or
 * log line prints above it. Elsewhere (a pipe, CI) every progress line is a log line, so a log keeps the whole story. The
 * transcript under .omniqa/runs/ has every step either way.
 */
export function terminalSinks(prefix: string, streams: { stdout: NodeJS.WriteStream; stderr: NodeJS.WriteStream } = { stdout, stderr }): Sinks {
  const tty = streams.stderr.isTTY === true;
  let status: { text: string; since: number } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let frame = 0;
  // ponytail: a carriage return and erase-to-end-of-line, no cursor library; a status wider than the terminal is cut, never wrapped.
  const draw = (): void => {
    if (status === undefined) return;
    const line = `${FRAMES[frame++ % FRAMES.length]} ${Math.floor((Date.now() - status.since) / 1000)} s ${status.text}`;
    const width = Math.max(16, (streams.stderr.columns || 80) - 1);
    streams.stderr.write(`\r\x1b[K${line.length > width ? `${line.slice(0, width - 1)}…` : line}`);
  };
  const hide = (): void => {
    if (status !== undefined) streams.stderr.write("\r\x1b[K");
  };
  return {
    out: (line) => {
      hide();
      streams.stdout.write(`${line}\n`);
      draw();
    },
    log: (line) => {
      hide();
      streams.stderr.write(`${prefix}${line}\n`);
      draw();
    },
    progress: (line) => {
      if (!tty) {
        streams.stderr.write(`${prefix}${line}\n`);
        return;
      }
      status = { text: line.replace(/\s*\n\s*/g, " "), since: Date.now() };
      draw();
      timer ??= setInterval(draw, TICK_MS).unref();
    },
    done: () => {
      hide();
      status = undefined;
      clearInterval(timer);
      timer = undefined;
    },
  };
}

/**
 * `reader` with the status line cleared before each question: readline writes its prompt on the terminal line the status
 * owns, and the next tick would erase it, so the question waits unseen. The next progress line draws the status again.
 */
export const askingReader = (reader: LineReader, sinks: Sinks): LineReader => ({
  question: (prompt) => {
    sinks.done();
    return reader.question(prompt);
  },
  close: () => reader.close(),
});
