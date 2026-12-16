/** The public site's address, for canonical URLs, sitemap, robots.txt and llms.txt. */
export const SITE_URL = (process.env.PUBLIC_SITE_URL ?? 'https://audit.focusreactive.com').replace(/\/$/, '');

export const SITE_NAME = 'Website Audit by FocusReactive';
export const SITE_TITLE = 'Free Website Audit: SEO, Performance, Accessibility & Security | FocusReactive';
export const SITE_DESCRIPTION =
  'Free website audit: checks up to 25 pages, or one page, for SEO, Core Web Vitals, accessibility, security and UX problems, with prioritised findings and examples. No account needed.';

/** What the scan checks: shown on the page and in llms.txt. */
export const CHECK_GROUPS: { title: string; text: string }[] = [
  { title: 'SEO', text: 'Titles, descriptions, headings, canonical and hreflang tags, robots.txt, sitemaps, structured data and broken links.' },
  { title: 'Performance', text: 'Core Web Vitals (LCP, CLS, INP) from real-user Chrome data where Google has it (quick scan), page weight, images, caching and render-blocking resources.' },
  { title: 'Accessibility', text: 'WCAG checks with axe-core on sample pages, plus our own checks: missing names and labels, contrast, alt text and heading order.' },
  { title: 'Security', text: 'HTTPS, security headers, outdated JavaScript libraries with known vulnerabilities, and email DNS records.' },
  { title: 'AI search readiness', text: 'llms.txt, AI crawler rules in robots.txt, content structure and whether pages can be used by AI agents.' },
  { title: 'UX and analytics', text: 'Analytics tags that fail to send and, in a quick scan, broken images, unrendered template text and controls that do nothing.' },
];

export const FAQ: { q: string; a: string }[] = [
  { q: 'Is the website audit free?', a: 'Yes. The scan is free and needs no account or email address.' },
  { q: 'How many pages does it check?', a: 'A quick scan checks up to 25 pages of the site. You can also audit one page on its own.' },
  { q: 'How long does a scan take?', a: 'It depends on the site, often several minutes. The page shows progress, and the report opens on the scan page when it is ready.' },
  { q: 'Does the scan change anything on my site?', a: 'No. It only reads pages the site publishes, the way a visitor or a search engine does. It does not log in, submit forms or probe for hidden files.' },
  { q: 'Can I get a full audit of a large site?', a: 'Yes. FocusReactive runs full audits of whole sites, with live verification of each finding and a prioritised fix plan. Contact us at focusreactive.com.' },
];
