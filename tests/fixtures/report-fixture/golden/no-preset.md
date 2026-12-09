# Website Technical Audit

**Audit type:** Full audit

## fixture.example

**Generated:** 2026-01-01  
**Pages:** 5 pages loaded (sitemap listed 5)  

## Purpose of the Audit

The primary purpose of this audit is to identify areas for improvement in the technical, SEO, performance, accessibility, and UX aspects of the website. It examines elements that impact user experience and search engine rankings, and proposes actionable recommendations to enhance the site's efficiency, compliance, and overall effectiveness.

## Scope of the Audit

To evaluate effectiveness from the perspective of both users and search engines, this audit covers:

- Performance (Core Web Vitals, asset optimization, caching, fonts, render-blocking resources)
- SEO (metadata, headings, structured data, sitemap, hreflang, internal links, status codes)
- GDPR & Privacy (consent banner, third-party trackers, cookie lifespan)
- Accessibility (axe-core findings + semantic heuristics)
- UX / UI (responsive layout, forms, navigation)
- Common technical issues (security headers, console errors, broken links)

## Methodology

The audit combines a deterministic crawl (Playwright on Chromium) with on-page analyzers and external signals (CrUX / PageSpeed Insights). All findings cited below are anchored in the crawl artifacts collected for this run.

Each category section header shows the current 0–100 score. The SEO header also shows the score we would expect once every issue in that section that counts toward it is fixed (`current → projected`), and each finding that counts toward the SEO or Technical score shows the points fixing it is worth (`+N pts`). Both are worked out with the scoring formula below, leaving those findings out. Issues compound, so fixing several is worth more than the sum of their points. Performance, Accessibility and Security are averages of measurements taken on each page (Core Web Vitals, accessibility scans, security headers); fixing one finding has no exact point value there, so those findings show none.

**How the scores are calculated.** Overall = 55% × weighted category mean + 45% × worst category score, so one failing category can't be averaged away. Categories without a score are left out; when no page loaded (every response an error) there is no score at all.

| Category | Weight | How it is scored |
|---|---|---|
| SEO | 30% | Each Error-tier SEO issue lowers the score by half its reach, and issues compound: 100 × Π (1 − 0.5 × share of crawled pages it affects). One issue on every page gives 50; on 1 page in 25, 98. Crawled pages are the pages the crawl loaded, including those that returned an error; redirects and non-HTML files (images, PDFs) are not counted. An issue reported with a count reaches that many pages; one reported for the site as a whole (no pages, no count) counts as every page. Warnings and notices are reported but not scored, and neither are agentic browsing and visual (UI) findings. |
| Performance | 25% | Per page, each Core Web Vital is scored 0–100 on a Lighthouse log-normal curve (top-decile value → 90, median → 50) and the metrics are blended by weight: LCP 25%, TBT 30%, CLS 25%, FCP 10%, TTFB 10%. The category is the mean across pages; without lab metrics it uses real-user (CrUX) p75 values; with neither it has no score and is left out of the overall. |
| Technical | 20% | Like SEO: 100 × Π (1 − 0.5 × share of crawled pages it affects) over Error-tier technical issues. |
| Accessibility | 15% | Mean of the per-page accessibility scores (axe-style deductions per violation; 100 − 10 per violation when only a count is known). With no page measured it has no score and is left out of the overall. |
| Security | 10% | Mean of the per-page security scores (Mozilla Observatory-style deductions for missing headers, HTTPS, cookie flags). With no page measured it has no score and is left out of the overall. |
| Agentic Browsing | 0% | Shown beside the other categories but not part of the overall score. 80% × mean share of passed page checks (accessible names, unlabeled click targets, form labels, hover-only content) over pages that ran them + 20% × llms.txt (valid 100, invalid 50, missing 0). Absent when the agentic checks did not run (--no-agentic). |

Grades: A+ 95–100 · A 90–94 · B 80–89 · C 70–79 · D 60–69 · F 0–59.

**This run:**

- **Pages:** 5 pages loaded
- **Sitemap entries:** 5
- **Representative-page evidence:** not captured for this run

## Summary and Recommendations

### Top Priority Issues

1. <span class="sev-critical">CRITICAL</span> — Missing meta description *(2 pages)*
2. <span class="sev-high">HIGH</span> — Multiple H1 tags *(1 page)*
3. <span class="sev-medium">MEDIUM</span> — Title too long *(3 pages)*

---

## SEO Audit

**Analysis.** No significant issues in this section — only 3 minor or informational notes, listed below.

**Minor & informational**

- Missing meta description *(2 pages)*
- Multiple H1 tags
- Title too long *(3 pages)*

## Performance Audit

**Analysis.** No significant issues in this section — only 1 minor or informational note, listed below.

**Minor & informational**

- Images without alt text *(4 pages)*
