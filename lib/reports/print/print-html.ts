/**
 * Renders the print report (`audit-report.print.html`): A4 portrait, light, static. No external
 * resources, so it prints the same in a browser and in headless Chromium; its one script opens the
 * print dialog when the page is opened with `#print` (the report's Report PDF button). Charts are
 * inline SVG. Each section starts on a new page and may run over more than one; cards never split.
 * Page numbers come from the PDF renderer's footer (`renderHtmlFileToPdf`).
 */
import { escapeHtml } from '../../utils';
import type { FieldMetric, LabMetric, PrintModel, Rating, Severity } from './print-model';

const C = {
  red: '#e5484d',
  orange: '#e8890c',
  yellow: '#f5c542',
  amber: '#f5b100',
  green: '#12a150',
  blue: '#2563eb',
  lightBlue: '#93b4f5',
  grey: '#9a9a9a',
};

const SEV_COLOR: Record<Severity, string> = { critical: C.red, high: C.orange, medium: C.yellow, low: C.lightBlue };
const SEV_LABEL: Record<Severity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
const RATING_LABEL: Record<Rating, string> = { good: 'Good', ni: 'Needs work', poor: 'Poor' };

const scoreColor = (s: number) => (s >= 90 ? C.green : s >= 60 ? C.orange : C.red);
const plural = (n: number, w: string, ws = `${w}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? w : ws}`;
const fmtN = (n: number) => n.toLocaleString('en-US');
const fmtMs = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
const fmtVal = (v: number, unit: 'ms' | '', digits = 3) => (unit === 'ms' ? fmtMs(v) : v.toFixed(digits));
const fmtMB = (b: number) => (b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : `${Math.round(b / 1024)} KB`);
const e = escapeHtml;

const STYLES = `
@page { size: A4; margin: 14mm 15mm 16mm; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { font-family: Inter, "Helvetica Neue", Helvetica, Arial, sans-serif; color: #111; font-size: 10pt; line-height: 1.45; background: #fff; }
.sheet { max-width: 180mm; margin: 0 auto; }
section + section { break-before: page; }
.top { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid #e5e5e5; padding-bottom: 4mm; margin-bottom: 7mm; }
.brand { font-weight: 800; letter-spacing: .18em; font-size: 8.5pt; }
.brand i { color: #00b356; font-style: normal; }
.meta { font-size: 8.5pt; color: #666; }
h1 { font-size: 23pt; letter-spacing: -.02em; line-height: 1.1; }
h2 { font-size: 16pt; letter-spacing: -.01em; margin-bottom: 1.5mm; }
h3 { font-size: 10.5pt; margin: 7mm 0 3mm; break-after: avoid; }
.lede { color: #555; font-size: 9.5pt; margin: 2mm 0 6mm; max-width: 155mm; }
.eyebrow { font-size: 7.5pt; text-transform: uppercase; letter-spacing: .12em; color: #777; margin-bottom: 2.5mm; }
.grid { display: grid; gap: 4mm; }
.g2 { grid-template-columns: 1fr 1fr; } .g3 { grid-template-columns: repeat(3, 1fr); } .g4 { grid-template-columns: repeat(4, 1fr); }
.card { border: 1px solid #e3e3e3; border-radius: 3mm; padding: 4mm; break-inside: avoid; }
.big { font-size: 19pt; font-weight: 700; line-height: 1.15; letter-spacing: -.01em; }
.small { font-size: 8pt; color: #666; }
.note { font-size: 8.5pt; color: #555; margin-top: 2.5mm; }
.hero { display: grid; grid-template-columns: 48mm 1fr; gap: 9mm; align-items: center; margin: 2mm 0; break-inside: avoid; }
.ring { width: 44mm; height: 44mm; position: relative; }
.ring .n { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; }
.ring .n b { font-size: 32pt; line-height: 1; } .ring .n span { font-size: 8pt; color: #666; margin-top: 1mm; }
.bar { display: grid; grid-template-columns: 36mm 1fr 22mm; align-items: center; gap: 3mm; margin: 2mm 0; font-size: 9pt; break-inside: avoid; }
.bar b { text-align: right; font-weight: 600; }
.track { height: 2.4mm; background: #eee; border-radius: 2mm; overflow: hidden; }
.fill { height: 100%; border-radius: 2mm; }
.callout { background: #f6f7f6; border-left: 1mm solid #00b356; padding: 3.5mm 4mm; border-radius: 1mm; font-size: 9.5pt; margin: 5mm 0 6mm; break-inside: avoid; }
table { width: 100%; border-collapse: collapse; font-size: 8.8pt; }
tr { break-inside: avoid; }
th { text-align: left; font-size: 7.5pt; text-transform: uppercase; letter-spacing: .06em; color: #777; font-weight: 600; padding: 2mm; border-bottom: 1px solid #ddd; }
td { padding: 2.2mm 2mm; border-bottom: 1px solid #eee; vertical-align: top; }
.num { text-align: right; white-space: nowrap; }
td.path { word-break: break-all; }
.pill { display: inline-block; font-size: 7pt; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; padding: .6mm 2mm; border-radius: 2mm; white-space: nowrap; }
.pill.critical, .pill.poor { background: #fde8e8; color: #b42318; }
.pill.high { background: #fff0e6; color: #c2410c; }
.pill.good { background: #e7f8ee; color: #0a7a3e; }
.pill.ni { background: #fff6dd; color: #946200; }
.dist { display: flex; height: 2.2mm; border-radius: 2mm; overflow: hidden; margin: 2.5mm 0 1.5mm; background: #eee; }
.c-red { color: #c62828; } .c-orange { color: #d9480f; } .c-amber { color: #b7791f; } .c-green { color: #0a8f4a; } .c-blue { color: #2563eb; }
svg text { font-family: Inter, "Helvetica Neue", Helvetica, Arial, sans-serif; }
`;

function header(m: PrintModel, first: boolean): string {
  return `<div class="top"><div class="brand">FOCUS REACTIVE<i>.</i></div><div class="meta">${
    first ? `Website audit · ${e(m.dateLabel)}` : `${e(m.domain)} · Website audit`
  }</div></div>`;
}

function ring(score: number, grade: string | null): string {
  const r = 43;
  const len = 2 * Math.PI * r;
  const on = (Math.max(0, Math.min(100, score)) / 100) * len;
  return `<div class="ring"><svg viewBox="0 0 100 100" width="100%" height="100%">
    <circle cx="50" cy="50" r="${r}" fill="none" stroke="#eee" stroke-width="8"/>
    <circle cx="50" cy="50" r="${r}" fill="none" stroke="${scoreColor(score)}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${on.toFixed(1)} ${len.toFixed(1)}" transform="rotate(-90 50 50)"/>
  </svg><div class="n"><b>${score}</b><span>of 100${grade ? ` · grade ${e(grade)}` : ''}</span></div></div>`;
}

function bar(label: string, pct: number, color: string, value: string): string {
  const w = Math.max(0, Math.min(100, pct));
  return `<div class="bar"><span>${e(label)}</span><div class="track"><div class="fill" style="width:${w}%;background:${color}"></div></div><b>${value}</b></div>`;
}

function summaryTakeaway(m: PrintModel): string {
  const { counts, projected } = m.summary;
  const urgent = counts.critical + counts.high;
  if (urgent === 0) return 'No critical or high-priority issues were found. The remaining items are improvements, not blockers.';
  const what = [counts.critical ? plural(counts.critical, 'critical issue') : '', counts.high ? plural(counts.high, 'high-priority issue') : '']
    .filter(Boolean)
    .join(' and ');
  return projected
    ? `Fixing the ${what} would lift the score to about <b>${projected}</b>. Most are template-level fixes: one change repairs every affected page.`
    : `Start with the ${what}. Most are template-level fixes: one change repairs every affected page.`;
}

function renderSummary(m: PrintModel): string {
  const s = m.summary;
  const hero = s.score !== null
    ? `<div class="hero">${ring(s.score, s.grade)}<div>${s.categories.map((c) => bar(c.label, c.score, scoreColor(c.score), String(c.score))).join('')}</div></div>`
    : '';
  const sevCards = (['critical', 'high', 'medium', 'low'] as const)
    .map((k) => `<div class="card"><div class="big" style="color:${k === 'medium' ? '#b7791f' : k === 'low' ? C.blue : k === 'high' ? '#d9480f' : '#c62828'}">${fmtN(s.counts[k])}</div><div class="small">${SEV_LABEL[k]}</div></div>`)
    .join('');
  const prio = s.priorities.length
    ? `<h3>Top priorities</h3><table><tr><th>Issue</th><th>Priority</th><th class="num">Pages</th>${
        s.priorities.some((p) => p.effort) ? '<th class="num">Effort</th>' : ''
      }</tr>${s.priorities
        .map(
          (p) => `<tr><td>${e(p.issue)}</td><td><span class="pill ${p.severity}">${SEV_LABEL[p.severity]}</span></td><td class="num">${fmtN(p.pages)}</td>${
            s.priorities.some((q) => q.effort) ? `<td class="num">${e(p.effort ?? '—')}</td>` : ''
          }</tr>`,
        )
        .join('')}</table>`
    : '';
  return `<section>${header(m, true)}
    <div class="eyebrow">${e(m.domain)}</div>
    <h1>Executive summary</h1>
    <p class="lede">${e(s.scopeLine)}</p>
    ${hero}
    <div class="callout">${summaryTakeaway(m)}</div>
    <div class="grid g4">${sevCards}</div>
    ${prio}
  </section>`;
}

function fieldCard(f: FieldMetric): string {
  return `<div class="card"><div class="small">${e(f.label)}</div><div class="big">${fmtVal(f.p75, f.unit, 2)}</div><span class="pill ${f.rating}">${RATING_LABEL[f.rating]}</span>
    <div class="dist"><div style="width:${f.dist.good}%;background:${C.green}"></div><div style="width:${f.dist.ni}%;background:${C.amber}"></div><div style="width:${f.dist.poor}%;background:${C.red}"></div></div>
    <div class="small">${f.dist.good}% of visits good</div></div>`;
}

function performanceTakeaway(p: NonNullable<PrintModel['performance']>): string {
  const parts: string[] = [];
  if (p.field) {
    const bad = p.field.metrics.filter((f) => f.rating !== 'good');
    parts.push(
      bad.length === 0
        ? "Real visitors get a fast site: every Core Web Vital passes in Chrome's real-user data."
        : `Real visitors feel it: ${bad.map((f) => f.label).join(', ')} ${bad.length === 1 ? 'misses' : 'miss'} Google's target in Chrome's real-user data.`,
    );
  }
  const lcp = p.lab?.metrics.find((m) => m.key === 'LCP');
  if (lcp && lcp.counts.poor + lcp.counts.ni > 0) {
    parts.push(`In the lab test on a mobile phone, ${plural(lcp.counts.ni + lcp.counts.poor, 'page')} of ${fmtN(p.lab!.pages)} show their main content later than ${fmtMs(lcp.target)}.`);
  } else if (lcp) {
    parts.push('In the lab test on a mobile phone, every page shows its main content in time.');
  }
  return parts.join(' ');
}

function labRow(l: LabMetric): string {
  const p75Class = l.p75 <= l.target ? 'c-green' : l.p75 <= l.poorAt ? 'c-orange' : 'c-red';
  return `<tr><td>${e(l.label)}</td><td class="num">${fmtVal(l.median, l.unit)}</td><td class="num ${p75Class}">${fmtVal(l.p75, l.unit)}</td><td class="num">≤ ${fmtVal(l.target, l.unit, 2)}</td><td class="num">${fmtN(l.counts.good)} · ${fmtN(l.counts.ni)} · <span class="${l.counts.poor ? 'c-red' : ''}">${fmtN(l.counts.poor)}</span></td></tr>`;
}

function renderPerformance(m: PrintModel): string {
  const p = m.performance!;
  const field = p.field
    ? `<div class="eyebrow">Real users · Chrome UX Report, ${e(p.field.period)} · 75th percentile</div>
       <div class="grid g${Math.min(4, p.field.metrics.length)}">${p.field.metrics.map(fieldCard).join('')}</div>`
    : '';
  const lab = p.lab
    ? `<h3>Lab test · ${plural(p.lab.pages, 'page')} · mobile</h3>
       <table><tr><th>Metric</th><th class="num">Median</th><th class="num">75th pct</th><th class="num">Target</th><th class="num">Pages good · needs work · poor</th></tr>
       ${p.lab.metrics.map(labRow).join('')}
       ${p.lab.pageWeight ? `<tr><td>Page weight</td><td class="num">${fmtMB(p.lab.pageWeight.median)}</td><td class="num ${p.lab.pageWeight.p75 <= p.lab.pageWeight.target ? 'c-green' : 'c-orange'}">${fmtMB(p.lab.pageWeight.p75)}</td><td class="num">≤ ${fmtMB(p.lab.pageWeight.target)}</td><td class="num">—</td></tr>` : ''}
       </table>`
    : '';
  const bn = p.bottlenecks
    ? `<div class="card"><div class="eyebrow">What delays the main content (${plural(p.bottlenecks.total, 'page')})</div>${p.bottlenecks.rows
        .map((r) => `<div class="bar" style="grid-template-columns:34mm 1fr 16mm"><span>${e(r.label)}</span><div class="track"><div class="fill" style="width:${Math.round((r.count / p.bottlenecks!.total) * 100)}%;background:${C.blue}"></div></div><b>${fmtN(r.count)} · ${Math.round((r.count / p.bottlenecks!.total) * 100)}%</b></div>`)
        .join('')}</div>`
    : '';
  const slow = p.slowest.length
    ? `<div class="card"><div class="eyebrow">Slowest pages (lab LCP)</div><table>${p.slowest
        .map((s) => `<tr><td class="path">${e(s.path)}</td><td class="num ${s.lcp > 4000 ? 'c-red' : 'c-orange'}">${fmtMs(s.lcp)}</td></tr>`)
        .join('')}</table></div>`
    : '';
  const lower = bn || slow ? `<div class="grid ${bn && slow ? 'g2' : ''}" style="margin-top:7mm">${bn}${slow}</div>` : '';
  return `<section>${header(m, false)}
    <h2>Performance</h2>
    <p class="lede">${e(performanceTakeaway(p))}</p>
    ${field}${lab}${lower}
  </section>`;
}

/** One horizontal stacked bar with labelled segments. */
function stacked(parts: Array<{ value: number; color: string; label: string }>, legend: string): string {
  const total = parts.reduce((a, b) => a + b.value, 0) || 1;
  let x = 0;
  const segs = parts
    .filter((p) => p.value > 0)
    .map((p) => {
      const w = (p.value / total) * 300;
      const seg = `<rect x="${x.toFixed(1)}" y="8" width="${w.toFixed(1)}" height="22" fill="${p.color}"/>${
        w > 26 ? `<text x="${(x + 5).toFixed(1)}" y="23" fill="#fff" font-size="9.5" font-weight="700">${e(p.label)}</text>` : ''
      }`;
      x += w;
      return seg;
    })
    .join('');
  return `<svg viewBox="0 0 300 44" width="100%">${segs}<text x="0" y="42" font-size="8.5" fill="#666">${e(legend)}</text></svg>`;
}

function severityDonut(counts: Record<Severity, number>): string {
  const total = counts.critical + counts.high + counts.medium + counts.low;
  const r = 52;
  const len = 2 * Math.PI * r;
  let off = 0;
  const arcs = (['critical', 'high', 'medium', 'low'] as const)
    .filter((k) => counts[k] > 0)
    .map((k) => {
      const l = (counts[k] / (total || 1)) * len;
      const arc = `<circle r="${r}" fill="none" stroke="${SEV_COLOR[k]}" stroke-width="22" stroke-dasharray="${l.toFixed(2)} ${(len - l).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90)"/>`;
      off += l;
      return arc;
    })
    .join('');
  const legend = (['critical', 'high', 'medium', 'low'] as const)
    .map((k, i) => `<rect y="${i * 20}" width="9" height="9" fill="${SEV_COLOR[k]}"/><text x="14" y="${i * 20 + 8}">${SEV_LABEL[k]}  ${fmtN(counts[k])}</text>`)
    .join('');
  return `<svg viewBox="0 0 300 150" width="100%"><g transform="translate(75,75)"><circle r="${r}" fill="none" stroke="#eee" stroke-width="22"/>${arcs}
    <text text-anchor="middle" y="4" font-size="20" font-weight="700">${fmtN(total)}</text><text text-anchor="middle" y="18" font-size="8" fill="#777">issues</text></g>
    <g font-size="10" transform="translate(160,40)">${legend}</g></svg>`;
}

function columns(rows: Array<{ label: string; value: number; color: string; valueLabel?: string }>, w = 300, h = 150): string {
  const max = Math.max(1, ...rows.map((r) => r.value));
  const n = rows.length;
  const slot = w / n;
  const bw = Math.min(56, slot * 0.62);
  const base = h - 22;
  const top = 14;
  const bars = rows
    .map((r, i) => {
      const bh = Math.max(r.value > 0 ? 2 : 0, ((base - top) * r.value) / max);
      const x = i * slot + (slot - bw) / 2;
      const cx = x + bw / 2;
      return `<rect x="${x.toFixed(1)}" y="${(base - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" fill="${r.color}"/>
        <text x="${cx.toFixed(1)}" y="${(base - bh - 4).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700">${e(r.valueLabel ?? fmtN(r.value))}</text>
        <text x="${cx.toFixed(1)}" y="${base + 13}" text-anchor="middle" font-size="8.5" fill="#555">${e(r.label)}</text>`;
    })
    .join('');
  return `<svg viewBox="0 0 ${w} ${h}" width="100%"><line x1="0" y1="${base}" x2="${w}" y2="${base}" stroke="#ddd"/>${bars}</svg>`;
}

function renderCharts(m: PrintModel): string {
  const c = m.charts;
  const s = m.summary;
  const cards: string[] = [];
  const totalIssues = s.counts.critical + s.counts.high + s.counts.medium + s.counts.low;
  if (totalIssues > 0) cards.push(`<div class="card"><div class="eyebrow">Issues by priority</div>${severityDonut(s.counts)}</div>`);
  if (s.categories.length) {
    const short: Record<string, string> = { seo: 'SEO', performance: 'Perf.', accessibility: 'Access.', security: 'Security', technical: 'Tech.', agentic: 'Agentic' };
    cards.push(`<div class="card"><div class="eyebrow">Category scores</div>${columns(s.categories.map((k) => ({ label: short[k.key] ?? k.label, value: k.score, color: scoreColor(k.score) })))}</div>`);
  }
  if (c.lcpRatings) {
    const r = c.lcpRatings;
    const total = r.good + r.ni + r.poor;
    const pctGood = Math.round((r.good / (total || 1)) * 100);
    cards.push(`<div class="card"><div class="eyebrow">Main content speed by page (lab LCP)</div>
      ${stacked([{ value: r.good, color: C.green, label: `${r.good} good` }, { value: r.ni, color: C.amber, label: String(r.ni) }, { value: r.poor, color: C.red, label: String(r.poor) }], 'Good ≤ 2.5 s · Needs work ≤ 4 s · Poor > 4 s')}
      <p class="note">${pctGood}% of pages show their main content in time${r.poor ? `; ${plural(r.poor, 'page')} take${r.poor === 1 ? 's' : ''} over 4 s on a mobile phone` : ''}.</p></div>`);
  }
  const st = c.status;
  const stTotal = st.ok + st.redirect + st.clientError + st.serverError;
  if (stTotal > 0) {
    const errors = st.clientError + st.serverError;
    cards.push(`<div class="card"><div class="eyebrow">How pages answered (${plural(stTotal, 'URL')})</div>
      ${stacked(
        [
          { value: st.ok, color: C.green, label: `${st.ok} loaded` },
          { value: st.redirect, color: C.lightBlue, label: String(st.redirect) },
          { value: st.clientError, color: C.red, label: String(st.clientError) },
          { value: st.serverError, color: '#8b1a1a', label: String(st.serverError) },
        ],
        [st.redirect ? `${st.redirect} redirected` : '', st.clientError ? `${st.clientError} not found or refused (4xx)` : '', st.serverError ? `${st.serverError} server error (5xx)` : '']
          .filter(Boolean)
          .join(' · ') || 'Every page loaded',
      )}
      <p class="note">${errors ? `${plural(errors, 'linked page')} return${errors === 1 ? 's' : ''} an error: fix the links or redirect ${errors === 1 ? 'it' : 'them'}.` : 'No broken pages among those checked.'}</p></div>`);
  }
  const words = c.words
    ? (() => {
        const thin = c.words.filter((w) => w.thin).reduce((a, b) => a + b.count, 0);
        return `<div class="card" style="margin-top:4mm"><div class="eyebrow">Words per page</div>
          ${columns(c.words.map((w) => ({ label: w.label, value: w.count, color: w.thin ? (w.label.startsWith('Under') ? C.red : C.orange) : C.green })), 600, 140)}
          <p class="note">${thin ? `${plural(thin, 'page')} ${thin === 1 ? 'has' : 'have'} under 300 words: thin pages rank poorly and give AI answers little to quote.` : 'Every page carries at least 300 words.'}</p></div>`;
      })()
    : '';
  return `<section>${header(m, false)}
    <h2>The audit in charts</h2>
    <p class="lede">Where the issues are, how the pages answer, and how much content each page carries.</p>
    <div class="grid g2">${cards.join('')}</div>
    ${words}
  </section>`;
}

function renderInsights(m: PrintModel): string {
  const i = m.insights!;
  const parts: string[] = [];
  if (i.coverage) {
    const cv = i.coverage;
    const cls = (p: number, warn: number, bad: number) => (p > bad ? 'c-red' : p > warn ? 'c-orange' : 'c-green');
    const card = (name: string, pct: number, unused: number, total: number, warn: number, bad: number) =>
      `<div class="card"><div class="small">${name}</div><div class="big ${cls(pct, warn, bad)}">${pct}% unused</div><div class="small">${fmtMB(unused)} of ${fmtMB(total)} across ${plural(cv.pages, 'page')}</div>
       <div class="track" style="margin-top:3mm"><div class="fill" style="width:${pct}%;background:${pct > bad ? C.red : pct > warn ? C.orange : C.green}"></div></div></div>`;
    parts.push(`<h3 style="margin-top:0">Code shipped but not used</h3><div class="grid g2">${
      cv.jsTotal > 0 ? card('JavaScript', cv.jsUnusedPct, cv.jsUnused, cv.jsTotal, 40, 60) : ''
    }${cv.cssTotal > 0 ? card('CSS', cv.cssUnusedPct, cv.cssUnused, cv.cssTotal, 50, 70) : ''}</div>${
      cv.jsUnusedPct > 40 || cv.cssUnusedPct > 50 ? '<p class="note">Unused code still has to download and be parsed before the page responds: removing it speeds up every page.</p>' : ''
    }`);
  }
  if (i.wordSections) {
    const w = i.wordSections;
    parts.push(`<h3>Where the words are (average page)</h3>${w.rows
      .map((r) => bar(r.label, r.pct, r.label === 'Main content' ? C.green : C.grey, `${fmtN(r.avg)} · ${r.pct}%`))
      .join('')}<p class="note">Navigation, header and footer are ${w.boilerplatePct}% of the text on an average page${
      w.boilerplatePct <= 30 ? ': healthy.' : ': the pages say little of their own.'
    }</p>`);
  }
  if (i.conversion) {
    const cv = i.conversion;
    const cards = [
      [cv.forms, 'Forms'],
      [cv.buttons, 'Call-to-action buttons'],
      [cv.phone, 'Phone links'],
      [cv.email, 'Email links'],
    ]
      .filter(([v]) => (v as number) > 0)
      .map(([v, l]) => `<div class="card"><div class="big">${fmtN(v as number)}</div><div class="small">${l}</div></div>`);
    cards.push(`<div class="card"><div class="big ${cv.aboveFold === cv.pages ? 'c-green' : 'c-orange'}">${fmtN(cv.aboveFold)} / ${fmtN(cv.pages)}</div><div class="small">Pages with a call to action above the fold</div></div>`);
    parts.push(`<h3>Conversion elements</h3><div class="grid g${Math.min(4, cards.length)}">${cards.slice(0, 4).join('')}</div>`);
  }
  if (i.outbound) {
    const o = i.outbound;
    parts.push(`<h3>Links to other sites</h3><div class="grid g3">
      <div class="card"><div class="big">${fmtN(o.checked)}</div><div class="small">Checked</div></div>
      <div class="card"><div class="big ${o.redirected ? 'c-amber' : ''}">${fmtN(o.redirected)}</div><div class="small">Redirect: update them to the final address</div></div>
      <div class="card"><div class="big ${o.broken ? 'c-red' : 'c-green'}">${fmtN(o.broken)}</div><div class="small">Broken (404, 410 or a server error)</div></div></div>`);
  }
  return `<section>${header(m, false)}
    <h2>Content &amp; technical insights</h2>
    <p class="lede">What the pages carry beyond the issue list: how much of the code is used, where the words go, and how visitors are asked to act.</p>
    ${parts.join('')}
  </section>`;
}

export function renderPrintHtml(m: PrintModel): string {
  const body = m.sections
    .map((id) => (id === 'summary' ? renderSummary(m) : id === 'performance' ? renderPerformance(m) : id === 'charts' ? renderCharts(m) : renderInsights(m)))
    .join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${e(m.domain)} · Website audit</title><style>${STYLES}</style></head>
<body><script>if (location.hash === '#print') addEventListener('load', function () { setTimeout(print, 200); });</script><div class="sheet">
${body}
</div></body></html>
`;
}
