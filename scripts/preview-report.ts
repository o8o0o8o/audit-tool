/**
 * Render the fixture audit through the real generateHTML pipeline into
 * web/public/report/index.html, so the report can be previewed (and probed)
 * from the Next dev server at /report/index.html. no-print.html is the same report for an audit
 * that stores no print report (Report PDF prints the dashboard).
 */
import * as fs from 'fs';
import * as path from 'path';
import { generateHTML } from '../generateHTML';

const root = path.resolve(__dirname, '..');
const fixture = path.join(root, 'tests', 'fixtures', 'report-fixture', 'audit.json');
const outDir = path.join(root, 'web', 'public', 'report');
const outFile = path.join(outDir, 'index.html');

fs.mkdirSync(outDir, { recursive: true });
generateHTML(fixture, 'fixture.example', outFile);
generateHTML(fixture, 'fixture.example', path.join(outDir, 'no-print.html'), undefined, { printReport: false });
