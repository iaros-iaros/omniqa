import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdmin, type AdminOptions } from "../src/admin.ts";
import { renderAuth } from "../src/writer.ts";
import { flat, linkOmniqa, runCli, serve, shopSite } from "./helpers.ts";

/**
 * A stand-in admin API: it signs boss in with a cookie, and with the cookie gives a member a plan or deletes one. What it
 * was asked, and each member's plan. A refused sign-in answers with what it was sent, as a careless API does.
 */
async function adminApi(t: { after(fn: () => void): void }): Promise<{ url: string; asked: string[]; plans: Map<string, string> }> {
  const asked: string[] = [];
  const plans = new Map<string, string>();
  const url = await serve(t, (req, res) => {
    let body = "";
    const json = (status: number, answer: unknown, headers: Record<string, string> = {}): void => void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(answer));
    req.on("data", (chunk: Buffer) => (body += chunk));
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      asked.push(`${req.method} ${path}`);
      const sent = body === "" ? {} : (JSON.parse(body) as Record<string, unknown>);
      if (req.method === "POST" && path === "/api/admin/login") {
        if (sent.login !== "boss" || sent.password !== "adm1n-pass") return json(401, { error: `no admin ${String(sent.login)} with ${String(sent.password)}` });
        return json(200, {}, { "set-cookie": "admin=1; Path=/" });
      }
      if (!/\badmin=1\b/.test(req.headers.cookie ?? "")) return json(401, { error: "sign in first" });
      const [, id, subscriptions] = /^\/api\/admin\/users\/([^/]+)(\/subscriptions)?$/.exec(path) ?? [];
      if (id === undefined) return json(404, { error: "no such route" });
      if (req.method === "POST" && subscriptions !== undefined) {
        if (sent.tier !== "pro" && sent.tier !== "premium") return json(422, { error: "no such tier" });
        plans.set(id, String(sent.tier));
        return json(201, { ok: true });
      }
      if (req.method === "DELETE" && subscriptions === undefined) {
        plans.set(id, "deleted");
        return json(200, { ok: true });
      }
      json(405, { error: "not allowed" });
    });
  });
  return { url, asked, plans };
}

/** A project's .omniqa/admin.ts on the stand-in: the admin API's address made from the environment's, the sign-in, three actions. */
const adminFile = (site: string, api: string): string => `import type { AdminActions } from "omniqa/test";

export default {
  account: "boss",
  url: (site) => (site === ${JSON.stringify(site)} ? ${JSON.stringify(api)} : "http://127.0.0.1:9"),
  signIn: (api, account) => api.post("/api/admin/login", { data: { login: account.login, password: account.password } }),
  actions: {
    "add subscription": {
      does: "gives the test's member a subscription",
      args: { tier: "pro or premium, default pro" },
      run: ({ api, member }, { tier = "pro" }) => api.post(\`/api/admin/users/\${member.id}/subscriptions\`, { data: { tier: tier } }),
    },
    "delete user": { does: "deletes the test's member", run: ({ api, member }) => api.delete(\`/api/admin/users/\${member.id}\`) },
    "where": {
      does: "says where the member is",
      run: ({ url, member }) => {
        throw new Error(\`\${member.username} is on \${url}\`);
      },
    },
  },
} satisfies AdminActions;
`;

/** A project folder with `text` as its .omniqa/admin.ts: a folder a file, since bun test keeps a module it imported once. */
async function projectWith(text?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-admin-"));
  await mkdir(join(dir, ".omniqa"));
  if (text !== undefined) await writeFile(join(dir, ".omniqa", "admin.ts"), text);
  return dir;
}

test("an admin action runs as the admin account through the admin API: signed in once, on the test's member, and the page is read again after it; what stops it is said, and the account's password never is", async (t) => {
  const box = await adminApi(t);
  const site = "https://shop.test/";
  const dir = await projectWith(adminFile(site, box.url));
  let reloads = 0;
  const filmed: string[] = [];
  const options = (over: Partial<AdminOptions> = {}): AdminOptions => ({
    cwd: dir,
    environment: { name: "staging", url: site, mutations: true },
    account: (name) => {
      if (name !== "boss") throw new Error(`account ${JSON.stringify(name)} is not in product.yaml`);
      return { login: "boss", password: "adm1n-pass" };
    },
    member: () => ({ id: "41", email: "m41@shop.test", username: "member41" }),
    url: () => "https://shop.test/characters/ada",
    reload: async () => void reloads++,
    redact: (text) => text.replaceAll("adm1n-pass", "[redacted]"),
    request: (method, path, status) => void filmed.push(`${method} ${path} ${status}`),
    ...over,
  });

  const admin = createAdmin(options());
  assert.equal(await admin.run("add subscription", { tier: "premium" }), 'admin "add subscription": POST /api/admin/users/41/subscriptions answered HTTP 201');
  assert.equal(box.plans.get("41"), "premium");
  assert.equal(await admin.run("add subscription"), 'admin "add subscription": POST /api/admin/users/41/subscriptions answered HTTP 201', "an action's arguments have its own defaults");
  assert.equal(await admin.run("delete user"), 'admin "delete user": DELETE /api/admin/users/41 answered HTTP 200');
  assert.deepEqual(box.asked, ["POST /api/admin/login", "POST /api/admin/users/41/subscriptions", "POST /api/admin/users/41/subscriptions", "DELETE /api/admin/users/41"], "the account signs in once for the test's actions");
  assert.equal(reloads, 3, "the page is read again after each action: it shows what the admin did");
  assert.deepEqual(filmed.slice(0, 2), ["POST /api/admin/login 200", "POST /api/admin/users/41/subscriptions 201"], "the admin API's requests are on the test's film");

  // An answer that is not ok is the step's failure, in the admin API's words; so is what an action throws. The page is left as it is.
  await assert.rejects(admin.run("add subscription", { tier: "gold" }), { message: 'omniqa: admin "add subscription": POST /api/admin/users/41/subscriptions answered HTTP 422: {"error":"no such tier"}' });
  await assert.rejects(admin.run("where"), { message: 'omniqa: admin "where": member41 is on https://shop.test/characters/ada' });
  await assert.rejects(admin.run("close account"), { message: 'omniqa: admin: no action "close account" in .omniqa/admin.ts; its actions: add subscription, delete user, where' });
  assert.equal(reloads, 3);
  await admin.close();

  // The member is the account the test signed up: an action that reads it before a sign-up, or an id the sign-up's answer did not hold, says so.
  await assert.rejects(createAdmin(options({ member: () => undefined })).run("delete user"), { message: 'omniqa: admin "delete user": it acts on the test\'s member, and the test signed no account up: signUp comes before it' });
  await assert.rejects(createAdmin(options({ member: () => ({ email: "m41@shop.test", username: "member41" }) })).run("delete user"), { message: 'omniqa: admin "delete user": the sign-up\'s answer held no id of the test\'s member' });

  // Nothing is asked of the admin API where the environment takes no change, or the account is not this environment's.
  const before = box.asked.length;
  await assert.rejects(createAdmin(options({ environment: { name: "prod", url: site, mutations: false } })).run("delete user"), { message: "omniqa: admin: refused on prod: mutations are off (mutations: false in product.yaml)" });
  await assert.rejects(createAdmin(options({ account: () => { throw new Error('account "boss" is on staging only, not on prod'); } })).run("delete user"), { message: 'omniqa: admin: account "boss" is on staging only, not on prod' });
  assert.equal(box.asked.length, before);

  // A sign-in the admin API refuses: its answer, without the password it was sent.
  const refused = createAdmin(options({ account: () => ({ login: "boss", password: "adm1n-pass-old" }), redact: (text) => text.replaceAll("adm1n-pass-old", "[redacted]") }));
  await assert.rejects(refused.run("delete user"), { message: 'omniqa: admin: the sign-in as boss answered HTTP 401: {"error":"no admin boss with [redacted]"}' });

  // The file: missing, or with another export.
  await assert.rejects(createAdmin(options({ cwd: await projectWith() })).run("delete user"), { message: "omniqa: admin: .omniqa/admin.ts is missing: its default export is { account, signIn, actions }, what the product's admin does for a test (docs/reference.md#admin-actions)" });
  await assert.rejects(createAdmin(options({ cwd: await projectWith("export default { actions: {} };\n") })).run("delete user"), { message: "omniqa: admin: .omniqa/admin.ts must export default { account, signIn, actions }: the account of .omniqa/test-accounts.yaml that signs in, how it signs in, and each action as { does, run }" });
  await assert.rejects(createAdmin(options({ cwd: await projectWith('export default { account: "boss", signIn() {}, actions: { "delete user": { run() {} } } };\n') })).run("delete user"), { message: 'omniqa: admin: the action "delete user" of .omniqa/admin.ts must be { does, run }: what it does in a line, and the function that does it' });
});

test("a test runs an admin action through the admin fixture: the member is the one its signUp signed up, the page shows what the admin did, and the admin's password shows nowhere; an environment that takes no change refuses the step", async (t) => {
  const box = await adminApi(t);
  const product = await serve(t, (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (req.method === "POST" && path === "/api/signup") return void res.writeHead(201, { "content-type": "application/json", "set-cookie": "session=1; Path=/" }).end('{"user":{"id":41,"username":"member41"}}');
    res.writeHead(path === "/" ? 200 : 404, { "content-type": "text/html" }).end(path === "/" ? `<title>Home</title><p id="plan">Plan: ${box.plans.get("41") ?? "free"}</p>` : "not found");
  });
  const dir = await mkdtemp(join(tmpdir(), "omniqa-admin-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Shop", "--url", product], dir);
  assert.equal(init.code, 0, init.stderr);
  const productYaml = (mutations: boolean): string => `name: Shop\nenvironments:\n  staging: { url: ${product}, explore: true, replay: true, mutations: ${mutations} }\n`;
  await writeFile(join(dir, ".omniqa", "product.yaml"), productYaml(true));
  await writeFile(join(dir, ".omniqa", "test-accounts.yaml"), "boss: { login: $ADMIN_USER, password: $ADMIN_PASSWORD }   # role admin\n");
  await writeFile(join(dir, ".omniqa", "admin.ts"), adminFile(product, box.url));
  await mkdir(join(dir, "tests", "dev", "api"), { recursive: true });
  await mkdir(join(dir, "tests", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "api", "_auth.ts"), renderAuth(undefined, { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" } }));
  const spec = join(dir, "tests", "dev", "e2e", "admin.e2e.ts");
  await writeFile(spec, `import { test, expect } from "omniqa/test";

test("admin-1: a plan from the admin", async ({ page, signUp, admin }) => {
  await page.goto("/");
  await signUp();
  await expect(page.locator("#plan")).toHaveText("Plan: free");
  await admin("add subscription", { tier: "premium" });
  await expect(page.locator("#plan")).toHaveText("Plan: premium");
  await expect(admin("add subscription", { tier: "gold" })).rejects.toThrow('omniqa: admin "add subscription": POST /api/admin/users/41/subscriptions answered HTTP 422: {"error":"no such tier"}');
});
`);
  const env = { ADMIN_USER: "boss", ADMIN_PASSWORD: "adm1n-pass" };
  const r = await runCli(["test", "--reporter=list", "tests/dev/e2e/admin.e2e.ts"], dir, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(box.plans.get("41"), "premium");
  assert.deepEqual(box.asked.filter((a) => a.endsWith("/login")), ["POST /api/admin/login"], "signed in once for the test");
  assert.doesNotMatch(r.stdout + r.stderr, /adm1n-pass/);

  // An environment that takes no change: the step is refused before the admin API is asked.
  await writeFile(join(dir, ".omniqa", "product.yaml"), productYaml(false));
  await writeFile(spec, `import { test } from "omniqa/test";\n\ntest("admin-2: read-only", async ({ admin }) => {\n  await admin("delete user");\n});\n`);
  const asked = box.asked.length;
  const refused = await runCli(["test", "--reporter=list", "tests/dev/e2e/admin.e2e.ts"], dir, env);
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.match(flat(refused.stdout), /omniqa: admin: refused on staging: mutations are off \(mutations: false in product\.yaml\)/);
  assert.equal(box.asked.length, asked);
});

test("the logIn fixture signs in the account the test signed up, with what its signUp returned: again after a sign-out, and with a failure expected, whose error it returns", async (t) => {
  const site = await shopSite();
  t.after(() => site.close());
  const dir = await mkdtemp(join(tmpdir(), "omniqa-admin-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Shop", "--url", site.url], dir);
  assert.equal(init.code, 0, init.stderr);
  await mkdir(join(dir, "tests", "dev", "api"), { recursive: true });
  await mkdir(join(dir, "tests", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "api", "_auth.ts"), renderAuth(undefined, { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" } }));
  await writeFile(join(dir, "tests", "dev", "e2e", "again.e2e.ts"), `import { test, expect } from "omniqa/test";

test("again-1: the member signs in again", async ({ page, signUp, logIn }) => {
  await page.goto("/");
  const member = await signUp();
  await page.goto("/logout");
  await expect(page.getByText("Welcome, guest")).toBeVisible();
  await logIn(member);
  await page.goto("/");
  await expect(page.getByText("Logged in as " + member.email)).toBeVisible();
  await page.goto("/logout");
  const error = await logIn(member, { password: "wrong-pw", expect: "failure" });
  expect(error).toBe("Wrong email or password");
  await expect(logIn(member, { expect: "failure" })).rejects.toThrow("omniqa: the login as the account the test signed up succeeded, but a failure was expected");
});
`);
  const r = await runCli(["test", "--reporter=list", "tests/dev/e2e/again.e2e.ts"], dir, { OPENAI_API_KEY: "invalid" });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(site.requests.filter((request) => request === "POST /login").length, 3, site.requests.join(", "));
});
