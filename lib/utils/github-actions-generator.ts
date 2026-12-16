/**
 * GitHub Actions Workflow Generator
 * Generates a CI/CD workflow for automated SEO audits
 */

interface WorkflowOptions {
  schedule?: string;
  threshold?: number;
  nodeVersion?: string;
}

function generateWorkflow(origin: string, options: WorkflowOptions = {}) {
  const schedule = options.schedule ?? '0 6 * * 1'; // Default: Monday 6am
  const threshold = options.threshold ?? 70;
  const nodeVersion = options.nodeVersion ?? '22';

  return `name: SEO Audit

on:
  schedule:
    - cron: '${schedule}'
  workflow_dispatch:
    inputs:
      url:
        description: 'URL to audit'
        default: '${origin}'
        required: true

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '${nodeVersion}'

      - name: Install dependencies
        run: |
          yarn install --frozen-lockfile
          npx playwright install --with-deps chromium

      # Fails the job when the score is below ${threshold} (exit code 3); the report is still uploaded.
      - name: Run SEO Audit
        env:
          AUDIT_URL: \${{ github.event.inputs.url || '${origin}' }}
        run: npx tsx start.ts --origin="$AUDIT_URL" --ci=${threshold}

      - name: Upload Report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: seo-report
          path: audit-results/
          retention-days: 30
`;
}

export { generateWorkflow };
