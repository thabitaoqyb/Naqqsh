// Quick local version: login + chat UI + secure proxy to your n8n webhooks.
// No dependencies. Needs Node.js 18 or newer.   Run:  node server.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dns = require("dns");
const net = require("net");
// Slow / unstable connections: prefer IPv4 and give each connection attempt more time.
dns.setDefaultResultOrder("ipv4first");
if (net.setDefaultAutoSelectFamilyAttemptTimeout) net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

const PORT = process.env.PORT || 3000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const FORCE_SECURE_COOKIE = process.env.FORCE_SECURE_COOKIE === "true";

// ---- 1) Users live in users.json (edit it, or run: node add-user.js ...). No restart needed. ----
// Each user:  "email": { "name", "agent", "department", "password" | "passwordHash", "webhook" (optional), "label" (optional) }
//   agent   = which AI agent the user is routed to: finance | hr | cs | master  (or any new name you add to WEBHOOKS)
//   webhook = optional personal n8n URL for THIS user/project; overrides the agent's webhook below.
const USERS_FILE = path.join(__dirname, "users.json");
// Where users come from (first match wins): env USERS_JSON, host secret file, local users.json.
function readUsersRaw() {
  if (process.env.USERS_JSON) return JSON.parse(process.env.USERS_JSON);
  for (const f of ["/etc/secrets/users.json", USERS_FILE]) if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8"));
  return {};
}
function loadUsers() {
  try {
    const raw = readUsersRaw();
    const out = {};
    for (const [email, u] of Object.entries(raw)) out[email.trim().toLowerCase()] = u;
    return out;
  } catch (e) {
    console.error("users.json could not be read:", e.message);
    return {};
  }
}
function checkPassword(u, given) {
  if (u.passwordHash) {
    const [kind, salt, hash] = String(u.passwordHash).split("$");
    if (kind !== "scrypt" || !salt || !hash) return false;
    return safeEqual(crypto.scryptSync(String(given), salt, 32).toString("hex"), hash);
  }
  return typeof u.password === "string" && safeEqual(u.password, given);
}

// ---- 2) n8n webhooks (one per agent). Replace the URL to change it. ----
const WEBHOOKS = {
  hr: process.env.N8N_HR_WEBHOOK || "https://thabit-nq.app.n8n.cloud/webhook/agent-HR",
  finance: process.env.N8N_FINANCE_WEBHOOK || "",
  cs: process.env.N8N_CUSTOMER_WEBHOOK || "",
  master: process.env.N8N_MASTER_WEBHOOK || "",
};
// Optional header your n8n Webhook node can check (Header Auth).
const SECRET = process.env.N8N_WEBHOOK_SECRET || "";
const SECRET_HEADER = process.env.N8N_AUTH_HEADER || "x-portal-secret";

const sessions = new Map(); // token -> { email, expiresAt }
const fails = new Map();    // ip -> { n, t }  (simple brute-force guard)
const clientIp = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function securityHeaders(req) {
  const secure = FORCE_SECURE_COOKIE || !!req.socket.encrypted || req.headers["x-forwarded-proto"] === "https";
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    "Cache-Control": "no-store",
    ...(secure ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
  };
}
function send(res, status, obj, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(obj));
}
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser clients; cookie SameSite still applies.
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function isAllowedWebhook(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname === "thabit-nq.app.n8n.cloud" &&
      u.pathname === "/webhook/agent-HR";
  } catch { return false; }
}
function readBody(req, max = 100000) {
  return new Promise((resolve) => {
    let d = "", big = false;
    req.on("data", (c) => { if (big) return; d += c; if (d.length > max) { big = true; d = ""; } });
    req.on("end", () => {
      if (big) return resolve({ __tooBig: true });
      try { resolve(JSON.parse(d || "{}")); } catch { resolve({}); }
    });
  });
}
function getUser(req) {
  const m = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || "");
  const session = m && sessions.get(m[1]);
  if (!session) return null;
  if (session.expiresAt < Date.now()) { sessions.delete(m[1]); return null; }
  const u = loadUsers()[session.email];
  return u ? { email: session.email, ...u } : null;
}
function extractReply(raw) {
  const text = raw.trim();
  if (!text) return null;
  let j;
  try { j = JSON.parse(text); } catch { return text; }
  if (typeof j === "string") return j;
  const roots = Array.isArray(j) ? [j[0], j] : [j];
  const keys = ["output", "text", "response", "message", "reply", "answer", "data.output", "data.text"];
  for (const r of roots) for (const k of keys) {
    const v = k.split(".").reduce((o, p) => (o == null ? undefined : o[p]), r);
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  for (const [token, session] of sessions) if (session.expiresAt < Date.now()) sessions.delete(token);
  res.setHeader("X-Content-Type-Options", "nosniff");
  const headers = securityHeaders(req);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  const url = new URL(req.url, "http://x");
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !originAllowed(req))
    return send(res, 403, { error: "طلب مرفوض بسبب اختلاف مصدر الاتصال." });

  if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...headers });
    return res.end(fs.readFileSync(path.join(__dirname, "public", "index.html")));
  }

  if (req.method === "POST" && url.pathname === "/api/login") {
    const ip = clientIp(req), f = fails.get(ip);
    if (f && Date.now() - f.t < 10 * 60 * 1000 && f.n >= 8) return send(res, 429, { error: "too_many_attempts" });
    const { email = "", password = "" } = await readBody(req);
    const u = loadUsers()[String(email).trim().toLowerCase()];
    if (!u || !checkPassword(u, password)) {
      const cur = fails.get(ip);
      fails.set(ip, { n: cur && Date.now() - cur.t < 10 * 60 * 1000 ? cur.n + 1 : 1, t: Date.now() });
      return send(res, 401, { error: "invalid" });
    }
    fails.delete(ip);
    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(token, { email: String(email).trim().toLowerCase(), expiresAt: Date.now() + SESSION_TTL_MS });
    const secure = FORCE_SECURE_COOKIE || !!req.socket.encrypted || req.headers["x-forwarded-proto"] === "https";
    return send(res, 200, { name: u.name || email, agent: u.agent, label: u.label || "", dept: u.department || "" },
      { "Set-Cookie": `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? "; Secure" : ""}` });
  }

  if (req.method === "POST" && url.pathname === "/api/logout") {
    const m = /sid=([a-f0-9]+)/.exec(req.headers.cookie || "");
    if (m) sessions.delete(m[1]);
    const secure = FORCE_SECURE_COOKIE || !!req.socket.encrypted || req.headers["x-forwarded-proto"] === "https";
    return send(res, 200, { ok: true }, { "Set-Cookie": `sid=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}` });
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    const user = getUser(req);
    if (!user) return send(res, 401, { error: "انتهت الجلسة، أعد تسجيل الدخول." });
    const body = await readBody(req, 16 * 1024 * 1024);
    if (body.__tooBig) return send(res, 413, { error: "حجم الملفات كبير جداً (الحد 8 ميغابايت)." });
    const { message = "", conversationId = "" } = body;
    // Attachments: up to 5 files, ~8 MB total. Names are sanitised.
    const files = (Array.isArray(body.attachments) ? body.attachments : []).slice(0, 5)
      .filter((f) => f && typeof f.data === "string" && f.data.length)
      .map((f) => ({
        name: path.basename(String(f.name || "file")).replace(/[^\w.\u0600-\u06FF\- ]/g, "_").slice(0, 120) || "file",
        type: String(f.type || "application/octet-stream").slice(0, 100),
        buf: Buffer.from(f.data, "base64"),
      }));
    if (files.reduce((n, f) => n + f.buf.length, 0) > 9 * 1024 * 1024) return send(res, 413, { error: "حجم الملفات كبير جداً (الحد 8 ميغابايت)." });
    const text = String(message).trim();
    if (!text && !files.length) return send(res, 400, { error: "الرسالة فارغة." });

    // The agent is decided HERE from the logged-in user, never from the browser.
    const webhook = user.webhook || WEBHOOKS[user.agent];
    if (!webhook) return send(res, 502, { error: "لم يتم ضبط رابط n8n لهذا الوكيل." });
    if (user.agent === "hr" && !isAllowedWebhook(webhook))
      return send(res, 502, { error: "رابط وكيل HR غير مسموح به أو غير آمن." });

    const headers = { "Content-Type": "application/json" };
    if (SECRET) headers[SECRET_HEADER] = SECRET;
    const payload = {
      conversationId, userId: user.email, userEmail: user.email, agent: user.agent,
      department: user.department, role: user.role || "employee", message: (text || "Please review the attached file(s).").slice(0, 8000),
      timestamp: new Date().toISOString(),
    };
    // No files: JSON (as before). With files: multipart/form-data -> n8n receives them as binary (file0, file1, ...).
    let reqBody;
    if (files.length) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(payload)) fd.append(k, String(v));
      fd.append("attachmentsCount", String(files.length));
      files.forEach((f, i) => fd.append("file" + i, new Blob([f.buf], { type: f.type }), f.name));
      reqBody = fd;
      delete headers["Content-Type"]; // fetch sets the multipart boundary itself
    } else reqBody = JSON.stringify(payload);

    const NEVER_CONNECTED = ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"];
    const causeCode = (e) => (e.cause && (e.cause.code || (e.cause.errors && e.cause.errors[0] && e.cause.errors[0].code))) || "";
    async function callN8n() {
      for (let attempt = 1; ; attempt++) {
        try {
          return await fetch(webhook, { method: "POST", headers, body: reqBody, signal: AbortSignal.timeout(60000) });
        } catch (e) {
          if (attempt >= 3 || !NEVER_CONNECTED.includes(causeCode(e))) throw e;
          console.log(`[n8n] connection failed (${causeCode(e)}), retry ${attempt}/2...`);
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
    try {
      const r = await callN8n();
      const body = await r.text();
      console.log(`[n8n] ${user.agent} -> ${r.status} ${body.slice(0, 300).replace(/\s+/g, " ")}`);
      if (!r.ok) {
        const hint = r.status === 404
          ? "رابط الاختبار لا يستقبل الآن: افتح الـ workflow في n8n واضغط Listen for test event (أو فعّل الـ workflow واستخدم رابط /webhook/)."
          : `رد n8n برمز خطأ ${r.status}.`;
        return send(res, 502, { error: hint });
      }
      if (/"message"\s*:\s*"Workflow was started"/.test(body))
        return send(res, 502, { error: "وصلت الرسالة إلى n8n لكنه رد فوراً بدون إجابة. في عقدة Webhook غيّر Respond إلى When Last Node Finishes (أو أضف عقدة Respond to Webhook في آخر الـ workflow)." });
      const reply = extractReply(body);
      if (!reply) return send(res, 502, { error: "وصل الطلب إلى n8n لكن الرد فارغ أو بصيغة غير معروفة. اجعل الـ workflow يرجع الحقل output أو text." });
      return send(res, 200, { reply });
    } catch (e) {
      const code = causeCode(e) || (e.cause && e.cause.message) || e.name || e.message;
      console.error("[n8n error]", e.message, "| cause:", code, e.cause || "");
      return send(res, 502, { error: `تعذّر الاتصال بـ n8n. السبب التقني: ${code}` });
    }
  }

  send(res, 404, { error: "not found" });
});

server.listen(PORT, () => console.log(`AI Portal listening on port ${PORT}. Use HTTPS in production.`));
