import type { Mailbox } from "@omniqa/core";

/** A letter as a test reads it: who sent it, to whom, and its two parts. */
export interface Letter {
  id: string;
  subject: string;
  from: string;
  to: string[];
  text: string;
  html: string;
}

/** What a step waits for: a subject, and what the letter must hold besides; `what` says it in the line of a letter that never came. */
export interface Wanted {
  subject?: RegExp;
  fits?: (letter: Letter) => boolean;
  what: string;
}

/** How long a step waits for a letter. A letter is queued before it is sent, and the wait is not the test's time. */
export const MAIL_WAIT = 120_000;

interface Address {
  Name?: string;
  Address?: string;
}
interface Summary {
  ID: string;
  Subject?: string;
  From?: Address;
}
interface Message extends Summary {
  To?: Address[];
  Text?: string;
  HTML?: string;
}

/** A fresh address of the mailbox: `{random}` becomes the time and six random characters, so no two tests share one. */
export const newAddress = (mailbox: Mailbox): string => mailbox.address.replace("{random}", `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8).padEnd(6, "x")}`);

/** Mailpit's API: a GET with the mailbox's sign-in. */
async function ask<T>(mailbox: Mailbox, path: string): Promise<T> {
  const url = new URL(path, mailbox.url.endsWith("/") ? mailbox.url : `${mailbox.url}/`);
  const headers: Record<string, string> = mailbox.user === undefined ? {} : { authorization: `Basic ${Buffer.from(`${mailbox.user}:${mailbox.password ?? ""}`).toString("base64")}` };
  const response = await fetch(url, { headers }).catch((err: Error) => {
    throw new Error(`the mailbox at ${mailbox.url} does not answer: ${err.message}`);
  });
  if (!response.ok) throw new Error(`the mailbox answered HTTP ${response.status} to GET ${url.pathname}${response.status === 401 || response.status === 403 ? ": its sign-in (mailbox.user and mailbox.password in .omniqa/product.yaml) was refused" : ""}`);
  return (await response.json()) as T;
}

/**
 * The newest letter to `address` that `wanted` takes, asked for every 2 s until `timeout` ms have gone; none by then throws
 * with what the box holds, so a letter that was never sent reads apart from one the step did not know.
 */
export async function waitForLetter(mailbox: Mailbox, address: string, wanted: Wanted, timeout = MAIL_WAIT): Promise<Letter> {
  const until = Date.now() + timeout;
  for (;;) {
    const { messages } = await ask<{ messages?: Summary[] }>(mailbox, `api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
    const held = messages ?? [];
    for (const summary of held) {
      if (wanted.subject !== undefined && !wanted.subject.test(summary.Subject ?? "")) continue;
      const m = await ask<Message>(mailbox, `api/v1/message/${encodeURIComponent(summary.ID)}`);
      const letter: Letter = { id: m.ID, subject: m.Subject ?? "", from: m.From?.Address ?? "", to: (m.To ?? []).map((a) => a.Address ?? ""), text: m.Text ?? "", html: m.HTML ?? "" };
      if (wanted.fits === undefined || wanted.fits(letter)) return letter;
    }
    if (Date.now() >= until) {
      const box = held.map((s) => `"${s.Subject ?? ""}" from ${s.From?.Address ?? "?"}`);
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

/**
 * Where a letter's link lands on the product. A link goes through trackers first: each is asked with a plain request, no
 * cookies, for where it redirects, up to six hops, and the first url on the environment's host is returned unasked, so a
 * one-time link is spent by the page that opens it. A link that ends anywhere else is refused: the page stays on the product.
 */
export async function landing(link: string, environmentUrl: string): Promise<string> {
  const host = new URL(environmentUrl).host;
  let current = URL.parse(link);
  if (current === null || !/^https?:$/.test(current.protocol)) throw new Error(`the letter's link is no web address: ${link}`);
  for (let hop = 0; hop <= 6; hop++) {
    if (current.host === host) return current.href;
    if (hop === 6) break;
    const response = await fetch(current, { redirect: "manual" });
    const location = response.headers.get("location");
    if (location === null) throw new Error(`the letter's link leads to ${current.href}, off the product (${host})`);
    current = new URL(location, current);
  }
  throw new Error(`the letter's link still redirects after 6 hops: ${link}`);
}
