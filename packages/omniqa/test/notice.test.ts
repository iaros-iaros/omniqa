import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPlan, writePlan } from "@omniqa/core";
import { createShop } from "../../../examples/shop/shop.js";
import { fakeModelServer, fakeProject, runCli, withMarkers, type FakeModelServer } from "./helpers.ts";

// A product that shows every new visitor a notice to answer before anything else (cookies, an age to confirm): the shop with one
// laid over each of its pages until its button is pressed. A member is shown none, answered or not, as a product does that takes
// a signed-in visitor's answer as given: a test that signs in or up before the notice never meets it, and never answers it.
const NOTICE = `<div id="notice" style="position:fixed;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,.8);color:#fff"><p>We use cookies. Are you 18 or older?</p><button onclick="document.cookie='agreed=1; path=/';document.getElementById('notice').remove()">Accept</button></div>`;
const COVERED = 'div "We use cookies\\. Are you 18 or older\\? Accept"';

/** The one page the notice lies over, where a product shows it there alone (its login page: a guest's other pages show none); none: over every page. */
let only: string | undefined;

function noticed(handle: (req: IncomingMessage, res: ServerResponse) => void): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const cookie = req.headers.cookie ?? "";
    if (!/\bagreed=1/.test(cookie) && !/\buser=/.test(cookie) && (only === undefined || req.url === only)) {
      const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
      res.end = ((chunk?: unknown, ...rest: unknown[]) => end(typeof chunk === "string" && /^<!doctype html/i.test(chunk) ? `${chunk}${NOTICE}` : chunk, ...rest)) as ServerResponse["end"];
    }
    handle(req, res);
  };
}

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const approve = { verdict: "approve", feedback: "", evidence: "fine" };
const planned = (title: string, mutating: boolean, preconditions: string) => ({ title, type: "e2e" as const, priority: "P0" as const, tier: "dev" as const, tags: [], mutating, preconditions, knowledge: ["crawl/home.md › Page"], routes: ["/"] });

let server: Server;
let url: string;
let models: FakeModelServer;
let project: string;

/** The steps of the newest `omniqa write` transcript, each tool call with its result or its error. */
const steps = async (): Promise<Record<string, unknown>[]> => {
  const runs = join(project, ".omniqa", "runs");
  const newest = (await readdir(runs)).filter((f) => f.endsWith("-write.jsonl")).toSorted().at(-1) as string;
  return (await readFile(join(runs, newest), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
};
const source = (): Promise<string> => readFile(join(project, "tests", "dev", "e2e", "shop.e2e.ts"), "utf8");

before(async () => {
  server = createServer(withMarkers(noticed(createShop().handle)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  models = await fakeModelServer();
  project = await fakeProject(url, models);
  await writeFile(join(project, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${url}, explore: true, replay: true }\naccounts:\n  free: { email: $OMNIQA_FREE_EMAIL, password: $OMNIQA_FREE_PASSWORD }\nroles: [member]\n`);
  await writeFile(join(project, ".env"), "OPENAI_API_KEY=fake\nOMNIQA_FREE_EMAIL=a@b.test\nOMNIQA_FREE_PASSWORD=pw\n");
  await mkdir(join(project, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(project, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${url}/\n- title: Shop\n\n### Elements\n\ne1 | button | Accept\ne2 | link | About\n`);
  await writePlan(join(project, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [planned("A member is told that they are signed in", false, "account free (member)"), planned("A new member is signed in after signing up", true, "a new account"), planned("A member signs in where the notice lies over the login page alone", false, "account free (member)")] }] }, { product: "Shop", date: "2026-10-22" }));
});
after(async () => {
  await models.close();
  server.close();
});

test("a test's sign-in stops at the notice a visitor answers first: the logIn fixture names what lies over the login form, and signs in once a step has answered it", async () => {
  await writeFile(join(project, "tests", "covered.e2e.ts"), `import { test, expect } from "omniqa/test";\n\ntest("covered: the login form is under the notice", async ({ page, logIn }) => {\n  await page.goto("/");\n  await expect(logIn("free")).rejects.toThrow(/^omniqa: could not log in as free: the login form is covered by ${COVERED}: a visitor answers that before signing in, so it is a step of the test before the login$/);\n  await page.getByRole("button", { name: "Accept" }).click();\n  await logIn("free");\n  await expect(page.getByText("Signed in")).toBeVisible();\n});\n`);
  const r = await runCli(["test", "tests/covered.e2e.ts"], project, { OPENAI_API_KEY: "invalid" });
  await rm(join(project, "tests", "covered.e2e.ts"));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 passed/);
});

test("the writer's session is refused a sign-in under the notice and signs in after the step that answers it: the test it writes answers the notice first, then logs in, and its first run replays with no model call", async () => {
  models.script("write-tests", [
    decide("open_session", { account: "free" }),
    decide("open_session", {}),
    decide("do", { intent: 'click "Accept"' }),
    decide("login", { account: "nope" }),
    decide("login", { account: "free" }),
    decide("assert", { claim: "the page says Signed in" }),
    decide("close", {}),
    decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Accept"' }, { kind: "login", value: "free" }, { kind: "assert", value: "the page says Signed in" }] }),
    done("written"),
  ]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-1"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  shop-1 round 1: writer 9 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\n/);
  const walked = (await steps()).filter((l) => l.kind === "step");
  assert.match(String(walked.find((l) => l.tool === "open_session")!.error), new RegExp(`^open_session failed: could not log in as free: the login form is covered by ${COVERED}: a visitor answers that before signing in, so it is a step of the test before the login \\(open the session without the account, answer it with a do step, then login in the session; where the page the session opens on shows none, it lies over the login page alone: open the session with path /login\\)$`));
  const logins = walked.filter((l) => l.tool === "login");
  assert.equal(logins[0]!.error, 'login failed: account "nope" is not in product.yaml');
  assert.match(String(logins[1]!.result), /^signed in as free\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.match(await source(), /test\("shop-1: A member is told that they are signed in", async \(\{ page, agent, logIn \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Accept\\""\);\n  await logIn\("free"\);\n  await agent\.assert\("the page says Signed in"\);\n\}\);\n/);
});

test("the writer's session is refused a sign-up under the notice, which a member is never shown again, and signs up after the step that answers it: the test answers the notice first, then signs up", async () => {
  models.script("write-tests", [
    decide("write_signup", { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" } }),
    decide("open_session", { signUp: true }),
    decide("open_session", {}),
    decide("do", { intent: 'click "Accept"' }),
    decide("sign_up", {}),
    decide("assert", { claim: "the page says Signed in" }),
    decide("close", {}),
    decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "do", value: 'click "Accept"' }, { kind: "signUp", value: "" }, { kind: "assert", value: "the page says Signed in" }] }),
    done("written"),
  ]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-2"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  shop-2 round 1: writer 9 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\n/);
  const walked = (await steps()).filter((l) => l.kind === "step");
  assert.match(String(walked.find((l) => l.tool === "open_session")!.error), new RegExp(`^open_session failed: the page is covered by ${COVERED}: a visitor answers that before signing up, so it is a step of the test before the sign-up \\(open the session without signUp, answer it with a do step, then sign up in the session\\)$`));
  assert.match(String(walked.find((l) => l.tool === "sign_up")!.result), /^signed a throwaway account up through POST \/api\/signup\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.match(await source(), /test\("shop-2: A new member is signed in after signing up", async \(\{ page, agent, signUp \}\) => \{\n  await page\.goto\("\/"\);\n  await agent\.do\("click \\"Accept\\""\);\n  await signUp\(\);\n  await agent\.assert\("the page says Signed in"\);\n\}\);\n/);
});

test("a notice that lies over the login page alone: a sign-in the writer's session is refused leaves the session on the page it was on and says where the notice is answered, and the test opens the login page, answers it there and logs in", async (t) => {
  only = "/login";
  t.after(() => (only = undefined));
  models.script("write-tests", [
    decide("open_session", {}),
    decide("login", { account: "free" }),
    decide("snapshot", {}),
    decide("close", {}),
    decide("open_session", { path: "/login" }),
    decide("do", { intent: 'click "Accept"' }),
    decide("login", { account: "free" }),
    decide("assert", { claim: "the page says Signed in" }),
    decide("close", {}),
    decide("write_test", { steps: [{ kind: "goto", value: "/login" }, { kind: "do", value: 'click "Accept"' }, { kind: "login", value: "free" }, { kind: "assert", value: "the page says Signed in" }] }),
    done("written"),
  ]);
  models.script("review-tests", [approve]);
  const r = await runCli(["write", "--case", "shop-3"], project);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  shop-3 round 1: writer 11 calls, session 3 calls → tests\/dev\/e2e\/shop\.e2e\.ts \(4 steps, 2 recorded\); first run passed \(0 model calls\); reviewer approve — fine\n/);
  const walked = (await steps()).filter((l) => l.kind === "step");
  const logins = walked.filter((l) => l.tool === "login");
  // The refused sign-in had opened the login page, which no step of the test leads to: a step recorded there would be one the test never reaches.
  assert.match(String(walked.find((l) => l.tool === "snapshot")!.result), /^Page: http:\/\/127\.0\.0\.1:\d+\/ — Shop\n/);
  assert.match(String(logins[0]!.error), new RegExp(`^login failed: could not log in as free: the login form is covered by ${COVERED}: a visitor answers that before signing in, so it is a step of the test before the login \\(the session is back on http://127\\.0\\.0\\.1:\\d+/: answer it there with a do step, then sign in; where that page shows none, it lies over the login page alone: close the session and open one with path /login\\)$`));
  assert.match(String(logins[1]!.result), /^signed in as free\nPage: http:\/\/127\.0\.0\.1:\d+\/ — Shop$/);
  assert.match(await source(), /test\("shop-3: A member signs in where the notice lies over the login page alone", async \(\{ page, agent, logIn \}\) => \{\n  await page\.goto\("\/login"\);\n  await agent\.do\("click \\"Accept\\""\);\n  await logIn\("free"\);\n  await agent\.assert\("the page says Signed in"\);\n\}\);\n/);
});
