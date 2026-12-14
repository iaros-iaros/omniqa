import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createModels, loadConfig, loadProduct, openTranscript, withReview, type Scheme } from "@omniqa/core";
import { createKnowledgeCreator } from "../src/knowledge.ts";
import { cleanEnv, fakeModelServer, fakeProject, type FakeModelServer } from "./helpers.ts";

const decide = (tool: string, args: Record<string, unknown>) => ({ tool, args: JSON.stringify(args), done: false, output: "" });
const done = (output: string) => ({ tool: "", args: "{}", done: true, output });
const env = { ...cleanEnv, OPENAI_API_KEY: "fake" };

let models: FakeModelServer;
let dir: string;

const scheme: Scheme = {
  overview: "A shop: a web frontend over a small api. (source: crawl/home.md › Page)",
  parts: [
    { name: "web", kind: "frontend", responsibilities: "Renders the home page and calls the api.", citations: ["crawl/home.md › Page"] },
    { name: "api", kind: "backend", responsibilities: "Serves the items.", citations: ["repos/shop/map.md › Routes"] },
  ],
  connections: [{ from: "web", to: "api", how: "The home page lists the items.", endpoints: ["GET /api/items"], citations: ["api/endpoints.md › /api"] }],
  entryPoints: [{ actor: "guest", routes: ["/"], description: "A guest opens the shop.", citations: ["crawl/home.md"] }],
  entities: [{ name: "Item", description: "What the shop sells.", citations: ["repos/shop/map.md › Routes"] }],
  limitations: ["The production environment was not crawled."],
};

before(async () => {
  models = await fakeModelServer();
  dir = await fakeProject("https://shop.test", models);
  const knowledge = join(dir, ".omniqa", "knowledge");
  await mkdir(join(knowledge, "crawl"), { recursive: true });
  await mkdir(join(knowledge, "repos", "shop"), { recursive: true });
  await mkdir(join(knowledge, "api"), { recursive: true });
  await writeFile(join(knowledge, "crawl", "home.md"), "# / — Shop\n\n### Page\n\n- route: /\n- title: Shop\n\n### Elements\n\ne1 | link | Items\n");
  await writeFile(join(knowledge, "crawl", "index.md"), "# Crawl\n\n## Pages\n\n- `/`\n");
  await writeFile(join(knowledge, "repos", "shop", "map.md"), "# shop\n\n## Routes\n\n- `/` (src/routes.tsx:1)\n\n## API endpoints\n\n- `GET /api/items` (src/server.ts:3)\n\n## Ingest\n\n- commit: `abc1234`\n");
  await writeFile(join(knowledge, "api", "endpoints.md"), "# API endpoints\n\n## /api\n\n- `GET /api/items` — pages: /; guest: 200 ×1; auth: none\n\n## /other\n\n- `GET /other/thing` — pages: /; guest: 200 ×1; auth: none\n\n## Third-party hosts\n\n- none\n");
  await writeFile(join(knowledge, "xref.md"), "# Cross-reference\n\n## Endpoints to handlers\n\n| endpoint (runtime) | handler (code) | confidence | evidence |\n|---|---|---|---|\n| GET /api/items | GET /api/items | exact | src/server.ts:3 |\n");
});
after(() => models.close());

test("the knowledge creator reads the knowledge through its tools, write_scheme refuses uncited and mis-cited statements, and the reviewer's feedback is carried into round two", async () => {
  const uncited = { ...scheme, parts: [scheme.parts[0]!, { ...scheme.parts[1]!, citations: [] }] };
  const misCited = { ...scheme, parts: [scheme.parts[0]!, { ...scheme.parts[1]!, citations: ["repos/shop/map.md › Nope"] }] };
  models.script("knowledge", [
    decide("read_product", {}), decide("list_knowledge", {}), decide("read_endpoints", { prefix: "/api" }), decide("read_xref", {}), decide("search_knowledge", { query: "items" }),
    decide("write_scheme", uncited), decide("write_scheme", misCited), decide("read_knowledge", { path: "repos/shop/map.md" }), decide("write_scheme", scheme), done("written"),
    decide("write_scheme", { ...scheme, overview: "A shop: a web frontend over a small api backed by a database. (source: crawl/home.md › Page)" }), done("revised"),
  ]);
  models.script("review-knowledge", [{ verdict: "revise", feedback: "name the data store", evidence: "no datastore part" }, { verdict: "approve", feedback: "", evidence: "web → api is cited from api/endpoints.md" }]);
  const config = await loadConfig(dir);
  const product = await loadProduct(dir, env);
  const transcript = await openTranscript(join(dir, ".omniqa", "runs"), "knowledge-test.jsonl");
  const creator = await createKnowledgeCreator({ cwd: dir, env, config, product, models: createModels(config.models, { env }), transcript });
  try {
    const reviewed = await withReview<Scheme>({ create: (f) => creator.draft(f), review: (s) => creator.review(s), transcript, label: "knowledge" });
    assert.deepEqual([reviewed.rounds, reviewed.needsHuman, reviewed.verdict.verdict], [2, false, "approve"]);
    assert.match(reviewed.draft.overview, /backed by a database/);
    const written = await readFile(join(dir, ".omniqa", "knowledge", "scheme.md"), "utf8");
    assert.match(written, /^# Product scheme: Shop\n<!-- knowledge: shop abc1234 [^\n]+ -->\n\n## Overview\n\nA shop: a web frontend over a small api backed by a database\. \(source: crawl\/home\.md › Page\)\n/);
    assert.match(written, /\n- web → api: The home page lists the items\. Endpoints: GET \/api\/items \(source: api\/endpoints\.md › \/api\)\n/);
    assert.deepEqual([models.calls.filter((r) => r === "knowledge").length, models.calls.filter((r) => r === "review-knowledge").length], [12, 2]);
    const lines = (await readFile(transcript.file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const refusals = lines.filter((l) => l.tool === "write_scheme").map((l) => String(l.result)).filter((r) => r.startsWith("scheme refused"));
    assert.deepEqual(refusals, ["scheme refused; fix these and call write_scheme again: part api: no citation", "scheme refused; fix these and call write_scheme again: part api: section Nope not found in repos/shop/map.md (sections: Routes, API endpoints, Ingest)"], "two refusals in a row do not end the run: a refusal is a result, not a tool error");
    assert.equal(lines.some((l) => l.tool === "write_scheme" && l.error !== undefined), false);
    const result = (tool: string) => String(lines.find((l) => l.tool === tool && l.error === undefined && !String(l.result).startsWith("scheme refused"))?.result);
    assert.match(result("read_knowledge"), /^# shop\n/);
    assert.match(result("read_product"), /^Product: Shop\nEnvironments: staging https:\/\/shop\.test \(dev, mutations on, explore on\)\nProjects: desktop\nScope: e2e\nAccounts: none\nRepositories: none\nDocumentation: none$/);
    assert.match(result("list_knowledge"), /^- api\/endpoints\.md › \/api; \/other; Third-party hosts\n- crawl\/home\.md › Page; Elements\n- repos\/shop\/map\.md › Routes; API endpoints; Ingest\n- xref\.md › Endpoints to handlers$/);
    assert.match(result("read_endpoints"), /^## \/api\n\n- `GET \/api\/items`[^\n]*\n$/, "the prefix selects its groups");
    assert.match(result("read_xref"), /^# Cross-reference/);
    assert.match(result("search_knowledge"), /hits? for "items"/);
    assert.match(result("write_scheme"), /^scheme written: 2 parts, 1 connection, 1 entry point, 1 entity, 1 limitation$/);
    assert.match(models.lastPrompt("knowledge"), /^Task: Write the product scheme for Shop[\s\S]*Reviewer feedback on your previous scheme: name the data store\n\nYour previous scheme \(knowledge\/scheme\.md\):\n# Product scheme: Shop\n/);
    assert.match(models.lastPrompt("review-knowledge"), /^Endpoints \(api\/endpoints\.md\):\n# API endpoints[\s\S]*\nCross-reference \(xref\.md\):\n# Cross-reference[\s\S]*\nKnowledge files \(path › sections\):\n- api\/endpoints\.md[\s\S]*\nScheme to review \(knowledge\/scheme\.md\):\n# Product scheme: Shop\n/);
  } finally {
    creator.close();
  }
});

test("a creator that finishes without write_scheme is an error, and review takes the markdown on disk", async () => {
  models.script("knowledge", [done("I have nothing")]);
  models.script("review-knowledge", [{ verdict: "revise", feedback: "cite the auth map", evidence: "x" }]);
  const config = await loadConfig(dir);
  const product = await loadProduct(dir, env);
  const transcript = await openTranscript(join(dir, ".omniqa", "runs"), "knowledge-none.jsonl");
  const creator = await createKnowledgeCreator({ cwd: dir, env, config, product, models: createModels(config.models, { env }), transcript });
  try {
    await assert.rejects(creator.draft(), /the knowledge creator finished without writing a scheme \(done\): I have nothing/);
    const verdict = await creator.review(await readFile(join(dir, ".omniqa", "knowledge", "scheme.md"), "utf8"));
    assert.deepEqual(verdict, { verdict: "revise", feedback: "cite the auth map", evidence: "x", needsHuman: false });
    assert.match(models.lastPrompt("review-knowledge"), /Scheme to review \(knowledge\/scheme\.md\):\n# Product scheme: Shop\n/);
  } finally {
    creator.close();
  }
});

test("the revise mode names the statements to revise and the change, and keeps the rest of the previous scheme", async () => {
  models.script("knowledge", [decide("write_scheme", scheme), done("revised the api part"), decide("write_scheme", scheme), done("revised again")]);
  const config = await loadConfig(dir);
  const product = await loadProduct(dir, env);
  const transcript = await openTranscript(join(dir, ".omniqa", "runs"), "knowledge-revise.jsonl");
  const creator = await createKnowledgeCreator({ cwd: dir, env, config, product, models: createModels(config.models, { env }), transcript });
  try {
    await creator.draft(undefined, { summary: "push on shop (abc1234..def5678): 1 commit, 1 file\n  files: src/server.ts (modified)", items: ["part api", "connection web → api"] });
    const prompt = models.lastPrompt("knowledge");
    assert.match(prompt, /^Task: Revise the product scheme for Shop after a change to the product: rewrite only these statements, the ones whose sources the change touched, and keep every other statement of your previous scheme as it is:\n- part api\n- connection web → api\n\nThe change:\npush on shop \(abc1234\.\.def5678\): 1 commit, 1 file\n  files: src\/server\.ts \(modified\)\n\nRead the revised sources \(read_knowledge, read_endpoints, read_xref, search_knowledge\) before rewriting, cite them, then call write_scheme once with the whole scheme and finish with one line naming what changed\./);
    assert.match(prompt, /\n\nYour previous scheme \(knowledge\/scheme\.md\):\n# Product scheme: Shop\n/);
    await creator.draft("the api part lost its citation", { summary: "the change", items: ["part api"] });
    assert.match(models.lastPrompt("knowledge"), /Reviewer feedback on your previous scheme: the api part lost its citation\n/);
  } finally {
    creator.close();
  }
});
