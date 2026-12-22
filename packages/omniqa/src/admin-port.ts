import { describeAccount, runAgent, type AgentTool, type JsonSchema, type Models, type Product, type Transcript } from "@omniqa/core";
import { ADMIN_FILE } from "./admin.ts";
import { loadSkill } from "./skills.ts";
import { openSuite } from "./team-tests.ts";
import { syntaxError, transpile } from "./writer.ts";

/** Model calls of a port at most: the helper, what it reads its address and its sign-in from, a few of its callers, the draft. */
const PORT_BUDGET = 16;
/** The draft is sent while calls are left to send it again when it is refused. */
const DRAFT_BY = 3;

const NAME = /^[a-z][a-z0-9]*( [a-z0-9]+){0,3}$/;
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 300);
const str = (description: string): JsonSchema => ({ type: "string", description });
const object = (properties: Record<string, JsonSchema>): JsonSchema => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

/** A draft as the model answers it: the account, and the bodies of the file's functions. */
interface Draft {
  account: string;
  url: string;
  signIn: string;
  actions: { name: string; does: string; args: { name: string; takes: string }[]; run: string }[];
  notPorted: { name: string; why: string }[];
}

export interface PortedAdmin {
  /** The text of `.omniqa/admin.ts`. */
  text: string;
  /** The account its actions sign in as. */
  account: string;
  /** Its actions, by name. */
  actions: string[];
  /** The helper's functions it leaves out, each with why. */
  notPorted: { name: string; why: string }[];
}

export interface PortAdminOptions {
  /** The suite: its name, and the folder it was read from. */
  tests: { name: string; dir: string };
  /** The helper, as the read of the suite named it. */
  file: string;
  product: Product;
  models: Models;
  transcript: Transcript;
  /** Values no tool shows besides the suite's own (the project's keys and accounts). */
  secrets?: string[];
  log?: (line: string) => void;
}

/**
 * What is wrong with a body the model wrote for `head`: it parses as the body of that one function, and reads nothing but
 * what the function is given. Parsed, never run: the function is printed as JavaScript, and the print is read again as one
 * expression, which a body that closes its function and goes on is not.
 */
function bodyProblems(where: string, head: string, body: string, requests: boolean): string[] {
  const problems: string[] = [];
  try {
    transpile(`(${transpile(`${head} {\n${body}\n}`).trimEnd()});`);
  } catch (err) {
    problems.push(`${where}: its body does not parse as the body of one function: ${oneLine(syntaxError(err).message ?? String(err))}`);
  }
  if (/\bprocess\.env\b|\bimport\.meta\.env\b|\bBun\.env\b/.test(body)) problems.push(`${where}: a body reads no environment variable: what the sign-in sends is the account's (account.password)`);
  if (/(?<![.\w$])fetch\s*\(/.test(body)) problems.push(`${where}: a request goes through api (api.post(path, { data })), which keeps the sign-in's cookies, never through fetch`);
  if (/\b(import|require)\s*\(|^\s*(import|export)\b/m.test(body)) problems.push(`${where}: a body imports nothing: what it needs is given to it`);
  if (body.includes("…")) problems.push(`${where}: a value the tools show as … is not known: no body holds a password, a token or a key`);
  if (requests && !/\bapi\s*\./.test(body)) problems.push(`${where}: its body makes no request through api`);
  return problems;
}

/** A draft as it is written: every problem of it at once, for the model to send it again without them. */
function checkDraft(raw: Draft, secrets: string[]): Draft {
  const problems: string[] = [];
  const text = JSON.stringify(raw);
  if (secrets.some((value) => value.length >= 4 && text.includes(value))) problems.push("the draft holds the value of a secret: a body reads it from the account (account.password), never as a text");
  if (!/^[a-z0-9_]+$/.test(raw.account)) problems.push(`account ${JSON.stringify(raw.account)}: an account's name is lowercase letters, digits and _`);
  const url = raw.url.trim();
  if (url !== "") problems.push(...bodyProblems("url", "function url(site)", url, false));
  problems.push(...bodyProblems("signIn", "async function signIn(api, account)", raw.signIn, true));
  if (raw.actions.length === 0) problems.push("no action: port each function a test calls to have the admin do something for it");
  const names = new Set<string>();
  for (const a of raw.actions) {
    const at = `action ${JSON.stringify(a.name)}`;
    if (!NAME.test(a.name)) problems.push(`${at}: its name is one to four lowercase words (add subscription)`);
    if (names.has(a.name)) problems.push(`${at}: named twice`);
    names.add(a.name);
    if (oneLine(a.does) === "") problems.push(`${at}: say what it does, in a line`);
    for (const arg of a.args) if (!/^[A-Za-z_]\w*$/.test(arg.name)) problems.push(`${at}: the argument ${JSON.stringify(arg.name)} is no name (tier, days)`);
    problems.push(...bodyProblems(at, "async function run({ api, member, url }, args)", a.run, true));
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
  return {
    account: raw.account,
    url,
    signIn: raw.signIn,
    actions: raw.actions.map((a) => ({ name: a.name, does: oneLine(a.does), args: a.args.map((arg) => ({ name: arg.name, takes: oneLine(arg.takes) })), run: a.run })),
    notPorted: raw.notPorted.map((n) => ({ name: oneLine(n.name), why: oneLine(n.why) })).filter((n) => n.name !== ""),
  };
}

/** A function of the file: its head, its body's lines under it. ponytail: a body's lines are moved as they are, so a template literal over several lines gets the indent too; print the bodies through a formatter if a draft ever needs its text exact. */
function method(head: string, body: string, by: number): string[] {
  const lines = body.replace(/^\s*\n|\s+$/g, "").split("\n");
  const margin = Math.min(...lines.filter((l) => l.trim() !== "").map((l) => l.length - l.trimStart().length));
  return [`${" ".repeat(by)}${head} {`, ...lines.map((l) => (l.trim() === "" ? "" : `${" ".repeat(by + 2)}${l.slice(margin).trimEnd()}`)), `${" ".repeat(by)}},`];
}

/** `.omniqa/admin.ts` from a checked draft: OmniQA's frame, the model's bodies in it, and what was left out named at its end. */
function renderAdmin(d: Draft, suite: string, file: string): string {
  return [
    `// What the product's admin does for a test, through its admin API: a test's \`await admin(${JSON.stringify(d.actions[0]?.name)})\` runs the`,
    "// action of that name on the account it signed up (docs/reference.md#admin-actions).",
    `// A model drafted this file from ${oneLine(`${suite} › ${file}`)}: read it before a test runs it.`,
    'import type { AdminActions } from "omniqa/test";',
    "",
    "export default {",
    `  account: ${JSON.stringify(d.account)},`,
    ...(d.url === "" ? [] : method("url(site)", d.url, 2)),
    ...method("async signIn(api, account)", d.signIn, 2),
    "  actions: {",
    ...d.actions.flatMap((a) => [
      `    ${JSON.stringify(a.name)}: {`,
      `      does: ${JSON.stringify(a.does)},`,
      ...(a.args.length === 0 ? [] : [`      args: { ${a.args.map((arg) => `${arg.name}: ${JSON.stringify(arg.takes)}`).join(", ")} },`]),
      // Only what the body reads: an unused name is an error in a project that checks for them.
      ...method(`async run({ ${["api", "member", "url"].filter((n) => new RegExp(String.raw`\b${n}\b`).test(a.run)).join(", ")} }${/\bargs\b/.test(a.run) ? ", args" : ""})`, a.run, 6),
      "    },",
    ]),
    "  },",
    "} satisfies AdminActions;",
    ...(d.notPorted.length === 0 ? [] : ["", `// Not ported from ${oneLine(file)}:`, ...d.notPorted.map((n) => `// - ${n.name}: ${n.why}`)]),
    "",
  ].join("\n");
}

/**
 * Port the helper a team's tests act as the product's admin with to the text of `.omniqa/admin.ts`: a model reads the suite
 * through the tools of its read, every secret blanked, and answers the account and the bodies of the file's functions. Nothing
 * it wrote is run here. Without a draft, `why` says what stopped it.
 */
export async function portAdmin(o: PortAdminOptions): Promise<{ calls: number; ported?: PortedAdmin; why?: string }> {
  const { tools: reading, transcript, secrets } = await openSuite(o.tests.dir, o.transcript, o.secrets);
  let made: Draft | undefined;
  const tools: AgentTool[] = [
    ...reading,
    {
      name: "write_admin",
      description: `The draft of ${ADMIN_FILE}, once, at the end: it ends the port.`,
      final: true,
      schema: object({
        account: str("The account that signs in to the admin API: its name among the task's accounts where it is one of them, else the suite's name for it in lowercase letters, digits and _"),
        url: str('The body of url(site): returns the admin API\'s address from the environment\'s address, e.g. return site.replace("://", "://admin."); empty where the admin API is on the environment\'s own address'),
        signIn: str('The body of async signIn(api, account): the sign-in request, returned, e.g. return api.post("/api/admin/login", { data: { login: account.login, password: account.password } });'),
        actions: {
          type: "array",
          description: "An action for each function a test calls to have the admin do something for it",
          items: object({
            name: str("Its name in a test, one to four lowercase words: add subscription"),
            does: str("What it does to the member, in a line the planner reads: gives the member a subscription"),
            args: { type: "array", description: "What a test's author chooses, none where there is nothing to choose", items: object({ name: str("Its name, as the body reads it from args: tier"), takes: str("What it takes, and its default: pro or premium, default pro") }) },
            run: str("The body of async run({ api, member, url }, args), in TypeScript: the helper's requests through api, the last answer returned"),
          }),
        },
        notPorted: { type: "array", description: "Each function of the helper left out", items: object({ name: str("The function's name in the helper"), why: str("What it needs that a step of a test cannot give, in a line") }) },
      }),
      run: async (args) => {
        made = checkDraft(args as unknown as Draft, secrets);
        return `drafted ${made.actions.length} actions`;
      },
    },
  ];
  const accounts = Object.keys(o.product.accounts).map((name) => describeAccount(o.product, name));
  const run = await runAgent({
    role: "writer",
    skill: await loadSkill("port-admin"),
    tools,
    input: `Port ${o.file} of ${o.tests.name} to ${ADMIN_FILE}. The product's environments: ${Object.entries(o.product.environments).map(([name, e]) => `${name} at ${e.url}`).join(", ")}. Its accounts: ${accounts.join("; ") || "none"}.`,
    models: o.models,
    transcript,
    budget: PORT_BUDGET,
    recent: 6,
    // A draft refused at the last call is lost: it is sent with calls to spare.
    status: (left) => (left > DRAFT_BY ? `Model calls left: ${left}, this one included. Call write_admin by the time ${DRAFT_BY} are left, so that a draft it refuses can be sent again.` : `Model calls left: ${left}, this one included: call write_admin now with what you have read, and send it again with its problems fixed if it is refused.`),
    ...(o.log === undefined ? {} : { log: o.log }),
  });
  if (made !== undefined) return { calls: run.calls, ported: { text: renderAdmin(made, o.tests.name, o.file), account: made.account, actions: made.actions.map((a) => a.name), notPorted: made.notPorted } };
  // A model that said it was done wrote none on purpose, and its last words say why; one whose draft was refused, that ran
  // out of steps, or whose tools failed did not finish.
  if (run.status === "done") return { calls: run.calls, why: `the model wrote none: ${oneLine(run.output)}` };
  const refused = run.steps.findLast((s) => s.tool === "write_admin")?.error?.replace(/^(invalid arguments for write_admin|write_admin failed): /, "").split("; ");
  const why = refused !== undefined ? `its draft was refused: ${refused[0]}${refused.length > 1 ? `, and ${refused.length - 1} more problem${refused.length > 2 ? "s" : ""}` : ""}` : run.status === "budget" ? "it ran out of steps" : "its tools failed twice in a row";
  return { calls: run.calls, why };
}
