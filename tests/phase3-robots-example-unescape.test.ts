import { describe, it } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cssJsBlockedIssue, RobotsParser } from '../lib/parsers/robots-parser';
import { buildReportMarkdown } from '../lib/phase2/phase2-runner';
import type { AuditArtifacts } from '../lib/phase2/types';
import { parseReportFindings, robotsCssJsBlockedVerdict } from '../lib/phase3/live-verifier';

const ORIGIN = 'https://ex.com';
const PAGE = `${ORIGIN}/`;
const ASSET = `${ORIGIN}/a.js?a=1&b=2`;
const ROBOTS = 'User-agent: *\nDisallow: /*&b=2';

function reportMarkdown(): string {
  const issue = cssJsBlockedIssue(RobotsParser.rulesFromText(ROBOTS), ORIGIN, {
    [PAGE]: { siteHints: { renderAssets: [ASSET] } },
  });
  assert.ok(issue, 'the asset is blocked');
  const details = {
    [issue.message]: { severity: issue.severity, count: 1, examples: [issue.detail] },
  };
  return buildReportMarkdown({
    runDir: fs.mkdtempSync(path.join(os.tmpdir(), 'robots-unescape-')),
    manifest: {
      version: 1,
      format: 'multi',
      domain: 'ex.com',
      created: '2026-01-01T00:00:00.000Z',
      progress: { processedPages: [PAGE], totalWithoutError: 1, totalWithError: 0, byError: {} },
      files: { metadata: '', analysis: '', incomingLinks: '', pageBatches: [] },
      evidence: null,
    },
    analysis: { overall: Object.keys(details), details, bySeverity: {}, summary: {} },
    metadata: { sitemaps: { total: 1 } },
    repoAnalysis: null,
  } as unknown as AuditArtifacts);
}

void describe('Phase 3 robots CSS/JS example URLs', () => {
  const md = reportMarkdown();
  const finding = parseReportFindings(md).find((f) => f.title.includes('CSS/JS files may be blocked'));

  void it('example URLs are unescaped', () => {
    assert.ok(md.includes('a=1&amp;b=2'), 'the report carries the escaped URL');
    assert.ok(finding);
    assert.ok(finding.exampleUrls.includes(ASSET), JSON.stringify(finding.exampleUrls));
  });

  void it('query rule after & is not refuted', () => {
    assert.ok(finding);
    assert.strictEqual(robotsCssJsBlockedVerdict({ [new URL(ASSET).origin]: ROBOTS }, finding.exampleUrls).status, 'confirmed');
  });
});
