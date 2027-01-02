import "mysql2";
import "dotenv/config";
import express from "express";
import http from "http";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

// ✅ Remove Sequelize import
// import sequelize from "./src/config/db.js";
// ✅ Remove Sequelize models import
// import "./src/models/mysql/index.js";

// ✅ Import mysql2/promise connection
import db from "./src/config/db.js";
import routes from "./src/routes/index.js";
import staffSocketManager from "./src/services/socket.service.js";
import { checkChatbotStartup } from "./src/services/chatbot.service.js";
import { startMetaLeadAdsWorker } from "./src/controllers/metaLeadAds.controller.js";
import { startSocialPublishWorker } from "./src/controllers/social.controller.js";
import { startEmailCampaignWorker } from "./src/controllers/emailCampaigns.controller.js";
import { listActiveTenants, getTenantPool } from "./src/config/tenantDatabase.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const getUploadsPath = () => {
  if (process.env.NODE_ENV === "production") {
    return "/tmp/uploads";
  }
  return path.join(__dirname, "uploads");
};

const UPLOADS_DIR = getUploadsPath();
const FORM_UPLOADS_DIR = path.join(__dirname, "uploads", "forms");

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(FORM_UPLOADS_DIR, { recursive: true });

const documentsDir = path.join(UPLOADS_DIR, "documents");
const paymentsDir = path.join(UPLOADS_DIR, "payments");

[documentsDir, paymentsDir].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

const app = express();
// Production traffic is served through one reverse proxy (Nginx). Trusting
// exactly that hop lets Express use its forwarded client IP for rate limiting.
// Keep this at 0 for local development, and override it if production uses a
// different number of trusted proxy hops.
const defaultProxyHops = process.env.NODE_ENV === "production" ? "1" : "0";
const configuredProxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? defaultProxyHops, 10);
app.set("trust proxy", Number.isInteger(configuredProxyHops) && configuredProxyHops >= 0
  ? configuredProxyHops
  : Number.parseInt(defaultProxyHops, 10));
const server = http.createServer(app);
staffSocketManager.init(server);

app.use(
  cors({
    origin: true,
    credentials: true,
  }),
);

app.use(express.urlencoded({ extended: false, limit: "10kb" }));
app.use(express.json({
  limit: "3mb",
  verify: (req, _res, buffer) => {
    if (["/api/v1/integrations/meta/webhook", "/api/v1/integrations/whatsapp/webhook", "/api/v1/integrations/social/webhook"]
      .some((path) => String(req.originalUrl || "").startsWith(path))) {
      req.rawBody = Buffer.from(buffer);
    }
  },
}));

app.use("/uploads/forms", express.static(FORM_UPLOADS_DIR, {
  dotfiles: "deny",
  index: false,
  maxAge: "1d",
  fallthrough: false,
}));
app.use("/uploads", express.static(UPLOADS_DIR));

app.use("/api/v1", routes);

const PORT = process.env.PORT || 3001;

async function start() {
  try {
    // ✅ Test MySQL connection (mysql2/promise)
    await db.master.query('SELECT 1');
    await checkChatbotStartup();
    startMetaLeadAdsWorker();
    startSocialPublishWorker(listActiveTenants, getTenantPool);
    startEmailCampaignWorker();

    server.listen(PORT, "0.0.0.0", () => {
      console.log(`🚀 Server running on port ${PORT}`);
    });

  } catch (err) {
    console.error("❌ Server startup failed:", err);
    process.exit(1);
  }
}

start();
