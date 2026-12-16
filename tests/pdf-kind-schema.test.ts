import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { PDF_SOURCES, PdfKindSchema } from '../web/lib/core/jobs';

void describe('PdfKindSchema', () => {
  void it('accepts exactly the PDF_SOURCES kinds', () => {
    assert.deepEqual(PdfKindSchema.options, Object.keys(PDF_SOURCES));
    for (const kind of ['pdf', 'verified_pdf', 'content_research_pdf', 'teaser_pdf', 'report_print_pdf']) {
      assert.equal(PdfKindSchema.safeParse(kind).success, true, kind);
    }
    assert.equal(PdfKindSchema.safeParse('bogus').success, false);
  });

  void it('is built from PDF_SOURCES, not a hand-written list', () => {
    const source = fs.readFileSync(path.join(__dirname, '../web/lib/core/jobs.ts'), 'utf8');
    assert.match(source, /z\.enum\(Object\.keys\(PDF_SOURCES\)/);
  });
});
