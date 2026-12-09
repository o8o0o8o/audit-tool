import { describe, it } from 'node:test';
import assert from 'node:assert';
import { auditChildEnv, guardedHostEnv, guardedHostFor } from '../lib/platform-worker/env';

void describe('guarded host env', () => {
  void it('normalises the host for the audit child', () => {
    assert.deepStrictEqual(guardedHostEnv('Example.com.'), { AUDIT_GUARDED_HOST: 'example.com' });
    assert.deepStrictEqual(guardedHostEnv(undefined), {});
  });

  void it('reaches the audit child environment', () => {
    const env = auditChildEnv({ PATH: '/bin' }, { llm: false, verify: false, contentResearch: false }, guardedHostEnv('new.example'));
    assert.strictEqual(env.AUDIT_GUARDED_HOST, 'new.example');
  });

  void it('is the host the redirects land on, else the audit host', () => {
    assert.strictEqual(guardedHostFor('new.example', 'old.example'), 'new.example');
    assert.strictEqual(guardedHostFor(null, 'old.example'), 'old.example');
  });
});
