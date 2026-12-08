/**
 * Optional LLM narrative pass for Phase 2.
 *
 * Replaces the templated `**Analysis.** N findings...` line in each section
 * with 2–3 sentences of richer prose anchored in the actual findings list.
 * Everything else (severity pills, counts, example bullets, screenshots)
 * stays untouched — the LLM's surface area is intentionally tiny.
 *
 * Design:
 *   • Transport: the shared client in lib/phase4/llm-client.ts. Two transports,
 *     auto-selected so a key is never required: with
 *     `ANTHROPIC_API_KEY` it POSTs to the API; otherwise, if the `claude` CLI is
 *     on PATH it spawns it headless (keyless, using the user's login). Returns
 *     null only when neither is available, or on any failure.
 *   • Disk-cached by SHA of (model, system, user, findings) so re-runs are free.
 *   • Returns null on any failure so the caller falls back to templated text.
 *
 * Cost: at Sonnet pricing (~$3/M input, $15/M output), each section call is
 * roughly $0.005 (200 input tokens, 100 output). A typical audit runs the
 * pass for 4–6 sections → ~$0.02–$0.03 per audit. Prompt caching is not
 * useful here since each section's findings are unique per audit.
 */

import { callLlmText, resolveLlmTransport } from '../phase4/llm-client';

export interface NarrativeRequest {
  sectionTitle: string;
  /** Compact findings summary the LLM works from. */
  findings: Array<{
    message: string;
    severity: string;
    count: number;
    exampleUrl?: string;
  }>;
  /** Optional cache directory; if set, prompts and replies are persisted. */
  cacheDir?: string;
  /** Optional model override. */
  model?: string;
  /** Optional API key override; defaults to ANTHROPIC_API_KEY env var. */
  apiKey?: string;
  /** Optional verbose flag to log API errors. */
  verbose?: boolean;
}

const SYSTEM_PROMPT = `You write the short "Analysis" paragraph that opens each section of a web technical audit report.

Tone: terse, factual, professional. Match the voice of an experienced engineer briefing another engineer — no marketing words, no superlatives, no padding.

Length: 2–3 sentences, ~60 words max. Never longer.

Rules:
- Only use the findings you are given. Do not invent metrics, page counts, or fixes.
- Lead with the most important pattern you see in the list (e.g. "Most performance issues concentrate on case-study pages").
- The reader will see the per-finding list right after your paragraph — do not enumerate findings or repeat their titles.
- Do not start with "This section" or "In this audit". Open with substance.
- Plain prose. No bullets, no headings, no markdown emphasis.`;

function buildUserPrompt(req: NarrativeRequest): string {
  const sev = (s: string) => s.toUpperCase().padEnd(8);
  const list = req.findings
    .slice(0, 30)
    .map(
      (f) =>
        `${sev(f.severity)} ${f.count.toString().padStart(4)}× — ${f.message}${f.exampleUrl ? `  (e.g. ${f.exampleUrl})` : ''}`,
    )
    .join('\n');
  return `Section: ${req.sectionTitle}\n\nFindings (severity, occurrence count, message):\n${list}\n\nWrite the Analysis paragraph.`;
}

/**
 * Generate a rich Analysis paragraph for one section, or null on failure.
 *
 * Transport priority: the Anthropic API when a key is present, otherwise the
 * keyless `claude` CLI when it is available (shared with the verify/anomaly
 * passes). Returns null when neither is reachable so the caller keeps templated
 * prose. API and CLI replies are cached under distinct keys.
 */
export async function generateSectionAnalysis(req: NarrativeRequest): Promise<string | null> {
  const transport = resolveLlmTransport(req.apiKey);
  if (!transport) return null;
  const text = await callLlmText({
    system: SYSTEM_PROMPT,
    user: buildUserPrompt(req),
    category: 'narrative',
    cacheDir: req.cacheDir,
    cacheTag: 'narrative',
    maxTokens: 250,
    model: req.model,
    apiKey: req.apiKey,
    verbose: req.verbose,
  });
  return transport.useCli ? extractParagraph(text) : text;
}

/**
 * Normalise a CLI reply into a clean paragraph: trim, drop any accidental
 * markdown fences the headless model might wrap prose in, collapse to null when
 * empty. The API path returns prose directly so it skips this.
 */
function extractParagraph(raw: string | null): string | null {
  if (!raw) return null;
  const text = raw
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return text || null;
}
