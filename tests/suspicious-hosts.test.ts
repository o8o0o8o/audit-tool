import { it } from 'node:test';
import assert from 'node:assert';
import { ExternalLinksAnalyzer } from '../lib/analyzers/seo/external-links-analyzer';
import type { PageInfo } from '../lib/types';

void it('suspicious hosts match keywords anywhere in the host', () => {
  const spam = ['onlinecasino.com', '888casino.com', 'cheapviagra.net', 'pornhub.com'];
  const lenders = ['homeloans-co.example', 'creditunion.example'];
  const links = [...spam, ...lenders].map((host) => ({ href: `https://${host}/`, rel: '', text: host }));
  const { issues, info } = ExternalLinksAnalyzer.analyze({ links } as unknown as PageInfo, 'https://site.test/');

  const flagged = info.suspiciousLinks.map((l) => new URL(l.href).hostname);
  const reported = issues
    .filter((i) => i.message === 'Suspicious external link without nofollow')
    .map((i) => /Link to "([^"]+)"/.exec(i.detail ?? '')?.[1]);
  for (const host of spam) {
    assert.ok(flagged.includes(host), `${host} in suspiciousLinks`);
    assert.ok(reported.includes(host), `${host} reported`);
  }
  for (const host of lenders) {
    assert.ok(!flagged.includes(host), `${host} not in suspiciousLinks`);
    assert.ok(!reported.includes(host), `${host} not reported`);
  }
});
