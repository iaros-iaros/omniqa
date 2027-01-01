import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { accountOn, callWords, createAgent, createMemory, createModels, describeAction, describeEvidence, onlyOn, elementLine, INDEX_FILE, KNOWLEDGE_DIR, loadConfig, modelFor, openIndex, openRecording, parseProduct, PointRefused, PRODUCT_FILE, providerStops, readHosts, readProduct, readInstructions, redactor, renderFile, resolveEnvironmentUrl, runnerFor, secretValues, selectEnvironment, stepKey, switchedOn, type DevicePlatform, type Engine, type Entry, type Environment, type GeneratedStep, type Models, type OmniqaConfig, type Product, type Project, type Recording, type StoredEntry, type Verb, productSecrets } from "@omniqa/core";
import { createBrowserSession, hostPatterns, linkedPatterns, LoginCovered, type SessionPage } from "@omniqa/web";
import { browserOf, connectDevice, createDeviceEngine, type DeviceClient } from "@omniqa/device";
import { createAdmin } from "../admin.ts";
import { authFile, parseSignUp, signUpWith, sitePath, tearDown } from "../auth.ts";
import { createMail, newAddress, pattern, type MailPage } from "../mail.ts";
import { hasKnowledge, indexProject } from "../commands/reindex.ts";
import { dotenv } from "../commands/test.ts";
import { browserFor, resolveDevice, webContextOptions, type DeviceDescriptor } from "../devices.ts";
import { notTheWriters, openSteps } from "../steps.ts";

export interface SessionOptions {
  cwd: string;
  env?: string;
  project?: string;
  account?: string;
  /** With `account`: log in with this wrong password instead and expect the failure; the banner carries the error the page showed. */
  wrongPassword?: string;
  /** Sign a throwaway account up first (the sign-up spec of tests/<tier>/api/_auth.ts) and continue as it; where mutations are on only. */
  signUp?: boolean;
  /** The page the browser opens first, a path on the environment (the writer's test opens it with its one goto); default /. */
  path?: string;
  /** The test title: the recording's top-level key and the saved spec's title. */
  title?: string;
  /** An explore-off environment to allow first runs on for this session; logged. */
  allowExplore?: string;
  /** The agent-device client of a device project; default: the real one. */
  deviceClient?: DeviceClient;
  /** The model layer the session's executor and verifier use (the writer passes its budgeted one); default: the config's. */
  models?: Models;
  /** Model-planned actions per do() at most (the writer's sessions use a small one); default: the agent's 25. */
  stepBudget?: number;
  log: (line: string) => void;
}

export interface Session {
  /** What was opened: environment, url, project, account, title, the flags, then the page. */
  banner: string;
  do(intent: string): Promise<string>;
  /** `timeout`: how long the claim may take to come true, in ms (agent.assert's option), which the spec's step then carries. */
  assert(claim: string, timeout?: number): Promise<string>;
  snapshot(): Promise<string>;
  /** A mail step on the session's address, as write_test writes it: what it did, and the page after it. */
  mail(step: { kind: string; subject?: string; value: string }): Promise<string>;
  /** An admin step, as write_test writes it: an action of `.omniqa/admin.ts` on the account the session signed up; what the admin API answered, and the page read again. */
  admin(action: string, args?: Record<string, unknown>): Promise<string>;
  /**
   * Signs in as a product.yaml account through the login page, as a login step does that stands after other steps: where a visitor
   * answers something before signing in (a notice over the page), the session opens without the account and signs in here. With
   * `wrongPassword`, as a wrongPassword step does: the answer carries the error the page showed.
   */
  logIn(account: string, wrongPassword?: string): Promise<string>;
  /** Signs a throwaway account up, as a signUp step does that stands after other steps, and reads the page again. */
  signUp(): Promise<string>;
  /** Signs the account the session signed up in again, as a loginAgain step does; `refused`: expecting the product to refuse it, as a loginRefused step does, and the answer carries the error the page showed. */
  logInAgain(refused?: boolean): Promise<string>;
  /**
   * Runs a steps function of the project's steps files, as `agent.steps.<name>()` does in a test: every step of it, in the
   * function's own recording of the tier, which is the project's. The call is one step of the session's. One that fails at a step
   * has done the steps before it.
   */
  steps(name: string): Promise<string>;
  /** The recording entries of the successful do, assert and steps calls so far, renumbered from 0 as a test would key them. */
  recording(): Record<string, Entry>;
  /** Closes the browser or the app; resolves to the spec, the recording entries and the teardown lines. */
  close(): Promise<string>;
}

export const DEFAULT_TITLE = "authored with omniqa mcp";

/** The steps of a session that have a place in its recording: the agent's own, and the call of a steps function. */
const placed = (s: GeneratedStep): boolean => s.kind === "do" || s.kind === "assert" || s.kind === "steps";
/** The words such a step is recorded under: its own, and for a call the call's. */
const placedWords = (s: GeneratedStep): string => (s.kind === "steps" ? callWords(s.value) : s.value);

/** What a session drives: a browser page on the environment's url, or a native app through agent-device. */
interface Target {
  engine: Engine;
  /** The banner's parenthesis: the base url, or `ios com.apple.MobileAddressBook`. */
  opened: string;
  /** `on desktop as a guest`, `on ios`. */
  where: string;
  platform?: DevicePlatform;
  unsupported?: Partial<Record<Verb, string>>;
  /** A device project on a browser app: the browser's name for the executor's note. */
  browser?: string;
  /** Close; resolves to the extra result lines (the throwaway account's teardown). */
  close(): Promise<string[]>;
  /** A browser's page: what a mail step types into and opens a letter's link in, what an admin step reads again, where the signed-up account signs in again. */
  page?: SessionPage;
  /** The account the session signed up, where it did. */
  member?: { id?: string; email: string; password: string; username: string };
  /** A browser's page: signs a throwaway account up through the sign-up spec and keeps it as `member`; resolves to the request it made (`POST /api/signup`). */
  signUp?(): Promise<string>;
}

/**
 * A sign-in of a session's, which is refused under a notice a visitor answers first (`LoginCovered`). The refusal says how a test
 * gets past it, with `way`: the notice is answered by a step where a visitor meets it, and a product may show it on its login page
 * alone (a guest's other pages show none), where no step before a login can answer it.
 */
async function visitorsLogin<T>(signIn: () => Promise<T>, way: () => string | Promise<string>): Promise<T> {
  try {
    return await signIn();
  } catch (err) {
    if (!(err instanceof LoginCovered)) throw err;
    throw new Error(`${err.message} (${await way()})`, { cause: err });
  }
}

/** `address`: the session's address of the mailbox, which its sign-up signs up at. */
async function openBrowser(o: SessionOptions, config: OmniqaConfig, product: Product, envName: string, environment: Environment, project: string, baseUrl: string, address?: string): Promise<Target> {
  const devices = Object.fromEntries(config.projects.map((p) => [p.name, p.android !== undefined ? webContextOptions({ android: p.android }) : p.platform !== undefined || (p.device === undefined && p.viewport === undefined) ? undefined : webContextOptions({ ...(p.device === undefined ? {} : { descriptor: resolveDevice(p.device, p.name) }), viewport: p.viewport })]));
  const android = config.projects.find((p) => p.name === project)?.android;
  const descriptor = android === undefined ? (devices[project] as DeviceDescriptor | undefined) : undefined;
  const { browser, url: pageUrl } = await browserFor({ android, descriptor, url: baseUrl });
  try {
    const page = await createBrowserSession(browser, { testIdAttribute: config.testIdAttribute, rootDir: join(o.cwd, config.testDir), accounts: product.accounts, loginPath: product.crawl.loginPath, ...(product.crawl.signedIn === undefined ? {} : { signedIn: product.crawl.signedIn }), devices, seed: environment, linkedHosts: switchedOn(await readHosts(o.cwd)) }).open({ baseUrl: pageUrl ?? baseUrl, project });
    await page.goto(o.path ?? "/");
    let where = `on ${project} as a guest`;
    const account = o.account;
    if (account !== undefined) {
      const error = await visitorsLogin(
        () => page.logIn(account, o.wrongPassword === undefined ? {} : { password: o.wrongPassword, expect: "failure" }),
        () => `open the session without the account, answer it with a do step, then login in the session; where the page the session opens on shows none, it lies over the login page alone: open the session with path ${product.crawl.loginPath}`,
      );
      where = o.wrongPassword === undefined ? `on ${project} as ${account}` : `on ${project} as ${account} with a wrong password (login failed as expected: ${error || "no error text found"})`;
    }
    const signUp = async (): Promise<string> => {
      const helpers = authFile(join(o.cwd, config.testDir), environment.tier);
      const spec = parseSignUp(await readFile(helpers, "utf8").catch(() => ""));
      if (spec === undefined) throw new Error(`no sign-up spec in ${relative(o.cwd, helpers)}: call write_signup first`);
      const { response, ...signedUp } = await signUpWith(page.api, spec, {}, { name: envName, environment }, address);
      if (!response.ok()) throw new Error(`the sign-up ${spec.method} ${spec.path} answered HTTP ${response.status()}`);
      target.member = signedUp;
      return `${spec.method} ${spec.path}`;
    };
    const target: Target = {
      engine: page.engine,
      opened: android === undefined ? baseUrl : `${baseUrl}, chrome on android`,
      where,
      page,
      signUp,
      async close() {
        // The throwaway account the session signed up goes before the browser does.
        const teardowns = (await tearDown(page.api)).map((t) => t.message);
        for (const line of teardowns) o.log(line);
        try {
          await page.close();
        } finally {
          await browser.close();
        }
        return teardowns;
      },
    };
    if (o.signUp === true) {
      // A sign-up goes through the product's API, with no form a notice could lie over, and a product shows a member no notice:
      // one that covers the page now would never be answered, by the session or by the test it walks.
      const cover = await page.cover();
      if (cover !== "") throw new Error(`the page is covered by ${cover}: a visitor answers that before signing up, so it is a step of the test before the sign-up (open the session without signUp, answer it with a do step, then sign up in the session)`);
      const by = await signUp();
      await page.goto(o.path ?? "/");
      target.where = `on ${project} as a throwaway account signed up through ${by}`;
    }
    return target;
  } catch (err) {
    await browser.close();
    throw err;
  }
}

async function openDevice(o: SessionOptions, config: OmniqaConfig, projectConfig: Project & { platform: DevicePlatform }, environment: Environment, project: string, baseUrl: string): Promise<Target> {
  if (o.account !== undefined) throw new Error(`logIn is not available on device project ${JSON.stringify(project)}: native apps have no login form`);
  const app = environment.apps?.[projectConfig.platform] ?? projectConfig.app;
  if (app === undefined) throw new Error(`project ${JSON.stringify(project)} has no app: set app in omniqa.config.ts or apps.${projectConfig.platform} in product.yaml`);
  // A browser app shows the environment: it opens on the url and the session's path; a native app's environment url is its backend.
  const url = browserOf(app) === undefined ? undefined : new URL(o.path ?? "/", baseUrl).href;
  const device = createDeviceEngine({ client: o.deviceClient ?? connectDevice({ session: `omniqa-mcp-${project}`, runner: runnerFor(config, projectConfig.platform), cwd: o.cwd }), platform: projectConfig.platform, app, device: projectConfig.device, ...(url === undefined ? {} : { url }), hosts: [...hostPatterns(baseUrl), ...linkedPatterns(switchedOn(await readHosts(o.cwd)))] });
  await device.open();
  const capabilities = device.capabilities();
  return {
    engine: device,
    opened: url === undefined ? `${projectConfig.platform} ${app}` : `${projectConfig.platform} ${app} on ${url}`,
    where: `on ${project}`,
    platform: capabilities.platform,
    unsupported: capabilities.unsupported,
    ...(capabilities.browser === undefined ? {} : { browser: capabilities.browser }),
    async close() {
      await device.close();
      return [];
    },
  };
}

/** One browser or app session driven by the agent the `agent` fixture builds, recording into a scratch sidecar under test-results/mcp. */
export async function openSession(o: SessionOptions): Promise<Session> {
  const env = { ...dotenv(o.cwd), ...process.env };
  const config = await loadConfig(o.cwd);
  const names = config.projects.map((p) => p.name);
  const project = o.project ?? (names[0] as string);
  const projectConfig = config.projects.find((p) => p.name === project);
  if (projectConfig === undefined) throw new Error(`project ${JSON.stringify(project)} is not configured (${names.join(", ")})`);
  if (!existsSync(join(o.cwd, PRODUCT_FILE))) throw new Error(`no ${PRODUCT_FILE}; run omniqa init`);
  const productText = readProduct(o.cwd);
  const product = parseProduct(productText, env);
  const { name, environment } = selectEnvironment(product, o.env);
  /** The fields of a product.yaml account that signs in on this environment. */
  const accountFields = (account: string): Record<string, string> => {
    const fields = product.accounts[account];
    if (fields === undefined) throw new Error(`account ${JSON.stringify(account)} is not in product.yaml`);
    if (!accountOn(product, account, name)) throw new Error(`account ${JSON.stringify(account)} is ${onlyOn(product, account)}, not on ${name}`);
    return fields;
  };
  if (o.account !== undefined) accountFields(o.account);
  if (o.path !== undefined && !sitePath(o.path)) throw new Error(`path must be a path on the environment starting with /, not ${JSON.stringify(o.path)}`);
  if (o.allowExplore !== undefined) o.log(`exploration enabled on ${JSON.stringify(o.allowExplore)} for this session (allowExplore)`);
  const explore = environment.explore || o.allowExplore === name;
  const baseUrl = resolveEnvironmentUrl(environment, env.OMNIQA_BRANCH ? { branch: env.OMNIQA_BRANCH } : {});
  const title = o.title ?? DEFAULT_TITLE;
  const outDir = join(o.cwd, "test-results", "mcp");
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const recordingFile = join(outDir, "recording.json");

  const mailbox = product.mailbox;
  const address = mailbox === undefined ? undefined : newAddress(mailbox);
  const target = projectConfig.platform === undefined ? await openBrowser(o, config, product, name, environment, project, baseUrl, address) : await openDevice(o, config, { ...projectConfig, platform: projectConfig.platform }, environment, project, baseUrl);
  let index: ReturnType<typeof openIndex> | undefined;
  try {
    if (hasKnowledge(o.cwd)) {
      await indexProject(o.cwd);
      index = openIndex(join(o.cwd, INDEX_FILE));
    }
    const store = await openRecording(recordingFile, { project, defaultProject: names[0] as string });
    const lines: string[] = [];
    // What the session records is carried into tests/__recordings__, and what it says goes to a model: no account value or secret goes along.
    const redact = redactor([...secretValues(config, env), ...productSecrets(product)]);
    /** What the step in hand has done on the page. A step that fails records nothing, and its actions stay done: its failure says them. */
    const performed: string[] = [];
    /** An action of the step in hand failed where it may have acted before it did (a click whose page did not settle); a refused point touched nothing. */
    let tried = false;
    const engine: Engine = {
      ...target.engine,
      async perform(decision, snapshot, step) {
        const action = await target.engine.perform(decision, snapshot, step).catch((err: unknown) => {
          tried ||= !(err instanceof PointRefused);
          throw err;
        });
        performed.push(redact(describeAction(action)));
        return action;
      },
    };
    const own = await openSteps(join(o.cwd, config.testDir), environment.tier, { project, defaultProject: names[0] as string });
    const agent = createAgent({
      engine,
      models: o.models ?? createModels(config.models, { env }),
      store,
      steps: own.store,
      title,
      project,
      environment: name,
      tier: environment.tier,
      explore,
      deny: environment.deny,
      mutations: environment.mutations,
      ...(o.stepBudget === undefined ? {} : { stepBudget: o.stepBudget }),
      report: (message) => {
        lines.push(message);
        o.log(message);
      },
      search: index?.search,
      memory: createMemory(join(o.cwd, KNOWLEDGE_DIR)),
      product: productText,
      instructions: await readInstructions(o.cwd),
      platform: target.platform,
      unsupported: target.unsupported,
      browser: target.browser,
      redact,
      maxImageEdge: modelFor(config.models, "executor").maxImageEdge,
    });
    const page = target.page;
    const mailPage: MailPage | undefined = page;
    const mail = mailbox === undefined || mailPage === undefined ? undefined : createMail({ mailbox: () => mailbox, cwd: o.cwd, url: () => baseUrl, linkedHosts: switchedOn(await readHosts(o.cwd)), page: async () => mailPage, ...(address === undefined ? {} : { address }) });
    // ponytail: a browser's page only, as the admin fixture is: a device project's app would be read again its own way.
    const admin = page === undefined ? undefined : createAdmin({
      cwd: o.cwd,
      environment: { name, url: baseUrl, mutations: environment.mutations, ...(environment.httpAuth === undefined ? {} : { httpAuth: environment.httpAuth }) },
      account: accountFields,
      member: () => target.member,
      url: async () => (await target.engine.snapshot()).url,
      reload: () => page.reload(),
      redact,
    });
    const steps: GeneratedStep[] = [{ kind: "goto", value: "/" }, ...(o.account === undefined ? [] : [{ kind: "login" as const, value: o.account }])];
    const keys: string[] = [];
    // The agent numbers every do and assert, failed ones included; the spec keeps only the successful ones, so close() renumbers their keys.
    let calls = 0;
    const where = async () => {
      const s = await target.engine.snapshot();
      return `Page: ${s.url} — ${s.title}`;
    };
    /**
     * A sign-in after the session opened. One refused under a notice has opened the login page, which no step of the test led to: a
     * step recorded from there is one the test never reaches. The session goes back to the address it was on, opened again, and
     * the refusal says where the notice is answered.
     */
    const signIn = <T>(page: SessionPage, run: () => Promise<T>): Promise<T> => {
      const before = page.url();
      return visitorsLogin(run, async () => {
        // ponytail: the address opened again, not the page as the steps had left it (a dialog a step opened is closed); the browser's own way back where a walk needs that state.
        const alone = `it lies over the login page alone: close the session and open one with path ${product.crawl.loginPath}`;
        // A page that does not open again leaves the session on the login page: the refusal is still what the writer reads.
        if (!(await page.goto(before).then(() => true, () => false))) return `the session could not go back to ${before}: close it and open a new one, and answer it with a do step before the sign-in; where the page that session opens on shows none, ${alone}`;
        return `the session is back on ${before}: answer it there with a do step, then sign in; where that page shows none, ${alone}`;
      });
    };

    return {
      banner: `opened ${name} (${target.opened}) ${target.where}; title ${JSON.stringify(title)}; explore ${explore ? "on" : "off"}${environment.mutations ? "" : "; read-only (mutations: false)"}${environment.deny.length === 0 ? "" : `; deny: ${environment.deny.join(", ")}`}${mail === undefined ? "" : `; mail to ${mail.address()}`}\n${await where()}`,
      async do(intent) {
        const key = stepKey(calls++, intent);
        lines.length = 0;
        performed.length = 0;
        tried = false;
        try {
          await agent.do(intent);
        } catch (err) {
          // Whoever walks the flow reads what the failed step left on the page before the next step. A provider's stop is no step's failure.
          if (err instanceof Error && !providerStops(err)) {
            const did = performed.length === 0
              ? [tried ? "The step completed no action; one it tried failed and may still have acted: read the page before the next step." : "The step failed before any action: the page is as it was."]
              : ["The step failed after these actions, which stay done on the page and are not recorded:", ...performed.map((a, i) => `${i + 1}. ${a}`), ...(tried ? ["One more that it tried failed, and may have acted too."] : [])];
            err.message = [err.message, ...did, await where().catch(() => "Page: not read")].join("\n");
          }
          throw err;
        }
        steps.push({ kind: "do", value: intent });
        keys.push(key);
        const entry = store.get(title, key);
        const actions = entry !== undefined && "actions" in entry ? entry.actions.map((a, i) => `${i + 1}. ${describeAction(a)}`) : [];
        return [...lines, ...actions, await where()].join("\n");
      },
      async assert(claim, timeout) {
        const key = stepKey(calls++, claim);
        lines.length = 0;
        await agent.assert(claim, timeout === undefined ? {} : { timeout });
        steps.push({ kind: "assert", value: claim, ...(timeout === undefined ? {} : { timeout }) });
        keys.push(key);
        const entry = store.get(title, key);
        return [...lines, `holds: ${entry !== undefined && "evidence" in entry ? describeEvidence(entry.evidence) : "yes"}`].join("\n");
      },
      async steps(called) {
        const fn = own.functions.get(called);
        if (fn === undefined) throw new Error(own.functions.size === 0 ? "the project has no steps function" : `no steps function ${JSON.stringify(called)}; the project's steps functions: ${[...own.functions.keys()].join(", ")}`);
        const why = notTheWriters(fn);
        if (why !== undefined) throw new Error(`the steps function ${JSON.stringify(called)} is a person's to call (${why}): walk its steps with do and assert`);
        const key = stepKey(calls++, callWords(called));
        lines.length = 0;
        try {
          // A function that calls another is refused by the agent, in the words a test's run says it in.
          const inner = new Proxy({}, { get: (_, other) => () => agent.within(String(other), async () => undefined) });
          await agent.within(called, async () => fn.run({ agent: { ...agent, steps: inner } }));
        } catch (err) {
          // The failure names the step. Whoever walks the flow goes on from the page the steps before it left: a replayed one is no action this session saw, so none is listed.
          if (err instanceof Error && !providerStops(err)) err.message = [err.message, "The function's steps before that one stay done on the page, and so does what that step did before it failed: read the page before the next step.", await where().catch(() => "Page: not read")].join("\n");
          throw err;
        }
        steps.push({ kind: "steps", value: called });
        keys.push(key);
        return [...lines, await where()].join("\n");
      },
      async mail(step) {
        if (mail === undefined) throw new Error(mailbox === undefined ? `no mailbox in ${PRODUCT_FILE}` : `mail is not available on device project ${JSON.stringify(project)}: a letter's link opens in a page`);
        // As the test's fixtures do, here and in the two steps below: the test's first run looks for what the session recorded.
        agent.elsewhere();
        const subject = step.subject === undefined || step.subject === "" ? undefined : pattern(step.subject);
        if (step.kind === "mailExpect") {
          if (subject === undefined) throw new Error("mailExpect names its letter by a part of its subject");
          return step.value === "" ? mail.expect(subject) : mail.expect(subject, step.value);
        }
        const did = step.kind === "mailFill" ? await mail.fill() : step.kind === "mailCode" ? await mail.code(subject) : await mail.open(subject, pattern(step.value));
        return `${did}\n${await where()}`;
      },
      async admin(action, args) {
        if (admin === undefined) throw new Error(`admin is not available on device project ${JSON.stringify(project)}: the page is read again after an action`);
        agent.elsewhere();
        return `${await admin.run(action, args)}\n${await where()}`;
      },
      async logIn(account, wrongPassword) {
        if (page === undefined) throw new Error(`logIn is not available on device project ${JSON.stringify(project)}: native apps have no login form`);
        accountFields(account);
        // As the test's logIn fixture does, here and in signUp: what came on the page since the step before is not that step's doing alone.
        agent.elsewhere();
        if (wrongPassword !== undefined) return `the login as ${account} failed as expected: ${(await signIn(page, () => page.logIn(account, { password: wrongPassword, expect: "failure" }))) || "no error text found"}\n${await where()}`;
        await signIn(page, () => page.logIn(account));
        steps.push({ kind: "login", value: account });
        return `signed in as ${account}\n${await where()}`;
      },
      async signUp() {
        if (page === undefined || target.signUp === undefined) throw new Error(`signUp is not available on device project ${JSON.stringify(project)}: an account signs up through a page's requests`);
        agent.elsewhere();
        const by = await target.signUp();
        await page.reload();
        return `signed a throwaway account up through ${by}\n${await where()}`;
      },
      async logInAgain(refused = false) {
        const member = target.member;
        if (page === undefined || member === undefined) throw new Error("the session signed no account up: open_session with signUp first");
        agent.elsewhere();
        const error = await signIn(page, () => page.logIn({ email: member.email, password: member.password }, refused ? { expect: "failure" } : {}));
        return `${refused ? `the sign-in was refused as expected: ${error || "no error text found"}` : "signed in again"}\n${await where()}`;
      },
      async snapshot() {
        const s = await target.engine.snapshot();
        return [`Page: ${s.url} — ${s.title}`, "Elements:", ...s.elements.map((e) => elementLine(e, s.url)), "Visible text:", s.text].join("\n");
      },
      recording() {
        const entries: Record<string, Entry> = {};
        steps.filter(placed).forEach((s, i) => {
          const entry = store.get(title, keys[i] as string);
          if (entry !== undefined) entries[stepKey(i, placedWords(s))] = entry;
        });
        return entries;
      },
      async close() {
        let extra: string[];
        try {
          await admin?.close();
          extra = await target.close();
        } finally {
          index?.close();
        }
        const recorded = JSON.parse(await readFile(recordingFile, "utf8").catch(() => "{}")) as Recording;
        const entries: Record<string, StoredEntry> = {};
        steps.filter(placed).forEach((s, i) => {
          const old = recorded[title]?.[keys[i] as string];
          if (old !== undefined) entries[stepKey(i, placedWords(s))] = old;
        });
        const spec = renderFile([{ file: "mcp", title, steps }], `${name} session`, new Date(), "omniqa mcp");
        return [spec, `Recording, to save as tests/__recordings__/${environment.tier}/e2e/<file>.json for the spec saved as tests/${environment.tier}/e2e/<file>.e2e.ts (the folder of the tier it was walked on):`, JSON.stringify({ [title]: entries }, null, 2), ...extra].join("\n");
      },
    };
  } catch (err) {
    index?.close();
    await target.close().catch(() => undefined);
    throw err;
  }
}
