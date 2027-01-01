# Gnanesh AI — Personal Multi-Language AI Assistant

**Think • Create • Achieve**

A full-stack personal AI assistant and productivity platform built for **English, Tamil (தமிழ்), and multi-language** workflows. Powered by **React 18 + Vite** (Cloudflare Pages), **Node.js + Express** (Render), **PostgreSQL (Neon)** with local SQLite test support, **Google Gemini**, **local Ollama** fallback, and **Cloudflare Workers AI (FLUX)**.

---

## Core Modules

- **AI Chat** — Streaming multilingual chat (Gemini / Ollama) with code attachments, image attachments, and guest quota limits.
- **Coding Workspace** — Monaco Editor, multi-file explorer, AI Website Builder with isolated `sandbox="allow-scripts"` preview, diff viewer, and Gemini → Qwen (`qwen2.5-coder:3b`) quota fallback.
- **Document Studio** — AI document planning/generation, PDF & DOCX exports, document Q&A, and compare/convert utilities.
- **Image Studio & Image Tools Studio** — Text-to-image generation (`@cf/black-forest-labs/flux-1-schnell`), reference image upload, 2× HD resize, inpainting/adjustments, and browser media utilities.
- **Voice-to-Voice Chat** — Multilingual voice conversation interface.
- **Website Auditor** — Async crawl jobs with SSRF-protected fetching, SEO/mobile/performance checks, robots.txt handling, and polling progress.
- **AI Security Auditor** — Read-only passive checks for SSL/TLS certificates, HTTP security headers, DNS (SPF/DMARC/DKIM), cookie flags, mixed content, WordPress exposure, and PDF report exports.
- **Language & Writing Tools** — Grammar, translation, email/letter drafting, tone rewriting, summarization, and expansion.
- **Product Price Comparison** — Multi-retailer comparison, variant matching, currency-safe history deltas, and scheduled tracking.
- **Smart Reminders** — Natural-language parsing, recurrence, Web Push, SMTP/Resend email, and in-app alerts.
- **Notes & Personal Library** — Default & nested custom folders, notes/prompts/snippets, file uploads with strict MIME allowlists and per-user storage quota.
- **Resume Shortlister & Admin Panel** — Google Form/Sheets auto-sync, Drive PDF recovery, AI match scoring, branded multi-page PDF evaluation reports, RBAC, and audit logs.

---

## Architecture

```text
.
├── package.json                 # Root scripts (install:all, dev, build, test, check:syntax)
├── README.md
├── backend/
│   ├── package.json             # Express 4, pg, better-sqlite3, helmet, multer, pdf-lib, exceljs
│   ├── .env.example             # Environment variables template (never commit .env)
│   ├── server.js                # Entry point, schedulers, graceful shutdown
│   ├── config/constants.js      # Defaults, limits, extension allowlists
│   ├── database/db.js           # Dual PG / test-SQLite adapter & migrations
│   ├── middleware/              # Auth/JWT/RBAC, CSRF, rate limiters, Multer error handler
│   ├── routes/api.js            # REST + SSE endpoints under /api
│   ├── controllers/             # Request handlers per module
│   └── services/                # AI, SSRF-safe fetch, PDF, Sheets, storage, schedulers
└── frontend/
    ├── package.json             # React 18, Vite 6, Monaco Editor, Lucide icons
    ├── public/_headers          # Cloudflare Pages security headers & CSP
    ├── public/sitemap.xml       # Sitemap for public landing route
    └── src/
        ├── App.jsx              # Root state, URL routing, dynamic robots meta
        ├── services/api.js      # Centralized fetch, timeout, CSRF retry, SSE client
        ├── utils/               # Navigation, preview sandbox, language helpers & tests
        └── pages/               # Lazy-loaded feature pages
```

---

## Local Development

### Prerequisites
- **Node.js 20 LTS+**
- **PostgreSQL** (`gnanesh_ai_local` with `PGSSLMODE=disable` for local auth/accounts)
- **Ollama** (optional local fallback, e.g., `qwen2.5-coder:3b`)

### Setup & Run
```bash
npm run install:all
# Copy backend/.env.example to backend/.env and configure local DB/keys
npm run dev
```

- Frontend: `http://localhost:5173`
- Backend: `http://127.0.0.1:3001` (`GET /api/health`)

---

## Testing & Verification

```bash
# Backend tests (isolated SQLite — never touches PostgreSQL)
DATABASE_URL="" ALLOW_TEST_SQLITE=1 npm run test:backend

# Frontend utility/security tests & production build
npm run test:frontend
npm run build

# Quick syntax check
npm run check:syntax
```

---

## Security & Data Safety Notes
- Production requires a strong `JWT_SECRET` (24+ chars), PostgreSQL `DATABASE_URL`, and persistent object storage (`postgres` or R2).
- Never commit `.env` files, credentials, or production database URLs.
- All outbound URL fetchers enforce SSRF IPv4/IPv6 blocklists, DNS resolution checks, and redirect validation.
- Sandboxed code previews use `sandbox="allow-scripts"` without `allow-same-origin`.
- Database schema migrations run automatically during backend startup — always create a Neon restore point before deploying migrations.
