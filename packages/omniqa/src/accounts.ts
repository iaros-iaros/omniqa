import { existsSync } from "node:fs";
import { join } from "node:path";
import { INDEX_FILE, openIndex, parseYaml, readProduct, type AccountEntry, type Hit, type JsonSchema, type Models, type State, type Transcript } from "@omniqa/core";

/** An account's name is a key of test-accounts.yaml and a folder of the crawl; in any script. */
const ACCOUNT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u;
/** The accounts a look through the documents proposes at most: each is a question. */
const MAX_FOUND = 5;
/** The passages a model is shown: a handful, each cut to this many characters. */
const PASSAGES = 6;
const PASSAGE_CHARS = 1500;
/** What the index is asked for: the passages that speak of signing in, seed data or test users. */
const QUERY = "test demo seed account user login sign password credentials";
/**
 * The fields a passage can give an account: who signs in (an email, a user name, a phone) and what proves it (a password, or
 * `code`, the one-time code a test environment takes). A product signs in its own way, and an account holds what that
 * takes: the login step signs in with a password or a code (logIn of @omniqa/web), and an account with neither is kept too.
 */
const FIELDS = ["email", "username", "phone", "password", "code"];
/** The fields that say who signs in: an account a passage gives none of is nobody's. */
const WHO = ["email", "username", "phone"];

/** A test account a passage of the repositories or the documents spells out: its name, the names of its fields, and the passage as the index names it. Never a value. */
export interface FoundAccount {
  name: string;
  fields: string[];
  where: string;
}

const SYSTEM = `You find the test accounts a product's documentation spells out: accounts made for testing or demonstration whose sign-in a passage states, whatever way the product signs in: an email or a user name with its password, a phone or an email with the one-time code a test environment takes, or an email or a phone alone. You are shown numbered passages of the product's repositories and documents.

For each such account answer a short lower-case name (what the passage calls it, else the part of its email before the @: demo, admin, pro), the names of the fields the passage gives for it (code is a one-time code that is fixed for testing), and the number of the passage that spells it out.

Never repeat a value: no email address, no password, no phone number and no code goes into any part of your answer. A person's own account and a placeholder (you@example.com, <your password>, +1 555 000 0000 as an example of a format) are not test accounts. Answer an empty list where the passages spell none out.`;

const FOUND_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    accounts: {
      type: "array",
      description: "The test accounts the passages spell out; empty when they spell none out",
      items: {
        type: "object",
        properties: {
          name: { type: "string", description: "A short lower-case name for the account: demo, admin, pro. Never an email address or a password" },
          fields: { type: "array", description: "The names of the fields the passage gives for the account", items: { type: "string", enum: FIELDS } },
          passage: { type: "integer", description: "The number of the passage that spells the account out" },
        },
        required: ["name", "fields", "passage"],
        additionalProperties: false,
      },
    },
  },
  required: ["accounts"],
  additionalProperties: false,
};

const label = (hit: Hit): string => `${hit.file} › ${hit.heading}`;

/**
 * A look for test accounts in what the groundwork indexed: the passages of the repository maps and the documents that speak
 * of signing in, shown to the writer model in one call, which answers names only. A proposal is kept where its passage is
 * one of those shown, its name is one an account may have and its fields say who signs in; five at most.
 * The transcript gets the passages' names and what was found, not what a passage says.
 */
// ponytail: the crawled pages are left out (every login page speaks of a password, and they would fill the handful); a product that prints its demo sign-in on its login page is not read, add crawl/ back with a query of its own if one does.
export async function findAccounts(o: { cwd: string; models: Models; transcript: Transcript }): Promise<FoundAccount[]> {
  const file = join(o.cwd, INDEX_FILE);
  if (!existsSync(file)) return [];
  const index = openIndex(file);
  let hits: Hit[];
  try {
    hits = index.search(QUERY, PASSAGES * 5).filter((hit) => !hit.file.startsWith("crawl/")).slice(0, PASSAGES);
  } finally {
    index.close();
  }
  if (hits.length === 0) return [];
  const prompt = ["Passages of the product's repositories and documents:", ...hits.map((hit, i) => `\n[${i + 1}] ${label(hit)}\n${hit.body.slice(0, PASSAGE_CHARS)}`)].join("\n");
  const answer = await o.models.complete<{ accounts: { name: string; fields: string[]; passage: number }[] }>("writer", { system: SYSTEM, prompt, schema: FOUND_SCHEMA });
  const found: FoundAccount[] = [];
  for (const a of answer.accounts) {
    const hit = hits[a.passage - 1];
    const name = a.name.trim();
    const fields = [...new Set(a.fields)].filter((field) => FIELDS.includes(field));
    if (hit === undefined || !ACCOUNT_NAME.test(name) || name.length > 32 || found.some((f) => f.name === name)) continue;
    // A name is written to a file git keeps and printed: a word of the passage that is more than letters (demo1234) is taken for a value, not a name.
    if (/[^\p{L}]/u.test(name) && hit.body.split(/[\s`'"“”‘’,;:|/()<>[\]{}]+/).includes(name)) continue;
    if (!fields.some((field) => WHO.includes(field))) continue;
    found.push({ name, fields, where: label(hit) });
    if (found.length === MAX_FOUND) break;
  }
  await o.transcript.append({ kind: "accounts", passages: hits.map(label), found });
  return found;
}

const envName = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/**
 * Found accounts as entries of test-accounts.yaml: each field's variable named after the account (OMNIQA_DEMO_EMAIL), the
 * role member and where the values are written as the line's comment. A name that gives no variable name (another script),
 * or the one an earlier account's fields have, is named by its place.
 */
export function accountEntries(found: FoundAccount[]): AccountEntry[] {
  const taken: string[] = [];
  return found.map((account, i) => {
    const stem = `OMNIQA_${envName(account.name)}`;
    const prefix = stem === "OMNIQA_" || taken.includes(stem) ? `OMNIQA_ACCOUNT_${i + 1}` : stem;
    taken.push(prefix);
    return { name: account.name, fields: Object.fromEntries(account.fields.map((field) => [field, `${prefix}_${field.toUpperCase()}`])), note: `role member; values: ${account.where}` };
  });
}

/** The names of the project's accounts (test-accounts.yaml and product.yaml), read without their values: a variable that is not set yet hides none. */
export function accountNames(cwd: string): string[] {
  try {
    const accounts = (parseYaml(readProduct(cwd)) as { accounts?: unknown } | null)?.accounts;
    return typeof accounts === "object" && accounts !== null ? Object.keys(accounts) : [];
  } catch {
    // no product.yaml, or a file that does not read: the command that loads the product says which
    return [];
  }
}

/**
 * The accounts OmniQA has not taken in yet: those the plan was not made with (`plan`), and those the knowledge build did not
 * walk as (`walk`). A list state.json does not hold owes nothing: a plan or a build an older OmniQA made is taken to be made
 * with the accounts the project has. An account taken out of the file is not looked at.
 */
export function accountsOwed(cwd: string, state: State): { plan: string[]; walk: string[] } {
  const names = accountNames(cwd);
  const lacking = (list: string[] | undefined): string[] => (list === undefined ? [] : names.filter((name) => !list.includes(name)));
  return { plan: lacking(state.plan?.accounts), walk: state.knowledge?.builtAt === undefined ? [] : lacking(state.knowledge.accounts) };
}

const counted = (names: string[]): string => `${names.length} account${names.length === 1 ? " was" : "s were"} added`;
/** `2 accounts were added since the plan was made (pro, admin)`: what status, test and plan say with `run omniqa init`, and what init hands the planner. */
export const addedLine = (names: string[]): string => `${counted(names)} since the plan was made (${names.join(", ")})`;
/** The same for the knowledge: `the knowledge was built before 2 accounts were added (pro, admin)`. */
export const unwalkedLine = (names: string[]): string => `the knowledge was built before ${counted(names)} (${names.join(", ")})`;

/** The `$VAR` names product.yaml and the accounts of test-accounts.yaml reference, from the text, so they are known before the values exist. */
export function productVars(cwd: string): string[] {
  let text = "";
  try {
    text = readProduct(cwd).replace(/(^|\s)#.*$/gm, "");
  } catch {
    // no product.yaml, or a file that does not read: loadProduct says which, in its own words
  }
  return [...new Set([...text.matchAll(/\$([A-Z_][A-Z0-9_]*)/g)].map((m) => m[1] as string))];
}
