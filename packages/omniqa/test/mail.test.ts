import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser } from "@omniqa/web";
import type { Mailbox } from "@omniqa/core";
import { codeOf, codesOf, createMail, linkOf, newAddress, readerOf, waitForLetter, type Letter, type Mail, type MailPage } from "../src/mail.ts";
import { renderAuth } from "../src/writer.ts";
import { flat, linkOmniqa, mailhog, mailosaur, mailpit, mailtrap, runCli, serve } from "./helpers.ts";

const letter = (html: string, subject = "A letter"): Letter => ({ subject, from: "hello@shop.test", to: ["a@mail.test"], text: "", html });

test("a mailbox's address is made fresh for each test; a letter is waited for by its subject, and one that never comes says what the box holds; a refused sign-in says so", async (t) => {
  const box = await mailpit(t, () => "http://127.0.0.1:9/confirmed");
  const options = { url: box.url, user: "reader", password: "m4il-pass" };
  const mailbox = { service: "mailpit" as const, address: "shop_{random}@mail.test", options, secrets: [] };
  const [one, two] = [newAddress(mailbox), newAddress(mailbox)];
  assert.match(one, /^shop_[a-z0-9]{12,}@mail\.test$/);
  assert.notEqual(one, two);
  const read = readerOf(mailbox, tmpdir());
  const confirm = await waitForLetter(read, one, { subject: /confirm your/i, what: "whose subject matches /confirm your/i" });
  assert.deepEqual([confirm.subject, confirm.from, confirm.to], ["Confirm your email", "hello@shop.test", [one]]);
  assert.match(confirm.html, /Confirm email<\/a>/);
  // A letter is known by what it holds where its subject is not known: the newest that holds it.
  assert.equal((await waitForLetter(read, one, { fits: (l) => l.html.includes("Unsubscribe"), what: "with a link to unsubscribe" })).subject, "Confirm your email");
  await assert.rejects(waitForLetter(read, one, { subject: /receipt/i, what: "whose subject matches /receipt/i" }, 300), {
    message: `no letter to ${one} whose subject matches /receipt/i in 0.3 s; the box holds "Your code" from hello@shop.test, "Confirm your email" from hello@shop.test`,
  });
  // A letter read once is not asked for again.
  assert.equal(box.asked.filter((a) => a.startsWith("GET /api/v1/message/")).length, 2, box.asked.join(", "));
  await assert.rejects(waitForLetter(read, "empty@mail.test", { subject: /confirm/i, what: "whose subject matches /confirm/i" }, 300), { message: "no letter to empty@mail.test whose subject matches /confirm/i in 0.3 s; the box holds none" });
  await assert.rejects(waitForLetter(readerOf({ ...mailbox, options: { ...options, password: "wrong" } }, tmpdir()), one, { subject: /confirm/i, what: "" }, 300), {
    message: "the mailbox answered HTTP 401 to GET /api/v1/search: its sign-in (mailbox.user and mailbox.password in .omniqa/product.yaml) was refused",
  });
  await assert.rejects(waitForLetter(readerOf({ ...mailbox, options: { url: "http://127.0.0.1:9" } }, tmpdir()), one, { subject: /confirm/i, what: "" }, 300), /^Error: the mailbox at http:\/\/127\.0\.0\.1:9 does not answer: /);
});

test("Mailosaur's letters are those its server holds sent to the address, newest first, each asked for once; a letter to a longer address is another's; a refused key says so", async (t) => {
  const box = await mailosaur(t, () => "http://127.0.0.1:9/confirmed");
  const options = { server: "abcd1234", key: "m0saur-key", url: box.url };
  const mailbox = { service: "mailosaur" as const, address: "shop_{random}@abcd1234.mailosaur.net", options, secrets: [] };
  const one = newAddress(mailbox);
  const read = readerOf(mailbox, tmpdir());
  const confirm = await waitForLetter(read, one, { subject: /confirm your/i, what: "whose subject matches /confirm your/i" });
  assert.deepEqual([confirm.subject, confirm.from, confirm.to, confirm.text], ["Confirm your email", "hello@shop.test", [one], "an old text part"]);
  assert.match(confirm.html, /Confirm email<\/a>/);
  // The newest letter with a code is the test's own, not the newer one to "x" and its address.
  const code = await waitForLetter(read, one, { fits: (l) => codesOf(l).length > 0, what: "with a 6-digit code" });
  assert.deepEqual([codeOf(code), code.to, code.text], ["482913", ["team@shop.test", one], ""], "a letter with no text part has an empty one");
  await assert.rejects(waitForLetter(read, one, { subject: /receipt/i, what: "whose subject matches /receipt/i" }, 300), {
    message: `no letter to ${one} whose subject matches /receipt/i in 0.3 s; the box holds "Your code" from hello@shop.test, "Confirm your email" from hello@shop.test`,
  });
  // A letter read once is not asked for again.
  assert.equal(box.asked.filter((a) => a.startsWith("GET /api/messages/")).length, 2, box.asked.join(", "));
  await assert.rejects(waitForLetter(readerOf({ ...mailbox, options: { ...options, key: "wrong" } }, tmpdir()), one, { subject: /confirm/i, what: "" }, 300), {
    message: "the mailbox answered HTTP 401 to POST /api/messages/search: its key (mailbox.key in .omniqa/product.yaml) was refused",
  });
});

test("Mailtrap's letters are those its inbox's search finds sent to the address, newest first, each part asked for once and one a letter has not empty; past its rate limit the step waits on; a refused token says so", async (t) => {
  const box = await mailtrap(t, () => "http://127.0.0.1:9/confirmed");
  const options = { inbox: "4711", token: "tr4p-token", url: box.url };
  const mailbox = { service: "mailtrap" as const, address: "shop_{random}@mail.test", options, secrets: [] };
  const one = newAddress(mailbox);
  const read = readerOf(mailbox, tmpdir());
  const confirm = await waitForLetter(read, one, { subject: /confirm your/i, what: "whose subject matches /confirm your/i" });
  assert.deepEqual([confirm.subject, confirm.from, confirm.to, confirm.text], ["Confirm your email", "hello@shop.test", [one], "an old text part"]);
  assert.match(confirm.html, /&amp;c=1">Confirm email<\/a>/, "the HTML as it was sent, its links as they were");
  // Its search finds the address inside "x" and the address too: the newest letter with a code is still the test's own.
  const code = await waitForLetter(read, one, { fits: (l) => codesOf(l).length > 0, what: "with a 6-digit code" });
  assert.deepEqual([codeOf(code), code.to, code.text], ["482913", ["team@shop.test", one], ""], "a letter with no text part has an empty one");
  await assert.rejects(waitForLetter(read, one, { subject: /receipt/i, what: "whose subject matches /receipt/i" }, 300), {
    message: `no letter to ${one} whose subject matches /receipt/i in 0.3 s; the box holds "Your code" from hello@shop.test, "Confirm your email" from hello@shop.test`,
  });
  // Each part of a letter read once is not asked for again, and another address's letter not at all.
  assert.equal(box.asked.filter((a) => a.includes("/body.")).length, 4, box.asked.join(", "));
  // Past the token's 150 requests in 10 s its search answers 429: the step waits on with the letters it had, none at first.
  box.busy = 1;
  assert.equal((await waitForLetter(read, one, { subject: /your code/i, what: "" }, 0)).subject, "Your code");
  assert.equal(box.busy, 0, "the search was answered 429");
  const two = newAddress(mailbox);
  box.busy = 1;
  assert.deepEqual((await waitForLetter(read, two, { subject: /confirm your/i, what: "" }, 300)).to, [two]);
  assert.equal(box.busy, 0, "the search was answered 429");
  await assert.rejects(waitForLetter(readerOf({ ...mailbox, options: { ...options, token: "wrong" } }, tmpdir()), one, { subject: /confirm/i, what: "" }, 300), {
    message: "the mailbox answered HTTP 401 to GET /api/sandboxes/4711/messages: its token (mailbox.token in .omniqa/product.yaml) was refused",
  });
});

test("a service OmniQA has no reader for is read by .omniqa/mailbox.ts: its letters newest first, the line's other keys handed to it; a missing file, a wrong export and an error of its own say so", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-own-mailbox-"));
  const mailbox = { service: "custom" as const, address: "shop.{random}@inbox.mail.test", options: { key: "own-key-1", namespace: "shop" }, secrets: ["own-key-1"] };
  const wanted = { subject: /welcome/i, what: "whose subject matches /welcome/i" };
  await assert.rejects(waitForLetter(readerOf(mailbox, dir), "shop.a@inbox.mail.test", wanted, 0), {
    message: "the mailbox's service is custom, and .omniqa/mailbox.ts is missing: its default export is { letters(address, options) }, which returns the letters sent to address, newest first",
  });
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, ".omniqa", "mailbox.ts"), "export default { read() {} };\n");
  await assert.rejects(waitForLetter(readerOf(mailbox, dir), "shop.a@inbox.mail.test", wanted, 0), { message: ".omniqa/mailbox.ts must export default { letters }: an async function of (address, options) that returns the letters sent to address, newest first" });
  // Another folder: bun test keeps a module it imported once, whatever the file holds since.
  const own = await mkdtemp(join(tmpdir(), "omniqa-own-mailbox-"));
  await mkdir(join(own, ".omniqa"));
  await writeFile(join(own, ".omniqa", "mailbox.ts"), `import type { MailboxReader } from "omniqa/test";

export default {
  async letters(address, { key, namespace }) {
    if (key !== "own-key-1") throw new Error("HTTP 401 from the mail API");
    return [
      { subject: "Welcome to " + namespace, from: "hello@shop.test", to: address, html: "<p>Hi</p>" },
      { subject: "Welcome, older", text: "an older one" },
    ];
  },
} satisfies MailboxReader;
`);
  const found = await waitForLetter(readerOf(mailbox, own), "shop.a@inbox.mail.test", wanted, 0);
  assert.deepEqual(found, { subject: "Welcome to shop", from: "hello@shop.test", to: ["shop.a@inbox.mail.test"], text: "", html: "<p>Hi</p>" }, "the newest that fits, its parts made whole");
  await assert.rejects(waitForLetter(readerOf({ ...mailbox, options: { key: "wrong" } }, own), "shop.a@inbox.mail.test", wanted, 0), { message: ".omniqa/mailbox.ts: HTTP 401 from the mail API" });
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

test("a letter's link is opened by the page itself and followed through its trackers, one that hands the page on by its script too, to the product; a link that ends anywhere else fails the step saying where, and the page is back where it was", async (t) => {
  const visits: string[] = [];
  const product = await serve(t, (req, res) => {
    // A browser asks for a page's icon too.
    if (req.url !== "/favicon.ico") visits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/html" }).end(`<title>${req.url === "/" ? "Home" : "Confirmed"}</title>`);
  });
  // A tracker on a host of its own (on an address every port is the product's): a redirect, then a page whose script hands the browser on.
  const tracker = (await serve(t, (req, res) => {
    const at = new URL(req.url ?? "/", "http://x");
    const to = at.searchParams.get("r") ?? "/";
    if (at.pathname === "/hop") return void res.writeHead(302, { location: `/script?r=${encodeURIComponent(to)}` }).end();
    res.writeHead(200, { "content-type": "text/html" }).end(at.pathname === "/script" ? `<title>One moment</title><script>setTimeout(() => location.replace(${JSON.stringify(to)}), 300)</script>` : "<title>A page of its own</title>");
  })).replace("127.0.0.1", "localhost");
  let link = "";
  const box = await mailpit(t, () => link);
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const shown: MailPage = { goto: (url) => page.goto(url), url: () => page.url(), fillEmail: async () => undefined, fillCode: async () => undefined };
  // A reader of its own each time: a letter read once is not asked for again.
  const mail = (mailbox: Mailbox, cwd = tmpdir(), linkedHosts: string[] = []): Mail => createMail({ mailbox: () => mailbox, cwd, url: () => `${product}/`, linkedHosts, page: async () => shown });
  const mailbox: Mailbox = { service: "mailpit", address: "shop_{random}@mail.test", options: { url: box.url, user: "reader", password: "m4il-pass" }, secrets: [] };
  await page.goto(`${product}/`);
  const destination = `${product}/confirm-email/7/abc`;
  link = `${tracker}/hop?r=${encodeURIComponent(destination)}`;
  assert.equal(await mail(mailbox).open(/confirm your/i, /confirm/i), 'opened the link captioned /confirm/i of the letter "Confirm your email"');
  assert.equal(page.url(), destination);
  assert.deepEqual(visits, ["/", "/confirm-email/7/abc"], "a one-time link is spent once, by the page");
  // A host the product links to and its owner switched on for tests is a place a letter's link may end.
  link = `${tracker}/elsewhere`;
  await mail(mailbox, tmpdir(), ["localhost"]).open(/confirm your/i, /confirm/i);
  assert.equal(page.url(), `${tracker}/elsewhere`);
  await page.goto(`${product}/`);
  // A link carries what it was sent for: where it led is named by its host, never by its address.
  link = `${tracker}/elsewhere?token=one-time`;
  await assert.rejects(mail(mailbox).open(/confirm your/i, /confirm/i), {
    message: `omniqa: mail.open: the letter's link leads to ${new URL(tracker).host}, off the product (127.0.0.1); a host the product links to is opened where .omniqa/approved-hosts.yaml says tests: true for it`,
  });
  assert.equal(page.url(), `${product}/`, "the page is back where it was");
  // So is a link that does not open (its tracker sends the browser to a port it asks nothing of): by the host the letter names.
  link = "http://localhost:1/confirm?token=one-time";
  await assert.rejects(mail(mailbox).open(/confirm your/i, /confirm/i), { message: /^omniqa: mail\.open: the letter's link did not open \(127\.0\.0\.1:\d+\): page\.goto: net::ERR_\w+ at 127\.0\.0\.1:\d+$/ });
  assert.equal(page.url(), `${product}/`, "and the page is back from the browser's error page");
  // A link that is no web address is not opened at all.
  const dir = await mkdtemp(join(tmpdir(), "omniqa-mail-"));
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, ".omniqa", "mailbox.ts"), `export default { letters: async () => [{ subject: "Write to us", from: "hello@shop.test", to: ["a@mail.test"], text: "", html: '<a href="mailto:help@shop.test">Write to us</a>' }] };\n`);
  await assert.rejects(mail({ service: "custom", address: "shop_{random}@mail.test", options: {}, secrets: [] }, dir).open(undefined, /write to us/i), { message: "omniqa: mail.open: the letter's link is no web address: mailto:help@shop.test" });
  assert.equal(page.url(), `${product}/`);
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
  assert.match(flat(none.stdout), /omniqa: mail needs a mailbox in \.omniqa\/product\.yaml: mailbox: \{ service: mailpit, url: \$MAILPIT_BASE_URL, user: \$MAILPIT_USER, password: \$MAILPIT_PASS, address: "qa_\{random\}@\$MAIL_DOMAIN" \} \(service: mailpit, mailhog, mailosaur, mailtrap, or custom for \.omniqa\/mailbox\.ts\)/);
});

test("MailHog's letters are found by its search and read from what it received, each part and subject decoded; a letter to a longer address that holds the test's is not the test's, one in another case is; a refused sign-in says so", async (t) => {
  const box = await mailhog(t, () => "http://127.0.0.1:9/confirmed");
  const options = { url: box.url, user: "reader", password: "m4il-pass" };
  const mailbox = { service: "mailhog" as const, address: "shop_{random}@mail.test", options, secrets: [] };
  const one = newAddress(mailbox);
  const read = readerOf(mailbox, tmpdir());
  const confirm = await waitForLetter(read, one, { subject: /confirm your/i, what: "whose subject matches /confirm your/i" });
  assert.deepEqual([confirm.subject, confirm.from, confirm.to, confirm.text], ["Confirm your email", "hello@shop.test", [one], "an old text part"]);
  assert.match(confirm.html, /^<p>Confirm your email\. Welcome&nbsp;aboard, Renée!<\/p><a href="[^"]+">Confirm email<\/a> <a href="[^"]+">Unsubscribe<\/a>$/, "quoted-printable undone: its soft line breaks, =3D, and é from two bytes on either side of a break");
  assert.equal(linkOf(confirm, /confirm/i), `${box.url}/click?u=${encodeURIComponent("http://127.0.0.1:9/confirmed")}&c=1`);
  // The newest letter with a code is to "x" and the address, which MailHog's search finds too: it is never the test's.
  const code = await waitForLetter(read, one, { fits: (l) => codesOf(l).length > 0, what: "with a 6-digit code" });
  assert.deepEqual([code.subject, codeOf(code)], ["Your code", "482913"], "its base64 HTML and the two encoded words of its subject decoded");
  const receipt = await waitForLetter(read, one, { subject: /receipt/i, what: "whose subject matches /receipt/i" });
  assert.deepEqual([receipt.text, receipt.html], ["Thanks for order 12345678.\nShop", ""], "a text letter with a page attached: its base64 text read, the page not its HTML");
  assert.deepEqual((await read(one)).map((l) => l.to), [[one], [one], [one]]);
  assert.equal((await read(one.toUpperCase())).length, 3, "an address in another case is the same address");
  await assert.rejects(waitForLetter(readerOf({ ...mailbox, options: { ...options, password: "wrong" } }, tmpdir()), one, { subject: /confirm/i, what: "" }, 300), {
    message: "the mailbox answered HTTP 401 to GET /api/v2/search: its sign-in (mailbox.user and mailbox.password in .omniqa/product.yaml) was refused",
  });
});
