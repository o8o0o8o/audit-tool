import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  actionable,
  applyUpdates,
  domainOf,
  findProspect,
  originOf,
  parseCsv,
  parseTable,
  readCompanies,
  readTable,
  serializeCsv,
  toRecords,
  updateCompanies,
  withFileLock,
} from '../lib/leads/csv-store';
import { ApiProspectStore, CsvProspectStore, mayContact } from '../lib/leads/prospect-store';

const SAMPLE = [
  'company,website,source,cms,languages,traffic,open_jobs,has_audit',
  'Acme,acme.com,"GTM chunk;artifact, v2",wordpress,2,417,0,yes',
  '"Quote ""Co""",quote.co,sheet,contentful,1,12000,3,',
  'Stop Inc,stop.example,sheet,,1,5,0,',
  '',
].join('\n');

function tempCsv(content: string = SAMPLE): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leads-csv-'));
  const file = path.join(dir, 'companies.csv');
  fs.writeFileSync(file, content);
  return file;
}

void describe('leads csv store', () => {
  void it('round-trips quoted fields, embedded commas and quotes', () => {
    const rows = parseCsv(SAMPLE);
    assert.equal(rows[1][2], 'GTM chunk;artifact, v2');
    assert.equal(rows[2][0], 'Quote "Co"');
    assert.equal(serializeCsv(rows), SAMPLE);
  });

  void it('keeps CRLF line endings', () => {
    const crlf = SAMPLE.replace(/\n/g, '\r\n');
    const file = tempCsv(crlf);
    updateCompanies(file, [{ website: 'acme.com', values: { has_audit: 'failed' } }]);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('\r\n'));
    assert.equal(text.replace(/\r\n/g, '').includes('\n'), false);
  });

  void it('normalises websites to a domain and an origin', () => {
    assert.equal(domainOf('https://www.Example.com/path?x=1'), 'example.com');
    assert.equal(domainOf('shop.example.co.uk:8443'), 'shop.example.co.uk');
    assert.equal(originOf('example.com/'), 'https://example.com');
    assert.equal(originOf('http://example.com'), 'http://example.com');
  });

  void it('adds new columns at the end and leaves other cells alone', () => {
    const file = tempCsv();
    const missing = updateCompanies(file, [
      { website: 'quote.co', values: { stack_kind: 'legacy', cms_detected: 'Drupal' } },
      { website: 'nope.example', values: { stack_kind: 'unknown' } },
    ]);
    assert.deepEqual(missing, ['nope.example']);
    const table = readTable(file);
    assert.deepEqual(table.header.slice(-2), ['stack_kind', 'cms_detected']);
    const records = readCompanies(file);
    assert.equal(records[1].stack_kind, 'legacy');
    assert.equal(records[1].company, 'Quote "Co"');
    assert.equal(records[0].stack_kind, '');
    assert.equal(records[0].has_audit, 'yes');
    assert.equal(records[0].source, 'GTM chunk;artifact, v2');
  });

  void it('a write only touches its own columns, so two writers do not undo each other', () => {
    const file = tempCsv();
    // Writer A (lead pipeline) and writer B (batch full audit) each read the file long ago…
    updateCompanies(file, [{ website: 'acme.com', values: { stack_kind: 'legacy' } }]);
    // …and B now writes its own column without knowing about A's change.
    updateCompanies(file, [{ website: 'acme.com', values: { has_audit: 'failed' } }]);
    const acme = readCompanies(file)[0];
    assert.equal(acme.stack_kind, 'legacy');
    assert.equal(acme.has_audit, 'failed');
  });

  void it('never moves a row out of do_not_contact, and skips such rows', () => {
    const table = parseTable(SAMPLE);
    const first = applyUpdates(table, [{ website: 'stop.example', values: { stage: 'do_not_contact' } }]).table;
    const second = applyUpdates(first, [
      { website: 'stop.example', values: { stage: 'selected', fit_score: '80' } },
    ]).table;
    const stop = second.rows.find((r) => r[1] === 'stop.example')!;
    assert.equal(stop[second.header.indexOf('stage')], 'do_not_contact');

    const file = tempCsv(serializeCsv([second.header, ...second.rows]));
    const websites = actionable(readCompanies(file)).map((r) => r.website);
    assert.deepEqual(websites, ['acme.com', 'quote.co']);
  });

  void it('a do_not_contact row blocks every row of its domain, whatever the spelling', async () => {
    const file = tempCsv(
      [
        'company,website,stage',
        'Dup,https://www.dup.example/,selected',
        'Dup again,dup.example,do_not_contact',
        'Other,other.example,selected',
        '',
      ].join('\n'),
    );
    const records = readCompanies(file);
    assert.deepEqual(
      actionable(records).map((r) => r.website),
      ['other.example'],
    );
    const found = findProspect(records, 'dup.example');
    assert.ok('error' in found && /do_not_contact/.test(found.error));
    const ok = findProspect(records, 'https://other.example/x');
    assert.ok('record' in ok && ok.record.website === 'other.example');
    assert.ok('error' in findProspect(records, 'missing.example'));

    const store = new CsvProspectStore(file, {});
    assert.deepEqual(await store.guard('www.dup.example'), { allowed: false, reason: 'do_not_contact' });
    assert.deepEqual(await store.guard('other.example'), { allowed: true });
  });

  void it('findProspect returns every row of the domain, so a mark can reach them all', () => {
    const records = [
      { website: 'https://www.two.example', stage: 'sent' },
      { website: 'two.example/', stage: 'sent' },
    ];
    const found = findProspect(records, 'two.example');
    assert.ok('rows' in found);
    assert.equal(found.rows.length, 2);
  });

  void it('findProspect lets a do_not_contact mark through', () => {
    const file = tempCsv(
      ['company,website,stage', 'X,x.com,sent', 'X again,www.x.com,do_not_contact', 'Y,y.com,sent', ''].join('\n'),
    );
    const records = readCompanies(file);
    assert.ok('error' in findProspect(records, 'x.com'));
    const found = findProspect(records, 'x.com', { allowDoNotContact: true });
    assert.ok('record' in found);
    assert.equal(found.record.website, 'x.com');
    assert.equal(found.rows.length, 2);

    const { table, refused } = applyUpdates(readTable(file), [
      { website: 'x.com', values: { stage: 'do_not_contact' } },
    ]);
    assert.deepEqual(refused, []);
    const stages = toRecords(table).map((r) => [r.website, r.stage]);
    assert.deepEqual(stages, [
      ['x.com', 'do_not_contact'],
      ['www.x.com', 'do_not_contact'],
      ['y.com', 'sent'],
    ]);
  });

  void it('a quote inside a field is an ordinary character and swallows no later row', () => {
    const text = [
      'company,website,notes,stage',
      'Screens,screens.example,sells 12" screens,selected',
      'Stop,stop.example,,do_not_contact',
      '',
    ].join('\n');
    const records = toRecords(parseTable(text));
    assert.equal(records.length, 2);
    assert.equal(records[0].notes, 'sells 12" screens');
    assert.equal(records[1].stage, 'do_not_contact');

    const file = tempCsv(text);
    updateCompanies(file, [{ website: 'screens.example', values: { fit_score: '70' } }]);
    const after = readCompanies(file);
    assert.equal(after.length, 2);
    assert.equal(after[0].notes, 'sells 12" screens');
    assert.equal(after[1].stage, 'do_not_contact');
  });

  void it('parsed rows match the header length', () => {
    const table = parseTable(['company,website,stage', 'A,a.example,sent', '', 'B,b.example,', ''].join('\n'));
    assert.deepEqual(table.rows[1], []);
    for (const row of table.rows.filter((r) => r.length)) assert.equal(row.length, table.header.length);
    assert.throws(() => parseTable(['company,website,stage', 'A,a.example', ''].join('\n')), /has 2 cells, the header 3/);
  });

  void it('refuses to read or write a file whose quotes or cell counts do not add up', () => {
    const open = ['company,website,stage', 'A,a.example,"selected', 'B,b.example,do_not_contact', ''].join('\n');
    assert.throws(() => parseTable(open), /never closed/);
    const file = tempCsv(open);
    assert.throws(() => updateCompanies(file, [{ website: 'a.example', values: { stage: 'parked' } }]), /never closed/);
    assert.equal(fs.readFileSync(file, 'utf8'), open, 'the file is left as it was');
    assert.equal(fs.existsSync(`${file}.lock`), false);

    const wide = ['company,website,stage', 'A,a.example,selected,extra', ''].join('\n');
    assert.throws(() => readCompanies(tempCsv(wide)), /line 2 has 4 cells, the header 3/);
    const narrow = ['company,website,stage', 'A,a.example', ''].join('\n');
    assert.throws(() => readCompanies(tempCsv(narrow)), /line 2 has 2 cells/);
  });

  void it('keeps a byte-order mark and blank lines when it writes', () => {
    const text = '\ufeffcompany,website,stage\nA,a.example,\n\nB,b.example,\n';
    const file = tempCsv(text);
    assert.equal(readCompanies(file).length, 2);
    updateCompanies(file, [{ website: 'b.example', values: { stage: 'selected', fit_score: '5' } }]);
    assert.equal(
      fs.readFileSync(file, 'utf8'),
      '\ufeffcompany,website,stage,fit_score\nA,a.example,,\n\nB,b.example,selected,5\n',
    );
  });

  void it('writes nothing to a row marked do_not_contact after the caller read the list', () => {
    const file = tempCsv(
      ['company,website,stage', 'Late,late.example,selected', 'Late www,www.late.example,selected', ''].join('\n'),
    );
    const before = readCompanies(file); // a long fingerprint run reads the list…
    assert.equal(actionable(before).length, 2);
    // …someone marks the company meanwhile…
    updateCompanies(file, [{ website: 'late.example', values: { stage: 'do_not_contact' } }]);
    // …and the run flushes its columns for both rows.
    const missing = updateCompanies(file, [
      { website: 'late.example', values: { fit_score: '80', audit_id: 'a1' } },
      { website: 'www.late.example', values: { fit_score: '80', disclosed: 'pending' } },
    ]);
    assert.deepEqual(missing, []);
    const after = readCompanies(file);
    assert.deepEqual(
      after.map((r) => [r.stage, r.fit_score ?? '', r.audit_id ?? '', r.disclosed ?? '']),
      [
        ['do_not_contact', '', '', ''],
        ['selected', '', '', ''],
      ],
    );
  });

  void it('a mark sent for every row of a domain in one write reaches them all', () => {
    const table = parseTable(['company,website,stage', 'A,a.example,sent', 'A2,www.a.example,sent', ''].join('\n'));
    const { table: out, refused } = applyUpdates(table, [
      { website: 'a.example', values: { stage: 'do_not_contact' } },
      { website: 'www.a.example', values: { stage: 'do_not_contact' } },
      { website: 'www.a.example', values: { stage: 'replied' } },
    ]);
    assert.deepEqual(
      out.rows.map((r) => r[2]),
      ['do_not_contact', 'do_not_contact'],
    );
    assert.deepEqual(refused, ['www.a.example']);
  });

  void it('the API store writes nothing to another row of a do_not_contact domain', async () => {
    const patched: string[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        patched.push(String(url).split('/').pop()!);
        return new Response('{}', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          prospects: [
            { id: 'p1', website: 'x.example', record: { website: 'x.example', stage: 'do_not_contact' } },
            { id: 'p2', website: 'www.x.example', record: { website: 'www.x.example', stage: 'selected' } },
            { id: 'p3', website: 'y.example', record: { website: 'y.example', stage: 'selected' } },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leads-api-'));
    const api = new ApiProspectStore('http://platform.test', 'k', fake, { pendingFile: path.join(dir, 'p.json') });
    await api.load();
    api.update([
      { website: 'www.x.example', values: { fit_score: '9' } },
      { website: 'y.example', values: { fit_score: '9' } },
    ]);
    await api.flush();
    assert.deepEqual(patched, ['p3']);

    // Updates saved by an earlier run are replayed with the same rule: the sibling row is not sent.
    patched.length = 0;
    fs.writeFileSync(
      path.join(dir, 'p.json'),
      JSON.stringify([
        { website: 'www.x.example', values: { stage: 'scanned' } },
        { website: 'y.example', values: { stage: 'scanned' } },
      ]),
    );
    const replay = new ApiProspectStore('http://platform.test', 'k', fake, { pendingFile: path.join(dir, 'p.json') });
    await replay.load();
    assert.deepEqual(patched, ['p3']);
    assert.deepEqual(
      actionable(api.records()).map((r) => r.website),
      ['y.example'],
    );
  });

  void it('mayContact reads the row again before each site contact: a mark made during a batch stops the next contact', async () => {
    const file = tempCsv(
      ['company,website,stage', 'A,a.example,scanned', 'B,b.example,scanned', 'B2,www.b.example,selected', ''].join(
        '\n',
      ),
    );
    const store = new CsvProspectStore(file, {});
    assert.deepEqual(await mayContact(store, 'a.example'), { allowed: true });
    // Marked by hand while the gate batch runs.
    updateCompanies(file, [{ website: 'a.example', values: { stage: 'do_not_contact' } }]);
    assert.deepEqual(await mayContact(store, 'a.example'), { allowed: false, reason: 'do_not_contact' });
    // Another row of the same domain marked: this one is refused too.
    updateCompanies(file, [{ website: 'www.b.example', values: { stage: 'do_not_contact' } }]);
    assert.equal((await mayContact(store, 'b.example')).allowed, false);
    assert.deepEqual(await mayContact(store, 'gone.example'), {
      allowed: false,
      reason: 'no longer in the prospect list',
    });
  });

  void it('mayContact reads the prospect CSV once', async () => {
    class CountingStore extends CsvProspectStore {
      reads = 0;
      records() {
        this.reads++;
        return super.records();
      }
    }
    const file = tempCsv(['company,website,stage', 'A,a.example,scanned', 'B,b.example,do_not_contact', ''].join('\n'));
    for (const [website, allowed] of [
      ['a.example', true],
      ['b.example', false],
    ] as const) {
      const store = new CountingStore(file, {});
      assert.equal((await mayContact(store, website)).allowed, allowed);
      assert.equal(store.reads, 1, website);
    }
    const broken = new CsvProspectStore(tempCsv('company,website,stage\nA,"a.example,scanned\n'), {});
    await assert.rejects(mayContact(broken, 'a.example'), /never closed/);
  });

  void it('mayContact also asks the platform guard, and a suppression there refuses the contact', async () => {
    const file = tempCsv(['company,website,stage', 'A,a.example,scanned', ''].join('\n'));
    const asked: string[] = [];
    const fake = (async (url: string) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ allowed: false, reason: 'suppressed' }));
    }) as typeof fetch;
    const store = new CsvProspectStore(file, { AUDIT_API_URL: 'http://platform.test', AUDIT_API_KEY: 'k' }, fake);
    assert.deepEqual(await mayContact(store, 'a.example'), { allowed: false, reason: 'suppressed' });
    assert.equal(asked.length, 1);
  });

  void it('the CSV store reports the websites whose rows refused a write', () => {
    const file = tempCsv(['company,website,stage', 'A,a.example,do_not_contact', 'B,b.example,sent', ''].join('\n'));
    const store = new CsvProspectStore(file, {});
    assert.deepEqual(
      store.update([
        { website: 'a.example', values: { disclosed: '2026-12-10' } },
        { website: 'b.example', values: { stage: 'replied' } },
        { website: 'c.example', values: { stage: 'replied' } },
      ]),
      { missing: ['c.example'], refused: ['a.example'] },
    );
  });

  void it('leaves no lock or temp file behind, and takes over a lock left by a dead process', () => {
    const file = tempCsv();
    fs.writeFileSync(`${file}.lock`, '999999999'); // no such process
    updateCompanies(file, [{ website: 'acme.com', values: { stage: 'selected' } }]);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['companies.csv']);
    assert.equal(readCompanies(file)[0].stage, 'selected');
  });

  void it('releases the lock when the callback throws', () => {
    const file = tempCsv();
    assert.throws(
      () =>
        withFileLock(file, () => {
          throw new Error('boom');
        }),
      /boom/,
    );
    assert.equal(fs.existsSync(`${file}.lock`), false);
  });
});
