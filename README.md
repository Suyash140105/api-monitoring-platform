# PulseMonitor

**PulseMonitor** is a full-stack API uptime monitoring, incident tracking, and AI-assisted incident troubleshooting platform built with React, Vite, Tailwind CSS, Node.js, Express, PostgreSQL, and Prisma.

> **Suggested GitHub Description:** Full-stack API uptime monitoring and incident tracking platform with SSRF-hardened health checks, atomic incident lifecycle management, email/in-app alerts, and AI-assisted incident analysis.
>
> **Suggested GitHub Topics:** `api-monitoring`, `uptime-monitor`, `incident-management`, `nodejs`, `express`, `postgresql`, `prisma`, `react`, `tailwindcss`, `gemini-ai`, `ssrf-protection`

---

## 1. Project Overview

PulseMonitor continuously monitors HTTP/HTTPS API endpoints on configurable intervals (`1`, `5`, or `15` minutes), records latency and HTTP status telemetry, detects outages and recoveries atomically, notifies service owners via email and in-app alerts, and provides an **AI Incident Analyst** powered by Google Gemini to assist developers during incident triage.

---

## 2. Problem Statement

When an external or internal API degrades or goes down, small teams and solo developers often lack:
- Lightweight, self-hostable uptime monitoring with protection against Server-Side Request Forgery (SSRF) when probing user-supplied URLs.
- Reliable incident state transitions that avoid duplicate alerts or race conditions during concurrent checks.
- Fast initial triage context that summarizes probe telemetry without hallucinating server-side logs or performing unsafe autonomous fixes.

PulseMonitor addresses these gaps with a deterministic background monitoring engine, transactional incident persistence, and an isolated, human-in-the-loop AI analysis workflow.

---

## 3. Key Features

- **Authenticated Multi-Tenant Monitoring:** JWT-authenticated users manage their own monitors (create, edit, pause/resume, delete) with strict user-ownership isolation.
- **SSRF-Hardened HTTP Probing:** Validates hostnames, IPv4/IPv6 addresses, DNS resolutions, and HTTP redirect hops to block loopback, private, link-local, CGNAT, and cloud metadata targets.
- **Bounded Monitoring Engine:** Keyset-paginated monitor selection, in-memory per-monitor locking, bounded work queue, configurable worker concurrency, and single bounded transient retries.
- **Atomic Incident Lifecycle & Alerting:** `Healthy -> Down` and `Down -> Healthy` transitions persist monitor state, `CheckLog`, `Incident`, and `Notification` records inside a single Prisma `$transaction`, with post-commit outage/recovery emails via Resend.
- **Analytics Dashboard:** Aggregated uptime percentage, check breakdown (`total`, `success`, `failed`), global average latency, per-monitor performance, and recent latency time series.
- **AI Incident Analyst (Human-in-the-Loop):** On-demand and non-blocking post-incident analysis via Google Gemini (`gemini-2.5-flash` default) producing structured failure classifications, severity, summaries, **probable cause hypotheses**, manual verification steps, and confidence estimates—persisted in PostgreSQL with controlled regeneration.

---

## 4. Technology Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | React 19, Vite 8, React Router 7, Tailwind CSS v4, Recharts 3, Lucide React |
| **Backend** | Node.js (ESM), Express 5, Prisma ORM 6, `bcryptjs`, `jsonwebtoken`, `cors`, Resend SDK |
| **Database** | PostgreSQL (Prisma schema + migrations) |
| **AI Provider** | Google Gemini REST API (`generativelanguage.googleapis.com`) via built-in `fetch` |

---

## 5. System Architecture

```text
+-------------------------------------------------------------------+
|                     React + Vite Frontend                         |
|  Dashboard | Monitors | Incidents | IncidentDetail + AI Panel     |
|  Analytics | Settings | AuthContext (JWT via Authorization hdr)   |
+---------------------------------+---------------------------------+
                                  | HTTPS / JSON (Bearer JWT)
                                  v
+-------------------------------------------------------------------+
|                  Express 5 API Server (server.js)                 |
|  CORS + Trust Proxy + Sliding-Window Rate Limiters + requireAuth  |
|  /api/auth/* | /api/monitors/* | /api/incidents/* | /api/analytics|
+----------+----------------------+----------------------+----------+
           |                      |                      |
           v                      v                      v
+--------------------+  +--------------------+  +-------------------+
|  MonitoringEngine  |  |  PostgreSQL /      |  | AiIncidentAnalyst |
|  (monitoringEngine |  |  Prisma ORM        |  | (aiService.js)    |
|   + ssrfProtection)|  |  (User, Monitor,   |  | Google Gemini API |
+---------+----------+  |   Incident,        |  +-------------------+
          |             |   CheckLog,        |
          | post-commit |   Notification,    |
          v             |   IncidentAnalysis)|
+--------------------+  +--------------------+
| emailService.js    |
| (Resend Email API) |
+--------------------+
```

---

## 6. Monitoring Engine Explanation

Implemented in `backend/monitoringEngine.js` and `backend/ssrfProtection.js`:

1. **Fair Keyset Pagination:** On each tick (`checkIntervalMs: 10000`), `MonitoringEngine.tick()` queries non-paused monitors using primary-key cursor pagination (`id > lastEvaluatedMonitorId`, bounded by `DB_BATCH_SIZE`) and wraps around after reaching the end of the table. Overlap is prevented with an `isTicking` guard.
2. **Due-Check Evaluation:** `shouldCheckMonitor(monitor, now)` schedules monitors whose `lastChecked` is `null` or older than `interval * 60_000` ms.
3. **In-Memory Locking & Bounded Queue:** `activeMonitorIds` and `queuedMonitorIds` prevent duplicate concurrent scheduling for the same monitor within a single Node.js process, while `MAX_QUEUE_SIZE` caps memory growth.
4. **Worker Pool & Bounded Retry:** `drainQueue()` runs up to `MAX_CONCURRENT_CHECKS` workers. `executeCheckWithRetry()` enforces a total time budget (`15000` ms) and performs at most **1 retry** (`MONITOR_RETRY_DELAY_MS`) only for eligible transient network/timeout failures (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, socket/header/body timeouts). HTTP `4xx`/`5xx`, SSRF rejections, and `AbortError` cancellations are never retried.
5. **SSRF Protection:** `safeHttpRequest()` validates URLs, resolves DNS records before connecting, rejects private/loopback/reserved IPv4 & IPv6 ranges (including IPv4-mapped IPv6 and CGNAT `100.64.0.0/10`), handles IPv6-to-IPv4 fallback safely, re-validates redirect targets (`maxRedirects`), preserves TLS certificate verification (`rejectUnauthorized`), and sets TLS SNI to the original hostname.
6. **Graceful Shutdown:** `stop({ gracePeriodMs: 5000 })` clears the scheduler interval, drains the unstarted queue, awaits active ticks, waits up to the grace period for in-flight HTTP checks, aborts remaining `AbortController`s, and waits for all workers to settle before disconnecting Prisma.

---

## 7. Incident Detection and Lifecycle

1. **Healthy -> Down (Open Incident):**
   - Inside `prisma.$transaction`, if no `Open` incident exists for the monitor, a new `Incident` (`status: "Open"`) and `Notification` (`INCIDENT_OPENED`) are created alongside the updated `Monitor` (`status: "Down"`) and `CheckLog`.
   - Repeated `Down` checks do not create duplicate `Open` incidents.
2. **Down -> Healthy (Resolve Incident):**
   - Inside `prisma.$transaction`, the latest `Open` incident is updated to `status: "Resolved"` with `resolvedAt`, and a `Notification` (`INCIDENT_RESOLVED`) is created.
3. **Post-Commit Side Effects (Non-Blocking):**
   - **Email Alerts:** Dispatched via Resend (`emailService.js`) only after transaction commit; email failures are logged and never roll back or halt monitoring.
   - **AI Background Analysis:** If a provider key is configured, `aiService.analyzeIncidentInBackground(incidentId)` is invoked asynchronously after transaction commit without `await`, ensuring AI latency or outages never block monitoring checks, incident persistence, notifications, or shutdown.

---

## 8. AI Incident Analyst Functionality

Implemented in `backend/aiService.js`, `backend/aiRoutes.js`, `frontend/src/services/incidentAnalysisApi.js`, `frontend/src/components/IncidentAnalysisPanel.jsx`, and `frontend/src/pages/IncidentDetail.jsx`:

- **Observed Evidence Grounding:** Collects only persisted `Incident`, `Monitor`, and up to 20 recent `CheckLog` records (`status`, `statusCode`, `latencyMs`, `createdAt`), stripping any accidental URL credentials and explicitly noting telemetry limitations (`CheckLog` does not store raw DNS, TLS, socket error strings, or response bodies).
- **Structured Output Validation:** Responses from Google Gemini (`gemini-2.5-flash` by default, configurable via `AI_MODEL` and `AI_TIMEOUT_MS`) are validated before persistence against:
  - `classification`: `DNS`, `TIMEOUT`, `SSL`, `HTTP_4XX`, `HTTP_5XX`, `HTTP`, `SERVER_FAILURE`, `CONNECTION_ERROR`, `UNKNOWN`
  - `severity`: `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`
  - `summary`: non-empty string (`<= 2000` chars)
  - `probableCause`: non-empty string (`<= 2000` chars)
  - `recommendations`: 1–10 manual troubleshooting steps (`<= 500` chars each)
  - `confidence`: finite number in `[0, 1]`
- **Hypotheses, Not Confirmed Facts:** The prompt and UI clearly separate **Observed Evidence** (recorded probe telemetry) from **Probable Causes (AI Hypothesis)** and **Recommended Checks** (manual verification steps). Confidence scores represent the model's self-reported estimate based on limited probe telemetry, not a proven or calibrated accuracy measurement.
- **Controlled Execution & Concurrency:** Opening `/incidents/:id` fetches saved analysis (`GET`) without automatically triggering `POST`. Explicit user clicks run `POST` with client-side double-click protection, server-side in-memory locking (`inFlightIncidentIds`), DB `PENDING` concurrency checks (`409` on duplicate concurrent runs), and confirmation before regeneration. No chatbot or autonomous remediation is implemented.

---

## 9. Authentication and Security

- **Password Hashing:** `bcryptjs` with configurable `BCRYPT_SALT_ROUNDS` and a 72-character password length cap to prevent bcrypt CPU exhaustion.
- **JWT Authentication:** `jsonwebtoken` pinned strictly to `HS256` on both signing and verification; requires `JWT_SECRET` >= 32 bytes at startup.
- **Multi-Tenant Authorization:** Every monitor, incident, notification, analytics query, and AI analysis endpoint scopes queries by `request.user.id`, returning `404` for non-owned resources.
- **CORS & Proxy Validation:** `resolveAllowedOrigins()` enforces explicit non-wildcard origins in production (`ALLOWED_ORIGINS`); `parseTrustProxy()` rejects unconditional `trust proxy = true`.
- **Rate Limiting:** In-memory sliding-window limiters (`rateLimiter.js`) protect `/api/` (`300 / 15m`), `/api/auth/login` (`5 / 1m`), `/api/auth/register` (`10 / 1m`), monitor writes (`30 / 1m`), and AI analysis endpoints (`10 / 1m` per authenticated user).
- **Secret Isolation:** `GEMINI_API_KEY` is passed via the `x-goog-api-key` request header (never in URLs), never logged or returned to clients, and `.env` files are excluded by `.gitignore`.

---

## 10. Database Schema Overview

Defined in `backend/prisma/schema.prisma` (PostgreSQL):

- **`User`**: `id`, `name`, `email` (unique), `passwordHash`, timestamps; relations to `Monitor[]` and `Notification[]`.
- **`Monitor`**: `id`, `name`, `url`, `interval` (`1 | 5 | 15`), `isPaused`, `status` (`Healthy | Down`), `responseTime`, `statusCode`, `lastChecked`, `totalChecks`, `successChecks`, `userId`.
- **`Incident`**: `id`, `monitorId`, `status` (`Open | Resolved`), `startedAt`, `resolvedAt`.
- **`CheckLog`**: `id`, `monitorId`, `latency`, `statusCode`, `status` (`Healthy | Down`), `createdAt`.
- **`Notification`**: `id`, `userId`, `monitorId?`, `incidentId?`, `type` (`INCIDENT_OPENED | INCIDENT_RESOLVED`), `title`, `message`, `isRead`, `createdAt`.
- **`IncidentAnalysis`**: `id`, `incidentId` (unique), `status` (`PENDING | COMPLETED | FAILED`), `classification`, `severity`, `summary`, `probableCause`, `recommendations` (`Json`), `confidence` (`Float`), `errorMessage`, `provider`, `model`, `createdAt`, `updatedAt`.

---

## 11. API Endpoint Documentation

All `/api/*` endpoints except `/api/auth/register`, `/api/auth/login`, and `/api/health` require `Authorization: Bearer <token>`.

| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/auth/register` | Register a new user account |
| `POST` | `/api/auth/login` | Authenticate and receive an HS256 JWT token |
| `GET` | `/api/monitors` | List authenticated user's monitors with recent check logs |
| `POST` | `/api/monitors` | Validate URL (including SSRF check), run initial probe, create monitor |
| `PUT` | `/api/monitors/:id` | Update owned monitor configuration |
| `PATCH` | `/api/monitors/:id/pause` | Toggle pause state for an owned monitor |
| `DELETE` | `/api/monitors/:id` | Delete an owned monitor |
| `GET` | `/api/incidents` | List incidents across the user's monitors |
| `GET` | `/api/incidents/:id/analysis` | Retrieve saved AI analysis (`404 ANALYSIS_NOT_FOUND` if none exists) |
| `POST` | `/api/incidents/:id/analysis` | Generate & persist AI analysis (or return cached `COMPLETED` result) |
| `POST` | `/api/incidents/:id/analysis/regenerate` | Regenerate AI analysis for an owned incident |
| `GET` | `/api/analytics` | Overview metrics, latency series, and per-monitor performance |
| `GET` | `/api/notifications` | List recent notifications (up to 50) |
| `PATCH` | `/api/notifications/:id/read` | Mark a single notification as read |
| `PATCH` | `/api/notifications/read-all` | Mark all unread notifications as read |
| `GET` | `/api/health` | Health check (`{ "status": "ok" }`) |

---

## 12. Installation Instructions

### Prerequisites
- Node.js 20+ (tested on Node.js 24.x)
- PostgreSQL database (local PostgreSQL or Neon)
- Optional: [Resend](https://resend.com/) API key for email delivery (falls back to console mocking if unset)
- Optional: [Google AI Studio](https://aistudio.google.com/) `GEMINI_API_KEY` for live AI Incident Analyst requests

### Setup
```bash
git clone <your-repository-url>
cd api-monitoring-platform

# Install backend dependencies and generate Prisma client
npm --prefix backend install
npx --prefix backend prisma generate

# Install frontend dependencies
npm --prefix frontend install
```

---

## 13. Environment Variable Configuration

Copy the template files and replace all placeholders with your own values. **Never commit `.env` files.**

### Backend (`backend/.env` from `backend/.env.example`)
```env
DATABASE_URL="postgresql://USER:PASSWORD@HOST:PORT/DATABASE?schema=public"
PORT=3000
ALLOWED_ORIGINS="https://your-frontend-domain.com"
TRUST_PROXY=0

BCRYPT_SALT_ROUNDS=10
JWT_SECRET="replace-with-a-random-secret-at-least-32-bytes-long"
JWT_EXPIRES_IN="7d"

RESEND_API_KEY="your_resend_api_key_here"
ALERT_FROM_EMAIL="alerts@example.com"

MAX_CONCURRENT_CHECKS=5
MAX_QUEUE_SIZE=100
MONITOR_TIMEOUT_MS=10000
MONITOR_RETRY_DELAY_MS=1000
DB_BATCH_SIZE=50

GEMINI_API_KEY="your_gemini_api_key_here"
AI_MODEL="gemini-2.5-flash"
AI_TIMEOUT_MS=15000
```

### Frontend (`frontend/.env` from `frontend/.env.example`)
```env
VITE_API_URL="http://localhost:3000"
```

---

## 14. Local Development Commands

Run Prisma migrations and start the backend and frontend servers in separate terminals:

```bash
# 1. Apply database migrations (inside backend/)
cd backend && npx prisma migrate deploy

# 2. Start backend dev server (from repo root)
npm --prefix backend run dev

# 3. Start frontend dev server (from repo root)
npm --prefix frontend run dev
```

Frontend runs at `http://localhost:5173` and communicates with the backend at `VITE_API_URL` (`http://localhost:3000`).

---

## 15. Testing Instructions

```bash
# Run full backend suite (monitoring engine, scheduler, API integration, security, SSRF/CORS/proxy, AI analyst)
npm --prefix backend test

# Run frontend AI Incident Analyst integration & component rendering suite
node frontend/test-incident-analysis.mjs

# Build frontend for production
npm --prefix frontend run build
```

> **Note on test mocks vs. live services:**
> - `backend/test-ai-analyst.js` and `frontend/test-incident-analysis.mjs` mock the Google Gemini provider so automated tests run offline without consuming paid API quota.
> - `backend/test-api-integration.js` and `backend/test-security.js` require a reachable PostgreSQL database (`DATABASE_URL` in `backend/.env`) and outbound access to `https://example.com` for public URL checks.

---

## 16. Screenshots

No application screenshots are committed yet. After configuring `GEMINI_API_KEY` locally and starting the app, capture screenshots into `docs/screenshots/`:
- `docs/screenshots/dashboard.png` — Main dashboard overview
- `docs/screenshots/monitors.png` — Monitors management view
- `docs/screenshots/incident-detail.png` — Incident detail view with Observed Evidence
- `docs/screenshots/ai-incident-analyst.png` — Completed AI Incident Analyst panel

---

## 17. Known Limitations

- **Single-Instance Concurrency & Rate Limiting:** `MonitoringEngine` active locks, `AiIncidentAnalyst` in-flight locks, and `rateLimiter.js` hit counters are stored in process memory; multi-instance horizontal scaling would require distributed locks/rate limiting (e.g., Redis) and a PostgreSQL partial unique index on `Open` incidents.
- **Limited Probe Telemetry:** `CheckLog` persists `status`, `statusCode`, `latency`, and `createdAt`, not raw DNS resolution logs, TLS certificate chains, or upstream application logs. When `statusCode` is `null`, AI probable causes remain hypotheses rather than verified root causes.
- **Live Gemini & Browser Verification Pending Key:** Automated AI tests use mocked provider responses; live Gemini API generation and interactive browser end-to-end flows require configuring a valid `GEMINI_API_KEY` in `backend/.env`.
- **Pre-Existing Frontend Lint Errors:** Legacy untouched frontend files (plus pre-existing lines in `IncidentTable.jsx`) contain pre-existing ESLint warnings/errors under the strict React 19 `eslint.config.js` rules; Phase 5 new files pass ESLint cleanly.

---

## 18. Future Improvements

- Persist structured probe failure categories/error codes (`ETIMEDOUT`, `ENOTFOUND`, TLS errors) in `CheckLog` to give the AI Incident Analyst richer factual evidence.
- Move rate limiting and monitor/AI execution locks to a shared store (e.g., Redis) for multi-instance deployments.
- Add code-splitting in Vite (`build.rolldownOptions`) to reduce the main JS bundle size below 500 kB.
- Add Playwright or Cypress end-to-end browser tests with authenticated fixtures.
