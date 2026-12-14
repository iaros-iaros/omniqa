import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServe } from "../src/commands/serve.ts";
import { didNotRun, reportUrl, timesBetween, visualMessage } from "../src/visual-schedule.ts";

const at = (d: number, h: number, m: number, s = 0): Date => new Date(2026, 11, d, h, m, s);
const shown = (dates: Date[]): string[] => dates.map((d) => `${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`);

test("the times of a schedule that fall after one reading of the clock and at or before the next, across midnight and days", () => {
  assert.deepEqual(shown(timesBetween(["10:30"], at(7, 10, 29, 50), at(7, 10, 30, 5))), ["7 10:30"]);
  assert.deepEqual(shown(timesBetween(["10:30"], at(7, 10, 30), at(7, 10, 31))), [], "a time on the reading before is that reading's");
  assert.deepEqual(shown(timesBetween(["10:30"], at(7, 10, 29), at(7, 10, 30))), ["7 10:30"]);
  assert.deepEqual(shown(timesBetween(["09:00", "20:00"], at(7, 19, 0), at(9, 10, 0))), ["7 20:00", "8 9:00", "8 20:00", "9 9:00"], "a machine asleep for days");
  assert.deepEqual(shown(timesBetween(["00:00"], at(7, 23, 59, 50), at(8, 0, 0, 5))), ["8 0:00"], "across midnight");
  assert.deepEqual(timesBetween(["10:30"], at(7, 11, 0), at(7, 10, 0)), [], "a clock put back");
});

test("the message is the earlier tester's: its title, the four counts and the button to the report; a run that could not happen says why", () => {
  const results = ["PASS", "PASS", "FAIL", "SKIP", "NEW"].map((status) => ({ url: "", slug: "", status, reason: "" })) as Parameters<typeof visualMessage>[0]["results"];
  const url = "https://reports.example.com/staging/desktop/runs/2026-12-07T07-30-00-000Z/report.html";
  assert.deepEqual(visualMessage({ name: "desktop", results }, url), {
    text: "New Visual AI Test (DESKTOP): 1 failed, 2 passed, 1 skipped of 5",
    blocks: [
      { type: "header", text: { type: "plain_text", text: ":eyes:  New Visual AI Test (DESKTOP)  :eyes:", emoji: true } },
      { type: "divider" },
      { type: "section", fields: [{ type: "mrkdwn", text: "*Total*: 5" }, { type: "mrkdwn", text: "*Passed*: 2" }, { type: "mrkdwn", text: "*Failed*: 1" }, { type: "mrkdwn", text: "*Skipped*: 1" }] },
      { type: "divider" },
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "View Full Report 📄", emoji: true }, style: "primary", url }] },
    ],
  });
  assert.deepEqual(didNotRun("mobile", "the sitemap could not be read: HTTP 503"), { text: "Visual AI Test (MOBILE) did not run: the sitemap could not be read: HTTP 503" });
  assert.equal(reportUrl("http://127.0.0.1:8788/", ".omniqa/visual/staging%20eu/desktop/runs/2026-12-07T07-30-00-000Z/report.html"), "http://127.0.0.1:8788/staging%2520eu/desktop/runs/2026-12-07T07-30-00-000Z/report.html", "a folder's name as it is on disk, encoded once more");
});

// A site of one page and no sitemap; a Slack webhook that keeps what it is sent.
let site: Server;
let siteUrl: string;
let slack: Server;
let slackUrl: string;
const sent: { text: string; blocks?: { elements?: { url: string }[] }[] }[] = [];
before(async () => {
  site = createServer((req, res) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/") return void res.writeHead(404).end("not found");
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0}</style><div style="height:700px;background:#36c"></div>');
  });
  slack = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      sent.push(JSON.parse(body) as (typeof sent)[number]);
      res.end("ok");
    });
  });
  for (const server of [site, slack]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  slackUrl = `http://127.0.0.1:${(slack.address() as AddressInfo).port}/services/T/B/x`;
});
after(() => {
  site?.close();
  slack?.close();
});

async function project(pages: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-visual-schedule-"));
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, "package.json"), '{ "name": "shop-tests", "private": true, "type": "module" }\n');
  await writeFile(join(dir, "omniqa.config.ts"), `export default { models: { default: { provider: "openai-compatible", model: "fake", baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "FAKE_MODEL_KEY" } }, projects: [{ name: "desktop", viewport: { width: 800, height: 600 } }, { name: "wide", viewport: { width: 1200, height: 800 } }, { name: "ios", platform: "ios", app: "com.example.shop" }], scope: { visual: true } };\n`);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: "${siteUrl}" }\n`);
  await writeFile(join(dir, ".omniqa", "visual-pages.yaml"), pages);
  return dir;
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`waited a minute for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const PASSWORD = "a long password, sixteen+";
/** The zone of this machine's clock, which a schedule without timezone: keeps. */
const ZONE = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
const start = (dir: string, env: NodeJS.ProcessEnv = {}) => startServe({ cwd: dir, host: "127.0.0.1", port: 0, reportPort: 0, workers: 1, env, log: () => undefined });
const basic = (password: string): string => `Basic ${Buffer.from(`me:${password}`).toString("base64")}`;

test("serve checks each project's pages at its time, one run at a time, and posts the earlier tester's message with a button to the report, which asks for the password at a public address; a time slept through is skipped", { timeout: 120_000 }, async () => {
  const dir = await project("sitemap: false\npages: [/]\nschedule:\n  desktop: [10:30]\n  wide: [10:30]\n");
  let clock = new Date(2026, 11, 7, 10, 29, 50);
  const lines: string[] = [];
  sent.length = 0;
  const env = { FAKE_MODEL_KEY: "fake", SLACK_WEBHOOK_URL: slackUrl, OMNIQA_REPORT_URL: "https://reports.example.com", OMNIQA_REPORT_PASSWORD: PASSWORD };
  const serve = await startServe({ cwd: dir, host: "127.0.0.1", port: 0, reportPort: 0, workers: 1, env, log: (line) => lines.push(line), now: () => clock, tickMs: 20 });
  try {
    assert.equal(serve.url, undefined, "no changelog: no webhook port is opened");
    assert.deepEqual(serve.lines, [`visual tests at 10:30 (desktop), 10:30 (wide) on staging, ${ZONE} time; reports on https://reports.example.com/`]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(lines.length, 0, "nothing runs before its time");
    clock = new Date(2026, 11, 7, 10, 30, 5);
    await until(() => sent.length === 2, "both runs' messages");
    assert.deepEqual(sent.map((m) => m.text), ["New Visual AI Test (DESKTOP): 0 failed, 0 passed, 0 skipped of 1", "New Visual AI Test (WIDE): 0 failed, 0 passed, 0 skipped of 1"], "a first run takes the baselines: new pages count in the total alone");
    assert.ok(lines.indexOf("visual wide: the 10:30 run starts") > lines.indexOf("visual desktop: message sent"), `one run at a time: ${lines.join("\n")}`);
    const link = sent[0]?.blocks?.[4]?.elements?.[0]?.url ?? "";
    assert.match(link, /^https:\/\/reports\.example\.com\/staging\/desktop\/runs\/[\dT-]+Z\/report\.html$/);
    const local = `${serve.reports}${link.slice("https://reports.example.com/".length)}`;
    assert.equal((await fetch(local)).status, 401, "the report asks for its password");
    const page = await fetch(local, { headers: { authorization: basic(PASSWORD) } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<h1>Visual test report <span class="dev">Desktop<\/span><\/h1>/);
    // Asleep from before the next day's 10:30 until two minutes past it: that time is skipped, and nothing more is posted.
    clock = new Date(2026, 11, 8, 10, 32, 0);
    await until(() => lines.includes("visual wide: the 10:30 run is skipped: this machine was asleep then"), "the skipped times");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(sent.length, 2);
    assert.ok(lines.includes("visual desktop: the 10:30 run is skipped: this machine was asleep then"));
  } finally {
    await serve.close();
  }
});

test("a scheduled run that could not happen posts why instead of the counts; the reports stay on this machine without an address", { timeout: 120_000 }, async () => {
  const dir = await project("sitemap: true\nschedule:\n  desktop: 10:30\n");
  let clock = new Date(2026, 11, 7, 10, 29, 59);
  sent.length = 0;
  const serve = await startServe({ cwd: dir, host: "127.0.0.1", port: 0, reportPort: 0, workers: 1, env: { FAKE_MODEL_KEY: "fake", SLACK_WEBHOOK_URL: slackUrl }, log: () => undefined, now: () => clock, tickMs: 20 });
  try {
    assert.deepEqual(serve.lines, [`visual tests at 10:30 (desktop) on staging, ${ZONE} time; reports on ${serve.reports}`, "the reports open on this machine only: OMNIQA_REPORT_URL and OMNIQA_REPORT_PASSWORD in .env open them elsewhere"]);
    clock = new Date(2026, 11, 7, 10, 30, 1);
    await until(() => sent.length > 0, "the message");
    assert.match(sent[0]?.text ?? "", /^Visual AI Test \(DESKTOP\) did not run: could not read http:\/\/127\.0\.0\.1:\d+\/sitemap\.xml: HTTP 404/);
  } finally {
    await serve.close();
  }
});

test("the schedule keeps the time zone of the pages file on a machine of another: serve takes that clock and says so", { timeout: 120_000 }, async () => {
  const dir = await project("sitemap: false\npages: [/]\nschedule:\n  desktop: [10:30]\ntimezone: Asia/Kathmandu\n");
  const machineTz = process.env.TZ;
  // 04:44:50 UTC is 10:29:50 in Kathmandu (UTC+5:45, all year).
  let clock = new Date(Date.UTC(2026, 11, 7, 4, 44, 50));
  const lines: string[] = [];
  const serve = await startServe({ cwd: dir, host: "127.0.0.1", port: 0, reportPort: 0, workers: 1, env: { FAKE_MODEL_KEY: "fake" }, log: (line) => lines.push(line), now: () => clock, tickMs: 20 });
  try {
    assert.equal(process.env.TZ, "Asia/Kathmandu", "the process runs on the file's clock, as the browser it starts does");
    assert.equal(serve.lines[0], `visual tests at 10:30 (desktop) on staging, Asia/Kathmandu time; reports on ${serve.reports}`);
    clock = new Date(Date.UTC(2026, 11, 7, 4, 45, 5));
    await until(() => lines.includes("visual desktop: the 10:30 run starts"), "the 10:30 run on Kathmandu's clock");
  } finally {
    await serve.close();
    if (machineTz === undefined) delete process.env.TZ;
    else process.env.TZ = machineTz;
  }
});

/** A listen that was refused for its address. Bun says EADDRINUSE of every address it cannot have. */
const refused = (err: NodeJS.ErrnoException): boolean => err.code === "EADDRNOTAVAIL" || err.code === "EADDRINUSE";

test("--report-host is where the reports bind, with a password or without, as a container's 0.0.0.0; they still answer a page asked at 127.0.0.1 alone", async () => {
  const dir = await project("schedule:\n  desktop: [10:30]\n");
  const serve = (reportHost: string, env: NodeJS.ProcessEnv = {}) => startServe({ cwd: dir, host: "127.0.0.1", port: 0, reportPort: 0, reportHost, workers: 1, env, log: () => undefined });
  // An address of no interface here, so listen refuses it: the reports tried to bind there.
  await assert.rejects(serve("203.0.113.7"), refused);
  await assert.rejects(serve("203.0.113.7", { OMNIQA_REPORT_PASSWORD: PASSWORD }), refused, "over serve's --host where a password is set");
  const open = await serve("0.0.0.0");
  try {
    const port = new URL(open.reports ?? "").port;
    assert.equal(open.reports, `http://127.0.0.1:${port}/`, "the address of the links: the reports are opened on this machine");
    // fetch sends the host it connects to whatever the headers say; a request of node:http sends the one it is given.
    const status = (host: string): Promise<number | undefined> => new Promise((resolve, reject) => get({ host: "127.0.0.1", port, path: "/", headers: { host } }, (res) => (res.resume(), resolve(res.statusCode))).on("error", reject));
    assert.deepEqual([await status(`127.0.0.1:${port}`), await status(`reports.example.com:${port}`)], [404, 403]);
  } finally {
    await open.close();
  }
});

test("serve refuses a schedule of a project it cannot run, and an address for the reports without its password or https; with visual tests off a schedule is not served", async () => {
  await assert.rejects(start(await project("schedule:\n  phone: [10:30]\n")), { message: '.omniqa/visual-pages.yaml: schedule names project "phone", which omniqa.config.ts does not have (desktop, wide, ios)' });
  await assert.rejects(start(await project("schedule:\n  ios: [10:30]\n")), { message: ".omniqa/visual-pages.yaml: schedule names project ios, which takes no visual tests: visual tests capture web pages, not a native app" });
  const dir = await project("schedule:\n  desktop: [10:30]\n");
  await assert.rejects(start(dir, { OMNIQA_REPORT_URL: "https://reports.example.com" }), { message: "OMNIQA_REPORT_URL needs OMNIQA_REPORT_PASSWORD: Accept rewrites baselines, so reports others can open ask for a password" });
  await assert.rejects(start(dir, { OMNIQA_REPORT_URL: "http://reports.example.com", OMNIQA_REPORT_PASSWORD: PASSWORD }), { message: "OMNIQA_REPORT_URL must be an https address: the reports' password crosses the internet on it" });
  await assert.rejects(start(dir, { OMNIQA_REPORT_PASSWORD: "sixteen minus 1" }), { message: "OMNIQA_REPORT_PASSWORD must be 16 characters or more: openssl rand -base64 18 makes one" });
  const config = join(dir, "omniqa.config.ts");
  await writeFile(config, (await readFile(config, "utf8")).replace("scope: { visual: true }", "scope: { visual: false }"));
  await assert.rejects(start(dir), /^Error: nothing to serve: /);
});
