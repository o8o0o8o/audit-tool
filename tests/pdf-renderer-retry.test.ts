import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { renderHtmlFileToPdf, renderMarkdownToPdf } from '../lib/reports/pdf-renderer';

// The CommonJS export object the renderer's import resolves to, so a stub set here is seen there.
const { chromium } = require('playwright');

interface FakeBrowser {
  id: number;
  newContext(): Promise<unknown>;
  close(): Promise<void>;
}

function fakeBrowser(id: number, events: string[], pdfFails = false): FakeBrowser {
  const page = {
    goto: async () => null,
    title: async () => 'Report',
    pdf: async ({ path: out }: { path: string }) => {
      if (pdfFails) throw new Error(`pdf failed in browser ${id}`);
      fs.writeFileSync(out, '');
    },
  };
  return {
    id,
    newContext: async () => ({ newPage: async () => page }),
    close: async () => {
      events.push(`close ${id}`);
    },
  };
}

/** Stubs chromium.launch; each step either throws its Error or returns a fake browser. */
function stubLaunch(steps: Array<Error | { pdfFails: boolean }>, events: string[]) {
  let calls = 0;
  const stub = async () => {
    const step = steps[calls++];
    events.push(`launch ${calls}`);
    if (step instanceof Error) throw step;
    return fakeBrowser(calls, events, step.pdfFails);
  };
  chromium.launch = stub;
  assert.equal(require('playwright').chromium.launch, stub);
}

afterEach(() => {
  delete chromium.launch;
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-retry-'));
  const htmlPath = path.join(dir, 'in.html');
  fs.writeFileSync(htmlPath, '<html><title>Report</title></html>');
  return { dir, htmlPath };
}

const renderers = {
  renderHtmlFileToPdf: (dir: string, htmlPath: string) => renderHtmlFileToPdf(htmlPath, path.join(dir, 'out.pdf')),
  renderMarkdownToPdf: (dir: string) => renderMarkdownToPdf('# Report', path.join(dir, 'out.pdf')),
};

for (const [name, render] of Object.entries(renderers)) {
  void describe(name, () => {
    void it(`a launch that fails once is retried`, async () => {
      const { dir, htmlPath } = setup();
      const events: string[] = [];
      stubLaunch([new Error('launch failed'), { pdfFails: false }], events);
      assert.equal(await render(dir, htmlPath), path.join(dir, 'out.pdf'));
      assert.deepEqual(events, ['launch 1', 'launch 2', 'close 2']);
    });

    void it(`a failed print closes its browser before the second launch`, async () => {
      const { dir, htmlPath } = setup();
      const events: string[] = [];
      stubLaunch([{ pdfFails: true }, { pdfFails: false }], events);
      assert.equal(await render(dir, htmlPath), path.join(dir, 'out.pdf'));
      assert.deepEqual(events, ['launch 1', 'close 1', 'launch 2', 'close 2']);
    });

    void it(`two failed launches reject with the launch error`, async () => {
      const { dir, htmlPath } = setup();
      const events: string[] = [];
      stubLaunch([new Error('first'), new Error('second launch failed')], events);
      await assert.rejects(render(dir, htmlPath), /second launch failed/);
      assert.deepEqual(events, ['launch 1', 'launch 2']);
    });
  });
}
