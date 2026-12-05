import test from "node:test";
import assert from "node:assert/strict";
import { normalizeBusinessAbbreviation, validateBusinessAbbreviation } from "./businessUsername.service.js";

test("business abbreviation is trimmed and uppercased", () => {
  assert.equal(normalizeBusinessAbbreviation("  edu "), "EDU");
  assert.equal(validateBusinessAbbreviation(" comp "), "COMP");
});

test("business abbreviation accepts only three or four alphabetic characters", () => {
  for (const value of ["AB", "ABCDE", "AB1", "A-B", ""]) {
    assert.throws(() => validateBusinessAbbreviation(value), { code: "INVALID_BUSINESS_ABBREVIATION" });
  }
  assert.equal(validateBusinessAbbreviation("ALP"), "ALP");
  assert.equal(validateBusinessAbbreviation("GLOB"), "GLOB");
});
