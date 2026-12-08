import { describe, it } from 'node:test';
import assert from 'node:assert';
import { CSPQualityAnalyzer } from '../lib/analyzers/security/csp-quality-analyzer';
import type { PageInfo } from '../lib/types';

const csp = (policy: string) =>
  CSPQualityAnalyzer.analyze({ responseHeaders: { 'content-security-policy': policy } } as unknown as PageInfo, '');

void describe('CSP quality: what the browser actually enforces', () => {
  void it("does not flag 'unsafe-inline' next to a nonce, a hash or 'strict-dynamic'", () => {
    for (const policy of [
      "default-src 'self'; script-src 'self' 'nonce-r4nd0m' 'unsafe-inline'",
      "default-src 'self'; script-src 'self' 'sha256-abc=' 'unsafe-inline'",
      "default-src 'self'; script-src 'strict-dynamic' 'nonce-r4nd0m' 'unsafe-inline' https: *",
    ]) {
      const r = csp(policy);
      assert.deepStrictEqual(r.info.dangerousDirectives, [], policy);
      assert.strictEqual(r.issues.length, 0, policy);
    }
  });

  void it("still flags 'unsafe-eval' when a nonce is present", () => {
    const r = csp("default-src 'self'; script-src 'nonce-r4nd0m' 'unsafe-inline' 'unsafe-eval'");
    assert.deepStrictEqual(
      r.info.dangerousDirectives.map((d) => d.value),
      ["'unsafe-eval'"],
    );
  });

  void it('reports one weak script-src once, not again for script-src-elem / -attr', () => {
    const r = csp("default-src 'self'; script-src 'self' 'unsafe-inline'");
    assert.deepStrictEqual(
      r.info.dangerousDirectives.map((d) => `${d.directive} ${d.value}`),
      ["script-src 'unsafe-inline'"],
    );
  });

  void it('lets script-src-elem fall back to script-src before default-src', () => {
    // default-src is weak but script-src (the fallback of script-src-elem) is strict.
    const r = csp("default-src 'self' 'unsafe-inline'; script-src 'self'; script-src-attr 'none'");
    assert.deepStrictEqual(r.info.dangerousDirectives, []);
  });
});
