-- lead_summary_latest picks the newest audit of each site and scan type from `audits` first, then
-- reads the summary of those audits only. Before, DISTINCT ON ran over the whole lead_summary view,
-- so the per-audit summaries (scores, findings, facts, stack, checks) were computed for every audit
-- ever loaded and all but the newest thrown away. Same rows and columns as 0011's view.
CREATE OR REPLACE VIEW "lead_summary_latest" AS
SELECT ls.*
FROM (
  SELECT DISTINCT ON (a.site_id, a.mode) a.id
  FROM "audits" a
  WHERE a.status = 'succeeded' AND a.mode IN ('full', 'quick') AND a.source <> 'public'
  ORDER BY a.site_id, a.mode, a.finished_at DESC NULLS LAST, a.id
) latest
JOIN "lead_summary" ls ON ls.audit_id = latest.id;
