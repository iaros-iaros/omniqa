import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { secretMatches, signatureMatches } from "../src/webhook.ts";

test("secretMatches compares whole strings and rejects a missing header", () => {
  assert.equal(secretMatches("sec", "sec"), true);
  assert.equal(secretMatches("sec", "se"), false);
  assert.equal(secretMatches("sec", "secret"), false);
  assert.equal(secretMatches("sec", undefined), false);
});

test("signatureMatches checks the prefixed hex HMAC-SHA256 of the body", () => {
  const body = '{"a":1}';
  const hex = createHmac("sha256", "sec").update(body).digest("hex");
  assert.equal(signatureMatches("sec", body, `sha256=${hex}`), true);
  assert.equal(signatureMatches("sec", body, hex, ""), true);
  assert.equal(signatureMatches("sec", `${body} `, `sha256=${hex}`), false);
  assert.equal(signatureMatches("other", body, `sha256=${hex}`), false);
});
