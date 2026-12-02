import test from "node:test";
import assert from "node:assert/strict";
import {
  countUploadedDocuments,
  canAccessVaultEmail,
  hasActiveDocumentForType,
  matchesDocumentChecklist,
  normalizeEmail,
  parseBundlePageRange,
  shouldShowAttachNotice,
  validateVaultFile,
} from "./documentVaultRules.js";

test("normalizes the email integrity key", () => {
  assert.equal(normalizeEmail("  Student@Example.COM  "), "student@example.com");
});

test("authorization policy allows staff roles and denies unauthorized or unassigned access", () => {
  for (const role of ["admin", "processing_officer"]) assert.equal(canAccessVaultEmail({ role, email: "a@b.com" }), true);
  assert.equal(canAccessVaultEmail({ role: "student", userEmail: " A@B.COM ", email: "a@b.com", userId: 8, lead: { user_id: 8 } }), true);
  assert.equal(canAccessVaultEmail({ role: "student", userEmail: "a@b.com", email: "other@b.com", userId: 8 }), false);
  assert.equal(canAccessVaultEmail({ role: "counsellor", email: "a@b.com", lead: { counsellor_id: 3 }, counsellorId: 4 }), false);
  assert.equal(canAccessVaultEmail({ role: "counsellor", email: "a@b.com", lead: { counsellor_id: 3 }, counsellorId: 3 }), true);
  assert.equal(canAccessVaultEmail({ role: "guest", email: "a@b.com" }), false);
});

test("duplicate guard treats rejected documents as replaceable only", () => {
  assert.equal(hasActiveDocumentForType([{ doc_value: 4, status: "pending", is_deleted: 0 }], 4), true);
  assert.equal(hasActiveDocumentForType([{ doc_value: 4, status: "verified", is_deleted: 0 }], 4), true);
  assert.equal(hasActiveDocumentForType([{ doc_value: 4, status: "rejected", is_deleted: 0 }], 4), false);
  assert.equal(hasActiveDocumentForType([{ doc_value: 4, status: "verified", is_deleted: 1 }], 4), false);
});

test("validates supported upload types and per-file size", () => {
  assert.equal(validateVaultFile({ originalname: "passport.pdf", mimetype: "application/pdf", size: 5 * 1024 * 1024 }), null);
  assert.match(validateVaultFile({ originalname: "bad.exe", mimetype: "application/octet-stream", size: 10 }), /Only PDF/);
  assert.match(validateVaultFile({ originalname: "large.png", mimetype: "image/png", size: 5 * 1024 * 1024 + 1 }), /5 MB/);
});

test("attach notice appears only when unattached vault documents exist", () => {
  assert.equal(shouldShowAttachNotice(0), false);
  assert.equal(shouldShowAttachNotice(2), true);
});

test("checklist matching ignores case and surrounding whitespace", () => {
  assert.equal(matchesDocumentChecklist("  Passport Copy ", ["passport copy", "Transcript"]), true);
  assert.equal(matchesDocumentChecklist("Other", ["passport copy", "Transcript"]), false);
});

test("counts upload status independently from verification", () => {
  assert.deepEqual(countUploadedDocuments([
    { file_path: "/a", status: "pending" },
    { storage_path: "/b", status: "verified" },
    { file_path: null, status: "uploaded" },
  ]), { uploaded: 2, notVerified: 1 });
});

test("bundle ranges require positive, ordered page numbers", () => {
  assert.deepEqual(parseBundlePageRange("1-4"), { firstPage: 1, lastPage: 4 });
  assert.deepEqual(parseBundlePageRange("8"), { firstPage: 8, lastPage: 8 });
  assert.equal(parseBundlePageRange("0-2"), null);
  assert.equal(parseBundlePageRange("5-2"), null);
  assert.equal(parseBundlePageRange("1-2-3"), null);
  assert.equal(validateVaultFile({ originalname: "bundle.pdf", mimetype: "application/pdf", size: 20 * 1024 * 1024 }, true), null);
});
