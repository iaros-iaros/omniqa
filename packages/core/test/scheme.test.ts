import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkScheme, parseSchemeOutline, renderReview, renderScheme, SCHEME_SCHEMA, schemeCounts, schemeOverview, type Scheme } from "../src/dissect/scheme.ts";
import { validate } from "../src/schema.ts";

async function fixture(): Promise<{ knowledgeDir: string; repoDirs: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), "omniqa-scheme-"));
  const knowledgeDir = join(dir, "knowledge");
  await mkdir(join(knowledgeDir, "crawl"), { recursive: true });
  await mkdir(join(knowledgeDir, "repos", "web"), { recursive: true });
  await mkdir(join(knowledgeDir, "api"), { recursive: true });
  await writeFile(join(knowledgeDir, "crawl", "chips.md"), "# /chips — Chips\n\n### Page\n\n- route: /chips\n\n### Elements\n\ne1 | button | Buy\n");
  await writeFile(join(knowledgeDir, "repos", "web", "map.md"), "# web\n\n## Routes\n\n- `/chips` (src/chips.ts:7)\n\n## API endpoints\n\n- `GET /api/v1/users/{userId}/chips` (src/chips.ts:9)\n");
  await writeFile(join(knowledgeDir, "api", "endpoints.md"), "# API endpoints\n\n## /api/v1/users\n\n- `GET /api/v1/users/{n}/chips` — pages: /chips; free: 200 ×1; auth: cookie\n");
  const repo = join(dir, "web");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", "chips.ts"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"));
  return { knowledgeDir, repoDirs: { web: repo } };
}

const good: Scheme = {
  overview: "A chips shop: a web frontend over an api. (source: crawl/chips.md › Page; repos/web/map.md › Routes)",
  parts: [
    { name: "web", kind: "frontend", responsibilities: "Renders the chips page and calls the api.", citations: ["crawl/chips.md › Page", "repos/web/map.md › Routes"] },
    { name: "api", kind: "backend", responsibilities: "Serves the chips endpoints.", citations: ["src/chips.ts:7"] },
  ],
  connections: [{ from: "web", to: "api", how: "The chips page fetches the member's chips.", endpoints: ["GET /api/v1/users/{n}/chips"], citations: ["api/endpoints.md › /api/v1/users"] }],
  entryPoints: [{ actor: "member", routes: ["/chips"], description: "A signed-in member opens the chips page.", citations: ["crawl/chips.md"] }],
  entities: [{ name: "Chip", description: "The currency a member buys.", citations: ["repos/web/map.md › API endpoints"] }],
  limitations: ["No production environment was crawled."],
};

test("checkScheme accepts a scheme whose statements cite existing files, sections and lines, and names every problem otherwise", async () => {
  const ctx = { ...(await fixture()), endpoints: ["GET /api/v1/users/{n}/chips"] };
  assert.deepEqual(await checkScheme(good, ctx), []);
  assert.deepEqual(validate(SCHEME_SCHEMA, good), []);
  assert.ok(validate(SCHEME_SCHEMA, { ...good, limitations: undefined }).length > 0);
  const withEntity = { ...good, entities: [{ ...good.entities[0]!, citations: ["repos/web/map.md › Models"] }] };
  assert.deepEqual(await checkScheme(withEntity, ctx), ["entity Chip: section Models not found in repos/web/map.md (sections: Routes, API endpoints)"]);
  assert.deepEqual(await checkScheme({ ...good, parts: [good.parts[0]!, { ...good.parts[1]!, citations: [] }] }, ctx), ["part api: no citation"]);
  assert.deepEqual(await checkScheme({ ...good, parts: [good.parts[0]!, { ...good.parts[1]!, citations: ["src/chips.ts:99"] }] }, ctx), ["part api: src/chips.ts has 10 lines, not 99"]);
  assert.deepEqual(await checkScheme({ ...good, parts: [good.parts[0]!, { ...good.parts[1]!, citations: ["web/src/chips.ts:3"] }] }, ctx), [], "a repo name may prefix the path");
  assert.deepEqual(await checkScheme({ ...good, parts: [good.parts[0]!, { ...good.parts[1]!, citations: ["../secrets.md › x"] }] }, ctx), ["part api: ../secrets.md is not under .omniqa/knowledge or a repository"]);
  assert.deepEqual(await checkScheme({ ...good, parts: [good.parts[0]!, { ...good.parts[1]!, citations: ["nope.ts:3"] }] }, ctx), ["part api: nope.ts is not under .omniqa/knowledge or a repository"]);
  assert.deepEqual(await checkScheme({ ...good, connections: [{ ...good.connections[0]!, endpoints: ["GET /nope"] }] }, ctx), ["connection web → api: endpoint GET /nope is not in api/endpoints.md"]);
  assert.deepEqual(await checkScheme({ ...good, parts: [...good.parts, { name: "cdn", kind: "thirdparty", responsibilities: "Serves images.", citations: ["crawl/chips.md › Elements"] }] }, ctx), ["part cdn: no connection names it"]);
  assert.deepEqual(await checkScheme({ ...good, connections: [{ ...good.connections[0]!, to: "db" }] }, ctx), ["connection web → db: db is not a part", "part api: no connection names it"]);
  assert.deepEqual(await checkScheme({ ...good, limitations: [] }, ctx), ["limitations: at least one"]);
  assert.deepEqual(await checkScheme({ ...good, entryPoints: [{ ...good.entryPoints[0]!, citations: ["crawl/chips.md › Nope"] }] }, ctx), ["entry point member: section Nope not found in crawl/chips.md (sections: Page, Elements)"]);
});

test("checkScheme checks the Overview's citations like every other statement's: the (source: …) groups in its text", async () => {
  const ctx = { ...(await fixture()), endpoints: ["GET /api/v1/users/{n}/chips"] };
  assert.deepEqual(await checkScheme({ ...good, overview: "A chips shop: a web frontend over an api." }, ctx), ["overview: no citation (its sources go at its end: (source: crawl/home.md › Page; …))"]);
  assert.deepEqual(await checkScheme({ ...good, overview: "A chips shop. (source: crawl/chips.md › Nope)" }, ctx), ["overview: section Nope not found in crawl/chips.md (sections: Page, Elements)"]);
  assert.deepEqual(await checkScheme({ ...good, overview: "A chips shop (source: crawl/chips.md › Page). Its api serves the chips (source: src/chips.ts:99)." }, ctx), ["overview: src/chips.ts has 10 lines, not 99"], "a group per sentence is checked too");
  await writeFile(join(ctx.knowledgeDir, "crawl", "chips.md"), "# /chips — Chips\n\n### Page (member)\n");
  assert.deepEqual(await checkScheme({ ...good, overview: "A chips shop. (source: crawl/chips.md › Page (member))" }, ctx).then((p) => p.filter((x) => x.startsWith("overview"))), [], "a section name with parentheses");
});

test("renderScheme and renderReview write the knowledge files; schemeCounts reads the sizes back", () => {
  const stamp = "<!-- knowledge: web 9d7af12 2026-10-17T18:00:00.000Z -->";
  const text = renderScheme(good, "Shop", stamp);
  assert.match(text, /^# Product scheme: Shop\n<!-- knowledge: web 9d7af12 [^\n]+ -->\n\n## Overview\n\nA chips shop: a web frontend over an api\. \(source: crawl\/chips\.md › Page; repos\/web\/map\.md › Routes\)\n\n## Parts\n\n- \*\*web\*\* \(frontend\): Renders the chips page and calls the api\. \(source: crawl\/chips\.md › Page; repos\/web\/map\.md › Routes\)\n- \*\*api\*\* \(backend\): Serves the chips endpoints\. \(source: src\/chips\.ts:7\)\n\n## Connections\n\n- web → api: The chips page fetches the member's chips\. Endpoints: GET \/api\/v1\/users\/\{n\}\/chips \(source: api\/endpoints\.md › \/api\/v1\/users\)\n\n## Entry points\n\n- \*\*member\*\*: A signed-in member opens the chips page\. Routes: \/chips \(source: crawl\/chips\.md\)\n\n## Entities\n\n- \*\*Chip\*\*: The currency a member buys\. \(source: repos\/web\/map\.md › API endpoints\)\n\n## Limitations\n\n- No production environment was crawled\.\n$/);
  assert.deepEqual(schemeCounts(text), { parts: 2, connections: 1, entryPoints: 1, entities: 1 });
  const review = renderReview({ verdict: { verdict: "approve", feedback: "", evidence: "every part is connected" }, rounds: 2, needsHuman: false, history: [{ round: 1, verdict: { verdict: "revise", feedback: "name the data store", evidence: "no datastore part" } }, { round: 2, verdict: { verdict: "approve", feedback: "", evidence: "every part is connected" } }] }, stamp);
  assert.match(review, /^# Knowledge review\n<!-- knowledge: web 9d7af12 [^\n]+ -->\n\n- verdict: approve\n- rounds: 2\n- needs human: no\n\n## Feedback\n\nnone\n\n## Evidence\n\nevery part is connected\n\n## Rounds\n\n- round 1: revise — name the data store\n- round 2: approve — every part is connected\n$/);
  assert.match(renderReview({ verdict: { verdict: "revise", feedback: "cite the auth map", evidence: "x" }, rounds: 3, needsHuman: true, history: [] }, stamp), /\n- needs human: yes\n\n## Feedback\n\ncite the auth map\n/);
});

test("parseSchemeOutline reads the parts and connections of a rendered scheme back", () => {
  const text = renderScheme({ overview: "o", parts: [{ name: "web (spa)", kind: "frontend", responsibilities: "Pages (all of them).", citations: ["crawl/home.md › Page", "repos/web/map.md › Routes"] }], connections: [{ from: "web (spa)", to: "api", how: "Calls: a → b.", endpoints: ["GET /api/items", "GET /api/me"], citations: ["api/endpoints.md › /api"] }, { from: "api", to: "db", how: "Models.", endpoints: [], citations: ["repos/api/map.md › Models"] }], entryPoints: [], entities: [], limitations: ["l"] }, "Shop", "<!-- knowledge: x 2026-10-22T00:00:00.000Z -->");
  assert.deepEqual(parseSchemeOutline(text), {
    parts: [{ name: "web (spa)", kind: "frontend", responsibilities: "Pages (all of them).", citations: ["crawl/home.md › Page", "repos/web/map.md › Routes"] }],
    connections: [{ from: "web (spa)", to: "api", how: "Calls: a → b.", endpoints: ["GET /api/items", "GET /api/me"], citations: ["api/endpoints.md › /api"] }, { from: "api", to: "db", how: "Models.", endpoints: [], citations: ["repos/api/map.md › Models"] }],
  });
  assert.deepEqual(parseSchemeOutline("# nothing\n"), { parts: [], connections: [] });
});

test("schemeOverview returns the Overview without its (source: …) groups, and an empty string without one", () => {
  const text = renderScheme({ ...good, overview: "A chips shop (source: crawl/chips.md › Page): a web frontend over an api (source: repos/web/map.md › Routes; api/endpoints.md › /api (v1))." }, "Shop", "<!-- knowledge: x 2026-10-22T00:00:00.000Z -->");
  assert.equal(schemeOverview(text), "A chips shop: a web frontend over an api.");
  assert.equal(schemeOverview(renderScheme(good, "Shop", "<!-- knowledge: x 2026-10-22T00:00:00.000Z -->")), "A chips shop: a web frontend over an api.", "sources after the last period, the form the analyst writes");
  assert.equal(schemeOverview(renderScheme({ ...good, overview: "A shop with a .NET backend (source: crawl/chips.md › Page)?" }, "Shop", "<!-- knowledge: x 2026-10-22T00:00:00.000Z -->")), "A shop with a .NET backend?");
  assert.equal(schemeOverview(renderScheme({ ...good, overview: "Members upload .csv files; run `make  test` first." }, "Shop", "<!-- knowledge: x 2026-10-22T00:00:00.000Z -->")), "Members upload .csv files; run `make  test` first.", "an Overview without sources, as older versions wrote, comes back unchanged");
  assert.equal(schemeOverview("# nothing\n"), "");
});
