import { it } from 'node:test';
import assert from 'node:assert';
import { ExternalLinksAnalyzer } from '../lib/analyzers/seo/external-links-analyzer';
import { EXTENDED_FIX_RECOMMENDATIONS } from '../lib/scoring/fix-recommendations-extended';
import { SEVERITY } from '../lib/constants';
import type { PageInfo } from '../lib/types';

void it('site-wide pass reports no HIGH suspicious-link finding', () => {
  const page = (rel: string) =>
    ({ links: [{ href: 'https://onlinecasino.com/', rel, text: 'casino' }] }) as unknown as PageInfo;
  const { issues, warnings } = ExternalLinksAnalyzer.analyzeSiteWide(
    { 'https://site.test/a': page(''), 'https://site.test/b': page('nofollow') },
    'https://site.test',
  );

  const findings = [...issues, ...warnings];
  assert.ok(!findings.some((f) => f.message === 'Suspicious external links detected'));
  assert.ok(!findings.some((f) => f.message?.toLowerCase().includes('suspicious') && f.severity === SEVERITY.HIGH));
  assert.ok(!('Suspicious external links detected' in EXTENDED_FIX_RECOMMENDATIONS));
});
