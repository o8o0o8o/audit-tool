/**
 * The `render-pdf` worker kind (task 2.8): registers for a job, restores the report text and the
 * screenshots from the file store into a scratch folder, prints, uploads, reports done.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { renderRunPdf, PDF_KINDS, type PdfKind } from '../../scripts/render-pdf';
import { AppClient, type UploadGrant } from './client';
import { tsxLoader, type WorkerEnv } from './run';

interface JobInfo {
  job_id: string;
  audit_id: string;
  kind: PdfKind;
  audit_attempt: number;
  markdown: string;
  /** `path`: where the file goes in the run folder, when its key is not under the audit's attempt. */
  files: Array<{ key: string; kind: string; path?: string }>;
  /**
   * Set when the audit stored no print report (it ran before the print report shipped): `files`
   * then holds the raw archive, and the print report is rebuilt from it with these settings.
   */
  regenerate?: { preset: string | null; sections: string[] };
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * Rebuilds `audit-report.print.html` in `dir` from the raw archive at `dir/<archive>`: unpacks the
 * run and runs the report renderer on it (the dashboard it also writes is thrown away).
 */
export function rebuildPrintReport(
  repoRoot: string,
  dir: string,
  archive: string,
  opts: { preset: string | null; sections: string[] },
): string {
  const tarFile = path.join(dir, archive);
  if (!existsSync(tarFile)) throw new Error('raw archive could not be fetched');
  execFileSync('tar', ['-xzf', tarFile, '-C', dir]);
  rmSync(tarFile, { force: true });
  const out = path.join(dir, '_dashboard.html');
  execFileSync(
    process.execPath,
    [
      '--import',
      tsxLoader(repoRoot),
      path.join(repoRoot, 'scripts', 'render-report.ts'),
      `--run=${dir}`,
      `--out=${out}`,
      ...(opts.preset ? [`--preset=${opts.preset}`] : []),
      ...(opts.sections.length ? [`--sections=${opts.sections.join(',')}`] : []),
    ],
    { stdio: 'inherit', cwd: repoRoot },
  );
  rmSync(out, { force: true });
  const printFile = path.join(dir, PDF_KINDS.report_print_pdf.html);
  if (!existsSync(printFile)) throw new Error('the run has no data for a print report');
  return printFile;
}

export async function runPdfJob(env: WorkerEnv): Promise<number> {
  const res = await fetch(`${env.appUrl}/api/worker/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.identityToken}` },
    body: JSON.stringify({ job_id: env.auditId, attempt: env.attempt, nonce: env.nonce }),
  });
  if (!res.ok) throw new Error(`register: ${res.status} ${await res.text()}`);
  const { session, job } = (await res.json()) as { session: string; job: JobInfo };
  const client = new AppClient(env.appUrl);
  client.session = session;
  const beat = setInterval(() => void client.heartbeat().catch(() => {}), env.heartbeatMs);
  try {
    const dir = path.join(env.workDir, 'run');
    for (const f of job.files) {
      const rel = f.path ?? f.key.split('/').slice(3).join('/');
      if (!rel || rel.includes('..')) continue;
      const r = await fetch(`${env.appUrl}/api/worker/file?key=${encodeURIComponent(f.key)}`, {
        headers: { authorization: `Bearer ${session}` },
      });
      if (!r.ok) continue; // an expired screenshot: the PDF is printed without it
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), Buffer.from(await r.arrayBuffer()));
    }
    const grant: { current: UploadGrant; area: 'audit' } = {
      current: await client.uploadGrant('audit'),
      area: 'audit',
    };
    let source: { key: string; bytes: number; sha256: string } | undefined;
    if (job.regenerate && job.kind === 'report_print_pdf') {
      const archive = job.files.find((f) => f.kind === 'raw_archive');
      if (!archive?.path) throw new Error('no raw archive in the job');
      const html = readFileSync(rebuildPrintReport(env.repoRoot, dir, archive.path, job.regenerate));
      const key = `audits/${job.audit_id}/${job.audit_attempt}/${PDF_KINDS.report_print_pdf.html}`;
      await client.upload(grant, key, html, 'text/html; charset=utf-8');
      source = { key, bytes: html.byteLength, sha256: sha256(html) };
    }
    const out = await renderRunPdf(dir, job.kind);
    const body = readFileSync(out);
    const key = `audits/${job.audit_id}/${job.audit_attempt}/${PDF_KINDS[job.kind].pdf}`;
    await client.upload(grant, key, body, 'application/pdf');
    await fetch(`${env.appUrl}/api/worker/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
      body: JSON.stringify({
        status: 'done',
        artifact: { key, bytes: body.byteLength, sha256: sha256(body) },
        ...(source ? { source } : {}),
      }),
    });
    return 0;
  } catch (err) {
    await fetch(`${env.appUrl}/api/worker/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
      body: JSON.stringify({ status: 'failed', error: String(err) }),
    }).catch(() => {});
    console.error(err);
    return 1;
  } finally {
    clearInterval(beat);
  }
}
