import { AsyncLocalStorage } from "node:async_hooks";

const tenantStorage = new AsyncLocalStorage();

export const runWithTenant = (tenant, callback) => tenantStorage.run(tenant, callback);
export const getTenantContext = () => tenantStorage.getStore() || null;

