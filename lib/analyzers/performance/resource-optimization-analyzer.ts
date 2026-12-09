import { SEVERITY, THRESHOLDS } from '../../constants';
import type { ChromePage, NetworkRequest, Issue } from '../../types';
import { escapeHtml, getFileNameFromUrl, getHeader } from '../../utils';

interface CompressionIssue {
  severity: string;
  url: string;
  size: number;
}

interface MinificationIssue {
  severity: string;
  url: string;
  type: string;
  size: number;
}

class ResourceOptimizationAnalyzer {
  static async analyzeResourceOptimization(chromePage: ChromePage, requests: NetworkRequest[], url: string) {
    const resourceAnalysis = {
      compression: {
        gzipCompressed: 0,
        brotliCompressed: 0,
        uncompressed: 0,
        totalSize: 0,
        compressedSize: 0,
        issues: [] as CompressionIssue[],
      },
      minification: {
        minifiedJS: 0,
        unminifiedJS: 0,
        minifiedCSS: 0,
        unminifiedCSS: 0,
        issues: [] as MinificationIssue[],
      },
      renderBlocking: {
        blockingScripts: 0,
        blockingStyles: 0,
        totalBlocking: 0,
        issues: [] as Issue[],
      },
      protocol: {
        http1: 0,
        http2: 0,
        http3: 0,
      },
    };

    // Analyze all requests
    for (const [resourceUrl, reqData] of Object.entries(requests) as [string, NetworkRequest][]) {
      const headers = reqData.headers ?? {};
      const size = reqData.size ?? 0;
      const resourceType = reqData.resourceType;

      // Check compression
      const contentEncoding = getHeader(headers, 'content-encoding') ?? '';
      if (contentEncoding.includes('br')) {
        resourceAnalysis.compression.brotliCompressed++;
        resourceAnalysis.compression.compressedSize += size;
      } else if (contentEncoding.includes('gzip')) {
        resourceAnalysis.compression.gzipCompressed++;
        resourceAnalysis.compression.compressedSize += size;
      } else if (resourceType === 'script' || resourceType === 'stylesheet' || resourceType === 'document') {
        resourceAnalysis.compression.uncompressed++;
        if (size > 5000) {
          // Only flag significant uncompressed resources
          resourceAnalysis.compression.issues.push({
            severity: SEVERITY.MEDIUM,
            url: resourceUrl,
            size: size,
          });
        }
      }

      resourceAnalysis.compression.totalSize += size;

      // Check minification for JS/CSS
      if (resourceType === 'script' && size > THRESHOLDS.UNMINIFIED_SIZE_THRESHOLD) {
        const urlLower = resourceUrl.toLowerCase();
        if (urlLower.includes('.min.js') || urlLower.includes('-min.js')) {
          resourceAnalysis.minification.minifiedJS++;
        } else if (!urlLower.includes('node_modules')) {
          resourceAnalysis.minification.unminifiedJS++;
          resourceAnalysis.minification.issues.push({
            severity: SEVERITY.LOW,
            url: resourceUrl,
            type: 'JavaScript',
            size: size,
          });
        }
      }

      if (resourceType === 'stylesheet' && size > THRESHOLDS.UNMINIFIED_SIZE_THRESHOLD) {
        const urlLower = resourceUrl.toLowerCase();
        if (urlLower.includes('.min.css') || urlLower.includes('-min.css')) {
          resourceAnalysis.minification.minifiedCSS++;
        } else {
          resourceAnalysis.minification.unminifiedCSS++;
          resourceAnalysis.minification.issues.push({
            severity: SEVERITY.LOW,
            url: resourceUrl,
            type: 'CSS',
            size: size,
          });
        }
      }

      // Detect HTTP protocol version
      const protocol = getHeader(headers, ':protocol') ?? getHeader(headers, 'protocol') ?? '';
      if (protocol.includes('h3') || protocol.includes('http/3')) {
        resourceAnalysis.protocol.http3++;
      } else if (protocol.includes('h2') || protocol.includes('http/2')) {
        resourceAnalysis.protocol.http2++;
      } else {
        resourceAnalysis.protocol.http1++;
      }
    }

    // Check for render-blocking resources. Chromium marks every fetched resource that held up the
    // first render (`renderBlockingStatus: 'blocking'`): parser-blocking scripts and stylesheets in
    // the <head>, whose media matches. Script-injected scripts, scripts at the end of <body>, nomodule
    // scripts, `media="print"` + onload swaps and preload→stylesheet swaps are not. Without that field,
    // the rendered <head> is read with the same rules.
    const renderBlockingInfo = await chromePage.evaluate(() => {
      const timings = performance.getEntriesByType('resource') as (PerformanceResourceTiming & {
        renderBlockingStatus?: string;
      })[];
      if (timings.some((e) => typeof e.renderBlockingStatus === 'string')) {
        const blocking = timings.filter((e) => e.renderBlockingStatus === 'blocking');
        const scripts = blocking.filter((e) => e.initiatorType === 'script').map((e) => e.name);
        const styles = blocking
          .filter((e) => e.initiatorType === 'link' || e.initiatorType === 'css')
          .map((e) => e.name);
        return { blockingScripts: scripts.length, blockingStyles: styles.length, urls: [...scripts, ...styles] };
      }

      const head = document.head;
      const scripts = Array.from(head?.querySelectorAll('script[src]') ?? [])
        .map((s) => s as HTMLScriptElement)
        // A parser-inserted classic script without async/defer; `async` is true on a script built by
        // createElement, so injected scripts drop out here.
        .filter((s) => !s.async && !s.defer && s.type !== 'module' && !s.noModule && !s.src.startsWith('data:'))
        .map((s) => s.src);
      const styles = Array.from(head?.querySelectorAll('link[rel~="stylesheet" i]') ?? [])
        .map((l) => l as HTMLLinkElement)
        .filter((l) => {
          if (l.disabled || /\balternate\b/i.test(l.rel)) return false;
          // The media="print" onload="this.media='all'" and preload onload="this.rel='stylesheet'" swaps.
          if (l.hasAttribute('onload')) return false;
          return !l.media || window.matchMedia(l.media).matches;
        })
        .map((l) => l.href);
      return { blockingScripts: scripts.length, blockingStyles: styles.length, urls: [...scripts, ...styles] };
    });

    resourceAnalysis.renderBlocking.blockingScripts = renderBlockingInfo.blockingScripts;
    resourceAnalysis.renderBlocking.blockingStyles = renderBlockingInfo.blockingStyles;
    resourceAnalysis.renderBlocking.totalBlocking =
      renderBlockingInfo.blockingScripts + renderBlockingInfo.blockingStyles;

    if (resourceAnalysis.renderBlocking.totalBlocking > THRESHOLDS.RENDER_BLOCKING_MAX) {
      resourceAnalysis.renderBlocking.issues.push({
        severity: SEVERITY.HIGH,
        message: `Some pages have too many render-blocking resources`,
        detail: `<a href="${url}">${url}</a> has ${resourceAnalysis.renderBlocking.totalBlocking} render-blocking resources in the &lt;head&gt; (${renderBlockingInfo.blockingScripts} scripts, ${renderBlockingInfo.blockingStyles} styles), e.g. ${renderBlockingInfo.urls
          .slice(0, 3)
          .map((u) => escapeHtml(getFileNameFromUrl(u)))
          .join(', ')}`,
      });
    }

    // Collect all issues at the top level for reportIssues()
    const result = resourceAnalysis as typeof resourceAnalysis & { issues: Issue[] };
    result.issues = [...resourceAnalysis.renderBlocking.issues];

    return result;
  }
}

export { ResourceOptimizationAnalyzer };
