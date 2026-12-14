import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actionable, applyUpdates, companyDomainOf, parseTable, rowsOfDomain, toRecords } from '../lib/leads/csv-store';
import { ApiProspectStore } from '../lib/leads/prospect-store';

const CSV = 'company,website,stage\nEx,example.com,do_not_contact\nEx shop,shop.example.com,new\n';

void describe('company domain', () => {
  void test('a mark on example.com makes shop.example.com not actionable', () => {
    const sites = actionable(toRecords(parseTable(CSV))).map((r) => r.website);
    assert.deepEqual(sites, []);
  });

  void test('a write to shop.example.com is refused', () => {
    const { refused } = applyUpdates(parseTable(CSV), [{ website: 'shop.example.com', values: { stage: 'selected' } }]);
    assert.deepEqual(refused, ['shop.example.com']);
  });

  void test('a saved update for shop.example.com is not replayed', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'company-domain-'));
    try {
      const pendingFile = path.join(dir, 'pending.json');
      writeFileSync(pendingFile, JSON.stringify([{ website: 'shop.example.com', values: { stage: 'selected' } }]));
      const calls: string[] = [];
      const rows = toRecords(parseTable(CSV)).map((record, i) => ({ id: String(i), website: record.website, record }));
      const f = (async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
        return new Response(JSON.stringify({ prospects: rows }));
      }) as typeof fetch;
      await new ApiProspectStore('http://api.test', 'ak_x', f, { pendingFile }).load();
      assert.deepEqual(calls, ['GET /api/v1/prospects']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void test('example.co.uk and other.co.uk stay apart', () => {
    assert.equal(companyDomainOf('https://shop.example.co.uk/'), 'example.co.uk');
    assert.notEqual(companyDomainOf('example.co.uk'), companyDomainOf('other.co.uk'));
  });

  void test('an IP address and localhost are only themselves', () => {
    assert.equal(companyDomainOf('http://10.0.0.1:8080/x'), '10.0.0.1');
    assert.equal(companyDomainOf('localhost'), 'localhost');
  });

  void test('rowsOfDomain returns only the named domain, so mark writes only its rows', () => {
    const rows = rowsOfDomain(toRecords(parseTable(CSV)), 'example.com');
    assert.deepEqual(
      rows.map((r) => r.website),
      ['example.com'],
    );
  });
});
