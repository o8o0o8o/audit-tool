import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ApiProspectStore } from '../lib/leads/prospect-store';

void describe('replaying saved prospect updates', () => {
  void it('a replayed do_not_contact mark stops later saved updates to its domain', async () => {
    const patched: string[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        patched.push(String(url).split('/').pop()!);
        return new Response('{}', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          prospects: [
            { id: 'a', website: 'x.com', record: { website: 'x.com', stage: 'sent' } },
            { id: 'b', website: 'www.x.com', record: { website: 'www.x.com', stage: 'selected' } },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const pendingFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'leads-replay-')), 'p.json');
    fs.writeFileSync(
      pendingFile,
      JSON.stringify([
        { website: 'x.com', values: { stage: 'do_not_contact' } },
        { website: 'www.x.com', values: { stage: 'scanned' } },
      ]),
    );
    const store = new ApiProspectStore('http://platform.test', 'k', fake, { pendingFile });
    await store.load();
    assert.deepEqual(patched, ['a']);
    assert.equal(fs.existsSync(pendingFile), false);
  });
});
