# Martech Baileys WhatsApp gateway

Small **Node.js + [@whiskeysockets/baileys](https://github.com/WhiskeySockets/Baileys)** service that pairs with [joedown11/chatbot21](https://huggingface.co/spaces/joedown11/chatbot21). It exposes the HTTP API the Python app already expects.

## API (matches `app/services/whatsapp.py`)

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/health` | No | Render health check |
| GET | `/` , `/status`, `/api/status` | No | `status: "connected"` when linked |
| GET | `/api/qr` | `apikey` or `Bearer` | QR or `{ status: "connected" }` |
| POST | `/api/send` | `apikey` or `Bearer` | Send text (`number`, `text` / `message` / `textMessage.text`) |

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

## Notes

- Use a **dedicated** WhatsApp number; Baileys is unofficial and can be banned.
- Free Render tiers **sleep** — use Starter + disk, or expect slow first QR after idle.
- If logged out from the phone, delete the Render disk folder or clear auth and scan QR again.