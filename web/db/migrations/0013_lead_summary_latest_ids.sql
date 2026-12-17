-- lead_summary_latest picks the newest audit of each site and scan type from `audits` first, then
-- reads the summary of those audits only. Before, DISTINCT ON ran over the whole lead_summary view,
-- so the per-audit summaries (scores, findings, facts, stack, checks) were computed for every audit
-- ever loaded and all but the newest thrown away. A plain join is not enough: the planner folds the
-- view back in and still summarises every audit. The lateral subquery with OFFSET 0 is an
-- optimisation fence, so the summary runs once per newest audit. Same rows and columns as 0011's view.
CREATE OR REPLACE VIEW "lead_summary_latest" AS
SELECT ls.*
FROM (
  SELECT DISTINCT ON (a.site_id, a.mode) a.id
  FROM "audits" a
  WHERE a.status = 'succeeded' AND a.mode IN ('full', 'quick') AND a.source <> 'public'
  ORDER BY a.site_id, a.mode, a.finished_at DESC NULLS LAST, a.id
) latest
CROSS JOIN LATERAL (
  SELECT * FROM "lead_summary" WHERE audit_id = latest.id OFFSET 0
) ls;
