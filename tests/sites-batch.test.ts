import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectBatchSites } from '../lib/sites-batch';

const lookup = async (host: string) => {
  if (host === 'acme.com') return { address: '203.0.113.1', family: 4 };
  const code = host === 'flaky.example' ? 'ETIMEOUT' : 'ENOTFOUND';
  throw Object.assign(new Error(code), { code });
};

void test('selectBatchSites: lines whose host cannot be found are skipped with a warning', async (t) => {
  process.env.SEO_AUDIT_ALLOW_PRIVATE = '1';
  t.after(() => delete process.env.SEO_AUDIT_ALLOW_PRIVATE);
  const warn = t.mock.method(console, 'warn', () => {});

  const urls = await selectBatchSites(
    ['https://bejamas', 'https://no-such-host.example', 'https://acme.com', 'http://localhost:3000', 'https://flaky.example'],
    { lookup },
  );

  assert.deepEqual(urls, ['https://acme.com', 'http://localhost:3000', 'https://flaky.example']);
  const messages = warn.mock.calls
    .map((c) => String(c.arguments[0]))
    .filter((m) => m.includes('could not be found'));
  assert.equal(messages.length, 2);
  assert.match(messages[0], /bejamas could not be found/);
  assert.match(messages[1], /no-such-host\.example could not be found/);
});
