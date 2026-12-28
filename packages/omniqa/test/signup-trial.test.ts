import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPlan, writePlan } from "@omniqa/core";
import { createShop } from "../../../examples/shop/shop.js";
import { fakeModelServer, fakeProject, runCli, withMarkers, type FakeModelServer } from "./helpers.ts";

// A product whose API takes a sign-up from its own pages alone: a request that names no Origin is refused, as a product that
// guards its forms against other sites does. A browser's fetch names it, a plain request client does not.
function guarded(handle: (req: IncomingMessage, res: ServerResponse) => void): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    if (req.method === "POST" && req.url === "/api/signup" && req.headers.origin === undefined) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end('{"error":"Invalid origin","data":[]}');
      return;
    }
    handle(req, res);
  };
}

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });

let server: Server;
let url: string;
let models: FakeModelServer;
let project: string;

before(async () => {
  server = createServer(withMarkers(guarded(createShop().handle)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  models = await fakeModelServer();
  project = await fakeProject(url, models);
  // The environment's API requests go out by OmniQA's own client (`request`, a dev environment's default).
  await writeFile(join(project, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${url}, explore: true, replay: true, api: { mode: request } }\naccounts: {}\nroles: [member]\n`);
  await mkdir(join(project, ".omniqa", "knowledge", "crawl"), { recursive: true });
  await writeFile(join(project, ".omniqa", "knowledge", "crawl", "home.md"), `# / — Shop\n<!-- knowledge: no-repo 2026-10-22T00:00:00.000Z -->\n\n### Page\n\n- route: /\n- url: ${url}/\n- title: Shop\n\n### Elements\n\ne1 | link | About\n`);
  await writePlan(join(project, "tests", "plan.md"), buildPlan({ suites: [{ slug: "shop", title: "Shop", cases: [{ title: "A new member is signed in after signing up", type: "e2e", priority: "P0", tier: "dev", tags: [], mutating: true, preconditions: "a new account", knowledge: ["crawl/home.md › Page"], routes: ["/"] }] }] }, { product: "Shop", date: "2026-10-22" }));
});
after(async () => {
  await models.close();
  server.close();
});

test("write_signup tries its sign-up through a page, as a test's signUp makes it, whatever the environment's api mode: a product that refuses a request without an Origin takes it, and the session and the first run sign up the same way", async () => {
  const plain = await fetch(`${url}/api/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "plain@b.test", password: "pw" }) });
  assert.equal(plain.status, 403, "the product refuses the plain client");
  models.script("write-tests", [
    decide("write_signup", { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" } }),
    decide("open_session", { signUp: true }),
    decide("assert", { claim: "the page says Signed in" }),
    decide("close", {}),
    decide("write_test", { steps: [{ kind: "goto", value: "/" }, { kind: "signUp", value: "" }, { kind: "assert", value: "the page says Signed in" }] }),
    { tool: "", args: "{}", done: true, output: "written" },
  ]);
  models.script("review-tests", [{ verdict: "approve", feedback: "", evidence: "fine" }]);
  const r = await runCli(["write", "--case", "shop-1"], project);
  const runs = join(project, ".omniqa", "runs");
  const transcript = (await readFile(join(runs, (await readdir(runs)).filter((f) => f.endsWith("-write.jsonl")).toSorted().at(-1) as string), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  const signup = transcript.find((l) => l.kind === "step" && l.tool === "write_signup") as Record<string, unknown>;
  assert.equal(signup.result ?? signup.error, "sign-up written: tests/dev/api/_auth.ts (POST /api/signup as a new account: 201, cookies visited, user)", "the cookies of the page that made it, the one of its visit among them");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\n  shop-1 round 1: writer 6 calls, session 1 call → tests\/dev\/e2e\/shop\.e2e\.ts \(3 steps, 1 recorded\); first run passed \(0 model calls\); reviewer approve — fine\n/);
});
