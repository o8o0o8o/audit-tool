import { getAudit } from '../../../../../../lib/core/audits';
import { runStatusOf } from '../../../../../../lib/audit-progress';
import { isMainReportName } from '../../../../../../lib/run-status';
import { ctx, handle, requireInternalPrincipal } from '../../../../../../lib/server';

export const dynamic = 'force-dynamic';

/** The live-progress shape the dispatch page polls (RunStatus in lib/audit-progress.ts), from the row. */
export const GET = handle(async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const principal = await requireInternalPrincipal();
  const { id } = await params;
  const a = await getAudit(ctx().db, principal, id);
  const files = a.artifacts.map((f) => {
    const name = f.key.split('/').slice(3).join('/');
    return {
      name,
      url:
        f.kind === 'report_html' && isMainReportName(name)
          ? `/internal/audits/${id}/report`
          : `/internal/audits/${id}/a/${f.id}`,
    };
  });
  return Response.json({
    status: runStatusOf(a.status),
    platformStatus: a.status,
    phase: a.phase,
    // Only once a worker has started: a queued audit has no start time, so it never looks stalled.
    startedAt: a.started_at ?? undefined,
    updatedAt: a.progress.updated_at ?? undefined,
    finishedAt: a.finished_at ?? undefined,
    error: a.error ?? undefined,
    files,
    progress: a.progress.total
      ? {
          processed: a.progress.processed ?? 0,
          total: a.progress.total,
          phase: 'pages',
          updatedAt: a.progress.updated_at ?? undefined,
        }
      : undefined,
  });
});
