import { Router } from "express";
import rateLimit from "express-rate-limit";
import auth, { tenantContext } from "../middleware/auth.middleware.js";
import role from "../middleware/role.middleware.js";
import { requireModule } from "../controllers/admin/accessControl.controller.js";
import { answerQuestion, getChatbotManagementStatus, initializePineconeIndex, requestChatbotIndexingPause, retryFailedChatbotIndexing, runChatbotIndexing } from "../services/chatbot.service.js";
import db from "../config/db.js";

const router = Router();
const chatbotManagementAccess = [auth, role("admin", "counsellor", "processing_officer"), requireModule("ai_management")];
const chatLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-7", legacyHeaders: false, message: { success: false, message: "Too many chat requests. Please try again shortly." } });
const chatbotRequestTenant = (req, res, next) => (
  req.get("authorization") ? auth(req, res, next) : tenantContext(req, res, next)
);
const withTimeout = (promise, ms = 30_000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Chat request timed out")), ms);
  promise.then(resolve, reject).finally(() => clearTimeout(timer));
});
function cleanPublicReply(value) {
  const lines = String(value || "").replace(/\s*\[\d+\]/g, "").split(/\r?\n/);
  const sourceStart = lines.findIndex((line) => /^\s*sources\s*:/i.test(line));
  return (sourceStart >= 0 ? lines.slice(0, sourceStart) : lines).join("\n").trim();
}

// Public, read-only catalog for the chatbot assessment destination selector.
router.get("/catalog/countries", tenantContext, chatLimiter, async (_req, res) => {
  try {
    const [[rows], [cityRows]] = await Promise.all([
      db.query("SELECT id, name FROM countries WHERE is_active = 1 AND is_deleted = 0 ORDER BY name"),
      db.query("SELECT c.id, c.name, c.country_id FROM cities c JOIN countries co ON co.id = c.country_id WHERE c.is_active = 1 AND c.is_deleted = 0 AND co.is_active = 1 AND co.is_deleted = 0 ORDER BY c.name"),
    ]);
    const unique = [...new Map(rows.map((row) => [String(row.name).trim().toLocaleLowerCase(), { id: row.id, name: String(row.name).trim() }])).values()]
      .map((country) => ({ ...country, cities: cityRows.filter((city) => Number(city.country_id) === Number(country.id)).map((city) => ({ id: city.id, name: String(city.name).trim() })) }));
    res.json({ success: true, countries: unique });
  } catch (error) {
    console.error("Chatbot country catalog failed:", error.message);
    res.status(500).json({ success: false, message: "Unable to load active study destinations." });
  }
});

router.post("/chat", chatbotRequestTenant, chatLimiter, async (req, res) => {
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  const history = Array.isArray(req.body?.history) ? req.body.history : [];
  if (!message || message.length > 2000) return res.status(400).json({ success: false, message: "Message is required and must be no more than 2000 characters." });
  if (history.length > 20 || history.some((entry) => !entry || !["user", "assistant", "bot"].includes(entry.role) || typeof entry.content !== "string" || entry.content.length > 2000)) return res.status(400).json({ success: false, message: "Conversation history is invalid or too long." });
  try {
    const result = await withTimeout(answerQuestion({ message, history }));
    res.json({ success: true, reply: cleanPublicReply(result.reply), ...(result.actions ? { actions: result.actions } : {}), ...(result.leadCapture ? { leadCapture: result.leadCapture } : {}) });
  } catch (error) {
    console.error("Chatbot request failed:", error.message);
    const status = /not configured|not ready/i.test(error.message) ? 503 : 502;
    res.status(status).json({ success: false, message: status === 503 ? "Chatbot is not configured yet." : "The assistant is temporarily unavailable. Please try again." });
  }
});

router.get("/admin/status", ...chatbotManagementAccess, async (_req, res) => {
  try { res.json(await getChatbotManagementStatus()); }
  catch (error) { console.error("Chatbot admin status failed:", error.message); res.status(500).json({ success: false, message: "Unable to load chatbot management status." }); }
});

router.post("/admin/index/initialize", ...chatbotManagementAccess, async (_req, res) => {
  try { res.json({ success: true, ...await initializePineconeIndex() }); }
  catch (error) {
    console.error("Pinecone initialization failed:", error.message);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || "Pinecone index initialization failed." });
  }
});

router.post("/index/full", ...chatbotManagementAccess, async (_req, res) => {
  try { res.json({ success: true, mode: "full", ...(await runChatbotIndexing("full")) }); }
  catch (error) { console.error("Full chatbot indexing failed:", error.message); res.status(error.statusCode || 500).json({ success: false, message: error.message || "Full chatbot indexing failed. Check backend configuration and logs." }); }
});

router.post("/index/sync", ...chatbotManagementAccess, async (_req, res) => {
  try { res.json({ success: true, mode: "incremental", ...(await runChatbotIndexing("sync")) }); }
  catch (error) { console.error("Incremental chatbot synchronization failed:", error.message); res.status(error.statusCode || 500).json({ success: false, message: error.message || "Chatbot synchronization failed. Check backend configuration and logs." }); }
});

router.post("/admin/index/pause", ...chatbotManagementAccess, async (_req, res) => {
  try { res.json(await requestChatbotIndexingPause()); }
  catch (error) { res.status(error.statusCode || 500).json({ success: false, message: error.message || "Unable to pause indexing." }); }
});

router.post("/admin/index/resume", ...chatbotManagementAccess, async (_req, res) => {
  try { res.json({ success: true, ...(await runChatbotIndexing("resume")) }); }
  catch (error) { res.status(error.statusCode || 500).json({ success: false, message: error.message || "Unable to resume indexing." }); }
});

router.post("/admin/index/retry-failed", ...chatbotManagementAccess, async (_req, res) => {
  try { res.json({ success: true, ...(await retryFailedChatbotIndexing()) }); }
  catch (error) { res.status(error.statusCode || 500).json({ success: false, message: error.message || "Unable to retry failed indexing records." }); }
});

export default router;
