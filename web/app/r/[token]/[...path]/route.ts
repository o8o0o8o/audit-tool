import {
  contentTypeFor,
  findArtifactByKind,
  findArtifactByPath,
  findAuditArtifact,
  linkPrintReport,
  REPORT_HEADERS,
  reportTokenTarget,
  servedByReportLink,
} from '../../../../lib/core/reports';
import { PDF_SOURCES } from '../../../../lib/core/jobs';
import { hasPrintReport, renderPrintReportHtml, renderReportHtml } from '../../../../lib/core/render-report';
import { secretFromEnv } from '../../../../lib/core/tokens';
import { ctx } from '../../../../lib/server';

const PRINT_REPORT_FILE = PDF_SOURCES.report_print_pdf.file;

export const dynamic = 'force-dynamic';

const deny = (status: number, message: string) =>
  new Response(message, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    },
  });

/**
 * The one way to open a report or a file (design §7). The signed token names one audit and an
 * expiry; relative links in the report resolve under the same prefix, so screenshots need no cookie.
 * Sandboxed: a report holds text the audited site controls and must never run with the app's origin.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ token: string; path: string[] }> }) {
  const { token, path } = await params;
  const { db, platform } = ctx();
  const auditId = await reportTokenTarget(db, token, secretFromEnv('REPORT_TOKEN_SECRET'));
  if (!auditId) return deny(403, 'This link has expired or is not valid.');
  if (path.length === 1 && path[0] === 'report.html') {
    // Rendered with the current report code (cached per code version); the stored HTML is the fallback.
    const html = await renderReportHtml(db, platform.files, auditId);
    if (html !== null)
      return new Response(html, {
        headers: { ...REPORT_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': 'inline' },
      });
  }
  if (path.length === 1 && path[0] === PRINT_REPORT_FILE && (await hasPrintReport(db, auditId))) {
    // From the same render as report.html, so its scores match the dashboard's.
    const fresh = await renderPrintReportHtml(db, platform.files, auditId);
    if (fresh)
      return new Response(fresh.html, {
        headers: { ...REPORT_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': 'inline' },
      });
  }
  const art =
    path.length === 1 && path[0] === 'report.html'
      ? await findArtifactByKind(db, auditId, 'report_html')
      : path.length === 2 && path[0] === 'a'
        ? await findAuditArtifact(db, auditId, path[1]!)
        : await findArtifactByPath(db, auditId, path);
  if (!art || !servedByReportLink(art)) return deny(404, 'not found');
  const file = await platform.files.get(art.blobKey);
  if (!file) return deny(404, 'file no longer stored');
  if (art.kind === 'report_html' && (await hasPrintReport(db, auditId))) {
    const html = linkPrintReport(await new Response(file.body).text(), true);
    return new Response(html, {
      headers: { ...REPORT_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': 'inline' },
    });
  }
  return new Response(file.body, {
    headers: {
      ...REPORT_HEADERS,
      'Content-Type': contentTypeFor(art.blobKey),
      'Content-Length': String(file.bytes),
      'Content-Disposition': 'inline',
    },
  });
}
