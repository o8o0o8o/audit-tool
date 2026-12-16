import fs from 'node:fs';
import path from 'node:path';
import { PRINT_REPORT_FILE } from '../../../generateHTML';
import { renderRunPdf } from '../../../scripts/render-pdf';

/** The `--pdf` step for the client PDF; a run whose report holds none of the print sections has no print file to print. */
export async function printReportPdfIfPresent(
  runDir: string,
  render: typeof renderRunPdf = renderRunPdf,
  log: Pick<Console, 'log'> = console,
): Promise<'printed' | 'skipped' | 'failed'> {
  if (!fs.existsSync(path.join(runDir, PRINT_REPORT_FILE))) return 'skipped';
  try {
    log.log(`📄 Report PDF: ${await render(runDir, 'report_print_pdf')}`);
    return 'printed';
  } catch (e: unknown) {
    log.log('⚠️  Report PDF failed:', (e as Error).message);
    log.log(`   Print it again with: npx tsx scripts/render-pdf.ts ${runDir} --kind=report_print_pdf`);
    return 'failed';
  }
}
