import { describe, it } from 'node:test';
import assert from 'node:assert';
import { parse } from 'node-html-parser';
import { EEATAnalyzer, mainContentText } from '../lib/analyzers/seo/eeat-analyzer';

const FINANCE =
  'Our financial advice covers mortgage rate changes, interest rate moves and your credit score.';

void describe('mainContentText', () => {
  void it('article in the header menu does not win over <main>', () => {
    const page = parse(
      `<html><body><header><nav><article>Spring sale card</article></nav></header><main><p>${FINANCE}</p></main></body></html>`,
    );
    assert.strictEqual(mainContentText(page), FINANCE);
    assert.strictEqual(EEATAnalyzer.detectYMYL(page), true);
  });

  void it('article in the footer is skipped for the content article when there is no <main>', () => {
    const page = parse(
      `<html><body><footer><article>Footer promo</article></footer><article>${FINANCE}</article></body></html>`,
    );
    assert.strictEqual(mainContentText(page), FINANCE);
  });

  void it('article in an aside is skipped for the content article when there is no <main>', () => {
    const page = parse(
      `<html><body><aside><article>Related post</article></aside><article>${FINANCE}</article></body></html>`,
    );
    assert.strictEqual(mainContentText(page), FINANCE);
  });

  void it('article only in the header falls back to the body without chrome', () => {
    const page = parse(
      `<html><body><header><article>Menu card</article></header><p>${FINANCE}</p></body></html>`,
    );
    assert.strictEqual(mainContentText(page), FINANCE);
  });
});
