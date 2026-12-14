import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePng } from "@omniqa/web";
import { latestReports, visualServer } from "../src/commands/visual.ts";
import { runStamp, visualDir, type VisualRunFile } from "../src/visual.ts";
import { TOKEN_PLACEHOLDER } from "../src/visual-report.ts";

const png = (shade: number): Buffer => encodePng({ width: 2, height: 2, channels: 4, data: new Uint8Array(16).fill(shade) });

/** A project with two runs of desktop on staging; the later one's products page failed. */
async function project(): Promise<{ cwd: string; dir: string; run: string; at: Date }> {
  const cwd = await mkdtemp(join(tmpdir(), "omniqa-visual-report-"));
  const dir = visualDir(cwd, "staging", "desktop");
  const at = new Date(Date.now() - 3600_000);
  const older = runStamp(new Date(at.getTime() - 3600_000));
  const run = runStamp(at);
  for (const stamp of [older, run]) {
    await mkdir(join(dir, "runs", stamp), { recursive: true });
    const file: VisualRunFile = { project: "desktop", environment: "staging", at: at.toISOString(), primaryLang: "en", results: [{ url: "https://shop.example.com/products", slug: "products", status: "FAIL", reason: "Visual change detected in 1 region(s) — see highlighted region(s)." }, { url: "https://shop.example.com/", slug: "shop.example.com", status: "PASS", reason: "Exact Pixel Match" }] };
    await writeFile(join(dir, "runs", stamp, "results.json"), JSON.stringify(file));
    await writeFile(join(dir, "runs", stamp, "report.html"), `<script>var TOKEN = ${JSON.stringify(TOKEN_PLACEHOLDER)};</script>${stamp}`);
    await writeFile(join(dir, "runs", stamp, "products.png"), png(200));
  }
  await mkdir(join(dir, "baseline"));
  await writeFile(join(dir, "baseline", "products.png"), png(10));
  const before = new Date(at.getTime() - 7200_000);
  await utimes(join(dir, "baseline", "products.png"), before, before);
  return { cwd, dir, run, at };
}

/** A GET as a browser would send it, the Host header and the Authorization as given. */
const basic = (user: string, password: string): string => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const get = (url: string, host?: string, authorization?: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({ host: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, headers: { ...(host === undefined ? {} : { host }), ...(authorization === undefined ? {} : { authorization }) } }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });

test("the latest run of each project is the one its report opens", async () => {
  const { cwd, run } = await project();
  await mkdir(join(visualDir(cwd, "staging", "phone"), "runs", "2026-01-01T00-00-00-000Z"), { recursive: true });
  assert.deepEqual(latestReports(cwd), [{ environment: "staging", project: "desktop", run }], "a run without its report is none");
  assert.deepEqual(latestReports(cwd, { projects: ["phone"] }), []);
  assert.deepEqual(latestReports(cwd, { env: "production" }), []);
});

test("the server gives a report its token and a baseline its time; Accept makes the run's capture the baseline, with the token only", async () => {
  const { cwd, dir, run, at } = await project();
  const server = await visualServer(cwd, { token: "t0k3n" });
  try {
    const base = `${server.url}staging/desktop/runs/${run}/`;
    const report = await get(`${base}report.html`);
    assert.equal(report.status, 200);
    assert.ok(report.body.includes('var TOKEN = "t0k3n"') && !report.body.includes(TOKEN_PLACEHOLDER), report.body);
    assert.equal((await get(`${base}report.html`, "evil.example:80")).status, 403, "a name that only resolves to this machine reads nothing");
    const accept = (query: string) => get(`${base}accept?${query}&reportTs=${at.getTime()}`);
    assert.deepEqual(await accept("slug=products&token=nope").then((r) => r.status), 403);
    assert.deepEqual(await accept("slug=shop.example.com&token=t0k3n").then((r) => [r.status, JSON.parse(r.body).message]), [400, "Invalid or missing slug"], "only a failed page of the run");
    const done = await accept("slug=products&token=t0k3n");
    assert.deepEqual([done.status, JSON.parse(done.body)], [200, { status: "success", slug: "products", message: "Baseline updated" }]);
    assert.ok((await readFile(join(dir, "baseline", "products.png"))).equals(png(200)), "the run's capture is the baseline");
    const head = await new Promise<string>((resolve) => request(`${server.url}staging/desktop/baseline/products.png`, { method: "HEAD" }, (res) => resolve(res.headers["last-modified"] ?? "")).end());
    assert.ok(Date.parse(head) > at.getTime(), "a baseline newer than the report: the report marks its row accepted");
  } finally {
    await server.close();
  }
});

test("Accept refuses a page a later run captured again, a run older than a week, a capture that is no PNG and a path out of the folder", async () => {
  const { cwd, dir, run } = await project();
  const server = await visualServer(cwd, { token: "t" });
  try {
    const accept = async (stamp = run) => {
      const r = await get(`${server.url}staging/desktop/runs/${stamp}/accept?slug=products&token=t`);
      return [r.status, (JSON.parse(r.body) as { message: string }).message];
    };
    await writeFile(join(dir, "runs", run, "products.png"), "{}");
    assert.deepEqual(await accept(), [409, "Current capture for products is not a valid PNG (failed capture payload) — refusing to make it the baseline."]);
    await rm(join(dir, "runs", run, "products.png"));
    assert.match(String((await accept())[1]), /^The page was re-captured by a later run, AFTER this report was generated/);
    await rm(join(dir, "runs", run), { recursive: true });
    assert.deepEqual(await accept(), [409, "No current capture for products — runs are kept 7 days. Re-run the tests and accept from the fresh report."]);
    assert.ok((await readFile(join(dir, "baseline", "products.png"))).equals(png(10)), "the baseline as it was");
    await writeFile(join(cwd, ".env"), "SHOP_PASSWORD=secret\n");
    assert.equal((await get(`${server.url}staging/..%2F..%2F..%2F.env`)).status, 404, "nothing outside .omniqa/visual");
  } finally {
    await server.close();
  }
});

test("with a password every request must bring it, under any user name and whatever name the server is reached by; Accept still needs the page's token", async () => {
  const { cwd, dir, run, at } = await project();
  const server = await visualServer(cwd, { token: "t0k3n", password: "a long password, sixteen+" });
  const right = basic("anyone", "a long password, sixteen+");
  try {
    const page = `${server.url}staging/desktop/runs/${run}/report.html`;
    const asked = await get(page);
    assert.deepEqual([asked.status, asked.headers["www-authenticate"]], [401, 'Basic realm="omniqa visual reports", charset="UTF-8"'], "the browser's own password box");
    for (const wrong of [basic("anyone", "a long password, sixteen"), "Bearer a long password, sixteen+", "Basic !!", basic("a long password, sixteen+", "")]) assert.equal((await get(page, undefined, wrong)).status, 401, wrong);
    const through = await get(page, "reports.example.com", right);
    assert.equal(through.status, 200, "a tunnel or a proxy sends its own name: the password keeps others out, not the name");
    assert.ok(through.body.includes('var TOKEN = "t0k3n"'));
    const accept = (token: string, authorization?: string) => get(`${server.url}staging/desktop/runs/${run}/accept?slug=products&token=${token}&reportTs=${at.getTime()}`, "reports.example.com", authorization);
    assert.equal((await accept("t0k3n")).status, 401, "the token alone does not accept");
    assert.equal((await accept("nope", right)).status, 403, "nor does the password alone");
    assert.equal((await accept("t0k3n", right)).status, 200);
    assert.ok((await readFile(join(dir, "baseline", "products.png"))).equals(png(200)));
  } finally {
    await server.close();
  }
});
