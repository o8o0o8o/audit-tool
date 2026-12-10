/**
 * API key management (design §5 "Scopes"): exists only in the internal app, not as a scope. Each
 * function takes the caller's principal, refuses anything but an internal session, and logs the
 * change under the person's own label. The key itself is shown once, by `createClientKey`.
 */
import { desc, eq, isNull, and } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client';
import { actionLog, apiClients } from '../../db/schema';
import { createApiKey } from './auth';
import { CoreError } from './errors';
import { parseScopes, principalLabel, requireInternal, type Principal } from './principal';
import { assertWebhookUrl } from './webhooks';

export const CreateKeyInput = z.object({
  name: z.string().trim().min(1, 'name is required').max(100),
  /** Comma-separated, as the form sends them. */
  scopes: z.string().default(''),
  rate: z.coerce.number().int().min(1).max(100_000).nullish(),
  webhookUrl: z.string().trim().max(2000).nullish(),
});

export async function listClientKeys(db: Db, principal: Principal) {
  requireInternal(principal);
  return db
    .select({
      id: apiClients.id,
      name: apiClients.name,
      scopes: apiClients.scopes,
      rateLimitPerHour: apiClients.rateLimitPerHour,
      webhookUrl: apiClients.webhookUrl,
      createdAt: apiClients.createdAt,
      revokedAt: apiClients.revokedAt,
    })
    .from(apiClients)
    .orderBy(desc(apiClients.createdAt));
}

export async function createClientKey(
  db: Db,
  principal: Principal,
  raw: unknown,
  opts: { allowPrivateWebhook?: boolean; now?: Date } = {},
): Promise<{ id: string; key: string; webhookSecret: string | null }> {
  requireInternal(principal);
  const parsed = CreateKeyInput.safeParse(raw ?? {});
  if (!parsed.success) throw new CoreError('invalid_input', parsed.error.issues.map((i) => i.message).join('; '));
  const input = parsed.data;
  let scopes;
  try {
    scopes = parseScopes(input.scopes);
  } catch (err) {
    throw new CoreError('invalid_input', (err as Error).message);
  }
  const webhookUrl = input.webhookUrl || null;
  if (webhookUrl) {
    try {
      assertWebhookUrl(webhookUrl, !!opts.allowPrivateWebhook);
    } catch (err) {
      throw new CoreError('invalid_input', (err as Error).message);
    }
  }
  const res = await createApiKey(db, {
    name: input.name,
    scopes,
    rateLimitPerHour: input.rate ?? 60,
    webhookUrl,
  });
  await db.insert(actionLog).values({
    principal: principalLabel(principal),
    action: 'key_created',
    target: `${input.name} (${res.id})`,
    at: opts.now ?? new Date(),
  });
  return res;
}

export async function revokeClientKey(
  db: Db,
  principal: Principal,
  rawId: string,
  now = new Date(),
): Promise<{ id: string; revoked: boolean }> {
  requireInternal(principal);
  const id = z.uuid().safeParse(rawId);
  if (!id.success) throw new CoreError('not_found', 'key not found');
  const [known] = await db.select({ id: apiClients.id }).from(apiClients).where(eq(apiClients.id, id.data));
  if (!known) throw new CoreError('not_found', 'key not found');
  const done = await db
    .update(apiClients)
    .set({ revokedAt: now })
    .where(and(eq(apiClients.id, id.data), isNull(apiClients.revokedAt)))
    .returning({ id: apiClients.id });
  if (done.length)
    await db
      .insert(actionLog)
      .values({ principal: principalLabel(principal), action: 'key_revoked', target: id.data, at: now });
  return { id: id.data, revoked: done.length > 0 };
}
