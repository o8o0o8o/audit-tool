/**
 * The run settings that change what an audit finds, stored with every history snapshot. Two
 * audits that ran with different settings are not compared: a `--passive` run skips the
 * exposed-file probes (so ".git exposed" would read as fixed), a `--limit=50` run sees fewer
 * pages than a full one, a `--perf` run measures what a run without it does not.
 *
 * Read from the run's results (in memory) or its `metadata.json.gz`, which carry the same keys:
 * `crawlProfile.perf`, `passive`, `publicProfile`, `visual`, `agentic` (written only when off),
 * `limit` (only when set) and `pageCap` (only when the cap stopped the crawl).
 *
 * Report-only choices (`--preset` sections, `--checks`, `--no-score`) are not settings here:
 * they filter the report, and the snapshot is taken from the unfiltered audit. A speed preset
 * counts through what it sets (`quick` = `--limit=50`, `deep` = `--perf`).
 */
export interface RunSettings {
  /** `--perf` (lab performance run). Absent when the run recorded no crawl profile: unknown. */
  perf?: boolean;
  /** `--passive` / `--lead`: no probes beyond reading published pages. */
  passive: boolean;
  /** `--profile=public`: no JS-secrets scan, no subdomain-takeover check. */
  publicProfile: boolean;
  /** `--visual`: UI defect checks. */
  visual: boolean;
  /** Agentic browsing checks (on unless `--no-agentic`). */
  agentic: boolean;
  /** `--limit`: sitemap pages allowed; null = no limit. */
  limit: number | null;
  /** The page cap that stopped the crawl (`--max-pages`); null = the cap did not cut the crawl. */
  pageCap: number | null;
}

const SETTING_LABELS: Record<keyof RunSettings, string> = {
  perf: '--perf',
  passive: '--passive',
  publicProfile: '--profile=public',
  visual: '--visual',
  agentic: 'agentic checks',
  limit: '--limit',
  pageCap: 'page cap (--max-pages)',
};

const positiveOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** The settings of a run, from its results or its metadata (see the keys above). */
export function runSettingsOf(run: object | null | undefined): RunSettings {
  const r = (run ?? {}) as {
    crawlProfile?: { perf?: unknown } | null;
    passive?: unknown;
    publicProfile?: unknown;
    visual?: unknown;
    agentic?: unknown;
    limit?: unknown;
    pageCap?: { cap?: unknown } | null;
  };
  const perf = r.crawlProfile && typeof r.crawlProfile === 'object' ? r.crawlProfile.perf === true : undefined;
  return {
    ...(perf === undefined ? {} : { perf }),
    passive: r.passive === true,
    publicProfile: r.publicProfile === true,
    visual: r.visual === true,
    agentic: r.agentic !== false,
    limit: positiveOrNull(r.limit),
    pageCap: positiveOrNull(r.pageCap?.cap),
  };
}

/** The settings a snapshot stored; null when it was saved before settings were recorded. */
export function snapshotSettings(snapshot: object | null | undefined): Partial<RunSettings> | null {
  const s = (snapshot as { settings?: unknown } | null | undefined)?.settings;
  return s && typeof s === 'object' ? (s as Partial<RunSettings>) : null;
}

/**
 * The settings two runs differ in, as flag names. A setting either side did not record is not
 * compared, so a snapshot saved before settings were recorded differs in nothing.
 */
export function settingsDifferences(
  a: Partial<RunSettings> | null | undefined,
  b: Partial<RunSettings> | null | undefined,
): string[] {
  if (!a || !b) return [];
  const out: string[] = [];
  for (const key of Object.keys(SETTING_LABELS) as Array<keyof RunSettings>) {
    const x = a[key];
    const y = b[key];
    if (x === undefined || y === undefined) continue;
    if (x !== y) out.push(SETTING_LABELS[key]);
  }
  return out;
}

/** How two snapshots' settings compare: `same`, `different` (with the flags) or `unknown` (one side never recorded them). */
export function compareRunSettings(
  a: object | null | undefined,
  b: object | null | undefined,
): { status: 'same' | 'different' | 'unknown'; differences: string[] } {
  const sa = snapshotSettings(a);
  const sb = snapshotSettings(b);
  if (!sa || !sb) return { status: 'unknown', differences: [] };
  const differences = settingsDifferences(sa, sb);
  return { status: differences.length > 0 ? 'different' : 'same', differences };
}

/** True unless both snapshots recorded settings and they differ. */
export function settingsComparable(a: object | null | undefined, b: object | null | undefined): boolean {
  return compareRunSettings(a, b).status !== 'different';
}

export function differentSettingsNote(differences: string[]): string {
  return `Different settings (${differences.join(', ')}): these two audits did not run the same checks on the same pages, so no changes between them are shown.`;
}

export const SETTINGS_UNKNOWN_NOTE =
  'One of these audits was saved before run settings were recorded: if the two ran with different settings, part of a change may come from that.';
