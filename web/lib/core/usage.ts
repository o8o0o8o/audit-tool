/**
 * Usage per user, counted from the `audits` rows: no table of its own. A user is a person who logs
 * in to /internal (`audits.created_by_admin_id`: audits from the form and from their personal MCP
 * key), an API client (`created_by_client_id`), or, for
 * audits that name neither, their source (public scans, the pipeline, scripts).
 *
 * Counts cover audits that still exist: deleting a site deletes its audits and their usage with it.
 * Pages are the pages an audit loaded, which the audit row keeps after its page data is deleted.
 */
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { admins, apiClients, audits } from '../../db/schema';
import { requireInternal, type Principal } from './principal';

export interface UsageRow {
  user_kind: 'admin' | 'client' | 'other';
  /** Admin's email, API client's name, or the source for audits with no user. */
  user: string;
  name: string | null;
  audits: number;
  websites: number;
  pages: number;
  /** Audits by type. */
  full: number;
  quick: number;
  page: number;
  succeeded: number;
  failed: number;
  last_audit_at: string | null;
}

export const USAGE_DEFAULT_DAYS = 30;

const DAY_MS = 86400_000;
const parseDay = (v: string | undefined) =>
  v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
    ? new Date(`${v}T00:00:00Z`)
    : undefined;

/**
 * The usage page's dates (`YYYY-MM-DD`, UTC, both days included) as the range `usageByUser` counts,
 * whose end is exclusive: the `to` day runs to the next midnight, so its audits are counted.
 */
export function usageRangeFromDays(q: { from?: string; to?: string }): { from?: Date; to?: Date } {
  const to = parseDay(q.to);
  return { from: parseDay(q.from), to: to ? new Date(to.getTime() + DAY_MS) : undefined };
}

/** The last day a range covers, `YYYY-MM-DD`: the day before an exclusive midnight end. */
export function lastDayOf(toIso: string): string {
  return new Date(Date.parse(toIso) - 1).toISOString().slice(0, 10);
}

/** Usage between `from` (inclusive) and `to` (exclusive), by the audit's creation time; busiest first. */
export async function usageByUser(
  db: Db,
  principal: Principal,
  range: { from?: Date; to?: Date } = {},
  now = new Date(),
): Promise<{ from: string; to: string; rows: UsageRow[] }> {
  requireInternal(principal);
  const to = range.to ?? now;
  const from = range.from ?? new Date(to.getTime() - USAGE_DEFAULT_DAYS * 86400_000);
  const count = (cond: ReturnType<typeof sql>) => sql<number>`count(*) filter (where ${cond})::int`;
  const rows = await db
    .select({
      adminId: audits.createdByAdminId,
      // An audit that names a person counts as theirs, whether it came from the form or their key.
      clientId: sql<string | null>`case when ${audits.createdByAdminId} is null then ${audits.createdByClientId} end`,
      source: sql<string>`case when ${audits.createdByAdminId} is null and ${audits.createdByClientId} is null then ${audits.source} end`,
      email: admins.email,
      adminName: admins.name,
      clientName: sql<string | null>`case when ${audits.createdByAdminId} is null then ${apiClients.name} end`,
      audits: sql<number>`count(*)::int`,
      websites: sql<number>`count(distinct ${audits.siteId})::int`,
      pages: sql<number>`coalesce(sum(${audits.pagesProcessed}), 0)::int`,
      full: count(sql`${audits.mode} = 'full'`),
      quick: count(sql`${audits.mode} = 'quick'`),
      page: count(sql`${audits.mode} = 'page'`),
      succeeded: count(sql`${audits.status} = 'succeeded'`),
      failed: count(sql`${audits.status} = 'failed'`),
      last: sql<Date | null>`max(${audits.createdAt})`,
    })
    .from(audits)
    .leftJoin(admins, eq(admins.id, audits.createdByAdminId))
    .leftJoin(apiClients, eq(apiClients.id, audits.createdByClientId))
    .where(and(gte(audits.createdAt, from), lt(audits.createdAt, to)))
    .groupBy(
      audits.createdByAdminId,
      sql`case when ${audits.createdByAdminId} is null then ${audits.createdByClientId} end`,
      sql`case when ${audits.createdByAdminId} is null and ${audits.createdByClientId} is null then ${audits.source} end`,
      admins.email,
      admins.name,
      sql`case when ${audits.createdByAdminId} is null then ${apiClients.name} end`,
    )
    .orderBy(desc(sql`coalesce(sum(${audits.pagesProcessed}), 0)`), desc(sql`count(*)`));
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    rows: rows.map((r) => ({
      user_kind: r.adminId ? 'admin' : r.clientId ? 'client' : 'other',
      user: r.adminId
        ? (r.email ?? 'deleted admin')
        : r.clientId
          ? (r.clientName ?? 'deleted client')
          : (r.source ?? 'internal'),
      name: r.adminId ? r.adminName : null,
      audits: r.audits,
      websites: r.websites,
      pages: r.pages,
      full: r.full,
      quick: r.quick,
      page: r.page,
      succeeded: r.succeeded,
      failed: r.failed,
      last_audit_at: r.last ? new Date(r.last).toISOString() : null,
    })),
  };
}
