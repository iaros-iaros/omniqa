import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountNotes, accountOn, ACCOUNTS_FILE, addAccounts, addHosts, describeAccount, DEFAULT_CRAWL_EXCLUDES, HOSTS_FILE, mergeAccounts, readAccounts, readProduct, parseProduct, parseHosts, readHosts, loadProduct, productForModels, productSecrets, replays, replayWords, resolveEnvironmentUrl, selectEnvironment, switchedOn, tierEnvironment } from "../src/product.ts";

const minimal = `
name: Demo
environments:
  staging: { url: https://staging.demo.test }
`;

test("parses and applies environment defaults", () => {
  const p = parseProduct(minimal, {});
  assert.equal(p.name, "Demo");
  assert.deepEqual(p.environments.staging, { url: "https://staging.demo.test", tier: "dev", replay: true, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "request" } });
  assert.deepEqual(p.accounts, {});
  assert.deepEqual(p.roles, []);
});

test("keeps explicit environment flags, roles and free-form sections", () => {
  const p = parseProduct(
    `
name: Demo
environments:
  prod: { url: https://demo.test, explore: false }
  staging: { url: https://staging.demo.test, explore: true, deny: [checkout] }
roles: [guest, pro]
routes:
  - /login
`,
    {},
  );
  assert.equal(p.environments.staging?.explore, true);
  assert.deepEqual(p.environments.staging?.deny, ["checkout"]);
  assert.deepEqual(p.roles, ["guest", "pro"]);
  assert.deepEqual(p.routes, ["/login"]);
});

test("parses the cookies and localStorage an environment seeds on every browser context, resolving $VAR values like account fields", () => {
  const p = parseProduct(`${minimal}  prod:
    url: https://demo.test
    cookies: [{ name: banner, value: $BANNER }, { name: news, value: off, domain: .demo.test, path: /x }]
    localStorage: [{ key: hideNews, value: "1" }]
`, { BANNER: "accepted" });
  assert.deepEqual(p.environments.prod?.cookies, [{ name: "banner", value: "accepted" }, { name: "news", value: "off", domain: ".demo.test", path: "/x" }]);
  assert.deepEqual(p.environments.prod?.localStorage, [{ key: "hideNews", value: "1" }]);
  assert.deepEqual([p.environments.staging?.cookies, p.environments.staging?.localStorage], [[], []]);
  assert.throws(() => parseProduct(`${minimal}  prod: { url: https://demo.test, cookies: [{ value: x }] }\n`, {}), /environments\.prod\.cookies\[0\]\.name/);
  assert.throws(() => parseProduct(`${minimal}  prod: { url: https://demo.test, cookies: [{ name: a, value: $NOPE }] }\n`, {}), /environments\.prod\.cookies\[0\]\.value references NOPE/);
  assert.throws(() => parseProduct(`${minimal}  prod: { url: https://demo.test, localStorage: [{ key: a }] }\n`, {}), /environments\.prod\.localStorage\[0\]\.value/);
  assert.throws(() => parseProduct(`${minimal}  prod: { url: https://demo.test, localStorage: { a: b } }\n`, {}), /environments\.prod\.localStorage must be a list/);
});

test("api.mode picks how API tests reach the environment: request by default on the dev tier, page on the production tier, and set by hand", () => {
  const p = parseProduct(`${minimal}  prod: { url: https://demo.test, tier: production }\n  pagey: { url: https://p.demo.test, api: { mode: page } }\n  plain: { url: https://q.demo.test, tier: production, api: { mode: request } }\n`, {});
  assert.deepEqual([p.environments.staging?.api, p.environments.prod?.api, p.environments.pagey?.api, p.environments.plain?.api], [{ mode: "request" }, { mode: "page" }, { mode: "page" }, { mode: "request" }]);
  assert.throws(() => parseProduct(`${minimal}  prod: { url: https://demo.test, api: { mode: browser } }\n`, {}), /environments\.prod\.api\.mode must be request or page/);
  assert.throws(() => parseProduct(`${minimal}  prod: { url: https://demo.test, api: page }\n`, {}), /environments\.prod\.api must be an object/);
});

test("what an older product.yaml says of the security tests still loads and is not read: securityScan, its older name security, and phone under an environment", () => {
  const p = parseProduct(`${minimal}  a: { url: https://a.test, tier: production, securityScan: on, phone: "+15550100" }\n  b: { url: https://b.test, security: active, phone: $NOPE }\n  c: { url: https://c.test, securityScan: maybe, security: 1, phone: 15550100 }\n`, {});
  assert.deepEqual(p.environments.a, { url: "https://a.test", tier: "prod", replay: true, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "page" } });
  assert.deepEqual([p.environments.b, p.environments.c].map((e) => Object.keys(e ?? {}).filter((key) => ["securityScan", "security", "phone"].includes(key))), [[], []], "a variable that is not set and a value the switch never had are not asked about");
});

test("a mailbox names where a test's letters are read, its sign-in by variables' names, and the address a test's letters go to; its sign-in is hidden like an account's, and a product without one is as it was", () => {
  const env = { MAILPIT_BASE_URL: "https://mail.demo.test", MAILPIT_USER: "reader", MAILPIT_PASS: "m4il-pass", MAIL_DOMAIN: "inbox.demo.test" };
  // The line 0.36.0 wrote, without service: Mailpit's.
  const written = 'mailbox: { url: $MAILPIT_BASE_URL, user: $MAILPIT_USER, password: $MAILPIT_PASS, address: "demo_{random}@$MAIL_DOMAIN" }';
  const p = parseProduct(`${minimal}${written}\n`, env);
  assert.deepEqual(p.mailbox, { service: "mailpit", address: "demo_{random}@inbox.demo.test", options: { url: "https://mail.demo.test", user: "reader", password: "m4il-pass" }, secrets: ["reader", "m4il-pass"] });
  // What a redactor takes out of every line: the mailbox's sign-in. Where it answers and its domain show in every address a report quotes.
  assert.deepEqual(productSecrets(p).toSorted(), ["m4il-pass", "reader"]);
  // A Mailpit with no sign-in of its own, written as it is.
  assert.deepEqual(parseProduct(`${minimal}mailbox: { service: mailpit, url: "http://localhost:8025", address: "t_{random}@mail.test" }\n`, {}).mailbox, { service: "mailpit", address: "t_{random}@mail.test", options: { url: "http://localhost:8025" }, secrets: [] });
  assert.equal("mailbox" in parseProduct(minimal, {}), false, "a product without a mailbox compares as it always did");
  // Before the keys gate the plan stage reads every variable as empty: the file still loads.
  assert.deepEqual(parseProduct(`${minimal}${written}\n`, { MAILPIT_BASE_URL: "", MAILPIT_USER: "", MAILPIT_PASS: "", MAIL_DOMAIN: "" }).mailbox?.address, "demo_{random}@");
  const refused = (mailbox: string, message: RegExp, vars: Record<string, string> = env): void => assert.throws(() => parseProduct(`${minimal}mailbox: ${mailbox}\n`, vars), message, mailbox);
  refused('{ url: $MAILPIT_BASE_URL, user: reader, password: hunter22, address: "d_{random}@x.test" }', /mailbox\.password must be a \$VAR reference \(the name of an environment variable\): product\.yaml is tracked in git and shown to the models/);
  refused('{ url: $MAILPIT_BASE_URL, password: $MAILPIT_PASS, address: "d_{random}@x.test" }', /mailbox\.user and mailbox\.password go together/);
  refused('{ url: $MAILPIT_BASE_URL, address: "demo@x.test" }', /mailbox\.address must be an address with \{random\} where each test's own part goes \(demo_\{random\}@\$MAIL_DOMAIN\)/);
  refused('{ url: $MAILPIT_BASE_URL, address: "{random}" }', /mailbox\.address must be an address with \{random\}/);
  refused('{ address: "d_{random}@x.test" }', /mailbox needs url and address for mailpit: mailbox: \{ service: mailpit, url: \$MAILPIT_BASE_URL, user: \$MAILPIT_USER, password: \$MAILPIT_PASS, address: "qa_\{random\}@\$MAIL_DOMAIN" \}/);
  refused("mail.demo.test", /mailbox must be a mapping: mailbox: \{ service: mailpit, url:/);
  refused('{ url: "mail.demo.test", address: "d_{random}@x.test" }', /mailbox\.url must be the http\(s\) address of the mailbox's API/);
  refused('{ url: $MAILPIT_BASE_URL, address: "d_{random}@$MAIL_DOMAIN" }', /mailbox\.address references MAIL_DOMAIN, which is not set in the environment/, { MAILPIT_BASE_URL: "https://mail.demo.test" });
});

test("a mailbox's service says where its letters are read: MailHog, Mailosaur and Mailtrap by what their own pages call each value, any other through .omniqa/mailbox.ts with the keys it takes; each one's secrets are hidden", () => {
  const env = { MAILHOG_URL: "http://mailhog.test:8025", MAILOSAUR_SERVER_ID: "abcd1234", MAILOSAUR_API_KEY: "mailosaur-key-1", MAILTRAP_INBOX_ID: "2564102", MAILTRAP_API_TOKEN: "mailtrap-token-1", MAIL_API_KEY: "own-key-1", MAIL_DOMAIN: "shop.test" };
  const box = (line: string) => parseProduct(`${minimal}mailbox: ${line}\n`, env).mailbox;
  assert.deepEqual(box('{ service: mailhog, url: $MAILHOG_URL, address: "qa_{random}@$MAIL_DOMAIN" }'), { service: "mailhog", address: "qa_{random}@shop.test", options: { url: "http://mailhog.test:8025" }, secrets: [] });
  assert.deepEqual(box('{ service: mailosaur, server: $MAILOSAUR_SERVER_ID, key: $MAILOSAUR_API_KEY, address: "qa_{random}@$MAILOSAUR_SERVER_ID.mailosaur.net" }'), { service: "mailosaur", address: "qa_{random}@abcd1234.mailosaur.net", options: { server: "abcd1234", key: "mailosaur-key-1" }, secrets: ["mailosaur-key-1"] });
  // url, beside the API's own address: another host of it, or a stand-in.
  assert.deepEqual(box('{ service: mailtrap, inbox: $MAILTRAP_INBOX_ID, token: $MAILTRAP_API_TOKEN, url: "http://127.0.0.1:9", address: "qa_{random}@$MAIL_DOMAIN" }'), { service: "mailtrap", address: "qa_{random}@shop.test", options: { inbox: "2564102", token: "mailtrap-token-1", url: "http://127.0.0.1:9" }, secrets: ["mailtrap-token-1"] });
  // A custom line's keys go to .omniqa/mailbox.ts as they are written, a variable's value hidden like a password.
  const own = parseProduct(`${minimal}mailbox: { service: custom, key: $MAIL_API_KEY, namespace: shop, address: "shop.{random}@inbox.testmail.app" }\n`, env);
  assert.deepEqual(own.mailbox, { service: "custom", address: "shop.{random}@inbox.testmail.app", options: { key: "own-key-1", namespace: "shop" }, secrets: ["own-key-1"] });
  assert.deepEqual(productSecrets(own), ["own-key-1"]);
  const refused = (line: string, message: RegExp): void => assert.throws(() => box(line), message, line);
  refused('{ service: gmail, address: "qa_{random}@shop.test" }', /mailbox\.service must be mailpit, mailhog, mailosaur, mailtrap or custom \(\.omniqa\/mailbox\.ts reads the letters\): "gmail"/);
  refused('{ service: mailosaur, key: $MAILOSAUR_API_KEY, address: "qa_{random}@shop.test" }', /mailbox needs server, key and address for mailosaur: mailbox: \{ service: mailosaur, server: \$MAILOSAUR_SERVER_ID, key: \$MAILOSAUR_API_KEY, address: "qa_\{random\}@\$MAILOSAUR_SERVER_ID\.mailosaur\.net" \}/);
  refused('{ service: mailtrap, inbox: 2564102, token: abc-written-here, address: "qa_{random}@shop.test" }', /mailbox\.token must be a \$VAR reference/);
  refused('{ service: mailosaur, server: abcd1234, key: $MAILOSAUR_API_KEY, token: $MAILTRAP_API_TOKEN, address: "qa_{random}@shop.test" }', /mailbox\.token is not a key of mailosaur's line: mailbox: \{ service: mailosaur,/);
  refused('{ service: custom }', /mailbox needs address for custom: mailbox: \{ service: custom, address: "qa_\{random\}@\$MAIL_DOMAIN" \}, its letters read by \.omniqa\/mailbox\.ts/);
});

test("an environment may say that it sits behind HTTP authentication, its password by a variable's name, and that its certificate is its own; an environment that says neither is as it was", () => {
  const env = { STAGE_USER: "team", STAGE_PASSWORD: "s3cret-word" };
  const p = parseProduct(`${minimal}  stage: { url: https://stage.demo.test, httpAuth: { username: preview, password: $STAGE_PASSWORD }, ownCertificate: true }\n  named: { url: https://b.demo.test, httpAuth: { username: $STAGE_USER, password: $STAGE_PASSWORD }, ownCertificate: false }\naccounts:\n  free: { email: free@demo.test, password: $STAGE_USER }\n`, env);
  assert.deepEqual([p.environments.stage?.httpAuth, p.environments.stage?.ownCertificate], [{ username: "preview", password: "s3cret-word" }, true]);
  assert.deepEqual(p.environments.named?.httpAuth, { username: "team", password: "s3cret-word" });
  // Neither word: neither key, so an environment compares as it always did. `ownCertificate: false` is the default said aloud.
  assert.deepEqual(["httpAuth" in (p.environments.staging ?? {}), "ownCertificate" in (p.environments.staging ?? {}), "ownCertificate" in (p.environments.named ?? {})], [false, false, false]);
  // What a redactor takes out of every line, transcript and report: the accounts' values and the sign-in of each such environment.
  assert.deepEqual(productSecrets(p).toSorted(), ["free@demo.test", "preview", "s3cret-word", "team"]);
  // The password is named, never written: product.yaml is a tracked file, and the models read it.
  assert.throws(() => parseProduct(`${minimal}  stage: { url: https://s.test, httpAuth: { username: preview, password: hunter22 } }\n`, env), /environments\.stage\.httpAuth\.password must be a \$VAR reference \(the name of an environment variable\): product\.yaml is tracked in git and shown to the models/);
  assert.throws(() => parseProduct(`${minimal}  stage: { url: https://s.test, httpAuth: { username: preview, password: $NOPE } }\n`, env), /environments\.stage\.httpAuth\.password references NOPE/);
  for (const written of ["{ username: preview }", "{ password: $STAGE_PASSWORD }", "preview", "[a, b]"]) assert.throws(() => parseProduct(`${minimal}  stage: { url: https://s.test, httpAuth: ${written} }\n`, env), /environments\.stage\.httpAuth must be \{ username, password \}/, written);
  assert.throws(() => parseProduct(`${minimal}  stage: { url: https://s.test, ownCertificate: "yes" }\n`, env), /environments\.stage\.ownCertificate must be true or false/);
  // The api fixture's own client has no word for such a certificate: the environment is asked through a page, and says so if told otherwise.
  assert.deepEqual([p.environments.stage?.api.mode, p.environments.named?.api.mode, p.environments.staging?.api.mode], ["page", "request", "request"]);
  assert.throws(() => parseProduct(`${minimal}  stage: { url: https://s.test, ownCertificate: true, api: { mode: request } }\n`, env), /environments\.stage\.api\.mode: request does not reach a site whose certificate is its own/);
});

test("the hosts a product links to are kept in .omniqa/approved-hosts.yaml, each with a switch that starts off: what a build found is added at the end of the file, and what its owner wrote there stays as it is", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-hosts-"));
  assert.deepEqual(await readHosts(dir), {});
  // A host is its name, whatever its case; a local one is its name and port, since another port is another service.
  assert.deepEqual(await addHosts(dir, ["mail.shop.test", "cdn.example.net", "MAIL.shop.test", "127.0.0.1:8025"]), ["127.0.0.1:8025", "cdn.example.net", "mail.shop.test"]);
  const file = join(dir, HOSTS_FILE);
  const text = await readFile(file, "utf8");
  assert.match(text, /^# The hosts this product links to or asks beside its own[^\n]*\n# Each starts switched off\. tests: true lets a test's steps open the host \(a mail catcher, a sign-in on another\n# host\)\.\n(?!#)/, "the head says what the one switch does, and no more");
  assert.match(text, /\nmail\.shop\.test:\n  tests: false\n/);
  assert.doesNotMatch(text, /security/);
  const off = { tests: false };
  assert.deepEqual(await readHosts(dir), { "127.0.0.1:8025": off, "cdn.example.net": off, "mail.shop.test": off });
  // Its owner switches one on, with a note; a later build adds what is new and leaves every line that was there.
  const edited = text.replace("mail.shop.test:\n  tests: false", "mail.shop.test:   # our mail catcher\n  tests: true");
  await writeFile(file, edited);
  assert.deepEqual(await addHosts(dir, ["mail.shop.test", "auth.shop.test"]), ["auth.shop.test"]);
  const after = await readFile(file, "utf8");
  assert.ok(after.startsWith(edited), "what was there is there, to the letter");
  assert.deepEqual([(await readHosts(dir))["mail.shop.test"], (await readHosts(dir))["auth.shop.test"]], [{ tests: true }, off]);
  assert.deepEqual(await addHosts(dir, ["mail.shop.test", "AUTH.shop.test"]), []);
  assert.equal(await readFile(file, "utf8"), after, "nothing new: the file is not written");
  // A switch left out is off; anything that is no switch is an error that names the file and the host.
  await writeFile(file, "one.test:\n  tests: true\ntwo.test: {}\n");
  assert.deepEqual(await readHosts(dir), { "one.test": { tests: true }, "two.test": off });
  // The switch an older OmniQA wrote for its security tests still loads, whatever it says, and is not read.
  await writeFile(file, "one.test:\n  tests: true\n  security: true\ntwo.test:\n  security: maybe\n");
  assert.deepEqual(await readHosts(dir), { "one.test": { tests: true }, "two.test": off });
  assert.deepEqual(switchedOn(await readHosts(dir)), ["one.test"]);
  for (const written of ["- one.test\n", "one.test: yes\n", "one.test:\n  tests: maybe\n"]) {
    await writeFile(file, written);
    await assert.rejects(readHosts(dir), /approved-hosts\.yaml: .*each host has tests: true or false$/s, written);
  }
});

test("approved-hosts.yaml takes hosts and nothing else: a url, a pattern or a path is refused by name, and a host the file's syntax would read otherwise is written quoted", async () => {
  const refused = (named: string) => new RegExp(`^Error: approved-hosts\\.yaml: ${JSON.stringify(named).replace(/[.*+?^$()|[\]\\/]/g, "\\$&")} is not a host: a name \\(auth\\.partner\\.example\\) or an address with its port \\(127\\.0\\.0\\.1:8025\\)$`);
  assert.throws(() => parseHosts("https://mail.test:\n  tests: true\n"), refused("https://mail.test"));
  assert.throws(() => parseHosts('"*.partner.test":\n  tests: true\n'), refused("*.partner.test"));
  assert.throws(() => parseHosts("mail.test/inbox:\n  tests: true\n"), refused("mail.test/inbox"));
  assert.deepEqual(parseHosts("mail.test:8025:\n  tests: true\nmy_service:\n  tests: false\n"), { "mail.test:8025": { tests: true }, my_service: { tests: false } });
  const dir = await mkdtemp(join(tmpdir(), "omniqa-hosts-"));
  // An IPv6 address starts with a bracket, which the file's syntax reads as a list: quoted, the file still loads.
  assert.deepEqual(await addHosts(dir, ["[::1]:8025", "mail.test"]), ["[::1]:8025", "mail.test"]);
  assert.match(await readFile(join(dir, HOSTS_FILE), "utf8"), /\n"\[::1\]:8025":\n  tests: false\nmail\.test:\n/);
  assert.deepEqual(Object.keys(await readHosts(dir)), ["[::1]:8025", "mail.test"]);
  // What is no host is not added, whatever a page linked to.
  assert.deepEqual(await addHosts(dir, ["bad host", "a/b", "ok.test"]), ["ok.test"]);
});

test("resolves $VAR references in accounts from env", () => {
  const p = parseProduct(
    `${minimal}
accounts:
  free: { email: $FREE_EMAIL, password: $FREE_PASSWORD }
`,
    { FREE_EMAIL: "a@b.c", FREE_PASSWORD: "pw" },
  );
  assert.deepEqual(p.accounts.free, { email: "a@b.c", password: "pw" });
});

test("names the missing env var", () => {
  assert.throws(() => parseProduct(`${minimal}\naccounts:\n  free: { email: $FREE_EMAIL }\n`, {}), /FREE_EMAIL/);
});

test("rejects a missing name, missing environments and an environment without url", () => {
  assert.throws(() => parseProduct(`environments: { s: { url: x } }`, {}), /name/);
  assert.throws(() => parseProduct(`name: D`, {}), /environments/);
  assert.throws(() => parseProduct(`name: D\nenvironments: { s: { explore: true } }`, {}), /environments\.s\.url/);
});

test("resolveEnvironmentUrl fills template placeholders", () => {
  const env = { url: "https://{branch}.dev.demo.test", tier: "dev" as const, replay: true, explore: true, mutations: true, deny: [] };
  assert.equal(resolveEnvironmentUrl(env, { branch: "feat-1" }), "https://feat-1.dev.demo.test");
  assert.throws(() => resolveEnvironmentUrl(env, {}), /branch/);
  assert.equal(resolveEnvironmentUrl({ ...env, url: "https://x" }, {}), "https://x");
});

test("loadProduct reads .omniqa/product.yaml", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-product-"));
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, ".omniqa", "product.yaml"), minimal);
  const p = await loadProduct(dir, {});
  assert.equal(p.name, "Demo");
});

test("selectEnvironment prefers the first exploring dev-tier environment, then the first exploring one, then the first, or the named one", () => {
  const p = parseProduct("name: D\nenvironments:\n  live: { url: https://d, tier: production }\n  old: { url: https://o.d, explore: false }\n  staging: { url: https://s.d }\n", {});
  assert.equal(selectEnvironment(p).name, "staging", "both tiers explore by default: a run that names no environment stays off production");
  assert.equal(selectEnvironment(p, "live").environment.url, "https://d");
  assert.equal(selectEnvironment(parseProduct("name: D\nenvironments:\n  old: { url: https://o.d, explore: false }\n  live: { url: https://d, tier: production }\n", {})).name, "live");
  assert.equal(selectEnvironment(parseProduct("name: D\nenvironments:\n  a: { url: https://a, explore: false }\n  b: { url: https://b, explore: false }\n", {})).name, "a");
  assert.equal(selectEnvironment(parseProduct(minimal, {})).name, "staging");
  assert.throws(() => selectEnvironment(p, "nope"), /unknown environment "nope".*live, old, staging/);
});

test("tierEnvironment takes the named environment of a tier, else its first exploring one, else its first; none when the product has no such tier", () => {
  const p = parseProduct("name: D\nenvironments:\n  stage: { url: https://s, explore: false }\n  qa: { url: https://q }\n  live: { url: https://l, tier: production, explore: false }\n  shadow: { url: https://sh, tier: production }\n", {});
  assert.equal(tierEnvironment(p, "dev")?.name, "qa");
  assert.equal(tierEnvironment(p, "dev", "stage")?.name, "stage");
  assert.equal(tierEnvironment(p, "dev", "live")?.name, "qa", "a name of the other tier leaves this tier's default");
  assert.equal(tierEnvironment(p, "prod")?.name, "shadow");
  assert.equal(tierEnvironment(p, "prod", "live")?.environment.explore, false);
  assert.equal(tierEnvironment(parseProduct(minimal, {}), "prod"), undefined);
  assert.throws(() => tierEnvironment(p, "dev", "nope"), /unknown environment "nope"; known: stage, qa, live, shadow/);
});

test("crawl settings default to a small logged-in crawl with the risky routes excluded", () => {
  assert.deepEqual(parseProduct(minimal, {}).crawl, { maxPages: 50, maxDepth: 3, exclude: DEFAULT_CRAWL_EXCLUDES, loginPath: "/login", seeds: [] });
  assert.ok(DEFAULT_CRAWL_EXCLUDES.includes("/api/"), "api endpoints are not pages");
  const withAccount = parseProduct(`${minimal}accounts:\n  free: { email: a@b.c, password: pw }\n`, {});
  assert.equal(withAccount.crawl.account, "free");
});

test("the crawl section may name what a signed-in visitor alone sees, a page or a text: without it a sign-in is judged as before", () => {
  const withSign = (sign: string) => parseProduct(`${minimal}crawl: { signed_in: ${sign} }\n`, {}).crawl.signedIn;
  assert.deepEqual([withSign("/account"), withSign('"Sign out"')], ["/account", "Sign out"]);
  assert.equal("signedIn" in parseProduct(minimal, {}).crawl, false);
  for (const written of ['""', "[a]", "12", "true"]) assert.throws(() => withSign(written), /crawl\.signed_in must be a path \("\/account"\) or a text \("Sign out"\) that a signed-in visitor alone sees/, written);
});

test("crawl settings are read from the crawl section and validated", () => {
  const p = parseProduct(`${minimal}accounts:\n  free: { email: a@b.c, password: pw }\n  pro: { email: p@b.c, password: pw }\ncrawl:\n  max_pages: 10\n  max_depth: 1\n  exclude: [/admin]\n  account: pro\n  login_path: /signin\n  seeds: [/chips, /settings]\n`, {});
  assert.deepEqual(p.crawl, { maxPages: 10, maxDepth: 1, exclude: [...DEFAULT_CRAWL_EXCLUDES, "/admin"], account: "pro", loginPath: "/signin", seeds: ["/chips", "/settings"] });
  assert.throws(() => parseProduct(`${minimal}crawl: { max_pages: 0 }\n`, {}), /crawl\.max_pages must be a positive integer/);
  assert.throws(() => parseProduct(`${minimal}crawl: { account: nope }\n`, {}), /crawl\.account "nope" is not in accounts/);
});

test("environment tiers and the mutations switch default to dev and true, and are validated", () => {
  const p = parseProduct("name: D\nenvironments:\n  prod: { url: https://d, tier: production, mutations: false }\n  staging: { url: https://s.d, tier: dev }\n", {});
  assert.equal(p.environments.prod?.tier, "prod");
  assert.equal(p.environments.prod?.mutations, false);
  assert.equal(p.environments.prod?.explore, true, "production explores by default, like dev");
  assert.deepEqual(p.environments.staging, { url: "https://s.d", tier: "dev", replay: true, noReplay: [], explore: true, mutations: true, deny: [], cookies: [], localStorage: [], api: { mode: "request" } });
  assert.equal(parseProduct("name: D\nenvironments:\n  prod: { url: https://d, tier: production, explore: false }\n", {}).environments.prod?.explore, false, "explore: false is the per-environment switch to replay only");
  assert.throws(() => parseProduct("name: D\nenvironments: { s: { url: x, tier: live } }", {}), /product\.yaml: environments\.s\.tier must be prod or dev/);
  assert.throws(() => parseProduct("name: D\nenvironments: { s: { url: x, mutations: no } }", {}), /environments\.s\.mutations must be true or false/);
});

test("replay defaults to on, on both tiers and whether or not the model may explore; off (agentic runs) is a line's to say, and with explore off it is an error naming the environment", () => {
  const p = parseProduct("name: D\nenvironments:\n  staging: { url: https://s.d }\n  prod: { url: https://d, tier: production }\n  frozen: { url: https://f.d, explore: false }\n  agentic: { url: https://a.d, replay: false }\n", {});
  assert.equal(p.environments.staging?.replay, true, "the recordings replay: a model is asked only for a step without one or one that misses");
  assert.equal(p.environments.prod?.replay, true, "on both tiers");
  assert.equal(p.environments.frozen?.replay, true, "a replay-only environment too");
  assert.equal(p.environments.agentic?.replay, false, "replay: false: every step plans and every assert verifies through the models");
  assert.throws(() => parseProduct("name: D\nenvironments:\n  prod: { url: https://d, replay: false, explore: false }\n", {}), /product\.yaml: environments\.prod: replay: false needs explore: true \(every step plans through the model, which explore: false forbids\), so nothing could run; set replay: true or explore: true/);
  assert.throws(() => parseProduct("name: D\nenvironments: { s: { url: x, replay: off } }", {}), /environments\.s\.replay must be true or false/);
});

test("replay is said per device: a device its line names replays or plans as the line says and one it does not name replays; one value is every device's, and so is an environment's without explore; false for a device needs explore", () => {
  const p = parseProduct("name: D\nenvironments:\n  staging: { url: https://s.d, replay: { desktop: false, mobile: true } }\n  frozen: { url: https://f.d, explore: false, replay: { desktop: true } }\n  short: { url: https://c.d, replay: false }\n  plain: { url: https://p.d }\n  none: { url: https://n.d, replay: {} }\n", {});
  assert.deepEqual(p.environments.staging?.replay, { desktop: false, mobile: true });
  assert.equal(p.environments.frozen?.replay, true, "without explore every device replays, whichever its line names");
  const on = (env: string, device: string): boolean => replays(p.environments[env]!, device, "@cart");
  assert.deepEqual([on("staging", "desktop"), on("staging", "mobile"), on("staging", "firefox")], [false, true, true], "a device the line does not name replays");
  assert.deepEqual([on("frozen", "desktop"), on("frozen", "mobile")], [true, true], "a replay-only environment replays on every device");
  assert.deepEqual([on("short", "desktop"), on("short", "mobile")], [false, false], "one value is every device's");
  assert.deepEqual([on("plain", "desktop"), on("plain", "mobile")], [true, true]);
  assert.deepEqual(["staging", "frozen", "short", "plain", "none"].map((env) => replayWords(p.environments[env]!)), ["desktop off, mobile on", "on", "off", "on", "on"], "as omniqa status says it, a line that names no device too");
  assert.throws(() => parseProduct("name: D\nenvironments:\n  prod: { url: https://d, explore: false, replay: { desktop: true, mobile: false } }\n", {}), /product\.yaml: environments\.prod: replay: false for mobile needs explore: true \(every step plans through the model, which explore: false forbids\), so nothing could run; set replay: true or explore: true/);
  assert.throws(() => parseProduct("name: D\nenvironments: { s: { url: x, replay: { desktop: sometimes } } }", {}), /environments\.s\.replay\.desktop must be true or false/);
  assert.throws(() => parseProduct("name: D\nenvironments: { s: { url: x, replay: [desktop] } }", {}), /environments\.s\.replay must be true or false, or a device's name with true or false each: \{ desktop: false, mobile: true \}/);
});

test("noReplay names the groups whose tests never replay on an environment: a list of tags, empty where the line is absent, said after the words of replay; a tag needs explore, as replay: false does", () => {
  const p = parseProduct('name: D\nenvironments:\n  prod:\n    url: https://d\n    tier: prod\n    replay: true\n    noReplay: ["@paywall", "@chat-quality"]\n  staging: { url: https://s.d, replay: { desktop: false, mobile: true }, noReplay: ["@paywall"] }\n  agentic: { url: https://a.d, replay: false, noReplay: ["@paywall"] }\n  frozen: { url: https://f.d, explore: false, noReplay: [] }\n  plain: { url: https://p.d }\n', {});
  assert.deepEqual(Object.values(p.environments).map((e) => e.noReplay), [["@paywall", "@chat-quality"], ["@paywall"], ["@paywall"], [], []], "each environment has its own");
  assert.deepEqual(Object.values(p.environments).map((e) => replayWords(e)), ["on, @paywall off, @chat-quality off", "desktop off, mobile on, @paywall off", "off", "on", "on"], "as omniqa status says it; where nothing replays the groups add nothing");
  const on = (env: string, group: string): boolean[] => ["desktop", "mobile"].map((device) => replays(p.environments[env]!, device, group));
  assert.deepEqual([on("prod", "@paywall"), on("prod", "@chat-quality")], [[false, false], [false, false]], "a group it names, on every device");
  assert.deepEqual([on("prod", "@cart"), on("prod", "untagged")], [[true, true], [true, true]], "no other group, nor the tests without a tag");
  assert.deepEqual([on("staging", "@paywall"), on("staging", "@cart")], [[false, false], [false, true]], "on a device that replays too");
  assert.deepEqual(on("plain", "@paywall"), [true, true], "one environment's line says nothing of another's");
  for (const [line, problem] of [
    ['noReplay: ["@chat", "paywall"]', /product\.yaml: environments\.prod\.noReplay: the tag "paywall" must be @ and lowercase letters, digits and dashes \(@auth, @check-out\)$/],
    ['noReplay: ["@Paywall"]', /environments\.prod\.noReplay: the tag "@Paywall" must be @ and/],
    ['noReplay: ["*mobile"]', /environments\.prod\.noReplay: the tag "\*mobile" must be @ and/],
    ['noReplay: "@paywall"', /product\.yaml: environments\.prod\.noReplay must be a list of strings$/],
    ["noReplay: [1]", /environments\.prod\.noReplay must be a list of strings$/],
    ["noReplay: { desktop: true }", /environments\.prod\.noReplay must be a list of strings$/],
    ['explore: false, noReplay: ["@paywall"]', /product\.yaml: environments\.prod: noReplay needs explore: true \(the model plans every step of these tests, which explore: false forbids\), so none of them could run; leave noReplay out or set explore: true$/],
  ] as const) assert.throws(() => parseProduct(`name: D\nenvironments:\n  prod: { url: https://d, ${line} }\n`, {}), problem, line);
});

test("productForModels drops the comment of a line that sets tier, explore, mutations, replay or noReplay, which may describe a value since flipped, and keeps every other comment", () => {
  const text = "name: Shop   # the shop\nenvironments:\n  prod:\n    url: https://shop.test   # live\n    tier: production      # first runs, heals and generated tests land here\n    explore: true         # replay only; override per run with --allow-explore prod\n    mutations: true # read-only: never clicks a button\n    replay: false #off\n    noReplay: [\"@chat\"]   # none yet\n    # mutations: false    # an example, commented out\n    deny: [/checkout]   # never acted on\n";
  assert.equal(productForModels(text), "name: Shop   # the shop\nenvironments:\n  prod:\n    url: https://shop.test   # live\n    tier: production\n    explore: true\n    mutations: true\n    replay: false\n    noReplay: [\"@chat\"]\n    # mutations: false    # an example, commented out\n    deny: [/checkout]   # never acted on\n");
  assert.deepEqual(parseProduct(productForModels(text), {}).environments.prod, parseProduct(text, {}).environments.prod, "the values stay");
});

test("an environment may name the app each device platform opens there", () => {
  const p = parseProduct("name: D\nenvironments:\n  staging:\n    url: https://s\n    apps: { ios: com.example.staging, android: /builds/staging.apk }\n  prod: { url: https://p }\n", {});
  assert.deepEqual(p.environments.staging?.apps, { ios: "com.example.staging", android: "/builds/staging.apk" });
  assert.equal("apps" in (p.environments.prod ?? {}), false, "no apps key unless set");
  assert.throws(() => parseProduct("name: D\nenvironments:\n  s: { url: https://s, apps: { windows: x } }\n", {}), /product\.yaml: environments\.s\.apps\.windows is not a platform; known: ios, android, macos, linux/);
  assert.throws(() => parseProduct("name: D\nenvironments:\n  s: { url: https://s, apps: { ios: 3 } }\n", {}), /product\.yaml: environments\.s\.apps\.ios must be a bundle id, package name or build path/);
  assert.throws(() => parseProduct("name: D\nenvironments:\n  s: { url: https://s, apps: [x] }\n", {}), /product\.yaml: environments\.s\.apps must be a mapping of platform to app/);
});

test("repos, test_repos and docs are optional source lists", () => {
  const p = parseProduct("name: D\nenvironments: { s: { url: https://s } }\nrepos: [../web, https://x/y.git]\ntest_repos: [https://x/e2e.git]\ndocs: [./docs]\n", {});
  assert.deepEqual([p.repos, p.test_repos, p.docs], [["../web", "https://x/y.git"], ["https://x/e2e.git"], ["./docs"]]);
  assert.equal("repos" in parseProduct("name: D\nenvironments: { s: { url: https://s } }\n", {}), false);
  assert.equal("test_repos" in parseProduct("name: D\nenvironments: { s: { url: https://s } }\n", {}), false);
  assert.throws(() => parseProduct("name: D\nenvironments: { s: { url: https://s } }\nrepos: x\n", {}), /product\.yaml: repos must be a list of strings/);
  assert.throws(() => parseProduct("name: D\nenvironments: { s: { url: https://s } }\ntest_repos: x\n", {}), /product\.yaml: test_repos must be a list of strings/);
});

const HEAD = "# The accounts OmniQA signs in with: what each sign-in takes, an email, a username or a phone, with a password or a one-time code (code).\n# A password or a code names a variable of .env and is never written here; who signs in may be written as it is.\n# environments: [prod] names the environments an account exists on; an account without it is on every one.\n# On an environment that allows mutations, a test may change or delete what these accounts own.\n";

test("the accounts of .omniqa/test-accounts.yaml are read where product.yaml is: the file alone, product.yaml alone as an older version wrote it, both with the file winning on a name they share, and the comments of product.yaml kept", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-accounts-"));
  await mkdir(join(dir, ".omniqa"));
  const product = "name: Demo   # the demo\nenvironments:\n  staging:\n    url: https://staging.demo.test\n    tier: dev             # where first runs land\nroles: [member]\n# crawl:\n#   max_pages: 50\n";
  await writeFile(join(dir, ".omniqa", "product.yaml"), product);
  // No file: the text is product.yaml's own, to the letter.
  assert.equal(readProduct(dir), product);
  assert.deepEqual((await loadProduct(dir, {})).accounts, {});
  // The file alone.
  await writeFile(join(dir, ACCOUNTS_FILE), `${HEAD}demo: { email: $DEMO_EMAIL, password: $DEMO_PASSWORD }   # role member; values: README.md › Test users\n`);
  const env = { DEMO_EMAIL: "d@demo.test", DEMO_PASSWORD: "d-secret", FREE_EMAIL: "f@demo.test", FREE_PASSWORD: "f-secret", OLD_EMAIL: "o@demo.test" };
  const alone = await loadProduct(dir, env);
  assert.deepEqual(alone.accounts, { demo: { email: "d@demo.test", password: "d-secret" } });
  assert.equal(alone.crawl.account, "demo", "the crawl signs in as the file's first account");
  const merged = readProduct(dir);
  assert.match(merged, /^name: Demo +# the demo\n/, "a comment of product.yaml stays");
  assert.match(merged, /\n    tier: dev +# where first runs land\n/);
  assert.match(merged, /\n# crawl:\n#   max_pages: 50\n/);
  assert.match(merged, /\n  demo: \{ email: \$DEMO_EMAIL, password: \$DEMO_PASSWORD \} +# role member; values: README\.md › Test users\n/, "the account's line comes with its comment: a model reads the role there as it did in product.yaml");
  assert.doesNotMatch(merged, /d-secret|d@demo\.test/, "names, never values");
  // product.yaml alone, as an older version wrote it: an empty file changes nothing.
  const older = `${product}accounts:\n  free: { email: $FREE_EMAIL, password: $FREE_PASSWORD }   # role member\n  old: { email: $OLD_EMAIL }\n`;
  await writeFile(join(dir, ".omniqa", "product.yaml"), older);
  await writeFile(join(dir, ACCOUNTS_FILE), HEAD);
  assert.equal(readProduct(dir), older, "a file with no account leaves the text as it is");
  assert.deepEqual(Object.keys((await loadProduct(dir, env)).accounts), ["free", "old"]);
  // Both: every account is read, and the file's entry is the one read for a name they share, where product.yaml had it.
  await writeFile(join(dir, ACCOUNTS_FILE), `${HEAD}free: { email: $DEMO_EMAIL }   # role admin\ndemo: { email: $DEMO_EMAIL, password: $DEMO_PASSWORD }\n`);
  const both = await loadProduct(dir, env);
  assert.deepEqual(both.accounts, { free: { email: "d@demo.test" }, old: { email: "o@demo.test" }, demo: { email: "d@demo.test", password: "d-secret" } });
  assert.equal(both.crawl.account, "free", "the first account stays the first");
  assert.match(readProduct(dir), /\n  free: \{ email: \$DEMO_EMAIL \} +# role admin\n/);
  assert.equal(mergeAccounts("name: D\nenvironments: { s: { url: https://s } }\naccounts: {}\n", "a: { phone: $A_PHONE }\n"), "name: D\nenvironments: { s: { url: https://s } }\naccounts:\n  a: { phone: $A_PHONE }\n", "the empty accounts: {} an older init wrote takes them");
});

test("a broken test-accounts.yaml stops with one line that names the file and the entry: no YAML, an account that is no mapping, a field that is no $NAME", () => {
  const product = "name: D\nenvironments: { s: { url: https://s } }\n";
  assert.throws(() => mergeAccounts(product, "demo: { email: $A\n"), /^Error: test-accounts\.yaml: [^\n]+; each account is a name with its fields \(whatever its sign-in takes\), each field the name of a variable of \.env: demo: \{ email: \$OMNIQA_DEMO_EMAIL, password: \$OMNIQA_DEMO_PASSWORD \}$/);
  assert.throws(() => mergeAccounts(product, "- demo\n"), /^Error: test-accounts\.yaml: each account is a name with its fields/);
  assert.throws(() => mergeAccounts(product, "demo: $DEMO\n"), /^Error: test-accounts\.yaml: demo: each account is a name with its fields/);
  assert.throws(() => mergeAccounts(product, "demo: { email: $DEMO_EMAIL, password: hunter22 }\n"), /^Error: test-accounts\.yaml: demo\.password must be \$NAME, the name of a variable of \.env in capitals: only who signs in \(email, username, login, user, phone\) is written as it is$/, "the value itself is not repeated");
  assert.throws(() => mergeAccounts(product, "demo: { phone: 15550001, code: $DEMO_CODE }\n"), /^Error: test-accounts\.yaml: demo\.phone must be \$NAME, the name of a variable of \.env in capitals, or the value in quotes$/);
  assert.throws(() => mergeAccounts(product, "demo: { email: $DEMO_EMAIL, environments: prod }\n"), /^Error: test-accounts\.yaml: demo\.environments must be a list of environment names: environments: \[prod\]$/);
  assert.throws(() => mergeAccounts(product, "demo: { email: $demo email }\n"), /^Error: test-accounts\.yaml: demo\.email must be \$NAME/);
  assert.throws(() => mergeAccounts(product, "demo: { email: $demo_email }\n"), /^Error: test-accounts\.yaml: demo\.email must be \$NAME/, "a name the keys step would not read off the file");
});

test("an account may write who signs in as it is and name the environments it exists on: a password or a code stays a variable, environments is no field and no secret, the line's comment is its note, and a name that is no environment stops the load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-accounts-"));
  await mkdir(join(dir, ".omniqa"));
  await writeFile(join(dir, ".omniqa", "product.yaml"), "name: D\nenvironments:\n  prod: { url: https://d.example, tier: prod }\n  dev: { url: https://dev.d.example }\n");
  await writeFile(join(dir, ACCOUNTS_FILE), `${HEAD}pro: { username: "pro user", password: $PRO_PASSWORD, environments: [prod] }   # role member; a preloaded subscription\nfree: { email: $FREE_EMAIL, password: $FREE_PASSWORD }\n`);
  const env = { PRO_PASSWORD: "p-secret", FREE_EMAIL: "f@d.example", FREE_PASSWORD: "f-secret" };
  const p = await loadProduct(dir, env);
  assert.deepEqual(p.accounts, { pro: { username: "pro user", password: "p-secret" }, free: { email: "f@d.example", password: "f-secret" } });
  assert.deepEqual(p.accountEnvironments, { pro: ["prod"] });
  assert.deepEqual([accountOn(p, "pro", "prod"), accountOn(p, "pro", "dev"), accountOn(p, "free", "dev")], [true, false, true], "an account that names no environment is on every one");
  assert.ok(!productSecrets(p).includes("prod"), "where an account exists is no value to hide");
  assert.deepEqual(await readAccounts(dir), { pro: { password: "PRO_PASSWORD" }, free: { email: "FREE_EMAIL", password: "FREE_PASSWORD" } }, "the variables, which .env.example and the keys step name: a value written as it is is none");
  assert.deepEqual(accountNotes(readProduct(dir)), { pro: "role member; a preloaded subscription" });
  assert.deepEqual([describeAccount(p, "pro", "role member; a preloaded subscription"), describeAccount(p, "free")], ["pro (username, password; on prod only; role member; a preloaded subscription)", "free (email, password)"], "what a model reads of an account: field names, where it exists, its note; never a value");
  await writeFile(join(dir, ACCOUNTS_FILE), "pro: { username: pro, password: $PRO_PASSWORD, environments: [staging] }\n");
  await assert.rejects(loadProduct(dir, env), /^Error: product\.yaml: accounts\.pro\.environments names staging, which is not an environment \(prod, dev\)$/);
});

test("addAccounts writes accounts to test-accounts.yaml as variable names, with the file's head the first time; what its owner wrote there stays to the letter, and a name the file has is left as it is", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-accounts-"));
  assert.deepEqual(await readAccounts(dir), {}, "no file, no account");
  assert.deepEqual(await addAccounts(dir, [{ name: "demo", fields: { email: "OMNIQA_DEMO_EMAIL", password: "OMNIQA_DEMO_PASSWORD" }, note: "role member; values: README.md › Test users" }]), ["demo"]);
  assert.deepEqual(await readAccounts(dir), { demo: { email: "OMNIQA_DEMO_EMAIL", password: "OMNIQA_DEMO_PASSWORD" } }, "the file's accounts, each field as the name of its variable");
  const file = join(dir, ACCOUNTS_FILE);
  const text = await readFile(file, "utf8");
  assert.equal(text, `${HEAD}demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }   # role member; values: README.md › Test users\n`);
  const edited = text.replace("role member", "role admin");
  await writeFile(file, edited);
  assert.deepEqual(await addAccounts(dir, [{ name: "demo", fields: { email: "X" } }, { name: "QA lead 2", fields: { phone: "OMNIQA_ACCOUNT_2_PHONE", code: "OMNIQA_ACCOUNT_2_CODE" }, note: "role member\nvalues: a\nb" }, { name: "true", fields: { email: "T" } }]), ["QA lead 2", "true"]);
  const after = await readFile(file, "utf8");
  assert.equal(after, `${edited}"QA lead 2": { phone: $OMNIQA_ACCOUNT_2_PHONE, code: $OMNIQA_ACCOUNT_2_CODE }   # role member values: a b\n"true": { email: $T }\n`, "a name YAML would read otherwise is quoted, a note stays on its line, and an account holds whatever its sign-in takes");
  await writeFile(join(dir, ".omniqa", "product.yaml"), "name: D\nenvironments: { s: { url: https://s } }\n");
  assert.deepEqual(Object.keys((await loadProduct(dir, { OMNIQA_DEMO_EMAIL: "e", OMNIQA_DEMO_PASSWORD: "p", OMNIQA_ACCOUNT_2_PHONE: "+1", OMNIQA_ACCOUNT_2_CODE: "0000", T: "t" })).accounts), ["demo", "QA lead 2", "true"]);
  assert.deepEqual(await addAccounts(dir, [{ name: "demo", fields: { email: "X" } }]), []);
  assert.equal(await readFile(file, "utf8"), after, "nothing new: the file is not written");
  assert.deepEqual(await addAccounts(dir, [{ name: "pro", values: { username: "pro \"3\"" }, fields: { password: "PRO_PASSWORD" }, environments: ["prod"], note: "role member; from e2e › config.ts" }]), ["pro"]);
  assert.equal(await readFile(file, "utf8"), `${after}pro: { username: "pro \\"3\\"", password: $PRO_PASSWORD, environments: [prod] }   # role member; from e2e › config.ts\n`, "who signs in as it is, in quotes; then the variables; then where the account exists");
});

test("an environment's tier is prod, and production is read as prod", () => {
  const of = (tier: string) => parseProduct(`name: Shop\nenvironments:\n  live:\n    url: https://shop.example\n    tier: ${tier}\n`, {}).environments.live?.tier;
  assert.equal(of("prod"), "prod");
  assert.equal(of("production"), "prod");
  assert.throws(() => of("stage"), /environments\.live\.tier must be prod or dev/);
});
