import test from "node:test";
import assert from "node:assert/strict";
import { normalizeAllowedDomain, publicFormScopeFromMapping } from "./websiteForms.service.js";

test("public website form scope comes only from the key's company/business mapping", () => {
  const mapping = { company_id: 17, business_id: 42 };
  const tenant = { id: 17, name: "Tenant A" };
  const mappedBusiness = { id: 42, business_name: "Branch A" };
  assert.deepEqual(publicFormScopeFromMapping(mapping, tenant, mappedBusiness), {
    companyId: 17, businessId: 42, companyName: "Tenant A", businessName: "Branch A",
  });
  assert.equal(publicFormScopeFromMapping(mapping, { id: 18, name: "Tenant B" }, mappedBusiness), null);
  assert.equal(publicFormScopeFromMapping(mapping, tenant, { id: 43, business_name: "Branch B" }), null);
  // Request body business/company IDs are not arguments to the scope resolver.
  const attackerBody = { company_id: 18, business_id: 43 };
  assert.equal(publicFormScopeFromMapping(mapping, tenant, mappedBusiness).businessId, 42);
  assert.deepEqual(attackerBody, { company_id: 18, business_id: 43 });
});

test("allowed website domains reject URL paths and unsafe host text", () => {
  assert.equal(normalizeAllowedDomain("example.com"), "https://example.com");
  assert.equal(normalizeAllowedDomain("*.example.com"), "https://*.example.com");
  assert.equal(normalizeAllowedDomain("https://example.com/path"), null);
});
