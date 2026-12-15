import { it } from 'node:test';
import assert from 'node:assert/strict';
import { renderReportHeader } from '../lib/reports/sections/report-header';

void it('the Everything export does not promise a ZIP', () => {
  const html = renderReportHeader({
    site: 'example.com',
    title: 'Audit',
    auditType: 'Full',
    generatedIso: '2026-01-01T00:00:00Z',
    generatedLocal: '1 Jan 2026',
    stats: [],
    scope: [],
  });
  assert.ok(html.includes('exportAll()'));
  assert.ok(!html.includes('ZIP'));
});
