/**
 * Ctrl+C saves the run before exiting. During a crawl the crawler's graceful stop runs first
 * (finish the pages being loaded, save), and the CLI exits once it has stopped.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ctrlCAction } from '../robots';

const at = (interrupts: number, o: { crawling?: boolean; saving?: boolean; hasAudit?: boolean } = {}) =>
  ctrlCAction({ interrupts, hasAudit: o.hasAudit ?? true, crawling: o.crawling ?? false, saving: o.saving ?? false });

void describe('Ctrl+C', () => {
  void it('during a crawl waits for its graceful stop, then saves; a third press exits at once', () => {
    assert.equal(at(1, { crawling: true }), 'after-crawl');
    assert.equal(at(2, { crawling: true }), 'wait', "the second press is the crawler's force stop");
    assert.equal(at(3, { crawling: true }), 'exit');
  });

  void it('outside a crawl saves and exits, and a second press does not cut the save short', () => {
    assert.equal(at(1), 'save');
    assert.equal(at(2, { saving: true }), 'wait');
    assert.equal(at(3, { saving: true }), 'exit');
  });

  void it('exits at once when no audit is running', () => {
    assert.equal(at(1, { hasAudit: false }), 'exit');
  });
});
