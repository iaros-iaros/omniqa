import { before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser } from "../src/context.ts";
import { launch } from "../src/launch.ts";
import { ensureChrome, evaluate, leftBy, openPage } from "./helpers.ts";

before(ensureChrome);

test("launches the pinned Chrome over the pipe, reports its version, evaluates in a page, and closes with its temporary profile", async () => {
  const browser = await launch();
  const reasons: string[] = [];
  browser.connection.ended = (why) => void reasons.push(why);
  try {
    assert.match(browser.version, /156\.0\.8078\.4$/);
    const page = await openPage(browser.connection);
    await page.navigate("data:text/html,<title>t</title><button>Add to cart</button>");
    assert.equal(await evaluate(page, "1 + 1"), 2);
    assert.equal(await evaluate(page, "document.title"), "t");
    await page.close();
    assert.ok(existsSync(browser.userDataDir));
    await browser.close();
    assert.ok(!existsSync(browser.userDataDir), "the temporary profile is removed");
    assert.equal(browser.connection.closed, true);
    // The third: the pipe closed and Chrome's exit was not seen within the second the connection waits for it (a busy machine).
    assert.match(reasons[0] ?? "", /^(closed|Chrome exited \(0\)|the browser connection closed)$/, "a clean exit carries no stderr");
  } finally {
    await browser.close();
  }
});

test("transport: port speaks the DevTools WebSocket through the runtime's own WebSocket", async () => {
  const browser = await launch({ transport: "port" });
  try {
    assert.match(browser.wsUrl ?? "", /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);
    assert.match((await browser.connection.send("Browser.getVersion")).product, /156\.0\.8078\.4$/);
  } finally {
    await browser.close();
  }
});

test("a browser that dies closes the connection with the exit, rejects what was pending, and close() still cleans up", async () => {
  const browser = await launch();
  const closed = new Promise<string>((resolve) => {
    browser.connection.ended = resolve;
  });
  process.kill(browser.pid, "SIGKILL");
  assert.match(await closed, /^Chrome exited \(SIGKILL\)/);
  await assert.rejects(browser.connection.send("Browser.getVersion"), /Chrome exited \(SIGKILL\)/);
  await browser.close();
  assert.ok(!existsSync(browser.userDataDir));
});

test("a run that ends without close() leaves neither its browser nor the profile made for it, however it ends: an exit, an uncaught exception, a signal, a kill, a signal while its script never yields; and no signal is taken from a host that listens for it", async () => {
  const start = `(await import(${JSON.stringify(new URL("../src/launch.ts", import.meta.url).href)})).launch()`;
  const nothing = { browser: false, profile: false };
  assert.deepEqual(await leftBy(start, "process.exit(0);"), { signal: null, said: "", ...nothing });
  assert.deepEqual(await leftBy(start, "setTimeout(() => { throw new Error('unexpected'); }, 0);"), { signal: null, said: "", ...nothing });
  assert.deepEqual(await leftBy(start, "setInterval(() => undefined, 1000);", "SIGTERM"), { signal: "SIGTERM", said: "", ...nothing }, "the signal ends the process as it always did");
  assert.deepEqual(await leftBy(start, "setInterval(() => undefined, 1000);", "SIGKILL"), { signal: "SIGKILL", said: "", ...nothing }, "a process killed outright can do nothing itself");
  assert.deepEqual(await leftBy(start, "setTimeout(() => { for (;;); }, 50);", "SIGINT"), { signal: "SIGINT", said: "", ...nothing }, "a script that never yields is still stopped by Ctrl-C");
  // omniqa serve waits for its jobs when it is told to stop: a job's browser is not taken from under it, whether the host
  // began to listen before the browser started (as serve does) or after, once or for good.
  const host = (how: "once" | "on") => `process.${how}('SIGTERM', async () => { await new Promise((resolve) => setTimeout(resolve, 300)); console.log(await globalThis.launched.connection.send('Browser.getVersion').then(() => 'answers', () => 'gone')); process.exit(0); });`;
  const keep = "globalThis.launched = browser; setInterval(() => undefined, 1000);";
  for (const how of ["once", "on"] as const) {
    assert.deepEqual(await leftBy(start, keep, "SIGTERM", host(how)), { signal: null, said: "answers", ...nothing }, `a host that listens ${how}, before the launch`);
    assert.deepEqual(await leftBy(start, `${keep} ${host(how)}`, "SIGTERM"), { signal: null, said: "answers", ...nothing }, `a host that listens ${how}, after the launch`);
  }
});

test("what a run left is removed until it is gone: a folder that cannot be removed yet is tried again for ten seconds, where one retry a second later gave it up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-left-"));
  writeFileSync(join(dir, "held"), "");
  // Nothing can be taken out of the folder: what a browser's own helpers do to it for a moment after the browser is killed, made to last.
  chmodSync(dir, 0o555);
  try {
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `(await import(${JSON.stringify(new URL("../src/launch.ts", import.meta.url).href)})).atProcessEnd(undefined, ${JSON.stringify(dir)}); setTimeout(() => process.exit(0), 100);`], { stdio: "ignore" });
    await new Promise((resolve) => holder.once("close", resolve));
    // Past the second try there was, a second after the first.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
  } finally {
    if (existsSync(dir)) chmodSync(dir, 0o755);
  }
  for (let i = 0; i < 100 && existsSync(dir); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(!existsSync(dir), "removed at the next try");
});

test("a test file that never closes its site still ends: one whose browser did not start left the site listening, and kept its file and the whole run for good", async () => {
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `await (await import(${JSON.stringify(new URL("./site.ts", import.meta.url).href)})).startSite();`], { stdio: "ignore" });
  const ended = await Promise.race([new Promise<boolean>((resolve) => holder.once("close", () => resolve(true))), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000))]);
  if (!ended) holder.kill("SIGKILL");
  assert.equal(ended, true, "the process ended with nothing left to do");
});

test("a given profile is kept and extra switches reach Chrome", async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), "omniqa-profile-"));
  const browser = await launch({ userDataDir, args: ["--user-agent=OmniQA-Test"] });
  try {
    const page = await openPage(browser.connection);
    assert.equal(await evaluate(page, "navigator.userAgent"), "OmniQA-Test");
  } finally {
    await browser.close();
  }
  assert.ok(existsSync(userDataDir), "a profile the caller named is theirs to remove");
});

test("an executable that does not start is a clear error", async () => {
  await assert.rejects(launch({ executablePath: "/nonexistent/chrome" }), /could not start \/nonexistent\/chrome: .*ENOENT/);
});

test("a browser that starts but never answers is killed after the timeout, with its stderr in the reason", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-stub-"));
  const stub = join(dir, "chrome");
  writeFileSync(stub, "#!/bin/sh\necho 'stub: pretending to start' >&2\nsleep 30\n", { mode: 0o755 });
  const started = Date.now();
  // Three seconds, not half of one: on a busy machine a shell took longer than that to start and print its line, and the reason came without it.
  await assert.rejects(launch({ executablePath: stub, timeout: 3_000 }), /did not answer Browser\.getVersion within 3000 ms: stub: pretending to start/);
  assert.ok(Date.now() - started < 10_000, "the stub was killed, not waited for");
});

test("a browser that answers its first command and then nothing is given up at the launch's timeout too, and is not left running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-stub-"));
  const stub = join(dir, "chrome");
  // The DevTools pipe: commands on descriptor 3, answers on 4, each ended by a zero byte. The stub answers one and sleeps.
  writeFileSync(stub, `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(__filename + ".pid", String(process.pid));\nfs.createReadStream(null, { fd: 3 }).once("data", (chunk) => fs.writeSync(4, JSON.stringify({ id: JSON.parse(String(chunk).split("\\0")[0]).id, result: { product: "Stub/1" } }) + "\\0"));\nsetInterval(() => undefined, 1000);\n`, { mode: 0o755 });
  await assert.rejects(launchBrowser({ executablePath: stub, timeout: 3_000 }), /Target\.setDiscoverTargets: Timeout 3000ms exceeded/);
  assert.throws(() => process.kill(Number(readFileSync(`${stub}.pid`, "utf8")), 0), /ESRCH/, "the stub is gone");
});

test("a browser that is gone holds none of this process's pipes, abandoned or closed, though a process it left behind keeps their other ends open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-stub-"));
  const stub = join(dir, "chrome");
  // The stub's child outlives it with the pipes it inherited, as a fork of Chrome that never became a browser does.
  writeFileSync(stub, "#!/bin/sh\nsleep 5 &\necho started >&2\nwait\n", { mode: 0o755 });
  const endings = { abandoned: "await proc.abandon();", closed: "await proc.end(async () => void process.kill(proc.pid));" };
  for (const [how, ending] of Object.entries(endings)) {
    // A process that starts the stub, sees it up, ends it and has nothing left to do: it ends at once where no pipe of the stub's holds it, and with the stub's child (five seconds) where one does.
    const script = `const { startBrowser, urlFromStderr } = await import(${JSON.stringify(new URL("../src/launch.ts", import.meta.url).href)}); const proc = await startBrowser(${JSON.stringify(stub)}, [], { name: "Stub", timeout: 500, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] }); await urlFromStderr(proc.stderr, /(started)/); ${ending}`;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
    const ended = await Promise.race([new Promise<number | null>((resolve) => holder.once("close", resolve)), new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 3_000))]);
    holder.kill("SIGKILL");
    assert.equal(ended, 0, `${how}: its pipes would keep this process from ending`);
  }
});
