import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';

void test('vitals-collector: RedirectTimingOptions stays internal to the module', () => {
  const file = path.join(__dirname, '../lib/crawler/vitals-collector.ts');
  const program = ts.createProgram([file], { noResolve: true, noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(file);
  assert.ok(sourceFile, 'module source found');
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  assert.ok(moduleSymbol, 'module symbol found');
  const exported = checker.getExportsOfModule(moduleSymbol).map((s) => s.getName());
  assert.ok(exported.includes('VitalsCollector'), 'module exports read');
  assert.ok(!exported.includes('RedirectTimingOptions'), `exports: ${exported.join(', ')}`);
});
