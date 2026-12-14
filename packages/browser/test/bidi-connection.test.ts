import { test } from "node:test";
import assert from "node:assert/strict";
import { answerWithin, ProtocolError, type Transport } from "../src/connection.ts";
import { BidiConnection } from "../src/bidi/connection.ts";

/** A transport the test drives by hand: what the connection sent, and messages the "browser" answers with. */
function fake(): { transport: Transport; sent: Record<string, unknown>[]; receive(message: Record<string, unknown>): void; drop(): void } {
  const sent: Record<string, unknown>[] = [];
  const transport: Transport = { send: (text) => void sent.push(JSON.parse(text) as Record<string, unknown>), close: () => transport.ended?.() };
  return { transport, sent, receive: (m) => transport.receive?.(JSON.stringify(m)), drop: () => transport.ended?.() };
}

test("commands are numbered and answered by id; a BiDi error rejects with the method, the error code and the message", async () => {
  const f = fake();
  const c = new BidiConnection(f.transport);
  const session = c.send("session.new", { capabilities: {} });
  const tab = c.send("browsingContext.create", { type: "tab" });
  assert.deepEqual(f.sent, [{ id: 1, method: "session.new", params: { capabilities: {} } }, { id: 2, method: "browsingContext.create", params: { type: "tab" } }]);
  f.receive({ id: 2, type: "success", result: { context: "C" } });
  f.receive({ id: 1, type: "error", error: "session not created", message: "no more sessions" });
  assert.deepEqual(await tab, { context: "C" });
  await assert.rejects(session, (err: unknown) => err instanceof ProtocolError && err.method === "session.new" && err.message === "session.new: session not created: no more sessions");
});

test("events reach the handlers of their method; off stops a handler; an answer to nobody is ignored", () => {
  const f = fake();
  const c = new BidiConnection(f.transport);
  const seen: string[] = [];
  const off = c.on("browsingContext.load", (p: { context: string }) => seen.push(`load ${p.context}`));
  c.on("log.entryAdded", (p: { text: string }) => seen.push(`log ${p.text}`));
  f.receive({ type: "event", method: "browsingContext.load", params: { context: "A" } });
  f.receive({ type: "event", method: "log.entryAdded", params: { text: "hi" } });
  f.receive({ type: "event", method: "network.beforeRequestSent", params: {} });
  f.receive({ id: 99, type: "success", result: {} });
  off();
  f.receive({ type: "event", method: "browsingContext.load", params: { context: "B" } });
  assert.deepEqual(seen, ["load A", "log hi"]);
});

test("the transport's end rejects every pending command and ends the connection once; a handler that throws ends it naming the event", async () => {
  const f = fake();
  const c = new BidiConnection(f.transport);
  const reasons: string[] = [];
  c.ended = (reason) => reasons.push(reason);
  const pending = c.send("browsingContext.navigate", { context: "A", url: "about:blank" });
  f.drop();
  await assert.rejects(pending, /browsingContext.navigate: the browser connection closed/);
  assert.equal(c.closed, true);
  await assert.rejects(c.send("session.end"), /the browser connection closed/);
  f.drop();
  assert.deepEqual(reasons, ["the browser connection closed"]);
  const g = fake();
  const d = new BidiConnection(g.transport);
  const ended: string[] = [];
  d.ended = (reason) => ended.push(reason);
  d.on("browsingContext.load", () => {
    throw new Error("boom");
  });
  g.receive({ type: "event", method: "browsingContext.load", params: {} });
  assert.deepEqual(ended, ["a browsingContext.load handler threw: boom"]);
  d.close();
});

test("the limit on this process's commands is Firefox's too: a command that got no answer in time is given up", async () => {
  const f = fake();
  const c = new BidiConnection(f.transport);
  answerWithin(50);
  try {
    await assert.rejects(c.send("script.evaluate", { expression: "for (;;) {}" }), (err: unknown) => err instanceof ProtocolError && err.message === "script.evaluate: no answer within 50 ms: the page's script is busy, or something of the browser's own holds the page");
  } finally {
    answerWithin(0);
  }
});
