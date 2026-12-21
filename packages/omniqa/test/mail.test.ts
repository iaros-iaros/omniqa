import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeOf, landing, linkOf, newAddress, waitForLetter, type Letter } from "../src/mail.ts";
import { renderAuth } from "../src/writer.ts";
import { flat, linkOmniqa, runCli } from "./helpers.ts";

/** A server on a port of its own, closed after the test. */
async function serve(t: { after(fn: () => void): void }, handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * A stand-in for Mailpit: every address it is asked about holds a confirmation letter, whose link goes through a tracker of
 * its own to `confirm`, and a newer letter with a code. Its API takes `reader` and `pass` alone.
 */
async function mailpit(t: { after(fn: () => void): void }, confirm: () => string, pass = "m4il-pass"): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  let url = "";
  const from = { Name: "Shop", Address: "hello@shop.test" };
  const letters = (to: string): Record<string, unknown>[] => [
    { ID: `code-${to}`, Subject: "Your code", From: from, To: [{ Address: to }], HTML: "<p>Your code is <b>482913</b>. Order 12345678 ships soon. &copy; 2026 Shop</p>" },
    { ID: `confirm-${to}`, Subject: "Confirm your email", From: from, To: [{ Address: to }], Text: "an old text part", HTML: `<p>Confirm your email. Welcome&nbsp;aboard!</p><a href="${url}/click?u=${encodeURIComponent(confirm())}&amp;c=1">Confirm email</a> <a href="${url}/unsubscribe">Unsubscribe</a>` },
  ];
  url = await serve(t, (req, res) => {
    const at = new URL(req.url ?? "/", "http://x");
    asked.push(`${req.method} ${at.pathname}`);
    if (at.pathname === "/click") return void res.writeHead(302, { location: at.searchParams.get("u") ?? "/" }).end();
    if (req.headers.authorization !== `Basic ${Buffer.from(`reader:${pass}`).toString("base64")}`) return void res.writeHead(401).end("unauthorized");
    const json = (body: unknown): void => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (at.pathname === "/api/v1/search") {
      const to = /^to:"(.+)"$/.exec(at.searchParams.get("query") ?? "")?.[1] ?? "";
      return json({ messages: to.startsWith("empty") ? [] : letters(to).map(({ HTML: _h, Text: _t, ...summary }) => summary) });
    }
    const id = decodeURIComponent(at.pathname.replace("/api/v1/message/", ""));
    const letter = letters(id.replace(/^(code|confirm)-/, "")).find((l) => l.ID === id);
    if (letter === undefined) return void res.writeHead(404).end();
    json(letter);
  });
  return { url, asked };
}

const letter = (html: string, subject = "A letter"): Letter => ({ id: "1", subject, from: "hello@shop.test", to: ["a@mail.test"], text: "", html });

test("a mailbox's address is made fresh for each test; a letter is waited for by its subject, and one that never comes says what the box holds; a refused sign-in says so", async (t) => {
  const box = await mailpit(t, () => "http://127.0.0.1:9/confirmed");
  const mailbox = { url: box.url, user: "reader", password: "m4il-pass", address: "shop_{random}@mail.test" };
  const [one, two] = [newAddress(mailbox), newAddress(mailbox)];
  assert.match(one, /^shop_[a-z0-9]{12,}@mail\.test$/);
  assert.notEqual(one, two);
  const confirm = await waitForLetter(mailbox, one, { subject: /confirm your/i, what: "whose subject matches /confirm your/i" });
  assert.deepEqual([confirm.subject, confirm.from, confirm.to], ["Confirm your email", "hello@shop.test", [one]]);
  assert.match(confirm.html, /Confirm email<\/a>/);
  // A letter is known by what it holds where its subject is not known: the newest that holds it.
  assert.equal((await waitForLetter(mailbox, one, { fits: (l) => l.html.includes("Unsubscribe"), what: "with a link to unsubscribe" })).subject, "Confirm your email");
  await assert.rejects(waitForLetter(mailbox, one, { subject: /receipt/i, what: "whose subject matches /receipt/i" }, 300), {
    message: `no letter to ${one} whose subject matches /receipt/i in 0.3 s; the box holds "Your code" from hello@shop.test, "Confirm your email" from hello@shop.test`,
  });
  await assert.rejects(waitForLetter(mailbox, "empty@mail.test", { subject: /confirm/i, what: "whose subject matches /confirm/i" }, 300), { message: "no letter to empty@mail.test whose subject matches /confirm/i in 0.3 s; the box holds none" });
  await assert.rejects(waitForLetter({ ...mailbox, password: "wrong" }, one, { subject: /confirm/i, what: "" }, 300), {
    message: "the mailbox answered HTTP 401 to GET /api/v1/search: its sign-in (mailbox.user and mailbox.password in .omniqa/product.yaml) was refused",
  });
  await assert.rejects(waitForLetter({ ...mailbox, url: "http://127.0.0.1:9" }, one, { subject: /confirm/i, what: "" }, 300), /^Error: the mailbox at http:\/\/127\.0\.0\.1:9 does not answer: /);
});

test("a letter's link is the one its caption names, and its code the one 6-digit number it shows; anything else says what the letter holds", () => {
  const confirm = letter('<a href="https://t.test/c?u=1&amp;h=2">Confirm <b>email</b></a> <a href="https://t.test/u">Unsubscribe</a> <a href="https://t.test/logo"><img src="l.png"></a>', "Confirm your email");
  assert.equal(linkOf(confirm, /confirm/i), "https://t.test/c?u=1&h=2", "the href as a browser reads it: &amp; is &");
  assert.throws(() => linkOf(confirm, /reset/i), { message: 'the letter "Confirm your email" has no link captioned /reset/i; its links: Confirm email, Unsubscribe, (an image)' });
  assert.throws(() => linkOf(confirm, /e/i), { message: 'the letter "Confirm your email" has 2 links captioned /e/i (Confirm email, Unsubscribe): the step names one' });
  assert.equal(codeOf(letter("<p>Your code is <b>482913</b>. Order 12345678, &copy; 2026</p>")), "482913");
  assert.equal(codeOf(letter("<p>482913 is your code. Again: 482913</p>")), "482913", "the same code twice is one code");
  assert.equal(codeOf({ ...letter(""), text: "code 551177" }), "551177", "a letter with no HTML shows its text");
  assert.throws(() => codeOf(letter("<p>Welcome aboard</p>", "Welcome")), { message: 'the letter "Welcome" shows no 6-digit code' });
  assert.throws(() => codeOf(letter("<p>Codes 111111 and 222222</p>", "Codes")), { message: 'the letter "Codes" shows 2 different 6-digit numbers (111111, 222222): which one is the code is not clear' });
});

test("a letter's link is followed through its trackers with plain requests until it reaches the environment's host, which is left for the page to open; a link that ends anywhere else is refused", async (t) => {
  const visits: string[] = [];
  const product = await serve(t, (req, res) => {
    visits.push(req.url ?? "");
    res.end("<title>Confirmed</title>");
  });
  const tracker = await serve(t, (req, res) => {
    const at = new URL(req.url ?? "/", "http://x");
    if (at.pathname === "/hop") return void res.writeHead(302, { location: `/pixel?r=${at.searchParams.get("r")}` }).end();
    if (at.pathname === "/pixel") return void res.writeHead(302, { location: at.searchParams.get("r") ?? "/" }).end();
    if (at.pathname === "/loop") return void res.writeHead(302, { location: "/loop" }).end();
    res.end("a page of its own");
  });
  const destination = `${product}/confirm-email/7/abc`;
  assert.equal(await landing(`${tracker}/hop?r=${encodeURIComponent(destination)}`, `${product}/`), destination);
  assert.deepEqual(visits, [], "a one-time link is spent by the page alone");
  assert.equal(await landing(destination, product), destination, "a link on the environment's host is the page's at once");
  await assert.rejects(landing(`${tracker}/elsewhere`, product), { message: `the letter's link leads to ${tracker}/elsewhere, off the product (${new URL(product).host})` });
  await assert.rejects(landing(`${tracker}/loop`, product), { message: `the letter's link still redirects after 6 hops: ${tracker}/loop` });
  await assert.rejects(landing("mailto:help@shop.test", product), { message: "the letter's link is no web address: mailto:help@shop.test" });
});

test("a test reads its letters through the mail fixture: signUp signs up at the mailbox's address, mail opens a letter's link on the product, checks what a letter says, types the address and the code; the mailbox's sign-in shows nowhere", async (t) => {
  const visits: string[] = [];
  const signedUp: string[] = [];
  let product = "";
  product = await serve(t, (req, res) => {
    const at = new URL(req.url ?? "/", "http://x");
    const path = at.pathname;
    visits.push(`${req.method} ${path}${at.search}`);
    if (req.method === "POST" && path === "/api/signup") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        signedUp.push(String((JSON.parse(body) as { email?: unknown }).email));
        res.writeHead(201, { "content-type": "application/json", "set-cookie": "session=1; Path=/" }).end('{"ok":true}');
      });
      return;
    }
    const pages: Record<string, string> = {
      "/": "<title>Home</title><h1>Shop</h1>",
      "/login": '<title>Login</title><form><label>Email <input type="email" name="email"></label><button>Send me a code</button></form>',
      "/code": '<title>Code</title><form><label>Code <input name="code" autocomplete="one-time-code"></label><button>Sign in</button></form>',
      "/confirmed": "<title>Confirmed</title><p>Your email is confirmed</p>",
    };
    res.writeHead(pages[path] === undefined ? 404 : 200, { "content-type": "text/html" }).end(pages[path] ?? "not found");
  });
  const box = await mailpit(t, () => `${product}/confirmed`);
  const dir = await mkdtemp(join(tmpdir(), "omniqa-mail-"));
  await linkOmniqa(dir);
  const init = await runCli(["init", "--yes", "--name", "Shop", "--url", product], dir);
  assert.equal(init.code, 0, init.stderr);
  const productYaml = `name: Shop\nenvironments:\n  staging: { url: ${product}, explore: true, replay: true }\n`;
  const mailbox = 'mailbox: { url: $MAILPIT_BASE_URL, user: reader, password: $MAILPIT_PASS, address: "shop_{random}@mail.test" }\n';
  await writeFile(join(dir, ".omniqa", "product.yaml"), productYaml + mailbox);
  await mkdir(join(dir, "tests", "dev", "api"), { recursive: true });
  await mkdir(join(dir, "tests", "dev", "e2e"), { recursive: true });
  await writeFile(join(dir, "tests", "dev", "api", "_auth.ts"), renderAuth(undefined, { method: "POST", path: "/api/signup", body: "json", fields: { email: "email", password: "password" } }));
  await writeFile(join(dir, "tests", "dev", "e2e", "mail.e2e.ts"), `import { test, expect } from "omniqa/test";

test("mail-1: letters", async ({ page, signUp, mail }) => {
  await page.goto("/");
  const { email } = await signUp();
  expect(email).toBe(mail.address());
  expect(email).toMatch(/^shop_[a-z0-9]+@mail\\.test$/);
  await mail.open(/confirm your/i, /confirm/i);
  await expect(page).toHaveTitle("Confirmed");
  await mail.expect(/confirm your/i, "welcome aboard");
  await expect(mail.expect(/confirm your/i, "your receipt")).rejects.toThrow('the letter "Confirm your email" to ' + email + ' does not say "your receipt"');
  await page.goto("/login");
  await mail.fill();
  expect(await page.locator("input[name=email]").evaluate((input) => input.value)).toBe(email);
  await page.goto("/code");
  await mail.code(/your code/i);
});
`);
  const env = { MAILPIT_BASE_URL: box.url, MAILPIT_PASS: "m4il-pass" };
  const r = await runCli(["test", "--reporter=list", "tests/dev/e2e/mail.e2e.ts"], dir, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(signedUp.length, 1);
  assert.match(signedUp[0] ?? "", /^shop_[a-z0-9]+@mail\.test$/, "the throwaway account's address is the mailbox's");
  assert.deepEqual(visits.filter((v) => v === "GET /confirmed"), ["GET /confirmed"], "the confirmation link was opened once, by the page");
  assert.ok(box.asked.includes("GET /click"), "through the letter's tracker");
  assert.ok(visits.includes("GET /code?code=482913"), `the code was typed into its field and sent with Enter: ${visits.join(", ")}`);
  assert.doesNotMatch(r.stdout + r.stderr, /m4il-pass/);
  // Without a mailbox, the fixture says what to add.
  await writeFile(join(dir, ".omniqa", "product.yaml"), productYaml);
  await writeFile(join(dir, "tests", "dev", "e2e", "mail.e2e.ts"), `import { test } from "omniqa/test";\n\ntest("mail-2: no mailbox", async ({ mail }) => {\n  mail.address();\n});\n`);
  const none = await runCli(["test", "--reporter=list", "tests/dev/e2e/mail.e2e.ts"], dir, env);
  assert.equal(none.code, 1, none.stdout + none.stderr);
  assert.match(flat(none.stdout), /omniqa: mail needs a mailbox in \.omniqa\/product\.yaml: mailbox: \{ url: \$MAILPIT_BASE_URL, user: \$MAILPIT_USER, password: \$MAILPIT_PASS, address: "qa_\{random\}@\$MAIL_DOMAIN" \}/);
});
