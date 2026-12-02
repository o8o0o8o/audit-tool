import { it } from 'node:test';
import assert from 'node:assert';
import { ExternalLinksAnalyzer } from '../lib/analyzers/seo/external-links-analyzer';
import { SEVERITY } from '../lib/constants';
import type { PageInfo } from '../lib/types';

void it('per-link suspicious finding is LOW and skips nofollow links', () => {
  const suspiciousFindings = (rel: string) => {
    const links = [{ href: 'https://onlinecasino.com/', rel, text: 'casino' }];
    const { issues } = ExternalLinksAnalyzer.analyze({ links } as unknown as PageInfo, 'https://site.test/');
    return issues.filter((i) => i.message === 'Suspicious external link without nofollow');
  };

  const followed = suspiciousFindings('');
  assert.strictEqual(followed.length, 1);
  assert.strictEqual(followed[0].severity, SEVERITY.LOW);
  assert.strictEqual(suspiciousFindings('nofollow').length, 0);
});
