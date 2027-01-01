import test from "node:test";
import assert from "node:assert/strict";
import {
  englishScoreMeetsMaturityThreshold,
  gradeMeetsMaturityThreshold,
  isLeadMature,
} from "./leadMaturity.js";

const now = new Date("2026-12-31T12:00:00.000Z");
const baseLead = {
  status: "contacted",
  created_at: "2026-09-30T12:00:00.000Z",
  english_test_name: "IELTS Academic",
  english_test_overall_score: 6,
  education: [{ id: 1, year_awarded: 2026, completion_month: 6, grades_cgpa: "3.0" }],
};

test("grade thresholds accept the exact CGPA and percentage boundaries only", () => {
  assert.equal(gradeMeetsMaturityThreshold("3.0"), true);
  assert.equal(gradeMeetsMaturityThreshold("3.0/4"), true);
  assert.equal(gradeMeetsMaturityThreshold("3.4/4.0"), true);
  assert.equal(gradeMeetsMaturityThreshold("70%"), true);
  assert.equal(gradeMeetsMaturityThreshold("2.99"), false);
  assert.equal(gradeMeetsMaturityThreshold("69.99%"), false);
  assert.equal(gradeMeetsMaturityThreshold("3.4/5"), false);
  assert.equal(gradeMeetsMaturityThreshold("A"), false);
});

test("English test thresholds and TOEFL score scales use exact boundaries", () => {
  assert.equal(englishScoreMeetsMaturityThreshold("IELTS", 6), true);
  assert.equal(englishScoreMeetsMaturityThreshold("IELTS", 5.5), false);
  assert.equal(englishScoreMeetsMaturityThreshold("PTE Academic", 50), true);
  assert.equal(englishScoreMeetsMaturityThreshold("TOEFL iBT", 4), true);
  assert.equal(englishScoreMeetsMaturityThreshold("TOEFL iBT", 6), true);
  assert.equal(englishScoreMeetsMaturityThreshold("TOEFL iBT", 71), false);
  assert.equal(englishScoreMeetsMaturityThreshold("TOEFL iBT", 72), true);
  assert.equal(englishScoreMeetsMaturityThreshold("Duolingo English Test", 110), true);
  assert.equal(englishScoreMeetsMaturityThreshold("Other test", 120), false);
  assert.equal(englishScoreMeetsMaturityThreshold("IELTS", null), false);
});

test("lead created exactly three calendar months ago qualifies, older and future dates do not", () => {
  assert.equal(isLeadMature(baseLead, baseLead.education, now), true);
  assert.equal(isLeadMature({ ...baseLead, created_at: "2026-09-30T11:59:59.999Z" }, baseLead.education, now), false);
  assert.equal(isLeadMature({ ...baseLead, created_at: "2027-01-01T00:00:00.000Z" }, baseLead.education, now), false);
});

test("education in the sixth prior calendar month qualifies, but older or future education does not", () => {
  assert.equal(isLeadMature(baseLead, baseLead.education, now), true);
  assert.equal(isLeadMature(baseLead, [{ ...baseLead.education[0], completion_month: 5 }], now), false);
  assert.equal(isLeadMature(baseLead, [{ ...baseLead.education[0], year_awarded: 2027, completion_month: 1 }], now), false);
});

test("missing completion data, English data, or an eligible status is not mature", () => {
  assert.equal(isLeadMature(baseLead, [{ ...baseLead.education[0], completion_month: null }], now), false);
  assert.equal(isLeadMature(baseLead, [{ ...baseLead.education[0], year_awarded: null }], now), false);
  assert.equal(isLeadMature({ ...baseLead, english_test_overall_score: null }, baseLead.education, now), false);
  assert.equal(isLeadMature({ ...baseLead, english_test_name: "Unknown" }, baseLead.education, now), false);
  assert.equal(isLeadMature({ ...baseLead, status: "new" }, baseLead.education, now), false);
});

test("only the newest education record determines maturity", () => {
  const olderQualifying = { id: 1, year_awarded: 2026, completion_month: 6, grades_cgpa: "3.0" };
  const newerFailing = { id: 2, year_awarded: 2026, completion_month: 7, grades_cgpa: "2.9" };
  assert.equal(isLeadMature(baseLead, [olderQualifying, newerFailing], now), false);
});
