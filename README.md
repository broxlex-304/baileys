# Martech Baileys WhatsApp gateway

Small **Node.js + [@whiskeysockets/baileys](https://github.com/WhiskeySockets/Baileys)** service that pairs with [joedown11/chatbot21](https://huggingface.co/spaces/joedown11/chatbot21). It exposes the HTTP API the Python app already expects.

## API (matches `app/services/whatsapp.py`)

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/health` | No | Render health check |
| GET | `/` , `/status`, `/api/status` | No | `status: "connected"` when linked |
| GET | `/api/qr` | `apikey` or `Bearer` | QR or `{ status: "connected" }` |
| POST | `/api/send` | `apikey` or `Bearer` | Send text (`number`, `text` / `message` / `textMessage.text`) |
| POST | `/api/diagnose` | `apikey` or `Bearer` | Probe recipient via `onWhatsApp` + control self-send (no msg to recipient) |

## Deploy on Render (Web Service)

1. Push **this folder as its own GitHub repo** (repo root = this directory).
2. Render → **New → Web Service** → connect the repo.
3. Settings:

| Setting | Value |
|---------|--------|
| **Runtime** | Node |
| **Build Command** | `npm install` |
| **Start Command** | `npm start` |
| **Health check path** | `/health` |

4. **Environment variables**

| Key | Value |
|-----|--------|
| `API_KEY` | Long random secret (copy to chatbot admin **Baileys API Token**) |
| `AUTH_DIR` | `/var/data/baileys_auth` |
| `NODE_VERSION` | `20` (optional; Render often auto-detects) |

5. **Disk** (required so you do not rescan QR on every deploy)

| Setting | Value |
|---------|--------|
| Mount path | `/var/data` |
| Size | 1 GB |

6. After deploy, note the URL: `https://YOUR-SERVICE.onrender.com`

## Wire chatbot21 admin

1. Open **Admin → Settings → WhatsApp**.
2. Provider: **Baileys API (e.g. Evolution API)**.
3. **Baileys API URL**: `https://YOUR-SERVICE.onrender.com/api/send`
4. **Baileys API Token**: same as Render `API_KEY`.
5. Admin WhatsApp number(s): international digits, e.g. `923001234567`.
6. **Show QR Code** → scan with the phone that will send alerts.
7. **Send Test Message**.

## Local run

```bash
cp .env.example .env
# edit API_KEY
npm install
npm start
```

Open admin against local chatbot only if you point Baileys URL at `http://127.0.0.1:10000/api/send` (HTTPS admin on HF cannot reach localhost).

## GitHub-only push (from this monorepo folder)

```powershell
cd _baileys_github_push
git init
git add .
git commit -m "Initial Baileys gateway for Render"
git branch -M main
git remote add origin https://github.com/YOUR_USER/martech-baileys.git
git push -u origin main
```

## Render Free plan (stay awake)

Render sleeps the service after **~15 minutes** with no inbound HTTP.

This app **self-pings** `GET /health` every **5 minutes** when `RENDER_EXTERNAL_URL` is set (Render does this automatically). Optional: `KEEP_ALIVE_MINUTES=4`, or `KEEP_ALIVE_URL` if you are not on Render.

**While the process is running**, that usually keeps the instance warm. **While spun down**, nothing runs — use a free external monitor (e.g. [UptimeRobot](https://uptimerobot.com) every 5m on `/health`) or wire **chatbot21** Baileys URL so HF’s existing ~4m keep-awake pings your base URL.

Free has **no persistent disk** — session files are lost on redeploy/cold start; scan QR again when needed.

**Stay linked like before:** attach a Render disk at `/var/data` and set `AUTH_DIR=/var/data/baileys_auth`. Check `GET /health` → `auth_persistent: true`. Without that, every redeploy forces a new QR scan.

## Troubleshooting: `bad-request` while Connected

If `/status` says connected but `/api/send` returns `{"error":"bad-request"}`:

1. Call `POST /api/diagnose` with `{ "number": "<recipient digits>" }` (same auth as send).
2. If `lookup.exists` is true and **self-send to phone JID fails**, the issue is **LID addressing**, not the recipient number.
3. **Fix:** after `onWhatsApp`, send to `row.lid || row.jid` (prefer `@lid`).

Do not burn time on QR loops or Evolution-style payload variants when diagnose already shows PN self-send `bad-request`.

## Notes

- Use a **dedicated** WhatsApp number; Baileys is unofficial and can be banned.
- If logged out from the phone, delete `baileys_auth` (or disk data) and scan QR again.
- Linked QR phone (`me`) may differ from the admin **recipient** number — that is normal.