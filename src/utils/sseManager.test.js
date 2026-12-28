import test from "node:test";
import assert from "node:assert/strict";
import { runWithTenant } from "../config/tenantContext.js";
import { SSEManager } from "./sseManager.js";

function clientResponse() {
  return {
    writableEnded: false,
    destroyed: false,
    writes: [],
    writeHead() {},
    write(value) { this.writes.push(value); },
  };
}

test("social SSE updates only reach clients in the matching tenant and business", () => {
  const manager = new SSEManager();
  const sameBusiness = clientResponse();
  const otherBusiness = clientResponse();
  const otherTenant = clientResponse();
  const request = (businessId) => ({ user: { businessId }, on() {} });

  runWithTenant({ id: 41 }, () => {
    manager.addClient(1, "admin", sameBusiness, request(5));
    manager.addClient(2, "admin", otherBusiness, request(6));
  });
  runWithTenant({ id: 42 }, () => manager.addClient(3, "admin", otherTenant, request(5)));

  const sent = manager.sendToBusiness(41, 5, { type: "social_update", connectionId: 9 });
  assert.equal(sent, 1);
  assert.equal(sameBusiness.writes.length, 2); // connect event and social update
  assert.equal(otherBusiness.writes.length, 1);
  assert.equal(otherTenant.writes.length, 1);
  assert.match(sameBusiness.writes.at(-1), /social_update/);
});
