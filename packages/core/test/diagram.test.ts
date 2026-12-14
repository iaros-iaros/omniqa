import { test } from "node:test";
import assert from "node:assert/strict";
import { kindTitle, renderSchemeSvg, SCHEME_IMAGE } from "../src/diagram.ts";

const part = (name: string, kind: string) => ({ name, kind, responsibilities: `${name}.`, citations: [] });
const link = (from: string, to: string) => ({ from, to, how: "", endpoints: [], citations: [] });
const cardY = (svg: string, name: string): number => Number(/<rect class="card" x="[\d.]+" y="([\d.]+)"[^>]*\/>\n<text class="name"[^>]*>NAME<\/text>/.exec(svg.replace(new RegExp(`>${name}</text>`), ">NAME</text>"))?.[1]);
const edges = (svg: string): string[] => [...svg.matchAll(/<path class="edge" [^>]*\/>/g)].map((m) => m[0]);
const height = (svg: string): number => Number(/ height="(\d+)"/.exec(svg)?.[1]);

test("the parts are cards in columns by kind: frontend, backend, then datastore, third party and any other kind stacked in the last; the file lives next to the scheme", () => {
  const svg = renderSchemeSvg({ parts: [part("web", "frontend"), part("api", "backend"), part("pg", "datastore"), part("stripe", "thirdparty"), part("queue", "broker")], connections: [link("web", "api"), link("api", "pg"), link("api", "stripe"), link("api", "queue")] });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="\d+" viewBox="0 0 \d+ \d+" role="img" aria-label="How the parts connect">\n<title>How the parts connect<\/title>\n<style>[^\n]*@media \(prefers-color-scheme:light\)\{[^\n]*<\/style>\n<defs><marker id="arrow"/);
  const heads = [...svg.matchAll(/<text class="head accent" x="(\d+)" y="(\d+)">([^<]+)<\/text>/g)].map((m) => ({ title: m[3], x: Number(m[1]), y: Number(m[2]) }));
  assert.deepEqual(heads.map((h) => h.title), ["FRONTEND", "BACKEND", "DATASTORE", "THIRD PARTY", "BROKER"]);
  assert.ok(heads[0]!.x < heads[1]!.x && heads[1]!.x < heads[2]!.x, "three columns left to right");
  assert.ok(heads[2]!.x === heads[3]!.x && heads[3]!.x === heads[4]!.x && heads[2]!.y < heads[3]!.y && heads[3]!.y < heads[4]!.y, "the datastore, the third party and the broker share the last column, in that order");
  assert.match(svg, /<g class="k-thirdparty">\n<rect class="panel" [^>]*rx="12"\/>\n<text class="head accent" [^>]*>THIRD PARTY<\/text>\n<rect class="card" [^>]*rx="8"\/>\n<text class="name" x="[\d.]+" y="[\d.]+" dy="0\.35em" text-anchor="middle">stripe<\/text>\n<circle class="dot accent" [^>]*r="3\.5"\/>\n<\/g>/);
  assert.match(svg, /<g class="k-other">\n[^\n]*\n<text class="head accent" [^>]*>BROKER<\/text>/, "a kind outside the four takes the plain colors");
  assert.match(svg, /\.k-frontend \.accent\{fill:#60a5fa\}[^\n]*@media \(prefers-color-scheme:light\)\{[^\n]*\.k-frontend \.accent\{fill:#0969da\}/, "dark by default, light where the system prefers it");
  assert.equal(edges(svg).length, 4);
  assert.ok(edges(svg).every((e) => e.endsWith(' marker-end="url(#arrow)"/>') && !e.includes("marker-start")), "every arrow points at the part called");
  assert.equal(svg.indexOf("<path class=\"edge\"") < svg.indexOf("<g class="), true, "arrows are drawn under the cards");
  assert.equal(SCHEME_IMAGE, ".omniqa/knowledge/scheme.svg");
  assert.deepEqual(["frontend", "thirdparty", "broker"].map(kindTitle), ["Frontend", "Third party", "Broker"]);
});

test("a pair of connections is one arrow with two heads, a connection against the flow has its head at the start; a part the scheme does not list, a part connected to itself and a repeated connection draw nothing extra", () => {
  const parts = [part("web", "frontend"), part("api", "backend"), part("pg", "datastore")];
  const both = renderSchemeSvg({ parts, connections: [link("web", "api"), link("api", "web"), link("api", "web"), link("api", "nowhere"), link("pg", "pg")] });
  assert.deepEqual(edges(both).map((e) => e.replace(/ d="[^"]*"/, "")), ['<path class="edge" marker-end="url(#arrow)" marker-start="url(#arrow)"/>']);
  const back = renderSchemeSvg({ parts, connections: [link("api", "web")] });
  assert.deepEqual(edges(back).map((e) => e.replace(/ d="[^"]*"/, "")), ['<path class="edge" marker-start="url(#arrow)"/>']);
  assert.doesNotMatch(both, /nowhere/);
});

test("within a column an arrow between neighbours drops straight down, one between groups brackets out on the right; over a column it runs along a rail, which the picture makes room for", () => {
  const parts = [part("web", "frontend"), part("api", "backend"), part("worker", "backend"), part("pg", "datastore"), part("s3", "thirdparty")];
  const plain = renderSchemeSvg({ parts, connections: [link("api", "worker"), link("pg", "s3")] });
  const [drop, bracket] = edges(plain);
  assert.match(drop!, /^<path class="edge" d="M(\d+(?:\.5)?),(\d+)L\1,(\d+)" marker-end/, "api to worker, the card below it: a straight drop");
  assert.match(bracket!, /^<path class="edge" d="M(\d+),(\d+)C(\d+),\2 \3,(\d+) \1,\4" marker-end/, "pg to s3, in the group below: out to the right and back");
  const far = renderSchemeSvg({ parts, connections: [link("web", "s3")] });
  assert.match(edges(far)[0]!, /^<path class="edge" d="M\d+,\d+C[\d. ,]+ \d+,(\d+)L\d+,\1C[\d. ,]+ \d+,\d+" marker-end/, "web to s3 skips the backend column: an S-curve to a rail, along it, and an S-curve in");
  assert.equal(height(far), height(plain) + 56, "a rail above and one below");
  assert.ok(cardY(far, "web") === cardY(plain, "web") + 28, "the cards move down under the top rail");
});

test("a card settles level with its neighbours in the column before it", () => {
  const svg = renderSchemeSvg({ parts: [part("a", "frontend"), part("b", "frontend"), part("api-b", "backend"), part("api-a", "backend")], connections: [link("a", "api-a"), link("b", "api-b")] });
  assert.ok(cardY(svg, "api-a") < cardY(svg, "api-b"), "api-a moves above api-b, next to a");
  assert.equal(cardY(svg, "api-a"), cardY(svg, "a"));
});

test("names survive quotes, angle brackets and ampersands, a long name ends in an ellipsis, and no parts give no picture", () => {
  const svg = renderSchemeSvg({ parts: [part('web "app" <v2> & co', "frontend"), part("a-very-long-service-name-that-does-not-fit-in-a-card", "backend")], connections: [] });
  assert.match(svg, />web &quot;app&quot; &lt;v2&gt; &amp; co<\/text>/);
  assert.match(svg, />a-very-long-service-name-th…<\/text>/);
  assert.match(svg, /<rect class="card" x="\d+" y="\d+" width="240"/, "the widest card");
  assert.equal(renderSchemeSvg({ parts: [], connections: [] }), "");
  assert.equal(renderSchemeSvg({ parts: [part("x", "frontend")], connections: [] }, 'How "Shop" connects').split("\n")[1], "<title>How &quot;Shop&quot; connects</title>");
});
