import { test } from "node:test";
import assert from "node:assert/strict";
import { deserialize, exceptionToError, serialize } from "../src/bidi/values.ts";

test("serialize turns JSON-like values, dates, regexps, maps and sets into LocalValues; the number specials by name", () => {
  assert.deepEqual(serialize({ a: [1, "x", null, undefined, true], d: new Date(0), r: /a+/gi, n: Number.NaN, z: -0, i: Number.POSITIVE_INFINITY }), {
    type: "object",
    value: [
      ["a", { type: "array", value: [{ type: "number", value: 1 }, { type: "string", value: "x" }, { type: "null" }, { type: "undefined" }, { type: "boolean", value: true }] }],
      ["d", { type: "date", value: "1970-01-01T00:00:00.000Z" }],
      ["r", { type: "regexp", value: { pattern: "a+", flags: "gi" } }],
      ["n", { type: "number", value: "NaN" }],
      ["z", { type: "number", value: "-0" }],
      ["i", { type: "number", value: "Infinity" }],
    ],
  });
  assert.deepEqual(serialize(new Map([["k", new Set([1])]])), { type: "map", value: [["k", { type: "set", value: [{ type: "number", value: 1 }] }]] });
  assert.deepEqual(serialize(() => 1), { type: "undefined" });
});

test("deserialize answers the values back, keeps an object repeated by internalId, and leaves nodes, windows and functions undefined", () => {
  const shared = { type: "array", value: [{ type: "number", value: 1 }], internalId: "i1" };
  const out = deserialize({ type: "object", value: [["first", shared], ["again", { type: "array", internalId: "i1" }], ["o", { type: "object", value: [["k", { type: "string", value: "v" }]], internalId: "i2" }], ["oAgain", { type: "object", internalId: "i2" }], ["fresh", { type: "array", value: [{ type: "number", value: 1 }] }], ["nan", { type: "number", value: "NaN" }], ["node", { type: "node", sharedId: "s" }], ["w", { type: "window", value: { context: "c" } }], ["f", { type: "function" }], ["m", { type: "map", value: [["x", { type: "bigint", value: "7" }]] }], ["d", { type: "date", value: "1970-01-01T00:00:00.000Z" }]] }) as Record<string, unknown>;
  assert.deepEqual(out.first, [1]);
  assert.equal(out.again, out.first, "the second occurrence is the same array");
  assert.deepEqual(out.o, { k: "v" });
  assert.equal(out.oAgain, out.o);
  assert.deepEqual(out.fresh, [1]);
  assert.ok(Number.isNaN(out.nan));
  assert.equal(out.node, undefined);
  assert.equal(out.w, undefined);
  assert.equal(out.f, undefined);
  assert.deepEqual(out.m, new Map([["x", 7n]]));
  assert.deepEqual(out.d, new Date(0));
  assert.deepEqual(deserialize({ type: "set", value: [{ type: "string", value: "a" }] }), new Set(["a"]));
});

test("exceptionToError splits the name from the text and builds the stack from the call frames", () => {
  const err = exceptionToError({ text: "TypeError: x is not a function", stackTrace: { callFrames: [{ functionName: "go", url: "http://x/a.js", lineNumber: 1, columnNumber: 4 }, { functionName: "", url: "http://x/a.js", lineNumber: 9, columnNumber: 0 }] } });
  assert.equal(err.name, "TypeError");
  assert.equal(err.message, "x is not a function");
  assert.equal(err.stack, "TypeError: x is not a function\n    at go (http://x/a.js:2:5)\n    at <anonymous> (http://x/a.js:10:1)");
  assert.equal(exceptionToError({ text: "uncaught exception: plain" }).message, "uncaught exception: plain");
});
