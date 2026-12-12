import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GATE_MOVES_STAGES, MAX_INCONCLUSIVE_GATES, canMove, inconclusiveGateValues } from '../lib/leads/stages';

void describe('a second inconclusive gate run', () => {
  void it('covers exactly the scan part of the lifecycle', () => {
    assert.deepEqual(
      [...GATE_MOVES_STAGES].sort(),
      ['failed', 'fingerprinted', 'new', 'no_teaser', 'parked', 'scanned', 'selected', 'teaser_ready'],
    );
  });

  for (const stage of GATE_MOVES_STAGES.filter((s) => s !== 'teaser_ready')) {
    void it(`moves ${stage} to unreadable, a move the stage table allows`, () => {
      const record = {
        website: 'x.example',
        stage,
        fingerprinted_at: '2026-01-01',
        gate_attempts: String(MAX_INCONCLUSIVE_GATES - 1),
      };
      const values = inconclusiveGateValues(record, 'blocked', { disclosure: false });
      assert.equal(values.stage, 'unreadable');
      assert.ok(canMove(stage, 'unreadable'));
    });
  }
});
