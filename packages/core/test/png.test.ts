import { test } from "node:test";
import assert from "node:assert/strict";
import { decodePng, markerColor, markerPoint, pngWithMarkers } from "./png.ts";

test("pngWithMarkers writes a white PNG whose markers markerPoint finds again at their centres; a ref without a marker has none", () => {
  const png = pngWithMarkers(40, 30, [{ ref: 7, x: 10, y: 20 }, { ref: 300, x: 35, y: 5 }]);
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [40, 30]);
  const { width, height, rgba } = decodePng(png);
  assert.deepEqual([width, height, rgba.length], [40, 30, 40 * 30 * 4]);
  assert.deepEqual([...rgba.subarray(0, 4)], [255, 255, 255, 255]);
  assert.deepEqual(markerColor(300), [255, 1, 44]);
  assert.deepEqual(markerPoint(png, 7), { x: 10, y: 20 });
  assert.deepEqual(markerPoint(png, 300), { x: 35, y: 5 });
  assert.equal(markerPoint(png, 8), undefined);
});
