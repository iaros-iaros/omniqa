import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type JsonSchema } from "../src/schema.ts";

const decision: JsonSchema = {
  type: "object",
  properties: {
    verb: { type: "string", enum: ["click", "done"] },
    ref: { type: "string" },
    reason: { type: "string" },
  },
  required: ["verb", "reason"],
  additionalProperties: false,
};

test("accepts a valid object", () => {
  assert.deepEqual(validate(decision, { verb: "click", ref: "e1", reason: "r" }), []);
});

test("names missing required properties", () => {
  assert.deepEqual(validate(decision, { reason: "r" }), ["$.verb is required"]);
});

test("names enum violations with the allowed values", () => {
  assert.deepEqual(validate(decision, { verb: "fly", reason: "r" }), ["$.verb must be one of click, done"]);
});

test("names type mismatches", () => {
  assert.deepEqual(validate(decision, { verb: "click", ref: 1, reason: "r" }), ["$.ref must be a string"]);
  assert.deepEqual(validate({ type: "integer" }, 1.5), ["$ must be an integer"]);
  assert.deepEqual(validate({ type: "boolean" }, "yes"), ["$ must be a boolean"]);
  assert.deepEqual(validate({ type: "number" }, "1"), ["$ must be a number"]);
});

test("rejects extra properties when additionalProperties is false", () => {
  assert.deepEqual(validate(decision, { verb: "click", reason: "r", extra: 1 }), ["$.extra is not allowed"]);
});

test("validates array items with their index", () => {
  const schema: JsonSchema = { type: "object", properties: { evidence: { type: "array", items: { type: "string" } } } };
  assert.deepEqual(validate(schema, { evidence: ["a", 2] }), ["$.evidence[1] must be a string"]);
  assert.deepEqual(validate(schema, { evidence: "a" }), ["$.evidence must be an array"]);
});

test("rejects a non-object root and reports every problem", () => {
  assert.deepEqual(validate(decision, "nope"), ["$ must be an object"]);
  assert.deepEqual(validate(decision, {}), ["$.verb is required", "$.reason is required"]);
});
