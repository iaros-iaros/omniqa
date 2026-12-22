import { join } from "node:path";
import type { ApiCall, APIRequestContext, APIResponse } from "@omniqa/browser";
import { parseProduct, readProduct, redactor, selectEnvironment, type Environment, type Tier } from "@omniqa/core";

/** `tests/dev/api/_auth.ts`: where the generated login and sign-up helpers of one tier's tests live. One a tier: a stage and production may sign in differently. */
export const authFile = (testDir: string, tier: Tier): string => join(testDir, tier, "api", "_auth.ts");
export const AUTH_MARK = "// omniqa login: ";
export const SIGNUP_MARK = "// omniqa signup: ";

/** How a throwaway account is created, written once a tier by omniqa write's write_signup from crawl/forms.md and api/auth.md into the tier's _auth.ts. */
export interface SignUpSpec {
  method: string;
  path: string;
  /** How the fields travel: a JSON body or a form body. */
  body: "json" | "form";
  /** Request field → `email`, `password` or `username` (generated per sign-up), else a literal sent as is (`"18"`). */
  fields: Record<string, string>;
  /** Same-origin requests made first on the same context, their cookies kept: the login's prelude. */
  before?: { method: string; path: string }[];
  /** The generated email's domain. Default example.com. */
  emailDomain?: string;
  /** How the account deletes itself with its own session after the test: `{id}` in the path takes the shallowest `idKey` field of the sign-up answer, `fields` (like the sign-up's: the account's own email, password or username, else a literal) travel the way the sign-up's do, the confirmation a product asks for. write_signup keeps it once its trial account deleted itself this way. */
  teardown?: { method: string; path: string; idKey: string; fields?: Record<string, string> };
}

/** The marked line among a file's first lines, parsed; undefined when absent or malformed. */
function markedJson(text: string, mark: string): unknown {
  const line = text.split("\n").slice(0, 3).find((l) => l.startsWith(mark));
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line.slice(mark.length));
  } catch {
    return undefined;
  }
}

/** The sign-up spec a generated _auth.ts carries on one of its first lines, or undefined. */
export function parseSignUp(text: string): SignUpSpec | undefined {
  const spec = markedJson(text, SIGNUP_MARK) as SignUpSpec | undefined;
  if (spec === undefined || typeof spec.method !== "string" || typeof spec.path !== "string" || (spec.body !== "json" && spec.body !== "form") || typeof spec.fields !== "object" || spec.fields === null) return undefined;
  const out: SignUpSpec = { method: spec.method, path: spec.path, body: spec.body, fields: spec.fields };
  if (Array.isArray(spec.before)) out.before = spec.before.filter((b) => typeof b?.method === "string" && typeof b.path === "string");
  if (typeof spec.emailDomain === "string" && spec.emailDomain !== "") out.emailDomain = spec.emailDomain;
  const t = spec.teardown;
  if (typeof t?.method === "string" && typeof t.path === "string" && t.path.includes("{id}") && typeof t.idKey === "string") out.teardown = { method: t.method, path: t.path, idKey: t.idKey, ...(typeof t.fields === "object" && t.fields !== null ? { fields: t.fields } : {}) };
  return out;
}

/** The login mark's JSON, unvalidated (writer.ts validates it as a LoginSpec). */
export const loginJson = (text: string): unknown => markedJson(text, AUTH_MARK);

/** The requests the sign-in of a generated _auth.ts makes: its prelude, then the login itself. */
export function signInRequests(authText: string | undefined): { method: string; path: string }[] {
  const spec = authText === undefined ? undefined : (loginJson(authText) as { method?: unknown; path?: unknown; before?: unknown } | null | undefined);
  if (spec === undefined || spec === null || typeof spec.method !== "string" || typeof spec.path !== "string") return [];
  const before = Array.isArray(spec.before) ? (spec.before as { method?: unknown; path?: unknown }[]).filter((b): b is { method: string; path: string } => typeof b?.method === "string" && typeof b.path === "string") : [];
  return [...before, { method: spec.method, path: spec.path }];
}

/**
 * The api fixture on an environment that says `mutations: false`: what reads leaves (GET, HEAD, OPTIONS), and so does the
 * sign-in of the project's own helper (`signIn`), which changes nothing a test could not see; any other request is refused
 * before it leaves, as an agent's step is there. A test planned for a tier that takes
 * changes reaches a read-only environment by a flag, or by an edit.
 */
export function readOnlyApi(api: APIRequestContext, environment: string, signIn: { method: string; path: string }[]): APIRequestContext {
  const pathOf = (path: string): string => URL.parse(path, "http://site.invalid")?.pathname ?? path;
  const gate = (call: ApiCall, fixed?: string): ApiCall => async (path, o) => {
    const method = (fixed ?? o?.method ?? "GET").toUpperCase();
    const reads = ["GET", "HEAD", "OPTIONS"].includes(method);
    if (!reads && !signIn.some((r) => r.method.toUpperCase() === method && pathOf(r.path) === pathOf(path))) throw new Error(`api: ${method} ${path} would change environment ${JSON.stringify(environment)}, which is read-only (mutations: false in product.yaml)`);
    return call(path, o);
  };
  return { ...api, fetch: gate(api.fetch), post: gate(api.post, "POST"), put: gate(api.put, "PUT"), patch: gate(api.patch, "PATCH"), delete: gate(api.delete, "DELETE") };
}

/** A request client that tells `heard` of every answer: the request's method, and the answer. */
export function heardApi(api: APIRequestContext, heard: (method: string, response: APIResponse) => void): APIRequestContext {
  const hear = (call: ApiCall, fixed?: string): ApiCall => async (path, o) => {
    const response = await call(path, o);
    heard((fixed ?? o?.method ?? "GET").toUpperCase(), response);
    return response;
  };
  return { ...api, fetch: hear(api.fetch), get: hear(api.get, "GET"), post: hear(api.post, "POST"), put: hear(api.put, "PUT"), patch: hear(api.patch, "PATCH"), delete: hear(api.delete, "DELETE"), head: hear(api.head, "HEAD") };
}

export interface SignUpResult {
  /** Unjudged: a test asserts the status it expects (201, or 409 for a registered email). */
  response: APIResponse;
  email: string;
  password: string;
  /** The username sent where the spec maps one; with the email and the password, what a report redacts. */
  username: string;
  /** The account's id where the answer holds one: the shallowest field the teardown names (`idKey`), `id` without a teardown. What an admin action acts on. */
  id?: string;
}

/** The environment a sign-up targets, by name: one whose mutations are on gets a throwaway account, on either tier. */
export interface SignUpWhere {
  name: string;
  environment: Pick<Environment, "tier" | "mutations">;
}

const rand = (n: number): string => Math.random().toString(36).slice(2, 2 + n).padEnd(n, "x");

/** Throwaway credentials: a unique local part, a password with upper and lower case letters, digits and a symbol. Never logged by anything in omniqa. */
export function throwawayCredentials(emailDomain = "example.com"): { email: string; password: string; username: string } {
  const username = `omniqa_${Date.now().toString(36)}${rand(6)}`;
  return { email: `${username}@${emailDomain}`, password: `Oq!${rand(8)}${Date.now().toString(36).toUpperCase()}9`, username };
}

/** What tearing a throwaway account down did, as a line for the report: deleted, or left and why. */
export interface Teardown {
  deleted: boolean;
  message: string;
}

/** The deletions owed per request context: one for each account signUpWith created on it with generated credentials. */
const owed = new WeakMap<APIRequestContext, (() => Promise<Teardown>)[]>();

/** A path of the site it is asked on: two slashes, or a slash and a backslash, start with a slash too and name another host. */
export const sitePath = (path: string): boolean => path.startsWith("/") && URL.parse(path, "http://site.invalid")?.host === "site.invalid";

/** The shallowest field named `key` of a JSON answer (breadth-first through objects, never into arrays), as a string. */
// ponytail: a key name, not a path; two fields of that name at the same depth take the first, a dotted path is the upgrade.
function fieldValue(body: unknown, key: string): string | undefined {
  let level = [body];
  while (level.length > 0) {
    const objects = level.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v));
    const hit = objects.map((o) => o[key]).find((v) => typeof v === "string" || typeof v === "number");
    if (hit !== undefined) return String(hit);
    level = objects.flatMap((o) => Object.values(o));
  }
  return undefined;
}

/** A product's answer for a report line: one line, credentials redacted, the first 200 characters. */
export const quoteAnswer = async (r: APIResponse, redact: (s: string) => string): Promise<string> => redact((await r.text().catch(() => "")).replace(/\s+/g, " ").trim()).slice(0, 200);

/** The deletion owed for an account signUpWith just created; its id is read from the sign-up answer now, `value` gives its own credentials. */
async function deletionOf(api: APIRequestContext, spec: SignUpSpec, answer: APIResponse, value: (v: string) => string, redact: (s: string) => string): Promise<() => Promise<Teardown>> {
  const t = spec.teardown;
  if (t === undefined) return async () => ({ deleted: false, message: "left the throwaway account: the sign-up spec in _auth.ts has no teardown" });
  // ponytail: the id comes from the sign-up answer and the deletion rides the session the test ends with, so a test that signs the account out leaves it (a warning); a session call for the id and a fresh login with the kept credentials are the upgrades.
  const id = fieldValue(await answer.json().catch(() => undefined), t.idKey);
  return async () => {
    // An empty id is none: filled in, it would leave the path naming whatever follows it (`/{id}/host/x` is `//host/x`), with the account's credentials in the request.
    if (id === undefined || id === "") return { deleted: false, message: `warning: could not delete the throwaway account: the sign-up answer has no ${JSON.stringify(t.idKey)} field` };
    const data = Object.fromEntries(Object.entries(t.fields ?? {}).map(([k, v]) => [k, value(v)]));
    const r = await api.fetch(t.path.replace("{id}", encodeURIComponent(id)), { method: t.method, ...(Object.keys(data).length === 0 ? {} : spec.body === "json" ? { data } : { form: data }) });
    const answered = await quoteAnswer(r, redact);
    const said = `${t.method} ${t.path} answered HTTP ${r.status()}${answered === "" ? "" : `: ${answered}`}`;
    return r.ok() ? { deleted: true, message: `deleted the throwaway account: ${said}` } : { deleted: false, message: `warning: could not delete the throwaway account: ${said}` };
  };
}

/**
 * Delete the throwaway accounts signUpWith created on `api`, each through its spec's teardown (a spec without one leaves its
 * account); never throws: a deletion that fails comes back as a warning line. The fixtures run it after every test, passed or
 * failed, captureApi and the authoring session before they close; a request context of your own calls it itself.
 */
export async function tearDown(api: APIRequestContext): Promise<Teardown[]> {
  const jobs = owed.get(api) ?? [];
  owed.delete(api);
  const done: Teardown[] = [];
  for (const job of jobs) done.push(await job().catch((err: Error) => ({ deleted: false, message: `warning: could not delete the throwaway account: ${err.message.split("\n")[0]}` })));
  return done;
}

/** Why a sign-up is refused here: mutations off, on either tier; undefined when allowed. */
export function signUpRefusal(where: SignUpWhere): string | undefined {
  return where.environment.mutations ? undefined : `refused: signUp on ${where.name}: mutations are off (mutations: false in product.yaml)`;
}

/** The environment a test process runs on: product.yaml under `rootDir` and OMNIQA_ENV, the way omniqa test picks it. */
export function currentEnvironment(rootDir = process.cwd()): SignUpWhere {
  const { name, environment } = selectEnvironment(parseProduct(readProduct(rootDir), process.env), process.env.OMNIQA_ENV);
  return { name, environment };
}

/**
 * Sign a throwaway account up through the product's endpoint on a request context (the api fixture's, a page's): the prelude
 * first, then the request with generated credentials; `overrides` win (an existing account's email for the taken case). The
 * response comes back unjudged with the credentials. Refused where mutations are off, on either tier. An account
 * created with generated credentials is owed a deletion on `api` (tearDown). `address`, a mailbox's, is the generated email
 * where there is one, so the test reads the account's letters.
 */
export async function signUpWith(api: APIRequestContext, spec: SignUpSpec, overrides: Record<string, string> = {}, where: SignUpWhere = currentEnvironment(), address?: string): Promise<SignUpResult> {
  const refusal = signUpRefusal(where);
  if (refusal !== undefined) throw new Error(refusal);
  const generated = throwawayCredentials(spec.emailDomain);
  const email = overrides.email ?? address ?? generated.email;
  const password = overrides.password ?? generated.password;
  const username = overrides.username ?? generated.username;
  const value = (v: string): string => (v === "email" ? email : v === "password" ? password : v === "username" ? username : v);
  const body: Record<string, string> = { ...Object.fromEntries(Object.entries(spec.fields).map(([k, v]) => [k, value(v)])), ...overrides };
  for (const b of spec.before ?? []) await api.fetch(b.path, { method: b.method });
  const response = await api.fetch(spec.path, { method: spec.method, ...(spec.body === "json" ? { data: body } : { form: body }) });
  // Only an account omniqa generated is ever deleted: one signed up with a given email, password or username (an existing account's) never is.
  const given = Object.keys(overrides).some((k) => ["email", "password", "username"].includes(spec.fields[k] ?? k));
  if (response.ok() && !given) owed.set(api, [...(owed.get(api) ?? []), await deletionOf(api, spec, response, value, redactor([email, password, username]))]);
  const id = response.ok() ? fieldValue(await response.json().catch(() => undefined), spec.teardown?.idKey ?? "id") : undefined;
  return { response, email, password, username, ...(id === undefined ? {} : { id }) };
}
