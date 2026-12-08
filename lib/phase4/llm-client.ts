/**
 * The one LLM transport of the audit (Phase 2/3/4 passes and the repo analyzer).
 *
 *   • With `ANTHROPIC_API_KEY` it POSTs to the Anthropic API; otherwise, if the
 *     `claude` CLI is on PATH it spawns it headless (keyless, user's login).
 *   • Low-effort policy: no extended thinking on the API; the CLI inherits the
 *     user's default model with no override.
 *   • Returns null on any failure so callers fall back to deterministic output.
 *
 * Every LLM call of the audit goes through here; usage is recorded against the
 * caller's LLM category.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { callClaudeCli, isClaudeCliAvailable } from '../phase2/claude-cli';
import { recordApiUsage, recordCacheHit, type ApiUsage, type LlmCategory } from '../utils/llm-usage-tracker';

const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com/v1/messages';
const LLM_API_TIMEOUT_MS = 120_000;
const DEFAULT_MODEL = 'claude-sonnet-4-6';
const ANTHROPIC_VERSION = '2023-06-01';

/** Read at call time so tests can stand in for the CLI. */
export const llmClientDeps = { isClaudeCliAvailable, callClaudeCli };

export function llmTransportAvailable(): boolean {
  return !!process.env.ANTHROPIC_API_KEY || llmClientDeps.isClaudeCliAvailable();
}

export type LlmTransportChoice = { apiKey: string; useCli: false } | { apiKey: null; useCli: true };

/** An API key (explicit, then `ANTHROPIC_API_KEY`) wins over the CLI; null when neither is there. */
export function resolveLlmTransport(apiKey?: string | null): LlmTransportChoice | null {
  const key = apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (key) return { apiKey: key, useCli: false };
  return llmClientDeps.isClaudeCliAvailable() ? { apiKey: null, useCli: true } : null;
}

export interface LlmImage {
  data: string;
  mediaType: string;
}

export interface LlmJsonRequest {
  system: string;
  user: string;
  category: LlmCategory;
  cacheDir?: string;
  /** Cache namespace so different call sites don't collide. */
  cacheTag: string;
  /** Extra inputs that change the answer, e.g. the image bytes. */
  cacheKeyParts?: string[];
  cacheExt?: 'txt' | 'json';
  maxTokens?: number;
  /** API model, or the CLI's `--model`; the CLI otherwise uses the user's default. */
  model?: string;
  apiKey?: string | null;
  /** Sent only over the API; the CLI is text-only. */
  image?: LlmImage | null;
  /** Use only this transport; null when it is not reachable. */
  transport?: 'api' | 'cli';
  verbose?: boolean;
}

function cacheKey(parts: string[]): string {
  const hash = crypto.createHash('sha256');
  parts.forEach((part, i) => {
    if (i > 0) hash.update('\0');
    hash.update(part);
  });
  return hash.digest('hex');
}

async function callAnthropicApi(req: LlmJsonRequest, apiKey: string, model: string): Promise<string | null> {
  const content = req.image
    ? [
        { type: 'image', source: { type: 'base64', media_type: req.image.mediaType, data: req.image.data } },
        { type: 'text', text: req.user },
      ]
    : req.user;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_API_TIMEOUT_MS);
  try {
    const res = await fetch(ANTHROPIC_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model,
        max_tokens: req.maxTokens ?? 1500,
        system: req.system,
        messages: [{ role: 'user', content }],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      if (req.verbose) {
        const body = await res.text().catch(() => '');
        console.warn(`${req.category} LLM HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      return null;
    }
    const json = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
      model?: string;
      usage?: ApiUsage;
    };
    recordApiUsage(req.category, json.model ?? model, json.usage);
    return json.content?.find((c) => c.type === 'text')?.text?.trim() ?? null;
  } catch (error: unknown) {
    if (req.verbose) console.warn(`${req.category} LLM failed: ${(error as Error).message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function pickTransport(req: LlmJsonRequest): LlmTransportChoice | null {
  if (req.transport === 'cli') {
    return llmClientDeps.isClaudeCliAvailable() ? { apiKey: null, useCli: true } : null;
  }
  const choice = resolveLlmTransport(req.apiKey);
  if (req.transport === 'api' && choice?.useCli) return null;
  return choice;
}

function cacheKeyFor(req: LlmJsonRequest, transport: LlmTransportChoice): string {
  const model = transport.useCli ? (req.model ?? 'default') : (req.model ?? DEFAULT_MODEL);
  const hash = cacheKey([req.cacheTag, model, req.system, req.user, ...(req.cacheKeyParts ?? [])]);
  return `${transport.useCli ? 'cli-' : ''}${hash}`;
}

/** Cache file path for this call, or null when caching is off or the dir cannot be made. */
function openCacheFile(req: LlmJsonRequest, key: string): string | null {
  if (!req.cacheDir) return null;
  try {
    fs.mkdirSync(req.cacheDir, { recursive: true });
    return path.join(req.cacheDir, `${key}.${req.cacheExt ?? 'txt'}`);
  } catch {
    return null;
  }
}

function readCache(cacheFile: string): string | null {
  try {
    return fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, 'utf8') : null;
  } catch {
    return null;
  }
}

function writeCache(cacheFile: string, text: string): void {
  try {
    fs.writeFileSync(cacheFile, text);
  } catch {
    // best effort
  }
}

function callTransport(req: LlmJsonRequest, transport: LlmTransportChoice): Promise<string | null> {
  if (transport.useCli) {
    return llmClientDeps.callClaudeCli(
      `${req.system}\n\n${req.user}`,
      req.model,
      req.verbose ?? false,
      undefined,
      req.category,
    );
  }
  return callAnthropicApi(req, transport.apiKey, req.model ?? DEFAULT_MODEL);
}

/**
 * Run one LLM call and return its raw text reply, or null. Disk-cached by SHA of
 * (tag, model, system, user, extra parts) under distinct API/CLI keys. Callers
 * parse JSON defensively via {@link extractJson}.
 */
export async function callLlmText(req: LlmJsonRequest): Promise<string | null> {
  const transport = pickTransport(req);
  if (!transport) return null;

  const cacheFile = openCacheFile(req, cacheKeyFor(req, transport));
  const cached = cacheFile ? readCache(cacheFile) : null;
  if (cached !== null) {
    recordCacheHit(req.category);
    return cached;
  }

  const text = await callTransport(req, transport);
  if (!text) return null;
  if (cacheFile) writeCache(cacheFile, text);
  return text;
}

/**
 * Pull the first JSON value (object or array) out of an LLM reply, tolerating
 * markdown fences and surrounding prose. Returns null on anything unparseable.
 */
export function extractJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  const stripped = raw.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/i, '').trim();
  const candidates: string[] = [stripped];
  // A balanced object/array slice handles prose/trailing text around the JSON
  // (e.g. "Here you go: {...} done"). Whichever bracket appears first wins.
  const firstObj = stripped.indexOf('{');
  const firstArr = stripped.indexOf('[');
  if (firstObj >= 0 && (firstArr < 0 || firstObj < firstArr)) {
    const slice = sliceBalanced(stripped, '{', '}');
    if (slice) candidates.push(slice);
  } else if (firstArr >= 0) {
    const slice = sliceBalanced(stripped, '[', ']');
    if (slice) candidates.push(slice);
  }
  for (const c of candidates) {
    try {
      return JSON.parse(c) as T;
    } catch {
      // try next candidate
    }
  }
  return null;
}

/** Extract the first balanced `open…close` span, respecting string literals. */
function sliceBalanced(s: string, open: string, close: string): string | null {
  const start = s.indexOf(open);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}
