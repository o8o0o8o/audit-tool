import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  callLlmText,
  llmClientDeps,
  retryDelayMs,
  LLM_MAX_ATTEMPTS,
  LLM_MAX_CONCURRENT,
  type LlmJsonRequest,
} from '../lib/phase4/llm-client';
import { getLlmUsageSnapshot, resetLlmUsage } from '../lib/utils/llm-usage-tracker';

interface FetchCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const realFetch = globalThis.fetch;
const realDeps = { ...llmClientDeps };
const realKey = process.env.ANTHROPIC_API_KEY;

let fetchCalls: FetchCall[];
let cliPrompts: string[];
let cliAvailable: boolean;
let sleeps: number[];

function stubFetch(status = 200, text = 'api reply'): void {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    fetchCalls.push({
      url: String(url),
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    });
    const payload = { content: [{ type: 'text', text }], model: 'm', usage: { input_tokens: 3, output_tokens: 2 } };
    return new Response(JSON.stringify(payload), { status });
  }) as typeof fetch;
}

function request(overrides: Partial<LlmJsonRequest> = {}): LlmJsonRequest {
  return { system: 'sys', user: 'usr', category: 'narrative', cacheTag: 't', ...overrides };
}

void describe('llm client — shared client', () => {
  beforeEach(() => {
    fetchCalls = [];
    cliPrompts = [];
    cliAvailable = false;
    sleeps = [];
    resetLlmUsage();
    llmClientDeps.sleep = async (ms: number) => void sleeps.push(ms);
    stubFetch();
    llmClientDeps.isClaudeCliAvailable = () => cliAvailable;
    llmClientDeps.callClaudeCli = async (prompt: string) => {
      cliPrompts.push(prompt);
      return 'cli reply';
    };
    delete process.env.ANTHROPIC_API_KEY;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    Object.assign(llmClientDeps, realDeps);
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  });

  void it('returns null with no key and no CLI', async () => {
    assert.strictEqual(await callLlmText(request()), null);
    assert.strictEqual(fetchCalls.length, 0);
    assert.strictEqual(cliPrompts.length, 0);
  });

  void it('prefers an explicit key, then ANTHROPIC_API_KEY, over the CLI', async () => {
    cliAvailable = true;
    process.env.ANTHROPIC_API_KEY = 'env-key';
    assert.strictEqual(await callLlmText(request({ apiKey: 'explicit' })), 'api reply');
    assert.strictEqual(fetchCalls[0].headers['x-api-key'], 'explicit');
    await callLlmText(request());
    assert.strictEqual(fetchCalls[1].headers['x-api-key'], 'env-key');
    assert.strictEqual(cliPrompts.length, 0);
  });

  void it('falls back to the CLI with system and user prompts joined', async () => {
    cliAvailable = true;
    assert.strictEqual(await callLlmText(request()), 'cli reply');
    assert.deepStrictEqual(cliPrompts, ['sys\n\nusr']);
    assert.strictEqual(fetchCalls.length, 0);
  });

  void it('sends caller max_tokens, no thinking field, and records usage under the caller category', async () => {
    await callLlmText(request({ apiKey: 'k', maxTokens: 250, category: 'repo' }));
    const body = fetchCalls[0].body;
    assert.strictEqual(fetchCalls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.strictEqual(body.max_tokens, 250);
    assert.strictEqual(body.system, 'sys');
    assert.ok(!('thinking' in body));
    assert.deepStrictEqual(body.messages, [{ role: 'user', content: 'usr' }]);
    assert.strictEqual(getLlmUsageSnapshot().byCategory.repo?.calls, 1);
  });

  void it('sends the image before the text over the API and never to the CLI', async () => {
    const image = { data: 'AAAA', mediaType: 'image/png' };
    await callLlmText(request({ apiKey: 'k', image }));
    assert.deepStrictEqual(fetchCalls[0].body.messages, [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'text', text: 'usr' },
        ],
      },
    ]);
    cliAvailable = true;
    await callLlmText(request({ image }));
    assert.deepStrictEqual(cliPrompts, ['sys\n\nusr']);
  });

  void it('returns null on an HTTP error or a network error', async () => {
    stubFetch(500);
    assert.strictEqual(await callLlmText(request({ apiKey: 'k' })), null);
    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    assert.strictEqual(await callLlmText(request({ apiKey: 'k' })), null);
  });

  void it('serves a cache hit without a second fetch', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-client-'));
    assert.strictEqual(await callLlmText(request({ apiKey: 'k', cacheDir, cacheExt: 'json' })), 'api reply');
    assert.strictEqual(await callLlmText(request({ apiKey: 'k', cacheDir, cacheExt: 'json' })), 'api reply');
    assert.strictEqual(fetchCalls.length, 1);
    assert.ok(fs.readdirSync(cacheDir)[0].endsWith('.json'));
    await callLlmText(request({ apiKey: 'k', cacheDir, cacheExt: 'json', cacheKeyParts: ['other image'] }));
    assert.strictEqual(fetchCalls.length, 2);
  });

  void it('ignores a cache it cannot write', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llm-client-')), 'not-a-dir');
    fs.writeFileSync(file, '');
    assert.strictEqual(await callLlmText(request({ apiKey: 'k', cacheDir: file })), 'api reply');
  });

  void it("transport 'api' never uses the CLI, transport 'cli' never uses the key", async () => {
    cliAvailable = true;
    assert.strictEqual(await callLlmText(request({ transport: 'api' })), null);
    assert.strictEqual(cliPrompts.length, 0);
    assert.strictEqual(await callLlmText(request({ apiKey: 'k', transport: 'cli' })), 'cli reply');
    assert.strictEqual(fetchCalls.length, 0);
  });
});

void describe('llm client — unusable replies, retries and concurrency', () => {
  const cacheDirs: string[] = [];
  const newCacheDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-client-'));
    cacheDirs.push(d);
    return d;
  };

  beforeEach(() => {
    fetchCalls = [];
    sleeps = [];
    resetLlmUsage();
    llmClientDeps.sleep = async (ms: number) => void sleeps.push(ms);
    llmClientDeps.isClaudeCliAvailable = () => false;
    delete process.env.ANTHROPIC_API_KEY;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    Object.assign(llmClientDeps, realDeps);
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  });

  /** A fetch that answers each call from `replies` in turn (the last one repeats). */
  function scriptedFetch(replies: Array<{ status: number; body: unknown; headers?: Record<string, string> }>): void {
    globalThis.fetch = (async () => {
      const r = replies[Math.min(fetchCalls.length, replies.length - 1)]!;
      fetchCalls.push({ url: '', headers: {}, body: {} });
      return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
    }) as typeof fetch;
  }
  /** Yields to the event loop until `cond` holds; fails the test after a bounded number of turns. */
  async function waitUntil(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(cond(), 'condition never held');
  }
  /** A fetch that holds every answer until `open()` is called, counting calls in flight. */
  function gatedFetch(first?: () => Response | undefined) {
    const state = { active: 0, peak: 0, open: () => undefined as void };
    const gate = new Promise<void>((resolve) => (state.open = resolve));
    globalThis.fetch = (async () => {
      const early = first?.();
      if (early) return early;
      state.active++;
      state.peak = Math.max(state.peak, state.active);
      await gate;
      state.active--;
      return new Response(JSON.stringify(ok('x').body), { status: 200 });
    }) as typeof fetch;
    return state;
  }
  const ok = (text: string, stop_reason = 'end_turn') => ({
    status: 200,
    body: { content: [{ type: 'text', text }], model: 'm', stop_reason, usage: { input_tokens: 1, output_tokens: 1 } },
  });

  void it('does not use or cache a reply cut off at max_tokens', async () => {
    const cacheDir = newCacheDir();
    scriptedFetch([ok('{"drop":[', 'max_tokens')]);
    assert.strictEqual(await callLlmText(request({ apiKey: 'k', cacheDir })), null);
    assert.deepStrictEqual(fs.readdirSync(cacheDir), []);
    // The next run asks again rather than reading a truncated cache entry.
    scriptedFetch([ok('{"drop":[]}')]);
    fetchCalls = [];
    assert.strictEqual(await callLlmText(request({ apiKey: 'k', cacheDir })), '{"drop":[]}');
    assert.strictEqual(fetchCalls.length, 1);
    assert.strictEqual(fs.readdirSync(cacheDir).length, 1);
  });

  void it('does not cache a failed CLI reply', async () => {
    const cacheDir = newCacheDir();
    llmClientDeps.isClaudeCliAvailable = () => true;
    llmClientDeps.callClaudeCli = async () => null;
    assert.strictEqual(await callLlmText(request({ cacheDir })), null);
    assert.deepStrictEqual(fs.readdirSync(cacheDir), []);
  });

  void it('retries 429 and 529 with backoff, then answers', async () => {
    scriptedFetch([
      { status: 429, body: { type: 'error' }, headers: { 'retry-after': '3' } },
      { status: 529, body: { type: 'error', error: { type: 'overloaded_error' } } },
      ok('third time'),
    ]);
    assert.strictEqual(await callLlmText(request({ apiKey: 'k' })), 'third time');
    assert.strictEqual(fetchCalls.length, 3);
    assert.deepStrictEqual(sleeps, [3000, retryDelayMs(2, null)]);
  });

  void it('does not use a refused reply and gives up when retry-after is beyond the cap', async () => {
    scriptedFetch([ok('no', 'refusal')]);
    assert.strictEqual(await callLlmText(request({ apiKey: 'k' })), null);
    fetchCalls = [];
    scriptedFetch([{ status: 429, body: {}, headers: { 'retry-after': '600' } }, ok('late')]);
    assert.strictEqual(await callLlmText(request({ apiKey: 'k' })), null);
    assert.strictEqual(fetchCalls.length, 1);
    assert.deepStrictEqual(sleeps, []);
  });

  void it('frees the slot while a call waits to retry', async () => {
    let releaseSleep: () => void = () => undefined;
    let sleeping = 0;
    llmClientDeps.sleep = () =>
      new Promise<void>((resolve) => {
        sleeping++;
        releaseSleep = resolve;
      });
    let calls = 0;
    // The first call is rate limited once; every other call waits for the gate.
    const fetchState = gatedFetch(() => (++calls === 1 ? new Response('{}', { status: 429 }) : undefined));
    const first = callLlmText(request({ apiKey: 'k', user: 'first' }));
    await waitUntil(() => sleeping === 1);
    // With the first call asleep, a full set of other calls still runs.
    const others = Promise.all(
      Array.from({ length: LLM_MAX_CONCURRENT }, (_, i) => callLlmText(request({ apiKey: 'k', user: `o${i}` }))),
    );
    await waitUntil(() => fetchState.active === LLM_MAX_CONCURRENT);
    fetchState.open();
    assert.deepStrictEqual(await others, Array(LLM_MAX_CONCURRENT).fill('x'));
    assert.strictEqual(fetchState.peak, LLM_MAX_CONCURRENT, 'the sleeping call held no slot');
    releaseSleep();
    assert.strictEqual(await first, 'x');
  });

  void it(`gives up after ${LLM_MAX_ATTEMPTS} attempts and never retries other errors`, async () => {
    scriptedFetch([{ status: 529, body: {} }]);
    assert.strictEqual(await callLlmText(request({ apiKey: 'k' })), null);
    assert.strictEqual(fetchCalls.length, LLM_MAX_ATTEMPTS);
    fetchCalls = [];
    scriptedFetch([{ status: 400, body: { error: { type: 'invalid_request_error' } } }]);
    assert.strictEqual(await callLlmText(request({ apiKey: 'k' })), null);
    assert.strictEqual(fetchCalls.length, 1);
  });

  void it('backs off exponentially, capped, and honours retry-after', () => {
    assert.strictEqual(retryDelayMs(1, null), 2000);
    assert.strictEqual(retryDelayMs(2, null), 4000);
    assert.strictEqual(retryDelayMs(10, null), 30_000);
    assert.strictEqual(retryDelayMs(1, '5'), 5000);
    assert.strictEqual(retryDelayMs(1, '30'), 30_000);
    assert.strictEqual(retryDelayMs(1, '999'), null, 'a longer wait than the cap gives up');
    assert.strictEqual(retryDelayMs(1, 'soon'), 2000);
  });

  void it(`runs at most ${LLM_MAX_CONCURRENT} calls at once across callers`, async () => {
    const fetchState = gatedFetch();
    const replies = Promise.all(
      Array.from({ length: 12 }, (_, i) => callLlmText(request({ apiKey: 'k', user: `u${i}` }))),
    );
    await waitUntil(() => fetchState.active === LLM_MAX_CONCURRENT);
    fetchState.open();
    assert.deepStrictEqual(await replies, Array(12).fill('x'));
    assert.strictEqual(fetchState.peak, LLM_MAX_CONCURRENT);
  });
});

void describe('llm client — single transport', () => {
  const root = path.join(__dirname, '..', 'lib');
  const client = path.join(root, 'phase4', 'llm-client.ts');
  const tracker = path.join(root, 'utils', 'llm-usage-tracker.ts');
  const patterns = [
    /api\.anthropic\.com/,
    /anthropic-version/,
    /ANTHROPIC_VERSION|ANTHROPIC_ENDPOINT|DEFAULT_MODEL|LLM_API_TIMEOUT_MS/,
    /['"`]claude-(opus|sonnet|haiku|fable)/,
    /recordApiUsage\(/,
  ];
  const callers = [
    'phase2/llm-narrative.ts',
    'phase2/llm-verify.ts',
    'phase2/llm-anomaly.ts',
    'phase3/llm-finding-verify.ts',
    'analyzers/repo/llm-repo-analyzer.ts',
  ].map((f) => path.join(root, f));

  function tsFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return tsFiles(p);
      return e.name.endsWith('.ts') ? [p] : [];
    });
  }

  void it('keeps the Anthropic transport only in lib/phase4/llm-client.ts', () => {
    const hits: string[] = [];
    for (const file of tsFiles(root)) {
      if (file === client || file === tracker) continue;
      fs.readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const timeout = callers.includes(file) && /120_?000/.test(line);
          if (timeout || patterns.some((re) => re.test(line))) hits.push(`${path.relative(root, file)}:${i + 1}: ${line.trim()}`);
        });
    }
    assert.deepStrictEqual(hits, []);
  });
});
