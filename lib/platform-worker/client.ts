/** The worker's side of the worker routes (§3). A 409 means this attempt is over: stop at once. */

export class StaleAttempt extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleAttempt';
  }
}

export interface RegisteredAudit {
  audit_id: string;
  attempt: number;
  mode: 'full' | 'quick' | 'page';
  target_url: string;
  host: string;
  profile: 'public' | 'standard';
  options: Record<string, unknown>;
  source: string;
  resume_from_attempt: number | null;
}

export interface UploadGrant {
  prefix: string;
  url: string;
  headers: Record<string, string>;
  /** The store takes uploads directly: `url` answers with an address for each file. */
  presign?: boolean;
}

export interface ArtifactRecord {
  kind: string;
  key: string;
  bytes: number;
  sha256: string;
  page_url?: string | null;
}

/** Tries per request to the app; a 409 or another 4xx ends them at once. */
const TRIES = 4;
/** One app call (JSON in, JSON out). */
const CALL_TIMEOUT_MS = 60_000;
/** One file read back from the app (snapshot object, continued audit's file): may be tens of MB. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** One file sent to storage (or to the app's upload route). */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** App answers that mean "try again later", tried again like a 5xx. */
const RETRIED_4XX = new Set([408, 429]);
/** Statuses that end an attempt. */
const FINAL_STATUSES = new Set(['built', 'succeeded', 'failed', 'cancelled', 'done']);

/** The final status a worker sent, and its error, to tell its own saved write from another end. */
interface FinalStatus {
  status: string;
  error?: string | null;
}

/**
 * Whether a 409 after a retried final status says that status was saved by an earlier try: the
 * attempt is still current and its row carries the status sent (the audit itself may have moved on,
 * as the loader does after `built`). A cancel leaves the attempt row as it was; the reaper marks it
 * lost or stalled, or failed with its own error, which a sent `failed` tells apart by the error.
 */
function savedEarlier(body: string, sent: FinalStatus): boolean {
  try {
    const stored = JSON.parse(body) as { current?: unknown; attemptStatus?: unknown; auditError?: unknown };
    if (stored.current !== true || stored.attemptStatus !== sent.status) return false;
    return sent.status !== 'failed' || stored.auditError === (sent.error ?? null);
  } catch {
    return false;
  }
}

interface RequestTarget {
  url: string;
  init: RequestInit;
  /** A storage address, not the app: a 409 or 4xx there says nothing about the attempt. */
  storage?: boolean;
}

export class AppClient {
  session: string | null = null;

  /** `retryDelayMs`: first wait between tries, doubled each time (tests pass a small one). */
  constructor(
    readonly appUrl: string,
    private readonly opts: { retryDelayMs?: number } = {},
  ) {}

  /**
   * Sends one request and reads its answer with `read`, with up to `TRIES` tries, each bounded by
   * `timeoutMs` (reading the body included). `target` may be a function, asked again on every try
   * (a storage address valid for one upload). A network error, a timeout, a body cut off or a 5xx
   * is tried again after a growing wait. From the app, a 409 is `StaleAttempt` and another 4xx ends
   * the tries (the error carries `status`), except 408 and 429, tried again. With `finalStatus`, a
   * 409 after a failed try gives that status back when the reply says an earlier try saved it (a
   * try that timed out, lost its connection or got a 5xx may still have been carried out). From
   * storage (`storage: true`) every failed answer is tried again.
   */
  private async request<T>(
    label: string,
    target: RequestTarget | (() => Promise<RequestTarget>),
    timeoutMs: number,
    read: (res: Response) => Promise<T>,
    opts: { finalStatus?: FinalStatus } = {},
  ): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < TRIES; i++) {
      try {
        const { url, init, storage } = typeof target === 'function' ? await target() : target;
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) {
          const body = await res.text();
          const text = body.slice(0, 300);
          if (res.status === 409 && !storage) {
            if (i > 0 && opts.finalStatus && savedEarlier(body, opts.finalStatus)) {
              return { status: opts.finalStatus.status } as T;
            }
            throw new StaleAttempt(text);
          }
          const err = Object.assign(new Error(`${label} → ${res.status} ${text}`), { status: res.status });
          if (res.status < 500 && !storage && !RETRIED_4XX.has(res.status)) throw Object.assign(err, { fatal: true });
          throw err;
        }
        return await read(res);
      } catch (err) {
        if (err instanceof StaleAttempt || (err as { fatal?: boolean }).fatal) throw err;
        lastErr = err;
        if (i < TRIES - 1) await new Promise((r) => setTimeout(r, (this.opts.retryDelayMs ?? 1000) * 2 ** i));
      }
    }
    throw lastErr;
  }

  private call<T>(
    method: string,
    path: string,
    body?: unknown,
    auth = this.session,
    opts: { finalStatus?: FinalStatus } = {},
  ): Promise<T> {
    return this.request(
      `${method} ${path}`,
      {
        url: `${this.appUrl}${path}`,
        init: {
          method,
          headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
      },
      CALL_TIMEOUT_MS,
      async (res) => {
        const text = await res.text();
        return (text ? JSON.parse(text) : null) as T;
      },
      opts,
    );
  }

  /** Reads one stored file through the app, with the same tries as a call. */
  private download(label: string, path: string): Promise<Uint8Array> {
    return this.request(
      label,
      { url: `${this.appUrl}${path}`, init: { headers: { authorization: `Bearer ${this.session}` } } },
      DOWNLOAD_TIMEOUT_MS,
      async (res) => new Uint8Array(await res.arrayBuffer()),
    );
  }

  async register(
    identityToken: string,
    body: { audit_id: string; attempt: number; nonce: string },
  ): Promise<RegisteredAudit> {
    const res = await this.call<{ session: string; audit: RegisteredAudit }>(
      'POST',
      '/api/worker/register',
      body,
      identityToken,
    );
    this.session = res.session;
    return res.audit;
  }

  heartbeat = () => this.call('POST', '/api/worker/heartbeat', {});
  progress = (p: { processed?: number; total?: number; phase?: string }) =>
    this.call('POST', '/api/worker/progress', p);
  status = (s: {
    status: string;
    phase?: string;
    error?: string | null;
    tool_version?: string;
    model_version?: string;
    artifacts?: ArtifactRecord[];
  }) =>
    this.call<{ status: string }>('POST', '/api/worker/status', s, this.session, {
      finalStatus: FINAL_STATUSES.has(s.status) ? s : undefined,
    });
  guard = (host: string) => this.call<{ allowed: boolean; reason?: string }>('POST', '/api/worker/guard', { host });
  uploadGrant = (area: 'audit' | 'checkpoint') => this.call<UploadGrant>('POST', '/api/worker/upload-token', { area });
  snapshot = () => this.call<{ attempt: number; manifest: SnapshotManifest } | null>('GET', '/api/worker/snapshot');

  /** The stored files of the capped audit this one continues; null when it continues none. */
  continueSource = () =>
    this.call<{ audit_id: string; files: { path: string; key: string; bytes: number }[] } | null>(
      'GET',
      '/api/worker/continue',
    );

  async continueFile(key: string): Promise<Uint8Array> {
    return this.download(`continue file ${key}`, `/api/worker/continue/file?key=${encodeURIComponent(key)}`);
  }

  async snapshotObject(attempt: number, sha: string): Promise<Uint8Array> {
    return this.download(`snapshot object ${sha}`, `/api/worker/snapshot/${attempt}/${sha}`);
  }

  /**
   * Uploads one file under a grant; refreshes the grant when it has expired. With a `presign` grant
   * the app names an address for this one file (asked again on every try) and the file goes straight
   * to storage.
   */
  async upload(
    grant: { current: UploadGrant; area: 'audit' | 'checkpoint' },
    key: string,
    body: Uint8Array,
    contentType?: string,
  ): Promise<void> {
    const type = contentType ?? 'application/octet-stream';
    const target = async (): Promise<RequestTarget> => {
      if (grant.current.presign) {
        const t = await this.call<{ method: string; url: string; headers: Record<string, string> }>(
          'POST',
          new URL(grant.current.url).pathname,
          { area: grant.area, key, content_type: type },
        );
        return { url: t.url, init: { method: t.method, headers: t.headers, body: Buffer.from(body) }, storage: true };
      }
      return {
        url: grant.current.url,
        init: {
          method: 'POST',
          headers: { ...grant.current.headers, 'x-file-key': key, 'content-type': type },
          body: Buffer.from(body),
        },
      };
    };
    for (let i = 0; i < TRIES; i++) {
      try {
        await this.request(`upload ${key}`, target, UPLOAD_TIMEOUT_MS, async () => undefined);
        return;
      } catch (err) {
        // The grant expired: ask for a new one and send again.
        if ((err as { status?: number }).status !== 401 || grant.current.presign) throw err;
        grant.current = await this.uploadGrant(grant.area);
      }
    }
    throw new Error(`upload ${key}: the upload grant was refused`);
  }
}

export interface SnapshotManifest {
  takenAt: string;
  /** Results base inside the work folder: audit-results or lead-results. */
  base: string;
  files: Array<{ path: string; sha256: string; bytes: number }>;
}
