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
      return dir;
    } catch (e) {
      console.warn("AUTH_DIR not writable (%s): %s", dir, e.message);
    }
  }
  throw new Error("No writable AUTH_DIR (remove /var/data on Render Free)");
}
const KEEP_ALIVE_MINUTES = Math.max(2, Number(process.env.KEEP_ALIVE_MINUTES) || 5);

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

/** Render free tier sleeps after ~15m without inbound HTTP. Self-ping uses public URL. */
function startKeepAlive() {
  const base = (
    process.env.RENDER_EXTERNAL_URL ||
    process.env.PUBLIC_URL ||
    process.env.KEEP_ALIVE_URL ||
    ""
  ).trim();
  if (!base) {
    console.log(
      "Keep-alive: off (Render sets RENDER_EXTERNAL_URL; or set KEEP_ALIVE_URL)"
    );
    return;
  }
  const url = `${base.replace(/\/$/, "")}/health`;
  const ping = async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      console.log(`Keep-alive ${url} → HTTP ${res.status}`);
    } catch (err) {
      console.warn("Keep-alive failed:", err.message || err);
    }
  };
  setTimeout(ping, 45_000);
  setInterval(ping, KEEP_ALIVE_MINUTES * 60 * 1000);
  console.log(`Keep-alive: every ${KEEP_ALIVE_MINUTES}m → ${url}`);
}

// Public — chatbot keep-alive ping hits GET /
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    linked,
    qr_ready: Boolean(qrRaw),
    session_starting: sessionStarting,
  });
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

/**
 * Evidence-only probe (no message to the target number).
 * - lookup: WhatsApp onWhatsApp result for the recipient
 * - self_send: control — can this linked account send to itself?
 */
app.post("/api/diagnose", requireToken, async (req, res) => {
  if (!linked || !sock) {
    return res.status(503).json({ error: "Not connected", status: "disconnected" });
  }

  const digits = String(req.body?.number || "").replace(/\D/g, "");
  const me = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
  const out = {
    service: "martech-baileys",
    linked: true,
    me,
    digits: digits || null,
    lookup: null,
    self_send: null,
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
    try {
      const result = await sock.sendMessage(me, {
        text: "Martech Baileys diagnose: self-send OK",
      });
      out.self_send = { ok: true, jid: me, message_id: result?.key?.id || null };
    } catch (err) {
      out.self_send = { ok: false, jid: me, error: String(err.message || err) };
    }
  } else {
    out.self_send = { ok: false, error: "No sock.user.id" };
  }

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

  const me = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
  const fallbackJid = jidNormalizedUser(`${digits}@s.whatsapp.net`);
  let jid = fallbackJid;
  let lookup = null;

  // Resolve PN → canonical JID when possible (Baileys docs: use onWhatsApp jid).
  try {
    const rows = await sock.onWhatsApp(fallbackJid);
    const row = Array.isArray(rows) ? rows[0] : null;
    lookup = {
      ok: true,
      exists: Boolean(row?.exists),
      jid: row?.jid || null,
      lid: row?.lid || null,
    };
    if (row?.exists === false) {
      return res.status(400).json({
        error: "Number not on WhatsApp",
        number: digits,
        jid: fallbackJid,
        me,
        lookup,
      });
    }
    if (row?.jid) jid = jidNormalizedUser(row.jid);
  } catch (lookupErr) {
    lookup = { ok: false, error: String(lookupErr.message || lookupErr) };
    console.warn("onWhatsApp failed (%s); will still attempt send to %s", lookup.error, fallbackJid);
  }

  try {
    const result = await sock.sendMessage(jid, { text: String(text) });
    return res.json({
      status: "sent",
      number: digits,
      jid,
      me,
      lookup,
      message_id: result?.key?.id || null,
    });
  } catch (err) {
    console.error("send failed to %s (me=%s) lookup=%j:", jid, me, lookup, err);
    const msg = String(err.message || err);
    return res.status(500).json({
      error: msg,
      jid,
      me,
      lookup,
      hint:
        msg === "bad-request"
          ? "WhatsApp rejected send IQ. Check /api/diagnose: if lookup.exists is false the recipient has no WhatsApp; if self_send fails the linked session cannot send at all."
          : undefined,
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