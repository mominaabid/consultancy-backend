import { getTenantContext } from "../config/tenantContext.js";

export class SSEManager {
  constructor() {
    this.clients = new Map();
  }

  addClient(userId, role, res, req) {
    const tenantId = getTenantContext()?.id;
    if (!tenantId) throw new Error("Tenant context is required for notifications");
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Credentials": "true",
    });

    res.write(
      `data: ${JSON.stringify({ type: "connected", userId, role })}\n\n`,
    );

    const scopedId = `${tenantId}:${userId}`;
    const client = { userId, role, res, tenantId, businessId: Number(req?.user?.businessId) || null };
    const userClients = this.clients.get(scopedId) || new Set();
    userClients.add(client);
    this.clients.set(scopedId, userClients);

    if (req) {
      req.on("close", () => {
        this.removeClient(userId, tenantId, client);
      });
    }

    return client;
  }

  removeClient(userId, tenantId = getTenantContext()?.id, clientToRemove = null) {
    if (!tenantId) return;
    const scopedId = `${tenantId}:${userId}`;
    const userClients = this.clients.get(scopedId);
    if (!userClients) return;
    if (clientToRemove) userClients.delete(clientToRemove);
    else userClients.clear();
    if (userClients.size === 0) this.clients.delete(scopedId);
  }

  sendToUser(userId, event) {
    const tenantId = getTenantContext()?.id;
    if (!tenantId) return false;
    const scopedId = `${tenantId}:${userId}`;
    const userClients = this.clients.get(scopedId);
    if (!userClients?.size) return false;
    let sent = false;
    for (const client of [...userClients]) {
      if (!client.res || client.res.writableEnded || client.res.destroyed) {
        this.removeClient(userId, tenantId, client);
        continue;
      }
      try {
        client.res.write(`data: ${JSON.stringify(event)}\n\n`);
        sent = true;
      } catch (err) {
        console.error(`Error sending to user ${userId}:`, err);
        this.removeClient(userId, tenantId, client);
      }
    }
    return sent;
  }

  sendToRole(role, event) {
    const tenantId = getTenantContext()?.id;
    if (!tenantId) return 0;
    let sent = 0;
    for (const clients of this.clients.values()) {
      for (const client of [...clients]) {
        if (client.tenantId !== tenantId || client.role !== role) continue;
        try {
          if (!client.res.writableEnded && !client.res.destroyed) {
            client.res.write(`data: ${JSON.stringify(event)}\n\n`);
            sent++;
          }
        } catch (err) {
          console.error(`Error sending to user ${client.userId}:`, err);
          this.removeClient(client.userId, tenantId, client);
        }
      }
    }
    return sent;
  }

  sendToBusiness(tenantId, businessId, event) {
    const targetTenant = Number(tenantId);
    const targetBusiness = Number(businessId);
    if (!Number.isSafeInteger(targetTenant) || !Number.isSafeInteger(targetBusiness)) return 0;
    let sent = 0;
    for (const clients of this.clients.values()) {
      for (const client of [...clients]) {
        if (Number(client.tenantId) !== targetTenant || Number(client.businessId) !== targetBusiness) continue;
        try {
          if (client.res.writableEnded || client.res.destroyed) {
            this.removeClient(client.userId, targetTenant, client);
            continue;
          }
          client.res.write(`data: ${JSON.stringify(event)}\n\n`);
          sent += 1;
        } catch (err) {
          console.error(`Error sending social update to user ${client.userId}:`, err);
          this.removeClient(client.userId, targetTenant, client);
        }
      }
    }
    return sent;
  }

  sendToAll(event) {
    const tenantId = getTenantContext()?.id;
    if (!tenantId) return 0;
    let sent = 0;
    for (const clients of this.clients.values()) {
      for (const client of [...clients]) {
        if (client.tenantId !== tenantId) continue;
        try {
          if (!client.res.writableEnded && !client.res.destroyed) {
            client.res.write(`data: ${JSON.stringify(event)}\n\n`);
            sent++;
          }
        } catch (err) {
          console.error(`Error sending to user ${client.userId}:`, err);
          this.removeClient(client.userId, tenantId, client);
        }
      }
    }
    return sent;
  }

  getConnectedCount() {
    const tenantId = getTenantContext()?.id;
    return [...this.clients.values()].reduce((count, clients) => count + [...clients].filter((client) => client.tenantId === tenantId).length, 0);
  }

  getConnectedUsers() {
    const tenantId = getTenantContext()?.id;
    return [...new Set([...this.clients.values()].flatMap((clients) => [...clients].filter((client) => client.tenantId === tenantId).map((client) => String(client.userId))))];
  }
}

const sseManager = new SSEManager();
export default sseManager;
