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

Full file tree and design notes live in `docs/architecture.md`. **Read the matching section there before changing** the crawler/evidence capture, Phase 2 report (`lib/phase2/`), Phase 3 verification (`lib/phase3/`, live checkers and their never-refute rules), Phase 4 content research (`lib/phase4/`), or the `--llm` / `--repo` layers. Report ranking rules: `docs/report-rules.md`.

**LLM effort policy.** Every LLM call this tool makes (the `--verify` LLM fallback, the `--llm` pass set — narrative, findings, repo, revalidation — and the Phase 4 content-research steps, across both the API and `claude` CLI transports) goes through the one shared client `lib/phase4/llm-client.ts` (`callLlmText`: endpoint, model, timeout, usage recording, API-or-CLI choice, disk cache; callers pass their usage category) must use **low effort**: no extended thinking on API calls, and `--effort low` on the CLI. These tasks are simple classification/prose — low effort keeps cost and latency down. Apply this default when adding or modifying any LLM call. Prompts carry crawled page text, so the CLI runs as a plain text model: `claude -p --output-format json --effort low --tools "" --strict-mcp-config --no-session-persistence --setting-sources user` in a private empty folder made once per process (`buildClaudeCliArgs` / `claudeCliSpawnOptions` in `lib/phase2/claude-cli.ts`; never `--bare`, which skips the login the keyless path uses). The user's own `~/.claude` settings and hooks still apply. A CLI too old for these flags is reported once and not used for the rest of the run. The client runs at most 4 calls at once (a call waiting to retry holds no slot), retries an API 429 / 529 up to 3 attempts with backoff (gives up when `retry-after` is over 30 s), and never uses or caches a reply whose stop reason is not `end_turn` / `stop_sequence` (`max_tokens`, `refusal`, …) or a CLI `is_error` reply.

## Key Files

### start.ts

Entry point that spawns the audit process as a child process. Restarts it with `--proceed` only after a crash (exit 1, a signal, out of memory); a finished run, bad arguments or config (exit 2), a failed `--ci` gate (exit 3), a `--sites` batch (exit 4 when a site failed) and an interrupt (Ctrl-C, exit 130; resume it by hand with `--proceed`) are not restarted (`lib/exit-codes.ts`).

### robots.ts

CLI entry/runner (~620 lines): one `audit()` function dispatching the sub-commands (`--sites`, `--validate-config`, `--generate-ci`, `--init-config`, comparison, `--repo`, history) and the main pipeline. Argument errors stop the run before any sub-command; the config is loaded once and the main audit, every `--sites` site and both comparison sites get their `SEOData` options from `auditRunOptions` (`lib/config-loader.ts`), so `--passive`, `--profile`, `--lead` and the config always reach them. Re-exports `SEOData` (which lives in `lib/seo-data.ts`) for programmatic use.

### lib/seo-data.ts

Thin orchestration layer (~620 lines) containing the `SEOData` class. Delegates heavy lifting to:

- `lib/crawler/crawler-engine.ts` - Page crawling and browser management
- `lib/orchestrators/audit-orchestrator.ts` - Page analysis workflow
- `lib/orchestrators/progress-manager.ts` - Checkpoint persistence
- `lib/utils/error-aggregator.ts` - Error tracking

### generateHTML.ts

Thin HTML report orchestrator (~470 lines). Composes reports using extracted modules:

- `lib/reports/data-processor.ts` - Data loading and processing
- `lib/reports/html-utils.ts` - HTML helper functions
- `lib/reports/sections/` - Template section generators

### lib/crawler/crawler-engine.ts

Core crawling engine handling:

- Browser lifecycle management (Playwright)
- Batch processing with concurrency control
- Page analysis orchestration (runs all analyzers)
- Network/CPU throttling for performance testing
- Redirect chain tracking
- Link discovery and incoming link tracking

### lib/orchestrators/audit-orchestrator.ts

Audit workflow coordination:

- `analyzePages()` - Main crawling orchestration
- `runSiteWideValidation()` - Post-crawl site-wide checks
- Multilanguage detection
- Orphaned page identification

### lib/orchestrators/progress-manager.ts

Checkpoint persistence and restoration:

- `loadProgress()` - Restore from checkpoint files
- `saveProgress()` - Save with archiving support
- Archive file management for large sites
- Data optimization for storage

### lib/args-parser.ts

Centralized CLI argument parsing. Every flag is listed once in `CLI_FLAGS` (name, value hint, one-line help); `--help` is generated from it, an unknown flag or a value flag without its value is an error with a "did you mean" hint, and `tests/cli-options.test.ts` checks that each parsed flag is in the table, `completions.sh` and the README flag table. Common ones:

- `--origin=<url>` - Target website
- `--page=<url>` - single-page audit: loads only that page (and its same-site redirect target). robots.txt and the sitemap are read only to say whether it is blocked or listed; domain probes, site text files, sitemap structure findings and the cross-page / link-graph checks (`MULTI_PAGE_VALIDATORS` in `lib/orchestrators/single-page.ts`) are skipped. Writes to `audit-results/`, no history entry; metadata records `singlePage` and both reports label the run. The web form's **Single page** scan choice runs it (`page` workflow input)
- `--proceed` - Resume from saved progress
- `--max-pages=<n>` - page cap of a full audit (default 5000, `0` = none). Over the cap, pages are chosen across templates (`lib/crawler/page-cap.ts`), the sitemap URLs left out are kept in `sitemap-held.json.gz`, metadata records `pageCap`, and `--proceed --max-pages=<more>` continues the run
- `--perf` - Enable performance metrics
- `--save-html` - Save HTML snapshots
- `--screenshots` - Capture page screenshots
- `--concurrency=<n>` - Parallel crawling (1-20, default: 5). A typed value wins, then a `--preset` on the command line, then `crawl.concurrency` in the config file, then a config preset (`resolveConcurrency`), always capped by `calculateSafeConcurrency`; a lead scan stays at 3. `start.ts` forwards it only when typed
- `--verify` - Phase 3 live verification (see Phase 3 above). A re-fetch the site refuses (401/403/429/999) or answers with a bot challenge is never evidence: the finding stays unverified (`blocked`), never confirmed or refuted. A re-fetch that answers an error status (5xx, or 404/410: the page is gone) leaves page-level findings unverified (`unreachable`)
- `--llm` - run all optional LLM passes (section narrative, emergent-bug findings, source-repo reasoning, finding-revalidation; also Phase 4 competitor discovery + content-plan synthesis)
- `--content-research` - Phase 4 competitive content research (opt-in; see Phase 4 below). Competitor pages that answer non-2xx or a bot challenge are skipped; apex and `www.` are one competitor, and the audited site is never its own competitor
- `--competitors=<csv|file>` - competitor hosts for `--content-research` (optional; LLM discovers when omitted; also `competitors: []` in `.seoauditrc`)
- `--phase2` / `--no-phase2` - curated Phase 2 report in Markdown (on by default); its styled HTML is written only with `--pdf`, next to the PDF
- `--pdf` - print PDFs: the client report PDF (`audit-report.print.pdf`, from `audit-report.print.html`: summary, performance, charts, insights on A4; `lib/reports/print/`) and the Phase 2/3/4 reports (off by default; also `pdf: true` in `.seoauditrc`). `scripts/render-pdf.ts <run dir> --kind=…` prints one for a finished run (`report_print_pdf` for the client PDF)
- `--profile=public` - the audit platform's public scans: no JS-secrets scan, no subdomain-takeover check. Metadata records `publicProfile`, and the HTML and Phase 2 reports then show the clean visual note as just "No UI issues found"
- `--visual` - run the visual (UI defect) analyzers: broken images/media, template tokens, lorem ipsum, mojibake, clipped text (opt-in)
- `--no-agentic` - skip the agentic browsing checks (accessible name, click target role, form label, hover-only content, llms.txt); on by default
- `--no-score` - strip scores and the scoring-rules explanation from the HTML report and the Phase 2 report (CSV export unchanged); with scores on, every score links to the generated `#score-rules` block (`lib/scoring/scoring-rules.ts`)
- `--preset=<name>` - `quick|standard|deep` (crawl speed) or role presets `sales|marketing|seo|custom` that also select report sections (in order) and finding groups; `--sections=<csv>` / `--checks=<csv>` build a `custom` one. Defined in `lib/presets.ts`; each preset, its data and rationale are in [`docs/audit-presets.md`](docs/audit-presets.md)
- `--evidence` / `--no-evidence` / `--evidence-cap=<n>` - per-page evidence capture
- `--passive` - for a site whose owner did not ask for the audit: skip the site probes that go beyond reading published pages (exposed files, staging hosts, open buckets, CORS, bot parity, locale redirect, consent reject, Firebase read, WordPress readme files)
- `--lead` - lead scan of a prospect site: 25 page loads in total, passive, real-user data instead of the lab run, written to `lead-results/` (never `audit-results/`), no Phase 2 report, no history entry. Driven by `scripts/lead-pipeline.ts`. The web form's **Quick scan** switch runs it with any preset (`lead` workflow input; uploads read `lead-results/`). Without lab data the Performance score comes from the real-user p75 values (`summary.performanceSource`: `lab` / `field`; absent when neither was measured, and then there is no Performance score and it is left out of the overall score and of deltas), and the report labels it

### scripts/lead-pipeline.ts + lib/leads/

Sales-audit pipeline for the prospect list `docs/gtm/companies.csv`: fingerprint → score/select → lead scan → truth gate → teaser → review. **Read `docs/gtm/sales-audit-system.md` and the "Lead pipeline" paragraph of `docs/architecture.md` before changing `lib/leads/`, `--lead` or `--passive`.** Every gate run is kept (`lead/gate-runs/<stamp>.json`, evidence under `lead/evidence/<stamp>/`); `lead.json` is the latest and records what changed since the run before. Facts are weighed (`lib/leads/fact-weight.ts`: heavy / medium / light); a teaser needs three causes with at least one heavy and shows the heaviest first; `rerank` re-weighs results on disk without touching the sites. Rules that must hold: the full audit is unchanged without `--lead` (`tests/lead-mode-isolation.test.ts`); lead scans never write under `audit-results/`; prospect sites get passive checks only; a teaser fact needs a second-method re-check and a passing control; a blocked request is never evidence; teaser text never claims a cause; `do_not_contact` rows are never touched.

### lib/constants.ts

Centralized configuration including:

- Severity levels: CRITICAL, HIGH, MEDIUM, LOW
- Performance thresholds: TTFB (800ms), LCP (2500ms), CLS (0.1), FCP (1800ms)
- Content thresholds: Title (30-60 chars), Description (120-160 chars)
- Network conditions: slow3g, fast3g, slow4g, normal
- Meta tags to monitor (18 different tags)

### lib/storage/file-manager.ts

Handles file operations with:

- Automatic gzip compression (70-80% space reduction)
- Auto-archiving for large sites (>5000 pages)
- Directory structure: `audit-results/domain.com/YYYY-MM-DD_HH-MM-SS/`
- Backward compatible with legacy uncompressed files

### lib/scoring/score-calculator.ts

Score calculation system:

- Overall score (0-100)
- Category scores: SEO, Performance, Accessibility, Security, Technical. A category with nothing measured has no score (never 0 or 100) and is left out of the overall; a run where no page loaded has no score at all (see `docs/report-rules.md`)
- Quick wins identification (high impact, low effort)
- Fix recommendations with effort estimates

### historyManager.ts

Historical audit tracking:

- Saves audit snapshots over time (one per run: a restarted run replaces its snapshot)
- Comparison between audits; runs with different settings (`lib/scoring/run-settings.ts`) are not compared — see `docs/report-rules.md` §8
- Trend data generation
- Detects improvements and regressions

### generateCSV.ts

Exports audit data to CSV files:

- `pages_overview.csv` - All metrics per page
- `issues_breakdown.csv` - Issues by severity
- `performance_metrics.csv` - Performance data
- `quick_wins.csv` - Prioritized actions
- `summary.csv` - High-level statistics

### generateComparison.ts

Generates HTML comparison report:

- Side-by-side score comparison
- Category score deltas
- Performance metrics changes
- Improvements and regressions

### validators.ts

Input validation and security:

- URL validation with protocol checking
- Filename sanitization (prevents path traversal)
- Suspicious pattern detection (XSS, shell injection)
- Rate limiter class for abuse prevention

## Analyzer Modules

### Accessibility

- **accessibility-analyzer.ts**: WCAG 2.1 compliance checks
- **mobile-friendly-analyzer.ts**: Mobile viewport and touch targets

### Analytics

- **analytics-tracking-analyzer.ts**: GA4, GTM, other tracking verification

### Content

- **content-quality-analyzer.ts**: Readability, word count, keyword density, text-to-HTML ratio
- **link-quality-analyzer.ts**: Internal/external link analysis

### International SEO

- **international-seo-analyzer.ts**: hreflang tag validation, language consistency

### Performance

- **favicon-manifest-validator.ts**: Site-wide favicon and web manifest fetch checks (status, content type, icon size, manifest JSON and icons)
- **caching-analyzer.ts**: CDN detection, cache headers, Service Worker
- **image-optimization-analyzer.ts**: Image format, size, lazy loading, upscaled `<img>` without srcset and upscaled CSS background images
- **resource-optimization-analyzer.ts**: Render-blocking resources, minification

### Security

- **security-analyzer.ts**: HTTPS, security headers (CSP, X-Frame-Options, HSTS)

### SEO

- **aeo-analyzer.ts**: AI Search Readiness (AEO) - llms.txt validation, AI crawler rules (GPTBot, ClaudeBot, PerplexityBot), semantic HTML ratio, content structure scoring, FAQ/Q&A detection
- **crawlability-analyzer.ts**: Robots.txt, crawl efficiency
- **heading-analyzer.ts**: H1-H6 structure and hierarchy
- **image-analyzer.ts**: Alt text and image metadata
- **indexability-analyzer.ts**: Canonical, noindex, nofollow
- **structured-data-analyzer.ts**: Schema.org markup validation
- **advanced-schema-validator.ts** + **schema-vocabulary.ts**: Per-type structure checks (FAQ, Breadcrumb, Product offers, Event dates, …) and schema.org vocabulary checks: unknown `@type` (MEDIUM), `@context` not schema.org (MEDIUM), unknown property or property outside its type's domain (LOW), with typo suggestions. Vocabulary is `lib/data/schema-org-vocab.json`; regenerate with `npx tsx scripts/build-schema-vocab.ts`
- **site-text-files-analyzer.ts**: security.txt (RFC 9116) and ads.txt / app-ads.txt checks, fetched once before the crawl

### Site-Wide Validators

- **analytics-validator.ts**: Cross-site tracking consistency
- **duplicate-checker.ts**: Duplicate titles and descriptions
- **indexability-validator.ts**: Site-wide indexability issues
- **international-seo-validator.ts**: Language implementation consistency
- **link-structure-analyzer.ts**: Internal link patterns
- **social-media-validator.ts**: Social meta tag consistency
- **structured-data-validator.ts**: Schema markup consistency

### Visual (`visual` check family)

Opt-in via `--visual` (or `visual: true` in `.seoauditrc`; `--no-visual` overrides). Findings route to the UX section and never count in the SEO or Technical score; Phase 3 never refutes them. The run's metadata records `visual` (a `--proceed` resume keeps the checkpoint's value), and a clean run shows "No UI issues found" in the HTML and Phase 2 reports. The HTML report has a dedicated **UI Issues** section with crawl-time screenshots of each defect and highlight boxes (`lib/crawler/visual-shot-capture.ts`, `lib/reports/sections/ui-issues.ts`; needs evidence on).

- **broken-media-analyzer.ts**: Broken `<img>` (loaded with naturalWidth 0) and failed 4xx/5xx image/media requests
- **text-integrity-analyzer.ts**: Unrendered template tokens (`{{ }}`, `undefined`, `NaN`, `[object Object]` standing alone as a value; a JSX `={{ … }}` attribute, code or monospace text, and a mention inside a sentence are not one), HTML/JSX tags printed as page text, lorem ipsum, mojibake, clipped text
- **layout-integrity-analyzer.ts**: text printed over other text, images stretched out of proportion, in-page links to a missing section, the same entry twice in one list, large empty blocks. Runs after the scroll pass (it scrolls to what it checks); geometry is collected in the page, the rules are pure functions
- **interaction-probe.ts**: runs last on a few pages per audit (one per URL template; 10, or 4 in a lead scan). Repeats the overlap check at desktop width and flags sideways scroll there, then clicks the phone menu button, collapsed sections and tabs, plain buttons and things that only look clickable (`cursor: pointer`), and searches the site for a word from the page. Reports a control that changes nothing, a click that throws, a search that errors or does nothing. With evidence on, each finding gets a screenshot: the desktop layout with the defect boxed, and the window before and after the click. Consent prompts are hidden with CSS, never clicked; nothing in a form, and no button that buys, books, sends, signs in or deletes, is clicked

Try both on any page without a crawl: `npx tsx scripts/probe-ui.ts <url>` (fixture with planted defects: `tests/fixtures/ui-defects/broken.html`).

Spike notes on screenshot diffing and an LLM vision pass: `docs/visual-checks-spike.md`.

### Agentic Browsing (`agentic` check family)

On by default; `--no-agentic` (or `agentic: false` in `.seoauditrc`) turns it off. `lib/analyzers/agentic/` — findings go to the Agentic Browsing section with its own `agentic` score and never count in the SEO or Technical score; Phase 3 never refutes them.

- Interactive elements without an accessible name (HIGH)
- Unlabeled click targets without an interactive role (MEDIUM)
- Form inputs without a form label (HIGH)
- Content reachable only via hover-only or JS-only interactions (MEDIUM)
- llms.txt missing (LOW) or invalid (MEDIUM) — checked once per site, reusing the AEO fetch

### Domain & Exposure (`lib/analyzers/site-checks/`)

Site-level checks run once after the crawl (`site-probes.ts`, called from `SEOData` after site-wide validation, so a WAF that blocks the probes cannot affect the crawl). Results go to `metadata.json.gz` as `siteChecks` and render as the **Domain & Exposure** block (status table + findings) in the HTML report's Issues tab (`lib/reports/sections/domain-exposure.ts`). Phase 3 never refutes these findings. DNS checks are skipped for IP / local origins.

- **email-dns-analyzer.ts**: SPF (a subdomain with no SPF and no MX record is checked on the org domain), DMARC (falls back to the org domain), DKIM at common selectors, MTA-STS + policy file, TLS-RPT, CAA
- **exposed-files-probe.ts**: `.git`, `.svn`, `.env`, `.DS_Store`, `.htpasswd`, backups / SQL dumps, `phpinfo.php`, directory listings; every hit confirmed by body magic/syntax; stops after repeated 403/429
- **not-found-probe.ts**: requests a random missing URL; flags 200, 3xx and 5xx instead of 404/410
- **subdomain-takeover.ts**: dangling CNAMEs (origin + same-site link hosts) to GitHub Pages, Heroku, S3, Azure, Shopify, … via NXDOMAIN or the service's "unclaimed" page

Second wave (same runner, same never-refute rule):

- **Security probes**: `js-secrets-scanner.ts` (leaked keys in same-site JS bundles, masked; open Firebase RTDB), `open-bucket-probe.ts` (S3/GCS/Azure listing), `cors-probe.ts` (origin reflection + credentials on same-site XHR/fetch URLs), `abandoned-script-domains.ts` (third-party script/iframe domains with no NS records), `wordpress-plugins.ts` (asset URLs under `/wp-content/plugins/` on any host, offload CDNs included, or the site's own `<prefix>/plugins/` whose prefix also serves themes, e.g. Bedrock's `/app/plugins/`; readmes read from the site; readme `Stable tag`; vulnerabilities only with `WPSCAN_API_TOKEN`), `staging-hosts.ts` (crt.sh CT logs → reachable/indexable staging, dev, test… hosts)
- **Behaviour**: `bot-parity-probe.ts` (Googlebot smartphone vs a mobile Chrome browser, SEO tags; spoofed-Googlebot / AI-crawler firewall blocks vs robots.txt), `locale-redirect-probe.ts` (homepage redirect by Accept-Language), `consent-reject-test.ts` (headless Chromium clicks the CMP "Reject" button — only inside a cookie/consent container — and reports tracker hits and cookies set after the click; a tracker script that loads but sends nothing, cookies set before the click, and Consent Mode denied pings are allowed), `session-replay-sensitive.ts`
- **Crawl graph** (`lib/analyzers/site-wide/crawl-graph-checks.ts`): canonical loops/chains, canonical or hreflang to redirect/error/noindex/canonicalised URLs, faceted URL explosion, calendar URL traps, untrustworthy sitemap `lastmod`, CTA links to broken/login pages, JSON-LD telephone not shown on the page
- Crawl-time inputs come from `crawl-hints.ts` (`pageData.siteHints`: capped script/asset/API URLs, third-party hosts, CTA anchors, replay vendors), because the request map and anchor texts are slimmed at checkpoint

Checks added by comparing the audit with other tools (see "Tool comparison" below):

- **js-vulnerability-db.ts** + **site-checks/js-library-scan.ts**: every script the crawl saw (by address) and every same-site script the secrets scan downloads (by content) is matched against the Retire.js advisory table (`lib/data/js-vulnerabilities.json`, 68 libraries; rebuild with `npx tsx scripts/build-js-vuln-data.ts`). Finds libraries bundled inside the site's own files. Check row `js-libraries`; its `details` feed the lead gate's `vulnerable-library` fact
- **seo/browser-issues-analyzer.ts** (per page): Chrome's Issues panel over CDP — requests blocked by CORS, resources blocked by the site's own Content Security Policy (report-only policies ignored), stylesheets that fail to load, quirks mode, deprecated features
- **accessibility/axe-findings.ts**: axe-core rule violations on evidence-sampled pages become findings (`Accessibility (axe): <rule>`), with the WCAG criterion; critical → HIGH, serious → MEDIUM, moderate → LOW; contrast is left to the audit's own finding

Per-page checks reported in the same block: **head-integrity-analyzer.ts** (served HTML; invalid element in the head that pushes canonical/hreflang/robots into the body), **bfcache-analyzer.ts** (`Cache-Control: no-store`, `unload` handlers counted by an init script), **js-library-analyzer.ts** (curated Retire.js-style advisories for jQuery, jQuery UI, Bootstrap, AngularJS, Lodash, Underscore, Moment, Handlebars, DOMPurify, Vue 2), **consent-mode-analyzer.ts** (Google tags without Consent Mode, or without the v2 `ad_user_data` / `ad_personalization` signals).

### Analytics & Tags

Shown as the **Analytics & Tags** block (status table + findings) next to Domain & Exposure; Phase 3 never refutes these findings.

- **tag-runtime-analyzer.ts** (per page): decodes GA4 `/g/collect` hits (incl. batched POST bodies, kept as `RequestInfo.postData`) and Meta `facebook.com/tr` hits from the network log. Flags failed gtag/GTM scripts, failing hits / server-side tagging endpoints, tags installed but no GA4 hit, hits to a property not on the page, page views to several properties, duplicate page_view, debug mode, personal data in hits (masked; file names like `hero@2x.png` and ordinary URL values are not personal data; an email in the page title is MEDIUM), duplicate Meta PageView, `dataLayer = [...]` after GTM, consent default after tags start, internal `utm_` links, Product pages without view_item. The crawler keeps listening up to 3 s after load on tagged pages so late hits are captured; a 2xx hit that later reports `ERR_ABORTED` (beacon quirk) is not a failure.
- **gtm-container-analyzer.ts** (site): fetches each public `gtm.js` once — container fails to load (incl. Google's empty stub for unknown IDs), Universal Analytics tags left in, IDs not seen on the site, size near the limit (config JSON ≥ 180 KB, an estimate), many Custom HTML tags; vendor inventory in the check note.
- **tag-behavior-probe.ts** (site, headless Chromium, homepage): duplicate page_view within 6 s (gtag batches repeat hits ~5 s late), cross-domain links to brand sibling domains without the `_gl` linker (skipped when analytics consent is denied), SPA client-side navigation without a new page_view.
- Site row "GA4 hits": share of tagged pages that actually sent hits, and the properties seen.

### Render & Delivery (per page, `analyzer-runner.ts`)

`hydration-mismatch-analyzer.ts` (served vs rendered title/description/canonical/robots/H1), `hidden-content-analyzer.ts`, `scroll-loaded-content-analyzer.ts`, `dark-mode-contrast-analyzer.ts`, `form-health-analyzer.ts` (insecure/third-party form actions, CAPTCHA failed to load), `price-consistency-analyzer.ts` (Product schema price vs visible text), `asset-delivery-analyzer.ts` (asset redirects, long-cached assets without cache-busting, duplicate libraries, CDN not caching HTML — site-level, when at least 80% of CDN pages were real misses; a MISS on a page whose Cache-Control lets the CDN keep a copy is a cold cache, not a miss), `cls-attribution.ts` (cookie banner layout shift). Dark-mode and scroll checks mutate the page and run last. `JavaScriptRenderingAnalyzer` now runs (raw = served HTML, rendered = post-JS DOM). Request entries carry `headers`, `count` and `failed`.

### Social

- **social-media-analyzer.ts**: Open Graph tags, Twitter cards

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

### Critical Issues

- Missing or empty title
- Missing or empty meta description
- Missing canonical URL
- Missing alternate links (multi-language sites)
- Pages not in sitemap
- Canonical URL mismatch
- HTTP errors (404, 500)

### Performance Thresholds

- TTFB > 800ms
- LCP > 2500ms
- CLS > 0.1
- FCP > 1800ms
- INP > 200ms
- Page size > 6MB
- Requests > 20

TTFB, FCP and LCP are judged on the page's own time: on a redirected page the redirect time (`vitals.redirectTime`, `computeRedirectTiming` in `lib/crawler/vitals-collector.ts`) is taken out and reported as its own finding ("Redirects delay the page"); the raw values are kept. See `docs/report-rules.md` §5.

### Content Quality Thresholds

- Title: 30-60 characters optimal
- Description: 120-160 characters
- Minimum content: 300 words (recommended: 600)
- Text-to-HTML ratio: 25% minimum
- Keyword density: 3% maximum

### Content Issues

- Duplicate titles/descriptions
- Multiple h1 tags
- Excessive h2 tags (>10)
- Skipped heading levels
- Links without text
- Images without alt text

### robots.txt: blocked CSS/JS

- "CSS/JS files may be blocked" (HIGH) is decided after the crawl from the files the pages themselves (not iframes) loaded from the exact host whose robots.txt was read (robots.txt applies only to its own host, so `www.` and the apex are judged separately; a host whose robots.txt redirects to the other is judged by that file), matched against Googlebot's rules: the render-blocking scripts and stylesheets of every page, and on a page whose main content is built by JavaScript (title, H1 or most of the text missing from the served HTML, as the JavaScript-rendering check finds) its other own scripts too (an async or deferred app bundle). On a server-rendered page a blocked script that does not hold up the first render (an async tracker, a checkout preload) is not reported, nor is a Disallow on a URL no page loads. Pages crawled before these files were recorded (older checkpoints) are not judged

### Sitemap Issues

- Duplicate URLs
- Trailing slash inconsistencies (LOW; names the URLs of the less common form; the homepage and files are not counted)
- Trailing-slash duplicate pairs (`/foo` and `/foo/` both present)
- `changefreq=always`+`priority=1.0` abuse (>80% of URLs)
- 4xx / 5xx URLs in sitemap (reconciled post-crawl against actual status codes; 401/403/429/999 and bot challenges are refused requests: not checked, no finding)
- 3xx redirects in sitemap
- Sitemap URLs the crawl never reached (incl. those cut by `--limit`): an even sample of up to 50 is checked directly; a 404/410 confirmed by GET joins the 4xx finding (main audit only)
- Incorrect origin
- Exceeds 50,000 URLs
- Missing in robots.txt
- Sitemap image/video/news extension errors: `<image:image>` without `<image:loc>`, more than 1000 images per URL, video missing thumbnail/title/description/content-or-player or with a duration outside 1–28800 s, news missing name/language/publication date/title, media URLs that are not absolute, and extension tags without an `xmlns` declaration (LOW)
- Sitemap image/video URLs that fail to load (main audit only; up to 50 URLs, 5 at a time; redirects followed; 401/403/429 counted as blocked, not failed)
- A sitemap the audit could not read (timed out, or got a 502/503/504, after a second, longer try and the browser fallback; network error; refused with 401/403/429 or a bot challenge; not started within the 10-minute limit for reading sitemaps, `SITEMAP_READ_BUDGET_MS`) is not a finding: metadata records `sitemaps.unread`, both reports say so at the top, and no "not in sitemap" or orphan-page claims are made. A 5xx is a finding too; a 404 or an HTML page is only a finding

### Pagination / Crawl-Budget Issues

- **Broken / infinite pagination** — a "next" link that keeps advancing past the real last page into empty, duplicate, or soft-404 listings (HTTP 200, no real content). Wastes crawl budget. Detected two ways:
  - _Post-crawl (`broken-pagination-analyzer.ts`)_ — groups crawled pages by series key (`/page/{N}`, `?page=N`, …), finds a contiguous broken tail (soft-404 OR thin + near-duplicate), and reports a HIGH finding. Corroborated by `truncatedPaginationSeries` (series that hit the discovery cap).
  - _Active probe (`pagination-analyzer.ts`)_ — for JS-driven "next" controls with no static href, opens an isolated page and clicks "next" up to a bounded number of times; flags when the control stays enabled while content stops changing or empties out. Budget-capped per audit (`BROKEN_PAGINATION_MAX_PROBES`).

### International / Hreflang Issues

- Hreflang alternates that are not fully-qualified URLs (relative or protocol-relative)
- Self-referential hreflang missing
- Bidirectional hreflang reciprocity violations
- Duplicate hreflang assignments within a language group
- A site whose pages declare two or more languages in `<html lang>` counts as multilanguage even with no hreflang, so missing hreflang is reported

### Visual Issues

- Broken images detected (HIGH); failed image or media requests (MEDIUM)
- Images / CSS background images upscaled beyond natural resolution (LOW/MEDIUM)
- Unrendered template tokens in page text (HIGH); raw HTML or JSX code shown as page text (HIGH); placeholder text (lorem ipsum) (MEDIUM)
- Broken images: an `<img src="">` is named as an empty src (not the page URL); images with no box (0 px wide or tall) are not reported; an image is reported only when its crawl request got 404/410 or a second request fails with a non-blocked error or answers 2xx with first bytes that are not an image (empty, text, JSON; unknown bytes served as image/video/audio are not judged; only the first 64 bytes are read) (a blocked, rate-limited or aborted request, or one that loads on retry, is not a broken image, and one that loads on retry is not a failed request either; at most 10 re-requests per page). A tag named in a sentence ("Render `<Tag a="b" />` in …", quoted, or called a tag) is not raw code
- Garbled characters (mojibake) in page text (MEDIUM); text clipped by its container (LOW)
- Text overlaps other text (MEDIUM); image stretched out of proportion (MEDIUM); page scrolls sideways on desktop (MEDIUM)
- In-page link points to a missing section, duplicate entries in a list, large empty area on page (LOW)
- Menu button does not open a menu (HIGH); JavaScript error when a control is clicked (HIGH); site search does not work (HIGH); control does not respond to a click (MEDIUM)

### Site Text Files

- security.txt: missing (LOW); no `Contact` (MEDIUM); `Expires` missing, unparseable or past (MEDIUM); `Expires` more than a year ahead (LOW); not `text/plain` (LOW); only at legacy `/security.txt` (LOW). PGP cleartext-signed files are unwrapped (signature not verified)
- ads.txt / app-ads.txt: invalid record lines (LOW); missing ads.txt (MEDIUM) only when a crawled page has a detected ad network (decided post-crawl; refetched on resume from an older checkpoint)
- An HTML / soft-404 response or a redirect to another host (apex ↔ `www.` counts as same host) counts as a missing file; network errors, 5xx answers and a refused (401/403/429) or bot-challenged request give no finding; the Domain & Exposure table shows such a file as "Not checked" ("Not checked (blocked)" for a refusal or challenge; ads.txt / app-ads.txt only when a crawled page has a detected ad network). These rows never make the scan partial: only a site probe in `REFUSABLE_PROBE_IDS` that marked itself `blocked` does (`countRefusedProbes`, `lib/model/scan-quality.ts`). When `/.well-known/security.txt` is not readable the legacy `/security.txt` is still tried. Fetched with a browser user agent, redirects checked hop by hop

### Domain & Exposure Issues

- SPF: missing (MEDIUM); multiple records, `+all`, more than 10 DNS lookups (HIGH); `?all` (MEDIUM); `ptr` (LOW)
- DMARC: missing or no valid `p=` (MEDIUM); multiple records (HIGH); `p=none` or no `rua` (LOW)
- Only with MX records: no DKIM key at common selectors, no MTA-STS, no TLS-RPT (LOW); MTA-STS policy file missing/invalid (MEDIUM)
- No CAA record (LOW)
- Exposed `.git` or `.env` (CRITICAL); `.svn`, `.htpasswd`, backups / dumps (HIGH); `phpinfo()`, directory listing (MEDIUM); `.DS_Store` (LOW)
- Missing pages return 200 or 5xx (MEDIUM) or redirect (LOW)
- Dangling CNAME, possible subdomain takeover (HIGH)
- Invalid element in the HTML head hides canonical/hreflang/robots (HIGH), other SEO tags (MEDIUM), or closes it early (LOW)
- Not bfcache-eligible: `no-store` or `unload` handler (LOW)
- Outdated JavaScript library with known vulnerabilities (MEDIUM/LOW by advisory; HIGH when the advisory table rates one critical or high)
- Requests blocked by the browser (CORS), resources blocked by the site's own Content Security Policy, stylesheet failed to load, page renders in quirks mode (MEDIUM); deprecated browser features (LOW)
- Google tags without Consent Mode, or Consent Mode v2 signals missing (MEDIUM)
DNS lookup failures, network errors and blocked probes give no finding (the check shows "Not checked").

### Favicon / Manifest Issues

Site-wide, fetched once per audit (`favicon-manifest-validator.ts`); timeouts, network errors, SSRF-blocked or `data:` URLs and requests the site refused (401/403/429/999 or a bot challenge) give no finding. On resume from an older checkpoint (pages without captured head links) icon/manifest links are read from the homepage; if it cannot be read, no "Favicon missing" is reported.

- Favicon missing — no `<link rel="icon">` and `/favicon.ico` returns non-2xx or an HTML page (MEDIUM)
- Favicon returns error status / is not an image (MEDIUM); favicon smaller than 48px (LOW)
- Web manifest failed to load, invalid manifest JSON, manifest icon returns 404 (MEDIUM)

### Link Checks

- Outbound/external links are checked with a browser user agent: HEAD, confirmed with GET on any error, redirects followed (`lib/utils/link-status.ts`). Only 404/410 and persistent 5xx are broken; 401/403/405/429/999 etc. are "blocked" (bot protection), kept in `blocked`, never reported as broken
- A link's accessible name is its text, then `aria-label`, then a contained image's `alt`
- Internal links point to a missing page (HIGH): a crawled page answering 404/410 that working pages link to, grouped by path
- Open-redirect checks only same-site links (third-party share intents are ignored)

### Privacy Issues

- Tracking cookies without consent banner (HIGH; decided from tracking cookies measured on each page and the banner seen there; a banner shown only in some regions may not be seen from the scan's location)
- Third-party cookies without consent (strictly necessary CDN / load-balancer cookies such as `__cf_bm` and `AWSALB` are not counted)
- Cookies with lifespan >365 days

### Image / Performance Issues

- Oversized images (raw size or natural-vs-display ratio)
- srcset candidate over-fetch (browser picked >1.5× display target)
- srcset under-resolution (browser picked <0.8× display target)
- w-descriptor srcset without `sizes` attribute
- Legacy font formats mixed with woff2 (≥25%)
- High percentage of unused CSS (with critical-CSS extraction hint)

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
