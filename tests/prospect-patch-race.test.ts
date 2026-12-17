import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Db } from '../web/db/client';
import type { prospects } from '../web/db/schema';
import { CoreError } from '../web/lib/core/errors';
import { internalPrincipal } from '../web/lib/core/principal';
import { patchProspect } from '../web/lib/core/prospects';

type Row = typeof prospects.$inferSelect;

const prospect = (over: Partial<Row> = {}): Row =>
  ({
    id: randomUUID(),
    company: 'Acme',
    website: 'https://acme.example',
    registrableDomains: ['acme.example'],
    fitScore: 5,
    stage: 'new',
    stageAt: new Date('2026-01-01T00:00:00Z'),
    doNotContact: false,
    hasAudit: null,
    owner: null,
    notes: null,
    extra: {},
    ...over,
  }) as Row;

/**
 * A Db stand-in: selects of whole rows and the update return queued results; inserts are recorded.
 * The do_not_contact sibling lookup (a select of `{ id }`) answers `markedSibling`; a transaction
 * runs on the same stand-in and the domain locks (`execute`) are counted.
 */
function fakeDb(selects: Row[][], updated: Row[], markedSibling = false) {
  const inserts: unknown[] = [];
  const wheres: unknown[] = [];
  const locks: unknown[] = [];
  const db: Record<string, unknown> = {
    transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    execute: async (q: unknown) => void locks.push(q),
    select: (fields?: unknown) => ({
      from: () => ({
        where: (): unknown =>
          fields
            ? { limit: async () => (markedSibling ? [{ id: randomUUID() }] : []) }
            : Promise.resolve(selects.shift() ?? []),
      }),
    }),
    update: () => ({
      set: () => ({
        where: (cond: unknown) => {
          wheres.push(cond);
          return { returning: async () => updated };
        },
      }),
    }),
    insert: () => ({ values: async (v: unknown) => void inserts.push(v) }),
  };
  return { db: db as unknown as Db, inserts, wheres, locks };
}

/** Column names a where condition refers to. */
function columnsIn(chunk: unknown): string[] {
  if (!chunk || typeof chunk !== 'object') return [];
  const c = chunk as { queryChunks?: unknown[]; table?: unknown; name?: string };
  if (c.queryChunks) return c.queryChunks.flatMap(columnsIn);
  return c.table && c.name ? [c.name] : [];
}

void test('race: row became do_not_contact before the write', async () => {
  const row = prospect();
  const { db, inserts, wheres } = fakeDb([[row], [{ ...row, doNotContact: true }]], []);
  await assert.rejects(
    patchProspect(db, internalPrincipal(), row.id, { notes: 'hi' }),
    (e: unknown) => e instanceof CoreError && e.code === 'do_not_contact',
  );
  assert.equal(inserts.length, 0);
  assert.ok(columnsIn(wheres[0]).includes('do_not_contact'));
});

void test('race: row deleted before the write', async () => {
  const row = prospect();
  const { db, inserts } = fakeDb([[row], []], []);
  await assert.rejects(
    patchProspect(db, internalPrincipal(), row.id, { notes: 'hi' }),
    (e: unknown) => e instanceof CoreError && e.code === 'not_found',
  );
  assert.equal(inserts.length, 0);
});

void test('ordinary: edit returns the row and logs prospect_edit', async () => {
  const row = prospect();
  const { db, inserts } = fakeDb([[row]], [{ ...row, notes: 'hi' }]);
  const view = await patchProspect(db, internalPrincipal(), row.id, { notes: 'hi' });
  assert.equal(view.notes, 'hi');
  assert.deepEqual(
    inserts.map((v) => (v as { action: string }).action),
    ['prospect_edit'],
  );
});

void test('ordinary: a patch setting do_not_contact logs prospect_do_not_contact', async () => {
  const row = prospect();
  const { db, inserts } = fakeDb([[row]], [{ ...row, stage: 'do_not_contact', doNotContact: true }]);
  const view = await patchProspect(db, internalPrincipal(), row.id, { stage: 'do_not_contact' });
  assert.equal(view.do_not_contact, true);
  assert.deepEqual(
    inserts.map((v) => (v as { action: string }).action),
    ['prospect_do_not_contact'],
  );
});

void test('another prospect of the same domain is do_not_contact: refused unless the write marks this one too', async () => {
  const row = prospect();
  const refused = fakeDb([[row]], [{ ...row, notes: 'hi' }], true);
  await assert.rejects(
    patchProspect(refused.db, internalPrincipal(), row.id, { notes: 'hi' }),
    (e: unknown) => e instanceof CoreError && e.code === 'do_not_contact',
  );
  assert.equal(refused.wheres.length, 0, 'no update was attempted');
  assert.equal(refused.locks.length, 1, 'the domain was locked before the sibling check');
  const marking = fakeDb([[row]], [{ ...row, stage: 'do_not_contact', doNotContact: true }], true);
  const view = await patchProspect(marking.db, internalPrincipal(), row.id, { stage: 'do_not_contact' });
  assert.equal(view.do_not_contact, true);
});
