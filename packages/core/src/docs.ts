import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { EXCLUDED_DIRS, repoDirsOf, staysInside } from "./ingest.ts";

const exec = promisify(execFile);

export type DocKind = "md" | "html" | "txt";

export interface DocFile {
  /** Relative to the source directory, the file name, or the url. */
  file: string;
  /** `# Title`, `## Section`, … in document order. */
  headings: string[];
  /** Why the file was not read. */
  note?: string;
}

export interface DocHeadings {
  source: string;
  /** The knowledge file name: `docs/<name>.md`. */
  name: string;
  files: DocFile[];
}

const KINDS: Record<string, DocKind | "pdf"> = { md: "md", markdown: "md", html: "html", htm: "html", txt: "txt", text: "txt", pdf: "pdf" };
/** files: documents per directory source; urlPages: the url itself plus its same-origin links one level deep; bytes: per document. */
export const DOC_CAPS = { files: 200, urlPages: 20, bytes: 2_000_000 };
const MAX_FILES = DOC_CAPS.files;
/** PDFs are read through pdftotext when it is installed, otherwise reported as unsupported. */
export const PDF_NOTE = "needs pdftotext (poppler) to read PDFs";

const isUrl = (s: string): boolean => /^https?:\/\//.test(s);
const entities = (s: string): string => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)));
const decode = (html: string): string => entities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

const DROPPED = /<(script|style|nav|header|footer|aside|noscript|svg|template|head)\b[\s\S]*?<\/\1\s*>/gi;

/** HTML as markdown-ish text: scripts, styles and page chrome dropped, headings as `#` lines, list items as `- `, block ends as paragraph breaks, entities decoded. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(DROPPED, "")
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, "")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_, n: string, inner: string) => `\n\n${"#".repeat(Number(n))} ${decode(inner)}\n\n`)
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<\/li\s*>|<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|blockquote|ul|ol|table|section|article|pre|dd|dt)\s*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");
  return entities(text).split("\n").map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** `# x` → `## x` outside code fences; deeper headings are kept, so the FTS index chunks a document by its H1s and H2s. */
export function demoteHeadings(markdown: string): string {
  let fenced = false;
  return markdown.split("\n").map((line) => {
    if (line.startsWith("```")) fenced = !fenced;
    return !fenced && line.startsWith("# ") ? `#${line}` : line;
  }).join("\n");
}

/** Markdown `#` lines outside code fences; HTML `<title>` and `<h1>`…`<h6>`; text: the first line, then lines underlined with `===` or `---`. */
export function headingsOf(text: string, kind: DocKind): string[] {
  const out: string[] = [];
  if (kind === "md") {
    let fenced = false;
    for (const line of text.split("\n")) {
      if (line.startsWith("```")) {
        fenced = !fenced;
        continue;
      }
      const m = fenced ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (m !== null) out.push(`${m[1]} ${m[2]}`);
    }
    return out;
  }
  if (kind === "html") {
    const title = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1] ?? "");
    if (title !== "") out.push(`# ${title}`);
    for (const m of text.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi)) {
      const heading = decode(m[2] as string);
      if (heading !== "") out.push(`${"#".repeat(Number(m[1]))} ${heading}`);
    }
    return out;
  }
  const lines = text.split("\n");
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first < 0) return [];
  out.push(`# ${(lines[first] as string).trim()}`);
  for (let i = first + 1; i < lines.length - 1; i++) {
    const line = (lines[i] as string).trim();
    const under = (lines[i + 1] as string).trim();
    if (line === "" || under.length < 3) continue;
    if (/^=+$/.test(under)) out.push(`# ${line}`);
    else if (/^-+$/.test(under)) out.push(`## ${line}`);
  }
  return out;
}

/** `https://docs.example.com/guide/` → `docs.example.com__guide`; `/x/handbook/` → `handbook`; `notes.md` → `notes`. */
export function docName(source: string): string {
  let name: string;
  if (isUrl(source)) {
    const u = new URL(source);
    const path = u.pathname.split("/").filter((p) => p !== "").join("__");
    name = `${u.hostname}${u.port === "" ? "" : `_${u.port}`}${path === "" ? "" : `__${path}`}`;
  } else {
    const base = basename(source.replace(/[/\\]+$/, ""));
    name = KINDS[extname(base).slice(1).toLowerCase()] === undefined ? base : base.slice(0, -extname(base).length);
  }
  return name.toLowerCase().replace(/[^a-z0-9._-]+/g, "_") || "docs";
}

async function pdfText(file: string): Promise<string | undefined> {
  try {
    return (await exec("pdftotext", ["-layout", file, "-"], { maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch {
    return undefined;
  }
}

async function walk(root: string, rel: string, out: string[]): Promise<void> {
  const entries = (await readdir(join(root, rel), { withFileTypes: true })).toSorted((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    if (out.length >= MAX_FILES) return;
    const path = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) {
      if (!EXCLUDED_DIRS.has(e.name) && !e.name.startsWith(".")) await walk(root, path, out);
    } else if (e.isFile() && KINDS[extname(e.name).slice(1).toLowerCase()] !== undefined) {
      out.push(path);
    }
  }
}

/** A page as a browser shows it once its scripts ran: where it ended up, its title, its HTML and the status it answered. */
export interface RenderedPage {
  url: string;
  title: string;
  html: string;
  status?: number;
}

export interface DocOptions {
  fetch?: typeof fetch;
  /** Opens a url in a browser. A page with little text is read again through it (an app draws its text with its scripts), and a sign-in it sends its visitor to is seen. Without it, a page is read as fetched. */
  render?: (url: string) => Promise<RenderedPage>;
  /** The text of a PDF, or undefined when it cannot be read. Default: `pdftotext -layout <file> -`. */
  pdftotext?: (file: string) => Promise<string | undefined>;
  /** The documents of a directory source to read, relative to it, instead of every document found by walking it (a repository's own README.md and docs/). */
  files?: string[];
}

export interface DocSourceSpec {
  /** A local path, resolved, or a url: what ingestDocs reads. */
  source: string;
  /** A repository's own documents, relative to it. */
  files?: string[];
  /** The entry as product.yaml names it, or `<repo>: README.md, docs/ (n files)`: what read_product lists. */
  label: string;
}

const README = /^readme\.(md|markdown)$/i;
const MARKDOWN = /\.(md|markdown)$/i;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The documentation a repository carries by itself: its top-level README.md and the markdown under docs/ (DOC_CAPS.files at most), relative to dir. */
export async function repoDocFiles(dir: string): Promise<string[]> {
  // A README, or the docs folder itself, that is a link out of the repository is not its documentation (the walk follows no link below).
  const readme: string[] = [];
  for (const name of (await readdir(dir).catch(() => [])).filter((n) => README.test(n)).toSorted()) if (await staysInside(dir, name)) readme.push(name);
  const docs: string[] = [];
  if (await staysInside(dir, "docs")) await walk(dir, "docs", docs).catch(() => undefined);
  return [...readme.slice(0, 1), ...docs.filter((f) => MARKDOWN.test(f))].slice(0, MAX_FILES);
}

/** The README.md and docs/ markdown of each mapped repository, read without a docs: entry; a file a local docs: entry names or contains is that entry's and left out, so nothing is read twice. */
export async function repoDocSources(cwd: string, product: { repos?: string[]; docs?: string[] }): Promise<DocSourceSpec[]> {
  const entries = (product.docs ?? []).filter((d) => !isUrl(d)).map((d) => resolve(cwd, d));
  const covered = (file: string) => entries.some((e) => file === e || file.startsWith(e + sep));
  const out: DocSourceSpec[] = [];
  for (const dir of Object.values(repoDirsOf(cwd, product))) {
    const files = (await repoDocFiles(dir)).filter((f) => !covered(join(dir, f)));
    if (files.length === 0) continue;
    const under = files.filter((f) => f.startsWith("docs/")).length;
    out.push({ source: dir, files, label: `${docName(dir)}: ${[...files.filter((f) => !f.startsWith("docs/")), ...(under === 0 ? [] : [`docs/ (${plural(under, "file")})`])].join(", ")}` });
  }
  return out;
}

/** Every documentation source of a product in reading order: the docs: entries (local ones resolved against cwd), then what each mapped repository carries by itself (repoDocSources). */
export async function docSources(cwd: string, product: { repos?: string[]; docs?: string[] }): Promise<DocSourceSpec[]> {
  return [...(product.docs ?? []).map((d) => ({ source: isUrl(d) ? d : resolve(cwd, d), label: d })), ...(await repoDocSources(cwd, product))];
}

/** The headings of a documentation source: a directory (markdown, HTML, text and PDF files, 200 at most), one file, or a url. */
export async function readDocHeadings(source: string, o: DocOptions = {}): Promise<DocHeadings> {
  const name = docName(source);
  if (isUrl(source)) {
    const response = await (o.fetch ?? globalThis.fetch)(source);
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${source}`);
    const type = response.headers.get("content-type") ?? "";
    const kind: DocKind = type.includes("html") ? "html" : type.includes("markdown") || /\.(md|markdown)$/i.test(new URL(source).pathname) ? "md" : "txt";
    return { source, name, files: [{ file: source, headings: headingsOf(await response.text(), kind) }] };
  }
  const root = resolve(source);
  const info = await stat(root).catch(() => undefined);
  if (info === undefined) throw new Error(`${source} not found`);
  const files: string[] = [];
  if (o.files !== undefined) files.push(...o.files);
  else if (info.isDirectory()) await walk(root, "", files);
  else files.push(basename(root));
  const base = info.isDirectory() ? root : resolve(root, "..");
  const pdftotext = o.pdftotext ?? pdfText;
  const out: DocFile[] = [];
  for (const file of files) {
    const kind = KINDS[extname(file).slice(1).toLowerCase()] ?? "txt";
    if (kind === "pdf") {
      const text = await pdftotext(join(base, file));
      out.push(text === undefined ? { file, headings: [], note: PDF_NOTE } : { file, headings: headingsOf(text, "txt") });
    } else {
      out.push({ file, headings: headingsOf(await readFile(join(base, file), "utf8"), kind) });
    }
  }
  return { source, name, files: out.map((f) => ({ ...f, file: f.file.split(sep).join("/") })) };
}

/** `.omniqa/knowledge/docs/<name>.md`: one H2 per file so the index chunks it per file; headings as nested bullets. */
export function renderDocHeadings(d: DocHeadings, now: Date): string {
  const lines = [`# Docs: ${d.name}`, "", `Headings of ${d.source}, read on ${now.toISOString().slice(0, 10)} (headings only).`];
  for (const f of d.files) {
    lines.push("", `## ${f.file}`, "");
    if (f.note !== undefined) lines.push(`- ${f.note}`);
    else if (f.headings.length === 0) lines.push("- (no headings)");
    for (const h of f.headings) {
      const level = /^#+/.exec(h)?.[0].length ?? 1;
      lines.push(`${"  ".repeat(level - 1)}- ${h.replace(/^#+\s*/, "")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export interface DocText {
  /** Relative to the source directory, the file name, or the page url. */
  file: string;
  kind: DocKind | "pdf";
  title: string;
  /** Markdown: the original H1s demoted to H2 (the title's own heading dropped), HTML and text converted. */
  body: string;
  headings: string[];
  /** Of the raw bytes or response text: the incremental key. */
  sha256: string;
  note?: string;
}

export interface DocSource {
  source: string;
  name: string;
  files: DocText[];
  /** Why a url source was not read at all: `opens a sign-in page`, `shows no text`. */
  unread?: string;
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** Setext underlines to atx headings (`=` → H1, `-` → H2) for plain text. */
function textToMarkdown(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).trim();
    const under = (lines[i + 1] ?? "").trim();
    if (line !== "" && under.length >= 1 && /^=+$/.test(under)) {
      out.push(`# ${line}`);
      i++;
    } else if (line !== "" && under.length >= 3 && /^-+$/.test(under)) {
      out.push(`## ${line}`);
      i++;
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

/** The block OmniQA writes into a project README (readme.ts): its own output, never its knowledge. */
const OMNIQA_BLOCK = /<!-- omniqa:begin[^\n]*-->\n[\s\S]*?<!-- omniqa:end -->\n?/g;

/** Title from the first H1 (or the HTML title), body without that heading, H1s demoted. */
function docText(file: string, kind: DocKind | "pdf", raw: string | Buffer, source: string | undefined, htmlTitle?: string): DocText {
  const fallback = basename(file.replace(/[/\\]+$/, "")).replace(/\.[^.]+$/, "") || "home";
  if (source === undefined) return { file, kind, title: fallback, body: "", headings: [], sha256: sha256(raw), note: PDF_NOTE };
  const text = kind === "md" ? source.replace(OMNIQA_BLOCK, "") : source;
  const headings = headingsOf(text, kind === "html" ? "html" : kind === "md" ? "md" : "txt");
  const markdown = kind === "md" ? text : kind === "html" ? htmlToText(text) : textToMarkdown(text);
  const first = /^# (.+?)\s*#*\s*$/m.exec(markdown);
  const title = htmlTitle ?? first?.[1] ?? fallback;
  const withoutTitle = first !== null && first[1] === title ? markdown.replace(first[0], "") : markdown;
  const body = demoteHeadings(withoutTitle).replace(/\n{3,}/g, "\n\n").trim();
  return { file, kind, title, body, headings, sha256: sha256(raw) };
}

const htmlTitle = (html: string): string | undefined => {
  const t = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "");
  return t === "" ? undefined : t;
};

const kindOf = (type: string, url: string): DocKind => (type.includes("html") ? "html" : type.includes("markdown") || /\.(md|markdown)$/i.test(new URL(url).pathname) ? "md" : "txt");

/** Fewer characters of text than this, and a page is read again through a browser where one is given: its scripts may draw the rest. */
// ponytail: a fixed threshold; a static page this short is drawn once more for nothing, which costs a page load.
const MIN_TEXT = 200;
const PASSWORD_FIELD = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;
const SIGN_IN_HOST = /^(login|signin|sso|auth|accounts|id|idp)\./i;
const SIGN_IN_ROUTE = /(^|[/#!?&=._-])(log[-_]?in|sign[-_]?in|sso|auth|oauth2?|saml)([/#?&=._-]|$)/i;
const SIGN_IN = "opens a sign-in page";

/**
 * Whether the page a documentation url led to asks its visitor to sign in instead of showing the document: an HTTP sign-in, a
 * password field, or a redirect to a sign-in route (`/login`, `#/login`, `/users/sign_in`, `/sso/…`) or an identity provider's
 * host (`accounts.…`, `login.…`). A page that only talks about signing in, at the url asked, is a page.
 * ponytail: a sign-in drawn at the url asked without a password field (a lone "Sign in with Google" button) is not seen.
 */
export function isSignInPage(asked: string, page: RenderedPage): boolean {
  if (page.status === 401 || PASSWORD_FIELD.test(page.html)) return true;
  const from = URL.parse(asked);
  const to = URL.parse(page.url);
  if (from === null || to === null || `${to.origin}${to.pathname}${to.hash}` === `${from.origin}${from.pathname}${from.hash}`) return false;
  return SIGN_IN_HOST.test(to.hostname) || SIGN_IN_ROUTE.test(`${to.pathname}${to.hash}`);
}

/** One page of a url source: the document and its same-origin links, or why it was not read (`unread`), or the status it failed with (`failed`). A fetch that throws throws. */
interface PageRead {
  doc?: DocText;
  links: string[];
  unread?: string;
  failed?: string;
}

/**
 * Read one documentation page: fetched, and where that gives little text or an error, drawn by `render` (a browser) and read
 * so, keyed by its text since a drawn page's markup changes from one load to the next. A sign-in page, or a page that shows
 * no text either way, is not read.
 */
async function readPage(url: string, fetchImpl: typeof fetch, render: DocOptions["render"]): Promise<PageRead> {
  const response = await fetchImpl(url);
  const raw = (await response.text()).slice(0, DOC_CAPS.bytes);
  const kind = kindOf(response.headers.get("content-type") ?? "", url);
  const fetched: RenderedPage = { url: response.url || url, title: htmlTitle(raw) ?? "", html: kind === "html" ? raw : "", status: response.status };
  if (isSignInPage(url, fetched)) return { links: [], unread: SIGN_IN };
  if (kind !== "html") return response.ok ? { doc: docText(url, kind, raw, raw), links: [] } : { links: [], failed: `HTTP ${response.status}` };
  const text = htmlToText(raw);
  let drawn: RenderedPage | undefined;
  let browserless: string | undefined;
  if (render !== undefined && (!response.ok || text.length < MIN_TEXT)) {
    const seen = await render(url).catch((err: Error) => err);
    if (seen instanceof Error) browserless = seen.message.split("\n")[0];
    else if (isSignInPage(url, seen)) return { links: [], unread: SIGN_IN };
    else if ((seen.status === undefined || seen.status < 400) && htmlToText(seen.html).length > (response.ok ? text.length : -1)) drawn = seen;
  }
  if (drawn !== undefined) {
    const drawnText = htmlToText(drawn.html);
    return { doc: docText(url, "html", drawnText, drawn.html, drawn.title === "" ? undefined : drawn.title), links: pageLinks(drawn.html, drawn.url) };
  }
  if (!response.ok) return { links: [], failed: `HTTP ${response.status}` };
  if (text === "") return { links: [], unread: browserless === undefined ? "shows no text" : `shows no text, and the browser could not draw it: ${browserless}` };
  return { doc: docText(url, "html", raw, raw, htmlTitle(raw)), links: pageLinks(raw, url) };
}

/** Fetch one page as a DocText; a failed fetch, a sign-in page or one without text is a note, not an error, so one dead link does not sink the source. */
async function fetchDoc(url: string, fetchImpl: typeof fetch, render: DocOptions["render"]): Promise<DocText> {
  const noted = (note: string): DocText => ({ file: url, kind: "txt", title: basename(new URL(url).pathname) || "home", body: "", headings: [], sha256: sha256(""), note });
  try {
    const page = await readPage(url, fetchImpl, render);
    return page.doc ?? noted(page.unread ?? page.failed ?? "not read");
  } catch (err) {
    return noted((err as Error).message.split("\n")[0] ?? "fetch failed");
  }
}

/** Why OmniQA cannot read the documentation page at `url`, from the page alone (its links are not followed), or undefined when it can. */
export async function docLinkProblem(url: string, o: Pick<DocOptions, "fetch" | "render"> = {}): Promise<string | undefined> {
  try {
    const page = await readPage(url, o.fetch ?? globalThis.fetch, o.render);
    return page.unread ?? (page.failed === undefined ? undefined : `answered ${page.failed}`);
  } catch (err) {
    return `could not be opened (${(err as Error).message.split("\n")[0]})`;
  }
}

/** Same-origin links of a page, hash and query dropped, in document order, deduped. */
function pageLinks(html: string, base: string): string[] {
  const origin = new URL(base).origin;
  const out: string[] = [];
  for (const m of html.matchAll(/<a\b[^>]*\bhref=["']([^"'#]+)[^"']*["']/gi)) {
    try {
      const u = new URL(m[1] as string, base);
      if (u.origin !== origin) continue;
      u.hash = "";
      u.search = "";
      if (u.href !== base && !out.includes(u.href)) out.push(u.href);
    } catch {
      // mailto:, javascript: and friends
    }
  }
  return out;
}

/** The documents of a source with their bodies: a directory (DOC_CAPS.files), one file, or a url plus its same-origin links one level deep (DOC_CAPS.urlPages in all). */
export async function readDocs(source: string, o: DocOptions = {}): Promise<DocSource> {
  const name = docName(source);
  if (isUrl(source)) {
    const fetchImpl = o.fetch ?? globalThis.fetch;
    const first = await readPage(source, fetchImpl, o.render);
    if (first.failed !== undefined) throw new Error(`${first.failed} from ${source}`);
    if (first.doc === undefined) return { source, name, files: [], unread: first.unread ?? "not read" };
    const files = [first.doc];
    // ponytail: one level deep from the given page; a docs site with an index of indexes needs the pages listed one by one. A drawn app's links by hash (#/…) are not followed.
    for (const link of first.links.filter((l) => l !== source).slice(0, DOC_CAPS.urlPages - 1)) files.push(await fetchDoc(link, fetchImpl, o.render));
    return { source, name, files };
  }
  const root = resolve(source);
  const info = await stat(root).catch(() => undefined);
  if (info === undefined) throw new Error(`${source} not found`);
  const files: string[] = [];
  if (o.files !== undefined) files.push(...o.files);
  else if (info.isDirectory()) await walk(root, "", files);
  else files.push(basename(root));
  const base = info.isDirectory() ? root : resolve(root, "..");
  const pdftotext = o.pdftotext ?? pdfText;
  const out: DocText[] = [];
  for (const file of files) {
    const kind = KINDS[extname(file).slice(1).toLowerCase()] ?? "txt";
    const rel = file.split(sep).join("/");
    const raw = await readFile(join(base, file));
    if (kind === "pdf") {
      const text = await pdftotext(join(base, file));
      out.push(docText(rel, "pdf", raw, text));
    } else {
      const text = raw.subarray(0, DOC_CAPS.bytes).toString("utf8");
      out.push(docText(rel, kind, raw, text, kind === "html" ? htmlTitle(text) : undefined));
    }
  }
  return { source, name, files: out };
}

/** `guide/intro.md` → `guide__intro.md`; a url path `/guide/install` → `guide__install.md`; the source itself → `home.md`. */
export function docFileName(file: string): string {
  const stem = file.replace(/^\/+|\/+$/g, "").replace(/\.(md|markdown|html?|txt|text|pdf)$/i, "");
  const slug = stem.replace(/\//g, "__").toLowerCase().replace(/[^a-z0-9._-]+/g, "_").slice(0, 80);
  return `${slug || "home"}.md`;
}

/** One knowledge file per document: the title, the stamp, where it came from and when, the body. */
export function renderDoc(d: DocText, source: string, fetchedAt: string, stamp: string): string {
  const lines = [`# ${d.title}`, stamp, "", `- source: ${source}`, `- file: ${d.file}`, `- fetched: ${fetchedAt}`, `- sha256: ${d.sha256}`];
  if (d.note !== undefined) lines.push(`- note: ${d.note}`);
  if (d.body !== "") lines.push("", d.body);
  return `${lines.join("\n")}\n`;
}

export interface IngestDocsOptions extends DocOptions {
  source: string;
  knowledgeDir: string;
  /** The knowledge stamp every written file carries. */
  stamp: string;
  now?: () => Date;
}

export interface IngestDocsResult {
  name: string;
  /** `<knowledgeDir>/docs/<name>` */
  dir: string;
  files: number;
  written: number;
  unchanged: number;
  /** Documents that could not be read in full (PDFs without pdftotext, dead links). */
  notes: string[];
  /** Why a url source was not read at all (`opens a sign-in page`, `shows no text`): nothing was written for it. */
  unread?: string;
}

/** Write `docs/<name>/<file>.md` per document; a file whose recorded sha256 equals the document's is left as it is, fetch time included. */
export async function ingestDocs(o: IngestDocsOptions): Promise<IngestDocsResult> {
  const now = o.now ?? (() => new Date());
  const d = await readDocs(o.source, o);
  const dir = join(o.knowledgeDir, "docs", d.name);
  if (d.unread !== undefined) return { name: d.name, dir, files: 0, written: 0, unchanged: 0, notes: [], unread: d.unread };
  await mkdir(dir, { recursive: true });
  const remote = isUrl(o.source);
  let written = 0;
  let unchanged = 0;
  const notes: string[] = [];
  for (const f of d.files) {
    if (f.note !== undefined) notes.push(`${f.file}: ${f.note}`);
    // ponytail: two documents whose names differ only in extension or case share one file; last writer wins.
    const target = join(dir, docFileName(remote ? (f.file === o.source ? "" : new URL(f.file).pathname) : f.file));
    const existing = await readFile(target, "utf8").catch(() => "");
    if (/^- sha256: ([0-9a-f]{64})$/m.exec(existing)?.[1] === f.sha256) {
      unchanged++;
      continue;
    }
    await writeFile(target, renderDoc(f, o.source, now().toISOString(), o.stamp));
    written++;
  }
  return { name: d.name, dir, files: d.files.length, written, unchanged, notes };
}
