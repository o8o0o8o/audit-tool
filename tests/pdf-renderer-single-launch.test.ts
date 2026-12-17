import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

void test('both PDF renderers launch Chromium through one retry helper', () => {
  const source = readFileSync(path.join(__dirname, '..', 'lib', 'reports', 'pdf-renderer.ts'), 'utf8');
  assert.equal(source.match(/chromium\.launch\(/g)?.length, 1);
});
