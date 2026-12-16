import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoteHeadings, DOC_CAPS, docFileName, docLinkProblem, docName, docSources, headingsOf, htmlToText, ingestDocs, isSignInPage, PDF_NOTE, readDocHeadings, readDocs, renderDocHeadings, repoDocSources, type RenderedPage } from "../src/docs.ts";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

let server: Server;
let url: string;

before(async () => {
  server = createServer((req, res) => {
    if (req.url === "/guide/") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<html><head><title>Guide &amp; FAQ</title></head><body><nav><a href="/guide/install">Install</a> <a href="/guide/install#x">Install again</a> <a href="/other">Other</a> <a href="https://elsewhere.test/x">Away</a> <a href="/gone">Gone</a></nav><h1>Getting <b>started</b></h1><p>x</p><h2>Install</h2></body></html>`);
    } else if (req.url === "/guide/install") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end("<html><head><title>Install</title></head><body><h2>Steps</h2><p>npm i</p><a href='/guide/deeper'>Deeper</a></body></html>");
    } else if (req.url === "/other") {
      res.setHeader("content-type", "text/markdown");
      res.end("# Other\n\nplain markdown\n");
    } else if (req.url === "/many/") {
      res.setHeader("content-type", "text/html");
      res.end(`<h1>Many</h1>${Array.from({ length: 30 }, (_, i) => `<a href="/many/p${i}">p${i}</a>`).join("")}`);
    } else if (req.url === "/private/") {
      res.writeHead(302, { location: "/login?next=/private/" });
      res.end();
    } else if (req.url?.startsWith("/login")) {
      res.setHeader("content-type", "text/html");
      res.end("<title>Sign in</title><form><input name=email><input type=password name=password><button>Sign in</button></form>");
    } else if (req.url === "/app/" || req.url === "/app/page") {
      res.setHeader("content-type", "text/html");
      res.end("<html><head><title>Wiki</title></head><body><div id=root></div><noscript>Turn on JavaScript</noscript><script src=/app.js></script></body></html>");
    } else if (req.url?.startsWith("/many/p")) {
      res.setHeader("content-type", "text/html");
      res.end(`<h1>${req.url}</h1>`);
    } else {
      res.statusCode = 404;
      res.end("nope");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

test("headingsOf reads markdown, HTML and text headings", () => {
  assert.deepEqual(headingsOf("# A\n\ntext\n```\n# not a heading\n```\n## B\n### C\n", "md"), ["# A", "## B", "### C"]);
  assert.deepEqual(headingsOf("<title>T &amp; U</title><h1>One <em>two</em></h1>\n<H3 class=x>Three</H3>", "html"), ["# T & U", "# One two", "### Three"]);
  assert.deepEqual(headingsOf("Handbook\n\nIntro text\n\nRules\n=====\n\nMore\n\nDetails\n-------\n", "txt"), ["# Handbook", "# Rules", "## Details"]);
  assert.deepEqual(headingsOf("", "txt"), []);
});

test("readDocHeadings walks a directory, reads one file or a url, and notes PDFs it cannot read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-docs-"));
  await mkdir(join(dir, "handbook", "b"), { recursive: true });
  await writeFile(join(dir, "handbook", "a.md"), "# A\n## A1\n");
  await writeFile(join(dir, "handbook", "b", "c.html"), "<h1>C</h1>");
  await writeFile(join(dir, "handbook", "d.txt"), "D\n");
  await writeFile(join(dir, "handbook", "e.pdf"), "%PDF-1.4");
  await writeFile(join(dir, "handbook", "image.png"), "");
  const d = await readDocHeadings(join(dir, "handbook"), { pdftotext: async () => undefined });
  assert.equal(d.name, "handbook");
  assert.deepEqual(d.files, [
    { file: "a.md", headings: ["# A", "## A1"] },
    { file: "b/c.html", headings: ["# C"] },
    { file: "d.txt", headings: ["# D"] },
    { file: "e.pdf", headings: [], note: "needs pdftotext (poppler) to read PDFs" },
  ]);
  const withPdf = await readDocHeadings(join(dir, "handbook", "e.pdf"), { pdftotext: async () => "Title\n=====\n" });
  assert.deepEqual(withPdf.files, [{ file: "e.pdf", headings: ["# Title"] }]);
  assert.deepEqual((await readDocHeadings(join(dir, "handbook", "a.md"))).files, [{ file: "a.md", headings: ["# A", "## A1"] }]);
  const remote = await readDocHeadings(`${url}/guide/`);
  assert.equal(remote.name, `127.0.0.1_${new URL(url).port}__guide`);
  assert.deepEqual(remote.files, [{ file: `${url}/guide/`, headings: ["# Guide & FAQ", "# Getting started", "## Install"] }]);
  await assert.rejects(readDocHeadings(`${url}/missing`), /HTTP 404/);
  await assert.rejects(readDocHeadings(join(dir, "nope")), /not found/);
  assert.match(renderDocHeadings(d, new Date("2026-10-17T10:00:00Z")), /^# Docs: handbook\n\nHeadings of .*handbook, read on 2026-10-17 \(headings only\)\.\n\n## a\.md\n\n- A\n  - A1\n\n## b\/c\.html\n\n- C\n\n## d\.txt\n\n- D\n\n## e\.pdf\n\n- needs pdftotext \(poppler\) to read PDFs\n$/);
  assert.equal(docName("https://docs.example.com/guide/"), "docs.example.com__guide");
  assert.equal(docName("/x/handbook/"), "handbook");
  assert.equal(docName("notes.md"), "notes");
});

test("htmlToText keeps headings, paragraphs and lists and drops scripts, styles and chrome", () => {
  const html = "<html><head><title>T</title><style>x{}</style><script>1</script></head><body><!-- c --><nav>menu</nav><h1>Getting <b>started</b></h1><p>Install it &amp; run.</p><ul><li>one</li><li>two</li></ul><footer>f</footer></body></html>";
  assert.equal(htmlToText(html), "# Getting started\n\nInstall it & run.\n\n- one\n- two");
  assert.equal(demoteHeadings("# A\n\n```\n# code\n```\n## B\n"), "## A\n\n```\n# code\n```\n## B\n");
  assert.deepEqual([docFileName("guide/intro.md"), docFileName("b/c.html"), docFileName("/guide/install"), docFileName("")], ["guide__intro.md", "b__c.md", "guide__install.md", "home.md"]);
});

test("readDocs reads the bodies of a directory, a PDF through pdftotext, and a url with its same-origin links one level deep", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-docs-"));
  await mkdir(join(dir, "handbook", "b"), { recursive: true });
  await writeFile(join(dir, "handbook", "a.md"), "# A\n\n## A1\n\ntext\n");
  await writeFile(join(dir, "handbook", "b", "c.html"), "<title>C</title><h1>C</h1><p>body c</p>");
  await writeFile(join(dir, "handbook", "d.txt"), "D\n=\n\nbody d\n");
  await writeFile(join(dir, "handbook", "e.pdf"), "%PDF-1.4");
  const d = await readDocs(join(dir, "handbook"), { pdftotext: async () => "Title\n=====\n\nbody e\n" });
  assert.equal(d.name, "handbook");
  assert.deepEqual(d.files.map((f) => [f.file, f.kind, f.title, f.body, f.headings, f.note]), [
    ["a.md", "md", "A", "## A1\n\ntext", ["# A", "## A1"], undefined],
    ["b/c.html", "html", "C", "body c", ["# C", "# C"], undefined],
    ["d.txt", "txt", "D", "body d", ["# D"], undefined],
    ["e.pdf", "pdf", "Title", "body e", ["# Title"], undefined],
  ]);
  assert.ok(d.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
  const noPdf = await readDocs(join(dir, "handbook", "e.pdf"), { pdftotext: async () => undefined });
  assert.deepEqual([noPdf.files[0]?.body, noPdf.files[0]?.note], ["", PDF_NOTE]);
  const remote = await readDocs(`${url}/guide/`);
  assert.deepEqual(remote.files.map((f) => [f.file, f.title, f.body, f.note]), [
    [`${url}/guide/`, "Guide & FAQ", "## Getting started\n\nx\n\n## Install", undefined],
    [`${url}/guide/install`, "Install", "## Steps\n\nnpm i\n\nDeeper", undefined],
    [`${url}/other`, "Other", "plain markdown", undefined],
    [`${url}/gone`, "gone", "", "HTTP 404"],
  ], "same-origin links one level deep, fragments deduped, off-origin skipped, a failing link noted");
  assert.equal((await readDocs(`${url}/many/`)).files.length, DOC_CAPS.urlPages);
});

test("ingestDocs writes one stamped file per document under docs/<name>/ and skips unchanged ones by content hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-docs-"));
  const knowledgeDir = join(dir, "knowledge");
  await mkdir(join(dir, "handbook"));
  await writeFile(join(dir, "handbook", "a.md"), "# A\n\n## A1\n\ntext\n");
  await writeFile(join(dir, "handbook", "b.html"), "<h1>C</h1>");
  const stamp = "<!-- knowledge: web 9d7af12 2026-10-17T10:00:00.000Z -->";
  const first = await ingestDocs({ source: join(dir, "handbook"), knowledgeDir, stamp, now: () => new Date("2026-10-17T10:00:00.000Z") });
  assert.deepEqual([first.name, first.files, first.written, first.unchanged, first.notes], ["handbook", 2, 2, 0, []]);
  const a = await readFile(join(knowledgeDir, "docs", "handbook", "a.md"), "utf8");
  assert.match(a, new RegExp(`^# A\n${stamp}\n\n- source: .*handbook\n- file: a[.]md\n- fetched: 2026-10-17T10:00:00[.]000Z\n- sha256: [0-9a-f]{64}\n\n## A1\n\ntext\n$`));
  assert.match(await readFile(join(knowledgeDir, "docs", "handbook", "b.md"), "utf8"), /^# C\n<!-- knowledge: [^\n]+ -->\n\n- source: [^\n]+\n- file: b\.html\n- fetched: [^\n]+\n- sha256: [0-9a-f]{64}\n$/);
  const again = await ingestDocs({ source: join(dir, "handbook"), knowledgeDir, stamp: "<!-- knowledge: web 9d7af12 2026-10-18T10:00:00.000Z -->", now: () => new Date("2026-10-18T10:00:00.000Z") });
  assert.deepEqual([again.written, again.unchanged], [0, 2]);
  assert.equal(await readFile(join(knowledgeDir, "docs", "handbook", "a.md"), "utf8"), a, "an unchanged document keeps its file and fetch time");
  await writeFile(join(dir, "handbook", "a.md"), "# A\n\n## A2\n\nnew\n");
  const changed = await ingestDocs({ source: join(dir, "handbook"), knowledgeDir, stamp, now: () => new Date("2026-10-19T10:00:00.000Z") });
  assert.deepEqual([changed.written, changed.unchanged], [1, 1]);
  assert.match(await readFile(join(knowledgeDir, "docs", "handbook", "a.md"), "utf8"), /fetched: 2026-10-19[\s\S]*## A2/);
  assert.ok(existsSync(join(knowledgeDir, "docs", "handbook", "b.md")));
});

test("docSources lists the docs: entries, then the README.md and docs/ markdown of each mapped repository, leaving what an entry covers to that entry; ingestDocs reads the listed files under docs/<repo>/", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "omniqa-docs-"));
  const repo = join(cwd, "Shop-Web");
  for (const d of ["handbook", "Shop-Web/docs/guide", "Shop-Web/docs/node_modules", "Shop-Web/src", ".omniqa/repos/other"]) await mkdir(join(cwd, d), { recursive: true });
  await writeFile(join(cwd, "handbook", "a.md"), "# A\n");
  await writeFile(join(repo, "README.md"), "# Shop\n\n## What it does\n\nSells widgets.\n\n<!-- omniqa:begin: generated from .omniqa/product.yaml -->\nOmniQA's own block\n<!-- omniqa:end -->\n");
  await writeFile(join(repo, "CHANGELOG.md"), "# Changes\n");
  await writeFile(join(repo, "src", "notes.md"), "# Notes\n");
  await writeFile(join(repo, "docs", "intro.md"), "# Intro\n");
  await writeFile(join(repo, "docs", "guide", "setup.markdown"), "# Setup\n");
  await writeFile(join(repo, "docs", "site.html"), "<h1>Site</h1>");
  await writeFile(join(repo, "docs", "node_modules", "x.md"), "# X\n");
  await writeFile(join(cwd, ".omniqa", "repos", "other", "readme.md"), "# Other\n");
  const product = { repos: ["Shop-Web", "https://git.example.com/acme/other.git", "missing"], docs: ["handbook", "Shop-Web/docs/intro.md", "https://docs.example.com/"] };
  const sources = await docSources(cwd, product);
  assert.deepEqual(sources, [
    { source: join(cwd, "handbook"), label: "handbook" },
    { source: join(cwd, "Shop-Web", "docs", "intro.md"), label: "Shop-Web/docs/intro.md" },
    { source: "https://docs.example.com/", label: "https://docs.example.com/" },
    { source: repo, files: ["README.md", "docs/guide/setup.markdown"], label: "shop-web: README.md, docs/ (1 file)" },
    { source: join(cwd, ".omniqa", "repos", "other"), files: ["readme.md"], label: "other: readme.md" },
  ], "CHANGELOG.md, src/, HTML under docs/ and node_modules are not documentation; a git url's clone is read; a missing repository adds nothing");
  const knowledgeDir = join(cwd, "knowledge");
  const r = await ingestDocs({ ...sources[3]!, knowledgeDir, stamp: "<!-- knowledge: no-repo 2026-10-17T10:00:00.000Z -->" });
  assert.deepEqual([r.name, r.files, r.written, r.notes], ["shop-web", 2, 2, []]);
  const readme = await readFile(join(knowledgeDir, "docs", "shop-web", "readme.md"), "utf8");
  assert.match(readme, /^# Shop\n<!-- knowledge: [^\n]+ -->\n\n- source: [^\n]+Shop-Web\n- file: README\.md\n[\s\S]*\n\n## What it does\n\nSells widgets\.\n$/);
  assert.doesNotMatch(readme, /omniqa:begin|own block/, "OmniQA's own README block is its output, never its knowledge");
  assert.ok(existsSync(join(knowledgeDir, "docs", "shop-web", "docs__guide__setup.md")));
  assert.deepEqual((await readDocHeadings(repo, { files: ["README.md"] })).files.map((f) => [f.file, f.headings]), [["README.md", ["# Shop", "## What it does"]]]);
  assert.deepEqual(await repoDocSources(cwd, { repos: ["Shop-Web"], docs: ["Shop-Web"] }), [], "a docs: entry that names the repository itself reads it, so the repository adds nothing");
});

const LONG = "The wiki explains how a member buys a plan, what each plan includes and how a guest is asked to sign up. ".repeat(3);
/** A wiki page as a browser draws it: a heading, the text and a link. */
const drawn = (page: string): RenderedPage => ({ url: page, title: "Wiki", html: `<html><head><title>Wiki</title></head><body><h1>${page.endsWith("/page") ? "Plans" : "Wiki"}</h1><p>${LONG}</p><a href="/app/page">Plans</a></body></html>` });
/** A page at the url a sign-in test asks, with what the case changes. */
const landed = (over: Partial<RenderedPage>): RenderedPage => ({ url: "https://docs.example.test/guide/", title: "Guide", html: "<p>text</p>", ...over });
const drawnText = async (page: string): Promise<RenderedPage> => ({ url: page, title: "Wiki", html: `<p>${LONG}</p>` });

test("a documentation page that asks for a sign-in is not read, a page whose text only a browser draws is read through one, and a page that shows no text is said", async () => {
  const signIn = await readDocs(`${url}/private/`);
  assert.deepEqual([signIn.files, signIn.unread], [[], "opens a sign-in page"], "a redirect to a page with a password field, seen without a browser");
  const shell = await readDocs(`${url}/app/`);
  assert.deepEqual([shell.files, shell.unread], [[], "shows no text"], "an app's shell, read without a browser");
  const asked: string[] = [];
  const read = await readDocs(`${url}/app/`, { render: async (page) => (asked.push(page), drawn(page)) });
  assert.deepEqual(read.files.map((f) => [f.file, f.title, f.body.includes("The wiki explains"), f.note]), [[`${url}/app/`, "Wiki", true, undefined], [`${url}/app/page`, "Wiki", true, undefined]], "the page and its link, each read through the browser");
  assert.deepEqual(asked, [`${url}/app/`, `${url}/app/page`]);
  assert.equal(read.files[0]?.sha256, (await readDocs(`${url}/app/`, { render: async (page) => ({ ...drawn(page), html: drawn(page).html.replace("<body>", "<body><script>const nonce = 1</script>") }) })).files[0]?.sha256, "a drawn page is keyed by its text, so a script's nonce does not rewrite it");
  const google = await readDocs(`${url}/app/`, { render: async () => ({ url: `${url}/#/login`, title: "Sign in | Wiki", html: "<button>Sign in with Google</button>" }) });
  assert.deepEqual([google.files, google.unread], [[], "opens a sign-in page"], "an app that sends its visitor to its own sign-in route");
  const broken = await readDocs(`${url}/app/`, { render: async () => Promise.reject(new Error("Chrome for Testing is not installed: run omniqa install")) });
  assert.deepEqual([broken.files, broken.unread], [[], "shows no text, and the browser could not draw it: Chrome for Testing is not installed: run omniqa install"]);
  const kb = join(await mkdtemp(join(tmpdir(), "omniqa-kb-")), "knowledge");
  const ingested = await ingestDocs({ source: `${url}/private/`, knowledgeDir: kb, stamp: "<!-- s -->" });
  assert.deepEqual([ingested.files, ingested.written, ingested.unread, existsSync(join(kb, "docs"))], [0, 0, "opens a sign-in page", false], "nothing is written for a page that was not read");
});

test("isSignInPage: a password field, an HTTP sign-in, or a redirect to a sign-in route or an identity provider; a page that only mentions signing in is none", () => {
  const asked = "https://docs.example.test/guide/";
  assert.equal(isSignInPage(asked, landed({ html: "<input type='password'>" })), true);
  assert.equal(isSignInPage(asked, landed({ status: 401 })), true);
  for (const to of ["https://docs.example.test/login?next=/guide/", "https://docs.example.test/users/sign_in", "https://docs.example.test/#/login", "https://accounts.google.test/o/oauth2/auth", "https://login.example.test/", "https://docs.example.test/sso/start"]) assert.equal(isSignInPage(asked, landed({ url: to })), true, to);
  assert.equal(isSignInPage(asked, landed({ title: "How to sign in", html: "<h1>How to sign in</h1><p>Open Sign in and type your email.</p>" })), false, "a page about signing in is a page");
  assert.equal(isSignInPage("https://docs.example.test/guide/login", landed({ url: "https://docs.example.test/guide/login" })), false, "a page whose own url says login, asked as it is, is that page");
  assert.equal(isSignInPage(asked, landed({ url: "https://docs.example.test/guide/authentication" })), false, "a route that only begins like one is none");
});

test("docLinkProblem says why a documentation url cannot be read, from the page alone, or nothing when it can", async () => {
  assert.equal(await docLinkProblem(`${url}/guide/install`), undefined);
  assert.equal(await docLinkProblem(`${url}/app/`, { render: drawnText }), undefined, "read through the browser");
  assert.equal(await docLinkProblem(`${url}/private/`), "opens a sign-in page");
  assert.equal(await docLinkProblem(`${url}/app/`), "shows no text");
  assert.equal(await docLinkProblem(`${url}/gone`), "answered HTTP 404");
  assert.match((await docLinkProblem("http://127.0.0.1:1/x")) ?? "", /^could not be opened \(.+\)$/);
});
