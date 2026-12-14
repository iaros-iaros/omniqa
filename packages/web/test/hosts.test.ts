import { test } from "node:test";
import assert from "node:assert/strict";
import { hostPatterns, linkedHostsOf, linkedPatterns } from "../src/hosts.ts";

test("hostPatterns: the url's host and the hosts under its registrable domain; an address or localhost alone", () => {
  assert.deepEqual(hostPatterns("https://www.shop.example/cart?x=1"), ["(^|\\.)shop\\.example:\\d+$"]);
  assert.deepEqual(hostPatterns("https://shop.example"), ["(^|\\.)shop\\.example:\\d+$"]);
  assert.deepEqual(hostPatterns("http://127.0.0.1:3000"), ["^127\\.0\\.0\\.1:\\d+$"]);
  assert.deepEqual(hostPatterns("http://localhost:3000/"), ["^localhost:\\d+$"]);
  // A country's second level (co.uk, com.au) is not the product's: the product is the label before it.
  assert.deepEqual(hostPatterns("https://www.shop.co.uk"), ["(^|\\.)shop\\.co\\.uk:\\d+$"]);
  assert.deepEqual(hostPatterns("https://shop.com.au/x"), ["(^|\\.)shop\\.com\\.au:\\d+$"]);
  assert.deepEqual(hostPatterns("https://app.shop.nl"), ["(^|\\.)shop\\.nl:\\d+$"], "a two-letter top level alone changes nothing");
  // Under a suffix a hosting company hands out, the neighbours are other people's products: the app's own host alone.
  assert.deepEqual(hostPatterns("https://shop.vercel.app/x"), ["^shop\\.vercel\\.app:\\d+$"]);
  assert.deepEqual(hostPatterns("https://abc.execute-api.eu-west-1.amazonaws.com"), ["^abc\\.execute-api\\.eu-west-1\\.amazonaws\\.com:\\d+$"]);
  // Where a registrable domain starts is the public suffix list's to say: a shared domain or a country's second level that no short list of names holds is not the product's, and its neighbours there are other people's sites.
  assert.deepEqual(hostPatterns("https://myshop.myshopify.com/admin"), ["(^|\\.)myshop\\.myshopify\\.com:\\d+$"]);
  assert.deepEqual(hostPatterns("https://myapp.supabase.co"), ["(^|\\.)myapp\\.supabase\\.co:\\d+$"]);
  assert.deepEqual(hostPatterns("https://www.myapp.or.jp"), ["(^|\\.)myapp\\.or\\.jp:\\d+$"]);
  assert.deepEqual(hostPatterns("https://api.myshop.myshopify.com"), ["(^|\\.)myshop\\.myshopify\\.com:\\d+$"], "the shop's own subdomains are the shop's");
  // The list's two special rules: every name under ck is a suffix but www.ck, which is a site.
  assert.deepEqual(hostPatterns("https://app.shop.co.ck"), ["(^|\\.)shop\\.co\\.ck:\\d+$"]);
  assert.deepEqual(hostPatterns("https://app.www.ck"), ["(^|\\.)www\\.ck:\\d+$"]);
  // A name of another script is matched as the browser sends it; a suffix itself is that host alone; a name the list does not know (a company's own network) has its last label as its suffix.
  assert.deepEqual(hostPatterns("https://shop.\u516c\u53f8.cn"), ["(^|\\.)shop\\.xn--55qx5d\\.cn:\\d+$"]);
  assert.deepEqual(hostPatterns("https://myshopify.com"), ["^myshopify\\.com:\\d+$"]);
  assert.deepEqual(hostPatterns("https://app.corp.internal"), ["(^|\\.)corp\\.internal:\\d+$"]);
  const [pattern] = hostPatterns("https://www.shop.example");
  const re = new RegExp(pattern as string);
  assert.deepEqual(["shop.example:443", "api.shop.example:443", "www.shop.example:8443", "notshop.example:443", "shop.example.evil.test:443"].map((h) => re.test(h)), [true, true, true, false, false]);
});

test("the hosts a product links to or asks, beside its own: a name without its port, an address or localhost with it; switched on, a host is itself and no neighbour", () => {
  const requests = ["https://www.shop.example/app.js", "https://api.shop.example:8443/v1/items", "https://cdn.assets.test/lib.js?v=3", "https://CDN.assets.test/font.woff", "http://127.0.0.1:8025/api/messages", "http://localhost:9000/sso", "data:text/plain,x", "not a url"];
  const outbound = ["partner.test", "blog.shop.example", "localhost", "10.0.0.7", "none", ""];
  // The product's own hosts are none of them, whatever the port; a local link names no port, so it names no service.
  assert.deepEqual(linkedHostsOf("https://www.shop.example", requests, outbound), ["127.0.0.1:8025", "cdn.assets.test", "localhost:9000", "partner.test"]);
  // A product on an address: every port of that address is the product (hostPatterns), so none of them is a linked host.
  assert.deepEqual(linkedHostsOf("http://127.0.0.1:3000", ["http://127.0.0.1:3000/api", "http://127.0.0.1:8025/api/messages", "http://localhost:8025/"], []), ["localhost:8025"]);
  const [name, local] = linkedPatterns(["auth.partner.test", "127.0.0.1:8025"]).map((pattern) => new RegExp(pattern));
  assert.deepEqual(["auth.partner.test:443", "auth.partner.test:8443", "www.partner.test:443", "evilauth.partner.test:443", "auth.partner.test.evil.test:443"].map((host) => name!.test(host)), [true, true, false, false, false]);
  assert.deepEqual(["127.0.0.1:8025", "127.0.0.1:80251", "127.0.0.1:9000"].map((host) => local!.test(host)), [true, false, false]);
});
