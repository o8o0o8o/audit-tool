import { createClientKey, listClientKeys } from '../../../../lib/core/keys';
import { ctx, handle, readJson, requireInternalPrincipal } from '../../../../lib/server';

export const dynamic = 'force-dynamic';

export const GET = handle(async () => {
  const principal = await requireInternalPrincipal();
  return Response.json({ keys: await listClientKeys(ctx().db, principal) });
});

/** API key management exists only in the internal app (design §5 "Scopes"). The key is shown once. */
export const POST = handle(async (request: Request) => {
  const principal = await requireInternalPrincipal();
  const { db, platform } = ctx();
  const res = await createClientKey(db, principal, await readJson(request), {
    allowPrivateWebhook: platform.mode === 'local',
  });
  return Response.json(res);
});
