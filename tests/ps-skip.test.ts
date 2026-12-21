import { test } from 'node:test';
import assert from 'node:assert/strict';
import { psSkipReason } from './helpers/ps-skip';

const spawnError = (code: string) => Object.assign(new Error(`spawnSync ps ${code}`), { code });

void test('a ps the system refuses to start skips, with the error in the reason', () => {
  const reason = psSkipReason({ error: spawnError('EPERM') });
  assert.match(String(reason), /spawnSync ps EPERM/);
});

void test('EACCES and ENOENT are refused spawns too', () => {
  assert.notEqual(psSkipReason({ error: spawnError('EACCES') }), false);
  assert.notEqual(psSkipReason({ error: spawnError('ENOENT') }), false);
});

void test('no spawn error runs the tests, whatever ps exited with', () => {
  assert.equal(psSkipReason({}), false);
});

void test('a ps that started and timed out does not skip', () => {
  assert.equal(psSkipReason({ error: spawnError('ETIMEDOUT') }), false);
});
