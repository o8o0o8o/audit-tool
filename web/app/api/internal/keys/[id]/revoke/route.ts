import { revokeClientKey } from '../../../../../../lib/core/keys';
import { ctx, handle, requireInternalPrincipal } from '../../../../../../lib/server';

export const dynamic = 'force-dynamic';

export const POST = handle(async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const principal = await requireInternalPrincipal();
  const { id } = await params;
  await revokeClientKey(ctx().db, principal, id);
  return Response.json({ ok: true });
});
