# LeadOS architecture

## Overview

LeadOS is a CRM for a single company: leads, contacts, deal pipelines, tasks, notes, AI lead
scoring, workflow automation and an Instagram inbox. It is a pnpm + Turborepo monorepo with an
Express 5 API (`apps/api`), a React 19 single-page app (`apps/web`) and a shared package of zod
schemas and types (`packages/shared`), backed by one PostgreSQL database through Prisma. In
production a single Node process serves both the API and the built web app
(`apps/api/src/app.ts`, `infra/docker/api.Dockerfile`).

## System diagram

```mermaid
flowchart LR
  browser["Browser: React SPA (apps/web)"]
  shared["packages/shared: zod schemas, enums, API types"]

  subgraph api["Node process (apps/api)"]
    http["Express app: helmet, rate limits, JSON body (app.ts)"]
    modules["Route + service modules (src/modules/*)"]
    events["In-process event bus (lib/events.ts)"]
    queue["In-process job queue, concurrency 4 (lib/queue.ts)"]
    subs["Subscribers: AI auto-score, workflow engine, notifications"]
    timers["Timers: task reminders, IG delivery sweep, IG token refresh, refresh-token purge (server.ts)"]
    static["Static web build (production only)"]
  end

  db[("PostgreSQL via Prisma (prisma/schema.prisma)")]
  llm["LLM API: Gemini, Groq or OpenAI (optional)"]
  ig["Instagram Graph API (graph.instagram.com)"]
  meta["Meta webhooks"]
  hooks["User-configured webhook URLs"]

  browser -- "/api/* with Bearer token" --> http
  browser -- "GET /, assets" --> static
  shared -.-> browser
  shared -.-> modules
  http --> modules
  modules --> db
  modules -- "emit after commit" --> events
  events --> queue
  queue --> subs
  subs --> db
  subs -- "scoring / replies" --> llm
  subs -- "outbound_webhook action (safePost)" --> hooks
  timers --> db
  modules --> ig
  meta -- "POST /api/webhooks/instagram (signed)" --> http
```

The Vite dev server proxies `/api` to the API in development (`apps/web/vite.config.ts`).
`apps/web/vercel.json` also allows hosting the SPA on Vercel and rewriting `/api/*` to the API.

## Request flow: creating a lead and scoring it

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Express (app.ts)
  participant L as leads.routes / leads.service
  participant DB as PostgreSQL
  participant Q as Event bus + job queue
  participant S as ai.service
  participant P as LLM provider or rules scorer
  participant W as Workflow engine

  B->>A: POST /api/leads (Authorization: Bearer)
  A->>A: per-user rate limit, authenticate (verify JWT, load active user)
  A->>L: body(createLeadSchema, req)
  L->>DB: transaction: insert Lead + LEAD_CREATED Activity
  DB-->>L: committed
  L->>Q: emit lead.created (and lead.assigned if owner set)
  L-->>B: 201 { success: true, data: lead }
  Q->>S: ai-auto-score subscriber (skipped for CSV imports)
  S->>S: if settings.aiScoringAuto, debounce 10 s per lead
  S->>DB: load lead, open deals, recent activities
  S->>P: score (falls back to rules on error or timeout)
  P-->>S: score, factors, recommendation
  S->>DB: transaction: insert AiScore, update Lead.aiScore, LEAD_SCORED Activity
  S->>DB: notify owner if the lead is hot (score >= 70) for the first time
  S->>Q: emit lead.scored
  Q->>W: workflows with LEAD_CREATED / LEAD_SCORED triggers run
```

Sources: `apps/api/src/modules/leads/leads.routes.ts`, `leads.service.ts` (`createLead`),
`apps/api/src/lib/events.ts`, `apps/api/src/modules/ai/ai.service.ts`
(`registerAiSubscribers`, `scoreLead`), `apps/api/src/modules/workflows/workflows.engine.ts`.
A manual rescore is `POST /api/leads/:id/score`, which has its own per-user limit of 20 per
minute (`app.ts`).

## Data model

Key models only. Instagram (`IgAccount`, `IgConversation`, `IgMessage`, `IgComment`,
`IgWebhookDelivery`), `Workflow`/`WorkflowRun`, `Notification`, `RefreshToken`,
`AppSettings` and `AutoReplySettings` are left out. Status-like columns are plain strings
validated by the zod enums in `packages/shared/src/enums.ts`.

```mermaid
erDiagram
  USER ||--o{ LEAD : "owns / created"
  USER ||--o{ DEAL : "owns / created"
  USER ||--o{ TASK : "assigned / created"
  CONTACT |o--o{ LEAD : "converted from"
  LEAD ||--o{ AI_SCORE : "score history"
  LEAD |o--o{ DEAL : "optional"
  CONTACT |o--o{ DEAL : "optional"
  PIPELINE ||--|{ PIPELINE_STAGE : "ordered stages"
  PIPELINE ||--o{ DEAL : "contains"
  PIPELINE_STAGE ||--o{ DEAL : "current stage"
  LEAD |o--o{ TASK : "related"
  DEAL |o--o{ TASK : "related"
  LEAD |o--o{ NOTE : "related"
  LEAD |o--o{ ACTIVITY : "timeline"

  USER {
    string id PK
    string email
    string role "ADMIN or MEMBER"
    string status
  }
  LEAD {
    string id PK
    string status
    string source
    json tags
    int aiScore "latest score"
    string assignedToId FK
    string convertedToContactId FK
    datetime deletedAt
  }
  CONTACT {
    string id PK
    string email
    string assignedToId FK
    datetime deletedAt
  }
  PIPELINE {
    string id PK
    boolean isDefault
  }
  PIPELINE_STAGE {
    string id PK
    string pipelineId FK
    int order
    boolean isWon
    boolean isLost
  }
  DEAL {
    string id PK
    string pipelineId FK
    string stageId FK
    string leadId FK
    string contactId FK
    string status
    float value
  }
  AI_SCORE {
    string id PK
    string leadId FK
    int score
    json factors
    string triggeredBy
  }
  TASK {
    string id PK
    datetime dueDate
    string status
    datetime reminderSentAt
  }
  NOTE {
    string id PK
    string createdById FK
  }
  ACTIVITY {
    string id PK
    string type
    string performedById FK
  }
```

`Note`, `Activity` and `Task` can each relate to a lead, a contact or a deal; only some of those
links are drawn. Leads, contacts, deals and tasks are soft-deleted through `deletedAt`.

## Auth and security

- **Sign-in and sessions:** `POST /api/auth/login` checks the password with bcrypt
  (`apps/api/src/lib/password.ts`) and returns a 15-minute HS256 access token
  (`apps/api/src/lib/auth.ts`) plus a 30-day refresh token in an `httpOnly`, `SameSite=Lax`
  cookie scoped to `/api/auth` (`apps/api/src/modules/auth/auth.routes.ts`). Refresh tokens are
  stored as SHA-256 hashes, rotated on every use, and reuse after a 30-second grace window
  revokes the whole token family (`apps/api/src/modules/auth/auth.service.ts`). Five failed
  logins lock the account for 15 minutes; unknown emails are checked against a dummy hash so
  timing is the same.
- **Client side:** the web app keeps the access token in memory only and refreshes it through
  the cookie, sharing one in-flight refresh between callers (`apps/web/src/lib/api-client.ts`).
  Cookie endpoints (`/auth/refresh`, `/auth/logout`) require an `X-Requested-With: fetch`
  header as a CSRF guard (`requireFetchHeader` in `apps/api/src/lib/auth.ts`).
- **Authentication per request:** every router mounted on `secured` in `apps/api/src/app.ts`
  runs `authenticate`, which verifies the JWT and reloads the user, so a disabled user is cut off
  at once.
- **Authorization:** two roles, `ADMIN` and `MEMBER`. `requireAdmin` guards user management,
  settings changes, pipeline create/update/delete, workflow create/update/delete, Instagram
  connect/disconnect and auto-reply settings (`users.routes.ts`, `settings.routes.ts`, `pipelines.routes.ts`,
  `workflows.routes.ts`, `instagram.routes.ts`). Services add finer checks, for example only
  admins can bulk-delete leads (`leads.service.ts`) and only the author or an admin can change
  a note (`notes.service.ts`). Members can read all CRM records; there is no per-owner record
  visibility. The web app mirrors this with `RequireAuth` / `RequireAdmin` route guards
  (`apps/web/src/app/guards.tsx`).
- **Input validation:** route handlers parse bodies and queries with the shared zod schemas
  (`body()` / `query()` in `apps/api/src/lib/http.ts`, schemas in
  `packages/shared/src/schemas.ts`). A `ZodError` becomes a 422 `VALIDATION_ERROR`
  envelope with per-field details in `apps/api/src/lib/error-handler.ts`; malformed `:id`
  params return 404.
- **Hardening:** helmet with a strict Content Security Policy, a 1 MB JSON body limit, and rate
  limits (per user or IP globally, per IP + email on login/setup) in `apps/api/src/app.ts`.
  Instagram webhooks are verified with an HMAC-SHA256 signature over the raw body
  (`apps/api/src/modules/instagram/instagram.webhook.ts`). The stored Instagram access token is
  encrypted with AES-256-GCM (`apps/api/src/lib/crypto.ts`). Workflow webhooks go through
  `safePost`, which blocks private and link-local addresses and pins the resolved IP
  (`apps/api/src/lib/safe-fetch.ts`). Outside `development`/`test`, the API refuses to start
  without a `JWT_SECRET` of at least 32 characters (`apps/api/src/config/env.ts`).

## Key design decisions

- **One process, no Redis.** Background jobs, debouncing, per-key locks and rate-limit counters
  live in memory (`apps/api/src/lib/queue.ts`, `apps/api/src/lib/lock.ts`), so the deployment
  is one server and one Postgres database. The trade-off is that the API must run as a single
  instance (README, "Run one instance").
- **One set of validation rules for both apps.** `packages/shared` exports the zod schemas,
  enums and response types; the API parses requests with them and the web forms use them
  through `zodResolver` (e.g. `apps/web/src/features/auth/login-page.tsx`). Enum-like columns are
  stored as strings so adding a value needs no migration (header of `prisma/schema.prisma`).
- **Domain events after commit.** Services write in a transaction, then emit events
  (`apps/api/src/lib/events.ts`); subscribers run as queued background jobs, so AI scoring,
  notifications and workflows never slow down or fail the user's request. Each event carries a
  `depth`, and the workflow engine records runs at depth 3 or more as `SKIPPED` to stop
  automation loops (`MAX_DEPTH` in `apps/api/src/modules/workflows/workflows.engine.ts`).
- **AI is optional and has a fallback.** Gemini, Groq and OpenAI are all called through the
  `openai` SDK with a provider base URL; with no key configured, or when a call fails or times
  out, scoring uses a deterministic rules scorer (`apps/api/src/modules/ai/ai.provider.ts`,
  `ai.service.ts`, `ai.rules.ts`). When `AI_PROVIDER` is set, only that provider's key is used,
  so data is never sent to a different provider.
- **Durable Instagram webhooks.** A verified webhook payload is written to
  `IgWebhookDelivery` before the 200 is sent, and unprocessed deliveries are replayed on start-up
  and every 5 minutes, because Meta never resends an event it got a 200 for
  (`apps/api/src/modules/instagram/instagram.deliveries.ts`).
- **Same-origin deployment.** In production the API serves the built SPA and falls back to
  `index.html` for non-API GETs (`serveWebApp` in `apps/api/src/app.ts`), which keeps the
  refresh cookie first-party and lets the CSP use `'self'`. The Docker image runs
  `prisma migrate deploy` on every start (`infra/docker/api.Dockerfile`,
  `apps/api/src/scripts/migrate.ts`).

## Testing and CI

- **API integration tests** (`apps/api/tests/*.test.ts`, Vitest + supertest) run against a real
  PostgreSQL database: `tests/global-setup.ts` creates the test database and each test file
  migrates its own schema (`tests/db.ts`). They cover auth (setup, login, lockout, refresh-token
  rotation, rate limits), role enforcement and user management, lead CRUD, filters, conversion,
  bulk actions and CSV import/export, pipelines and deals, tasks and notes, analytics and
  search, AI scoring, the workflow engine and the `safePost` SSRF guard, and the Instagram
  webhook, inbox, OAuth and auto-reply flows.
- **API unit tests** next to the code: `config/env.test.ts`, `lib/crypto.test.ts`,
  `lib/safe-fetch.test.ts`, `lib/time.test.ts`, `modules/ai/ai.provider.test.ts`,
  `modules/ai/ai.rules.test.ts`, `modules/workflows/workflows.evaluator.test.ts`.
- **Shared package:** `packages/shared/src/schemas.test.ts`.
- **Web tests** (`apps/web/src/**/*.test.{ts,tsx}`, Vitest + jsdom + Testing Library) cover UI
  primitives (dialogs, dropdowns, form fields), the login, home and dashboard pages, lead
  filters and helpers, the kanban board, the pipeline editor, the workflow builder state, the
  inbox composer, drafts and comment threads, the Instagram and auto-reply settings, and the API
  client.
- **CI** (`.github/workflows/ci.yml`) runs on every pull request and on pushes to `main`, with
  a `postgres:16` service: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`,
  `pnpm format:check`, `pnpm test`, `pnpm build`, and `pnpm audit --audit-level=high --prod`.
