import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { KNOWLEDGE_DIR, listFiles, runAgent, suiteReadOf, SUITE_READ_HEADING, testsKnowledgeFile, withSuiteRead, type AgentTool, type JsonSchema, type Models, type Product, type TestsResult, type Transcript } from "@omniqa/core";
import { loadSkill } from "./skills.ts";

/**
 * The tests a team already has, read whole by a model (the plan stage, once a commit of the suite): the accounts they sign in
 * with, where each one exists and what the tests do to it, and how the suite tests a flow that deletes an account. No
 * password reaches the model: every tool's text is blanked first (`blankSecrets`), and a file git ignores is not read.
 */

/** Who signs in, as the login step reads it: the one kind of value a read may copy, as its file writes it. */
const WHO = ["email", "username", "login", "user", "phone"];
const FIELDS = [...WHO, "password", "code"];
const MAX_ACCOUNTS = 10;
/** The read's calls, and how many of them are kept to send a refused report again. */
const READ_BUDGET = 24;
const REPORT_BY = 4;
const MAX_LIST = 400;
const MAX_HITS = 60;
const MAX_READ = 16_000;
/** A file of the suite larger than this is not searched or read: a bundle, a recording, data. */
const MAX_FILE = 1_000_000;

/** A secret's name: a password, a token, a key, a code. Word for word in the joined name, or as a word of its own. */
const STRONG = /pass(?:word|wd|phrase)|pwd|secret|token|api_?key|private_?key|credential|authorization|bearer/;
const WEAK = new Set(["pass", "pin", "otp", "cvc", "cvv"]);
export function isSecretName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).map((w) => w.toLowerCase());
  return STRONG.test(words.join("")) || words.some((w) => WEAK.has(w));
}

/** Where code reads an environment variable: a fallback written after one is a value the variable stands for. */
const ENV_READ = /process\.env\b|import\.meta\.env\b|\bos\.environ\b|\bos\.getenv\b|\bgetenv\(|\bENV\[|\bENV\.fetch\b|\bDeno\.env\b|\bSystem\.getenv\b|\bGetEnvironmentVariable\b/g;
/** A name given a value (`password:`, `"pwd" =`, `apiKey =>`); the value is what follows. */
const ASSIGNED = /(?<![\w$])(["'`]?)([A-Za-z_$][\w$.-]*)\1\s*(?::(?!:)|=>|:=|=(?!=))/g;
/** A string on one line, read where it starts (`lastIndex`); a template string is scanned instead, as it holds code. */
const STRING = /(["'])((?:\\.|(?!\1)[^\\\n])*)\1/y;
const CONFIG_FILE = /\.(ya?ml|ini|properties|toml|cfg|conf)$/;

/**
 * Where the value that starts at `from` ends: at a `,` or `;` outside brackets, where its brackets close, or at the end of a line
 * that does not go on (`||`, `??`, `=`, an open bracket).
 * ponytail: a scan of brackets and one-line literals, not a parser; 600 characters at most.
 */
function valueEnd(text: string, from: number): number {
  let depth = 0;
  const stop = Math.min(text.length, from + 600);
  for (let i = from; i < stop; i++) {
    const c = text[i] as string;
    if (c === '"' || c === "'" || c === "`") {
      const close = text.indexOf(c, i + 1);
      if (close !== -1 && !text.slice(i + 1, close).includes("\n")) i = close;
      continue;
    }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (--depth < 0) return i;
    } else if ((c === "," || c === ";") && depth === 0) return i;
    else if (c === "\n" && depth === 0 && !/(\|\||\?\?|[?:=+(,[{]|\bor|\band)\s*$/.test(text.slice(from, i)) && text.slice(from, i).trim() !== "") return i;
  }
  return stop;
}

/**
 * A text of the suite as a model may read it: a password or another secret it writes is `…`. Blanked are the values of the
 * suite's .env under a secret's name (`secrets`, wherever they are written), every value in a .env file, a literal given to a
 * name like password, token or key, and a literal written as the fallback of an environment variable
 * (`process.env.PWD || "…"`), unless it is a variable's name or an address without a user in it. A template string's text
 * follows that rule, and its `${…}` parts are code wherever it is written: the literals in them, a template's too, follow the rule
 * where they are written. So the names of the variables a secret is built from show (`${env("SHOP_USER")}…${env("SHOP_PWD")}`),
 * and a fallback written in a part does not (`Bearer ${process.env.TOKEN ?? "…"}`).
 * ponytail: what a file builds from parts, or hides under a name that says nothing (`p: "…"` beside no variable), stays; the
 * .env files of the suite's folder alone are read for `secrets`.
 */
export function blankSecrets(text: string, file: string, secrets: string[] = []): string {
  let out = text;
  for (const secret of secrets.filter((s) => s.length >= 4).toSorted((a, b) => b.length - a.length)) out = out.split(secret).join("…");
  if (/(^|\/)\.env[^/]*$/.test(file)) return out.replace(/^(\s*(?:export\s+)?[\w.-]+\s*=\s*)(\S.*)$/gm, "$1…");
  if (CONFIG_FILE.test(file)) out = out.replace(/^(\s*-?\s*["']?([\w.-]+)["']?\s*[:=]\s*)(\S.*)$/gm, (line, head: string, name: string, value: string) => (isSecretName(name) && !/^["'`]/.test(value) ? `${head}…` : line));
  const windows: { from: number; to: number; env: boolean }[] = [];
  for (const m of out.matchAll(ASSIGNED)) if (isSecretName(m[2] as string)) windows.push({ from: m.index, to: valueEnd(out, m.index + m[0].length), env: false });
  for (const m of out.matchAll(ENV_READ)) windows.push({ from: m.index, to: valueEnd(out, m.index + m[0].length), env: true });
  if (windows.length === 0) return out;
  const inside = (at: number) => windows.filter((w) => at >= w.from && at < w.to);
  /** Whether the text of a literal that starts at `at` shows as it is written. */
  const shows = (body: string, at: number): boolean => {
    const around = inside(at);
    if (around.length === 0 || body === "") return true;
    // The name a variable is read by (`env["SHOP_PWD"]`, `getenv("SHOP_PWD")`) stays; so does an address an environment read falls back to.
    const name = /^[A-Z_][A-Z0-9_]*$/.test(body) && /[[(]\s*$/.test(out.slice(Math.max(0, at - 20), at));
    return name || (around.every((w) => w.env) && /^https?:\/\/[^\s@]*$/.test(body));
  };
  /**
   * The string or the template that starts at `at`, inside `depth` templates, as the model reads it, and where it ends; none where
   * it does not close on its line. A template's text follows the rule of a literal; its ${…} parts are code, read as any other
   * wherever the template is.
   */
  const literal = (at: number, depth = 0): [string, number] | undefined => {
    if (out[at] !== "`") {
      STRING.lastIndex = at;
      const m = STRING.exec(out);
      return m === null ? undefined : [shows(m[2] as string, at) ? m[0] : `${m[1]}…${m[1]}`, at + m[0].length];
    }
    if (depth >= 8) return undefined;
    let kept = "`";
    let blanked = "`";
    let start = at + 1;
    for (let i = at + 1; i < out.length && out[i] !== "\n"; i++) {
      if (out[i] === "\\") i++;
      else if (out[i] === "`" || out.startsWith("${", i)) {
        kept += out.slice(start, i);
        blanked += i > start ? "…" : "";
        if (out[i] === "`") return [`${shows(out.slice(at + 1, i), at) ? kept : blanked}\``, i + 1];
        const code = part(i + 2, depth);
        if (code === undefined) return undefined;
        kept += `\${${code[0]}}`;
        blanked += `\${${code[0]}}`;
        start = code[1] + 1;
        i = code[1];
      }
    }
    return undefined;
  };
  /** The code of a ${…} part as the model reads it, and the index of the `}` that closes it on its line; none where none does. */
  const part = (from: number, depth: number): [string, number] | undefined => {
    let read = "";
    let last = from;
    for (let i = from, braces = 0; i < out.length && out[i] !== "\n"; i++) {
      const c = out[i] as string;
      if (c === "}" && braces-- === 0) return [read + out.slice(last, i), i];
      if (c === "{") braces++;
      else if (c === '"' || c === "'" || c === "`") {
        const inner = literal(i, depth + 1);
        if (inner === undefined) return undefined;
        read += out.slice(last, i) + inner[0];
        last = inner[1];
        i = inner[1] - 1;
      }
    }
    return undefined;
  };
  let read = "";
  let last = 0;
  for (let i = 0; i < out.length; i++) {
    const c = out[i] as string;
    if (c !== '"' && c !== "'" && c !== "`") continue;
    let found = literal(i);
    // ponytail: a scan of quotes, braces and templates on one line, eight templates deep at most, not a parser: a regex or a comment
    // with a quote or a brace in a ${…} part can lead it astray. A template it cannot close on its line is blanked to the line's end
    // where it starts in a window, and read as code where not; the lines a template goes on to are read as code. A parser of the
    // suite's language would read them as the template they are.
    if (found === undefined && c === "`" && inside(i).length > 0) {
      const end = out.indexOf("\n", i);
      found = ["`…", end === -1 ? out.length : end];
    }
    if (found === undefined) continue;
    read += out.slice(last, i) + found[0];
    last = found[1];
    i = found[1] - 1;
  }
  return read + out.slice(last);
}

/** The values of the suite's own .env files under a secret's name: blanked wherever the suite writes them again. */
export async function suiteSecrets(dir: string): Promise<string[]> {
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.startsWith(".env")).toSorted();
  const values: string[] = [];
  for (const f of files) {
    for (const m of (await readFile(join(dir, f), "utf8").catch(() => "")).matchAll(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/gm)) {
      const raw = (m[2] as string).trim();
      const value = /^(["'])(.*)\1$/.exec(raw)?.[2] ?? raw.replace(/\s+#.*$/, "");
      if (isSecretName(m[1] as string) && value.length >= 4 && !values.includes(value)) values.push(value);
    }
  }
  return values;
}

export interface SuiteAccount {
  /** Its name for OmniQA: lowercase letters, digits and _. */
  name: string;
  /** The file of the suite its sign-in is written in. */
  file: string;
  /** Who signs in, as that file writes it. */
  values: Record<string, string>;
  /** The variables the rest is read from: the suite's own, or one named for OmniQA where the suite reads it from none. */
  variables: Record<string, string>;
  /** The product's environments it exists on; none: every one. */
  environments: string[];
  usedFor: string;
  changedBy: string;
}

/** The mailbox a suite reads letters from: each part a variable (`$MAILPIT_URL`) or, for the url, the id and the domain, a value its file writes. */
export interface SuiteMailbox {
  /** The service, as the suite names it: Mailpit, Mailosaur. */
  service: string;
  /** The file of the suite that reads the letters. */
  file: string;
  url?: string;
  user?: string;
  /** The password, the API key or the token the service is read with. */
  password?: string;
  /** The service's own id of the box: Mailosaur's server, Mailtrap's inbox. */
  id?: string;
  /** The domain of the addresses the tests are sent letters at. */
  domain?: string;
  /** What every address's own part starts with, where the mail host takes no other. */
  start?: string;
}

const MAILBOX_PARTS = ["url", "user", "password", "id", "domain", "start"] as const;

/** The helper a suite acts as the product's admin with, through the admin API: the file its functions are in. */
export interface SuiteAdmin {
  file: string;
}

export interface SuiteRead {
  commit?: string;
  accounts: SuiteAccount[];
  /** How the suite tests a flow that deletes an account or changes how it signs in, a sentence each. */
  practices: string[];
  /** null: the suite reads no mail; none: a read written before mailboxes were reported, made again at its commit. */
  mailbox?: SuiteMailbox | null;
  /** null: no test acts as the product's admin; none: a read written before admin helpers were reported, made again at its commit. */
  admin?: SuiteAdmin | null;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 300);

export function renderSuiteRead(read: SuiteRead): string {
  const lines = [SUITE_READ_HEADING, "", ...(read.commit === undefined ? [] : [`- read from commit ${read.commit}`])];
  for (const a of read.accounts) {
    const signIn = [...Object.entries(a.values).map(([f, v]) => `${f} ${JSON.stringify(v)}`), ...Object.entries(a.variables).map(([f, v]) => `${f} $${v}`)].join(", ");
    lines.push(`- account ${a.name}, in ${a.file}: ${signIn}; ${a.environments.length === 0 ? "on every environment" : `on ${a.environments.join(", ")} only`}; used for: ${a.usedFor}; changed by: ${a.changedBy}`);
  }
  lines.push(...read.practices.map((p) => `- practice: ${p}`));
  const m = read.mailbox;
  if (m === null) lines.push("- mailbox: none");
  else if (m !== undefined) lines.push(`- mailbox: ${m.service}, in ${m.file}${MAILBOX_PARTS.map((k) => (m[k] === undefined ? "" : `; ${k} ${m[k].startsWith("$") ? m[k] : JSON.stringify(m[k])}`)).join("")}`);
  if (read.admin !== undefined) lines.push(read.admin === null ? "- admin: none" : `- admin: in ${read.admin.file}`);
  return lines.join("\n");
}

const PAIR = String.raw`[a-z]+ (?:"(?:[^"\\]|\\.)*"|\$[A-Z_][A-Z0-9_]*)`;
const ACCOUNT_LINE = new RegExp(String.raw`^- account ([a-z0-9_]+), in (.+?): (${PAIR}(?:, ${PAIR})*); on ([^;]+); used for: (.*?); changed by: (.*)$`, "gm");

/** The read a tests file holds, as `renderSuiteRead` wrote it; none where the suite was not read whole. */
export function parseSuiteRead(text: string): SuiteRead | undefined {
  const section = suiteReadOf(text);
  if (section === undefined) return undefined;
  const commit = /^- read from commit (\S+)$/m.exec(section)?.[1];
  const accounts = [...section.matchAll(ACCOUNT_LINE)].map((m): SuiteAccount => {
    const values: Record<string, string> = {};
    const variables: Record<string, string> = {};
    for (const [, field, v] of (m[3] as string).matchAll(new RegExp(String.raw`([a-z]+) ("(?:[^"\\]|\\.)*"|\$[A-Z_][A-Z0-9_]*)`, "g"))) {
      if ((v as string).startsWith('"')) values[field as string] = JSON.parse(v as string) as string;
      else variables[field as string] = (v as string).slice(1);
    }
    const where = m[4] as string;
    return { name: m[1] as string, file: m[2] as string, values, variables, environments: where === "every environment" ? [] : where.replace(/ only$/, "").split(", "), usedFor: m[5] as string, changedBy: m[6] as string };
  });
  const box = /^- mailbox: (?:none|([^,\n]+), in ([^;\n]+)((?:; [a-z]+ (?:"(?:[^"\\\n]|\\.)*"|\$[A-Z_][A-Z0-9_]*))*))$/m.exec(section);
  const mailbox = box === null ? undefined : box[1] === undefined ? null : mailboxOf(box[1], box[2] as string, box[3] as string);
  const helper = /^- admin: (?:none|in (.+))$/m.exec(section);
  const admin = helper === null ? undefined : helper[1] === undefined ? null : { file: helper[1] };
  return { ...(commit === undefined ? {} : { commit }), accounts, practices: [...section.matchAll(/^- practice: (.*)$/gm)].map((m) => m[1] as string), ...(mailbox === undefined ? {} : { mailbox }), ...(admin === undefined ? {} : { admin }) };
}

/** A mailbox line's parts: `; url $MAILPIT_URL; domain "mail.shop.test"`. */
function mailboxOf(service: string, file: string, parts: string): SuiteMailbox {
  const m: SuiteMailbox = { service, file };
  for (const [, k, v] of parts.matchAll(/; ([a-z]+) ("(?:[^"\\\n]|\\.)*"|\$[A-Z_][A-Z0-9_]*)/g)) {
    if ((MAILBOX_PARTS as readonly string[]).includes(k as string)) m[k as (typeof MAILBOX_PARTS)[number]] = (v as string).startsWith('"') ? (JSON.parse(v as string) as string) : (v as string);
  }
  return m;
}

/** The first mailbox the reads of the product's test repositories found, with the repository's name. */
export async function suiteMailbox(cwd: string, product: Pick<Product, "test_repos">): Promise<(SuiteMailbox & { repo: string }) | undefined> {
  for (const source of product.test_repos ?? []) {
    const rel = testsKnowledgeFile(source);
    const mailbox = parseSuiteRead(await readFile(join(cwd, KNOWLEDGE_DIR, rel), "utf8").catch(() => ""))?.mailbox;
    if (mailbox) return { ...mailbox, repo: basename(rel, ".md") };
  }
  return undefined;
}

/** The first admin helper the reads of the product's test repositories found, with the repository's name. */
export async function suiteAdmin(cwd: string, product: Pick<Product, "test_repos">): Promise<(SuiteAdmin & { repo: string }) | undefined> {
  for (const source of product.test_repos ?? []) {
    const rel = testsKnowledgeFile(source);
    const admin = parseSuiteRead(await readFile(join(cwd, KNOWLEDGE_DIR, rel), "utf8").catch(() => ""))?.admin;
    if (admin) return { ...admin, repo: basename(rel, ".md") };
  }
  return undefined;
}

/** The accounts the reads of the product's test repositories found, each with the repository's name. */
export async function suiteAccounts(cwd: string, product: Pick<Product, "test_repos">): Promise<(SuiteAccount & { repo: string })[]> {
  const found: (SuiteAccount & { repo: string })[] = [];
  for (const source of product.test_repos ?? []) {
    const rel = testsKnowledgeFile(source);
    const read = parseSuiteRead(await readFile(join(cwd, KNOWLEDGE_DIR, rel), "utf8").catch(() => ""));
    for (const a of read?.accounts ?? []) found.push({ ...a, repo: basename(rel, ".md") });
  }
  return found;
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const object = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });

/** A suite as a model reads it: its files by path, each one's text with every secret blanked, the three tools that show them, and a transcript that hides the values of the suite's own .env files too. */
export interface OpenSuite {
  files: string[];
  /** The values no tool shows: the ones it was opened with, and those of the suite's own .env files. */
  secrets: string[];
  textOf(path: string): Promise<string>;
  /** list_files, search and read_file. */
  tools: AgentTool[];
  transcript: Transcript;
}

/** Open the suite in `dir` for a model's read. `known`: values no tool shows besides the suite's own (the project's keys and accounts). */
export async function openSuite(dir: string, to: Transcript, known: string[] = []): Promise<OpenSuite> {
  const { files } = await listFiles(dir);
  const secrets = [...known, ...(await suiteSecrets(dir))];
  const texts = new Map<string, string>();
  const textOf = async (path: string): Promise<string> => {
    if (!files.includes(path)) throw new Error(`${path}: not a file of the suite (list_files names them; a file git ignores is not read)`);
    let text = texts.get(path);
    if (text === undefined) {
      const raw = await readFile(join(dir, path)).catch(() => Buffer.alloc(0));
      text = raw.length > MAX_FILE || raw.subarray(0, 8_000).includes(0) ? "" : blankSecrets(raw.toString("utf8"), path, secrets);
      texts.set(path, text);
    }
    return text;
  };
  // The transcript records the model's answers too: a value of the suite's .env is hidden there as in what the tools show.
  const hide = (text: string): string => blankSecrets(text, "", secrets);
  const transcript: Transcript = {
    file: to.file,
    append: (entry) => to.append(JSON.parse(JSON.stringify(entry, (_key, value: unknown) => (typeof value === "string" ? hide(value) : value))) as Record<string, unknown>),
    redact: (text) => hide(to.redact?.(text) ?? text),
  };
  const tools: AgentTool[] = [
    {
      name: "list_files",
      description: "The suite's files, by path (a folder's with under).",
      schema: object({ under: str("A folder to list, or empty for every file") }, []),
      run: async (args) => {
        const under = typeof args.under === "string" ? args.under.replace(/\/*$/, "") : "";
        const listed = files.filter((f) => under === "" || f.startsWith(`${under}/`));
        return [`${listed.length} files${under === "" ? "" : ` under ${under}`}:`, ...listed.slice(0, MAX_LIST), ...(listed.length > MAX_LIST ? [`… ${listed.length - MAX_LIST} more: list_files with under for a folder's`] : [])].join("\n");
      },
    },
    {
      name: "search",
      description: `Lines of the suite's files that match a regular expression, case ignored: path:line: text, ${MAX_HITS} at most. Secrets show as …`,
      schema: object({ pattern: str("A regular expression, e.g. signIn|login|password") }),
      run: async (args) => {
        const pattern = String(args.pattern);
        let re: RegExp;
        try {
          re = new RegExp(pattern, "i");
        } catch {
          re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        }
        const hits: string[] = [];
        for (const path of files) {
          const lines = (await textOf(path)).split("\n");
          for (const [i, line] of lines.entries()) if (re.test(line)) hits.push(`${path}:${i + 1}: ${line.trim().slice(0, 200)}`);
          if (hits.length > MAX_HITS) break;
        }
        if (hits.length === 0) return "no line matches";
        return [...hits.slice(0, MAX_HITS), ...(hits.length > MAX_HITS ? ["… more lines match: narrow the pattern"] : [])].join("\n");
      },
    },
    {
      name: "read_file",
      description: `A file of the suite, its lines numbered, ${MAX_READ} characters at a time from line from. Secrets show as …`,
      schema: object({ path: str("The file's path, as list_files names it"), from: { type: "integer", description: "The first line (default 1)" } }, ["path"]),
      run: async (args) => {
        const path = String(args.path);
        const lines = (await textOf(path)).split("\n");
        const from = Math.max(1, Number(args.from ?? 1) || 1);
        const out: string[] = [];
        let size = 0;
        let i = from - 1;
        for (; i < lines.length && size < MAX_READ; i++) {
          out.push(`${i + 1}: ${lines[i]}`);
          size += (lines[i] as string).length + 8;
        }
        return [`${path}, lines ${from} to ${i} of ${lines.length}:`, ...out, ...(i < lines.length ? [`… read_file with from: ${i + 1} for the rest`] : [])].join("\n");
      },
    },
  ];
  return { files, secrets, textOf, tools, transcript };
}

export interface ReadSuiteOptions {
  /** The suite as the groundwork listed its titles: its tests file, the folder it was read from, its commit. */
  tests: Pick<TestsResult, "name" | "file" | "dir" | "commit">;
  product: Product;
  models: Models;
  transcript: Transcript;
  /** Values no tool shows besides the suite's own (the project's keys and accounts). */
  secrets?: string[];
  log?: (line: string) => void;
}

/**
 * Read a suite whole and write what it says of its accounts above its titles. A suite whose commit was read already is not
 * read again. ponytail: a suite outside git has no commit, so it is read at every plan.
 */
export async function readSuite(o: ReadSuiteOptions): Promise<{ status: "read" | "unchanged" | "no report"; calls: number; read?: SuiteRead; why?: string }> {
  const before = parseSuiteRead(await readFile(o.tests.file, "utf8"));
  if (before !== undefined && o.tests.commit !== undefined && before.commit === o.tests.commit && before.mailbox !== undefined && before.admin !== undefined) return { status: "unchanged", calls: 0, read: before };
  const { files, textOf, tools: reading, transcript } = await openSuite(o.tests.dir, o.transcript, o.secrets);
  const environments = Object.keys(o.product.environments);
  let made: SuiteRead | undefined;
  const tools: AgentTool[] = [
    ...reading,
    {
      name: "report",
      description: "What the suite says of its accounts, once, at the end: it ends the read.",
      final: true,
      schema: object({
        accounts: {
          type: "array",
          description: `The accounts the tests sign in with, ${MAX_ACCOUNTS} at most, the ones signed in with most first`,
          items: object({
            name: str("Its name for OmniQA, from how the suite names it: lowercase letters, digits and _ (member1 for Member1)"),
            file: str("The file of the suite its sign-in is written in, as list_files names it"),
            signIn: {
              type: "array",
              description: "What its sign-in takes: who signs in, and the password or one-time code",
              items: object({
                field: { type: "string", enum: FIELDS, description: "email, username, login, user or phone for who signs in; password or code for what proves it" },
                value: str("Who signs in, exactly as that file writes it; empty for a password or a code, and where the file builds it or reads it from a variable"),
                variable: str("The environment variable the suite reads it from (SHOP_PASSWORD), in capitals; empty where it reads it from none"),
              }),
            },
            environments: { type: "array", items: { type: "string", enum: environments }, description: "The product's environments it exists on, by the tests that sign in as it; empty: every one, or one you cannot place" },
            usedFor: str("Which tests sign in as it and what for (its data, a subscription bought in advance, a role), in a sentence"),
            changedBy: str("What the tests change or delete of it (its password, its email, the account), or that none does"),
          }),
        },
        practices: { type: "array", items: { type: "string" }, description: "How the suite tests a flow that deletes an account or changes how one signs in (an account a test makes first, or a listed one), a sentence each naming its files" },
        mailbox: object({
          service: str("The mail service the tests read letters from (Mailpit, MailHog, Mailosaur, Mailtrap or another), as the suite names it; empty where no test reads mail"),
          file: str("The file of the suite that reads the letters, as list_files names it"),
          url: str("The environment variable the suite reads the service's address from (MAILPIT_BASE_URL), or the address the file writes"),
          user: str("The environment variable of the service's user; empty where none"),
          password: str("The environment variable of the service's password, API key or API token; empty where none"),
          id: str("The environment variable of the service's id of the box (MAILOSAUR_SERVER_ID, MAILTRAP_INBOX_ID), or the id the file writes; empty where the service has none"),
          domain: str("The environment variable the domain of the tests' addresses is read from (MAIL_DOMAIN), or the domain the file writes"),
          start: str("What every address's own part must start with, where the suite says the mail host takes no other (shop for shop_…@…); empty where any will do"),
        }),
        admin: object({ file: str("The file of the suite whose functions act as the product's admin through its API for a test (a subscription given to a user, an account deleted), as list_files names it; empty where no test does") }),
      }, ["accounts", "practices"]),
      run: async (args) => {
        made = await checkReport(args as unknown as Report, files, textOf, o.tests.commit);
        await writeFile(o.tests.file, withSuiteRead(await readFile(o.tests.file, "utf8"), renderSuiteRead(made)));
        return `wrote ${made.accounts.length} accounts and ${made.practices.length} practices to ${testsKnowledgeFile(o.tests.name)}`;
      },
    },
  ];
  const run = await runAgent({
    role: "writer",
    skill: await loadSkill("read-tests"),
    tools,
    input: `Read the tests the team already has in ${o.tests.name}: ${files.length} files${o.tests.commit === undefined ? "" : ` at commit ${o.tests.commit}`}. The product's environments are ${environments.join(", ")}; an account's environments are among these names.`,
    models: o.models,
    transcript,
    product: o.product,
    budget: READ_BUDGET,
    recent: 6,
    // A model reads to its last call, and a report refused there is lost: it reports with calls to spare.
    status: (left) =>
      left > REPORT_BY
        ? `Model calls left: ${left}, this one included. Call report by the time ${REPORT_BY} are left, so that a report it refuses can be sent again.`
        : `Model calls left: ${left}, this one included: call report now with what you have found, and send it again with its problems fixed if it is refused.`,
    ...(o.log === undefined ? {} : { log: o.log }),
  });
  if (made !== undefined) return { status: "read", calls: run.calls, read: made };
  // A model that said it was done without a report found nothing to report; one whose report was refused, that ran out of
  // steps, or whose tools failed did not finish, and the row says which.
  if (run.status === "done") return { status: "no report", calls: run.calls };
  const refused = run.steps.findLast((s) => s.tool === "report")?.error?.replace(/^(invalid arguments for report|report failed): /, "").split("; ");
  const why = refused !== undefined ? `its report was refused: ${refused[0]}${refused.length > 1 ? `, and ${refused.length - 1} more problem${refused.length > 2 ? "s" : ""}` : ""}` : run.status === "budget" ? "it ran out of steps" : "its tools failed twice in a row";
  return { status: "no report", calls: run.calls, why };
}

interface Report {
  accounts: { name: string; file: string; signIn: { field: string; value: string; variable: string }[]; environments: string[]; usedFor: string; changedBy: string }[];
  practices: string[];
  mailbox?: Record<"service" | "file" | (typeof MAILBOX_PARTS)[number], string>;
  admin?: { file: string };
}

/**
 * A report as it is written: a name OmniQA takes, a file of the suite, who signs in as the file writes it (a value it does not
 * hold is none), a variable for the rest (one named for OmniQA where the suite reads it from none).
 */
async function checkReport(report: Report, files: string[], textOf: (path: string) => Promise<string>, commit: string | undefined): Promise<SuiteRead> {
  const problems: string[] = [];
  const accounts: SuiteAccount[] = [];
  for (const a of report.accounts.slice(0, MAX_ACCOUNTS)) {
    const name = a.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    if (name === "" || accounts.some((b) => b.name === name)) problems.push(`account ${a.name}: give each account a name of its own, in lowercase letters, digits and _`);
    if (!files.includes(a.file)) problems.push(`account ${a.name}: ${a.file} is not a file of the suite`);
    if (!a.signIn.some((s) => WHO.includes(s.field))) problems.push(`account ${a.name}: say who signs in (${WHO.join(", ")})`);
    if (problems.length > 0) continue;
    const text = await textOf(a.file);
    const values: Record<string, string> = {};
    const variables: Record<string, string> = {};
    for (const s of a.signIn) {
      if (WHO.includes(s.field) && s.value.trim() !== "" && !s.value.includes("…") && text.includes(s.value)) values[s.field] = s.value;
      else variables[s.field] = /^[A-Z_][A-Z0-9_]*$/.test(s.variable) ? s.variable : `OMNIQA_${name.toUpperCase()}_${s.field.toUpperCase()}`;
    }
    accounts.push({ name, file: a.file, values, variables, environments: [...new Set(a.environments)], usedFor: oneLine(a.usedFor), changedBy: oneLine(a.changedBy) });
  }
  const mailbox = await checkMailbox(report.mailbox, files, textOf, problems);
  const helper = report.admin?.file.trim() ?? "";
  if (helper !== "" && !files.includes(helper)) problems.push(`admin: ${helper} is not a file of the suite`);
  if (problems.length > 0) throw new Error(problems.join("; "));
  return { ...(commit === undefined ? {} : { commit }), accounts, practices: report.practices.map(oneLine).filter((p) => p !== "").slice(0, 5), mailbox, admin: helper === "" ? null : { file: helper } };
}

/** A reported variable's name as product.yaml writes it, `$NAME`; none where it is no name. */
const asVariable = (v: string): string | undefined => (/^[A-Z_][A-Z0-9_]*$/.test(v) ? `$${v}` : undefined);

/** A reported mailbox as it is written: names of variables, and a url or a domain only as its file writes it; none where the suite reads no mail. */
async function checkMailbox(m: Report["mailbox"], files: string[], textOf: (path: string) => Promise<string>, problems: string[]): Promise<SuiteMailbox | null> {
  if (m === undefined || m.service.trim() === "") return null;
  if (!files.includes(m.file)) {
    problems.push(`mailbox: ${m.file} is not a file of the suite`);
    return null;
  }
  const text = await textOf(m.file);
  const written = (v: string, shape: RegExp): string | undefined => (shape.test(v) && text.includes(v) ? v : undefined);
  const parts: Partial<SuiteMailbox> = {
    url: asVariable(m.url) ?? written(m.url, /^https?:\/\/[^\s"'`]+$/),
    user: asVariable(m.user),
    password: asVariable(m.password),
    id: asVariable(m.id) ?? written(m.id, /^[A-Za-z0-9_-]{1,64}$/),
    domain: asVariable(m.domain) ?? written(m.domain, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i),
    start: /^[A-Za-z0-9_.-]{1,40}$/.test(m.start) ? m.start : undefined,
  };
  return { service: oneLine(m.service).replace(/[,;]/g, " ").slice(0, 40), file: m.file, ...Object.fromEntries(Object.entries(parts).filter(([, v]) => v !== undefined)) };
}
