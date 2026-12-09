import { DEFAULT_USER_AGENT, SEVERITY } from '../../constants';
import type { ChromePage, Issue } from '../../types';
import type { RequestInfo } from '../../crawler/crawler-types';
import { followRedirects } from '../../crawler/home-redirect';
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

/** Outcome of requesting a flagged image again: it loads, it is gone, or no answer that counts. */
export type ImageRecheck = 'ok' | 'broken' | 'unknown';
/** Answers that mean blocked or rate-limited, never a missing image ("a blocked request is never evidence"). */
const BLOCKED_STATUS = new Set([401, 403, 407, 429, 503]);
/** Well inside the 10 s analyzer-group timeout (CRAWL_SETTINGS.ANALYZER_TIMEOUT) this runs under. */
const RECHECK_TIMEOUT_MS = 4000;
/** Images re-requested per page; any beyond this go unconfirmed and are not reported. */
const RECHECK_LIMIT = 10;

/**
 * Keep only images that stay broken. During a crawl an image can fail for reasons a visitor never
 * sees — rate limiting, a WAF, an aborted request — and then decode to nothing. Kept only when a
 * crawl request got 404/410, or a second request gets a non-blocked error or a body that is not an image; dropped
 * when the crawl request was blocked or failed without a status, or the second one loads, is
 * blocked or gets no answer. At most {@link RECHECK_LIMIT} are re-requested per page; the rest are
 * dropped. An `<img src="">` needs no re-check. `loaded` lists the images that loaded when
 * requested again, so their failed crawl request is not reported either.
 */
export async function confirmBrokenImages(
  broken: string[],
  requests: Record<string, RequestInfo>,
  recheck: (url: string) => Promise<ImageRecheck>,
): Promise<{ broken: string[]; loaded: string[] }> {
  let rechecks = 0;
  const loaded: string[] = [];
  const kept = await Promise.all(
    broken.map(async (url) => {
      if (url === EMPTY_SRC_LABEL) return true;
      const req = requests[url];
      if (req && typeof req.status === 'number' && BLOCKED_STATUS.has(req.status)) return false;
      if (req?.failed && typeof req.status !== 'number') return false;
      if (req?.status === 404 || req?.status === 410) return true;
      if (rechecks >= RECHECK_LIMIT) return false;
      rechecks++;
      const answer = await recheck(url);
      if (answer === 'ok') loaded.push(url);
      return answer === 'broken';
    }),
  );
  return { broken: broken.filter((_, i) => kept[i]), loaded };
}

/** Bytes read of a re-requested image: enough for every signature below, never a whole video. */
const RECHECK_HEAD_BYTES = 64;

const MEDIA_SIGNATURES: Array<(b: Buffer) => boolean> = [
  (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, // JPEG
  (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), // PNG
  (b) => /^GIF8[79]a/.test(b.toString('latin1', 0, 6)),
  (b) => b.toString('latin1', 0, 4) === 'RIFF' && /^(WEBP|AVI |WAVE)$/.test(b.toString('latin1', 8, 12)),
  (b) => b.toString('latin1', 4, 8) === 'ftyp', // AVIF, HEIF, MP4, MOV
  (b) => b.toString('latin1', 0, 2) === 'BM',
  (b) => b.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])), // ICO
  (b) => /^(II\*\0|MM\0\*)/.test(b.toString('latin1', 0, 4)), // TIFF
  (b) => b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])), // WebM, MKV
  (b) => b.toString('latin1', 0, 4) === 'OggS',
  (b) => b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0), // MP3
];

function isSvgHead(head: Buffer): boolean {
  const text = head.toString('utf8').replace(/^\uFEFF/, '').replace(/^(\s|<!--[\s\S]*?-->)*/, '');
  return /^<(svg|\?xml)\b/i.test(text);
}

/**
 * Judges a re-requested image by its status, content type and first bytes. A 2xx is the image only
 * when its bytes are one; an empty, text or JSON body is broken. Unknown bytes served as image, video
 * or audio may be a format not listed here, so they are not judged.
 */
export function classifyImageRecheck(status: number, contentType: string, head: Buffer): ImageRecheck {
  if (status === 416) return 'broken';
  if (BLOCKED_STATUS.has(status)) return 'unknown';
  if (status < 200 || status >= 300) return 'broken';
  if (head.length === 0) return 'broken';
  if (MEDIA_SIGNATURES.some((matches) => matches(head)) || isSvgHead(head)) return 'ok';
  if (/^(text\/|application\/(json|[\w.+-]*\+json))/i.test(contentType)) return 'broken';
  if (/^\s*[{[]/.test(head.toString('utf8'))) return 'broken';
  return /^(image|video|audio)\//i.test(contentType) ? 'unknown' : 'broken';
}

async function readHead(body: ReadableStream<Uint8Array> | null): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (size < RECHECK_HEAD_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, RECHECK_HEAD_BYTES);
}

/**
 * Requests only the first bytes (`Range`); a server that ignores it is still read no further.
 * Every hop is checked against `originHost` (the audited page's host) before it is requested;
 * a refused hop is `'unknown'`.
 */
export async function recheckImage(url: string, originHost: string, fetchImpl: typeof fetch = fetch): Promise<ImageRecheck> {
  try {
    const final = await followRedirects(new URL(url), originHost, fetchImpl, {
      headers: { 'User-Agent': DEFAULT_USER_AGENT, Range: `bytes=0-${RECHECK_HEAD_BYTES - 1}` },
      timeoutMs: RECHECK_TIMEOUT_MS,
    });
    if (!final) return 'unknown';
    const { response } = final;
    const head = await readHead(response.body);
    return classifyImageRecheck(response.status, response.headers.get('content-type') ?? '', head);
  } catch {
    return 'unknown';
  }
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

    const { broken: brokenImages, loaded } = await confirmBrokenImages(
      classifyBrokenImages(snapshot.imgs),
      requests,
      (u) => recheckImage(u, new URL(url).hostname),
    );
    const brokenMedia = classifyBrokenMedia(snapshot.media);
    const failedRequests = classifyFailedMediaRequests(requests, [...brokenImages, ...loaded]);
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
