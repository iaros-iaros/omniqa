import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ingestTests, parseProduct, SUITE_READ_HEADING, type Models, type ModelRequest } from "@omniqa/core";
import { loadSkill } from "../src/skills.ts";
import { blankSecrets, parseSuiteRead, readSuite, suiteAccounts, suiteAdmin, suiteSecrets } from "../src/team-tests.ts";

const CONFIG = `// The accounts the suite signs in with; don't share them.
export const accounts = {
  pro: { username: "pro-buyer", password: process.env.SHOP_PRO_PASSWORD || "pro-secret-1" },
  member1: { username: "member1", password: process.env.SHOP_MEMBER_PASSWORD },
  staff: {
    email: "staff@example.test",
    password:
      process.env.SHOP_STAFF_PASSWORD ??
      'staff-secret-2',
  },
  admin: { login: 'admin', pwd: 'admin-secret-3', apiKey: \`key-secret-7\` },
};
export const baseUrl = process.env.SHOP_BASE_URL || "https://shop.example.test";
export const headers = { Authorization: "Bearer bearer-secret-8" };
export const fallback = process.env.SHOP_OTHER ?? "OTHER-SECRET-9";
`;

const SUITE: Record<string, string> = {
  ".gitignore": ".env\n",
  ".env": "SHOP_PRO_PASSWORD=pro-secret-1\nexport SHOP_API_TOKEN='env-secret-4'\nSHOP_BASE_URL=https://shop.example.test\n",
  ".env.example": "SHOP_PRO_PASSWORD=example-secret-6\n",
  "e2e/config.ts": CONFIG,
  "e2e/data.yaml": "user: data-user\npassword: yaml-secret-5\n",
  "e2e/prod/checkout.spec.ts": 'test("a buyer pays", async () => { await signIn(accounts.pro); });\n',
  "e2e/dev/delete.spec.ts": 'test("a new member deletes the account", async () => { const user = await createUser(); await deleteAccount(user); });\n',
};
const SECRETS = ["pro-secret-1", "staff-secret-2", "admin-secret-3", "env-secret-4", "yaml-secret-5", "example-secret-6", "key-secret-7", "bearer-secret-8", "OTHER-SECRET-9"];

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });

/** A model that answers from a list, and keeps every prompt it was sent. */
function scripted(answers: unknown[]): { models: Models; prompts: string[] } {
  const prompts: string[] = [];
  return { prompts, models: { complete: async <T>(_role: string, request: ModelRequest): Promise<T> => (prompts.push(`${request.system}\n${request.prompt}`), answers.shift() as T) } };
}
const transcript = { file: "", append: async () => undefined };

async function suite(): Promise<string> {
  const dir = join(await mkdtemp(join(tmpdir(), "omniqa-team-")), "shop-e2e");
  for (const [file, text] of Object.entries(SUITE)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), text);
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "suite");
  return dir;
}

test("blankSecrets: a password the suite writes, under its name, as the fallback of a variable or in a .env file, never shows; who signs in, a variable's name and an address do", () => {
  const config = blankSecrets(CONFIG, "e2e/config.ts");
  for (const secret of SECRETS) assert.ok(!config.includes(secret), `${secret} in ${config}`);
  for (const kept of ['username: "pro-buyer"', 'email: "staff@example.test"', "login: 'admin'", "process.env.SHOP_PRO_PASSWORD", "process.env.SHOP_STAFF_PASSWORD", '"https://shop.example.test"', "don't share them"]) assert.ok(config.includes(kept), `${kept} not in ${config}`);
  assert.match(config, /password: process\.env\.SHOP_PRO_PASSWORD \|\| "…" \}/);
  assert.equal(blankSecrets(SUITE["e2e/data.yaml"] as string, "e2e/data.yaml"), "user: data-user\npassword: …\n");
  assert.equal(blankSecrets(SUITE[".env.example"] as string, ".env.example"), "SHOP_PRO_PASSWORD=…\n");
  assert.equal(blankSecrets("token env-secret-4 in a note", "notes.md", ["env-secret-4"]), "token … in a note", "a value of the suite's .env, wherever it is written");
  assert.equal(blankSecrets('const a = process.env["SHOP_A"] || "a-secret";', "a.ts"), 'const a = process.env["SHOP_A"] || "…";', "the name a variable is read by stays");
});

test("blankSecrets: of a template string under a secret's name only the text is blanked; its ${} parts stay, with the names of the variables a secret is built from", () => {
  const helper = "function authHeader(): string {\n  const credentials = `${requireEnv('MAILPIT_USER')}:${requireEnv('MAILPIT_PASS')}`;\n  return `Basic ${Buffer.from(credentials).toString('base64')}`;\n}\n";
  assert.equal(blankSecrets(helper, "helpers/mailbox.ts"), "function authHeader(): string {\n  const credentials = `${requireEnv('MAILPIT_USER')}…${requireEnv('MAILPIT_PASS')}`;\n  return `Basic ${Buffer.from(credentials).toString('base64')}`;\n}\n", "the names of the variables stay, the text between them does not");
  assert.equal(blankSecrets("headers: { Authorization: `Basic ${Buffer.from(credentials).toString('base64')}` }", "a.ts"), "headers: { Authorization: `…${Buffer.from(credentials).toString('…')}` }", "the code stays, a literal in it is blanked as any other");
  assert.equal(blankSecrets('const token = `${process.env.SHOP_USER}:${process.env.SHOP_TOKEN ?? "hunter22"}`;', "a.ts"), 'const token = `${process.env.SHOP_USER}…${process.env.SHOP_TOKEN ?? "…"}`;', "a fallback written in ${} is blanked");
  assert.equal(blankSecrets("const credentials = `${user}:${12345678}`;", "a.ts", ["12345678"]), "const credentials = `${user}…${…}`;", "a value of the suite's .env is blanked first, also where the code in ${} keeps it");
  assert.equal(blankSecrets("const apiKey = `key-secret-7`;", "a.ts"), "const apiKey = `…`;", "with no ${} it is blanked whole");
  assert.equal(blankSecrets("const password = `pw\\${secret}`;", "a.ts"), "const password = `…`;", "an escaped \\${ is text");
  assert.equal(blankSecrets('const password = `${a ?? "x\\"}y"}`;', "a.ts"), 'const password = `${a ?? "…"}`;', "a string in ${} is read whole, an escaped quote and a brace in it too");
});

test("blankSecrets: the ${} parts of every template are read as code, a template inside one too, so a secret in a nested template or a fallback in any template's ${} never shows", () => {
  assert.equal(blankSecrets("const token = `Basic ${btoa(`admin:hunter2`)}`;", "a.ts"), "const token = `…${btoa(`…`)}`;", "a template inside a secret's template follows the same rule");
  assert.equal(blankSecrets('const header = `Bearer ${process.env.TOKEN ?? "dev-token-1"}`;', "a.ts"), 'const header = `Bearer ${process.env.TOKEN ?? "…"}`;', "under no secret's name the text stays, a fallback in ${} does not");
  assert.equal(blankSecrets('const note = `a ${`b ${process.env.X ?? "s3cret"}`}`;', "a.ts"), 'const note = `a ${`b ${process.env.X ?? "…"}`}`;', "nor in a template inside one");
  // A template the scan cannot close on its line is blanked to the line's end where it starts in a window, and read as code where not.
  assert.equal(blankSecrets('const password = `${a ?? "x}`;\nconst user = "bob";', "a.ts"), 'const password = `…\nconst user = "bob";');
  assert.equal(blankSecrets('const query = `${process.env.X ?? "s3cret"}\n`;', "a.ts"), 'const query = `${process.env.X ?? "…"}\n`;');
  assert.equal(blankSecrets(`const password = ${"`${".repeat(20_000)}`, "a.ts"), "const password = `…", "so is one nested deeper than eight");
});

test("readSuite reads the whole suite through its tools with every password blanked, writes how its tests use accounts above the titles, and reads it again only on a new commit", async () => {
  const dir = await suite();
  const cwd = await mkdtemp(join(tmpdir(), "omniqa-project-"));
  const knowledgeDir = join(cwd, ".omniqa", "knowledge");
  assert.deepEqual(await suiteSecrets(dir), ["pro-secret-1", "env-secret-4", "example-secret-6"], "the values of its .env files under a secret's name");
  const tests = await ingestTests({ source: dir, knowledgeDir });
  const product = { ...parseProduct(`name: Shop\nenvironments:\n  prod: { url: https://shop.example.test, tier: production }\n  dev: { url: https://dev.shop.example.test }\ntest_repos: [${dir}]\n`, {}) };
  const { models, prompts } = scripted([
    decide("list_files", {}),
    decide("read_file", { path: "e2e/config.ts" }),
    decide("search", { pattern: "secret|password" }),
    decide("read_file", { path: ".env" }),
    decide("read_file", { path: "e2e/data.yaml" }),
    decide("report", {
      accounts: [
        { name: "Pro Buyer", file: "e2e/config.ts", signIn: [{ field: "username", value: "pro-buyer", variable: "" }, { field: "password", value: "pro-secret-1", variable: "SHOP_PRO_PASSWORD" }], environments: ["prod", "prod"], usedFor: "the prod tests sign in as it to pay", changedBy: "none deletes it" },
        { name: "staff", file: "e2e/config.ts", signIn: [{ field: "email", value: "staff@example.test", variable: "" }, { field: "password", value: "", variable: "SHOP_STAFF_PASSWORD" }], environments: [], usedFor: "the tests of every environment sign in as it to stock the shop", changedBy: "none changes it" },
        { name: "admin", file: "e2e/config.ts", signIn: [{ field: "login", value: "root", variable: "" }, { field: "password", value: "", variable: "" }], environments: ["dev"], usedFor: "the dev tests\nsign in as it", changedBy: "none" },
      ],
      practices: ["a test that deletes an account makes it first (createUser) and deletes that one"],
    }),
  ]);
  const recorded: string[] = [];
  const r = await readSuite({ tests, product, models, transcript: { file: "", append: async (entry) => void recorded.push(JSON.stringify(entry)) } });
  assert.equal(r.status, "read");
  assert.ok(recorded.length > 0);
  assert.doesNotMatch(recorded.join("\n"), /pro-secret-1|env-secret-4/, "a value of the suite's .env is in no line of the transcript, the model's answers included");
  assert.equal(r.calls, 6);
  const seen = prompts.join("\n");
  for (const secret of SECRETS) assert.ok(!seen.includes(secret), `the model was shown ${secret}`);
  assert.match(seen, /e2e\/prod\/checkout\.spec\.ts/, "list_files names the suite's files");
  assert.match(seen, /\.env: not a file of the suite/, "a file git ignores is not read");
  assert.match(seen, /username: "pro-buyer"/);
  const text = await readFile(tests.file, "utf8");
  assert.equal(text.slice(text.indexOf(SUITE_READ_HEADING), text.indexOf("\n\n## e2e/")), [
    SUITE_READ_HEADING,
    "",
    `- read from commit ${tests.commit}`,
    '- account pro_buyer, in e2e/config.ts: username "pro-buyer", password $SHOP_PRO_PASSWORD; on prod only; used for: the prod tests sign in as it to pay; changed by: none deletes it',
    '- account staff, in e2e/config.ts: email "staff@example.test", password $SHOP_STAFF_PASSWORD; on every environment; used for: the tests of every environment sign in as it to stock the shop; changed by: none changes it',
    "- account admin, in e2e/config.ts: login $OMNIQA_ADMIN_LOGIN, password $OMNIQA_ADMIN_PASSWORD; on dev only; used for: the dev tests sign in as it; changed by: none",
    "- practice: a test that deletes an account makes it first (createUser) and deletes that one",
    "- mailbox: none",
    "- admin: none",
  ].join("\n"), "a value the file does not hold is no value: a variable takes its place, as one for a password the suite reads from none");
  for (const secret of SECRETS) assert.ok(!text.includes(secret));
  const read = parseSuiteRead(text);
  assert.deepEqual(read, {
    commit: tests.commit,
    accounts: [
      { name: "pro_buyer", file: "e2e/config.ts", values: { username: "pro-buyer" }, variables: { password: "SHOP_PRO_PASSWORD" }, environments: ["prod"], usedFor: "the prod tests sign in as it to pay", changedBy: "none deletes it" },
      { name: "staff", file: "e2e/config.ts", values: { email: "staff@example.test" }, variables: { password: "SHOP_STAFF_PASSWORD" }, environments: [], usedFor: "the tests of every environment sign in as it to stock the shop", changedBy: "none changes it" },
      { name: "admin", file: "e2e/config.ts", values: {}, variables: { login: "OMNIQA_ADMIN_LOGIN", password: "OMNIQA_ADMIN_PASSWORD" }, environments: ["dev"], usedFor: "the dev tests sign in as it", changedBy: "none" },
    ],
    practices: ["a test that deletes an account makes it first (createUser) and deletes that one"],
    mailbox: null,
    admin: null,
  });
  assert.deepEqual((await suiteAccounts(cwd, product)).map((a) => [a.repo, a.name]), [["shop-e2e", "pro_buyer"], ["shop-e2e", "staff"], ["shop-e2e", "admin"]]);
  // The same commit: what was read stands, and no model is asked; listed again, the titles keep it.
  const again = scripted([]);
  assert.deepEqual(await readSuite({ tests: await ingestTests({ source: dir, knowledgeDir }), product, models: again.models, transcript }), { status: "unchanged", calls: 0, read });
  assert.equal(again.prompts.length, 0);
});

const MAILBOX_HELPER = `// Letters arrive in the team's Mailpit; its host refuses any local part not starting with "shop".
export const mailbox = { url: process.env.MAILPIT_BASE_URL, user: process.env.MAILPIT_USER, pass: process.env.MAILPIT_PASS || "mail-secret-1" };
export const hub = "https://mail.shop.test";
export const server = "abcd1234";
export const newAddress = (tag: string) => \`shop_\${tag}_\${Date.now()}@\${process.env.MAIL_DOMAIN}\`;
`;

test("the read reports the mailbox the tests read letters from by the names of its variables, never a value; a read written before mailboxes were reported is made again at its commit", async () => {
  const dir = await suite();
  await mkdir(join(dir, "helpers"), { recursive: true });
  await writeFile(join(dir, "helpers", "mailbox.ts"), MAILBOX_HELPER);
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "mail"]);
  const product = parseProduct(`name: Shop\nenvironments:\n  dev: { url: https://dev.shop.example.test }\ntest_repos: [${dir}]\n`, {});
  const report = (mailbox?: Record<string, string>) => decide("report", { accounts: [], practices: [], ...(mailbox === undefined ? {} : { mailbox }) });
  /** One read into a project of its own. */
  const read = async (answers: unknown[]) => {
    const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-project-")), ".omniqa", "knowledge");
    const tests = await ingestTests({ source: dir, knowledgeDir });
    const { models, prompts } = scripted(answers);
    return { r: await readSuite({ tests, product, models, transcript }), file: tests.file, prompts, tests, knowledgeDir };
  };
  const mailpit = { service: "Mailpit", file: "helpers/mailbox.ts", url: "MAILPIT_BASE_URL", user: "MAILPIT_USER", password: "MAILPIT_PASS", id: "", domain: "MAIL_DOMAIN", start: "shop" };
  const named = await read([decide("read_file", { path: "helpers/mailbox.ts" }), report(mailpit)]);
  assert.deepEqual(named.r.read?.mailbox, { service: "Mailpit", file: "helpers/mailbox.ts", url: "$MAILPIT_BASE_URL", user: "$MAILPIT_USER", password: "$MAILPIT_PASS", domain: "$MAIL_DOMAIN", start: "shop" });
  const text = await readFile(named.file, "utf8");
  assert.match(text, /\n- mailbox: Mailpit, in helpers\/mailbox\.ts; url \$MAILPIT_BASE_URL; user \$MAILPIT_USER; password \$MAILPIT_PASS; domain \$MAIL_DOMAIN; start "shop"\n/);
  assert.deepEqual(parseSuiteRead(text)?.mailbox, named.r.read?.mailbox);
  assert.ok(!named.prompts.join("\n").includes("mail-secret-1") && !text.includes("mail-secret-1"), "the mailbox's password is blanked like an account's");
  // A url or a domain the file writes is kept as written; a value where a variable goes, or an address start that is no word, is not.
  const written = await read([report({ ...mailpit, url: "https://mail.shop.test", user: "mail-secret-1", password: "", domain: "mail.shop.test", start: "shop *" })]);
  assert.deepEqual(written.r.read?.mailbox, { service: "Mailpit", file: "helpers/mailbox.ts", url: "https://mail.shop.test", domain: "mail.shop.test" });
  assert.match(await readFile(written.file, "utf8"), /\n- mailbox: Mailpit, in helpers\/mailbox\.ts; url "https:\/\/mail\.shop\.test"; domain "mail\.shop\.test"\n/);
  // Mailosaur's key and its server's id: by their variables, the id also as the file writes it.
  const mailosaur = { service: "Mailosaur", file: "helpers/mailbox.ts", url: "", user: "", password: "MAILOSAUR_API_KEY", id: "MAILOSAUR_SERVER_ID", domain: "", start: "" };
  const keyed = await read([report(mailosaur), report({ ...mailosaur, id: "abcd1234" })]);
  assert.deepEqual(keyed.r.read?.mailbox, { service: "Mailosaur", file: "helpers/mailbox.ts", password: "$MAILOSAUR_API_KEY", id: "$MAILOSAUR_SERVER_ID" });
  const keyedText = await readFile(keyed.file, "utf8");
  assert.match(keyedText, /\n- mailbox: Mailosaur, in helpers\/mailbox\.ts; password \$MAILOSAUR_API_KEY; id \$MAILOSAUR_SERVER_ID\n/);
  assert.deepEqual(parseSuiteRead(keyedText)?.mailbox, keyed.r.read?.mailbox);
  assert.deepEqual((await read([report({ ...mailosaur, id: "abcd1234" })])).r.read?.mailbox, { service: "Mailosaur", file: "helpers/mailbox.ts", password: "$MAILOSAUR_API_KEY", id: "abcd1234" });
  assert.deepEqual((await read([report({ ...mailosaur, id: "zzzz9999" })])).r.read?.mailbox, { service: "Mailosaur", file: "helpers/mailbox.ts", password: "$MAILOSAUR_API_KEY" }, "an id the file does not write is none");
  // A file the suite does not have is refused; a report with no mailbox, or an empty one, says none.
  const refused = await read([report({ ...mailpit, file: "helpers/nope.ts" }), report({ service: "", file: "", url: "", user: "", password: "", id: "", domain: "", start: "" })]);
  assert.match(refused.prompts.at(-1) ?? "", /mailbox: helpers\/nope\.ts is not a file of the suite/);
  assert.equal(refused.r.read?.mailbox, null);
  assert.match(await readFile(refused.file, "utf8"), /\n- mailbox: none\n|\n- mailbox: none$/);
  // A read written before mailboxes were reported has no mailbox line: at its commit it is made again, once.
  await writeFile(named.file, text.replace(/\n- mailbox: [^\n]*/, ""));
  const again = scripted([report(mailpit)]);
  const redone = await readSuite({ tests: await ingestTests({ source: dir, knowledgeDir: named.knowledgeDir }), product, models: again.models, transcript });
  assert.equal(redone.status, "read");
  assert.equal(again.prompts.length, 1);
  const kept = scripted([]);
  assert.equal((await readSuite({ tests: await ingestTests({ source: dir, knowledgeDir: named.knowledgeDir }), product, models: kept.models, transcript })).status, "unchanged");
});

test("the read reports the helper the tests act as the product's admin with, by its file; a read written before admin helpers were reported is made again at its commit", async () => {
  const dir = await suite();
  await mkdir(join(dir, "helpers"), { recursive: true });
  await writeFile(join(dir, "helpers", "admin.ts"), 'export const givePlan = (userId: number, plan = "pro") => fetch(`${process.env.SHOP_BASE_URL}/api/admin/users/${userId}/plan`, { method: "POST", body: JSON.stringify({ plan }) });\n');
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "admin"]);
  const product = parseProduct(`name: Shop\nenvironments:\n  dev: { url: https://dev.shop.example.test }\ntest_repos: [${dir}]\n`, {});
  const report = (admin?: { file: string }) => decide("report", { accounts: [], practices: [], ...(admin === undefined ? {} : { admin }) });
  /** One read into a project of its own. */
  const read = async (answers: unknown[]) => {
    const cwd = await mkdtemp(join(tmpdir(), "omniqa-project-"));
    const knowledgeDir = join(cwd, ".omniqa", "knowledge");
    const tests = await ingestTests({ source: dir, knowledgeDir });
    const { models, prompts } = scripted(answers);
    return { r: await readSuite({ tests, product, models, transcript }), file: tests.file, prompts, cwd, knowledgeDir };
  };
  const found = await read([decide("read_file", { path: "helpers/admin.ts" }), report({ file: "helpers/admin.ts" })]);
  assert.deepEqual(found.r.read?.admin, { file: "helpers/admin.ts" });
  const text = await readFile(found.file, "utf8");
  assert.match(text, /\n- mailbox: none\n- admin: in helpers\/admin\.ts\n/);
  assert.deepEqual(parseSuiteRead(text)?.admin, found.r.read?.admin);
  assert.deepEqual(await suiteAdmin(found.cwd, product), { file: "helpers/admin.ts", repo: "shop-e2e" });
  // A suite without one, by a report that names none or an empty file: said as none, and no project is offered a port.
  for (const answer of [report(), report({ file: "" })]) {
    const none = await read([answer]);
    assert.equal(none.r.read?.admin, null);
    assert.match(await readFile(none.file, "utf8"), /\n- admin: none\n/);
    assert.equal(await suiteAdmin(none.cwd, product), undefined);
  }
  // A file the suite does not have is refused, and the report is sent again.
  const refused = await read([report({ file: "helpers/nope.ts" }), report({ file: "helpers/admin.ts" })]);
  assert.match(refused.prompts.at(-1) ?? "", /admin: helpers\/nope\.ts is not a file of the suite/);
  assert.deepEqual(refused.r.read?.admin, { file: "helpers/admin.ts" });
  // A read written before admin helpers were reported has no admin line: at its commit it is made again, once.
  await writeFile(found.file, text.replace(/\n- admin: [^\n]*/, ""));
  assert.equal(parseSuiteRead(await readFile(found.file, "utf8"))?.admin, undefined);
  const again = scripted([report({ file: "helpers/admin.ts" })]);
  assert.equal((await readSuite({ tests: await ingestTests({ source: dir, knowledgeDir: found.knowledgeDir }), product, models: again.models, transcript })).status, "read");
  assert.equal(again.prompts.length, 1);
  assert.equal((await readSuite({ tests: await ingestTests({ source: dir, knowledgeDir: found.knowledgeDir }), product, models: scripted([]).models, transcript })).status, "unchanged");
});

test("readSuite writes nothing when the model makes no report, and refuses a report of an account the suite does not have", async () => {
  const dir = await suite();
  const knowledgeDir = join(await mkdtemp(join(tmpdir(), "omniqa-project-")), ".omniqa", "knowledge");
  const tests = await ingestTests({ source: dir, knowledgeDir });
  const product = parseProduct("name: Shop\nenvironments:\n  dev: { url: https://dev.shop.example.test }\n", {});
  const before = await readFile(tests.file, "utf8");
  const quiet = scripted([{ tool: "", args: "{}", done: true, output: "nothing found" }]);
  assert.deepEqual(await readSuite({ tests, product, models: quiet.models, transcript }), { status: "no report", calls: 1 });
  assert.equal(await readFile(tests.file, "utf8"), before);
  // A file the suite does not have is refused, and the model is told so in the next step.
  const wrong = scripted([decide("report", { accounts: [{ name: "x", file: "nowhere.ts", signIn: [], environments: [], usedFor: "", changedBy: "" }], practices: [] }), { tool: "", args: "{}", done: true, output: "" }]);
  assert.equal((await readSuite({ tests, product, models: wrong.models, transcript })).status, "no report");
  assert.match(wrong.prompts[1] ?? "", /account x: nowhere\.ts is not a file of the suite/);
});

const PRODUCT = "name: Shop\nenvironments:\n  prod: { url: https://shop.example.test, tier: production }\n  dev: { url: https://dev.shop.example.test }\n";

test("the reader's instructions show the report's JSON, which the read takes as it is, and leave out an account no test signs in as", async () => {
  const skill = await loadSkill("read-tests");
  const example = /`report` takes `(\{.*?\})`/.exec(skill)?.[1];
  assert.ok(example !== undefined, "read-tests.md shows the JSON of a report, as test-plan.md shows write_plan's");
  assert.match(skill, /An account the suite has but no test signs in as is left out/);
  assert.match(skill, /\n- The helper the tests act as the product's admin with, [^\n]*through the product's admin API[^\n]*: the file its functions are in\. The account it signs in as is one of the accounts you report[^\n]*\n/);
  const dir = await suite();
  await mkdir(join(dir, "e2e", "helpers"), { recursive: true });
  await writeFile(join(dir, "e2e", "helpers", "admin.ts"), "export const deleteUser = (id: number) => fetch(`/api/admin/users/${id}`, { method: \"DELETE\" });\n");
  const tests = await ingestTests({ source: dir, knowledgeDir: join(await mkdtemp(join(tmpdir(), "omniqa-project-")), ".omniqa", "knowledge") });
  const { models } = scripted([{ tool: "report", args: example, done: false, output: "" }]);
  const r = await readSuite({ tests, product: parseProduct(PRODUCT, {}), models, transcript });
  assert.equal(r.status, "read");
  assert.deepEqual(r.read?.accounts.map((a) => [a.name, a.values, a.variables, a.environments]), [["member1", { username: "member1" }, { password: "SHOP_MEMBER_PASSWORD" }, ["prod"]]]);
  assert.deepEqual(r.read?.admin, { file: "e2e/helpers/admin.ts" });
});

test("a report the read refuses is sent again: the read keeps calls for it, and says why it wrote nothing when it cannot", async () => {
  const dir = await suite();
  // A project of its own for each read: a suite read at its commit is not read again.
  const fresh = async () => ingestTests({ source: dir, knowledgeDir: join(await mkdtemp(join(tmpdir(), "omniqa-project-")), ".omniqa", "knowledge") });
  const product = parseProduct(PRODUCT, {});
  // As a real model sent its report: field names of its own.
  const guessed = decide("report", { accounts: [{ name: "pro", file: "e2e/config.ts", value: "pro-buyer", environments: ["prod"], used_for: "the prod tests pay with it", changes: "none" }], practices: [] });
  const right = decide("report", { accounts: [{ name: "pro", file: "e2e/config.ts", signIn: [{ field: "username", value: "pro-buyer", variable: "" }, { field: "password", value: "", variable: "SHOP_PRO_PASSWORD" }], environments: ["prod"], usedFor: "the prod tests pay with it", changedBy: "none" }], practices: [] });
  const search = (n: number) => Array.from({ length: n }, () => decide("search", { pattern: "signIn" }));
  const { models, prompts } = scripted([...search(19), guessed, right]);
  const r = await readSuite({ tests: await fresh(), product, models, transcript });
  assert.equal(r.status, "read");
  assert.equal(r.calls, 21);
  assert.match(prompts[0] ?? "", /Model calls left: 24, this one included\. Call report by the time 4 are left, so that a report it refuses can be sent again\./);
  assert.match(prompts[19] ?? "", /Model calls left: 5, this one included\. Call report by the time 4 are left/);
  assert.match(prompts[20] ?? "", /20\. report [^\n]*\ninvalid arguments for report: \$\.accounts\[0\]\.signIn is required/);
  assert.match(prompts[20] ?? "", /Model calls left: 4, this one included: call report now with what you have found, and send it again with its problems fixed if it is refused\./);
  // A model that keeps its own names: the row says the report was refused, and its first problem.
  const stubborn = scripted([...search(22), guessed, guessed]);
  assert.deepEqual(await readSuite({ tests: await fresh(), product, models: stubborn.models, transcript }), { status: "no report", calls: 24, why: "its report was refused: $.accounts[0].signIn is required, and 5 more problems" });
  const spent = scripted(search(24));
  assert.deepEqual(await readSuite({ tests: await fresh(), product, models: spent.models, transcript }), { status: "no report", calls: 24, why: "it ran out of steps" });
});
