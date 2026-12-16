import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EXIT_CODES, crashExitCode, shouldRestart } from '../lib/exit-codes';

void test('crashExitCode: no exit once interrupted, CRASH (restarted) otherwise', () => {
  assert.equal(crashExitCode(true), null);
  assert.equal(crashExitCode(false), EXIT_CODES.CRASH);
  assert.equal(shouldRestart(EXIT_CODES.CRASH), true);
});

void test('robots crash paths go through crashExitCode(_interrupted)', () => {
  const source = readFileSync(path.join(__dirname, '..', 'robots.ts'), 'utf8');
  assert.doesNotMatch(source, /process\.exit\(1\)/);
  assert.doesNotMatch(source, /process\.exit\(EXIT_CODES\.CRASH\)/);
  for (const handler of ["process.on('unhandledRejection'", "process.on('uncaughtException'"]) {
    const start = source.indexOf(handler);
    assert.ok(start >= 0, handler);
    const body = source.slice(start, source.indexOf('});', start));
    assert.match(body, /crashExitCode\(_interrupted\)/, handler);
  }
  const catchStart = source.lastIndexOf('} catch', source.indexOf('// Export SEOData class'));
  assert.match(source.slice(catchStart), /crashExitCode\(_interrupted\)/);
});
