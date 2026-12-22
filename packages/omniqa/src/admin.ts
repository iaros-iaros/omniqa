import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { requestApi, type APIRequestContext, type APIResponse } from "@omniqa/browser";
import { importFile } from "@omniqa/core";
import { heardApi, quoteAnswer } from "./auth.ts";

/** `.omniqa/admin.ts`: what the product's admin does for a test, through the admin API. */
export const ADMIN_FILE = ".omniqa/admin.ts";

/** The account a test signed up, as an action reads it: its id is the one the sign-up's answer held. */
export interface AdminMember {
  id: string;
  email: string;
  username: string;
}

/** What an action is given. */
export interface AdminContext {
  /** The request client on the admin API's address, signed in as the file's account: its cookies go with every request. */
  api: APIRequestContext;
  /** The account the test signed up with signUp. */
  member: AdminMember;
  /** The address of the page the test is on. */
  url: string;
}

/** One thing the admin does: `"add subscription": { does, args, run }`. */
export interface AdminAction {
  /** What it does, in a line: the planner and the writer read it. */
  does: string;
  /** Its arguments, each with what it takes: `{ tier: "pro or premium, default pro" }`. */
  args?: Record<string, string>;
  /**
   * Does it. A request's answer it returns is judged: one that is not ok fails the step, with what the admin API said. An
   * error it throws fails the step too.
   */
  // `any`: an action reads its own arguments and gives each its default.
  run(context: AdminContext, args: Record<string, any>): unknown;
}

/** `.omniqa/admin.ts`'s default export: `export default { account, signIn, actions } satisfies AdminActions`. */
export interface AdminActions {
  /** The account of `.omniqa/test-accounts.yaml` that signs in to the admin API: the actions run where it exists. */
  account: string;
  /** The admin API's address, from the environment's (`https://admin.shop.example` from `https://shop.example`); without it, the environment's own. */
  url?(site: string): string;
  /** Signs the account in on `api`, once a test: the cookies of its answer are kept. `account` holds the account's fields, each variable read. */
  signIn(api: APIRequestContext, account: Record<string, string>): unknown;
  actions: Record<string, AdminAction>;
}

/** `.omniqa/admin.ts`'s default export as the file is now, checked; undefined where the project has none. */
export async function loadAdmin(cwd: string): Promise<AdminActions | undefined> {
  const file = join(cwd, ADMIN_FILE);
  const text = await readFile(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (text === undefined) return undefined;
  let own: unknown;
  try {
    own = (await importFile(file, text)).default;
  } catch (err) {
    throw new Error(`${ADMIN_FILE}: ${(err as Error).message.split("\n")[0]}`, { cause: err });
  }
  const admin = own as Partial<AdminActions> | null | undefined;
  if (typeof admin?.account !== "string" || typeof admin.signIn !== "function" || typeof admin.actions !== "object" || admin.actions === null) {
    throw new Error(`${ADMIN_FILE} must export default { account, signIn, actions }: the account of .omniqa/test-accounts.yaml that signs in, how it signs in, and each action as { does, run }`);
  }
  for (const [name, action] of Object.entries(admin.actions as Record<string, Partial<AdminAction> | null | undefined>)) {
    if (typeof action?.does !== "string" || typeof action.run !== "function") throw new Error(`the action ${JSON.stringify(name)} of ${ADMIN_FILE} must be { does, run }: what it does in a line, and the function that does it`);
  }
  return admin as AdminActions;
}

/** The actions as a prompt names them: each with the arguments it takes and what it does. */
export const adminLine = (actions: AdminActions["actions"]): string =>
  `Admin actions (${ADMIN_FILE}), run through the product's admin API, where "the member" is the account the test signed up: ${Object.entries(actions).map(([name, a]) => `${name}${a.args === undefined || Object.keys(a.args).length === 0 ? "" : ` (${Object.entries(a.args).map(([arg, takes]) => `${arg}: ${takes}`).join(", ")})`}: ${a.does}`).join("; ") || "none"}`;

export interface AdminOptions {
  /** The project's folder, where `.omniqa/admin.ts` is. */
  cwd: string;
  /** The environment the test runs on: its url is what the admin API's address is made from. */
  environment: { name: string; url: string; mutations: boolean; httpAuth?: { username: string; password: string } };
  /** The fields of an account of the project by its name; throws where it has none, or not on this environment. */
  account(name: string): Record<string, string>;
  /** The account the test signed up, where it did; its id where the sign-up's answer held one. */
  member(): { id?: string; email: string; username: string } | undefined;
  /** The address of the page now. */
  url(): string | Promise<string>;
  /** Reads the page again after an action, so that it shows what the admin did. */
  reload(): Promise<void>;
  /** Takes the accounts' values out of a line. */
  redact(text: string): string;
  /** Hears each request of the admin API: a test's film. */
  request?(method: string, path: string, status: number): void;
}

/** The admin steps of a test, or of the writer's session: `run` resolves to what the step did. */
export interface Admin {
  run(name: string, args?: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

const isResponse = (v: unknown): v is APIResponse => typeof (v as Partial<APIResponse> | null | undefined)?.ok === "function" && typeof (v as Partial<APIResponse>).status === "function";

/**
 * The actions of `.omniqa/admin.ts` as a test runs them: refused where the environment takes no change, the file's account
 * signed in once on a request client of its own, the action run on the test's member, and the page read again. Every error
 * is the step's, named by it, with the accounts' values taken out.
 */
export function createAdmin(o: AdminOptions): Admin {
  let client: APIRequestContext | undefined;
  let opened: Promise<{ admin: AdminActions; api: APIRequestContext }> | undefined;
  /** What each answer of the admin API was, as a line says it. */
  const said = new WeakMap<APIResponse, string>();
  let last: string | undefined;
  const failing = async <T>(step: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (err) {
      throw new Error(`omniqa: ${step}: ${o.redact((err as Error).message.replace(/^omniqa: /, ""))}`, { cause: err });
    }
  };
  const open = async (): Promise<{ admin: AdminActions; api: APIRequestContext }> => {
    const admin = await loadAdmin(o.cwd);
    if (admin === undefined) throw new Error(`${ADMIN_FILE} is missing: its default export is { account, signIn, actions }, what the product's admin does for a test (docs/reference.md#admin-actions)`);
    const fields = o.account(admin.account);
    const address = admin.url === undefined ? o.environment.url : admin.url(o.environment.url);
    const base = typeof address === "string" ? URL.parse(address) : null;
    if (base === null || !/^https?:$/.test(base.protocol)) throw new Error(`url() of ${ADMIN_FILE} gave ${JSON.stringify(address)}, which is no web address`);
    // The environment's HTTP sign-in is its own host's: an admin API on another host is not sent it.
    client = requestApi(base.href, base.origin === URL.parse(o.environment.url)?.origin ? o.environment.httpAuth : undefined);
    const api = heardApi(client, (method, response) => {
      const path = URL.parse(response.url())?.pathname ?? response.url();
      o.request?.(method, path, response.status());
      last = `${method} ${path} answered HTTP ${response.status()}`;
      said.set(response, last);
    });
    const answer = await admin.signIn(api, fields);
    if (isResponse(answer) && !answer.ok()) {
      const shown = await quoteAnswer(answer, o.redact);
      throw new Error(`the sign-in as ${admin.account} answered HTTP ${answer.status()}${shown === "" ? "" : `: ${shown}`}`);
    }
    return { admin, api };
  };
  return {
    async run(name, args = {}) {
      const { admin, api } = await failing("admin", async () => {
        if (!o.environment.mutations) throw new Error(`refused on ${o.environment.name}: mutations are off (mutations: false in product.yaml)`);
        const ready = await (opened ??= open());
        if (!Object.hasOwn(ready.admin.actions, name)) throw new Error(`no action ${JSON.stringify(name)} in ${ADMIN_FILE}; its actions: ${Object.keys(ready.admin.actions).join(", ")}`);
        return ready;
      });
      const did = await failing(`admin ${JSON.stringify(name)}`, async () => {
        const context: AdminContext = {
          api,
          url: await o.url(),
          get member(): AdminMember {
            const member = o.member();
            if (member === undefined) throw new Error("it acts on the test's member, and the test signed no account up: signUp comes before it");
            return {
              email: member.email,
              username: member.username,
              get id(): string {
                if (member.id === undefined || member.id === "") throw new Error("the sign-up's answer held no id of the test's member");
                return member.id;
              },
            };
          },
        };
        last = undefined;
        const answer = await (admin.actions[name] as AdminAction).run(context, args);
        if (isResponse(answer) && !answer.ok()) {
          const shown = await quoteAnswer(answer, o.redact);
          throw new Error(`${said.get(answer) ?? `the admin API answered HTTP ${answer.status()}`}${shown === "" ? "" : `: ${shown}`}`);
        }
        return `admin ${JSON.stringify(name)}: ${(isResponse(answer) ? said.get(answer) : undefined) ?? last ?? "done"}`;
      });
      await o.reload();
      return did;
    },
    async close() {
      await client?.dispose();
    },
  };
}
