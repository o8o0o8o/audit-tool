# Report Rules — Ranking, Severity, Categorization & Determinism

These are the rules that govern how the curated Phase 2 report (markdown + PDF)
turns raw analyzer findings into a ranked, client-facing document. They live in
**code** so every run produces the same report for everyone — nothing here
depends on who runs the audit, on what machine, or in what order pages happen to
crawl.

If you change ranking, severity, or categorization behavior, update both the
code and this document, and add/adjust a test in `tests/analyzers.test.ts`.

## 0. Audience & tone — the report is a client-facing deliverable

The Phase 2 report is read by the **site owner**, not a developer. Optimise for
that reader and for honesty over flattery:

- **No internal/dev jargon.** No CLI flags (`--perf`), no source paths
  (`lib/analyzers/…`), no "URL template" or tooling internals in the report.
- **No filler.** Low-signal boilerplate checks (web-app manifest, service
  worker, theme-color, Apple touch icon, noscript, Shadow DOM, …) collapse into
  a compact "Minor & informational" list rather than headline findings.
  Broken favicon / broken manifest findings are an exception and route as
  warnings: a favicon or manifest that 404s, is served as a non-image/HTML page,
  has invalid JSON, or lists icons that 404 (MEDIUM, catalog tier `warning`).
  Only "Favicon smaller than 48px" stays in "Minor & informational".
  Screenshots are captured to `evidence/` (they feed the `--llm` findings pass) but are
  **not** padded into the report body.
- **Honest scores.** The overall score is min-aware
  (`mean·0.55 + worst·0.45`, `SCORING.OVERALL_MEAN_WEIGHT`) so a failing category
  can't be masked by a weighted mean. Severity must match reality — a missing
  meta description is MEDIUM, not CRITICAL (see section 3).
- **Impact-first prose.** Analysis paragraphs lead with the single
  highest-impact finding and its reach, not a generic count.

## 1. Category priority

Findings are grouped and ranked by category before anything else. Priority order
(highest first):

```
SEO  >  Performance  >  UX  >  Privacy/Security  >  Accessibility  >  Agentic Browsing  >  Technical
```

- Defined by `SECTION_ORDER` → `SECTION_RANK` in `lib/phase2/phase2-runner.ts`.
- `privacy` maps to the **Security** score (GDPR/cookie gaps are what the
  security score penalises).
- This order leads in **every** ranked list — the per-section bodies _and_ the
  cross-section summary lists (Top Priority / Quick Wins / Long-term). A
  widespread low-priority finding (e.g. a CSS-level accessibility issue on every
  page) must never outrank a higher-priority SEO/security finding.

## 2. Ranking within a list

The comparator is `byImportance` (and `byQuickWinImportance` for quick-win
items). Keys, in order:

1. **Category rank** (section 1).
2. **Severity band** — critical → high → medium → low.
3. **Impact score** — `severity × catalog-tier × category-value × breadth`
   (`impactScore`). Breadth (pages affected) saturates logarithmically.
4. **Stable message/issue text** (`localeCompare`) — the final tiebreaker.

Never rank a report list by raw occurrence `count`. Count-only ranking surfaces
whatever is most _widespread_ rather than most _important_. Occurrence count
only decides the **"systemic"** label on a finding, never its position.

## 3. Severity moderation

A single analyzer signal must not read as critical/high when its category
objectively scored well. `moderateSeverities` caps (never raises) severity
against the measured `categoryScores`:

- category score ≥ 90 → cap at **medium**
- category score ≥ 75 → cap at **high** (no critical)

Findings the catalog vets as error-tier (`isCataloguedErrorTier`: mixed content,
noindex-in-sitemap, …) are exempt — known-serious regardless of the average.
Agentic browsing and visual (UI) findings are exempt too: their severity is set
by their own rules (the agentic check table, the visual analyzers), and they
count in neither the SEO nor the Technical score.

## 4. Categorization

`categorize()` in `lib/phase2/categorize.ts` routes a finding to its section by
keyword. Mis-routing defeats the priority order, so when a finding ranks lower
than expected, check its category first. Notably, these are **SEO**, not the
`technical` catch-all: thin/insufficient content, E-E-A-T / author / YMYL
signals, and crawl-budget waste.

Agentic-browsing findings (accessible name, unlabeled click target, form label,
hover-only content, llms.txt) always route to the **Agentic Browsing** section —
`isAgenticFinding` wins before the keyword rules, so `llms.txt` is no longer
under SEO and form labels are not under Accessibility. The section appears only
when the run's `agentic` metadata is not `false` and some page carries agentic
data; it shows a clean-state note when every page ran the checks with no
finding, and a coverage note ("Agentic checks ran on N of M pages", "Hover-only
check limited to inline styles on N pages") otherwise. Its state is persisted in
`phase2-state.json` (`agentic`) so a Phase 3 re-render shows the same section; an
older state file without the key renders no Agentic notes.

### Presets: section selection and check filtering

A role or custom preset (`--preset=sales|marketing|seo|custom`, see
`lib/presets.ts`) narrows what a report shows; it never changes how a finding
is ranked, categorized or de-duplicated.

- **Sections.** `resolvePreset` returns `phase2Sections` and `htmlSections`.
  `buildReportMarkdown` renders only those Phase 2 sections, in the preset's
  order (not `SECTION_ORDER`); `generateHTML` renders only those HTML sections,
  nav links and tabs, in the preset's order, with the config block just before
  the pages table (last when the preset has no pages table). The
  cover, purpose and summary always render.
- **Checks.** A finding belongs to its `categorize()` section plus any keyword
  family in `findingCheckGroups` (`security`, `content`, `cta`, `technology`,
  `analytics`). With `--checks`, `preparedDetails` keeps only findings in a
  selected group, before section routing — so the summary, sections, LLM
  narratives and the HTML issue lists all agree. AI-discovered anomalies are
  filtered the same way.
- **Phase 3.** `phase2-state.json` stores `sections` and `checks`;
  `runVerifyPhase` applies both, so the verified and refuted reports never
  bring back a filtered finding. A state file without them renders the full
  report, unfiltered.
- **No preset** (or `quick`/`standard`/`deep`) renders byte-identical output to
  the pre-preset report — guarded by the golden files in
  `tests/fixtures/report-fixture/golden/`.

### HTML report layout

- With no preset, the history section sits after the main sections, just before
  the config block and pages table. Before a second audit exists it is one
  `.history-note` line, with no score cards.
- History is read as of the run being rendered: its own snapshot is found by the
  run folder name (`runTimestamp`), the trend stops there and the previous audit
  is the one before it, so re-rendering an older run never compares it with a
  later one. A run with no snapshot (a `--sites` batch run, a failed history
  save) has no History. Only a history whose snapshots record no run falls back
  to the newest two.
- Scores of two audits are subtracted only when both were scored by the same
  rules (`lib/scoring/scoring-version.ts`); otherwise History shows the "not
  comparable" note instead of Score Change and category deltas.
- With a findings filter (`--checks`, or a role preset that sets one), this
  report's scores and issue counts come from part of the findings while earlier
  audits counted all of them. History then shows no Score Change, Issues Change,
  category deltas, score/issue trend charts or per-issue trends, and says why.
- The HTML issues table (main and comparison) shows the first 10 issues after
  the severity/impact sort; the rest are hidden behind a "Show all (N)" toggle.
  A severity filter shows every issue of that severity; print shows all rows.
- The Agentic Browsing block (`lib/reports/sections/agentic-browsing.ts`) sits at
  the end of the Issues section, with its category score unless `--no-score`.
  The agentic score is shown beside the other categories but is not part of the
  overall blend. Agentic findings are listed only there, not again in the
  issues table.
- The Total Issues and severity cards count the findings the table lists
  (duplicates folded), so they agree with the table.

## 5. De-duplication

The same underlying issue is sometimes reported two ways — a per-page analyzer
finding and a site-wide validator restatement (e.g. `Form inputs missing labels`
vs `52 form inputs across site missing labels`). These must fold to one entry
via `DEDUP_GROUPS` in `lib/phase2/consolidate.ts`; otherwise the same issue
appears twice across summary sub-sections. The same consolidation runs for the
Phase 2 report, the HTML report (`reportDetails` in
`lib/reports/sections/issues-detail.ts`) and the platform model
(`build-audit-model.ts`), so all three show one entry. Scores are computed from
the raw findings before it and do not change.

**A finding about many pages carries its page count.** A site-wide validator
that reports one entry for "N page(s) …" sets `Issue.pages = N`; the aggregator
adds N to the finding's count instead of 1, so "affects N pages", the score and
the platform's occurrence count reflect every page, not one. An entry whose
pages other entries of the same title may already count (a site-wide
restatement of per-page findings, two validators about the same pages, one
keyword of several) also sets `pagesOverlap`: the aggregator then keeps the
larger count, in whichever order the entries arrive. What page-count entries
added is recorded per finding (`siteReach`) and taken out before a resumed run
re-runs the site-wide checks, so `--proceed` does not count it twice. Phase 2
labels such a count "N pages" (`countLabel`).

**Redirect sources are not distinct pages.** When a requested URL redirects to a
_different_ same-site URL (an old path → new path), the crawler stores a stub under
the requested URL (`redirectOnly: true`, `finalUrl`, the 3xx status and the chain),
runs no analyzers on it, and queues the final URL to be crawled as its own page
(`crawler-engine.ts`). A trailing-slash twin (`/x` → `/x/`) is the same resource and
is still analysed under the requested URL with `hasRedirects`, so cross-page
validators (`duplicate-checker`, `content-similarity-analyzer`) keep skipping
`hasRedirects` pages. The redirect itself is surfaced by `processRedirects`. A
redirect that ends on another organisation's domain is stored the same way but its
target is not crawled or analysed: that page's cookies, consent tool and analytics
are not the audited site's.
The exception is a homepage that moved: before the crawl the origin's homepage is
loaded once (`lib/crawler/home-redirect.ts`), and when it ends on a 2xx HTML page of
another domain (not a login, parked-domain or bot-challenge host) that domain counts
as the site's own for both redirect rules, the run records `homeRedirect: { from, to }`
and reports "Homepage redirects to another domain" (LOW). `--proceed` keeps the first
answer (unless the scan guard below refuses it). The sitemap checks still compare with the configured origin, so sitemap URLs
on the new domain stay "Incorrect origin" and redirecting old URLs stay "3xx redirects
in sitemap"; the new finding explains why.
On the platform the move is followed only when it lands on the host the scan guard
checked (`AUDIT_GUARDED_HOST`); otherwise it is not followed, the new domain is not
treated as the site's own, and the run records `homeRedirectRefused: { to, guardedHost }`
instead of `homeRedirect`. This also holds on `--proceed`: a `homeRedirect` restored
from the checkpoint to a host other than `AUDIT_GUARDED_HOST` is dropped and
`homeRedirectRefused` is recorded instead.

**Redirect time is not page time.** TTFB, FCP and LCP count from navigation start,
so on a page reached through a redirect they include the redirect. The raw values are
kept (CSV, history, comparison, print numbers), and next to them `vitals.redirectTime`
and the page's own `ownTTFB` / `ownFCP` / `ownLCP`. The TTFB/FCP/LCP findings and the
Performance score use the own values (raw when a page has none, as in older
checkpoints). The redirect gets its own finding, "Redirects delay the page"
(`redirect-chain-analyzer.ts`): MEDIUM when the redirects take over 800 ms or cross
domains (apex and `www.` are one), HIGH when over 800 ms and cross-domain or 2+ hops.
A redirect whose time is not fully known (a hop without a timing, or a chain the
checkpoint cut to 10 entries) gets no time, never a partial sum, and is reported only
when it crosses domains, without a time. The LCP breakdown and the slowest-pages table show the Redirect part.

**Content checks only see real HTML pages.** Site-wide content validators in
`runSiteWideValidation` receive `contentPages`: status 200, not `redirectOnly`, not
`nonHtml` (an image/PDF linked from a post; also never queued — `isNonPageAsset`).
Link-graph and crawl-budget validators still get every page. "Some URLs are not
listed in sitemap" is reported after the crawl, for discovered 200 HTML pages only.

**Site-level facts are one entry.** Per-page findings that describe one site-level
fact (a missing response header, the PWA setup, cookies, the footer form, shared
bundles — `SITE_LEVEL_FINDINGS` in `lib/utils/error-aggregator.ts`) are collapsed by
`collapseSiteLevelFindings` when they hit at least half of the analysed pages: the
examples become one "Site-wide: N of M pages" line plus a sample page, `siteWide` is
set, and `count` keeps the affected-page number for scoring.
M is the analysed pages minus the defective ones (`siteLevelPageCount`).

**Defective pages leave the other findings.** Soft 404s and broken-pagination tails are
taken out of every finding except their own (`suppressExamplesByUrl`). A per-page example
naming one is removed. A site-wide example standing for several pages (its page count is
kept per example in `siteReach.pages`) loses only those pages: their list items go and its
count drops by them; it is removed only when no page is left. A finding left with no
examples is dropped. A soft 404 is not reported as "in sitemap but
noindex" or "missing from sitemap".

**Tier-twin findings (one metric, two severity bands) must not exist.** A
per-page analyzer measuring a single quantity must emit **one** message string
regardless of which threshold band the page falls in — the band it crossed goes
in the _detail_, never the title. Splitting into two tier-named titles (the old
`Large DOM size` warning-band finding vs `Excessive DOM size` failure-band
finding in `dom-complexity-analyzer.ts`) reads as two redundant findings for one
problem, because site-wide aggregation surfaces both bands' page populations at
once. For the same reason the message's severity must be **fixed**, not derived
per page from the band: `ErrorAggregator.addError` keys by message and keeps the
_first-seen_ severity, so a per-page-varying severity would make the finding's
severity depend on the non-deterministic crawl-completion order (a §6 violation).
Collapsed the same way (one message, fixed **MEDIUM** severity, band in the
detail): **URL length** — `URL is too long` (the `URL is longer than
recommended` warning-band twin was removed; `lib/utils.ts`); **HTML size** —
`Large HTML document` (the `HTML document exceeds 3MB` failure-band twin was
removed; `technical-seo-analyzer.ts`); **third-party payload** — `Large
third-party payload` (the `Excessive third-party payload` failure-band twin was
removed; `third-party-analyzer.ts`). When collapsing a twin, also re-key its
downstream identity maps — `fix-recommendations-extended.ts`, `seo-catalog.ts`,
`score-calculator.ts`, `nextjs-recommendations.ts` — and its
`lib/phase3/live-verifier.ts` matcher(s) + `lib/phase2/benchmarks.ts` regex onto
the surviving canonical, or the fix/benchmark/verification silently drops.

This is distinct from the deliberate _per-page vs site-wide_ twins above (e.g.
`Large web font payload` / `Excessive web font payload`), which describe
different scopes and are reconciled by `DEDUP_GROUPS` — not two bands of the same
per-page measurement.

**Form-action findings are unified.** A data-collection form that self-posts via
GET (empty/missing/`#`/`javascript:` action + GET method + a non-search data
field) emits one deterministic finding — `Form submits to itself via GET`
(`form-accessibility-analyzer.ts`, fixed MEDIUM) — instead of the LLM anomaly
pass free-forming per-form titles ("Contact form has empty action", "Sign Up
form uses GET", …). The anomaly prompt (`llm-anomaly.ts`) also pins the stable
`kind` slug `form-empty-action` for any such defect so per-page variants
consolidate. Empty-action forms that are search boxes or POST self-submits are
NOT flagged — those are valid HTML, and flagging them re-introduces false
positives.

## 6. Determinism contract

**Goal: the same crawl data produces a byte-identical report for everyone.**

Pages crawl concurrently, so the order findings are collected in — the insertion
order of `analysis.details` keys and of each finding's `examples` array — is
**not** deterministic. Three rules keep that non-determinism out of the report:

1. **Every output-affecting sort is a total order.** All comparators end in a
   stable string tiebreaker (`byImportance`, `byQuickWinImportance`, the
   quick-win effort sort, and `ScoreCalculator.identifyQuickWins`). Without it,
   JS's stable sort leaks the insertion order into tied findings.
2. **Example samples are sorted worst-first before slicing.** The "Affected
   pages" list and the quick-win `examples` are ordered by the metric each
   example embeds (request count, unused-code size, TBT, …) via
   `compareExamplesWorstFirst`, so the shown sample leads with the most severe
   pages rather than an alphabetical slice. The comparator's lexicographic
   tiebreak makes the order — and thus the shown sample — the same every run.
3. **Example _retention_ is worst-first and deterministic.**
   `ErrorAggregator.addError` keeps the **worst** examples (highest embedded
   metric, same comparator) once it hits `MAX_EXAMPLES_PER_ISSUE` (100), not the
   first-arriving or alphabetically-smallest ones — so even findings on >100
   pages retain the most severe sample (same memory bound). Metric-less bare-URL
   examples tie at `-Infinity` and fall back to the lexicographic tiebreak.

### What is _not_ deterministic (by nature)

- **Live performance metrics** (TTFB, LCP, CLS, …) depend on the network and
  machine running the crawl. The _findings and ranking_ derived from them are
  stable given the same measurements, but the raw numbers will differ.
- **Optional LLM passes** (the `--llm` flag: narrative, findings, repo, revalidation)
  are model-driven and not bit-reproducible. They are opt-in; the default
  template-driven report is deterministic. Results are disk-cached per audit so
  re-runs of the _same_ audit are stable.
- **The live `--verify` pass** (default; `lib/phase3/live-verifier.ts`) re-fetches
  each finding's first example from the _live_ site, so its verdicts reflect the
  site's current state at verification time, not the crawl-time snapshot — it is
  non-deterministic by design and timestamped in the report banner. It writes a
  SEPARATE `audit-report.verified.{md,pdf}` and never touches the deterministic
  main report. `SEO_AUDIT_VERIFY_OFFLINE=1` selects the legacy deterministic
  disk verifier instead.

Determinism is covered by tests in `tests/analyzers.test.ts`
(`buildReportMarkdown determinism`, `ErrorAggregator example retention
determinism`).

## 7. Score explanations

Every score the reports show is explained next to it, and the text is generated
from the same constants the calculator uses (`lib/scoring/scoring-rules.ts`
reads `SCORING.CATEGORY_WEIGHTS`, `OVERALL_MEAN_WEIGHT`,
`PERFORMANCE_METRIC_WEIGHTS`, `GRADE_BANDS` and `FIX_RECOVERY_RATIO`), so the
explanation cannot drift from the maths:

- HTML report: an expandable "How is this score calculated?" block
  (`#score-rules`) in the executive summary; historical-progress score cards,
  the score trend chart, category deltas and the per-page Security / Cache /
  A11y / Content columns link to it with an ⓘ. When `--sections` leaves the
  executive summary out, the block goes into the Crawl setup panel, and the
  "Skip to content" link points at the first section shown.
- Phase 2 report: the Methodology section carries a category/weight/method
  table and the overall blend.
- `generateComparison.ts` embeds the same block.

**Not measured is not a score.** A category with nothing measured has no score
(it is absent from `categoryScores`, never 0 or 100): Performance without lab
or real-user data, Accessibility and Security when no page carried their
results. It is left out of the overall blend and of every delta, and the HTML
report, CSV exports, history, comparisons and CLI show "not measured" (or
"n/a"). When no page loaded (every response an error, e.g. a firewall answering
403), there is no score at all: no category and no overall score. Agentic
browsing findings (their own Agentic score) and the opt-in visual (UI) findings
never count in the SEO or Technical score; `classifyIssue` routes them by their
`kind`, or by message for findings stored without one.

The "estimated score after fixes" uses the same blend as the overall score
(`blendOverallScore` in `lib/utils.ts`): each measured category recovers
`FIX_RECOVERY_RATIO` of its headroom to 100, then the mean/worst blend is
applied; a category with no score gets no credit. The executive summary's
"Pass Rate" card is the share of crawled pages that loaded without an
error, and "Total Issues" / severity cards count distinct kinds of issue, not
pages. With `--checks` (or a role preset), these counts and scores are
recalculated from the filtered findings.

`--no-score` removes every score and the rules text from both the HTML report
and the Phase 2 report. The CSV export is unaffected. Covered by
`tests/scoring-rules.test.ts`.

## 8. History and exports

- **One snapshot per run.** `HistoryManager.addAuditSnapshot` replaces the
  snapshot with the same `runTimestamp`, so a run restarted with `--proceed`
  after it saved its history does not add a second point to the trend.
- **Only runs with the same settings are compared.** Each snapshot stores the
  run settings that change what an audit finds (`lib/scoring/run-settings.ts`):
  `--perf`, `--passive`, `--profile=public`, `--visual`, the agentic checks
  and `--limit`. They are read from the run's results, and from
  `metadata.json.gz` for the report (`agentic` is written only when off,
  `limit` only when set). Settings follow the flags, not the site: a `--limit`
  the whole sitemap fits in counts as no limit, and the page cap is recorded
  but not compared (whether the default cap stops a crawl depends on the
  site's size); a comparison where the cap cut a crawl carries a note. A speed
  preset counts through what it sets (`quick` = `--limit=50`, `deep` =
  `--perf`); `--sections`, `--checks` and `--no-score` only filter the report
  and are not settings. When two snapshots differ, the comparison
  (`compareAudits`, `generateComparison.ts`, the HTML History section) says
  "Different settings (…)" and shows no score change, no deltas and no fixed /
  new issues. A snapshot saved before settings were recorded is still
  compared, with a note.
- **The previous audit** of a run (HTML History, the CLI's "vs Previous") is
  the latest earlier snapshot with the same settings
  (`HistoryManager.previousComparableAudit`), never the run's own snapshot;
  the trend keeps only the audits with the run's settings. A run resumed with
  `--proceed` keeps the checkpoint's `--passive`, `--profile=public` and
  `--limit` (passive and the public profile are never turned off); the site
  probes get these resolved values (`siteProbeRunSettings`), not the command
  line or `SEO_AUDIT_PROFILE`.
- **TTFB, FCP and LCP are scored on the page's own time** (redirect time taken
  out, §5). This is not a setting, so runs are still compared, but against a
  run from before this method a site with redirected pages can show a
  Performance gain that comes only from the new method.
- **Issue counts are page counts.** History snapshots, `issues_breakdown.csv`
  and the HTML report's CSV export and "minimum pages" filter use the
  finding's `count`, not the length of its example list (capped at 100).
  Snapshots saved before that (no `settings`) stored the capped length: a count
  of 100 there is a lower bound, so it gives no "Increased" line, no trend
  direction and no change figure unless the newer count is below 100.
- **CSV cells** follow one rule (`lib/utils/csv.ts`) in `generateCSV.ts` and in
  the HTML report's download buttons, which embed the same functions: a text
  starting with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading
  `'`, a cell with a comma, quote, line break or carriage return is quoted, and
  finding examples are written as text (tags dropped, entities decoded).
- **A missing value is not 0.** Performance averages, page sizes and the
  word-count chart read loaded HTML pages only (status 200, no redirect stub,
  no file) and leave out a page without the value. In two-site comparisons a
  category, metric or insight missing on either side gets no bar and no delta.
  The HTML report's two-site comparison, its summary CSV and the `--compare`
  comparison report (`lib/comparison/comparison-audit.ts`: scores, issue
  counts, per-page metrics; "fixed" = on the origin page only) all give the
  compare site minus the origin site, read as "origin → compare"; history
  comparisons give the newer audit minus the older.
- `summary.csv` labels the score "Overall score" and counts the whole sitemap
  (the per-sitemap totals, as the executive summary does), not the part
  `--limit` kept.
