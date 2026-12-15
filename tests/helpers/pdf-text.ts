import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface PdfPageText {
  /** Whitespace runs collapsed to one space. */
  text: string;
  /** All whitespace removed, so a word split across text runs or letter-spaced still matches. */
  compact: string;
}

export async function pdfPageTexts(pdf: Uint8Array): Promise<PdfPageText[]> {
  const doc = await getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise;
  try {
    const pages: PdfPageText[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const content = await (await doc.getPage(n)).getTextContent();
      const raw = content.items.map((item) => ('str' in item ? item.str : '')).join(' ');
      pages.push({ text: raw.replace(/\s+/g, ' ').trim(), compact: raw.replace(/\s+/g, '') });
    }
    return pages;
  } finally {
    await doc.destroy();
  }
}
