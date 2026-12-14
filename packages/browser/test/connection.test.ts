import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { answerLimitFrom, answerWithin, Connection, PipeTransport, ProtocolError, WebSocketTransport, type Transport } from "../src/connection.ts";

/** A transport the test drives by hand: what the connection sent, and messages the "browser" answers with. */
function fake(): { transport: Transport; sent: Record<string, unknown>[]; receive(message: Record<string, unknown>): void; drop(): void } {
  const sent: Record<string, unknown>[] = [];
  const transport: Transport = { send: (text) => void sent.push(JSON.parse(text) as Record<string, unknown>), close: () => transport.ended?.() };
  return { transport, sent, receive: (m) => transport.receive?.(JSON.stringify(m)), drop: () => transport.ended?.() };
}

test("commands are numbered and answered by id; a protocol error rejects with the method, code and message", async () => {
  const f = fake();
  const c = new Connection(f.transport);
  const version = c.send("Browser.getVersion");
  const target = c.send("Target.createTarget", { url: "about:blank" }, "S1");
  assert.deepEqual(f.sent, [{ id: 1, method: "Browser.getVersion", params: {} }, { id: 2, method: "Target.createTarget", params: { url: "about:blank" }, sessionId: "S1" }]);
  f.receive({ id: 2, sessionId: "S1", result: { targetId: "T" } });
  f.receive({ id: 1, error: { code: -32601, message: "'Browser.getVersion' wasn't found" } });
  assert.deepEqual(await target, { targetId: "T" });
  await assert.rejects(version, (err: unknown) => err instanceof ProtocolError && err.method === "Browser.getVersion" && err.code === -32601 && err.message === "Browser.getVersion: 'Browser.getVersion' wasn't found");
});

test("events reach the handlers of their session and the browser-level ones; off stops a handler", () => {
  const f = fake();
  const c = new Connection(f.transport);
  const seen: string[] = [];
  const off = c.on("Page.loadEventFired", (p) => seen.push(`S1 load ${p.timestamp}`), "S1");
  c.session("S2").on("Page.loadEventFired", (p) => seen.push(`S2 load ${p.timestamp}`));
  c.on("Target.attachedToTarget", (p) => seen.push(`attached ${p.sessionId}`));
  f.receive({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "S1" });
  f.receive({ method: "Page.loadEventFired", params: { timestamp: 2 }, sessionId: "S2" });
  f.receive({ method: "Page.loadEventFired", params: { timestamp: 3 } });
  f.receive({ method: "Target.attachedToTarget", params: { sessionId: "S3", targetInfo: {}, waitingForDebugger: false } });
  off();
  f.receive({ method: "Page.loadEventFired", params: { timestamp: 4 }, sessionId: "S1" });
  assert.deepEqual(seen, ["S1 load 1", "S2 load 2", "attached S3"]);
});

test("closing rejects every pending command with the reason, refuses new ones, and tells ended once", async () => {
  const f = fake();
  const c = new Connection(f.transport);
  const reasons: string[] = [];
  c.ended = (why) => reasons.push(why);
  const a = c.send("Browser.getVersion");
  const b = c.session("S1").send("Page.enable");
  f.drop();
  await assert.rejects(a, /Browser\.getVersion: the browser connection closed/);
  await assert.rejects(b, /Page\.enable: the browser connection closed/);
  await assert.rejects(c.send("Browser.getVersion"), /the browser connection closed/);
  c.close("twice");
  assert.deepEqual(reasons, ["the browser connection closed"]);
  assert.equal(c.closed, true);
});

test("a handler that throws ends the connection naming the event instead of the process", () => {
  const f = fake();
  const c = new Connection(f.transport);
  let reason = "";
  c.ended = (why) => {
    reason = why;
  };
  c.on("Page.loadEventFired", () => {
    throw new Error("boom");
  });
  f.receive({ method: "Page.loadEventFired", params: { timestamp: 1 } });
  assert.equal(reason, "a Page.loadEventFired handler threw: boom");
  assert.equal(c.closed, true);
});

test("PipeTransport frames messages with \\0, whatever the chunk boundaries, and reports the pipe's end", async () => {
  const toChrome = new PassThrough();
  const fromChrome = new PassThrough();
  const transport = new PipeTransport(toChrome, fromChrome);
  const got: string[] = [];
  let closed = false;
  transport.receive = (text) => got.push(text);
  transport.ended = () => {
    closed = true;
  };
  transport.send('{"id":1}');
  assert.equal(String(toChrome.read()), '{"id":1}\0');
  fromChrome.write('{"id":1,"result":{}}\0{"method":"A","par');
  fromChrome.write('ams":{"ü":1}}\0');
  fromChrome.write("{");
  fromChrome.write('"method":"B"}\0');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(got, ['{"id":1,"result":{}}', '{"method":"A","params":{"ü":1}}', '{"method":"B"}']);
  fromChrome.end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, true);
});

test("a session whose target crashed has its pending commands rejected and later ones refused; other sessions go on", async () => {
  const f = fake();
  const c = new Connection(f.transport);
  const dead = c.session("S1").send("Runtime.evaluate", { expression: "1" });
  const alive = c.session("S2").send("Runtime.evaluate", { expression: "1" });
  c.failSession("S1", "Target crashed");
  await assert.rejects(dead, /Runtime\.evaluate: Target crashed/);
  await assert.rejects(c.session("S1").send("Page.enable"), /Page\.enable: Target crashed/);
  f.receive({ id: 2, sessionId: "S2", result: { result: { type: "number", value: 1 } } });
  assert.equal((await alive).result.value, 1);
});

test("a limit on this process's commands gives one up that got no answer in time and says what it may be; a late answer is nobody's, and without a limit a command waits as it did", async () => {
  const f = fake();
  const c = new Connection(f.transport);
  answerWithin(50);
  try {
    await assert.rejects(c.send("Runtime.evaluate", { expression: "for (;;) {}" }, "S1"), (err: unknown) => err instanceof ProtocolError && err.message === "Runtime.evaluate: no answer within 50 ms: the page's script is busy, or something of the browser's own holds the page");
    f.receive({ id: 1, sessionId: "S1", result: {} });
    const quick = c.send("Browser.getVersion");
    f.receive({ id: 2, result: { product: "x" } });
    assert.deepEqual(await quick, { product: "x" });
  } finally {
    answerWithin(0);
  }
  const patient = c.send("Browser.getVersion");
  assert.equal(await Promise.race([patient.then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 150))]), "waiting");
  f.receive({ id: 3, result: { product: "y" } });
  assert.deepEqual(await patient, { product: "y" });
});

test("the limit as a variable gives it: a whole number of milliseconds, the default for one that is unset, empty or no number, and never more than a timer can hold", async () => {
  assert.deepEqual(["60000", "0", " 1500 ", "0.4", "2500.6"].map((value) => answerLimitFrom(value, 120_000)), [60_000, 0, 1_500, 1, 2_501]);
  assert.deepEqual([undefined, "", "  ", "soon", "-5", "NaN"].map((value) => answerLimitFrom(value, 120_000)), [120_000, 120_000, 120_000, 120_000, 120_000, 120_000]);
  assert.equal(answerLimitFrom("2147483648", 120_000), 2 ** 31 - 1, "a timer of more fires at once: every command would be given up after a millisecond");
  // The same bound where the limit is set: a command is not given up at once.
  const f = fake();
  const c = new Connection(f.transport);
  answerWithin(2 ** 40);
  try {
    const patient = c.send("Browser.getVersion");
    assert.equal(await Promise.race([patient.then(() => "answered", () => "given up"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 100))]), "waiting");
    f.receive({ id: 1, result: {} });
    await patient;
  } finally {
    answerWithin(0);
  }
});

test("a socket that never opens is given up at its deadline: a browser that printed its address and then says nothing", async () => {
  const held = new Set<Socket>();
  const silent = createServer((socket) => void held.add(socket));
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const url = `ws://127.0.0.1:${(silent.address() as { port: number }).port}`;
  try {
    const started = Date.now();
    await assert.rejects(WebSocketTransport.connect(url, 300), new RegExp(`^Error: ${url} did not open within 300 ms$`));
    assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`);
  } finally {
    for (const socket of held) socket.destroy();
    silent.close();
  }
});
