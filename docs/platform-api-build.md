# Audit platform: local build guide

How to build steps 1–4 of [`platform-api.md`](platform-api.md) on one machine. The design doc says what the platform is and why; this guide says where the code goes, how to run it, and what proves each task done. Section numbers like "§4" point into the design doc.

Status: written 2026-11-21; steps 0–4 built locally the same day on branch `platform-api-local` (see "Built so far" at the end). The five acceptance checks of §7 pass. The production implementations were written on 2026-11-22 and have not run on the real services yet (§10).

Scope: sections 1–7 are the local build (steps 1–4). Production is §10; the public site (step 5), admins, usage and lead summaries are recorded there too, in the order they were built. For running the app and using the MCP server see [`web/README.md`](../web/README.md); for the first deployment, [`platform-deploy-guide.md`](platform-deploy-guide.md).

## 1. What you need

- Docker with Compose, Node 22 or newer, yarn. (Checked on the main dev machine: Docker 28, Compose 2.39, Node 24.)
- `yarn` at the repo root and `yarn --cwd web` done, `npx playwright install chromium`.
- No Vercel, Neon or GitHub access. No real API keys except, optionally, `CRUX_API_KEY` for field data in quick scans.

## 2. Running it

### Files to add

`docker-compose.yml` at the repo root:

```yaml
services:
  db:
    image: postgres:17
    environment:
      POSTGRES_USER: audit
      POSTGRES_PASSWORD: audit
      POSTGRES_DB: audit
    ports: ['5433:5432']        # 5433, so a Postgres already on the machine is not in the way
    volumes: ['audit-db:/var/lib/postgresql/data']
volumes:
  audit-db:
```

`web/.env.local` (copy from a new `web/.env.local.example`):

| Variable | Local value | Used for |
|---|---|---|
| `PLATFORM_MODE` | `local` | picks the local `FileStore`, `Dispatcher`, `WorkerIdentity`. The app refuses to start with `local` when `VERCEL_ENV=production` |
| `DATABASE_URL` | `postgres://audit:audit@localhost:5433/audit` | app and migrations |
| `DATABASE_URL_TEST` | `postgres://audit:audit@localhost:5433/audit_test` | tests (§6 below) |
| `APP_URL` | `http://localhost:3000` | links, and where the worker calls back |
| `FILES_DIR` | `../.platform/files` | the local file store (add `.platform/` to `.gitignore`) |
| `INTERNAL_PASSWORD_HASH` | made by `yarn --cwd web hash-password` | internal login |
| `SESSION_SECRET` | any 32+ random characters | signs the internal cookie |
| `REPORT_TOKEN_SECRET` | any 32+ random characters | signs `/r/{token}` links |
| `LOCAL_WORKER_SECRET` | any 32+ random characters | signs the local worker's identity token |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Cloudflare's always-pass test keys (from their docs) | only needed from step 5 |
| `CRUX_API_KEY` | optional | field metrics in quick scans |

### Commands

```bash
docker compose up -d db                 # 1. database
yarn --cwd web db:migrate               # 2. create or update tables
yarn --cwd web dev                      # 3. the app, http://localhost:3000
yarn --cwd web crons                    # 4. dispatch, loader, reaper, webhooks, retention in a loop (second terminal)
yarn --cwd web key:create --name=local --scopes=audits:read,audits:start:quick,prospects:read   # 5. prints an API key once
```

There is no command to start a worker: in local mode the `Dispatcher` starts one as a child process for every dispatched audit, and its output goes to `.platform/logs/<audit id>-<attempt>.log`.

Connect an MCP client (Claude Code):

```bash
claude mcp add --transport http audit-local http://localhost:3000/api/mcp --header "Authorization: Bearer <key>"
```

Reset everything: `docker compose down -v && rm -rf .platform`.

### Rules that must hold

- Every core function takes a `Principal` and checks scopes itself.
- The scan guard runs at start, at dispatch and on a cross-domain redirect.
- A blocked request is never evidence (`lib/model/scan-quality.ts`).
- Readers see only `succeeded` audits.
- Reports open only through `/r/{token}` (sandboxed, no referrer).
- `PLATFORM_MODE=local` is refused in Vercel production.

### People, production and tests

`yarn --cwd web key:create --name=… --scopes=…` makes an API key; `yarn --cwd web admin:create --email=…` adds a person who logs in to `/internal` (usage per user is at `/internal/usage`; `/internal/mcp` gives them a personal API key inside a prompt for their AI assistant). MCP is at `http://localhost:3000/api/mcp`.

`PLATFORM_MODE=production` (private Blob, workers as runs of `.github/workflows/platform-worker.yml`, GitHub OIDC, a 5-minute tick and daily retention called by `.github/workflows/platform-cron.yml`) runs at `https://audit-tool-focusreactive.vercel.app` since 2026-11-23: §10 has the settings and what is still open, `docs/platform-deploy-guide.md` what was set up; a worker never gets the Blob token, only an upload address per file. The public site (`/`, `/scan/{id}`, `web/lib/core/public.ts`: quick scan or single page behind Turnstile and rate limits, public profile) is on with `PUBLIC_SCANS=on` (production: no bot check for now) or both `TURNSTILE_*` keys.

Platform tests are in `tests/platform/` and need a Postgres: `DATABASE_URL_TEST` (an empty DATABASE_URL_TEST counts as unset; `web/.env.local` is then not read), else `yarn test` (`scripts/run-tests.ts`) starts a throwaway one when `initdb` / `pg_ctl` are installed (`tests/global-setup.ts`), also when `DATABASE_URL_TEST` names a database on this machine that takes no login (Docker is off); when neither, the platform tests skip (the domain-lock test with the reason), or fail to connect when `DATABASE_URL_TEST` is set. `scripts/build-model.ts <run dir>` builds the model of a run folder. Runs made before the platform are not imported.

## 3. Where the code goes

```
docker-compose.yml
lib/
  model/                     zod schemas of the AuditModel (site document, page record, lead summary). Zod only:
                             no fs, no Playwright, so web/ can import it. buildAuditModel lives next to it in
                             lib/model/build/ and may use anything
  platform-worker/           the worker's side: app client (register, heartbeat, status, progress, guard,
                             upload), snapshot + restore, secrets masking before upload
scripts/
  platform-worker.ts         one worker entry, used by the local Dispatcher now and by audit.yml later
  build-model.ts             <run dir> → model/ files, for trying the model on stored runs
web/
  db/
    schema.ts                Drizzle tables, from the SQL in §4 "Exact schema"
    migrations/              generated SQL, committed
    client.ts                one connection pool
  lib/
    platform/
      types.ts               the three interfaces (§4 below)
      index.ts               picks implementations by PLATFORM_MODE
      local/                 disk file store, child-process dispatcher, HMAC identity
      production/            private Vercel Blob, GitHub dispatch, GitHub OIDC (§10 below)
    core/                    every operation, each taking a Principal:
      principal.ts  audits.ts  queue.ts  guard.ts  attempts.ts  reaper.ts  loader.ts
      prospects.ts  reports.ts  webhooks.ts  jobs.ts  lead-summary.ts  results.ts
    mcp/                     tool definitions: name, description, zod input, call into core
  app/
    api/mcp/route.ts
    api/worker/{register,heartbeat,status,progress,guard,upload-token}/route.ts
    api/v1/{guard,prospects,audits/import,audits/[id]/gate-runs}/route.ts
    api/internal/...         what the internal pages call
    r/[token]/[...path]/route.ts
    internal/...             login, dispatch form, runs list, run page, keys
  scripts/
    local-crons.ts  create-key.ts  hash-password.ts  reload-audits.ts  seed-prospects.ts
tests/platform/              database and run-path tests (§6 below)
```

Two rules for the layout:

- **`web/` imports from the root `lib/` only through `lib/model/`.** Today `web/` is its own app with its own lockfile and `outputFileTracingRoot` set to `web/`, and it imports nothing from the root. For the local build, add a path alias `@model/*` → `../lib/model/*` in `web/tsconfig.json`, set `experimental.externalDir: true` in `next.config.mjs`, and add `zod` to both `package.json` files at the same version. Whether Vercel's build accepts this, or the repo needs yarn workspaces, is a deployment question (§8 below); nothing else may depend on the answer.
- **One worker entry.** `scripts/platform-worker.ts` does what the shell in `audit.yml` does today (build the CLI arguments, run `start.ts`, upload) plus registration, heartbeat, snapshots and the model build. The local `Dispatcher` and, later, the workflow both run this file, so the code path proven locally is the one production uses.

## 4. The three interfaces

`web/lib/platform/types.ts`:

```ts
/** Private file storage. Keys are paths like `audits/<id>/<attempt>/model/site.json.gz`. */
export interface FileStore {
  put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, opts?: { contentType?: string }): Promise<{ bytes: number; sha256: string }>;
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; bytes: number; contentType?: string } | null>;
  list(prefix: string): AsyncIterable<{ key: string; bytes: number }>;
  delete(keys: string[]): Promise<void>;
  /** What a worker needs to upload under `prefix` and nowhere else. Local: a URL on the app plus a signed token. */
  issueUpload(prefix: string, ttlSeconds: number): Promise<{ url: string; headers: Record<string, string> }>;
}

export type WorkerKind = 'audit' | 'render-pdf';

export interface DispatchRequest {
  kind: WorkerKind;
  /** audits.id or jobs.id */
  id: string;
  attempt: number;
  nonce: string;
  /** Everything the worker needs to build its command line; never a secret. */
  inputs: Record<string, string>;
  resumeFromAttempt?: number;
}

/** Starts and controls workers. Throws DispatchUnavailable when the backend refuses; the row then stays queued. */
export interface Dispatcher {
  dispatch(req: DispatchRequest): Promise<void>;
  /** For the reaper: is a run for this attempt waiting, running or gone? */
  state(id: string, attempt: number): Promise<'waiting' | 'running' | 'gone'>;
  cancel(id: string, attempt: number): Promise<void>;
}

export interface WorkerClaims {
  /** Identifies the run on the backend: GitHub's run_id, or the local child's id. */
  runId: string;
  runAttempt: number;
}

/** Checks the token a worker sends to `register`. Returns null when it is not valid. */
export interface WorkerIdentity {
  verify(token: string): Promise<WorkerClaims | null>;
}
```

Local implementations:

- **`FileStore`**: files under `FILES_DIR`, the key as the relative path; refuse any key that leaves the folder. `issueUpload` returns `POST {APP_URL}/api/worker/upload` with a token signed by `LOCAL_WORKER_SECRET` that names the prefix.
- **`Dispatcher`**: `spawn('npx', ['tsx', 'scripts/platform-worker.ts', …])` at the repo root, in its own process group, with a results folder of its own (`.platform/work/<id>-<attempt>/`) so two workers never share `audit-results/`. `state` reads a pid file; `cancel` kills the group.
- **`WorkerIdentity`**: a short-lived token signed with `LOCAL_WORKER_SECRET`, carrying the child's id.

## 5. Tasks

Each task is meant to be a day or less; the day counts are rough guesses, about 40 working days in total for one person. "Done when" names the check; tests live in `tests/platform/` unless noted.

### Step 0: foundation (about 3 days)

| # | Task | Done when |
|---|---|---|
| 0.1 | `docker-compose.yml`, `.env.local.example`, `.gitignore` entries, `db:migrate` / `crons` / `key:create` / `hash-password` scripts in `web/package.json`; Drizzle, `pg`, zod added | `docker compose up -d db && yarn --cwd web db:migrate` runs on an empty machine |
| 0.2 | Test harness (§6 below) | a sample test creates a schema, runs the migrations, inserts a row, drops the schema |
| 0.3 | `web/lib/platform/types.ts`, the local `FileStore`, and the `PLATFORM_MODE` switch with the production refusal | tests: put / get / list / delete; a key with `..` is refused; starting with `local` and `VERCEL_ENV=production` throws |
| 0.4 | `lib/model/` import path from `web/` (alias, `externalDir`, zod in both packages) | `yarn --cwd web build` passes with one schema imported from `lib/model/` |

### Step 1: runs through the platform (about 12 days)

| # | Task | Done when |
|---|---|---|
| 1.1 | Tables `sites`, `site_aliases`, `audits`, `audit_attempts`, `artifacts`, `rate_events`, `action_log`, `api_clients` as Drizzle schema + first migration | the migration matches the SQL in §4; the partial unique index on active audits rejects a second row in a test |
| 1.2 | `Principal` (internal session, API client, report token) and the scope check helper; internal login route (password hash, per-IP limit of 5 per 15 min, signed cookie) | tests: a core call without a principal throws; the sixth wrong password is refused; a tampered cookie is refused |
| 1.3 | Site resolution: normalise a URL, registrable domain from the Public Suffix List (private section included), find or create `sites`, alias lookup | tests with `www.`, a `github.io` host, an IDN host, an alias |
| 1.4 | `core/audits.startAudit` (creates the row as `queued`, UUID id, `profile`, `profile_hash`, `comparable_key`), `getAudit`, `listAudits`, `cancelAudit` | tests: two simultaneous starts for the same client, site and profile give one audit |
| 1.5 | `core/queue.dispatchNext` with caps per source; the local `Dispatcher`; `local-crons.ts` with advisory locks | a queued audit becomes `dispatched` and a child process starts; a second cron loop running at the same time dispatches nothing twice |
| 1.6 | Worker routes `register`, `heartbeat`, `status`, `progress`, `upload-token` and `upload`; local `WorkerIdentity`; session token per attempt | tests: wrong nonce refused; second register for the same attempt refused; a call with an older attempt's session gets 409 |
| 1.7 | `scripts/platform-worker.ts` + `lib/platform-worker/`: register, heartbeat loop, build CLI arguments (replacing `toCliArgs` duplication with the workflow), run `start.ts`, forward progress, upload the run folder's files under `audits/{id}/{attempt}/`, report the final status | a quick scan of a local fixture site started from a test ends `succeeded` with a `report_html` artifact row |
| 1.8 | Snapshots: content-addressed upload after `saveProgress`, restore before `--proceed` (design §8.6) | test: kill the worker mid-crawl, restore in a fresh folder, the run finishes and the page count is complete |
| 1.9 | Reaper: the three rules of §3, at most 2 redispatches | tests with a fake clock: never registered → redispatch; heartbeat stopped → `stalled` then resumed; third failure → `failed` |
| 1.10 | `/r/{token}/report.html` and `/r/{token}/a/{artifact}`: signed token, sandbox header (`sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals`, never `allow-same-origin`), `Referrer-Policy: no-referrer` | tests: expired or altered token refused; both headers present; a path outside the audit refused |
| 1.11 | Internal pages on the new core: the dispatch form, runs list and run page read `audits`; live progress reads the row; `/runs` and `/view` move under `/internal`; `DISPATCH_SECRET` removed | by hand: log in, start a quick scan, watch progress, open the report with its screenshots |
| 1.12 | `--pdf` in the audit tool (design §8.9): Phase 2, 3, 4 and the teaser print a PDF only with the flag or `pdf: true` in `.seoauditrc`; `scripts/render-pdf.ts`; README, `CLAUDE.md`, `completions.sh` | existing tests pass; a run without `--pdf` writes Markdown and HTML and no PDF. Wait for the "Teaser PDF" decision (§12) before touching the teaser stage |

### Step 2: the API (about 9 days)

| # | Task | Done when |
|---|---|---|
| 2.1 | Tables `prospects`, `suppressed_domains`; `web/scripts/seed-prospects.ts` (imports `docs/gtm/companies.csv`, or `--sample` for five made-up rows) | row counts match the CSV; `do_not_contact` rows carry the flag |
| 2.2 | Scan guard (`core/guard`) called from `startAudit`, from dispatch, and by the worker route `guard`; the worker asks it on a cross-domain homepage redirect | tests: a `do_not_contact` domain is refused by `www.` and apex forms; an audit guarded while queued is not dispatched; a redirect to a guarded domain ends `cancelled` with nothing stored |
| 2.3 | API keys: `create-key.ts`, hash at rest, bearer auth, `rate_limit_per_hour` through `rate_events` | tests: revoked key refused; the limit returns `rate_limited` |
| 2.4 | MCP endpoint with `start_audit` (idempotency, own in-progress audit, reuse of a recent one that is not blocked), `get_audit`, `wait_for_audit`, `list_audits`, `cancel_audit` | an MCP client lists the tools and completes a quick scan; a test covers each `reused` value |
| 2.5 | `get_prospect`, `list_prospects`; REST `GET/POST /prospects`, `PATCH /prospects/{id}`, `GET /guard` | tests per route and scope |
| 2.6 | `get_report_url` | the returned link opens the report without a cookie and stops after its expiry |
| 2.7 | Webhooks: `webhook_deliveries`, signing with timestamp, retries, address check (resolve, refuse private ranges, no redirects) | tests against the local logging endpoint: one delivery on success; retry after a 500; a `localhost` address is refused when `PLATFORM_MODE` is not `local` |
| 2.8 | `jobs`, `request_pdf`, the `render-pdf` worker kind (restores report text and images, prints, uploads) | `request_pdf` on a finished audit produces a `report_pdf` artifact; a second request joins the first job |

### Step 3: the model (about 10 days)

Before 3.1, two pieces of design work that the design doc leaves open:

- **The schemas.** Write `lib/model/site.ts` and `lib/model/lead-summary.ts` as zod, field by field, from what the consumers in design §2 read today. Review them before any builder code.
- **The first explicit codes** (design §8.2): count finding titles across the stored runs in `audit-results/` and `lead-results/`, take the 50 most frequent plus the lead types and the security checks.

| # | Task | Done when |
|---|---|---|
| 3.1 | Zod schemas for the site document and the lead summary, with descriptions on every field | reviewed; `z.toJSONSchema` output reads well as documentation |
| 3.2 | Finding codes: explicit `code` on `Issue` for the first list, derived codes with `params` for the rest, `check_types` seed, aliases | test: derived codes are identical across two builds of every fixture run; no code contains a number or a URL |
| 3.3 | Scan quality: one function with the thresholds, blocked pages marked, their findings dropped | tests from fixtures: a clean run is `ok`; a run with a challenged homepage is `blocked` and has no scores |
| 3.4 | `buildAuditModel` for the site part: site profile, vendors and tracking IDs (`lib/model/vendor-kinds.ts`), scores, recommendations, findings without occurrences, site checks, field metrics, lead-scan info; writes `model/site.json.gz` and `raw-archive.tar.gz` | `npx tsx scripts/build-model.ts <run dir>` validates against the schema for every stored run, full, lead and single-page |
| 3.5 | Tables `audit_documents`, `load_progress`, `check_types`, `check_type_aliases`, `findings`, `scores`, `recommendations`, `site_checks`, `scan_quality`, `site_profiles`, `field_metrics` | migration applied |
| 3.6 | Loader: reads the attempt that reported `built`, loads in transactions with `load_progress`, refuses an unknown model major, sets `succeeded`; the worker now reports `built` | tests: a loader killed halfway resumes and the row counts are right; an unknown major leaves the audit `built` with `load_blocked` |
| 3.7 | Run profiles in the tool (design §8.1): the `public` profile skips the JS-secrets scan, the takeover check and the gate; `disclosures` table, a row opened or updated per hit in the `standard` profile | tests: a public-profile run has neither check row; a second scan of the same exposure updates the row |
| 3.8 | Dropped (see "Stored runs are not imported" below; `web/scripts/import-run.ts` was built, measured and removed). `web/scripts/reload-audits.ts` rebuilds audits already in the database after a model change | — |

### Step 4: lead results (about 7 days)

| # | Task | Done when |
|---|---|---|
| 4.1 | Fingerprint as a worker step after every audit; `technologies`, `tracking_ids` tables and model fields | a full audit and a quick scan both have stack rows; a failing fingerprint does not fail the audit |
| 4.2 | Gate as a worker step after standard-profile quick scans; `lead_gate_runs`, `lead_facts`, `depends_on` per fact type; `gate-suspended.json` read from the checkout | a quick scan of a fixture site with planted defects yields passed facts in the tables |
| 4.3 | Secrets masking before upload (design §8.14), in the worker and in the pipeline's publish | test: a stored script with a planted key is masked on disk and the recorded hash is the original's |
| 4.4 | `get_lead_summary` with its published output schema, including `scan_quality` rules, `outreach_blocked`, `gate_run_at`, permanent internal links | tests: blocked scan → null scores and only allowed facts; open disclosure → `outreach_blocked` |
| 4.5 | `get_site`, `list_findings`, `get_tech_stack`, `get_recommendations`, `get_site_checks`, `list_check_types` | a test per tool; each result names the audit it used |
| 4.6 | Pipeline on the API: a prospect store interface with an API-backed implementation used by `lead-pipeline.ts`, `stages.ts`, `fingerprint.ts`, `score.ts` and `audit-companies.ts`; guard calls before `fingerprint` and `scan` | the existing `tests/leads-*` pass against both implementations; no code path writes the CSV when the API store is configured |
| 4.7 | `POST /audits/import`, `POST /audits/{id}/gate-runs`; `lead-pipeline.ts publish`, also after `rerank` | a local pipeline scan appears in `get_lead_summary`; a `rerank` adds a gate run and nothing else changes |

## 6. Tests

- Runner: `yarn test` runs `scripts/run-tests.ts`, which runs `tests/global-setup.ts` once, then `tsx --test` on `tests/**/*.test.ts` (Node 18+), then tears the setup down. Platform tests go in `tests/platform/` and import from `web/` by relative path, as `tests/web-*.test.ts` already do.
- Database: tests need Docker's Postgres. Each test file creates a schema with a random name in `DATABASE_URL_TEST`, runs the migrations into it, and drops it at the end, so files can run in parallel and never see each other's rows. When `DATABASE_URL_TEST` is not set (an empty DATABASE_URL_TEST counts as unset, and `web/.env.local` is then not read), or names a database on this machine that takes no login, `yarn test` starts a throwaway Postgres cluster (`initdb` + `pg_ctl`, as a non-root user) and removes it at the end; with no Postgres installed `yarn test` prints a message and the platform tests are skipped (with `DATABASE_URL_TEST` set to a database that takes no login, they fail). `tests/platform/prospect-domain-lock.test.ts` also starts a throwaway local Postgres with `initdb` / `pg_ctl` on its own when `DATABASE_URL_TEST` is not set, and is skipped with the reason only when none can be found or started.
- Time: `core` functions that depend on time take a `now` argument, as `newRunId` does today, so the reaper and expiry tests need no waiting.
- Workers: most tests use a fake `Dispatcher` that records requests. Three tests start a real worker against a local fixture site (served from `tests/fixtures/`): one clean quick scan, one killed and resumed, one redirecting to a guarded domain. They are slow and carry a `slow` tag.
- No test reaches the internet.

## 7. Seed data and the acceptance run

Seed:

- Prospects: `yarn --cwd web tsx scripts/seed-prospects.ts --sample`, or the real CSV.
- Audits: stored runs are not imported. Run an audit through the platform, or publish a lead-pipeline run (`npx tsx scripts/lead-pipeline.ts publish`). After a model change, `yarn --cwd web tsx scripts/reload-audits.ts [<audit id> …]` rebuilds audits already in the database from their raw archive.

The local build is done when these five pass, in order (they are the five checks in design §10):

1. `docker compose down -v`, then the five commands of §2, on a clean checkout: no manual step.
2. All stored runs import. For abilio.com, record the size of `audit_documents`, of `findings` and the load time in design §4's "not settled" list.
3. From the internal page, start a quick scan of a real site; kill the worker process during the crawl; within 15 minutes the audit resumes and ends `succeeded`.
4. From an MCP client with a key holding `audits:read` + `audits:start:quick`: `start_audit`, `wait_for_audit`, `get_lead_summary`. The summary validates against its schema, and a second `start_audit` with `reuse_if_newer_than_hours` returns `reused = recent`.
5. `lead-pipeline.ts scan --only=<domain>` with the API store configured, then `gate`, then `rerank`: the prospect's stage changes through the API, the scan is in the database, and two gate runs are listed.

## 8. Left for deployment

This is the list as of 2026-11-21. Items 1, 2 and 4 were written on 2026-11-22 and item 3 has an interim answer: see §10, which also says what is still open. The list is kept as it was written.

1. **Production implementations of the three interfaces.** Only the local ones exist. To write: a Vercel Blob `FileStore`, a GitHub Actions `Dispatcher`, and a `WorkerIdentity` that verifies GitHub's OIDC token.
2. **The worker workflow.** `.github/workflows/audit.yml` is still the old flow with `upload-results.mjs`. It has to run `scripts/platform-worker.ts` with `id-token: write`.
3. **Report rendering and re-scoring.** Both run the audit tool as a child process from the repo root with tsx (`scripts/render-report.ts`, `scripts/score-run.ts`). That does not work in a Vercel function as it is. Options: a worker job that renders and stores the HTML, or a build that bundles the generator. The generator used about 600 MB of memory for a 910-page report, which also has to fit. Not decided.
4. **Crons.** Locally `web/scripts/local-crons.ts` loops over reaper, dispatch, jobs, loader, re-score, webhooks and retention. Production needs a cron route for each and entries in `web/vercel.json`. Each route wraps its step in `gated()` (`web/lib/core/cron-gate.ts`), and only the reaper's settles: while no audit, job or webhook delivery is open the crons read one Blob marker and never query Postgres, so Neon scales to zero. Requests that create work (start, continue, cancel, PDF, import complete) raise the marker after their write; a 6-hour fallback tick covers a lost raise and retention.
5. **The database.** Nothing has run against Neon. `pg` with a pool works locally; on Vercel it needs Neon's pooled address. One pass on a Neon branch has to confirm the pooled connection, the advisory locks through the pooler, and the seven migrations.
6. **The four platform checks** in design §12 (cron frequency, Blob upload tokens, images in the sandboxed report, GitHub OIDC claims). None is done.
7. **The build.** Whether Vercel builds `web/` with imports from the root `lib/model/`, or the repo moves to yarn workspaces.
8. **The public site** (step 5): public quick scan and single page, with Turnstile and rate limits. Today `/` redirects to `/internal`.
9. **Existing data.** Copying the existing public Blob uploads to the private store and removing the public copies.

Before going live:

- **Secrets and settings:** production values for `SESSION_SECRET`, `REPORT_TOKEN_SECRET`, the worker secret or OIDC audience, and `INTERNAL_PASSWORD_HASH`. The login limit believes forwarded headers only on Vercel or with `TRUST_PROXY=1`.
- **Untested paths:** the worker's "no progress for 30 minutes" kill, and the cron script run as a whole process.
- **Open decisions:** design §12.

Order: an internal-only deployment first (items 1–7), one real audit end to end on a preview deployment against a Neon branch, then the public site and the data copy. Item 3 has a design choice in it and is settled first.

## 9. Everything on Vercel (no GitHub Actions)

Written 2026-11-21. The goal in design §13 ("Worker"): compute and storage all on Vercel. This changes §8 above where it assumes GitHub Actions; the other §8 items stay.

1. **Worker in Vercel Sandbox** (a function stops after about 13 min; a full crawl can take about 6 hours).
   - Image: Node, the repo at the deployed commit, `node_modules`, Playwright Chromium and its system libraries. A Sandbox snapshot, not an install on every start.
   - A Sandbox `Dispatcher`: start a Sandbox running `scripts/platform-worker.ts`, `state` (waiting / running / gone) for the reaper, `cancel`.
   - `WorkerIdentity`: instead of GitHub OIDC, a short-lived token the dispatcher signs for one audit and attempt (as the local identity does).
   - Session limit: if Sandbox's maximum session is under a full audit's length (not confirmed), the worker stops cleanly before it and the reaper starts a new Sandbox that resumes from the snapshot. Snapshots and `--proceed` exist; a planned stop before a time limit does not.
   - Retire `.github/workflows/audit.yml`, `upload-results.mjs` and `lib/blob.ts`.
2. **Report rendering and re-scoring** (§8 item 3): run them as Sandbox jobs on the same image through the `jobs` table, as PDF jobs do; the generator needs about 600 MB. The alternative is bundling the generator into a function.
3. **Blob `FileStore`**, private, with worker upload tokens. Open: whether a token can cover a folder or only one file (if one file, tokens per batch of files).
4. **Cron routes** with `gated()` and `web/vercel.json` entries (§8 item 4). Open: whether the plan allows a cron every minute.
5. **Neon:** pooled address; one pass on a Neon branch for the migrations and advisory locks through the pooler.
6. **Build:** `web/` importing the root `lib/model/` on Vercel, or yarn workspaces. The Sandbox image needs the root project too.
7. **Secrets:** `SESSION_SECRET`, `REPORT_TOKEN_SECRET`, the worker token key, `INTERNAL_PASSWORD_HASH`, and the audit's API keys (PageSpeed / CrUX, LLM, `WPSCAN_API_TOKEN`), which must also reach the Sandbox.
8. **Existing data:** copy the public Blob uploads to the private store, delete the public copies.
9. **Public site** (step 5): needed to go public, not for the move.
10. **Outbound traffic from Vercel's addresses:** the crawl and the site probes (DNS, crt.sh, exposure probes) come from Vercel IP ranges, which some sites block. Compare the blocked-scan share with GitHub runs on the first audits.

**Order:** (1) prove one real full audit in Sandbox, including a stop and resume, and record time, CPU and memory (also replaces the cost guesses below); (2) Blob `FileStore`, Sandbox dispatcher and identity, cron routes; (3) one real audit end to end on a preview deployment against a Neon branch; (4) rendering and re-scoring as Sandbox jobs; (5) public site and the data copy.

**Cost estimate, not measured** (2026-11-21, `iad1` list prices: Sandbox $0.128 per active CPU hour, $0.0212 per GB-hour of memory). For the plentific.com full audit (617 pages, 97 min): the crawl on a 4 vCPU / 8 GB Sandbox about $0.50–1.10, mostly the CPU share, which is a guess (30–60 %); loader, re-score and render under $0.01; Blob about 77 MB kept, about $0.005; Neon storage about 13 MB (`pages` rows about 19.5 kB each). Neon compute is billed while the database is awake; with the gated crons it sleeps between audits.

## 10. Production on GitHub Actions (2026-11-22)

Decided 2026-11-22: the worker stays on GitHub Actions for now; §9 (Vercel Sandbox) remains the goal. `PLATFORM_MODE=production` now starts. Nothing below has run against Vercel, Neon or GitHub yet: the code is tested against stand-ins (`tests/platform/production.test.ts`), and the first run on the real services is the check.

### What was written

- **`BlobFileStore`** (`web/lib/platform/production/blob-file-store.ts`): a private Blob store, read and written with its read-write token. Files that are overwritten (cron markers, snapshot manifests) are read past the CDN cache; an attempt's files and rendered reports are cached.
- **Worker uploads.** The worker never gets the store token. The upload grant of a production store says `presign: true`, and for each file the worker asks `POST /api/worker/upload-url {area, key, content_type}` with its session. The app checks that the key lies under the session's own prefix and answers with a presigned `PUT` for that one pathname, valid 15 minutes. The app holds one store-wide upload delegation (`issueSignedToken`, renewed hourly) and signs each address itself, so a file costs no call to the Blob API. This answers the "upload tokens" check of design §12. Checked 2026-11-23 against the real private store with `web/scripts/check-blob-store.ts`: the Blob API accepts the upload request as written, an upload overwrites, and an address refuses any other pathname.
- **`GitHubDispatcher`** (`github-dispatcher.ts`): `workflow_dispatch` of `.github/workflows/platform-worker.yml` with `kind`, `id`, `attempt`, `nonce`, `app_url`. Any refusal or network error is `DispatchUnavailable`, so the row stays queued; a 4xx is also logged, because it means a wrong token, repository or workflow. `state` and `cancel` find the run by its name (`platform <kind> <id> #<attempt>`) in the last 300 runs of the workflow. When GitHub cannot be read, `state` answers `waiting` and the reaper's 60-minute limit decides.
- **`GitHubWorkerIdentity`** (`github-identity.ts`): verifies the RS256 signature against GitHub's published keys (cached for an hour) and checks issuer, audience, expiry, `repository`, optionally `repository_id`, `event_name` = `workflow_dispatch`, `ref` and `workflow_ref` (the worker workflow on the configured branch). Returns `run_id` and `run_attempt`. The claims do not name the audit; the nonce does.
- **The worker workflow** (`.github/workflows/platform-worker.yml`): validates its inputs, refuses an `app_url` that is not in the repository variable `PLATFORM_APP_URLS` (the identity token is sent there), installs, and runs `scripts/platform-worker.ts`. The worker asks GitHub for the OIDC token itself, right before `register` (`lib/platform-worker/github-oidc.ts`); the audit child never sees the two variables that could mint another one. A full audit is stopped by the worker after 320 minutes, inside the job's 360. `audit.yml` and `upload-results.mjs` are the old flow and are not touched.
- **Two timers, on GitHub Actions for now** (`.github/workflows/platform-cron.yml`; `web/vercel.json` has no crons). Each is one request to the app with `Authorization: Bearer $CRON_SECRET`. `GET /api/cron/tick`, every 5 minutes, asks the idle gate once, then runs `reaper`, `dispatch`, `jobs`, `loader`, `rescore` and `webhooks` side by side in one function (`cronTick` in `web/lib/core/cron-steps.ts`); a step that throws does not stop the others, and overlapping ticks are safe because every step locks its rows. `GET /api/cron/retention`, daily, is not gated: the idle gate would skip it. The workflow prints only the HTTP status, because the repository is public. GitHub runs a schedule only from the default branch, often some minutes late, and stops it after 60 days without activity in a public repository. The local loop runs the same step functions. (First written as seven Vercel crons every minute; changed the same day for cost.)
- **Nothing waits for a tick in the normal case.** A start request dispatches at once, and a worker's final report (`built`, `failed`, `cancelled`, or a PDF job's `done`) is followed, after the answer is sent, by the load, the due webhooks and the dispatch of the next queued audit or job (`followWorkerReport` in `web/lib/server.ts`, from `/api/worker/status`). The tick is for what sends no request: a dead worker, a retry, a failed follow-up. Tried locally with no cron loop running: a quick scan of example.com went from `start_audit` to `succeeded` in 36 s.
- **Reports and scores without the audit tool** (item 3, interim): a Vercel function has only the web app, so it cannot start the report generator or the scorer. `auditToolAvailable()` (`web/lib/core/rescore.ts`) is false there; the report routes then serve the HTML the worker stored at the end of the run, and stored scores are returned as the run computed them. So in production a report does not change when the report or scoring code changes, and `scores_current` is false. An internal link still shows History there: `storedReportHtml` (`web/lib/core/report-history.ts`) adds a History tab and panel (a table of the earlier audits' stored scores, marked "(older rules)" when their scoring version differs from this audit's) to the stored report. The stored print report and its PDF get none. Where reports are rendered in production is still not decided.

- **Page data of old audits** (design §9, decided 2026-11-22): the daily retention run also deletes the page data of audits that ended more than 90 days ago (`dropOldPageData` in `web/lib/core/retention.ts`; at most 200 audits or two minutes per run, oldest first). Files are deleted first and `audits.pages_dropped_at` is set last, so a run that stops halfway is finished by the next. Migration `0009_pages_dropped`. Readers already cope with an audit that has no run data: the report routes serve the stored HTML and re-scoring marks it as having no data.

- **Admins and usage per user** (2026-11-22). `admins` (email, name, password hash, `disabled_at`) holds the people who log in to `/internal`; `yarn --cwd web admin:create --email=<email> [--name=…]` adds one or sets a new password, `--disable` stops one. Login takes an email and that person's password, and the session names them (`Principal.adminId`, label `admin:<email>` in `action_log`). The shared `INTERNAL_PASSWORD_HASH` logs in only while `admins` is empty. An audit started from `/internal` records the person in `audits.created_by_admin_id`. Usage has no table of its own: `usageByUser` (`web/lib/core/usage.ts`, internal only) counts audits, websites, pages and audit types per admin, per API client, and per source for audits with no user, over a period; `/internal/usage` shows it. It counts audits that still exist, so deleting a site removes its usage. Its dates are days in UTC, both included. Every request checks the session's person: a disabled admin's session ends at once, and so does a session opened before a password change; a session of the shared password ends once the first admin exists. Cookies made before this check (2026-12-10) carry no password mark, so every admin logs in once more after that deploy. API keys are made and revoked through `web/lib/core/keys.ts` (internal sessions only), and `action_log` names the person. Migration `0010_admins`.

- **The public site** (step 5, built 2026-11-23). `/` is the public form (`web/app/page.tsx`, `PublicScanForm`): an address and Quick scan or Single page. `POST /api/public/scans` checks the Turnstile token, the scan guard and the limits, then starts an audit with source and profile `public` (`startPublicScan` in `web/lib/core/public.ts`; a visitor's request carries nothing else that is used). `/scan/{audit_id}` exists only for audits with source `public`: it shows progress (polling `GET /api/public/scans/{id}`, which returns the state and page counts and no internals), then the report in a frame through a one-hour report link made on each load, sends `noindex`, and has a link for a site owner to ask for deletion (`PUBLIC_CONTACT_EMAIL`, else the contact page). The internal pages' links in the header show only under `/internal`. The public site is off, and `/` redirects to `/internal`, until `PUBLIC_SCANS=on` or both Turnstile keys are set. With `PUBLIC_SCANS=on` and no keys there is no bot check and the form shows no widget (the first deployment, decided 2026-11-23). Tried locally with Cloudflare's test keys: a single-page scan of example.com from the form's request to the report in the page. Not built from step 5: the internal pages for disclosures, prospect edits and site data deletion.

- **Redirect aliases are add-only** (2026-12-10). A homepage redirect adds an alias only for an audit that is not public, never re-points one, and never turns a host that is a site of its own into one. Aliases made before that may point a host at the wrong site: `yarn --cwd web tsx scripts/list-redirect-aliases.ts` lists every `redirect` alias with the site it points at, the host's own site if it has one, and the public scans of that site, and marks the rows to review. It changes nothing. Lookups (`findSiteByHost`, so `findOrCreateSite`, `resolveSites` and a site's alias list) follow a `redirect` alias only when its site has an audit not started by the public site whose target is the site's own host or one of its `www` / `manual` aliases (`followedAlias` in `web/lib/core/sites.ts`); any other redirect alias is ignored at lookup, and the script marks it so. A new audit of that host then gets a site of its own, which wins every later lookup. Deleting a wrong row by hand (`delete from site_aliases where host = '…'`) is optional cleanup.

- **Lead summaries in one query** (2026-11-23). Two SQL views, no table: `lead_summary` has one row per succeeded full or quick audit that the public site did not start, with the default signal set as columns (scan quality, outreach block, prospect, seven scores, issue counts, gate-verified facts with the three heaviest, real-user speed, CMS / framework / CDN / consent tool / end-of-life software / vulnerable libraries, tracking, site profile, SPF and DMARC, three quick wins, links); `lead_summary_latest` keeps the newest row per site and scan type, so `select * from lead_summary_latest` is every lead summary. Migration `0011_lead_summary_views`; the view is the signal set, and a change of signals is a new migration that replaces it (with `LeadSummaryRow` in `lib/model/lead-summary.ts`). `lead_summary_latest` picks the newest audit ids from `audits` first and summarises only those, through a lateral subquery with `OFFSET 0` so the planner cannot fold the view back in (`0013_lead_summary_latest_ids`); a migration that replaces `lead_summary` recreates it the same way. It keeps the rules of `get_lead_summary`: a blocked scan has no scores, counts or quick wins and only the facts that do not depend on reading pages, and a disclosure shows only as `outreach_blocked`. Unlike `get_lead_summary` it does not re-score before answering: scores are as stored. The MCP tool `list_lead_summaries` (`web/lib/core/lead-summaries.ts`, needs `audits:read`; prospect fields with `prospects:read`) reads the views with filters and a cursor. A test holds each row equal to what `get_lead_summary` says of the same audit.

- **Set up MCP in one click** (2026-11-23). `/internal/mcp` has one button: `POST /api/internal/mcp-setup` makes a personal API key for the logged-in person (`createPersonalMcpKey` in `web/lib/core/auth.ts`; `api_clients.admin_id`, migration `0012_personal_keys`) and returns it once, inside a prompt (`mcpSetupPrompt`) that names the server's address, the header and the `claude mcp add` command, and asks the assistant to connect, call `list_audits` and say what it can do. The page shows the prompt with a copy button, and the bare command below it. A person has one personal key: a new one revokes the one before, since a key cannot be shown twice. Its scopes are all but `prospects:write` and `audits:publish`, at 300 calls an hour. An audit started with it records the person (`audits.created_by_admin_id`), so the usage page counts the form and the key as one user. The key is refused once its owner is disabled.

- **What the MCP server costs its reader** (2026-11-23). Measured on the local database with every tool, then cut (`web/lib/mcp/thrift.ts`; the core functions and the REST routes are unchanged):
  - *Every answer was sent twice*, as indented text and again as `structuredContent`; the text was cut at 100 KB but the second copy was not (a `list_prospects` call sent 400 000 characters). Now one copy, compact, with a plain note when a caller asks for more than 60 000 characters.
  - *The tool list*, paid once per session whether used or not, was 27 800 characters, half of it the output schemas of two tools. Now 15 500: no output schema is sent.
  - *Defaults that returned everything*: `list_check_types` (113 000 characters) now takes `search` and returns 25 rows of three fields with the total; `list_prospects` returned up to 5000 rows, now 25 with `more`; `list_lead_summaries` returns a short row (about 190 characters, against 1000) unless `detail="full"`, 25 per page; `list_audits` 20 rows; `list_findings` 25; `get_recommendations` 10, without the fix text unless `with_fix`.
  - *Fields nobody reads*: `get_audit` listed one row per stored file (hundreds for a full audit), now the report kinds and a count per other kind; row ids no tool accepts are gone; `get_site_checks` shows the first 5 rows of a long detail list and its length, and none for a check that passed; null and empty fields are left out of rows.
  - *Waiting*: `wait_for_audit` holds up to 280 seconds and answers in about 400 characters with what to do next, where an assistant used to call it, or `list_audits`, in a loop.
  - The server's `instructions` say in five lines how to read the answers and how not to waste calls. `tests/platform/mcp-thrift.test.ts` holds the sizes.

### Settings

Vercel project (root directory `web`):

| Variable | Value |
|---|---|
| `PLATFORM_MODE` | `production` |
| `APP_URL` | the deployment's `https://` address, no trailing slash; must be listed in the repository variable `PLATFORM_APP_URLS` |
| `DATABASE_URL` | Neon's pooled connection string |
| `PLATFORM_BLOB_STORE_ID` or `PLATFORM_BLOB_READ_WRITE_TOKEN` | a new **private** Blob store, connected with the prefix `PLATFORM_BLOB`: its id (the app then uses the OIDC token Vercel gives each function) or its read-write token. Never the public store of the old flow, whose `BLOB_STORE_ID` the platform does not read |
| `GITHUB_DISPATCH_TOKEN` | a token for this repository with Actions: read and write. When it is not set, `GITHUB_TOKEN` is used, which the project has from the old flow |
| `WORKER_REPOSITORY` | `owner/name` |
| `WORKER_REPOSITORY_ID` | optional: the repository's numeric id (`gh api repos/<owner>/<name> --jq .id`) |
| `WORKER_WORKFLOW`, `WORKER_REF` | optional; default `platform-worker.yml` and `main` |
| `WORKER_OIDC_AUDIENCE` | any fixed string; the same value as the repository variable `PLATFORM_OIDC_AUDIENCE` |
| `CRON_SECRET` | 16+ random characters; the same value as the repository secret `PLATFORM_CRON_SECRET` |
| `SESSION_SECRET`, `REPORT_TOKEN_SECRET` | 32+ random characters each |
| `INTERNAL_PASSWORD_HASH` | from `yarn --cwd web hash-password`; used only until the first admin is created (`yarn --cwd web admin:create`) |
| `PUBLIC_SCANS` | `on` opens the public site without a bot check |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | optional: a Cloudflare Turnstile widget for the app's domain. Both set adds the bot check (and also turns the public site on) |
| `PUBLIC_CONTACT_EMAIL` | optional; where a site owner's deletion request goes from the public result page |
| `PAGE_DATA_RETENTION_DAYS` | optional; days an audit keeps its page data (default 90, `0`: for ever) |

GitHub repository: variables `PLATFORM_APP_URLS` (space-separated addresses), `PLATFORM_OIDC_AUDIENCE` and `PLATFORM_CRON_URL` (the app's address; while it is not set the cron workflow does nothing); secrets `PLATFORM_CRON_SECRET`, and `ANTHROPIC_API_KEY`, `CRUX_API_KEY`, `WPSCAN_API_TOKEN` (each optional). The repository is public, so the logs of worker and cron runs are readable by anyone: a worker's log names the audit it runs. GitHub starts a `workflow_dispatch` only for a workflow file that is on the default branch, so `platform-worker.yml` has to be on `main` before the first dispatch; `WORKER_REF` picks the branch the run then uses.

### Still open, in order

1. **Neon** (§8 item 5): done 2026-11-23 on the production database: the eleven migrations applied over the direct address, and a transaction-level advisory lock held and released correctly between two sessions over the pooled address. The first deployment is described in [`platform-deploy-guide.md`](platform-deploy-guide.md). Since then every production deploy applies pending migrations before `next build` (`web/scripts/vercel-migrate.ts`, Vercel build command `yarn vercel-build`; preview builds skip it); see the deploy guide §3 for the contract and rollback.
2. **The Vercel build** (§8 item 7): tried on a copy of the repository with no root `node_modules`, which is what Vercel has with root directory `web`. Two things failed and are fixed in `web/next.config.mjs`: root files that `web/` imports now take their packages from `web/node_modules`, and the type check is skipped when `VERCEL` is set (it follows imports into root files whose packages are not installed there). The build then passes. Confirmed on Vercel 2026-11-22: the branch's preview deployment built.
3. **One real audit on a preview deployment** against the Neon branch. It shows what the stand-ins cannot: GitHub's claim values and how late GitHub's schedule runs in practice. (The presigned upload and private Blob reads were checked on 2026-11-23 against the real store; a preview deployment cannot be used for the worker, because Vercel's deployment protection refuses outside requests to it.)
4. **Large files through the app.** A resumed or continued run reads snapshot objects and the first audit's raw archive through `/api/worker/snapshot/…` and `/api/worker/continue/file`, which stream from Blob through a function. The worker tries each read up to four times, like every app call (a network error, a timeout or a 5xx; 10 minutes per try), so one blip does not fail the audit. Not tried with a file of tens of megabytes; if it does not hold, these get presigned read addresses like the uploads.
5. **Where reports are rendered** (item 3): a worker job, or the generator bundled into a function.
6. The four checks of design §12, of which upload tokens and OIDC claims are answered in code and wait for step 3; the public site (§8 item 8); the copy of the old public uploads (§8 item 9).

## Built so far (2026-11-21)

Steps 0–4 exist as described above, with these differences:

- **Migrations:** nine files, `0000_step1_core` to `0008_fk_indexes`. `yarn db:generate --name=<name>` strips the `"public".` schema prefix drizzle-kit writes, so tests can run migrations into a schema of their own. `docker/init-db.sql` creates `audit_test` when the volume is new.
- **`prospects.extra`** (`jsonb`, not in the design's SQL) keeps the other `companies.csv` columns, so the pipeline's API store round-trips every column it reads and writes.
- **Imports end with `POST /api/v1/audits/{id}/complete`** (not in §6): `audits/import` creates the audit and returns an upload grant; `complete` records the uploaded artifacts and sets `built`.
- **Finding codes (3.2):** explicit codes are seeded in `lib/model/check-types.json` (`scripts/build-check-types.ts`: the 50 most frequent findings across the stored runs plus every security and email-DNS finding, 69 codes). Analyzers do not set `Issue.code` yet; codes come from titles in `lib/model/finding-codes.ts`.
- **Password hash** format is `scrypt:<salt>:<hash>`: Next's env loader expands `$` in `.env.local` values.
- **Worker:** `start.ts` and the worker load tsx by absolute path, so a work folder anywhere works. The audit writes `$AUDIT_CHECKPOINT_MARKER` after each completed checkpoint save; the worker snapshots on it (first marker at once, then at most every `PLATFORM_SNAPSHOT_INTERVAL_MS`, default 10 min). A homepage redirect is followed hop by hop (no full load), so a redirect to an unreachable guarded domain is still refused.
- **`--pdf`:** Phase 2, 3 and 4 print PDFs only with the flag. The lead pipeline writes `teaser.md` and `email.md` always and `teaser.pdf` only with `--pdf` (`npx tsx scripts/lead-pipeline.ts teaser --only=<domain> --pdf` prints it later).
- **Stored runs are not imported (decided 2026-11-21):** only audits run through the platform, or published by the lead pipeline (`audits/import`), are in the database. Task 3.8 and acceptance check 2 are dropped; `import-run.ts` was built, measured (below) and removed.
- **Reports render from the database (step 6, first part; decided 2026-11-21):** `pages` (one row per page, the full page record in `sections`) and `audit_run_data` (manifest, metadata, analysis, incoming links; not in the design's SQL) are loaded as row chunks (`model/run-data.json.gz`, `model/pages-NNNN.ndjson.gz`). On every view the app rebuilds the renderer's input from those rows (screenshots from the file store) and runs `scripts/render-report.ts` with the current code; History comes from earlier audits of the same site and `comparable_key`. Stored scores are kept current: `audits.scoring_version` (not in the design) records the scoring code they came from, and stale audits are re-scored from their rows (`scripts/score-run.ts`, on view and by the cron). `web/scripts/reload-audits.ts` backfills audits loaded before a model change.
- **Not built:** occurrences, link edges and the other step-6 tables; the public site (step 5). The production implementations came on 2026-11-22 (§10). `audit.yml`, `upload-results.mjs` and `lib/blob.ts` are still the old flow.
- **Slow tests** (`tests/platform/worker.slow.test.ts`) run only with `PLATFORM_SLOW_TESTS=1`. The audit itself may still try PageSpeed/CrUX for the loopback fixture site; those calls fail harmlessly.

Measured: all 838 stored runs build a valid model (`npx tsx scripts/build-model.ts --all`, 27 s) and imported in 93 s before the import was dropped; the end-to-end quick scan of example.com takes ~36 s from `start_audit` to `succeeded`; a worker killed during the crawl was resumed by the reaper and finished 12.5 min after the kill.

## After the code review (2026-11-21)

The local build was reviewed in four parts (access, run path, data, lead pipeline) and the findings fixed. What changed in behaviour:

- **`do_not_contact`:** an upsert refuses such a row; the CSV prospect store also asks the platform guard when the platform is configured, and refuses when it cannot be reached; the seed moves the flag only towards true.
- **State changes are guarded:** the worker's status write, cancel and the reaper each name the state they expect, so a cancelled audit stays cancelled and gets one webhook.
- **Limits:** one attempt may run 350 / 45 / 20 minutes (full / quick / page) in the worker and 390 minutes in the reaper; a run with no progress for 30 minutes is killed and retried; PDF jobs and failed loads end after three tries.
- **Secrets:** snapshots are masked before upload and deleted when the audit ends; masking covers files of any size, `.gz` files and the raw archive; a file that cannot be masked is not uploaded; publishing masks a temporary copy. A resumed run does not load a URL that was masked in its checkpoint.
- **Reports:** clients get report links only for `succeeded` audits; raw archives, gate evidence and expired files are never served.
- **Addresses:** webhook and audit-target checks cover IPv4 inside IPv6 and private hosts; `start_audit` refuses private targets outside local mode.
- **Login:** counted atomically, with an overall cap of 30 failures per 15 minutes; a password change or a logout ends the session on the server.
- **Scores:** the loader stores no scoring version; stored scores are re-computed when the scoring code changes, on read and by the cron. CLI history keeps `SCORING_VERSION` (`lib/scoring/scoring-version.ts`, raised by hand) and gives no score difference across versions.
- **Model:** findings seen only on blocked pages are removed from the stored run data too; finding codes are deterministic (a title that is not a stable check title is `untyped`); `list_findings` has a cursor and a total; the crawl saves the llms.txt result; pages carry a URL template.
- **Routes:** `/api/v1/guard` needs `prospects:read` or `audits:publish`; an import is finished only by the client that began it.

Measured on local Docker Postgres with `scripts/measure-platform.ts` (abilio.com, 910 pages, and the same pages repeated ten times):

| Step | 910 pages | 9 100 pages |
|---|---|---|
| Load into Postgres | 1.8 s | 16 s |
| Re-score | 1.3 s | 11–12 s |
| Rebuild the run folder for a render | 0.9 s | 7.5–9 s |
| `get_site` | 15 ms | 14 ms |
| `list_findings`, first 100 | 1 ms | 1 ms |
| `pages` table | 26 MB | 262 MB |

A page row is 25.5 kB on average for this run. The 9 100-page case is copied pages, not a real large site, and there is no network latency to a hosted database in these numbers.

Tests: `yarn test` runs 1377 tests; the five slow worker tests need `PLATFORM_SLOW_TESTS=1`.

## Page cap and continuing a capped audit (2026-11-21)

- **Cap.** A full audit stops after 5000 page loads (`docs/architecture.md`, "Page cap"). On the platform it is the run option `maxPages` (null: 5000, 0: no cap): `options.maxPages` in `start_audit`, and the **Page cap** field of the internal form. The worker passes it as `--max-pages`.
- **Recorded.** When the cap stopped the crawl, the run's metadata has `pageCap`, and the loader copies it to `audits.page_cap` (migration `0007_page_cap`). `get_audit` returns `page_cap` (`cap`, `pages_loaded`, `sitemap_held`) and `list_audits` returns it per row. Audits loaded before this change get it from `yarn --cwd web tsx scripts/reload-audits.ts <audit id>`.
- **Continue.** `continueAudit` (`web/lib/core/audits.ts`; needs `audits:start:full` and `audits:read`) starts a new full audit of the same site with the same options, a higher cap (default: twice the old one; 0: none) and `options.continueFrom` set to the first audit. It is refused unless the first audit is a succeeded full audit that the cap stopped and whose raw archive is still kept. While one continuation is queued or running, a second request returns it. `continueFrom` can only be set this way: `start_audit` drops it from a caller's options.
- **Worker.** A worker whose audit has `continueFrom` (and no snapshot of its own) asks `GET /api/worker/continue` for the first audit's raw archive, screenshots and evidence files, reads each through `GET /api/worker/continue/file?key=` (any other key is refused), unpacks them into a new run folder without the first audit's reports and their state files (`dropReportOutputs`: Markdown, HTML, PDF, CSV, SVG, `phase2-state.json`, `content-research-state.json`), so a failed Phase 2 never uploads the first audit's report as the new one's, and runs with `--proceed`. Pages already loaded are not loaded again; the links found on them and not loaded yet are; the site-wide checks run over all pages. If the archive is missing the audit starts over.
- **The first audit is not changed.** The continued audit is a separate audit with its own rows, files and report, and `continued_from` in `get_audit`. Their `comparable_key`s differ (the cap is part of it), so score trends do not compare them.
- **Internal pages.** `/internal/runs` marks a capped audit ("capped at N · continue"); the audit page shows the cap and a **Continue crawl** form (`POST /api/internal/audits/{id}/continue`). The MCP tool is `continue_audit` (`audit_id`, `max_pages?`).

## Public scans and History (2026-11-22)

A public user and an admin may audit the same site. The report of an audit with source `public` has no History, and audits with source `public` are in no other audit's History (`auditHistory` in `web/lib/core/render-report.ts`). Admins see every audit of a site, public ones included, in `/internal/runs` and through `list_audits`.

History is shown on internal links only (a report token with the `any` flag, as `/internal/audits/[id]/report` and `reportUrl` for an internal principal make): a public link to the same audit has none, a role preset's internal view keeps it (`--with-history`), and the render cache keys internal and public views apart (`-i1` / `-i0`). The first audit of a site shows no History.

## What `pages.sections` holds (2026-11-22)

`sections` is the page record as the analyzers wrote it, minus two things (`slimSections` in `lib/model/build/build-audit-model.ts`): crawl-time working data (`siteHints`, `contentHash`: inputs of checks that ran during the audit) and a key that equals another one on the same page (`ctas` is `ctaData.ctas`; the lists of `resourceHints` are in `resourceHintsData`). Every other key is kept, read by the report or not, and so is any key a new analyzer adds. The raw archive keeps the full record. Measured on three runs: 10–23 % less page data, and the report and the scores are identical. The report and re-scoring read about 40 of the roughly 120 keys; the rest is data the report could show (anchor texts and link targets, outbound domains, structured data per page, cookies and consent, AI-readiness and trust signals). Audits loaded before this get the smaller records from `scripts/reload-audits.ts <audit id>`.

## Crawl speed of presets (2026-12-10)

`start.ts` no longer forwards a default `--concurrency=5` to the audit process, so a preset's speed now applies on the platform too. A full audit with the `quick` preset runs 10 pages at a time (and 50 pages), `deep` runs 3; before, both ran 5. Every value, typed or from a preset or config, is capped by what the worker's machine allows (`calculateSafeConcurrency`: the memory available to the process, which respects a container limit, or half of total memory on macOS — at most 1024 MB, with a low-memory warning, when macOS reports under 300 MB free; twice the CPU cores; at most 20), so a 4-core runner stays at 8 or below. `estimateMinutes` (`lib/model/run-options.ts`) uses the preset's concurrency, page limit and lab-run setting when the options do not set them (`SPEED_PRESET_RUN_OPTIONS` in `lib/preset-speeds.ts`).
