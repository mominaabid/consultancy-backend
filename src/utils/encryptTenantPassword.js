import "dotenv/config";
import { randomBytes, createCipheriv } from "node:crypto";

const key = Buffer.from(process.env.TENANT_DB_ENCRYPTION_KEY || "", "base64");
if (key.length !== 32) throw new Error("Set TENANT_DB_ENCRYPTION_KEY to a base64-encoded 32-byte key");

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const password = Buffer.concat(chunks).toString("utf8").replace(/[\r\n]+$/, "");
if (!password) throw new Error("Pipe the tenant DB password to this command through stdin.");
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const ciphertext = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
process.stdout.write(`enc:v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${ciphertext.toString("hex")}\n`);

