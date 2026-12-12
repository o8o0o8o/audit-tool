/**
 * Run options of the speed presets, with no imports so the platform model (`lib/model/`) can read
 * them too: its time estimate must use the speed the audit will really run at.
 */
export interface PresetRunOptions {
  perf?: boolean;
  saveHtml?: boolean;
  limit?: number;
  concurrency?: number;
}

export const SPEED_PRESET_RUN_OPTIONS: Readonly<Record<'quick' | 'deep', Readonly<PresetRunOptions>>> = {
  quick: { concurrency: 10, limit: 50, perf: false },
  deep: { concurrency: 3, perf: true, saveHtml: true },
};
