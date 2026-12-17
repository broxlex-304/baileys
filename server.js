"use strict";

const fs = require("fs");
const express = require("express");
const QRCode = require("qrcode");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
} = require("@whiskeysockets/baileys");

const PORT = Number(process.env.PORT) || 10000;
let AUTH_DIR = process.env.AUTH_DIR || "./baileys_auth";
const API_KEY = (process.env.API_KEY || process.env.HF_TOKEN || "").trim();

function isEphemeralAuthDir(dir) {
  const d = String(dir || "").replace(/\\/g, "/");
  return !d.startsWith("/var/data");
}

function resolveAuthDir() {
  const candidates = [AUTH_DIR, "./baileys_auth"].filter(
    (p, i, a) => p && a.indexOf(p) === i
  );
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const testFile = `${dir}/.write_test`;
      fs.writeFileSync(testFile, "ok");
      fs.unlinkSync(testFile);
      AUTH_DIR = dir;
      if (isEphemeralAuthDir(AUTH_DIR)) {
        console.warn(
          "AUTH_DIR=%s is ephemeral — QR login will be lost on Render redeploy/sleep. Mount a disk at /var/data and set AUTH_DIR=/var/data/baileys_auth",
          AUTH_DIR
        );
      } else {
        console.log("AUTH_DIR=%s (persistent mount path)", AUTH_DIR);
      }
      return dir;
    } catch (e) {
      console.warn("AUTH_DIR not writable (%s): %s", dir, e.message);
    }
  }
  throw new Error("No writable AUTH_DIR (remove /var/data on Render Free)");
}

function authRegistered() {
  try {
    const credsPath = `${AUTH_DIR}/creds.json`;
    if (!fs.existsSync(credsPath)) return false;
    const creds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
    return Boolean(creds && creds.registered);
  } catch {
    return false;
  }
}
// Render Free sleeps ~15m without inbound HTTP — ping under that window.
const KEEP_ALIVE_MINUTES = Math.max(2, Number(process.env.KEEP_ALIVE_MINUTES) || 4);

const app = express();
app.use(express.json({ limit: "1mb" }));

let sock = null;
let qrRaw = null;
let linked = false;
let sessionStarting = true;
let sessionBootPromise = null;

function statusPayload() {
  if (linked) {
    return { service: "martech-baileys", linked: true, status: "connected" };
  }
  if (sessionStarting || !qrRaw) {
    return {
      service: "martech-baileys",
      linked: false,
      status: "disconnected",
      message: sessionStarting ? "starting" : "scan_qr",
    };
  }
  return { service: "martech-baileys", linked: false, status: "disconnected" };
}

function requireToken(req, res, next) {
  if (!API_KEY) return next();

  const header =
    req.headers.authorization || req.headers.apikey || req.headers["x-api-key"];
  if (!header) {
    return res.status(401).json({ error: "Missing Authorization header" });
  }
  const token = String(header).replace(/^Bearer\s+/i, "").trim();
  if (token !== API_KEY) {
    return res.status(403).json({ error: "Invalid Token" });
  }
  return next();
}

function clearAuthDir() {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
  } catch (e) {
    console.error("clearAuthDir:", e.message);
  }
}

async function endSocket() {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners();
    await sock.ws?.close?.();
  } catch (e) {
    console.warn("endSocket:", e.message);
  }
  sock = null;
}

async function startSession() {
  if (sessionBootPromise) return sessionBootPromise;

  sessionBootPromise = (async () => {
    sessionStarting = true;
    qrRaw = null;
    linked = false;
    await endSocket();

    resolveAuthDir();
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();
  const registered = Boolean(state.creds?.registered);
  console.log(
    "Baileys boot: registered=%s auth_dir=%s",
    registered,
    AUTH_DIR
  );

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "warn" }),
      printQRInTerminal: false,
      browser: Browsers.macOS("Desktop"),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      // Match the previously-stable HF Baileys space: keep the WA socket warm
      // so temporary network blips don't drop the linked session as often.
      connectTimeoutMs: 60_000,
      keepAliveIntervalMs: 10_000,
    });

    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;
      console.log(
        "connection.update connection=%s qr=%s",
        connection || "?",
        qr ? "yes" : "no"
      );
      if (qr) {
        qrRaw = qr;
        sessionStarting = false;
      }
      if (connection === "open") {
        linked = true;
        qrRaw = null;
        sessionStarting = false;
        console.log("WhatsApp session connected");
      }
      if (connection === "close") {
        linked = false;
        qrRaw = null;
        sessionStarting = true;
        const code = lastDisconnect?.error?.output?.statusCode;
        console.warn("WhatsApp connection closed, code=%s", code);
        if (code === DisconnectReason.loggedOut) {
          clearAuthDir();
        }
        sessionBootPromise = null;
        setTimeout(() => {
          startSession().catch((err) => {
            console.error("Session restart failed:", err);
            sessionStarting = false;
            sessionBootPromise = null;
          });
        }, 3000);
      }
    });

    if (!registered) {
      sessionStarting = true;
    } else {
      sessionStarting = false;
    }
  })();

  try {
    await sessionBootPromise;
  } finally {
    if (linked || qrRaw) {
      sessionBootPromise = null;
    }
  }
}

async function resetSession() {
  sessionBootPromise = null;
  linked = false;
  qrRaw = null;
  await endSocket();
  clearAuthDir();
  await startSession();
}

/**
 * Render Free sleeps after ~15m with no inbound HTTP.
 * Self-ping the public /health URL while the process is awake to stay warm.
 * (Once spun down, only an external monitor can wake it.)
 */
function startKeepAlive() {
  const base = (
    process.env.RENDER_EXTERNAL_URL ||
    process.env.PUBLIC_URL ||
    process.env.KEEP_ALIVE_URL ||
    "https://baileys-uimd.onrender.com"
  ).trim();
  const publicUrl = `${base.replace(/\/$/, "")}/health`;
  const localUrl = `http://127.0.0.1:${PORT}/health`;

  const pingOne = async (url) => {
    try {
      const res = await fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(15000),
        headers: { "User-Agent": "martech-baileys-keepalive/1" },
      });
      console.log(`Keep-alive ${url} → HTTP ${res.status}`);
      return true;
    } catch (err) {
      console.warn(`Keep-alive failed (${url}):`, err.message || err);
      return false;
    }
  };

  const ping = async () => {
    // Prefer public URL (counts as inbound on Render). Fall back to localhost.
    const ok = await pingOne(publicUrl);
    if (!ok && publicUrl !== localUrl) {
      await pingOne(localUrl);
    }
  };

  setTimeout(ping, 30_000);
  setInterval(ping, KEEP_ALIVE_MINUTES * 60 * 1000);
  console.log(`Keep-alive: every ${KEEP_ALIVE_MINUTES}m → ${publicUrl}`);
}

// Public — chatbot / UptimeRobot keep-alive hits GET /health or /ping
app.get("/health", (_req, res) => {
  const registered = authRegistered();
  res.json({
    ok: true,
    linked,
    qr_ready: Boolean(qrRaw),
    session_starting: sessionStarting,
    registered,
    auth_dir: AUTH_DIR,
    auth_persistent: !isEphemeralAuthDir(AUTH_DIR),
  });
});

app.get("/ping", (_req, res) => {
  res.status(200).type("text").send("ok");
});

app.get("/", (_req, res) => {
  res.json(statusPayload());
});

app.get("/status", (_req, res) => {
  res.json(statusPayload());
});

app.get("/api/status", (_req, res) => {
  res.json(statusPayload());
});

app.get("/api/qr", requireToken, async (_req, res) => {
  if (linked) {
    return res.json({ status: "connected" });
  }
  if (!qrRaw) {
    return res.json({
      status: "generating",
      message: sessionStarting
        ? "Session starting — wait or POST /api/reset"
        : "QR not ready — try POST /api/reset with API_KEY",
      qr_ready: false,
      session_starting: sessionStarting,
    });
  }
  try {
    const qr_base64 = await QRCode.toDataURL(qrRaw);
    return res.json({ status: "waiting", qr_base64 });
  } catch (err) {
    return res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/reset", requireToken, async (_req, res) => {
  try {
    await resetSession();
    return res.json({ status: "reset", message: "Auth cleared; fetch QR again" });
  } catch (err) {
    return res.status(500).json({ error: String(err.message || err) });
  }
});

function linkedIdentities() {
  const pn = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
  // LID is required on many accounts after WhatsApp's identity migration.
  const lid =
    sock?.user?.lid ||
    sock?.authState?.creds?.me?.lid ||
    null;
  return { pn, lid };
}

async function trySend(jid, text) {
  try {
    const result = await sock.sendMessage(jid, { text: String(text) });
    return { ok: true, jid, message_id: result?.key?.id || null };
  } catch (err) {
    return { ok: false, jid, error: String(err.message || err) };
  }
}

/**
 * Evidence probe.
 * DIAGNOSE proved: recipient exists, but PN self-send fails with bad-request.
 * Claim under test: sends must target @lid when WhatsApp provides one.
 */
app.post("/api/diagnose", requireToken, async (req, res) => {
  if (!linked || !sock) {
    return res.status(503).json({ error: "Not connected", status: "disconnected" });
  }

  const digits = String(req.body?.number || "").replace(/\D/g, "");
  const { pn: me, lid: meLid } = linkedIdentities();
  const out = {
    service: "martech-baileys",
    linked: true,
    me,
    me_lid: meLid,
    digits: digits || null,
    lookup: null,
    self_send_pn: null,
    self_send_lid: null,
  };

  if (digits.length >= 8) {
    const probeJid = `${digits}@s.whatsapp.net`;
    try {
      const lookup = await sock.onWhatsApp(probeJid);
      const row = Array.isArray(lookup) ? lookup[0] : null;
      out.lookup = {
        ok: true,
        probe_jid: probeJid,
        exists: Boolean(row?.exists),
        jid: row?.jid || null,
        lid: row?.lid || null,
        raw: row || null,
      };
    } catch (err) {
      out.lookup = {
        ok: false,
        probe_jid: probeJid,
        error: String(err.message || err),
      };
    }
  } else {
    out.lookup = { ok: false, error: "Missing or invalid number" };
  }

  if (me) {
    out.self_send_pn = await trySend(me, "Martech Baileys diagnose: self-send PN");
  } else {
    out.self_send_pn = { ok: false, error: "No sock.user.id" };
  }

  if (meLid) {
    out.self_send_lid = await trySend(meLid, "Martech Baileys diagnose: self-send LID");
  } else {
    out.self_send_lid = { ok: false, error: "No me.lid on this session" };
  }

  // Back-compat field for older admin UI parsing
  out.self_send = out.self_send_lid?.ok
    ? out.self_send_lid
    : out.self_send_pn;

  return res.json(out);
});

app.post("/api/send", requireToken, async (req, res) => {
  if (!linked || !sock) {
    return res.status(503).json({ error: "Not connected", status: "disconnected" });
  }

  const { number } = req.body || {};
  const text =
    req.body?.text ||
    req.body?.message ||
    req.body?.textMessage?.text;

  if (!number || !text) {
    return res.status(400).json({ error: "Missing number or text" });
  }

  const digits = String(number).replace(/\D/g, "");
  if (digits.length < 8) {
    return res.status(400).json({ error: "Invalid number" });
  }

  const { pn: me, lid: meLid } = linkedIdentities();

  try {
    const lookup = await sock.onWhatsApp(`${digits}@s.whatsapp.net`);
    const row = lookup && lookup[0];
    if (!row?.exists) {
      return res.status(400).json({
        error: "Number not on WhatsApp",
        me,
        me_lid: meLid,
      });
    }

    // Prefer LID when WhatsApp returns one (PN send is failing with bad-request
    // on this account even for self; see /api/diagnose).
    const dest = row.lid || row.jid || `${digits}@s.whatsapp.net`;
    const via = row.lid ? "lid" : "pn";

    await sock.sendMessage(dest, { text: String(text) });
    return res.json({
      status: "sent",
      number: digits,
      jid: dest,
      via,
      me,
      me_lid: meLid,
      lookup: { jid: row.jid || null, lid: row.lid || null },
    });
  } catch (err) {
    console.error("send failed:", err);
    return res.status(500).json({
      error: String(err.message || err),
      me,
      me_lid: meLid,
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  try {
    resolveAuthDir();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  console.log(`martech-baileys listening on :${PORT}, auth_dir=${AUTH_DIR}`);
  if (process.env.CLEAR_AUTH_ON_BOOT === "1") {
    clearAuthDir();
  }
  startKeepAlive();
  startSession().catch((err) => {
    console.error("Initial session start failed:", err);
    sessionStarting = false;
    sessionBootPromise = null;
  });
});