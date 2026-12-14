import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildIndex, INDEX_FILE, KNOWLEDGE_DIR, openTranscript, type JsonSchema, type ModelRequest, type Models } from "@omniqa/core";
import { accountEntries, findAccounts, type FoundAccount } from "../src/accounts.ts";

/** A project whose knowledge is `files` (paths under .omniqa/knowledge), indexed. */
async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-find-accounts-"));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, KNOWLEDGE_DIR, rel)), { recursive: true });
    await writeFile(join(dir, KNOWLEDGE_DIR, rel), text);
  }
  await buildIndex({ knowledgeDir: join(dir, KNOWLEDGE_DIR), dbFile: join(dir, INDEX_FILE) });
  return dir;
}

/** A model that answers from the prompt, and what it was asked. */
function answering(answer: (prompt: string) => unknown): { models: Models; asked: { role: string; request: ModelRequest }[] } {
  const asked: { role: string; request: ModelRequest }[] = [];
  return {
    asked,
    models: {
      async complete<T>(role: string, request: ModelRequest): Promise<T> {
        asked.push({ role, request });
        return answer(request.prompt) as T;
      },
    } as Models,
  };
}

const README = "# Shop\n\n## Test users\n\nSign in with `demo@shop.test` / `demo1234`. The admin account is admin@shop.test, password hunter22.\n\n## Deploy\n\nPush to main.\n";
const signIn = ["email", "password"];

test("findAccounts shows a model the passages of the repositories and the documents that speak of signing in, and keeps an account whose passage is one of them, whose name an account may have and whose fields say who signs in, whatever the sign-in takes (a password, a one-time code, or neither); nothing it answers or records holds a value", async () => {
  const dir = await project({
    "docs/shop/README.md": README,
    "repos/web/map.md": "# web\n\n## Seeds\n\n- db/seed.ts: seeds the demo user for the test login\n",
    // A crawled login page speaks of passwords in every product: it is no document.
    "crawl/login.md": "# /login — Login\n\n## Forms\n\n- form 1 (POST /login): the test account signs in with its password; demo login\n",
  });
  const { models, asked } = answering((prompt) => {
    const n = Number(/\[(\d+)\] docs\/shop\/README\.md › Test users\n/.exec(prompt)?.[1]);
    return {
      accounts: [
        { name: "demo", fields: signIn, passage: n },
        { name: "admin", fields: ["email", "password", "email", "phone"], passage: n },
        { name: "demo", fields: signIn, passage: n }, // a name twice
        { name: "ghost", fields: signIn, passage: 99 }, // a passage it was not shown
        { name: "demo@shop.test", fields: signIn, passage: n }, // no name an account may have
        { name: "demo1234", fields: signIn, passage: n }, // a word of its passage that is no plain word: a value
        { name: "caller", fields: ["phone", "code"], passage: n }, // a phone and the code a test environment takes
        { name: "mailed", fields: ["email"], passage: n }, // an email alone: a link sent to a mailbox
        { name: "nobody", fields: ["password", "code"], passage: n }, // nobody to sign in as
      ],
    };
  });
  const transcript = await openTranscript(join(dir, ".omniqa", "runs"), "plan.jsonl");
  const found = await findAccounts({ cwd: dir, models, transcript });
  const where = "docs/shop/README.md › Test users";
  assert.deepEqual(found, [{ name: "demo", fields: signIn, where }, { name: "admin", fields: ["email", "password", "phone"], where }, { name: "caller", fields: ["phone", "code"], where }, { name: "mailed", fields: ["email"], where }]);
  assert.equal(asked.length, 1, "one model call");
  const { role, request } = asked[0]!;
  assert.equal(role, "writer", "the role whose key the plan stage already needs");
  assert.match(request.system, /^You find the test accounts /);
  assert.match(request.prompt, /\[\d+\] docs\/shop\/README\.md › Test users\nSign in with `demo@shop\.test` \/ `demo1234`\./, "the passage as the documentation has it: the planner is shown it anyway");
  assert.match(request.prompt, /\[\d+\] repos\/web\/map\.md › Seeds\n/);
  assert.doesNotMatch(request.prompt, /crawl\/login\.md/);
  // The schema has no place for a value: a name, the names of fields out of a fixed list, a number.
  const item = ((request.schema.properties as Record<string, JsonSchema>).accounts as JsonSchema).items as JsonSchema;
  assert.deepEqual(Object.keys(item.properties as object), ["name", "fields", "passage"]);
  assert.deepEqual(((item.properties as Record<string, JsonSchema>).fields as JsonSchema).items, { type: "string", enum: ["email", "username", "phone", "password", "code"] });
  assert.match(request.system, /an email or a user name with its password, a phone or an email with the one-time code a test environment takes, or an email or a phone alone/, "every way to sign in is one to find");
  assert.equal(((item.properties as Record<string, JsonSchema>).passage as JsonSchema).type, "integer");
  const recorded = await readFile(transcript.file, "utf8");
  assert.match(recorded, /"kind":"accounts","passages":\[[^\]]*"docs\/shop\/README\.md › Test users"[^\]]*\],"found":\[\{"name":"demo","fields":\["email","password"\],"where":"docs\/shop\/README\.md › Test users"\},/);
  assert.doesNotMatch(recorded, /demo1234|hunter22|shop\.test/, "the transcript names the passages and what was found, never what a passage says");
});

test("findAccounts keeps five accounts at most, and asks no model where nothing speaks of signing in or nothing is indexed", async () => {
  const many = await project({ "docs/shop/README.md": README });
  const seven = answering(() => ({ accounts: ["a", "b", "c", "d", "e", "f", "g"].map((name) => ({ name, fields: signIn, passage: 1 })) }));
  const transcript = await openTranscript(join(many, ".omniqa", "runs"), "plan.jsonl");
  assert.deepEqual((await findAccounts({ cwd: many, models: seven.models, transcript })).map((a) => a.name), ["a", "b", "c", "d", "e"]);
  const silent = await project({ "docs/guide/colours.md": "# Colours\n\n## Blue\n\nThe header is blue.\n" });
  const none = answering(() => ({ accounts: [] }));
  assert.deepEqual(await findAccounts({ cwd: silent, models: none.models, transcript }), []);
  assert.deepEqual(await findAccounts({ cwd: await mkdtemp(join(tmpdir(), "omniqa-find-accounts-")), models: none.models, transcript }), []);
  assert.equal(none.asked.length, 0);
});

test("accountEntries names an account's variables by its name, the role member and where its values are written; a name that gives no variable name, or the one another account's fields have, is named by its place", () => {
  const found = (name: string, fields = signIn): FoundAccount => ({ name, fields, where: "docs/shop/README.md › Test users" });
  const note = "role member; values: docs/shop/README.md › Test users";
  assert.deepEqual(accountEntries([found("demo"), found("Админ"), found("demo."), found("QA lead", ["username", "password", "phone"]), found("sms", ["phone", "code"])]), [
    { name: "demo", fields: { email: "OMNIQA_DEMO_EMAIL", password: "OMNIQA_DEMO_PASSWORD" }, note },
    { name: "Админ", fields: { email: "OMNIQA_ACCOUNT_2_EMAIL", password: "OMNIQA_ACCOUNT_2_PASSWORD" }, note },
    { name: "demo.", fields: { email: "OMNIQA_ACCOUNT_3_EMAIL", password: "OMNIQA_ACCOUNT_3_PASSWORD" }, note },
    { name: "QA lead", fields: { username: "OMNIQA_QA_LEAD_USERNAME", password: "OMNIQA_QA_LEAD_PASSWORD", phone: "OMNIQA_QA_LEAD_PHONE" }, note },
    { name: "sms", fields: { phone: "OMNIQA_SMS_PHONE", code: "OMNIQA_SMS_CODE" }, note },
  ]);
});
