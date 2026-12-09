/**
 * Soft 404 Analyzer
 * Detects pages that return HTTP 200 but display "not found" content
 */

import { SEVERITY } from '../../constants';
import { hasRobotsDirective, shortenUrl } from '../../utils';
import type { ChromePage, ParsedPage, Issue, PageInfo } from '../../types';

/** Pages at least this long are real content; only their opening text is scanned for "not found". */
const SOFT404_FULL_PAGE_WORDS = 300;
const SOFT404_LEAD_CHARS = 400;

/** A class or id token that names a 404 / not-found block (`error-404`, `page-not-found`, `notfound`). */
export const ERROR_TOKEN =
  /^(?:(?:error|page|http|e)[-_]?404(?:[-_](?:page|content|container|wrapper|message))?|404(?:[-_](?:page|error|content|container|wrapper))?|(?:page[-_]?)?not[-_]?found(?:[-_](?:page|content|container|wrapper))?|error[-_]page|error[-_]content)$/i;

/**
 * The page title and meta robots as served in the parsed page. `pageData.title`
 * and `pageData.metaMap` are filled only after the analyzers run, so in a real
 * crawl they are still empty here; they are the fallback for resumed data.
 */
export function soft404HeadSignals(parsedPage: ParsedPage, pageData: PageInfo): { title: string; robots: string } {
  const served = parsedPage.querySelector?.('title')?.textContent?.trim();
  const title = served ? served : (pageData.title ?? '');
  const robotsMeta = parsedPage
    .querySelectorAll?.('meta[name]')
    ?.find((m) => (m.getAttribute('name') ?? '').toLowerCase() === 'robots');
  const robots = robotsMeta?.getAttribute('content') ?? pageData.metaMap?.robots ?? '';
  return { title, robots };
}

class Soft404Analyzer {
  // Common patterns indicating a soft 404
  static #notFoundPatterns = [
    // English
    /page\s*(not|wasn't|could not be)\s*found/i,
    /404\s*(error|not found|page)/i,
    /doesn't\s*exist/i,
    /does\s*not\s*exist/i,
    /no\s*longer\s*(exists|available)/i,
    /couldn't\s*find/i,
    /could\s*not\s*(find|be found)/i,
    /we\s*can't\s*find/i,
    /cannot\s*be\s*found/i,
    /this\s*page\s*(is|has been)\s*(missing|removed|deleted)/i,
    /page\s*(has been|was)\s*(moved|removed|deleted)/i,
    /nothing\s*found/i,
    /oops.*not\s*found/i,
    /sorry.*not\s*(found|exist)/i,
    /the\s*requested\s*(page|url|resource)\s*(was|is|could)\s*not/i,
    /error\s*404/i,
    /http\s*404/i,

    // German
    /seite\s*nicht\s*gefunden/i,
    /nicht\s*gefunden/i,

    // French
    /page\s*non\s*trouv[ée]e/i,
    /introuvable/i,

    // Spanish
    /p[áa]gina\s*no\s*encontrada/i,
    /no\s*encontrado/i,

    // Italian
    /pagina\s*non\s*trovata/i,

    // Portuguese
    /p[áa]gina\s*n[ãa]o\s*encontrada/i,
  ];

  // Title patterns that indicate soft 404
  static #notFoundTitlePatterns = [
    /^404/i,
    /404\s*-/i,
    /not\s*found/i,
    /page\s*not\s*found/i,
    /error\s*404/i,
    /fehler\s*404/i,
    /erreur\s*404/i,
  ];

  // Empty-listing / zero-results states. A listing, search, category, tag or
  // pagination page that rendered with NO items still returns HTTP 200, but its
  // body is the "no results" placeholder ("No posts found", "Try adjusting your
  // filters", "Check back later", "0 results") instead of a "page not found"
  // error — so the #notFoundPatterns above never match it. These phrasings are
  // the tell, and (gated on thin content below) make such a page a soft 404: the
  // crawler should get a real 404 for an out-of-range/empty listing, not 200.
  static #emptyListingPatterns = [
    /\btry\s+adjusting\s+(your\s+)?(search|filters?)\b/i,
    /\bno\s+(results?|items?|posts?|articles?|products?|matches|entries|listings?|insights?|content)\s+(found|available|match|yet)\b/i,
    /\bno\s+(results?|matches)\b/i,
    /\bnothing\s+(found|here|to\s+show|matches)\b/i,
    /\b0\s+results\b/i,
    /\bcheck\s+back\s+(later|soon)\b/i,
  ];

  // Class or id tokens of elements that hold a 404 message. Whole tokens only:
  // a substring match ("[class*=404]") hit generated hashes such as
  // `css-1a404b`, and `.error-message` matched hidden form-validation spans.
  static #errorTokenSource = ERROR_TOKEN.source;

  /**
   * Analyze a page for soft 404 indicators
   * @param {Object} chromePage - Playwright page object
   * @param {Object} parsedPage - Parsed HTML page
   * @param {string} url - Page URL
   * @param {Object} pageData - Page data object
   * @returns {Object} Analysis results
   */
  static async analyze(chromePage: ChromePage, parsedPage: ParsedPage, url: string, pageData: PageInfo) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const soft404Data = {
      isSoft404: false,
      confidence: 0,
      signals: [] as string[],
    };

    // Only check pages with 200 status
    if (pageData.status !== 200) {
      return { issues, warnings, soft404Data };
    }

    const signals: string[] = [];
    let confidence = 0;
    const wordCount = pageData.contentQuality?.wordCount ?? 0;

    // 1. Check page title for 404 patterns
    const { title, robots: metaRobots } = soft404HeadSignals(parsedPage, pageData);
    for (const pattern of this.#notFoundTitlePatterns) {
      if (pattern.test(title)) {
        signals.push(`Title contains 404 indicator: "${title}"`);
        confidence += 40;
        break;
      }
    }

    // 2. Check body content for not found patterns. On a full-length page only the opening
    // text counts: an article that says "page not found" or quotes `throw new Error('… not found')`
    // further down is not an error page.
    const bodyText = await this.#getBodyText(chromePage);
    const scanText = wordCount >= SOFT404_FULL_PAGE_WORDS ? bodyText.slice(0, SOFT404_LEAD_CHARS) : bodyText;
    let contentMatches = 0;
    for (const pattern of this.#notFoundPatterns) {
      if (pattern.test(scanText)) {
        contentMatches++;
        if (contentMatches === 1) {
          signals.push(`Content contains "not found" pattern`);
          confidence += 30;
        }
      }
    }

    // Multiple content matches increase confidence
    if (contentMatches > 2) {
      confidence += 15;
      signals.push(`Multiple (${contentMatches}) "not found" patterns detected`);
    }

    // 2b. Empty-listing / zero-results state on a thin page. Gated on thinness
    // so a long article that merely mentions "no results" in prose is not
    // misread — a genuine listing (even a sparse one, e.g. a guides index with a
    // single entry) carries item text, not this placeholder. The match alone is
    // a strong soft-404 signal; combined with the thin-content booster below it
    // clears the 50% threshold on its own.
    if (wordCount < 50) {
      for (const pattern of this.#emptyListingPatterns) {
        if (pattern.test(bodyText)) {
          signals.push(`Empty listing / "no results" placeholder on a thin ${wordCount}-word page`);
          confidence += 45;
          break;
        }
      }
    }

    // 3. Check for error-specific CSS classes/IDs
    const hasErrorElements = await this.#checkErrorElements(chromePage);
    if (hasErrorElements) {
      signals.push('Page contains error-specific HTML elements');
      confidence += 25;
    }

    // 4. Check for very thin content (common in soft 404s)
    if (wordCount < 50 && signals.length > 0) {
      signals.push(`Very thin content (${wordCount} words) combined with error signals`);
      confidence += 15;
    }

    // 5. Check H1 for 404 patterns
    const h1Text = this.#getH1Text(parsedPage);
    for (const pattern of this.#notFoundPatterns) {
      if (pattern.test(h1Text)) {
        signals.push(`H1 contains "not found" pattern: "${h1Text}"`);
        confidence += 35;
        break;
      }
    }

    // 6. Check meta robots for noindex (often set on soft 404s)
    if (hasRobotsDirective(metaRobots, 'noindex') && signals.length > 0) {
      signals.push('Page has noindex combined with error signals');
      confidence += 10;
    }

    // Cap confidence at 100
    confidence = Math.min(confidence, 100);

    // Determine if this is a soft 404
    const isSoft404 = confidence >= 50;

    soft404Data.isSoft404 = isSoft404;
    soft404Data.confidence = confidence;
    soft404Data.signals = signals;

    // Report issues
    if (isSoft404) {
      issues.push({
        message: 'Soft 404 detected - page returns 200 but shows error content',
        detail: `<a href="${url}">${url}</a> appears to be a soft 404 (confidence: ${confidence}%). Signals: ${signals.join('; ')}. This wastes crawl budget and can hurt SEO.`,
        severity: confidence >= 70 ? SEVERITY.HIGH : SEVERITY.MEDIUM,
      });
    } else if (confidence >= 30) {
      // Warn about potential soft 404
      warnings.push({
        message: 'Potential soft 404 detected',
        detail: `<a href="${url}">${url}</a> may be a soft 404 (confidence: ${confidence}%). Signals: ${signals.join('; ')}`,
        severity: SEVERITY.LOW,
      });
    }

    return { issues, warnings, soft404Data };
  }

  /**
   * Get visible body text
   * @private
   */
  static async #getBodyText(chromePage: ChromePage) {
    try {
      return await chromePage.evaluate(() => {
        // Get text from main content areas, excluding nav/footer
        const main = document.querySelector('main, article, .content, #content, .main');
        if (main) {
          return (main as HTMLElement).innerText.substring(0, 5000); // Limit for performance
        }
        return document.body?.innerText?.substring(0, 5000) || '';
      });
    } catch {
      return '';
    }
  }

  /**
   * Check for error-specific HTML elements
   * @private
   */
  static async #checkErrorElements(chromePage: ChromePage) {
    try {
      return await chromePage.evaluate((tokenSource) => {
        const token = new RegExp(tokenSource, 'i');
        for (const el of Array.from(document.querySelectorAll('[class], [id]'))) {
          const names = [...Array.from(el.classList), el.id].filter(Boolean);
          if (!names.some((n) => token.test(n))) continue;
          const html = el as HTMLElement;
          const style = getComputedStyle(html);
          const rect = html.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0 || style.visibility === 'hidden' || style.display === 'none')
            continue;
          if (!(html.innerText ?? '').trim()) continue;
          return true;
        }
        return false;
      }, this.#errorTokenSource);
    } catch {
      return false;
    }
  }

  /**
   * Get H1 text from parsed page
   * @private
   */
  static #getH1Text(parsedPage: ParsedPage) {
    const h1 = parsedPage.querySelector('h1');
    return h1 ? h1.textContent.trim() : '';
  }

  /**
   * Site-wide soft 404 analysis
   * @param {Object} pages - All pages object
   * @returns {Object} Analysis results
   */
  static analyzeSiteWide(pages: Record<string, PageInfo>) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    let soft404Count = 0;
    let potentialSoft404Count = 0;
    const soft404Urls: string[] = [];
    const potentialSoft404Urls: string[] = [];

    for (const [url, page] of Object.entries(pages)) {
      if (page.soft404?.isSoft404) {
        soft404Count++;
        soft404Urls.push(url);
      } else if ((page.soft404?.confidence ?? 0) >= 30) {
        potentialSoft404Count++;
        potentialSoft404Urls.push(url);
      }
    }

    for (const url of soft404Urls) {
      issues.push({
        message: 'Soft 404 page',
        detail: `<a href="${url}">${shortenUrl(url)}</a> — returns HTTP 200 but shows "not found" content; return a real 404 status or redirect.`,
        severity: SEVERITY.HIGH,
      });
    }

    for (const url of potentialSoft404Urls) {
      warnings.push({
        message: 'Potential soft 404 page needs review',
        detail: `<a href="${url}">${shortenUrl(url)}</a> — shows signs of a soft 404 (HTTP 200 with not-found/low-content signals); verify manually.`,
        severity: SEVERITY.LOW,
      });
    }

    return { issues, warnings };
  }
}

export { Soft404Analyzer };
