import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readCompanies } from '../lib/leads/csv-store';

const FIXTURE = ['company,website,stage', 'X,x.com,sent', 'X again,www.x.com,do_not_contact', 'Y,y.com,sent', ''].join(
  '\n',
);

function runMark(csv: string, ...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/lead-pipeline.ts', 'mark', ...args, `--csv=${csv}`], {
    encoding: 'utf8',
    env: { ...process.env, AUDIT_API_URL: '', AUDIT_API_KEY: '' },
  });
}

void describe('lead-pipeline mark on a partly marked domain', () => {
  const csv = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'leads-mark-')), 'companies.csv');

  void it('refuses another stage and leaves the CSV as it was', () => {
    fs.writeFileSync(csv, FIXTURE);
    const res = runMark(csv, 'x.com', 'sent');
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /marked do_not_contact/);
    assert.equal(fs.readFileSync(csv, 'utf8'), FIXTURE);
  });

  void it('marks every row of the domain do_not_contact', () => {
    fs.writeFileSync(csv, FIXTURE);
    const res = runMark(csv, 'x.com', 'do_not_contact');
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(
      readCompanies(csv).map((r) => [r.website, r.stage]),
      [
        ['x.com', 'do_not_contact'],
        ['www.x.com', 'do_not_contact'],
        ['y.com', 'sent'],
      ],
    );
  });

  void it('exits 0 and writes nothing when every row is already marked', () => {
    const before = ['company,website,stage', 'X,x.com,do_not_contact', 'X again,www.x.com,do_not_contact', ''].join(
      '\n',
    );
    fs.writeFileSync(csv, before);
    const res = runMark(csv, 'x.com', 'do_not_contact');
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /already do_not_contact/);
    assert.doesNotMatch(res.stdout + res.stderr, /nothing is done for it/);
    assert.equal(fs.readFileSync(csv, 'utf8'), before);
  });

  void it('marks sibling subdomain rows of the company domain', () => {
    fs.writeFileSync(
      csv,
      ['company,website,stage', 'E,example.com,sent', 'E shop,shop.example.com,sent', 'O,other.com,sent', ''].join(
        '\n',
      ),
    );
    const res = runMark(csv, 'example.com', 'do_not_contact');
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(
      readCompanies(csv).map((r) => [r.website, r.stage]),
      [
        ['example.com', 'do_not_contact'],
        ['shop.example.com', 'do_not_contact'],
        ['other.com', 'sent'],
      ],
    );
  });

  void it('marks the sibling rows when the named domain is already marked', () => {
    fs.writeFileSync(
      csv,
      ['company,website,stage', 'E,example.com,do_not_contact', 'E shop,shop.example.com,sent', ''].join('\n'),
    );
    const res = runMark(csv, 'example.com', 'do_not_contact');
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(
      readCompanies(csv).map((r) => [r.website, r.stage]),
      [
        ['example.com', 'do_not_contact'],
        ['shop.example.com', 'do_not_contact'],
      ],
    );
  });
});
