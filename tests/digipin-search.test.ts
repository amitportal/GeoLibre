import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { coordinateTargetFromSearch } from "../apps/geolibre-desktop/src/lib/coordinate-url";
import {
  encodeDigipin,
  formatDigipinDisplay,
  parseDigipinCell,
} from "../apps/geolibre-desktop/src/lib/digipin-search";

describe("India Post DIGIPIN codec & parseDigipinCell", () => {
  it("encodes and decodes Dak Bhawan, New Delhi accurately", () => {
    const code = encodeDigipin(28.622788, 77.213033, 10);
    assert.equal(code, "39J49LL8T4");
    assert.equal(formatDigipinDisplay(code!), "39J-49LL-8T4");

    for (const variant of ["39J-49LL-8T4", "39J.49LL.8T4", "39J49LL8T4", "DIGIPIN: 39J-49LL-8T4"]) {
      const cell = parseDigipinCell(variant);
      assert.ok(cell, variant);
      assert.equal(cell.code, "39J49LL8T4");
      assert.equal(cell.displayCode, "39J-49LL-8T4");
      assert.equal(cell.level, 10);
      assert.ok(cell.bbox[1] <= 28.622788 && 28.622788 <= cell.bbox[3]);
      assert.ok(cell.bbox[0] <= 77.213033 && 77.213033 <= cell.bbox[2]);
    }
  });

  it("rejects false positives like state codes, PIN codes, and space-separated coordinates", () => {
    assert.equal(parseDigipinCell("KL"), null);
    assert.equal(parseDigipinCell("28 77"), null);
    assert.equal(parseDigipinCell("28.6239 77.23"), null);
    assert.equal(parseDigipinCell("120 045"), null);
    assert.equal(parseDigipinCell("110001"), null);

    // Explicit DIGIPIN: prefix still parses short/all-digit codes.
    const explicit = parseDigipinCell("DIGIPIN: 39J-49");
    assert.ok(explicit);
    assert.equal(explicit.code, "39J49");
    assert.equal(explicit.level, 5);
  });

  it("resolves ?digipin= URL links and rejects malformed values", () => {
    const target = coordinateTargetFromSearch("?digipin=39J-49LL-8T4");
    assert.ok(target);
    assert.ok(Math.abs(target.center[0] - 77.213033) < 0.001);
    assert.ok(Math.abs(target.center[1] - 28.622788) < 0.001);

    const shortTarget = coordinateTargetFromSearch("?digipin=39J&zoom=7");
    assert.ok(shortTarget);
    assert.equal(shortTarget.zoom, 7);

    assert.equal(coordinateTargetFromSearch("?digipin=INVALID!"), null);
    assert.equal(coordinateTargetFromSearch("?digipin="), null);
  });
});
