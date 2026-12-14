import { test } from "node:test";
import assert from "node:assert/strict";
import { launchBrowser } from "@omniqa/web";
import { markerPoint, pngWithMarkers } from "../../core/test/png.ts";
import { snapshot } from "../../web/src/vendor/snapshot.js";
import { fakeModelServer, shopSite } from "./helpers.ts";

const POINT_SCHEMA = { type: "object", properties: { verb: { type: "string" }, ref: { type: "string" }, value: { type: "string" }, reason: { type: "string" }, x: { type: "integer" }, y: { type: "integer" } } };
const ask = async (url: string, content: unknown, schema: unknown) => {
  const r = await fetch(`${url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "fake", messages: [{ role: "system", content: "You operate a web page through a test runner." }, { role: "user", content }], response_format: { type: "json_schema", json_schema: { name: "decision", schema } } }) });
  return JSON.parse(((await r.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content) as Record<string, unknown>;
};

test("the fake model server reads a request with images: the text parts are the prompt, the images are counted, and an executor decision gets its element's marker as the point when the schema asks for one", async () => {
  const models = await fakeModelServer();
  try {
    const prompt = 'Step: click "Add to cart"\nActions taken so far in this step:\nnone\nPage: http://shop.test/ — Shop\nElements:\ne1 | link | About\ne2 | button | Add to cart';
    const png = pngWithMarkers(200, 100, [{ ref: 2, x: 120, y: 40 }]).toString("base64");
    const parts = [{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }, { type: "text", text: prompt }];
    assert.deepEqual(await ask(models.url, parts, POINT_SCHEMA), { verb: "click", ref: "e2", value: "", reason: "best match", x: 120, y: 40 });
    assert.equal(models.lastPrompt("executor"), prompt);
    assert.deepEqual(markerPoint(models.lastImage("executor")!, 2), { x: 120, y: 40 });
    models.script("executor", [{ verb: "click", ref: "e1", value: "", reason: "scripted" }, { verb: "click", ref: "e2", value: "", reason: "scripted", x: 7, y: 8 }]);
    assert.deepEqual(await ask(models.url, parts, POINT_SCHEMA), { verb: "click", ref: "e1", value: "", reason: "scripted", x: -1, y: -1 }, "no marker for e1 in the screenshot");
    assert.deepEqual(await ask(models.url, parts, POINT_SCHEMA), { verb: "click", ref: "e2", value: "", reason: "scripted", x: 7, y: 8 }, "a scripted point stays");
    assert.deepEqual(await ask(models.url, prompt, { type: "object", properties: { verb: { type: "string" } } }), { verb: "click", ref: "e2", value: "", reason: "best match" }, "a plain string prompt and a schema without x: no point");
    assert.deepEqual([models.calls, models.images], [["executor", "executor", "executor", "executor"], [1, 1, 1, 0]]);
  } finally {
    await models.close();
  }
});

test("the shop's pages mark each element of the engine's table at its centre, on a layer that changes neither the table nor the text", async () => {
  const site = await shopSite();
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(site.url);
    await page.getByText("1 item in stock").waitFor();
    const snap = (await page.evaluate(snapshot)) as { text: string; elements: { ref: string; name: string }[] };
    assert.deepEqual(snap.elements.map((e) => `${e.ref} ${e.name}`), ["e1 About", "e2 Add to cart"]);
    assert.doesNotMatch(snap.text, /snapshot|canvas/);
    const box = (await page.getByRole("button", { name: "Add to cart" }).boundingBox())!;
    const at = markerPoint(await page.screenshot({ scale: "css" }), 2);
    assert.ok(at !== undefined && Math.abs(at.x - (box.x + box.width / 2)) <= 1 && Math.abs(at.y - (box.y + box.height / 2)) <= 1, `${JSON.stringify(at)} against ${JSON.stringify(box)}`);
    await page.getByRole("button", { name: "Add to cart" }).click();
    assert.equal(await page.locator("#cart").evaluate((e: Element) => e.textContent), "Cart: 1 item", "the layer takes no clicks");
  } finally {
    await browser.close();
    site.close();
  }
});
