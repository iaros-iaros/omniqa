import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isMap, parse, parseDocument } from "yaml";
import { DEVICE_PLATFORMS, type DevicePlatform } from "./config.ts";

/** A cookie set on every browser context before its first navigation: what the product stores when a cookie banner is answered. */
export interface SeedCookie {
  name: string;
  value: string;
  /** Default: the environment url's host. */
  domain?: string;
  /** Default `/`. */
  path?: string;
}

/** A localStorage item set on every page of the environment's origin before it loads: what the product stores when a news modal is dismissed. */
export interface SeedItem {
  key: string;
  value: string;
}

export interface Environment {
  /** Base URL. May contain {placeholders} resolved by resolveEnvironmentUrl. */
  url: string;
  /** production: the same powers as dev behind its deny list, heals and new tests reach git through pull requests only. Default dev. */
  tier: "prod" | "dev";
  /**
   * true: replay the recordings, model calls only for a step without one or one that misses (the cached mode). false: every run plans each step through the executor and verifies each assert through the verifier, the recordings staying the reference (agentic runs, the user's trial since 2026-10-23). Default: false where explore is on, true where it is off; false needs explore.
   * Said per device, a project of omniqa.config.ts by its name (`{ desktop: false, mobile: true }`, what omniqa init writes), where a device the line does not name is false; one value is every device's, and without explore it is true whichever devices the line names. `replays` reads it.
   */
  replay: boolean | Record<string, boolean>;
  /** First runs and heals allowed here: the model may plan a step without a recording and re-plan one whose recording misses. Default true on both tiers; false makes the environment replay-only. */
  explore: boolean;
  /** false makes the environment read-only: the agent may navigate, scroll, wait, search and follow links, nothing else. Default true. */
  mutations: boolean;
  /** Optional substrings of URLs or action text the executor must refuse. Default none. */
  deny: string[];
  /** The app each device project opens in this environment, by platform: a bundle id, package name or build path. Falls back to the project's `app`. */
  apps?: Partial<Record<DevicePlatform, string>>;
  /** Cookies seeded on every browser context (tests, the authoring session, the crawler) before the first page; values may be $VAR references. Default none. */
  cookies: SeedCookie[];
  /** localStorage items seeded the same way. Default none. */
  localStorage: SeedItem[];
  /** How API tests reach this environment: `request` is the `api` fixture's own client (Bun's fetch with a cookie jar); `page` issues them through a page that opened the url first, sharing its cookies and user agent (a host behind bot management serves browsers only). Default: page on the production tier, request otherwise. */
  api: { mode: ApiMode };
  /**
   * The site sits behind HTTP authentication (the sign-in prompt of a staging server): the name and the password its
   * challenge is answered with, by every browser context of this environment and by the `api` fixture, on this
   * environment's host alone. The password is a `$VAR` reference. Absent by default: a challenge is then cancelled, and
   * the page is the 401 itself.
   */
  httpAuth?: { username: string; password: string };
  /**
   * The site's certificate is its own (self-signed, or of an authority this machine does not know) and is taken for this
   * environment. Absent by default: a certificate nobody vouches for is refused, on production too.
   */
  ownCertificate?: true;
}

export type ApiMode = "request" | "page";
const API_MODES: ApiMode[] = ["request", "page"];

/** `ownCertificate`: the fixture's own client checks a certificate as Bun does and has no word for one that is the site's own, so such an environment is reached through a page. */
function parseApi(path: string, v: unknown, tier: Environment["tier"], ownCertificate: boolean): Environment["api"] {
  const usual: ApiMode = tier === "prod" || ownCertificate ? "page" : "request";
  if (v === undefined) return { mode: usual };
  if (!isRecord(v)) fail(`${path} must be an object: { mode: request | page }`);
  if (v.mode !== undefined && !API_MODES.includes(v.mode as ApiMode)) fail(`${path}.mode must be ${API_MODES.join(" or ")}`);
  if (v.mode === "request" && ownCertificate) fail(`${path}.mode: request does not reach a site whose certificate is its own (ownCertificate: true): leave api out, or say mode: page, which asks through a page of the browser`);
  return { mode: (v.mode as ApiMode | undefined) ?? usual };
}

const TIERS: Environment["tier"][] = ["prod", "dev"];
/** A tier as a file or a flag says it: `production` is how it was written before it was cut to `prod`. */
export const tierOf = (v: unknown): Environment["tier"] | undefined => (v === "production" ? "prod" : TIERS.find((t) => t === v));

/** Paths the crawler never follows, on top of the user's own list: logging out, deleting and paying are not read-only. */
export const DEFAULT_CRAWL_EXCLUDES = ["/logout", "/sign-out", "/signout", "/delete", "/remove", "/payment", "/pay/", "/checkout", "/billing", "/purchase", "/unsubscribe", "/api/"];

export interface CrawlConfig {
  /** Pages visited at most. Default 50. */
  maxPages: number;
  /** Link depth from the base url. Default 3. */
  maxDepth: number;
  /** Path substrings never followed: the defaults plus `crawl.exclude`. */
  exclude: string[];
  /** Account to log in with before crawling. Default: the first account; undefined when there is none. */
  account?: string;
  /** Where the login form lives. Default /login. */
  loginPath: string;
  /**
   * What a signed-in visitor alone sees: a page (`/account`: a guest is sent elsewhere or refused) or a text (`Sign out`).
   * Where it is named, a sign-in that does not show it is none. Absent by default: a sign-in is then done when its password
   * field is gone, which a product that sends a wrong password back to its start page also shows.
   */
  signedIn?: string;
  /** Paths queued right after the base url, for pages no link leads to (menus rendered on click). */
  seeds: string[];
}

export interface Product {
  name: string;
  environments: Record<string, Environment>;
  /** Account fields with $VAR values are resolved from the environment at load time. */
  accounts: Record<string, Record<string, string>>;
  /** The environments an account exists on, for the accounts that name them (`environments: [prod]`): it is used there alone. */
  accountEnvironments?: Record<string, string[]>;
  roles: string[];
  crawl: CrawlConfig;
  /** Repositories to map: local paths, or git urls cloned shallowly into .omniqa/repos/. */
  repos?: string[];
  /** Repositories of the tests the team already has, apart from the product's: local paths, or git urls cloned shallowly into .omniqa/repos/. Their tests' titles are what is read. */
  test_repos?: string[];
  /** Documentation sources: local files or directories (markdown, HTML, text; PDF through pdftotext) or urls. */
  docs?: string[];
  /** The mailbox whose letters a test reads: a letter's link, its code, what it says. */
  mailbox?: Mailbox;
  /** Free-form sections filled by ingest and crawl, e.g. routes, entities, features. */
  [section: string]: unknown;
}

/** A mailbox on Mailpit's API: where it answers, its sign-in (both or neither), and the address of a test's letters, `{random}` the part each test makes its own. */
export interface Mailbox {
  url: string;
  user?: string;
  password?: string;
  address: string;
}

export const PRODUCT_FILE = join(".omniqa", "product.yaml");

/**
 * product.yaml as the models read it (every executor, verifier, reviewer and generator prompt): the comment on a line that sets
 * tier, explore, mutations or replay is dropped, since it may still describe a value someone has since flipped (`explore: true  #
 * replay only`); every other line, comments included, stays.
 */
// ponytail: block-style lines only; a flow mapping (`prod: { explore: false }  # …`) keeps its comment.
export const productForModels = (text: string): string => text.replace(/^(\s*(?:tier|explore|mutations|replay):[^#\n]*?)\s+#.*$/gm, "$1");

type Env = Record<string, string | undefined>;

class ProductError extends Error {}

function fail(message: string): never {
  throw new ProductError(`product.yaml: ${message}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringList(path: string, v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) fail(`${path} must be a list of strings`);
  return v as string[];
}

function parseApps(path: string, v: unknown): Partial<Record<DevicePlatform, string>> {
  if (!isRecord(v)) fail(`${path} must be a mapping of platform to app`);
  const apps: Partial<Record<DevicePlatform, string>> = {};
  for (const [platform, app] of Object.entries(v)) {
    if (!DEVICE_PLATFORMS.includes(platform as DevicePlatform)) fail(`${path}.${platform} is not a platform; known: ${DEVICE_PLATFORMS.join(", ")}`);
    if (typeof app !== "string" || app === "") fail(`${path}.${platform} must be a bundle id, package name or build path`);
    apps[platform as DevicePlatform] = app;
  }
  return apps;
}

/** A string field, or a `$VAR` reference resolved from the environment (the shape account fields use). */
function resolveVar(path: string, raw: unknown, env: Env): string {
  const value = typeof raw === "string" ? raw : String(raw);
  if (!value.startsWith("$")) return value;
  const key = value.slice(1);
  const resolved = env[key];
  if (resolved === undefined) fail(`${path} references ${key}, which is not set in the environment`);
  return resolved;
}

function parseSeedCookies(path: string, v: unknown, env: Env): SeedCookie[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(`${path} must be a list of { name, value, domain?, path? }`);
  return v.map((raw, i) => {
    const at = `${path}[${i}]`;
    if (!isRecord(raw)) fail(`${at} must be an object with name and value`);
    if (typeof raw.name !== "string" || raw.name === "") fail(`${at}.name is required`);
    if (raw.value === undefined) fail(`${at}.value is required`);
    const cookie: SeedCookie = { name: raw.name, value: resolveVar(`${at}.value`, raw.value, env) };
    for (const key of ["domain", "path"] as const) {
      if (raw[key] === undefined) continue;
      if (typeof raw[key] !== "string" || raw[key] === "") fail(`${at}.${key} must be a string`);
      cookie[key] = raw[key];
    }
    return cookie;
  });
}

function parseSeedItems(path: string, v: unknown, env: Env): SeedItem[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(`${path} must be a list of { key, value }`);
  return v.map((raw, i) => {
    const at = `${path}[${i}]`;
    if (!isRecord(raw)) fail(`${at} must be an object with key and value`);
    if (typeof raw.key !== "string" || raw.key === "") fail(`${at}.key is required`);
    if (raw.value === undefined) fail(`${at}.value is required`);
    return { key: raw.key, value: resolveVar(`${at}.value`, raw.value, env) };
  });
}

function parseHttpAuth(path: string, v: unknown, env: Env): Environment["httpAuth"] {
  if (v === undefined) return undefined;
  if (!isRecord(v) || v.username === undefined || v.password === undefined) fail(`${path} must be { username, password }: the name and the password the site's sign-in prompt takes, the password as a $VAR reference`);
  if (typeof v.password !== "string" || !v.password.startsWith("$")) fail(`${path}.password must be a $VAR reference (the name of an environment variable): product.yaml is tracked in git and shown to the models`);
  return { username: resolveVar(`${path}.username`, v.username, env), password: resolveVar(`${path}.password`, v.password, env) };
}

/** `replay`: one value for every device, or a device's name with its value each; absent, what `explore` leaves. */
function parseReplay(path: string, v: unknown, explore: boolean): Environment["replay"] {
  const needs = (who: string): never => fail(`${path}: replay: false${who} needs explore: true (every step plans through the model, which explore: false forbids), so nothing could run; set replay: true or explore: true`);
  if (v === undefined) return !explore;
  if (typeof v === "boolean") return v || explore ? v : needs("");
  if (!isRecord(v)) fail(`${path}.replay must be true or false, or a device's name with true or false each: { desktop: false, mobile: true }`);
  for (const [device, on] of Object.entries(v)) {
    if (typeof on !== "boolean") fail(`${path}.replay.${device} must be true or false`);
    if (!on && !explore) needs(` for ${device}`);
  }
  return explore ? (v as Record<string, boolean>) : true;
}

/** Whether a device (a project of omniqa.config.ts, by its name) replays its recordings on an environment: what the environment's `replay` says of it, false for one its line does not name. */
export const replays = (e: Pick<Environment, "replay">, device: string): boolean => (typeof e.replay === "boolean" ? e.replay : e.replay[device] ?? false);

/** `replay` in a line's words: `on`, `off`, or each device's (`desktop off, mobile on`). */
export const replayWords = (replay: Environment["replay"]): string => (typeof replay === "boolean" ? (replay ? "on" : "off") : Object.entries(replay).map(([device, on]) => `${device} ${on ? "on" : "off"}`).join(", ") || "off");

function parseEnvironment(name: string, v: unknown, env: Env): Environment {
  const path = `environments.${name}`;
  if (!isRecord(v)) fail(`${path} must be an object`);
  if (typeof v.url !== "string" || v.url === "") fail(`${path}.url is required`);
  if (v.tier !== undefined && tierOf(v.tier) === undefined) fail(`${path}.tier must be ${TIERS.join(" or ")}`);
  for (const flag of ["explore", "mutations", "ownCertificate"] as const) {
    if (v[flag] !== undefined && typeof v[flag] !== "boolean") fail(`${path}.${flag} must be true or false`);
  }
  const tier = tierOf(v.tier) ?? "dev";
  const explore = (v.explore as boolean | undefined) ?? true;
  const replay = parseReplay(path, v.replay, explore);
  const httpAuth = parseHttpAuth(`${path}.httpAuth`, v.httpAuth, env);
  return {
    url: v.url,
    tier,
    replay,
    explore,
    mutations: (v.mutations as boolean | undefined) ?? true,
    deny: stringList(`${path}.deny`, v.deny),
    ...(v.apps === undefined ? {} : { apps: parseApps(`${path}.apps`, v.apps) }),
    cookies: parseSeedCookies(`${path}.cookies`, v.cookies, env),
    localStorage: parseSeedItems(`${path}.localStorage`, v.localStorage, env),
    api: parseApi(`${path}.api`, v.api, tier, v.ownCertificate === true),
    ...(httpAuth === undefined ? {} : { httpAuth }),
    ...(v.ownCertificate === true ? { ownCertificate: true as const } : {}),
  };
}

/** What of a product no line, transcript or report may show: every value of its accounts, the sign-in of each environment that sits behind HTTP authentication, and the mailbox's. */
export function productSecrets(product: Pick<Product, "accounts" | "environments" | "mailbox">): string[] {
  const mailbox = product.mailbox?.password === undefined ? [] : [product.mailbox.user ?? "", product.mailbox.password];
  return [...new Set([...Object.values(product.accounts).flatMap((fields) => Object.values(fields)), ...Object.values(product.environments).flatMap((e) => (e.httpAuth === undefined ? [] : [e.httpAuth.username, e.httpAuth.password])), ...mailbox])];
}

export const MAILBOX_SHAPE = 'mailbox: { url: $MAILPIT_BASE_URL, user: $MAILPIT_USER, password: $MAILPIT_PASS, address: "qa_{random}@$MAIL_DOMAIN" }';

/**
 * `mailbox:` as written, its variables set: the shape is checked on what is written, so the plan stage, which reads a variable
 * not set yet as empty, still loads it.
 * ponytail: Mailpit's API only; a `kind:` beside url once another service is wanted.
 */
function parseMailbox(v: unknown, env: Env): Mailbox | undefined {
  if (v === undefined) return undefined;
  if (!isRecord(v)) fail(`mailbox must be a mapping: ${MAILBOX_SHAPE}`);
  if (v.url === undefined || v.address === undefined) fail(`mailbox needs url and address: ${MAILBOX_SHAPE}`);
  if ((v.user === undefined) !== (v.password === undefined)) fail("mailbox.user and mailbox.password go together: the sign-in of the mailbox's API, or neither");
  if (v.password !== undefined && (typeof v.password !== "string" || !v.password.startsWith("$"))) fail("mailbox.password must be a $VAR reference (the name of an environment variable): product.yaml is tracked in git and shown to the models");
  const url = String(v.url);
  if (!url.startsWith("$") && !/^https?:$/.test(URL.parse(url)?.protocol ?? "")) fail(`mailbox.url must be the http(s) address of the mailbox's API, or a $VAR reference: ${JSON.stringify(url)}`);
  const written = String(v.address);
  if (!/^[^@\s]*\{random\}[^@\s]*@[^@\s]+$/.test(written)) fail(`mailbox.address must be an address with {random} where each test's own part goes (demo_{random}@$MAIL_DOMAIN): ${JSON.stringify(written)}`);
  const address = written.replace(/\$([A-Z_][A-Z0-9_]*)/g, (_, name: string) => resolveVar("mailbox.address", `$${name}`, env));
  return { url: resolveVar("mailbox.url", url, env), ...(v.user === undefined ? {} : { user: resolveVar("mailbox.user", v.user, env), password: resolveVar("mailbox.password", v.password, env) }), address };
}

/** The accounts with their fields, and where those that say so exist: `environments` is no field, so no value a line hides. */
function parseAccounts(v: unknown, env: Env, known: string[]): { accounts: Record<string, Record<string, string>>; on: Record<string, string[]> } {
  const accounts: Record<string, Record<string, string>> = {};
  const on: Record<string, string[]> = {};
  if (v === undefined) return { accounts, on };
  if (!isRecord(v)) fail("accounts must be an object");
  for (const [name, fields] of Object.entries(v)) {
    if (!isRecord(fields)) fail(`accounts.${name} must be an object`);
    accounts[name] = {};
    for (const [field, raw] of Object.entries(fields)) {
      if (field !== "environments") accounts[name][field] = resolveVar(`accounts.${name}.${field}`, raw, env);
      else for (const where of (on[name] = stringList(`accounts.${name}.environments`, raw))) if (!known.includes(where)) fail(`accounts.${name}.environments names ${where}, which is not an environment (${known.join(", ")})`);
    }
  }
  return { accounts, on };
}

/** Whether an account is used on an environment: on every one, unless it names those it exists on. */
export const accountOn = (product: Pick<Product, "accountEnvironments">, account: string, environment: string): boolean => product.accountEnvironments?.[account]?.includes(environment) ?? true;

/** Where an account that names its environments exists, as the reason it is not used elsewhere: `on prod only`. */
export const onlyOn = (product: Pick<Product, "accountEnvironments">, account: string): string => `on ${(product.accountEnvironments?.[account] ?? []).join(", ")} only`;

/** An account as a model reads it: the names of its fields (never a value), where it exists when that is some environments, and its line's note. */
export const describeAccount = (product: Pick<Product, "accounts" | "accountEnvironments">, name: string, note?: string): string =>
  `${name} (${[Object.keys(product.accounts[name] ?? {}).join(", "), ...(product.accountEnvironments?.[name] === undefined ? [] : [onlyOn(product, name)]), ...(note === undefined ? [] : [note])].join("; ")})`;

/** What the comment of each account's line says (its role, what it is for), from product.yaml's text as readProduct gives it. */
export function accountNotes(text: string): Record<string, string> {
  const accounts = parseDocument(text).get("accounts", true);
  if (!isMap(accounts)) return {};
  return Object.fromEntries(accounts.items.flatMap((pair) => {
    const note = (pair.value as { comment?: string | null } | null)?.comment?.trim();
    return note === undefined || note === "" ? [] : [[String((pair.key as { value?: unknown }).value), note]];
  }));
}

function positiveInt(path: string, v: unknown, fallback: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) fail(`${path} must be a positive integer`);
  return v;
}

function parseCrawl(v: unknown, accounts: Record<string, unknown>): CrawlConfig {
  if (v !== undefined && !isRecord(v)) fail("crawl must be an object");
  const c = v ?? {};
  const first = Object.keys(accounts)[0];
  const account = typeof c.account === "string" ? c.account : first;
  if (account !== undefined && !(account in accounts)) fail(`crawl.account ${JSON.stringify(account)} is not in accounts`);
  if (c.login_path !== undefined && typeof c.login_path !== "string") fail("crawl.login_path must be a string");
  if (c.signed_in !== undefined && (typeof c.signed_in !== "string" || c.signed_in.trim() === "")) fail('crawl.signed_in must be a path ("/account") or a text ("Sign out") that a signed-in visitor alone sees');
  const crawl: CrawlConfig = {
    maxPages: positiveInt("crawl.max_pages", c.max_pages, 50),
    maxDepth: positiveInt("crawl.max_depth", c.max_depth, 3),
    exclude: [...DEFAULT_CRAWL_EXCLUDES, ...stringList("crawl.exclude", c.exclude)],
    loginPath: (c.login_path as string | undefined) ?? "/login",
    seeds: stringList("crawl.seeds", c.seeds),
  };
  if (account !== undefined) crawl.account = account;
  if (c.signed_in !== undefined) crawl.signedIn = (c.signed_in as string).trim();
  return crawl;
}

/** Parse product.yaml text. `env` supplies values for $VAR account fields. */
export function parseProduct(text: string, env: Env): Product {
  const doc: unknown = parse(text);
  if (!isRecord(doc)) fail("top level must be a mapping");
  const { name, environments, accounts, roles, crawl, repos, test_repos, docs, mailbox, ...sections } = doc;
  if (typeof name !== "string" || name === "") fail('"name" is required');
  if (!isRecord(environments) || Object.keys(environments).length === 0) fail('"environments" needs at least one entry');
  const parsedEnvironments: Record<string, Environment> = {};
  for (const [envName, raw] of Object.entries(environments)) parsedEnvironments[envName] = parseEnvironment(envName, raw, env);
  const parsed = parseAccounts(accounts, env, Object.keys(parsedEnvironments));
  const box = parseMailbox(mailbox, env);
  return {
    ...sections,
    name,
    environments: parsedEnvironments,
    accounts: parsed.accounts,
    ...(Object.keys(parsed.on).length === 0 ? {} : { accountEnvironments: parsed.on }),
    roles: stringList("roles", roles),
    crawl: parseCrawl(crawl, isRecord(accounts) ? accounts : {}),
    ...(repos === undefined ? {} : { repos: stringList("repos", repos) }),
    ...(test_repos === undefined ? {} : { test_repos: stringList("test_repos", test_repos) }),
    ...(docs === undefined ? {} : { docs: stringList("docs", docs) }),
    ...(box === undefined ? {} : { mailbox: box }),
  };
}

/** Read `<dir>/.omniqa/product.yaml`, with the accounts of `.omniqa/test-accounts.yaml`. */
export async function loadProduct(dir: string, env: Env = process.env): Promise<Product> {
  return parseProduct(readProduct(dir), env);
}

/** `.omniqa/test-accounts.yaml`: the accounts OmniQA signs in with, each field the name of a variable of .env. Committed; the values stay in .env. */
export const ACCOUNTS_FILE = join(".omniqa", "test-accounts.yaml");

const ACCOUNTS_HEAD = `# The accounts OmniQA signs in with: what each sign-in takes, an email, a username or a phone, with a password or a one-time code (code).
# A password or a code names a variable of .env and is never written here; who signs in may be written as it is.
# environments: [prod] names the environments an account exists on; an account without it is on every one.
# On an environment that allows mutations, a test may change or delete what these accounts own.
`;
/** The fields that say who signs in, as the login step reads them: the one kind of value the file may hold as it is. */
const WHO = ["email", "username", "login", "user", "phone"];
/** A name as the keys step reads one off the text (capitals, digits and _): any other would be a variable no step asks for. */
const VARIABLE = /^\$[A-Z_][A-Z0-9_]*$/;
const ACCOUNTS_SHAPE = "each account is a name with its fields (whatever its sign-in takes), each field the name of a variable of .env: demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }";

/** The file's accounts as its document; undefined for a file that names none. A file that is not the shape throws one line that names the entry, never a value. */
function accountsDocument(text: string): ReturnType<typeof parseDocument> | undefined {
  const doc = parseDocument(text);
  if (doc.errors[0] !== undefined) throw new Error(`test-accounts.yaml: ${doc.errors[0].message.split("\n")[0]}; ${ACCOUNTS_SHAPE}`);
  if (doc.contents === null) return undefined;
  if (!isMap(doc.contents)) throw new Error(`test-accounts.yaml: ${ACCOUNTS_SHAPE}`);
  for (const [name, fields] of Object.entries(doc.toJS() as Record<string, unknown>)) {
    if (!isRecord(fields)) throw new Error(`test-accounts.yaml: ${name}: ${ACCOUNTS_SHAPE}`);
    for (const [field, value] of Object.entries(fields)) {
      if (field === "environments") {
        if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v !== "")) throw new Error(`test-accounts.yaml: ${name}.environments must be a list of environment names: environments: [prod]`);
      } else if (WHO.includes(field) && !(typeof value === "string" && value.startsWith("$"))) {
        if (typeof value !== "string" || value.trim() === "") throw new Error(`test-accounts.yaml: ${name}.${field} must be $NAME, the name of a variable of .env in capitals, or the value in quotes`);
      } else if (typeof value !== "string" || !VARIABLE.test(value)) {
        throw new Error(`test-accounts.yaml: ${name}.${field} must be $NAME, the name of a variable of .env in capitals: only who signs in (${WHO.join(", ")}) is written as it is`);
      }
    }
  }
  return doc.contents.items.length === 0 ? undefined : doc;
}

/**
 * product.yaml's text with the accounts of test-accounts.yaml set into its `accounts`, each line with its comment (a role is
 * read there): both files' accounts are read, and the file's entry is the one read for a name they share. The comments of
 * product.yaml stay. A file that names no account leaves the text as it is, to the letter.
 */
export function mergeAccounts(product: string, accounts: string): string {
  const file = accountsDocument(accounts);
  if (file === undefined || !isMap(file.contents)) return product;
  const doc = parseDocument(product);
  // A product.yaml that does not read is parseProduct's to refuse, in its own words.
  if (doc.errors.length > 0 || !isMap(doc.contents)) return product;
  let into = doc.get("accounts", true);
  if (into === undefined || (into as { value?: unknown }).value === null) doc.set("accounts", (into = doc.createNode({})));
  if (!isMap(into)) return product;
  into.flow = false;
  for (const pair of file.contents.items) {
    if (into.has(pair.key)) into.set(pair.key, pair.value);
    else into.add(pair);
  }
  return doc.toString({ lineWidth: 0 });
}

/**
 * product.yaml as every reader takes it: its text with the accounts of `.omniqa/test-accounts.yaml` (mergeAccounts). What is
 * handed on from here (parseProduct, the test process, a model's prompt) names the accounts as product.yaml did when it held them.
 */
// ponytail: read synchronously, since the test process's readers are; two small files a command.
export function readProduct(dir: string): string {
  const file = join(dir, PRODUCT_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    fail(`not found at ${file}`);
  }
  let accounts: string;
  try {
    accounts = readFileSync(join(dir, ACCOUNTS_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return text;
    throw err;
  }
  return mergeAccounts(text, accounts);
}

/** The accounts of the file, each field that names a variable as that name; none without the file. A value written as it is is no variable. */
export async function readAccounts(dir: string): Promise<Record<string, Record<string, string>>> {
  const text = await readFile(join(dir, ACCOUNTS_FILE), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  const accounts = (accountsDocument(text)?.toJS() ?? {}) as Record<string, Record<string, unknown>>;
  return Object.fromEntries(Object.entries(accounts).map(([name, fields]) => [name, Object.fromEntries(Object.entries(fields).flatMap(([field, value]) => (typeof value === "string" && VARIABLE.test(value) ? [[field, value.slice(1)]] : [])))]));
}

/**
 * An account for the file: its fields as names of variables, who signs in as it is where that is known (`values`), the
 * environments it exists on, and what its line's comment says (its role, where its values are written).
 */
export interface AccountEntry {
  name: string;
  fields: Record<string, string>;
  values?: Record<string, string>;
  environments?: string[];
  note?: string;
}

/** A key as YAML reads it back: a plain word as it is, anything else quoted. */
const yamlKey = (key: string): string => (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && !/^(true|false|null)$/i.test(key) ? key : JSON.stringify(key));

/**
 * Add the accounts the file does not name yet, at its end: what its owner wrote there (a role, a name changed) is never
 * rewritten. Resolves to the names added; none leaves the file untouched.
 */
export async function addAccounts(dir: string, accounts: AccountEntry[]): Promise<string[]> {
  const file = join(dir, ACCOUNTS_FILE);
  const before = await readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  const known = new Set(Object.keys(await readAccounts(dir)));
  const added = accounts.filter((a) => !known.has(a.name) && known.add(a.name));
  if (added.length === 0) return [];
  await mkdir(dirname(file), { recursive: true });
  const entry = (a: AccountEntry): string[] => [
    ...Object.entries(a.values ?? {}).map(([field, value]) => `${yamlKey(field)}: ${JSON.stringify(value)}`),
    ...Object.entries(a.fields).map(([field, name]) => `${yamlKey(field)}: $${name}`),
    ...(a.environments === undefined || a.environments.length === 0 ? [] : [`environments: [${a.environments.map(yamlKey).join(", ")}]`]),
  ];
  const lines = added.map((a) => `${yamlKey(a.name)}: { ${entry(a).join(", ")} }${a.note === undefined ? "" : `   # ${a.note.replace(/\s*\n\s*/g, " ")}`}\n`);
  await writeFile(file, `${before === undefined ? ACCOUNTS_HEAD : before.endsWith("\n") || before === "" ? before : `${before}\n`}${lines.join("")}`);
  return added.map((a) => a.name);
}

/** `.omniqa/approved-hosts.yaml`: the hosts the product links to or asks beside its own. */
export const HOSTS_FILE = join(".omniqa", "approved-hosts.yaml");

/** What its owner allows on a host the product links to; off until they say otherwise. */
export interface LinkedHost {
  /** A test's steps may open it: a mail catcher, a sign-in on another host. */
  tests: boolean;
}

const HOSTS_HEAD = `# The hosts this product links to or asks beside its own, gathered by omniqa knowledge build and kept up by omniqa sync.
# Each starts switched off. tests: true lets a test's steps open the host (a mail catcher, a sign-in on another
# host).
`;
/** A host as the file names it: lower-cased, with its port where it is an address or localhost (another port there is another service). */
const hostKey = (host: string): string => host.trim().toLowerCase();
/** A name or an address, with or without a port: what a switch can be said for. A url, a path or a pattern is none. */
const HOST = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

/** The linked hosts of a project and their switches; none without the file. A switch left out is off. */
export async function readHosts(dir: string): Promise<Record<string, LinkedHost>> {
  const text = await readFile(join(dir, HOSTS_FILE), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  return text === undefined ? {} : parseHosts(text);
}

/** The hosts of the file that are switched on: what a test's steps may open. */
export const switchedOn = (hosts: Record<string, LinkedHost>): string[] => Object.entries(hosts).filter(([, switches]) => switches.tests).map(([host]) => host);

/** The text of `.omniqa/approved-hosts.yaml` as hosts and their switches. */
export function parseHosts(text: string): Record<string, LinkedHost> {
  const shape = "each host has tests: true or false";
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (err) {
    throw new Error(`approved-hosts.yaml: ${(err as Error).message.split("\n")[0]}; ${shape}`, { cause: err });
  }
  if (doc === null || doc === undefined) return {};
  if (!isRecord(doc)) throw new Error(`approved-hosts.yaml: ${shape}`);
  const hosts: Record<string, LinkedHost> = {};
  for (const [host, switches] of Object.entries(doc)) {
    const s = switches ?? {};
    // A switch said for what is no host would open nothing and close nothing, and its owner would not know why.
    if (!HOST.test(hostKey(host))) throw new Error(`approved-hosts.yaml: ${JSON.stringify(host)} is not a host: a name (auth.partner.example) or an address with its port (127.0.0.1:8025)`);
    // The security switch an older OmniQA wrote beside it is not read, whatever it says.
    if (!isRecord(s) || (s.tests !== undefined && typeof s.tests !== "boolean")) throw new Error(`approved-hosts.yaml: ${host}: ${shape}`);
    hosts[hostKey(host)] = { tests: s.tests === true };
  }
  return hosts;
}

/**
 * Add the hosts a build found that the file does not name yet, each switched off, at the end of the file: what its owner
 * wrote there (a switch, a note) is never rewritten. Resolves to the hosts added, sorted; none leaves the file untouched.
 */
export async function addHosts(dir: string, found: string[]): Promise<string[]> {
  const known = await readHosts(dir);
  const added = [...new Set(found.map(hostKey).filter((host) => HOST.test(host) && !Object.hasOwn(known, host)))].toSorted();
  if (added.length === 0) return [];
  const file = join(dir, HOSTS_FILE);
  const before = await readFile(file, "utf8").catch(() => undefined);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${before === undefined ? HOSTS_HEAD : before.endsWith("\n") || before === "" ? before : `${before}\n`}${added.map((host) => `${/^[a-z0-9]/.test(host) ? host : JSON.stringify(host)}:\n  tests: false\n`).join("")}`);
  return added;
}

/** Fill {placeholder} segments of an environment url, e.g. {branch}. Throws when a value is missing. */
export function resolveEnvironmentUrl(environment: Environment, vars: Record<string, string>): string {
  return environment.url.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = vars[key];
    if (value === undefined) fail(`environment url needs a value for {${key}}`);
    return value;
  });
}

/** The environment a run targets: the named one, else the first dev-tier one with explore on, else the first with explore on, else the first. */
export function selectEnvironment(product: Product, name?: string): { name: string; environment: Environment } {
  const entries = Object.entries(product.environments);
  if (name !== undefined) {
    const environment = product.environments[name];
    if (environment === undefined) fail(`unknown environment ${JSON.stringify(name)}; known: ${entries.map(([n]) => n).join(", ")}`);
    return { name, environment };
  }
  // Both tiers explore by default, so a run that names no environment stays on the dev tier: production is where a named run goes.
  const [first, environment] = entries.find(([, e]) => e.explore && e.tier === "dev") ?? entries.find(([, e]) => e.explore) ?? (entries[0] as [string, Environment]);
  return { name: first, environment };
}

/** The environment of one tier a command works on: the named one when it is of that tier, else the tier's first with explore on, else its first; undefined when the product has none of that tier. An unknown name throws. */
export function tierEnvironment(product: Product, tier: Environment["tier"], name?: string): { name: string; environment: Environment } | undefined {
  if (name !== undefined) selectEnvironment(product, name);
  const of = Object.entries(product.environments).filter(([, e]) => e.tier === tier);
  const found = of.find(([n]) => n === name) ?? of.find(([, e]) => e.explore) ?? of[0];
  return found === undefined ? undefined : { name: found[0], environment: found[1] };
}
