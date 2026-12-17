'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

interface View {
  status: 'running' | 'succeeded' | 'failed';
  processed: number | null;
  total: number | null;
}

/** Shows a running public scan and reloads the page when it ends, so the server renders the report. */
export function ScanProgress({ auditId, initial }: { auditId: string; initial: View }) {
  const router = useRouter();
  const [view, setView] = useState<View>(initial);

  useEffect(() => {
    let stopped = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await fetch(`/api/public/scans/${auditId}`, { cache: 'no-store' });
        if (stopped) return;
        if (res.status === 404) {
          // The scan is gone (its site's data was deleted): stop asking, let the server say so.
          window.clearInterval(timer);
          router.refresh();
          return;
        }
        if (!res.ok) return;
        const next = (await res.json()) as View;
        setView(next);
        if (next.status !== 'running') {
          window.clearInterval(timer);
          router.refresh();
        }
      } catch {
        /* a failed poll: the next one tries again */
      }
    }, 5000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [auditId, router]);

  const pct = view.total ? Math.min(100, Math.round(((view.processed ?? 0) / view.total) * 100)) : 0;
  return (
    <div className="card" aria-busy="true" data-testid="scan-progress">
      <h2>{view.total ? 'Scan running' : 'Starting the scan…'}</h2>
      <p className="muted">This page updates by itself. You can keep the link and come back later.</p>
      <div className="progress-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div className="progress-bar-fill" style={{ width: `${view.total ? pct : 4}%` }} />
      </div>
      {view.total ? (
        <p className="progress-count">
          {view.processed ?? 0} of {view.total} URLs processed
        </p>
      ) : (
        <p className="progress-count">Audit in progress</p>
      )}
    </div>
  );
}
