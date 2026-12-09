import { describe, it } from 'node:test';
import assert from 'node:assert';
import { siteCookieDomains } from '../lib/analyzers/site-checks/site-probes';
import type { PageInfo } from '../lib/types';

const cookie = (domain: string, isThirdParty: boolean) => ({
  name: 'c',
  domain,
  isThirdParty,
  secure: true,
  httpOnly: true,
  sameSite: 'Lax',
  expires: 0,
});

void describe('CORS probe input', () => {
  void it('passes only first-party cookie domains, without the leading dot', () => {
    const pages = {
      a: { consentData: { cookies: [cookie('.example.com', false), cookie('.doubleclick.net', true)] } },
      b: { consentData: { cookies: [cookie('www.example.com', false)] } },
      c: {},
    } as unknown as Record<string, PageInfo>;
    assert.deepStrictEqual(siteCookieDomains(pages).sort(), ['example.com', 'www.example.com']);
  });
});
