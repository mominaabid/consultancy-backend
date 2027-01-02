import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { createHmac } from "node:crypto";
import {
  buildBrandedEmailHtml, createCampaignTransport, decryptSmtpPassword, encryptSmtpPassword,
  campaignError, classifyDeliveryFailure, parseAudienceSentence, renderCampaignHtml, renderCampaignSubject,
  sanitizeCampaignHtml, scheduleTimeToUtc, validateSmtpHost, verifyCampaignClickToken,
  verifyUnsubscribeToken,
} from "./emailCampaigns.service.js";

test("SMTP credential encryption uses authenticated encryption and rejects tampering", () => {
  const oldKey = process.env.CAMPAIGN_EMAIL_ENCRYPTION_KEY;
  process.env.CAMPAIGN_EMAIL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  try {
    const encrypted = encryptSmtpPassword("synthetic-app-password");
    assert.match(encrypted, /^v1:/);
    assert.equal(decryptSmtpPassword(encrypted), "synthetic-app-password");
    assert.throws(() => decryptSmtpPassword(`${encrypted.slice(0, -1)}0`));
  } finally {
    if (oldKey === undefined) delete process.env.CAMPAIGN_EMAIL_ENCRYPTION_KEY;
    else process.env.CAMPAIGN_EMAIL_ENCRYPTION_KEY = oldKey;
  }
});

test("SMTP host validation rejects local/private and unresolved hosts", async () => {
  await assert.rejects(validateSmtpHost("localhost"), { code: "smtp_host_invalid" });
  await assert.rejects(validateSmtpHost("127.0.0.1"), { code: "smtp_host_private" });
  await assert.rejects(validateSmtpHost("192.168.1.2"), { code: "smtp_host_private" });
  await assert.rejects(validateSmtpHost("does-not-exist.invalid"), { code: "smtp_host_unresolved" });
});

test("email settings errors preserve the exact public SMTP validation reason", () => {
  assert.equal(campaignError(Object.assign(new Error("SMTP host resolves privately."), { code: "smtp_host_private" })).code, "smtp_host_private");
  assert.equal(campaignError(Object.assign(new Error("Set the encryption key."), { code: "email_encryption_unconfigured" })).code, "email_encryption_unconfigured");
});

test("campaign HTML sanitizer removes scripts, event handlers, and unsafe URLs", () => {
  const result = sanitizeCampaignHtml('<p onclick="x()">Hi <strong>{{name}}</strong><script>alert(1)</script><a href="javascript:alert(1)">bad link</a></p><iframe src="x"></iframe>');
  assert.equal(result.includes("<script"), false);
  assert.equal(result.includes("onclick"), false);
  assert.equal(result.includes("javascript:"), false);
  assert.equal(result.includes("<iframe"), false);
  assert.equal(sanitizeCampaignHtml('<a href="vbscript:alert(1)" style="background:url(https://x.invalid)">x</a>').includes("vbscript:"), false);
  assert.match(result, /<strong>\{\{name\}\}<\/strong>/);
});

test("visual email HTML retains safe formatting and personal-detail chips while removing unsafe CSS", () => {
  const result = sanitizeCampaignHtml('<p style="font-size:18px;color:#123456;text-align:center;position:fixed;background:url(https://bad.invalid)"><span data-personal-detail="country" data-fallback="your preferred country" class="personal-detail-chip">Country</span><img src="data:image/png;base64,aGVsbG8=" alt="A" style="max-width:100%;height:auto" onerror="bad()"></p>');
  assert.match(result, /font-size:18px;color:#123456;text-align:center/);
  assert.match(result, /data-personal-detail="country"/);
  assert.match(result, /data-fallback="your preferred country"/);
  assert.match(result, /<img src="data:image\/png;base64,aGVsbG8="/);
  assert.doesNotMatch(result, /position:fixed|background:url|onerror=/);
  assert.doesNotMatch(sanitizeCampaignHtml('<img src="data:text/html;base64,PHNjcmlwdD4=" alt="x">'), /data:text/);
});

test("HTML size limit removes a partial inline image tag instead of exposing its source as text", () => {
  const oversized = `<p>Keep this message</p><img class="email-editor-image" src="data:image/png;base64,${"A".repeat(1_900_000)}">`;
  const result = sanitizeCampaignHtml(oversized);
  assert.match(result, /Keep this message/);
  assert.doesNotMatch(result, /<img|email-editor-image|data:image\/png;base64/);
});

test("branded email output uses inline table styles and converts uploaded images to CID attachments", () => {
  const result = buildBrandedEmailHtml('<p>Hello <strong>student</strong></p><img src="data:image/png;base64,aGVsbG8=" alt="campus">', { name: "Educatia", email: "hello@example.test", color: "#123456" }, { senderName: "Sender", senderEmail: "sender@example.test", unsubscribeUrl: "https://example.test/unsubscribe" });
  assert.match(result.html, /<table role="presentation"/);
  assert.match(result.html, /background:#123456/);
  assert.match(result.html, /mailto:hello@example.test/);
  assert.match(result.html, /https:\/\/example\.test\/unsubscribe/);
  assert.match(result.html, /src="cid:campaign-image-1@qubix"/);
  assert.equal(result.attachments.length, 1);
  assert.equal(result.attachments[0].contentDisposition, "inline");
});

test("schedule wall time is converted with the selected timezone", () => {
  assert.equal(scheduleTimeToUtc("2099-04-01T12:00", "Asia/Karachi"), "2099-04-01 07:00:00");
  assert.equal(scheduleTimeToUtc("2099-04-01T12:00", "America/New_York"), "2099-04-01 16:00:00");
  assert.throws(() => scheduleTimeToUtc("not-a-date", "Asia/Karachi"), { code: "campaign_schedule_invalid" });
});

test("personalization escapes values and uses explicit fallbacks", () => {
  assert.equal(renderCampaignHtml("<p>{{name}} · {{country}} · {{course}}</p>", { name: "<A>", country: "", course: "Math" }, { country: "Turkey" }), "<p>&lt;A&gt; · Turkey · Math</p>");
  assert.equal(renderCampaignHtml('<p><span class="personal-detail-chip" data-personal-detail="country" data-fallback="your preferred country">{{country}}</span></p>', { country: "" }, {}), "<p>your preferred country</p>");
  assert.equal(renderCampaignSubject("Hello {{name}} in {{country}}", { name: "Amina", country: "" }, { country: "Canada" }), "Hello Amina in Canada");
});

test("sentence matcher only resolves known business values and reports ignored terms", () => {
  const parsed = parseAudienceSentence("new leads from Gujranwala interested in Turkey with IELTS 6.5 or above", { city: ["Gujranwala"], country: ["Turkey"] });
  assert.equal(parsed.filters.status[0], "new");
  assert.equal(parsed.filters.city[0], "Gujranwala");
  assert.equal(parsed.filters.country[0], "Turkey");
  assert.equal(parsed.filters.english_test[0], "ielts");
  assert.equal(parsed.filters.score_min, 6.5);
  assert.equal(parsed.ignored.length, 0);
  const unknown = parseAudienceSentence("new leads from Nowhere", { city: ["Lahore"] });
  assert.deepEqual(unknown.ignored, ["Nowhere"]);
  assert.equal(unknown.filters.city, undefined);
  const partial = parseAudienceSentence("new leads urgently from Gujranwala", { city: ["Gujranwala"] });
  assert.deepEqual(partial.ignored, ["urgently"]);
});

test("unsubscribe signatures are bound to business and normalized email", () => {
  const token = createHmac("sha256", "test-secret").update("4:person@example.com").digest("hex");
  assert.equal(verifyUnsubscribeToken("test-secret", 4, "Person@Example.com", token), true);
  assert.equal(verifyUnsubscribeToken("test-secret", 5, "Person@Example.com", token), false);
});

test("tracked click signatures include the destination and campaign", () => {
  const target = "https://example.org/info";
  const token = createHmac("sha256", "test-secret").update(`click:4:9:person@example.com:${target}`).digest("hex");
  assert.equal(verifyCampaignClickToken("test-secret", 4, 9, "Person@example.com", target, token), true);
  assert.equal(verifyCampaignClickToken("test-secret", 4, 9, "Person@example.com", "https://attacker.invalid", token), false);
});

test("delivery failure classification retries only known temporary SMTP failures", () => {
  assert.equal(classifyDeliveryFailure({ responseCode: 450 }), "retry");
  assert.equal(classifyDeliveryFailure({ responseCode: 550 }), "failed");
  assert.equal(classifyDeliveryFailure({ code: "ECONNREFUSED", command: "CONN" }), "retry");
  assert.equal(classifyDeliveryFailure({ code: "ETIMEDOUT", command: "DATA" }), "unknown");
});

test("test mode can send through an in-process fake SMTP server on localhost", async () => {
  const oldNodeEnv = process.env.NODE_ENV;
  const oldAllowLocal = process.env.CAMPAIGN_TEST_SMTP_ALLOW_LOCALHOST;
  process.env.NODE_ENV = "test";
  process.env.CAMPAIGN_TEST_SMTP_ALLOW_LOCALHOST = "1";
  const messages = [];
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 fake-smtp ESMTP\r\n");
    let buffer = ""; let authStep = 0; let collectingData = false; let message = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.includes("\r\n")) {
        const split = buffer.indexOf("\r\n");
        const line = buffer.slice(0, split); buffer = buffer.slice(split + 2);
        if (collectingData) {
          if (line === ".") { messages.push(message); message = ""; collectingData = false; socket.write("250 queued\r\n"); }
          else message += `${line}\n`;
          continue;
        }
        if (/^(EHLO|HELO)/i.test(line)) socket.write("250-fake-smtp\r\n250 AUTH LOGIN\r\n");
        else if (/^AUTH LOGIN/i.test(line)) { authStep = 1; socket.write("334 VXNlcm5hbWU6\r\n"); }
        else if (authStep === 1) { authStep = 2; socket.write("334 UGFzc3dvcmQ6\r\n"); }
        else if (authStep === 2) { authStep = 0; socket.write("235 authenticated\r\n"); }
        else if (/^(MAIL FROM|RCPT TO)/i.test(line)) socket.write("250 accepted\r\n");
        else if (/^DATA/i.test(line)) { collectingData = true; socket.write("354 send data\r\n"); }
        else if (/^RSET/i.test(line)) socket.write("250 reset\r\n");
        else if (/^QUIT/i.test(line)) { socket.write("221 bye\r\n"); socket.end(); }
        else socket.write("250 ok\r\n");
      }
    });
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const transport = await createCampaignTransport({ smtp_host: "127.0.0.1", smtp_port: port, smtp_tls: false, sender_email: "sender@example.test" }, "synthetic-password", { allowLocalhostForTests: true });
    await transport.sendMail({ from: "sender@example.test", to: "test@example.test", subject: "Local campaign test", text: "Not sent outside this process." });
    transport.close();
    assert.equal(messages.length, 1);
    assert.match(messages[0], /Local campaign test/);
    assert.match(messages[0], /Not sent outside this process/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv;
    if (oldAllowLocal === undefined) delete process.env.CAMPAIGN_TEST_SMTP_ALLOW_LOCALHOST; else process.env.CAMPAIGN_TEST_SMTP_ALLOW_LOCALHOST = oldAllowLocal;
  }
});
