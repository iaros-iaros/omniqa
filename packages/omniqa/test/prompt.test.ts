import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { lineReader } from "../src/prompt.ts";

/** A terminal's two ends, as readline sees one: keys are read as keys, so Ctrl-C is the interrupt it is at a real one. */
const terminal = () => ({ input: new PassThrough(), output: Object.assign(new PassThrough(), { isTTY: true, columns: 80 }) });

test("Ctrl-C at a question is no answer: the question is never answered with the end of input, which every caller reads as its default, and the run is stopped; a reader that is told so takes it for the end of its input", async () => {
  // The interview read Ctrl-C as the end of the input, took the default of every question after it and went on into the stages that cost money.
  const init = terminal();
  let stopped = 0;
  const reader = lineReader(init.input, init.output, { interrupt: () => void stopped++ });
  const asked = reader.question("Product name? ");
  init.input.write("\x03");
  assert.deepEqual([await Promise.race([asked.then((line) => `answered ${String(line)}`), sleep(150).then(() => "never answered")]), stopped], ["never answered", 1]);
  assert.equal(await Promise.race([reader.question("Url? ").then((line) => `answered ${String(line)}`), sleep(150).then(() => "never answered")]), "never answered", "nor is a later one");
  // A conversation ends at Ctrl-C as it ends at the end of its input.
  const chat = terminal();
  const talking = lineReader(chat.input, chat.output, { interrupt: "end" });
  const line = talking.question("> ");
  chat.input.write("\x03");
  assert.equal(await line, undefined);
  // Lines and the end of a piped input are read as they were.
  const piped = { input: new PassThrough(), output: new PassThrough() };
  const lines = lineReader(piped.input, piped.output);
  piped.input.end("one\ntwo\n");
  assert.deepEqual([await lines.question("a? "), await lines.question("b? "), await lines.question("c? ")], ["one", "two", undefined]);
});
