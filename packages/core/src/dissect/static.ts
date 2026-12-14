import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";

/** One finding with its evidence: `${file}:${line}`. */
export interface Fact {
  value: string;
  file: string;
  line: number;
  /** The heuristic that found it: `express`, `league/route`, `next pages`, `path string`, `prisma`, `phinx`, … */
  detector: string;
  detail?: string;
}

export type ModelKind = "prisma" | "entity" | "migration" | "graphql" | "model" | "schema";
export type IntegrationKind = "payment" | "analytics" | "auth" | "email" | "ai" | "storage" | "messaging" | "other";
export type PipelineKind = "github-actions" | "gitlab-ci" | "dockerfile" | "compose" | "helm" | "other";

export interface StaticFacts {
  /** Page routes; value: the path as declared, placeholders shown as `{name}`. */
  routes: (Fact & { component?: string })[];
  /** API handlers; value: the full path with group prefixes resolved. */
  handlers: (Fact & { method: string; handler?: string; models?: string[] })[];
  models: (Fact & { kind: ModelKind })[];
  /** A middleware or guard name, an auth call, an auth endpoint, or an auth-named file. */
  auth: Fact[];
  flags: Fact[];
  integrations: (Fact & { kind: IntegrationKind })[];
  /** Env var names only, never values. */
  env: (Fact & { count: number })[];
  pipeline: (Fact & { kind: PipelineKind })[];
  tests: (Fact & { count: number })[];
  /** Caps hit and constructs the heuristics do not follow, so the map says what it did not read. */
  skipped: string[];
  /** Files listed; `read` of them opened. */
  files: number;
  read: number;
  ms: number;
}

/** rows: per map section; a dogfooded product's api declares 884 handlers and the cross-reference needs every one of them, so the bound is generous. */
/** Bumped when the rendered sections change shape, so `ingest` rewrites maps of an older format although their commit did not move. */
export const STATIC_FORMAT = 2;
export const STATIC_CAPS = { routeFiles: 300, modelFiles: 300, migrationFiles: 400, controllerFiles: 200, pipelineFiles: 60, envFiles: 20, authFiles: 60, flagFiles: 60, rows: 1_500, fileBytes: 200_000, migrationBytes: 20_000, totalBytes: 150_000_000 };
export type StaticCaps = typeof STATIC_CAPS;

const AUTH_WORD = /(?:^|[^a-z])(?:auth|login|logout|signin|sign-in|signup|sign-up|register|password|session|oauth|sso)/i;
const AUTH_CAMEL = /[a-z](?:Auth|Login|Logout|Sign[Ii]n|Sign[Uu]p|Register|Password|Session|OAuth|SSO)/;
/** "CurrentUserAuth" and "auth.fixture.ts" count; "Processor" does not, although it contains "sso". */
export const isAuthName = (s: string): boolean => AUTH_WORD.test(s) || AUTH_CAMEL.test(s);

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec|cy)\.|Test\.php$|Cest\.php$|_test\.go$|_spec\.rb$|(^|\/)test_[^/]*\.py$/;
const ROUTE_FILE = /route|router|routing|(^|[._-])(api|paths|urls|endpoints)([._-]|$)/i;
const MANIFEST = /^(package\.json|composer\.json|requirements\.txt|pyproject\.toml|Gemfile|go\.mod|Cargo\.toml)$/;
const ENV_FILE = /(^|\/)(\.env\.(example|sample|dist|template)|[^/]*\.env\.(example|sample))$/;
const CONSTANTS_FILE = /(^|\/)constants?\.(php|ts|js|py|rb)$/i;
const PIPELINE: [RegExp, PipelineKind][] = [
  [/^\.github\/workflows\/[^/]+\.ya?ml$/, "github-actions"],
  [/(^|\/)\.gitlab-ci\.ya?ml$|^\.?gitlab\/.*\.ya?ml$/, "gitlab-ci"],
  [/(^|\/)(Dockerfile[^/]*|[^/]+\.Dockerfile)$/, "dockerfile"],
  [/(^|\/)(docker-)?compose[^/]*\.ya?ml$/, "compose"],
  [/(^|\/)Chart\.yaml$/, "helm"],
  [/(^|\/)(Jenkinsfile|\.circleci\/config\.yml|bitbucket-pipelines\.yml|azure-pipelines\.yml|\.travis\.yml)$/, "other"],
];
const MODEL_FILE = /(^|\/)schema\.prisma$|\.(graphql|gql)$|(^|\/)(models?|entities)\//i;
const MIGRATION_FILE = /(^|\/)(migrations?|migrate)\/|\.sql$/i;
const CONTROLLER_FILE = /controller/i;
const FLAG_FILE = /feature|flag|toggle/i;

/** dependency name words → kind; words of five or more letters match as substrings, shorter ones as whole tokens. */
const INTEGRATIONS: [IntegrationKind, string[]][] = [
  ["payment", ["stripe", "braintree", "paypal", "adyen", "paddle", "razorpay", "mollie", "coingate", "upgate", "payscape", "payment", "payout", "billing", "checkout.com"]],
  ["analytics", ["segment", "analytics", "amplitude", "mixpanel", "posthog", "hotjar", "sentry", "datadog", "newrelic", "bugsnag", "gtag", "ga4", "prometheus", "grafana", "voluum"]],
  ["auth", ["passport", "next-auth", "auth0", "oauth", "openid", "jsonwebtoken", "recaptcha", "keycloak", "okta", "cognito", "twitteroauth", "google/apiclient", "clerk", "magic-link", "firebase"]],
  ["email", ["nodemailer", "sendgrid", "mailgun", "postmark", "mailer", "swiftmailer", "phpmailer", "smtp", "qmail", "gmail", "resend", "mailchimp", "mailjet", "mailpit", "ses"]],
  ["ai", ["openai", "anthropic", "grok", "replicate", "elevenlabs", "cohere", "huggingface", "langchain", "gemini", "stability"]],
  ["storage", ["redis", "postgres", "pgsql", "mysql", "mariadb", "mongo", "elasticsearch", "opensearch", "clickhouse", "sqlite", "prisma", "typeorm", "sequelize", "knex", "doctrine", "eloquent", "aws-sdk", "minio", "webdav", "memcached", "dynamodb", "pg", "s3"]],
  ["messaging", ["rabbitmq", "amqp", "kafka", "pubsub", "nats", "bullmq", "celery", "telegram", "slack", "twilio", "discord", "pusher", "socket.io", "comet", "sqs", "bull"]],
];
const SERVICE_WORDS = /^(redis|postgres|postgresql|mysql|mariadb|mongo|mongodb|elasticsearch|opensearch|clickhouse|rabbitmq|kafka|minio|memcached|nats)/;

const NAME = /^[A-Z][A-Z0-9_]+$/;

/** `{id:number}`, `:type(a|b)`, `[slug]`, `[...rest]`, `<int:pk>`, `(?P<name>…)` and `*` shown as `{name}`; route groups and trailing slashes dropped. */
export function displayRoute(path: string): string {
  let p = path.trim().replace(/^\^/, "").replace(/\$$/, "").replace(/\\\//g, "/");
  p = p.replace(/\$\{\s*([\w.]+)\s*\}/g, (_, name: string) => `{${name.split(".").pop()}}`).replace(/\$\{[^}]*\}/g, "{expr}");
  p = p.replace(/\(\?P<(\w+)>[^)]*\)/g, "{$1}");
  p = p.replace(/\{(\w+)(?::[^}]*)?\}/g, "{$1}");
  p = p.replace(/<(?:\w+:)?(\w+)>/g, "{$1}");
  p = p.replace(/:(\w+)(\([^)]*\))?\??/g, "{$1}");
  p = p.replace(/\[\[\.\.\.(\w+)\]\]|\[\.\.\.(\w+)\]|\[(\w+)\]/g, (_, a: string | undefined, b: string | undefined, c: string | undefined) => `{${a ?? b ?? c}}`);
  p = p.replace(/\*+/g, "{rest}");
  p = p.split("/").filter((s) => !/^\(.*\)$/.test(s)).join("/");
  p = p.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (!p.startsWith("/")) p = `/${p}`;
  return p === "" ? "/" : p;
}

const normalized = new Map<string, string>();
/** Every placeholder as `{}`: the key the cross-reference matches on. Remembered, since a cross-reference asks for a path again with every path it compares it to. */
export function normalizeRoute(path: string): string {
  let route = normalized.get(path);
  if (route === undefined) {
    // ponytail: the memory is emptied whole at 100,000 paths; dropping the least recently asked ones alone if one cross-reference ever holds more
    if (normalized.size >= 100_000) normalized.clear();
    route = displayRoute(path).replace(/\{[^}]*\}/g, "{}");
    normalized.set(path, route);
  }
  return route;
}

const extOf = (file: string): string => {
  const name = posix.basename(file);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};
const JS = new Set(["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts", "vue", "svelte"]);
const looksLikeRoute = (p: string) => p.length <= 120 && !/\/\/|[?\\%]/.test(p) && !p.startsWith("/*") && !/\.[a-z0-9]{1,5}$/i.test(p);
const joinPath = (prefix: string, path: string) => `${prefix}/${path}`.replace(/\/{2,}/g, "/");
const uniq = <T>(items: T[]): T[] => [...new Set(items)];

/** Line numbers from match offsets, one newline table per file. */
function lineIndex(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** String literals blanked (same length), so a path or a message never reads as code. */
const unquoted = (text: string): string => text.replace(/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g, (m) => `${m[0]}${" ".repeat(Math.max(0, m.length - 2))}${m[0]}`);

interface Read {
  text: string;
  line: (offset: number) => number;
}

class Reader {
  readonly texts = new Map<string, Read>();
  bytes = 0;
  private readonly dir: string;
  private readonly caps: StaticCaps;
  constructor(dir: string, caps: StaticCaps) {
    this.dir = dir;
    this.caps = caps;
  }
  async read(file: string, max = this.caps.fileBytes): Promise<Read | undefined> {
    const cached = this.texts.get(file);
    if (cached !== undefined) return cached;
    if (this.bytes >= this.caps.totalBytes) return undefined;
    const buffer = await readFile(join(this.dir, file)).catch(() => undefined);
    if (buffer === undefined) return undefined;
    const text = buffer.subarray(0, max).toString("utf8");
    this.bytes += text.length;
    const read = { text, line: lineIndex(text) };
    this.texts.set(file, read);
    return read;
  }
}

interface Ctx {
  files: string[];
  byBase: Map<string, string[]>;
  reader: Reader;
  caps: StaticCaps;
  facts: StaticFacts;
  defines: Map<string, string>;
  /** PHP route class file → group prefix. */
  prefixes: Map<string, string>;
  /** Framework-detector match spans per file, so the path-string fallback skips them. */
  spans: Map<string, [number, number][]>;
  seenRoutes: Set<string>;
  seenHandlers: Set<string>;
  seenModels: Set<string>;
  envCounts: Map<string, { count: number; file: string; line: number }>;
}

/** Route files by name, or any file whose parent directory is named api, routes, endpoints or controllers (an end-to-end test repo's helpers/api/*.ts). */
const isRouteFile = (f: string): boolean => ROUTE_FILE.test(posix.basename(f)) || /^(api|routes|endpoints|controllers)$/i.test(posix.basename(posix.dirname(f)));
/** Files named after routes come first, api clients next, files selected by their directory last, so page paths survive the caps in a big repo. */
const rank = (f: string) => (/route|router|paths|urls/i.test(posix.basename(f)) ? 0 : ROUTE_FILE.test(posix.basename(f)) ? 1 : 2);

/** Read up to `cap` of `candidates`, noting the rest. */
async function readSet(ctx: Ctx, label: string, capName: keyof StaticCaps, candidates: string[], max?: number): Promise<[string, Read][]> {
  const cap = ctx.caps[capName];
  const out: [string, Read][] = [];
  for (const file of candidates.slice(0, cap)) {
    const read = await ctx.reader.read(file, max);
    if (read !== undefined) out.push([file, read]);
  }
  if (candidates.length > cap) ctx.facts.skipped.push(`${label}: read ${cap} of ${candidates.length} candidate files (cap ${capName})`);
  return out;
}

const span = (ctx: Ctx, file: string, m: RegExpMatchArray) => (ctx.spans.get(file) ?? ctx.spans.set(file, []).get(file))!.push([m.index as number, (m.index as number) + m[0].length]);

function addHandler(ctx: Ctx, h: StaticFacts["handlers"][number]): void {
  const path = displayRoute(h.value);
  const key = `${h.method} ${path} ${h.file}`;
  if (ctx.seenHandlers.has(key)) return;
  ctx.seenHandlers.add(key);
  ctx.facts.handlers.push({ ...h, value: path });
}

function addRoute(ctx: Ctx, r: StaticFacts["routes"][number]): void {
  const path = displayRoute(r.value);
  const key = `${path} ${r.file}`;
  if (ctx.seenRoutes.has(key)) return;
  ctx.seenRoutes.add(key);
  ctx.facts.routes.push({ ...r, value: path });
}

function addModel(ctx: Ctx, m: StaticFacts["models"][number]): void {
  const key = `${m.kind}:${m.value}`;
  if (ctx.seenModels.has(key)) return;
  ctx.seenModels.add(key);
  ctx.facts.models.push(m);
}

const componentName = (expr: string): string | undefined => {
  const imported = /import\(\s*['"]([^'"]+)['"]/.exec(expr);
  if (imported !== null) return posix.basename(imported[1] as string).replace(/\.[^.]+$/, "");
  const jsx = /<\s*([A-Z][\w.]*)/.exec(expr);
  if (jsx !== null) return jsx[1];
  const ident = /([A-Za-z_$][\w$.]*)/.exec(expr);
  return ident?.[1];
};

const literals = (list: string): string[] => [...list.matchAll(/(['"`])([^'"`\n]*)\1/g)].map((m) => m[2] as string);

/** JavaScript and TypeScript: handlers, page routes, models. */
function scanJs(ctx: Ctx, file: string, { text, line }: Read): void {
  const angular = /routing|\.routes\./.test(posix.basename(file));
  // handlers
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|all|options|head)\s*(?:<[^>\n]*>)?\s*\(\s*(['"`])((?:\/|https?:\/\/)[^'"`\n]*)\3/g)) {
    let path = m[4] as string;
    if (path.startsWith("http")) {
      try {
        path = new URL(path).pathname;
      } catch {
        continue;
      }
    }
    if (!looksLikeRoute(path)) continue;
    span(ctx, file, m);
    const server = /^(app|router|server|api|fastify|koa|hono|express|routes?|r|v\d+)$/.test(m[1] as string);
    addHandler(ctx, { value: path, method: (m[2] as string).toUpperCase().replace("ALL", "ANY"), file, line: line(m.index), detector: server ? "express" : "client call" });
  }
  for (const m of text.matchAll(/\.use\(\s*(['"`])[^'"`\n]*\1/g)) span(ctx, file, m);
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|all|options|head)\s*\(\s*`\$\{[^}]*\}(\/[^`\n]*)`/g)) {
    if (!looksLikeRoute((m[3] as string).replace(/\$\{[^}]*\}/g, "x"))) continue;
    span(ctx, file, m);
    addHandler(ctx, { value: m[3] as string, method: (m[2] as string).toUpperCase().replace("ALL", "ANY"), file, line: line(m.index), detector: "client call" });
  }
  for (const m of text.matchAll(/\.route\(\s*\{([^}]*)\}/g)) {
    const method = /method\s*:\s*['"](\w+)['"]/.exec(m[1] as string)?.[1] ?? "ANY";
    const url = /(?:url|path)\s*:\s*['"]([^'"]+)['"]/.exec(m[1] as string)?.[1];
    if (url === undefined || !looksLikeRoute(url)) continue;
    span(ctx, file, m);
    addHandler(ctx, { value: url, method: method.toUpperCase(), file, line: line(m.index), detector: "fastify route" });
  }
  for (const m of text.matchAll(/\bfetch\(\s*(['"`])((?:\/|https?:\/\/)[^'"`\n]*)\1(?:\s*,\s*\{[^}]*?method\s*:\s*['"](\w+)['"])?/g)) {
    let path = m[2] as string;
    if (path.startsWith("http")) {
      try {
        path = new URL(path).pathname;
      } catch {
        continue;
      }
    }
    if (!looksLikeRoute(path)) continue;
    span(ctx, file, m);
    addHandler(ctx, { value: path, method: (m[3] ?? "GET").toUpperCase(), file, line: line(m.index), detector: "fetch call" });
  }
  for (const m of text.matchAll(/\bfetch\(\s*`\$\{[^}]*\}(\/[^`\n]*)`(?:\s*,\s*\{[^}]*?method\s*:\s*['"](\w+)['"])?/g)) {
    if (!looksLikeRoute((m[1] as string).replace(/\$\{[^}]*\}/g, "x"))) continue;
    span(ctx, file, m);
    addHandler(ctx, { value: m[1] as string, method: (m[2] ?? "GET").toUpperCase(), file, line: line(m.index), detector: "fetch call" });
  }
  const controller = /@Controller\(\s*(?:['"]([^'"]*)['"])?\s*\)/.exec(text);
  if (controller !== null) {
    for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete|All|Head|Options)\(\s*(?:['"]([^'"]*)['"])?\s*\)/g)) {
      span(ctx, file, m);
      addHandler(ctx, { value: joinPath(controller[1] ?? "", m[2] ?? ""), method: (m[1] as string).toUpperCase().replace("ALL", "ANY"), file, line: line(m.index), detector: "nestjs" });
    }
  }
  // page routes
  for (const m of text.matchAll(/\bpath\s*:\s*(\[[^\]]*\]|(['"`])[^'"`\n]*\2)/g)) {
    const paths = literals(m[1] as string).filter((p) => p.startsWith("/") || angular);
    if (paths.length === 0) continue;
    span(ctx, file, m);
    const after = text.slice((m.index as number) + m[0].length, (m.index as number) + m[0].length + 400);
    const rest = after.slice(0, after.indexOf("}") < 0 ? after.length : after.indexOf("}") + 1);
    const comp = /\b(?:component|element|moduleProvider|lazy|loadComponent|loadChildren|page)\s*:\s*([^,}\n]+)/.exec(rest);
    const component = comp === null ? undefined : componentName(comp[1] as string);
    const detector = angular ? "angular routes" : extOf(file) === "vue" || /vue/i.test(file) ? "vue router" : "react-router object";
    for (const p of paths) addRoute(ctx, { value: p, file, line: line(m.index), detector, ...(component === undefined ? {} : { component }) });
  }
  for (const m of text.matchAll(/<Route\b([^>]*)>/g)) {
    const attrs = m[1] as string;
    const path = /\bpath=(['"`])([^'"`]+)\1/.exec(attrs)?.[2];
    if (path === undefined) continue;
    span(ctx, file, m);
    const component = /\bcomponent=\{\s*([A-Za-z_$][\w$.]*)/.exec(attrs)?.[1] ?? /\belement=\{\s*<\s*([A-Z][\w.]*)/.exec(attrs)?.[1];
    for (const p of path.split(/\s*,\s*/)) addRoute(ctx, { value: p, file, line: line(m.index), detector: "react-router jsx", ...(component === undefined ? {} : { component }) });
  }
  // models
  for (const m of text.matchAll(/@Entity\([^)]*\)[\s\S]{0,200}?\bclass\s+(\w+)/g)) addModel(ctx, { value: m[1] as string, kind: "entity", file, line: line(m.index), detector: "typeorm" });
  for (const m of text.matchAll(/\b(?:mongoose\.model|sequelize\.define)\(\s*['"](\w+)['"]/g)) addModel(ctx, { value: m[1] as string, kind: "model", file, line: line(m.index), detector: /mongoose/.test(m[0]) ? "mongoose" : "sequelize" });
  for (const m of text.matchAll(/\.createTable\(\s*['"](\w+)['"]/g)) addModel(ctx, { value: m[1] as string, kind: "migration", file, line: line(m.index), detector: "createTable" });
}

/** PHP: league/route and Slim chains with group prefixes, Laravel, Symfony; Eloquent and Doctrine models; Phinx and Laravel migrations. */
function scanPhp(ctx: Ctx, file: string, { text, line }: Read): void {
  const prefix = ctx.prefixes.get(file) ?? "";
  for (const m of text.matchAll(/->(get|post|put|patch|delete|options|head|map|any)\(\s*(?:['"](\w+)['"]\s*,\s*)?['"]([^'"\n]*)['"]\s*(?:,\s*(?:\[\s*([\w\\]+)::class\s*,\s*['"](\w+)['"]|['"]([\w\\]+)(?:::|@)(\w+)['"]|([\w\\]+)::class))?/g)) {
    const verb = (m[1] as string).toUpperCase();
    const method = verb === "MAP" ? (m[2] ?? "ANY").toUpperCase() : verb;
    if (verb !== "MAP" && m[2] !== undefined) continue;
    const path = m[3] as string;
    // a DI container's ->get('service') is not a route: routes start with / or a placeholder
    if (!/^[/{]/.test(path) || !looksLikeRoute(joinPath("/", path))) continue;
    span(ctx, file, m);
    const handler = handlerOf(m[4] ?? m[6] ?? m[8], m[5] ?? m[7]);
    addHandler(ctx, { value: joinPath(prefix, path), method, file, line: line(m.index), detector: "league/route", ...(handler === undefined ? {} : { handler }) });
  }
  for (const m of text.matchAll(/Route::(get|post|put|patch|delete|any|match)\(\s*(?:\[[^\]]*\]\s*,\s*)?['"]([^'"\n]+)['"](?:\s*,\s*(?:\[\s*([\w\\]+)::class\s*,\s*['"](\w+)['"]\]|['"]([\w\\]+)@(\w+)['"]))?/g)) {
    span(ctx, file, m);
    const handler = handlerOf(m[3] ?? m[5], m[4] ?? m[6]);
    addHandler(ctx, { value: m[2] as string, method: (m[1] as string).toUpperCase().replace("MATCH", "ANY"), file, line: line(m.index), detector: "laravel", ...(handler === undefined ? {} : { handler }) });
  }
  const classAt = /\bclass\s+\w+/.exec(text)?.index ?? Number.MAX_SAFE_INTEGER;
  let classPrefix = "";
  for (const m of text.matchAll(/#\[Route\(\s*(?:path:\s*)?['"]([^'"\n]+)['"]([^\]]*)\]|@Route\(\s*"([^"\n]+)"([^)]*)\)/g)) {
    const path = (m[1] ?? m[3]) as string;
    const rest = (m[2] ?? m[4]) as string;
    if ((m.index as number) < classAt) {
      classPrefix = path;
      continue;
    }
    span(ctx, file, m);
    const methods = /methods\s*[:=]\s*[[{]([^\]}]+)[\]}]/.exec(rest)?.[1]?.match(/\w+/g) ?? ["ANY"];
    for (const method of methods) addHandler(ctx, { value: joinPath(classPrefix, path), method: method.toUpperCase(), file, line: line(m.index), detector: "symfony" });
  }
  for (const m of text.matchAll(/->group\([^)]*\)|Route::(?:prefix|group|middleware)\([^)]*\)/g)) span(ctx, file, m);
  if (/->group\(\s*['"][^'"]*['"]\s*,\s*(?:function|fn)\b/.test(text) && !ctx.facts.skipped.includes("routes: closure route groups are not prefixed (league/route, Laravel)")) ctx.facts.skipped.push("routes: closure route groups are not prefixed (league/route, Laravel)");
  for (const m of text.matchAll(/\bclass\s+(\w+)\s+extends\s+(?:\\?[\w\\]*\\)?(Model|BaseModel|Eloquent|AbstractModel|Entity|ActiveRecord|Record)\b/g)) addModel(ctx, { value: m[1] as string, kind: "model", file, line: line(m.index), detector: "php model" });
  for (const m of text.matchAll(/(?:#\[ORM\\Entity|@ORM\\Entity)[\s\S]{0,400}?\bclass\s+(\w+)/g)) addModel(ctx, { value: m[1] as string, kind: "entity", file, line: line(m.index), detector: "doctrine" });
  if (MIGRATION_FILE.test(file)) {
    for (const m of text.matchAll(/->table\(\s*['"](\w+)['"]/g)) addModel(ctx, { value: m[1] as string, kind: "migration", file, line: line(m.index), detector: "phinx" });
    for (const m of text.matchAll(/Schema::create\(\s*['"](\w+)['"]/g)) addModel(ctx, { value: m[1] as string, kind: "migration", file, line: line(m.index), detector: "laravel migration" });
  }
}

const handlerOf = (cls: string | undefined, method: string | undefined) => (cls === undefined ? undefined : `${cls.replace(/^.*\\/, "")}::${method ?? "__invoke"}`);

function scanPython(ctx: Ctx, file: string, { text, line }: Read): void {
  for (const m of text.matchAll(/@(\w+)\.(route|get|post|put|patch|delete|api_route)\(\s*['"]([^'"\n]+)['"]([^)\n]*)\)/g)) {
    span(ctx, file, m);
    const verb = m[2] as string;
    const methods = verb === "route" || verb === "api_route" ? (/methods\s*=\s*[[(]([^\])]+)[\])]/.exec(m[4] as string)?.[1]?.match(/\w+/g) ?? ["GET"]) : [verb];
    for (const method of methods) addHandler(ctx, { value: m[3] as string, method: method.toUpperCase(), file, line: line(m.index), detector: "flask/fastapi" });
  }
  if (file.endsWith("urls.py")) {
    for (const m of text.matchAll(/\b(?:path|re_path|url)\(\s*r?['"]([^'"\n]*)['"]\s*,\s*([\w.]+)/g)) {
      if (m[2] === "include") continue;
      span(ctx, file, m);
      addHandler(ctx, { value: m[1] as string, method: "ANY", file, line: line(m.index), detector: "django", handler: m[2] as string });
    }
  }
  for (const m of text.matchAll(/\bclass\s+(\w+)\((?:models\.Model|Base|db\.Model|DeclarativeBase|SQLModel)\b/g)) addModel(ctx, { value: m[1] as string, kind: "model", file, line: line(m.index), detector: "python model" });
  for (const m of text.matchAll(/CreateModel\(\s*name\s*=\s*['"](\w+)['"]/g)) addModel(ctx, { value: m[1] as string, kind: "migration", file, line: line(m.index), detector: "django migration" });
}

function scanRuby(ctx: Ctx, file: string, { text, line }: Read): void {
  if (file.endsWith("routes.rb")) {
    for (const m of text.matchAll(/^\s*(get|post|put|patch|delete)\s+['"]([^'"\n]+)['"](?:\s*(?:,|=>)\s*(?:to:\s*)?['"]([^'"\n]+)['"])?/gm)) {
      span(ctx, file, m);
      addHandler(ctx, { value: m[2] as string, method: (m[1] as string).toUpperCase(), file, line: line(m.index), detector: "rails", ...(m[3] === undefined ? {} : { handler: m[3] }) });
    }
    for (const m of text.matchAll(/^\s*resources?\s+:(\w+)/gm)) addHandler(ctx, { value: `/${m[1]}`, method: "ANY", file, line: line(m.index), detector: "rails resources" });
  }
  for (const m of text.matchAll(/\bclass\s+(\w+)\s*<\s*(?:ApplicationRecord|ActiveRecord::Base)\b/g)) addModel(ctx, { value: m[1] as string, kind: "model", file, line: line(m.index), detector: "rails model" });
  for (const m of text.matchAll(/\bcreate_table\s+:?["']?(\w+)/g)) addModel(ctx, { value: m[1] as string, kind: "migration", file, line: line(m.index), detector: "rails migration" });
}

function scanGo(ctx: Ctx, file: string, { text, line }: Read): void {
  for (const m of text.matchAll(/\.HandleFunc\(\s*"([^"\n]+)"[^\n]*?(?:\.Methods\(\s*"(\w+)"\))?/g)) {
    span(ctx, file, m);
    addHandler(ctx, { value: m[1] as string, method: (m[2] ?? "ANY").toUpperCase(), file, line: line(m.index), detector: "go" });
  }
  for (const m of text.matchAll(/\.(GET|POST|PUT|PATCH|DELETE|Handle)\(\s*"([^"\n]+)"/g)) {
    span(ctx, file, m);
    addHandler(ctx, { value: m[2] as string, method: m[1] === "Handle" ? "ANY" : (m[1] as string), file, line: line(m.index), detector: "go" });
  }
  if (MODEL_FILE.test(file)) for (const m of text.matchAll(/\btype\s+(\w+)\s+struct\s*\{/g)) addModel(ctx, { value: m[1] as string, kind: "model", file, line: line(m.index), detector: "go struct" });
}

function scanJava(ctx: Ctx, file: string, { text, line }: Read): void {
  const classAt = /\bclass\s+\w+/.exec(text)?.index ?? Number.MAX_SAFE_INTEGER;
  let prefix = "";
  for (const m of text.matchAll(/@(Get|Post|Put|Delete|Patch|Request)Mapping\(\s*(?:(?:value|path)\s*=\s*)?"([^"\n]+)"/g)) {
    if ((m.index as number) < classAt) {
      prefix = m[2] as string;
      continue;
    }
    span(ctx, file, m);
    addHandler(ctx, { value: joinPath(prefix, m[2] as string), method: m[1] === "Request" ? "ANY" : (m[1] as string).toUpperCase(), file, line: line(m.index), detector: "spring" });
  }
  for (const m of text.matchAll(/@Entity\b[\s\S]{0,300}?\bclass\s+(\w+)/g)) addModel(ctx, { value: m[1] as string, kind: "entity", file, line: line(m.index), detector: "jpa" });
}

function scanSql(ctx: Ctx, file: string, { text, line }: Read): void {
  for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?(?:\w+[`"']?\.[`"']?)?(\w+)/gi)) addModel(ctx, { value: m[1] as string, kind: "migration", file, line: line(m.index), detector: "sql" });
}

function scanFile(ctx: Ctx, file: string, read: Read): void {
  const ext = extOf(file);
  if (JS.has(ext)) scanJs(ctx, file, read);
  else if (ext === "php") scanPhp(ctx, file, read);
  else if (ext === "py") scanPython(ctx, file, read);
  else if (ext === "rb") scanRuby(ctx, file, read);
  else if (ext === "go") scanGo(ctx, file, read);
  else if (ext === "java" || ext === "kt") scanJava(ctx, file, read);
  else if (ext === "sql") scanSql(ctx, file, read);
  if (ext === "prisma") for (const m of read.text.matchAll(/^model\s+(\w+)\s*\{/gm)) addModel(ctx, { value: m[1] as string, kind: "prisma", file, line: read.line(m.index), detector: "prisma" });
  if (ext === "graphql" || ext === "gql") for (const m of read.text.matchAll(/^(?:type|input)\s+(\w+)\b/gm)) if (!/^(Query|Mutation|Subscription)$/.test(m[1] as string)) addModel(ctx, { value: m[1] as string, kind: "graphql", file, line: read.line(m.index), detector: "graphql" });
  if (!file.endsWith(".sql") && MIGRATION_FILE.test(file) && JS.has(ext)) scanSql(ctx, file, read);
}

/** Path strings in route files that no framework detector claimed: the old ingest heuristic, kept as the fallback. Frontend files yield page routes, server-side files endpoints of unknown method. */
function pathStrings(ctx: Ctx, file: string, { text, line }: Read): void {
  const spans = ctx.spans.get(file) ?? [];
  const frontend = JS.has(extOf(file));
  for (const m of text.matchAll(/(['"`])(\/[^'"`\s]*)\1/g)) {
    const at = m.index as number;
    if (spans.some(([a, b]) => at >= a && at < b) || !looksLikeRoute(m[2] as string)) continue;
    if (frontend) addRoute(ctx, { value: m[2] as string, file, line: line(at), detector: "path string" });
    else addHandler(ctx, { value: m[2] as string, method: "ANY", file, line: line(at), detector: "path string" });
  }
}

const ENV_PATTERNS = [
  /\bprocess\.env\.([A-Z][A-Z0-9_]+)\b/g,
  /\bprocess\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g,
  /\bimport\.meta\.env\.([A-Z][A-Z0-9_]+)\b/g,
  /\bgetenv\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /\$_(?:ENV|SERVER)\[['"]([A-Z][A-Z0-9_]+)['"]\]/g,
  /\benv\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /\bos\.(?:environ(?:\.get)?|getenv)\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /\bos\.environ\[['"]([A-Z][A-Z0-9_]+)['"]\]/g,
  /\bENV(?:\.fetch)?[[(]\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /\bos\.Getenv\(\s*"([A-Z][A-Z0-9_]+)"/g,
];

function scanEnv(ctx: Ctx, file: string, { text, line }: Read, envFile: boolean): void {
  const hit = (name: string, offset: number) => {
    const entry = ctx.envCounts.get(name);
    if (entry === undefined) ctx.envCounts.set(name, { count: 1, file, line: line(offset) });
    else entry.count++;
  };
  if (envFile) {
    for (const m of text.matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]+)\s*=/gm)) hit(m[1] as string, m.index as number);
    return;
  }
  for (const re of ENV_PATTERNS) for (const m of text.matchAll(re)) hit(m[1] as string, m.index as number);
}

const AUTH_CALL = /\b(passport\.authenticate|jwt\.(?:verify|sign)|jsonwebtoken\.(?:verify|sign)|bcrypt\.(?:compare|hash)|argon2\.(?:verify|hash)|getServerSession|signIn|session_start|Auth::attempt|login_user|authenticate_user!|current_user|request\.user\.is_authenticated)\b/g;
const MIDDLEWARE = /\b([A-Za-z_]\w*(?:Auth|Guard|Authenticated|Authorize|Authorized|LoginRequired|Acl)\w*|requireAuth|authenticate\w*|isAuthenticated|ensureLoggedIn|login_required|before_action\s*:authenticate\w*)\b/g;

function scanAuth(ctx: Ctx, file: string, read: Read, routeFile: boolean): void {
  const seen = new Set<string>();
  if (routeFile) {
    const code = unquoted(read.text);
    for (const m of code.matchAll(MIDDLEWARE)) {
      const name = m[1] as string;
      if (/(?:Route|Routes|Router|Controller|Service|Repository|Action|Page|Test|Cest|Fixture|Modal)$/.test(name) || /^(?:auth|login|logout)$/i.test(name) || seen.has(name)) continue;
      seen.add(name);
      ctx.facts.auth.push({ value: name, file, line: read.line(m.index as number), detector: "middleware" });
    }
  }
  for (const m of read.text.matchAll(AUTH_CALL)) {
    const call = m[1] as string;
    if (seen.has(call)) continue;
    seen.add(call);
    ctx.facts.auth.push({ value: call, file, line: read.line(m.index as number), detector: "auth call" });
  }
}

function scanFlags(ctx: Ctx, file: string, read: Read): void {
  for (const m of read.text.matchAll(/\b(?:isFeatureEnabled|isEnabled|featureEnabled|hasFeature|useFeatureFlag|useFlag|getFlag|isFlagEnabled|variation|getTreatment|isFeatureOn|isOn)\(\s*['"]([\w.:-]+)['"]/g)) {
    if (ctx.facts.flags.some((f) => f.value === m[1])) continue;
    ctx.facts.flags.push({ value: m[1] as string, file, line: read.line(m.index as number), detector: "flag call" });
  }
  if (/^(features?|flags?|toggles?|feature-flags)$/i.test(posix.basename(posix.dirname(file)))) {
    for (const m of read.text.matchAll(/\bclass\s+(\w+?)(Feature|Flag|Toggle)\b/g)) {
      if (ctx.facts.flags.some((f) => f.value === m[1])) continue;
      ctx.facts.flags.push({ value: m[1] as string, file, line: read.line(m.index as number), detector: "feature class" });
    }
  }
}

/** The kind and the table word a dependency, directory or service name matches. */
function kindOf(name: string): [IntegrationKind, string] | undefined {
  const lower = name.toLowerCase();
  const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
  for (const [kind, words] of INTEGRATIONS) {
    for (const w of words) {
      if (w.length >= 5 ? lower.includes(w) : tokens.includes(w)) return [kind, w];
    }
  }
  return undefined;
}

function addIntegration(ctx: Ctx, value: string, kind: IntegrationKind, file: string, line: number, detector: string): void {
  if (ctx.facts.integrations.some((f) => f.value === value)) return;
  ctx.facts.integrations.push({ value, kind, file, line, detector });
}

const TEST_DEPS: Record<string, string> = { vitest: "vitest", jest: "jest", mocha: "mocha", cypress: "cypress", "@playwright/test": "playwright", "codeception/codeception": "codeception", "phpunit/phpunit": "phpunit", pytest: "pytest", rspec: "rspec" };

/** Manifests: dependency names against the integration table; test frameworks. */
function scanManifest(ctx: Ctx, file: string, read: Read, frameworks: Map<string, string>): void {
  const name = posix.basename(file);
  const deps: string[] = [];
  if (name === "package.json" || name === "composer.json") {
    try {
      const json = JSON.parse(read.text) as Record<string, unknown>;
      for (const section of ["dependencies", "require", "devDependencies", "require-dev"]) {
        const block = json[section];
        if (typeof block !== "object" || block === null) continue;
        for (const dep of Object.keys(block as Record<string, unknown>)) {
          if (TEST_DEPS[dep] !== undefined && !frameworks.has(TEST_DEPS[dep] as string)) frameworks.set(TEST_DEPS[dep] as string, file);
          if (section === "dependencies" || section === "require") deps.push(dep);
        }
      }
    } catch {
      return;
    }
  } else if (name === "requirements.txt") {
    deps.push(...read.text.split("\n").map((l) => l.replace(/[=<>!~[].*$/, "").trim()).filter((l) => l !== "" && !l.startsWith("#")));
  } else if (name === "Gemfile") {
    deps.push(...[...read.text.matchAll(/^\s*gem\s+['"]([^'"]+)['"]/gm)].map((m) => m[1] as string));
  } else if (name === "go.mod") {
    deps.push(...[...read.text.matchAll(/^\s*([\w.-]+(?:\/[\w.-]+)+)\s+v/gm)].map((m) => m[1] as string));
  } else if (name === "pyproject.toml") {
    deps.push(...[...read.text.matchAll(/^\s*"([A-Za-z][\w.-]*)[^"]*"\s*,?\s*$/gm)].map((m) => m[1] as string));
  }
  for (const dep of deps) {
    if (TEST_DEPS[dep] !== undefined && !frameworks.has(TEST_DEPS[dep] as string)) frameworks.set(TEST_DEPS[dep] as string, file);
    const hit = kindOf(dep);
    if (hit === undefined) continue;
    const at = read.text.indexOf(dep);
    addIntegration(ctx, dep, hit[0], file, at < 0 ? 1 : read.line(at), "manifest");
  }
}

function scanPipeline(ctx: Ctx, file: string, read: Read, kind: PipelineKind): void {
  const name = posix.basename(file);
  const text = read.text;
  if (kind === "github-actions") {
    const workflow = /^name:\s*(.+)$/m.exec(text)?.[1]?.trim().replace(/^['"]|['"]$/g, "") ?? name;
    const jobsAt = text.search(/^jobs:\s*$/m);
    const jobs = jobsAt < 0 ? [] : [...text.slice(jobsAt).matchAll(/^ {2}([A-Za-z_][\w-]*):/gm)].map((m) => m[1] as string);
    ctx.facts.pipeline.push({ value: workflow, kind, file, line: 1, detector: "github-actions", detail: `jobs: ${jobs.join(", ") || "none"}` });
  } else if (kind === "gitlab-ci") {
    const stagesAt = text.search(/^stages:\s*$/m);
    const stages = stagesAt < 0 ? [] : [...(/^stages:\s*\n((?:\s+-\s*.+\n?)+)/m.exec(text)?.[1] ?? "").matchAll(/-\s*(\S+)/g)].map((m) => m[1] as string);
    const blocks = text.split(/^(?=[A-Za-z_.][\w.-]*:)/m);
    const jobs = blocks.map((b) => ({ key: /^([A-Za-z_.][\w.-]*):/.exec(b)?.[1], body: b })).filter((b) => b.key !== undefined && !/^(stages|variables|default|include|workflow|image|services|cache|before_script|after_script)$/.test(b.key) && /^\s+(script|stage|extends|trigger):/m.test(b.body)).map((b) => b.key as string);
    const parts = [...(stages.length === 0 ? [] : [`stages: ${stages.join(", ")}`]), `jobs: ${jobs.join(", ") || "none"}`];
    ctx.facts.pipeline.push({ value: name, kind, file, line: 1, detector: "gitlab-ci", detail: parts.join("; ") });
  } else if (kind === "dockerfile") {
    ctx.facts.pipeline.push({ value: name, kind, file, line: 1, detector: "dockerfile", detail: `FROM ${/^FROM\s+(\S+)/m.exec(text)?.[1] ?? "?"}` });
  } else if (kind === "compose") {
    const servicesAt = text.search(/^services:\s*$/m);
    const block = servicesAt < 0 ? "" : text.slice(servicesAt).split(/^(?=[A-Za-z_])/m)[0] ?? "";
    const services = [...block.matchAll(/^ {2}([A-Za-z_][\w.-]*):/gm)].map((m) => m[1] as string);
    ctx.facts.pipeline.push({ value: name, kind, file, line: 1, detector: "compose", detail: `services: ${services.join(", ") || "none"}` });
    for (const m of block.matchAll(/^ {2}([A-Za-z_][\w.-]*):\s*\n((?:(?! {2}[A-Za-z_]).*\n?)*)/gm)) {
      const image = /^\s+image:\s*([^\s:]+)/m.exec(m[2] as string)?.[1] ?? "";
      const word = SERVICE_WORDS.exec(posix.basename(image.toLowerCase()))?.[1] ?? SERVICE_WORDS.exec((m[1] as string).toLowerCase())?.[1];
      if (word !== undefined) addIntegration(ctx, word, word === "rabbitmq" || word === "kafka" || word === "nats" ? "messaging" : "storage", file, read.line(m.index as number), "compose service");
    }
  } else if (kind === "helm") {
    ctx.facts.pipeline.push({ value: /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? name, kind, file, line: 1, detector: "helm", detail: "helm chart" });
  } else {
    ctx.facts.pipeline.push({ value: name, kind, file, line: 1, detector: "pipeline file" });
  }
}

const TEST_PATTERNS: [string, RegExp, string][] = [
  ["playwright", /\.spec\.[cm]?[jt]sx?$/, "spec files"],
  ["vitest", /\.test\.[cm]?[jt]sx?$/, "test files"],
  ["cypress", /\.cy\.[cm]?[jt]sx?$/, "cypress"],
  ["codeception", /Cest\.php$/, "codeception"],
  ["phpunit", /Test\.php$/, "phpunit"],
  ["pytest", /(^|\/)test_[^/]*\.py$|_test\.py$/, "pytest"],
  ["rspec", /_spec\.rb$/, "rspec"],
  ["go test", /_test\.go$/, "go test"],
];

const TEST_CONFIGS: [string, RegExp][] = [["playwright", /(^|\/)playwright\.config\.[cm]?[jt]s$/], ["vitest", /(^|\/)vitest\.config\.[cm]?[jt]s$/], ["jest", /(^|\/)jest\.config\.[cm]?[jt]s$/], ["cypress", /(^|\/)cypress\.config\.[cm]?[jt]s$/], ["codeception", /(^|\/)codeception\.ya?ml$/], ["phpunit", /(^|\/)phpunit\.xml(\.dist)?$/], ["pytest", /(^|\/)(pytest\.ini|conftest\.py)$/], ["rspec", /(^|\/)\.rspec$/]];

function countTests(ctx: Ctx, frameworks: Map<string, string>): void {
  for (const [framework, pattern] of TEST_CONFIGS) {
    const config = ctx.files.find((f) => pattern.test(f));
    if (config !== undefined) frameworks.set(framework, config);
  }
  const unitRunner = ["vitest", "jest", "mocha"].find((f) => frameworks.has(f));
  for (const [framework, pattern, fallback] of TEST_PATTERNS) {
    const count = ctx.files.filter((f) => pattern.test(f)).length;
    if (count === 0) continue;
    let name = framework;
    let config = frameworks.get(framework);
    if (framework === "vitest") {
      // *.test.* files belong to the unit runner, or to Playwright when it is the only runner configured
      name = unitRunner ?? (frameworks.has("playwright") ? "playwright" : fallback);
      config = frameworks.get(name);
    } else if (config === undefined) {
      name = fallback;
    }
    const file = config ?? ctx.files.find((f) => pattern.test(f)) ?? "";
    const existing = ctx.facts.tests.find((t) => t.value === name);
    if (existing !== undefined) {
      existing.count += count;
      continue;
    }
    ctx.facts.tests.push({ value: name, count, file, line: 1, detector: config === undefined ? "file pattern" : "config" });
  }
  ctx.facts.tests.sort((a, b) => (a.value < b.value ? -1 : 1));
}

/** Class names that are not data models whatever directory they sit in. */
const NOT_A_MODEL = /^(?:I|Abstract|Base)[A-Z]|(?:Interface|Exception|Controller|Service|Repository|Factory|Helper|Middleware|Request|Response|Test|Cest|Trait|Enum|Provider|Listener|Handler|Command|Job)$|^(?:Model|Entity|Record)$/;

/** The model names a handler's code mentions: the PHP controller class file, or the route file and its relative imports. */
async function attributeModels(ctx: Ctx): Promise<void> {
  const names = new Set(ctx.facts.models.filter((m) => m.kind !== "migration").map((m) => m.value).filter((n) => n.length >= 3 && /^[A-Z]/.test(n) && !NOT_A_MODEL.test(n)));
  if (names.size === 0 || ctx.facts.handlers.length === 0) return;
  // One pass over a text's words, each looked up among the names: every detector takes a model's name as \w+, so a name between two word boundaries is a whole word of the text.
  const mentioned = (text: string, exclude?: string) => uniq((text.match(/\w+/g) ?? []).filter((word) => word !== exclude && names.has(word))).toSorted();
  const files = new Set(ctx.files);
  let budget = ctx.caps.controllerFiles;
  let wanted = 0;
  const cache = new Map<string, string[]>();
  /** A route file's own names, found once for all the handlers it declares. */
  const own = new Map<string, string[]>();
  const readModels = async (file: string, exclude?: string): Promise<string[] | undefined> => {
    const key = `${file}|${exclude ?? ""}`;
    if (cache.has(key)) return cache.get(key);
    wanted++;
    if (budget <= 0) return undefined;
    budget--;
    const read = await ctx.reader.read(file);
    const found = read === undefined ? [] : mentioned(read.text, exclude);
    cache.set(key, found);
    return found;
  };
  const resolveImport = (from: string, spec: string): string | undefined => {
    const base = posix.normalize(posix.join(posix.dirname(from), spec));
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.js`]) if (files.has(candidate)) return candidate;
    return undefined;
  };
  for (const h of ctx.facts.handlers) {
    let models: string[] | undefined;
    if (h.handler !== undefined && h.handler.includes("::")) {
      const cls = (h.handler.split("::")[0] as string).replace(/^.*\\/, "");
      const candidates = (ctx.byBase.get(`${cls}.php`) ?? []).toSorted((a, b) => Number(CONTROLLER_FILE.test(b)) - Number(CONTROLLER_FILE.test(a)));
      if (candidates[0] !== undefined) models = await readModels(candidates[0], cls);
    } else if (JS.has(extOf(h.file))) {
      const read = ctx.reader.texts.get(h.file);
      if (read !== undefined) {
        const mine = own.get(h.file) ?? mentioned(read.text);
        own.set(h.file, mine);
        const imported: string[] = [];
        for (const m of read.text.matchAll(/(?:from\s+|require\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
          const target = resolveImport(h.file, m[1] as string);
          if (target === undefined) continue;
          const found = await readModels(target);
          if (found !== undefined) imported.push(...found);
        }
        models = uniq([...mine, ...imported]).toSorted();
      }
    }
    if (models !== undefined && models.length > 0) h.models = models;
  }
  if (wanted > ctx.caps.controllerFiles) ctx.facts.skipped.push(`models: read ${ctx.caps.controllerFiles} of ${wanted} controller files for the handlers' models (cap controllerFiles)`);
}

/** Facts from the file list and the files the heuristics select, each with its `path:line`; caps per section land in `skipped`. */
export async function dissectStatic(dir: string, files: string[], o: { caps?: Partial<StaticCaps>; log?: (line: string) => void } = {}): Promise<StaticFacts> {
  const started = Date.now();
  const caps: StaticCaps = { ...STATIC_CAPS, ...o.caps };
  const facts: StaticFacts = { routes: [], handlers: [], models: [], auth: [], flags: [], integrations: [], env: [], pipeline: [], tests: [], skipped: [], files: files.length, read: 0, ms: 0 };
  const byBase = new Map<string, string[]>();
  for (const f of files) {
    const b = posix.basename(f);
    (byBase.get(b) ?? byBase.set(b, []).get(b))!.push(f);
  }
  const ctx: Ctx = { files, byBase, reader: new Reader(dir, caps), caps, facts, defines: new Map(), prefixes: new Map(), spans: new Map(), seenRoutes: new Set(), seenHandlers: new Set(), seenModels: new Set(), envCounts: new Map() };
  const frameworks = new Map<string, string>();
  const nonTest = files.filter((f) => !TEST_FILE.test(f));

  // 1. manifests, constants and env example files (names only; .env itself is never opened)
  const manifests = files.filter((f) => MANIFEST.test(posix.basename(f)) && f.split("/").length <= 3).slice(0, 20);
  for (const [file, read] of await readSet(ctx, "manifests", "envFiles", manifests)) scanManifest(ctx, file, read, frameworks);
  const envFiles = files.filter((f) => ENV_FILE.test(f));
  const constants = files.filter((f) => CONSTANTS_FILE.test(f));
  const configReads = await readSet(ctx, "config", "envFiles", [...constants, ...envFiles]);
  for (const [, read] of configReads) for (const m of read.text.matchAll(/define\(\s*['"]([A-Z_][A-Z0-9_]*)['"]\s*,\s*['"]([^'"]*)['"]\s*\)/g)) ctx.defines.set(m[1] as string, m[2] as string);

  // 2. pipelines
  const pipelineFiles = files.flatMap((f) => PIPELINE.filter(([re]) => re.test(f)).slice(0, 1).map(([, kind]) => [f, kind] as const));
  for (const [file, read] of await readSet(ctx, "pipeline", "pipelineFiles", pipelineFiles.map(([f]) => f))) scanPipeline(ctx, file, read, pipelineFiles.find(([f]) => f === file)?.[1] ?? "other");

  // 3. route files: defines and group prefixes first, then handlers and routes
  const routeFiles = nonTest.filter((f) => isRouteFile(f) && !/\.(md|json|ya?ml|png|jpg|svg|scss|css|html|txt)$/.test(f)).toSorted((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
  const routeReads = await readSet(ctx, "routes", "routeFiles", routeFiles);
  for (const [, read] of routeReads) for (const m of read.text.matchAll(/define\(\s*['"]([A-Z_][A-Z0-9_]*)['"]\s*,\s*['"]([^'"]*)['"]\s*\)/g)) if (!ctx.defines.has(m[1] as string)) ctx.defines.set(m[1] as string, m[2] as string);
  for (const [, read] of routeReads) {
    for (const m of read.text.matchAll(/->group\(\s*((?:'[^']*'|"[^"]*"|[A-Z_][A-Z0-9_]*|\s*\.\s*)+?)\s*,\s*\[\s*new\s+(\w+)\s*\(/g)) {
      const prefix = [...(m[1] as string).matchAll(/'([^']*)'|"([^"]*)"|([A-Z_][A-Z0-9_]*)/g)].map((t) => t[1] ?? t[2] ?? ctx.defines.get(t[3] as string) ?? `{${t[3]}}`).join("");
      const cls = m[2] as string;
      const target = (byBase.get(`${cls}.php`) ?? []).toSorted((a, b) => Number(/route/i.test(b)) - Number(/route/i.test(a)))[0];
      if (target !== undefined && !ctx.prefixes.has(target)) ctx.prefixes.set(target, prefix);
    }
  }
  for (const [file, read] of routeReads) scanFile(ctx, file, read);
  // framework file routes need no reading; Next's pages/ and app/ conventions count only when Next is a dependency or configured
  const next = files.some((f) => /(^|\/)next\.config\.[cm]?[jt]s$/.test(f)) || [...ctx.reader.texts].some(([f, r]) => posix.basename(f) === "package.json" && /"next"\s*:/.test(r.text));
  for (const f of nonTest) {
    if (!next && /^(?:src\/)?(?:pages|app)\//.test(f)) continue;
    let m = /^(?:src\/)?pages\/api\/(.+)\.(?:[cm]?[jt]sx?)$/.exec(f);
    if (m !== null) {
      addHandler(ctx, { value: `/api/${(m[1] as string).replace(/\/index$/, "")}`, method: "ANY", file: f, line: 1, detector: "next api" });
      continue;
    }
    m = /^(?:src\/)?pages\/(?!api\/)(.+)\.(?:[cm]?[jt]sx?|vue|svelte)$/.exec(f);
    if (m !== null && !/(^|\/)_/.test(m[1] as string) && !/\.(test|spec|stories)$/.test(m[1] as string)) {
      addRoute(ctx, { value: `/${(m[1] as string).replace(/(^|\/)index$/, "")}`, file: f, line: 1, detector: extOf(f) === "vue" ? "nuxt pages" : "next pages" });
      continue;
    }
    m = /^(?:src\/)?app\/(?:(.*)\/)?page\.(?:[cm]?[jt]sx?)$/.exec(f);
    if (m !== null) {
      addRoute(ctx, { value: `/${m[1] ?? ""}`, file: f, line: 1, detector: "next app" });
      continue;
    }
    m = /^(?:src\/)?app\/(?:(.*)\/)?route\.(?:[cm]?[jt]s)$/.exec(f);
    if (m !== null) {
      const read = await ctx.reader.read(f);
      const methods = read === undefined ? [] : uniq([...read.text.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)].map((x) => x[1] as string));
      for (const method of methods) addHandler(ctx, { value: `/${m[1] ?? ""}`, method, file: f, line: read === undefined ? 1 : read.line(Math.max(0, read.text.search(new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${method}\\b`)))), detector: "next app route" });
      continue;
    }
    m = /^src\/routes\/(?:(.*)\/)?\+page\.svelte$/.exec(f);
    if (m !== null) addRoute(ctx, { value: `/${m[1] ?? ""}`, file: f, line: 1, detector: "sveltekit" });
  }
  for (const [file, read] of routeReads) pathStrings(ctx, file, read);

  // 4. models and migrations
  const modelFiles = nonTest.filter((f) => MODEL_FILE.test(f) && !MIGRATION_FILE.test(f) && !ctx.reader.texts.has(f));
  for (const [file, read] of await readSet(ctx, "models", "modelFiles", modelFiles)) {
    const before = facts.models.length;
    scanFile(ctx, file, read);
    if (facts.models.length === before && /(^|\/)(models?|entities)\//i.test(file)) {
      const m = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+|final\s+)?(?:class|interface|type)\s+([A-Z]\w*)/m.exec(read.text);
      if (m !== null && !NOT_A_MODEL.test(m[1] as string)) addModel(ctx, { value: m[1] as string, kind: "model", file, line: read.line(m.index + m[0].search(/\S/)), detector: "models directory" });
    }
  }
  const migrationFiles = nonTest.filter((f) => MIGRATION_FILE.test(f) && !ctx.reader.texts.has(f));
  for (const [file, read] of await readSet(ctx, "migrations", "migrationFiles", migrationFiles, caps.migrationBytes)) scanFile(ctx, file, read);

  // 5. auth and flag files
  const authFiles = nonTest.filter((f) => isAuthName(f) && !ctx.reader.texts.has(f) && !/\.(md|json|ya?ml|png|jpg|svg|scss|css)$/.test(f));
  const authReads = await readSet(ctx, "auth", "authFiles", authFiles);
  for (const f of authFiles.slice(0, caps.authFiles)) facts.auth.push({ value: f, file: f, line: 1, detector: "auth file" });
  const flagFiles = nonTest.filter((f) => FLAG_FILE.test(posix.basename(f)) && !ctx.reader.texts.has(f) && !/\.(md|json|ya?ml|png|jpg|svg|scss|css)$/.test(f));
  const flagReads = await readSet(ctx, "flags", "flagFiles", flagFiles);
  for (const [file, read] of [...routeReads, ...authReads, ...flagReads]) scanAuth(ctx, file, read, routeFiles.includes(file));
  for (const h of facts.handlers) if (isAuthName(h.value) && h.detector !== "client call" && h.detector !== "fetch call") facts.auth.push({ value: `${h.method} ${h.value}`, file: h.file, line: h.line, detector: "auth endpoint" });
  for (const [file, read] of ctx.reader.texts) scanFlags(ctx, file, read);

  // 6. handlers' models, then env names over everything read, integrations from directory names
  await attributeModels(ctx);
  for (const [file, read] of ctx.reader.texts) if (!ENV_FILE.test(file)) scanEnv(ctx, file, read, false);
  for (const [file, read] of configReads) if (ENV_FILE.test(file)) scanEnv(ctx, file, read, true);
  facts.env = [...ctx.envCounts].filter(([n]) => NAME.test(n)).map(([value, e]) => ({ value, count: e.count, file: e.file, line: e.line, detector: "env" })).toSorted((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1));
  const dirs = new Map<string, string>();
  for (const f of files) {
    if (TEST_FILE.test(f)) continue;
    const parts = f.split("/");
    for (let i = 1; i < Math.min(parts.length, 6); i++) {
      const d = parts.slice(0, i).join("/");
      if (!dirs.has(d)) dirs.set(d, f);
    }
  }
  // A directory named after a third party counts once the manifests did not already name it (prisma/ next to @prisma/client).
  const known = new Set(facts.integrations.map((i) => kindOf(i.value)?.[1]));
  for (const [d, first] of dirs) {
    const leaf = posix.basename(d);
    const hit = kindOf(leaf);
    if (hit !== undefined && leaf.length >= 4 && !known.has(hit[1])) {
      known.add(hit[1]);
      addIntegration(ctx, leaf, hit[0], first, 1, "directory");
    }
  }
  countTests(ctx, frameworks);

  facts.read = ctx.reader.texts.size;
  facts.ms = Date.now() - started;
  o.log?.(`static: ${files.length} files, ${facts.read} read in ${facts.ms} ms; ${facts.handlers.length} handlers, ${facts.routes.length} routes, ${facts.models.length} models`);
  return facts;
}

const ev = (f: Fact) => `${f.file}:${f.line}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Above this many handlers the API endpoints section is written per route file. */
const GROUP_HANDLERS_ABOVE = 100;
const AUTH_ORDER = ["middleware", "auth call", "auth endpoint", "auth file"];
const authRank = (a: Fact) => (AUTH_ORDER.indexOf(a.detector) < 0 ? AUTH_ORDER.length : AUTH_ORDER.indexOf(a.detector));
const capRows = (rows: string[], cap: number, empty = "- none found"): string[] => (rows.length === 0 ? [empty] : rows.length <= cap ? rows : [...rows.slice(0, cap), `- … and ${rows.length - cap} more`]);

/** The map sections the dissection adds, `## Routes` to `## Dissection`. */
export function renderStaticSections(s: StaticFacts, caps: Pick<StaticCaps, "rows"> = STATIC_CAPS): string[] {
  const lines: string[] = [];
  lines.push("## Routes", "", "Page routes declared in the code (react-router objects and JSX, Vue and Angular route objects, Next, Nuxt and SvelteKit page files, path strings in route files), with the component where the declaration names one; placeholders as `{name}`.", "");
  lines.push(...capRows(s.routes.map((r) => `- \`${r.value}\` (${ev(r)})${r.component === undefined ? "" : ` → ${r.component}`}`), caps.rows));
  const handlerIntro = "Handlers declared in the code (express and friends, fastify, NestJS, Next api and app routes, league/route and Laravel with their group prefixes, Symfony, Flask, FastAPI, Django, Rails, Go, Spring) → the handler class and method, [models: …] the models its code mentions; client calls and fetch calls are marked.";
  const handlerRow = (h: StaticFacts["handlers"][number]) => `- \`${h.method} ${h.value}\` (${ev(h)})${h.handler === undefined ? "" : ` → ${h.handler}`}${h.models === undefined ? "" : ` [models: ${h.models.join(", ")}]`}${h.detector === "client call" || h.detector === "fetch call" ? ` · ${h.detector}` : ""}`;
  if (s.handlers.length > GROUP_HANDLERS_ABOVE) {
    // one section per route file, so the index searches a big api file by file instead of as one chunk
    const byFile = new Map<string, StaticFacts["handlers"]>();
    for (const h of s.handlers) (byFile.get(h.file) ?? byFile.set(h.file, []).get(h.file))!.push(h);
    const files = [...byFile].toSorted((a, b) => (a[0] < b[0] ? -1 : 1));
    lines.push("", "## API endpoints", "", `${handlerIntro} ${s.handlers.length} handlers in ${files.length} files; one section per file follows.`, "", ...files.map(([f, hs]) => `- ${f}: ${plural(hs.length, "handler")}`));
    for (const [f, hs] of files) lines.push("", `## API endpoints: ${f}`, "", ...capRows(hs.map(handlerRow), caps.rows));
  } else {
    lines.push("", "## API endpoints", "", handlerIntro, "");
    lines.push(...capRows(s.handlers.map(handlerRow), caps.rows));
  }
  lines.push("", "## Models", "", "Data models and tables: Prisma, TypeORM, Doctrine and JPA entities, Eloquent, Django, Rails and Go models, GraphQL types, tables created by SQL, Phinx, Laravel, Rails, Django and Knex migrations.", "");
  lines.push(...capRows(s.models.map((m) => `- \`${m.value}\` (${ev(m)}) ${m.kind}`), caps.rows));
  lines.push("", "## Auth", "", "Middleware and guard names in route files, auth calls, endpoints whose path mentions auth, then files named after auth.", "");
  lines.push(...capRows(s.auth.toSorted((a, b) => authRank(a) - authRank(b)).map((a) => `- \`${a.value}\` (${ev(a)}) ${a.detector}`), caps.rows));
  lines.push("", "## Flags", "", "Feature flags: flag-check calls with a literal name and feature classes.", "");
  lines.push(...capRows(s.flags.map((f) => `- \`${f.value}\` (${ev(f)}) ${f.detector}`), caps.rows));
  lines.push("", "## Integrations", "", "Third parties and data stores by dependency, directory and compose service names: payment, analytics, auth, email, ai, storage, messaging.", "");
  lines.push(...capRows(s.integrations.map((i) => `- \`${i.value}\` ${i.kind} (${ev(i)})`), caps.rows));
  lines.push("", "## Config", "", "Environment variable names the code reads and the example env files list (names only, never values).", "");
  lines.push(...capRows(s.env.map((e) => `- \`${e.value}\` ×${e.count} (${ev(e)})`), caps.rows));
  lines.push("", "## Pipeline", "", "CI and deploy: GitHub Actions workflows with their jobs, GitLab CI stages and jobs, Dockerfiles, compose services, Helm charts.", "");
  lines.push(...capRows(s.pipeline.map((p) => `- \`${p.value}\` ${p.kind} (${ev(p)})${p.detail === undefined ? "" : `: ${p.detail}`}`), caps.rows));
  lines.push("", "## Tests", "", "Test suites by framework (from the config or manifest) with their file counts.", "");
  lines.push(...capRows(s.tests.map((t) => `- ${t.value}: ${t.count} file${t.count === 1 ? "" : "s"} (${t.file})`), caps.rows));
  lines.push("", "## Dissection", "", `- files: ${s.files}, read: ${s.read} in ${Math.round(s.ms / 100) / 10} s`, `- format: ${STATIC_FORMAT}`);
  lines.push(...(s.skipped.length === 0 ? ["- skipped: nothing"] : s.skipped.map((x) => `- skipped: ${x}`)));
  return lines;
}

/** The body of `## <heading>` plus every `## <heading>: <file>` section after it. */
const sectionOf = (text: string, heading: string): string => [...text.matchAll(new RegExp(`^## ${heading.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}(?::[^\\n]*)?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "gm"))].map((m) => m[1] as string).join("\n");

/** The handler, route and model rows of a map, for the cross-reference; maps an older OmniQA wrote have no line numbers (read as 1). */
export function parseStaticSections(mapText: string): Pick<StaticFacts, "routes" | "handlers" | "models"> {
  const handlers: StaticFacts["handlers"] = [];
  for (const m of sectionOf(mapText, "API endpoints").matchAll(/^- `([A-Z]+) ([^`]+)` \(([^):\n]+)(?::(\d+))?\)(?: → ([^[\n·]+?))?(?: \[models: ([^\]]*)\])?(?: · [^\n]*)?$/gm)) {
    handlers.push({ value: m[2] as string, method: m[1] as string, file: m[3] as string, line: m[4] === undefined ? 1 : Number(m[4]), detector: "map", ...(m[5] === undefined ? {} : { handler: m[5].trim() }), ...(m[6] === undefined ? {} : { models: m[6].split(",").map((x) => x.trim()).filter(Boolean) }) });
  }
  const routes: StaticFacts["routes"] = [];
  for (const m of sectionOf(mapText, "Routes").matchAll(/^- `([^`]+)` \(([^):\n]+)(?::(\d+))?\)(?: → ([^\n]+))?$/gm)) {
    routes.push({ value: m[1] as string, file: m[2] as string, line: m[3] === undefined ? 1 : Number(m[3]), detector: "map", ...(m[4] === undefined ? {} : { component: m[4].trim() }) });
  }
  const models: StaticFacts["models"] = [];
  for (const m of sectionOf(mapText, "Models").matchAll(/^- `([^`]+)` \(([^):\n]+)(?::(\d+))?\) (\w+)$/gm)) {
    models.push({ value: m[1] as string, file: m[2] as string, line: m[3] === undefined ? 1 : Number(m[3]), detector: "map", kind: m[4] as ModelKind });
  }
  return { routes, handlers, models };
}
