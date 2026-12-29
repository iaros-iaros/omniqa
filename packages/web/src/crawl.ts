import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LocatorLike, PageLike, RequestLike } from "./driver.ts";
import { elementLine, stampKnowledge } from "@omniqa/core";
import type { NetMap } from "./netmap.ts";
import { seedContext, type ContextSeed } from "./seed.ts";
import { soon, takeSnapshot } from "./snapshot.ts";

export interface FrontierOptions {
  baseUrl: string;
  maxPages: number;
  maxDepth: number;
  /** Path substrings never followed. */
  exclude: string[];
  /** Paths queued right after the base url, for pages no link leads to. */
  seeds?: string[];
  /** The environment's deny list: urls and link texts never followed, on top of `exclude`. */
  deny?: string[];
  /**
   * The base url is the first of the pages a caller listed (a sync's impacted pages, the others as `seeds`), not the site's
   * start page: a 4xx it answers (a page a deploy removed, a member's page asked for as a guest) is that page's own, it is
   * written as what it answers, and the others are walked, however many share a parent. A first page that does not load, or
   * answers a 5xx, still means there is no site.
   */
  listed?: boolean;
}

export interface Frontier {
  /** Queue a link found at `depth`. False when it is off-origin, excluded, too deep, already seen or over budget. */
  add(href: string, depth: number, text?: string): boolean;
  next(): { url: string; depth: number } | undefined;
  readonly seen: number;
}

/** Links whose visible text promises a state change are skipped even when their path looks harmless. */
const EXCLUDED_TEXT = /\b(log ?out|sign ?out|delete|remove)\b/i;
// ponytail: five pages per parent path bound enumerations (categories, products); raise it if a product keeps its real pages under one parent.
const MAX_SIBLINGS = 5;

/** `/post/12/edit/` -> `/post/{n}/edit`, `/product/Ada-4b1e9c07a2d85f3e6c10` -> `/product/{id}`: one inventory stands for every sibling. */
export function pageKey(url: URL): string {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return path.split("/").map((s) => (/^\d+$/.test(s) ? "{n}" : /[0-9a-f]{12,}/i.test(s) ? "{id}" : s)).join("/");
}

export function slug(key: string): string {
  if (key === "/") return "home";
  // ponytail: two routes that differ only in punctuation share a file; last writer wins.
  return key.replace(/^\//, "").replace(/\{(n|id)\}/g, "$1").replace(/\//g, "__").replace(/[^a-z0-9_-]+/gi, "_").toLowerCase().slice(0, 80);
}

/** Whether a walk may open this address: on the product's origin, and neither its path nor the text of what leads there excluded or denied. */
function followable(url: URL, text: string | undefined, o: FrontierOptions): boolean {
  if (url.origin !== new URL(o.baseUrl).origin) return false;
  const lower = (url.pathname.replace(/\/+$/, "") || "/").toLowerCase();
  if (o.exclude.some((p) => lower.includes(p.toLowerCase())) || (text !== undefined && EXCLUDED_TEXT.test(text))) return false;
  const deny = (o.deny ?? []).map((p) => p.trim().toLowerCase()).filter((p) => p !== "");
  return !deny.some((p) => url.href.toLowerCase().includes(p) || (text !== undefined && text.toLowerCase().includes(p)));
}

export function createFrontier(o: FrontierOptions): Frontier {
  const origin = new URL(o.baseUrl).origin;
  const seen = new Set<string>();
  const siblings = new Map<string, number>();
  const queue: { url: string; depth: number }[] = [];
  const frontier: Frontier = {
    add(href, depth, text) {
      let url: URL;
      try {
        url = new URL(href, o.baseUrl);
      } catch {
        return false;
      }
      if (depth > o.maxDepth || !followable(url, text, o)) return false;
      // ponytail: the query string is dropped, so `/search?q=a` and `/search?q=b` are one page; keep it if a product routes by query.
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const key = pageKey(url);
      // The base url is the page the walk is of: the seeds, queued at construction, take neither its place in the budget nor
      // its parent's share from it. Pages a caller listed are its choice, however many share a parent.
      if (seen.has(key) || (depth !== 0 && seen.size >= o.maxPages)) return false;
      const parent = key.slice(0, key.lastIndexOf("/")) || "/";
      if (depth !== 0 && o.listed !== true && parent !== "/" && (siblings.get(parent) ?? 0) >= MAX_SIBLINGS) return false;
      siblings.set(parent, (siblings.get(parent) ?? 0) + 1);
      seen.add(key);
      // The base url (depth 0) jumps the queue so the seeds, queued at construction, come right after it.
      queue[depth === 0 ? "unshift" : "push"]({ url: `${origin}${path}`, depth });
      return true;
    },
    next: () => queue.shift(),
    get seen() {
      return seen.size;
    },
  };
  for (const seed of o.seeds ?? []) frontier.add(seed, 1);
  return frontier;
}

/**
 * A sign-in with what the account holds. With a password: the first text-like field before the password field is filled, then
 * the password, Enter, and it held when the password field is gone. Without one: who signs in, then the one-time code
 * (logInByCode). Either way, where the product names the sign of a signed-in visitor, it has to be there.
 */
export interface LoginResult {
  /** The sign-in's fields were gone after the submit, and the sign of a signed-in visitor (when one is named) is there. */
  ok: boolean;
  /** The error the page shows when the login did not hold; empty otherwise. */
  error: string;
  /** A visitor's sign-in that found its form under something: what lies over it (`div "We use cookies…"`). Nothing was typed. */
  covered?: string;
}

export interface LoginOptions {
  /** Replaces the account's password: a wrong one to test the failure. */
  password?: string;
  /** `failure`: the login must not hold; the error text is returned. Default success. */
  expect?: "success" | "failure";
  /** product.yaml `crawl.signed_in`: what a signed-in visitor alone sees, a path or a text. */
  signedIn?: string;
}

/**
 * Whether the page's visitor is signed in, by the sign the product's owner named. A path is asked for by the page itself
 * (its cookies, nothing opened: the page stays where the sign-in left it): a member is answered with it, a guest is sent
 * elsewhere or refused. Anything else is a text the page shows, waited for a few seconds.
 */
async function showsSign(page: PageLike, baseUrl: string, sign: string): Promise<boolean> {
  if (sign.startsWith("/")) {
    const wanted = new URL(sign, baseUrl);
    const answer = await page.evaluate((href: string) => fetch(href, { credentials: "include" }).then((r) => ({ status: r.status, url: r.url }), () => undefined), wanted.href).catch(() => undefined);
    return answer !== undefined && answer.status < 400 && new URL(answer.url).pathname.replace(/\/$/, "") === wanted.pathname.replace(/\/$/, "");
  }
  return page.getByText(sign).first().waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false);
}

/** The error a failed login shows: alerts and live regions first, then elements whose class names an error; empty when nothing is found. */
export async function loginError(page: PageLike): Promise<string> {
  // ponytail: three selectors; the diff of the page text before and after the submit if a product shows its errors another way.
  for (const selector of ["[role=alert]:visible", "[aria-live]:visible", '[class*="error" i]:visible, [class*="invalid" i]:visible']) {
    // Three letters in a row: a live region holding only a timestamp or a counter (seen on the stage) is not the error.
    const texts = [...new Set((await page.locator(selector).allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim()).filter((t) => /\p{L}{3}/u.test(t)))];
    if (texts.length > 0) return texts.join("; ").slice(0, 300);
  }
  return "";
}

/** How a line names the account a test signed up, which has no name in product.yaml: what `expectLogin` is given as its `account`. */
export const SIGNED_UP = "the account the test signed up";

/** A visitor's sign-in that found its form under something a visitor answers first: nothing was typed, and the page is the login page it opened. */
export class LoginCovered extends Error {}

/** The login a test or a session expects: throws when the outcome differs (`LoginCovered` for a form something lies over); resolves to the error text of an expected failure, "" on success. */
export async function expectLogin(page: PageLike, baseUrl: string, loginPath: string, fields: Record<string, string>, account: string, o: LoginOptions = {}): Promise<string> {
  const r = await logIn(page, baseUrl, loginPath, fields, { visitor: true, ...(o.password === undefined ? {} : { password: o.password }), ...(o.signedIn === undefined ? {} : { signedIn: o.signedIn }) });
  // A form nobody could type into is no sign-in the product refused: whatever was expected, the notice over it comes first.
  if (r.covered !== undefined) throw new LoginCovered(`could not log in as ${account}: the login form is covered by ${r.covered}: a visitor answers that before signing in, so it is a step of the test before the login`);
  if (o.expect === "failure") {
    if (r.ok) throw new Error(`the login as ${account} succeeded, but a failure was expected`);
    return r.error;
  }
  // A sign-in without a password says itself what was left of it (the page's words, or the field that is still shown).
  if (!r.ok) throw new Error(`could not log in as ${account}: ${r.error.startsWith(NO_SIGN) || fields.password === undefined ? r.error : `the password field is still shown${r.error === "" ? "" : ` (${r.error})`}`}`);
  return "";
}

const NO_SIGN = "no sign of a signed-in visitor after the sign-in";

/** Who is signing in: the account's email, user name or phone, whichever it has first. */
function identity(fields: Record<string, string>): { kind: "email" | "phone" | "user"; value: string } | undefined {
  for (const name of ["email", "username", "login", "user", "phone"] as const) {
    const value = fields[name];
    if (value !== undefined) return { kind: name === "email" || name === "phone" ? name : "user", value };
  }
  return undefined;
}

/**
 * Whether a sign-in can be made with an account: somebody to sign in as (an email, a user name or a phone) and something
 * to prove it with, a password or the one-time code a test environment takes (`code`). An account with neither proof (a
 * product that sends a link to a mailbox) is one no step signs in as: the crawl walks in its place as a guest.
 */
export const signsIn = (fields: Record<string, string>): boolean => identity(fields) !== undefined && (fields.password !== undefined || fields.code !== undefined);

const digits = (text: string): string => text.replace(/\D/g, "");
/** A code of the same shape that is not the code: each digit turned over, so a field that takes digits, or a box a digit, takes it. */
const wrongCode = (code: string): string => (/\d/.test(code) ? code.replace(/\d/g, (d) => String(9 - Number(d))) : `${code}x`);

/** What `markLoginFields` found: a field for who signs in, how many for the code (a box a character or one field), and what the code's field is called, to know it again on the page a wrong code leads back to. */
interface LoginFields {
  who: boolean;
  codes: number;
  boxes: boolean;
  signature: string;
}

/**
 * Mark the fields of the open page a sign-in without a password types into. Who signs in goes into the field of its kind
 * (a phone field for a phone, an email field for an email), else the first a visitor can type into; `marked` says that
 * one is marked already, on this page or the one before. The code's fields are among the others of the same form (of the
 * page, where there is no form). A search box is never a field of a sign-in. Runs in the page: it stands on nothing outside itself.
 */
function markLoginFields(o: { kind: "email" | "phone" | "user"; marked: boolean }): LoginFields {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- the function is sent to the page as it is written: it carries what it calls
  const called = (input: HTMLInputElement): string => [input.type, input.name, input.id, input.autocomplete, input.placeholder].join("|").toLowerCase();
  const typable = [...document.querySelectorAll("input")].filter((input) => ["text", "tel", "email", "number"].includes(input.type) && !/search/.test(called(input)) && !input.disabled && !input.readOnly && input.getClientRects().length > 0 && getComputedStyle(input).visibility !== "hidden");
  const KIND = { phone: /tel|phone|mobile/, email: /e-?mail/, user: /user|login|name/ };
  let who = document.querySelector('[data-omniqa-login="who"]') as HTMLInputElement | null;
  if (!o.marked) {
    who = typable.find((input) => KIND[o.kind].test(called(input))) ?? typable[0] ?? null;
    who?.setAttribute("data-omniqa-login", "who");
  }
  const form = who?.form ?? null;
  const others = typable.filter((input) => input !== who && (form === null || input.form === form));
  // The code goes where it is asked for: boxes a character each, else the field that says it takes a code, else the only
  // field there is. Several fields that say nothing of a code are something else (a profile to fill in): none is typed into.
  const boxes = others.length > 1 && others.every((input) => input.maxLength === 1);
  const asking = others.find((input) => /code|otp|pin|one-time|sms|verif/.test(called(input)) || input.inputMode === "numeric");
  const codes = boxes ? others : asking !== undefined ? [asking] : others.length === 1 ? others : [];
  for (const input of codes) input.setAttribute("data-omniqa-login", "code");
  const first = codes[0];
  // A field with no name of any kind is like any other: only one that says what it is can be known again.
  return { who: who !== null, codes: codes.length, boxes, signature: first !== undefined && (first.name !== "" || first.id !== "" || first.autocomplete !== "") ? called(first) : "" };
}

/** Types who signs in into the open page's field of its kind, as a sign-in without a password does: a test's mail step types its address so. */
export async function fillWho(page: PageLike, kind: "email" | "phone" | "user", value: string): Promise<void> {
  await page.locator("input:visible").first().waitFor({ timeout: 10_000 });
  const found = await page.evaluate(markLoginFields, { kind, marked: false });
  if (!found.who) throw new Error(`no field on ${page.url()} to type the ${kind === "user" ? "user name" : kind} into`);
  await page.locator('[data-omniqa-login="who"]').fill(value);
}

/**
 * Types a one-time code into the field, or the boxes, of the open page that ask for it, then presses Enter for a page that
 * waits for it, as a sign-in without a password does: a test's mail step types a letter's code so.
 */
export async function fillCode(page: PageLike, code: string): Promise<void> {
  await page.locator("input:visible").first().waitFor({ timeout: 10_000 });
  const found = await page.evaluate(markLoginFields, { kind: "email", marked: true });
  if (found.codes === 0) throw new Error(`no field on ${page.url()} asks for the code`);
  const fields = page.locator('[data-omniqa-login="code"]');
  if (found.boxes) for (const [i, character] of [...code].slice(0, found.codes).entries()) await fields.nth(i).fill(character);
  else await fields.first().fill(code);
  await fields.nth(found.boxes ? Math.min(code.length, found.codes) - 1 : 0).press("Enter", { timeout: 2_000 }).catch(() => undefined);
}

/** Whether the open page still asks for the sign-in: a field that was marked is shown, or one called as the code's field was (the page a wrong code leads back to is a new one). Runs in the page. */
function asksToSignIn(signature: string): boolean {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- the function is sent to the page as it is written: it carries what it calls
  const called = (input: HTMLInputElement): string => [input.type, input.name, input.id, input.autocomplete, input.placeholder].join("|").toLowerCase();
  return [...document.querySelectorAll("input")].some((input) => input.getClientRects().length > 0 && getComputedStyle(input).visibility !== "hidden" && (input.hasAttribute("data-omniqa-login") || (signature !== "" && called(input) === signature)));
}

/** How long what lies over a login form may take to leave (a page's loader, a layer that fades out) before the form is called covered, in ms. */
const COVER_WAIT = 3_000;

/**
 * What lies over the middle of a field, as a visitor sees it: the whole of that layer by its tag and its first words
 * (`div "We use cookies…"`), or "" where a click there reaches the field, what holds it or its label. A layer is larger than
 * the field: what a form shows within the field's own box (a caption that hands its click on) is part of the form. Runs in the page.
 */
function coverOf(field: Element): string {
  field.scrollIntoView({ block: "center", inline: "center" });
  const box = field.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  if (hit === null) return "";
  // What the field is in, through shadow hosts: a click on it is a click on the form.
  const holds = (el: Element): boolean => {
    for (let n: Node | null = field; n !== null; n = n.parentNode ?? (n as ShadowRoot).host ?? null) if (n === el) return true;
    return false;
  };
  if (holds(hit) || (hit.closest("label") as HTMLLabelElement | null)?.control === field) return "";
  // The layer is named whole: from what the click would land on, up to the last element the field is not in.
  let layer = hit;
  while (layer.parentElement !== null && !holds(layer.parentElement)) layer = layer.parentElement;
  const over = layer.getBoundingClientRect();
  if (over.width < box.width * 2 && over.height < box.height * 2) return "";
  const text = ((layer as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
  return `${layer.tagName.toLowerCase()}${text === "" ? "" : ` ${JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}…` : text)}`}`;
}

/** What still lies over a login form's field once it had COVER_WAIT to leave; "" where a visitor can type into the field. */
async function coverOver(field: LocatorLike): Promise<string> {
  for (const until = Date.now() + COVER_WAIT; ; ) {
    const cover = await field.evaluate(coverOf);
    if (cover === "" || Date.now() >= until) return cover;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * What lies over the whole of the open page, as a visitor sees it (`div "We use cookies…"`): one layer fixed in place that
 * takes a click in the middle of the screen and near each of its corners, with words of the page's own under it; "" where
 * there is none. A page that fills the screen itself (an app in one fixed box) shows no words but that box's: it is no layer.
 * Runs in the page.
 * ponytail: a layer that is fixed in place; one laid over a page by absolute position is not seen, and neither is one over a page without words.
 */
export function layerOver(): string {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- the function is sent to the page as it is written: it carries what it calls
  const fixed = (el: Element | null): Element | null => {
    let top: Element | null = null;
    for (let n = el; n !== null && n !== document.body && n !== document.documentElement; n = n.parentElement) if (getComputedStyle(n).position === "fixed") top = n;
    return top;
  };
  const layers = [[0.5, 0.5], [0.05, 0.05], [0.95, 0.05], [0.05, 0.95], [0.95, 0.95]].map(([x, y]) => fixed(document.elementFromPoint(innerWidth * (x as number), innerHeight * (y as number))));
  const layer = layers[0] ?? null;
  if (layer === null || layers.some((l) => l !== layer)) return "";
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- the function is sent to the page as it is written: it carries what it calls
  const words = (el: Element): string => ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
  const text = words(layer);
  if (words(document.body).length <= text.length) return "";
  return `${layer.tagName.toLowerCase()}${text === "" ? "" : ` ${JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}…` : text)}`}`;
}

/**
 * A sign-in without a password: who signs in is typed into its field, then the one-time code into the field (or the boxes)
 * that asks for it, on the same page or on the one the first leads to. It held when the page no longer asks for it and,
 * where the product names one, the sign of a signed-in visitor is there.
 */
// ponytail: a phone or an email, then a code, in fields of the page itself; a sign-in in a frame, one that reuses the first field for the code, and a code sent to a mailbox are not made. A mask is met halfway: where the page starts the phone field with the country's code and typing the whole number doubles it, the rest of the number is typed.
async function logInByCode(page: PageLike, baseUrl: string, loginPath: string, who: { kind: "email" | "phone" | "user"; value: string }, code: string, o: { signedIn?: string; visitor?: boolean }): Promise<LoginResult> {
  const failed = async (otherwise: string): Promise<LoginResult> => ({ ok: false, error: (await loginError(page)) || otherwise });
  await page.goto(new URL(loginPath, baseUrl).href, { waitUntil: "load" });
  await page.locator("input:visible").first().waitFor({ timeout: 10_000 });
  let found = await page.evaluate(markLoginFields, { kind: who.kind, marked: false });
  if (!found.who) return failed("no field to type who signs in into");
  const whoField = page.locator('[data-omniqa-login="who"]');
  const covered = o.visitor === true ? await coverOver(whoField) : "";
  if (covered !== "") return { ok: false, error: "", covered };
  const valueOf = (): Promise<string> => whoField.evaluate((input: HTMLInputElement) => input.value);
  const started = digits(await valueOf());
  await whoField.fill(who.value);
  if (who.kind === "phone" && digits(await valueOf()) !== digits(who.value)) {
    if (started !== "" && digits(who.value).startsWith(started)) await whoField.fill(digits(who.value).slice(started.length));
    if (digits(await valueOf()) !== digits(who.value)) return { ok: false, error: "the page changed the phone number typed into it: what it made of it is not the account's" };
  }
  if (found.codes === 0) {
    // The code is asked for next: on the page the first field leads to, or in fields this page shows once it has the first.
    await whoField.press("Enter");
    for (const until = Date.now() + 10_000; found.codes === 0 && Date.now() < until; ) {
      await page.waitForLoadState("networkidle", { timeout: 2_000 }).catch(() => undefined);
      // A page that is on its way to the next one answers nothing: asked again.
      found = await page.evaluate(markLoginFields, { kind: who.kind, marked: true }).catch(() => found);
      if (found.codes === 0) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (found.codes === 0) return failed("no field for the one-time code after who signs in was sent");
  }
  const codeFields = page.locator('[data-omniqa-login="code"]');
  if (found.boxes) for (const [i, character] of [...code].slice(0, found.codes).entries()) await codeFields.nth(i).fill(character);
  else await codeFields.first().fill(code);
  // A page that sends the code by itself once it is whole has replaced its fields by now: Enter is for the one that waits.
  await codeFields.nth(found.boxes ? Math.min(code.length, found.codes) - 1 : 0).press("Enter", { timeout: 2_000 }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
  // A page of scripts takes a moment to put its fields away: looked at for a few seconds before it is called a failure.
  let asks = true;
  for (const until = Date.now() + 5_000; asks && Date.now() < until; ) {
    asks = await page.evaluate(asksToSignIn, found.signature).catch(() => true);
    if (asks) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (asks) return failed("the field for the one-time code is still shown");
  if (o.signedIn === undefined || (await showsSign(page, baseUrl, o.signedIn))) return { ok: true, error: "" };
  const said = await loginError(page);
  return { ok: false, error: `${NO_SIGN}: ${JSON.stringify(o.signedIn)} is not there (crawl.signed_in in product.yaml names it)${said === "" ? "" : `; the page says: ${said}`}` };
}

/**
 * `visitor`: the sign-in of a test or of a session, which a visitor could make: a form something lies over (a notice to answer
 * first) is not typed into, and the result says what covers it. A crawl's sign-in is no visitor's flow and types as it did.
 */
export async function logIn(page: PageLike, baseUrl: string, loginPath: string, fields: Record<string, string>, o: { password?: string; signedIn?: string; visitor?: boolean } = {}): Promise<LoginResult> {
  const who = identity(fields);
  if (who === undefined) throw new Error("the account has no email, username, login, user or phone to sign in as");
  // No password: the one-time code proves who signs in, and the password a caller hands in to be wrong is a wrong code.
  if (fields.password === undefined) {
    if (fields.code === undefined) throw new Error("the account has no password and no one-time code (code) to sign in with");
    return logInByCode(page, baseUrl, loginPath, who, o.password === undefined ? fields.code : wrongCode(fields.code), { ...(o.signedIn === undefined ? {} : { signedIn: o.signedIn }), ...(o.visitor === undefined ? {} : { visitor: o.visitor }) });
  }
  const user = who.value;
  const password = o.password ?? fields.password;
  await page.goto(new URL(loginPath, baseUrl).href, { waitUntil: "load" });
  const passwordField = page.locator("input[type=password]:visible").first();
  await passwordField.waitFor({ timeout: 10_000 });
  // ponytail: one-page forms only; a two-step login (email, then password on the next page) needs its own path.
  const inputs = page.locator("input:visible");
  let userField: LocatorLike | undefined;
  for (let i = 0, n = await inputs.count(); i < n; i++) {
    const input = inputs.nth(i);
    const type = (await input.getAttribute("type")) ?? "text";
    if (type === "password") break;
    if (["text", "email", "tel"].includes(type)) userField = input;
  }
  if (userField === undefined) throw new Error("no username or email field before the password field");
  const covered = o.visitor === true ? await coverOver(userField) : "";
  if (covered !== "") return { ok: false, error: "", covered };
  await userField.fill(user);
  await passwordField.fill(password);
  await passwordField.press("Enter");
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
  const gone = (await page.locator("input[type=password]:visible").count()) === 0;
  if (!gone) return { ok: false, error: await loginError(page) };
  // The field is gone on a product that sends a wrong password back to its start page too: where its owner named what a
  // signed-in visitor alone sees, that decides.
  if (o.signedIn === undefined || (await showsSign(page, baseUrl, o.signedIn))) return { ok: true, error: "" };
  const said = await loginError(page);
  return { ok: false, error: `${NO_SIGN}: ${JSON.stringify(o.signedIn)} is not there (crawl.signed_in in product.yaml names it)${said === "" ? "" : `; the page says: ${said}`}` };
}

export interface PageFacts {
  route: string;
  url: string;
  /** Set when the page is not inventoried: it redirected off the origin. */
  skipped?: string;
  /** Set when the page did not load: the navigation error, first line. */
  failed?: string;
  title: string;
  depth: number;
  status: number | undefined;
  as: string;
  elements: string[];
  forms: string[];
  /** The forms of the page's frames of another site (a payment provider's card field), by the frame's origin. Read with the page and never acted on. */
  frames?: { origin: string; forms: string[] }[];
  links: { same: { href: string; text: string }[]; outbound: string[] };
  consoleErrors: string[];
}

/** Runs in the page: forms with their fields and submit, and every link. Closure-free for page.evaluate. */
export function collectFormsAndLinks(): { forms: string[]; links: { href: string; text: string }[] } {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const text = (el: Element) => ((el as HTMLElement).innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
  // What a button says: its text, its value, or the label of one that is a picture alone; `submit` for one that says nothing.
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized into the page, so it must be self-contained
  const said = (b: Element) => text(b) || (b as HTMLInputElement).value || b.getAttribute("aria-label") || b.getAttribute("title") || b.querySelector("img[alt]")?.getAttribute("alt") || "submit";
  const forms = [...document.querySelectorAll("form")].slice(0, 20).map((form, i) => {
    const fields = [...form.querySelectorAll("input, select, textarea")]
      .filter((f) => !["hidden", "submit", "button"].includes((f as HTMLInputElement).type))
      .slice(0, 30)
      .map((f) => {
        const field = f as HTMLInputElement;
        const label = field.labels?.[0] ? text(field.labels[0]) : (f.getAttribute("aria-label") ?? f.getAttribute("placeholder") ?? "");
        const kind = f.tagName === "INPUT" ? field.type || "text" : f.tagName.toLowerCase();
        return `${kind} "${label.replace(/"/g, "'")}"${field.name ? ` (name=${field.name})` : ""}`;
      });
    const submit = form.querySelector("button[type=submit], input[type=submit], button:not([type])");
    const submitText = submit === null ? "none" : said(submit);
    // By its attribute: a field named `method` stands in for the form's own property of that name.
    // The action by the names of its query, never their values (an invite's token), and without a fragment.
    const action = (form.getAttribute("action") ?? "").replace(/#.*$/, "").replace(/([?&][^=&]+)=[^&]*/g, "$1=…");
    return `form ${i + 1} (${(form.getAttribute("method") ?? "").toLowerCase() === "post" ? "POST" : "GET"} ${action}): fields: ${fields.join(", ") || "none"}; submit: ${submitText}`;
  });
  // A React app often renders its inputs without a <form>. In the order of the page, the inputs up to a button are that
  // button's form: a button no input comes before (a menu) is nobody's, and inputs no button follows have no submit.
  // ponytail: a button between two fields of one form (a picker's) cuts it in two; a shared container would tell, if a page has one.
  if (forms.length === 0) {
    let loose: Element[] = [];
    const groups: { fields: Element[]; button: Element | undefined }[] = [];
    for (const el of document.querySelectorAll("input, select, textarea, button")) {
      if (el.matches("button, input[type=submit]")) {
        if (loose.length > 0) groups.push({ fields: loose, button: el });
        loose = [];
      } else if (!["hidden", "button"].includes((el as HTMLInputElement).type)) loose.push(el);
    }
    if (loose.length > 0) groups.push({ fields: loose, button: undefined });
    for (const group of groups.slice(0, 20)) {
      const fields = group.fields.slice(0, 30).map((f) => {
        const field = f as HTMLInputElement;
        const label = field.labels?.[0] ? text(field.labels[0]) : (f.getAttribute("aria-label") ?? f.getAttribute("placeholder") ?? "");
        const kind = f.tagName === "INPUT" ? field.type || "text" : f.tagName.toLowerCase();
        return `${kind} "${label.replace(/"/g, "'")}"${field.name ? ` (name=${field.name})` : ""}`;
      });
      forms.push(`form ${forms.length + 1} (no form element): fields: ${fields.join(", ")}; submit: ${group.button === undefined ? "none" : said(group.button)}`);
    }
  }
  const links = [...document.querySelectorAll("a[href]")].slice(0, 500).map((a) => ({ href: (a as HTMLAnchorElement).href, text: text(a).slice(0, 60) }));
  return { forms, links };
}

/** How long a tab has to answer a question that asks nothing of the page, in ms. */
const ANSWER_WAIT = 5_000;

/** Whether the tab still answers at all: one whose script never yields answers nothing, and no timeout of a navigation says so. */
async function answers(page: PageLike): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  // A question that is refused (a navigation under it) is an answer; one the limit on a command gave up is none.
  const asked = page.evaluate(() => 1).then(() => true, (err: Error) => !/no answer within \d+ ms/.test(err.message));
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ANSWER_WAIT);
  });
  return Promise.race([asked, late]).finally(() => clearTimeout(timer));
}

async function inventory(page: PageLike, url: string, depth: number, as: string, consoleErrors: string[], timeout: number): Promise<PageFacts> {
  const route = pageKey(new URL(url));
  const facts: PageFacts = { route, url, title: "", depth, status: undefined, as, elements: [], forms: [], links: { same: [], outbound: [] }, consoleErrors };
  try {
    const response = await page.goto(url, { waitUntil: "load", timeout });
    facts.status = response?.status();
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  } catch (err) {
    facts.failed = ((err as Error).message.split("\n")[0] as string).replace(/^page\.goto: /, "");
    // A page that never finished loading may be one whose script is busy for good. Its tab then answers nothing more: every
    // page after it would wait its timeout there and be written as a page that failed, in place of the pages of a whole crawl.
    if (/^Timeout \d+ms exceeded/.test(facts.failed) && !(await answers(page))) throw new Error(`${route} stopped answering (${facts.failed})`, { cause: err });
    consoleErrors.push(`navigation failed: ${facts.failed}`);
    return facts;
  }
  facts.url = page.url();
  if (new URL(facts.url).origin !== new URL(url).origin) {
    facts.skipped = `redirected off-origin to ${facts.url}`;
    return facts;
  }
  // A page that loaded and then answers nothing (its script is busy for good) ends the walk, by its name: the pages after it
  // would each wait their timeout on the same tab. Any other failure of these reads ends it too, as it did, said as it is.
  const read = await (async () => ({ title: await page.title(), snapshot: await takeSnapshot(page).catch(() => undefined), ...(await page.evaluate(collectFormsAndLinks)) }))().catch((err: Error) => {
    const why = err.message.split("\n")[0] as string;
    throw new Error(/no answer within \d+ ms/.test(why) ? `${route} stopped answering (${why})` : `${route}: ${why}`, { cause: err });
  });
  facts.title = read.title;
  const { snapshot, forms, links } = read;
  // What a field holds is what the page showed this visitor (a key, an address): the file keeps the field.
  facts.elements = snapshot?.elements.map(({ value: _shown, ...e }) => elementLine(e)) ?? [];
  facts.forms = forms;
  const origin = new URL(url).origin;
  const outbound = new Set<string>();
  for (const link of links) {
    try {
      const target = new URL(link.href);
      if (target.origin === origin) facts.links.same.push(link);
      else if (target.protocol.startsWith("http")) outbound.add(target.hostname);
    } catch {
      // mailto:, javascript: and friends are not pages
    }
  }
  // The frames of another site the page shows (their elements are in the snapshot already): each one's forms, apart from the
  // page's own, and the hosts it links to. A link there leads the walk nowhere, were it to a page of the product: another
  // site's document does not say where the walk goes. A frame that is gone or does not answer in time is left out.
  for (const frame of page.frames()) {
    const at = URL.parse(frame.url());
    if (frame === page.mainFrame() || at === null || !at.protocol.startsWith("http") || at.origin === origin) continue;
    const inner = await soon(frame.evaluate(collectFormsAndLinks));
    if (inner === null) continue;
    if (inner.forms.length > 0) (facts.frames ??= []).push({ origin: at.origin, forms: inner.forms });
    for (const link of inner.links) {
      const target = URL.parse(link.href);
      if (target !== null && target.protocol.startsWith("http") && target.origin !== origin) outbound.add(target.hostname);
    }
  }
  facts.links.outbound = [...outbound].toSorted().slice(0, 30);
  return facts;
}

const list = (items: string[], empty = "- none"): string[] => (items.length === 0 ? [empty] : items);

/**
 * A url as a tracked file keeps it: the names of its query and never their values, which are the visitor's (a session, an
 * invite's token, a key), and no fragment. Every url in a text, for a console line.
 */
export const withoutQueryValues = (text: string): string =>
  text.replace(/\bhttps?:\/\/[^\s"'<>)]+/g, (url) => {
    const [address = "", query] = url.replace(/#.*$/, "").split("?", 2);
    return query === undefined ? address : `${address}?${query.split("&").map((pair) => `${pair.split("=")[0]}=…`).join("&")}`;
  });

export function renderPage(f: PageFacts, now: Date, requests?: string[]): string {
  const same = new Map<string, string>();
  for (const l of f.links.same) {
    const path = new URL(l.href).pathname.replace(/\/+$/, "") || "/";
    if (!same.has(path)) same.set(path, l.text);
  }
  const sameLines = [...same].slice(0, 100).map(([path, text]) => `- \`${path}\` ${JSON.stringify(text)}`);
  // One H2-free file per page, so the index holds the whole inventory as one chunk headed by the route and title.
  return [
    `# ${f.route} — ${f.title || "(no title)"}`,
    "",
    "### Page",
    "",
    `- route: ${f.route}`,
    `- url: ${withoutQueryValues(f.url)}`,
    `- title: ${f.title}`,
    `- depth: ${f.depth}`,
    `- status: ${f.status ?? "none"}`,
    ...(pageKey(new URL(f.url)) === f.route ? [] : [`- redirected: ${pageKey(new URL(f.url))}`]),
    `- crawled: ${now.toISOString()} as ${f.as}`,
    "",
    "### Elements",
    "",
    ...list(f.elements, "none"),
    "",
    "### Forms",
    "",
    ...list(f.forms.map((x) => `- ${x}`)),
    // Only where the page has a frame of another site with a form: a page without one is written as it always was.
    ...(f.frames === undefined ? [] : ["", "### Frames", "", ...f.frames.flatMap((frame) => frame.forms.map((x) => `- ${frame.origin}: ${x}`))]),
    ...(requests === undefined ? [] : ["", "### Requests", "", ...requests]),
    "",
    "### Links",
    "",
    ...(sameLines.length === 0 ? ["- same-origin: none"] : sameLines),
    `- outbound: ${f.links.outbound.join(", ") || "none"}`,
    "",
    "### Console errors",
    "",
    ...list([...new Set(f.consoleErrors)].slice(0, 20).map((e) => `- ${withoutQueryValues(e.replace(/\s+/g, " ")).slice(0, 300)}`)),
    "",
  ].join("\n");
}

/** The body of a `### heading` part of a page file (`## ` too, for files written before pages became one chunk). */
const section = (text: string, heading: string) => new RegExp(`^#{2,3} ${heading}\\n([\\s\\S]*?)(?=^#{2,3} |(?![\\s\\S]))`, "m").exec(text)?.[1]?.trim() ?? "";
/** Elements and forms, the ones of the page's frames of another site too, with digits blurred, so a counter or a price does not read as a changed page. */
const comparable = (text: string) => [section(text, "Elements"), section(text, "Forms"), section(text, "Frames")].join("\n").trimEnd().replace(/\d+/g, "#");
const elementCount = (text: string) => section(text, "Elements").split("\n").filter((l) => /^e\d+ \|/.test(l)).length;

export function diffCrawl(previous: Map<string, string>, current: Map<string, string>): { added: string[]; removed: string[]; changed: { route: string; lines: string[] }[] } {
  const added = [...current.keys()].filter((r) => !previous.has(r));
  const removed = [...previous.keys()].filter((r) => !current.has(r));
  const changed: { route: string; lines: string[] }[] = [];
  for (const [route, text] of current) {
    const before = previous.get(route);
    if (before === undefined || comparable(before) === comparable(text)) continue;
    const old = new Set(section(before, "Elements").split("\n"));
    const now = new Set(section(text, "Elements").split("\n"));
    const lines = [`- \`${route}\`: ${elementCount(before)} → ${elementCount(text)} elements`];
    for (const line of [...now].filter((l) => l !== "" && !old.has(l)).slice(0, 5)) lines.push(`  + ${line}`);
    for (const line of [...old].filter((l) => l !== "" && !now.has(l)).slice(0, 5)) lines.push(`  - ${line}`);
    changed.push({ route, lines });
  }
  return { added, removed, changed };
}

async function readPrevious(outDir: string): Promise<Map<string, string>> {
  const previous = new Map<string, string>();
  for (const name of (await readdir(outDir).catch(() => [])).filter((n) => n.endsWith(".md") && n !== "index.md" && n !== "changed-pages.md")) {
    const text = await readFile(join(outDir, name), "utf8");
    const route = /^- route: (.+)$/m.exec(text)?.[1];
    if (route !== undefined) previous.set(route, text);
  }
  return previous;
}

export interface CrawlOptions extends FrontierOptions {
  /** `.omniqa/knowledge/crawl` */
  outDir: string;
  account?: { name: string; fields: Record<string, string>; loginPath: string; signedIn?: string };
  /** The environment's cookies and localStorage, set on the page's context before the login and the first page. */
  seed?: ContextSeed;
  /** Per-page navigation timeout in ms. Default 15 s. */
  pageTimeout?: number;
  /** Records every request of the crawl (and the login flow) for the runtime dissection; the page files gain a Requests section. */
  capture?: NetMap;
  /**
   * Only look: sign in, open the start page, and write nothing. What a caller asks before it rewrites anything from a walk:
   * the result's `unreachable` says why the walk could not be made.
   */
  probe?: boolean;
  /** The knowledge stamp (`<!-- knowledge: <commit> <time> -->`) written after the H1 of every file. */
  stamp?: string;
  /** Applied to every file before it is written: the product's account values a logged-in page echoes (an email in a settings link) never land in the knowledge base. */
  redact?: (text: string) => string;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface CrawlResult {
  pages: number;
  /** Account name, or "guest". */
  as: string;
  /**
   * Set when the walk was not made, with why: the base url did not load (the navigation failed, or no response came), its
   * start page answered an error (a 4xx, a 5xx), the account has a password and did not sign in, or the walk would open no
   * page at all (the start page sends its visitor to another site, or the lists keep the crawl from it). Nothing was
   * written; an earlier crawl in outDir stays as it was.
   */
  unreachable?: string;
  /**
   * With `unreachable`, which it was. `no-answer`: nothing loaded, so there may be no site. The others are a product that
   * answers and gives this visitor no page: `sign-in` (the account's sign-in failed), `status` (the start page answered
   * `status`), `elsewhere` (it sends the visitor to another site), `excluded` (the crawl's own lists keep it out).
   */
  cause?: "no-answer" | "sign-in" | "status" | "elsewhere" | "excluded";
  /** The status the start page answered, where that is why the walk was not made. */
  status?: number;
  added: string[];
  removed: string[];
  changed: string[];
  /**
   * What the walk saw of hosts, the product's own among them: the origins its pages asked (the sign-in's too: an identity
   * provider) and the hosts its pages link to. `linkedHostsOf` reads which are not the product's. Only of a walk that was made.
   */
  seen?: { asked: string[]; outbound: string[] };
}

/**
 * Breadth-first crawl from the base url: follows same-origin links only and writes one inventory per page plus index.md and
 * changed-pages.md. Read-only: nothing is clicked or submitted but an account's sign-in.
 */
export async function crawlSite(page: PageLike, o: CrawlOptions): Promise<CrawlResult> {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? (() => undefined);
  const timeout = o.pageTimeout ?? 15_000;
  const stamped = (text: string) => {
    const out = o.stamp === undefined ? text : stampKnowledge(text, o.stamp);
    return o.redact === undefined ? out : o.redact(out);
  };
  if (o.probe !== true) await mkdir(o.outDir, { recursive: true });
  const previous = await readPrevious(o.outDir);
  if (o.seed !== undefined) await seedContext(page.context(), o.seed, o.baseUrl);
  const stop = o.capture?.attach(page);
  // The hosts the visitor's pages ask, whatever a capture keeps: an origin each, so the longest walk holds a handful.
  const asked = new Set<string>();
  const onAsked = (request: RequestLike): void => void asked.add(URL.parse(request.url())?.origin ?? "");
  page.on("request", onAsked);
  const detach = (): void => {
    stop?.();
    page.off("request", onAsked);
  };
  o.capture?.setActor("guest");
  let as = "guest";
  if (o.account !== undefined) {
    // One pass per call; the knowledge build runs a guest pass and one pass per account into their own directories.
    const fields = o.account.fields;
    const typed = signsIn(fields);
    o.capture?.beginLogin(o.account.name);
    const attempt = typed ? await logIn(page, o.baseUrl, o.account.loginPath, fields, o.account.signedIn === undefined ? {} : { signedIn: o.account.signedIn }).catch((err: Error) => ({ ok: false, error: err.message.split("\n")[0] ?? "" })) : { ok: false, error: "" };
    o.capture?.endLogin(o.account.name, (await page.context().cookies().catch(() => [])).map((c) => c.name), attempt.ok);
    if (attempt.ok) as = o.account.name;
    // An account with nothing to prove who it is (a product that sends a link to a mailbox) gives the walk nothing to type: it is a guest's, as it always was.
    else if (!typed) log(`${o.account.name} has no password or one-time code (code), and an email, user name or phone, to sign in with; crawling as a guest`);
    else {
      // The account was to sign in and did not (a wrong password, a login page that changed). A guest's walk in its place
      // would be written into the account's folder and remove every page only the account saw: the walk is not made.
      const why = `could not sign in as ${o.account.name}${attempt.error === "" ? "" : ` (${attempt.error})`}`;
      const unreachable = o.redact === undefined ? why : o.redact(why);
      log(`${unreachable}: this walk is not made, and what an earlier one wrote stays`);
      await o.capture?.settle();
      detach();
      return { pages: 0, as, unreachable, cause: "sign-in", added: [], removed: [], changed: [] };
    }
  }
  const consoleErrors: string[] = [];
  const onConsole = (m: { type(): string; text(): string }) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  };
  const onError = (e: Error) => consoleErrors.push(e.message);
  page.on("console", onConsole);
  page.on("pageerror", onError);
  const frontier = createFrontier(o);
  frontier.add(o.baseUrl, 0);
  const current = new Map<string, string>();
  const pages: PageFacts[] = [];
  let unreachable: string | undefined;
  let cause: CrawlResult["cause"];
  let status: number | undefined;
  /** Where the start page sent its visitor, when that was another site. */
  let sentTo: string | undefined;
  /** A walk that only looks found a page to open. */
  let looked = false;
  try {
    for (let next = frontier.next(); next !== undefined; next = frontier.next()) {
      consoleErrors.length = 0;
      o.capture?.setPage(pageKey(new URL(next.url)));
      const facts = await inventory(page, next.url, next.depth, as, consoleErrors, timeout);
      // The base url (depth 0) did not load, or answered an error: there is no site to crawl, and neither an empty page nor a
      // gateway's error page must replace an earlier crawl. Of pages a caller listed, a 4xx of the first one is its own; a 5xx
      // is the product failing (a deploy still rolling out), there too.
      if (next.depth === 0 && (facts.status === undefined || facts.status >= 500 || (facts.status >= 400 && o.listed !== true))) {
        unreachable = facts.status === undefined ? (facts.failed ?? "no response") : `${o.listed === true ? "the first of its pages" : "its start page"} answered HTTP ${facts.status}`;
        cause = facts.status === undefined ? "no-answer" : "status";
        status = facts.status;
        break;
      }
      if (facts.skipped !== undefined) {
        if (next.depth === 0) sentTo = new URL(facts.url).origin;
        log(`${facts.route} — skipped: ${facts.skipped}`);
        continue;
      }
      // Before any page opened, a page the product lists for the crawl that does not load or answers an error is no page that
      // makes a walk (the start page sent the visitor elsewhere, or the lists keep the crawl from it): written, it would be the
      // whole crawl, and every page an earlier one saw would go.
      if (o.listed !== true && pages.length === 0 && (facts.status === undefined || facts.status >= 400)) {
        log(`${facts.route} — not a page to start from: ${facts.status === undefined ? (facts.failed ?? "no response") : `HTTP ${facts.status}`}`);
        continue;
      }
      // Only looking: the site is there, the account is in, and there is a page to open.
      if (o.probe === true) {
        looked = true;
        break;
      }
      for (const link of facts.links.same) frontier.add(link.href, next.depth + 1, link.text);
      if (o.capture !== undefined) {
        await o.capture.settle();
        o.capture.addPage(facts);
      }
      // Written once the walk is whole (below): one that a page cuts short must leave the earlier crawl as it was.
      current.set(facts.route, renderPage(facts, now(), o.capture?.requestLines(facts.route, as)));
      pages.push(facts);
      log(`${facts.route} — ${facts.title} (${facts.elements.length} elements, status ${facts.status ?? "none"})`);
    }
  } finally {
    page.off("console", onConsole);
    page.off("pageerror", onError);
    await o.capture?.settle();
    detach();
  }
  // A walk that opened no page (its start page sends the visitor to another site: an access gateway, an identity provider; or
  // the lists keep the crawl from it) is no crawl either: written, it would remove every page an earlier one saw. Of pages a
  // caller listed, an actor may well see none.
  if (unreachable === undefined && o.listed !== true && (o.probe === true ? !looked : pages.length === 0)) {
    unreachable = sentTo === undefined ? "crawl.exclude or the environment's deny list keeps the crawl from its start page" : `its start page sends a visitor to ${sentTo}`;
    cause = sentTo === undefined ? "excluded" : "elsewhere";
  }
  if (unreachable !== undefined) {
    log(`${o.baseUrl} ${cause === "no-answer" || cause === "status" ? "did not load" : "was not walked"}: ${unreachable}`);
    return { pages: 0, as, unreachable, ...(cause === undefined ? {} : { cause }), ...(status === undefined ? {} : { status }), added: [], removed: [], changed: [] };
  }
  if (o.probe === true) return { pages: 0, as, added: [], removed: [], changed: [] };
  const diff = diffCrawl(previous, current);
  for (const [route, text] of current) await writeFile(join(o.outDir, `${slug(route)}.md`), stamped(text));
  for (const route of diff.removed) await rm(join(o.outDir, `${slug(route)}.md`), { force: true });
  const date = now().toISOString().slice(0, 10);
  await writeFile(join(o.outDir, "index.md"), stamped([
    `# Crawl of ${o.baseUrl}`,
    "",
    `Crawled ${date} as ${as}: ${pages.length} pages, depth up to ${o.maxDepth}, budget ${o.maxPages}. Read-only: links followed, nothing clicked or submitted.`,
    "",
    "## Pages",
    "",
    ...pages.map((p) => `- \`${p.route}\` — ${p.title || "(no title)"} (depth ${p.depth}, ${p.elements.length} elements)`),
    "",
  ].join("\n")));
  await writeFile(join(o.outDir, "changed-pages.md"), stamped([
    "# Changed pages",
    "",
    `Compared with the previous crawl on ${date}. Elements and forms are compared with digits blurred.`,
    "",
    "## Added",
    "",
    ...list(diff.added.map((r) => `- \`${r}\``)),
    "",
    "## Removed",
    "",
    ...list(diff.removed.map((r) => `- \`${r}\``)),
    "",
    "## Changed",
    "",
    ...list(diff.changed.flatMap((c) => c.lines)),
    "",
  ].join("\n")));
  return { pages: pages.length, as, added: diff.added, removed: diff.removed, changed: diff.changed.map((c) => c.route), seen: { asked: [...asked].toSorted(), outbound: [...new Set(pages.flatMap((facts) => facts.links.outbound))].toSorted() } };
}
