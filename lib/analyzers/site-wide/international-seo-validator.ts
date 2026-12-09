import { SEVERITY } from '../../constants';
import { formatUrlList, calcPercent, incrementCounter, escapeHtml } from '../../utils';
import type { Issue, PageInfo } from '../../types';
import { pageStatus } from '../../utils/page-status';
import { pageKey } from './crawl-graph-checks';

/**
 * Site-wide International SEO Validator
 * Checks international SEO and hreflang consistency across all pages.
 */
/**
 * Primary languages declared in `<html lang>` by pages that loaded (200), each on at least two
 * pages so one stray page in another language does not make a site multilanguage.
 */
export function declaredLanguages(allPages: Record<string, PageInfo>): string[] {
  const counts = new Map<string, number>();
  for (const page of Object.values(allPages)) {
    if (pageStatus(page) !== 200) continue;
    const lang = String(page.internationalSEO?.langAttribute ?? '')
      .trim()
      .toLowerCase()
      .split(/[-_]/)[0];
    if (/^[a-z]{2,3}$/.test(lang)) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= 2).map(([lang]) => lang);
}

class InternationalSEOValidator {
  /**
   * Validate international SEO consistency across all pages.
   *
   * @param {Object} allPages - Object containing all page data { url: pageData }
   * @param {boolean} isMultiLang - Whether the site is multilanguage
   * @returns {Object} { issues: [], warnings: [], stats: {} }
   */
  static validateInternationalSEOConsistency(allPages: Record<string, PageInfo>, isMultiLang: boolean) {
    // No hreflang anywhere means hreflang-based detection says "one language". Pages that declare
    // two languages in <html lang> are still a multilanguage site, and the missing hreflang is the
    // finding (Report 7b), not a reason to skip.
    if (!isMultiLang && declaredLanguages(allPages).length >= 2) {
      console.log('\nPages declare several languages in <html lang> without hreflang; checking international SEO');
      isMultiLang = true;
    }
    if (!isMultiLang) {
      console.log('\nSite is not multilanguage, skipping international SEO analysis');
      return { issues: [], warnings: [], stats: {} };
    }

    console.log('\nChecking international SEO consistency across pages...');

    const stats = {
      languages: new Map<string, { count: number; pages: string[] }>(),
      urlStructures: new Map<string, number>(),
      missingLangAttribute: [] as string[],
      inconsistentCharset: [] as { url: string; charset: string }[],
      missingXDefault: 0,
      missingSelfReferential: [] as string[],
      noLanguageSwitcher: [] as string[],
      contentLengthByLang: new Map<string, number>(),
      pagesWithHreflang: 0,
      pagesWithoutHreflang: 0,
    };

    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    // Analyze each page
    for (const url in allPages) {
      const page = allPages[url];

      if (!page.internationalSEO) continue;

      const intl = page.internationalSEO;

      // Track languages
      if (intl.language) {
        if (!stats.languages.has(intl.language)) {
          stats.languages.set(intl.language, { count: 0, pages: [] });
        }
        const langStats = stats.languages.get(intl.language)!;
        langStats!.count++;
        langStats!.pages.push(url);

        // Track content length per language
        const contentLength = page.contentQuality?.textLength ?? 0;
        const currentLength = stats.contentLengthByLang.get(intl.language) ?? 0;
        stats.contentLengthByLang.set(intl.language, currentLength + contentLength);
      }

      // Track URL structures
      if (intl.urlStructure) {
        incrementCounter(stats.urlStructures, intl.urlStructure);
      }

      // Track missing lang attribute
      if (!intl.hasLangAttribute) {
        stats.missingLangAttribute.push(url);
      }

      // Track charset issues
      if (intl.charset && intl.charset.toLowerCase() !== 'utf-8') {
        stats.inconsistentCharset.push({ url, charset: intl.charset });
      }

      // Track hreflang implementation
      if (intl.hasHreflang) {
        stats.pagesWithHreflang++;

        if (!intl.hasXDefault) {
          stats.missingXDefault++;
        }

        if (!intl.hasSelfReferential) {
          stats.missingSelfReferential.push(url);
        }
      } else if (isMultiLang) {
        stats.pagesWithoutHreflang++;
      }

      // Track language switcher
      if (intl.hasHreflang && intl.warnings.includes('No visible language switcher found (user experience issue)')) {
        stats.noLanguageSwitcher.push(url);
      }
    }

    const totalPages = Object.keys(allPages).length;

    console.log(`Languages found: ${Array.from(stats.languages.keys()).join(', ')}`);
    console.log(`Pages with hreflang: ${stats.pagesWithHreflang}/${totalPages}`);

    // Report 1: Missing lang attribute
    if (stats.missingLangAttribute.length > 0) {
      const urlList = formatUrlList(stats.missingLangAttribute, 10);
      const moreCount =
        stats.missingLangAttribute.length > 10 ? ` (showing 10 of ${stats.missingLangAttribute.length})` : '';

      issues.push({
        message: `Pages missing HTML lang attribute`,
        detail: `${stats.missingLangAttribute.length} page(s) are missing the lang attribute on the <html> tag${moreCount}:<ul>${urlList}</ul>`,
        severity: SEVERITY.HIGH,
        pages: stats.missingLangAttribute.length,
      });
    }

    // Report 2: Mixed URL structures
    if (stats.urlStructures.size > 1) {
      const structureList = Array.from(stats.urlStructures.entries())
        .map(([type, count]) => `<li>${type}: ${count} pages</li>`)
        .join('');

      issues.push({
        message: `Inconsistent international URL structure`,
        detail: `Multiple URL structures detected for international content. Stick to one approach (subdirectory, subdomain, or ccTLD):<ul>${structureList}</ul>`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Report 3: Missing x-default
    if (stats.missingXDefault > stats.pagesWithHreflang * 0.5 && stats.pagesWithHreflang > 0) {
      issues.push({
        message: `Many pages missing x-default hreflang`,
        detail: `${stats.missingXDefault} page(s) with hreflang are missing the x-default tag. This should point to a default/fallback version for unmatched languages.`,
        severity: SEVERITY.MEDIUM,
        pages: stats.missingXDefault,
      });
    }

    // Report 4: Missing self-referential hreflang
    if (stats.missingSelfReferential.length > 10) {
      const urlList = formatUrlList(stats.missingSelfReferential, 5);

      issues.push({
        message: `Pages missing self-referential hreflang`,
        detail: `${stats.missingSelfReferential.length} page(s) don't include self-referential hreflang tags (each page should reference itself):<ul>${urlList}</ul>`,
        severity: SEVERITY.MEDIUM,
        pages: stats.missingSelfReferential.length,
      });
    }

    // Report 5: Non-UTF-8 charset
    if (stats.inconsistentCharset.length > 0) {
      const charsetList = stats.inconsistentCharset
        .slice(0, 5)
        .map(
          (item) =>
            `<li><a href="${escapeHtml(item.url)}">${escapeHtml(item.url)}</a> (${escapeHtml(item.charset)})</li>`,
        )
        .join('');

      issues.push({
        message: `Pages using non-UTF-8 charset`,
        detail: `${stats.inconsistentCharset.length} page(s) use non-UTF-8 charset. UTF-8 is recommended for international sites:<ul>${charsetList}</ul>`,
        severity: SEVERITY.MEDIUM,
        pages: stats.inconsistentCharset.length,
      });
    }

    // Report 6: Content parity (check if languages have similar content amounts)
    if (stats.languages.size > 1) {
      const avgLengths = new Map();
      for (const [lang, data] of stats.languages) {
        const totalLength = stats.contentLengthByLang.get(lang) ?? 0;
        avgLengths.set(lang, Math.round(totalLength / data.count));
      }

      // Find language with most content
      const lengths = Array.from(avgLengths.values());
      const maxLength = Math.max(...lengths);
      const minLength = Math.min(...lengths);

      // If there's a >50% difference, warn about content parity
      if (maxLength > 0 && minLength / maxLength < 0.5) {
        const lengthList = Array.from(avgLengths.entries())
          .map(([lang, len]) => `<li>${lang}: ${len} chars average per page</li>`)
          .join('');

        issues.push({
          message: `Significant content length disparity across languages`,
          detail: `Some language versions have significantly less content than others. This may indicate incomplete translations or thin content:<ul>${lengthList}</ul>`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }

    // Report 7: Pages without hreflang on multilanguage site
    if (stats.pagesWithoutHreflang > 0 && stats.pagesWithHreflang > 0) {
      const percentWithout = calcPercent(stats.pagesWithoutHreflang, totalPages);

      if (percentWithout > 20) {
        issues.push({
          message: `Many pages missing hreflang on multilanguage site`,
          detail: `${stats.pagesWithoutHreflang} page(s) (${percentWithout}%) don't have hreflang tags, but the site is multilanguage. Add hreflang to all language versions.`,
          severity: SEVERITY.HIGH,
          pages: stats.pagesWithoutHreflang,
        });
      }
    }

    // Report 7b: Site has several languages but no page declares hreflang at all
    // (Report 7 only fires when SOME pages have it).
    if (stats.pagesWithHreflang === 0 && totalPages > 0) {
      issues.push({
        message: `Multilanguage site has no hreflang`,
        detail: `The site links to more than one language version (language switcher or localized URLs), but none of the ${totalPages} crawled page(s) declares hreflang. Search engines cannot match each page to its translation, so the wrong language can rank in each market.`,
        severity: SEVERITY.HIGH,
        pages: totalPages,
      });
    }

    // Report 8: Missing language switcher
    if (stats.noLanguageSwitcher.length > stats.pagesWithHreflang * 0.3) {
      warnings.push({
        message: `Many pages missing language switcher`,
        detail: `${stats.noLanguageSwitcher.length} page(s) have hreflang but no visible language switcher. This impacts user experience.`,
        severity: SEVERITY.LOW,
        pages: stats.noLanguageSwitcher.length,
      });
    }

    console.log(`Content parity check: ${stats.languages.size} languages analyzed`);
    console.log(`URL structures: ${Array.from(stats.urlStructures.keys()).join(', ')}`);

    return {
      issues,
      warnings,
      stats: {
        languageCount: stats.languages.size,
        languages: Array.from(stats.languages.entries()).map(([lang, data]) => ({
          language: lang,
          pageCount: data.count,
          avgContentLength: Math.round((stats.contentLengthByLang.get(lang) ?? 0) / data.count),
        })),
        urlStructures: Array.from(stats.urlStructures.entries()).map(([type, count]) => ({ type, count })),
        hreflangCoverage: calcPercent(stats.pagesWithHreflang, totalPages),
        pagesWithHreflang: stats.pagesWithHreflang,
        pagesWithoutHreflang: stats.pagesWithoutHreflang,
      },
    };
  }

  /**
   * Validate hreflang consistency across all pages.
   *
   * @param {Object} allPages - Object containing all page data { url: pageData }
   * @param {boolean} isMultiLang - Whether the site is multilanguage
   * @returns {Object} { issues: [], warnings: [], stats: {} }
   */
  static validateHreflangConsistency(allPages: Record<string, PageInfo>, isMultiLang: boolean) {
    // Only run this check if the site is multilanguage
    if (!isMultiLang) {
      return { issues: [], warnings: [], stats: {} };
    }

    console.log('\nChecking hreflang consistency across pages...');

    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    // Pre-pass: detect alternate hrefs that aren't fully qualified URLs.
    // Google's rule: alternate URLs must include the transport method
    // (https://example.com/foo — not //example.com/foo or /foo).
    const malformed: Array<{ pageUrl: string; href: string; hreflang: string }> = [];
    for (const pageUrl in allPages) {
      const page = allPages[pageUrl];
      if (!page.alternates) continue;
      for (const alt of page.alternates) {
        if (!alt.href) continue;
        const href = alt.href.trim();
        if (!href) continue;
        // Protocol-relative (starts with //) or path-only (starts with /) → not fully qualified.
        if (href.startsWith('//') || href.startsWith('/')) {
          malformed.push({ pageUrl, href, hreflang: alt.hreflang });
          continue;
        }
        // Anything else: try parsing as absolute URL. If it parses with an http(s) protocol, it's fine.
        try {
          const parsed = new URL(href);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            malformed.push({ pageUrl, href, hreflang: alt.hreflang });
          }
        } catch {
          malformed.push({ pageUrl, href, hreflang: alt.hreflang });
        }
      }
    }

    if (malformed.length > 0) {
      const examples = malformed
        .slice(0, 5)
        .map(
          (m) =>
            `<li><a href="${escapeHtml(m.pageUrl)}">${escapeHtml(m.pageUrl)}</a> → hreflang="${escapeHtml(m.hreflang)}" href="${escapeHtml(m.href)}"</li>`,
        )
        .join('');
      const moreCount = malformed.length > 5 ? ` (showing 5 of ${malformed.length})` : '';
      issues.push({
        message: `Hreflang alternate URLs are not fully qualified`,
        detail: `${malformed.length} alternate href(s) are relative or protocol-relative. Google requires fully-qualified URLs including http(s):${moreCount}<ul>${examples}</ul>`,
        severity: SEVERITY.HIGH,
      });
    }

    // Build language groups
    // A language group is a set of pages that should all reference each other
    // We identify groups by collecting all URLs mentioned in alternates + the page itself.
    // URLs are compared as page keys (no hash, host in lower case, no trailing
    // slash), and a page stands for its canonical: alternates name canonical
    // URLs, so a crawled `/blog?page=2` whose canonical is `/blog` is `/blog`.
    const keyOf = (href: string, base?: string): string => pageKey(href, base) ?? href;
    const identityOf = (url: string, page: PageInfo): string =>
      page.canonical ? keyOf(page.canonical, page.url || url) : keyOf(page.url || url);
    const pageByKey = new Map<string, PageInfo>();
    for (const [url, page] of Object.entries(allPages)) {
      const own = keyOf(page.url || url);
      if (!pageByKey.has(own)) pageByKey.set(own, page);
    }
    for (const [url, page] of Object.entries(allPages)) {
      const identity = identityOf(url, page);
      if (!pageByKey.has(identity)) pageByKey.set(identity, page);
    }
    const langOf = (hreflang: string | undefined): string => (hreflang ?? '').trim().toLowerCase();

    const processedUrls = new Set<string>();
    const languageGroups: Array<{ rootUrl: string; group: Map<string, { key: string; href: string }> }> = [];

    for (const url in allPages) {
      const page = allPages[url];
      const identity = identityOf(url, page);
      const ownKey = keyOf(page.url || url);

      // Skip if already processed or no alternates
      if (processedUrls.has(identity) || !page.alternates || page.alternates.length === 0) {
        continue;
      }

      // Build a group from this page
      const group = new Map<string, { key: string; href: string }>(); // hreflang -> URL

      // Add the current page (determine its language from canonical or self-reference)
      let currentPageLang = '';

      // Try to find the current page's language from its alternates
      let selfAlt: { key: string; href: string } | null = null;
      for (const alt of page.alternates) {
        const altKey = keyOf(alt.href, page.url || url);
        if (altKey === identity || altKey === ownKey) {
          currentPageLang = langOf(alt.hreflang);
          selfAlt = { key: altKey, href: alt.href };
          break;
        }
      }

      // If we found the current page's language, add it to the group under the URL its
      // self-reference names (its canonical or its own address: both are this page).
      if (currentPageLang && currentPageLang !== 'x-default' && selfAlt) {
        group.set(currentPageLang, selfAlt);
      }
      const isSelf = (key: string) => key === identity || key === ownKey;

      // Add all alternates to the group
      for (const alt of page.alternates) {
        const lang = langOf(alt.hreflang);
        if (!lang || lang === 'x-default') continue;
        const altKey = keyOf(alt.href, page.url || url);
        const existing = group.get(lang);
        // Check for duplicate hreflang in this page's alternates
        if (existing && existing.key !== altKey && !(isSelf(existing.key) && isSelf(altKey))) {
          issues.push({
            message: `Multiple pages linked for the same hreflang on a single page`,
            detail: `Page <a href="${escapeHtml(url)}">${escapeHtml(url)}</a> links to multiple URLs for hreflang="${escapeHtml(alt.hreflang)}": <a href="${escapeHtml(existing.href)}">${escapeHtml(existing.href)}</a> and <a href="${escapeHtml(alt.href)}">${escapeHtml(alt.href)}</a>`,
            severity: SEVERITY.HIGH,
          });
        }
        group.set(lang, { key: altKey, href: alt.href });
      }

      // Mark all URLs in this group as processed
      processedUrls.add(identity);
      for (const [, member] of group) {
        processedUrls.add(member.key);
      }

      // Store the group for bidirectional check
      if (group.size > 0) {
        languageGroups.push({ rootUrl: url, group });
      }
    }

    console.log(`Found ${languageGroups.length} language groups`);

    // Check 1: Within each language group, check for duplicate hreflang assignments
    // (e.g., two different URLs in the same group both pointing to the same hreflang)
    let duplicateLangCount = 0;

    for (const { group } of languageGroups) {
      // Within this group, check if any hreflang is assigned to multiple different URLs: what
      // each crawled member page claims for each language of the group. (The group map holds
      // one URL per language, so the claims are read from the members' own alternates.) A
      // URL is compared as the page it is (its canonical when crawled), so a page named by
      // its own URL on one page and by its canonical on another is one URL.
      const asPage = (key: string): string => {
        const page = pageByKey.get(key);
        return page ? identityOf(page.url || key, page) : key;
      };
      const langToUrls = new Map<string, Map<string, string>>();
      for (const [, member] of group) {
        const page = pageByKey.get(member.key);
        if (!page?.alternates) continue;
        const base = page.url || member.href;
        for (const alt of page.alternates) {
          const lang = langOf(alt.hreflang);
          if (!lang || lang === 'x-default' || !group.has(lang)) continue;
          if (!langToUrls.has(lang)) langToUrls.set(lang, new Map());
          const urls = langToUrls.get(lang)!;
          const key = asPage(keyOf(alt.href, base));
          if (!urls.has(key)) urls.set(key, alt.href);
        }
      }

      for (const [lang, members] of langToUrls) {
        if (members.size > 1) {
          duplicateLangCount++;
          const uniqueUrls = [...members.values()];
          const urlList = formatUrlList(uniqueUrls);
          issues.push({
            message: `Duplicate hreflang assignment within language group`,
            detail: `${uniqueUrls.length} different URLs claim hreflang="${lang}" in the same language group:<ul>${urlList}</ul>`,
            severity: SEVERITY.HIGH,
          });
        }
      }
    }

    // Check 2: Incomplete bidirectional hreflang links
    let incompleteLinkCount = 0;

    for (const { group } of languageGroups) {
      // For each URL in the group, check if it has links to all other URLs
      for (const [lang, member] of group) {
        const page = pageByKey.get(member.key);

        if (!page) {
          // Page might not have been crawled
          continue;
        }

        // Build set of URLs this page links to
        const base = page.url || member.href;
        const linkedUrls = new Set<string>();
        if (page.alternates) {
          for (const alt of page.alternates) {
            const altLang = langOf(alt.hreflang);
            if (altLang && altLang !== 'x-default') {
              linkedUrls.add(keyOf(alt.href, base));
            }
          }
        }

        // Add self-reference if present
        linkedUrls.add(member.key);
        if (page.url) linkedUrls.add(keyOf(page.url));
        if (page.canonical) {
          linkedUrls.add(keyOf(page.canonical, base));
        }

        // Check for missing links
        const missingUrls: string[] = [];
        const missingLangs: string[] = [];

        for (const [expectedLang, expected] of group) {
          if (expected.key !== member.key && !linkedUrls.has(expected.key)) {
            missingUrls.push(expected.href);
            missingLangs.push(expectedLang);
          }
        }

        if (missingUrls.length > 0) {
          incompleteLinkCount++;
          const missingList = missingUrls
            .map(
              (url, i) =>
                `<li><a href="${escapeHtml(url)}">${escapeHtml(url)}</a> (${escapeHtml(missingLangs[i])})</li>`,
            )
            .join('');

          issues.push({
            message: `Incomplete bidirectional hreflang links`,
            detail: `Page <a href="${escapeHtml(member.href)}">${escapeHtml(member.href)}</a> (${escapeHtml(lang)}) is missing hreflang links to ${missingUrls.length} page(s) in its language group:<ul>${missingList}</ul>`,
            severity: SEVERITY.HIGH,
          });
        }
      }
    }

    if (duplicateLangCount > 0) {
      console.log(`Found ${duplicateLangCount} cases of duplicate language claims`);
    }
    if (incompleteLinkCount > 0) {
      console.log(`Found ${incompleteLinkCount} pages with incomplete bidirectional hreflang links`);
    }
    if (duplicateLangCount === 0 && incompleteLinkCount === 0) {
      console.log('Hreflang structure is consistent');
    }

    return {
      issues,
      warnings,
      stats: {
        languageGroups: languageGroups.length,
        duplicateLangCount,
        incompleteLinkCount,
      },
    };
  }
}

export { InternationalSEOValidator };
