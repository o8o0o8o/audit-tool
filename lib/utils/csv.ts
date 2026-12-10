/**
 * CSV cells, the same rules for every export: `generateCSV.ts` on the server and the HTML
 * report's download buttons in the browser. The report embeds these two functions as source
 * (`csvCellSource()`), so their bodies must stay plain JavaScript with no imports, no helpers
 * outside the function and no named inner functions (`tests/history-and-exports.test.ts` runs
 * the embedded copy on the same cases).
 */

/**
 * One CSV cell. A text that a spreadsheet would read as a formula (it starts with `=`, `+`,
 * `-`, `@`, a tab or a carriage return) gets a leading `'`; a cell with a comma, a quote, a
 * line break or a carriage return is quoted. Numbers are written as they are, so a negative
 * delta stays a number.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(str)) str = "'" + str;
  if (/[",\r\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}

/**
 * Plain text of a finding example. Examples are HTML (`<a href="…">url</a>`, `&lt;head&gt;`):
 * the tags are dropped and the entities decoded once, so the cell reads as it does on screen.
 */
export function csvText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi, function (whole: string, ent: string) {
      const e = ent.toLowerCase();
      if (e === 'amp') return '&';
      if (e === 'lt') return '<';
      if (e === 'gt') return '>';
      if (e === 'quot') return '"';
      if (e === 'apos') return "'";
      if (e === 'nbsp') return ' ';
      const code = e.charAt(1) === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export const CSV_SOURCE_START = '/* csv-cell-source */';
export const CSV_SOURCE_END = '/* end csv-cell-source */';

/**
 * Source of `csvCell` and `csvText` for the report's inline script, between two marker comments
 * (the golden report test replaces what is between them, since the compiled text depends on the
 * TypeScript runner's version).
 */
export function csvCellSource(): string {
  return `${CSV_SOURCE_START}\n${csvCell.toString()}\n${csvText.toString()}\n${CSV_SOURCE_END}`;
}

