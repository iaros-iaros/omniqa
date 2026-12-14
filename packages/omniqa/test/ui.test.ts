import { test } from "node:test";
import assert from "node:assert/strict";
import { noteLines, promptLine, questionLines, section, table, width, wrap } from "../src/ui.ts";

// A test's stdout is a pipe: no colour, so the lines are compared as they are read.

test("a line is laid out to the terminal's width, between 60 and 100 characters, and to 100 without a terminal", () => {
  assert.deepEqual([width(undefined), width(0), width(40), width(80), width(240)], [100, 100, 60, 80, 100]);
});

test("wrap breaks at spaces, keeps a word longer than the line whole and gives no line for no text", () => {
  assert.deepEqual(wrap("one two three four", 9), ["one two", "three", "four"]);
  assert.deepEqual(wrap("https://example.test/a/long/path ok", 10), ["https://example.test/a/long/path", "ok"]);
  assert.deepEqual(wrap("  ", 10), []);
});

test("a question is a block: title and setting, help, the choices in columns with each text wrapped under itself", () => {
  const lines = questionLines({ title: "Mutations on production", setting: "mutations", help: "Once.", choices: [{ key: "1", name: "off", text: "The agent reads the pages, and nothing more than that here." }, { key: "2", name: "on", text: "The agent may also click." }] }, 44);
  assert.deepEqual(lines, [
    "  Mutations on production  mutations",
    "  Once.",
    "    1  off  The agent reads the pages, and",
    "            nothing more than that here.",
    "    2  on   The agent may also click.",
  ]);
  assert.deepEqual(questionLines({ title: "Tier", choices: [{ key: "dev", text: "first runs" }, { key: "production", text: "pull requests only" }] }, 80), ["  Tier", "    dev         first runs", "    production  pull requests only"]);
  assert.deepEqual(questionLines({ title: "Product name" }), ["  Product name"]);
});

test("the prompt shows the default Enter takes, and no brackets where there is none; a note is marked and wraps under itself", () => {
  assert.deepEqual([promptLine("staging"), promptLine(), promptLine("y", "      ")], ["  › [staging] ", "  › ", "      › [y] "]);
  assert.deepEqual(noteLines("please answer 1 or 2"), ["  ! please answer 1 or 2"]);
  assert.deepEqual(noteLines("a note that is longer than its line", 24), ["  ! a note that is", "    longer than its line"]);
});

test("a section is a blank line, its step, title and note, and a rule as wide as the layout", () => {
  assert.deepEqual(section("Environments", { step: "2/7", note: "where the product runs", width: 12 }), ["", "2/7  Environments  where the product runs", "────────────"]);
  assert.deepEqual(section("Plan", { width: 4 }), ["", "Plan", "────"]);
});

test("a table pads every column but the last, which wraps under itself; a short row leaves its cells empty", () => {
  assert.deepEqual(table([["crawl", "15 pages", "prod, as a guest"], ["index", "203 chunks", "from 42 files"]]), ["    crawl  15 pages    prod, as a guest", "    index  203 chunks  from 42 files"]);
  assert.deepEqual(table([["a.ts", "one two three four five six seven"], ["longer.yaml", "x"]], { indent: 2, width: 35 }), ["  a.ts         one two three four", "               five six seven", "  longer.yaml  x"]);
  assert.deepEqual(table([["round 1", "3 suites", "revise", "why"], ["round 2", "3 suites", "approve"]]), ["    round 1  3 suites  revise   why", "    round 2  3 suites  approve"]);
  assert.deepEqual(table([]), []);
});
