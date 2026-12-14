import { test } from "node:test";
import assert from "node:assert/strict";
import type { VisualPages } from "@omniqa/core";
import { slugOf, visualPageList } from "../src/visual/pages.ts";

const env = "https://shop.example.com";
const file = (o: Partial<VisualPages> = {}): VisualPages => ({ sitemap: true, translations: ["/"], pages: [], exclude: [], mask: [], schedule: {}, ...o });
/** A fetch over fixed texts: an unknown url answers like a 404. */
const site = (texts: Record<string, string>) => async (url: string): Promise<string> => {
  if (texts[url] === undefined) throw new Error("HTTP 404");
  return texts[url];
};

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <loc>https://shop.example.com/</loc>
    <xhtml:link rel="alternate" hreflang="en" href="https://shop.example.com/"/>
    <xhtml:link rel="alternate" hreflang="fr" href="https://shop.example.com/fr/"/>
    <xhtml:link rel="alternate" hreflang="de" href="https://shop.example.de/"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="https://shop.example.com/"/>
  </url>
  <url><loc>https://shop.example.com/products/</loc><xhtml:link rel="alternate" hreflang="fr" href="https://shop.example.com/fr/products/"/></url>
  <url><loc><![CDATA[https://shop.example.com/search?q=a&amp;b]]></loc></url>
  <url><loc>https://shop.example.com/blog/first-post</loc></url>
</urlset>`;

test("slugOf drops the scheme, the trailing slash and the host, and writes / as -; the site root keeps its host", () => {
  assert.equal(slugOf("https://shop.example.com/"), "shop.example.com");
  assert.equal(slugOf("https://shop.example.com"), "shop.example.com");
  assert.equal(slugOf("http://shop.example.com/help/returns/"), "help-returns");
  assert.equal(slugOf("https://shop.example.de/products"), "products");
});

test("the sitemap's pages in its order, then the language versions it names for the translated paths, then the listed pages; excluded paths left out", async () => {
  const list = await visualPageList(file({ pages: [{ path: "/de/", lang: "de" }, { path: "/about" }], exclude: ["/blog"] }), env, site({ "https://shop.example.com/sitemap.xml": sitemap }));
  assert.deepEqual(list.pages, [
    { url: "https://shop.example.com/", slug: "shop.example.com" },
    { url: "https://shop.example.com/products/", slug: "products" },
    { url: "https://shop.example.com/search?q=a&b", slug: "search?q=a&b" },
    { url: "https://shop.example.com/fr/", slug: "fr", lang: "fr" },
    { url: "https://shop.example.de/", slug: "shop.example.de", lang: "de" },
    { url: "https://shop.example.com/de/", slug: "de", lang: "de" },
    { url: "https://shop.example.com/about", slug: "about" },
  ]);
  assert.deepEqual(list.notes, []);
  const products = await visualPageList(file({ translations: ["/products/"] }), env, site({ "https://shop.example.com/sitemap.xml": sitemap }));
  assert.deepEqual(products.pages.slice(4), [{ url: "https://shop.example.com/fr/products/", slug: "fr-products", lang: "fr" }]);
});

test("a sitemap index is followed one level, a compressed sitemap is named and left out, and a page whose file name is taken is named", async () => {
  const index = `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://shop.example.com/pages.xml</loc></sitemap><sitemap><loc>https://shop.example.com/old.xml.gz</loc></sitemap></sitemapindex>`;
  const pages = `<urlset><url><loc>https://shop.example.com/help</loc></url><url><loc>https://shop.example.com/help/</loc></url></urlset>`;
  const list = await visualPageList(file(), env, site({ "https://shop.example.com/sitemap.xml": index, "https://shop.example.com/pages.xml": pages }));
  assert.deepEqual(list.pages, [{ url: "https://shop.example.com/help", slug: "help" }]);
  assert.deepEqual(list.notes, ["https://shop.example.com/old.xml.gz is left out: a compressed sitemap is not read", 'https://shop.example.com/help/ is left out: its file name "help" is https://shop.example.com/help\'s']);
});

test("without the sitemap the listed pages alone, on the environment's url; a sitemap that cannot be read or lists nothing stops the run", async () => {
  const list = await visualPageList(file({ sitemap: false, pages: [{ path: "/" }, { path: "https://other.example.org/x" }] }), `${env}/app/`, site({}));
  assert.deepEqual(list.pages, [{ url: "https://shop.example.com/", slug: "shop.example.com" }, { url: "https://other.example.org/x", slug: "x" }]);
  const instead = "; with sitemap: false in the pages file, the pages listed under pages: are captured instead";
  await assert.rejects(visualPageList(file(), env, site({})), { message: `could not read https://shop.example.com/sitemap.xml: HTTP 404${instead}` }, "a product without a sitemap: what lists its pages instead");
  await assert.rejects(visualPageList(file(), env, site({ "https://shop.example.com/sitemap.xml": "<urlset></urlset>" })), { message: `https://shop.example.com/sitemap.xml lists no page${instead}` });
});

test("the pages' own language is the hreflang of the alternate that names an entry's own url, else en", async () => {
  const es = `<urlset xmlns:xhtml="http://www.w3.org/1999/xhtml"><url><loc>https://shop.example.com/</loc><xhtml:link rel="alternate" hreflang="x-default" href="https://shop.example.com/"/><xhtml:link rel="alternate" hreflang="ES" href="https://shop.example.com/"/></url></urlset>`;
  assert.equal((await visualPageList(file(), env, site({ "https://shop.example.com/sitemap.xml": es }))).primaryLang, "es");
  assert.equal((await visualPageList(file({ sitemap: false, pages: [{ path: "/" }] }), env, site({}))).primaryLang, "en");
});
