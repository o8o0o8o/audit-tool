/**
 * Web Component Analyzer
 * Analyzes Shadow DOM and custom elements for SEO implications
 */

import { SEVERITY } from '../../constants';
import type { ChromePage, ParsedPage, Issue, PageInfo } from '../../types';

/** Visible characters a shadow tree must hold before its share of the page text is judged. */
const MIN_SHADOW_TEXT = 200;

class WebComponentAnalyzer {
  /**
   * Analyze web components usage
   * @param {Object} chromePage - Playwright page object
   * @param {Object} parsedPage - Parsed HTML page
   * @param {string} url - Page URL
   * @returns {Object} Analysis results
   */
  static async analyze(chromePage: ChromePage, parsedPage: ParsedPage, url: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    const webComponentData = {
      customElements: [] as { tagName: string; count: number; hasShadowRoot: boolean; isConnected: boolean }[],
      shadowRoots: [] as { hostTag: string; mode: string; childCount: number; textLength: number }[],
      totalCustomElements: 0,
      totalShadowRoots: 0,
      contentInShadowDom: {
        text: false,
        links: false,
        headings: false,
        images: false,
      },
      shadowDomTextLength: 0,
      lightDomTextLength: 0,
      framework: null as string | null,
      hasDeclarativeShadowDom: false,
    };

    // 1. Detect custom elements
    const customElements = await this.#detectCustomElements(chromePage);
    webComponentData.customElements = customElements;
    webComponentData.totalCustomElements = customElements.length;

    // 2. Analyze shadow DOM
    const shadowAnalysis = await this.#analyzeShadowDom(chromePage);
    webComponentData.shadowRoots = shadowAnalysis.shadowRoots;
    webComponentData.totalShadowRoots = shadowAnalysis.count;
    webComponentData.contentInShadowDom = shadowAnalysis.contentInShadow;
    webComponentData.shadowDomTextLength = shadowAnalysis.shadowTextLength;
    webComponentData.lightDomTextLength = shadowAnalysis.lightDomTextLength;

    // 3. Detect web component framework
    webComponentData.framework = await this.#detectFramework(chromePage, parsedPage);

    // 4. Check for declarative shadow DOM
    webComponentData.hasDeclarativeShadowDom = this.#checkDeclarativeShadowDom(parsedPage);

    // Generate issues

    // Important content hidden in shadow DOM
    if (shadowAnalysis.contentInShadow.headings) {
      issues.push({
        message: 'Heading content in Shadow DOM',
        detail: `<a href="${url}">${url}</a> has heading tags (h1-h6) inside Shadow DOM. Search engines may not see this content. Use Light DOM for important headings.`,
        severity: SEVERITY.HIGH,
      });
    }

    // Links in shadow DOM
    if (shadowAnalysis.contentInShadow.links) {
      issues.push({
        message: 'Links inside Shadow DOM',
        detail: `<a href="${url}">${url}</a> has links inside Shadow DOM. These links may not be crawlable. Ensure important navigation is in Light DOM.`,
        severity: SEVERITY.HIGH,
      });
    }

    // Significant text in shadow DOM
    const totalText = shadowAnalysis.shadowTextLength + shadowAnalysis.lightDomTextLength;
    // A few words in a shadow root (a badge, a widget label) are not "content", whatever the share.
    const shadowTextRatio =
      totalText > 0 && shadowAnalysis.shadowTextLength >= MIN_SHADOW_TEXT
        ? shadowAnalysis.shadowTextLength / totalText
        : 0;

    if (shadowTextRatio > 0.5) {
      issues.push({
        message: 'Most content in Shadow DOM',
        detail: `<a href="${url}">${url}</a> has ${Math.round(shadowTextRatio * 100)}% of text content in Shadow DOM. Search engines may not index this content properly.`,
        severity: SEVERITY.HIGH,
      });
    } else if (shadowTextRatio > 0.2) {
      warnings.push({
        message: 'Significant content in Shadow DOM',
        detail: `<a href="${url}">${url}</a> has ${Math.round(shadowTextRatio * 100)}% of text in Shadow DOM. Verify important content is in Light DOM for crawlers.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Images in shadow DOM
    if (shadowAnalysis.contentInShadow.images) {
      warnings.push({
        message: 'Images inside Shadow DOM',
        detail: `<a href="${url}">${url}</a> has images in Shadow DOM. Image alt text may not be accessible to search engines.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Custom elements without declarative shadow DOM. Only a problem when real
    // content actually lives in the shadow tree — firing on every page with an
    // empty/encapsulated widget (e.g. a third-party embed) is noise, so gate on
    // detected content/significant text rather than on the mere presence of a
    // shadow root.
    const hasMeaningfulShadowContent =
      shadowAnalysis.contentInShadow.headings ||
      shadowAnalysis.contentInShadow.links ||
      shadowAnalysis.contentInShadow.images ||
      shadowTextRatio > 0.2;
    if (
      webComponentData.totalShadowRoots > 0 &&
      !webComponentData.hasDeclarativeShadowDom &&
      hasMeaningfulShadowContent
    ) {
      warnings.push({
        message: 'No declarative Shadow DOM fallback',
        detail: `<a href="${url}">${url}</a> renders content inside Shadow DOM without a declarative fallback (template with shadowrootmode). That content may not be visible to crawlers without JavaScript.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Many custom elements (potential performance concern)
    if (webComponentData.totalCustomElements > 50) {
      warnings.push({
        message: 'Heavy use of custom elements',
        detail: `<a href="${url}">${url}</a> uses ${webComponentData.totalCustomElements} custom elements. This may impact performance and requires JavaScript for hydration.`,
        severity: SEVERITY.LOW,
      });
    }

    return { issues, warnings, webComponentData };
  }

  /**
   * Detect custom elements
   * @private
   */
  static async #detectCustomElements(chromePage: ChromePage) {
    try {
      return await chromePage.evaluate(() => {
        const customElements: { tagName: string; count: number; hasShadowRoot: boolean; isConnected: boolean }[] = [];
        const allElements = document.querySelectorAll('*');

        for (const el of allElements) {
          const tagName = el.tagName.toLowerCase();
          // Custom elements must contain a hyphen
          if (tagName.includes('-')) {
            const existing = customElements.find((c) => c.tagName === tagName);
            if (existing) {
              existing.count++;
            } else {
              customElements.push({
                tagName,
                count: 1,
                hasShadowRoot: !!el.shadowRoot,
                isConnected: el.isConnected,
              });
            }
          }
        }

        return customElements;
      });
    } catch {
      return [];
    }
  }

  /**
   * Analyze shadow DOM content
   * @private
   */
  static async #analyzeShadowDom(chromePage: ChromePage) {
    try {
      return await chromePage.evaluate(() => {
        const result = {
          shadowRoots: [],
          count: 0,
          contentInShadow: {
            text: false,
            links: false,
            headings: false,
            images: false,
          },
          shadowTextLength: 0,
          lightDomTextLength: 0,
        };

        // Only text a visitor can read counts, on both sides: <style>/<script>/<template> text and
        // hidden panels are not content. Widgets that live in a shadow root by design (consent
        // banners, chat launchers, video players, CAPTCHAs) are not the page's content either.
        const NOT_TEXT = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'NOSCRIPT']);
        const WIDGET_HOST =
          /cookie|consent|cmp|gdpr|onetrust|optanon|usercentrics|didomi|cookiebot|cybot|klaro|iubenda|termly|truste|chat|intercom|drift|zendesk|hubspot|crisp|tawk|livechat|messenger|helpdesk|support-widget|video|youtube|vimeo|wistia|vidyard|player|mux-|captcha|turnstile|feedback|survey|toast|snackbar/i;
        // Per walk, so a long light DOM cannot use up the budget before the shadow roots are read.
        const MAX_TEXT_NODES = 20000;
        const shown = (el: Element) => {
          const check = (el as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
          if (typeof check === 'function') return check.call(el, { opacityProperty: true, visibilityProperty: true });
          return el.getClientRects().length > 0;
        };
        /** Visible text characters in one tree (a shadow root's walker does not enter nested shadow roots). */
        const visibleText = (root: Node): number => {
          let length = 0;
          let textNodes = 0;
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node && textNodes < MAX_TEXT_NODES; node = walker.nextNode()) {
            textNodes++;
            const value = (node.nodeValue ?? '').replace(/\s+/g, ' ').trim();
            const parent = node.parentElement;
            if (
              !value ||
              !parent ||
              NOT_TEXT.has(parent.tagName) ||
              parent.closest('style, script, template, noscript')
            )
              continue;
            if (!shown(parent)) continue;
            length += value.length;
          }
          return length;
        };
        const visibleCount = (root: ShadowRoot, selector: string) =>
          Array.from(root.querySelectorAll(selector)).filter((el) => shown(el)).length;
        const isWidgetHost = (el: Element) =>
          WIDGET_HOST.test(`${el.tagName} ${el.id} ${typeof el.className === 'string' ? el.className : ''}`);

        result.lightDomTextLength = document.body ? visibleText(document.body) : 0;

        // Find all shadow roots
        const findShadowRoots = (root: Element | ShadowRoot | Document, depth = 0): void => {
          if (depth > 10) return; // Prevent infinite recursion

          const elements = root.querySelectorAll('*');

          for (const el of elements) {
            if (el.shadowRoot) {
              result.count++;

              const shadowRoot = el.shadowRoot;
              // A hidden host, or a widget, holds no page content (nor do its nested roots).
              // A host styled `display: contents` has no box of its own (checkVisibility is
              // false) but renders its shadow content; its text nodes are checked one by one.
              const hostShown = getComputedStyle(el).display === 'contents' || shown(el);
              const counted = hostShown && !isWidgetHost(el);
              const shadowText = counted ? visibleText(shadowRoot) : 0;
              result.shadowTextLength += shadowText;

              if (counted) {
                // Check for important content in shadow
                if (shadowText > 50) {
                  result.contentInShadow.text = true;
                }

                if (visibleCount(shadowRoot, 'a[href]') > 0) {
                  result.contentInShadow.links = true;
                }

                if (visibleCount(shadowRoot, 'h1, h2, h3, h4, h5, h6') > 0) {
                  result.contentInShadow.headings = true;
                }

                if (visibleCount(shadowRoot, 'img') > 0) {
                  result.contentInShadow.images = true;
                }
              }

              (result.shadowRoots as { hostTag: string; mode: string; childCount: number; textLength: number }[]).push({
                hostTag: el.tagName.toLowerCase(),
                mode: shadowRoot.mode,
                childCount: shadowRoot.childElementCount,
                textLength: shadowText,
              });

              // Recursively check nested shadow roots
              if (counted) findShadowRoots(shadowRoot, depth + 1);
            }
          }
        };

        findShadowRoots(document);

        // The two counts never overlap (a document walker does not enter shadow roots), so the
        // share is shadow / (light + shadow); nothing is subtracted.
        return result;
      });
    } catch {
      return {
        shadowRoots: [],
        count: 0,
        contentInShadow: { text: false, links: false, headings: false, images: false },
        shadowTextLength: 0,
        lightDomTextLength: 0,
      };
    }
  }

  /**
   * Detect web component framework
   * @private
   */
  static async #detectFramework(chromePage: ChromePage, parsedPage: ParsedPage) {
    const html = parsedPage.toString();

    // Check for common web component frameworks
    if (html.includes('lit-html') || html.includes('lit-element')) {
      return 'Lit';
    }
    if (html.includes('stencil') || html.includes('stenciljs')) {
      return 'Stencil';
    }
    if (html.includes('polymer')) {
      return 'Polymer';
    }
    if (html.includes('shoelace') || html.includes('sl-')) {
      return 'Shoelace';
    }
    if (html.includes('fast-element') || html.includes('fluent-')) {
      return 'FAST';
    }

    try {
      return await chromePage.evaluate(() => {
        // Check for framework-specific globals
        if ((window as unknown as Record<string, unknown>).Lit) return 'Lit';
        if ((window as unknown as Record<string, unknown>).Stencil) return 'Stencil';
        if ((window as unknown as Record<string, unknown>).Polymer) return 'Polymer';
        return null;
      });
    } catch {
      return null;
    }
  }

  /**
   * Check for declarative shadow DOM
   * @private
   */
  static #checkDeclarativeShadowDom(parsedPage: ParsedPage) {
    // Check for template with shadowrootmode attribute
    const templates = parsedPage.querySelectorAll('template[shadowrootmode], template[shadowroot]');
    return templates.length > 0;
  }

  /**
   * Site-wide web component analysis
   * @param {Object} pages - All pages
   * @returns {Object} Analysis results
   */
  static analyzeSiteWide(_pages: Record<string, PageInfo>) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    // Nothing is reported site-wide. "Important content rendered in Shadow DOM" was emitted once per
    // page whose shadow roots hold links or headings: exactly the pages the per-page "Heading content
    // in Shadow DOM" / "Links inside Shadow DOM" findings already name. A bare "heavy Shadow DOM
    // usage" count was dropped earlier for the same reason (noise without trapped content).
    return { issues, warnings };
  }
}

export { WebComponentAnalyzer };
