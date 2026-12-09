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

export class AppClient {
  session: string | null = null;

  /** `retryDelayMs`: first wait between tries, doubled each time (tests pass a small one). */
  constructor(
    readonly appUrl: string,
    private readonly opts: { retryDelayMs?: number } = {},
  ) {}

  /**
   * Sends one request to the app and reads its answer with `read`, with up to `TRIES` tries, each
   * bounded by `timeoutMs` (reading the body included). A network error, a timeout, a body cut off
   * or a 5xx is tried again after a growing wait; a 409 (`StaleAttempt`) or another 4xx is not.
   */
  private async request<T>(
    label: string,
    url: string,
    init: RequestInit,
    timeoutMs: number,
    read: (res: Response) => Promise<T>,
  ): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < TRIES; i++) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 409) throw new StaleAttempt(await res.text());
        if (!res.ok) {
          const err = new Error(`${label} → ${res.status} ${(await res.text()).slice(0, 300)}`);
          if (res.status < 500) throw Object.assign(err, { fatal: true });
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

  private call<T>(method: string, path: string, body?: unknown, auth = this.session): Promise<T> {
    return this.request(
      `${method} ${path}`,
      `${this.appUrl}${path}`,
      {
        method,
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      CALL_TIMEOUT_MS,
      async (res) => {
        const text = await res.text();
        return (text ? JSON.parse(text) : null) as T;
      },
    );
  }

  /** Reads one stored file through the app, with the same tries as a call. */
  private download(label: string, path: string): Promise<Uint8Array> {
    return this.request(
      label,
      `${this.appUrl}${path}`,
      { headers: { authorization: `Bearer ${this.session}` } },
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
  }) => this.call<{ status: string }>('POST', '/api/worker/status', s);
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
    for (let i = 0; i < 4; i++) {
      try {
        let res: Response;
        if (grant.current.presign) {
          const target = await this.call<{ method: string; url: string; headers: Record<string, string> }>(
            'POST',
            new URL(grant.current.url).pathname,
            { area: grant.area, key, content_type: type },
          );
          res = await fetch(target.url, { method: target.method, headers: target.headers, body: Buffer.from(body) });
        } else {
          res = await fetch(grant.current.url, {
            method: 'POST',
            headers: { ...grant.current.headers, 'x-file-key': key, 'content-type': type },
            body: Buffer.from(body),
          });
          if (res.status === 401) {
            grant.current = await this.uploadGrant(grant.area);
            continue;
          }
        }
        if (!res.ok) throw new Error(`upload ${key}: ${res.status} ${(await res.text()).slice(0, 200)}`);
        return;
      } catch (err) {
        if (err instanceof StaleAttempt || (err as { fatal?: boolean }).fatal || i === 3) throw err;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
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
