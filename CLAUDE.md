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

**LLM effort policy.** Every LLM call goes through `callLlmText` (`lib/phase4/llm-client.ts`) at low effort, with its usage category passed explicitly. Transport, CLI flags, concurrency and retry rules: "LLM effort policy" in `docs/architecture.md`.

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
- Lead pipeline: before changing `lib/leads/`, `scripts/lead-pipeline.ts`, `--lead` or `--passive`, read `docs/gtm/sales-audit-system.md` and, in `docs/architecture.md`, the "scripts/lead-pipeline.ts + lib/leads/" section (its rules that must hold) and the "Lead pipeline" paragraph.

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

`docs/platform-api.md` is the design and `docs/platform-api-build.md` how to run it locally, with the rules that must hold, production and tests. **Read both before changing `web/lib/core/`, `web/lib/platform/`, `web/db/`, `lib/model/`, `lib/platform-worker/` or `scripts/platform-worker.ts`.**

### Web app live progress

How the worker, the internal form and the public result page report progress: "Web app live progress" in `docs/architecture.md`.

### Report theme preview

Theme tokens and how to render the report preview: "Report theme preview" in `docs/architecture.md`.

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
