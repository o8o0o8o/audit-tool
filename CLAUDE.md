# SEO Audit Tool

## Project Overview

An automated SEO audit tool that analyzes websites for SEO compliance, performance metrics, and best practices. The tool crawls websites, validates meta tags, measures Core Web Vitals, and generates comprehensive HTML reports.

## Purpose

This tool performs comprehensive SEO audits by:

- Analyzing robots.txt configuration
- Validating sitemap structure and consistency
- Crawling all pages listed in sitemaps
- Checking SEO-critical elements (titles, descriptions, meta tags)
- Measuring Core Web Vitals (LCP, CLS, TTFB)
- Validating canonical URLs and alternate language links
- Detecting common SEO issues and inconsistencies
- Scoring pages and providing prioritized recommendations

## Technology Stack

- **Language**: TypeScript (fully `strict: true`, plus `noImplicitReturns` and `noFallthroughCasesInSwitch`)
- **Runtime**: Node.js with tsx (TypeScript executor)
- **Browser Automation**: Playwright (Chromium)
- **HTML Parsing**: node-html-parser
- **Performance Monitoring**: Web Vitals API
- **Output**: JSON (gzip compressed), HTML reports, CSV exports

## Architecture

Full file tree and design notes live in `docs/architecture.md`. **Read the matching section there before changing** the crawler/evidence capture, Phase 2 report (`lib/phase2/`), Phase 3 verification (`lib/phase3/`, live checkers and their never-refute rules), Phase 4 content research (`lib/phase4/`), or the `--llm` / `--repo` layers. Report ranking rules: `docs/report-rules.md`; per-check rules: `docs/validation-rules.md`.

**LLM effort policy.** Every LLM call this tool makes (the `--verify` LLM fallback, the `--llm` pass set — narrative, findings, repo, revalidation — and the Phase 4 content-research steps, across both the API and `claude` CLI transports) goes through the one shared client `lib/phase4/llm-client.ts` (`callLlmText`: endpoint, model, timeout, usage recording, API-or-CLI choice, disk cache; callers pass their usage category) must use **low effort**: no extended thinking on API calls, and `--effort low` on the CLI. These tasks are simple classification/prose — low effort keeps cost and latency down. Apply this default when adding or modifying any LLM call. Prompts carry crawled page text, so the CLI runs as a plain text model: `claude -p --output-format json --effort low --tools "" --strict-mcp-config --no-session-persistence --setting-sources user` in a private empty folder made once per process (`buildClaudeCliArgs` / `claudeCliSpawnOptions` in `lib/phase2/claude-cli.ts`; never `--bare`, which skips the login the keyless path uses). The user's own `~/.claude` settings and hooks still apply. A CLI too old for these flags is reported once and not used for the rest of the run. The client runs at most 4 calls at once (a call waiting to retry holds no slot), retries an API 429 / 529 up to 3 attempts with backoff (gives up when `retry-after` is over 30 s), and never uses or caches a reply whose stop reason is not `end_turn` / `stop_sequence` (`max_tokens`, `refusal`, …) or a CLI `is_error` reply.

## Code map

Per-file notes, every CLI flag and each analyzer family: `docs/architecture.md` ("Project Structure", "Modules by family", "Key files and CLI flags").

- `start.ts`: entry point; restarts the audit with `--proceed` only after a crash (`lib/exit-codes.ts`)
- `robots.ts`: CLI runner and sub-command dispatcher; options come from `auditRunOptions` (`lib/config-loader.ts`)
- `lib/seo-data.ts`: the `SEOData` class, delegating to `lib/crawler/` and `lib/orchestrators/`
- `generateHTML.ts`: HTML report, built from `lib/reports/` (`sections/`, `print/`)
- `lib/args-parser.ts`: every flag once in `CLI_FLAGS`
- `lib/analyzers/<family>/`: per-page analyzers; site-level checks in `lib/analyzers/site-checks/` and `lib/analyzers/site-wide/`
- `lib/scoring/` scores, `lib/storage/` gzip output files, `lib/phase2/`, `lib/phase3/`, `lib/phase4/` the report, verification and content research
- `scripts/lead-pipeline.ts` + `lib/leads/`: the sales lead pipeline

## Rules no check holds

- A blocked or challenged request is never evidence (see Validation Rules).
- Phase 3 never refutes visual, agentic, Domain & Exposure or Analytics & Tags findings.
- Visual and agentic findings never count in the SEO or Technical score.
- security.txt and ads.txt / app-ads.txt are fetched once before the crawl (`site-text-files-analyzer.ts`).
- Lead pipeline: read `docs/gtm/sales-audit-system.md` and the "Lead pipeline" paragraph of `docs/architecture.md` before changing `lib/leads/`, `--lead` or `--passive`. The full audit is unchanged without `--lead` (`tests/lead-mode-isolation.test.ts`); lead scans never write under `audit-results/`; prospect sites get passive checks only; a teaser fact needs a second-method re-check and a passing control; teaser text never claims a cause; `do_not_contact` rows are never touched.

## Tool comparison

Coverage grows by running other tools on pages the audit has crawled and closing each gap with a check of our own. Done so far (17 pages, 6 sites): Lighthouse, axe-core, html-validate, Chrome's Issues panel, retire.js. Still open from that round: HTML validity errors of the served page (invalid nesting, unreadable markup), old-browser JavaScript shipped to modern browsers, a lazy-loaded LCP image. The layout checks and click probes can be tried on any page with `scripts/probe-ui.ts`.

## Usage

### Installation

```bash
yarn
npx playwright install
```

### Running an Audit

```bash
npx tsx start.ts --origin=<website-url> [--perf] [--save-html] [--screenshots] [--proceed] [--concurrency=<number>]
```

### Audit platform (local build)

`docs/platform-api.md` is the design (Postgres, MCP server, API keys, workers); `docs/platform-api-build.md` is how to run it locally. **Read both before changing `web/lib/core/`, `web/lib/platform/`, `web/db/`, `lib/model/`, `lib/platform-worker/` or `scripts/platform-worker.ts`.** Run it: `docker compose up -d db`, `yarn --cwd web db:migrate`, `yarn --cwd web dev`, `yarn --cwd web crons`, `yarn --cwd web key:create --name=… --scopes=…`, `yarn --cwd web admin:create --email=…` (a person who logs in to `/internal`; usage per user is at `/internal/usage`; `/internal/mcp` gives them a personal API key inside a prompt for their AI assistant); MCP at `http://localhost:3000/api/mcp`. Rules that must hold: every core function takes a `Principal` and checks scopes itself; the scan guard runs at start, at dispatch and on a cross-domain redirect; a blocked request is never evidence (`lib/model/scan-quality.ts`); readers see only `succeeded` audits; reports open only through `/r/{token}` (sandboxed, no referrer); `PLATFORM_MODE=local` is refused in Vercel production. `PLATFORM_MODE=production` (private Blob, workers as runs of `.github/workflows/platform-worker.yml`, GitHub OIDC, a 5-minute tick and daily retention called by `.github/workflows/platform-cron.yml`) runs at `https://audit-tool-focusreactive.vercel.app` since 2026-11-23: build guide §10 has the settings and what is still open, `docs/platform-deploy-guide.md` what was set up; a worker never gets the Blob token, only an upload address per file. The public site (`/`, `/scan/{id}`, `web/lib/core/public.ts`: quick scan or single page behind Turnstile and rate limits, public profile) is on with `PUBLIC_SCANS=on` (production: no bot check for now) or both `TURNSTILE_*` keys. Platform tests: `tests/platform/` (need a Postgres: `DATABASE_URL_TEST` (an empty DATABASE_URL_TEST counts as unset; `web/.env.local` is then not read), else `yarn test` (`scripts/run-tests.ts`) starts a throwaway one when `initdb` / `pg_ctl` are installed, `tests/global-setup.ts`; when neither, the other platform tests skip and the domain-lock test fails). `scripts/build-model.ts <run dir>` builds the model of a run folder. Runs made before the platform are not imported.

### Web app live progress

When `AUDIT_PROGRESS_FILE` is set, `ProgressReporter` (`lib/utils/progress-reporter.ts`) writes `{processed,total,phase,updatedAt}` there (throttled, atomic). The platform worker (`lib/platform-worker/run.ts`) reads it and reports to `/api/worker/progress` at most every 15 s; the count lives on the `audits` row. The internal form polls `GET /api/internal/audits/<id>/status` (shape in `web/lib/audit-progress.ts`) and the public result page polls `GET /api/public/scans/<id>`. `.github/workflows/audit.yml` with `web/scripts/upload-results.mjs` is the flow from before the platform; the app no longer reads its uploads. See `web/README.md`.

### Report theme preview

The HTML report uses the FocusReactive brand theme (dark, `#00E56D` accent, Inter) from `lib/reports/sections/design-tokens.ts`; `yarn run preview:report` renders `tests/fixtures/report-fixture/` into `web/public/report/index.html` (gitignored).

### Export to CSV

```bash
npx tsx generateCSV.ts <json-file-path>
```

### Compare Audits

```bash
npx tsx historyManager.ts list <domain>
npx tsx generateComparison.ts <domain> <old-index> <new-index>
```

### History Management

```bash
npx tsx historyManager.ts save <json-file>
npx tsx historyManager.ts list <domain>
npx tsx historyManager.ts compare <domain> <old> <new>
```

## Output Files

### Directory Structure

```
audit-results/
└── domain.com/
    ├── audit-history.json.gz           # Historical snapshots (gzip; legacy .json read as fallback)
    └── YYYY-MM-DD_HH-MM-SS/
        ├── manifest.json.gz             # Multi-file format index + evidence index
        ├── metadata.json.gz             # robots, sitemaps, CrUX, timing
        ├── analysis.json.gz             # Site-wide issues + summary
        ├── analysis-crawl.json.gz       # Findings before the site-wide checks; a --proceed run starts from it
        ├── page-fields.json.gz          # Page fields set after the crawl (segment, link depth, incoming links), by URL
        ├── link-frontier.json.gz        # Links found, with the page each was found on; seeds a resumed crawl with those not loaded
        ├── incoming-links.json.gz
        ├── pages/                       # Per-batch page JSONs
        ├── audit-report.print.html       # client PDF source: summary, performance, charts, insights (A4; Report PDF opens it)
        ├── audit-report.print.pdf        # client PDF (only with --pdf)
        ├── audit-report.md               # Phase 2 curated markdown
        ├── audit-report.html             # Phase 2 styled HTML, the PDF renderer's input (only with --pdf)
        ├── audit-report.pdf              # Phase 2 curated PDF (only with --pdf)
        ├── phase2-state.json             # Phase 2 → Phase 3 boundary: render inputs (suppression, narratives, anomalies, noScore) for standalone re-verify
        ├── audit-report.verified.md      # --verify variant (Phase 3; refuted dropped; every issue labelled)
        ├── audit-report.verified.pdf     # --verify variant PDF, only with --pdf (✓ Verified / unverified per issue)
        ├── audit-report.refuted.md       # the findings DROPPED, with each reason: refuted by --verify (candidate false positives) and removed by the --llm AI review; omitted when none
        ├── content-research-report.md     # Phase 4 (--content-research): competitive gap matrix + content plan (+ .html, .pdf)
        ├── content-research-state.json    # Phase 4 render inputs (gaps, plan, competitors) for standalone re-run
        ├── content-research-data.json     # OPTIONAL input: { keywords:[{term,volume,difficulty}] } to enrich gap ranking
        ├── evidence/                    # Per-page evidence for sampled URLs
        │   └── <safe-filename>/
        │       ├── _meta.json           # { url, capturedAt } — self-describing
        │       ├── screenshot.mobile.png
        │       ├── screenshot.desktop.png
        │       ├── screenshot.firstload.png  # viewport shot right after load (pre-settle) — the CLS "before"
        │       ├── overlays.json        # issue-element rects (doc coords) + CLS shift sources + page meta + shot dims
        │       ├── requests.json        # Network log
        │       ├── accessibility.json   # Heuristic checks
        │       ├── axe.json             # axe-core 4.x findings
        │       ├── psi.mobile.json      # PageSpeed Insights lab (when --perf)
        │       └── psi.desktop.json
        └── domain.com.html              # HTML report
```

### JSON Results Structure

```json
{
  "robots": {
    "sitemaps": [],
    "user-agent": {}
  },
  "sitemaps": {
    "urls": {},
    "total": 0
  },
  "pageData": {
    "pages": {},
    "processedPages": [],
    "totalWithoutError": 0,
    "totalWithError": 0,
    "byError": {},
    "attempts": {}
  },
  "analysis": {
    "overall": [],
    "details": {}
  }
}
```

## Validation Rules

Per-check rules (severities, what is never a finding): `docs/validation-rules.md`, read the check's section before changing it. A blocked or challenged request is never evidence: a request the site refused (401/403/429/999) or answered with a bot challenge gives no finding and never confirms or refutes one.

## Configuration

### Network Conditions

```javascript
networkConditions: {
  slow3g: { download: 500000, upload: 750000, latency: 400 },
  fast3g: { download: 1500000, upload: 750000, latency: 150 },
  slow4g: { download: 4000000, upload: 3000000, latency: 100 },
  normal: { noThrottle: true }
}
```

### Viewport

```javascript
viewport: { width: 414, height: 896 } // Mobile viewport
```

## Error Handling

### Automatic Restart

If the process crashes (exit 1, a signal, out of memory), `start.ts` restarts it with `--proceed` to resume from the last checkpoint, up to 3 times. Exit 0 (done), 2 (bad arguments or config), 3 (`--ci` score below the threshold), 4 (a `--sites` site failed) and 130 (an interrupt, Ctrl-C; resume it by hand with `--proceed`) end the run; a `--sites` batch is never restarted (`lib/exit-codes.ts`).

### Retry Logic

- Up to 3 attempts per page
- 30-second timeout per page
- Failed pages tracked and reported

### Known Errors

- `ERR_TOO_MANY_REDIRECTS`
- Network timeouts
- Page load failures
- Browser crashes

## Limitations

- Chromium browser only
- Mobile viewport only (414x896)
- Concurrency: 1-20 pages (default: 5)
- 30-second timeout per page
- Maximum 3 retries per URL

## Git Workflow

Work directly on `main`. **Do not create branches in this repo** — commit to `main`, even when default guidance suggests branching first.

## License

ISC

## Author

Sergey Labut
