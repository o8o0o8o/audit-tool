/**
 * Keyword Cannibalisation Analyzer
 * Detects pages competing for the same keywords
 */

import { SEVERITY, STOP_WORDS } from '../../constants';
import { shortenUrl, jaccardSimilarity, getHostname, getPathSegments, truncateText } from '../../utils';
import type { Issue, PageInfo } from '../../types';
import { withPages } from '../../utils/page-links';
import { languageVersionGroups } from './crawl-graph-checks';

interface TitleConflictPage {
  url: string;
  title: string;
}

interface H1ConflictPage {
  url: string;
  h1: string;
}

type ConflictPage = TitleConflictPage | H1ConflictPage;

// Extends shared STOP_WORDS with keyword-cannibalisation-specific low-value words
const KEYWORD_EXTRA_STOPWORDS = [
  'once',
  'before',
  'above',
  'below',
  'between',
  'through',
  'during',
  'under',
  'again',
  'further',
  'get',
  'best',
  'top',
  'free',
  'guide',
  'tips',
  'ways',
  'things',
];
const STOPWORDS = new Set([...STOP_WORDS, ...KEYWORD_EXTRA_STOPWORDS]);

/** Separators between a title's parts ("Topic | Brand", "Topic – Section", "Topic: Subtopic"). */
const TITLE_SEPARATOR = /\s*[|•·–—»:]\s*|\s+-\s+/;

/** Title parts at the start or end shared by this share of the titles are site boilerplate (brand, tagline). */
const BOILERPLATE_SHARE = 0.5;
/** …and by at least this many titles, so two pages about one topic are not read as boilerplate. */
const BOILERPLATE_MIN_TITLES = 3;

/** Leading and trailing title parts that are site boilerplate, as normalised joined parts. */
export interface TitleBoilerplate {
  prefixes: Set<string>;
  suffixes: Set<string>;
}

const normalizePart = (part: string) => part.toLowerCase().replace(/\s+/g, ' ').trim();

class KeywordCannibalisationAnalyzer {
  /**
   * Detect brand name from domain
   */
  static detectBrandName(pages: Record<string, PageInfo>): Set<string> {
    const brandWords = new Set<string>();

    // Derive the brand token from the MOST COMMON hostname across the crawl, not
    // the first map entry. The first page may sit on a blog./shop. subdomain (or
    // map order may vary), which would mis-derive the brand from that subdomain.
    const hostCounts = new Map<string, number>();
    for (const url of Object.keys(pages)) {
      const hostname = getHostname(url);
      if (hostname) hostCounts.set(hostname, (hostCounts.get(hostname) ?? 0) + 1);
    }

    let dominantHost: string | null = null;
    let bestCount = 0;
    for (const [host, count] of hostCounts) {
      if (count > bestCount) {
        dominantHost = host;
        bestCount = count;
      }
    }

    if (dominantHost) {
      // e.g. "ringgo.co.uk" -> "ringgo"; "www.mammoet.com" -> "mammoet" (a www./m. prefix is not the brand)
      const domainPart = dominantHost.replace(/^(www\d*|m)\./i, '').split('.')[0];
      if (domainPart && domainPart.length >= 3) {
        brandWords.add(domainPart.toLowerCase());
      }
    }

    return brandWords;
  }

  /**
   * Check if a keyword phrase is dominated by brand terms
   */
  static isBrandKeyword(keyword: string, brandWords: Set<string>): boolean {
    const words = keyword.split(' ').filter((w) => !this.isStopword(w));
    if (words.length === 0) return false;
    return words.every((w) => brandWords.has(w));
  }

  /**
   * Leading and trailing title parts (split on | – — - : and similar) shared by
   * at least half of the titles: the brand and tagline the site puts in every
   * title ("… | Plentific - Property Maintenance Software"). Those words are not
   * what a page targets.
   */
  static detectTitleBoilerplate(titles: string[]): TitleBoilerplate {
    const prefixCounts = new Map<string, number>();
    const suffixCounts = new Map<string, number>();
    for (const title of titles) {
      const parts = title.split(TITLE_SEPARATOR).map(normalizePart).filter(Boolean);
      if (parts.length < 2) continue;
      const seenPrefixes = new Set<string>();
      const seenSuffixes = new Set<string>();
      for (let k = 1; k < parts.length; k++) {
        seenPrefixes.add(parts.slice(0, k).join(' | '));
        seenSuffixes.add(parts.slice(-k).join(' | '));
      }
      for (const p of seenPrefixes) prefixCounts.set(p, (prefixCounts.get(p) ?? 0) + 1);
      for (const p of seenSuffixes) suffixCounts.set(p, (suffixCounts.get(p) ?? 0) + 1);
    }
    const needed = Math.max(BOILERPLATE_MIN_TITLES, Math.ceil(titles.length * BOILERPLATE_SHARE));
    const common = (counts: Map<string, number>) =>
      new Set([...counts].filter(([, n]) => n >= needed).map(([part]) => part));
    return { prefixes: common(prefixCounts), suffixes: common(suffixCounts) };
  }

  /**
   * The title without its longest boilerplate prefix and suffix. The longest
   * match is removed first, and at least one part is always kept.
   */
  static stripTitleBoilerplate(title: string, boilerplate: TitleBoilerplate): string {
    const raw = title.split(TITLE_SEPARATOR).filter((p) => p.trim());
    const parts = raw.map(normalizePart);
    let start = 0;
    let end = parts.length;
    for (let k = parts.length - 1; k >= 1; k--) {
      if (boilerplate.suffixes.has(parts.slice(-k).join(' | '))) {
        end = parts.length - k;
        break;
      }
    }
    for (let k = end - 1; k >= 1; k--) {
      if (boilerplate.prefixes.has(parts.slice(0, k).join(' | '))) {
        start = k;
        break;
      }
    }
    return start === 0 && end === parts.length ? title : raw.slice(start, end).join(' | ');
  }

  /**
   * Remove keywords that are subsets of other keywords in the same conflict set
   * e.g. if "corporate solutions form" is flagged, remove "corporate solutions" and "solutions form"
   */
  static deduplicateSubsumedPhrases<T extends ConflictPage>(conflicts: Map<string, T[]>): Map<string, T[]> {
    const keywords = Array.from(conflicts.keys());
    const toRemove = new Set<string>();

    for (const shorter of keywords) {
      for (const longer of keywords) {
        if (shorter === longer) continue;
        if (shorter.split(' ').length >= longer.split(' ').length) continue;
        if (longer.includes(shorter)) {
          const shorterPages = new Set(conflicts.get(shorter)!.map((p: ConflictPage) => p.url));
          const longerPages = conflicts.get(longer)!.map((p: ConflictPage) => p.url);
          // If all pages of the longer phrase are also in the shorter phrase, remove shorter
          if (longerPages.every((url: string) => shorterPages.has(url))) {
            toRemove.add(shorter);
          }
        }
      }
    }

    const result = new Map(conflicts);
    for (const key of toRemove) {
      result.delete(key);
    }
    return result;
  }

  /**
   * Analyze site for keyword cannibalisation
   * @param {Object} pages - All pages data
   * @returns {Object} Analysis results
   */
  static analyze(pages: Record<string, PageInfo>) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const brandWords = this.detectBrandName(pages);
    const boilerplate = this.detectTitleBoilerplate(
      Object.values(pages)
        .filter((p) => p.status === 200 && !p.hasRedirects && p.title)
        .map((p) => p.title!),
    );
    // Language versions of one page (they list each other as hreflang
    // alternates) share their keywords by design: count them as one page.
    const languageGroupOf = languageVersionGroups(pages);
    const pageGroup = new Map<string, string>();
    const addPage = <T extends ConflictPage>(map: Map<string, T[]>, keyword: string, entry: T) => {
      const list = map.get(keyword) ?? [];
      const group = pageGroup.get(entry.url);
      if (!list.some((p) => pageGroup.get(p.url) === group)) list.push(entry);
      map.set(keyword, list);
    };

    // Build keyword maps
    const titleKeywords = new Map<string, TitleConflictPage[]>(); // keyword -> [urls]
    const h1Keywords = new Map<string, H1ConflictPage[]>(); // keyword -> [urls]
    const topicClusters = new Map<string, string[]>(); // topic -> [urls]

    // In a fixed URL order: the first page of a language group stands for it, and pages are
    // stored in the order concurrent loads finish.
    for (const [url, page] of Object.entries(pages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      // Skip error pages
      if (page.status !== 200) continue;
      // Skip redirect sources (e.g. trailing-slash twin /x → /x/): they hold the
      // destination's title, so they'd register as the destination cannibalising
      // its own keywords. The redirect is reported separately per-page.
      if (page.hasRedirects) continue;
      pageGroup.set(url, languageGroupOf(url));

      // Extract and normalize title keywords (without the site's brand/tagline parts)
      if (page.title) {
        const keywords = this.extractKeywords(this.stripTitleBoilerplate(page.title, boilerplate), brandWords);
        for (const keyword of keywords) {
          addPage(titleKeywords, keyword, { url, title: page.title });
        }
      }

      // Extract H1 keywords
      if (page.headings?.h1?.[0]) {
        const h1 = page.headings.h1[0];
        const keywords = this.extractKeywords(h1, brandWords);
        for (const keyword of keywords) {
          addPage(h1Keywords, keyword, { url, h1 });
        }
      }

      // Extract topic from URL and content
      const topic = this.extractTopic(url, page);
      if (topic) {
        if (!topicClusters.has(topic)) {
          topicClusters.set(topic, []);
        }
        topicClusters.get(topic)!.push(url);
      }
    }

    // Find cannibalisation in titles
    let titleConflicts = this.findConflicts(titleKeywords, 2);
    titleConflicts = this.deduplicateSubsumedPhrases(titleConflicts);
    // One finding holds every keyword: each entry carries the distinct pages named so far
    // with `pagesOverlap`, so the aggregator keeps the largest (the union), not the sum.
    const pagesSoFar = (seen: Set<string>, pages: ConflictPage[]): number => {
      for (const p of pages) seen.add(p.url);
      return seen.size;
    };
    const titlePagesSeen = new Set<string>();
    for (const [keyword, pages] of titleConflicts) {
      if (this.isSignificantKeyword(keyword, pages.length) && !this.isBrandKeyword(keyword, brandWords)) {
        // Stable message so every conflicting keyword aggregates into ONE
        // finding (the keyword lives in the detail and renders as its own
        // cluster) instead of fragmenting into one finding per keyword.
        issues.push({
          message: `Multiple pages target the same keyword in their titles`,
          detail: `Keyword "${keyword}" appears in the title of ${pages.length} pages: ${pages
            .slice(0, 8)
            .map((p: ConflictPage) => `<a href="${p.url}">${shortenUrl(p.url)}</a>`)
            .join(', ')}${pages.length > 8 ? ` (+${pages.length - 8} more)` : ''}`,
          severity: SEVERITY.MEDIUM,
          pages: pagesSoFar(titlePagesSeen, pages),
          pagesOverlap: true,
        });
      }
    }

    // Find cannibalisation in H1s
    let h1Conflicts = this.findConflicts(h1Keywords, 2);
    h1Conflicts = this.deduplicateSubsumedPhrases(h1Conflicts);
    const h1PagesSeen = new Set<string>();
    for (const [keyword, pages] of h1Conflicts) {
      if (
        this.isSignificantKeyword(keyword, pages.length) &&
        !titleConflicts.has(keyword) &&
        !this.isBrandKeyword(keyword, brandWords)
      ) {
        warnings.push({
          message: `Multiple pages target the same keyword in their H1`,
          detail: `Keyword "${keyword}" appears in the H1 of ${pages.length} pages: ${pages
            .slice(0, 8)
            .map((p: ConflictPage) => `<a href="${p.url}">${shortenUrl(p.url)}</a>`)
            .join(', ')}`,
          severity: SEVERITY.MEDIUM,
          pages: pagesSoFar(h1PagesSeen, pages),
          pagesOverlap: true,
        });
      }
    }

    // Find topic clusters with potential conflicts
    for (const [topic, urls] of topicClusters) {
      if (urls.length > 5) {
        warnings.push({
          message: `Many pages on topic: "${topic}"`,
          detail: `${urls.length} pages appear to cover "${topic}". Consider consolidating or creating a clear content hierarchy.${withPages('Pages', urls)}`,
          severity: SEVERITY.LOW,
          pages: urls.length,
        });
      }
    }

    // Check for near-duplicate titles
    const nearDuplicates = this.findNearDuplicateTitles(pages, boilerplate, languageGroupOf);
    for (const group of nearDuplicates) {
      issues.push({
        message: 'Near-duplicate page titles detected',
        detail: `These pages have very similar titles: ${group.map((p) => `<a href="${p.url}">"${truncateText(p.title ?? '', 40)}"</a>`).join(', ')}`,
        severity: SEVERITY.MEDIUM,
      });
    }

    return {
      issues,
      warnings,
      metrics: {
        titleConflicts: titleConflicts.size,
        h1Conflicts: h1Conflicts.size,
        topicClusters: topicClusters.size,
        nearDuplicateTitles: nearDuplicates.length,
      },
      conflicts: {
        titleKeywords: Array.from(titleConflicts.entries()).slice(0, 10),
        h1Keywords: Array.from(h1Conflicts.entries()).slice(0, 10),
      },
    };
  }

  /**
   * Extract significant keywords from text
   */
  static extractKeywords(text: string, brandWords: Set<string> = new Set()): string[] {
    if (!text) return [];

    const normalize = (part: string) =>
      part
        .toLowerCase()
        .replace(/[^\w\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    // Drop the brand token(s) up front. Titles commonly carry a "… | Brand"
    // suffix, which would otherwise spawn spurious brand-trailing phrases
    // ("case study focusreactive", "migration focusreactive") that appear to
    // cannibalise across the whole site — noise, not a real shared target
    // keyword.
    const wordsOf = (part: string) =>
      this.dropBrandRuns(normalize(part).split(' '), brandWords).filter((w) => w.length > 2 && !brandWords.has(w));
    const words = wordsOf(text);
    const keywords = new Set<string>();

    // Single significant words (4+ chars, not stopwords)
    for (const word of words) {
      if (word.length >= 4 && !this.isStopword(word)) {
        keywords.add(word);
      }
    }

    // 2- and 3-word phrases, never across a title separator: in "Refinery
    // turnarounds services | Mammoet Group" the words either side of "|" are not
    // one phrase ("services mammoet"). A phrase whose FIRST or LAST token is a
    // stopword ("visual editing and", "headless cms for") is a junk n-gram, not
    // a target keyword — reject it at the boundaries. Interior stopwords stay
    // ("migrate from wix").
    for (const segment of text.split(TITLE_SEPARATOR)) {
      const segmentWords = wordsOf(segment);
      for (let n = 2; n <= 3; n++) {
        for (let i = 0; i + n <= segmentWords.length; i++) {
          const phraseWords = segmentWords.slice(i, i + n);
          if (this.isStopword(phraseWords[0]) || this.isStopword(phraseWords[n - 1])) continue;
          keywords.add(phraseWords.join(' '));
        }
      }
    }

    return Array.from(keywords);
  }

  /**
   * Drops runs of up to four words that spell a brand token together: "Acme
   * Labs" or "acme-labs" on acmelabs.com.
   */
  static dropBrandRuns(words: string[], brandWords: Set<string>): string[] {
    if (brandWords.size === 0) return words;
    const out: string[] = [];
    for (let i = 0; i < words.length; ) {
      let skip = 0;
      for (let n = Math.min(4, words.length - i); n >= 1; n--) {
        if (
          brandWords.has(
            words
              .slice(i, i + n)
              .join('')
              .replace(/-/g, ''),
          )
        ) {
          skip = n;
          break;
        }
      }
      if (skip) i += skip;
      else out.push(words[i++]);
    }
    return out;
  }

  /**
   * Extract main topic from URL and content
   */
  static extractTopic(url: string, _page: PageInfo) {
    try {
      const parsed = new URL(url);
      const pathParts = getPathSegments(parsed.pathname);

      // Use first meaningful path segment as topic
      for (const part of pathParts) {
        const normalized = part.replace(/[-_]/g, ' ').replace(/\d+/g, '').trim().toLowerCase();

        if (normalized.length >= 3 && !this.isStopword(normalized)) {
          return normalized;
        }
      }
    } catch {
      return null;
    }

    return null;
  }

  /**
   * Find keywords with multiple pages
   */
  static findConflicts<T extends ConflictPage>(keywordMap: Map<string, T[]>, minCount: number) {
    const conflicts = new Map<string, T[]>();

    for (const [keyword, pages] of keywordMap) {
      if (pages.length >= minCount) {
        conflicts.set(keyword, pages);
      }
    }

    // Sort by number of conflicts
    return new Map([...conflicts.entries()].sort((a, b) => b[1].length - a[1].length));
  }

  /**
   * Check if keyword is significant enough to flag
   */
  static isSignificantKeyword(keyword: string, pageCount: number) {
    const words = keyword.split(' ');
    // Single words: require 8+ chars and 3+ pages
    if (words.length === 1) {
      return keyword.length >= 8 && pageCount >= 3;
    }
    // Two-word phrases: require 3+ pages
    if (words.length === 2) {
      return pageCount >= 3;
    }
    // Three+ word phrases: 2 pages is enough
    return true;
  }

  /**
   * Find near-duplicate titles using similarity
   */
  static findNearDuplicateTitles(
    pages: Record<string, PageInfo>,
    boilerplate: TitleBoilerplate = { prefixes: new Set(), suffixes: new Set() },
    languageGroupOf: (url: string) => string = (url) => url,
  ) {
    const groups = [];
    const processed = new Set();
    // Compared without the brand/tagline parts every title carries, which
    // otherwise make any two short titles look alike.
    const pageList = Object.entries(pages)
      .filter(([_, p]) => p.status === 200 && p.title)
      .map(([url, p]) => ({
        url,
        title: p.title,
        compare: this.normalizeForComparison(this.stripTitleBoilerplate(p.title ?? '', boilerplate)),
        group: languageGroupOf(url),
      }));

    for (let i = 0; i < pageList.length; i++) {
      if (processed.has(pageList[i].url)) continue;

      const group = [pageList[i]];
      const baseTitle = pageList[i].compare;
      if (!baseTitle) continue;

      for (let j = i + 1; j < pageList.length; j++) {
        if (processed.has(pageList[j].url)) continue;
        if (pageList[j].group === pageList[i].group) continue;

        const compareTitle = pageList[j].compare;
        const similarity = this.calculateSimilarity(baseTitle, compareTitle);

        if (similarity > 0.85) {
          group.push(pageList[j]);
          processed.add(pageList[j].url);
        }
      }

      if (group.length > 1) {
        groups.push(group);
        processed.add(pageList[i].url);
      }
    }

    return groups;
  }

  /**
   * Normalize title for comparison
   */
  static normalizeForComparison(title: string) {
    return title
      .toLowerCase()
      .replace(/[^\w\s]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter((w) => !this.isStopword(w))
      .join(' ');
  }

  /**
   * Calculate Jaccard similarity between two strings
   */
  static calculateSimilarity(str1: string, str2: string) {
    return jaccardSimilarity(new Set(str1.split(' ')), new Set(str2.split(' ')));
  }

  /**
   * Check if word is a stopword
   */
  static isStopword(word: string) {
    return STOPWORDS.has(word.toLowerCase());
  }
}

export { KeywordCannibalisationAnalyzer };
