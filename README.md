# Audit Tool

Automated website audit. Crawls a site, runs ~50 SEO / performance / accessibility / security / privacy analyzers, captures evidence for representative pages (screenshots, axe-core, network logs, Lighthouse scores), and produces a curated PDF report styled after the audits a human consultant would write.

## Pipeline

```
URL ──▶ Phase 1: mechanical crawl ──▶ artifacts/ ──▶ Phase 2: curated PDF ──▶ Phase 3: verification (--verify)
                                                    (optional LLM narrative)     (separate verified report)
                                                                          └──▶ Phase 4: competitive content research (--content-research)
                                                                               (competitor crawl + gap matrix + content plan)
```

**Phase 1** is fully deterministic — Playwright crawl + analyzers + evidence capture for sampled pages. No LLM, no judgement calls.

**Phase 2** consumes the Phase 1 artifacts and produces `audit-report.pdf` in the human-audit style: cover, summary with Top 3 Priority Issues + Quick Wins + Long-term Recommendations, six sections (Performance / SEO / Privacy / Accessibility / UX / Technical), and an appendix with screenshots + PSI Lighthouse scores per representative page. Template-driven by default; opt into Claude prose (and the other AI passes) with `--llm`. Persists `phase2-state.json` — the exact render inputs — as the boundary the next phase re-renders from.

**Phase 4** (opt-in via `--content-research`) answers a different question — _what should we write next?_ It crawls a bounded sample of competitor content (supply hosts with `--competitors=a.com,b.com`, or let `--llm` discover them), clusters each side's topics with the same engine used for our own site, and computes the **competitive topic-coverage gap**: topics competitors cover that we cover thinly or not at all, plus depth gaps where our pages are far shorter than the leading competitor's. It emits a **separate** `content-research-report.{md,pdf}` with the gap matrix and a **prioritized content plan** (each item: title, target keywords, format, length, brief — LLM-synthesized with `--llm`, templated otherwise), plus a versioned `content-research-state.json`. Self-contained and keyless by default; drop a `content-research-data.json` (`{ keywords: [{ term, volume, difficulty }] }`) to enrich the ranking with real search demand. With no competitors and no LLM it falls back to surfacing your own thinnest topics. Standalone re-runnable via `runContentResearchPhase(runDir)` from `lib/phase4/phase4-runner.ts`.

**Phase 3** (opt-in via `--verify`) fact-checks the report Phase 2 just wrote: it re-fetches each finding's example(s) live — all severities incl. LOW, sampling up to 3 distinct pages for a multi-page finding — and re-asserts the claim against the current page(s), then emits a **separate** `audit-report.verified.{md,pdf}` (confirmed findings badged ✓ Verified, AI-confirmed ones ✓ Verified (AI), refuted ones dropped into `audit-report.refuted.md`; the main report is never touched). Each `unverified` finding carries a categorized reason (the banner breaks them down), a fully-sampled clean multi-page finding can refute, response-header/robots checkers and an LLM stage (API or keyless `claude` CLI) run live, and AI-discovered findings are re-checked against fresh screenshots (vision, API). Standalone re-runnable: everything it needs is on disk, so you can re-verify an existing audit at any later time without re-crawling — `runVerifyPhase(runDir)` from `lib/phase3/verify-runner.ts`.

## Installation

```bash
yarn
npx playwright install
```

## Quick start

### Minimal audit

```bash
npx tsx start.ts --origin=https://example.com
```

Output: `audit-results/example.com/<timestamp>/audit-report.pdf`

### Full audit (recommended)

```bash
export ANTHROPIC_API_KEY=sk-ant-...   # optional; --llm uses it, else the keyless claude CLI
export CRUX_API_KEY=AIza...           # optional — unblocks PSI rate limits

npx tsx start.ts \
  --origin=https://example.com \
  --perf \
  --repo=/path/to/local/source \
  --llm
```

This runs the whole flow: crawl + Lighthouse field data + PSI lab scores per representative page + source-code analysis + Claude-generated narrative prose.

## CLI flags

| Flag                   | Default       | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--origin=<url>`       | (required)    | Website to audit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `--page=<url>`         | off           | Audit one page only. The site is the page's origin; robots.txt and the sitemap are read just to say whether this page is blocked or listed. Skips the domain probes (DNS, exposed files, staging hosts…), the site text files and the checks that compare pages or read the link graph (duplicates, orphans, link depth, PageRank, pagination). Same-site redirects are followed. Writes to `audit-results/` but adds no history entry; cannot be combined with `--lead`, `--compare` or `--sitemap`; `--limit`, `--exclude` and `--content-research` are ignored                                                                                                                                                                   |
| `--perf`               | off           | Capture Core Web Vitals + per-URL PSI Lighthouse scores (mobile + desktop) for sampled pages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--repo=<path>`        | off           | Run source-code analysis against a local repo (framework detection, Next.js anti-patterns, package.json hygiene)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `--llm`                | off           | Enable all optional LLM passes (one flag): rewrite per-section "Analysis" prose; find emergent functional/UX bugs the rule-based analyzers miss (dead buttons, CTAs to 404s, never-terminating pagination, broken layout) via screenshot + signals; reason over the source repo (with `--repo`) to find issues no rule enumerates, confirm whether the source explains each crawl finding, and propose code-aware fixes; and revalidate findings (drop confirmed dupes/false positives) before the final report. Uses `ANTHROPIC_API_KEY`, else the keyless `claude` CLI, else degrades silently. AI findings are additive (never drop a deterministic one), tagged "🔍 AI-discovered". Disk-cached. ~$0.02–$0.05 per sampled page. |
| `--verify`             | off           | Phase 3: fact-check every reported finding and emit a separate `audit-report.verified.{md,pdf}` (the normal report is never touched). Default is a live re-fetch of each finding's first example; `SEO_AUDIT_VERIFY_OFFLINE=1` selects the deterministic disk pass (no network), whose stage 2 hands the leftovers to Claude via whichever transport is available — an injected `verify-verdicts.json`, the API (`ANTHROPIC_API_KEY`), or, with **no key**, the `claude` CLI spawned headless (disable with `SEO_AUDIT_SKIP_CLAUDE_CLI=1`). Standalone re-runnable: re-verify an existing audit anytime via `runVerifyPhase(runDir)` — no re-crawl.                                                                                 |
| `--concurrency=<n>`    | 5             | Parallel page workers (1–20)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--limit=<n>`          | none          | Stop after N pages (useful for large sites)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--max-pages=<n>`      | 5000          | Page cap of a full audit: the crawl stops after N page loads. When the site has more pages, they are chosen across page templates (one of each, then a second of each…) instead of in sitemap order; 90% of the cap goes to sitemap pages, the rest to pages found through links. The report says the cap was reached. `--proceed --max-pages=<more>` continues the same run; `0` removes the cap. Not used by `--lead` and `--page`                                                                                                                                                                                                                                                                                                |
| `--save-html`          | off           | Save full HTML snapshot of every crawled page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--screenshots`        | off           | Capture mobile + desktop screenshots for sampled pages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `--evidence-cap=<n>`   | 10            | Cap on representative-page samples (1–100)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `--no-evidence`        | —             | Skip the evidence pass entirely (no screenshots, no axe-core, no PSI)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--no-score`           | —             | Strip all scores and the scoring-rules explanation from the HTML and curated reports (CSV export unchanged)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--visual`             | off           | Run the visual (UI defect) checks: broken images/media, unrendered template tokens, lorem ipsum, mojibake, clipped text. Findings go to the User Experience section; with no defects the reports say "No UI issues found". Also `visual: true` in `.seoauditrc`; `--no-visual` overrides it. On `--proceed` the resumed audit keeps its original setting                                                                                                                                                                                                                                                                                                                                                                            |
| `--no-agentic`         | on            | Skip the agentic browsing checks (on by default): interactive elements without an accessible name, unlabeled click targets without an interactive role, inputs without a form label, content reachable only via hover-only or JS-only interactions, and a missing or invalid llms.txt (checked once per site). Findings go to the Agentic Browsing section with its own score. Also `agentic: false` in `.seoauditrc`; `--agentic` overrides it. On `--proceed` the resumed audit keeps its original setting                                                                                                                                                                                                                        |
| `--passive`            | off           | For a site whose owner did not ask for the audit: skip the site probes that go beyond reading published pages (requests for unlinked files such as `.env` and `.git`, storage bucket listings, forged `Origin` headers, staging hosts from certificate logs, crawler impersonation, the locale redirect test, the consent "Reject" click, Firebase database reads, WordPress plugin readme files). The skipped checks show as "not run in passive mode"                                                                                                                                                                                                                                                                             |
| `--lead`               | off           | Lead scan of a prospect's site: at most 25 page loads in total (homepage, its navigation, one page per template), 3 at a time, `--passive`, visual checks on, real-user (CrUX) data instead of the throttled lab run, robots.txt `Disallow` honoured. Writes to `lead-results/<domain>/<timestamp>/`, never to `audit-results/`; no curated PDF, no history entry. Driven by `scripts/lead-pipeline.ts`; see [`docs/gtm/sales-audit-system.md`](docs/gtm/sales-audit-system.md)                                                                                                                                                                                                                                                     |
| `--no-phase2`          | —             | Skip the curated Phase 2 report                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--pdf`                | off           | Print PDFs of the Phase 2, 3 and 4 reports (Markdown and HTML are always written). Also `pdf: true` in `.seoauditrc`. For a finished run: `npx tsx scripts/render-pdf.ts <run dir> --kind=pdf\|verified_pdf\|content_research_pdf\|teaser_pdf`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--profile=public`     | standard      | Run profile of the audit platform's public scans: the JS-secrets scan and the subdomain-takeover check do not run (their rows show "Not run in public scans")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--content-research`   | off           | Phase 4: competitive content research — crawl competitor content, compute the topic-coverage gap, and emit a separate `content-research-report.{md,pdf}` + content plan. Keyless by default; with `--llm` it discovers competitors (when none supplied) and synthesizes the plan. Standalone re-runnable.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `--competitors=<list>` | none          | Competitor hosts for `--content-research`: comma-separated (`a.com,b.com`) or a path to a file (one URL per line). Optional — omit to let `--llm` discover them. Also settable via `competitors: []` in `.seoauditrc`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `--preset=<name>`      | none          | Audit type: `quick`/`standard`/`deep` (crawl speed) or a role preset `sales`/`marketing`/`seo`/`custom` that also picks the report sections (in order) and finding groups. See [docs/audit-presets.md](docs/audit-presets.md) for what each includes and why.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--sections=<csv>`     | none          | With `--preset=custom`: report sections to render, in order (e.g. `executive-summary,seo,pages`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `--checks=<csv>`       | none          | With `--preset=custom`: finding groups to keep (e.g. `seo,content,analytics`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--proceed`            | —             | Resume from the most recent checkpoint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `--exclude=<pattern>`  | none          | Skip URLs matching a glob                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `--config=<path>`      | `.seoauditrc` | Custom config file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `--init-config`        | —             | Write a sample `.seoauditrc` and exit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--ci[=<threshold>]`   | —             | Exit code 1 if overall score < threshold (default 70)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--json`               | —             | Output a machine-readable summary to stdout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--verbose` / `-v`     | —             | Verbose logging                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Output layout

```
audit-results/
└── example.com/
    ├── audit-history.json.gz          # snapshots for trend tracking
    └── <YYYY-MM-DD_HH-MM-SS>/
        ├── audit-report.pdf            # Phase 2 curated PDF
        ├── audit-report.md             # source markdown
        ├── audit-report.html           # styled HTML (renderer input)
        ├── phase2-state.json           # Phase 2 → Phase 3 boundary (render inputs for standalone re-verify)
        ├── audit-report.verified.pdf   # Phase 3 (--verify): re-checked report, per-issue status badges
        ├── audit-report.verified.md    # its source markdown
        ├── audit-report.refuted.md     # Phase 3: findings DROPPED as refuted, with reasons (omitted when none)
        ├── content-research-report.pdf # Phase 4 (--content-research): competitive gap matrix + content plan
        ├── content-research-report.md  # its source markdown (+ .html)
        ├── content-research-state.json # Phase 4 render inputs (gaps, plan) for standalone re-run
        ├── content-research-data.json  # OPTIONAL input: { keywords:[{term,volume,difficulty}] } to enrich ranking
        ├── example.com.html            # Phase 1 engineer-facing data dump
        ├── manifest.json.gz            # index + evidence section
        ├── analysis.json.gz            # site-wide findings + summary
        ├── metadata.json.gz            # robots / sitemap / CrUX / timing
        ├── incoming-links.json.gz
        ├── repo-analysis.json.gz       # only with --repo
        ├── pages/                      # per-batch raw page JSON
        └── evidence/                   # per-page evidence for sampled URLs
            └── <safe-filename>/
                ├── _meta.json
                ├── screenshot.mobile.png
                ├── screenshot.desktop.png
                ├── axe.json
                ├── requests.json
                ├── accessibility.json
                ├── psi.mobile.json     # only with --perf
                └── psi.desktop.json
```

## What gets checked

**Performance.** Core Web Vitals (LCP / CLS / INP / FCP / TTFB) lab + field, render-blocking resources, font strategy (woff/woff2, font-display, preload coverage), image optimization (srcset correctness, DPR-aware sizing, format), JS/CSS coverage with critical-CSS recommendation, third-party payload, caching.

**SEO.** Meta tags, headings, canonicals, hreflang reciprocity (Google's "must list itself" + fully-qualified URL rules), structured data, sitemap quality (404s, 3xx redirects, `changefreq=always`+`priority=1.0` abuse, trailing-slash duplicates), internal linking, PageRank, broken outbound links, AI search readiness (llms.txt, GPTBot/ClaudeBot rules), security.txt (RFC 9116: Contact, Expires, location, content type) and ads.txt / app-ads.txt syntax (missing ads.txt flagged only when ad networks are detected).

**Privacy / GDPR.** Consent banner detection, tracking scripts before consent, cookie lifespan (>365 days), third-party cookies without consent, privacy policy presence.

**Accessibility.** axe-core 4.x scan on every sampled page + hand-rolled heuristics: ARIA, color contrast, focus states, form labels, semantic landmarks, keyboard navigation, touch targets.

**Analytics & Tags.** What GA4, GTM and Meta Pixel actually send: failed containers and hits, tags installed but silent, duplicate page views, wrong or extra GA4 properties, debug mode, personal data in hits, `dataLayer` overwrites, consent ordering, internal UTM links, missing `view_item`, cross-domain linker, SPA page views, and a GTM container review (dead UA tags, size, Custom HTML, vendors).

**Security.** HTTPS, CSP, X-Frame-Options, HSTS, mixed content, SRI, cookies, permissions-policy, vulnerable front-end libraries (jQuery, Bootstrap, AngularJS, Lodash…).

**Domain & Exposure.** Email authentication (SPF, DMARC, DKIM, MTA-STS, TLS-RPT), CAA, exposed `.git` / `.env` / backups / directory listings, missing-page status (soft 404 probe), dangling CNAMEs (subdomain takeover), leaked secrets in JS bundles, open cloud buckets and Firebase databases, CORS reflection, abandoned script domains, vulnerable WordPress plugins (with `WPSCAN_API_TOKEN`), indexable staging hosts, Googlebot/AI-crawler parity, language redirects, a consent "Reject" test, invalid `<head>` elements hiding canonical/hreflang, back/forward-cache blockers and Google Consent Mode v2 — shown as a status table in the HTML report.

**UX / UI.** Responsive layout, mobile viewport, form accessibility, CTA detection.

**Source code (with `--repo`).** Framework + version detection (Next.js / Nuxt / Gatsby / Astro). For Next.js: `cache: "no-store"` fetcher anti-pattern, `ssr: false` dynamic imports of main content, `force-dynamic` exports on static-looking routes, full-lib `lodash` imports, CSS inlined in `_app.tsx`. Package.json: wildcard semver ranges, Next/React major-version mismatch, multiple styling solutions. Add `--llm` to layer Claude on top of `--repo` (find issues no rule enumerates, confirm crawl findings against the source, suggest code-aware fixes) — additive only, grounded by the deterministic result.

**Site-wide.** Duplicate titles/descriptions, near-duplicate content (Jaccard similarity), keyword cannibalisation, orphan pages, content gap analysis, link depth.

## Programmatic usage

```typescript
import { SEOData } from './lib/seo-data';
import { runPhase2 } from './lib/phase2/phase2-runner';
import { runVerifyPhase } from './lib/phase3/verify-runner';

const seo = new SEOData('https://example.com', false, true, false, 5, null, {
  evidence: true,
  evidenceCap: 10,
  cruxApiKey: process.env.CRUX_API_KEY ?? null,
});

await seo.audit();

const pdfPath = await runPhase2(seo.fileManager.resultsDir, {
  llmNarrative: !!process.env.ANTHROPIC_API_KEY,
});

// Phase 3 (optional, re-runnable anytime): verify the findings against the
// live site and emit audit-report.verified.{md,pdf} + audit-report.refuted.md.
await runVerifyPhase(seo.fileManager.resultsDir, { verbose: true });

console.log('Audit done:', pdfPath);
```

## Other commands

```bash
# Export to CSV
npx tsx generateCSV.ts audit-results/example.com/<timestamp>/SEOAnalysis__example.com.json.gz

# List audit history for a domain
npx tsx historyManager.ts list example.com

# Save audit to history
npx tsx historyManager.ts save audit-results/example.com/<timestamp>/SEOAnalysis__example.com.json.gz

# Compare two audits
npx tsx generateComparison.ts example.com 0 1
```

## Lead pipeline (prospect sites)

`scripts/lead-pipeline.ts` runs the sales-audit stages over the prospect list in `docs/gtm/companies.csv`. It is separate from the full audit: lead scans go to `lead-results/`, and a run without `--lead` behaves exactly as before.

```bash
npx tsx scripts/lead-pipeline.ts fingerprint          # stage 1: CMS, front end, versions per site (homepage + robots.txt)
npx tsx scripts/lead-pipeline.ts summary              # counts per stack kind
npx tsx scripts/lead-pipeline.ts select --top=60      # stage 2: fit score, pick who to scan
npx tsx scripts/lead-pipeline.ts scan                 # stages 3-6: lead scan, truth gate, teaser
npx tsx scripts/lead-pipeline.ts review               # lead-results/leads-review.html
npx tsx scripts/lead-pipeline.ts approve <domain>     # or: reject <domain> --highlight=1 --reason="…"
npx tsx scripts/lead-pipeline.ts recheck <domain>     # on the day of sending
npx tsx scripts/lead-pipeline.ts mark <domain> sent   # then replied / call_booked / do_not_contact …
```

Run the script without arguments for every command and option. Design and rules: [`docs/gtm/sales-audit-system.md`](docs/gtm/sales-audit-system.md); plan and status: [`docs/gtm/sales-audit-roadmap.md`](docs/gtm/sales-audit-roadmap.md). The end-of-life table `lib/data/eol-versions.json` is generated: `npx tsx scripts/build-eol-data.ts`.

## Configuration file

`--init-config` writes a sample `.seoauditrc`. Override any threshold or crawl setting:

```json
{
  "thresholds": {
    "TTFB": 1000,
    "LCP": 3000,
    "CLS": 0.15,
    "TITLE_MIN": 40,
    "TITLE_MAX": 70
  },
  "crawl": {
    "concurrency": 10,
    "timeout": 45000
  },
  "excludeUrls": ["/admin/*", "/staging/*", "*.pdf"]
}
```

`preset`, `sections` and `checks` can also be set here (see [docs/audit-presets.md](docs/audit-presets.md)).

## Wall time and cost

| Site size   | Crawl time | LLM cost (with `--llm`) |
| ----------- | ---------- | ----------------------- |
| 50 pages    | ~5 min     | ~$0.03                  |
| 500 pages   | ~30 min    | ~$0.03                  |
| 5 000 pages | ~3–5 hr    | ~$0.03                  |

PSI Lighthouse calls dominate wall time when `--perf` is on without a `CRUX_API_KEY` (anonymous rate limit ≈ 1 req/sec). With a key, generous quota (25 000/day).

## Graceful degradation

Every optional step degrades silently if its dependency is unavailable:

- `--llm` without `ANTHROPIC_API_KEY` → uses the keyless `claude` CLI if on `PATH`, else degrades silently (templated prose, all findings kept)
- `--perf` when PSI quota is exhausted → PSI files skipped, audit completes normally
- `--repo` with an invalid path → repo section omitted
- `--evidence-cap=N` exceeding what the sampler can find → captures what it can

You always get a PDF.

## Resuming after interruption

If the process crashes or you hit Ctrl-C, `start.ts` auto-restarts up to 3 times with `--proceed`. You can also resume manually:

```bash
npx tsx start.ts --origin=https://example.com --proceed
```

Resume loads checkpoint + archive files automatically.

## Environment variables

| Variable                    | Purpose                                                                                                                                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`         | Enables the API transport for the `--llm` passes (and the `--verify` LLM fallback). Without it, those passes fall back to spawning the `claude` CLI if it's on `PATH`, else degrade silently. |
| `CRUX_API_KEY`              | API key for CrUX / PageSpeed Insights lab data (`--perf`). Works keyless at reduced rate limits.                                                                                              |
| `NODE_HEAP_SIZE`            | Override the Node `--max-old-space-size` (MB) for very large crawls.                                                                                                                          |
| `SEO_AUDIT_VERIFY_OFFLINE`  | `1` → `--verify` uses the deterministic on-disk pass instead of the default live re-fetch (reproducible, no network, no key).                                                                 |
| `SEO_AUDIT_SKIP_CLAUDE_CLI` | `1` → never spawn the `claude` CLI as an LLM transport.                                                                                                                                       |
| `SEO_AUDIT_CLAUDE_CLI_BIN`  | Override the `claude` CLI binary path/name.                                                                                                                                                   |
| `SEO_AUDIT_ALLOW_PRIVATE`   | `1` → disable the SSRF guard's private/internal-host block (for intentionally auditing internal/local sites). A target whose host matches the audit origin is allowed without this.           |

The LLM passes additionally rely on the `claude` CLI being on `PATH` when no API key is set.

## Audit platform (`web/`)

`web/` is the audit platform: a Next.js app with a public scan form, an internal app behind a login, an MCP server and an API, over Postgres. It runs at `https://audit-tool-focusreactive.vercel.app`. Audits can't run inside Vercel functions (Playwright, long runtimes), so the app starts each one as a run of `.github/workflows/platform-worker.yml`, which runs `scripts/platform-worker.ts`: it registers with the app, runs `start.ts`, uploads the results to a private Blob store, and the app loads them into the database.

- [`web/README.md`](web/README.md) — running it locally, the pages and routes, and **how to use the MCP server**.
- [`docs/platform-api.md`](docs/platform-api.md) — the design.
- [`docs/platform-api-build.md`](docs/platform-api-build.md) — the build guide; §10 lists the production settings.
- [`docs/platform-deploy-guide.md`](docs/platform-deploy-guide.md) — how the first deployment was set up and how to check it.

`.github/workflows/platform-cron.yml` calls the app's two timers (a tick every 5 minutes, retention daily). `.github/workflows/audit.yml` is the flow from before the platform; the app no longer uses it.

## Development

```bash
yarn              # install
npx playwright install

yarn typecheck    # tsc --noEmit
yarn lint         # eslint .   (yarn lint:fix to autofix)
yarn format       # prettier --write   (yarn format:check to verify)
yarn test         # tsx --test tests/**/*.test.ts
yarn preview:report  # render the fixture audit to web/public/report/index.html
```

The HTML report and the web app use the FocusReactive brand theme (black background, `#00E56D` accent, Inter). Tokens live in `lib/reports/sections/design-tokens.ts` (report) and `web/app/globals.css` (web app); `yarn preview:report` renders `tests/fixtures/report-fixture/` so the theme can be viewed at `/report/index.html` under `yarn --cwd web dev`.

Run `typecheck`, `lint`, `format:check`, and `test` before committing. The `.github/workflows/checks.yml` workflow runs the same four on every push to `main` and on pull requests, with a Postgres service so `tests/platform/` runs too.

## License

ISC

## Author

Sergey Labut
