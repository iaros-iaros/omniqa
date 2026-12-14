import { test } from "node:test";
import assert from "node:assert/strict";
import { postMessage, postText } from "../src/notify.ts";
import { stubFetch, text } from "./fetch-stub.ts";

test("postText posts { text } as JSON and answers undefined on 2xx", async () => {
  const { fetchImpl, calls } = stubFetch({ "POST https://hooks.example/T/B/x": () => text("ok") });
  assert.equal(await postText("https://hooks.example/T/B/x", "omniqa: 1 of 3 tests failed", fetchImpl), undefined);
  assert.deepEqual([calls[0]?.headers["content-type"], calls[0]?.body], ["application/json", JSON.stringify({ text: "omniqa: 1 of 3 tests failed" })]);
});

test("postText turns a bad status or a network error into one line and never throws", async () => {
  const { fetchImpl } = stubFetch({ "POST https://hooks.example/gone": () => text("no_service", 404) });
  assert.equal(await postText("https://hooks.example/gone", "x", fetchImpl), "the webhook answered HTTP 404");
  const failing = (async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: new Error("getaddrinfo ENOTFOUND hooks.example\nmore") });
  }) as unknown as typeof fetch;
  assert.equal(await postText("https://hooks.example/x", "x", failing), "the webhook was not reached: getaddrinfo ENOTFOUND hooks.example");
  const plain = (async () => {
    throw new Error("boom");
  }) as unknown as typeof fetch;
  assert.equal(await postText("https://hooks.example/x", "x", plain), "the webhook was not reached: boom");
});

test("postMessage posts a message with Slack's blocks as it is given", async () => {
  const { fetchImpl, calls } = stubFetch({ "POST https://hooks.example/T/B/x": () => text("ok") });
  const message = { text: "New Visual AI Test (DESKTOP): 1 failed", blocks: [{ type: "divider" }] };
  assert.equal(await postMessage("https://hooks.example/T/B/x", message, fetchImpl), undefined);
  assert.deepEqual([calls[0]?.headers["content-type"], calls[0]?.body], ["application/json", JSON.stringify(message)]);
});
