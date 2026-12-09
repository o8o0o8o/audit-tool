import { SEVERITY } from '../../constants';
import type { ChromePage, Issue } from '../../types';
import type { RequestInfo } from '../../crawler/crawler-types';
import { type DocRect, type VisualHighlight, capHighlights } from './visual-highlights';

export interface ImageSnapshot {
  src: string;
  complete: boolean;
  naturalWidth: number;
  displayWidth: number;
  displayHeight: number;
  loading?: string;
  /**
   * `<img src="">` with no srcset. The browser resolves an empty src to the
   * page's own URL, so `src` alone would name the page as the failed image.
   */
  emptySrc?: boolean;
  /** Document-coordinate box, for screenshot highlighting. */
  rect?: DocRect;
}

export interface MediaSnapshot {
  src: string;
  tag: 'video' | 'audio';
  /** `MediaError.code` (2 = network, 4 = source not supported), absent when no error. */
  errorCode?: number;
  rect?: DocRect;
}

export interface FailedMediaRequest {
  url: string;
  status: number;
  resourceType: string;
}

export interface BrokenMediaData {
  brokenImages: string[];
  brokenMedia: string[];
  failedRequests: FailedMediaRequest[];
  issues: Issue[];
  /** Where each defect sits on the page (document coords); absent on older audits. */
  highlights?: VisualHighlight[];
}

export const BROKEN_IMAGES_MESSAGE = 'Broken images detected';
export const FAILED_MEDIA_MESSAGE = 'Failed image or media requests';
/** How an `<img src="">` is named in the finding (it has no URL of its own). */
export const EMPTY_SRC_LABEL = 'image with an empty src attribute';

const brokenKey = (img: ImageSnapshot): string => (img.emptySrc ? EMPTY_SRC_LABEL : img.src);

/** Locate the elements behind each broken/failed URL so the report can box them on a screenshot. */
export function buildMediaHighlights(
  imgs: ImageSnapshot[],
  media: MediaSnapshot[],
  brokenImages: string[],
  failedRequests: FailedMediaRequest[],
  brokenMedia: string[],
): VisualHighlight[] {
  const out: VisualHighlight[] = [];
  const broken = new Set(brokenImages);
  for (const img of imgs) {
    if (img.rect && broken.has(brokenKey(img)))
      out.push({ kind: BROKEN_IMAGES_MESSAGE, rect: img.rect, label: 'broken image' });
  }
  const failed = new Map(failedRequests.map((r) => [r.url, r.status]));
  for (const el of [...imgs, ...media]) {
    if (!el.rect) continue;
    const status = failed.get(el.src);
    if (status !== undefined) out.push({ kind: FAILED_MEDIA_MESSAGE, rect: el.rect, label: `HTTP ${status}` });
  }
  const networkFailed = new Set(brokenMedia);
  for (const m of media) {
    if (m.rect && networkFailed.has(m.src) && !failed.has(m.src)) {
      out.push({ kind: FAILED_MEDIA_MESSAGE, rect: m.rect, label: `${m.tag} failed to load` });
    }
  }
  return capHighlights(out);
}

/** 1×1 / 2×2 tracking pixels that fail are not a visible defect. */
const TRACKING_PIXEL_MAX_PX = 2;
const MEDIA_RESOURCE_TYPES = new Set(['image', 'media']);
const DETAIL_URL_LIMIT = 5;
const MEDIA_ERR_NETWORK = 2;

/**
 * Audio/video that hit a network error while loading. Deliberately not `NETWORK_NO_SOURCE` or
 * `MEDIA_ERR_SRC_NOT_SUPPORTED`: Playwright's Chromium has no H.264/AAC, so every working .mp4
 * ends up there. Media without a src (lazy-loaded) is skipped too; HTTP errors come from the request log.
 */
export function classifyBrokenMedia(media: MediaSnapshot[]): string[] {
  return [...new Set(media.filter((m) => m.src && m.errorCode === MEDIA_ERR_NETWORK).map((m) => m.src))];
}

/**
 * Images that finished loading yet decoded to nothing. Skipped: lazy images not yet loaded
 * (`complete` false), tracking pixels, and images with no box (zero width or height) — a
 * visitor sees nothing broken there. An `<img src="">` is named by {@link EMPTY_SRC_LABEL}.
 */
export function classifyBrokenImages(imgs: ImageSnapshot[]): string[] {
  const broken = imgs.filter(
    (img) =>
      img.complete &&
      img.naturalWidth === 0 &&
      (!!img.src || img.emptySrc) &&
      img.displayWidth > 0 &&
      img.displayHeight > 0 &&
      !(img.displayWidth <= TRACKING_PIXEL_MAX_PX && img.displayHeight <= TRACKING_PIXEL_MAX_PX),
  );
  return [...new Set(broken.map(brokenKey))];
}

/** Hosts that only receive beacons (`new Image().src = …`): their image requests are never visible. */
const TRACKER_HOST =
  /(^|\.)(google-analytics\.com|analytics\.google\.com|googletagmanager\.com|doubleclick\.net|googleadservices\.com|googlesyndication\.com|facebook\.com|facebook\.net|bat\.bing\.com|clarity\.ms|px\.ads\.linkedin\.com|analytics\.tiktok\.com|ct\.pinterest\.com|t\.co|analytics\.twitter\.com|ads-twitter\.com|scorecardresearch\.com|quantserve\.com|adnxs\.com|criteo\.(com|net)|taboola\.com|outbrain\.com|hotjar\.(com|io)|mc\.yandex\.ru|mixpanel\.com|segment\.(io|com)|amplitude\.com|hubspot\.com|hs-analytics\.net|demdex\.net|omtrdc\.net|adsrvr\.org|rlcdn\.com|bidswitch\.net|casalemedia\.com|pubmatic\.com|rubiconproject\.com|openx\.net)$/i;
/** Beacon paths: GA `/collect`, Meta `/tr`, `/pixel`, `/beacon`, `/track`, `__utm.gif`, `1x1.gif`. */
const BEACON_PATH =
  /\/(?:[gj]\/)?collect\b|\/(?:pixel|beacon|track|tracking|tr|event|events|impression)(?:\.(?:gif|png|php))?\/?$|__utm\.gif|\b1x1\.(?:gif|png)$|\/(?:p|b|i|t)\.gif$/i;

/**
 * A tracking beacon rather than an image a visitor sees: a request to a known ad/analytics host, or
 * an image request on a beacon path (`/collect`, `/tr`, `pixel`, `beacon`, `1x1.gif`). Such requests
 * are fired with `new Image()` and never shown, so a failure is not a visible defect.
 */
export function isTrackingRequest(url: string): boolean {
  try {
    const u = new URL(url);
    return TRACKER_HOST.test(u.hostname) || BEACON_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

/** Image/media requests answered with 4xx/5xx, minus tracking beacons and URLs already reported as broken images. */
export function classifyFailedMediaRequests(
  requests: Record<string, RequestInfo>,
  alreadyReported: Iterable<string> = [],
): FailedMediaRequest[] {
  const skip = new Set(alreadyReported);
  const out: FailedMediaRequest[] = [];
  for (const [url, req] of Object.entries(requests)) {
    if (!req.resourceType || !MEDIA_RESOURCE_TYPES.has(req.resourceType)) continue;
    if (typeof req.status !== 'number' || req.status < 400) continue;
    if (skip.has(url) || isTrackingRequest(url)) continue;
    out.push({ url, status: req.status, resourceType: req.resourceType });
  }
  return out;
}

function listUrls(urls: string[]): string {
  const shown = urls.slice(0, DETAIL_URL_LIMIT).join(', ');
  return urls.length > DETAIL_URL_LIMIT ? `${shown} (+${urls.length - DETAIL_URL_LIMIT} more)` : shown;
}

class BrokenMediaAnalyzer {
  static async analyze(
    chromePage: ChromePage,
    url: string,
    requests: Record<string, RequestInfo> = {},
  ): Promise<BrokenMediaData> {
    const snapshot = await chromePage.evaluate(() => {
      const docRect = (r: DOMRect) =>
        r.width > 0 && r.height > 0
          ? { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height }
          : undefined;
      const imgs = Array.from(document.querySelectorAll('img')).map((img) => {
        const rect = img.getBoundingClientRect();
        const srcAttr = img.getAttribute('src');
        const emptySrc = !img.currentSrc && srcAttr !== null && srcAttr.trim() === '' && !img.getAttribute('srcset');
        return {
          src: emptySrc ? '' : img.currentSrc || img.src,
          emptySrc,
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          displayWidth: rect.width,
          displayHeight: rect.height,
          loading: img.loading,
          rect: docRect(rect),
        };
      });
      const media = Array.from(document.querySelectorAll('video, audio')).map((el) => {
        const m = el as HTMLMediaElement;
        return {
          src: m.currentSrc || (m.getAttribute('src') ?? ''),
          tag: m.tagName.toLowerCase() as 'video' | 'audio',
          errorCode: m.error?.code,
          rect: docRect(m.getBoundingClientRect()),
        };
      });
      return { imgs, media };
    });

    const brokenImages = classifyBrokenImages(snapshot.imgs);
    const brokenMedia = classifyBrokenMedia(snapshot.media);
    const failedRequests = classifyFailedMediaRequests(requests, brokenImages);
    const issues: Issue[] = [];

    if (brokenImages.length > 0) {
      issues.push({
        severity: SEVERITY.HIGH,
        message: BROKEN_IMAGES_MESSAGE,
        kind: 'visual:broken-images',
        detail: `<a href="${url}">${url}</a> has ${brokenImages.length} image(s) that failed to render: ${listUrls(brokenImages)}`,
      });
    }
    const failedUrls = [
      ...failedRequests.map((r) => `${r.url} (${r.status})`),
      ...brokenMedia.filter((src) => !failedRequests.some((r) => r.url === src)),
    ];
    if (failedUrls.length > 0) {
      issues.push({
        severity: SEVERITY.MEDIUM,
        message: FAILED_MEDIA_MESSAGE,
        kind: 'visual:failed-media',
        detail: `<a href="${url}">${url}</a> has ${failedUrls.length} image/media resource(s) that failed to load: ${listUrls(failedUrls)}`,
      });
    }

    const highlights = buildMediaHighlights(snapshot.imgs, snapshot.media, brokenImages, failedRequests, brokenMedia);
    return { brokenImages, brokenMedia, failedRequests, issues, highlights };
  }
}

export { BrokenMediaAnalyzer };
