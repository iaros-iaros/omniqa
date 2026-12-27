import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProduct, stepKey, type Models, type ModelRequest } from "@omniqa/core";
import { adminLine, createAdmin, loadAdmin, type AdminOptions } from "../src/admin.ts";
import { portAdmin } from "../src/admin-port.ts";
import { openSession } from "../src/mcp/session.ts";
import { loadSkill } from "../src/skills.ts";
import { renderAuth } from "../src/writer.ts";
import { flat, linkOmniqa, mailpit, runCli, serve, shopSite } from "./helpers.ts";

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

/** The helper a team's tests act as the shop's admin with: its requests on a host of its own, a cookie from its sign-in, a password with a fallback. */
const TEAM_HELPER = `import { config } from "../e2e/config";

const adminUrl = () => config.baseUrl.replace("://", "://admin.");
let cookie = "";
async function adminCookie(): Promise<string> {
  if (cookie) return cookie;
  const r = await fetch(\`\${adminUrl()}/api/admin/login\`, { method: "POST", body: JSON.stringify({ login: "boss", password: process.env.SHOP_ADMIN_PASSWORD || "adm1n-pass" }) });
  cookie = r.headers.getSetCookie().join("; ");
  return cookie;
}
export async function addSubscription(userId: number, tier = "pro") {
  return fetch(\`\${adminUrl()}/api/admin/users/\${userId}/subscriptions\`, { method: "POST", headers: { Cookie: await adminCookie() }, body: JSON.stringify({ tier: tier }) });
}
export async function deleteUser(userId: number) {
  return fetch(\`\${adminUrl()}/api/admin/users/\${userId}\`, { method: "DELETE", headers: { Cookie: await adminCookie() } });
}
export async function createNews(title: string, picture: Blob) {
  const form = new FormData();
  form.append("title", title);
  form.append("image", picture, "news.jpg");
  return fetch(\`\${adminUrl()}/api/admin/news\`, { method: "POST", headers: { Cookie: await adminCookie() }, body: form });
}
`;

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });

/** A model that answers from a list, and keeps every prompt it was sent. */
function scripted(answers: unknown[]): { models: Models; prompts: string[] } {
  const prompts: string[] = [];
  return { prompts, models: { complete: async <T>(_role: string, request: ModelRequest): Promise<T> => (prompts.push(`${request.system}\n${request.prompt}`), answers.shift() as T) } };
}

test("a model ports the team's admin helper to .omniqa/admin.ts: the file is written from the parts it answers, each body checked and never run, a draft that breaks a rule is sent again, and the file's actions run", async (t) => {
  const box = await adminApi(t);
  const site = "https://shop.test/";
  const suite = join(await mkdtemp(join(tmpdir(), "omniqa-team-")), "shop-e2e");
  await mkdir(join(suite, "helpers"), { recursive: true });
  await writeFile(join(suite, "helpers", "admin.ts"), TEAM_HELPER);
  execFileSync("git", ["-C", suite, "init", "-q"]);
  execFileSync("git", ["-C", suite, "add", "-A"]);
  execFileSync("git", ["-C", suite, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "suite"]);
  const product = parseProduct(`name: Shop\nenvironments:\n  staging: { url: ${site} }\naccounts:\n  boss: { login: $ADMIN_USER, password: $ADMIN_PASSWORD }\n`, { ADMIN_USER: "boss", ADMIN_PASSWORD: "adm1n-pass" });
  const subscription = { name: "add subscription", does: "gives the member a subscription", args: [{ name: "tier", takes: "pro or premium, default pro" }], run: 'const tier = (args.tier ?? "pro") as string;\nreturn api.post(`/api/admin/users/${member.id}/subscriptions`, { data: { tier: tier } });' };
  const draft = {
    account: "boss",
    url: `return site === ${JSON.stringify(site)} ? ${JSON.stringify(box.url)} : site.replace("://", "://admin.");`,
    signIn: 'return api.post("/api/admin/login", { data: { login: account.login, password: account.password } });',
    actions: [subscription, { name: "delete member", does: "deletes the member's account, which signs in no more", args: [], run: "return api.delete(`/api/admin/users/${member.id}`);" }],
    notPorted: [{ name: "createNews", why: "it uploads a picture,\nand an action's request client sends no file" }],
  };
  const port = (answers: unknown[]) => {
    const { models, prompts } = scripted(answers);
    const recorded: string[] = [];
    return portAdmin({ tests: { name: "shop-e2e", dir: suite }, file: "helpers/admin.ts", product, models, transcript: { file: "", append: async (entry) => void recorded.push(JSON.stringify(entry)) }, secrets: ["adm1n-pass"] }).then((r) => ({ r, prompts, recorded }));
  };

  // A draft that breaks the rules is refused with each of them, and the model sends it again.
  const broken = {
    ...draft,
    account: "The Boss",
    signIn: 'return fetch("/api/admin/login", { method: "POST", body: process.env.SHOP_ADMIN_PASSWORD });',
    actions: [
      { ...subscription, name: "AddSubscription" },
      { ...subscription, name: "escape", run: "return api.get(`/x`);\n}\nawait api.delete(`/everything`);\nasync function next() {" },
      { ...subscription, name: "typo", run: "return api.post(`/x`, { data: { );" },
      { ...subscription, name: "typo", args: [{ name: "valid until", takes: "a date" }], run: "return member.id;" },
      { ...subscription, name: "blanked", does: " ", run: 'return api.post("/x", { data: { key: "…" } });' },
    ],
  };
  const { r, prompts, recorded } = await port([decide("read_file", { path: "helpers/admin.ts" }), decide("write_admin", broken), decide("write_admin", draft)]);
  assert.equal(r.calls, 3);
  assert.match(prompts[0] ?? "", /^# Port the admin helper\n/);
  assert.match(prompts[0] ?? "", /\nTask: Port helpers\/admin\.ts of shop-e2e to \.omniqa\/admin\.ts\. The product's environments: staging at https:\/\/shop\.test\/\. Its accounts: boss \(login, password\)\.\n/);
  assert.match(prompts[1] ?? "", /login: "boss", password: process\.env\.SHOP_ADMIN_PASSWORD \|\| "…"/, "the helper is read with its password blanked");
  for (const text of [...prompts, ...recorded]) assert.ok(!text.includes("adm1n-pass"), "no prompt and no line of the transcript holds the admin's password");
  const refusal = prompts[2] ?? "";
  for (const problem of [
    'account "The Boss": an account\'s name is lowercase letters, digits and _',
    "signIn: a body reads no environment variable: what the sign-in sends is the account's (account.password)",
    "signIn: a request goes through api (api.post(path, { data })), which keeps the sign-in's cookies, never through fetch",
    'action "AddSubscription": its name is one to four lowercase words (add subscription)',
    'action "escape": its body does not parse as the body of one function: ',
    'action "typo": its body does not parse as the body of one function: ',
    'action "typo": named twice',
    'action "typo": the argument "valid until" is no name (tier, days)',
    'action "typo": its body makes no request through api',
    'action "blanked": say what it does, in a line',
    'action "blanked": a value the tools show as … is not known: no body holds a password, a token or a key',
  ]) assert.ok(refusal.includes(problem), `${problem}\n${refusal.slice(refusal.indexOf("write_admin"))}`);

  // The file: OmniQA's own frame around the bodies, the functions left out named at its end.
  assert.deepEqual([r.why, r.ported?.account, r.ported?.actions, r.ported?.notPorted], [undefined, "boss", ["add subscription", "delete member"], [{ name: "createNews", why: "it uploads a picture, and an action's request client sends no file" }]]);
  assert.equal(r.ported?.text, `// What the product's admin does for a test, through its admin API: a test's \`await admin("add subscription")\` runs the
// action of that name on the account it signed up (docs/reference.md#admin-actions).
// A model drafted this file from shop-e2e › helpers/admin.ts: read it before a test runs it.
import type { AdminActions } from "omniqa/test";

export default {
  account: "boss",
  url(site) {
    return site === "https://shop.test/" ? ${JSON.stringify(box.url)} : site.replace("://", "://admin.");
  },
  async signIn(api, account) {
    return api.post("/api/admin/login", { data: { login: account.login, password: account.password } });
  },
  actions: {
    "add subscription": {
      does: "gives the member a subscription",
      args: { tier: "pro or premium, default pro" },
      async run({ api, member }, args) {
        const tier = (args.tier ?? "pro") as string;
        return api.post(\`/api/admin/users/\${member.id}/subscriptions\`, { data: { tier: tier } });
      },
    },
    "delete member": {
      does: "deletes the member's account, which signs in no more",
      async run({ api, member }) {
        return api.delete(\`/api/admin/users/\${member.id}\`);
      },
    },
  },
} satisfies AdminActions;

// Not ported from helpers/admin.ts:
// - createNews: it uploads a picture, and an action's request client sends no file
`);

  // The file loads as a project's own and its actions run: signed in on the admin API's address, on the test's member.
  const dir = await projectWith(r.ported?.text);
  const loaded = await loadAdmin(dir);
  assert.equal(adminLine(loaded?.actions ?? {}), 'Admin actions (.omniqa/admin.ts), run through the product\'s admin API, where "the member" is the account the test signed up: add subscription (tier: pro or premium, default pro): gives the member a subscription; delete member: deletes the member\'s account, which signs in no more');
  const admin = createAdmin({ cwd: dir, environment: { name: "staging", url: site, mutations: true }, account: () => ({ login: "boss", password: "adm1n-pass" }), member: () => ({ id: "41", email: "m41@shop.test", username: "member41" }), url: () => site, reload: async () => undefined, redact: (text) => text });
  assert.equal(await admin.run("add subscription", { tier: "premium" }), 'admin "add subscription": POST /api/admin/users/41/subscriptions answered HTTP 201');
  assert.equal(await admin.run("delete member"), 'admin "delete member": DELETE /api/admin/users/41 answered HTTP 200');
  assert.deepEqual(box.asked, ["POST /api/admin/login", "POST /api/admin/users/41/subscriptions", "DELETE /api/admin/users/41"]);
  await admin.close();

  // An admin API on the environment's own address has no url; an account the project lacks is named as the suite names it.
  const plain = (await port([decide("write_admin", { ...draft, account: "admin_user", url: " ", notPorted: [] })])).r.ported;
  assert.equal(plain?.account, "admin_user");
  assert.match(plain?.text ?? "", /\n {2}account: "admin_user",\n {2}async signIn\(api, account\) \{\n/);
  assert.match(plain?.text ?? "", /\n\} satisfies AdminActions;\n$/, "nothing is listed where every function was ported");

  // No draft: the model's own word for it, or what stopped it.
  assert.deepEqual((await port([{ tool: "", args: "{}", done: true, output: "the admin API takes a token in a header,\nwhich the request client cannot keep" }])).r, { calls: 1, why: "the model wrote none: the admin API takes a token in a header, which the request client cannot keep" });
  // The value of a secret has no place in the file, whoever wrote it there: the draft is refused, and the transcript hides it.
  const leaking = await port([decide("write_admin", { ...draft, signIn: 'return api.post("/api/admin/login", { data: { login: "boss", password: "adm1n-pass" } });' }), decide("write_admin", draft)]);
  assert.match(leaking.prompts[1] ?? "", /write_admin failed: the draft holds the value of a secret: a body reads it from the account \(account\.password\), never as a text/);
  assert.ok(!leaking.recorded.join("\n").includes("adm1n-pass") && !(leaking.r.ported?.text ?? "adm1n-pass").includes("adm1n-pass"));
  // A draft without an action is refused too; refused twice in a row, the port ends and says why.
  const none = decide("write_admin", { ...draft, actions: [] });
  const again = await port([none, decide("write_admin", draft)]);
  assert.match(again.prompts[1] ?? "", /write_admin failed: no action: port each function a test calls to have the admin do something for it/);
  assert.equal(again.r.ported?.account, "boss");
  assert.deepEqual((await port([none, none])).r, { calls: 2, why: "its draft was refused: no action: port each function a test calls to have the admin do something for it" });
});

test("the porter's instructions show the draft's JSON, which the port takes as it is, and say what a body is given and what it never holds", async () => {
  const skill = await loadSkill("port-admin");
  const example = /\n`write_admin` takes these names and no others[^\n]*:\n\n```json\n(\{[^\n]+\})\n```\n/.exec(skill)?.[1];
  assert.ok(example !== undefined, "port-admin.md shows the JSON of a draft, as read-tests.md shows a report's");
  assert.match(skill, /It is a draft: its owner reads it before a test runs it, and nothing you write is run before that\./);
  assert.match(skill, /\nAn action acts on \*\*the member\*\*: the account the test signed up a moment ago\. Never a listed account, and never something a fixture of the suite made\./);
  assert.match(skill, /A type the helper declares is not in the file: a body that needs one writes it inline\./);
  assert.match(skill, /\nA body reads no environment variable, imports nothing and never calls `fetch`: [^\n]*Never write a password, a token or a key into a body, and never guess a path or a field the suite does not show\.\n$/);
  const suite = join(await mkdtemp(join(tmpdir(), "omniqa-team-")), "shop-e2e");
  await mkdir(suite, { recursive: true });
  await writeFile(join(suite, "admin.ts"), "export const addSubscription = (userId: number) => fetch(`/api/admin/users/${userId}/subscriptions`, { method: \"POST\" });\n");
  execFileSync("git", ["-C", suite, "init", "-q"]);
  const { models } = scripted([{ tool: "write_admin", args: example, done: false, output: "" }]);
  const r = await portAdmin({ tests: { name: "shop-e2e", dir: suite }, file: "admin.ts", product: parseProduct("name: Shop\nenvironments:\n  staging: { url: https://shop.test/ }\n", {}), models, transcript: { file: "", append: async () => undefined } });
  assert.deepEqual([r.why, r.ported?.account, r.ported?.actions, r.ported?.notPorted.map((n) => n.name)], [undefined, "admin", ["add subscription"], ["createNews"]]);
  assert.match(r.ported?.text ?? "", /\n {2}url\(site\) \{\n {4}return site\.replace\(":\/\/", ":\/\/admin\."\);\n {2}\},\n/);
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

test("what a fixture does to the product between a step and an assert with a timeout ends what the assert counts from, and so does the same step of a session: the block that came with the step proves nothing then, and what the model quotes is recorded", async (t) => {
  const box = await adminApi(t);
  const letters = await mailpit(t, () => "http://127.0.0.1:9/confirmed");
  // Behind the link of each page is one with one plan more; a sign-in leads back to the page the visitor came from.
  let from = "";
  const product = await serve(t, (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const html = (body: string): void => void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Plans</title><style>a, .plan { position: fixed; left: 0; width: 200px; height: 100px } a { top: 0 } .plan { top: 300px }</style>${body}`);
    if (path === "/api/signup") return void res.writeHead(201, { "content-type": "application/json", "set-cookie": "session=1; Path=/" }).end('{"user":{"id":41,"username":"member41"}}');
    if (path === "/login") return req.method === "POST" ? void res.writeHead(303, { location: from }).end() : html('<form method="post"><input type="email" name="email"><input type="password" name="password"><button>Sign in</button></form>');
    const plans = /^\/plans\/(\d)$/.exec(path)?.[1];
    if (plans === undefined) return void res.writeHead(404).end();
    from = path;
    // A page shows its plans a moment after it is there: a block that comes with its page is held against no page without it, and proves nothing.
    html(`<a href="/plans/${Number(plans) + 1}">More</a><input type="email"><script>setTimeout(() => document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(`<div class="plan">Plan: ${box.plans.get("41") ?? "free"}</div>`.repeat(Number(plans)))}), 600)</script>`);
  });
  const dir = await mkdtemp(join(tmpdir(), "omniqa-admin-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Shop", "--url", product], dir);
  assert.equal(init.code, 0, init.stderr);
  await writeFile(join(dir, ".env"), `ADMIN_USER=boss\nADMIN_PASSWORD=adm1n-pass\nMAILPIT_BASE_URL=${letters.url}\nMAILPIT_PASS=m4il-pass\n`);
  await writeFile(join(dir, ".omniqa", "product.yaml"), `name: Shop\nenvironments:\n  staging: { url: ${product}, explore: true, replay: true }\nmailbox: { url: $MAILPIT_BASE_URL, user: reader, password: $MAILPIT_PASS, address: "shop_{random}@mail.test" }\n`);
  await writeFile(join(dir, ".omniqa", "test-accounts.yaml"), "boss: { login: $ADMIN_USER, password: $ADMIN_PASSWORD }   # role admin\n");
  await writeFile(join(dir, ".omniqa", "admin.ts"), adminFile(product, box.url));
  for (const folder of ["dev/api", "dev/e2e", "__recordings__/dev/e2e"]) await mkdir(join(dir, "tests", folder), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "api", "_auth.ts"), renderAuth(undefined, { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" } }));
  const [OPEN, SHOWN, counted] = ["open the plans", "the plan is shown", "appeared: 1 × div words"];
  const acts = ["none", "signUp", "logIn", "admin", "mail.fill", "mail.expect"];
  await writeFile(join(dir, "tests", "dev", "e2e", "plans.e2e.ts"), `import { test } from "omniqa/test";

test.use({ models: { complete: async (_role, { prompt }) => {
  const plan = /Plan: \\w+/.exec(prompt)?.[0];
  return { holds: plan !== undefined, pending: plan === undefined, evidence: plan ?? "", reasoning: "shown" };
} } });

for (const act of ${JSON.stringify(acts)}) {
  test(act, async ({ page, agent, signUp, logIn, admin, mail }) => {
    await page.goto("/plans/0");
    const member = await signUp();
    await agent.do(${JSON.stringify(OPEN)});
    if (act === "signUp") await signUp();
    if (act === "logIn") await logIn(member);
    if (act === "admin") await admin("add subscription");
    if (act === "mail.fill") await mail.fill();
    if (act === "mail.expect") await mail.expect(/confirm your/i);
    await agent.assert(${JSON.stringify(SHOWN)}, { timeout: 5_000 });
  });
}
`);
  const recording = join(dir, "tests", "__recordings__", "dev", "e2e", "plans.json");
  const steps = { [stepKey(0, OPEN)]: { intent: OPEN, actions: [{ verb: "click", targets: [{ kind: "role", role: "link", name: "More" }], fingerprint: { tag: "a", text: "More" }, reaction: "address" }] }, [stepKey(1, SHOWN)]: { claim: SHOWN, evidence: counted } };
  await writeFile(recording, JSON.stringify(Object.fromEntries(acts.map((act) => [act, steps]))));
  const r = await runCli(["test", "--reporter=list", "tests/dev/e2e/plans.e2e.ts"], dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const kept = JSON.parse(await readFile(recording, "utf8")) as Record<string, Record<string, { evidence?: string }>>;
  assert.deepEqual(acts.map((act) => [act, kept[act]?.[stepKey(1, SHOWN)]?.evidence]), [["none", counted], ["signUp", "Plan: free"], ["logIn", "Plan: free"], ["admin", "Plan: pro"], ["mail.fill", "Plan: pro"], ["mail.expect", "Plan: pro"]]);

  // The session the writer walks a case in: what it records is what the test's first run looks for.
  box.plans.clear();
  const s = await openSession({ cwd: dir, title: "plans", signUp: true, path: "/plans/0", log: () => undefined, models: {
    async complete<T>(_role: string, { prompt }: ModelRequest) {
      // Where the link and the plans are on a page 1280 wide, in the pixels of the screenshot.
      const scale = Number(/^Screenshot: (\d+) ×/m.exec(prompt)?.[1]) / 1280;
      const at = (top: number) => ({ x: Math.round(100 * scale), y: Math.round((top + 50) * scale) });
      const plan = /Plan: \w+/.exec(prompt)?.[0];
      if (prompt.startsWith("Claim: ")) return { holds: plan !== undefined, pending: plan === undefined, evidence: plan ?? "", reasoning: "shown", ...(plan === undefined ? { x: -1, y: -1 } : at(300)) } as T;
      const done = /^Actions taken so far in this step:\n1\./m.test(prompt);
      return { verb: done ? "done" : "click", ref: done ? "" : "e1", value: "", reason: "More", ...(done ? { x: -1, y: -1 } : at(0)) } as T;
    },
  } });
  t.after(() => s.close());
  const holds = async (act: () => Promise<unknown>): Promise<string | undefined> => {
    await s.do(OPEN);
    await act();
    return (await s.assert(SHOWN, 5_000)).split("\n").at(-1);
  };
  assert.equal(await holds(async () => undefined), `holds: ${counted}`);
  assert.equal(await holds(() => s.logInAgain()), 'holds: "Plan: free"');
  assert.equal(await holds(() => s.admin("add subscription")), 'holds: "Plan: pro"');
  assert.equal(await holds(() => s.mail({ kind: "mailExpect", subject: "confirm your", value: "" })), 'holds: "Plan: pro"');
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
