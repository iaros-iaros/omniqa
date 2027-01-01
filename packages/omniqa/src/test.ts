import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { requestApi, type APIRequestContext, type APIResponse, type ContextOptions } from "@omniqa/browser";
import { accountOn, MAILBOX_SHAPE, type Mailbox, createAgent, createMemory, createModels, fileKind, onlyOn, markedDevices, modelFor, openIndex, openRecording, parseProduct, readProduct, recordingPath, redactor, replays, SPEC_FILE, testGroup, type Agent, type ModelRequest, type Models, type Picture, type RecordingStore, type Role, productSecrets } from "@omniqa/core";
import { browserOf, connectDevice, createDeviceEngine, type DeviceClient, type DeviceEngine } from "@omniqa/device";
import { contextOptionsFor, createWebEngine, expectLogin, fillCode, fillWho, hostPatterns, linkedPatterns, pageApi, seedContext, SIGNED_UP, type BrowserLike, type ContextLike, type LoginOptions, type PageLike, type RequestLike } from "@omniqa/web";
import { createAdmin, type Admin } from "./admin.ts";
import { authFile, heardApi, parseSignUp, quoteAnswer, readOnlyApi, signInRequests, signUpRefusal, signUpWith, tearDown, type Teardown } from "./auth.ts";
import { browserFor, defaultRetries, grepPattern, posix, stepSaid, webContextOptions, type DeviceUse, type OmniqaUse } from "./devices.ts";
import { createFilm, PLACE, STEP, type Film } from "./film.ts";
import { loadSteps, STEPS_DIR, stepsRecording } from "./steps.ts";
import { createMail, MAIL_WAIT, type Mail, type MailPage } from "./mail.ts";

export type { Mail };
import { MESSAGE, type AttemptRecord, type Message, type RunOptions } from "./runner.ts";

/**
 * The agent of a test: its steps in a user's words, and the project's steps functions (`tests/steps/*.ts`), each called by its
 * name: `await agent.steps.finishWizard();`. A steps function is recorded once, under its name, for every test that calls it.
 */
export interface TestAgent extends Agent {
  // ponytail: a function by any name and typed as anything (a project's TypeScript may hold a value by name to be undefined), so a
  // typo is caught by the run, which lists the names there are; types generated from the steps files are the upgrade.
  steps: Record<string, any>;
}

export interface AgentFixtures {
  /** The run's options: the environment, the models, the project; set by omniqa test. */
  omniqa: OmniqaUse;
  /** Override the model layer, e.g. `test.use({ models: fake })` in a test file. */
  models: Models | undefined;
  /** Override the agent-device client of a device project, e.g. `test.use({ deviceClient: fake })`. */
  deviceClient: DeviceClient | undefined;
  agent: TestAgent;
  /** Log in as a product.yaml account by name, or as the account the test signed up, by what its signUp returned (`const member = await signUp(); … await logIn(member)`), through the crawl's login heuristic (crawl.login_path, default /login). `{ password: "wrong", expect: "failure" }` signs in with that password instead, expects the failure and resolves to the error the page shows ("" on a plain success); `{ expect: "failure" }` alone expects the product to refuse the account's own password (an account its admin deleted). */
  logIn: (account: string | { email: string; password: string }, o?: LoginOptions) => Promise<string>;
  /** Sign a throwaway account up through the sign-up spec of tests/<tier>/api/_auth.ts (written by omniqa write's write_signup) on the page's context, reload the page and return the credentials; refused where mutations are off, on either tier. `overrides` replace generated fields. After the test, passed or failed, the account is deleted through the spec's teardown (a refused deletion is a warning in the report). */
  signUp: (overrides?: Record<string, string>) => Promise<{ email: string; password: string }>;
  /** Run an action of `.omniqa/admin.ts` as the product's admin, through the admin API (web projects): `admin("add subscription", { tier: "pro" })`. The file's account signs in once a test; the action acts on the account the test's signUp signed up, and the page is reloaded after it. Refused where mutations are off; an answer that is not ok fails the test with what the admin API said. Resolves to what it did. */
  admin: (action: string, args?: Record<string, unknown>) => Promise<string>;
  /** The letters of the test's address in product.yaml's mailbox (web projects): its address, a letter's link opened on the product, what a letter says, the address and a letter's code typed into the page. */
  mail: Mail;
  /** The request client on the environment's url (Bun's fetch with a cookie jar), for deterministic API tests (tests/<tier>/api/*.api.ts); tests/<tier>/api/_auth.ts signs it in. On an environment with `api: { mode: page }` (the production tier's default) the requests are the page's own fetch after it opened the url once: the browser's cookies, user agent, Origin and network stack. */
  api: APIRequestContext;
}

/** Everything a test body may destructure. The browser objects are the driver's (@omniqa/browser), typed by the surface the engine uses. */
export interface Fixtures extends AgentFixtures {
  browser: BrowserLike;
  context: ContextLike;
  page: PageLike;
}

/** What a test knows about itself: `test.info()` returns it and the fixtures read it. */
export interface TestInfo {
  title: string;
  /** The describe titles, then the title. */
  titlePath: string[];
  /** The tags of the describes, then the test's own, a device's mark (`*mobile`) among them. */
  tags: string[];
  /** The spec file, absolute. */
  file: string;
  project: { name: string; testDir: string };
  /** `rootDir` is the test directory, as Playwright's was: recordings, uploads and the device session's cwd resolve against it. */
  config: { rootDir: string };
  /** 0 on the first attempt. */
  retry: number;
  /** The test process's slot among the files that run side by side, 0-based: OMNIQA_WORKER. */
  parallelIndex: number;
  annotations: { type: string; description?: string }[];
  attachments: { name: string; path: string; contentType: string }[];
  status?: AttemptRecord["status"];
  expectedStatus: "passed" | "skipped";
  /** test-results/<file>-<title>-<project>[-repeatN][-retryN], cleared before the attempt. */
  outputDir: string;
  outputPath(...parts: string[]): string;
  /** `skip(true, reason)` ends the test as skipped at once, from anywhere in it. */
  skip(condition?: boolean, reason?: string): void;
}

export interface TestOptions {
  tag?: string | string[];
}
type Body = (fixtures: Fixtures, info: TestInfo) => Promise<void> | void;
/** A hook with the describe titles around its declaration: it runs for the tests under them. */
interface Hook {
  path: string[];
  fn: Body;
}

/** OMNIQA_RUN: the options file omniqa test writes for every test process (product.yaml and instructions.md ride in it, more than one environment string may hold). */
const run: RunOptions | undefined = process.env.OMNIQA_RUN === undefined ? undefined : (JSON.parse(readFileSync(process.env.OMNIQA_RUN, "utf8")) as RunOptions);
const options = (): RunOptions => {
  if (run === undefined) throw new Error("omniqa: run the tests with omniqa test (it knows the project, the environment and the browser)");
  return run;
};
/** The spec file: what the entry of this test process (spec.ts) was started on. */
const specFile = process.argv[2] ?? "";

class SkipTest extends Error {}
class TestTimeout extends Error {}

/** What the runner hears of this test process: a line of its own on stdout, in order with what the tests print there. */
const tell = (message: Message): void => {
  process.stdout.write(`${MESSAGE}${JSON.stringify(message)}\n`);
};

/** The file's tests in the order they were declared: the process runs them one after another once the file has loaded. `only`: test.only, or a test of a describe.only block. */
const declared: { title: string; titlePath: string[]; only: boolean; /** Declared skipped: it takes no step. */ skipped: boolean; run: (id: number) => Promise<void> }[] = [];

/** Per-file state (one process per file): test.use() options (the context's, e.g. viewport or locale, go to newContext), the describe titles and tags around a test(), a skip declared at file or block level, the hooks, and the browser the file's tests share. */
const uses: { models?: Models; deviceClient?: DeviceClient; context?: ContextOptions; timeout?: number; skip?: { reason: string; depth: number } } = {};
const describes: string[] = [];
const describeTags: string[] = [];
const hooks: { beforeEach: Hook[]; afterEach: Hook[] } = { beforeEach: [], afterEach: [] };
let browser: Promise<BrowserLike> | undefined;
/** The environment's url as the browser's pages reach it: on a phone the port adb reversed, else the environment's own (set with the browser). */
let pageUrl: string | undefined;
const urlFor = (omniqa: OmniqaUse): string | undefined => pageUrl ?? omniqa.environment?.url;
const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`omniqa: ${message}`);
}

/** The fields of an account (of `.omniqa/test-accounts.yaml`, or of product.yaml), its `$VAR` values read from the environment: what tests/<tier>/api/_auth.ts sends. Reads them under `rootDir` (default: the current directory, the project root under omniqa test). */
export function accountFields(name: string, rootDir = process.cwd()): Record<string, string> {
  const product = parseProduct(readProduct(rootDir), process.env);
  const fields = product.accounts[name];
  if (fields === undefined) throw new Error(`omniqa: account ${JSON.stringify(name)} is not in product.yaml`);
  return fields;
}

/** How a test's notes reach the runner while the test runs, by its info: the attempt registers it. */
const live = new WeakMap<TestInfo, (message: string) => void>();

/**
 * A line the run notes about a test (a step the agent planned, recorded or healed, a teardown that failed): kept with
 * the attempt, so the report holds it and the runner prints under the test what is worth a line, and said to the runner
 * at once, for the line that shows what is running. The attempt's film reads how its step was done.
 */
function note(info: TestInfo, message: string): void {
  info.annotations.push({ type: "omniqa", description: message });
  live.get(info)?.(message);
  filming.get(info)?.film.noted(message);
}

/** An attempt's film and what it reads the attempt's model calls and its screen through: a fixture that knows them says so. */
interface Filming {
  film: ReturnType<typeof createFilm>;
  calls: () => number;
  snap: () => Promise<Picture | undefined>;
}
const filming = new WeakMap<TestInfo, Filming>();

/** The attempt's film, where the run films (`omniqa test` names a folder for the films of the attempts that fail). */
function filmOf(info: TestInfo): Filming | undefined {
  if (options().film === undefined) return undefined;
  let made = filming.get(info);
  if (made === undefined) {
    const own: Filming = { film: createFilm({ redact: secretsRedactor(options().omniqa), calls: () => own.calls(), snap: () => own.snap() }), calls: () => 0, snap: async () => undefined };
    made = own;
    filming.set(info, made);
  }
  return made;
}

/** A page for a frame no action brings (an assert's end, the page as a test failed): a JPEG of the window, as the engine's frames are. */
const pageSnap = (page: PageLike) => async (): Promise<Picture> => ({ data: (await page.screenshot({ type: "jpeg", quality: 70, scale: "css", caret: "initial", timeout: 5_000 })).toString("base64"), type: "image/jpeg", scale: 1 });

/** What a page asked for itself: a document or a call of its own, not every image and stylesheet. */
const pagesOwn = (request: RequestLike): boolean => ["document", "xhr", "fetch"].includes(request.resourceType());

/** A url as a film keeps it: its path and its query, never the host. */
const pathOf = (url: string): string => {
  const parsed = URL.parse(url);
  return parsed === null ? url : `${parsed.pathname}${parsed.search}`;
};

/** The request client with each call on film: the method, the path, the status that came back. */
const filmedApi = (api: APIRequestContext, film: Filming["film"]): APIRequestContext => heardApi(api, (method, response) => film.request(method, pathOf(response.url()), response.status()));

/** The account a test's signUp signed up, by the test's info: what its admin steps act on. */
const members = new WeakMap<TestInfo, { id?: string; email: string; username: string }>();

/** The test's agent, by the test's info: a timeout's message goes on with the step it runs, and a fixture that acts on the product, or waits while the product does, says so to it (`elsewhere`). */
const agents = new WeakMap<TestInfo, ReturnType<typeof createAgent>>();

/** How many model calls the test's agent made, by the test's info: the attempt says so itself, whatever became of its teardown. */
const counts = new WeakMap<TestInfo, () => number>();

/** The throwaway accounts' teardowns in the report: a note each, never a failure. */
function reportTeardowns(info: TestInfo, done: Teardown[]): void {
  for (const t of done) note(info, `omniqa: ${t.message}`);
}

/**
 * What the evidence an agent records never keeps: the env values the model keys and product.yaml's `$VAR` references name, and
 * the accounts' fields (literal ones too; a product.yaml whose `$VAR` is unset here keeps only what is set).
 */
function secretsRedactor(omniqa: OmniqaUse): (text: string) => string {
  const names = [...Object.values(omniqa.models).map((m) => m.apiKeyEnv), ...[...(omniqa.product ?? "").matchAll(/\$([A-Za-z_]\w*)/g)].map((m) => m[1] as string)];
  let accounts: string[] = [];
  try {
    accounts = productSecrets(parseProduct(omniqa.product ?? "", process.env));
  } catch {
    // an unset $VAR: its value is in no page either
  }
  return redactor([...names.map((n) => process.env[n]).filter((v): v is string => v !== undefined), ...accounts]);
}

/**
 * The models as one test uses them: `calls()` says how many it made, every role and every step, failed ones included. With
 * omniqa test --max-calls (OMNIQA_MAX_CALLS) every call first appends a byte to OMNIQA_CALLS_FILE, the count the test processes
 * share; past the limit the test is skipped at that call, so the run stops cleanly and the summary names what did not run.
 * The test's clock stands still while a model is asked and goes on with what was left, not with its whole time again as after a
 * wait of `offTheClock`: a test's time is what the product and the browser take in all, and a step's budget of calls limits the
 * models. A first run that planned one step anew, seven calls of fourteen seconds, had run out of its two minutes though the product
 * answered every time.
 */
function countedModels(models: Models, info: TestInfo): Models & { calls(): number } {
  const max = process.env.OMNIQA_MAX_CALLS === undefined ? undefined : Number(process.env.OMNIQA_MAX_CALLS);
  const file = process.env.OMNIQA_CALLS_FILE;
  let calls = 0;
  return {
    calls: () => calls,
    async complete<T>(role: Role, req: ModelRequest): Promise<T> {
      if (max !== undefined && file !== undefined) {
        // ponytail: one appended byte per call is the cross-process counter (an append is atomic); a lock file if a filesystem ever disagrees.
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, ".");
        if (statSync(file).size > max) {
          // Which step asked: a replay that is to run without a model (--max-calls 0) says where its recording no longer fits.
          const at = agents.get(info)?.asking();
          info.skip(true, `omniqa: the model call limit of ${max} was reached (--max-calls)${at === undefined ? "" : ` at ${at}`}`);
        }
      }
      calls++;
      // ponytail: one call stops the clock for as long as the test's own timeout at the most, so that a model that never answers still ends the test; a limit of a call's own, which a model has where the config gives it a `deadline`, if that is too long to wait.
      const answered = current.getStore()?.deadline.pause(uses.timeout ?? options().timeout);
      try {
        return await models.complete<T>(role, req);
      } finally {
        answered?.();
      }
    },
  };
}

/** The app a device project opens in this environment: product.yaml `apps.<platform>`, else the project's `app`. */
function appFor(device: DeviceUse, environment: NonNullable<OmniqaUse["environment"]>, project: string): string {
  const app = environment.apps?.[device.platform] ?? device.app;
  if (app === undefined) throw new Error(`omniqa: project ${JSON.stringify(project)} has no app: set app in omniqa.config.ts or apps.${device.platform} in product.yaml environment ${JSON.stringify(environment.name)}`);
  return app;
}

// ---- fixtures: built when a test destructures them, torn down in reverse after it ----

interface Scope {
  get<T>(name: string): Promise<T>;
  /** Runs after the test, in reverse order of registration, with the test's status known: register it after the fixtures it uses are built, so it runs before theirs. */
  cleanup(fn: () => Promise<void>): void;
}

/** A context of the run's browser as every test gets one: the project's options, the test id attribute, the environment's seeded cookies and localStorage. Closing it is the caller's. */
async function openContext(s: Scope): Promise<ContextLike> {
  const o = options();
  const omniqa = o.omniqa;
  const environment = omniqa.environment === undefined || omniqa.product === undefined ? undefined : parseProduct(omniqa.product, process.env).environments[omniqa.environment.name];
  const context = await (await s.get<BrowserLike>("browser")).newContext({
    ...(urlFor(omniqa) === undefined ? {} : { baseURL: urlFor(omniqa) }),
    ...webContextOptions(o),
    ...uses.context,
    testIdAttribute: omniqa.testIdAttribute,
    // The environment's HTTP sign-in and its own certificate, where it says so: what a test's own `use` cannot take away.
    ...(environment === undefined || urlFor(omniqa) === undefined ? {} : contextOptionsFor(environment, urlFor(omniqa) as string)),
  });
  // Playwright Test's defaults: an action or a navigation waits as long as the test may; the deadline closes the context and settles it.
  context.setDefaultTimeout(0);
  context.setDefaultNavigationTimeout(0);
  if (environment !== undefined && omniqa.environment !== undefined) await seedContext(context, environment, urlFor(omniqa) as string);
  return context;
}

/**
 * A wait that is not the test's time (a letter on its way, a result an assert was given time for, a page that is still working):
 * the test's deadline is lifted past the `ms` the wait may take, and the test has its whole time again after. A wait inside another
 * (the agent takes some of its own within an assert's time) never shortens that one: the deadline is the later of the two ends, and
 * the outer one's again once the inner wait is over. Its whole time is the one the test gave itself (`test.setTimeout` in its body),
 * where it did: with the run's instead, a test that had asked for ten minutes ended two minutes after its first assert that waits.
 */
async function offTheClock<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const store = current.getStore();
  const timeout = store?.timeout ?? uses.timeout ?? options().timeout;
  if (store === undefined || timeout === 0) return work();
  const { deadline, lifted = 0 } = store;
  const until = Date.now() + ms;
  if (until <= lifted) return work();
  deadline.arm(ms + timeout);
  try {
    return await current.run({ ...store, lifted: until }, work);
  } finally {
    deadline.arm(Math.max(lifted - Date.now(), 0) + timeout);
  }
}

const FIXTURES: Record<string, (s: Scope, info: TestInfo) => Promise<unknown>> = {
  omniqa: async () => options().omniqa,
  models: async () => uses.models,
  deviceClient: async () => uses.deviceClient,
  browser: async () => {
    const o = options();
    const url = o.omniqa.environment?.url;
    browser ??= (async () => {
      const b = await browserFor({ android: o.android, descriptor: o.descriptor, headless: !o.headed, url });
      pageUrl = b.url;
      return b.browser;
    })();
    return browser;
  },
  // Every test's context carries the environment's cookies and localStorage before its first page: a modal that only shows now and then is turned off there, a notice every visitor answers is the test's own step.
  context: async (s, info) => {
    const o = options();
    const context = await openContext(s);
    s.cleanup(async () => {
      const failed = info.status !== info.expectedStatus;
      if (o.screenshot === "on" || (o.screenshot === "only-on-failure" && failed)) {
        for (const [i, page] of context.pages().entries()) {
          const path = info.outputPath(`test-failed-${i + 1}.png`);
          // An attachment, as a device test's screenshot is: the report names it and the runner says where it is.
          await page.screenshot({ path }).then(() => info.attachments.push({ name: "screenshot", path, contentType: "image/png" }), () => undefined);
        }
      }
      await context.close();
    });
    return context;
  },
  page: async (s, info) => {
    const page = await (await s.get<ContextLike>("context")).newPage();
    const made = filmOf(info);
    if (made !== undefined) {
      const { film } = made;
      if (options().screenshot !== "off") made.snap = pageSnap(page);
      page.on("console", (message) => film.console(message.type(), message.text()));
      page.on("pageerror", (error) => film.console("error", error.message));
      page.on("response", (response) => void (pagesOwn(response.request()) && film.network(response.request().method(), pathOf(response.url()), response.status())));
      page.on("requestfailed", (request) => void (pagesOwn(request) && film.network(request.method(), pathOf(request.url()), undefined, request.failure()?.errorText ?? "failed")));
    }
    return page;
  },
  logIn: async (s, info) => {
    const omniqa = options().omniqa;
    return async (account: string | { email: string; password: string }, o: LoginOptions = {}): Promise<string> => {
      if (omniqa.device !== undefined) throw new Error(`omniqa: logIn is not available on device project ${JSON.stringify(omniqa.device.platform)}: native apps have no login form at crawl.login_path`);
      if (omniqa.environment === undefined || omniqa.product === undefined) throw new Error("omniqa: logIn needs .omniqa/product.yaml in the project; run omniqa init");
      const product = parseProduct(omniqa.product, process.env);
      // What a signUp returned is an account of the test's own: no name of product.yaml, and never quoted in an error.
      const own = typeof account !== "string";
      if (own && (typeof account?.email !== "string" || typeof account.password !== "string")) throw new Error("omniqa: logIn takes the name of a product.yaml account, or what the test's signUp returned ({ email, password })");
      const fields = own ? { email: account.email, password: account.password } : product.accounts[account];
      if (fields === undefined) throw new Error(`omniqa: account ${JSON.stringify(account)} is not in product.yaml`);
      if (!own && !accountOn(product, account, omniqa.environment.name)) throw new Error(`omniqa: account ${JSON.stringify(account)} is ${onlyOn(product, account)}, not on ${omniqa.environment.name}`);
      const page = await s.get<PageLike>("page");
      agents.get(info)?.elsewhere();
      try {
        return await expectLogin(page, urlFor(omniqa) as string, product.crawl.loginPath, fields, own ? SIGNED_UP : account, { ...o, ...(product.crawl.signedIn === undefined ? {} : { signedIn: product.crawl.signedIn }) });
      } catch (err) {
        throw new Error(`omniqa: ${(err as Error).message}`, { cause: err });
      }
    };
  },
  signUp: async (s, info) => {
    const omniqa = options().omniqa;
    let api: APIRequestContext | undefined;
    return async (overrides: Record<string, string> = {}): Promise<{ email: string; password: string }> => {
      if (omniqa.environment === undefined || omniqa.product === undefined) throw new Error("omniqa: signUp needs .omniqa/product.yaml in the project; run omniqa init");
      const product = parseProduct(omniqa.product, process.env);
      const environment = product.environments[omniqa.environment.name] ?? omniqa.environment;
      const where = { name: omniqa.environment.name, environment };
      const refusal = signUpRefusal(where);
      if (refusal !== undefined) throw new Error(`omniqa: ${refusal}`);
      const file = authFile(info.project.testDir, omniqa.environment.tier);
      let text = "";
      try {
        text = readFileSync(file, "utf8");
      } catch {
        // no helper yet: the message below says what writes it
      }
      const spec = parseSignUp(text);
      if (spec === undefined) throw new Error(`omniqa: no sign-up spec in ${relative(info.config.rootDir, file)}: omniqa write's write_signup writes it from crawl/forms.md and api/auth.md`);
      const page = await s.get<PageLike>("page");
      if (api === undefined) {
        const made = pageApi(page, urlFor(omniqa) as string);
        api = made;
        // The teardown's requests go through the page: registered after the page's own cleanup, it runs before the context closes.
        s.cleanup(async () => reportTeardowns(info, await tearDown(made)));
      }
      // With a mailbox, the account is the test's address: its letters are the test's to read.
      const address = product.mailbox === undefined ? undefined : (await s.get<Mail>("mail")).address();
      agents.get(info)?.elsewhere();
      const { response, email, password, username, id } = await signUpWith(api, spec, overrides, where, address);
      if (!response.ok()) {
        // The product's answer says why (a missing field, a rate limit, a captcha); the generated credentials never leave the test.
        const shown = await quoteAnswer(response, redactor([email, password, username]));
        throw new Error(`omniqa: signUp: ${spec.method} ${spec.path} answered HTTP ${response.status()}${shown === "" ? "" : `: ${shown}`}`);
      }
      members.set(info, { email, username, ...(id === undefined ? {} : { id }) });
      if (page.url() !== "about:blank") await page.reload();
      return { email, password };
    };
  },
  admin: async (s, info) => {
    const omniqa = options().omniqa;
    let made: Admin | undefined;
    return async (action: string, args?: Record<string, unknown>): Promise<string> => {
      // ponytail: web projects only, as mail is: the member is signed up through a page, and the page is read again after an action.
      if (omniqa.device !== undefined) throw new Error(`omniqa: admin is not available on device project ${JSON.stringify(omniqa.device.platform)}: the page is read again after an action`);
      if (omniqa.environment === undefined || omniqa.product === undefined) throw new Error("omniqa: admin needs .omniqa/product.yaml in the project; run omniqa init");
      if (made === undefined) {
        const product = parseProduct(omniqa.product, process.env);
        const name = omniqa.environment.name;
        const environment = product.environments[name] ?? omniqa.environment;
        const film = filmOf(info)?.film;
        const own = createAdmin({
          // The project's folder: omniqa test runs its tests there.
          cwd: process.cwd(),
          environment: { name, url: omniqa.environment.url, mutations: environment.mutations, ...(environment.httpAuth === undefined ? {} : { httpAuth: environment.httpAuth }) },
          account: (account) => {
            const fields = product.accounts[account];
            if (fields === undefined) throw new Error(`account ${JSON.stringify(account)} is not in product.yaml`);
            if (!accountOn(product, account, name)) throw new Error(`account ${JSON.stringify(account)} is ${onlyOn(product, account)}, not on ${name}`);
            return fields;
          },
          member: () => members.get(info),
          url: async () => (await s.get<PageLike>("page")).url(),
          reload: async () => {
            const page = await s.get<PageLike>("page");
            if (page.url() !== "about:blank") await page.reload();
          },
          redact: secretsRedactor(omniqa),
          ...(film === undefined ? {} : { request: film.request }),
        });
        made = own;
        s.cleanup(() => own.close());
      }
      agents.get(info)?.elsewhere();
      return made.run(action, args);
    };
  },
  mail: async (s, info) => {
    const omniqa = options().omniqa;
    // ponytail: web projects only; a device project would need its app to open a letter's link.
    const mailbox = (): Mailbox => {
      if (omniqa.device !== undefined) throw new Error(`omniqa: mail is not available on device project ${JSON.stringify(omniqa.device.platform)}: a letter's link opens in a page`);
      if (omniqa.environment === undefined || omniqa.product === undefined) throw new Error("omniqa: mail needs .omniqa/product.yaml in the project; run omniqa init");
      const box = parseProduct(omniqa.product, process.env).mailbox;
      if (box === undefined) throw new Error(`omniqa: mail needs a mailbox in .omniqa/product.yaml: ${MAILBOX_SHAPE}`);
      return box;
    };
    const page = async (): Promise<MailPage> => {
      agents.get(info)?.elsewhere();
      const p = await s.get<PageLike>("page");
      return { goto: (url) => p.goto(url), url: () => p.url(), fillEmail: (address) => fillWho(p, "email", address), fillCode: (code) => fillCode(p, code) };
    };
    const waiting = <T>(work: () => Promise<T>): Promise<T> => {
      agents.get(info)?.elsewhere();
      return offTheClock(MAIL_WAIT, work);
    };
    // The project's folder: omniqa test runs its tests there.
    return createMail({ mailbox, cwd: process.cwd(), url: () => urlFor(omniqa) as string, linkedHosts: omniqa.environment?.linkedTests ?? [], page, waiting });
  },
  api: async (s, info) => {
    const omniqa = options().omniqa;
    const baseURL = omniqa.environment?.url;
    const environment = omniqa.environment === undefined || omniqa.product === undefined ? undefined : parseProduct(omniqa.product, process.env).environments[omniqa.environment.name];
    const mode = environment?.api.mode ?? "request";
    const made = filmOf(info);
    const filmed = (api: APIRequestContext): APIRequestContext => (made === undefined ? api : filmedApi(api, made.film));
    // Where the environment takes no change, neither does the fixture: its own sign-in aside.
    const gated = (api: APIRequestContext): APIRequestContext =>
      omniqa.environment?.mutations === false ? readOnlyApi(api, omniqa.environment.name, signInRequests(((file) => (existsSync(file) ? readFileSync(file, "utf8") : undefined))(authFile(options().testDir, omniqa.environment.tier)))) : api;
    if (mode === "page" && baseURL !== undefined) {
      // A host behind bot management or an Origin check answers browsers only: open the url once, then fetch from inside that page.
      const page = await s.get<PageLike>("page");
      const pageBase = urlFor(omniqa) as string;
      await page.goto(pageBase);
      const api = filmed(gated(pageApi(page, pageBase)));
      s.cleanup(async () => reportTeardowns(info, await tearDown(api)));
      return api;
    }
    const api = filmed(gated(requestApi(baseURL, environment?.httpAuth)));
    s.cleanup(async () => {
      try {
        // apiSignUp's throwaway accounts go before the context does.
        reportTeardowns(info, await tearDown(api));
      } finally {
        await api.dispose();
      }
    });
    return api;
  },
  agent: async (s, info) => {
    const o = options();
    const omniqa = o.omniqa;
    const environment = omniqa.environment;
    if (environment === undefined) throw new Error("omniqa: no .omniqa/product.yaml in the project; run omniqa init");
    const models = await s.get<Models | undefined>("models");
    const deviceClient = await s.get<DeviceClient | undefined>("deviceClient");
    const index = omniqa.indexFile !== undefined && existsSync(omniqa.indexFile) ? openIndex(omniqa.indexFile) : undefined;
    const memory = omniqa.knowledgeDir === undefined ? undefined : createMemory(omniqa.knowledgeDir);
    const title = info.titlePath.join(" › ");
    const fullTitle = [posix(relative(info.project.testDir, info.file)), ...info.titlePath].join(" › ");
    const healLog = process.env.OMNIQA_HEAL_LOG;
    const project = { project: info.project.name, defaultProject: omniqa.defaultProject };
    const made = filmOf(info);
    // With --screenshot off a film has its steps and no frame.
    const film = made === undefined || options().screenshot === "off" ? {} : { film: { frame: made.film.frame } };
    let device: DeviceEngine | undefined;
    if (omniqa.device !== undefined) {
      const app = appFor(omniqa.device, environment, project.project);
      device = createDeviceEngine({
        client: deviceClient ?? connectDevice({ session: `omniqa-${project.project}-${info.parallelIndex}`, runner: omniqa.device.runner, cwd: info.config.rootDir }),
        platform: omniqa.device.platform,
        app,
        device: omniqa.device.device,
        // A browser app shows the environment: it opens on the url (a native app's environment url is its backend, not a screen).
        ...(browserOf(app) === undefined ? {} : { url: environment.url }),
        // Either way the url says which hosts are the product's: navigate opens those, and the linked ones its owner switched on.
        hosts: [...hostPatterns(environment.url), ...linkedPatterns(environment.linkedTests ?? [])],
        ...film,
      });
    }
    const capabilities = device?.capabilities();
    const counted = countedModels(models ?? createModels(omniqa.models), info);
    counts.set(info, counted.calls);
    // The page is built here, only for a web project: a device test launches no browser.
    const engine = device ?? createWebEngine(await s.get<PageLike>("page"), { testIdAttribute: omniqa.testIdAttribute, rootDir: info.config.rootDir, baseURL: environment.url, ...(environment.linkedTests === undefined ? {} : { linkedHosts: environment.linkedTests }), ...film });
    if (made !== undefined) {
      made.calls = counted.calls;
      // A device's screen for a frame no action brings; a web test's is its page's, which the page fixture gave.
      if (device !== undefined && options().screenshot !== "off") made.snap = async () => ({ data: (await (device as DeviceEngine).screenshot(960)).png, type: "image/png", scale: 1 });
    }
    /** The steps that reported themselves, as --rerecord names them: one it names does, whatever it recorded. */
    const reached = new Set<string>();
    // The project's steps functions, and the recording of each steps file on this tier: a function's steps are recorded once, for every test that calls it.
    const functions = await loadSteps(info.project.testDir);
    const shared = new Map<string, RecordingStore>();
    for (const file of new Set([...functions.values()].map((fn) => fn.file))) shared.set(file, await openRecording(stepsRecording(info.project.testDir, environment.tier, file), project));
    const agent = createAgent({
      engine,
      models: counted,
      store: await openRecording(recordingPath(info.project.testDir, info.file), project),
      steps: (name) => shared.get(functions.get(name)?.file ?? ""),
      title,
      project: project.project,
      environment: environment.name,
      tier: environment.tier,
      explore: environment.explore,
      replay: replays(environment, project.project, testGroup(info.tags)),
      heal: omniqa.heal,
      firstRun: omniqa.firstRun,
      rerecord: omniqa.rerecord,
      deny: environment.deny,
      mutations: environment.mutations,
      stepBudget: omniqa.stepBudget,
      waiting: offTheClock,
      report: (message) => {
        const at = STEP.exec(message);
        if (at !== null) reached.add((at[2] as string).split(" of ").toReversed().join(":"));
        note(info, message);
        // omniqa test --persist reads the heals, the steps explored on production, the steps converted from an earlier version's recording and the ones whose recordings moved with a test changed by hand back after the run: they become the commit message or the pull request body.
        if (healLog !== undefined && /^omniqa: (healed|re-verified|explored on production|converted|moved) /.test(message)) {
          mkdirSync(dirname(healLog), { recursive: true });
          appendFileSync(healLog, `${message}\n`);
        }
      },
      search: index?.search,
      memory,
      product: omniqa.product,
      instructions: omniqa.instructions,
      platform: capabilities?.platform,
      unsupported: capabilities?.unsupported,
      browser: capabilities?.browser,
      redact: secretsRedactor(omniqa),
      // The executor model reads the executor's and the verifier's screenshots: its cap sizes them.
      maxImageEdge: modelFor(omniqa.models, "executor").maxImageEdge,
    });
    agents.set(info, agent);
    if (device !== undefined) await device.open();
    s.cleanup(async () => {
      // A number the test has no step for recorded nothing: said, since a run that passed looks no different for it.
      for (const n of omniqa.rerecord ?? []) if (info.status === "passed" && !reached.has(String(n))) note(info, `omniqa: --rerecord ${n}: the test has no step ${stepSaid(n)}, so nothing was recorded anew`);
      if (device !== undefined) {
        if (info.status !== info.expectedStatus) {
          const path = info.outputPath("screenshot.png");
          await device.saveScreenshot(path).then(() => info.attachments.push({ name: "screenshot", path, contentType: "image/png" }), (err: Error) => note(info, `omniqa: no screenshot: ${err.message}`));
        }
        await device.close().catch((err: Error) => note(info, `omniqa: could not close the device session: ${err.message}`));
      }
      index?.close();
      if (memory !== undefined && info.retry > 0 && info.status === "passed") await memory.remember("flaky", `${title} passed on retry ${info.retry}`, `${info.file}\n${fullTitle}`);
    });
    // An assert's own wait for a slow result is not the test's time, as the wait for a letter is not.
    const patient: Agent = { ...agent, assert: (claim, given) => (given?.timeout === undefined ? agent.assert(claim, given) : offTheClock(given.timeout, () => agent.assert(claim, given))) };
    const filmed = made === undefined ? patient : made.film.agent(patient);
    /** `agent.steps.<name>(…values)`: the function is handed what a test is handed, by the names it destructures, then the values; its steps are the function's own, on film too. */
    const call = async (name: string, values: unknown[]): Promise<unknown> => {
      const fn = functions.get(name);
      if (fn === undefined) throw new Error(`omniqa: agent.steps.${name}: no steps file of ${posix(relative(process.cwd(), join(info.project.testDir, STEPS_DIR)))} has a function of that name; ${functions.size === 0 ? "there is none" : `they have ${new Intl.ListFormat("en").format([...functions.keys()])}`}`);
      let names: string[];
      try {
        names = fixtureNames(fn.run);
      } catch {
        throw new Error(`omniqa: agent.steps.${name} (${posix(relative(process.cwd(), fn.file))}): a steps function's first argument is what a test's is, an object destructuring pattern as in { agent }; the values of its call come after it`);
      }
      const handed = Object.fromEntries(await Promise.all(names.map(async (one) => [one, await s.get(one)] as const)));
      const its = (): Promise<unknown> => agent.within(name, async () => fn.run(handed, ...values));
      return made === undefined ? its() : made.film.within(name, its);
    };
    // A name is a function to call, whatever the name: one that no steps file has says so when it is called, with the names there are.
    const steps = new Proxy({} as TestAgent["steps"], { get: (_, name) => (typeof name !== "string" || name === "then" ? undefined : (...values: unknown[]) => call(name, values)) });
    return { ...filmed, steps };
  },
};

function createScope(info: TestInfo): { scope: Scope; teardown(): Promise<unknown[]> } {
  const made = new Map<string, Promise<unknown>>();
  const cleanups: (() => Promise<void>)[] = [];
  const scope: Scope = {
    get<T>(name: string): Promise<T> {
      const make = FIXTURES[name];
      if (make === undefined) throw new Error(`omniqa: unknown fixture ${JSON.stringify(name)}; the fixtures are ${Object.keys(FIXTURES).join(", ")}`);
      let value = made.get(name);
      if (value === undefined) {
        value = make(scope, info);
        made.set(name, value);
      }
      return value as Promise<T>;
    },
    cleanup: (fn) => {
      cleanups.push(fn);
    },
  };
  return {
    scope,
    async teardown() {
      // A fixture still being built when a sibling failed registers its cleanup once it settles: every one settles first.
      await Promise.allSettled(made.values());
      const errors: unknown[] = [];
      for (const fn of cleanups.splice(0).toReversed()) {
        try {
          await fn();
        } catch (err) {
          errors.push(err);
        }
      }
      return errors;
    },
  };
}

/** The fixture names a test body destructures, read from its source as Playwright read them: the first parameter must be `{ page, agent }`. */
export function fixtureNames(body: (...args: never[]) => unknown): string[] {
  const text = body.toString();
  const params = /^(?:async\s*)?(?:function\b[^(]*)?\(([^)]*)\)/.exec(text)?.[1] ?? /^(?:async\s*)?([\w$]+)\s*=>/.exec(text)?.[1] ?? "";
  const first = params.trim();
  if (first === "") return [];
  if (!first.startsWith("{")) throw new Error(`omniqa: a test's first argument must be an object destructuring pattern, { page, agent }, not ${JSON.stringify(first)}`);
  return first.slice(1, first.lastIndexOf("}")).split(",").map((p) => (p.split(/[:=]/)[0] as string).trim()).filter((n) => n !== "" && !n.startsWith("..."));
}

// ---- the attempts loop: fresh fixtures per attempt, a deadline, the record for the parent ----

/**
 * The attempt's clock: `arm(ms)` (re)starts it, `race(p)` rejects what is racing when it runs out, `fail(err)` rejects it with an error of the test's that nothing awaited, `clear()` stops it. An `arm` after an expiry gives the next phase fresh time. `step` says which step of the agent runs when it does, undefined where none.
 * `pause(most)`, as a model is asked, has it stand still for `most` at the longest: its end moves by that, and what `pause` returns, called with the answer, takes back what the call did not need. Two calls at once each move the end by their own time: the test then has more than was left of it, never less.
 */
function createDeadline(step: () => string | undefined) {
  /**
   * The clock that runs, none once it ran out: what it was armed with, its end, and since when each model it stands still for has been
   * asked. Every `arm` makes another. A body goes on after its time is up, and its model may answer while the hook after it or the
   * teardown has the clock: the answer moves the body's own, which is over.
   */
  let clock: { ms: number; end: number; asked: number[] } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let waiting: ((err: unknown) => void)[] = [];
  const expire = (err: unknown): void => {
    for (const reject of waiting.splice(0)) reject(err);
  };
  const wind = (): void => {
    clearTimeout(timer);
    if (clock === undefined) return;
    const { ms, end, asked } = clock;
    timer = setTimeout(() => {
      clock = undefined;
      const [at, since] = [step(), asked[0]];
      const said = `${at === undefined ? "" : ` at ${at}`}${since === undefined ? "" : `; a model had not answered for ${Math.round((Date.now() - since) / 1000)} s`}`;
      expire(new TestTimeout(`Test timeout of ${ms}ms exceeded${said || "."}`));
    }, Math.max(end - Date.now(), 0));
  };
  return {
    arm(ms: number): void {
      clock = ms <= 0 ? undefined : { ms, end: Date.now() + ms, asked: [] };
      wind();
    },
    pause(most: number): () => void {
      const mine = clock;
      if (mine === undefined) return () => undefined;
      const since = Date.now();
      mine.asked.push(since);
      mine.end += most;
      wind();
      return () => {
        mine.asked.splice(mine.asked.indexOf(since), 1);
        mine.end -= Math.max(most - (Date.now() - since), 0);
        wind();
      };
    },
    race<T>(work: Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting.push(reject);
        work.then(resolve, reject).finally(() => {
          waiting = waiting.filter((r) => r !== reject);
        });
      });
    },
    fail(err: unknown): void {
      // Between two phases nothing is racing: the error is then a line of the test's stderr.
      if (waiting.length === 0) console.error(errorText(err));
      else expire(err);
    },
    clear(): void {
      clock = undefined;
      wind();
    },
  };
}
type Deadline = ReturnType<typeof createDeadline>;
/** The test that runs; `lifted` is the end of the wait it is in, where that is not its time (`offTheClock`); `timeout` is the time it gave itself in its body. */
const current = new AsyncLocalStorage<{ info: TestInfo; deadline: Deadline; lifted?: number; timeout?: number }>();
/** The attempt that runs now (a file's tests run one at a time): what an error nothing awaited is the failure of. */
let attempting: Deadline | undefined;
if (run !== undefined) {
  // A timer's callback that throws, a promise nobody awaits: the failure of the test that runs; with none running, of the file (it failed to load, or died after its tests).
  const stray = (err: unknown): void => {
    if (attempting !== undefined) return attempting.fail(err);
    console.error(errorText(err));
    // Once what the tests before told the runner is with it: a pipe takes its last pieces after the write returns.
    process.stdout.write("", () => process.stderr.write("", () => process.exit(1)));
  };
  process.on("uncaughtException", stray);
  process.on("unhandledRejection", stray);
}

/** A directory name from a title: lower-case words, at most 60 characters, a hash when cut so two long titles never share one. */
function slug(s: string): string {
  const words = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return words.length <= 60 ? words : `${words.slice(0, 53)}-${createHash("sha1").update(s).digest("hex").slice(0, 6)}`;
}

function createInfo(o: RunOptions, file: string, title: string, titlePath: string[], tags: string[], retry: number, repeat: number): TestInfo {
  const rel = relative(o.testDir, file).replace(SPEC_FILE, "");
  const outputDir = join(o.rootDir, "test-results", `${slug(rel)}-${slug(titlePath.join(" "))}-${o.project}${repeat === 0 ? "" : `-repeat${repeat}`}${retry === 0 ? "" : `-retry${retry}`}`);
  rmSync(outputDir, { recursive: true, force: true });
  const info: TestInfo = {
    title,
    titlePath,
    tags,
    file,
    project: { name: o.project, testDir: o.testDir },
    config: { rootDir: o.testDir },
    retry,
    parallelIndex: Number(process.env.OMNIQA_WORKER ?? 0),
    annotations: [],
    attachments: [],
    expectedStatus: "passed",
    outputDir,
    outputPath: (...parts) => {
      mkdirSync(outputDir, { recursive: true });
      return join(outputDir, ...parts);
    },
    skip: (condition = true, reason = "skipped") => {
      if (!condition) return;
      info.annotations.push({ type: "skip", description: reason });
      info.expectedStatus = "skipped";
      throw new SkipTest(reason);
    },
  };
  return info;
}

/**
 * An error as a run keeps it. A timeout's stack would point into this file: its message is the whole story. In any other
 * stack a function without a name is its place alone (`at tests/a.e2e.ts:3:9`, where Bun writes `at <anonymous> (…)`).
 */
const errorText = (err: unknown): string => (err instanceof TestTimeout ? `Error: ${err.message}` : err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`).replace(/^(\s+at) <anonymous> \((.*)\)$/gm, "$1 $2") : String(err));
const outcome = (info: TestInfo, err: unknown): AttemptRecord["status"] => (info.expectedStatus === "skipped" ? "skipped" : err instanceof TestTimeout ? "timedOut" : "failed");

/** A declared test, attempt after attempt until one passes or the retries are spent: each told to the runner as it ends. `id` is the test's place in the file. */
async function attempts(id: number, title: string, titlePath: string[], tags: string[], body: Body, repeat: number): Promise<void> {
  const o = options();
  const file = specFile;
  const retries = o.retries ?? defaultRetries(process.env, o.omniqa.environment, o.project, testGroup(tags));
  for (let retry = 0; ; retry++) {
    const info = createInfo(o, file, title, titlePath, tags, retry, repeat);
    live.set(info, (message) => tell({ type: "step", name: title, text: message }));
    const { scope, teardown } = createScope(info);
    const deadline = createDeadline(() => agents.get(info)?.running());
    attempting = deadline;
    const started = Date.now();
    const timeout = uses.timeout ?? o.timeout;
    let error: unknown;
    // A hook runs for the tests under the describe titles it was declared in; afterEach hooks run inner block first.
    const within = (h: Hook): boolean => h.path.every((name, i) => titlePath[i] === name);
    const befores = hooks.beforeEach.filter(within);
    const afters = hooks.afterEach.filter(within).toReversed();
    try {
      await current.run({ info, deadline }, async () => {
        deadline.arm(timeout);
        // The hooks' fixtures are built with the body's.
        const names = [...new Set([body, ...befores.map((h) => h.fn), ...afters.map((h) => h.fn)].flatMap((f) => fixtureNames(f)))];
        const fixtures = Object.fromEntries(await deadline.race(Promise.all(names.map(async (name) => [name, await scope.get(name)])))) as Fixtures;
        try {
          for (const hook of befores) await deadline.race(Promise.resolve(hook.fn(fixtures, info)));
          await deadline.race(Promise.resolve(body(fixtures, info)));
          info.status = "passed";
        } catch (err) {
          error = err;
          info.status = outcome(info, err);
          // afterEach runs after a failed beforeEach or body too, with fresh time, and sees the status.
          deadline.arm(timeout);
        }
        for (const hook of afters) await deadline.race(Promise.resolve(hook.fn(fixtures, info)));
      });
    } catch (err) {
      // A fixture, a beforeEach or an afterEach failed; the body's own error, when there was one, stays the test's.
      error ??= err;
      if (info.status === undefined || info.status === "passed") info.status = outcome(info, err);
    }
    // The film of an attempt that failed ends on the page as it was left: taken now, while there is a page.
    if (error !== undefined && info.status !== "skipped" && info.status !== "passed") await filming.get(info)?.film.ended(errorText(error)).catch(() => undefined);
    // The fixtures go while the status is known (a failure keeps its screenshot); closing the context settles a stuck action. A teardown that hangs gets a minute, then is reported, and not as the step a timeout left behind.
    agents.delete(info);
    deadline.arm(60_000);
    let undone: unknown[];
    try {
      undone = await deadline.race(teardown());
    } catch (err) {
      undone = [err];
    }
    deadline.clear();
    attempting = undefined;
    for (const err of undone) {
      if (error === undefined) {
        error = err;
        info.status = "failed";
      } else {
        note(info, `omniqa: teardown failed: ${errorText(err).split("\n")[0]}`);
      }
    }
    // The test's model calls in one annotation per attempt: the run summary counts them, whatever the steps reported. Read here, not in
    // the agent's own cleanup: a cleanup before it that did not end (an account's deletion the product never answered) left a failed
    // test, whose verifier had been asked, at "Model calls 0".
    const calls = counts.get(info)?.() ?? 0;
    if (calls > 0) info.annotations.push({ type: "omniqa-calls", description: String(calls) });
    // A reviewer that could not say whether the product changed leaves the step to a person. Where the step did what its words
    // say, the recording is what is old: the command that records it anew, for this test alone on this device and environment.
    const unsure = error === undefined ? null : new RegExp(`^(?:\\w*Error: )?needs human review at step (${PLACE}) `).exec(errorText(error));
    if (unsure !== null) {
      const environment = o.omniqa.environment === undefined ? "" : ` --env ${word(o.omniqa.environment.name)}`;
      // A step of a steps function is every test's that calls the function: so is its recording.
      const [n, , of] = (unsure[1] as string).split(" ");
      note(info, `omniqa: where step ${unsure[1]} did what its words say, this records it as it is done now, ${of === undefined ? "" : `for every test that calls agent.steps.${of}(), `}with no reviewer asked:\nomniqa test ${word(posix(relative(o.rootDir, file)))}${environment} --project ${word(o.project)} --grep ${grepOf(titlePath)} --rerecord ${of === undefined ? n : `${of}:${n}`}`);
    }
    // A passed test leaves no empty directory behind.
    try {
      if (readdirSync(info.outputDir).length === 0) rmdirSync(info.outputDir);
    } catch {
      // never made
    }
    const status = info.status ?? "failed";
    const record: AttemptRecord = { file, title, titlePath, project: o.project, retry, status, durationMs: Date.now() - started, ...(error === undefined || status === "skipped" ? {} : { error: errorText(error) }), annotations: info.annotations, attachments: info.attachments };
    if (status === "failed" || status === "timedOut") writeFilm(o, info, repeat);
    const last = status === "skipped" || status === "passed" || retry >= retries;
    tell({ type: "attempt", test: id, record, last });
    if (last) return;
  }
}

/** A failed attempt's film as a file of the run's film folder, named as the attempt's output folder is: what the report is drawn from. Never the attempt's failure: a film that cannot be written is left out. */
export interface FilmFile extends Film {
  /** The spec file, relative to the test directory, as the report names it. */
  file: string;
  title: string;
  project: string;
  retry: number;
  repeat: number;
}

function writeFilm(o: RunOptions, info: TestInfo, repeat: number): void {
  const made = filming.get(info);
  if (made === undefined || o.film === undefined) return;
  try {
    const file: FilmFile = { file: posix(relative(o.testDir, info.file)), title: info.title, project: o.project, retry: info.retry, repeat, ...made.film.film() };
    mkdirSync(o.film, { recursive: true });
    writeFileSync(join(o.film, `${basename(info.outputDir)}.json`), JSON.stringify(file));
  } catch {
    // the report then has the test's error and no film
  }
}

/** A text as one word of a shell command: in single quotes where it is more than letters, digits and the marks a path has. */
const word = (text: string): string => (/^[\w./@:-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

/**
 * The --grep that takes one test, as a word of a shell command: its case id where its title starts with one (`shop-1: …`), with
 * the space a title follows in what a grep reads, so that `auth-1` is not `admin-auth-1`; else its titles, letter for letter.
 */
function grepOf(titlePath: string[]): string {
  const id = /^([\w.@-]+): /.exec(titlePath.at(-1) ?? "")?.[1];
  return `'${(id === undefined ? titlePath.join(" ") : ` ${id}: `).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("'", "'\\''")}'`;
}

/** A test declared skipped (test.skip(title, fn), test.fixme, a skip at file or block level): one skipped record, no fixtures. */
function skipped(id: number, title: string, titlePath: string[], reason: string): void {
  const record: AttemptRecord = { file: specFile, title, titlePath, project: options().project, retry: 0, status: "skipped", durationMs: 0, annotations: [{ type: "skip", description: reason }], attachments: [] };
  tell({ type: "attempt", test: id, record, last: true });
}

/**
 * The test process's work once its spec file has loaded: the declared tests one after another, then the browser they shared
 * closes. With a test.only( somewhere in the run, the tests marked so alone. The entry (spec.ts) finds it by this key, in
 * the copy of omniqa the spec file imported, whichever folder that came from.
 */
async function runDeclared(): Promise<void> {
  const o = options();
  // A step recorded anew (--rerecord) is judged by nobody, so it is the step of one test, the one its person named: a file with
  // five tests had the step of each planned and recorded. Refused before any test runs; the runner refuses more than one file.
  const taken = declared.filter((test) => !test.skipped && (!o.only || test.only));
  if (o.omniqa.rerecord !== undefined && taken.length > 1) {
    const refusal = new Error(`--rerecord records a step of one test, and this run takes ${taken.length} of ${posix(relative(o.rootDir, specFile))}: name the one with --grep, as in --grep ${grepOf((taken[0] as (typeof taken)[number]).titlePath)}`);
    // The process says an error by its stack, and this one is a refusal: its line alone.
    refusal.stack = `Error: ${refusal.message}`;
    throw refusal;
  }
  try {
    for (const [id, test] of declared.entries()) {
      if (o.only && !test.only) continue;
      tell({ type: "test", name: test.title });
      await test.run(id);
    }
  } finally {
    // A launch that failed has nothing to close.
    await browser?.then((b) => b.close(), () => undefined);
  }
}
if (run !== undefined) (globalThis as { [key: symbol]: unknown })[Symbol.for("omniqa.run")] = runDeclared;

// ---- the test() surface ----

function split(a: TestOptions | Body | undefined, b: Body | undefined): [TestOptions, Body] {
  const [opts, body] = typeof a === "function" ? [{}, a] : [a ?? {}, b];
  if (typeof body !== "function") throw new Error("omniqa: test() needs a function: test(title, { tag }, async ({ page, agent }) => { … })");
  return [opts, body];
}

function register(title: string, opts: TestOptions, body: Body, mark: { skip?: string; only?: boolean }): void {
  const o = options();
  const titlePath = [...describes, title];
  // A tag is a group of the user's tests: none says a kind or a tier, which are the file's suffix and its folder.
  const tags = [...describeTags, ...[opts.tag ?? []].flat()];
  // A device's mark (*mobile) says where a test runs: one that carries marks is the test of the projects they name alone, one without any runs on every project.
  // An API test has no device (the run gives its file to one project), so a mark on one says nothing.
  if (fileKind(specFile) !== "api" && markedDevices(tags)?.includes(o.project) === false) return;
  const rel = posix(relative(o.testDir, specFile));
  // Playwright's grep ran over the project, the file, the titles and the tags joined by spaces: the writer's `--grep "<id>: "` relies on it.
  const text = [o.project, rel, ...titlePath, ...tags].join(" ");
  if (o.grep !== undefined && ![o.grep].flat().every((pattern) => grepPattern(pattern).test(text))) return;
  if (o.grepInvert !== undefined && grepPattern(o.grepInvert).test(text)) return;
  // A tag word of the run (omniqa test @cart) takes the tests that carry that tag, letter for letter; several, any of them.
  if (o.tags !== undefined && !o.tags.some((tag) => tags.includes(tag))) return;
  // A group's run (omniqa test --group @cart) takes the tests whose first tag that is: every test is in one group, so the groups' runs together are the suite's.
  if (o.group !== undefined && testGroup(tags) !== o.group) return;
  if (o.list) {
    if (o.groups === true) tell({ type: "group", name: testGroup(tags), test: titlePath.join(" › ") });
    else console.log(`[${o.project}] › ${rel} › ${titlePath.join(" › ")}`);
    return;
  }
  const skip = uses.skip?.reason ?? mark.skip;
  // The attempts' deadline bounds every phase (test.setTimeout moves it), so a stuck action settles when the context closes.
  for (let i = 0; i < o.repeatEach; i++) declared.push({ title, titlePath, only: mark.only === true, skipped: skip !== undefined, run: skip === undefined ? (id) => attempts(id, title, titlePath, tags, body, i) : async (id) => skipped(id, title, titlePath, skip) });
}

function testFn(title: string, a?: TestOptions | Body, b?: Body): void {
  const [opts, body] = split(a, b);
  register(title, opts, body, {});
}

/** `test.skip(title, fn)` declares a skipped test; `test.skip(condition?, reason?)` inside a test skips it; at file level, or in a describe block, the tests declared after it. */
function skipper(kind: "skipped" | "fixme") {
  return (...args: unknown[]): void => {
    if (typeof args[0] === "string") {
      const [opts, body] = split(args[1] as TestOptions | Body | undefined, args[2] as Body | undefined);
      register(args[0], opts, body, { skip: kind });
      return;
    }
    if (args[0] !== undefined && args[0] !== true) return;
    const reason = typeof args[1] === "string" ? args[1] : kind;
    const store = current.getStore();
    if (store === undefined) uses.skip = { reason, depth: describes.length };
    else store.info.skip(true, reason);
  };
}

type Block = () => void;
/** `test.describe(title, fn)` or `test.describe(title, { tag }, fn)`: the block's tags reach its tests. */
function describeIn(title: string, a: TestOptions | Block | undefined, b: Block | undefined, mode?: "only" | "skip"): void {
  const [opts, fn] = typeof a === "function" ? [{}, a] : [a ?? {}, b];
  if (typeof fn !== "function") throw new Error("omniqa: test.describe() needs a function: test.describe(title, { tag }, () => { … })");
  const tags = [opts.tag ?? []].flat();
  describes.push(title);
  describeTags.push(...tags);
  const outer = uses.skip;
  if (mode === "skip") uses.skip ??= { reason: "skipped", depth: describes.length };
  const first = declared.length;
  try {
    fn();
    // A describe.only block marks its tests, unless some of them are marked themselves: then those alone.
    const own = declared.slice(first);
    if (mode === "only" && !own.some((test) => test.only)) for (const test of own) test.only = true;
  } finally {
    describes.pop();
    describeTags.splice(describeTags.length - tags.length, tags.length);
    // A skip declared inside the block covered the block's tests only.
    if (uses.skip !== undefined && uses.skip.depth > describes.length) uses.skip = outer;
  }
}
function describeFn(title: string, a?: TestOptions | Block, b?: Block): void {
  describeIn(title, a, b);
}
describeFn.only = (title: string, a?: TestOptions | Block, b?: Block): void => describeIn(title, a, b, "only");
describeFn.skip = (title: string, a?: TestOptions | Block, b?: Block): void => describeIn(title, a, b, "skip");
describeFn.configure = (): void => warnOnce("test.describe.configure is ignored: every test runs on fresh fixtures, files run in parallel");

export const test = Object.assign(testFn, {
  // The test id attribute is the config's (omniqa.config.ts testIdAttribute), as Playwright's use.testIdAttribute was: the engine and the recordings read it too.
  use: (o: { models?: Models; deviceClient?: DeviceClient } & Omit<ContextOptions, "testIdAttribute">): void => {
    const { models, deviceClient, ...context } = o;
    if (models !== undefined) uses.models = models;
    if (deviceClient !== undefined) uses.deviceClient = deviceClient;
    uses.context = { ...uses.context, ...context };
  },
  describe: describeFn,
  skip: skipper("skipped"),
  fixme: skipper("fixme"),
  only: (title: string, a?: TestOptions | Body, b?: Body): void => {
    const [opts, body] = split(a, b);
    register(title, opts, body, { only: true });
  },
  // ponytail: a step is its function; steps are not reported. The agent's own report lines are the step log.
  step: <T>(_title: string, fn: () => Promise<T> | T): Promise<T> => Promise.resolve(fn()),
  info: (): TestInfo => {
    const store = current.getStore();
    if (store === undefined) throw new Error("omniqa: test.info() belongs inside a test");
    return store.info;
  },
  /** Inside a test, the deadline restarts from now; at file level, the file's tests get it. Nothing under --debug (timeout 0), as Playwright did. */
  setTimeout: (ms: number): void => {
    if (options().timeout === 0) return;
    const store = current.getStore();
    if (store === undefined) uses.timeout = ms;
    else {
      // Kept for the waits that are not the test's time: each gives the test its whole time again.
      store.timeout = ms;
      store.deadline.arm(ms);
    }
  },
  beforeEach: (fn: Body): void => {
    hooks.beforeEach.push({ path: [...describes], fn });
  },
  afterEach: (fn: Body): void => {
    hooks.afterEach.push({ path: [...describes], fn });
  },
  beforeAll: (): void => {
    throw new Error("omniqa: test.beforeAll is not available (every test runs on fresh fixtures): use test.beforeEach, the logIn fixture or product.yaml's seeds");
  },
  afterAll: (): void => {
    throw new Error("omniqa: test.afterAll is not available: use test.afterEach");
  },
  slow: (): void => warnOnce("test.slow is ignored: pass --timeout or call test.setTimeout"),
});

export { expect } from "./expect.ts";
export type { LocatorMatchers, Matchers, PageMatchers } from "./expect.ts";
export { signUpWith, tearDown, throwawayCredentials, currentEnvironment } from "./auth.ts";
export type { SignUpSpec, SignUpResult, SignUpWhere, Teardown } from "./auth.ts";
/** `.omniqa/visual-hooks.ts`'s default export: `export default { afterLoad, beforeShot } satisfies VisualHooks`. */
export type { VisualHookContext, VisualHooks } from "@omniqa/web";
/** `.omniqa/mailbox.ts`'s default export, where the mailbox's service is custom: `export default { letters } satisfies MailboxReader`. */
export type { MailboxReader } from "./mail.ts";
export type { AdminAction, AdminActions, AdminContext, AdminMember } from "./admin.ts";
export type { LoginOptions };
export type { Agent, Models, OmniqaUse, DeviceClient, APIRequestContext, APIResponse };
/** The fixture types, under the names `omniqa migrate` points `import type { … } from "@playwright/test"` at. */
export type Browser = BrowserLike;
export type BrowserContext = ContextLike;
export type Page = PageLike;
