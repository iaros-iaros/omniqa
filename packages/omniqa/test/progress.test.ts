import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { askingReader, terminalSinks } from "../src/progress.ts";

const fakeStream = (isTTY: boolean, columns = 40) => {
  const chunks: string[] = [];
  const stream = { isTTY, columns, write: (chunk: string) => chunks.push(chunk) > 0 } as unknown as NodeJS.WriteStream;
  return { chunks, stream };
};
const SPINNER = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";

test("at a terminal the progress lines share one status line (a spinner, the seconds since the last one, the text cut to the width); out and log lines print above it; done clears it and stops the clock", () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000 });
  try {
    const err = fakeStream(true);
    const out = fakeStream(false);
    const s = terminalSinks("omniqa test: ", { stdout: out.stream, stderr: err.stream });
    s.progress("do: ok in 12 ms");
    assert.deepEqual(err.chunks, ["\r\x1b[K⠋ 0 s do: ok in 12 ms"]);
    mock.timers.tick(1_100);
    assert.equal(err.chunks.length, 12, "a redraw every 100 ms");
    assert.match(err.chunks.at(-1)!, new RegExp(`^\r\x1b\\[K${SPINNER} 1 s do: ok in 12 ms$`));
    s.out("shop-1: written tests/shop.e2e.ts");
    assert.deepEqual(out.chunks, ["shop-1: written tests/shop.e2e.ts\n"]);
    assert.equal(err.chunks.at(-2), "\r\x1b[K", "the status line is erased before the line");
    assert.match(err.chunks.at(-1)!, new RegExp(`^\r\x1b\\[K${SPINNER} 1 s do: ok in 12 ms$`), "and drawn again under it");
    s.log("shop-1: the draft was restored");
    assert.deepEqual(err.chunks.slice(-3, -1), ["\r\x1b[K", "omniqa test: shop-1: the draft was restored\n"]);
    s.progress("assert failed: the page shows no status line\nunder the mode buttons");
    assert.match(err.chunks.at(-1)!, new RegExp(`^\r\x1b\\[K${SPINNER} 0 s assert failed: the page shows no…$`), "one line, cut to 39 columns");
    s.done();
    assert.equal(err.chunks.at(-1), "\r\x1b[K");
    const n = err.chunks.length;
    mock.timers.tick(1_000);
    assert.equal(err.chunks.length, n, "no clock after done");
    s.progress("again");
    assert.match(err.chunks.at(-1)!, new RegExp(`^\r\x1b\\[K${SPINNER} 0 s again$`), "the sinks still work after done");
    s.done();
  } finally {
    mock.timers.reset();
  }
});

test("in a pipe every progress line is a log line under the prefix, and done writes nothing", () => {
  const err = fakeStream(false);
  const out = fakeStream(false);
  const s = terminalSinks("omniqa write: ", { stdout: out.stream, stderr: err.stream });
  s.progress("do: ok in 12 ms");
  s.out("written 1");
  s.log("coverage: failed");
  s.done();
  assert.deepEqual(err.chunks, ["omniqa write: do: ok in 12 ms\n", "omniqa write: coverage: failed\n"]);
  assert.deepEqual(out.chunks, ["written 1\n"]);
});

test("a question at the terminal clears the status line and stops its clock first, so the prompt stays; the next progress line draws the status again", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000 });
  try {
    const err = fakeStream(true);
    const out = fakeStream(false);
    const s = terminalSinks("omniqa init: ", { stdout: out.stream, stderr: err.stream });
    let closed = 0;
    const reader = askingReader({ question: async (prompt) => (out.stream.write(prompt), "y"), close: () => closed++ }, s);
    s.progress("write_scheme: ok in 12 ms");
    const answer = reader.question("Review the plan in your browser? [Y/n] ");
    assert.equal(err.chunks.at(-1), "\r\x1b[K", "the status line is erased before the prompt");
    assert.deepEqual(out.chunks, ["Review the plan in your browser? [Y/n] "]);
    const n = err.chunks.length;
    mock.timers.tick(1_000);
    assert.equal(err.chunks.length, n, "nothing is drawn over the prompt while the question waits");
    assert.equal(await answer, "y");
    s.progress("write: 1 case");
    assert.match(err.chunks.at(-1)!, new RegExp(`^\r\x1b\\[K${SPINNER} 0 s write: 1 case$`), "the status line is back with the next progress line");
    reader.close();
    assert.equal(closed, 1);
    s.done();
  } finally {
    mock.timers.reset();
  }
});
