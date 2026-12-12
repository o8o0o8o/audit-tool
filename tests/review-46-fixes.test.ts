import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { EXIT_CODES, shouldRestart } from '../lib/exit-codes';
import { urlSelectedByConfig } from '../lib/config-loader';
import { availableMemoryMB, calculateSafeConcurrency } from '../lib/args-parser';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

void it('interrupt exit code is not restarted', () => {
  assert.equal(EXIT_CODES.INTERRUPTED, 130);
  assert.equal(shouldRestart(130), false);
  assert.equal(shouldRestart(1), true);
});

void it('slash patterns anchor at path start', () => {
  const exclude = { excludeUrls: ['/en'] };
  assert.equal(urlSelectedByConfig('https://x.test/en/x', exclude), false);
  assert.equal(urlSelectedByConfig('https://x.test/blog/en-route', exclude), true);
  assert.equal(urlSelectedByConfig('https://x.test/events', exclude), true);
  const include = { includeUrls: ['/en'] };
  assert.equal(urlSelectedByConfig('https://x.test/en/x', include), true);
  assert.equal(urlSelectedByConfig('https://x.test/blog/en-route', include), false);
  const glob = { excludeUrls: ['/admin/*', '*.pdf'] };
  assert.equal(urlSelectedByConfig('https://x.test/admin/u', glob), false);
  assert.equal(urlSelectedByConfig('https://x.test/blog/admin/u', glob), true);
  assert.equal(urlSelectedByConfig('https://x.test/docs/a.pdf', glob), false);
});

void it('mac concurrency drops when free memory is low', () => {
  const mac = { platform: 'darwin' as const, totalmem: 24 * GB, cpus: 12 };
  assert.equal(calculateSafeConcurrency({ ...mac, freemem: 300 * MB }).maxSafe, 20);
  assert.equal(calculateSafeConcurrency({ ...mac, freemem: 299 * MB }).maxSafe, 3);
  assert.equal(calculateSafeConcurrency({ ...mac, freemem: 0 }).maxSafe, 3);
  assert.equal(availableMemoryMB({ ...mac, freemem: 1 * GB }), 12 * 1024);
  assert.equal(availableMemoryMB({ platform: 'darwin', totalmem: 1 * GB, freemem: 100 * MB, cpus: 2 }), 512);
});

const source = (file: string): string => readFileSync(join(__dirname, '..', file), 'utf8');

void it('help lists exit code 130', () => {
  const help = source('lib/cli-interactive.ts');
  assert.match(help, /4 a --sites batch where a site failed,\s*130 interrupted \(Ctrl-C; not restarted, resume by hand with --proceed\)/);
});

void it('schema vocabulary calls closestTerm directly', () => {
  const vocab = source('lib/analyzers/seo/schema-vocabulary.ts');
  assert.doesNotMatch(vocab, /const suggest =/);
  assert.doesNotMatch(vocab, /\bsuggest\(/);
  assert.match(vocab, /closestTerm\(term, Object\.keys\(TYPES\)\)/);
});

void it('presets does not re-export PresetRunOptions', () => {
  assert.doesNotMatch(source('lib/presets.ts'), /export type \{ PresetRunOptions \}/);
});
