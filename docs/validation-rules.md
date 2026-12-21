# Validation Rules

Per-check severities and what is never a finding, moved out of CLAUDE.md so they load only when needed. Read the check's section before changing it.

## Critical Issues

- Missing or empty title
- Missing or empty meta description
- Missing canonical URL
- Missing alternate links (multi-language sites)
- Pages not in sitemap
- Canonical URL mismatch
- HTTP errors (404, 500)

## Performance Thresholds

- TTFB > 800ms
- LCP > 2500ms
- CLS > 0.1
- FCP > 1800ms
- INP > 200ms
- Page size > 6MB
- Requests > 20

TTFB, FCP and LCP are judged on the page's own time: on a redirected page the redirect time (`vitals.redirectTime`, `computeRedirectTiming` in `lib/crawler/vitals-collector.ts`) is taken out and reported as its own finding ("Redirects delay the page"); the raw values are kept. See `docs/report-rules.md` §5.

## Content Quality Thresholds

- Title: 30-60 characters optimal
- Description: 120-160 characters
- Minimum content: 300 words (recommended: 600)
- Text-to-HTML ratio: 25% minimum
- Keyword density: 3% maximum

## Content Issues

- Duplicate titles/descriptions
- Multiple h1 tags
- Excessive h2 tags (>10)
- Skipped heading levels
- Links without text
- Images without alt text

## robots.txt: blocked CSS/JS

- "CSS/JS files may be blocked" (HIGH) is decided after the crawl from the files the pages themselves (not iframes) loaded from the exact host whose robots.txt was read (robots.txt applies only to its own host, so `www.` and the apex are judged separately; a host whose robots.txt redirects to the other is judged by that file), matched against Googlebot's rules: the render-blocking scripts and stylesheets of every page, and on a page whose main content is built by JavaScript (title, H1 or most of the text missing from the served HTML, as the JavaScript-rendering check finds) its other own scripts too (an async or deferred app bundle). On a server-rendered page a blocked script that does not hold up the first render (an async tracker, a checkout preload) is not reported, nor is a Disallow on a URL no page loads. Pages crawled before these files were recorded (older checkpoints) are not judged

## Sitemap Issues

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

## Pagination / Crawl-Budget Issues

- **Broken / infinite pagination** — a "next" link that keeps advancing past the real last page into empty, duplicate, or soft-404 listings (HTTP 200, no real content). Wastes crawl budget. Detected two ways:
  - _Post-crawl (`broken-pagination-analyzer.ts`)_ — groups crawled pages by series key (`/page/{N}`, `?page=N`, …), finds a contiguous broken tail (soft-404 OR thin + near-duplicate), and reports a HIGH finding. Corroborated by `truncatedPaginationSeries` (series that hit the discovery cap).
  - _Active probe (`pagination-analyzer.ts`)_ — for JS-driven "next" controls with no static href, opens an isolated page and clicks "next" up to a bounded number of times; flags when the control stays enabled while content stops changing or empties out. Budget-capped per audit (`BROKEN_PAGINATION_MAX_PROBES`).

## International / Hreflang Issues

- Hreflang alternates that are not fully-qualified URLs (relative or protocol-relative)
- Self-referential hreflang missing
- Bidirectional hreflang reciprocity violations
- Duplicate hreflang assignments within a language group
- A site whose pages declare two or more languages in `<html lang>` counts as multilanguage even with no hreflang, so missing hreflang is reported

## Visual Issues

- Broken images detected (HIGH); failed image or media requests (MEDIUM)
- Images / CSS background images upscaled beyond natural resolution (LOW/MEDIUM)
- Unrendered template tokens in page text (HIGH); raw HTML or JSX code shown as page text (HIGH); placeholder text (lorem ipsum) (MEDIUM)
- Broken images: an `<img src="">` is named as an empty src (not the page URL); images with no box (0 px wide or tall) are not reported; an image is reported only when its crawl request got 404/410 or a second request fails with a non-blocked error or answers 2xx with first bytes that are not an image (empty, text, JSON; unknown bytes served as image/video/audio are not judged; only the first 64 bytes are read) (a blocked, rate-limited or aborted request, or one that loads on retry, is not a broken image, and one that loads on retry is not a failed request either; at most 10 re-requests per page). A tag named in a sentence ("Render `<Tag a="b" />` in …", quoted, or called a tag) is not raw code
- Garbled characters (mojibake) in page text (MEDIUM); text clipped by its container (LOW)
- Text overlaps other text (MEDIUM); image stretched out of proportion (MEDIUM); page scrolls sideways on desktop (MEDIUM)
- In-page link points to a missing section, duplicate entries in a list, large empty area on page (LOW)
- Menu button does not open a menu (HIGH); JavaScript error when a control is clicked (HIGH); site search does not work (HIGH); control does not respond to a click (MEDIUM)

## Site Text Files

- security.txt: missing (LOW); no `Contact` (MEDIUM); `Expires` missing, unparseable or past (MEDIUM); `Expires` more than a year ahead (LOW); not `text/plain` (LOW); only at legacy `/security.txt` (LOW). PGP cleartext-signed files are unwrapped (signature not verified)
- ads.txt / app-ads.txt: invalid record lines (LOW); missing ads.txt (MEDIUM) only when a crawled page has a detected ad network (decided post-crawl; refetched on resume from an older checkpoint)
- An HTML / soft-404 response or a redirect to another host (apex ↔ `www.` counts as same host) counts as a missing file; network errors, 5xx answers and a refused (401/403/429) or bot-challenged request give no finding; the Domain & Exposure table shows such a file as "Not checked" ("Not checked (blocked)" for a refusal or challenge; ads.txt / app-ads.txt only when a crawled page has a detected ad network). These rows never make the scan partial: only a site probe in `REFUSABLE_PROBE_IDS` that marked itself `blocked` does (`countRefusedProbes`, `lib/model/scan-quality.ts`). When `/.well-known/security.txt` is not readable the legacy `/security.txt` is still tried. Fetched with a browser user agent, redirects checked hop by hop

## Domain & Exposure Issues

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

## Favicon / Manifest Issues

Site-wide, fetched once per audit (`favicon-manifest-validator.ts`); timeouts, network errors, SSRF-blocked or `data:` URLs and requests the site refused (401/403/429/999 or a bot challenge) give no finding. On resume from an older checkpoint (pages without captured head links) icon/manifest links are read from the homepage; if it cannot be read, no "Favicon missing" is reported.

- Favicon missing — no `<link rel="icon">` and `/favicon.ico` returns non-2xx or an HTML page (MEDIUM)
- Favicon returns error status / is not an image (MEDIUM); favicon smaller than 48px (LOW)
- Web manifest failed to load, invalid manifest JSON, manifest icon returns 404 (MEDIUM)

## Link Checks

- Outbound/external links are checked with a browser user agent: HEAD, confirmed with GET on any error, redirects followed (`lib/utils/link-status.ts`). Only 404/410 and persistent 5xx are broken; 401/403/405/429/999 etc. are "blocked" (bot protection), kept in `blocked`, never reported as broken
- A link's accessible name is its text, then `aria-label`, then a contained image's `alt`
- Internal links point to a missing page (HIGH): a crawled page answering 404/410 that working pages link to, grouped by path
- Open-redirect checks only same-site links (third-party share intents are ignored)

## Privacy Issues

- Tracking cookies without consent banner (HIGH; decided from tracking cookies measured on each page and the banner seen there; a banner shown only in some regions may not be seen from the scan's location)
- Third-party cookies without consent (strictly necessary CDN / load-balancer cookies such as `__cf_bm` and `AWSALB` are not counted)
- Cookies with lifespan >365 days

## Image / Performance Issues

- Oversized images (raw size or natural-vs-display ratio)
- srcset candidate over-fetch (browser picked >1.5× display target)
- srcset under-resolution (browser picked <0.8× display target)
- w-descriptor srcset without `sizes` attribute
- Legacy font formats mixed with woff2 (≥25%)
- High percentage of unused CSS (with critical-CSS extraction hint)
