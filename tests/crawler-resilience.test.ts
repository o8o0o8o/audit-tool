import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recordFailure, waitForCircuitClose } from '../lib/crawler/resilience';
import { CRAWL_SETTINGS } from '../lib/constants';
import type { FailureTracker } from '../lib/crawler/crawler-types';

function tracker(): FailureTracker {
  return {
    consecutiveFailures: 0,
    lastFailureTime: 0,
    circuitOpen: false,
    circuitOpenTime: 0,
    paginationNotFoundStreak: new Map(),
  };
}

void describe('circuit breaker wait', () => {
  void it('waits until the cooldown has passed and leaves the circuit closed', async (t) => {
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'log', () => {});
    let clock = 1_000_000;
    t.mock.method(Date, 'now', () => clock);
    const state = tracker();
    for (let i = 0; i < CRAWL_SETTINGS.CIRCUIT_BREAKER_THRESHOLD; i++) recordFailure(state, 'timeout');
    assert.equal(state.circuitOpen, true);

    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    };
    await waitForCircuitClose(
      state,
      () => false,
      sleep,
      () => clock,
    );

    assert.equal(state.circuitOpen, false, 'the wait returns only once the circuit is closed');
    assert.ok(clock - 1_000_000 > CRAWL_SETTINGS.CIRCUIT_BREAKER_COOLDOWN_MS, 'the whole cooldown was waited');
    assert.ok(
      sleeps.every((ms) => ms <= 10_000),
      'waits in steps of at most 10 s',
    );
  });

  void it('returns at once when the circuit is closed', async () => {
    let slept = false;
    await waitForCircuitClose(
      tracker(),
      () => false,
      async () => {
        slept = true;
      },
    );
    assert.equal(slept, false);
  });

  void it('stops waiting when the crawl is stopping', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const state = { ...tracker(), circuitOpen: true, circuitOpenTime: Date.now() };
    let stop = false;
    let sleeps = 0;
    await waitForCircuitClose(
      state,
      () => stop,
      async () => {
        sleeps++;
        stop = true;
      },
    );
    assert.equal(sleeps, 1);
    assert.equal(state.circuitOpen, true);
  });
});
