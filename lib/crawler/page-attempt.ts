import type { Page } from 'playwright';

/**
 * One load of one URL. The crawl gives up on an attempt that runs past its deadline or past the batch
 * timeout: the attempt is then abandoned and its page closed, which makes the work still waiting on
 * the page fail at once. Nothing the abandoned work does afterwards is recorded, so a retry of the
 * same URL never runs alongside it.
 */
export class PageAttempt {
  abandoned = false;
  page: Page | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #expire: () => void = () => undefined;
  /** Resolves when the deadline passes (the attempt is abandoned by then). */
  readonly expired: Promise<void> = new Promise<void>((resolve) => {
    this.#expire = resolve;
  });

  /** (Re)starts the deadline: the attempt is abandoned `ms` from now unless it finishes first. */
  deadline(ms: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.abandon();
      this.#expire();
    }, ms);
  }

  /** Gives the attempt up and closes its page. */
  abandon(): void {
    this.abandoned = true;
    clearTimeout(this.#timer);
    void this.page?.close().catch(() => undefined);
  }

  /** Stops the deadline once the attempt has finished. */
  finish(): void {
    clearTimeout(this.#timer);
  }
}
