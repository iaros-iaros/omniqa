import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { importFile, MAILBOX_FILE, type Mailbox, type MailService } from "@omniqa/core";
import { hostPatterns, linkedPatterns } from "@omniqa/web";

/** A letter as a test reads it: its subject, who sent it, to whom, and its two parts. */
export interface Letter {
  subject: string;
  from: string;
  to: string[];
  text: string;
  html: string;
}

/** The letters sent to an address, newest first: what a service's API holds, or what `.omniqa/mailbox.ts` returns. */
export type ReadLetters = (address: string) => Promise<Letter[]>;

/** `.omniqa/mailbox.ts`'s default export, the reader of a service OmniQA has none of: `export default { letters } satisfies MailboxReader`. */
export interface MailboxReader {
  /** The letters sent to `address`, newest first. `options` are the mailbox line's other keys, each variable read. */
  letters(address: string, options: Record<string, string>): Promise<{ subject: string; from?: string; to?: string[]; text?: string; html?: string }[]>;
}

/** What a step waits for: a subject, and what the letter must hold besides; `what` says it in the line of a letter that never came. */
export interface Wanted {
  subject?: RegExp;
  fits?: (letter: Letter) => boolean;
  what: string;
}

/** How long a step waits for a letter. A letter is queued before it is sent, and the wait is not the test's time. */
export const MAIL_WAIT = 120_000;

/** A fresh address of the mailbox: `{random}` becomes the time and six random characters, so no two tests share one. */
export const newAddress = (mailbox: Mailbox): string => mailbox.address.replace("{random}", `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8).padEnd(6, "x")}`);

/**
 * A request to a service's API: its answer where it is ok or its status is one of `answers`, else an error that says where
 * it went and, for a 401 or a 403, `refused`.
 */
async function ask(url: URL, init: RequestInit, refused: string, answers: number[] = []): Promise<Response> {
  const response = await fetch(url, init).catch((err: Error) => {
    throw new Error(`the mailbox at ${url.origin} does not answer: ${err.message}`);
  });
  if (!response.ok && !answers.includes(response.status)) throw new Error(`the mailbox answered HTTP ${response.status} to ${init.method ?? "GET"} ${url.pathname}${response.status === 401 || response.status === 403 ? `: ${refused}` : ""}`);
  return response;
}

/** `path` under an API's address, the address's own path kept (`https://mail.test/box` and `api/v1/search`). */
const under = (base: string, path: string): URL => new URL(path, base.endsWith("/") ? base : `${base}/`);

/** HTTP basic authentication with the line's user and password, where it has them. */
const basic = (o: Record<string, string>): Record<string, string> => (o.user === undefined ? {} : { authorization: `Basic ${Buffer.from(`${o.user}:${o.password ?? ""}`).toString("base64")}` });

const SIGN_IN = "its sign-in (mailbox.user and mailbox.password in .omniqa/product.yaml) was refused";

interface MailpitAddress {
  Address?: string;
}
interface MailpitMessage {
  Subject?: string;
  From?: MailpitAddress;
  To?: MailpitAddress[];
  Text?: string;
  HTML?: string;
}

/** Mailpit's API: a search by the address, then each letter not read before. */
function mailpit(o: Record<string, string>): ReadLetters {
  const read = new Map<string, Letter>();
  const get = async <T>(path: string): Promise<T> => (await (await ask(under(o.url as string, path), { headers: basic(o) }, SIGN_IN)).json()) as T;
  return async (address) => {
    const { messages } = await get<{ messages?: { ID: string }[] }>(`api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
    const letters: Letter[] = [];
    for (const { ID } of messages ?? []) {
      let letter = read.get(ID);
      if (letter === undefined) {
        const m = await get<MailpitMessage>(`api/v1/message/${encodeURIComponent(ID)}`);
        letter = { subject: m.Subject ?? "", from: m.From?.Address ?? "", to: (m.To ?? []).map((a) => a.Address ?? ""), text: m.Text ?? "", html: m.HTML ?? "" };
        read.set(ID, letter);
      }
      letters.push(letter);
    }
    return letters;
  };
}

// ponytail: a small MIME reader, for the letters a product sends: a message/rfc822 inside a letter is not opened, of several
// inline parts of a kind only the first is read, a multipart whose boundary is missing or broken gives no parts, RFC 2231
// parameters (charset*=utf-8''…) are not read, and 8bit text in a charset other than UTF-8 reaches it broken by MailHog's
// JSON (its /api/v1/messages/{id}/download keeps the bytes). A vendored MIME parser is the upgrade.

/** A message or one of its parts: its headers, each name in lower case, and its body. */
interface Entity {
  headers: Map<string, string>;
  body: string;
}

/** An entity as it is written: its headers unfolded, the first of a name kept, then its body with its lines joined by \n. */
function entity(raw: string): Entity {
  const lines = raw.split(/\r?\n/);
  const blank = lines.indexOf("");
  const end = blank === -1 ? lines.length : blank;
  const headers = new Map<string, string>();
  for (const line of lines.slice(0, end).join("\n").replace(/\n[ \t]+/g, " ").split("\n")) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).trim().toLowerCase();
    if (colon > 0 && !headers.has(name)) headers.set(name, line.slice(colon + 1).trim());
  }
  return { headers, body: lines.slice(end + 1).join("\n") };
}

/** A parameter of a header's value, a Content-Type's boundary or charset, without its quotes. */
function parameter(value: string, name: string): string | undefined {
  const [, quoted, bare] = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^\\s;]+))`, "i").exec(value) ?? [];
  return quoted ?? bare;
}

/** Bytes read as text in their charset, as UTF-8 where TextDecoder does not know it. */
function inCharset(bytes: Uint8Array, charset = "utf-8"): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Quoted-printable's bytes: its soft line breaks dropped and each =XX the byte it names, so a character of several bytes comes out whole; the rest as it is. */
const printable = (text: string): Buffer => Buffer.concat(text.replace(/=[ \t]*\r?\n/g, "").split(/=([0-9A-Fa-f]{2})/).map((piece, i) => (i % 2 === 1 ? Buffer.from([parseInt(piece, 16)]) : Buffer.from(piece))));

/** A header's text: each encoded word (=?UTF-8?B?…?=, =?UTF-8?Q?…?=) decoded, and the space between two of them dropped, as RFC 2047 says. */
const words = (value: string): string =>
  value.replace(/(\?=)\s+(?==\?)/g, "$1").replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (_, charset: string, how: string, text: string) => inCharset(how.toUpperCase() === "B" ? Buffer.from(text, "base64") : printable(text.replaceAll("_", " ")), charset.replace(/\*.*/, "")));

/** A part's text: its transfer encoding undone (7bit and 8bit are text already), its bytes read in its charset, its line breaks \n. */
function decoded({ headers, body }: Entity): string {
  const encoding = headers.get("content-transfer-encoding")?.toLowerCase();
  const charset = parameter(headers.get("content-type") ?? "", "charset");
  const text = encoding === "base64" ? inCharset(Buffer.from(body, "base64"), charset) : encoding === "quoted-printable" ? inCharset(printable(body), charset) : body;
  return text.replace(/\r\n?/g, "\n");
}

/** A multipart body's parts: the lines between its boundary lines, without what comes before the first or after the last. */
function parts(body: string, boundary: string): string[] {
  const found: string[][] = [];
  for (const line of body.split("\n")) {
    const mark = line.trimEnd();
    if (mark === `--${boundary}--`) break;
    if (mark === `--${boundary}`) found.push([]);
    else found.at(-1)?.push(line);
  }
  return found.map((lines) => lines.join("\n"));
}

/** An entity's first text/plain and first text/html that are not attachments, the parts of a multipart read in their order. */
function bodies(part: Entity, found: { text?: string; html?: string } = {}): { text?: string; html?: string } {
  const type = part.headers.get("content-type") ?? "text/plain";
  const kind = type.replace(/;[\s\S]*/, "").trim().toLowerCase();
  if (kind.startsWith("multipart/")) {
    const boundary = parameter(type, "boundary");
    for (const inner of boundary === undefined ? [] : parts(part.body, boundary)) bodies(entity(inner), found);
  } else if (!/^\s*attachment/i.test(part.headers.get("content-disposition") ?? "")) {
    if (kind === "text/plain") found.text ??= decoded(part);
    if (kind === "text/html") found.html ??= decoded(part);
  }
  return found;
}

/** A path of MailHog's SMTP envelope, an address in its two halves. */
interface MailhogPath {
  Mailbox?: string;
  Domain?: string;
}
/** A message as MailHog's search answers it: its envelope's paths, and in `Raw.Data` what it received, headers and body. */
interface MailhogMessage {
  From?: MailhogPath | null;
  To?: MailhogPath[] | null;
  Raw?: { Data?: string } | null;
}

/** A path's address: its mailbox at its domain. */
const pathAddress = (path: MailhogPath | null | undefined): string => [path?.Mailbox, path?.Domain].filter(Boolean).join("@");

/**
 * MailHog's API: its search for the letters to the address, newest first. The search also finds the address inside longer
 * ones, so a letter is the test's only where one of its recipients is the address itself, case aside. MailHog decodes
 * nothing of a letter, so each is read from what it received.
 * ponytail: the letters keep MailHog's order, newest first in its memory and MongoDB storage; its maildir storage answers in
 * the order of its files, no order of time, so a team that keeps its letters on disk would need them sorted by their Date.
 */
function mailhog(o: Record<string, string>): ReadLetters {
  return async (address) => {
    const search = under(o.url as string, `api/v2/search?kind=to&query=${encodeURIComponent(address)}&start=0&limit=50`);
    const { items } = (await (await ask(search, { headers: basic(o) }, SIGN_IN)).json()) as { items?: MailhogMessage[] | null };
    const letters: Letter[] = [];
    for (const m of items ?? []) {
      const message = entity(m.Raw?.Data ?? "");
      const paths = (m.To ?? []).map(pathAddress);
      const to = paths.length > 0 ? paths : (message.headers.get("to")?.match(/[^\s<>,;:"]+@[^\s<>,;:"]+/g) ?? []);
      if (!to.some((a) => a.toLowerCase() === address.toLowerCase())) continue;
      const from = message.headers.get("from") ?? "";
      const { text = "", html = "" } = bodies(message);
      letters.push({ subject: words(message.headers.get("subject") ?? ""), from: /<([^<>]+)>/.exec(from)?.[1] ?? (from || pathAddress(m.From)), to, text, html });
    }
    return letters;
  };
}

interface MailosaurAddress {
  email?: string;
}
interface MailosaurMessage {
  subject?: string;
  from?: MailosaurAddress[];
  to?: MailosaurAddress[];
  text?: { body?: string } | null;
  html?: { body?: string } | null;
}

/** Mailosaur's API: a search of the server for the letters sent to the address, which it answers newest first, then each letter not read before. */
function mailosaur(o: Record<string, string>): ReadLetters {
  const read = new Map<string, Letter>();
  // The API key is the user of HTTP basic authentication, and the password is empty.
  const headers = { accept: "application/json", authorization: `Basic ${Buffer.from(`${o.key}:`).toString("base64")}` };
  // It asks for `path` with a GET, or with a POST of `body` as JSON, and reads the JSON it answers.
  const json = async <T>(path: string, body?: unknown): Promise<T> => {
    const init: RequestInit = body === undefined ? { headers } : { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };
    return (await (await ask(under(o.url ?? "https://mailosaur.com/", path), init, "its key (mailbox.key in .omniqa/product.yaml) was refused")).json()) as T;
  };
  return async (address) => {
    const { items } = await json<{ items?: { id: string }[] }>(`api/messages/search?server=${encodeURIComponent(o.server)}&itemsPerPage=50`, { sentTo: address });
    const letters: Letter[] = [];
    for (const { id } of items ?? []) {
      let letter = read.get(id);
      if (letter === undefined) {
        const m = await json<MailosaurMessage>(`api/messages/${encodeURIComponent(id)}`);
        letter = { subject: m.subject ?? "", from: m.from?.[0]?.email ?? "", to: (m.to ?? []).map((a) => a.email ?? ""), text: m.text?.body ?? "", html: m.html?.body ?? "" };
        read.set(id, letter);
      }
      letters.push(letter);
    }
    return letters;
  };
}

interface MailtrapMessage {
  id: number;
  subject?: string;
  from_email?: string;
  to_email?: string;
  sent_at?: string;
  created_at?: string;
}

/** The addresses a Mailtrap letter was sent to: its to_email holds them with commas between. */
const mailtrapTo = (m: MailtrapMessage): string[] => (m.to_email ?? "").split(",").map((a) => a.trim()).filter((a) => a !== "");

/** A time of a Mailtrap letter as a number to order its letters by; a letter without one counts as the oldest. */
const mailtrapTime = (at: string | undefined): number => Date.parse(at ?? "") || 0;

/**
 * Mailtrap's API (Email Testing): the letters of the inbox its search finds, then each letter's parts not read before. The
 * search also finds the address in a subject, a name or a longer address, so only the letters sent to the address are kept,
 * and it promises no order, so they are put newest first. A letter's HTML is read as it was sent: body.html has its links rewritten.
 */
// ponytail: these are the paths of its API reference, never tried with a real token; where they answer 404, the fallback is
// its Node library's older /api/accounts/<account>/inboxes/<inbox>/messages, with an account key on the mailbox line.
function mailtrap(o: Record<string, string>): ReadLetters {
  const read = new Map<number, Letter>();
  // Each address's last answer is kept for a poll that the rate limit turns away.
  const answered = new Map<string, Letter[]>();
  const box = `api/sandboxes/${encodeURIComponent(o.inbox)}/messages`;
  const get = (path: string, answers: number[]): Promise<Response> =>
    ask(under(o.url ?? "https://mailtrap.io", path), { headers: { authorization: `Bearer ${o.token}` } }, "its token (mailbox.token in .omniqa/product.yaml) was refused", answers);
  // Mailtrap answers 409 for a part that the letter does not have.
  const part = async (id: number, name: string): Promise<string> => {
    const response = await get(`${box}/${id}/${name}`, [409]);
    return response.status === 409 ? "" : response.text();
  };
  return async (address) => {
    const list = await get(`${box}?search=${encodeURIComponent(address)}`, [429]);
    // ponytail: a 429 (the token's 150 requests in 10 s spent, which a run's tests share) answers what the last poll found, and
    // the wait asks again in 2 s; a 429 on a letter's part still fails the step. Wait for its Retry-After once runs meet the limit.
    if (list.status === 429) return answered.get(address) ?? [];
    const sent = ((await list.json()) as MailtrapMessage[]).filter((m) => mailtrapTo(m).some((a) => a.toLowerCase() === address.toLowerCase()));
    sent.sort((a, b) => mailtrapTime(b.sent_at) - mailtrapTime(a.sent_at) || mailtrapTime(b.created_at) - mailtrapTime(a.created_at) || b.id - a.id);
    const letters: Letter[] = [];
    for (const m of sent) {
      let letter = read.get(m.id);
      if (letter === undefined) {
        letter = { subject: m.subject ?? "", from: m.from_email ?? "", to: mailtrapTo(m), text: await part(m.id, "body.txt"), html: await part(m.id, "body.htmlsource") };
        read.set(m.id, letter);
      }
      letters.push(letter);
    }
    answered.set(address, letters);
    return letters;
  };
}

/** `.omniqa/mailbox.ts` as an error names it. */
const OWN_FILE = MAILBOX_FILE.replaceAll("\\", "/");

/** `.omniqa/mailbox.ts`'s default export, imported as its text is now. */
async function ownReader(cwd: string): Promise<MailboxReader> {
  const file = join(cwd, MAILBOX_FILE);
  const text = await readFile(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") throw new Error(`the mailbox's service is custom, and ${OWN_FILE} is missing: its default export is { letters(address, options) }, which returns the letters sent to address, newest first`);
    throw err;
  });
  let own: unknown;
  try {
    own = (await importFile(file, text)).default;
  } catch (err) {
    throw new Error(`${OWN_FILE}: ${(err as Error).message.split("\n")[0]}`, { cause: err });
  }
  if (typeof (own as Partial<MailboxReader> | null | undefined)?.letters !== "function") throw new Error(`${OWN_FILE} must export default { letters }: an async function of (address, options) that returns the letters sent to address, newest first`);
  return own as MailboxReader;
}

/** The letters `.omniqa/mailbox.ts` returns, as a test reads them; an error of its own is named by the file. */
function custom(cwd: string, options: Record<string, string>): ReadLetters {
  let own: Promise<MailboxReader> | undefined;
  return async (address) => {
    own ??= ownReader(cwd);
    const reader = await own;
    let held: unknown;
    try {
      held = await reader.letters(address, options);
    } catch (err) {
      throw new Error(`${OWN_FILE}: ${(err as Error).message}`, { cause: err });
    }
    if (!Array.isArray(held)) throw new Error(`${OWN_FILE}: letters returned ${held === null ? "null" : typeof held}, not a list of { subject, from, to, text, html }`);
    return held.map((l: Partial<Record<keyof Letter, unknown>>) => ({ subject: String(l.subject ?? ""), from: String(l.from ?? ""), to: [l.to ?? []].flat().map(String), text: String(l.text ?? ""), html: String(l.html ?? "") }));
  };
}

const SERVICES: Record<Exclude<MailService, "custom">, (o: Record<string, string>) => ReadLetters> = { mailpit, mailhog, mailosaur, mailtrap };

/** How the mailbox's letters are read: through its service's API, or by `.omniqa/mailbox.ts` in `cwd`, the project's folder. */
export const readerOf = (mailbox: Mailbox, cwd: string): ReadLetters => (mailbox.service === "custom" ? custom(cwd, mailbox.options) : SERVICES[mailbox.service](mailbox.options));

/**
 * The newest letter to `address` that `wanted` takes, asked for every 2 s until `timeout` ms have gone; none by then throws
 * with what the box holds, so a letter that was never sent reads apart from one the step did not know.
 */
export async function waitForLetter(read: ReadLetters, address: string, wanted: Wanted, timeout = MAIL_WAIT): Promise<Letter> {
  const until = Date.now() + timeout;
  for (;;) {
    const held = await read(address);
    const found = held.find((l) => (wanted.subject === undefined || wanted.subject.test(l.subject)) && (wanted.fits === undefined || wanted.fits(l)));
    if (found !== undefined) return found;
    if (Date.now() >= until) {
      const box = held.map((l) => `"${l.subject}" from ${l.from || "?"}`);
      throw new Error(`no letter to ${address} ${wanted.what} in ${timeout / 1000} s; the box holds ${box.length === 0 ? "none" : box.join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, Math.max(0, until - Date.now()))));
  }
}

const entities = (text: string): string => text.replace(/&nbsp;|&zwnj;|\u200c/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;/gi, "'");

/** What a letter shows: its HTML as text, as a mail client renders it (the text part is not always made again with it), else its text part. */
export function shownText(letter: Letter): string {
  if (letter.html === "") return letter.text;
  return entities(letter.html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

/** A letter's links, each with its caption (an image alone is one). */
function links(letter: Letter): { href: string; caption: string }[] {
  return [...letter.html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].map(([, attributes = "", inner = ""]) => ({
    href: entities(/href\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1] ?? ""),
    caption: entities(inner.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim(),
  }));
}

/** Whether the letter has a link captioned so. */
export const hasLink = (letter: Letter, caption: RegExp): boolean => links(letter).some((l) => caption.test(l.caption));

/** The one link whose caption `caption` names: every letter has an unsubscribe link besides, so none or several is an error, never a guess. */
export function linkOf(letter: Letter, caption: RegExp): string {
  const all = links(letter);
  const named = all.filter((l) => caption.test(l.caption));
  const captions = (list: typeof all): string => list.map((l) => l.caption || "(an image)").join(", ");
  if (named.length === 0) throw new Error(`the letter "${letter.subject}" has no link captioned ${caption}; its links: ${captions(all) || "none"}`);
  if (named.length > 1) throw new Error(`the letter "${letter.subject}" has ${named.length} links captioned ${caption} (${captions(named)}): the step names one`);
  return (named[0] as { href: string }).href;
}

/** The different 6-digit numbers a letter shows. */
// ponytail: six digits, the usual one-time code; a `code:` pattern in mailbox: once a product sends another.
export const codesOf = (letter: Letter): string[] => [...new Set(shownText(letter).match(/(?<!\d)\d{6}(?!\d)/g) ?? [])];

/** The one-time code: the one 6-digit number the letter shows. */
export function codeOf(letter: Letter): string {
  const codes = codesOf(letter);
  if (codes.length === 0) throw new Error(`the letter "${letter.subject}" shows no 6-digit code`);
  if (codes.length > 1) throw new Error(`the letter "${letter.subject}" shows ${codes.length} different 6-digit numbers (${codes.join(", ")}): which one is the code is not clear`);
  return codes[0] as string;
}

/** How long a letter's link has to reach the product once the page it leads to has loaded: a tracker's page hands the browser on by its script. */
const LINK_WAIT = 5_000;

/** A link carries what it was sent for (a one-time token): a failure names its host, never the address. */
const hostOf = (url: string): string => URL.parse(url)?.host || url.split(":")[0] || "nowhere";

/**
 * Opens a letter's link in the page, as a click on it in the letter does: the browser follows it through its trackers
 * (their redirects, and a page of theirs whose script hands it on), so a one-time link is spent once, by the page, and a
 * product that answers a browser alone is reached. The link must end on the product: its own hosts, or a host it links to
 * that `.omniqa/approved-hosts.yaml` says `tests: true` for. One that ends anywhere else, or does not open, fails the
 * step, and the page is put back where it was.
 * ponytail: a tracker on the product's own domain that hands on by script counts as arrived at once; wait for the address to stand still if a product has one.
 */
async function follow(page: MailPage, link: string, environmentUrl: string, linkedHosts: string[]): Promise<void> {
  if (!/^https?:$/.test(URL.parse(link)?.protocol ?? "")) throw new Error(`the letter's link is no web address: ${link}`);
  const own = [...hostPatterns(environmentUrl), ...linkedPatterns(linkedHosts)].map((pattern) => new RegExp(pattern));
  const arrived = (): boolean => {
    const at = URL.parse(page.url());
    return at !== null && own.some((host) => host.test(`${at.hostname}:${at.port || (at.protocol === "https:" ? "443" : "80")}`));
  };
  const from = page.url();
  const unopened = await page.goto(link).then(() => undefined, (err: Error) => (err.message.split("\n")[0] ?? "").replace(/\bhttps?:\/\/\S+/g, hostOf));
  if (unopened === undefined) {
    for (const deadline = Date.now() + LINK_WAIT; !arrived() && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 100));
    if (arrived()) return;
  }
  const led = hostOf(page.url());
  await page.goto(from).catch(() => undefined);
  if (unopened !== undefined) throw new Error(`the letter's link did not open (${hostOf(link)}): ${unopened}`);
  throw new Error(`the letter's link leads to ${led}, off the product (${[new URL(environmentUrl).hostname, ...linkedHosts].join(", ")}); a host the product links to is opened where .omniqa/approved-hosts.yaml says tests: true for it`);
}

/** A subject or a caption as a step names it: its words, case aside (the writer's `/…/i`). */
export const pattern = (text: string): RegExp => new RegExp(text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"), "i");

/** What a mail step does to a page: a test's page, or the writer's session's. */
export interface MailPage {
  goto(url: string): Promise<unknown>;
  /** Where the page is now. */
  url(): string;
  fillEmail(address: string): Promise<void>;
  fillCode(code: string): Promise<void>;
}

/**
 * A test's letters. Each step waits for its letter, up to two minutes that are not the test's time, and reads the newest
 * that fits: a subject is matched as written, a caption, a text or a code as the letter shows it. Each resolves to what it did.
 */
export interface Mail {
  /** The test's address: the one its signUp signed up with, else one made for it from mailbox.address. */
  address(): string;
  /** Types the test's address into the page's email field. */
  fill(): Promise<string>;
  /** Opens, in the page, the link captioned `link` of the letter whose subject matches `subject` (where its subject is not known: of the newest letter with such a link): the page follows it through its trackers, and it must end on the product. */
  open(subject: RegExp | undefined, link: RegExp): Promise<string>;
  /** Checks that a letter whose subject matches came, and that it says each text (case aside). */
  expect(subject: RegExp, ...texts: string[]): Promise<string>;
  /** Types the 6-digit code of the letter whose subject matches (where its subject is not known: of the newest letter with a code) into the page's field for it, then presses Enter. */
  code(subject?: RegExp): Promise<string>;
}

export interface MailOptions {
  /** The product's mailbox; throws where there is none, saying what to add. */
  mailbox(): Mailbox;
  /** The project's folder, where a custom mailbox's `.omniqa/mailbox.ts` is. */
  cwd: string;
  /** The environment's url: a letter's link must end on the product's hosts. */
  url(): string;
  /** The hosts the product links to that its owner switched on for tests (`.omniqa/approved-hosts.yaml`): a letter's link may end there too. */
  linkedHosts?: string[];
  page(): Promise<MailPage>;
  /** The address, where it was made before the steps. */
  address?: string;
  /** Runs a wait for a letter: a test lifts its deadline around it. */
  waiting?: <T>(work: () => Promise<T>) => Promise<T>;
}

/** A mail step's error, named by its step: `omniqa: mail.open: the letter "…" has no link captioned /…/`. */
async function failing<T>(step: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw new Error(`omniqa: mail.${step}: ${(err as Error).message.replace(/^omniqa: /, "")}`, { cause: err });
  }
}

/** What a letter says, cut for a line. */
function said(letter: Letter): string {
  const text = shownText(letter);
  return text.length <= 500 ? text : `${text.slice(0, 500)}…`;
}

/** The mail steps on an address of the mailbox: the test fixture's, and the writer's session's. */
export function createMail(o: MailOptions): Mail {
  let address = o.address;
  // One reader for the test: what it read once, it does not ask for again.
  let read: ReadLetters | undefined;
  const waiting = o.waiting ?? (<T>(work: () => Promise<T>): Promise<T> => work());
  const letter = (subject: RegExp | undefined, fits: (l: Letter) => boolean, without: string): Promise<Letter> => {
    const reader = (read ??= readerOf(o.mailbox(), o.cwd));
    return waiting(() => waitForLetter(reader, mail.address(), subject === undefined ? { fits, what: without } : { subject, what: `whose subject matches ${subject}` }));
  };
  const mail: Mail = {
    address: () => (address ??= newAddress(o.mailbox())),
    fill: () =>
      failing("fill", async () => {
        await (await o.page()).fillEmail(mail.address());
        return `typed ${mail.address()} into the email field`;
      }),
    open: (subject, link) =>
      failing("open", async () => {
        const found = await letter(subject, (l) => hasLink(l, link), `with a link captioned ${link}`);
        await follow(await o.page(), linkOf(found, link), o.url(), o.linkedHosts ?? []);
        return `opened the link captioned ${link} of the letter "${found.subject}"`;
      }),
    expect: (subject, ...texts) =>
      failing("expect", async () => {
        const found = await letter(subject, () => true, "");
        const shown = shownText(found).toLowerCase();
        const missing = texts.find((text) => !shown.includes(text.toLowerCase()));
        if (missing !== undefined) throw new Error(`the letter "${found.subject}" to ${mail.address()} does not say "${missing}"; it says: ${said(found)}`);
        return `the letter "${found.subject}" to ${mail.address()} came${texts.length === 0 ? `: ${said(found)}` : ` and says ${texts.map((t) => `"${t}"`).join(", ")}`}`;
      }),
    code: (subject) =>
      failing("code", async () => {
        const found = await letter(subject, (l) => codesOf(l).length > 0, "with a 6-digit code");
        await (await o.page()).fillCode(codeOf(found));
        return `typed the code of the letter "${found.subject}"`;
      }),
  };
  return mail;
}
